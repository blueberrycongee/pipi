// One parse per session file, shared by `list-sessions.mjs` and
// `usage-stats.mjs`, cached on disk so a boot scans only what changed:
//
//   const index = await loadIndex();
//   const entry = await indexEntry(index, path);   // stat -> cache or scan
//   await saveIndex(index);
//
// Each entry carries the list view (title, counts, times) AND the usage
// contribution (tokens, cost, models, daily) of one file, keyed by
// (size, mtimeMs) — append or rewrite re-scans, untouched files are free.
// The index lives at `<agent-dir>/pipi-session-index.json` next to the
// external-session store pipi already owns there.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { agentDirPath } from "./env-paths.mjs";

const INDEX_VERSION = 3;
const SCAN_FORMAT = 1;

export function indexPath() {
  return path.join(agentDirPath(), "pipi-session-index.json");
}

const clip = (text) => (text.length > 240 ? `${text.slice(0, 240)}…` : text);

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
  return text.slice(0, at);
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
    if (paths) return { said: trimmed.slice(0, at), first: path.basename(paths[0]) };
    at = trimmed.lastIndexOf(marker, at - 1);
  }
  return { said: text };
}

// Fixed protocol wrappers pipi prepends or wraps around a prompt. They are
// addressing/context for the agent, never the words a session is titled by.
// The app side keeps the same reading in `lib/doc-wire.ts`.
const PERSONA_WRAPPER = /^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/;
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
    out = out.replace(HANDOFF_WRAPPER, "");
    out = out.replace(PIPI_REPLY_WRAPPER, "");
    out = out.replace(PIPI_MESSAGE_WRAPPER, (_tag, body) => body.trim());
    // An automation's event (`renderEnvelope` in `triggers.mjs`) is titled by what it asks, not its tag.
    out = out.replace(PIPI_EVENT_WRAPPER, (_tag, body) => body.trim());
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

function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return titleWords(content.replace(PERSONA_PREFIX, ""));
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") return titleWords(withoutImageNotes(block.text.replace(PERSONA_PREFIX, "")));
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
function stampScan(entry, raw, stat) {
  const firstBreak = raw.indexOf(0x0a);
  const header = firstBreak < 0 ? raw : raw.subarray(0, firstBreak);
  entry.scanFormat = SCAN_FORMAT;
  entry.scannedSize = raw.length;
  entry.scanLineEnd = raw.length === 0 || raw[raw.length - 1] === 0x0a;
  entry.headerBytes = header.length;
  entry.headerHash = hashBytes(header);
  entry.dev = stat.dev;
  entry.ino = stat.ino;
}

function cloneEntry(entry) {
  return {
    ...entry,
    tokens: { ...(entry.tokens ?? ZERO()) },
    models: Object.fromEntries(
      Object.entries(entry.models ?? {}).map(([key, part]) => [key, { ...part, tokens: { ...(part.tokens ?? ZERO()) } }]),
    ),
    daily: Object.fromEntries(Object.entries(entry.daily ?? {}).map(([day, part]) => [day, { ...part }])),
  };
}

function touchUsage(entry, usage, provider, model, unread, day) {
  if (!usage || typeof usage !== "object" || unread) return;
  entry.counted = true;
  const cost = addUsage(entry.tokens, usage);
  entry.cost += cost;
  entry.unpriced += usage.unpriced ? totalOf(usage) : 0;
  const named = Array.isArray(usage.models) ? usage.models.filter((part) => part && typeof part.model === "string" && part.model) : [];
  const parts = named.length
    ? named.map((part) => ({ model: part.model, usage: { ...part, cost: { total: Number(part.cost) || 0 } } }))
    : [{ model, usage }];
  for (const part of parts) {
    if (!totalOf(part.usage) && !part.usage.cost?.total) continue;
    const key = provider && part.model ? `${provider}·${part.model}` : "·unknown";
    const bucket = entry.models[key] ?? { provider: provider || "", model: part.model || "", tokens: ZERO(), cost: 0, unpriced: 0, messages: 0 };
    entry.models[key] = bucket;
    bucket.cost += addUsage(bucket.tokens, part.usage);
    if (usage.unpriced) bucket.unpriced += totalOf(part.usage);
    bucket.messages++;
  }
  if (day) {
    const d = entry.daily[day] ?? { tokens: 0, cost: 0 };
    entry.daily[day] = d;
    d.tokens += totalOf(usage);
    d.cost += cost;
  }
}

