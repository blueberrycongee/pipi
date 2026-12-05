// `session_read`'s byte-offset ring must answer exactly what the whole-file
// reader answers: the same page, the same older page, the same answer, the
// same summary and message count — across edits, silent edits, delegated
// user turns, huge tool results, CRLF, a missing final LF and appends.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { answerText, messageKey } from "./message-edits-core.mjs";
import {
  indexEntry,
  readIndexedAnswer,
  readSessionFileFull,
  readSessionFromIndex,
  scanSessionFile,
  scanSessionListFile,
} from "./session-index.mjs";

const HEADER = { type: "session", version: 3, id: "s_ring", timestamp: "2025-01-01T00:00:00.000Z", cwd: "/tmp/ring" };

const attachmentStub = async (message) => {
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  const found = [];
  for (const block of content) {
    if (block?.type === "image") found.push({ kind: "image", path: "/tmp/ring-image.png", name: "ring-image.png", bytes: 1 });
    else if (block?.type === "presented_media") found.push({ kind: "file", path: "/tmp/ring-doc.pdf", name: "ring-doc.pdf", bytes: 2 });
    else if (block?.type === "text" && typeof block.text === "string" && block.text.includes('<attachment path="')) {
      found.push({ kind: "image", path: "/tmp/ring-attached.png", name: "ring-attached.png", bytes: 3 });
    }
  }
  return found.filter((item, index) => found.findIndex((other) => other.path === item.path && other.kind === item.kind) === index);
};

