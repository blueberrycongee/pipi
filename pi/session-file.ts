import fs from "fs/promises";
import { editSnapshot, parseEdits } from "../sidecar/message-edits-core.mjs";
import { DEFAULT_TAIL_TURNS, isCanonicalTurnBoundary, sanitizeCorruptedReconcileRuns } from "../sidecar/session-heal-core.mjs";
import type {
  AgentMessage,
  AssistantMessage,
  BranchSummaryMessage,
  CompactionSummaryMessage,
  CustomMessage,
  Model,
  PiTreeEntry,
  ThinkingLevel,
} from "./protocol";

/**
 * Direct reader for saved session `.jsonl` and `.pipi-agent.jsonl` files,
 * following the canonical formats Pi documents for session files and message
 * types, and the shapes `sidecar/external-agent.mjs` writes.
 *
 * Reading a saved session file directly in the client lets a session switch put
 * the settled conversation and its recorded model/thinking depth on screen in
 * milliseconds, while the CLI engine spawns and attaches in the background.
 */

export interface SessionSnapshot {
  kind: "pi" | "external";
  id?: string;
  agentId?: string;
  driver?: string;
  cwd?: string;
  name?: string;
  /** Full model record on external sessions, or `{ provider, id }` on Pi sessions. */
  model?: Partial<Model> & { id: string; provider?: string };
  thinkingLevel?: ThinkingLevel;
  context?: { tokens?: number; window?: number };
  messages: AgentMessage[];
  /** Tail-first reads: the head of the file is not in `messages` yet. */
  truncatedHead?: boolean;
  headOffsetBytes?: number;
  totalBytes?: number;
  mtimeMs?: number;
}

export interface SessionTailRead {
  headLine: string;
  tailText: string;
  /** Byte offset in the whole file at which `tailText` begins. */
  tailOffsetBytes: number;
  totalBytes: number;
  mtimeMs?: number;
  /** Byte offset at which the file's first message line begins (right after the header line). Older daemons omit it; `tailReadHeadEnd` derives it then. */
  headEndBytes?: number;
  /** Byte offset at which the window's first whole line begins: below it is the one partial line the window cut. */
  lineStartBytes?: number;
  lineBytes?: number[];
  /** Optional companion `.pipi-edits.jsonl` entries returned by the daemon when `includeEdits` is requested. */
  edits?: SessionMessageEdit[];
}

export interface SessionSnapshotOptions {
  /** Keep `background: true` on external tool calls when attaching to a warm daemon process whose background tasks are still live. */
  keepBackgroundTools?: boolean;
  /** Overlay companion `.pipi-edits.jsonl` message edits and strip silent persona protocol endings. */
  persona?: boolean;
}

export interface SessionMessageEdit {
  type: "message_edit";
  key: string;
  original: string;
  originalAt: number;
  content: string;
  at: number;
  turnAt?: number;
  userAt?: number;
}

const THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

function asThinkingLevel(value: unknown): ThinkingLevel | undefined {
  return typeof value === "string" && THINKING_LEVELS.has(value) ? (value as ThinkingLevel) : undefined;
}

function parseTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/** Session files stamp messages ISO-8601; the live protocol carries ms — one shape for the transcript. */
function normalizeMessageTimestamp(msg: AgentMessage): AgentMessage {
  const at = (msg as { timestamp?: unknown }).timestamp;
  if (typeof at === "string" && at) {
    const ms = Date.parse(at);
    if (Number.isFinite(ms)) return { ...msg, timestamp: ms } as AgentMessage;
  }
  return msg;
}

/** Matches `clearStaleBackgroundTools` in `sidecar/external-agent.mjs` on session reload. */
function stripStaleBackgroundFlags(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((msg) => {
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return msg;
    let changed = false;
    const content = msg.content.map((block) => {
      if (block?.type === "toolCall" && block.background) {
        changed = true;
        const { background: _bg, ...rest } = block;
        return rest;
      }
      return block;
    });
    return changed ? { ...msg, content } : msg;
  });
}

