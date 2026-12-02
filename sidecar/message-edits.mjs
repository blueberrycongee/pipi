import fs from "node:fs";

const runawaySilentStart = /^(?:\[edited\]|<no-reply\s*\/>|<pipi-noop\s*\/>)[ \t]*(?:\r?\n[ \t]*)+(?:user[ \t]*(?:\r?\n[ \t]*)+)?<USER_REQUEST>/i;
const runawayProtocolShell = /(?:(?:^(?:\[edited\]|<no-reply\s*\/>|<pipi-noop\s*\/>)[ \t]*(?:\r?\n[ \t]*)+|^user[ \t]*(?:\r?\n[ \t]*)+)?<USER_REQUEST>\s*<pipi-message\b(?:[^>\"']|\"[^\"]*\"|'[^']*')*>[\s\S]*?<\/pipi-message>\s*<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>)?)/gim;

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

const silentMarkerLine = (line) => {
  const trimmed = line.trim();
  const unwrapped = trimmed.replace(/^`+/, "").replace(/`+$/, "").trim();
  return /^(?:\[edited\]|<no-reply\s*\/>|<pipi-noop\s*\/>)$/i.test(unwrapped);
};

/** A message opening on the silence protocol is silent however much noise follows the marker. */
const silentProtocolOpening = (text) => {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const firstLine = trimmed.split(/\r?\n/, 1)[0];
  if (/^ {0,3}(?:`{3,}|~{3,})/.test(firstLine)) return false;
  const unwrapped = trimmed.replace(/^`+/, "").trimStart();
  return /^(?:\[edited\]|<no-reply\s*\/>|<pipi-noop\s*\/>)/i.test(unwrapped);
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
  return joined.trim() ? joined.replace(/^\n+/, "").replace(/\n+$/, "") : "";
};

/** Removes protocol-only endings without cutting inline prose that merely discusses them. */
export const stripSilentProtocol = (text) => {
  if (typeof text !== "string") return text;
  if (runawaySilentStart.test(text.trim()) || silentProtocolOpening(text)) return "";
  return stripSilentMarkerLines(stripRunawayProtocolShell(text));
};

export const silentEditReply = (text) => {
  const trimmed = text.trim();
  return !trimmed || runawaySilentStart.test(trimmed) || !stripSilentProtocol(text).trim();
};

export const visibleEditVersions = (versions) => (versions ?? []).flatMap((version) => {
  if (!version || typeof version.content !== "string") return [];
  const content = stripSilentProtocol(version.content);
  return content.trim() && !silentEditReply(content) ? [{ ...version, content }] : [];
});

const cleanTextBlocks = (content, stripProtocol = true) => Array.isArray(content)
  ? content.map((block) => block?.type === "text" && typeof block.text === "string" ? { ...block, text: stripProtocol ? stripSilentProtocol(block.text) : stripRunawayProtocolShell(block.text) } : block)
  : content;

export const messageText = (message) => typeof message?.content === "string" ? message.content : (Array.isArray(message?.content) ? message.content : []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const deliveryMessage = (message) => /^(?:<pipi-(message|event)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/pipi-\1>\s*)+$/.test(messageText(message).replace(/^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/, "").trim());
export const backgroundDelivery = (message) => deliveryMessage(message) && !messageText(message).includes('<pipi-message from="user"');
export const messageKey = (message) => JSON.stringify([message.timestamp, messageText(message)]);
const lastStep = (message) => message.content.findLastIndex((block) => block.type === "toolCall" || block.type === "thinking");
const answerText = (message) => messageText({ content: message.content.slice(lastStep(message) + 1) });

export function readEdits(file) {
  if (!file) return [];
  try {
    return fs.readFileSync(`${file}.pipi-edits.jsonl`, "utf8").split("\n").filter(Boolean).flatMap((line) => {
      try { const entry = JSON.parse(line); return entry.type === "message_edit" ? [entry] : []; } catch { return []; }
    });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export function editableMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" && !backgroundDelivery(message)) return undefined;
    if (message.role === "assistant" && message.stopReason === "stop" && answerText(message).trim() && !silentEditReply(answerText(message))) return message;
  }
}

export function appendEdit(file, message, content, at = Date.now(), turnAt, userAt) {
  const entry = { type: "message_edit", key: messageKey(message), original: answerText(message), originalAt: message.timestamp, content, at, turnAt, userAt };
  const fd = fs.openSync(`${file}.pipi-edits.jsonl`, "a+", 0o600);
  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(1);
    if (size) fs.readSync(fd, tail, 0, 1, size - 1);
    fs.writeSync(fd, `${size && tail[0] !== 10 ? "\n" : ""}${JSON.stringify(entry)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return entry;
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
    return { ...updated, silentEdit: true, content: updated.content.map((block) => block.type === "text" && silentEditReply(block.text) ? { ...block, text: "" } : block) };
  });
}
