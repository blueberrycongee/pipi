import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DOC_ACTIONS = {
  "doc.list": "Desktop. List open documents and recent notes by title, without bodies. Optional query, offset and limit (1–12).",
  "doc.open": "Desktop. Open path from the notes folder or an already open document in a tab. Returns its live version.",
  "doc.read": "Desktop. Read a page of Markdown at path from an open editor (including unsaved edits) or a note. Optional UTF-16 offset, limit (1–4000) and version.",
  "doc.search": "Desktop. Find literal query in an open document or note at path. Returns short excerpts. Optional offset, limit (1–12) and version.",
  "doc.create": "Desktop. Open a fresh generated note, optionally initialized with Markdown text (up to 16000 characters). No target path or overwrite.",
  "doc.selection": "Desktop. Quote only the live text selection in the open document at path. Optional offset, limit (1–4000) and version. Does not send.",
  "doc.replace": "Desktop confirmation required. Replace the current text selection with Markdown text in a clean visible editor. Requires path and live version.",
  "doc.insert": "Desktop confirmation required. Insert Markdown text at the current empty caret in a clean visible editor. Requires path and live version.",
  "doc.append": "Desktop confirmation required. Append Markdown text to a clean visible editor. Requires path and live version.",
  "doc.undo": "Desktop confirmation required. Undo the last managed edit of a clean visible document, only if unchanged. Requires path and live version.",
  "doc.save_as": "Desktop picker required. Save a copy of the live open document at path and version to a new Markdown file in the notes folder. Never overwrites.",
  "message.search": "Desktop. Find settled user and assistant text in the visible primary chat, newest first. Optional literal query, sessionId, offset and limit (1–12).",
  "message.quote": "Desktop. Read a quote by sessionId and id from message.search in the visible primary chat. Optional offset and limit (1–4000). Does not send.",
  "message.earlier": "Desktop. Load one older page in the visible primary chat by sessionId. Returns availability, no message bodies.",
};

if (process.argv[1]?.endsWith("manage-doc.mjs") && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, name] = process.argv.slice(2);
  const text = fs.readFileSync(0);
  if (text.at(-1) !== 0 || !path.isAbsolute(root) || !fs.lstatSync(root).isDirectory() || !/^[^/\\:\0]+\.(md|markdown)$/i.test(name)) process.exit(1);
  try {
    fs.writeFileSync(path.join(root, name), text.subarray(0, -1), { flag: "wx", mode: 0o600 });
    process.stdout.write("ok");
  } catch (error) {
    process.exit(error.code === "EEXIST" ? 2 : 1);
  }
}
