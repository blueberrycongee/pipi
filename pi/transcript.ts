import { compactNumber, validTimestamp } from "../lib/format";
export { compactNumber };
import { trFor, tfFor, type Lang } from "../lib/i18n";
import { type ReplyPart, splitReplyMessage } from "../lib/doc-wire";
import { mediaRowFromProtocolBlock, normalizeMcpToolName, splitFileMessage, type FileAttachment, type MediaItem } from "../lib/media";
import { personaCardFromProtocolBlock, type CreatedPersonaCard } from "../lib/persona-card";
import { automationReceiptFromProtocolBlock, type AutomationReceipt } from "../lib/automation-receipt";
import { stripDuplicateErrorEcho } from "../sidecar/error-echo.mjs";
import { structuralRowMaterializer } from "../lib/structural-rows";
import type {
  AgentMessage,
  AssistantMessage,
  AssistantMessageEvent,
  AudioContent,
  ImageContent,
  MediaResourceContent,
  SessionEvent,
  MessageVersion,
  TextContent,
  ToolResult,
  ToolResultBlock,
  ToolResultMessage,
  UserMessage,
} from "./protocol";

/**
 * The transcript: a session's messages as the rows the chat shows.
 *
 * Pi's messages nest content blocks; the chat is flat. An assistant message
 * becomes one row per block (prose, thinking, a tool call), and a tool's
 * result joins its call's row. Rows are immutable: a change replaces the row
 * with a new object under the same `id`, which is what the list diffs by.
 */
export type Row =
  /** `queued`: staged behind the agent's queue — on screen, but not sent into the run yet. */
  | {
      kind: "user";
      id: string;
      text: string;
      images: number;
      imageBlocks?: ImageContent[];
      at?: number;
      queued?: boolean;
      reply?: ReplyPart;
      /** The coalesced burst this bubble was shown as part of; never a visual difference of its own. */
      burst?: string;
      /** Local delivery lifecycle of an optimistically staged message; absent once the agent's echo confirms it. */
      deliveryState?: "sending" | "failed" | "retrying";
      deliveryError?: string;
      failCount?: number;
      /** Exactly what a one-click retry puts back on the wire. */
      deliveryPayload?: { text: string; wire: string; images: ImageContent[]; mode: "steer" | "followUp"; ids?: string[]; burstKey?: string };
    }
  | ({ kind: "text"; id: string; text: string; streaming: boolean; editKey?: string; versions?: MessageVersion[]; /** Transient in-place edit affordance while `message_edit` runs; runtime-only, never wire or history state. */ editing?: boolean; /** The prose of a message that called no tools: the turn's answer. Known once the message ended. */ final?: boolean } & TurnStamp)
  | ({ kind: "thinking"; id: string; text: string; streaming: boolean; redacted: boolean; durationMs?: number } & TurnStamp)
  | ({ kind: "media"; id: string; title?: string; items: MediaItem[] } & TurnStamp)
  | ({ kind: "persona-card"; id: string; card: CreatedPersonaCard } & TurnStamp)
  /** A created or updated automation, surfaced whether or not its tool call is folded away. */
  | ({ kind: "automation-receipt"; id: string; receipt: AutomationReceipt } & TurnStamp)
  | ToolRow
  | { kind: "bash"; id: string; command: string; output: string; running: boolean; exitCode?: number; cancelled: boolean; truncated: boolean }
  | { kind: "notice"; id: string; tone: "info" | "warning" | "error"; title: string; text: string }
  | { kind: "summary"; id: string; title: string; text: string }
  /** An answer another session delivered back (`<pipi-message>` envelope), shown as a from-session row. */
  | { kind: "delivery"; id: string; from: string; fromTitle: string; agent: string; status: string; text: string; at?: number; attachments?: FileAttachment[] }
  /** Something that happened outside and woke this session (`<pipi-event>` envelope, from a trigger), shown as an event row. */
  | {
      kind: "event";
      id: string;
      eventId: string;
      trigger: string;
      name: string;
      source: string;
      topic?: string;
      summary?: string;
      count?: number;
      test?: boolean;
      text: string;
      at?: number;
      attachments?: FileAttachment[];
    };

/** When the turn a row belongs to started, and on the turn's first row, how long the turn took once it is over. */
export interface TurnStamp {
  silentEdit?: boolean;
  /** A background orchestration turn whose protocol-only ending was withheld from the chat stream. */
  silentOrchestration?: boolean;
  at?: number;
  t0?: number;
  turnMs?: number;
  turnStart?: boolean;
}

const isTurnRow = (row: Row): row is Extract<Row, { kind: "text" | "thinking" | "tool" | "media" | "persona-card" | "automation-receipt" }> =>
  row.kind === "text" ||
  row.kind === "thinking" ||
  row.kind === "tool" ||
  row.kind === "media" ||
  row.kind === "persona-card" ||
  row.kind === "automation-receipt";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}


const MEMORY_VISUAL_CHARS = 64 * 1024;

/** The external bridge keeps only the first 64 KiB of heavyweight strings in memory; disk keeps the whole line. For visual equality the retained prefix is the meaningful part. */
function sameMemoryVisualString(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length <= MEMORY_VISUAL_CHARS || b.length <= MEMORY_VISUAL_CHARS) return false;
  return a.slice(0, MEMORY_VISUAL_CHARS) === b.slice(0, MEMORY_VISUAL_CHARS);
}

function sameMemoryVisualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === "string" && typeof b === "string") return sameMemoryVisualString(a, b);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameMemoryVisualJson(a[i], b[i])) return false;
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!(k in bo) || bo[k] === undefined || !sameMemoryVisualJson(ao[k], bo[k])) return false;
  }
  return true;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameJsonValue(a[i], b[i])) return false;
    }
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!(k in bo) || bo[k] === undefined || !sameJsonValue(ao[k], bo[k])) return false;
  }
  return true;
}

const COMPACTION_AFTER_EN = / to about [\d.]+[kM]?(?= tokens$)/;
const COMPACTION_AFTER_ZH = /，压缩至约 [\d.]+[kM]?$/;
const normalizeSummaryTitle = (title: string) =>
  title.replace(COMPACTION_AFTER_EN, "").replace(COMPACTION_AFTER_ZH, "");

function humanizedProviderError(raw: string, irreversibleCopy: string, structuralCopy: string): string | undefined {
  let text = raw.trim();
  let code = "";
  if (text.startsWith("{") || /^\d{3}\s*\{/.test(text)) {
    try {
      const parsed = JSON.parse(text.replace(/^\d{3}\s+/, "")) as { error?: { message?: unknown; type?: unknown }; message?: unknown; type?: unknown };
      const inner = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
      if (typeof inner?.message === "string" && inner.message.trim()) text = inner.message.trim();
      if (typeof inner?.type === "string") code = inner.type;
    } catch {}
  }
  const haystack = `${text}\n${code}`;
  if (/invalid_encrypted_content|encrypted\s+(?:thinking|reasoning)[\s\S]{0,240}(?:not\s+valid|invalid|signature)/i.test(haystack)) return irreversibleCopy;
  if (/missing\s+text\s+in\s+content|input\s+text\s+(?:is|was)\s+empty|content\s+block[\s\S]{0,120}(?:empty|missing\s+text)|text\s+(?:must not|cannot be)\s+be?\s*empty/i.test(haystack)) return structuralCopy;
  if (/tool_use[^\n]{0,240}(?:without|missing|no)[^\n]{0,120}tool_result|orphan(?:ed)?\s+tool_use|unexpected\s+tool_result|tool_result[^\n]{0,240}(?:without|missing|no)[^\n]{0,120}tool_use/i.test(haystack)) return structuralCopy;
  if (/image\/[\w.+-]+[^\n]{0,160}base64|base64[^\n]{0,160}(?:image|decode|invalid)|could not process image|invalid image data/i.test(haystack)) return structuralCopy;
  return undefined;
}

function formatProviderError(raw: string): string {
  const trimmed = raw.trim();
  const brace = trimmed.indexOf("{");
  if (brace >= 0 && trimmed.endsWith("}")) {
    const prefix = trimmed.slice(0, brace).trim();
    try {
      const parsed = JSON.parse(trimmed.slice(brace)) as Record<string, unknown>;
      const inner = parsed.error && typeof parsed.error === "object" ? (parsed.error as Record<string, unknown>) : parsed;
      const msg = typeof inner.message === "string" && inner.message.trim() ? inner.message.trim() : undefined;
      if (msg) {
        const meta: string[] = [];
        if (prefix && /^\d{3}$/.test(prefix)) meta.push(prefix);
        const code =
          typeof inner.code === "string" && inner.code
            ? inner.code
            : typeof inner.type === "string" && inner.type && inner.type !== "error"
              ? inner.type
              : undefined;
        if (code) meta.push(code);
        return meta.length ? `${msg} (${meta.join(" · ")})` : msg;
      }
    } catch {}
  }
  return trimmed;
}

/** Whether two rows render the same conversation content on screen (ignoring row ids and live-vs-disk timing skew). */
export function sameVisualRow(a: Row, b: Row): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (isTurnRow(a) && isTurnRow(b)) {
    if (Boolean(a.turnStart) !== Boolean(b.turnStart)) return false;
    if (Boolean(a.silentEdit) !== Boolean(b.silentEdit)) return false;
    if (Boolean(a.silentOrchestration) !== Boolean(b.silentOrchestration)) return false;
  }
  switch (a.kind) {
    case "user": {
      const bu = b as Extract<Row, { kind: "user" }>;
      return (
        a.text === bu.text &&
        a.images === bu.images &&
        (a.imageBlocks?.length ?? 0) === (bu.imageBlocks?.length ?? 0) &&
        Boolean(a.queued) === Boolean(bu.queued) &&
        a.deliveryState === bu.deliveryState &&
        a.deliveryError === bu.deliveryError &&
        (a.failCount ?? 0) === (bu.failCount ?? 0) &&
        sameJsonValue(a.reply, bu.reply)
      );
    }
    case "text": {
      const bt = b as Extract<Row, { kind: "text" }>;
      return (
        a.text === bt.text &&
        a.streaming === bt.streaming &&
        Boolean(a.editing) === Boolean(bt.editing) &&
        Boolean(a.final) === Boolean(bt.final) &&
        a.editKey === bt.editKey &&
        sameJsonValue(a.versions, bt.versions)
      );
    }
    case "thinking": {
      const bth = b as Extract<Row, { kind: "thinking" }>;
      return sameMemoryVisualString(a.text, bth.text) && a.streaming === bth.streaming && a.redacted === bth.redacted;
    }
    case "media": {
      const bm = b as Extract<Row, { kind: "media" }>;
      return a.title === bm.title && sameJsonValue(a.items, bm.items);
    }
    case "persona-card": {
      const bc = b as Extract<Row, { kind: "persona-card" }>;
      return sameJsonValue(a.card, bc.card);
    }
    case "automation-receipt": {
      const br = b as Extract<Row, { kind: "automation-receipt" }>;
      return sameJsonValue(a.receipt, br.receipt);
    }
    case "tool": {
      const btool = b as ToolRow;
      return (
        a.name === btool.name &&
        a.status === btool.status &&
        sameMemoryVisualString(a.output, btool.output) &&
        a.images === btool.images &&
        (a.imageBlocks?.length ?? 0) === (btool.imageBlocks?.length ?? 0) &&
        (a.resources?.length ?? 0) === (btool.resources?.length ?? 0) &&
        Boolean(a.background) === Boolean(btool.background) &&
        sameMemoryVisualJson(a.args, btool.args) &&
        sameMemoryVisualJson(a.details, btool.details)
      );
    }
    case "bash": {
      const bb = b as Extract<Row, { kind: "bash" }>;
      return (
        a.command === bb.command &&
        a.output === bb.output &&
        a.running === bb.running &&
        a.exitCode === bb.exitCode &&
        a.cancelled === bb.cancelled &&
        a.truncated === bb.truncated
      );
    }
    case "notice": {
      const bn = b as Extract<Row, { kind: "notice" }>;
      return a.tone === bn.tone && a.title === bn.title && a.text === bn.text;
    }
    case "summary": {
      const bs = b as Extract<Row, { kind: "summary" }>;
      return a.text === bs.text && normalizeSummaryTitle(a.title) === normalizeSummaryTitle(bs.title);
    }
    case "delivery": {
      const bd = b as Extract<Row, { kind: "delivery" }>;
      return (
        a.from === bd.from &&
        a.fromTitle === bd.fromTitle &&
        a.agent === bd.agent &&
        a.status === bd.status &&
        a.text === bd.text &&
        sameJsonValue(a.attachments, bd.attachments)
      );
    }
    case "event": {
      const be = b as Extract<Row, { kind: "event" }>;
      return (
        a.eventId === be.eventId &&
        a.trigger === be.trigger &&
        a.name === be.name &&
        a.source === be.source &&
        a.summary === be.summary &&
        a.text === be.text &&
        sameJsonValue(a.attachments, be.attachments)
      );
    }
  }
}

/** Whether two row lists show the same visual conversation. */
export function sameVisualRows(a: readonly Row[], b: readonly Row[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameVisualRow(a[i], b[i])) return false;
  }
  return true;
}

/** Diagnostic helper returning the first index where two row lists visually diverge (`undefined` when identical). */
export function firstVisualRowDiff(
  a: readonly Row[],
  b: readonly Row[],
): { index: number; a?: Row; b?: Row } | undefined {
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    if (i >= a.length || i >= b.length || !sameVisualRow(a[i], b[i])) {
      return { index: i, a: a[i], b: b[i] };
    }
  }
  return undefined;
}

/** What a row says, apart from its minted row id: two loads of a conversation pair their rows up by it (`adopt`). */
const signature = (row: Row): string => {
  switch (row.kind) {
    case "user":
      return `user\n${row.images}\n${row.reply?.target ?? ""}\n${row.text}`;
    case "text":
    case "thinking":
      return `${row.kind}\n${row.text}`;
    case "media":
      return `media\n${row.title ?? ""}\n${canonicalJson(row.items)}`;
    case "persona-card":
      return `persona-card\n${row.card.eventId}\n${row.card.sessionId}`;
    case "automation-receipt":
      return `automation-receipt\n${row.receipt.eventId}`;
    case "tool":
      return `tool\n${row.callId ?? row.id}\n${row.name}\n${canonicalJson(row.args)}`;
    case "bash":
      return `bash\n${row.command}`;
    case "notice":
      return `notice\n${row.title}\n${row.text}`;
    case "summary":
      return `summary\n${normalizeSummaryTitle(row.title)}\n${row.text}`;
    case "delivery":
      return `delivery\n${row.from}\n${row.text}\n${canonicalJson(row.attachments)}`;
    case "event":
      return `event\n${row.eventId}\n${row.text}\n${canonicalJson(row.attachments)}`;
  }
};

/**
 * `signature` minus the canonical JSON of a row's payload: equal for any two rows
 * whose signatures could be equal (never a false negative), and free of the
 * expensive `canonicalJson` walk. It answers one question in `adopt` — could a
 * shared prefix row's signature collide with a diverged suffix row's — which is
 * all that decides whether the two halves pair exactly as one array would.
 */
const signatureKey = (row: Row): string => {
  switch (row.kind) {
    case "media":
      return `media\n${row.title ?? ""}`;
    case "persona-card":
      return `persona-card\n${row.card.eventId}\n${row.card.sessionId}`;
    case "automation-receipt":
      return `automation-receipt\n${row.receipt.eventId}`;
    case "tool":
      return `tool\n${row.callId ?? row.id}\n${row.name}`;
    case "delivery":
      return `delivery\n${row.from}\n${row.text}`;
    case "event":
      return `event\n${row.eventId}\n${row.text}`;
    // Every other kind's signature is already plain text: the key is the signature.
    case "user":
    case "text":
    case "thinking":
    case "bash":
    case "notice":
    case "summary":
      return signature(row);
  }
};

/** Whether `adopt` may pair these two rows positionally off their shared prefix:
 * the same picture, and the same signature (a tool row's wire id is part of it —
 * `callId ?? id`, exactly as `signature` and `matchGap` key it, so a row an
 * engine sent without a wire id never pairs off its position alone). */
const samePrefixRow = (old: Row, row: Row): boolean =>
  sameVisualRow(old, row) && (row.kind !== "tool" || ((old as ToolRow).callId ?? old.id) === (row.callId ?? row.id));

/** The length of the leading run of rows both loads show identically. */
const sharedVisualPrefix = (before: readonly Row[], fresh: readonly Row[]): number => {
  const limit = Math.min(before.length, fresh.length);
  let prefix = 0;
  while (prefix < limit && samePrefixRow(before[prefix], fresh[prefix])) prefix++;
  return prefix;
};

/**
 * Whether a signature can appear both in a load's shared prefix and in its diverged
 * suffix. Such a signature is unique in the suffix alone but not in the whole array,
 * so it must not become an anchor there; the caller then matches the entire array.
 */
const prefixSignaturesCross = (before: readonly Row[], beforePrefix: number, fresh: readonly Row[], freshPrefix: number): boolean => {
  if (freshPrefix >= fresh.length || beforePrefix === 0) return false;
  const suffix = new Set<string>();
  const kinds = new Set<Row["kind"]>();
  for (let i = freshPrefix; i < fresh.length; i++) {
    suffix.add(signatureKey(fresh[i]));
    kinds.add(fresh[i].kind);
  }
  for (let i = 0; i < beforePrefix; i++) {
    const old = before[i];
    // A kind the tail does not carry cannot share a signature with it: skip its key.
    if (kinds.has(old.kind) && suffix.has(signatureKey(old))) return true;
  }
  return false;
};

const isProcessBlock = (block: AssistantMessage["content"][number]): boolean =>
  block.type === "toolCall" || block.type === "thinking";

/** Whether the message answered its turn: called no tools without failing, or —
 * a turn held in one message, as the bridge plays ACP harnesses — ended on
 * prose/media after its steps. One still calling tools or that failed answers nothing. */
const answeredTurn = (message: AssistantMessage): boolean => {
  if (message.stopReason === "error" || message.stopReason === "deferred") return false;
  if (!message.content.some((block) => block.type === "toolCall")) return true;
  const last = message.content.at(-1);
  return message.stopReason !== "toolUse" && Boolean(last && !isProcessBlock(last));
};

export interface ToolRow extends TurnStamp {
  kind: "tool";
  id: string;
  /** The wire `toolCallId` from the harness (before any `~k` occurrence suffix). */
  callId?: string;
  name: string;
  /** The arguments once the call is complete; while it streams, what has parsed so far. */
  args: Record<string, unknown>;
  /** `call`: the model is still writing the call. `queued`: written, not yet started. */
  status: "call" | "queued" | "running" | "done" | "error";
  output: string;
  /** Lines/chars omitted from the in-memory cap once the result finished; the complete log remains in the session file. */
  hiddenLines?: number;
  hiddenChars?: number;
  images: number;
  imageBlocks?: ImageContent[];
  resources?: (AudioContent | MediaResourceContent)[];
  details?: unknown;
  durationMs?: number;
  background?: boolean;
  /** While `status === "call"`, the argument key whose string value has not seen its closing quote yet. */
  incompleteArg?: string;
}

