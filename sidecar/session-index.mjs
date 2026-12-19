// One parse per session file, shared by `list-sessions.mjs` and
// `usage-stats.mjs`, cached on disk so a boot scans only what changed:
//
//   const index = await loadIndex();
//   const entry = await indexEntry(index, path);   // stat -> cache or scan
//   await saveIndex(index);
//
// Each entry carries the list view (title, counts, times) AND, once a
// transcript has been read, the usage contribution (tokens, cost, models,
// daily) of one file, keyed by (size, mtimeMs) — append or rewrite re-scans,
// untouched files are free.  A listing scan is the same entry without the
// usage fold; `usage-stats.mjs` upgrades it on demand and `session_read`
// upgrades it with the byte-offset read ring.
//
// The snapshot lives at `<pipi-state-dir>/pipi-session-index.json`; every change is
// appended as one line to `pipi-session-index.delta.jsonl` (owner-only, same
// directory) and replayed on load, so a dirty list costs one small write
// instead of rewriting the whole snapshot.  Both files are a cache: a torn
// delta is dropped and the transcript remains the source of truth.
//
// Scans are the expensive half: a directory listing stats every file (bounded
// concurrency, never one slow await at a time) and a cold burst of 16+ files
// hands chunks to a small `worker_threads` pool.  The worker entry is this very
// module (`new URL(import.meta.url)` below), so a worker runs the identical
// pure scan functions — no second runtime file to register or fingerprint.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { agentDirPath, detachSlice, detachString, pipiStateDir } from "./env-paths.mjs";
import { editSnapshot, readEdits, stripPersonaContext } from "./message-edits.mjs";

const INDEX_VERSION = 5;
const SCAN_FORMAT = 2;
export const USAGE_FOLD = 1;
const READ_INDEX_FORMAT = 1;
// Below this size a full read is already cheaper than the ring's bookkeeping.
// The hybrid the audit recommends: a full read up to 256 KB is cheaper than
// the ring's bookkeeping and its index footprint.
const READ_INDEX_MIN_BYTES = 256 * 1024;
const RING_LIMIT = 64;
const ASSISTANT_LIMIT = 12;
const DELTA_COMPACT_LINES = 512;
const DELTA_COMPACT_BYTES = 256 * 1024;
const DELTA_COMPACT_AGE_MS = 10 * 60_000;
const DELTA_LOCK_STALE_MS = 30_000;
// Bounded concurrency: stats are I/O-bound (a wide window), cold scans are CPU
// plus a read each (a narrow one), and the compaction prune mirrors the stats.
const STAT_CONCURRENCY = 32;
const SCAN_CONCURRENCY = 8;
const PRUNE_CONCURRENCY = 32;
// A cold scan is handed to workers only when the burst is big enough that
// start-up is noise: 16 files and a megabyte of unindexed transcript.  A warm
// listing and a handful of new sessions stay in-process (the worker pool's
// first burst pays ~20 ms of isolate start-up; a running daemon reuses it).
const SCAN_WORKER_MIN_FILES = 16;
const SCAN_WORKER_MIN_BYTES = 1024 * 1024;
const SCAN_WORKER_CHUNK = 32;
const SCAN_WORKER_IDLE_MS = 8_000;
const SCAN_WORKER_JOB_TIMEOUT_MS = 60_000;
const MESSAGE_PREFIX = Buffer.from('{"type":"message"');
const TYPE_MARKER = Buffer.from('"type"');
const SESSION_INFO_MARKER = Buffer.from('"session_info"');
const MESSAGE_MARKER = Buffer.from('"message"');
const SESSION_INFO_PREFIX = Buffer.from('{"type":"session_info"');
const LIST_HEAD_BYTES = 64 * 1024;
const TIMESTAMP_MARKER = Buffer.from('"timestamp"');
const ROLE_USER_MARKER = Buffer.from('"role":"user"');

const clip = (text) => detachString(text.length > 240 ? `${text.slice(0, 240)}…` : text);
const clipTo = (text, at) => (text.length > at ? `${detachString(text.slice(0, at))}…` : text);
const clipDetached = (text, at) => detachString(text.length > at ? `${text.slice(0, at)}…` : text);

export function indexPath() {
  return path.join(pipiStateDir(), "pipi-session-index.json");
}

export function indexDeltaPath() {
  return path.join(pipiStateDir(), "pipi-session-index.delta.jsonl");
}

// What Pi appends to a prompt for the model about its images (`withoutImageNotes` in
// `pi/transcript.ts`): a blank line, then a note per image. A title is the person's words.
const IMAGE_NOTE_FOR_MODEL =
  /^\[Image(?:: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.| converted from \S+ to \S+\.)\]$/;
const IMAGE_NOTE_OMITTED = /^\[Image omitted: [^\]]*\]$/;

function withoutImageNotes(text) {
  const at = text.lastIndexOf("\n\n");
  if (at < 0) return text;
  const notes = text.slice(at + 2).split("\n");
  if (!notes.every((line) => IMAGE_NOTE_FOR_MODEL.test(line) || IMAGE_NOTE_OMITTED.test(line))) return text;
  return detachSlice(text, 0, at);
}

// A document that rode on a prompt comes after the person's words, in a block that names its
// file (`lib/doc-wire.ts`). A title is the words; a prompt that was only documents is titled by
// what the first one says. Read loosely, so a text already clipped or run onto one line is too.
const DOC_BLOCK = /(?:^|\s)<(?:document|selection) path="[^"]*">[\s\S]*$/;
const ATTACHMENT_LINE = /^<attachment\s+[^>]*\bpath="([^"\n]*)"[^>]*\/>$/;

function stripTrailingAttachments(text) {
  const trimmed = text.replace(/\s+$/, "");
  if (!trimmed.includes("<attachment ")) return { said: text };
  const parseLines = (tail) => {
    const lines = tail.split("\n");
    const paths = [];
    for (const line of lines) {
      const hit = ATTACHMENT_LINE.exec(line);
      if (!hit) return undefined;
      paths.push(hit[1]);
    }
    return paths.length ? paths : undefined;
  };
  if (trimmed.startsWith("<attachment ")) {
    const paths = parseLines(trimmed);
    if (paths) return { said: "", first: path.basename(paths[0]) };
  }
  const marker = "\n\n<attachment ";
  let at = trimmed.lastIndexOf(marker);
  while (at >= 0) {
    const paths = parseLines(trimmed.slice(at + 2));
    if (paths) return { said: detachSlice(trimmed, 0, at), first: detachString(path.basename(paths[0])) };
    at = trimmed.lastIndexOf(marker, at - 1);
  }
  return { said: text };
}

// Fixed protocol wrappers pipi prepends or wraps around a prompt. They are
// addressing/context for the agent, never the words a session is titled by.
// The app side keeps the same reading in `lib/doc-wire.ts`.
const PERSONA_WRAPPER = /^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/;
const CAPABILITIES_UPDATE_WRAPPER = /^<pipi-capabilities-update\b[^>]*>[\s\S]*?<\/pipi-capabilities-update>\s*/;
const MEMORY_CONTEXT_WRAPPER = /<pipi-memory-context\b[^>]*>[\s\S]*?<\/pipi-memory-context>\s*/g;
const MEMORY_CONTEXT_OPEN = /^\s*<pipi-memory-context\b[^>]*>\s*/;
const MEMORY_CONTEXT_CLOSE = /\s*<\/pipi-memory-context>\s*$/;
const MEMORY_CONTEXT_TRUNCATED = /^\s*<pipi-memory-context\b[^>]*$/;
const HANDOFF_WRAPPER = /^<conversation_handoff\b[^>]*>[\s\S]*?<\/conversation_handoff>\s*(?:User message:\n)?/;
const PIPI_MESSAGE_WRAPPER = /<pipi-message\b[^>]*>([\s\S]*?)<\/pipi-message>/g;
const PIPI_MESSAGE_OPEN = /^\s*<pipi-message\b[^>]*>\s*/;
const PIPI_MESSAGE_CLOSE = /\s*<\/pipi-message>\s*$/;
const PIPI_MESSAGE_TRUNCATED = /^\s*<pipi-message\b[^>]*$/;
const PIPI_EVENT_WRAPPER = /<pipi-event\b[^>]*>([\s\S]*?)<\/pipi-event>/g;
const PIPI_EVENT_OPEN = /^\s*<pipi-event\b[^>]*>\s*/;
const PIPI_EVENT_CLOSE = /\s*<\/pipi-event>\s*$/;
const PIPI_EVENT_TRUNCATED = /^\s*<pipi-event\b[^>]*$/;
const DOC_EDITOR_CONTEXT = /^<doc_editor_context\b[^>]*>[\s\S]*?<\/doc_editor_context>\s*/;
const DOC_EDITOR_CONTEXT_TRAILING = /\s*<doc_editor_context\b[^>]*>[\s\S]*?<\/doc_editor_context>\s*$/;
const PIPI_REPLY_WRAPPER = /^\s*<pipi-reply\b[^>]*>[\s\S]*?<\/pipi-reply>\s*/;