/** Folds one parsed non-header record into `entry`, exactly as a full scan does. */
function foldRecord(entry, record, isPi, unread) {
  // The list view: name, first message, message count, and the conversation's
  // last-message time (`modified` — not the file's mtime, which non-message
  // rewrites also advance).
  if (isPi) {
    if (record.type === "session_info" && record.name) entry.name = record.name;
    if (record.type === "message") {
      entry.messageCount++;
      if (!entry.firstMessage && record.message?.role === "user") entry.firstMessage = clip(messageText(record.message));
      const at = Date.parse(record.timestamp || "");
      if (at > entry.modified) entry.modified = at;
    }
  } else {
    const at = record?.type === "message" ? record.message?.timestamp : undefined;
    if (typeof at === "number" && at > entry.modified) entry.modified = at;
  }
  // The usage view, exactly `usage-stats.mjs`'s fold.
  const day = dayKey(entryMs(record));
  switch (record.type) {
    case "message": {
      const message = record.message;
      if (message?.role === "user") {
        entry.user++;
        entry.counted = true;
      } else if (message?.role === "assistant") {
        entry.assistant++;
        touchUsage(entry, message.usage, message.provider, message.model, unread, day);
        entry.toolCalls += Array.isArray(message.content) ? message.content.filter((b) => b?.type === "toolCall").length : 0;
      } else if (message?.role === "toolResult" && message.usage) {
        touchUsage(entry, message.usage, message.provider, message.model, unread, day);
      }
      break;
    }
    case "usage":
    case "compaction":
    case "branch_summary":
      touchUsage(entry, record.usage, record.provider, record.model, unread, day);
      break;
  }
}

/**
 * Reads one `*.jsonl` into the shared entry: `kind` `"pi"` / `"external"` /
 * `"other"`. The usage fields fold the file's own lines only — the caller
 * merges them across files. Returns `undefined` when the file cannot be read
 * at all (not cached — a transient failure re-tries next run).
 */
