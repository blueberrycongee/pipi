// L1 prompt contract + L2 surgical Pi `.jsonl` (v3) tree repair + L4 error classification.
//
// Design principle: never wipe or reset a healthy session on a 400 error.
// 1. L1 rejects empty/malformed prompts before anything can enter Pi `.jsonl`.
// 2. L2 classifies deterministic structural 400s (never auth/quota/rate-limit/5xx),
//    atomically backs up `.jsonl`, surgically removes or cleans only the poisoned
//    active-branch node(s), reconnects `parentId` links and compaction pointers
//    without touching healthy history or alternate branches, and atomically replaces
//    the file so Pi can reload and replay the user's prompt seamlessly.
// 3. Irreversible history errors (e.g. `invalid_encrypted_content`) are classified
//    explicitly so L2 stops immediately and L4 surfaces calm, actionable copy.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PROMPT_COMMAND_TYPES = new Set(["prompt", "steer", "follow_up", "followUp"]);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const IMAGE_MIME_PATTERN = /^image\/[a-z0-9.+-]+$/i;
const STRUCTURAL_EMPTY_TOOL_RESULT = "(empty tool output)";
const SYNTHETIC_TOOL_RESULT_TEXT = "[Tool execution interrupted before producing a result]";
const REPAIR_CONTEXT_EDIT_TYPE = "pipi.session_repair";
export const MAX_REPAIR_BACKUPS_PER_SESSION = 3;

// ── L1: Prompt payload validation & sanitization ─────────────────────────────

export function isPromptCommandRecord(record) {
  return Boolean(record && typeof record === "object" && PROMPT_COMMAND_TYPES.has(record.type));
}

export function isValidBase64Payload(data) {
  if (typeof data !== "string") return false;
  const compact = data.replace(/\s+/g, "");
  if (compact.length < 4) return false;
  return BASE64_PATTERN.test(compact);
}

export function isValidImageBlock(block) {
  if (!block || typeof block !== "object" || block.type !== "image") return false;
  if (typeof block.mimeType !== "string" || !IMAGE_MIME_PATTERN.test(block.mimeType.trim())) return false;
  return isValidBase64Payload(block.data);
}

export function sanitizeWireImages(images) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const valid = [];
  for (const img of images) {
    if (!isValidImageBlock(img)) continue;
    valid.push({
      type: "image",
      data: img.data.trim(),
      mimeType: img.mimeType.trim(),
    });
  }
  return valid;
}

export function hasAttachmentPlan(attachments) {
  if (!attachments) return false;
  if (Array.isArray(attachments)) {
    return attachments.some((item) => {
      if (typeof item === "string") return item.trim().length > 0;
      if (!item || typeof item !== "object") return false;
      if (typeof item.path === "string" && item.path.trim().length > 0) return true;
      return isValidImageBlock(item);
    });
  }
  if (typeof attachments === "object") {
    const images = Array.isArray(attachments.images) ? attachments.images : [];
    const files = Array.isArray(attachments.files) ? attachments.files : [];
    // A malformed/empty attachment object is not content. Count only entries
    // that genuinely carry a readable path or valid inline image payload.
    return (
      images.some((item) => (typeof item === "string" && item.trim().length > 0) || (item && typeof item === "object" && ((typeof item.path === "string" && item.path.trim().length > 0) || isValidImageBlock(item)))) ||
      files.some((item) => (typeof item === "string" && item.trim().length > 0) || (item && typeof item === "object" && typeof item.path === "string" && item.path.trim().length > 0))
    );
  }
  return false;
}

/**
 * Shared L1 contract: a prompt must carry non-empty text OR at least one valid
 * inline image OR at least one valid attachment before entering any queue or engine.
 */
export function validatePromptPayload({ text, images, attachments } = {}) {
  const hasText = typeof text === "string" && text.trim().length > 0;
  const validImages = sanitizeWireImages(images);
  const hasImages = validImages.length > 0;
  const hasAttachments = hasAttachmentPlan(attachments);
  if (!hasText && !hasImages && !hasAttachments) {
    return { ok: false, hasText: false, validImages: [], hasAttachments: false, reason: "message is empty" };
  }
  return { ok: true, hasText, validImages, hasAttachments };
}

// ── Error classification (L2 gate + L4 translation) ──────────────────────────