function parseExternalSnapshot(lines: Record<string, unknown>[], options?: SessionSnapshotOptions): SessionSnapshot {
  const header = lines[0];
  const rawMessages: AgentMessage[] = [];
  for (let i = 1; i < lines.length; i++) {
    const entry = lines[i];
    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      rawMessages.push(normalizeMessageTimestamp(entry.message as AgentMessage));
    }
  }
  const driver = typeof header.driver === "string" ? header.driver : undefined;
  const agentId =
    (typeof header.agentId === "string" && header.agentId) ||
    driver ||
    undefined;
  let model: (Partial<Model> & { id: string; provider?: string }) | undefined;
  const rawModel = header.model as Record<string, unknown> | undefined;
  if (rawModel && typeof rawModel === "object" && typeof rawModel.id === "string" && rawModel.id) {
    const base = rawModel as unknown as Partial<Model> & { id: string; provider?: string };
    model = driver === "claude" ? { ...base, input: ["text", "image"] } : base;
  }
  const rawContext = header.context as Record<string, unknown> | undefined;
  const context =
    rawContext && typeof rawContext === "object"
      ? {
          tokens: typeof rawContext.tokens === "number" ? rawContext.tokens : undefined,
          window: typeof rawContext.window === "number" && rawContext.window > 0 ? rawContext.window : undefined,
        }
      : undefined;

  const messages = agentId === "antigravity" ? sanitizeCorruptedReconcileRuns(rawMessages) : rawMessages;
  return {
    kind: "external",
    id: typeof header.id === "string" ? header.id : undefined,
    agentId,
    driver,
    cwd: typeof header.cwd === "string" ? header.cwd : undefined,
    name: typeof header.name === "string" && header.name ? header.name : undefined,
    model,
    thinkingLevel: asThinkingLevel(header.thinkingLevel),
    context,
    messages: options?.keepBackgroundTools ? messages : stripStaleBackgroundFlags(messages),
  };
}

function normalizePiMessage(raw: AgentMessage): AgentMessage {
  const stamped = normalizeMessageTimestamp(raw);
  const role = (stamped as { role?: unknown }).role;
  if (role === "hookMessage") {
    const legacy = stamped as unknown as Record<string, unknown>;
    return {
      role: "custom",
      customType: typeof legacy.customType === "string" ? legacy.customType : "extension",
      content:
        typeof legacy.content === "string" || Array.isArray(legacy.content)
          ? (legacy.content as CustomMessage["content"])
          : "",
      display: Boolean(legacy.display),
      timestamp: typeof legacy.timestamp === "number" ? legacy.timestamp : 0,
    };
  }
  return stamped;
}

function activeBranch(entries: PiTreeEntry[], leafId?: string | null): PiTreeEntry[] {
  if (leafId === null) return [];
  const byId = new Map<string, PiTreeEntry>();
  let hasTreeIds = false;
  for (const entry of entries) {
    if (typeof entry.id === "string" && entry.id) {
      byId.set(entry.id, entry);
      hasTreeIds = true;
    }
  }

  // Reconstruct the active branch from the current leaf (active `leafId` when recorded, else last tree entry) to its root (the session-format doc Pi publishes).
  let pathEntries: PiTreeEntry[];
  if (hasTreeIds && entries.length > 0) {
    const reversed: PiTreeEntry[] = [];
    const seen = new Set<string>();
    const fileOrderLeaf = [...entries].reverse().find((entry) => typeof entry.id === "string" && entry.id);
    const fallbackLeaf = fileOrderLeaf;
    let cur: PiTreeEntry | undefined = leafId === undefined ? fallbackLeaf : (byId.get(leafId) ?? fallbackLeaf);
    while (cur) {
      if (typeof cur.id === "string") {
        if (seen.has(cur.id)) break;
        seen.add(cur.id);
      }
      reversed.push(cur);
      const pid: string | null | undefined = cur.parentId;
      cur = typeof pid === "string" && pid ? byId.get(pid) : undefined;
    }
    pathEntries = reversed.reverse();
  } else {
    pathEntries = entries;
  }

  return pathEntries;
}

function piActiveLeafId(header: Record<string, unknown>, entries: readonly PiTreeEntry[]): string | null | undefined {
  let activeLeaf: string | null | undefined;
  if (typeof header.leafId === "string" && header.leafId) activeLeaf = header.leafId;
  else if (header.leafId === null) activeLeaf = null;
  for (const entry of entries) {
    const rawLeaf = (entry as { leafId?: unknown }).leafId;
    if (typeof rawLeaf === "string" && rawLeaf) activeLeaf = rawLeaf;
    else if (rawLeaf === null) activeLeaf = null;
  }
  return activeLeaf;
}