export async function scanSessionFile(full, stat) {
  let bytes;
  try {
    bytes = await fsp.readFile(full);
  } catch {
    return undefined;
  }
  const entry = blankEntry();
  entry.size = stat.size;
  entry.mtimeMs = stat.mtimeMs;
  stampScan(entry, bytes, stat);
  const raw = bytes.toString("utf8");
  const lines = raw.split("\n").filter(Boolean);
  if (!lines.length) return entry;
  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    return entry;
  }
  const isPi = header?.type === "session";
  const isExternal = header?.type === "pipi_external_session";
  if (!isPi && !isExternal) return entry;

  entry.kind = isPi ? "pi" : "external";
  entry.agent = isPi ? "pi" : header.agentId || header.driver || undefined;
  entry.id = header.id || path.basename(full, ".jsonl").replace(/\.pipi-agent$/, "");
  // Before version 2 an external session's messages carried a running total, not their own usage.
  const unread = isExternal && (typeof header.version === "number" ? header.version : 1) < 2;
  entry.scanUsageUnread = unread;

  if (isPi) {
    entry.created = Date.parse(header.timestamp || "") || stat.birthtimeMs || Date.now();
    entry.modified = Date.parse(header.timestamp || "") || 0;
    entry.firstMessage = "";
  } else {
    entry.created = header.created || Date.now();
    entry.modified = 0;
    entry.name = header.name;
    entry.firstMessage = clip(titleWords(String(header.firstMessage ?? "")));
  }

  for (const line of lines.slice(1)) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    foldRecord(entry, record, isPi, unread);
  }

  if (isExternal) entry.messageCount = Math.max(0, lines.length - 1);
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
 * file never produces a merged approximation.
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

  const handle = await fsp.open(full, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const previous = await readBytesAt(handle, 1, prior.scannedSize - 1);
    if (!previous || previous[0] !== 0x0a) return undefined;

    const headerProbe = await readBytesAt(handle, prior.headerBytes + 1, 0);
    if (!headerProbe || headerProbe[prior.headerBytes] !== 0x0a) return undefined;
    if (hashBytes(headerProbe.subarray(0, prior.headerBytes)) !== prior.headerHash) return undefined;

    const tailLength = stat.size - prior.scannedSize;
    const tail = await readBytesAt(handle, tailLength, prior.scannedSize);
    if (!tail || tail.length === 0 || tail[tail.length - 1] !== 0x0a) return undefined;

    const lines = tail.toString("utf8").split("\n").filter(Boolean);
    const isPi = prior.kind === "pi";
    const entry = cloneEntry(prior);
    const fallbackModified = entry.modified;
    entry.modified = Number.isFinite(prior.scanModified) ? prior.scanModified : 0;
    for (const line of lines) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        return undefined;
      }
      foldRecord(entry, record, isPi, prior.scanUsageUnread === true);
    }
    if (!isPi) entry.messageCount = Math.max(0, Number(entry.messageCount) || 0) + lines.length;

    entry.size = stat.size;
    entry.mtimeMs = stat.mtimeMs;
    entry.scannedSize = stat.size;
    entry.scanLineEnd = true;
    entry.dev = stat.dev;
    entry.ino = stat.ino;
    entry.scanModified = entry.modified;
    entry.modified = Math.round(entry.modified) || fallbackModified;
    return entry;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The index on disk: `{version, files: {path: entry}}`. */
export async function loadIndex() {
  try {
    const parsed = JSON.parse(await fsp.readFile(indexPath(), "utf8"));
    if (parsed?.version === INDEX_VERSION && parsed.files && typeof parsed.files === "object") {
      return { files: parsed.files, dirty: false };
    }
  } catch {}
  return { files: {}, dirty: false };
}

/**
 * The entry for `full`: from cache when (size, mtimeMs) still match, else a
 * fresh scan recorded into `index` (and `index.dirty` set).
 */
export async function indexEntry(index, full) {
  const stat = await fsp.stat(full).catch(() => undefined);
  if (!stat || !stat.isFile()) return undefined;
  const hit = index.files[full];
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit;
  const appended =
    hit && stat.size > hit.scannedSize && stat.mtimeMs !== hit.mtimeMs ? await scanAppendedSessionFile(full, stat, hit) : undefined;
  const entry = appended ?? (await scanSessionFile(full, stat));
  if (!entry) return undefined;
  index.files[full] = entry;
  index.dirty = true;
  return entry;
}

/**
 * Persists the index, merging over whatever is on disk now — two helpers run
 * at once at boot, and each keeps the other's fresh entries. Entries whose
 * file no longer exists are pruned. No-op when nothing was scanned.
 */
export async function saveIndex(index) {
  if (!index.dirty) return;
  let merged = {};
  try {
    const parsed = JSON.parse(await fsp.readFile(indexPath(), "utf8"));
    if (parsed?.version === INDEX_VERSION && parsed.files && typeof parsed.files === "object") merged = parsed.files;
  } catch {}
  for (const [file, entry] of Object.entries(index.files)) {
    const cur = merged[file];
    if (!cur || Number(entry.mtimeMs) >= Number(cur.mtimeMs)) merged[file] = entry;
  }
  for (const file of Object.keys(merged)) {
    if (!fs.existsSync(file)) delete merged[file];
  }
  const target = indexPath();
  const tmp = `${target}.tmp.${process.pid}`;
  try {
    await fsp.writeFile(tmp, JSON.stringify({ version: INDEX_VERSION, files: merged }), { mode: 0o600 });
    await fsp.rename(tmp, target);
  } catch {}
}