const writeTranscript = (file, rows, { crlf = false, trailing = true } = {}) => {
  const newline = crlf ? "\r\n" : "\n";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join(newline)}${trailing ? newline : ""}`);
  return file;
};

const read = (file, options = {}) =>
  readSessionFileFull(file, { page: true, limit: 20, attachments: attachmentStub, ...options });

/** Asserts the ring and the whole-file reader agree on the page, answer, summary and count. */
const assertRingMatches = async (file, entry) => {
  const reference = await read(file);
  assert.ok(entry.readIndex, "the fixture is large enough to carry a ring");
  const indexed = await readSessionFromIndex(file, entry, { limit: 20, attachments: attachmentStub });
  assert.ok(indexed, "the newest page is always inside the ring");
  assert.deepEqual(indexed.messages, reference.messages, "newest page");

  // Page back through the ring at least twice; a fallback to the whole-file
  // reader is fine, but whatever it returns must equal the reference.
  let cursor = indexed.nextCursor;
  for (let page = 0; page < 2 && cursor !== undefined; page++) {
    const beforeOffset = -cursor - 1;
    const expected = await read(file, { beforeOffset });
    const got = await readSessionFromIndex(file, entry, { limit: 20, beforeOffset, attachments: attachmentStub });
    if (got) assert.deepEqual(got.messages, expected.messages, `page ${page + 2}`);
    cursor = got?.nextCursor;
  }

  const whole = await readSessionFileFull(file, { attachments: attachmentStub });
  const answer = await readIndexedAnswer(file, entry);
  if (answer.failed !== true) assert.equal(answer.answer, whole.answer, "last answer");
  assert.equal(entry.readIndex.summary, whole.summary, "summary");
  assert.equal(entry.readIndex.count, whole.count, "message count");
};

const tempFile = (name = "session.jsonl") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-session-read-"));
  return path.join(dir, name);
};

let at = 1_700_000_000_000;
const stamp = () => ++at;
const user = (content, timestamp = stamp()) => ({ type: "message", timestamp: new Date(timestamp).toISOString(), message: { role: "user", content, timestamp } });
const assistant = (content, timestamp = stamp(), extra = {}) => ({
  type: "message",
  timestamp: new Date(timestamp).toISOString(),
  message: { role: "assistant", content, stopReason: "stop", timestamp, ...extra },
});
const toolResult = (size, timestamp = stamp()) => ({
  type: "message",
  timestamp: new Date(timestamp).toISOString(),
  message: { role: "toolResult", content: [{ type: "text", text: "t".repeat(size) }], timestamp },
});

/** A transcript well past the 64 KB ring threshold with every display shape. */
const largeRows = ({ delegated = true, huge = true } = {}) => {
  at = 1_700_000_000_000;
  const rows = [HEADER];
  rows.push(user("opening prompt"));
  rows.push(assistant([{ type: "text", text: "first answer" }]));
  if (delegated) rows.push(user('<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\nA delegated turn\n</pipi-message>'));
  rows.push(assistant([{ type: "text", text: "answer after a delegated user" }]));
  if (huge) rows.push(toolResult(300_000));
  rows.push(user("a user with words"));
  rows.push(assistant([{ type: "image", data: "AAAA" }, { type: "text", text: "image answer" }]));
  rows.push(user([{ type: "image", data: "BBBB" }]));
  rows.push(assistant([{ type: "text", text: '<attachment path="/tmp/ring-attached.png" kind="image" mime="image/png" size="3"/>' }]));
  rows.push(user("a user with an attachment", stamp()));
  rows.push(assistant([{ type: "text", text: "final ordinary answer" }]));
  // Filler keeps the ring's view deep and the file large.
  for (let index = 0; index < 12; index++) {
    rows.push(user(`filler user ${index}`));
    rows.push(assistant([{ type: "text", text: `filler answer ${index} ${"y".repeat(2048)}` }]));
  }
  // The newest answer is silence-protocol noise: the answer must walk back to
  // the last real one.
  rows.push(assistant([{ type: "text", text: "<no-reply/>" }]));
  return rows;
};

const editFor = (rows, timestamp, content) => {
  const assistantRow = rows.find((row) => row.type === "message" && row.message?.role === "assistant" && row.message.timestamp === timestamp);
  assert.ok(assistantRow, "the edit target exists");
  const index = rows.indexOf(assistantRow);
  let userAt;
  for (let i = index - 1; i >= 0; i--) {
    if (rows[i].type === "message" && rows[i].message?.role === "user") {
      userAt = rows[i].message.timestamp;
      break;
    }
  }
  return {
    type: "message_edit",
    key: messageKey(assistantRow.message),
    original: answerText(assistantRow.message),
    originalAt: assistantRow.message.timestamp,
    content,
    at: assistantRow.message.timestamp + 1,
    turnAt: assistantRow.message.timestamp,
    userAt,
  };
};

test("the ring page, answer, summary and count equal the whole-file reader", async () => {
  const file = writeTranscript(tempFile("large.jsonl"), largeRows());
  const entry = await scanSessionFile(file, fs.statSync(file));
  await assertRingMatches(file, entry);
});

test("an edit is applied at read time, without rescanning a transcript", async () => {
  const rows = largeRows();
  const target = rows.at(-1).message.timestamp; // the newest answer
  const file = writeTranscript(tempFile("edited.jsonl"), rows);
  const entry = await scanSessionFile(file, fs.statSync(file));

  // The transcript is untouched: the edit sidecar alone changes the answer.
  fs.writeFileSync(`${file}.pipi-edits.jsonl`, `${JSON.stringify(editFor(rows, target, "an edited answer"))}\n`);
  const reference = await readSessionFileFull(file, { attachments: attachmentStub });
  const answer = await readIndexedAnswer(file, entry);
  assert.notEqual(answer.failed, true);
  assert.equal(answer.answer, "an edited answer");
  assert.equal(reference.answer, answer.answer);
  await assertRingMatches(file, entry);
});

test("a silently edited newest answer falls back to the previous one", async () => {
  const rows = largeRows();
  const silent = rows.at(-1).message.timestamp;
  assert.equal(rows.at(-1).message.content[0].text, "<no-reply/>");
  const file = writeTranscript(tempFile("silent.jsonl"), rows);
  fs.writeFileSync(`${file}.pipi-edits.jsonl`, `${JSON.stringify(editFor(rows, silent, "[edited]"))}\n`);
  const entry = await scanSessionFile(file, fs.statSync(file));
  const reference = await readSessionFileFull(file, {});
  const answer = await readIndexedAnswer(file, entry);
  assert.notEqual(answer.failed, true);
  assert.equal(answer.answer, reference.answer);
  assert.equal(answer.answer, rows.at(-2).message.content[0].text);
  await assertRingMatches(file, entry);
});

test("CRLF and a missing trailing LF keep every offset honest", async () => {
  const crlf = writeTranscript(tempFile("crlf.jsonl"), largeRows(), { crlf: true });
  await assertRingMatches(crlf, await scanSessionFile(crlf, fs.statSync(crlf)));

  const noFinalNewline = writeTranscript(tempFile("tail.jsonl"), largeRows(), { trailing: false });
  await assertRingMatches(noFinalNewline, await scanSessionFile(noFinalNewline, fs.statSync(noFinalNewline)));
});

test("a header-only transcript has no ring and an empty page", async () => {
  const file = writeTranscript(tempFile("empty.jsonl"), [HEADER]);
  const entry = await scanSessionFile(file, fs.statSync(file));
  assert.equal(entry.readIndex, undefined);
  assert.equal(await readSessionFromIndex(file, entry, { limit: 20 }), undefined);
  const reference = await read(file);
  assert.deepEqual(reference.messages, []);
  assert.equal(reference.count, 0);
});

test("an append keeps the ring exact and moves its scanned boundary", async () => {
  const file = writeTranscript(tempFile("append.jsonl"), largeRows());
  const index = { files: {}, dirty: false };
  const first = await indexEntry(index, file);
  assert.ok(first.readIndex);
  const before = first.readIndex.scannedSize;

  at += 10;
  fs.appendFileSync(
    file,
    `${[user("appended user"), assistant([{ type: "text", text: "appended answer" }])].map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  const stat = fs.statSync(file);
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 25));
  const merged = await indexEntry(index, file);
  const fresh = await scanSessionFile(file, fs.statSync(file));
  assert.ok(merged.readIndex.scannedSize > before);
  assert.equal(merged.readIndex.scannedSize, fs.statSync(file).size);
  assert.equal(merged.readIndex.count, fresh.readIndex.count);
  assert.equal(merged.readIndex.summary, fresh.readIndex.summary);
  await assertRingMatches(file, merged);
  const reference = await readSessionFileFull(file, {});
  const answer = await readIndexedAnswer(file, merged);
  assert.equal(answer.answer, "appended answer");
  assert.equal(reference.answer, answer.answer);
});

