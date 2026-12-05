// `read_file_tail` after W2.3: the daemon reads a tail window through a
// `FileHandle` (`open`/`read`/`close`) instead of `openSync`/`readSync`, so a
// 256 KB–4 MB page never holds the event loop while other sessions stream. The
// arithmetic is the part that must not move: `headLine`, `headEndBytes`,
// `tailOffsetBytes` and `lineStartBytes` decide where the client pages next, so
// this file holds the async read to the synchronous contract byte for byte, over
// the shapes a transcript really has — empty, header-only, no trailing newline,
// CRLF, a window that lands exactly on a line boundary, a window that cuts a CJK
// character, U+2028/U+2029 inside a line, and a 4 MB toolResult-heavy file.
//
//   node --test sidecar/tail-async.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectDaemon } from "./daemon-client.mjs";

async function waitFor(pred, timeoutMs = 10_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const removeTree = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {}
};

async function openDaemon(homeDir, envOverrides) {
  const saved = {};
  for (const [key, value] of Object.entries(envOverrides ?? {})) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  let client;
  try {
    client = await connectDaemon({ home: homeDir });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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
    const id = `tail_${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  return { client, call };
}

/**
 * The contract, as the synchronous read wrote it: where the file's first line
 * ends, which byte the window starts at, and where the window's first whole
 * line starts. A page that disagrees by one byte shows a message twice.
 */
function referenceTail(file, maxBytes, endOffsetBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    const headCap = Math.min(stat.size, 64 * 1024);
    const headBuf = Buffer.allocUnsafe(headCap);
    const headBytes = fs.readSync(fd, headBuf, 0, headCap, 0);
    const headRaw = headBuf.toString("utf8", 0, headBytes);
    const headNl = headRaw.indexOf("\n");
    if (headNl < 0) {
      return { headLine: headRaw, tailText: "", tailOffsetBytes: stat.size, totalBytes: stat.size, headEndBytes: stat.size, lineStartBytes: stat.size };
    }
    const headLine = headRaw.slice(0, headNl);
    const headEnd = Buffer.byteLength(`${headLine}\n`, "utf8");
    const endOffset = Number.isFinite(endOffsetBytes) ? Math.max(0, Math.min(endOffsetBytes, stat.size)) : stat.size;
    const tailBytes = Math.min(maxBytes, Math.max(0, endOffset - headEnd));
    const tailOffsetBytes = endOffset - tailBytes;
    const tailBuf = Buffer.allocUnsafe(tailBytes);
    const read = tailBytes ? fs.readSync(fd, tailBuf, 0, tailBytes, tailOffsetBytes) : 0;
    let startsAtLine = tailOffsetBytes === 0 || tailOffsetBytes === headEnd;
    if (!startsAtLine && tailOffsetBytes > 0) {
      const probe = Buffer.allocUnsafe(1);
      const seen = fs.readSync(fd, probe, 0, 1, tailOffsetBytes - 1);
      startsAtLine = seen === 1 && probe[0] === 0x0a;
    }
    const firstNl = read > 0 ? tailBuf.subarray(0, read).indexOf(0x0a) : -1;
    const lineStartBytes = startsAtLine ? tailOffsetBytes : firstNl >= 0 ? tailOffsetBytes + firstNl + 1 : endOffset;
    return {
      headLine,
      tailText: tailBuf.toString("utf8", 0, read),
      tailOffsetBytes,
      totalBytes: stat.size,
      endOffsetBytes: endOffset,
      headEndBytes: headEnd,
      lineStartBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

const readFields = ["headLine", "tailText", "tailOffsetBytes", "totalBytes", "endOffsetBytes", "headEndBytes", "lineStartBytes"];
const pick = (read) => Object.fromEntries(readFields.filter((field) => read[field] !== undefined).map((field) => [field, read[field]]));

test("the async tail read matches the synchronous contract on every window shape", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-tail-async-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const { client, call } = await openDaemon(homeDir);
  t.after(async () => {
    client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
    await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5000, "the daemon to stop").catch(() => undefined);
    removeTree(tmp);
  });

  const header = JSON.stringify({ type: "session", version: 3, id: "tail", cwd: workDir, timestamp: "2026-01-01T00:00:00.000Z" });
  const long = "工具输出".repeat(400);
  const cases = {
    headerOnly: `${header}\n`,
    noHeader: `${JSON.stringify({ type: "message", message: { role: "user", content: "no session header" } })}\n`,
    noTrailingNewline: `${header}\n${JSON.stringify({ type: "message", message: { role: "user", content: "last line has no LF" } })}`,
    crlf: `${header}\r\n${JSON.stringify({ type: "message", message: { role: "user", content: "windows line" } })}\r\n`,
    separators: `${header}\n${JSON.stringify({ type: "message", message: { role: "user", content: "a\u2028b\u2029c" } })}\n`,
    cutCjk: `${header}\n${JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: long }] } })}\n`,
    tiny: `${header}\n${Array.from({ length: 6 }, (_, i) => JSON.stringify({ type: "message", message: { role: "user", content: `m${i}` } })).join("\n")}\n`,
    empty: "",
  };
  const files = {};
  for (const [name, raw] of Object.entries(cases)) {
    const file = path.join(workDir, `${name}.jsonl`);
    fs.writeFileSync(file, raw);
    files[name] = file;
  }
  // A 4 MB transcript: the read that must not hold the event loop.
  const bigLines = [header];
  const payload = "x".repeat(8_000);
  while (Buffer.byteLength(bigLines.join("\n"), "utf8") < 4 * 1024 * 1024) {
    bigLines.push(JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: payload }] } }));
  }
  const bigFile = path.join(workDir, "big.jsonl");
  fs.writeFileSync(bigFile, `${bigLines.join("\n")}\n`);
  files.big = bigFile;
  assert.ok(fs.statSync(bigFile).size > 4 * 1024 * 1024 - 16_000, "the big fixture is ~4 MB");

  for (const [name, file] of Object.entries(files)) {
    const raw = fs.readFileSync(file);
    const size = raw.length;
    const ends = new Set([undefined, 0, 1, size, Math.floor(size / 2), Math.max(0, size - 1)]);
    // Line boundaries of the file's own first lines: a window that ends exactly
    // on one must start there too, without a partial line above it.
    for (const line of raw.toString("utf8").split("\n").slice(0, 4)) ends.add(Buffer.byteLength(`${line}\n`, "utf8"));
    for (const maxBytes of [4096, 256 * 1024]) {
      for (const endOffsetBytes of ends) {
        const sent = await call("read_file_tail", { path: file, maxBytes, ...(endOffsetBytes !== undefined ? { endOffsetBytes } : {}) });
        const expected = referenceTail(file, maxBytes, endOffsetBytes);
        assert.deepEqual(pick(sent), expected, `${name}: ${maxBytes}B window ending at ${endOffsetBytes}`);
        // A window may cut a multi-byte character at its edge; the decoder turns
        // those trailing bytes into one replacement character each.
        assert.ok(
          Buffer.byteLength(sent.tailText, "utf8") <= maxBytes + 8,
          `${name}: the window respects maxBytes (${Buffer.byteLength(sent.tailText, "utf8")} > ${maxBytes})`,
        );
        assert.ok(sent.lineStartBytes >= sent.tailOffsetBytes, `${name}: the first whole line never starts above the window`);
        if (sent.endOffsetBytes !== undefined) {
          assert.ok(sent.lineStartBytes <= sent.endOffsetBytes, `${name}: the first whole line never starts past the window's end`);
        }
      }
    }
  }

  // The 4 MB read, and a read of every file at once: the daemon answers all of
  // them, and stays answerable while they are in flight.
  const reads = [];
  for (let at = 0; at < 8; at++) reads.push(call("read_file_tail", { path: bigFile, maxBytes: 256 * 1024 }));
  for (const file of Object.values(files)) reads.push(call("read_file_tail", { path: file, maxBytes: 4096 }));
  const answered = await Promise.all(reads);
  const big = answered[0];
  assert.equal(big.totalBytes, fs.statSync(bigFile).size, "the big read reports the whole file");
  assert.deepEqual(pick(big), referenceTail(bigFile, 256 * 1024), "the big page is byte-exact");
  assert.ok(big.tailText.length > 200_000, "the big page really holds 256 KB");
  const live = await call("list");
  assert.ok(Array.isArray(live.sessions), "the daemon still answers control ops after the concurrent reads");

  // A path the read cannot open is an error, not a hang — and the handle is gone.
  const missing = await call("read_file_tail", { path: path.join(workDir, "absent.jsonl"), maxBytes: 4096 }).then(
    () => undefined,
    (error) => error.message,
  );
  assert.match(missing ?? "", /ENOENT|no such file/i, "a missing file answers an error");
  const notSession = await call("read_file_tail", { path: path.join(workDir, "notes.txt"), maxBytes: 4096 }).then(
    () => undefined,
    (error) => error.message,
  );
  assert.match(notSession ?? "", /not a session file/, "the read is still scoped to transcripts");
});