function extractHttpStatus(raw, parsed) {
  if (typeof parsed?.status === "number" && Number.isInteger(parsed.status)) return parsed.status;
  if (typeof parsed?.statusCode === "number" && Number.isInteger(parsed.statusCode)) return parsed.statusCode;
  if (typeof parsed?.error?.status === "number" && Number.isInteger(parsed.error.status)) return parsed.error.status;
  const leading = /^\s*(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?(\d{3})(?:\b|:)/i.exec(raw);
  if (leading) return Number(leading[1]);
  const labeled = /\b(?:status|status_?code)\s*[:=]\s*(\d{3})\b/i.exec(raw);
  if (labeled) return Number(labeled[1]);
  return undefined;
}

export function unwrapErrorEnvelope(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { detail: "", status: undefined, code: undefined };
  const brace = trimmed.indexOf("{");
  if (brace >= 0 && trimmed.endsWith("}")) {
    const prefix = trimmed.slice(0, brace).trim();
    try {
      const parsed = JSON.parse(trimmed.slice(brace));
      const inner = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
      const status = extractHttpStatus(trimmed, parsed);
      const code =
        typeof inner?.code === "string" && inner.code
          ? inner.code
          : typeof inner?.type === "string" && inner.type && inner.type !== "error"
            ? inner.type
            : undefined;
      const msg = typeof inner?.message === "string" && inner.message.trim() ? inner.message.trim() : undefined;
      if (msg) {
        const meta = [];
        if (prefix && /^\d{3}$/.test(prefix)) meta.push(prefix);
        else if (status) meta.push(String(status));
        if (code) meta.push(code);
        return {
          detail: meta.length ? `${msg} (${meta.join(" · ")})` : msg,
          message: msg,
          status,
          code,
        };
      }
      return { detail: trimmed, status, code };
    } catch {}
  }
  return { detail: trimmed, status: extractHttpStatus(trimmed, undefined), code: undefined };
}

const NON_REPAIRABLE_STATUSES = new Set([401, 402, 403, 404, 408, 409, 429, 500, 502, 503, 504, 529]);
const NON_REPAIRABLE_PATTERNS = [
  /\b(?:invalid[_ -]?api[_ -]?key|authentication[_ -]?error|unauthorized|forbidden|permission[_ -]?denied)\b/i,
  /\b(?:insufficient[_ -]?quota|credit balance|billing|payment required|quota exceeded|account suspended)\b/i,
  /\b(?:rate[_ -]?limit(?:ed|s)?(?:[_ -]?error)?|too many requests|overloaded|service unavailable|bad gateway|internal server error)\b/i,
  /\b(?:econnreset|etimedout|enotfound|econnrefused|epipe|fetch failed|socket hang up|network error|stream idle timeout)\b/i,
  /\b(?:context[_ -]?length[_ -]?exceeded|maximum context length|prompt is too long|input is too long|request too large|exceeds the context window)\b/i,
];

const IRREVERSIBLE_PATTERNS = [
  /\binvalid[_ -]?encrypted[_ -]?content\b/i,
  /\bencrypted[_ -]?content\b[^\n]*\b(?:invalid|corrupt|expired|mismatch|cannot be decrypted|decryption)\b/i,
  /\binvalid\b[^\n]*\b(?:thinking|thought)[_ -]?signature\b/i,
  /\b(?:thinking|thought)[_ -]?signature\b[^\n]*\b(?:invalid|corrupt|mismatch|missing)\b/i,
  /\binvalid signature in thinking block\b/i,
];

const STRUCTURAL_RULES = [
  {
    reason: "empty_content",
    patterns: [
      /\bmissing text in content\b/i,
      /\btext content blocks? must be non-?empty\b/i,
      /\bempty text(?: content)? block\b/i,
      /\b(?:messages?\.\d+|contents?\[\d+\])[^\n]*(?:must be non-?empty|must not be empty|cannot be empty|is empty|missing text|parts must not be empty)\b/i,
      /\b(?:user|assistant|tool) message[^\n]*(?:cannot be empty|must not be empty|must be non-?empty|is empty)\b/i,
      /\ball messages must have non-?empty content\b/i,
      /\bcontent\b[^\n]*(?:cannot be empty|must not be empty|must be non-?empty|missing text)\b/i,
      /\bparts must not be empty\b/i,
    ],
  },
  {
    reason: "orphan_tool_call",
    patterns: [
      /\btool_use\b[^\n]*(?:without|missing)[^\n]*\btool_result\b/i,
      /\btool_calls?\b[^\n]*must be followed by[^\n]*\btool\b/i,
      /\bmissing tool_result\b/i,
      /\bexpected tool_result\b/i,
      /\bunmatched tool[_ -]?(?:use|call)\b/i,
      /\bfunction_?call\b[^\n]*(?:without|missing|must be followed)[^\n]*\bfunction_?response\b/i,
    ],
  },
  {
    reason: "orphan_tool_result",
    patterns: [
      /\bunexpected[^\n]*\btool_result\b/i,
      /\btool_result\b[^\n]*(?:without|does not match|no matching)[^\n]*\btool_use\b/i,
      /\bno matching tool_use\b/i,
      /\btool_call_id\b[^\n]*(?:not found|unknown|invalid)\b/i,
      /\brole ['"]?tool['"]? must be a response to a prece+ding message with ['"]?tool_calls?['"]?\b/i,
      /\bfunction_?response\b[^\n]*(?:without|no matching)[^\n]*\bfunction_?call\b/i,
    ],
  },
  {
    reason: "malformed_image",
    patterns: [
      /\b(?:invalid|malformed|corrupt|empty)[^\n]*\bimage(?:_url| block| data| source| content)?\b/i,
      /\bimage\b[^\n]*(?:invalid base64|empty data|missing data|unsupported media_type|invalid media_type|could not process)\b/i,
      /\bcould not process image\b/i,
      /\binvalid base64[^\n]*\bimage\b/i,
    ],
  },
];

/**
 * Classifies an upstream error string into:
 * - `structural`: deterministic context-structure 400 that L2 can surgically repair
 * - `irreversible`: unrecoverable history state (e.g. `invalid_encrypted_content`) — stop immediately, enter L4
 * - `other`: network/auth/quota/rate-limit/5xx/unknown — never touched by L2
 */
export function classifyPiSessionError(errorMessage) {
  const raw = String(errorMessage ?? "").trim();
  if (!raw) return { kind: "other", status: undefined, detail: "", raw: "" };
  const unwrapped = unwrapErrorEnvelope(raw);
  // Match against the extracted provider message first and only then the raw
  // envelope. Raw JSON keys such as `"status": 429` or `"type":"rate_limit"`
  // must not smear a nested structural 400 into a non-repairable class.
  const haystack = unwrapped.message ? `${unwrapped.message}\n${unwrapped.code || ""}` : raw;

  if (unwrapped.status !== undefined && NON_REPAIRABLE_STATUSES.has(unwrapped.status)) {
    return { kind: "other", status: unwrapped.status, detail: unwrapped.detail, raw };
  }
  if (unwrapped.status !== undefined && unwrapped.status >= 500) {
    return { kind: "other", status: unwrapped.status, detail: unwrapped.detail, raw };
  }
  for (const pattern of NON_REPAIRABLE_PATTERNS) {
    if (pattern.test(haystack)) {
      return { kind: "other", status: unwrapped.status, detail: unwrapped.detail, raw };
    }
  }
  for (const pattern of IRREVERSIBLE_PATTERNS) {
    if (pattern.test(haystack)) {
      return { kind: "irreversible", reason: "encrypted_signature", status: unwrapped.status, detail: unwrapped.detail, raw };
    }
  }
  for (const rule of STRUCTURAL_RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(haystack)) {
        return { kind: "structural", reason: rule.reason, status: unwrapped.status, detail: unwrapped.detail, raw };
      }
    }
  }
  return { kind: "other", status: unwrapped.status, detail: unwrapped.detail, raw };
}