const textOf = (content: string | ToolResultBlock[] | undefined) =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n");

/** Finished tool results are display state, not the log of record: keep their leading ~64 KB of UTF-16 heap / 600 lines only. */
export const TOOL_OUTPUT_MEMORY_CHARS = 32 * 1024;
export const TOOL_OUTPUT_MEMORY_LINES = 600;
const TOOL_ARG_CONTENT_MEMORY_CHARS = 32 * 1024;

interface CappedToolOutput {
  output: string;
  hiddenLines?: number;
  hiddenChars?: number;
}

function capToolOutput(output: string): CappedToolOutput {
  const totalLines = output.length ? output.split("\n").length : 0;
  if (output.length <= TOOL_OUTPUT_MEMORY_CHARS && totalLines <= TOOL_OUTPUT_MEMORY_LINES) return { output };
  let kept = "";
  let fullLines = 0;
  let pos = 0;
  while (fullLines < TOOL_OUTPUT_MEMORY_LINES && pos < output.length) {
    const nl = output.indexOf("\n", pos);
    const end = nl === -1 ? output.length : nl + 1;
    if (kept.length + (end - pos) > TOOL_OUTPUT_MEMORY_CHARS) break;
    kept += output.slice(pos, end);
    pos = end;
    fullLines++;
    if (nl === -1) break;
  }
  if (pos < output.length && kept.length < TOOL_OUTPUT_MEMORY_CHARS && fullLines < TOOL_OUTPUT_MEMORY_LINES) {
    kept += output.slice(pos, pos + (TOOL_OUTPUT_MEMORY_CHARS - kept.length));
  }
  const hiddenChars = output.length - kept.length;
  if (hiddenChars <= 0) return { output };
  return { output: kept, hiddenLines: Math.max(1, totalLines - fullLines), hiddenChars };
}

/** The output patch for one result. Empty text means the result was media-only and the prior output stays untouched. */
function toolOutputPatch(row: ToolRow, text: string): Pick<ToolRow, "output" | "hiddenLines" | "hiddenChars"> {
  if (!text) return { output: row.output, ...(row.hiddenLines !== undefined ? { hiddenLines: row.hiddenLines } : {}), ...(row.hiddenChars !== undefined ? { hiddenChars: row.hiddenChars } : {}) };
  const capped = capToolOutput(text);
  return {
    output: capped.output,
    ...(capped.hiddenLines !== undefined ? { hiddenLines: capped.hiddenLines } : {}),
    ...(capped.hiddenChars !== undefined ? { hiddenChars: capped.hiddenChars } : {}),
  };
}

/** Large file-write payloads are needed by the agent, not retained at full size as display state. */
function capToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  let out = args;
  let copied = false;
  for (const [key, value] of Object.entries(args)) {
    if (key !== "content" || typeof value !== "string" || value.length <= TOOL_ARG_CONTENT_MEMORY_CHARS) continue;
    if (!copied) {
      out = { ...args };
      copied = true;
    }
    out[key] = value.slice(0, TOOL_ARG_CONTENT_MEMORY_CHARS);
  }
  return out;
}

/** Once a local/materialized path exists, inline base64 is duplicate memory rather than display state. */
function storedImageBlock(block: ImageContent): ImageContent {
  if (!block.data || !(block.cachePath || block.path)) return block;
  const { data: _data, ...stored } = block;
  return stored as ImageContent;
}

const imagesOf = (content: string | ToolResultBlock[] | undefined) =>
  typeof content === "string" ? 0 : (content ?? []).filter((block) => block.type === "image").length;

const imageBlocksOf = (content: string | ToolResultBlock[] | undefined): ImageContent[] =>
  typeof content === "string"
    ? []
    : (content ?? [])
        .filter((block): block is ImageContent => block.type === "image" && ((typeof block.data === "string" && block.data.length > 0) || Boolean(block.cachePath || block.path)))
        .map(storedImageBlock);

const resourcesOf = (content: string | ToolResultBlock[] | undefined): (AudioContent | MediaResourceContent)[] =>
  typeof content === "string"
    ? []
    : (content ?? []).filter(
        (block): block is AudioContent | MediaResourceContent =>
          (block.type === "audio" && typeof block.data === "string" && block.data.length > 0) ||
          (block.type === "resource" && (typeof block.uri === "string" || typeof block.data === "string")),
      );

/** One `<pipi-message …>…</pipi-message>` envelope the daemon delivers. Attribute order is not protocol. */
const PIPPI_MESSAGE = /<pipi-message\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/pipi-message>/g;
const PIPPI_ATTR = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const unattr = (text: string) =>
  text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export interface PippiDelivery {
  from: string;
  fromTitle: string;
  agent: string;
  status: string;
  text: string;
  at?: number;
  attachments?: FileAttachment[];
}

function pipiAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const pair of raw.matchAll(PIPPI_ATTR)) {
    const key = pair[1];
    if (attrs[key] === undefined) attrs[key] = unattr(pair[2] ?? pair[3] ?? "");
  }
  return attrs;
}

function deliveryTrailerAttachments(trailer: string): FileAttachment[] {
  const notes = /(?:\r?\n(?:\[Image: [^\r\n]*\]|\[Image omitted: [^\r\n]*\]))+$/;
  return splitFileMessage(trailer.trim().replace(notes, "").trim()).files;
}

/** The exact protocol-only endings a silent orchestration/edit turn may use. */
const SILENT_ENDING = /^(?:\[edited\]|<no-reply\s*\/>|<pipi-noop\s*\/>)$/i;
const RUNAWAY_SILENT_START = /^(?:\[edited\]|<no-reply\s*\/>|<pipi-noop\s*\/>)[ \t]*(?:\r?\n[ \t]*)+(?:user[ \t]*(?:\r?\n[ \t]*)+)?<USER_REQUEST>/i;
const RUNAWAY_PROTOCOL_SHELL = /(?:(?:^(?:\[edited\]|<no-reply\s*\/>|<pipi-noop\s*\/>)[ \t]*(?:\r?\n[ \t]*)+|^user[ \t]*(?:\r?\n[ \t]*)+)?<USER_REQUEST>\s*<pipi-message\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>[\s\S]*?<\/pipi-message>\s*<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>)?)/gim;

const insideFence = (text: string, offset: number): boolean => {
  let fence: { char: string; length: number } | undefined;
  for (const line of text.slice(0, offset).split(/\r?\n/)) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const [, marks, rest] = match;
    if (!fence) fence = { char: marks[0], length: marks.length };
    else if (marks[0] === fence.char && marks.length >= fence.length && rest.trim() === "") fence = undefined;
  }
  return fence !== undefined;
};

export function stripRunawayProtocolShell(text: string): string {
  const token = "\u0000pipi-runaway-shell\u0000";
  const marked = text.replace(RUNAWAY_PROTOCOL_SHELL, (match, offset, whole) => (
    insideFence(whole, offset) ? match : token
  ));
  if (marked === text) return text;
  return marked.replace(/\s*\u0000pipi-runaway-shell\u0000\s*/g, (match, offset, whole) => {
    const before = whole.slice(0, offset);
    const after = whole.slice(offset + match.length);
    if (!before || !after) return "";
    if (!match.includes("\n")) return " ";
    return (match.match(/\r\n|\n|\r/g) ?? []).length > 2 ? "\n\n" : "\n";
  });
}

const silentMarkerLine = (line: string): boolean => {
  const trimmed = line.trim();
  const unwrapped = trimmed.replace(/^`+/, "").replace(/`+$/, "").trim();
  return SILENT_ENDING.test(unwrapped);
};

/** A message opening on the silence protocol is silent however much noise follows the marker. */
const silentProtocolOpening = (text: string): boolean => {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const firstLine = trimmed.split(/\r?\n/, 1)[0];
  if (/^ {0,3}(?:`{3,}|~{3,})/.test(firstLine)) return false;
  const unwrapped = trimmed.replace(/^`+/, "").trimStart();
  return /^(?:\[edited\]|<no-reply\s*\/>|<pipi-noop\s*\/>)/i.test(unwrapped);
};

const stripSilentMarkerLines = (text: string): string => {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let fence: { char: string; length: number } | undefined;
  let removed = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const inside = fence !== undefined;
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!inside && silentMarkerLine(line)) {
      removed = true;
      if (kept.at(-1) === "" && lines[index + 1] === "") index++;
      continue;
    }
    kept.push(line);
    if (match) {
      const [, marks, rest] = match;
      if (!fence) fence = { char: marks[0], length: marks.length };
      else if (marks[0] === fence.char && marks.length >= fence.length && rest.trim() === "") fence = undefined;
    }
  }
  if (!removed) return text;
  const joined = kept.join("\n");
  return joined.trim() ? joined.replace(/^\n+/, "").replace(/\n+$/, "") : "";
};

/** Removes protocol-only endings without cutting inline prose that merely discusses them. */
export function stripSilentProtocol(text: string): string {
  if (RUNAWAY_SILENT_START.test(text.trim()) || silentProtocolOpening(text)) return "";
  return stripSilentMarkerLines(stripRunawayProtocolShell(text));
}

const silentEditEnding = (text: string): boolean => !stripSilentProtocol(text).trim();

export function visibleEditVersions(versions: readonly MessageVersion[] | undefined): MessageVersion[] {
  return (versions ?? []).flatMap((version) => {
    const content = stripSilentProtocol(version.content);
    return content.trim() && !silentEditEnding(content) ? [{ ...version, content }] : [];
  });
}

const simpleSilentOpeningPrefix = (text: string, marker: string): boolean => {
  const lower = text.toLowerCase();
  return marker.startsWith(lower) || lower.startsWith(marker);
};

/** Incremental form of a self-closing silence marker (`<no-reply/>`, `<pipi-noop/>`): hides every prefix without ever joining a fenced block's lines together. */
const tagSilentOpeningPrefix = (text: string, literal: string): boolean => {
  const lower = text.toLowerCase();
  const shared = Math.min(lower.length, literal.length);
  for (let index = 0; index < shared; index++) {
    if (lower[index] !== literal[index]) return false;
  }
  if (lower.length <= literal.length) return true;
  let index = literal.length;
  while (index < lower.length && /\s/.test(lower[index])) index++;
  if (index === lower.length) return true;
  if (lower[index] !== "/") return false;
  if (index + 1 === lower.length) return true;
  return lower[index + 1] === ">";
};