function parsePiSnapshot(lines: Record<string, unknown>[]): SessionSnapshot {
  const header = lines[0];
  const entries = lines.slice(1) as PiTreeEntry[];
  const pathEntries = activeBranch(entries, piActiveLeafId(header, entries));
  let name: string | undefined;
  for (const entry of entries) {
    if (entry.type === "session_info" && typeof entry.name === "string" && entry.name) name = entry.name;
  }
  let model: { id: string; provider?: string } | undefined;
  let thinkingLevel: ThinkingLevel | undefined;

  for (const entry of pathEntries) {
    if (entry.type === "session_info" && typeof entry.name === "string" && entry.name) {
      name = entry.name;
    } else if (entry.type === "model_change" && typeof entry.modelId === "string" && entry.modelId) {
      model = {
        id: entry.modelId,
        provider: typeof entry.provider === "string" ? entry.provider : undefined,
      };
    } else if (entry.type === "thinking_level_change") {
      const lvl = asThinkingLevel(entry.thinkingLevel);
      if (lvl) thinkingLevel = lvl;
    } else if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message as AssistantMessage & { thinkingLevel?: unknown };
      if (msg.role === "assistant") {
        if (typeof msg.model === "string" && msg.model) {
          model = { id: msg.model, provider: typeof msg.provider === "string" ? msg.provider : undefined };
        }
        const msgLvl = asThinkingLevel(msg.thinkingLevel);
        if (msgLvl) thinkingLevel = msgLvl;
      }
    }
  }

  return {
    kind: "pi",
    id: typeof header.id === "string" ? header.id : undefined,
    agentId: "pi",
    driver: "pi",
    cwd: typeof header.cwd === "string" ? header.cwd : undefined,
    name,
    model,
    thinkingLevel,
    messages: branchMessages(pathEntries),
  };
}

/** The display history, not Pi's model context: keep original messages and each divider where it occurred. */
export function piHistoryMessages(entries: PiTreeEntry[], leafId: string | null): AgentMessage[] {
  return branchMessages(activeBranch(entries, leafId));
}

function branchMessages(entries: PiTreeEntry[]): AgentMessage[] {
  const messages: AgentMessage[] = [];
  for (const entry of entries) {
    switch (entry.type) {
      case "compaction": {
        const msg: CompactionSummaryMessage = {
          role: "compactionSummary",
          summary: typeof entry.summary === "string" ? entry.summary : "",
          tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0,
          timestamp: parseTimestamp(entry.timestamp),
        };
        messages.push(msg);
        break;
      }
      case "branch_summary": {
        const summary = typeof entry.summary === "string" ? entry.summary : "";
        if (!summary.trim()) break;
        const msg: BranchSummaryMessage = {
          role: "branchSummary",
          summary,
          timestamp: parseTimestamp(entry.timestamp),
        };
        messages.push(msg);
        break;
      }
      case "custom_message": {
        const raw: CustomMessage = {
          role: "custom",
          customType: typeof entry.customType === "string" ? entry.customType : "extension",
          content:
            typeof entry.content === "string" || Array.isArray(entry.content)
              ? (entry.content as CustomMessage["content"])
              : "",
          display: Boolean(entry.display),
          timestamp: parseTimestamp(entry.timestamp),
        };
        messages.push(raw);
        break;
      }
      case "message": {
        if (!entry.message || typeof entry.message !== "object") break;
        const raw = normalizePiMessage(entry.message as AgentMessage);
        if (raw.role === "user" && typeof entry.id === "string" && entry.id) {
          messages.push({ ...raw, entryId: entry.id });
        } else if (raw.role !== "system") {
          messages.push(raw);
        }
        break;
      }
    }
  }

  return messages;
}

function parseSessionLines(parsed: Record<string, unknown>[], options?: SessionSnapshotOptions): SessionSnapshot | undefined {
  if (parsed.length === 0) return undefined;
  const firstType = parsed[0].type;
  if (firstType === "pipi_external_session") return parseExternalSnapshot(parsed, options);
  if (firstType === "session") return parsePiSnapshot(parsed);
  return undefined;
}

/** Parses raw JSONL session file contents into a `SessionSnapshot`; `undefined` if unrecognized or empty. */
export function parseSessionSnapshot(raw: string, options?: SessionSnapshotOptions): SessionSnapshot | undefined {
  if (!raw) return undefined;
  // Split strictly on LF (`\n`), never on U+2028/U+2029 which are valid inside JSON strings.
  const rawLines = raw.split("\n");
  const parsed: Record<string, unknown>[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].endsWith("\r") ? rawLines[i].slice(0, -1) : rawLines[i];
    if (!line) continue;
    try {
      const obj: unknown = JSON.parse(line);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed.push(obj as Record<string, unknown>);
      }
    } catch {
      // Tolerate a truncated trailing line if a background writer is mid-append.
    }
  }
  return parseSessionLines(parsed, options);
}

/** Exact UTF-8 byte length with an allocation-free ASCII fast path. */
function utf8Length(text: string): number {
  const len = text.length;
  let bytes = 0;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function parseJsonObject(line: string): Record<string, unknown> | undefined {
  const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!trimmed) return undefined;
  try {
    const obj: unknown = JSON.parse(trimmed);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return obj as Record<string, unknown>;
    }
  } catch {
    // Tolerate a truncated trailing line if a background writer is mid-append.
  }
  return undefined;
}