export function isRepairableStructuralError(errorMessage) {
  return classifyPiSessionError(errorMessage).kind === "structural";
}

/**
 * Calm, plain-language summary for non-UI surfaces (WeChat, parent session delivery, CLI)
 * when an unrepairable structural or irreversible 400 error stands.
 */
export function humanizePiSessionError(errorMessage) {
  const cls = classifyPiSessionError(errorMessage);
  if (cls.kind === "irreversible") {
    return "This session contains encrypted reasoning that the current model cannot verify. Switch back to the previous model or start a new session to continue.";
  }
  if (cls.kind === "structural") {
    return "The model rejected part of this conversation history and it could not be repaired automatically. Refresh the underlying session or start a new session to continue.";
  }
  return undefined;
}

// ── L2: Surgical Pi `.jsonl` (v3) tree repair ────────────────────────────────

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function mintUniqueId(usedIds) {
  for (let attempt = 0; attempt < 64; attempt++) {
    const id = crypto.randomBytes(4).toString("hex");
    if (!usedIds.has(id)) {
      usedIds.add(id);
      return id;
    }
  }
  const fallback = crypto.randomUUID();
  usedIds.add(fallback);
  return fallback;
}

function stripPersonaPreambles(text) {
  return String(text ?? "")
    .replace(/^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/, "")
    .replace(/^<pipi-capabilities-update\b[^>]*>[\s\S]*?<\/pipi-capabilities-update>\s*/, "")
    .replace(/^<pipi-memory-context\b[^>]*>[\s\S]*?<\/pipi-memory-context>\s*/, "")
    .trim();
}

function extractEntryText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function normalizeMatchText(text) {
  return stripPersonaPreambles(text).replace(/\s+/g, " ").trim();
}

function buildActivePath(nonHeaderEntries, leafId) {
  const byId = new Map();
  for (const entry of nonHeaderEntries) {
    if (typeof entry?.id === "string" && entry.id) byId.set(entry.id, entry);
  }
  if (byId.size === 0) {
    // Legacy v1 linear entries without ids.
    return { byId, path: nonHeaderEntries.slice(), leaf: nonHeaderEntries.at(-1) ?? null, isTree: false };
  }
  let leaf = typeof leafId === "string" && leafId ? byId.get(leafId) : undefined;
  if (!leaf) {
    for (let i = nonHeaderEntries.length - 1; i >= 0; i--) {
      const candidate = nonHeaderEntries[i];
      if (typeof candidate?.id === "string" && candidate.id) {
        leaf = candidate;
        break;
      }
    }
  }
  if (!leaf) return { byId, path: [], leaf: null, isTree: true };
  const reversed = [];
  const seen = new Set();
  for (let cur = leaf; cur;) {
    if (typeof cur.id === "string") {
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
    }
    reversed.push(cur);
    cur = typeof cur.parentId === "string" && cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  reversed.reverse();
  return { byId, path: reversed, leaf, isTree: true };
}

/** Matches Pi's `buildContextEntries()` compaction boundary on the active path. */
function activeContextSlice(activePath) {
  let latestCompactionIdx = -1;
  for (let i = 0; i < activePath.length; i++) {
    if (activePath[i]?.type === "compaction") latestCompactionIdx = i;
  }
  if (latestCompactionIdx < 0) return activePath.slice();
  const compaction = activePath[latestCompactionIdx];
  const kept = [compaction];
  let foundFirstKept = false;
  for (let i = 0; i < latestCompactionIdx; i++) {
    const entry = activePath[i];
    if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
    if (foundFirstKept && !(entry.type === "message" && entry.message?.role === "system")) {
      kept.push(entry);
    }
  }
  for (let i = latestCompactionIdx + 1; i < activePath.length; i++) {
    kept.push(activePath[i]);
  }
  return kept;
}

function cleanUserOrCustomContent(content) {
  if (content == null) return { kind: "empty", reasons: ["empty_content"] };
  if (typeof content === "string") {
    return content.trim().length > 0 ? { kind: "unchanged", content } : { kind: "empty", reasons: ["empty_content"] };
  }
  if (!Array.isArray(content)) return { kind: "empty", reasons: ["malformed_content"] };
  const cleaned = [];
  const reasons = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      reasons.push("malformed_content_block");
      continue;
    }
    if (block.type === "text") {
      if (typeof block.text !== "string" || block.text.trim().length === 0) {
        reasons.push("empty_text_block");
        continue;
      }
      cleaned.push(block);
      continue;
    }
    if (block.type === "image") {
      if (!isValidImageBlock(block)) {
        reasons.push("malformed_image_block");
        continue;
      }
      cleaned.push(block);
      continue;
    }
    cleaned.push(block);
  }
  if (cleaned.length === 0) {
    return { kind: "empty", reasons: reasons.length ? reasons : ["empty_content"] };
  }
  if (reasons.length > 0) {
    return { kind: "cleaned", content: cleaned, reasons };
  }
  return { kind: "unchanged", content };
}

