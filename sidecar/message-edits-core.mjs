// Pure message_edit protocol cleanup and snapshot overlay helpers shared
// between Node sidecars and the QuickJS client. Keep zero `node:*` imports.

// Zero-width format characters are not visible prose. They are stripped only
// for visibility/protocol detection; substantive text is never rewritten.
const invisibleNoise = /[\u200b-\u200d\u2060\ufeff]/g;
export const stripInvisibleNoise = (text) => String(text ?? "").replace(invisibleNoise, "");
export const hasVisibleText = (text) => stripInvisibleNoise(text).trim().length > 0;

const silentEnding = /^(?:\[edited\]|<no-reply\s*\/?>|<pipi-noop\s*\/?>)$/i;
const runawaySilentStart = /^(?:\[edited\]|<no-reply\s*\/?>|<pipi-noop\s*\/?>)[ \t]*(?:\r?\n[ \t]*)+(?:user[ \t]*(?:\r?\n[ \t]*)+)?<USER_REQUEST>/i;
const runawayProtocolShell = /(?:(?:^(?:\[edited\]|<no-reply\s*\/?>|<pipi-noop\s*\/?>)[ \t]*(?:\r?\n[ \t]*)+|^user[ \t]*(?:\r?\n[ \t]*)+)?<USER_REQUEST>\s*<pipi-message\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>[\s\S]*?<\/pipi-message>\s*<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>)?)/gim;

const insideFence = (text, offset) => {
  let fence;
  for (const line of text.slice(0, offset).split(/\r?\n/)) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const [, marks, rest] = match;
    if (!fence) fence = { char: marks[0], length: marks.length };
    else if (marks[0] === fence.char && marks.length >= fence.length && rest.trim() === "") fence = undefined;
  }
  return fence !== undefined;
};

export const stripPersonaContext = (text) => text
  .replace(/^<pipi-persona(?: name="[^"]*" dir="[^"]*">\nYou are |>\nThis turn only, )[\s\S]*?\n<\/pipi-persona>(?:\n\n|$)/, "")
  .replace(/^<pipi-capabilities-update from="[^"]+" to="cap_[0-9a-f]{12}">\n[\s\S]*?\n<\/pipi-capabilities-update>(?:\n\n|$)/, "");

