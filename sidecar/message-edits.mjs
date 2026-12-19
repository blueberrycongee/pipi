import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipiStateDir } from "./env-paths.mjs";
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
  stripPersonaContext,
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
  stripPersonaContext,
  stripRunawayProtocolShell,
  stripSilentProtocol,
  visibleEditVersions,
};

export function editsPath(file, create = false) {
  const companion = `${file}.pipi-edits.jsonl`;
  const dir = path.join(pipiStateDir(), "message-edits");
  const target = path.join(dir, `${createHash("sha256").update(file).digest("hex")}.pipi-edits.jsonl`);
  if (fs.existsSync(target)) return target;
  if (!create) return companion;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(companion)) fs.copyFileSync(companion, target, fs.constants.COPYFILE_EXCL);
  return target;
}

export function readEdits(file) {
  if (!file) return [];
  try {
    return parseEdits(fs.readFileSync(editsPath(file), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export function appendEdit(file, message, content, at = Date.now(), turnAt, userAt) {
  const entry = { type: "message_edit", key: messageKey(message), original: answerText(message), originalAt: message.timestamp, content, at, turnAt, userAt };
  const fd = fs.openSync(editsPath(file, true), "a+", 0o600);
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