function cleanAssistantContent(content) {
  if (content == null) return { kind: "empty", reasons: ["empty_assistant_content"] };
  if (typeof content === "string") {
    return content.trim().length > 0 ? { kind: "unchanged", content } : { kind: "empty", reasons: ["empty_assistant_content"] };
  }
  if (!Array.isArray(content)) return { kind: "empty", reasons: ["malformed_assistant_content"] };
  const cleaned = [];
  const reasons = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      reasons.push("malformed_content_block");
      continue;
    }
    if (block.type === "text") {
      if (typeof block.text !== "string" || block.text.trim().length === 0) {
        reasons.push("empty_text_block");
        continue;
      }
      cleaned.push(block);
      continue;
    }
    if (block.type === "thinking") {
      // Preserve signed or redacted reasoning blocks verbatim (required for replay).
      if (block.redacted || block.thinkingSignature) {
        cleaned.push(block);
        continue;
      }
      if (typeof block.thinking !== "string" || block.thinking.trim().length === 0) {
        reasons.push("empty_thinking_block");
        continue;
      }
      cleaned.push(block);
      continue;
    }
    if (block.type === "toolCall") {
      if (typeof block.id !== "string" || !block.id.trim() || typeof block.name !== "string" || !block.name.trim()) {
        reasons.push("malformed_tool_call");
        continue;
      }
      cleaned.push(block);
      continue;
    }
    if (block.type === "image") {
      if (!isValidImageBlock(block)) {
        reasons.push("malformed_image_block");
        continue;
      }
      cleaned.push(block);
      continue;
    }
    cleaned.push(block);
  }
  if (cleaned.length === 0) {
    return { kind: "empty", reasons: reasons.length ? reasons : ["empty_assistant_content"] };
  }
  if (reasons.length > 0) {
    return { kind: "cleaned", content: cleaned, reasons };
  }
  return { kind: "unchanged", content };
}

function cleanToolResultContent(content) {
  if (content == null) {
    return { kind: "cleaned", content: [{ type: "text", text: STRUCTURAL_EMPTY_TOOL_RESULT }], reasons: ["empty_tool_result_content"] };
  }
  if (typeof content === "string") {
    if (content.trim().length > 0) return { kind: "unchanged", content };
    return { kind: "cleaned", content: [{ type: "text", text: STRUCTURAL_EMPTY_TOOL_RESULT }], reasons: ["empty_tool_result_content"] };
  }
  if (!Array.isArray(content)) {
    return { kind: "cleaned", content: [{ type: "text", text: STRUCTURAL_EMPTY_TOOL_RESULT }], reasons: ["malformed_tool_result_content"] };
  }
  const cleaned = [];
  const reasons = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      reasons.push("malformed_content_block");
      continue;
    }
    if (block.type === "text") {
      if (typeof block.text !== "string" || block.text.trim().length === 0) {
        reasons.push("empty_text_block");
        continue;
      }
      cleaned.push(block);
      continue;
    }
    if (block.type === "image") {
      if (!isValidImageBlock(block)) {
        reasons.push("malformed_image_block");
        continue;
      }
      cleaned.push(block);
      continue;
    }
    cleaned.push(block);
  }
  if (cleaned.length === 0) {
    return {
      kind: "cleaned",
      content: [{ type: "text", text: STRUCTURAL_EMPTY_TOOL_RESULT }],
      reasons: reasons.length ? reasons : ["empty_tool_result_content"],
    };
  }
  if (reasons.length > 0) return { kind: "cleaned", content: cleaned, reasons };
  return { kind: "unchanged", content };
}

function isOpaqueBookkeepingEntry(entry) {
  if (!entry || typeof entry !== "object") return true;
  if (entry.type === "message") return entry.message?.role === "system";
  return (
    entry.type === "model_change" ||
    entry.type === "thinking_level_change" ||
    entry.type === "usage" ||
    entry.type === "custom" ||
    entry.type === "label" ||
    entry.type === "session_info" ||
    entry.type === "context_edit"
  );
}

/**
 * Pure surgical repair of parsed Pi `.jsonl` entries.
 * Preserves 100% of healthy context and leaves alternate branches untouched.
 */