/**
 * Where the file's first message line begins: the daemon's own figure, or —
 * for a read that predates it — the header line's UTF-8 length plus its LF.
 */
export function tailReadHeadEnd(read: SessionTailRead): number {
  if (Number.isFinite(read.headEndBytes) && (read.headEndBytes as number) >= 0) return read.headEndBytes as number;
  return utf8Length(`${read.headLine}\n`);
}

/**
 * Parses a daemon fixed-point tail read into a snapshot containing only whole
 * turns. A window cut at an arbitrary byte begins with one partial line, which
 * is dropped — but only when the window really cut one: a read that begins at
 * a line start (the file's first message line, or an older page's boundary)
 * keeps its first line, which is what makes the file's first message survive
 * paging to the top. Every line's real UTF-8 size, the cut fragment's included,
 * is accumulated from the window's start so the next page ends exactly where
 * this one begins — no message read twice, none skipped between pages.
 */
export function parseSessionTailSnapshot(
  read: SessionTailRead,
  options?: SessionSnapshotOptions & { minTurns?: number },
): SessionSnapshot | undefined {
  const minTurns = Math.max(1, options?.minTurns ?? DEFAULT_TAIL_TURNS);
  const headEndBytes = tailReadHeadEnd(read);
  const split = read.tailText.split("\n");
  // The window's first whole line: the daemon says exactly where it starts; the
  // fallback counts the cut fragment (`utf8Length` of what was decoded, plus
  // its LF), which is exact whenever the cut fell on a character boundary.
  let firstLineBytes = read.tailOffsetBytes;
  let lineOffsetsReliable = true;
  if (Number.isFinite(read.lineStartBytes) && (read.lineStartBytes as number) >= read.tailOffsetBytes) {
    firstLineBytes = read.lineStartBytes as number;
  } else if (read.tailOffsetBytes > 0) {
    if ((split[0] ?? "").includes("\uFFFD")) lineOffsetsReliable = false;
    else firstLineBytes = read.tailOffsetBytes + utf8Length(`${split[0] ?? ""}\n`);
  }
  const partialHead = firstLineBytes > read.tailOffsetBytes;
  // The window opens on the file's own first message line (right after its
  // header): the whole conversation from Line 1 is in hand.
  const opensFile = firstLineBytes <= headEndBytes;
  let lineOffset = firstLineBytes;
  if (partialHead) split.shift();
  // The element after the final LF is empty when the window closes on a line
  // boundary; a line the writer has not finished yet stays as it is (the parser
  // tolerates it) rather than costing the newest message of a live file.
  if (split.at(-1) === "") split.pop();
  const lines: { offset: number; obj?: Record<string, unknown> }[] = [];
  for (let i = 0; i < split.length; i++) {
    const text = split[i];
    const at = lineOffset;
    lineOffset += (read.lineBytes?.[i + (partialHead ? 1 : 0)] ?? utf8Length(text)) + 1;
    if (text) lines.push({ obj: parseJsonObject(text), offset: at });
  }
  if (!lines.length) return undefined;

  const headerObj = parseJsonObject(read.headLine);
  if (!headerObj) return undefined;

  // Pi files are trees, and a `/tree` branch can append dead entries after the
  // active leaf. Resolve the active branch before counting turns; otherwise a
  // dead branch at EOF would consume the whole tail window.
  let windowLines = lines;
  if (headerObj.type === "session") {
    const entries = lines.map(({ obj }) => obj).filter((obj): obj is PiTreeEntry => Boolean(obj));
    const branch = new Set(activeBranch(entries, piActiveLeafId(headerObj, entries)));
    windowLines = lines.filter(({ obj }) => obj && branch.has(obj as PiTreeEntry));
    if (!windowLines.length) return undefined;
  }

  let start = 0;
  let turns = 0;
  let earliestBoundary = -1;
  const messages = windowLines.map(({ obj }) => obj?.type === "message" ? obj.message : undefined);
  for (let at = windowLines.length - 1; at >= 0; at--) {
    if (!isCanonicalTurnBoundary(messages, at)) continue;
    turns++;
    // The scan runs downward, so the last boundary it meets is the earliest one.
    earliestBoundary = at;
    if (turns >= minTurns) {
      start = at;
      break;
    }
  }
  if (turns < minTurns) {
    // Not enough turns in this window. A window that opens the file shows all it
    // has; one that starts mid-file cannot show a turn it began inside, so it
    // opens on the earliest whole turn it holds — and asks the caller to read a
    // wider window when it holds none.
    if (opensFile) start = 0;
    else if (earliestBoundary < 0) return undefined;
    else start = earliestBoundary;
  }
  // The file's first active-branch entry is in hand: nothing older is left to load.
  const reachedStart = opensFile && start === 0;
  const parsed: Record<string, unknown>[] = [headerObj];
  // A positioned tail normally cuts away the first kept entry's parent. Re-root
  // that boundary entry — and only it: a line that keeps its own `parentId: null`
  // is already a root, and re-rooting the line after it would drop the first message.
  for (let i = start; i < windowLines.length; i++) {
    const obj = windowLines[i].obj;
    if (!obj) continue;
    if (i === start && typeof obj.parentId === "string" && obj.parentId) {
      parsed.push({ ...obj, parentId: null });
    } else {
      parsed.push(obj);
    }
  }
  const snap = parseSessionLines(parsed, options);
  if (!snap) return undefined;
  return {
    ...snap,
    truncatedHead: !reachedStart,
    headOffsetBytes: reachedStart ? 0 : lineOffsetsReliable ? windowLines[start].offset : undefined,
    totalBytes: read.totalBytes,
    mtimeMs: read.mtimeMs,
  };
}