function withoutProtocolShells(text) {
  let out = text;
  for (let round = 0; round < 4; round++) {
    const before = out;
    out = out.replace(PERSONA_WRAPPER, "");
    out = out.replace(CAPABILITIES_UPDATE_WRAPPER, "");
    out = out.replace(MEMORY_CONTEXT_WRAPPER, "");
    out = out.replace(HANDOFF_WRAPPER, "");
    out = out.replace(PIPI_REPLY_WRAPPER, "");
    out = out.replace(PIPI_MESSAGE_WRAPPER, (_tag, body) => body.trim());
    // An automation's event (`renderEnvelope` in `triggers.mjs`) is titled by what it asks, not its tag.
    out = out.replace(PIPI_EVENT_WRAPPER, (_tag, body) => body.trim());
    out = out.replace(MEMORY_CONTEXT_OPEN, "").replace(MEMORY_CONTEXT_CLOSE, "");
    if (MEMORY_CONTEXT_TRUNCATED.test(out)) out = "";
    out = out.replace(PIPI_EVENT_OPEN, "").replace(PIPI_EVENT_CLOSE, "");
    if (PIPI_EVENT_TRUNCATED.test(out)) out = "";
    // An old index or external header may already have clipped the envelope
    // before its closing tag: still drop the protocol head and keep what body
    // survived rather than titling the session `<pipi-message from="…"`.
    out = out.replace(PIPI_MESSAGE_OPEN, "").replace(PIPI_MESSAGE_CLOSE, "");
    if (PIPI_MESSAGE_TRUNCATED.test(out)) out = "";
    out = out.replace(DOC_EDITOR_CONTEXT, "").replace(DOC_EDITOR_CONTEXT_TRAILING, "");
    if (out === before) break;
  }
  return out;
}

export function titleWords(text) {
  if (typeof text !== "string") return text;
  text = withoutProtocolShells(text);
  const { said: withoutAttach, first } = stripTrailingAttachments(text);
  const target = withoutAttach.trim() ? withoutAttach : first ?? text;
  if (!target.includes(' path="')) return target;
  const said = target.replace(DOC_BLOCK, "").trim();
  if (said) return said;
  return target.replace(/^\s*<(?:document|selection) path="[^"]*">\s*/, "").replace(/\s*<\/(?:document|selection)>[\s\S]*$/, "");
}

// The personal agent's fresh conversations open with its persona (`withPersona` in
// `sidecar/pipi-daemon.mjs`); the person's words follow it.
const PERSONA_PREFIX = /^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\n\n/;
const CAPABILITIES_UPDATE_PREFIX = /^<pipi-capabilities-update\b[^>]*>[\s\S]*?<\/pipi-capabilities-update>\n\n/;

function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return titleWords(content.replace(PERSONA_PREFIX, "").replace(CAPABILITIES_UPDATE_PREFIX, ""));
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") return titleWords(withoutImageNotes(block.text.replace(PERSONA_PREFIX, "").replace(CAPABILITIES_UPDATE_PREFIX, "")));
    }
  }
  return "";
}

const totalOf = (usage) => Number(usage?.totalTokens ?? usage?.total) || 0;

const ZERO = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

function addUsage(tokens, usage) {
  if (!usage || typeof usage !== "object") return 0;
  tokens.input += Number(usage.input) || 0;
  tokens.output += Number(usage.output) || 0;
  tokens.cacheRead += Number(usage.cacheRead) || 0;
  tokens.cacheWrite += Number(usage.cacheWrite) || 0;
  tokens.total += Number(usage.totalTokens ?? usage.total) || 0;
  return Number(usage.cost?.total) || 0;
}

/** Local YYYY-MM-DD for bucketing — the Usage page is read in the machine's timezone. */
function dayKey(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return undefined;
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function entryMs(entry) {
  const stamp = entry.timestamp ?? entry.message?.timestamp;
  if (typeof stamp === "number") return stamp;
  const ms = Date.parse(stamp || "");
  return Number.isNaN(ms) ? 0 : ms;
}

function blankEntry() {
  return {
    kind: "other",
    id: undefined,
    agent: undefined,
    name: undefined,
    firstMessage: "",
    messageCount: 0,
    created: 0,
    modified: 0,
    counted: false,
    user: 0,
    assistant: 0,
    toolCalls: 0,
    tokens: ZERO(),
    cost: 0,
    unpriced: 0,
    models: {},
    daily: {},
  };
}

function hashBytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Byte-boundary facts an append-only rescan needs; anything missing or mismatched means a full scan. */
function stampScan(entry, scan, stat) {
  entry.scanFormat = SCAN_FORMAT;
  entry.scannedSize = scan.bytes;
  entry.scanLineEnd = scan.bytes === 0 || scan.lastByte === 0x0a;
  entry.headerBytes = scan.headerBytes;
  entry.headerHash = scan.headerHash;
  entry.dev = stat.dev;
  entry.ino = stat.ino;
}

function cloneModels(models) {
  return Object.fromEntries(
    Object.entries(models ?? {}).map(([key, part]) => [
      key,
      {
        ...part,
        tokens: { ...(part.tokens ?? ZERO()) },
        unpricedTokens: { ...(part.unpricedTokens ?? ZERO()) },
      },
    ]),
  );
}

function cloneEntry(entry) {
  const copy = {
    ...entry,
    tokens: { ...(entry.tokens ?? ZERO()) },
    models: cloneModels(entry.models),
    daily: Object.fromEntries(
      Object.entries(entry.daily ?? {}).map(([day, part]) => [
        day,
        {
          ...part,
          tokenTotals: { ...(part.tokenTotals ?? ZERO()) },
          models: cloneModels(part.models),
          hours: Object.fromEntries(Object.entries(part.hours ?? {}).map(([h, v]) => [h, [...v]])),
        },
      ]),
    ),
  };
  if (entry.readIndex) {
    copy.readIndex = {
      ...entry.readIndex,
      ring: entry.readIndex.ring.map((item) => ({ ...item })),
      assistants: entry.readIndex.assistants.map((item) => ({ ...item })),
    };
  }
  return copy;
}

function ensureDaily(entry, day) {
  let d = entry.daily[day];
  if (!d) {
    d = { tokens: 0, cost: 0, unpriced: 0, user: 0, assistant: 0, toolCalls: 0, tokenTotals: ZERO(), models: {}, hours: {} };
    entry.daily[day] = d;
  }
  return d;
}

function markHour(d, hour) {
  if (hour === undefined) return undefined;
  const hours = (d.hours ??= {});
  return (hours[hour] ??= [0, 0, 0]);
}

function foldModelPart(models, provider, model, usage, forceUnpriced) {
  const partTokens = totalOf(usage);
  const partCost = Number(usage.cost?.total) || 0;
  if (!partTokens && !partCost) return;
  const key = model ? `${provider || ""}·${model}` : "·unknown";
  const bucket = models[key] ?? {
    provider: provider || "",
    model: model || "",
    tokens: ZERO(),
    unpricedTokens: ZERO(),
    cost: 0,
    unpriced: 0,
    messages: 0,
  };
  models[key] = bucket;
  bucket.cost += addUsage(bucket.tokens, usage);
  if (partCost <= 0 && (forceUnpriced || partTokens > 0)) {
    addUsage(bucket.unpricedTokens, usage);
    bucket.unpriced += partTokens;
  }
  bucket.messages++;
}

function touchUsage(entry, usage, provider, model, unread, day, hour) {
  if (!usage || typeof usage !== "object" || unread) return;
  entry.counted = true;
  const cost = addUsage(entry.tokens, usage);
  const totalTokens = totalOf(usage);
  const forceUnpriced = Boolean(usage.unpriced);
  const usageUnpriced = cost <= 0 && (forceUnpriced || totalTokens > 0) ? totalTokens : 0;
  entry.cost += cost;
  entry.unpriced += usageUnpriced;
  const named = Array.isArray(usage.models) ? usage.models.filter((part) => part && typeof part.model === "string" && part.model) : [];
  const parts = named.length
    ? named.map((part) => ({ model: part.model, usage: { ...part, cost: { total: Number(part.cost) || 0 } } }))
    : [{ model, usage }];
  for (const part of parts) {
    foldModelPart(entry.models, provider, part.model, part.usage, forceUnpriced);
  }
  if (day) {
    const d = ensureDaily(entry, day);
    addUsage(d.tokenTotals, usage);
    d.tokens += totalTokens;
    d.cost += cost;
    d.unpriced += usageUnpriced;
    if ((totalTokens > 0 || cost > 0) && hour !== undefined) {
      const bucket = markHour(d, hour);
      bucket[0] += totalTokens;
      bucket[1] += cost;
      bucket[2] += usageUnpriced;
    }
    for (const part of parts) {
      foldModelPart(d.models, provider, part.model, part.usage, forceUnpriced);
    }
  }
}

/** Folds one parsed non-header record into `entry`, exactly as a full scan does. */
function foldRecord(entry, record, isPi, unread) {
  // The list view: name, first message, message count, and the conversation's
  // last-message time (`modified` — not the file's mtime, which non-message
  // rewrites also advance).
  if (isPi) {
    if (record.type === "session_info" && record.name) entry.name = detachString(record.name);
    if (record.type === "message") {
      entry.messageCount++;
      if (!entry.firstMessage && record.message?.role === "user") {
        entry.firstMessage = clip(messageText(record.message));
        if (entry.titleFirstMessage === undefined) {
          const title = clippedTitle(titleScanText(record.message));
          if (title) entry.titleFirstMessage = title;
        }
      }
      const at = Date.parse(record.timestamp || "");
      if (at > entry.modified) entry.modified = at;
    }
  } else {
    const at = record?.type === "message" ? record.message?.timestamp : undefined;
    if (typeof at === "number" && at > entry.modified) entry.modified = at;
  }
  // The usage view, exactly `usage-stats.mjs`'s fold.
  const ms = entryMs(record);
  const day = dayKey(ms);
  const hour = ms > 0 ? new Date(ms).getHours() : undefined;
  switch (record.type) {
    case "message": {
      const message = record.message;
      if (message?.role === "user") {
        entry.user++;
        entry.counted = true;
        if (day) {
          const d = ensureDaily(entry, day);
          d.user++;
          markHour(d, hour);
        }
      } else if (message?.role === "assistant") {
        entry.assistant++;
        const calls = Array.isArray(message.content) ? message.content.filter((b) => b?.type === "toolCall").length : 0;
        touchUsage(entry, message.usage, message.provider, message.model, unread, day, hour);
        entry.toolCalls += calls;
        if (day) {
          const d = ensureDaily(entry, day);
          d.assistant++;
          d.toolCalls += calls;
          markHour(d, hour);
        }
      } else if (message?.role === "toolResult" && message.usage) {
        touchUsage(entry, message.usage, message.provider, message.model, unread, day, hour);
      }
      break;
    }
    case "usage":
    case "compaction":
    case "branch_summary":
      touchUsage(entry, record.usage, record.provider, record.model, unread, day, hour);
      break;
  }
}

// ── Read ring ───────────────────────────────────────────────────────────────
//
// `session_read` should not parse a whole transcript to answer with its last
// message.  A full scan already visits every line, so it records the byte
// offset/length of the last displayed user/assistant messages (and the last
// twelve assistant texts) for free; a later read preads only those lines.
// The ring is a cache: offsets are trusted only while `scannedSize` matches the
// `(size, mtimeMs)` entry that produced them.

const ATTACHMENT_BLOCK_TYPES = new Set(["image", "resource", "resource_link", "presented_media"]);

/**
 * A user timestamp the edit overlay compares with `===`.  Canonical ISO
 * strings round-trip through milliseconds, so store them as one number; any
 * other value (a numeric timestamp, an offset-form string) is boxed to keep
 * its exact type.  This is a large share of the ring's bytes.
 */
function packStamp(value) {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && new Date(ms).toISOString() === value) return ms;
    return [value];
  }
  return [value];
}