/** A hand-built transcript of ASCII JSONL lines, `count` of them, `payload` bytes each. */
function buildTranscript(count, payload) {
  const header = JSON.stringify({ type: "session", version: 3, id: "tail-read", cwd: "/tmp", timestamp: "2026-01-01T00:00:00.000Z" });
  const lines = [header];
  for (let at = 0; at < count; at++) {
    lines.push(JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: `line ${at} ${"a".repeat(payload)}` }] } }));
  }
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

test("a short read is looped to the requested window, never truncated (P1-6)", async (t) => {
  // A 4 MB page is a few `pread`s on a local disk and many on a network/FUSE
  // mount, where one call may answer with less than it was asked for. The read
  // must keep going until the window is full: the page's byte offsets come from
  // what was really read, so a short answer that stopped the loop would page
  // backward over a hole the client can never see.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-tail-short-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  // Every `pread` answers at most 4 KB — a short read on every call.
  const { client, call } = await openDaemon(homeDir, { PIPI_TEST_TAIL_READ_CHUNK: "4096" });
  t.after(async () => {
    client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
    await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5000, "the daemon to stop").catch(() => undefined);
    removeTree(tmp);
  });

  const bytes = buildTranscript(400, 8_000);
  const file = path.join(workDir, "short-reads.jsonl");
  fs.writeFileSync(file, bytes);
  assert.ok(bytes.length > 3 * 1024 * 1024, "the fixture is a multi-megabyte page");

  for (const maxBytes of [4096, 64 * 1024, 4 * 1024 * 1024]) {
    const sent = await call("read_file_tail", { path: file, maxBytes });
    const expected = referenceTail(file, maxBytes);
    assert.deepEqual(pick(sent), expected, `a ${maxBytes}B window assembled from 4 KB reads is byte-exact`);
  }
  // The 4 MB window really is 4 MB: a single short read would have answered 4 KB.
  const whole = await call("read_file_tail", { path: file, maxBytes: 4 * 1024 * 1024 });
  assert.ok(Buffer.byteLength(whole.tailText, "utf8") > 3 * 1024 * 1024, `the window held ${Buffer.byteLength(whole.tailText, "utf8")} bytes`);
  assert.equal(whole.tailOffsetBytes + Buffer.byteLength(whole.tailText, "utf8"), whole.endOffsetBytes, "the window's end is what it read");
});