export function repairPiSessionEntries(rawEntries, options = {}) {
  const inputEntries = Array.isArray(rawEntries) ? rawEntries : [];
  if (inputEntries.length === 0) {
    return {
      repaired: false,
      reason: "empty_session",
      entries: [],
      actions: [],
      removedEntryIds: [],
      cleanedEntryIds: [],
      insertedEntryIds: [],
      strippedTrailingUser: false,
      strippedTrailingError: false,
      leafId: null,
      entryCountBefore: 0,
      entryCountAfter: 0,
    };
  }

  const entries = cloneJson(inputEntries);
  const headers = [];
  const body = [];
  for (const entry of entries) {
    if (entry?.type === "session") headers.push(entry);
    else if (entry && typeof entry === "object") body.push(entry);
  }

  const { byId, path: activePath, leaf: activeLeaf, isTree } = buildActivePath(body, options.leafId);
  if (activePath.length === 0) {
    return {
      repaired: false,
      reason: "no_active_path",
      entries: cloneJson(inputEntries),
      actions: [],
      removedEntryIds: [],
      cleanedEntryIds: [],
      insertedEntryIds: [],
      strippedTrailingUser: false,
      strippedTrailingError: false,
      leafId: null,
      entryCountBefore: inputEntries.length,
      entryCountAfter: inputEntries.length,
    };
  }

  const usedIds = new Set();
  for (const entry of body) {
    if (typeof entry.id === "string" && entry.id) usedIds.add(entry.id);
  }

  // Entries omitted by a `context_edit` (`replacement: null`) never reach the LLM.
  const contextSlice = activeContextSlice(activePath);
  const latestEdits = new Map();
  for (const entry of contextSlice) {
    if (entry?.type === "context_edit" && typeof entry.targetId === "string") {
      latestEdits.set(entry.targetId, entry);
    }
  }
  const omittedByEdit = new Set();
  for (const [targetId, edit] of latestEdits) {
    if (edit.replacement === null) omittedByEdit.add(targetId);
  }

  // The single trailing current-turn `stopReason: "error"` leaf is a symptom of
  // this failed attempt, not pre-existing poison by itself. We only remove it
  // if we find and fix real structural poison elsewhere on the active branch.
  const trailingErrorEntry =
    activeLeaf &&
    activeLeaf.type === "message" &&
    activeLeaf.message?.role === "assistant" &&
    activeLeaf.message?.stopReason === "error"
      ? activeLeaf
      : null;

  const removedRefs = new Set();
  const cleanedRefs = new Map();
  const actions = [];

  const entryKey = (entry) => (typeof entry?.id === "string" && entry.id ? entry.id : undefined);

  // Pass 1: Detect empty/malformed content blocks and dead mid-branch error records.
  for (const entry of contextSlice) {
    if (entry === trailingErrorEntry) continue;
    const id = entryKey(entry);
    if (id && omittedByEdit.has(id)) continue;

    if (entry.type === "custom_message") {
      const verdict = cleanUserOrCustomContent(entry.content);
      if (verdict.kind === "empty") {
        removedRefs.add(entry);
        actions.push({ kind: "remove_empty_custom_message", entryId: id, detail: verdict.reasons.join(",") });
      } else if (verdict.kind === "cleaned") {
        cleanedRefs.set(entry, { ...entry, content: verdict.content });
        actions.push({ kind: "clean_custom_message_content", entryId: id, detail: verdict.reasons.join(",") });
      }
      continue;
    }

    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
    const msg = entry.message;

    if (msg.role === "system") continue;

    if (msg.role === "user") {
      const verdict = cleanUserOrCustomContent(msg.content);
      if (verdict.kind === "empty") {
        removedRefs.add(entry);
        actions.push({ kind: "remove_empty_user_message", entryId: id, detail: verdict.reasons.join(",") });
      } else if (verdict.kind === "cleaned") {
        cleanedRefs.set(entry, { ...entry, message: { ...msg, content: verdict.content } });
        actions.push({ kind: "clean_user_content", entryId: id, detail: verdict.reasons.join(",") });
      }
      continue;
    }

    if (msg.role === "assistant") {
      if (msg.stopReason === "error") {
        removedRefs.add(entry);
        actions.push({ kind: "remove_error_assistant", entryId: id, detail: "mid-branch stopReason=error" });
        continue;
      }
      const verdict = cleanAssistantContent(msg.content);
      if (verdict.kind === "empty") {
        removedRefs.add(entry);
        actions.push({
          kind: msg.stopReason === "aborted" ? "remove_empty_aborted_assistant" : "remove_empty_assistant",
          entryId: id,
          detail: verdict.reasons.join(","),
        });
      } else if (verdict.kind === "cleaned") {
        cleanedRefs.set(entry, { ...entry, message: { ...msg, content: verdict.content } });
        actions.push({ kind: "clean_assistant_content", entryId: id, detail: verdict.reasons.join(",") });
      }
      continue;
    }

    if (msg.role === "toolResult") {
      const verdict = cleanToolResultContent(msg.content);
      if (verdict.kind === "cleaned") {
        cleanedRefs.set(entry, { ...entry, message: { ...msg, content: verdict.content } });
        actions.push({ kind: "clean_tool_result_content", entryId: id, detail: verdict.reasons.join(",") });
      }
    }
  }

  // Pass 2: Enforce `toolCall` <-> `toolResult` pairing along surviving active context.
  // Insert synthetic interrupted `toolResult` entries for orphaned `toolCall`s,
  // and remove orphaned/duplicate `toolResult` entries that have no matching `toolCall`.
  const insertionsAfter = new Map(); // anchorEntry -> synthetic entries[]
  const nowMs = Number.isFinite(options.now) ? options.now : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let pendingCalls = []; // [{ id, name }]
  let pendingCallMap = new Map();
  let lastToolGroupAnchor = null;

  const flushOrphanToolCalls = () => {
    if (pendingCalls.length === 0 || !lastToolGroupAnchor) return;
    const missing = pendingCalls.filter((tc) => pendingCallMap.has(tc.id));
    if (missing.length > 0) {
      const synthetic = missing.map((tc, offset) => ({
        type: "message",
        ...(isTree ? { id: mintUniqueId(usedIds), parentId: null } : {}),
        timestamp: nowIso,
        message: {
          role: "toolResult",
          toolCallId: tc.id,
          toolName: tc.name,
          content: [{ type: "text", text: SYNTHETIC_TOOL_RESULT_TEXT }],
          isError: true,
          timestamp: nowMs + offset,
        },
      }));
      const list = insertionsAfter.get(lastToolGroupAnchor) ?? [];
      list.push(...synthetic);
      insertionsAfter.set(lastToolGroupAnchor, list);
      for (let i = 0; i < missing.length; i++) {
        actions.push({
          kind: "synthesize_orphan_tool_result",
          entryId: synthetic[i].id,
          detail: `${missing[i].name}:${missing[i].id}`,
        });
      }
    }
    pendingCalls = [];
    pendingCallMap = new Map();
    lastToolGroupAnchor = null;
  };

  for (const origEntry of contextSlice) {
    if (origEntry === trailingErrorEntry || removedRefs.has(origEntry)) continue;
    const id = entryKey(origEntry);
    if (id && omittedByEdit.has(id)) continue;
    const entry = cleanedRefs.get(origEntry) ?? origEntry;

    if (isOpaqueBookkeepingEntry(entry)) continue;

    if (entry.type === "message" && entry.message?.role === "toolResult") {
      const callId = entry.message.toolCallId;
      if (typeof callId === "string" && pendingCallMap.has(callId)) {
        pendingCallMap.delete(callId);
        lastToolGroupAnchor = origEntry;
      } else {
        removedRefs.add(origEntry);
        cleanedRefs.delete(origEntry);
        actions.push({
          kind: "remove_orphan_tool_result",
          entryId: id,
          detail: typeof callId === "string" && callId ? `unmatched toolCallId=${callId}` : "missing toolCallId",
        });
      }
      continue;
    }

    // Any non-toolResult conversational turn closes the preceding tool-call group.
    flushOrphanToolCalls();

    if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.stopReason !== "aborted") {
      const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
      const toolCalls = blocks.filter((b) => b?.type === "toolCall" && typeof b.id === "string" && b.id);
      if (toolCalls.length > 0) {
        pendingCalls = toolCalls.map((tc) => ({ id: tc.id, name: tc.name || "tool" }));
        pendingCallMap = new Map(pendingCalls.map((tc) => [tc.id, tc]));
        lastToolGroupAnchor = origEntry;
      }
    }
  }
  // Tail orphaned tool calls (no following turn yet) get closed at the active leaf!
  flushOrphanToolCalls();

  if (actions.length === 0) {
    return {
      repaired: false,
      reason: "no_poison_found",
      entries: cloneJson(inputEntries),
      actions: [],
      removedEntryIds: [],
      cleanedEntryIds: [],
      insertedEntryIds: [],
      strippedTrailingUser: false,
      strippedTrailingError: false,
      leafId: activeLeaf?.id ?? null,
      entryCountBefore: inputEntries.length,
      entryCountAfter: inputEntries.length,
    };
  }

  // Real structural poison was found and fixed!
  // Clean up the trailing current-turn `stopReason: "error"` assistant entry so
  // failed-attempt error debris never lingers in `.jsonl`.
  let strippedTrailingError = false;
  if (trailingErrorEntry) {
    removedRefs.add(trailingErrorEntry);
    strippedTrailingError = true;
    actions.push({
      kind: "prune_trailing_error_assistant",
      entryId: entryKey(trailingErrorEntry),
      detail: "failed turn error record",
    });
  }

  // When the daemon is about to silently replay the just-failed user prompt,
  // also strip the trailing user entry ONLY if it matches that exact prompt,
  // preventing duplicate user turns on disk.
  let strippedTrailingUser = false;
  if (options.stripTrailingUserForReplay) {
    let lastSurvivingActive = null;
    for (let i = activePath.length - 1; i >= 0; i--) {
      if (!removedRefs.has(activePath[i])) {
        lastSurvivingActive = activePath[i];
        break;
      }
    }
    if (lastSurvivingActive && lastSurvivingActive.type === "message" && lastSurvivingActive.message?.role === "user") {
      const target = options.stripTrailingUserForReplay;
      const matches =
        target === true ||
        (typeof target === "object" &&
          typeof target.text === "string" &&
          normalizeMatchText(extractEntryText(lastSurvivingActive.message.content)) === normalizeMatchText(target.text));
      if (matches) {
        removedRefs.add(lastSurvivingActive);
        cleanedRefs.delete(lastSurvivingActive);
        strippedTrailingUser = true;
        actions.push({
          kind: "strip_trailing_user_for_replay",
          entryId: entryKey(lastSurvivingActive),
          detail: "replayed after surgical repair",
        });
      }
    }
  }

  const removedIds = new Set();
  for (const ref of removedRefs) {
    const id = entryKey(ref);
    if (id) removedIds.add(id);
  }

  // Resolve the closest surviving ancestor of any removed node (handles chains).
  const survivingAncestor = (parentId) => {
    let cur = parentId;
    const seen = new Set();
    while (typeof cur === "string" && cur && removedIds.has(cur)) {
      if (seen.has(cur)) return null;
      seen.add(cur);
      const node = byId.get(cur);
      cur = node?.parentId ?? null;
    }
    return typeof cur === "string" && cur ? cur : null;
  };

  // Precompute compaction `firstKeptEntryId` repairs when a kept boundary node was removed.
  const compactionFirstKeptFix = new Map();
  if (isTree) {
    for (const entry of body) {
      if (entry.type !== "compaction" || removedRefs.has(entry)) continue;
      if (typeof entry.firstKeptEntryId !== "string" || !removedIds.has(entry.firstKeptEntryId)) continue;
      // Walk this compaction's path to find the next surviving entry after `firstKeptEntryId`.
      const compPath = buildActivePath(body, entry.id).path;
      const startIdx = compPath.findIndex((item) => item.id === entry.firstKeptEntryId);
      let replacement = entry.id; // Pi's retain-none convention if none left before compaction
      if (startIdx >= 0) {
        for (let i = startIdx + 1; i < compPath.length; i++) {
          const candidate = compPath[i];
          if (candidate === entry) break;
          if (!removedRefs.has(candidate) && candidate.id) {
            replacement = candidate.id;
            break;
          }
        }
      }
      compactionFirstKeptFix.set(entry, replacement);
    }
  }

  // Map immediate next surviving active-path entry after each insertion anchor
  // so synthetic `toolResult`s splice cleanly into the active branch without
  // disturbing interleaved metadata or alternate branches.
  const insertedParentOverride = new Map(); // origEntry -> syntheticLastId
  const insertedEntryIds = [];
  if (isTree) {
    for (const [anchor, syntheticList] of insertionsAfter) {
      let prevId = removedRefs.has(anchor) ? survivingAncestor(anchor.parentId) : anchor.id;
      for (const synth of syntheticList) {
        synth.parentId = prevId ?? null;
        prevId = synth.id;
        insertedEntryIds.push(synth.id);
      }
      const anchorIdx = activePath.indexOf(anchor);
      if (anchorIdx >= 0 && prevId) {
        for (let i = anchorIdx + 1; i < activePath.length; i++) {
          if (!removedRefs.has(activePath[i])) {
            insertedParentOverride.set(activePath[i], prevId);
            break;
          }
        }
      }
    }
  }

  // Rebuild file entries in order: keep all healthy active & alternate-branch entries intact!
  const rebuiltBody = [];
  const cleanedEntryIds = [];
  for (const origEntry of body) {
    if (removedRefs.has(origEntry)) {
      const syntheticList = insertionsAfter.get(origEntry);
      if (syntheticList?.length) rebuiltBody.push(...syntheticList);
      continue;
    }
    const base = cleanedRefs.get(origEntry) ?? origEntry;
    const out = { ...base };
    if (cleanedRefs.has(origEntry) && out.id) cleanedEntryIds.push(out.id);

    if (isTree) {
      if (insertedParentOverride.has(origEntry)) {
        out.parentId = insertedParentOverride.get(origEntry);
      } else if (typeof out.parentId === "string" && removedIds.has(out.parentId)) {
        out.parentId = survivingAncestor(out.parentId);
      }
      if (compactionFirstKeptFix.has(origEntry)) {
        out.firstKeptEntryId = compactionFirstKeptFix.get(origEntry);
      }
      if (out.type === "branch_summary" && typeof out.fromId === "string" && removedIds.has(out.fromId)) {
        out.fromId = survivingAncestor(out.fromId);
      }
    }

    rebuiltBody.push(out);
    const syntheticList = insertionsAfter.get(origEntry);
    if (syntheticList?.length) {
      rebuiltBody.push(...syntheticList);
    }
  }

  // Compute the surviving active leaf so Pi's `_buildIndex()` always lands on
  // the exact active branch (never accidentally jumping onto an alternate branch).
  let expectedLeafId = null;
  if (isTree) {
    for (let i = activePath.length - 1; i >= 0; i--) {
      const candidate = activePath[i];
      const syntheticList = insertionsAfter.get(candidate);
      if (syntheticList?.length) {
        expectedLeafId = syntheticList.at(-1).id;
        break;
      }
      if (!removedRefs.has(candidate) && candidate.id) {
        expectedLeafId = candidate.id;
        break;
      }
    }
    const lastRebuilt = rebuiltBody.at(-1);
    if (expectedLeafId && lastRebuilt?.id !== expectedLeafId) {
      const hasChildren = rebuiltBody.some((entry) => entry.parentId === expectedLeafId);
      if (!hasChildren) {
        const idx = rebuiltBody.findIndex((entry) => entry.id === expectedLeafId);
        if (idx >= 0) {
          const [leafEntry] = rebuiltBody.splice(idx, 1);
          rebuiltBody.push(leafEntry);
        }
      } else {
        const anchorId = mintUniqueId(usedIds);
        rebuiltBody.push({
          type: "custom",
          id: anchorId,
          parentId: expectedLeafId,
          timestamp: nowIso,
          customType: "pipi.session_repair",
          data: { repairedAt: nowIso, actions: actions.length },
        });
        expectedLeafId = anchorId;
      }
    }
  }

  const finalEntries = [...headers, ...rebuiltBody];
  return {
    repaired: true,
    entries: finalEntries,
    actions,
    removedEntryIds: [...removedIds],
    cleanedEntryIds,
    insertedEntryIds,
    strippedTrailingUser,
    strippedTrailingError,
    leafId: expectedLeafId,
    entryCountBefore: inputEntries.length,
    entryCountAfter: finalEntries.length,
  };
}