function unpackStamp(value) {
  if (Array.isArray(value)) return value[0];
  if (typeof value === "number") return new Date(value).toISOString();
  return value;
}

/** The prompt text the way `session_read` reads it: every text block, LF-joined. */
function userTextOf(content, persona = false) {
  if (typeof content === "string") return persona ? stripPersonaContext(content) : content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text);
  if (!parts.length) return undefined;
  const text = parts.join("\n");
  return persona ? stripPersonaContext(text) : text;
}

/** The assistant text `session_read` displays: every text block, LF-joined. */
function assistantTextOf(content) {
  if (!Array.isArray(content)) return undefined;
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
}

/** Whether a message can display an attachment even without prose. */
function attachmentishContent(content) {
  if (typeof content === "string") return content.includes("<attachment ");
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (ATTACHMENT_BLOCK_TYPES.has(block.type)) return true;
    if (block.type === "text" && typeof block.text === "string" && block.text.includes("<attachment ")) return true;
  }
  return false;
}

/** The first-user reading `scanFileTitle` uses: every text block, space-joined, then titleWords. */
function titleScanText(message) {
  const content = message?.content;
  if (Array.isArray(content)) return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join(" ");
  return typeof content === "string" ? content : "";
}

function clippedTitle(text) {
  const title = typeof text === "string" ? clipTo(titleWords(text).replace(/\s+/g, " ").trim(), 48) : "";
  if (!title) return undefined;
  return detachString(title);
}

function newReadIndex() {
  return {
    format: READ_INDEX_FORMAT,
    scannedSize: 0,
    ring: [],
    assistants: [],
    truncated: false,
    count: 0,
    summary: "",
    summaryFound: false,
  };
}

function foldReadIndex(index, record, offset, length, state) {
  if (record?.type !== "message" || !record.message) return;
  const message = record.message;
  index.count++;
  if (message.role === "user") {
    state.userAt = message.timestamp;
    index.lastUserAt = packStamp(message.timestamp);
  }
  if (!index.summaryFound && message.role === "user") {
    const text = userTextOf(message.content);
    const cleaned = typeof text === "string" ? titleWords(text) : undefined;
    if (typeof cleaned === "string" && cleaned.trim()) {
      index.summary = clipDetached(cleaned, 120);
      index.summaryFound = true;
    }
  }
  const attach = attachmentishContent(message.content);
  if (message.role === "assistant") {
    const text = assistantTextOf(message.content);
    const shown = typeof text === "string" && Boolean(text.trim());
    if (shown) {
      index.assistants.unshift({ o: offset, l: length, userAt: packStamp(state.userAt) });
      if (index.assistants.length > ASSISTANT_LIMIT) index.assistants.pop();
    }
    if (shown || attach) {
      index.ring.push({ o: offset, l: length, role: "assistant", userAt: packStamp(state.userAt) });
      if (index.ring.length > RING_LIMIT) {
        index.ring.shift();
        index.truncated = true;
      }
    }
    return;
  }
  if (message.role === "user") {
    const text = userTextOf(message.content);
    const shown = typeof text === "string" && Boolean(text.trim()) && !text.startsWith("<pipi-message");
    if (shown || attach) {
      index.ring.push({ o: offset, l: length, role: "user", userAt: packStamp(state.userAt) });
      if (index.ring.length > RING_LIMIT) {
        index.ring.shift();
        index.truncated = true;
      }
    }
  }
}

// Transcript scans use one fixed window per file. Lines contained in that window
// are exposed as zero-copy subviews valid only until their callback returns; a
// line crossing the window is assembled into its own bounded line allocation.
const STREAM_SCAN_CHUNK_BYTES = 128 * 1024;

/**
 * LF-only streaming line cursor over an open file (INV-13): a line ends at
 * 0x0a, nowhere else, and byte offsets are absolute positions in the file.
 * Returns `undefined` when a read fails; callback errors propagate unchanged.
 */
async function streamJsonlLines(handle, { start = 0, end = Number.POSITIVE_INFINITY, onLine } = {}) {
  const first = Math.max(0, Number(start) || 0);
  const limit = Number.isFinite(end) ? Math.max(first, end) : Number.POSITIVE_INFINITY;
  const chunk = Buffer.allocUnsafe(STREAM_SCAN_CHUNK_BYTES);
  let position = first;
  let lineStart = first;
  let bytes = 0;
  let lastByte;
  let parts = [];
  let partsLength = 0;

  const copyPiece = (source, from, to) => {
    const length = to - from;
    if (length <= 0) return;
    const piece = Buffer.allocUnsafe(length);
    source.copy(piece, 0, from, to);
    parts.push(piece);
    partsLength += length;
  };

  const takeLine = (source, from, to) => {
    if (partsLength === 0) return source.subarray(from, to);
    copyPiece(source, from, to);
    const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLength);
    parts = [];
    partsLength = 0;
    return line;
  };

  while (position < limit) {
    const wanted = Math.min(chunk.length, limit - position);
    let bytesRead = 0;
    try {
      ({ bytesRead } = await handle.read(chunk, 0, wanted, position));
    } catch {
      return undefined;
    }
    if (!bytesRead) break;
    const base = position;
    position += bytesRead;
    bytes += bytesRead;
    lastByte = chunk[bytesRead - 1];
    let cursor = 0;
    while (cursor < bytesRead) {
      const newline = chunk.indexOf(0x0a, cursor);
      if (newline < 0 || newline >= bytesRead) break;
      const buf = takeLine(chunk, cursor, newline);
      const offset = lineStart;
      lineStart = base + newline + 1;
      cursor = newline + 1;
      await onLine({ buf, offset });
    }
    if (cursor < bytesRead) copyPiece(chunk, cursor, bytesRead);
  }
  if (partsLength > 0) {
    const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLength);
    await onLine({ buf, offset: lineStart });
  }
  return { bytes, lastByte, endPosition: position };
}

/**
 * Backward LF-only line cursor over a byte range.  It exists for the sparse
 * "last valid record" lookups that used to be reverse byte searches over a
 * whole-file buffer: candidates are still materialized one line at a time,
 * while the fixed read window moves backward.  `onLine` may return true to stop.
 */
async function streamJsonlLinesReverse(handle, { start = 0, end = 0, onLine } = {}) {
  const first = Math.max(0, Number(start) || 0);
  const limit = Math.max(first, Number(end) || 0);
  if (limit <= first) return { bytes: 0, stopped: false };
  const chunk = Buffer.allocUnsafe(STREAM_SCAN_CHUNK_BYTES);
  let parts = [];
  let partsLength = 0;

  const prependPiece = (source, from, to) => {
    const length = to - from;
    if (length <= 0) return;
    const piece = Buffer.allocUnsafe(length);
    source.copy(piece, 0, from, to);
    parts.unshift(piece);
    partsLength += length;
  };

  const takeParts = () => {
    const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLength);
    parts = [];
    partsLength = 0;
    return line;
  };

  const takeFollowingLine = (source, from, to) => {
    if (partsLength === 0) return source.subarray(from, to);
    const length = to - from;
    if (!length) return takeParts();
    const head = Buffer.allocUnsafe(length);
    source.copy(head, 0, from, to);
    const line = Buffer.concat([head, ...parts], length + partsLength);
    parts = [];
    partsLength = 0;
    return line;
  };

  let rangeEnd = limit;
  while (rangeEnd > first) {
    const size = Math.min(chunk.length, rangeEnd - first);
    const readPosition = rangeEnd - size;
    let filled = 0;
    try {
      while (filled < size) {
        const { bytesRead } = await handle.read(chunk, filled, size - filled, readPosition + filled);
        if (!bytesRead) break;
        filled += bytesRead;
      }
    } catch {
      return undefined;
    }
    if (filled !== size) return undefined;

    let segmentEnd = size;
    let cursor = size - 1;
    while (cursor >= 0) {
      const newline = chunk.lastIndexOf(0x0a, cursor);
      if (newline < 0) break;
      const from = newline + 1;
      const lineAtEof = readPosition + newline === limit - 1 && from === segmentEnd && partsLength === 0;
      if (!lineAtEof) {
        const buf = takeFollowingLine(chunk, from, segmentEnd);
        if ((await onLine({ buf, offset: readPosition + from })) === true) return { bytes: limit - first, stopped: true };
      }
      segmentEnd = newline;
      cursor = newline - 1;
    }
    if (segmentEnd > 0) prependPiece(chunk, 0, segmentEnd);
    rangeEnd = readPosition;
  }

  const buf = partsLength ? takeParts() : Buffer.alloc(0);
  if ((await onLine({ buf, offset: first })) === true) return { bytes: limit - first, stopped: true };
  return { bytes: limit - first, stopped: false };
}