test("a file truncated between stat and read reports the bytes it really read (P1-6)", async (t) => {
  // An editor rewriting a transcript mid-read leaves the daemon holding a stat
  // of a file that is now shorter. The page must end where the file really ends:
  // reporting the pre-read size would page past a hole that holds nothing.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-tail-truncate-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const marker = path.join(tmp, "tail-hold.marker");
  // The daemon holds the stat→read window open for 1.5 s, and says when it got there.
  const { client, call } = await openDaemon(homeDir, { PIPI_TEST_TAIL_HOLD_MS: "1500", PIPI_TEST_TAIL_HOLD_MARKER: marker });
  t.after(async () => {
    client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
    await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5000, "the daemon to stop").catch(() => undefined);
    removeTree(tmp);
  });

  const bytes = buildTranscript(300, 4_000);
  const file = path.join(workDir, "rewritten.jsonl");
  fs.writeFileSync(file, bytes);
  const opened = bytes.length;
  const window = 256 * 1024;

  const request = call("read_file_tail", { path: file, maxBytes: window });
  await waitFor(() => fs.existsSync(marker), 5000, "the daemon to reach its stat");
  const shorter = opened - 64 * 1024;
  fs.truncateSync(file, shorter);
  const sent = await request;

  assert.equal(sent.totalBytes, opened, "the stat is what the daemon opened");
  assert.equal(sent.tailOffsetBytes, opened - window, "the window starts where the stat put it");
  assert.equal(sent.endOffsetBytes, shorter, "the window ends where the file really ends, not at the stale size");
  assert.equal(Buffer.byteLength(sent.tailText, "utf8"), shorter - sent.tailOffsetBytes, "every readable byte of the shortened window is returned");
  assert.equal(sent.tailText, bytes.subarray(sent.tailOffsetBytes, shorter).toString("utf8"), "the returned text is exactly the shortened page");
  assert.ok(sent.lineStartBytes >= sent.tailOffsetBytes && sent.lineStartBytes <= sent.endOffsetBytes, "the first whole line sits inside the window");

  // The daemon is still healthy: the next read sees the file as it is now.
  const after = await call("read_file_tail", { path: file, maxBytes: window });
  assert.equal(after.totalBytes, shorter);
  assert.equal(after.endOffsetBytes, shorter);
});