let repairBackupSequence = 0;

function repairBackupPathFor(filePath, now) {
  const milliseconds = Number.isFinite(now) ? now : Date.now();
  const date = new Date(milliseconds);
  const stamp = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  repairBackupSequence = (repairBackupSequence + 1) % 1_000_000;
  const sequence = String(repairBackupSequence).padStart(6, "0");
  const entropy = crypto.randomBytes(2).toString("hex");
  return `${filePath}.repair-${stamp.replace(/[-:.]/g, "")}-${sequence}-${entropy}.bak`;
}

function isRepairBackupName(base, name) {
  const prefix = `${base}.repair-`;
  return name === prefix + "bak" || (name.startsWith(prefix) && /^\d{8}T\d{9}Z-\d{6}-[a-f0-9]{4}\.bak$/.test(name.slice(prefix.length)));
}

/**
 * Bounds the disposable pre-repair snapshots for one transcript. The newest
 * timestamped `.bak` files win; the legacy single `<file>.repair-bak` is only
 * one migration candidate and ages out naturally. Individual unlink failures
 * are counted rather than thrown so retention can never endanger repair.
 */
export async function prunePiSessionRepairBackups(filePath, { keep = MAX_REPAIR_BACKUPS_PER_SESSION } = {}) {
  const limit = Math.max(0, Math.floor(Number.isFinite(Number(keep)) ? Number(keep) : MAX_REPAIR_BACKUPS_PER_SESSION));
  const result = { scanned: 0, kept: 0, deleted: 0, errors: 0 };
  if (typeof filePath !== "string" || !filePath) return result;
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return result;
  }
  const backups = [];
  for (const entry of entries) {
    if (!isRepairBackupName(base, entry.name)) continue;
    const file = path.join(dir, entry.name);
    let stat;
    try {
      stat = await fs.promises.lstat(file);
    } catch {
      result.errors++;
      continue;
    }
    if (!stat.isFile()) continue;
    backups.push({ file, name: entry.name, mtimeMs: stat.mtimeMs });
  }
  backups.sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
  result.scanned = backups.length;
  for (const [index, backup] of backups.entries()) {
    if (index < limit) {
      result.kept++;
      continue;
    }
    try {
      await fs.promises.unlink(backup.file);
      result.deleted++;
    } catch (error) {
      if (error?.code !== "ENOENT") result.errors++;
      else result.deleted++;
    }
  }
  return result;
}