test("a truncated/rewritten transcript invalidates the old offsets", async () => {
  const file = writeTranscript(tempFile("truncate.jsonl"), largeRows());
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);

  at += 10;
  writeTranscript(file, [HEADER, user("rewritten prompt"), assistant([{ type: "text", text: "rewritten answer" }])]);
  const stat = fs.statSync(file);
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 25));
  const rescanned = await indexEntry(index, file);
  assert.equal(rescanned.messageCount, 2);
  assert.equal(rescanned.readIndex, undefined, "the rewritten file is below the ring threshold");
  const reference = await read(file);
  assert.equal(reference.messages.at(-1).text, "rewritten answer");
});

test("property: random transcripts keep ring page and answer exact", async () => {
  const random = (seed) => {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  for (let seed = 1; seed <= 8; seed++) {
    at = 1_700_000_000_000;
    const next = random(seed);
    const rows = [HEADER, toolResult(300_000)];
    const count = 24 + Math.floor(next() * 20);
    for (let index = 0; index < count; index++) {
      const kind = next();
      if (kind < 0.3) {
        const variant = next();
        const content =
          variant < 0.5
            ? `prompt ${seed}-${index} ${"p".repeat(Math.floor(next() * 600))}`
            : variant < 0.75
              ? [{ type: "text", text: `block one ${seed}-${index}` }, { type: "text", text: "block two" }]
              : `<pipi-message from="s_${seed}" title="Pip" agent="Pi" status="idle">\nDelegated ${index}\n</pipi-message>`;
        rows.push(user(content));
      } else if (kind < 0.85) {
        rows.push(toolResult(next() < 0.15 ? 90_000 : Math.floor(next() * 200)));
      } else if (kind < 0.92) {
        rows.push(assistant([{ type: "image", data: "AAAA" }, { type: "text", text: `image answer ${seed}-${index}` }]));
      } else {
        const size = next() < 0.12 ? 100_000 : Math.floor(next() * 3_000);
        const text = next() < 0.1 ? "<no-reply/>" : `random answer ${seed}-${index} ${"r".repeat(size)}`;
        rows.push(assistant([{ type: "text", text }]));
      }
    }
    const file = writeTranscript(tempFile(`random-${seed}.jsonl`), rows, {
      crlf: next() < 0.25,
      trailing: next() > 0.25,
    });
    const entry = await scanSessionFile(file, fs.statSync(file));
    assert.ok(entry.readIndex, `seed ${seed} carries a ring`);

    // Add one ordinary edit and one silent edit when the shape allows it.
    const assistantRows = rows.filter((row) => row.type === "message" && row.message?.role === "assistant" && typeof row.message.content?.[0]?.text === "string");
    const editable = assistantRows.find((row) => row.message.content[0].text.startsWith("random answer"));
    const silent = assistantRows.find((row) => row.message.content[0].text === "<no-reply/>");
    const edits = [];
    if (editable) edits.push(editFor(rows, editable.message.timestamp, "property edited answer"));
    if (silent) edits.push(editFor(rows, silent.message.timestamp, "[edited]"));
    if (edits.length) fs.writeFileSync(`${file}.pipi-edits.jsonl`, `${edits.map((edit) => JSON.stringify(edit)).join("\n")}\n`);

    const fresh = await scanSessionFile(file, fs.statSync(file));
    await assertRingMatches(file, fresh);
  }
});

test("a header beyond the old 64 KB head window still scans and reads exactly", async () => {
  const header = { ...HEADER, padding: "h".repeat(80 * 1024) };
  const rows = [header, ...largeRows().slice(1)];
  const file = writeTranscript(tempFile("huge-header.jsonl"), rows);
  const entry = await scanSessionFile(file, fs.statSync(file));
  assert.ok(entry.readIndex, "the ring offsets are independent of the header size");
  await assertRingMatches(file, entry);

  const light = await scanSessionListFile(file, fs.statSync(file));
  assert.equal(light.kind, "pi");
  assert.equal(light.name, entry.name);
  assert.equal(light.firstMessage, entry.firstMessage);
  assert.equal(light.messageCount, entry.messageCount);
  assert.equal(light.modified, entry.modified);
});