export const stripRunawayProtocolShell = (text) => {
  if (typeof text !== "string") return text;
  const token = "\u0000pipi-runaway-shell\u0000";
  const marked = text.replace(runawayProtocolShell, (match, offset, whole) => (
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
};

const canonicalSilentLine = (line) => {
  const trimmed = stripInvisibleNoise(line).trim();
  const unwrapped = trimmed.replace(/^`+/, "").replace(/`+$/, "");
  return stripInvisibleNoise(unwrapped).trim();
};

export const silentMarkerLine = (line) => silentEnding.test(canonicalSilentLine(line));
export const runawaySilentProtocolStart = (text) => runawaySilentStart.test(stripInvisibleNoise(text).trim());

/** Exact protocol-only replies: one or more silent marker lines, never prose. */
export const strictSilentProtocolReply = (raw) => {
  if (typeof raw !== "string") return false;
  const trimmed = stripInvisibleNoise(raw).trim();
  if (!trimmed) return false;
  const lines = trimmed.split(/\r?\n/);
  if (lines.some((line) => /^ {0,3}(?:`{3,}|~{3,})/.test(line))) return false;
  let marker = false;
  for (const line of lines) {
    if (!stripInvisibleNoise(line).trim()) continue;
    if (!silentMarkerLine(line)) return false;
    marker = true;
  }
  return marker;
};

/** A message opening on the silence protocol is silent however much noise follows the marker. */
export const silentProtocolOpening = (text) => {
  const trimmed = stripInvisibleNoise(text).trim();
  if (!trimmed) return false;
  const firstLine = trimmed.split(/\r?\n/, 1)[0];
  if (/^ {0,3}(?:`{3,}|~{3,})/.test(firstLine)) return false;
  const unwrapped = stripInvisibleNoise(trimmed.replace(/^`+/, "")).trimStart();
  return /^(?:\[edited\]|<no-reply\s*\/?>|<pipi-noop\s*\/?>)/i.test(unwrapped);
};

const stripSilentMarkerLines = (text) => {
  const lines = text.split(/\r?\n/);
  const kept = [];
  let fence;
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
  return hasVisibleText(joined) ? joined.replace(/^\n+/, "").replace(/\n+$/, "") : "";
};

/** Removes protocol-only endings without cutting inline prose that merely discusses them. */
export const stripSilentProtocol = (text) => {
  if (typeof text !== "string") return text;
  if (text.startsWith("<pipi-")) text = stripPersonaContext(text);
  const detection = stripInvisibleNoise(text);
  if (!detection.trim()) return "";
  if (runawaySilentProtocolStart(detection) || silentProtocolOpening(detection)) return "";
  const stripped = stripSilentMarkerLines(stripRunawayProtocolShell(text));
  return hasVisibleText(stripped) ? stripped : "";
};

export const silentEditReply = (text) => {
  const trimmed = stripInvisibleNoise(text).trim();
  return !trimmed || runawaySilentProtocolStart(trimmed) || !hasVisibleText(stripSilentProtocol(text));
};

export const visibleEditVersions = (versions) => (versions ?? []).flatMap((version) => {
  if (!version || typeof version.content !== "string") return [];
  const content = stripSilentProtocol(version.content);
  return hasVisibleText(content) && !silentEditReply(content) ? [{ ...version, content }] : [];
});

const protocolSurfaceBlock = (block) =>
  block &&
  typeof block === "object" &&
  (block.type === "image" || block.type === "audio" || block.type === "resource" || block.type === "presented_media" || block.type === "created_persona" || block.type === "automation_receipt");

const visibleAssistantSurface = (message) => {
  if (message?.role !== "assistant") return false;
  const text = messageText(message);
  if (hasVisibleText(text) && !silentEditReply(text)) return true;
  const content = message?.content;
  return Array.isArray(content) && content.some((block) => protocolSurfaceBlock(block));
};

const cleanTextBlocks = (content, stripProtocol = true) => Array.isArray(content)
  ? content.map((block) => block?.type === "text" && typeof block.text === "string" ? { ...block, text: stripProtocol ? stripSilentProtocol(block.text) : stripRunawayProtocolShell(block.text) } : block)
  : content;

export const messageText = (message) => typeof message?.content === "string" ? message.content : (Array.isArray(message?.content) ? message.content : []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const deliveryMessage = (message) =>
  /^(?:<pipi-(message|event)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/pipi-\1>\s*)+$/.test(
    messageText(message)
      .replace(/^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/, "")
      .replace(/^<pipi-capabilities-update\b[^>]*>[\s\S]*?<\/pipi-capabilities-update>\s*/, "")
      .replace(/^<pipi-memory-context\b[^>]*>[\s\S]*?<\/pipi-memory-context>\s*/, "")
      .trim(),
  );
export const backgroundDelivery = (message) => deliveryMessage(message) && !messageText(message).includes('<pipi-message from="user"');
export const messageKey = (message) => JSON.stringify([message.timestamp, messageText(message)]);
const lastStep = (message) => {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]?.type === "toolCall" || blocks[i]?.type === "thinking") return i;
  }
  return -1;
};
export const answerText = (message) => messageText({ content: (Array.isArray(message?.content) ? message.content : []).slice(lastStep(message) + 1) });

export function parseEdits(raw) {
  if (typeof raw !== "string" || !raw) return [];
  return raw.split("\n").filter(Boolean).flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry?.type === "message_edit" ? [entry] : [];
    } catch {
      return [];
    }
  });
}

export function editableMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" && !backgroundDelivery(message)) return undefined;
    if (message.role === "assistant" && message.stopReason === "stop" && hasVisibleText(answerText(message)) && !silentEditReply(answerText(message))) return message;
  }
}

export function editedMessage(message, edits, stripProtocol = true) {
  if (message?.role !== "assistant") return message;
  const key = messageKey(message);
  const cleanedMessage = { ...message, content: cleanTextBlocks(message.content, stripProtocol) };
  const history = edits.filter((edit) => edit.key === key);
  if (!history.length) return { ...cleanedMessage, editKey: key };
  const versions = visibleEditVersions([{ content: history[0].original, at: history[0].originalAt }, ...history.map((edit) => ({ content: edit.content, at: edit.at }))]);
  if (!versions.length) return { ...cleanedMessage, editKey: key };
  let first = true;
  const step = lastStep(cleanedMessage);
  const content = cleanedMessage.content.flatMap((block, index) => {
    if (block.type !== "text" || index <= step) return [block];
    if (!first) return [];
    first = false;
    return [{ ...block, text: versions.at(-1).content }];
  });
  return { ...cleanedMessage, content, editKey: key, versions };
}

export function editSnapshot(messages, edits, stripProtocol = true) {
  let userAt;
  return messages.map((message) => {
    if (message?.role === "user") userAt = message.timestamp;
    if (message?.role !== "assistant") return message;
    const editTurn = edits.some((edit) => edit.userAt === userAt && edit.turnAt !== undefined && message.timestamp >= edit.turnAt);
    const updated = editedMessage(message, edits, stripProtocol);
    if (!editTurn) return updated;
    const content = updated.content.map((block) => block.type === "text" && silentEditReply(block.text) ? { ...block, text: "" } : block);
    const completion = { ...updated, content };
    return visibleAssistantSurface(completion) ? completion : { ...completion, silentEdit: true };
  });
}