function scheduleRepairBackupPrune(filePath) {
  setTimeout(() => {
    void prunePiSessionRepairBackups(filePath).catch(() => undefined);
  }, 0);
}

function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.repair-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

/**
 * Reads a Pi `.jsonl` session file (LF-only framing per INV-13), runs surgical
 * active-branch repair, writes a new atomic timestamped `.bak` snapshot before
 * atomically replacing `<file>`, then asynchronously bounds that per-session
 * backup series. Never modifies the file when healthy.
 */
export function repairPiSessionFile(filePath, options = {}) {
  if (typeof filePath !== "string" || !filePath || !fs.existsSync(filePath)) {
    return {
      repaired: false,
      reason: "file_missing",
      actions: [],
      removedEntryIds: [],
      cleanedEntryIds: [],
      insertedEntryIds: [],
      strippedTrailingUser: false,
      strippedTrailingError: false,
      leafId: null,
    };
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const normalizedRaw = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  // INV-13: split strictly on LF (`\n`), never on U+2028/U+2029.
  const rawLines = normalizedRaw.split("\n");
  const parsed = [];
  let corruptLines = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].endsWith("\r") ? rawLines[i].slice(0, -1) : rawLines[i];
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") parsed.push(obj);
      else corruptLines++;
    } catch {
      corruptLines++;
    }
  }

  const result = repairPiSessionEntries(parsed, options);
  if (!result.repaired && corruptLines === 0) {
    return { ...result, repaired: false, backupPath: undefined, corruptLinesDropped: 0 };
  }

  const finalEntries = result.repaired ? result.entries : parsed;
  const actions = corruptLines > 0
    ? [...result.actions, { kind: "drop_corrupt_jsonl_line", entryId: undefined, detail: `${corruptLines} unparseable line(s)` }]
    : result.actions;

  const customBackupPath = typeof options.backupPath === "string" && options.backupPath;
  const backupPath = customBackupPath || repairBackupPathFor(filePath, options.now);
  writeFileAtomic(backupPath, raw);
  if (!customBackupPath) scheduleRepairBackupPrune(filePath);
  const serialized = `${finalEntries.map((entry) => JSON.stringify(entry)).join("\n")}${finalEntries.length ? "\n" : ""}`;
  writeFileAtomic(filePath, serialized);

  return {
    ...result,
    repaired: true,
    actions,
    backupPath,
    corruptLinesDropped: corruptLines,
    entryCountAfter: finalEntries.length,
  };
}