export async function piRecordedChoices(file, needModel) {
  const handle = await openForRead(file);
  if (!handle) throw new Error("Cannot read Pi session choices");
  try {
    const recorded = {};
    let parentId;
    const scan = await streamJsonlLinesReverse(handle, {
      end: (await handle.stat()).size,
      onLine({ buf }) {
        if (parentId && !buf.includes(parentId)) return;
        if (!buf.includes('"parentId"') && !buf.includes('"model_change"') && !buf.includes('"thinking_level_change"')) return;
        let entry;
        try { entry = JSON.parse(buf.toString("utf8")); } catch { return; }
        if (parentId && entry?.id !== parentId) return;
        if (entry?.id && entry.type !== "session") parentId = entry.parentId;
        if (entry?.type === "model_change") recorded.model ??= { provider: entry.provider, id: entry.modelId };
        if (entry?.type === "thinking_level_change") recorded.thinking ??= entry.thinkingLevel;
        return parentId === null || Boolean(recorded.thinking && (!needModel || recorded.model));
      },
    });
    if (!scan) throw new Error("Cannot verify Pi session choices");
    return recorded;
  } finally {
    await handle.close();
  }
}

function newScanFacts() {
  return { lines: 0, headerBytes: 0, headerHash: hashBytes(Buffer.alloc(0)) };
}

function noteScanLine(facts, buf) {
  if (facts.lines++ !== 0) return;
  facts.headerBytes = buf.length;
  facts.headerHash = hashBytes(buf);
}

/**
 * Reads one `*.jsonl` into the shared entry: `kind` `"pi"` / `"external"` /
 * `"other"`. The usage fields fold the file's own lines only — the caller
 * merges them across files. Returns `undefined` when the file cannot be read
 * at all (not cached — a transient failure re-tries next run).
 */
export async function scanSessionFile(full, stat) {
  const entry = blankEntry();
  entry.size = stat.size;
  entry.mtimeMs = stat.mtimeMs;
  entry.scan = "full";
  entry.usageFold = USAGE_FOLD;
  const facts = newScanFacts();
  let header;
  let headerSeen = false;
  let headerInvalid = false;
  let isPi = false;
  let isExternal = false;
  let unread = false;
  let nonEmpty = 0;
  // Fold the ring regardless of size and publish it only when the scanned byte
  // count crosses the threshold: the old whole-file reader decided from the
  // bytes it actually read, not from the earlier stat snapshot.
  const readIndex = newReadIndex();
  const readState = { userAt: undefined };
  const handle = await fsp.open(full, "r").catch(() => undefined);
  if (!handle) return undefined;
  let scanned;
  try {
    scanned = await streamJsonlLines(handle, {
      onLine: ({ buf, offset }) => {
        noteScanLine(facts, buf);
        if (!buf.length) return;
        nonEmpty++;
        if (!headerSeen) {
          headerSeen = true;
          try {
            header = JSON.parse(buf.toString("utf8"));
          } catch {
            headerInvalid = true;
            return;
          }
          isPi = header?.type === "session";
          isExternal = header?.type === "pipi_external_session";
          if (!isPi && !isExternal) {
            headerInvalid = true;
            return;
          }
          entry.kind = isPi ? "pi" : "external";
          entry.agent = isPi ? "pi" : header.agentId || header.driver || undefined;
          entry.id = header.id || path.basename(full, ".jsonl").replace(/\.pipi-agent$/, "");
          // Before version 2 an external session's messages carried a running total, not their own usage.
          unread = isExternal && (typeof header.version === "number" ? header.version : 1) < 2;
          entry.scanUsageUnread = unread;
          if (isPi) {
            entry.created = Date.parse(header.timestamp || "") || stat.birthtimeMs || Date.now();
            entry.modified = Date.parse(header.timestamp || "") || 0;
            entry.firstMessage = "";
          } else {
            entry.created = header.created || Date.now();
            entry.modified = 0;
            entry.name = detachString(header.name);
            entry.firstMessage = clip(titleWords(String(header.firstMessage ?? "")));
          }
          return;
        }
        if (headerInvalid) return;
        let record;
        try {
          record = JSON.parse(buf.toString("utf8"));
        } catch {
          return;
        }
        foldRecord(entry, record, isPi, unread);
        foldReadIndex(readIndex, record, offset, buf.length, readState);
      },
    });
    if (!scanned) return undefined;
    stampScan(entry, { ...scanned, headerBytes: facts.headerBytes, headerHash: facts.headerHash }, stat);
  } finally {
    await handle.close().catch(() => undefined);
  }
  if (!headerSeen || headerInvalid) return entry;
  if (scanned.bytes >= READ_INDEX_MIN_BYTES) {
    readIndex.scannedSize = scanned.bytes;
    entry.readIndex = readIndex;
  }
  if (isExternal) entry.messageCount = Math.max(0, nonEmpty - 1);
  entry.scanModified = entry.modified;
  entry.scanVolatileModified = isPi ? !Date.parse(header.timestamp || "") && !stat.birthtimeMs : !header.modified && !header.created;
  if (isPi) entry.modified = Math.round(entry.modified) || entry.created;
  else entry.modified = Math.round(entry.modified) || header.modified || header.created || Date.now();
  return entry;
}

async function readBytesAt(handle, length, position) {
  const bytes = Buffer.alloc(length);
  const { bytesRead } = await handle.read(bytes, 0, length, position);
  return bytesRead === length ? bytes : undefined;
}

/**
 * Tries the append-only fast path for a cached session: validate the immutable
 * header and the byte boundary at the previous EOF, then fold only complete
 * lines in `(prior.scannedSize, stat.size]`. Any doubt returns `undefined` and
 * the caller falls back to a full scan, so a rewritten or partially written
 * file never produces a merged approximation.  The read ring describes the
 * exact same byte boundary, so its older offsets stay valid.
 */
