import fs from "node:fs";
import {
  answerText,
  backgroundDelivery,
  editableMessage,
  editedMessage,
  editSnapshot,
  hasVisibleText,
  messageKey,
  messageText,
  parseEdits,
  runawaySilentProtocolStart,
  silentEditReply,
  silentMarkerLine,
  silentProtocolOpening,
  strictSilentProtocolReply,
  stripInvisibleNoise,
  stripRunawayProtocolShell,
  stripSilentProtocol,
  visibleEditVersions,
} from "./message-edits-core.mjs";

export {
  backgroundDelivery,
  editableMessage,
  editedMessage,
  editSnapshot,
  hasVisibleText,
  messageKey,
  messageText,
  parseEdits,
  runawaySilentProtocolStart,
  silentEditReply,
  silentMarkerLine,
  silentProtocolOpening,
  strictSilentProtocolReply,
  stripInvisibleNoise,
  stripRunawayProtocolShell,
  stripSilentProtocol,
  visibleEditVersions,
};

export function readEdits(file) {
  if (!file) return [];
  try {
    return parseEdits(fs.readFileSync(`${file}.pipi-edits.jsonl`, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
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