/** Parses a whole in-memory file through the tail window. Tests and small-file fallbacks use this; production large files arrive through the daemon's fixed-position read instead. */
export function parseSessionSnapshotTailFirst(
  raw: string,
  options?: SessionSnapshotOptions & { maxTailBytes?: number; minTurns?: number },
): SessionSnapshot | undefined {
  const maxTailBytes = Math.max(1024, options?.maxTailBytes ?? 256 * 1024);
  const totalBytes = utf8Length(raw);
  const firstNl = raw.indexOf("\n");
  if (firstNl < 0) return parseSessionSnapshot(raw, options);
  const headLine = raw.slice(0, firstNl);
  if (totalBytes <= maxTailBytes) {
    const snap = parseSessionSnapshot(raw, options);
    return snap ? { ...snap, truncatedHead: false, headOffsetBytes: 0, totalBytes } : undefined;
  }
  // The character-index window can overshoot slightly for non-ASCII content;
  // the daemon path is byte-exact, and this in-memory fallback is only a
  // correctness fallback. Never include the header line itself in the tail.
  let charStart = Math.max(firstNl + 1, raw.length - maxTailBytes);
  while (charStart > firstNl + 1 && raw[charStart - 1] !== "\n") charStart--;
  const tailOffsetBytes = utf8Length(raw.slice(0, charStart));
  // `charStart` is a line start by construction: the window's first line is whole.
  return parseSessionTailSnapshot(
    { headLine, tailText: raw.slice(charStart), tailOffsetBytes, totalBytes, headEndBytes: utf8Length(`${headLine}\n`), lineStartBytes: tailOffsetBytes },
    options,
  );
}

/** Reads companion `message_edit` entries from `${path}.pipi-edits.jsonl`, returning `[]` when absent. */
export async function readSessionEdits(path: string): Promise<SessionMessageEdit[]> {
  if (!path || (!path.endsWith(".jsonl") && !path.endsWith(".pipi-agent.jsonl"))) return [];
  const raw = await fs.readFile(`${path}.pipi-edits.jsonl`, "utf8").catch(() => "");
  return parseEdits(raw) as SessionMessageEdit[];
}

/** Applies persisted `message_edit` overlays and (when `persona`) strips silent protocol endings. */
export function applySessionEdits(
  messages: AgentMessage[],
  edits: readonly SessionMessageEdit[],
  persona = true,
): AgentMessage[] {
  if (!persona && !edits.length) return messages;
  return editSnapshot(messages, edits, persona) as AgentMessage[];
}

/** Reads and parses a saved session `.jsonl` / `.pipi-agent.jsonl` file directly from disk. */
export async function readSessionSnapshot(path: string, options?: SessionSnapshotOptions): Promise<SessionSnapshot | undefined> {
  if (!path || (!path.endsWith(".jsonl") && !path.endsWith(".pipi-agent.jsonl"))) return undefined;
  try {
    const [raw, edits] = await Promise.all([
      fs.readFile(path, "utf8"),
      options?.persona ? readSessionEdits(path) : Promise.resolve([] as SessionMessageEdit[]),
    ]);
    const snap = parseSessionSnapshot(raw, options);
    if (!snap) return undefined;
    return options?.persona ? { ...snap, messages: applySessionEdits(snap.messages, edits, true) } : snap;
  } catch {
    return undefined;
  }
}