async function scanAppendedSessionFile(full, stat, prior) {
  if (prior?.kind !== "pi" && prior?.kind !== "external") return undefined;
  if (prior.scanFormat !== SCAN_FORMAT) return undefined;
  if (!Number.isSafeInteger(prior.scannedSize) || prior.scannedSize <= 0 || stat.size <= prior.scannedSize) return undefined;
  if (prior.scanLineEnd !== true || prior.scanVolatileModified === true) return undefined;
  if (!Number.isSafeInteger(prior.headerBytes) || prior.headerBytes < 0 || typeof prior.headerHash !== "string" || !prior.headerHash) return undefined;
  if (prior.scannedSize < prior.headerBytes + 1) return undefined;
  if (prior.ino && stat.ino && prior.ino !== stat.ino) return undefined;
  if (prior.dev && stat.dev && prior.dev !== stat.dev) return undefined;
  let readIndex;
  if (prior.readIndex) {
    if (prior.readIndex.format !== READ_INDEX_FORMAT || prior.readIndex.scannedSize !== prior.scannedSize) return undefined;
    readIndex = {
      ...prior.readIndex,
      ring: prior.readIndex.ring.map((item) => ({ ...item })),
      assistants: prior.readIndex.assistants.map((item) => ({ ...item })),
    };
  } else if (stat.size >= READ_INDEX_MIN_BYTES) {
    // Crossing the ring threshold needs the earlier lines to seed the ring.
    return undefined;
  }

  const handle = await fsp.open(full, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const previous = await readBytesAt(handle, 1, prior.scannedSize - 1);
    if (!previous || previous[0] !== 0x0a) return undefined;

    const headerProbe = await readBytesAt(handle, prior.headerBytes + 1, 0);
    if (!headerProbe || headerProbe[prior.headerBytes] !== 0x0a) return undefined;
    if (hashBytes(headerProbe.subarray(0, prior.headerBytes)) !== prior.headerHash) return undefined;

    const tailLength = stat.size - prior.scannedSize;
    const finalByte = await readBytesAt(handle, 1, stat.size - 1);
    if (!finalByte || finalByte[0] !== 0x0a) return undefined;

    const isPi = prior.kind === "pi";
    const entry = cloneEntry(prior);
    const fallbackModified = entry.modified;
    entry.modified = Number.isFinite(prior.scanModified) ? prior.scanModified : 0;
    const readState = { userAt: unpackStamp(readIndex?.lastUserAt) };
    let appendedLines = 0;
    const scanned = await streamJsonlLines(handle, {
      start: prior.scannedSize,
      end: stat.size,
      onLine: ({ buf, offset }) => {
        if (!buf.length) return;
        const record = JSON.parse(buf.toString("utf8"));
        appendedLines++;
        foldRecord(entry, record, isPi, prior.scanUsageUnread === true);
        if (readIndex) foldReadIndex(readIndex, record, offset, buf.length, readState);
      },
    });
    if (!scanned || scanned.bytes !== tailLength) return undefined;
    if (!isPi) entry.messageCount = Math.max(0, Number(entry.messageCount) || 0) + appendedLines;

    entry.size = stat.size;
    entry.mtimeMs = stat.mtimeMs;
    entry.scannedSize = stat.size;
    entry.scanLineEnd = true;
    entry.dev = stat.dev;
    entry.ino = stat.ino;
    entry.scanModified = entry.modified;
    entry.modified = Math.round(entry.modified) || fallbackModified;
    if (readIndex) {
      readIndex.scannedSize = stat.size;
      entry.readIndex = readIndex;
    }
    return entry;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// ── Listing scan ────────────────────────────────────────────────────────────
//
// The list view needs a title, a count, and the conversation's last time — not
// the token/model/daily fold.  One pass over the bytes counts message records
// exactly, while only the sparse `session_info`/`user` lines are parsed.  The
// full usage fold stays in `scanSessionFile`; `usage-stats.mjs` upgrades a
// light entry on demand.

function messageTimestampMs(buf) {
  const messageAt = buf.indexOf(MESSAGE_MARKER);
  const head = messageAt >= 0 ? buf.subarray(0, messageAt) : buf;
  const at = head.indexOf(TIMESTAMP_MARKER);
  if (at < 0) return undefined;
  let quote = at + TIMESTAMP_MARKER.length;
  while (quote < head.length && head[quote] !== 0x22 && head[quote] !== 0x7b) quote++;
  if (head[quote] !== 0x22) return undefined;
  let end = quote + 1;
  while (end < head.length) {
    if (head[end] === 0x5c) {
      end += 2;
      continue;
    }
    if (head[end] === 0x22) break;
    end++;
  }
  if (head[end] !== 0x22) return undefined;
  try {
    const stamp = JSON.parse(head.subarray(quote, end + 1).toString("utf8"));
    const ms = Date.parse(stamp || "");
    return Number.isNaN(ms) ? 0 : ms;
  } catch {
    return undefined;
  }
}

function endsWithObject(buf) {
  let end = buf.length - 1;
  while (end >= 0 && (buf[end] === 0x20 || buf[end] === 0x09 || buf[end] === 0x0d)) end--;
  if (end < 0 || buf[end] !== 0x7d) return false;
  // A trailing comma or a missing value (`{"a":1,}`, `{"a":}`) is not a valid
  // record; let the JSON.parse fallback reject it instead of counting it.
  let before = end - 1;
  while (before >= 0 && (buf[before] === 0x20 || buf[before] === 0x09 || buf[before] === 0x0d)) before--;
  return before < 0 || (buf[before] !== 0x2c && buf[before] !== 0x3a);
}

/**
 * The listing half of `scanSessionFile`: same `kind` / `id` / `agent` /
 * `name` / `firstMessage` / `messageCount` / `created` / `modified`, without
 * parsing every message for its usage.  A head window finds the opening user
 * message, a reverse marker finds the last rename, and one byte pass counts
 * Pi's canonical message-record lines.  `titleFirstMessage` carries exactly
 * the title `scanFileTitle` would read from the opening user message.
 */
export async function scanSessionListFile(full, stat) {
  const entry = blankEntry();
  entry.size = stat.size;
  entry.mtimeMs = stat.mtimeMs;
  entry.scan = "light";
  const facts = newScanFacts();
  let header;
  let headerSeen = false;
  let headerInvalid = false;
  let isPi = false;
  let isExternal = false;
  let nonEmpty = 0;
  let physicalLine = 0;
  let count = 0;
  let lastMessageSeen = false;
  let lastPiTimestamp;
  let lastExternalTimestamp;
  const handle = await fsp.open(full, "r").catch(() => undefined);
  if (!handle) return undefined;
  let scanned;
  try {
    scanned = await streamJsonlLines(handle, {
      onLine: ({ buf, offset }) => {
        const lineIndex = physicalLine++;
        noteScanLine(facts, buf);
        if (lineIndex === 0) {
          headerSeen = true;
          if (buf.length) nonEmpty++;
          try {
            header = JSON.parse(buf.toString("utf8"));
          } catch {
            headerInvalid = true;
            return;
          }
          isPi = header?.type === "session";
          isExternal = header?.type === "pipi_external_session";
          if (!isPi && !isExternal) {
            headerInvalid = true;
            return;
          }

          entry.kind = isPi ? "pi" : "external";
          entry.agent = isPi ? "pi" : header.agentId || header.driver || undefined;
          entry.id = header.id || path.basename(full, ".jsonl").replace(/\.pipi-agent$/, "");
          const unread = isExternal && (typeof header.version === "number" ? header.version : 1) < 2;
          entry.scanUsageUnread = unread;
          if (isPi) {
            entry.created = Date.parse(header.timestamp || "") || stat.birthtimeMs || Date.now();
            entry.modified = Date.parse(header.timestamp || "") || 0;
            entry.firstMessage = "";
          } else {
            entry.created = header.created || Date.now();
            entry.modified = 0;
            entry.name = detachString(header.name);
            entry.firstMessage = clip(titleWords(String(header.firstMessage ?? "")));
          }
          return;
        }
        if (!buf.length) return;
        nonEmpty++;
        if (headerInvalid) return;

        // The opening user message lives in the first 64 KB; a first turn beyond it
        // is the one shape where the exact answer is the whole-file fold.  A line
        // counts when it starts inside the window, however long the line itself is.
        if (isPi && offset < LIST_HEAD_BYTES && (entry.firstMessage === "" || entry.titleFirstMessage === undefined)) {
          if (buf.indexOf(ROLE_USER_MARKER) >= 0) {
            let record;
            try {
              record = JSON.parse(buf.toString("utf8"));
            } catch {}
            if (record?.type === "message" && record.message?.role === "user") {
              if (!entry.firstMessage) entry.firstMessage = clip(messageText(record.message));
              if (entry.titleFirstMessage === undefined) {
                const title = clippedTitle(titleScanText(record.message));
                if (title) entry.titleFirstMessage = title;
              }
            }
          }
        }

        // One byte-line pass counts the canonical Pi record lines; the trailing
        // `}` check keeps a torn/corrupt last record out of the count, exactly
        // like JSON.parse, while malformed object-looking rows keep the old count.
        if (buf.indexOf(MESSAGE_PREFIX) === 0) {
          if (endsWithObject(buf)) count++;
          else {
            try {
              if (JSON.parse(buf.toString("utf8"))?.type === "message") count++;
            } catch {}
          }
        }
      },
    });
    if (!scanned) return undefined;
    stampScan(entry, { ...scanned, headerBytes: facts.headerBytes, headerHash: facts.headerHash }, stat);
    if (!headerSeen || headerInvalid) return entry;

    if (isPi && (!entry.firstMessage || entry.titleFirstMessage === undefined) && scanned.bytes > LIST_HEAD_BYTES) {
      const exact = await scanSessionFile(full, stat);
      if (!exact) return entry;
      exact.scan = "light";
      return exact;
    }

    // The two sparse EOF lookups remain reverse scans: only candidate lines are
    // parsed, never every message in a multi-megabyte listing pass.
    let needRename = isPi;
    let needMessage = true;
    const reversed = await streamJsonlLinesReverse(handle, {
      end: scanned.bytes,
      onLine: ({ buf }) => {
        if (needRename && buf.indexOf(SESSION_INFO_PREFIX) === 0) {
          try {
            const record = JSON.parse(buf.toString("utf8"));
            if (record?.type === "session_info" && record.name) {
              entry.name = detachString(record.name);
              needRename = false;
            }
          } catch {}
        }
        if (needMessage && buf.indexOf(MESSAGE_PREFIX) === 0) {
          try {
            const record = JSON.parse(buf.toString("utf8"));
            if (record?.type === "message") {
              lastMessageSeen = true;
              lastPiTimestamp = record.timestamp;
              lastExternalTimestamp = record.message?.timestamp;
              needMessage = false;
            }
          } catch {}
        }
        return needRename || needMessage ? undefined : true;
      },
    });
    if (!reversed) return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }

  let modified = entry.modified;
  if (lastMessageSeen) {
    if (isPi) {
      const stamp = Date.parse(lastPiTimestamp || "");
      if (stamp > modified) modified = stamp;
    } else {
      const stamp = lastExternalTimestamp;
      if (typeof stamp === "number" && stamp > modified) modified = stamp;
    }
  }

  if (isPi) entry.messageCount = count;
  else {
    // External counts every non-header line, usage records included.
    entry.messageCount = Math.max(0, nonEmpty - 1);
  }
  entry.scanModified = modified;
  entry.scanVolatileModified = isPi ? !Date.parse(header.timestamp || "") && !stat.birthtimeMs : !header.modified && !header.created;
  if (isPi) entry.modified = Math.round(modified) || entry.created;
  else entry.modified = Math.round(modified) || header.modified || header.created || Date.now();
  return entry;
}

// ── Bounded scan pipeline, worker pool included ─────────────────────────────

/** Runs `fn` over `items` with at most `limit` in flight; output keeps input order. */
export async function mapLimit(items, limit, fn) {
  const list = items ?? [];
  const out = new Array(list.length);
  if (!list.length) return out;
  const width = Math.max(1, Math.min(Math.floor(Number(limit) || 1), list.length));
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (true) {
        const at = next++;
        if (at >= list.length) return;
        out[at] = await fn(list[at], at);
      }
    }),
  );
  return out;
}

/** The few stat facts a scan reads. Plain data, so a worker can take it as-is. */
function scanStat(stat) {
  return { size: stat.size, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs, dev: stat.dev, ino: stat.ino };
}

