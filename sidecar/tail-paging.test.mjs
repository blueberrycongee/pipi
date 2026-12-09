import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import { connectDaemon } from "./daemon-client.mjs";
import { parseSessionTailSnapshot, tailReadHeadEnd } from "../pi/session-file.ts";

// Paging a long conversation's file backward is the client's own arithmetic
// (`store/app.ts` → `hydrateEarlierRows`) driven by the daemon's fixed-position
// reads (`read_file_tail`). Every page must end exactly where the previous one
// began: a byte off, and a message is shown twice or skipped, and the file's
// first message must survive a whole run of pages.

/** The daemon's read plus the client's parse, as the app pages by (`hydrateEarlierRows`). */
async function openDaemon(homeDir) {
  const client = await connectDaemon({ home: homeDir });
  let seq = 0;
  const pending = new Map();
  client.onLine((msg) => {
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  const call = (type, args = {}) => {
    const id = `paging_${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  return { client, call };
}

const textOf = (message) => {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block?.type === "text" ? String(block.text ?? "") : String(block?.type ?? ""))).join("|");
};
const keyOf = (message) => `${message.role}\u0000${message.timestamp}\u0000${textOf(message)}`;

/** A conversation long enough to need several 4KB pages, with CJK text the windows cut through. */
function longSession(workDir, turns = 18) {
  const head = { type: "session", version: 3, id: "paging", timestamp: "2026-01-01T00:00:00.000Z", cwd: workDir };
  const lines = [JSON.stringify(head)];
  const messages = [];
  /** Where each message line starts in the file, in bytes. */
  const at = [];
  for (let turn = 0; turn < turns; turn++) {
    const user = { role: "user", content: [{ type: "text", text: `第 ${turn} 轮：请检查 views/Chat.tsx 的分页窗口与字节偏移，确认每一页衔接处都不丢消息 line-${turn}` }], timestamp: 1_000 + turn * 10 };
    const call = { role: "assistant", content: [{ type: "toolCall", id: `call-${turn}`, name: "read", arguments: { path: `src/feature-${turn}.ts` } }], stopReason: "toolUse", timestamp: 1_001 + turn * 10 };
    const result = { role: "toolResult", toolCallId: `call-${turn}`, toolName: "read", content: [{ type: "text", text: `export const 值${turn} = ${turn};\n`.repeat(6) }], isError: false, timestamp: 1_002 + turn * 10 };
    const answer = { role: "assistant", content: [{ type: "text", text: `第 ${turn} 轮已经检查完毕：「${"分页窗口以整轮为单位".repeat(4)}」 answer-${turn}` }], stopReason: "stop", timestamp: 1_003 + turn * 10 };
    for (const [part, message] of [user, call, result, answer].entries()) {
      const line = JSON.stringify({ type: "message", id: `m${turn}-${part}`, parentId: turn === 0 && part === 0 ? null : turn === 0 ? `m0-${part - 1}` : part === 0 ? `m${turn - 1}-3` : `m${turn}-${part - 1}`, message });
      at.push({ offset: Buffer.byteLength(`${lines.join("\n")}\n`, "utf8"), message });
      lines.push(line);
      messages.push(message);
    }
  }
  return { raw: `${lines.join("\n")}\n`, messages, at };
}

/** One page of the client's paging: a read ending at `endOffsetBytes` (or the file's end), parsed into whole turns. */
async function readPage(call, file, endOffsetBytes, { maxBytes = 4096, minTurns = 4 } = {}) {
  const read = await call("read_file_tail", { path: file, maxBytes, ...(endOffsetBytes !== undefined ? { endOffsetBytes } : {}) });
  return { read, snap: parseSessionTailSnapshot(read, { minTurns, keepBackgroundTools: true }) };
}

test("paging a long session file backward from its tail loses nothing, repeats nothing, and reaches line 1", async (t) => {
  const tmp = tempDir("pipi-tail-paging-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, "long.jsonl");
  const { raw, messages } = longSession(workDir);
  fs.writeFileSync(file, raw);
  assert.ok(raw.length > 4096 * 3, "the fixture needs more than three 4KB pages");

  const { client, call } = await openDaemon(homeDir);
  t.after(() => {
    client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });

  // The tail page, as a switch reads it, then each older page ending exactly
  // where the one before begins (`headOffsetBytes`).
  const first = await readPage(call, file);
  assert.ok(first.read.headEndBytes > 0, "the read says where the file's first message line starts");
  assert.ok(first.read.lineStartBytes >= first.read.tailOffsetBytes);
  assert.ok(first.snap?.messages.length, "the tail page shows whole turns");
  assert.equal(first.snap.truncatedHead, true, "a 4KB window of a 20KB file leaves history above it");

  let shown = first.snap.messages.slice();
  let offset = first.snap.headOffsetBytes;
  let pages = 1;
  const offsets = [offset];
  while (offset > 0) {
    assert.ok(pages < 40, "paging terminates");
    const { read, snap } = await readPage(call, file, offset);
    assert.ok(read.tailOffsetBytes < offset, "each page ends above the previous one");
    assert.ok(snap?.messages.length, `page ${pages + 1} shows whole turns (${JSON.stringify(read).slice(0, 200)})`);
    // The page ends where the previous one began: its newest message is the one
    // right above the previous page's oldest, never that same message again.
    const newer = shown[0];
    const pageNewest = snap.messages[snap.messages.length - 1];
    assert.notEqual(keyOf(pageNewest), keyOf(newer), "a page never repeats the message below it");
    shown = snap.messages.concat(shown);
    offset = snap.headOffsetBytes;
    offsets.push(offset);
    pages++;
    if (snap.truncatedHead !== true) {
      assert.equal(offset, 0, "the file's first message line is in hand: the head is the file's start");
      // Once the head is reached there is nothing left to read.
      const again = await readPage(call, file, 0);
      assert.ok(again.read.tailOffsetBytes <= tailReadHeadEnd(again.read));
      break;
    }
    assert.ok(offset > 0, "a truncated head always names where to keep reading");
  }

  assert.ok(pages >= 3, `the file pages in at least three reads (got ${pages})`);
  assert.equal(offset, 0);
  assert.deepEqual(offsets, [...offsets].sort((a, b) => b - a), "page offsets only move toward the file's start");
  assert.equal(shown.length, messages.length, "every message of the file is in the pages");
  assert.equal(new Set(shown.map(keyOf)).size, shown.length, "no message is shown twice");
  assert.deepEqual(shown.map(keyOf), messages.map(keyOf), "the pages are the file's conversation, in order");
  assert.equal(shown[0].role, "user", "the file's first message — Line 1 — is whole and first");
  assert.match(textOf(shown[0]), /第 0 轮/, "the first prompt itself, not a fragment of it");
});

test("a page beginning exactly on a line start keeps that line", async (t) => {
  const tmp = tempDir("pipi-tail-paging-exact-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, "mid.jsonl");
  const { raw, messages, at } = longSession(workDir, 30);
  fs.writeFileSync(file, raw);
  const size = Buffer.byteLength(raw, "utf8");

  const { client, call } = await openDaemon(homeDir);
  t.after(() => {
    client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });

  // The whole file in one window: the file's first message is a line of its
  // own, not the fragment a stepped window cut, and must be in the snapshot.
  const whole = await readPage(call, file, undefined, { maxBytes: 1 << 20, minTurns: 1000 });
  assert.equal(whole.read.tailOffsetBytes, whole.read.headEndBytes, "the window starts at the first message line");
  assert.equal(whole.snap.headOffsetBytes, 0);
  assert.equal(whole.snap.truncatedHead, false);
  assert.deepEqual(whole.snap.messages.map(keyOf), messages.map(keyOf), "every message, the file's first one included");

  // A window whose 4KB lands it exactly on a turn's own first line — the case a
  // "the window began mid-line" rule would get wrong, dropping a whole prompt.
  const prompts = at.filter((entry) => entry.message.role === "user" && entry.offset + 4096 <= size);
  assert.ok(prompts.length > 2, "the fixture has turn lines a window can begin on");
  const pick = prompts[Math.floor(prompts.length / 2)];
  const read = await call("read_file_tail", { path: file, maxBytes: 4096, endOffsetBytes: pick.offset + 4096 });
  assert.equal(read.tailOffsetBytes, pick.offset);
  assert.equal(read.lineStartBytes, pick.offset, "the window starts on a line start, not mid-line");
  const page = parseSessionTailSnapshot(read, { minTurns: 100 });
  assert.ok(page?.messages.length);
  assert.equal(keyOf(page.messages[0]), keyOf(pick.message), "the line the window begins on is kept whole");
  const firstKept = messages.findIndex((message) => keyOf(message) === keyOf(pick.message));
  assert.deepEqual(
    page.messages.map(keyOf),
    messages.slice(firstKept, firstKept + page.messages.length).map(keyOf),
    "the page is whole, in order, with nothing above its first line",
  );
  assert.equal(page.truncatedHead, true, "history above the page is still there to load");
  assert.equal(page.headOffsetBytes, pick.offset, "the next page ends exactly where this one begins");

  // Paging on up from there joins to the file's start: no gap, no repeat.
  let shown = page.messages.slice();
  let offset = page.headOffsetBytes;
  let pages = 1;
  while (offset > 0) {
    assert.ok(pages < 40, "paging terminates");
    const older = await readPage(call, file, offset);
    assert.ok(older.snap?.messages.length, `page ${pages + 1} shows whole turns`);
    shown = older.snap.messages.concat(shown);
    offset = older.snap.headOffsetBytes;
    pages++;
    if (older.snap.truncatedHead !== true) {
      assert.equal(offset, 0);
      break;
    }
  }
  assert.ok(pages >= 3, `several pages (got ${pages})`);
  assert.deepEqual(shown.map(keyOf), messages.slice(0, shown.length).map(keyOf), "pages join without a gap or a repeat, back to Line 1");
  assert.equal(keyOf(shown[0]), keyOf(messages[0]), "the file's very first message is the last page's first one");
});

test("paging past consecutive multi-megabyte images uses original UTF-8 offsets and cache-backed media", async (t) => {
  const tmp = tempDir("pipi-tail-giant-");
  const homeDir = path.join(tmp, "home");
  const file = path.join(tmp, "media.pipi-agent.jsonl");
  const header = JSON.stringify({ type: "pipi_external_session", version: 2, driver: "acp", id: "media", cwd: tmp });
  const image = Buffer.alloc(4 * 1024 * 1024, 0xfe);
  const base64 = image.toString("base64");
  const disk = [header];
  const starts = new Map();
  const originalLengths = new Map();
  let bytes = Buffer.byteLength(header) + 1;
  const add = (role, content) => {
    const timestamp = disk.length;
    const raw = JSON.stringify({ type: "message", message: { role, timestamp, content } });
    starts.set(timestamp, bytes);
    originalLengths.set(timestamp, Buffer.byteLength(raw));
    bytes += Buffer.byteLength(raw) + 1;
    disk.push(raw);
  };
  for (let turn = 0; turn < 18; turn++) {
    add("user", `第 ${turn} 轮`);
    if (turn === 3 || turn === 4) {
      add("assistant", [{ type: "image", mimeType: "image/png", data: base64 }]);
    } else {
      add("assistant", [{ type: "text", text: `答 ${turn}` }]);
    }
  }
  fs.writeFileSync(file, disk.join("\n") + "\n");
  const { client, call } = await openDaemon(homeDir);
  t.after(() => {
    client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });

  let head;
  const shown = [];
  do {
    const { read, snap } = await readPage(call, file, head, { maxBytes: 256 * 1024, minTurns: 4 });
    assert.equal(read.endOffsetBytes, head ?? bytes, "projecting media never reads past the page cut");
    assert.equal(read.mtimeMs, fs.statSync(file).mtimeMs);
    assert.ok(Buffer.byteLength(read.tailText) < 256 * 1024, "inline media does not cross the client boundary");
    if (read.lineBytes) {
      const rows = read.tailText.trimEnd().split("\n").map((row) => JSON.parse(row).message);
      assert.deepEqual(read.lineBytes, rows.map((m) => originalLengths.get(m.timestamp)));
      for (const row of rows) {
        const media = row.content?.[0];
        if (media?.type !== "image") continue;
        assert.equal(media.data, undefined);
        assert.deepEqual(fs.readFileSync(media.cachePath), image);
      }
    }
    assert.ok(snap?.messages.length);
    if (snap.truncatedHead) assert.equal(snap.headOffsetBytes, starts.get(snap.messages[0].timestamp));
    shown.unshift(...snap.messages.map((m) => m.timestamp));
    assert.ok(snap.headOffsetBytes < (head ?? bytes));
    head = snap.headOffsetBytes;
  } while (head);
  assert.deepEqual(shown, [...starts.keys()]);
});

test("a sub-4MB final media line is externalized whole and a bounded 12-turn tail matches the canonical turn window", async (t) => {
  const tmp = tempDir("pipi-tail-sub4mb-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, "media-tail.pipi-agent.jsonl");
  const head = { type: "session", version: 1, id: "media-tail", timestamp: "2026-01-01T00:00:00.000Z", cwd: workDir };
  const entries = [JSON.stringify(head)];
  const messages = [];
  for (let turn = 0; turn < 13; turn++) {
    const user = { role: "user", content: [{ type: "text", text: `turn ${turn} question ${"context ".repeat(40)}` }], timestamp: turn * 10 + 1, turnStart: true };
    const assistant = { role: "assistant", content: [{ type: "text", text: `turn ${turn} answer ${"detail ".repeat(80)}` }], stopReason: "stop", timestamp: turn * 10 + 2 };
    messages.push(user, assistant);
    entries.push(JSON.stringify({ type: "message", id: `u${turn}`, parentId: turn ? `a${turn - 1}` : null, message: user }));
    entries.push(JSON.stringify({ type: "message", id: `a${turn}`, parentId: `u${turn}`, message: assistant }));
  }
  const png = Buffer.alloc(Math.floor(3.59 * 1024 * 1024 / 4) * 3, 0x61).toString("base64");
  const screenshot = { role: "user", content: [{ type: "text", text: "final screenshot" }, { type: "image", data: png, mimeType: "image/png" }], timestamp: 10_000, turnStart: true };
  messages.push(screenshot);
  const finalLine = JSON.stringify({ type: "message", id: "shot", parentId: "a12", message: screenshot });
  entries.push(finalLine);
  const rawLines = entries.map((line) => `${line}\n`);
  fs.writeFileSync(file, rawLines.join(""));
  assert.ok(Buffer.byteLength(finalLine) > 256 * 1024 && Buffer.byteLength(finalLine) < 4 * 1024 * 1024, "the fixture is the live sub-4MB shape");

  const { client, call } = await openDaemon(homeDir);
  t.after(() => {
    client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });

  const read = await call("read_file_tail", { path: file, maxBytes: 256 * 1024, minTurns: 12 });
  assert.ok(read.tailText.length > 0, "the tail is never empty merely because its final media line exceeds the byte window");
  assert.ok(!read.tailText.includes(png.slice(0, 4096)), "inline image bytes are externalized");
  assert.ok(Array.isArray(read.lineBytes), "projected lines carry their original byte lengths");
  const finalIndex = read.lineBytes.length - 1;
  assert.equal(read.lineBytes[finalIndex], Buffer.byteLength(finalLine), "the projected media line keeps its exact original lineBytes");
  assert.ok(Buffer.byteLength(read.tailText) < 1024 * 1024, "the IPC payload stays bounded");

  const snap = parseSessionTailSnapshot(read, { minTurns: 12, keepBackgroundTools: true });
  assert.ok(snap?.messages.length, "the bounded disk tail parses");
  const canonical = messages.slice(4, 26).concat([screenshot]);
  const keyLoose = (message) => `${message.role}:${message.timestamp}:${String(message.content?.[0]?.text ?? "")}`;
  assert.deepEqual(snap.messages.map(keyLoose), canonical.map(keyLoose), "the bounded disk tail is the get_messages(tailTurns:12) turn window");
});

test("bounded multi-turn tail reads cap projected IPC bytes instead of expanding without limit", async (t) => {
  const tmp = tempDir("pipi-tail-cap-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, "large.jsonl");
  const head = { type: "session", version: 3, id: "large", timestamp: 1, cwd: workDir };
  const lines = [JSON.stringify(head)];
  const filler = "x".repeat(880 * 1024);
  for (let turn = 0; turn < 15; turn++) {
    lines.push(JSON.stringify({ type: "message", id: `u${turn}`, parentId: turn ? `a${turn - 1}` : null, message: { role: "user", content: [{ type: "text", text: `turn ${turn}` }], timestamp: turn * 10 } }));
    lines.push(JSON.stringify({ type: "message", id: `a${turn}`, parentId: `u${turn}`, message: { role: "assistant", content: [{ type: "text", text: filler }], stopReason: "stop", timestamp: turn * 10 + 1 } }));
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  assert.ok(fs.statSync(file).size > 10 * 1024 * 1024, "the fixture exceeds ten megabytes");

  const { client, call } = await openDaemon(homeDir);
  t.after(() => {
    client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  const read = await call("read_file_tail", { path: file, maxBytes: 256 * 1024, minTurns: 12 });
  assert.ok(Buffer.byteLength(read.tailText, "utf8") <= 4 * 1024 * 1024, `projected IPC payload stayed bounded (${Buffer.byteLength(read.tailText, "utf8")})`);
  assert.ok(read.tailText.length > 0);
});

test("a malformed historical JSONL line does not crash a bounded multi-turn tail read", async (t) => {
  const tmp = tempDir("pipi-tail-corrupt-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, "corrupt.jsonl");
  const head = { type: "session", version: 3, id: "corrupt", timestamp: 1, cwd: workDir };
  const lines = [JSON.stringify(head)];
  for (let turn = 0; turn < 20; turn++) {
    lines.push(JSON.stringify({ type: "message", id: `u${turn}`, parentId: turn ? `a${turn - 1}` : null, message: { role: "user", content: [{ type: "text", text: `turn ${turn} ${"padding".repeat(2600)}` }], timestamp: turn * 10 } }));
    lines.push(JSON.stringify({ type: "message", id: `a${turn}`, parentId: `u${turn}`, message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: turn * 10 + 1 } }));
    if (turn === 12) lines.push('{"type":"message","id":"torn","parentId":"a12","message":');
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  assert.ok(fs.statSync(file).size > 256 * 1024, "the malformed line lies in a file larger than one switch read");

  const { client, call } = await openDaemon(homeDir);
  t.after(() => {
    client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  const read = await call("read_file_tail", { path: file, maxBytes: 256 * 1024, minTurns: 12 });
  assert.ok(read.tailText.includes("turn 19"), "the newest valid history still came back");
});