/** Whether the stream so far can still open on a silence marker; three or more opening backticks are a fence instead. */
const silentOpeningPrefix = (text: string): boolean => {
  let rest = text.replace(/^\s+/, "");
  if (!rest) return true;
  if (/^~{3,}/.test(rest)) return false;
  const backticks = rest.match(/^`+/)?.[0].length ?? 0;
  if (backticks >= 3) return false;
  if (backticks) {
    rest = rest.slice(backticks).replace(/^\s+/, "");
    if (!rest) return true;
  }
  return simpleSilentOpeningPrefix(rest, "[edited]") || tagSilentOpeningPrefix(rest, "<no-reply") || tagSilentOpeningPrefix(rest, "<pipi-noop");
};

function silentStreamWithheld(text: string): boolean {
  if (!text.trim()) return true;
  if (silentEditEnding(text)) return true;
  return silentOpeningPrefix(text);
}

const RUNAWAY_TAG = /<USER_REQUEST>/i;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** Every character a silence marker line can hold (`silentMarkerLine`); one outside the set rules the line out for good. */
const MARKER_CHARS = /^[\s`[\]<>/\-editnorply]*$/i;

/**
 * One streaming persona text block, filtered as it grows: `visible()` answers
 * exactly what `stripSilentProtocol` and `silentStreamWithheld` answer for the
 * whole text, but each delta is read once, as it arrives, instead of the whole
 * text being split and rescanned on every delta. Anything rare — a runaway
 * `<USER_REQUEST>` shell or a protocol line to cut — falls back to the full functions.
 */
class SilentStream {
  raw = "";
  /** The unfinished last line, kept only while it may still be a marker or a fence line. */
  #line = "";
  /** The unfinished line holds only marker characters so far. */
  #lineMarker = true;
  /** Whether the unfinished line opens (after up to three spaces) on a fence character; `undefined` until known. */
  #lineFence: boolean | undefined;
  #lineSpaces = 0;
  #fence: { char: string; length: number } | undefined;
  /** A finished protocol line outside fences was found: the full strip owns this text from now on. */
  #removed = false;
  #runaway = false;
  /** The last characters read, enough to find a `<USER_REQUEST>` split across deltas. */
  #recent = "";
  /** 0 still may open on a silence marker, 1 cannot any more, 2 opened on one (withheld for good). */
  #opening = 0;

  constructor(raw: string) {
    this.append(raw);
  }

  append(delta: string) {
    this.raw += delta;
    if (!this.#runaway) {
      const probe = this.#recent + delta;
      this.#runaway = RUNAWAY_TAG.test(probe);
      this.#recent = probe.slice(-13);
    }
    if (this.#removed) return;
    let from = 0;
    for (let nl = delta.indexOf("\n"); nl !== -1; nl = delta.indexOf("\n", from)) {
      this.#feed(delta.slice(from, nl));
      if (this.#finishLine()) {
        this.#removed = true;
        return;
      }
      from = nl + 1;
    }
    this.#feed(from ? delta.slice(from) : delta);
  }

  /** The row's visible text, or `undefined` while the stream stays withheld. */
  visible(): string | undefined {
    const text = this.raw;
    if (this.#opening === 0) {
      // Both turn permanent: a prefix that cannot open on a marker never will, and one that did stays silent.
      if (silentOpeningPrefix(text)) {
        if (silentProtocolOpening(text)) this.#opening = 2;
        return undefined;
      }
      this.#opening = 1;
    }
    if (this.#opening === 2) return undefined;
    if (!this.#runaway && !this.#removed && !(!this.#fence && this.#lineMarker && silentMarkerLine(this.#line))) {
      // Nothing to strip: the text is its own visible form, and it has a visible character (it could not open on a marker).
      return text;
    }
    const visible = stripSilentProtocol(text);
    return visible.trim() ? visible : undefined;
  }

  #feed(piece: string) {
    if (!piece) return;
    if (this.#lineFence === undefined) {
      for (let index = 0; index < piece.length; index++) {
        const code = piece.charCodeAt(index);
        if (code === 32 && this.#lineSpaces < 3) {
          this.#lineSpaces++;
          continue;
        }
        this.#lineFence = code === 96 || code === 126;
        break;
      }
    }
    if (this.#lineMarker) this.#lineMarker = MARKER_CHARS.test(piece);
    this.#line = this.#lineMarker || this.#lineFence !== false ? this.#line + piece : "";
  }

  /** Ends the unfinished line (as `split(/\r?\n/)` cuts it): whether it is a protocol line to cut. */
  #finishLine(): boolean {
    const line = this.#line.endsWith("\r") ? this.#line.slice(0, -1) : this.#line;
    const fenceLead = this.#lineFence;
    const marker = this.#lineMarker;
    this.#line = "";
    this.#lineMarker = true;
    this.#lineFence = undefined;
    this.#lineSpaces = 0;
    if (!this.#fence && marker && silentMarkerLine(line)) return true;
    if (!fenceLead) return false;
    const match = line.match(FENCE_LINE);
    if (match) {
      const [, marks, rest] = match;
      if (!this.#fence) this.#fence = { char: marks[0], length: marks.length };
      else if (marks[0] === this.#fence.char && marks.length >= this.#fence.length && rest.trim() === "") this.#fence = undefined;
    }
    return false;
  }
}

/** Relay tools whose success proves that a background wake handed work onward. */
const ORCHESTRATION_ACTION_TOOLS = new Set(["message_edit", "session_send", "session_start", "session_stop"]);
const isMessageEditTool = (name: string) => normalizeMcpToolName(name) === "message_edit";
/** A delivery tool means the turn did speak to the person, so its ending is content rather than silence. */
const USER_DELIVERY_TOOLS = new Set(["present_files", "persona_create"]);

/** Splits a delivered-messages prompt into its envelopes; `undefined` when the text is a normal user message. */
export function pippiDeliveries(text: string): PippiDelivery[] | undefined {
  if (!text.includes("<pipi-message")) return undefined;
  const hits = [...text.matchAll(PIPPI_MESSAGE)]
    .map((hit) => ({ hit, attrs: pipiAttributes(hit[1]) }))
    .filter(({ attrs }) => attrs.from !== undefined && attrs.title !== undefined && attrs.agent !== undefined && attrs.status !== undefined);
  if (!hits.length) return undefined;
  const out: PippiDelivery[] = [];
  for (let index = 0; index < hits.length; index++) {
    const { hit, attrs } = hits[index];
    const end = (hit.index ?? 0) + hit[0].length;
    const following = index + 1 < hits.length ? (hits[index + 1].hit.index ?? text.length) : text.length;
    const event = text.indexOf("<pipi-event", end);
    const next = event >= 0 && event < following ? event : following;
    const attachments = deliveryTrailerAttachments(text.slice(end, next));
    out.push({
      from: attrs.from ?? "",
      fromTitle: attrs.title ?? "",
      agent: attrs.agent ?? "",
      status: attrs.status ?? "",
      ...(attrs.at && /^\d+$/.test(attrs.at) ? { at: Number(attrs.at) } : {}),
      text: hit[2].replace(/^\n+|\n+$/g, ""),
      ...(attachments.length ? { attachments } : {}),
    });
  }
  return out;
}

/** One `<pipi-event …>…</pipi-event>` envelope: what a trigger saw, as the daemon hands it to the session it wakes. */
const PIPI_EVENT = /<pipi-event\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/pipi-event>/g;
/** A protocol tag the daemon defused inside an event's body, read back as the text it was. */
const DEFUSED_TAG = /&lt;(\/?)(pipi-|USER_REQUEST|ADDITIONAL_METADATA)/gi;
/** Either envelope, in the order they stand: where one's trailing attachments end and the next begins. */
const PIPI_ENVELOPE = /<pipi-(message|event)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/pipi-\1>/g;

export interface PipiEvent {
  eventId: string;
  trigger: string;
  name: string;
  source: string;
  topic?: string;
  summary?: string;
  count?: number;
  test?: boolean;
  text: string;
  at?: number;
  attachments?: FileAttachment[];
}

/**
 * The events a prompt carries; `undefined` when it carries none. The body has
 * had its own protocol tags defused by the daemon (`sanitizeEventText`): what
 * it reads back as is what the source said, not markup.
 */
export function pipiEvents(text: string): PipiEvent[] | undefined {
  if (!text.includes("<pipi-event")) return undefined;
  const starts = [...text.matchAll(PIPI_ENVELOPE)].map((hit) => hit.index ?? 0);
  const out: PipiEvent[] = [];
  for (const hit of text.matchAll(PIPI_EVENT)) {
    const attrs = pipiAttributes(hit[1]);
    if (attrs.id === undefined || attrs.trigger === undefined || attrs.source === undefined) continue;
    const start = hit.index ?? 0;
    // One quoted inside a delivered answer is that answer's text, not an event of its own.
    if (!starts.includes(start)) continue;
    const end = start + hit[0].length;
    const next = starts.find((at) => at >= end) ?? text.length;
    const attachments = deliveryTrailerAttachments(text.slice(end, next));
    const count = attrs.count && /^\d+$/.test(attrs.count) ? Number(attrs.count) : undefined;
    out.push({
      eventId: attrs.id,
      trigger: attrs.trigger,
      name: attrs.name || attrs.trigger,
      source: attrs.source,
      ...(attrs.topic ? { topic: attrs.topic } : {}),
      ...(attrs.summary ? { summary: attrs.summary } : {}),
      ...(count && count > 1 ? { count } : {}),
      ...(attrs.test === "true" ? { test: true } : {}),
      ...(attrs.at && /^\d+$/.test(attrs.at) ? { at: Number(attrs.at) } : {}),
      text: hit[2].replace(/^\n+|\n+$/g, "").replace(DEFUSED_TAG, "<$1$2"),
      ...(attachments.length ? { attachments } : {}),
    });
  }
  return out.length ? out : undefined;
}

/** What Pi tells the model about a prompt's image: how it was scaled, what it was converted from. */
const IMAGE_NOTE_FOR_MODEL =
  /^\[Image(?:: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.| converted from \S+ to \S+\.)\]$/;
/** What Pi says of an image it could not send: the reader needs that one too. */
const IMAGE_NOTE_OMITTED = /^\[Image omitted: [^\]]*\]$/;

/**
 * A prompt's text as the person wrote it. Pi fits a prompt's images to what
 * the model takes and says so in the prompt's own text: a blank line, then a
 * note per image (`[Image: original 1914x2040, displayed at 1876x2000. …]`).
 * Those are for the model, so they are not shown, copied or made a title of
 * (`sidecar/list-sessions.mjs` reads titles the same way).
 */
export function withoutImageNotes(text: string): string {
  const at = text.lastIndexOf("\n\n");
  if (at < 0) return text;
  const notes = text.slice(at + 2).split("\n");
  if (!notes.every((line) => IMAGE_NOTE_FOR_MODEL.test(line) || IMAGE_NOTE_OMITTED.test(line))) return text;
  const kept = notes.filter((line) => IMAGE_NOTE_OMITTED.test(line));
  if (kept.length === notes.length) return text;
  const head = text.slice(0, at);
  return kept.length ? `${head}\n\n${kept.join("\n")}` : head;
}

const HANDOFF_PREFIX = /^<conversation_handoff\b[^>]*>[\s\S]*?<\/conversation_handoff>\s*User message:\n/;
/** What the daemon opens a fresh conversation with the personal agent with (`withPersona` in `sidecar/pipi-daemon.mjs`). */
const PERSONA_PREFIX = /^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/;
/** One-time cross-version capability refresh injected by `withPersona` when an existing Super Agent wakes after an upgrade. */
const CAPABILITIES_UPDATE_PREFIX = /^<pipi-capabilities-update\b[^>]*>[\s\S]*?<\/pipi-capabilities-update>\s*/;
/** Project decision block injected by the daemon when a Super Agent dispatches a project-scoped coding task. */
const MEMORY_CONTEXT_PREFIX = /^<pipi-memory-context\b[^>]*>[\s\S]*?<\/pipi-memory-context>\s*/;

interface StagedUserEntry {
  row: Extract<Row, { kind: "user" }>;
  t0: number;
  queued?: boolean;
  queueAcked?: boolean;
  dropAt?: number;
  /** The burst batch this bubble belongs to; undispatched batches are not the run's yet. */
  burst?: string;
}

/** A set of separately shown user bubbles whose wire prompt is one coalesced message. */
interface BurstGroup {
  key: string;
  text: string;
  images: number;
  ids: string[];
  dispatched: boolean;
}

/** A staged row `#commitStaged` promoted early; its echo is still owed. */
interface CommittedEcho {
  row: Extract<Row, { kind: "user" }>;
  t0: number;
}

class UserEchoHistory {
  #counts = new Map<string, number>();
  #entries: { key: string; occurrence: number; at: number; text: string; images: number }[] = [];

  has(key: string) { return this.#counts.has(key); }

  add(key: string, at: number, text: string, images: number) {
    const occurrence = (this.#counts.get(key) ?? 0) + 1;
    this.#counts.set(key, occurrence);
    this.#entries.push({ key, occurrence, at, text, images });
  }

  unconfirmed(before: UserEchoHistory, pending: StagedUserEntry[], bursts: readonly BurstGroup[], now: number, echoTimes?: Map<string, number>) {
    if (!pending.length) return pending;
    let start = this.#entries.length;
    while (start > 0) {
      const { key, occurrence } = this.#entries[start - 1];
      if (occurrence <= (before.#counts.get(key) ?? 0)) break;
      start--;
    }
    for (let i = start; i < this.#entries.length && pending.length; i++) {
      const echo = this.#entries[i];
      const eligible = (item: StagedUserEntry) => start > 0 || (item.t0 < echo.at && echo.at <= now);
      const burst = bursts.find((group) => group.dispatched && group.text === echo.text && group.images === echo.images && pending.some((item) => item.row.id === group.ids.at(-1) && eligible(item)));
      if (burst) {
        for (const id of burst.ids) echoTimes?.set(id, echo.at);
        pending = pending.filter((item) => !burst.ids.includes(item.row.id));
      } else {
        const at = pending.findIndex((item) => eligible(item) && item.row.text === echo.text && item.row.images === echo.images);
        if (at >= 0) {
          echoTimes?.set(pending[at].row.id, echo.at);
          pending.splice(at, 1);
        }
      }
    }
    return pending;
  }
}

/**
 * Strips the context pipi prepends to a prompt — the personal agent's persona,
 * a Portable Context Handoff — so the user bubble shows only what the person wrote.
 */
export function withoutPreamble(text: string, options?: { keepReply?: boolean }): string {
  let said = text.startsWith("<pipi-persona") ? text.replace(PERSONA_PREFIX, "") : text;
  if (said.startsWith("<pipi-capabilities-update")) said = said.replace(CAPABILITIES_UPDATE_PREFIX, "");
  if (said.startsWith("<pipi-memory-context")) said = said.replace(MEMORY_CONTEXT_PREFIX, "");
  const clean = said.startsWith("<conversation_handoff") ? said.replace(HANDOFF_PREFIX, "") : said;
  return options?.keepReply ? clean : splitReplyMessage(clean).said;
}

/** Reads the quote prefix a persona reply carries, apart from the words the person wrote. */
function splitUserWire(text: string): { said: string; reply?: ReplyPart } {
  return splitReplyMessage(withoutPreamble(text, { keepReply: true }));
}

function validMessageTimestamp(message: unknown): number | undefined {
  if (!message || typeof message !== "object") return undefined;
  const rawAt = (message as { timestamp?: unknown }).timestamp;
  const parsedAt =
    typeof rawAt === "number"
      ? rawAt
      : typeof rawAt === "string" && rawAt
        ? Date.parse(rawAt)
        : NaN;
  return validTimestamp(parsedAt);
}

/**
 * The wire identity of one echoed user message. The visible text is normalized
 * the same way the bubble is, while the timestamp keeps two genuine same-text
 * sends apart — replaying one wire message must never mint a second row.
 */
function userEchoFingerprint(message: UserMessage, at: number): string {
  const text = splitUserWire(withoutImageNotes(textOf(message.content))).said;
  const images = imageBlocksOf(message.content).map((block) => [
    block.mimeType,
    block.path ?? "",
    block.cachePath ?? "",
    block.name ?? "",
    block.data?.length ?? 0,
    block.data ? `${block.data.slice(0, 32)}:${block.data.slice(-32)}` : "",
  ]);
  return JSON.stringify([at, imagesOf(message.content), images, text]);
}

/**
 * How long a queued bubble stays on screen after its queue entry goes, waiting
 * for the echo that delivery brings. A dequeue's echo lands well inside it; a
 * recall's never does, and the store withdraws the bubble once it passes.
 */
const QUEUE_ECHO_GRACE_MS = 3000;

/** The arguments a partial JSON object has so far: enough to title a tool call while it streams. */
function partialArgs(json: string): { args: Record<string, unknown>; incompleteKey?: string } {
  const args: Record<string, unknown> = {};
  let incompleteKey: string | undefined;
  let i = json.indexOf("{") + 1;
  if (!i) return { args };
  const n = json.length;
  const skip = () => {
    while (i < n && (json.charCodeAt(i) <= 32 || json[i] === ",")) i++;
  };
  /** String contents from the `"` at i; reports whether the closing quote was reached. */
  const scanString = (): { value: string; closed: boolean } => {
    let out = "";
    i++;
    while (i < n) {
      const c = json[i++];
      if (c === '"') return { value: out, closed: true };
      if (c === "\\" && i < n) {
        const e = json[i++];
        if (e === "u" && i + 4 <= n) {
          const code = parseInt(json.slice(i, i + 4), 16);
          if (Number.isNaN(code)) break;
          out += String.fromCharCode(code);
          i += 4;
          continue;
        }
        out += e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e === "b" ? "\b" : e === "f" ? "\f" : e;
      } else out += c;
    }
    return { value: out, closed: false };
  };
  while (i < n) {
    skip();
    if (i >= n || json[i] === "}") break;
    if (json[i] !== '"') break;
    const keyScan = scanString();
    if (!keyScan.closed) break;
    const key = keyScan.value;
    skip();
    if (json[i] !== ":") break;
    i++;
    skip();
    if (i >= n) break;
    const c = json[i];
    if (c === '"') {
      // An unfinished string still titles the call: `{"path":"src/ap` reads as { path: "src/ap" }.
      const valScan = scanString();
      args[key] = valScan.value;
      if (!valScan.closed) incompleteKey = key;
      continue;
    }
    if (c === "{" || c === "[") {
      const start = i;
      let depth = 0,
        inString = false,
        escaped = false;
      while (i < n) {
        const ch = json[i++];
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = inString;
        else if (ch === '"') inString = !inString;
        else if (!inString && (ch === "{" || ch === "[")) depth++;
        else if (!inString && (ch === "}" || ch === "]") && !--depth) break;
      }
      if (depth) break;
      try {
        args[key] = JSON.parse(json.slice(start, i));
      } catch {}
      continue;
    }
    const start = i;
    while (i < n && !",}] \t\n\r".includes(json[i])) i++;
    if (i >= n) break;
    try {
      args[key] = JSON.parse(json.slice(start, i));
    } catch {}
  }
  return { args, incompleteKey };
}

/**
 * Row ids count across every transcript, not per transcript: a parked run, the
 * session loaded after it and a delegated task each have their own, and rows
 * of two conversations sharing an id look like one row to whatever keys on it
 * — the list keeps the cell, and its words roll from one session's into the
 * other's on a switch.
 */
let seq = 0;

/** Projection metadata carried on the immutable array a transcript publishes. */
const rowArrayMutationHints = new WeakMap<readonly Row[], { dirtyIndex?: number; version: number; prevRows?: readonly Row[] }>();

/**
 * The earliest row index known to have changed before this published array was
 * taken, and the snapshot it was measured against: `dirtyIndex` is only
 * authoritative for a consumer whose last read was exactly `prevRows` — a
 * consumer that skipped a frame holds an older base than the hint assumes.
 */
export function rowsMutationHint(rows: readonly Row[]): { dirtyIndex?: number; version: number; prevRows?: readonly Row[] } | undefined {
  return rowArrayMutationHints.get(rows);
}

/**
 * Builds the rows of a session and keeps them current as events arrive.
 * It holds no signals: the store takes `rows()` when `version` moved.
 */
export class Transcript {
  #editing = false;
  #editText = new Map<string, SilentStream>();
  /** Raw persona text as it streams; the visible row is the same text with protocol-only lines cut. */
  #silentText = new Map<string, SilentStream>();
  /** Whether the current wire prompt is a `<pipi-message>` background delivery rather than a person typing. */
  #backgroundWake = false;
  /** Whether that wake was a trigger's `<pipi-event>`: its answer may be `<pipi-noop/>`, nothing to tell, in any session. */
  #eventWake = false;
  /** The trailing turn qualified as silent background orchestration; stamped when the turn closes. */
  #silentOrchestration = false;
  /** A final persona reply held back because it was protocol-only (`<no-reply/>`, `[edited]`, or a runaway shell). */
  #silentProtocolEnding = false;
  #rows: Row[] = [];
  #index = new Map<string, number>();
  /** Earliest row index mutated since the last published display snapshot consumed the hint. */
  #dirtyIndex: number | undefined;
  #publishMaterialize = structuralRowMaterializer<Row>();
  #publishedRows: Row[] | undefined;
  #publishedVersion = -1;
  #publishedPending: readonly Row[] = [];
  /**
   * User messages shown at once on send before the agent echoes `message_start`:
   * kept after `#rows` until confirmed so an idle-wake catch-up arriving ahead of
   * the prompt still lands before the bubble, and the echoed message keeps the
   * exact same row object and id. A message the agent queued (`queued`) may yet
   * be taken back before its echo: `reconcileQueue` marks it `dropAt`, it stays
   * on screen for a grace while the echo may still land, and `sweepDrops`
   * withdraws it when none does.
   */
  #staged: StagedUserEntry[] = [];
  /**
   * Staged rows an assistant `message_start` promoted before their echo: already
   * inside `#rows`, but the wire still owes them `message_start(user)`. The echo
   * must confirm this row — appending it would twin the bubble and replay its
   * entrance under a fresh id.
   */
  #committedEchoes: CommittedEcho[] = [];
  /** Coalesced user batches by their burst key, waiting for their one echoed wire message. */
  #bursts = new Map<string, BurstGroup>();
  /** User wire messages already represented here; a repeated echo of one is a duplicate, never another bubble. */
  #userEchoes = new UserEchoHistory();
  /** The assistant message being streamed: its key, and what its tool calls have of their arguments. */
  #live: { key: string; rowIds: Map<number, string>; toolIds: Map<number, string>; toolJson: Map<number, string>; thinkingSince: Map<number, number>; argsAt: Map<number, number> } | undefined;
  /** Start timestamps for running tool executions so external engines without `durationMs` still measure elapsed time. */
  #toolSince = new Map<string, number>();
  /**
   * Results read ahead of the call that made them, in the order read: the
   * bridge lists a turn's tool results before the one assistant message
   * holding every block (its calls included), so on a reload a result can
   * land before its call's row exists. It waits here for the block instead —
   * minting the row on sight would park every tool at the head of its turn
   * and leave the message's prose out of order.
   */
  #pendingResults = new Map<string, ToolResultMessage[]>();
  /**
   * Row ids minted per wire `toolCallId`: how many times each was seen, and
   * the row its open call resolves to — engines reusing `item_0` / `"0"` across
   * turns get a suffix instead of overwriting the earlier call's row in place
   * (`#mintToolId`). A call the run abandoned stays mapped until `agent_settled`
   * marks it `ended`; every event after that mints the next occurrence.
   */
  #callCounts = new Map<string, number>();
  #callRows = new Map<string, { id: string; ended: boolean }>();
  /** Rows that are still open when a run stops, to close them. */
  #bashId: string | undefined;
  /** When the current turn started: the user's message, else its first row. */
  #turnStart: number | undefined;
  /** The turn at the end of the rows was closed (`#closeTurn`): a row that joins it opens it again. */
  #closed = false;
  /** The next turn row begins a new visual turn even without a user row before it. */
  #newTurn = false;
  /** While loading history: the time of the message being read (`null` when it has none). */
  #clock: number | null | undefined;
  /**
   * What the last assistant message failed on, not yet said. Whether it is the
   * run's failure depends on what follows: a retry takes its place and nothing
   * is said, so an error never shows only to be withdrawn; once the run settles
   * or the conversation moves on, it is reported, once (`#reportFailure`).
   */
  #failure: string | undefined;
  /** Bumped by every change. */
  version = 0;
  /** A tail-first snapshot has older file history not yet prepended to these rows. */
  earlierAvailable = false;

  /** Builds the rows of a session and keeps them current as events arrive. */
  #lang: () => Lang;
  /** Whether this transcript belongs to a personal-agent session. */
  #persona: () => boolean;
  /** The conversation itself opened with the persona block (a fallback when the daemon session is not attached yet). */
  #personaEvidence = false;

  constructor(lang: () => Lang = () => "en", options: { persona?: () => boolean } = {}) {
    this.#lang = lang;
    this.#persona = options.persona ?? (() => false);
  }

  /** Where protocol-only text is cut from what is shown: a personal agent's replies, and any session's answer to an event. */
  #silentScoped() {
    return this.#eventWake || this.#personaScoped();
  }

  #personaScoped() {
    return this.#persona() || this.#personaEvidence;
  }

  #tr(en: string, zh: string) {
    return trFor(this.#lang(), en, zh);
  }

  #tf(en: string, zh: string, params: Record<string, string | number>) {
    return tfFor(this.#lang(), en, zh, params);
  }

  /** The rows, in order: a new array each time they changed. */
  rows(): Row[] {
    const now = Date.now();
    const pendingRows = this.#staged.filter((item) => item.dropAt === undefined || item.dropAt > now).map((item) => item.row);
    const samePending =
      pendingRows.length === this.#publishedPending.length &&
      pendingRows.every((row, at) => row === this.#publishedPending[at]);
    const unchanged = this.#publishedRows !== undefined && this.#publishedVersion === this.version && samePending;
    if (unchanged) return this.#publishedRows!;

    // Publishing is structurally shared too. Row mutations know their first
    // dirty index; everything before it is append-only base, while the changed
    // tail owns its slots in this fresh snapshot. Middle edits rebuild the
    // private base rather than mutating any frame already handed out.
    const rowVersionChanged = this.#publishedVersion !== this.version;
    const dirty = rowVersionChanged ? (this.#dirtyIndex ?? 0) : this.#rows.length;
    const prefix = Math.max(0, Math.min(dirty ?? this.#rows.length, this.#rows.length));
    const previous = this.#publishedRows ?? [];
    const rows = this.#publishMaterialize(prefix, previous, this.#rows.length + pendingRows.length, (at) => this.#rows[at]);
    let outAt = prefix;
    for (; outAt < this.#rows.length; outAt++) rows[outAt] = this.#rows[outAt];
    for (const row of pendingRows) rows[outAt++] = row;
    rowArrayMutationHints.set(rows, { dirtyIndex: dirty, version: this.version, prevRows: this.#publishedRows });
    this.#publishedRows = rows;
    this.#publishedVersion = this.version;
    this.#publishedPending = pendingRows;
    return rows;
  }

  /**
   * The frame snapshot the display consumes: like `rows()`, but the dirty-range
   * hint becomes this array's own. Mutation bookkeeping then starts afresh for
   * the next frame, so one settled turn cannot poison every later projection.
   */
  snapshotRows(): Row[] {
    const rows = this.rows();
    this.#dirtyIndex = undefined;
    return rows;
  }

  #markDirty(at: number) {
    const index = Math.max(0, at);
    this.#dirtyIndex = this.#dirtyIndex === undefined ? index : Math.min(this.#dirtyIndex, index);
  }

  /**
   * Replaces everything with a session's messages (`get_messages`).
   * `working`: its run is still going (a session the daemon kept working, opened
   * again) — nothing in it has stopped, and its last turn is not over.
   */
  load(messages: AgentMessage[], working = false) {
    const pending = this.#personaScoped() ? this.#optimisticUsers() : [];
    const before = this.#userEchoes;
    const bursts = [...this.#bursts.values()];
    this.#editing = false;
    this.#editText.clear();
    this.#silentText.clear();
    this.#backgroundWake = false;
    this.#eventWake = false;
    this.#silentOrchestration = false;
    this.#silentProtocolEnding = false;
    this.#personaEvidence = false;
    this.#rows = [];
    this.#dirtyIndex = 0;
    this.#publishedRows = undefined;
    this.#publishedVersion = -1;
    this.#publishedPending = [];
    this.earlierAvailable = false;
    this.#staged = [];
    this.#committedEchoes = [];
    this.#bursts.clear();
    this.#userEchoes = new UserEchoHistory();
    this.#index.clear();
    this.#live = undefined;
    this.#toolSince.clear();
    this.#pendingResults.clear();
    this.#callCounts.clear();
    this.#callRows.clear();
    this.#bashId = undefined;
    this.#turnStart = undefined;
    this.#closed = false;
    this.#newTurn = false;
    this.#failure = undefined;
    let lastClock: number | null = null;
    for (const message of messages) {
      const assistantStart = message.role === "assistant" && !!message.turnStart;
      if (message.role === "user" || assistantStart) this.#closeTurn();
      const parsedAt = validMessageTimestamp(message);
      // Never fabricate timestamps onto unstamped legacy rows by carrying an earlier turn's clock.
      lastClock = parsedAt ?? null;
      this.#clock = lastClock;
      if (assistantStart) {
        this.#backgroundWake = false;
        this.#eventWake = false;
        this.#silentProtocolEnding = false;
        this.#turnStart = this.#now();
        this.#newTurn = true;
      }
      if (message.role === "assistant") this.#editing = Boolean(message.silentEdit);
      if (message.role === "assistant" && message.stopReason === "pending") this.#pendingMessage(message);
      else this.#append(message);
    }
    // A `pending` assistant snapshot is itself authoritative proof that the run is
    // still going (external bridges include it only while the turn is live). Even
    // a caller that does not know the daemon's working state must not settle it:
    // settling discards the live row reconciliation table, and the final merged
    // message would mint duplicate queued rows after the answer.
    const stillWorking = working || messages.some((message) => message.role === "assistant" && message.stopReason === "pending");
    if (stillWorking) {
      this.#flushResults();
    } else {
      // A call with no recorded result was interrupted; history never shows it as running.
      this.#settle(false);
      this.#turnStart = undefined;
    }
    for (const orphan of this.#userEchoes.unconfirmed(before, pending, bursts, Date.now())) {
      this.#failOrphan(orphan, this.#tr("Process restarted before delivery.", "进程重启，消息未送达。"));
    }
    this.#clock = undefined;
    this.version++;
  }

  /**
   * Takes the ids of `before` — the same conversation as it last stood on
   * screen — for the rows both hold. Loading a session again mints its rows
   * anew, and what is kept by row (a fold the reader opened, the list's cell)
   * would lose them: with their ids back, it finds them where it left them.
   *
   * Rows pair up in order, by what they say; a row `before` was still
   * streaming pairs with the one that begins as it did. A row with no pair
   * keeps its new id, so the worst a mismatch costs is that row's default look.
   */
  /** Re-expands coalesced wire messages the app still knows the bubbles for (a warm reload after detach). */
  restoreBursts(groups: readonly { key: string; parts: readonly { text: string; images: number; imageBlocks?: ImageContent[]; reply?: ReplyPart }[] }[]) {
    let changed = false;
    for (const group of groups) {
      if (group.parts.length < 2) continue;
      const text = group.parts.map((part) => part.text).filter(Boolean).join("\n\n");
      const images = group.parts.reduce((n, part) => n + part.images, 0);
      const at = this.#rows.findIndex((row) => row.kind === "user" && !row.burst && row.text === text && row.images === images);
      if (at < 0) continue;
      const existing = this.#rows[at];
      const existingAt = existing?.kind === "user" ? validTimestamp(existing.at) : undefined;
      const parts = group.parts.map((part) => ({
        kind: "user" as const,
        id: this.#id("u"),
        text: part.text,
        images: part.images,
        ...(existingAt !== undefined ? { at: existingAt } : {}),
        ...(part.imageBlocks?.length ? { imageBlocks: part.imageBlocks } : {}),
        ...(part.reply ? { reply: part.reply } : {}),
        burst: group.key,
      }));
      this.#rows.splice(at, 1, ...parts);
      changed = true;
    }
    if (!changed) return;
    this.#index.clear();
    this.#rows.forEach((row, at) => this.#index.set(row.id, at));
    this.version++;
  }

  /**
   * A warm reload only knows the burst's one wire message. Where the rows last
   * on screen prove which bubbles it stood for, expand it back into those very
   * rows before pairing: the switch neither twins nor collapses the burst.
   */
  #expandBurstRows(before: readonly Row[]) {
    const groups: Extract<Row, { kind: "user" }>[][] = [];
    for (let at = 0; at < before.length; at++) {
      const row = before[at];
      if (row.kind !== "user" || !row.burst) continue;
      const group = [row];
      while (at + 1 < before.length) {
        const next = before[at + 1];
        if (next.kind !== "user" || next.burst !== row.burst) break;
        group.push(next);
        at++;
      }
      if (group.length > 1) groups.push(group);
    }
    if (!groups.length) return;
    let changed = false;
    for (const group of groups) {
      const text = group.map((row) => row.text).filter(Boolean).join("\n\n");
      const images = group.reduce((n, row) => n + row.images, 0);
      const at = this.#rows.findIndex((row) => row.kind === "user" && !row.burst && row.text === text && row.images === images);
      if (at < 0) continue;
      this.#rows.splice(at, 1, ...group);
      changed = true;
    }
    if (!changed) return;
    this.#index.clear();
    this.#rows.forEach((row, at) => this.#index.set(row.id, at));
  }

  /**
   * Prepends older history to a tail-first transcript. The existing tail rows
   * are never rebuilt or re-identified: their objects and ids stay exactly as
   * the list already knows them; only the newly read batch is materialized.
   */
  prependHistory(olderMessages: AgentMessage[], moreEarlier = false): number {
    if (!olderMessages.length) {
      this.earlierAvailable = moreEarlier;
      return 0;
    }
    const older = new Transcript(this.#lang, { persona: this.#persona });
    older.load(olderMessages, false);
    const addition = older.rows();
    this.#rows = addition.concat(this.#rows);
    this.#index.clear();
    this.#rows.forEach((row, at) => this.#index.set(row.id, at));
    this.earlierAvailable = moreEarlier;
    this.#markDirty(0);
    this.version++;
    return addition.length;
  }

  /**
   * Inserts already-materialized rows above the current rows without rebuilding
   * either side. Used when a canonical tail lands under a transcript that had
   * already been hydrated upward: the hydrated prefix keeps its exact objects.
   */
  prependRows(rows: readonly Row[]): number {
    if (!rows.length) return 0;
    this.#rows = rows.slice().concat(this.#rows);
    this.#index.clear();
    this.#rows.forEach((row, at) => this.#index.set(row.id, at));
    this.#markDirty(0);
    this.version++;
    return rows.length;
  }

  /**
   * @param options.full · matches the whole array even where both loads share a
   * prefix; the reference `adopt` the shortcut must agree with (tests, benchmarks).
   */
  adopt(before: readonly Row[], options?: { full?: boolean; userEchoTimes?: ReadonlyMap<string, number> }) {
    if (!before.length || !this.#rows.length) return;
    this.#expandBurstRows(before);

    // Reloading an unchanged, settled conversation is the common warm-switch
    // path. Its rows pair positionally and exactly; taking the old objects
    // wholesale avoids the signature matching a changed or still-running
    // conversation still needs, while downstream object-identity caches survive.
    // Live internals keep their freshly minted ids, so this fast path only
    // applies once nothing in the load is still open.
    if (!options?.userEchoTimes && before.length === this.#rows.length) {
      let exact = true;
      // Active conversations change at the tail; scanning backwards falls off
      // this path in O(1) there instead of taxing the general matcher below.
      for (let j = this.#rows.length - 1; j >= 0; j--) {
        const row = this.#rows[j];
        const old = before[j];
        const effectiveTurnMs =
          isTurnRow(row) && isTurnRow(old) && old.turnMs !== undefined && (row.turnMs === undefined && this.#closed)
            ? old.turnMs
            : isTurnRow(row)
              ? row.turnMs
              : undefined;
        const effectiveDuration =
          (row.kind === "thinking" || row.kind === "tool") && old.kind === row.kind && row.durationMs === undefined && old.durationMs !== undefined
            ? old.durationMs
            : row.kind === "thinking" || row.kind === "tool"
              ? row.durationMs
              : undefined;
        if (
          !sameVisualRow(old, row) ||
          (row.kind === "user" && old.kind === "user" && (old.at === undefined) !== (row.at === undefined)) ||
          (isTurnRow(row) &&
            isTurnRow(old) &&
            !((old.t0 === undefined) === (row.t0 === undefined) &&
              (old.at === undefined) === (row.at === undefined) &&
              (old.turnMs === undefined) === (effectiveTurnMs === undefined))) ||
          ((row.kind === "thinking" || row.kind === "tool") &&
            (old as { durationMs?: number }).durationMs !== effectiveDuration) ||
          (row.kind === "tool" && (old as ToolRow).callId !== row.callId)
        ) {
          exact = false;
          break;
        }
      }
      const settledInternals =
        !this.#live && this.#toolSince.size === 0 && !this.#bashId && [...this.#callRows.values()].every((open) => open.ended);
      if (exact && settledInternals) {
        this.#rows = before.slice();
        this.#index.clear();
        this.#rows.forEach((row, at) => this.#index.set(row.id, at));
        this.version++;
        return;
      }
    }

    // A warm switch usually reloads a conversation that differs only at its tail:
    // the leading rows both loads already show identically pair with themselves, so
    // only the diverged window pays for `signature()` / `canonicalJson()` and the LIS
    // below. Signatures that crossed that boundary would be unique in the window
    // alone (but not in the whole array), so only pairs the whole-array matcher
    // would pair the same way take the shortcut.
    let prefix = 0;
    if (!options?.full && !options?.userEchoTimes) {
      const shared = sharedVisualPrefix(before, this.#rows);
      if (shared > 0 && !prefixSignaturesCross(before, shared, this.#rows, shared)) prefix = shared;
    }
    const beforeSigs = new Array<string>(before.length - prefix);
    const freshSigs = new Array<string>(this.#rows.length - prefix);
    const pairingKey = (row: Row) => options?.userEchoTimes && row.kind === "user"
      ? `${signature(row)}\n${options.userEchoTimes.get(row.id) ?? row.at ?? row.id}`
      : signature(row);
    for (let i = prefix; i < before.length; i++) beforeSigs[i - prefix] = pairingKey(before[i]);
    for (let i = prefix; i < this.#rows.length; i++) freshSigs[i - prefix] = pairingKey(this.#rows[i]);

    const pairedBefore: (number | undefined)[] = new Array(this.#rows.length);
    for (let j = 0; j < prefix; j++) pairedBefore[j] = j;

    // Unique-signature anchors + LIS keep global turn alignment even when one load
    // has an extra/missing row or reused short prompts ("continue", "ok") earlier on.
    const beforeCounts = new Map<string, number>();
    const beforePos = new Map<string, number>();
    for (let i = 0; i < beforeSigs.length; i++) {
      const s = beforeSigs[i];
      beforeCounts.set(s, (beforeCounts.get(s) ?? 0) + 1);
      beforePos.set(s, i);
    }
    const freshCounts = new Map<string, number>();
    for (let j = 0; j < freshSigs.length; j++) {
      const s = freshSigs[j];
      freshCounts.set(s, (freshCounts.get(s) ?? 0) + 1);
    }
    const candidates: { b: number; f: number }[] = [];
    for (let j = 0; j < freshSigs.length; j++) {
      const s = freshSigs[j];
      if (freshCounts.get(s) === 1 && beforeCounts.get(s) === 1) {
        candidates.push({ b: beforePos.get(s)!, f: j });
      }
    }
    const anchors: { b: number; f: number }[] = [];
    if (candidates.length > 0) {
      const tails: number[] = [];
      const prev = new Int32Array(candidates.length).fill(-1);
      for (let k = 0; k < candidates.length; k++) {
        const val = candidates[k].b;
        let lo = 0;
        let hi = tails.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (candidates[tails[mid]].b < val) lo = mid + 1;
          else hi = mid;
        }
        if (lo > 0) prev[k] = tails[lo - 1];
        tails[lo] = k;
      }
      for (let cur = tails[tails.length - 1]; cur >= 0; cur = prev[cur]) {
        anchors.push(candidates[cur]);
      }
      anchors.reverse();
    }

    const matchGap = (bStart: number, bEnd: number, fStart: number, fEnd: number) => {
      if (bStart >= bEnd || fStart >= fEnd) return;
      const waiting = new Map<string, number[]>();
      const streaming: number[] = [];
      for (let at = bStart; at < bEnd; at++) {
        const key = beforeSigs[at - prefix];
        const list = waiting.get(key);
        if (list) list.push(at);
        else waiting.set(key, [at]);
        const old = before[at];
        if ((old.kind === "text" || old.kind === "thinking") && old.streaming) streaming.push(at);
      }
      let from = bStart;
      for (let j = fStart; j < fEnd; j++) {
        const row = this.#rows[j];
        const list = waiting.get(freshSigs[j - prefix]);
        while (list?.length && list[0] < from) list.shift();
        let at = list?.shift();
        if (at === undefined && (row.kind === "text" || row.kind === "thinking")) {
          at = streaming.find((index) => {
            const old = before[index];
            if (index < from || old.kind !== row.kind) return false;
            // Nothing written yet begins anything: only the row next in line is taken for it.
            return old.text ? row.text.startsWith(old.text) : index === from;
          });
        } else if (at === undefined && row.kind === "tool") {
          for (let index = from; index < bEnd; index++) {
            const old = before[index];
            if (
              old.kind === "tool" &&
              (old.callId ?? old.id) === (row.callId ?? row.id) &&
              old.name === row.name
            ) {
              at = index;
              break;
            }
          }
        }
        if (at === undefined) continue;
        from = at + 1;
        pairedBefore[j] = at;
      }
    };

    let prevB = prefix;
    let prevF = prefix;
    for (const anchor of anchors) {
      matchGap(prevB, anchor.b + prefix, prevF, anchor.f + prefix);
      pairedBefore[anchor.f + prefix] = anchor.b + prefix;
      prevB = anchor.b + prefix + 1;
      prevF = anchor.f + prefix + 1;
    }
    matchGap(prevB, before.length, prevF, this.#rows.length);

    // Paired rows claim their `before` ids first so an earlier unpaired occurrence of
    // a reused wire id (`item_0`) never blocks a paired row from keeping its cell id.
    const claimed = new Set<string>();
    const targetIds: string[] = new Array(this.#rows.length);
    for (let j = 0; j < this.#rows.length; j++) {
      const at = pairedBefore[j];
      if (at === undefined) continue;
      const oldId = before[at].id;
      if (!claimed.has(oldId)) {
        claimed.add(oldId);
        targetIds[j] = oldId;
      }
    }
    for (let j = 0; j < this.#rows.length; j++) {
      if (targetIds[j] !== undefined) continue;
      const row = this.#rows[j];
      let id = row.id;
      if (claimed.has(id)) {
        const base = row.kind === "tool" ? (row.callId ?? row.id) : row.id;
        let count = (this.#callCounts.get(base) ?? 1) + 1;
        id = `${base}~${count}`;
        while (claimed.has(id) || this.#index.has(id)) id = `${base}~${++count}`;
        if (row.kind === "tool") this.#callCounts.set(base, count);
      }
      claimed.add(id);
      targetIds[j] = id;
    }

    const renamed = new Map<string, string>();
    let changed = false;
    this.#rows = this.#rows.map((row, j) => {
      const id = targetIds[j];
      if (id !== row.id) renamed.set(row.id, id);
      const at = pairedBefore[j];
      if (at === undefined) {
        if (id === row.id) return row;
        changed = true;
        return { ...row, id } as Row;
      }
      const old = before[at];
      const keepTurnMs =
        isTurnRow(row) &&
        isTurnRow(old) &&
        old.turnMs !== undefined &&
        ((row.turnMs !== undefined && row.turnMs !== old.turnMs) || (row.turnMs === undefined && this.#closed))
          ? old.turnMs
          : undefined;
      const effectiveTurnMs = keepTurnMs ?? (isTurnRow(row) ? row.turnMs : undefined);
      const keepDuration =
        (row.kind === "thinking" || row.kind === "tool") &&
        old.kind === row.kind &&
        row.durationMs === undefined &&
        old.durationMs !== undefined
          ? old.durationMs
          : undefined;
      const effectiveDuration =
        keepDuration ?? (row.kind === "thinking" || row.kind === "tool" ? row.durationMs : undefined);
      // Returning `old` (`===`) whenever visually & structurally unchanged keeps the
      // exact row reference on screen so `buildDisplayRows`, `stableDisplayRows`, and
      // `<List>` do zero re-measurement on unaffected prefix rows.
      if (
        id === old.id &&
        sameVisualRow(old, row) &&
        (row.kind !== "user" || old.kind !== "user" || (old.at === undefined) === (row.at === undefined)) &&
        (!isTurnRow(row) ||
          !isTurnRow(old) ||
          ((old.t0 === undefined) === (row.t0 === undefined) &&
            (old.at === undefined) === (row.at === undefined) &&
            (old.turnMs === undefined) === (effectiveTurnMs === undefined))) &&
        (row.kind !== "thinking" && row.kind !== "tool"
          ? true
          : (old as { durationMs?: number }).durationMs === effectiveDuration) &&
        (row.kind !== "tool" || (old as ToolRow).callId === row.callId)
      ) {
        if (old !== row) changed = true;
        return old;
      }
      if (id === row.id && keepTurnMs === undefined && keepDuration === undefined) return row;
      changed = true;
      return {
        ...row,
        id,
        ...(keepTurnMs !== undefined ? { turnMs: keepTurnMs } : {}),
        ...(keepDuration !== undefined ? { durationMs: keepDuration } : {}),
      } as Row;
    });
    if (!changed) return;
    this.#index.clear();
    this.#rows.forEach((row, at) => this.#index.set(row.id, at));
    // The maps that point at rows by id follow the rename, or an open call's
    // next event would resolve to nothing and mint a phantom row.
    if (renamed.size) {
      for (const [wire, call] of this.#callRows) {
        const to = renamed.get(call.id);
        if (to) this.#callRows.set(wire, { ...call, id: to });
      }
      if (this.#toolSince.size) {
        const moved = new Map<string, number>();
        for (const [id, since] of this.#toolSince) moved.set(renamed.get(id) ?? id, since);
        this.#toolSince = moved;
      }
      if (this.#bashId) this.#bashId = renamed.get(this.#bashId) ?? this.#bashId;
      if (this.#live) {
        for (const [contentIndex, id] of this.#live.toolIds) {
          const to = renamed.get(id);
          if (to) this.#live.toolIds.set(contentIndex, to);
        }
        // Rows a still-open message's deltas write by contentIndex follow the same renames.
        for (const [contentIndex, id] of this.#live.rowIds) {
          const to = renamed.get(id);
          if (to) this.#live.rowIds.set(contentIndex, to);
        }
      }
    }
    this.version++;
  }

  /** Applies a session event. */
  apply(event: SessionEvent, replayFrom?: Transcript) {
    switch (event.type) {
      case "agent_start":
        this.#editing = false;
        this.#editText.clear();
        this.#silentText.clear();
        this.#silentOrchestration = false;
        this.#silentProtocolEnding = false;
        this.#clearMessageEditInPlace();
        break;
      case "agent_end":
        if (!this.#clearMessageEditInPlace()) return;
        break;
      case "message_edit": {
        const targets = this.#rows.filter((row) => row.kind === "text" && row.editKey === event.key);
        const first = targets[0];
        if (first?.kind === "text") {
          const { editing: _editing, ...target } = first;
          const versions = visibleEditVersions(event.versions);
          if (versions.length) this.#set({ ...target, text: versions.at(-1)!.content, versions, streaming: false });
          else this.#removeRow(first.id);
          for (const row of targets.slice(1)) this.#removeRow(row.id);
        }
        this.#clearMessageEditInPlace();
        this.#editing = true;
        break;
      }
      case "message_start":
        if (event.message.role === "assistant") {
          if (!event.message.turnStart && this.#staged.length) this.#commitStaged();
          this.#live = { key: `m${++seq}`, rowIds: new Map(), toolIds: new Map(), toolJson: new Map(), thinkingSince: new Map(), argsAt: new Map() };
          if (event.message.turnStart) {
            this.#backgroundWake = false;
            this.#eventWake = false;
            this.#silentProtocolEnding = false;
            this.#closeTurn();
            this.#turnStart = this.#now();
            this.#newTurn = true;
          }
        } else if (event.message.role === "user") {
          // Re-attaches race `get_messages` with the live/replayed echo of a
          // prompt the snapshot already contains. Its exact wire identity is
          // confirmed once below; a genuinely repeated same-text send carries a
          // different timestamp and still gets its own row.
          const at = validMessageTimestamp(event.message);
          const key = at !== undefined ? userEchoFingerprint(event.message, at) : undefined;
          const knownBefore = key !== undefined && replayFrom !== undefined && replayFrom.#userEchoes.has(key);
          if (key === undefined || !this.#userEchoes.has(key) || (!knownBefore && this.#waitingForUserEcho(event.message))) {
            this.#closeTurn();
            this.#append(event.message, !knownBefore);
          }
        }
        break;
      case "message_update":
        this.#update(event.assistantMessageEvent, (event as { message?: AssistantMessage }).message);
        break;
      case "message_end":
        if (event.message.role === "assistant") this.#finish(event.message);
        else if (event.message.role !== "user") this.#append(event.message);
        break;
      case "tool_execution_start": {
        const rowId = this.#callRow(event.toolCallId);
        if (!this.#toolSince.has(rowId)) this.#toolSince.set(rowId, Date.now());
        if (isMessageEditTool(event.toolName)) this.#markMessageEditInPlace();
        this.#tool(
          rowId,
          (row) => {
            const { incompleteArg: _inc, ...rest } = row;
            return { ...rest, callId: rest.callId ?? event.toolCallId, name: event.toolName, args: capToolArgs(event.args ?? rest.args), status: "running" };
          },
          event.toolName,
          event.toolCallId,
        );
        break;
      }
      case "tool_execution_update": {
        const rowId = this.#callRow(event.toolCallId);
        if (!this.#toolSince.has(rowId)) this.#toolSince.set(rowId, Date.now());
        this.#tool(
          rowId,
          (row) => {
            const { incompleteArg: _inc, hiddenLines: _hl, hiddenChars: _hc, ...rest } = row;
            return { ...rest, callId: rest.callId ?? event.toolCallId, ...this.#result(event.partialResult, row), status: "running" };
          },
          event.toolName,
          event.toolCallId,
        );
        break;
      }
      case "tool_execution_end": {
        const rowId = this.#callRow(event.toolCallId);
        const started = this.#toolSince.get(rowId);
        this.#toolSince.delete(rowId);
        const measured = started !== undefined ? Math.max(0, Date.now() - started) : undefined;
        this.#tool(
          rowId,
          (row) => {
            const { background: _bg, incompleteArg: _inc, hiddenLines: _hl, hiddenChars: _hc, ...rest } = row;
            return {
              ...rest,
              callId: rest.callId ?? event.toolCallId,
              ...this.#result(event.result, row),
              status: event.isError ? "error" : "done",
              durationMs: event.durationMs ?? row.durationMs ?? measured,
            };
          },
          event.toolName,
          event.toolCallId,
        );
        if (isMessageEditTool(event.toolName)) this.#clearMessageEditInPlace();
        this.#scrubSilentOrchestration();
        break;
      }
      case "compaction_end":
        // Compacting an overflowed context is Pi recovering the reply that failed on it: the retry answers for it.
        if (event.result && event.willRetry) this.#failure = undefined;
        else this.#reportFailure();
        if (event.result) {
          const { tokensBefore, estimatedTokensAfter } = event.result;
          const after = estimatedTokensAfter ? this.#tf(" to about {estimatedTokensAfter}", "，压缩至约 {estimatedTokensAfter}", {"estimatedTokensAfter": compactNumber(estimatedTokensAfter)}) : "";
          this.#push({
            kind: "summary",
            id: this.#id("compaction"),
            title: this.#tf("Context compacted from {tokensBefore}{after} tokens", "上下文已从 {tokensBefore} tokens 压缩{after}", {"tokensBefore": compactNumber(tokensBefore), "after": after}),
            text: event.result.summary,
          });
        } else if (!event.aborted && event.errorMessage) {
          this.#push({ kind: "notice", id: this.#id("notice"), tone: "error", title: this.#tr("Compaction failed", "压缩失败"), text: event.errorMessage });
        }
        break;
      case "auto_retry_start":
        // The attempt is being made again: the status line says so while it waits, and the transcript says nothing.
        // (When the retries run out, the last attempt's own error is what gets reported; a retry the reader
        // cancelled leaves none. `auto_retry_end` adds nothing to either.)
        this.#failure = undefined;
        return;
      case "extension_error":
        this.#push({ kind: "notice", id: this.#id("notice"), tone: "warning", title: this.#tf("Extension error in {event}", "扩展在 {event} 中出错", {"event": event.event}), text: `${event.error}\n${event.extensionPath}` });
        break;
      case "agent_settled":
        this.#settle(!!event.aborted);
        break;
      default:
        return;
    }
    this.version++;
  }

  /** Starts a row for a shell command the user ran (`bash`); its output arrives with `bashOutput`. */
  bashStart(command: string) {
    this.#bashId = this.#id("bash");
    this.#push({ kind: "bash", id: this.#bashId, command, output: "", running: true, cancelled: false, truncated: false });
    this.version++;
  }

  bashOutput(delta: string) {
    this.#patch(this.#bashId, "bash", (row) => ({ ...row, output: row.output + delta }));
  }

  bashEnd(result: { output: string; exitCode?: number; cancelled: boolean; truncated: boolean } | { error: string }) {
    this.#patch(this.#bashId, "bash", (row) =>
      "error" in result
        ? { ...row, running: false, output: row.output + result.error, exitCode: 1 }
        : { ...row, running: false, output: row.output || result.output, exitCode: result.exitCode, cancelled: result.cancelled, truncated: result.truncated },
    );
    this.#bashId = undefined;
  }

  /** Adds a note of the client's own (a command that failed, a session that could not open). */
  note(tone: "info" | "warning" | "error", title: string, text = "") {
    this.#push({ kind: "notice", id: this.#id("notice"), tone, title, text });
    this.version++;
  }

  /** A user's answer to an agent's question, kept as their bubble though it never rode the wire. */
  recordAnswer(text: string) {
    const clean = withoutPreamble(withoutImageNotes(text));
    if (!clean) return;
    this.#closeTurn();
    this.#reportFailure();
    this.#flushResults();
    const at = validTimestamp(this.#now());
    this.#push({ kind: "user", id: this.#id("u"), text: clean, images: 0, ...(at !== undefined ? { at } : {}) });
    this.version++;
  }

  /** Adds a summary divider row (such as a Portable Context Handoff or multi-agent synthesis). */
  summary(title: string, text = "") {
    this.#push({ kind: "summary", id: this.#id("handoff"), title, text });
    this.version++;
  }

  /** Stages an outgoing user message so its bubble appears on send, ahead of the agent's echo. */
  stageUser(rawText: string, images: number | readonly ImageContent[] = 0, queued = false, burst?: string): string | undefined {
    const split = splitUserWire(withoutImageNotes(rawText));
    const text = split.said;
    const imageCount = typeof images === "number" ? images : images.length;
    const imageBlocks =
      typeof images === "number"
        ? []
        : images
            .filter((block): block is ImageContent => block.type === "image" && ((typeof block.data === "string" && block.data.length > 0) || Boolean(block.cachePath || block.path)))
            .map(storedImageBlock);
    if ((!text && !imageCount) || pippiDeliveries(text) || pipiEvents(text)) return undefined;
    const id = this.#id("u");
    const now = Date.now();
    this.#staged.push({
      row: {
        kind: "user",
        id,
        text,
        images: imageCount,
        at: now,
        ...(imageBlocks.length ? { imageBlocks } : {}),
        ...(split.reply ? { reply: split.reply } : {}),
        ...(queued ? { queued } : {}),
        ...(burst ? { burst } : {}),
      },
      t0: now,
      queued,
      ...(burst ? { burst } : {}),
    });
    this.version++;
    return id;
  }

  /**
   * Marks separately staged bubbles as one wire prompt. The rows stay exactly
   * as they appeared; the echo of the joined text confirms them together rather
   * than minting a combined twin (`#takeBurst`).
   */
  coalesceStaged(ids: readonly string[], rawText: string, images: number | readonly ImageContent[] = 0, key?: string): string | undefined {
    if (!ids.length) return undefined;
    const burst = key ?? `b${++seq}`;
    const split = splitUserWire(withoutImageNotes(rawText));
    const imageCount = typeof images === "number" ? images : images.length;
    const entries: StagedUserEntry[] = [];
    for (const id of ids) {
      const item = this.#staged.find((entry) => entry.row.id === id);
      if (!item) return undefined;
      entries.push(item);
    }
    for (const item of entries) {
      item.burst = burst;
      if (item.row.burst !== burst) item.row = { ...item.row, burst };
    }
    this.#bursts.set(burst, { key: burst, text: split.said, images: imageCount, ids: [...ids], dispatched: false });
    this.version++;
    return burst;
  }

  /** The coalesced prompt is on the wire: its echo is now the one these bubbles wait for. */
  markBurstDispatched(key: string | undefined) {
    const group = key ? this.#bursts.get(key) : undefined;
    if (!group || group.dispatched) return;
    group.dispatched = true;
  }

  /** Burst matching survives only while every bubble it would confirm is still here. */
  #pruneBursts() {
    for (const [key, group] of this.#bursts) {
      const present = group.ids.every((id) => this.#staged.some((item) => item.row.id === id) || this.#committedEchoes.some((item) => item.row.id === id));
      if (!present) this.#bursts.delete(key);
    }
  }

  /** Withdraws an unconfirmed staged user message (e.g. a refused or extension-handled prompt). */
  dropStagedUser(id: string | undefined): boolean {
    if (!id) return false;
    const at = this.#staged.findIndex((item) => item.row.id === id);
    if (at < 0) return false;
    this.#staged.splice(at, 1);
    this.#pruneBursts();
    this.version++;
    return true;
  }

  /** Whether this transcript is a personal-agent conversation. */
  isPersonaTranscript(): boolean {
    return this.#personaScoped();
  }

  /** Seats a terminally failed outgoing bubble in the committed timeline while still expecting no echo; a retry's echo confirms it in place. */
  #seatFailedEntry(entry: StagedUserEntry) {
    this.#closeTurn();
    this.#reportFailure();
    this.#flushResults();
    if (!this.#get(entry.row.id)) this.#push(entry.row);
    this.#committedEchoes.push({ row: entry.row, t0: entry.t0 });
    this.#turnStart = entry.t0;
  }

  #failOrphan(entry: StagedUserEntry, reason: string) {
    const { queued: _queued, ...row } = entry.row;
    this.#seatFailedEntry({ t0: entry.t0, row: { ...row, deliveryState: "failed", deliveryError: reason, failCount: (row.failCount ?? 0) + 1 } });
  }

  #rewriteUserRow(id: string | undefined, change: (row: Extract<Row, { kind: "user" }>) => Extract<Row, { kind: "user" }>): boolean {
    if (!id) return false;
    const stagedAt = this.#staged.findIndex((item) => item.row.id === id);
    if (stagedAt >= 0) {
      const staged = this.#staged[stagedAt];
      staged.row = change(staged.row);
      if (staged.row.deliveryState === "failed") {
        this.#staged.splice(stagedAt, 1);
        this.#seatFailedEntry(staged);
      }
      this.version++;
      return true;
    }
    const row = this.#get(id);
    if (row?.kind !== "user") return false;
    this.#set(change(row));
    this.version++;
    return true;
  }

  /** Saves the exact payload a failed staged bubble can be retried with. */
  setDeliveryPayload(id: string | undefined, payload: NonNullable<Extract<Row, { kind: "user" }>["deliveryPayload"]>): boolean {
    return this.#rewriteUserRow(id, (row) => ({ ...row, deliveryPayload: payload, deliveryState: row.deliveryState ?? "sending" }));
  }

  /** Reads the payload a failed bubble can retry with, whether still staged or already promoted. */
  deliveryPayload(id: string | undefined): Extract<Row, { kind: "user" }>["deliveryPayload"] | undefined {
    if (!id) return undefined;
    const staged = this.#staged.find((item) => item.row.id === id);
    if (staged) return staged.row.deliveryPayload;
    const row = this.#get(id);
    return row?.kind === "user" ? row.deliveryPayload : undefined;
  }

  /** Marks an unconfirmed bubble failed in place; its text and position never move. */
  failDelivery(id: string | undefined, error: string): boolean {
    return this.#rewriteUserRow(id, (row) => {
      const { queued: _queued, ...base } = row;
      return { ...base, deliveryState: "failed", deliveryError: error, failCount: (row.failCount ?? 0) + 1 };
    });
  }

  /** Flips a failed bubble to retrying in place — no deletion, no re-staged twin, no vertical jump. */
  beginDeliveryRetry(id: string | undefined): boolean {
    return this.#rewriteUserRow(id, (row) => ({ ...row, deliveryState: "retrying", deliveryError: undefined }));
  }

  /** Marks a retrying/sending staged bubble queued behind the run without losing its retry payload. */
  markDeliverySending(id: string | undefined): boolean {
    return this.#rewriteUserRow(id, (row) => ({ ...row, deliveryState: "sending", deliveryError: undefined }));
  }

  /** A staged bubble's send is live again after waiting out a switch: the withdrawal clock its carry armed stands down. */
  keepStaged(id: string | undefined) {
    const item = this.#staged.find((entry) => entry.row.id === id);
    if (!item || item.dropAt === undefined) return;
    item.dropAt = undefined;
    this.version++;
  }

  /** Marks a staged message as one the agent queued: it may yet be recalled before its echo. */
  markStagedQueued(id: string | undefined) {
    const item = this.#staged.find((entry) => entry.row.id === id);
    if (!item) return;
    item.queueAcked = true;
    item.dropAt = undefined;
    if (item.queued) return;
    item.queued = true;
    item.row = { ...item.row, queued: true };
    this.version++;
  }

  /** Marks an optimistically-queued staged message as actively started (the previous run settled before the prompt arrived). */
  markStagedStarted(id: string | undefined) {
    const item = this.#staged.find((entry) => entry.row.id === id);
    if (!item) return;
    item.queueAcked = true;
    if (!item.queued && item.dropAt === undefined) return;
    item.queued = false;
    item.dropAt = undefined;
    const { queued: _q, ...rest } = item.row;
    item.row = rest;
    this.version++;
  }

  /**
   * Reconciles staged queued bubbles with the agent's queue: an entry still
   * queued keeps its bubble; one that left gets `dropAt` — it normally echoes
   * back as delivered, and only a recall leaves it to `sweepDrops`. An entry
   * no bubble stands for (the queue of a session attached anew: its bubbles
   * went with the screen that sent them) gets one — the conversation is where
   * the queue is shown and taken back, so every entry must stand in it.
   */
  reconcileQueue(steering: readonly string[], followUp: readonly string[]) {
    const wireItems = [...steering, ...followUp];
    const cover = this.#queueCover(wireItems);
    const now = Date.now();
    let changed = false;
    // A coalesced burst is one wire entry but several bubbles. Its joined text
    // covers every staged row in the group, so the queue neither twins it nor
    // mistakes the individual bubbles for unrelated messages.
    for (const group of this.#bursts.values()) {
      const left = cover.get(group.text) ?? 0;
      if (!group.dispatched || left <= 0) continue;
      cover.set(group.text, left - 1);
      for (const id of group.ids) {
        const item = this.#staged.find((entry) => entry.row.id === id);
        if (!item) continue;
        item.queued = true;
        item.queueAcked = true;
        item.dropAt = undefined;
        if (!item.row.queued) {
          item.row = { ...item.row, queued: true };
          changed = true;
        }
      }
    }
    const unmatched: StagedUserEntry[] = [];
    // The queue delivers oldest-first, so when identical texts thin out the cover
    // goes to the newest bubbles: the oldest copy is the one being delivered, and
    // marking the still-waiting newest for withdrawal would vanish it from the line.
    for (const item of [...this.#staged].reverse()) {
      if (!item.queued) continue;
      const left = cover.get(item.row.text) ?? 0;
      if (left > 0) {
        cover.set(item.row.text, left - 1);
        item.queueAcked = true;
        if (item.dropAt !== undefined) {
          item.dropAt = undefined;
          changed = true;
        }
      } else {
        unmatched.push(item);
      }
    }
    let unmatchedWire = 0;
    for (const count of cover.values()) unmatchedWire += count;
    const spare = unmatchedWire;
    for (const item of unmatched) {
      if (unmatchedWire > 0) {
        // A `/skill` or template-expanded prompt in the agent's queue no longer matches
        // the typed text verbatim, so remaining wire slots keep its bubble covered.
        unmatchedWire--;
        item.queueAcked = true;
        if (item.dropAt !== undefined) {
          item.dropAt = undefined;
          changed = true;
        }
      } else if (wireItems.length > 0 && !item.queueAcked) {
        // An earlier queue change arrived while this prompt's RPC is still in flight.
        continue;
      } else if (item.dropAt === undefined) {
        item.dropAt = now + QUEUE_ECHO_GRACE_MS;
        changed = true;
      }
    }
    // A prompt sent as a fresh run that the agent queued instead is staged, not yet marked: a slot is its own.
    unmatchedWire -= this.#staged.filter((item) => !item.queued).length;
    if (unmatchedWire > 0) {
      // The entries left over, in the order the queue will deliver them; the first `spare - unmatchedWire` stand already.
      const left: string[] = [];
      for (const raw of wireItems) {
        const text = withoutPreamble(withoutImageNotes(raw));
        const n = cover.get(text) ?? 0;
        if (n <= 0) continue;
        cover.set(text, n - 1);
        left.push(text);
      }
      for (const text of left.slice(spare - unmatchedWire)) {
        const id = this.stageUser(text, 0, true);
        const item = id ? this.#staged.find((entry) => entry.row.id === id) : undefined;
        if (item) item.queueAcked = true;
      }
    }
    if (changed) this.version++;
  }

  /**
   * Drops the staged bubbles of messages a `clear_queue` took back, at once —
   * the texts it returned name exactly what will never echo.
   */
  dropQueuedMatching(cleared: readonly string[]) {
    const cover = this.#queueCover([...cleared]);
    const exactDropped = new Set<StagedUserEntry>();
    for (const group of this.#bursts.values()) {
      const left = cover.get(group.text) ?? 0;
      if (!group.dispatched || left <= 0) continue;
      cover.set(group.text, left - 1);
      for (const id of group.ids) {
        const item = this.#staged.find((entry) => entry.row.id === id);
        if (item?.queued) exactDropped.add(item);
      }
    }
    for (const item of this.#staged) {
      if (!item.queued) continue;
      const left = cover.get(item.row.text) ?? 0;
      if (left > 0) {
        cover.set(item.row.text, left - 1);
        exactDropped.add(item);
      }
    }
    let unmatchedCleared = 0;
    for (const count of cover.values()) unmatchedCleared += count;
    const kept = this.#staged.filter((item) => {
      if (!item.queued) return true;
      if (exactDropped.has(item)) return false;
      if (unmatchedCleared > 0) {
        unmatchedCleared--;
        return false;
      }
      return true;
    });
    if (kept.length === this.#staged.length) return;
    this.#staged = kept;
    this.#pruneBursts();
    this.version++;
  }

  /**
   * Marks the queued bubbles a dead/settled run will never echo as failed in place.
   * Matching follows `dropQueuedMatching`; only the outcome differs.
   */
  failQueuedMatching(cleared: readonly string[], error: string) {
    const cover = this.#queueCover([...cleared]);
    const exact = new Set<StagedUserEntry>();
    for (const group of this.#bursts.values()) {
      const left = cover.get(group.text) ?? 0;
      if (!group.dispatched || left <= 0) continue;
      cover.set(group.text, left - 1);
      for (const id of group.ids) {
        const item = this.#staged.find((entry) => entry.row.id === id);
        if (item?.queued) exact.add(item);
      }
    }
    for (const item of this.#staged) {
      if (!item.queued) continue;
      const left = cover.get(item.row.text) ?? 0;
      if (left > 0) {
        cover.set(item.row.text, left - 1);
        exact.add(item);
      }
    }
    let unmatchedCleared = 0;
    for (const count of cover.values()) unmatchedCleared += count;
    let changed = false;
    const failedNow: StagedUserEntry[] = [];
    for (const item of this.#staged) {
      if (!item.queued) continue;
      if (!exact.has(item)) {
        if (unmatchedCleared <= 0) continue;
        unmatchedCleared--;
      }
      const { queued: _queued, ...base } = item.row;
      item.queued = false;
      item.queueAcked = false;
      item.dropAt = undefined;
      item.row = { ...base, deliveryState: "failed", deliveryError: error, failCount: (base.failCount ?? 0) + 1 };
      failedNow.push(item);
      changed = true;
    }
    if (failedNow.length) {
      const seated = new Set(failedNow);
      this.#staged = this.#staged.filter((item) => !seated.has(item));
      for (const item of failedNow) this.#seatFailedEntry(item);
    }
    if (changed) this.version++;
  }

  /** Whether a sent user message is still waiting for its `message_start` echo. */
  hasStagedUser(): boolean {
    return this.#staged.length > 0;
  }

  hasUnconfirmedUser(): boolean {
    return this.hasStagedUser() || this.#committedEchoes.length > 0;
  }

  /** Whether a staged bubble with this row id still waits here — one staged before a switch may have ridden across a landing (`carryStagedTo`) or been withdrawn meanwhile. */
  hasStagedId(id: string | undefined): boolean {
    return id !== undefined && this.#staged.some((item) => item.row.id === id);
  }

  /**
   * Whether a staged message still expects a run or an echo: one the queue took
   * back (`dropAt`) no longer does — its bubble only waits out the grace. One
   * the agent confirmed into its queue does not count either: it is not about to
   * start anything, so a settle arriving over it is the run's real end (which only
   * error or abort can bring while the queue still holds it), not a stale one.
   */
  hasPendingUser(): boolean {
    return this.#staged.some((item) => {
      if (item.row.deliveryState === "failed" || item.dropAt !== undefined || (item.queued && item.queueAcked)) return false;
      // A burst still held by the composer heuristic is not the agent's yet: a
      // settle of the run already under way must not be mistaken for its echo.
      if (item.burst && !this.#bursts.get(item.burst)?.dispatched) return false;
      return true;
    });
  }

  /** The soonest a staged bubble may withdraw, for the store to wake a flush at. */
  dropDeadline(): number | undefined {
    let at: number | undefined;
    for (const item of this.#staged) {
      if (item.dropAt !== undefined && (at === undefined || item.dropAt < at)) at = item.dropAt;
    }
    return at;
  }

  /** Withdraws staged bubbles past their `dropAt`; true when rows changed. */
  sweepDrops(): boolean {
    const now = Date.now();
    let changed = false;
    const kept: StagedUserEntry[] = [];
    for (const item of this.#staged) {
      if (item.dropAt === undefined || item.dropAt > now) {
        kept.push(item);
        continue;
      }
      if (this.#personaScoped()) {
        const { queued: _queued, ...base } = item.row;
        item.queued = false;
        item.queueAcked = false;
        item.dropAt = undefined;
        item.row = {
          ...base,
          deliveryState: "failed",
          deliveryError: this.#tr("Disconnected before entering context.", "连接中断，消息未进入上下文。"),
          failCount: (base.failCount ?? 0) + 1,
        };
        this.#seatFailedEntry(item);
      } else {
        changed = true;
        continue;
      }
      changed = true;
    }
    if (!changed) return false;
    this.#staged = kept;
    this.#pruneBursts();
    this.version++;
    return true;
  }

  /** Promotes any still-staged user rows into `#rows` (e.g. when re-attaching after `message_start` already ran). */
  commitStagedUsers() {
    if (!this.#staged.length) return;
    this.#commitStaged();
    this.version++;
  }

  #optimisticUsers(): StagedUserEntry[] {
    return [...this.#committedEchoes.map(({ row, t0 }) => ({ row, t0, burst: row.burst })), ...this.#staged];
  }

  /**
   * Gives a transcript that replaces this one the staged bubbles its rows do not
   * already show — this transcript belongs to the same conversation (a landing
   * re-fetches its session). A bubble the file has not echoed yet survives the
   * replacement with a grace: an echo still coming adopts it (`#takeStaged`
   * matches on text), one that never comes withdraws it honestly instead of the
   * send vanishing between frames or committing phantom later.
   */
  carryStagedTo(next: Transcript, now = Date.now(), options?: { failureReason?: string }) {
    const optimistic = this.#optimisticUsers();
    const userEchoTimes = optimistic.length ? new Map<string, number>() : undefined;
    const pending = next.#userEchoes.unconfirmed(this.#userEchoes, optimistic, [...this.#bursts.values()], now, userEchoTimes);
    const waiting = new Set(pending.map((item) => item.row.id));
    next.adopt(waiting.size ? this.rows().filter((row) => !waiting.has(row.id)) : this.rows(), { userEchoTimes });
    for (const item of pending) {
      if (options?.failureReason !== undefined) next.#failOrphan(item, options.failureReason);
      else next.#staged.push({ ...item, dropAt: item.dropAt ?? now + QUEUE_ECHO_GRACE_MS });
    }
    // The one wire echo of a coalesced batch may still be in flight across the
    // swap. Carry the batch's matching rule with every member that made the trip;
    // without it the late echo would mint a combined bubble beside them.
    for (const group of this.#bursts.values()) {
      if (next.#bursts.has(group.key)) continue;
      if (!group.ids.every((id) => next.#staged.some((item) => item.row.id === id))) continue;
      next.#bursts.set(group.key, { ...group, ids: [...group.ids] });
    }
  }

  #commitStaged() {
    // A queued bubble commits only on its own echo: promoting it here would leave
    // the echo to mint a second row for the same message.
    const ready = this.#staged.filter((item) => item.row.deliveryState !== "failed" && !item.queued && (!item.burst || this.#bursts.get(item.burst)?.dispatched === true));
    if (!ready.length) return;
    const promoted = new Set(ready);
    this.#staged = this.#staged.filter((item) => !promoted.has(item));
    for (const { row, t0 } of ready) {
      this.#closeTurn();
      this.#reportFailure();
      this.#flushResults();
      this.#push(row);
      this.#committedEchoes.push({ row, t0 });
      this.#turnStart = t0;
    }
  }

  /** How many staged bubbles each queued text still covers (the queue holds wire prompts; staged rows hold what was typed). */
  #queueCover(texts: readonly string[]) {
    const cover = new Map<string, number>();
    for (const raw of texts) {
      const text = withoutPreamble(withoutImageNotes(raw));
      cover.set(text, (cover.get(text) ?? 0) + 1);
    }
    return cover;
  }

  /** Whether a matching optimistic or promoted bubble proves this exact echo is a new send rather than a replay. */
  #waitingForUserEcho(message: AgentMessage) {
    if (message.role !== "user") return false;
    const text = splitUserWire(withoutImageNotes(textOf(message.content))).said;
    const images = imagesOf(message.content);
    if (this.#staged.some((item) => item.row.text === text && item.row.images === images)) return true;
    if (this.#committedEchoes.some((item) => item.row.text === text && item.row.images === images)) return true;
    for (const group of this.#bursts.values()) if (group.dispatched && group.text === text && group.images === images) return true;
    return false;
  }

  /**
   * The coalesced batch an echoed joined prompt confirms. Its bubbles are the
   * rows the person saw; the wire message itself never becomes a fourth bubble.
   */
  #takeBurst(text: string, images: number) {
    let found: BurstGroup | undefined;
    for (const group of this.#bursts.values()) {
      if (group.dispatched && group.text === text && group.images === images) {
        found = group;
        break;
      }
    }
    if (!found) return undefined;
    const entries: { row: Extract<Row, { kind: "user" }>; t0: number }[] = [];
    const stagedAts: number[] = [];
    const committedAts: number[] = [];
    for (const id of found.ids) {
      const stagedAt = this.#staged.findIndex((item) => item.row.id === id);
      const committedAt = stagedAt < 0 ? this.#committedEchoes.findIndex((item) => item.row.id === id) : -1;
      if (stagedAt < 0 && committedAt < 0) return undefined;
      entries.push((stagedAt >= 0 ? this.#staged[stagedAt] : this.#committedEchoes[committedAt]));
      stagedAts.push(stagedAt);
      committedAts.push(committedAt);
    }
    this.#bursts.delete(found.key);
    for (const at of [...stagedAts].filter((at) => at >= 0).sort((a, b) => b - a)) this.#staged.splice(at, 1);
    for (const at of [...committedAts].filter((at) => at >= 0).sort((a, b) => b - a)) this.#committedEchoes.splice(at, 1);
    return entries;
  }

  /**
   * The staged bubble an echoed user message confirms. Content first — queued
   * messages echo in delivery order, not send order — then, for an echo the
   * agent rewrote (a skill or template expanded), the message already dequeued
   * for delivery or the oldest still waiting on its echo.
   */
  #takeStaged(text: string, images: number) {
    const exact = this.#staged.findIndex((item) => item.row.text === text && item.row.images === images);
    if (exact >= 0) return this.#staged.splice(exact, 1)[0];
    const dequeued = this.#staged.findIndex((item) => item.dropAt !== undefined);
    const pending = this.#staged.findIndex((item) => !item.queued);
    const at = dequeued >= 0 ? dequeued : pending;
    return at >= 0 ? this.#staged.splice(at, 1)[0] : undefined;
  }

  /**
   * The early-promoted row an echo confirms. Exact only — unlike `#takeStaged`
   * no fallback may guess here: the committed row already sits in `#rows`, so a
   * wrong match would swallow a different message's echo whole.
   */
  #takeCommitted(text: string, images: number) {
    const at = this.#committedEchoes.findIndex((item) => item.row.text === text && item.row.images === images);
    return at >= 0 ? this.#committedEchoes.splice(at, 1)[0] : undefined;
  }

  /** Prepends historical rows (for example, keeping visible conversation rows across a harness switch). */
  seedRows(previous: readonly Row[]) {
    this.#editing = false;
    this.#editText.clear();
    this.#silentText.clear();
    this.#backgroundWake = false;
    this.#eventWake = false;
    this.#silentOrchestration = false;
    this.#silentProtocolEnding = false;
    this.#personaEvidence = false;
    this.#rows = [];
    this.#staged = [];
    this.#committedEchoes = [];
    this.#bursts.clear();
    this.#index.clear();
    this.#callCounts.clear();
    this.#callRows.clear();
    for (const row of previous) {
      if (row.kind === "user" || (isTurnRow(row) && row.turnStart)) {
        this.#backgroundWake = false;
        this.#eventWake = false;
      } else if (row.kind === "delivery") {
        this.#backgroundWake = row.from !== "user";
        this.#eventWake = false;
      } else if (row.kind === "event") {
        this.#backgroundWake = true;
        this.#eventWake = true;
      }
      this.#push(row);
    }
    this.version++;
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  #id(prefix: string) {
    return `${prefix}${++seq}`;
  }

  /**
   * The row id for one call of a wire `toolCallId`: the id itself the first
   * time, a suffix for every later occurrence, so engines reusing `item_0` /
   * `"0"` across turns never overwrite earlier rows. The minted id becomes the
   * wire id's entry in `#callRows` — the row every event for that open call
   * resolves to.
   */
  #mintToolId(toolCallId: string) {
    let count = (this.#callCounts.get(toolCallId) ?? 0) + 1;
    let id = count === 1 ? toolCallId : `${toolCallId}~${count}`;
    while (this.#index.has(id)) id = `${toolCallId}~${++count}`;
    this.#callCounts.set(toolCallId, count);
    this.#callRows.set(toolCallId, { id, ended: false });
    return id;
  }

  /** The row a wire `toolCallId`'s live events resolve to: its open call's, else a new occurrence's. */
  #callRow(toolCallId: string) {
    const open = this.#callRows.get(toolCallId);
    return open && !open.ended ? open.id : this.#mintToolId(toolCallId);
  }

  /** The time as the transcript reads it: now, or while loading, the message's (`undefined` when it has none). */
  #now() {
    return this.#clock === undefined ? Date.now() : (this.#clock ?? undefined);
  }

  #push(row: Row) {
    if (isTurnRow(row)) {
      if (row.t0 === undefined) row = { ...row, t0: this.#turnStart ?? this.#now() };
      if (this.#newTurn) {
        row = { ...row, turnStart: true };
        this.#newTurn = false;
      } else if (this.#closed) {
        // A closed turn that a row joins goes on: it is not over, and how long it took is not known yet.
        this.#stampTurn(undefined);
      }
    }
    this.#closed = false;
    this.#markDirty(this.#rows.length);
    this.#index.set(row.id, this.#rows.length);
    this.#rows.push(row);
  }

  /** Index of the first row of the turn at the end of the rows (stopping at a `turnStart` boundary). */
  #turnHead(): number {
    let first = this.#rows.length;
    while (first > 0) {
      const prev = this.#rows[first - 1];
      if (!isTurnRow(prev)) break;
      first--;
      if (prev.turnStart) break;
    }
    return first;
  }

  /** Tool rows of the turn currently at the end of the transcript. */
  #turnTools(): ToolRow[] {
    const first = this.#turnHead();
    const tools: ToolRow[] = [];
    for (let at = first; at < this.#rows.length; at++) {
      const row = this.#rows[at];
      if (row.kind === "tool") tools.push(row);
    }
    return tools;
  }

  /**
   * Whether the trailing turn may end a background wake silently. A pure no-op
   * ack calls no relay tool at all; a relayed wake needs one relay action to
   * have succeeded. Reviewing child output or updating notes along the way is
   * part of that handoff, not a reason to leak the protocol ending;
   * `present_files` is the exception because it is already a user-facing
   * delivery. With `requireDone`, an attempted relay action must have
   * succeeded — the line between a protocol ending and text the person should
   * see.
   */
  #orchestrationTurn(requireDone: boolean): boolean {
    const tools = this.#turnTools();
    let attempted = false;
    let acted = false;
    for (const tool of tools) {
      const name = normalizeMcpToolName(tool.name);
      if (USER_DELIVERY_TOOLS.has(name)) return false;
      if (ORCHESTRATION_ACTION_TOOLS.has(name)) {
        attempted = true;
        if (!requireDone || tool.status === "done") acted = true;
      }
    }
    return attempted ? acted : true;
  }

  /**
   * Marks the trailing turn as silent background orchestration when — and only
   * when — it is a background `<pipi-message>` wake that either needed no relay
   * at all or successfully relayed work onward. The protocol marker itself is
   * cut unconditionally; this classification only decides whether the turn's
   * tools fold away as silent orchestration or stay visible as user-facing work.
   */
  #scrubSilentOrchestration(): boolean {
    if (!this.#personaScoped() || !this.#backgroundWake) return false;
    const first = this.#turnHead();
    const rows = this.#rows.slice(first);
    let lastSubstantive = -1;
    rows.forEach((row, index) => {
      if (row.kind === "text" && row.text.trim() && !silentEditEnding(row.text.trim())) lastSubstantive = index;
    });
    const orchestrated = this.#orchestrationTurn(true);
    const relayFailed = this.#turnTools().some((tool) => ORCHESTRATION_ACTION_TOOLS.has(normalizeMcpToolName(tool.name)) && tool.status === "error");
    if (!orchestrated && !relayFailed) return false;
    const targets = rows.filter((row, index): row is Extract<Row, { kind: "text" }> =>
      index > lastSubstantive && row.kind === "text" && (orchestrated ? silentEditEnding(row.text.trim()) : RUNAWAY_SILENT_START.test(row.text.trim())));
    if (!targets.length) {
      if (!orchestrated || !this.#silentProtocolEnding) return false;
      this.#silentOrchestration = true;
      return true;
    }
    for (const row of targets) this.#removeRow(row.id);
    if (orchestrated) this.#silentOrchestration = true;
    return true;
  }

  /** Writes how long the turn at the end of the rows took on its first row; `undefined` takes it back. */
  #stampTurn(turnMs: number | undefined) {
    const first = this.#turnHead();
    const row = this.#rows[first];
    if (row && isTurnRow(row) && row.turnMs !== turnMs) {
      this.#markDirty(first);
      this.#rows[first] = { ...row, turnMs };
    }
  }

  /**
   * Removes the transient in-place edit marker wherever a previous attempt left it.
   * Returns whether a row changed so fallback events that mean nothing to the
   * transcript still cost no version bump.
   */
  #clearMessageEditInPlace(): boolean {
    let changed = false;
    for (const row of this.#rows) {
      if (row.kind !== "text" || row.editing === undefined) continue;
      const { editing: _editing, ...rest } = row;
      this.#set(rest as Row);
      changed = true;
    }
    return changed;
  }

  /**
   * Lights the answer `message_edit` is allowed to replace: the last completed,
   * visible assistant text row after the latest real user boundary. Background
   * delivery envelopes are not user boundaries; a delivery from `user` is.
   */
  #markMessageEditInPlace() {
    let targetId: string | undefined;
    const rows = this.rows();
    for (let at = rows.length - 1; at >= 0; at--) {
      const row = rows[at];
      if (row.kind === "user" || (row.kind === "delivery" && row.from === "user")) break;
      if (row.kind === "text" && row.editKey && !row.streaming && row.text.trim()) {
        targetId = row.id;
        break;
      }
    }
    this.#clearMessageEditInPlace();
    if (!targetId) return;
    const target = this.#get(targetId);
    if (target?.kind === "text" && !target.streaming) this.#set({ ...target, editing: true });
  }

  #set(row: Row) {
    const at = this.#index.get(row.id);
    if (at === undefined) return this.#push(row);
    // What a row learned about its turn outlives the changes that replace it.
    const before = this.#rows[at];
    if (isTurnRow(row) && isTurnRow(before)) {
      row = {
        ...row,
        at: row.at ?? before.at,
        t0: row.t0 ?? before.t0,
        turnMs: row.turnMs ?? before.turnMs,
        ...((row.turnStart ?? before.turnStart) ? { turnStart: true } : {}),
      };
      if (row.silentEdit === undefined && before.silentEdit) row = { ...row, silentEdit: true };
      if (row.silentOrchestration === undefined && before.silentOrchestration) row = { ...row, silentOrchestration: true };
      if (row.kind === "text" && before.kind === "text" && row.final === undefined && before.final) row = { ...row, final: true };
    }
    this.#markDirty(at);
    this.#rows[at] = row;
  }

  /** The turn at the end of the rows is over: its first row keeps how long it took. */
  #closeTurn() {
    const first = this.#turnHead();
    const row = this.#rows[first];
    const now = this.#now();
    if (row && isTurnRow(row) && row.turnMs === undefined && row.t0 !== undefined && now !== undefined) {
      this.#markDirty(first);
      this.#rows[first] = { ...row, turnMs: Math.max(0, now - row.t0) };
    }
    if (this.#editing && row && isTurnRow(row)) {
      this.#markDirty(first);
      this.#rows[first] = { ...this.#rows[first], silentEdit: true } as Row;
    }
    if (this.#silentOrchestration && row && isTurnRow(row)) {
      this.#markDirty(first);
      this.#rows[first] = { ...this.#rows[first], silentOrchestration: true } as Row;
    }
    this.#silentOrchestration = false;
    this.#closed = row !== undefined && isTurnRow(row);
    this.#turnStart = undefined;
    this.#newTurn = false;
  }

  #get(id: string | undefined) {
    const at = id === undefined ? undefined : this.#index.get(id);
    return at === undefined ? undefined : this.#rows[at];
  }

  #patch<K extends Row["kind"]>(id: string | undefined, kind: K, change: (row: Extract<Row, { kind: K }>) => Row) {
    const row = this.#get(id);
    if (!row || row.kind !== kind) return;
    this.#set(change(row as Extract<Row, { kind: K }>));
    this.version++;
  }

  #removeRow(id: string) {
    const at = this.#index.get(id);
    if (at === undefined) return;
    const removed = this.#rows[at];
    const next = this.#rows[at + 1];
    if (isTurnRow(removed)) {
      if (next && isTurnRow(next)) {
        let patched = next;
        if (patched.t0 === undefined && removed.t0 !== undefined) patched = { ...patched, t0: removed.t0 };
        if (removed.turnStart && !patched.turnStart) patched = { ...patched, turnStart: true };
        if (patched.turnMs === undefined && removed.turnMs !== undefined) patched = { ...patched, turnMs: removed.turnMs };
        if (patched !== next) {
          this.#markDirty(at + 1);
          this.#rows[at + 1] = patched;
        }
      } else {
        if (removed.t0 !== undefined) this.#turnStart ??= removed.t0;
        if (removed.turnStart) this.#newTurn = true;
      }
    }
    this.#markDirty(at);
    this.#rows.splice(at, 1);
    this.#index.delete(id);
    for (let i = at; i < this.#rows.length; i++) this.#index.set(this.#rows[i].id, i);
  }

  #tool(id: string, change: (row: ToolRow) => ToolRow, name: string, callId?: string) {
    const row = this.#get(id);
    const base: ToolRow =
      row?.kind === "tool"
        ? row
        : { kind: "tool", id, ...(callId ? { callId } : {}), name, args: {}, status: "queued", output: "", images: 0 };
    this.#set(change(base));
  }

  #result(result: ToolResult | undefined, row: ToolRow) {
    if (!result) return {};
    const imageBlocks = imageBlocksOf(result.content);
    const resources = resourcesOf(result.content);
    return {
      ...toolOutputPatch(row, textOf(result.content)),
      images: imagesOf(result.content),
      ...(imageBlocks.length ? { imageBlocks } : {}),
      ...(resources.length ? { resources } : {}),
      details: result.details ?? row.details,
    };
  }

  /** The row a live block writes next: prose an answer bubble cut goes on below it, not silently appended above. */
  #openRow(id: string, kind: "text" | "thinking") {
    const row = this.#get(id);
    const at = row ? this.#index.get(id) : undefined;
    if (row?.kind === kind && at !== undefined && this.#rows.slice(at + 1).some((entry) => entry.kind === "user")) {
      this.#markDirty(at);
      this.#rows.splice(at, 1);
      this.#index.clear();
      this.#rows.forEach((entry, index) => this.#index.set(entry.id, index));
      this.#push(row);
      return this.#get(id);
    }
    return row;
  }

  /** One content block's progress in the live assistant message. */
  #update(event: AssistantMessageEvent, snapshot?: AssistantMessage) {
    let live = this.#live;
    if (!("contentIndex" in event)) return;
    if (!live) {
      // Mid-stream re-attach (e.g. Pi `get_entries` omits the in-flight assistant message,
      // so the first live event after attach is a `message_update` with no prior `message_start`).
      // Recover `#live` from an attached cumulative snapshot when present, or synthesize `#live`
      // on demand so subsequent deltas stream smoothly instead of being dropped until `message_end`.
      if (snapshot?.role === "assistant" && Array.isArray(snapshot.content)) {
        this.#pendingMessage(snapshot);
        return;
      }
      live = { key: `m${++seq}`, rowIds: new Map(), toolIds: new Map(), toolJson: new Map(), thinkingSince: new Map(), argsAt: new Map() };
      this.#live = live;
      const last = this.#rows.at(-1);
      if (
        last &&
        (((event.type === "text_delta" || event.type === "text_end") && last.kind === "text" && last.streaming) ||
          ((event.type === "thinking_delta" || event.type === "thinking_end") && last.kind === "thinking" && last.streaming))
      ) {
        live.rowIds.set(event.contentIndex, last.id);
      }
    }
    const id = live.rowIds.get(event.contentIndex) ?? `${live.key}.${event.contentIndex}`;
    if (this.#editing && (event.type === "text_start" || event.type === "text_delta" || event.type === "text_end")) {
      live.rowIds.set(event.contentIndex, id);
      let stream = this.#editText.get(id);
      if (event.type === "text_delta" && stream) stream.append(event.delta);
      else this.#editText.set(id, (stream = new SilentStream(event.type === "text_start" ? "" : event.type === "text_end" ? event.content : event.delta)));
      const text = stream.raw;
      if (event.type === "text_delta" ? stream.visible() === undefined : silentStreamWithheld(text)) {
        this.#removeRow(id);
      } else {
        this.#set({ kind: "text", id, text, streaming: event.type !== "text_end" });
      }
      return;
    }
    const textEvent = event.type === "text_start" || event.type === "text_delta" || event.type === "text_end";
    if (!this.#editing && this.#silentScoped() && textEvent) {
      // Persona text accumulates in raw form here so protocol lines can be cut
      // without losing the newlines of the substantive prose around them. A
      // bare `<no-reply/>` is never restored — not even after a real user
      // message or a failed relay: it is a transport protocol token, not an
      // answer the person can act on.
      live.rowIds.set(event.contentIndex, id);
      const row = event.type === "text_delta" ? this.#openRow(id, "text") : this.#get(id);
      let stream = this.#silentText.get(id);
      let visible: string | undefined;
      if (event.type === "text_delta") {
        // Deltas fold in incrementally; the authoritative `text_end` below always takes the full strip.
        if (stream) stream.append(event.delta);
        else this.#silentText.set(id, (stream = new SilentStream((row?.kind === "text" ? row.text : "") + event.delta)));
        visible = stream.visible();
      } else {
        const text = event.type === "text_start" ? "" : event.content;
        this.#silentText.set(id, new SilentStream(text));
        visible = stripSilentProtocol(text);
        if (silentStreamWithheld(text) || !visible.trim()) visible = undefined;
      }
      if (visible === undefined) {
        this.#removeRow(id);
      } else {
        this.#set({ kind: "text", id, text: visible, streaming: event.type !== "text_end" });
      }
      return;
    }
    switch (event.type) {
      case "text_start":
        live.rowIds.set(event.contentIndex, id);
        this.#set({ kind: "text", id, text: "", streaming: true });
        break;
      case "text_delta": {
        if (!live.rowIds.has(event.contentIndex)) live.rowIds.set(event.contentIndex, id);
        const row = this.#openRow(id, "text");
        this.#set({ kind: "text", id, text: (row?.kind === "text" ? row.text : "") + event.delta, streaming: true });
        break;
      }
      case "text_end":
        if (!live.rowIds.has(event.contentIndex)) live.rowIds.set(event.contentIndex, id);
        this.#set({ kind: "text", id, text: event.content, streaming: false });
        break;
      case "thinking_start":
        live.rowIds.set(event.contentIndex, id);
        live.thinkingSince.set(event.contentIndex, Date.now());
        this.#set({ kind: "thinking", id, text: "", streaming: true, redacted: false });
        break;
      case "thinking_delta": {
        if (!live.rowIds.has(event.contentIndex)) live.rowIds.set(event.contentIndex, id);
        const row = this.#openRow(id, "thinking");
        this.#set({ kind: "thinking", id, text: (row?.kind === "thinking" ? row.text : "") + event.delta, streaming: true, redacted: false });
        break;
      }
      case "thinking_end": {
        if (!live.rowIds.has(event.contentIndex)) live.rowIds.set(event.contentIndex, id);
        const since = live.thinkingSince.get(event.contentIndex);
        this.#set({ kind: "thinking", id, text: event.content, streaming: false, redacted: false, durationMs: since ? Date.now() - since : undefined });
        break;
      }
      case "toolcall_start": {
        const rowId = this.#mintToolId(event.id);
        live.toolIds.set(event.contentIndex, rowId);
        live.rowIds.set(event.contentIndex, rowId);
        live.toolJson.set(event.contentIndex, "");
        this.#set({ kind: "tool", id: rowId, callId: event.id, name: event.toolName, args: {}, status: "call", output: "", images: 0 });
        if (isMessageEditTool(event.toolName)) this.#markMessageEditInPlace();
        break;
      }
      case "toolcall_delta": {
        const toolId = live.toolIds.get(event.contentIndex);
        const row = this.#get(toolId);
        if (row?.kind !== "tool") break;
        const json = (live.toolJson.get(event.contentIndex) ?? "") + event.delta;
        live.toolJson.set(event.contentIndex, json);
        // The title only needs the leading fields; ~10x a second keeps it typing without re-scanning each token.
        const now = Date.now();
        if (now - (live.argsAt.get(event.contentIndex) ?? 0) > 90) {
          live.argsAt.set(event.contentIndex, now);
          const { args, incompleteKey } = partialArgs(json);
          const { incompleteArg: _inc, ...rest } = row;
          this.#set({ ...rest, args, ...(incompleteKey ? { incompleteArg: incompleteKey } : {}) });
        }
        break;
      }
      case "toolcall_end": {
        const rowId = live.toolIds.get(event.contentIndex) ?? this.#callRow(event.toolCall.id);
        const row = this.#get(rowId);
        const base: ToolRow =
          row?.kind === "tool"
            ? row
            : { kind: "tool", id: rowId, callId: event.toolCall.id, name: event.toolCall.name, args: {}, status: "queued", output: "", images: 0 };
        const { incompleteArg: _inc, ...rest } = base;
        this.#set({
          ...rest,
          callId: rest.callId ?? event.toolCall.id,
          name: event.toolCall.name,
          args: capToolArgs(event.toolCall.arguments ?? {}),
          status: rest.status === "call" ? "queued" : rest.status,
        });
        break;
      }
      case "media_block": {
        const card = personaCardFromProtocolBlock(event.block);
        if (card) {
          live.rowIds.set(event.contentIndex, id);
          this.#set({ kind: "persona-card", id, card });
          break;
        }
        const receipt = automationReceiptFromProtocolBlock(event.block);
        if (receipt) {
          live.rowIds.set(event.contentIndex, id);
          this.#set({ kind: "automation-receipt", id, receipt });
          break;
        }
        const media = mediaRowFromProtocolBlock(event.block, id);
        if (media) {
          live.rowIds.set(event.contentIndex, id);
          this.#set({ kind: "media", id, ...(media.title ? { title: media.title } : {}), items: media.items });
        }
        break;
      }
    }
  }

  /** The authoritative message replaces what was reconstructed from deltas, row by row. */
  #finish(message: AssistantMessage) {
    if (this.#editing) message = { ...message, content: message.content.map((block) => block.type === "text" && silentEditEnding(block.text.trim()) ? { ...block, text: "" } : block) };
    const live = this.#live ?? { key: `m${++seq}`, rowIds: new Map(), toolIds: new Map(), toolJson: new Map(), thinkingSince: new Map(), argsAt: new Map() };
    this.#live = undefined;
    this.#silentText.clear();
    this.#blocks(message, live.key, true, live.toolIds, live.rowIds);
    this.#scrubSilentOrchestration();
    // The answer is in: the turn took this long, whatever the provider still cleans up.
    // (A message that failed is no answer yet: a retry goes on in the same turn.)
    if (answeredTurn(message)) this.#closeTurn();
  }

  #blocks(message: AssistantMessage, key: string, keepRuns: boolean, toolIds?: Map<number, string>, rowIds?: Map<number, string>) {
    // A later assistant message is the attempt made again: it answers for the one that failed before it.
    this.#failure = undefined;
    const failed = message.stopReason === "error";
    // A message that calls no tools ends the turn: its prose is the answer. A
    // turn held in one message (the bridge's play of ACP harnesses) answers
    // with the prose after its last step — the same trailing run of texts
    // `#settle` marks when the live run ends. Not one that failed: what it left
    // becomes the answer only if the failure stands (`#reportFailure`).
    const hasTools = message.content.some((block) => block.type === "toolCall");
    const lastStep = message.content.reduce((at, block, index) => (isProcessBlock(block) ? index : at), -1);
    const answered = message.stopReason !== "toolUse" && message.stopReason !== "deferred";
    const final = (index: number) => !failed && answered && (hasTools ? index > lastStep : true);
    const versions = visibleEditVersions(message.versions);
    const msgAt = validMessageTimestamp(message);
    message.content.forEach((block, index) => {
      const id = rowIds?.get(index) ?? `${key}.${index}`;
      if (block.type === "text") {
        const sourceText: string = failed && index === message.content.length - 1 && message.errorMessage ? stripDuplicateErrorEcho(block.text, message.errorMessage) : block.text;
        const silent = this.#silentScoped();
        if (silent && message.stopReason !== "toolUse" && silentEditEnding(block.text)) this.#silentProtocolEnding = true;
        if (silent) {
          const protocolText = stripSilentProtocol(block.text);
          if (protocolText.trim() && !silentEditEnding(protocolText)) this.#silentProtocolEnding = false;
        }
        const text = silent ? stripSilentProtocol(sourceText) : stripRunawayProtocolShell(sourceText);
        if (text.trim()) this.#set({ kind: "text", id, text, streaming: false, final: final(index), ...(msgAt !== undefined ? { at: msgAt } : {}), ...(index > lastStep ? { editKey: message.editKey, ...(versions.length ? { versions } : {}) } : {}) });
        else this.#removeRow(id);
      } else if (block.type === "thinking") {
        const before = this.#get(id);
        if (block.thinking.trim() || block.redacted) {
          this.#set({ kind: "thinking", id, text: block.thinking, streaming: false, redacted: !!block.redacted, durationMs: before?.kind === "thinking" ? before.durationMs : undefined });
        } else {
          this.#removeRow(id);
        }
      } else if (block.type === "created_persona") {
        const card = personaCardFromProtocolBlock(block);
        if (card) {
          this.#silentProtocolEnding = false;
          this.#set({ kind: "persona-card", id, card, ...(msgAt !== undefined ? { at: msgAt } : {}) });
        }
      } else if (block.type === "automation_receipt") {
        const receipt = automationReceiptFromProtocolBlock(block);
        if (receipt) {
          this.#silentProtocolEnding = false;
          this.#set({ kind: "automation-receipt", id, receipt, ...(msgAt !== undefined ? { at: msgAt } : {}) });
        }
      } else if (block.type === "image" || block.type === "audio" || block.type === "resource" || block.type === "presented_media") {
        const media = mediaRowFromProtocolBlock(block, id);
        if (media) {
          this.#silentProtocolEnding = false;
          this.#set({ kind: "media", id, ...(media.title ? { title: media.title } : {}), items: media.items, ...(msgAt !== undefined ? { at: msgAt } : {}) });
        }
      } else if (block.type === "toolCall") {
        // The block's own call is the one streamed at its content index, if
        // there was one; anything else — history, a call never streamed — is
        // the wire id seen once more: a new occurrence, not the row it named
        // before.
        const rowId = toolIds?.get(index) ?? this.#mintToolId(block.id);
        const before = this.#get(rowId);
        const base: ToolRow =
          before?.kind === "tool"
            ? before
            : { kind: "tool", id: rowId, callId: block.id, name: block.name, args: {}, status: "queued", output: "", images: 0 };
        const bg = !!block.background && !failed && message.stopReason !== "aborted";
        // A call the failed message never got to run will not run: it does not go on spinning through the retries.
        if (failed && (base.status === "call" || base.status === "queued")) {
          const { background: _bg, incompleteArg: _inc, ...rest } = base;
          this.#set({
            ...rest,
            callId: rest.callId ?? block.id,
            name: block.name,
            args: capToolArgs(block.arguments ?? {}),
            status: "error",
            output: base.output || this.#tr("Stopped before it finished.", "完成前已停止。"),
          });
        } else {
          const settled = base.status === "done" || base.status === "error";
          if (bg && !settled) {
            const { incompleteArg: _inc, ...rest } = base;
            this.#set({ ...rest, callId: rest.callId ?? block.id, name: block.name, args: capToolArgs(block.arguments ?? {}), status: "running", background: true });
          } else {
            const { background: _bg, incompleteArg: _inc, ...rest } = base;
            this.#set({
              ...rest,
              callId: rest.callId ?? block.id,
              name: block.name,
              args: capToolArgs(block.arguments ?? {}),
              status: keepRuns && base.status !== "call" ? base.status : "queued",
            });
          }
        }
        // A result read ahead of its call lands on the row now that the call is
        // known — the first in line: an id the turn used twice has a result
        // waiting for each of its calls, in the order they ran.
        const pendings = this.#pendingResults.get(block.id);
        const pending = pendings?.shift();
        if (pending) {
          if (!pendings!.length) this.#pendingResults.delete(block.id);
          this.#tool(rowId, (row) => this.#applyToolResult(row, pending), pending.toolName, block.id);
          // Its result consumed, the call is over: the id's next use is a new occurrence's.
          if (this.#callRows.get(block.id)?.id === rowId) this.#callRows.delete(block.id);
        }
      }
    });
    if (rowIds) {
      for (const [index, id] of rowIds) {
        if (index < message.content.length) continue;
        const leftover = this.#get(id);
        if (leftover && ((leftover.kind === "text" && !leftover.text.trim()) || (leftover.kind === "thinking" && !leftover.text.trim() && !leftover.redacted))) {
          this.#removeRow(id);
        }
      }
    }
    if (failed) {
      this.#failure = message.errorMessage?.trim() || this.#tr("No details were given.", "未提供详细信息。");
    } else if (message.stopReason === "length") {
      this.#push({
        kind: "notice",
        id: this.#id("notice"),
        tone: "warning",
        title: this.#tr("The reply hit the output limit", "回复达到了输出上限"),
        text: this.#tr("Ask the model to continue to get the rest.", "请让模型继续以获取剩余内容。"),
      });
    }
  }

  /**
   * Says what the run failed on: one notice, after whatever the failed message
   * left, and the same one a session's history gives. The prose before it is as
   * much of an answer as there will be.
   */
  #reportFailure() {
    const text = this.#failure;
    if (text === undefined) return;
    this.#failure = undefined;
    for (let at = this.#rows.length - 1; at >= 0; at--) {
      const row = this.#rows[at];
      if (row.kind !== "text") break;
      if (row.streaming || !row.final) {
        this.#markDirty(at);
        this.#rows[at] = { ...row, streaming: false, final: true };
      }
    }
    this.#push({
      kind: "notice",
      id: this.#id("notice"),
      tone: "error",
      title: this.#tr("The model returned an error", "模型返回了错误"),
      text:
        humanizedProviderError(
          text,
          this.#tr(
            "This session contains encrypted reasoning the current model cannot verify. Switch back to the previous model or start a new session to continue.",
            "此会话包含当前模型无法验证的加密推理。请切回上一个模型，或新开一个会话继续。",
          ),
          this.#tr(
            "The model rejected part of this conversation history and it could not be repaired automatically. Refresh the underlying session or start a new session to continue.",
            "模型拒绝了这段对话历史的一部分，且无法自动修复。请刷新底层会话，或新开一个会话继续。",
          ),
        ) || formatProviderError(text),
    });
  }

  /**
   * A still-streaming assistant message `get_messages` carried (the bridge's
   * `stopReason: "pending"`): its rows go up as they stand — open blocks marked
   * `streaming`, running calls marked `background` — and the live state with
   * them, so the stream it was cut from keeps writing to the same rows.
   */
  #pendingMessage(message: AssistantMessage) {
    const live = { key: `m${++seq}`, rowIds: new Map<number, string>(), toolIds: new Map<number, string>(), toolJson: new Map<number, string>(), thinkingSince: new Map<number, number>(), argsAt: new Map<number, number>() };
    this.#live = live;
    message.content.forEach((block, index) => {
      const id = `${live.key}.${index}`;
      if (block.type === "text") {
        const text = this.#silentScoped() ? stripSilentProtocol(block.text) : stripRunawayProtocolShell(block.text);
        if (this.#silentScoped()) this.#silentText.set(id, new SilentStream(block.text));
        if (block.streaming === true || text.trim()) {
          live.rowIds.set(index, id);
          if (!this.#silentScoped() || !silentStreamWithheld(block.text) || text.trim()) {
            this.#set({ kind: "text", id, text, streaming: block.streaming === true });
          }
        }
      } else if (block.type === "thinking") {
        if (block.streaming === true || block.thinking.trim() || block.redacted) {
          live.rowIds.set(index, id);
          if (block.streaming === true) live.thinkingSince.set(index, Date.now());
          this.#set({ kind: "thinking", id, text: block.thinking, streaming: block.streaming === true, redacted: !!block.redacted });
        }
      } else if (block.type === "created_persona") {
        const card = personaCardFromProtocolBlock(block);
        if (card) {
          live.rowIds.set(index, id);
          this.#set({ kind: "persona-card", id, card });
        }
      } else if (block.type === "automation_receipt") {
        const receipt = automationReceiptFromProtocolBlock(block);
        if (receipt) {
          live.rowIds.set(index, id);
          this.#set({ kind: "automation-receipt", id, receipt });
        }
      } else if (block.type === "image" || block.type === "audio" || block.type === "resource" || block.type === "presented_media") {
        const media = mediaRowFromProtocolBlock(block, id);
        if (media) {
          live.rowIds.set(index, id);
          this.#set({ kind: "media", id, ...(media.title ? { title: media.title } : {}), items: media.items });
        }
      } else if (block.type === "toolCall") {
        const rowId = this.#mintToolId(block.id);
        live.toolIds.set(index, rowId);
        live.rowIds.set(index, rowId);
        let partial: ReturnType<typeof partialArgs> | undefined;
        if (block.partialJson !== undefined) {
          live.toolJson.set(index, block.partialJson);
          partial = partialArgs(block.partialJson);
        }
        this.#set({
          kind: "tool", id: rowId, callId: block.id, name: block.name, args: capToolArgs(partial?.args ?? block.arguments ?? {}),
          ...(partial?.incompleteKey ? { incompleteArg: partial.incompleteKey } : {}),
          status: block.background ? "running" : partial ? "call" : "queued", output: "", images: 0,
        });
        if (block.background) this.#toolSince.set(rowId, Date.now());
        // A result read ahead of the call lands on the row now that the call is known.
        const pendings = this.#pendingResults.get(block.id);
        const pending = pendings?.shift();
        if (pending) {
          if (!pendings!.length) this.#pendingResults.delete(block.id);
          this.#tool(rowId, (row) => this.#applyToolResult(row, pending), pending.toolName, block.id);
          if (this.#callRows.get(block.id)?.id === rowId) this.#callRows.delete(block.id);
        }
      }
    });
  }

  /** A tool's result applied to its call's row: its output, images and outcome. */
  #applyToolResult(row: ToolRow, message: ToolResultMessage): ToolRow {
    const { background: _bg, hiddenLines: _hl, hiddenChars: _hc, ...rest } = row;
    const imageBlocks = imageBlocksOf(message.content);
    const resources = resourcesOf(message.content);
    return {
      ...rest,
      ...toolOutputPatch(row, textOf(message.content)),
      images: imagesOf(message.content),
      ...(imageBlocks.length ? { imageBlocks } : {}),
      ...(resources.length ? { resources } : {}),
      details: message.details ?? row.details,
      status: message.isError ? "error" : "done",
    };
  }

  /** Results still waiting on their call missed it once the transcript moves on: they land where the wait ended. */
  #flushResults() {
    if (!this.#pendingResults.size) return;
    for (const pendings of this.#pendingResults.values()) {
      for (const message of pendings) {
        const rowId = this.#callRow(message.toolCallId);
        this.#tool(rowId, (row) => this.#applyToolResult(row, message), message.toolName, message.toolCallId);
        this.#callRows.delete(message.toolCallId);
      }
    }
    this.#pendingResults.clear();
  }

  /** The confirmed form of an optimistic user row: local delivery bookkeeping never becomes part of the visible bubble. */
  #confirmedUserRow(row: Extract<Row, { kind: "user" }>): Extract<Row, { kind: "user" }> {
    if (!row.queued && row.deliveryState === undefined && row.deliveryError === undefined && row.failCount === undefined && row.deliveryPayload === undefined) return row;
    const { queued: _queued, deliveryState: _ds, deliveryError: _de, failCount: _fc, deliveryPayload: _dp, ...confirmed } = row;
    return confirmed;
  }

  /** A whole message: from history, or one that arrives complete (a user's, a tool's result). */
  #append(message: AgentMessage, confirmUser = this.#clock === undefined) {
    // The conversation moves on from a failure nothing took the place of: it is said before what follows.
    if (message.role !== "assistant") {
      this.#reportFailure();
      if (message.role !== "toolResult") this.#flushResults();
    }
    switch (message.role) {
      case "user": {
        this.#silentProtocolEnding = false;
        const rawText = withoutImageNotes(textOf(message.content));
        if (rawText.startsWith("<pipi-persona")) this.#personaEvidence = true;
        const split = splitUserWire(rawText);
        const text = split.said;
        const images = imagesOf(message.content);
        const imageBlocks = imageBlocksOf(message.content);
        const deliveries = pippiDeliveries(text);
        const events = pipiEvents(text);
        const msgAt = validMessageTimestamp(message);
        if (deliveries || events) {
          this.#backgroundWake = !deliveries?.some((item) => item.from === "user");
          this.#eventWake = Boolean(events);
          const fallbackAt = msgAt;
          const stamped = [
            ...(deliveries ?? []).map((item) => ({ kind: "delivery" as const, ...item })),
            ...(events ?? []).map((item) => ({ kind: "event" as const, ...item })),
          ].map((item, order) => ({ ...item, at: validTimestamp(item.at) ?? fallbackAt, order }));
          stamped.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.order - b.order);
          for (const item of stamped) {
            const { order: _order, ...row } = item;
            this.#push({ ...row, id: this.#id(row.kind === "event" ? "e" : "d") });
          }
          this.#turnStart = msgAt;
        } else if (text || images) {
          this.#backgroundWake = false;
          this.#eventWake = false;
          const burst = confirmUser ? this.#takeBurst(text, images) : undefined;
          if (burst) {
            for (const item of burst) {
              const confirmed = this.#confirmedUserRow(item.row);
              const at = validTimestamp(confirmed.at) ?? msgAt;
              const stampedConfirmed = at !== undefined && confirmed.at !== at ? { ...confirmed, at } : confirmed;
              const existing = this.#get(item.row.id);
              if (existing?.kind === "user") this.#set(stampedConfirmed);
              else this.#push(stampedConfirmed);
            }
            this.#turnStart = burst[0]?.t0 ?? msgAt;
          }
          const staged = !burst && confirmUser ? this.#takeStaged(text, images) : undefined;
          const committed = !burst && !staged && confirmUser ? this.#takeCommitted(text, images) : undefined;
          if (committed) {
            // Its row already sits in `#rows` — the echo only confirms it, in
            // place. Appending here would show the same bubble twice.
            const row = this.#get(committed.row.id);
            if (row?.kind === "user") {
              const confirmed = this.#confirmedUserRow(row);
              const at = validTimestamp(confirmed.at) ?? msgAt;
              const withReply = split.reply && !sameJsonValue(confirmed.reply, split.reply) ? { ...confirmed, reply: split.reply } : confirmed;
              this.#set(at !== undefined && withReply.at !== at ? { ...withReply, at } : withReply);
            }
          } else if (!burst) {
            const keptImages = imageBlocks.length ? imageBlocks : staged?.row.imageBlocks;
            const sameStagedImages = (staged?.row.imageBlocks?.length ?? 0) === (keptImages?.length ?? 0);
            const keepsStaged = staged && staged.row.text === text && staged.row.images === images && sameStagedImages && !staged.row.queued;
            const at = validTimestamp(staged?.row.at) ?? msgAt;
            const stagedRow =
              staged && keepsStaged
                ? split.reply && !sameJsonValue(staged.row.reply, split.reply)
                  ? { ...this.#confirmedUserRow(staged.row), reply: split.reply }
                  : this.#confirmedUserRow(staged.row)
                : undefined;
            const row: Row =
              stagedRow
                ? (at !== undefined && stagedRow.at !== at ? { ...stagedRow, at } : stagedRow)
                : {
                    kind: "user",
                    id: staged ? staged.row.id : this.#id("u"),
                    text,
                    images,
                    ...(at !== undefined ? { at } : {}),
                    ...(keptImages?.length ? { imageBlocks: keptImages } : {}),
                    ...(split.reply ? { reply: split.reply } : {}),
                  };
            this.#push(row);
            this.#turnStart = staged?.t0 ?? msgAt;
          }
        } else {
          this.#backgroundWake = false;
          this.#eventWake = false;
          this.#turnStart = msgAt;
        }
        if (msgAt !== undefined) this.#userEchoes.add(userEchoFingerprint(message, msgAt), msgAt, text, images);
        break;
      }
      case "assistant":
        this.#blocks(message, `m${++seq}`, false);
        this.#scrubSilentOrchestration();
        break;
      case "toolResult": {
        // A result whose call is open joins its row — and ends it, so the id's
        // next use is a new occurrence's; one read ahead of its call waits for
        // the block, in line behind any read before it.
        const open = this.#callRows.get(message.toolCallId);
        if (open && !open.ended && this.#get(open.id)?.kind === "tool") {
          this.#tool(open.id, (row) => this.#applyToolResult(row, message), message.toolName, message.toolCallId);
          this.#callRows.delete(message.toolCallId);
        } else {
          const waiting = this.#pendingResults.get(message.toolCallId) ?? [];
          waiting.push(message);
          this.#pendingResults.set(message.toolCallId, waiting);
        }
        this.#scrubSilentOrchestration();
        break;
      }
      case "bashExecution":
        this.#push({
          kind: "bash",
          id: this.#id("bash"),
          command: message.command,
          output: message.output,
          running: false,
          exitCode: message.exitCode,
          cancelled: message.cancelled,
          truncated: message.truncated,
        });
        break;
      case "custom":
        if (message.display) this.#push({ kind: "notice", id: this.#id("notice"), tone: "info", title: message.customType, text: textOf(message.content) });
        break;
      case "compactionSummary":
        this.#push({
          kind: "summary",
          id: this.#id("compaction"),
          title: this.#tf("Context compacted from {tokensBefore} tokens", "上下文已从 {tokensBefore} tokens 压缩", {"tokensBefore": compactNumber(message.tokensBefore)}),
          text: message.summary,
        });
        break;
      case "branchSummary":
        this.#push({ kind: "summary", id: this.#id("branch"), title: this.#tr("Summary of the branch you left", "所离开分支的摘要"), text: message.summary });
        break;
    }
  }

  /** A run is over: nothing is streaming or running any more, whatever the last event said. */
  #settle(aborted = false) {
    this.#live = undefined;
    this.#toolSince.clear();
    this.#flushResults();
    this.#newTurn = false;
    // Prose a stopped run left at the end is as much of an answer as there will
    // be — prose a message already classified keeps the place it was given.
    let tail = this.#rows.length;
    while (tail > 0 && (this.#rows[tail - 1].kind === "text" || this.#rows[tail - 1].kind === "media")) tail--;
    this.#markDirty(this.#turnHead());
    this.#rows = this.#rows.map((row, at) => {
      if (row.kind === "text" && at >= tail && row.final === undefined) return { ...row, streaming: false, final: true };
      if ((row.kind === "text" || row.kind === "thinking") && row.streaming) return { ...row, streaming: false };
      if (row.kind === "tool" && (row.status === "call" || row.status === "queued" || row.status === "running")) {
        if (row.background && !aborted && row.status === "running") return row;
        const { background: _bg, ...rest } = row;
        // A background call an abort stops can belong to an earlier turn than
        // the one that is ending: mark it dirty by its own place, or the
        // published prefix keeps showing it as running.
        this.#markDirty(at);
        return { ...rest, status: "error" as const, output: row.output || this.#tr("Stopped before it finished.", "完成前已停止。") };
      }
      return row;
    });
    // The calls still open when the run stopped are over: an id minting again
    // past this point is a new occurrence's, never theirs. A background call
    // goes on running — its events still find it.
    for (const open of this.#callRows.values()) {
      const row = this.#get(open.id);
      if (!row || row.kind !== "tool" || !(!aborted && row.background && row.status === "running")) open.ended = true;
    }
    this.#scrubSilentOrchestration();
    this.#closeTurn();
    this.#reportFailure();
  }
}