/** One scan plan: the append fast path when a cached entry still fits, else a full/light read. */
async function scanPlannedFile(plan) {
  let entry;
  if (plan.append) entry = await scanAppendedSessionFile(plan.file, plan.stat, plan.prior);
  if (!entry) entry = plan.mode === "light" ? await scanSessionListFile(plan.file, plan.stat) : await scanSessionFile(plan.file, plan.stat);
  return entry;
}

let scanPool;
let scanPoolDisabled = false;
const scanWorkerStats = { created: 0, jobs: 0, chunks: 0, fallbacks: 0 };

/** What the pool has actually done in this process — the tests assert on it. */
export function scanWorkerDiagnostics() {
  return {
    ...scanWorkerStats,
    alive: scanPool ? scanPool.workers.filter((slot) => slot.alive).length : 0,
    pending: scanPool ? scanPool.queue.length : 0,
  };
}

/** `min(4, max(2, availableParallelism() - 1))`: leave the main thread a core. */
function scanWorkerSize() {
  let cpus = 4;
  try {
    cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  } catch {}
  return Math.min(4, Math.max(2, (Number(cpus) || 4) - 1));
}

/**
 * The lazily built pool. Workers are `unref()`ed while idle, so a CLI or a
 * `node --test` process never waits on them, and an idle timer terminates them
 * instead of leaking a V8 isolate for a one-shot scan.
 */
function ensureScanPool() {
  if (scanPool) return scanPool;
  if (scanPoolDisabled || process.env.PIPI_SESSION_INDEX_WORKERS === "0") return undefined;
  const pool = { workers: [], queue: [], dead: false, idleTimer: undefined };
  const fault = process.env.PIPI_SESSION_INDEX_WORKER_FAULT === "1";
  try {
    for (let at = 0; at < scanWorkerSize(); at++) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { pipiSessionScanWorker: true, fault } });
      const slot = { worker, alive: true, busy: false, job: undefined, chunk: undefined, id: 0, watchdog: undefined };
      worker.on("message", (message) => onScanWorkerMessage(pool, slot, message));
      worker.on("error", () => failScanPool(pool));
      worker.on("exit", () => {
        if (!pool.dead) failScanPool(pool);
      });
      worker.unref();
      pool.workers.push(slot);
      scanWorkerStats.created++;
    }
  } catch {
    for (const slot of pool.workers) slot.worker.terminate().catch(() => undefined);
    scanPoolDisabled = true;
    return undefined;
  }
  scanPool = pool;
  return pool;
}

function scanWorkerIdleMs() {
  const raw = Number(process.env.PIPI_SESSION_INDEX_WORKER_IDLE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : SCAN_WORKER_IDLE_MS;
}

function clearScanPoolIdle(pool) {
  if (pool.idleTimer) {
    clearTimeout(pool.idleTimer);
    pool.idleTimer = undefined;
  }
}

function armScanPoolIdle(pool) {
  if (pool.dead) return;
  clearScanPoolIdle(pool);
  if (pool.queue.length || pool.workers.some((slot) => slot.busy)) return;
  pool.idleTimer = setTimeout(() => {
    pool.idleTimer = undefined;
    if (pool.dead || pool.queue.length || pool.workers.some((slot) => slot.busy)) return;
    if (scanPool === pool) void closeScanWorkerPool();
  }, scanWorkerIdleMs());
  pool.idleTimer.unref?.();
}

function settleScanSlot(pool, slot) {
  if (slot.watchdog) {
    clearTimeout(slot.watchdog);
    slot.watchdog = undefined;
  }
  slot.busy = false;
  slot.job = undefined;
  slot.chunk = undefined;
  if (slot.alive) slot.worker.unref();
}

function onScanWorkerMessage(pool, slot, message) {
  if (!slot.busy || !message || message.id !== slot.id) return;
  const { job, chunk } = slot;
  settleScanSlot(pool, slot);
  const results = Array.isArray(message.results) ? message.results : [];
  for (let at = 0; at < chunk.items.length; at++) job.results[chunk.offset + at] = results[at] ?? undefined;
  job.done++;
  if (job.done >= job.chunks.length) {
    const queued = pool.queue.indexOf(job);
    if (queued >= 0) pool.queue.splice(queued, 1);
    job.resolve(job.results);
  }
  pumpScanPool(pool);
  armScanPoolIdle(pool);
}

function pumpScanPool(pool) {
  if (pool.dead) return;
  if (pool.queue.length) clearScanPoolIdle(pool);
  while (true) {
    const slot = pool.workers.find((item) => item.alive && !item.busy);
    if (!slot) return;
    // Skip queued jobs whose chunks are all already in flight so a concurrent
    // caller can claim idle workers instead of stalling behind queue[0].
    const job = pool.queue.find((item) => item.nextChunk < item.chunks.length);
    if (!job) return;
    const chunk = job.chunks[job.nextChunk++];
    slot.busy = true;
    slot.job = job;
    slot.chunk = chunk;
    const id = ++slot.id;
    // A ref'd watchdog and a ref'd worker: while a chunk is in flight the
    // process stays alive to receive it, and a wedged worker falls back instead
    // of hanging the caller forever.
    slot.watchdog = setTimeout(() => failScanPool(pool), SCAN_WORKER_JOB_TIMEOUT_MS);
    try {
      slot.worker.ref();
      slot.worker.postMessage({ id, items: chunk.items });
    } catch {
      failScanPool(pool);
      return;
    }
  }
}

/** Resolves every queued job with `undefined` ("fall back") and ends the pool. */
function failScanPool(pool) {
  if (pool.dead) return;
  pool.dead = true;
  if (scanPool === pool) scanPool = undefined;
  clearScanPoolIdle(pool);
  for (const job of pool.queue.splice(0)) job.resolve(undefined);
  for (const slot of pool.workers) {
    slot.alive = false;
    if (slot.watchdog) {
      clearTimeout(slot.watchdog);
      slot.watchdog = undefined;
    }
    slot.worker.terminate().catch(() => undefined);
  }
}

/** The scan plan as a worker sees it: plain stat data, no `fs.Stats` prototype. */
function workerPlan(plan) {
  return { file: plan.file, stat: scanStat(plan.stat), prior: plan.prior, append: plan.append, mode: plan.mode };
}

function runScanJobs(pool, plans) {
  clearScanPoolIdle(pool);
  const chunks = [];
  for (let offset = 0; offset < plans.length; offset += SCAN_WORKER_CHUNK) {
    chunks.push({ offset, items: plans.slice(offset, offset + SCAN_WORKER_CHUNK).map(workerPlan) });
  }
  const results = new Array(plans.length);
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  pool.queue.push({ chunks, nextChunk: 0, done: 0, results, resolve });
  scanWorkerStats.jobs++;
  scanWorkerStats.chunks += chunks.length;
  pumpScanPool(pool);
  return promise;
}

async function scanWithWorkers(plans) {
  const pool = ensureScanPool();
  if (!pool) return undefined;
  const scanned = await runScanJobs(pool, plans);
  if (!scanned) {
    scanWorkerStats.fallbacks++;
    return undefined;
  }
  return scanned;
}

/**
 * Stops the pool now.  Short-lived CLI helpers call this before exiting; the
 * daemon lets the idle timer do it.  In-flight jobs resolve as failures so the
 * caller falls back to in-process scanning instead of waiting on a dead worker.
 */
export async function closeScanWorkerPool() {
  const pool = scanPool;
  scanPool = undefined;
  if (!pool) return;
  pool.dead = true;
  if (pool.idleTimer) {
    clearTimeout(pool.idleTimer);
    pool.idleTimer = undefined;
  }
  for (const job of pool.queue.splice(0)) job.resolve(undefined);
  await Promise.all(
    pool.workers.map((slot) => {
      slot.alive = false;
      if (slot.watchdog) {
        clearTimeout(slot.watchdog);
        slot.watchdog = undefined;
      }
      return slot.worker.terminate().catch(() => undefined);
    }),
  );
}

/** Scans the plans: the worker pool for a real cold burst, bounded in-process otherwise. */
async function scanPlans(plans) {
  const bytes = plans.reduce((sum, plan) => sum + (Number(plan.stat?.size) || 0), 0);
  if (plans.length >= SCAN_WORKER_MIN_FILES && bytes >= SCAN_WORKER_MIN_BYTES) {
    const scanned = await scanWithWorkers(plans);
    if (scanned) return scanned;
  }
  return mapLimit(plans, SCAN_CONCURRENCY, (plan) => scanPlannedFile(plan));
}

/**
 * The batch form of `indexEntry`: one bounded stat pass over `files`, then the
 * cold ones scanned together (workers when the burst is big enough).  Returns
 * one entry per input path, in input order; cached hits are returned untouched.
 */
export async function indexEntries(index, files, options = {}) {
  const list = files ?? [];
  if (!index.files) index.files = {};
  const wantFull = options.light !== true;
  const unique = [...new Set(list.filter((file) => typeof file === "string" && file))];
  const stats = await mapLimit(unique, STAT_CONCURRENCY, (file) => fsp.stat(file).catch(() => undefined));
  const found = new Map();
  const plans = [];
  for (let at = 0; at < unique.length; at++) {
    const file = unique[at];
    const stat = stats[at];
    if (!stat || !stat.isFile()) {
      found.set(file, undefined);
      continue;
    }
    const hit = index.files[file];
    const current = hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs;
    const hitFull = hit && (hit.scan ?? "full") === "full" && hit.usageFold === USAGE_FOLD;
    if (current && (hitFull || !wantFull)) {
      found.set(file, hit);
      continue;
    }
    const appendable = hit && (hitFull || !wantFull) && stat.size > hit.scannedSize && stat.mtimeMs !== hit.mtimeMs;
    plans.push({ file, stat, prior: appendable ? hit : undefined, append: Boolean(appendable), mode: wantFull ? "full" : "light" });
  }
  if (plans.length) {
    const scanned = await scanPlans(plans);
    for (let at = 0; at < plans.length; at++) {
      const entry = scanned[at];
      if (!entry) continue;
      index.files[plans[at].file] = entry;
      markDirty(index, plans[at].file);
      found.set(plans[at].file, entry);
    }
  }
  return list.map((file) => found.get(file));
}

// The worker half of the pool.  `new Worker(new URL(import.meta.url))` re-enters
// this module with `isMainThread === false`; it registers one message handler
// and runs the same `scanPlannedFile` the main thread falls back to.
if (!isMainThread && workerData?.pipiSessionScanWorker === true) {
  if (workerData.fault === true) throw new Error("pipi session scan worker fault injected");
  parentPort.on("message", async (message) => {
    if (!message || typeof message.id !== "number" || !Array.isArray(message.items)) return;
    // The same bounded concurrency the main thread uses: a chunk is 32 files
    // and a scan awaits its read, so a strictly serial worker would leave the
    // disk idle where the in-process path overlaps eight reads.
    const results = await mapLimit(message.items, SCAN_CONCURRENCY, async (item) => {
      try {
        return (await scanPlannedFile(item)) ?? null;
      } catch {
        return null;
      }
    });
    parentPort.postMessage({ id: message.id, results });
  });
}

// ── Persistence: snapshot + append-only delta journal ───────────────────────

export const compareEntries = (a, b) => {
  const am = Number(a?.mtimeMs) || 0;
  const bm = Number(b?.mtimeMs) || 0;
  if (am !== bm) return am - bm;
  const af = (a?.scan ?? "full") === "full";
  const bf = (b?.scan ?? "full") === "full";
  if (af !== bf) return af ? 1 : -1;
  if (af && bf) {
    const au = a?.usageFold === USAGE_FOLD;
    const bu = b?.usageFold === USAGE_FOLD;
    if (au !== bu) return au ? 1 : -1;
  }
  return 0;
};

function deltaStats(raw) {
  if (!raw) return { lines: 0, bytes: 0 };
  const complete = raw.endsWith("\n") ? raw : raw.slice(0, raw.lastIndexOf("\n") + 1);
  let lines = 0;
  for (const line of complete.split("\n")) if (line) lines++;
  return { lines, bytes: Buffer.byteLength(raw) };
}

function markDirty(index, file) {
  if (!index.dirtyPaths) index.dirtyPaths = new Set();
  index.dirtyPaths.add(file);
  index.dirty = true;
}

/** The index on disk: `{version, savedAt, files}` plus the replayed delta. */
export async function loadIndex() {
  const result = { files: {}, dirty: false, dirtyPaths: new Set(), deltaLines: 0, deltaBytes: 0, savedAt: 0 };
  const primary = indexPath();
  const delta = indexDeltaPath();
  let snapshotRaw;
  try {
    snapshotRaw = await fsp.readFile(primary, "utf8");
  } catch {}
  let deltaRaw = "";
  try {
    deltaRaw = await fsp.readFile(delta, "utf8");
  } catch {}
  // One-time read-only seed from pre-v0.2.92 `~/.pi/agent/pipi-session-index.json`
  // when the new state dir has neither snapshot nor delta yet. Never creates `~/.pi/`.
  if (snapshotRaw === undefined && !deltaRaw) {
    const legacy = path.join(agentDirPath(), "pipi-session-index.json");
    if (path.resolve(legacy) !== path.resolve(primary)) {
      try {
        snapshotRaw = await fsp.readFile(legacy, "utf8");
      } catch {}
    }
  }
  if (snapshotRaw !== undefined) {
    try {
      const parsed = JSON.parse(snapshotRaw);
      if (parsed?.version === INDEX_VERSION && parsed.files && typeof parsed.files === "object") {
        result.files = parsed.files;
        result.savedAt = Number(parsed.savedAt) || 0;
      }
    } catch {}
  }
  if (deltaRaw) {
    const stats = deltaStats(deltaRaw);
    result.deltaLines = stats.lines;
    result.deltaBytes = stats.bytes;
    // A crash can leave one torn final line; it is the only segment dropped.
    const complete = deltaRaw.endsWith("\n") ? deltaRaw : deltaRaw.slice(0, deltaRaw.lastIndexOf("\n") + 1);
    for (const line of complete.split("\n")) {
      if (!line) continue;
      try {
        const item = JSON.parse(line);
        if (!item || typeof item.path !== "string" || !item.entry || typeof item.entry !== "object") continue;
        result.files[item.path] = item.entry;
      } catch {}
    }
  }
  return result;
}

/**
 * The entry for `full`: from cache when (size, mtimeMs) still match, else a
 * fresh scan recorded into `index` (and `index.dirty` set).  `light: true`
 * asks only for the listing fields; a cached full entry stays full.
 */
export async function indexEntry(index, full, options = {}) {
  const wantFull = options.light !== true;
  const stat = await fsp.stat(full).catch(() => undefined);
  if (!stat || !stat.isFile()) return undefined;
  const hit = index.files[full];
  const current = hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs;
  const hitFull = hit && (hit.scan ?? "full") === "full" && hit.usageFold === USAGE_FOLD;
  if (current && (hitFull || !wantFull)) return hit;
  let entry;
  const appendable = hit && (hitFull || !wantFull) && stat.size > hit.scannedSize && stat.mtimeMs !== hit.mtimeMs;
  if (appendable) entry = await scanAppendedSessionFile(full, stat, hit);
  if (!entry) entry = wantFull ? await scanSessionFile(full, stat) : await scanSessionListFile(full, stat);
  if (!entry) return undefined;
  index.files[full] = entry;
  markDirty(index, full);
  return entry;
}

/** Compacts snapshot + delta into one owner-only snapshot, then truncates the replayed delta. */
async function compactIndex(index) {
  const target = indexPath();
  await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }).catch(() => undefined);
  const lockPath = `${target}.lock`;
  let lock;
  try {
    lock = await fsp.open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const stat = await fsp.stat(lockPath).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > DELTA_LOCK_STALE_MS) {
      await fsp.unlink(lockPath).catch(() => undefined);
      lock = await fsp.open(lockPath, "wx", 0o600).catch(() => undefined);
    }
    if (!lock) return;
  }
  try {
    await lock.writeFile(String(process.pid), "utf8").catch(() => undefined);
    const deltaBefore = await fsp.stat(indexDeltaPath()).catch(() => undefined);
    const current = await loadIndex();
    const merged = current.files;
    for (const [file, entry] of Object.entries(index.files ?? {})) {
      const cur = merged[file];
      if (!cur || compareEntries(entry, cur) >= 0) merged[file] = entry;
    }
    // The prune is one stat per entry — a couple thousand on a real index — so
    // it runs with bounded concurrency instead of blocking the event loop one
    // await at a time.  Permissions and the atomic rename below are unchanged.
    const paths = Object.keys(merged);
    const alive = await mapLimit(paths, PRUNE_CONCURRENCY, (file) => fsp.stat(file).then(() => true, () => false));
    for (let at = 0; at < paths.length; at++) if (!alive[at]) delete merged[paths[at]];
    const tmp = `${target}.tmp.${process.pid}`;
    await fsp.writeFile(tmp, JSON.stringify({ version: INDEX_VERSION, savedAt: Date.now(), files: merged }), { mode: 0o600 });
    await fsp.rename(tmp, target);
    const deltaAfter = await fsp.stat(indexDeltaPath()).catch(() => undefined);
    const unchanged =
      (!deltaBefore && !deltaAfter) ||
      (deltaBefore && deltaAfter && deltaBefore.size === deltaAfter.size && deltaBefore.mtimeMs === deltaAfter.mtimeMs);
    if (unchanged) {
      const deltaTmp = `${indexDeltaPath()}.tmp.${process.pid}`;
      await fsp.writeFile(deltaTmp, "", { mode: 0o600 });
      await fsp.rename(deltaTmp, indexDeltaPath());
      index.deltaLines = 0;
      index.deltaBytes = 0;
    } else {
      index.deltaLines = current.deltaLines;
      index.deltaBytes = current.deltaBytes;
    }
    // `indexEntry()` may have scanned more files while the snapshot was being
    // written. Merge those in instead of dropping them with the old object.
    for (const [file, entry] of Object.entries(index.files ?? {})) {
      const cur = merged[file];
      if (!cur || compareEntries(entry, cur) >= 0) merged[file] = entry;
    }
    index.files = merged;
    index.savedAt = Date.now();
  } finally {
    await lock.close().catch(() => undefined);
    await fsp.unlink(lockPath).catch(() => undefined);
  }
}

/**
 * Persists the entries scanned since the last save as one delta line each.  The
 * snapshot is only rewritten at compaction, so the hot path never re-reads or
 * re-stringifies the whole index.  Entries whose file no longer exists are
 * pruned at compaction, never on the hot path.
 */