/** A tool call in one line: the part of its arguments a person would say aloud. */
export function toolSummary(name: string, args: Record<string, unknown>, lang: Lang = "en"): string {
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = args[key];
      if (typeof value === "string" && value) return value;
    }
    return "";
  };
  const within = (place: string) => tfFor(lang, "  in {place}", "  于 {place}", { place });
  switch (name) {
    case "bash":
      return pick("command");
    case "read":
    case "write":
    case "edit":
    case "ls":
      return pick("path", "file_path");
    case "grep": {
      const where = pick("path", "glob");
      return `${pick("pattern")}${where ? within(where) : ""}`;
    }
    case "find":
      return `${pick("pattern")}${pick("path") ? within(pick("path")) : ""}`;
    case "delegate_task": {
      const target = pick("agentId", "agent");
      const role = pick("role");
      const title = pick("title", "task");
      return [target, role, title].filter(Boolean).join(" · ");
    }
    case "session_start": {
      const target = pick("agent", "agentId");
      const title = pick("title");
      return [target, title].filter(Boolean).join(" · ");
    }
    case "session_send":
    case "session_read":
    case "session_stop":
      return pick("session", "sessionId", "id");
    case "sessions_list":
      return trFor(lang, "the session tree", "会话树");
    case "agents_list":
      return trFor(lang, "available agents & models", "可用智能体与模型");
    case "automations": {
      const action = pick("action");
      const target = pick("name", "trigger");
      return [action, target].filter(Boolean).join(" · ");
    }
    case "event_emit":
      return pick("topic");
    case "triggers_list":
      return trFor(lang, "list automations", "列出自动化");
    case "events_recent":
      return trFor(lang, "automation events", "自动化事件");
    case "trigger_create":
    case "trigger_update":
    case "trigger_delete":
    case "trigger_test":
      return pick("name", "trigger");
    default: {
      const first = pick("path", "file_path", "command", "query", "pattern", "url", "name", "prompt", "description");
      if (first) return first;
      const text = JSON.stringify(args);
      return text === "{}" ? "" : text;
    }
  }
}