export async function saveIndex(index) {
  if (!index.dirty) return;
  if (!index.files) index.files = {};
  let dirtyPaths = index.dirtyPaths;
  if (!dirtyPaths || dirtyPaths.size === 0) dirtyPaths = new Set(Object.keys(index.files));
  index.dirtyPaths = dirtyPaths;
  if (index.deltaLines === undefined || index.deltaBytes === undefined) {
    const raw = await fsp.readFile(indexDeltaPath(), "utf8").catch(() => "");
    const stats = deltaStats(raw);
    index.deltaLines = stats.lines;
    index.deltaBytes = stats.bytes;
  }
  if (!index.savedAt) index.savedAt = Date.now();
  // Snapshot the keys this save owns, then clear only those before the await:
  // a scan landing while `appendFile` is in flight stays dirty for the next
  // save instead of being wiped by a blanket `.clear()` afterwards.
  const flushing = new Set(dirtyPaths);
  const lines = [];
  for (const file of flushing) {
    const entry = index.files[file];
    if (!entry) continue;
    lines.push(JSON.stringify({ path: file, entry }));
  }
  for (const file of flushing) dirtyPaths.delete(file);
  index.dirty = dirtyPaths.size > 0;
  if (lines.length) {
    const body = `${lines.join("\n")}\n`;
    try {
      const deltaTarget = indexDeltaPath();
      await fsp.mkdir(path.dirname(deltaTarget), { recursive: true, mode: 0o700 });
      await fsp.appendFile(deltaTarget, body, { mode: 0o600 });
      try {
        await fsp.chmod(deltaTarget, 0o600);
      } catch {}
      index.deltaLines = (Number(index.deltaLines) || 0) + lines.length;
      index.deltaBytes = (Number(index.deltaBytes) || 0) + Buffer.byteLength(body);
    } catch {
      // The delta did not land: put this save's keys back so the next attempt
      // retries them instead of silently losing the entries.
      for (const file of flushing) dirtyPaths.add(file);
      index.dirty = true;
    }
  }
  index.dirty = dirtyPaths.size > 0;
  const age = Date.now() - (Number(index.savedAt) || 0);
  if (index.deltaLines > DELTA_COMPACT_LINES || index.deltaBytes > DELTA_COMPACT_BYTES || (age > DELTA_COMPACT_AGE_MS && index.deltaLines > 0)) {
    await compactIndex(index).catch(() => undefined);
  }
}

// ── Reading a transcript through the ring ───────────────────────────────────

const encodeOffset = (offset) => -(offset + 1);

/** The byte offset a negative (opaque) page cursor names, or `undefined` for a legacy index cursor. */
export function cursorOffset(cursor) {
  return typeof cursor === "number" && Number.isFinite(cursor) && cursor < 0 ? -cursor - 1 : undefined;
}

async function openForRead(file) {
  return fsp.open(file ?? "", "r").catch(() => undefined);
}

async function readRecordLine(handle, record) {
  const bytes = Buffer.allocUnsafe(record.l);
  const { bytesRead } = await handle.read(bytes, 0, record.l, record.o);
  if (bytesRead !== record.l) return { failed: true };
  try {
    const parsed = JSON.parse(bytes.toString("utf8"));
    if (parsed?.type !== "message" || !parsed.message) return { failed: true };
    return { message: parsed.message };
  } catch {
    return { failed: true };
  }
}

async function displayedRecord(message, record, edits, persona, { attachments, handoff }) {
  // `readSessionFile` always frames an assistant with its nearest user so
  // `editSnapshot` can key the silent-edit decision; the fake user only carries
  // the timestamp and is never returned.
  const edited = editSnapshot([{ role: "user", timestamp: unpackStamp(record.userAt), content: "" }, message], edits, persona)[1];
  if (edited?.role === "assistant" && Array.isArray(edited.content)) {
    const text = assistantTextOf(edited.content) ?? "";
    const found = attachments ? await attachments(edited) : [];
    if (text.trim() || found.length) {
      return { role: "assistant", text: clipDetached(text, 4000), ...(found.length ? { attachments: found } : {}) };
    }
    return undefined;
  }
  if (edited?.role === "user") {
    const text = userTextOf(edited.content, persona);
    const found = attachments ? await attachments(edited) : [];
    if ((typeof text === "string" && text.trim() && !text.startsWith("<pipi-message")) || found.length) {
      return { role: "user", text: clipDetached((handoff ? titleWords(text) : text) ?? "", 1000), ...(found.length ? { attachments: found } : {}) };
    }
  }
  return undefined;
}

/**
 * The last non-empty assistant answer, read from the ring's twelve newest
 * assistant lines.  `failed` means the ring cannot decide (a line no longer
 * matches the byte boundary, or twelve silently-edited answers hide an older
 * one), so the caller falls back to a full read.
 */
export async function readIndexedAnswer(file, entry, persona = false) {
  const readIndex = entry?.readIndex;
  if (!readIndex || readIndex.format !== READ_INDEX_FORMAT || readIndex.scannedSize !== entry.scannedSize) return { failed: true };
  const handle = await openForRead(file);
  if (!handle) return { failed: true };
  try {
    const edits = readEdits(file);
    for (const record of readIndex.assistants) {
      const line = await readRecordLine(handle, record);
      if (line.failed) return { failed: true };
      const edited = editSnapshot([{ role: "user", timestamp: unpackStamp(record.userAt), content: "" }, line.message], edits, persona)[1];
      if (edited?.role === "assistant" && Array.isArray(edited.content)) {
        const text = assistantTextOf(edited.content);
        if (typeof text === "string" && text.trim()) return { answer: text };
      }
    }
    if (readIndex.assistants.length >= ASSISTANT_LIMIT) return { failed: true };
    return { answer: undefined };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * One page of displayed messages from the ring.  Returns `undefined` when the
 * ring cannot answer exactly (older page beyond the ring, or a line that no
 * longer matches its offset); the caller then reads the file whole.
 */
export async function readSessionFromIndex(file, entry, options = {}) {
  const readIndex = entry?.readIndex;
  if (!readIndex || readIndex.format !== READ_INDEX_FORMAT || readIndex.scannedSize !== entry.scannedSize) return undefined;
  const limit = Math.max(1, Math.floor(Number(options.limit) || 20));
  const persona = options.persona === true;
  const cutoff = Number.isFinite(options.beforeOffset) ? options.beforeOffset : Number.POSITIVE_INFINITY;
  const handle = await openForRead(file);
  if (!handle) return undefined;
  try {
    const edits = readEdits(file);
    const collected = [];
    let oldestRingIndex = -1;
    for (let index = readIndex.ring.length - 1; index >= 0 && collected.length < limit; index--) {
      const record = readIndex.ring[index];
      if (record.o >= cutoff) continue;
      const line = await readRecordLine(handle, record);
      if (line.failed) return undefined;
      const shown = await displayedRecord(line.message, record, edits, persona, options);
      if (shown) {
        collected.push({ entry: shown, o: record.o });
        oldestRingIndex = index;
      }
    }
    if (collected.length < limit && readIndex.truncated) return undefined;
    collected.reverse();
    const olderExist = readIndex.truncated || oldestRingIndex > 0;
    const nextCursor = collected.length >= limit && olderExist ? encodeOffset(collected[0].o) : undefined;
    return { messages: collected.map((item) => item.entry), nextCursor };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The whole-file reference reader — the exact shape `session_read` served
 * before the ring.  It also supports a byte cursor for callers that already
 * hold one from an indexed page.
 */
export async function readSessionFileFull(file, options = {}) {
  const page = options.page === true;
  const limit = Math.max(1, Math.floor(Number(options.limit) || 20));
  const persona = options.persona === true;
  const attachments = options.attachments;
  let answer;
  let summary;
  let count = 0;
  let previousUser;
  const collected = [];
  const handle = await openForRead(file);
  if (!handle) return undefined;
  try {
    const edits = readEdits(file);
    const scanned = await streamJsonlLines(handle, {
      onLine: async ({ buf, offset }) => {
        if (!buf.length) return;
        let record;
        try {
          record = JSON.parse(buf.toString("utf8"));
        } catch {
          return;
        }
        if (record?.type !== "message") return;
        count++;
        if (record.message?.role === "user") previousUser = record.message;
        const message = editSnapshot([previousUser, record.message], edits, persona)[1];
        if (message?.role === "user" && summary === undefined) {
          const text = userTextOf(message.content);
          const cleaned = typeof text === "string" ? titleWords(text) : text;
          if (typeof cleaned === "string" && cleaned.trim()) summary = clipDetached(cleaned, 120);
        }
        if (message?.role === "assistant" && Array.isArray(message.content)) {
          const text = assistantTextOf(message.content) ?? "";
          const found = page && attachments ? await attachments(message) : [];
          if (text.trim() || found.length) {
            if (text.trim()) answer = text;
            if (page) {
              collected.push({
                entry: { role: "assistant", text: clipDetached(text, 4000), ...(found.length ? { attachments: found } : {}) },
                o: offset,
              });
            }
          }
        } else if (page && message?.role === "user") {
          const text = userTextOf(message.content, persona);
          const found = attachments ? await attachments(message) : [];
          if ((typeof text === "string" && text.trim() && !text.startsWith("<pipi-message")) || found.length) {
            collected.push({
              entry: { role: "user", text: clipDetached((options.handoff ? titleWords(text) : text) ?? "", 1000), ...(found.length ? { attachments: found } : {}) },
              o: offset,
            });
          }
        }
      },
    });
    if (!scanned) return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
  if (!page) return { answer, summary: summary ?? "", count };
  let end = collected.length;
  if (typeof options.before === "number" && Number.isFinite(options.before)) end = Math.min(Math.max(0, Math.floor(options.before)), end);
  else if (Number.isFinite(options.beforeOffset)) end = collected.findIndex((item) => item.o >= options.beforeOffset);
  if (end < 0) end = collected.length;
  const start = Math.max(0, end - limit);
  const messages = collected.slice(start, end).map((item) => item.entry);
  const nextCursor = start > 0 ? (Number.isFinite(options.beforeOffset) ? encodeOffset(collected[start].o) : start) : undefined;
  return { answer, summary: summary ?? "", count, messages, nextCursor };
}
