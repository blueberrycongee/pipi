// The shared session-file scanner's title reading: pipi's fixed protocol
// shells never become a session's name, however old or clipped the file is.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import { USAGE_FOLD, compareEntries, indexEntries, indexPath, indexDeltaPath, indexEntry, loadIndex, readSessionFileFull, saveIndex, scanSessionFile, scanSessionListFile, titleWords } from "./session-index.mjs";

const writePiSession = (firstText) => {
  const dir = tempDir("pipi-session-index-");
  const file = path.join(dir, "session.jsonl");
  const rows = [
    { type: "session", id: "s_test", timestamp: "2025-01-01T00:00:00.000Z" },
    {
      type: "message",
      timestamp: "2025-01-01T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: firstText }], timestamp: 1 },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return file;
};

const scanPi = async (firstText) => {
  const file = writePiSession(firstText);
  const entry = await scanSessionFile(file, fs.statSync(file));
  assert.ok(entry);
  return entry;
};

test("titleWords unwraps a pipi-message envelope and keeps the delegated task", () => {
  const envelope = '<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\n调查侧边栏标题\n</pipi-message>';
  assert.equal(titleWords(envelope), "调查侧边栏标题");
});

test("a pipi session starting with a delegated envelope indexes the inner task", async () => {
  const entry = await scanPi('<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\nFix the sidebar title\n</pipi-message>');
  assert.equal(entry.firstMessage, "Fix the sidebar title");
  assert.ok(!entry.firstMessage.includes("<pipi-message"));
});

test("persona, handoff, and editor context prefixes are stripped before the title", async () => {
  const text = [
    '<pipi-persona name="Pip">persona instructions</pipi-persona>',
    '<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">',
    '<conversation_handoff from="pi">notes</conversation_handoff>',
    'User message:',
    'Readable task title',
    '<doc_editor_context path="/tmp/a.md">edit instructions</doc_editor_context>',
    '</pipi-message>',
  ].join("\n");
  const entry = await scanPi(text);
  assert.equal(entry.firstMessage, "Readable task title");
});

test("an envelope already clipped before its closing tag still loses the protocol head", async () => {
  const clipped = '<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\nReadable words survived before the clip…';
  assert.equal(titleWords(clipped), "Readable words survived before the clip…");
  const entry = await scanPi(clipped);
  assert.equal(entry.firstMessage, "Readable words survived before the clip…");
});

test("an external header's clipped firstMessage is cleaned before it is clipped again", async () => {
  const dir = tempDir("pipi-session-index-");
  const file = path.join(dir, "external.pipi-agent.jsonl");
  const header = {
    type: "pipi_external_session",
    version: 2,
    id: "external",
    agentId: "fake",
    created: 1,
    firstMessage: '<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\nLegacy delegated title\n</pipi-message>',
  };
  fs.writeFileSync(file, `${JSON.stringify(header)}\n`);
  const entry = await scanSessionFile(file, fs.statSync(file));
  assert.equal(entry?.firstMessage, "Legacy delegated title");
});

test("a pipi-reply prefix is stripped before the title but the reply words remain", async () => {
  const wire = '<pipi-reply target="a:1#b0" author="Pip">quoted context</pipi-reply>\n\nThis is the actual reply title';
  assert.equal(titleWords(wire), "This is the actual reply title");
  const entry = await scanPi(wire);
  assert.equal(entry.firstMessage, "This is the actual reply title");
  assert.ok(!entry.firstMessage.includes("<pipi-reply"));
});

test("persona-wrapped quote replies index by their visible reply words", async () => {
  const wire = '<pipi-persona name="Pip">persona instructions</pipi-persona>\n\n<pipi-reply target="u:1" author="You">earlier question</pipi-reply>\n\nFollow-up answer title';
  const entry = await scanPi(wire);
  assert.equal(entry.firstMessage, "Follow-up answer title");
});

test("an ordinary first message is unchanged", async () => {
  const entry = await scanPi("Please refactor the sidebar");
  assert.equal(entry.firstMessage, "Please refactor the sidebar");
});

const bumpMtime = (file, extra = 25) => {
  const stat = fs.statSync(file);
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + extra));
};

const writeLines = (file, rows) => {
  fs.writeFileSync(file, `${rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n")}\n`);
};

const appendLines = (file, rows, trailingNewline = true) => {
  fs.appendFileSync(file, rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + (trailingNewline ? "\n" : ""));
  bumpMtime(file);
};

const piFixture = (file) => {
  writeLines(file, [
    { type: "session", id: "s_incremental", timestamp: "2025-01-01T00:00:00.000Z" },
    {
      type: "message",
      timestamp: "2025-01-01T00:00:01.000Z",
      message: { role: "user", content: "initial task", timestamp: 1 },
    },
  ]);
};

const fullScan = async (file) => scanSessionFile(file, fs.statSync(file));

test("append-only growth merges into the exact full-scan entry", async () => {
  const dir = tempDir("pipi-session-index-inc-");
  const file = path.join(dir, "session.jsonl");
  piFixture(file);
  const index = { files: {}, dirty: false };
  const first = await indexEntry(index, file);
  assert.equal(first?.messageCount, 1);

  appendLines(file, [
    { type: "session_info", name: "Renamed incremental" },
    {
      type: "message",
      timestamp: "2025-01-01T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "read" }],
        timestamp: 2,
        provider: "anthropic",
        model: "claude",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 1,
          totalTokens: 18,
          cost: { total: 0.02 },
          models: [{ model: "claude", input: 10, output: 5, totalTokens: 15, cost: 0.02 }],
        },
      },
    },
    { type: "usage", timestamp: "2025-01-01T00:00:03.000Z", provider: "openai", model: "gpt", usage: { input: 2, output: 3, totalTokens: 5, cost: { total: 0.01 } } },
  ]);

  const merged = await indexEntry(index, file);
  const full = await fullScan(file);
  assert.deepEqual(merged, full);
  assert.equal(merged?.name, "Renamed incremental");
  assert.equal(merged?.messageCount, 2);
  assert.equal(merged?.toolCalls, 1);
  assert.equal(merged?.tokens.total, 23);
  assert.equal(merged?.scannedSize, fs.statSync(file).size);
});

test("external append growth matches a full scan, including per-model usage", async () => {
  const dir = tempDir("pipi-session-index-ext-");
  const file = path.join(dir, "external.pipi-agent.jsonl");
  writeLines(file, [
    { type: "pipi_external_session", version: 2, id: "external", agentId: "fake", created: 1, modified: 1, firstMessage: "external task" },
    { type: "message", message: { role: "user", timestamp: 2, content: "external task" } },
  ]);
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);
  appendLines(file, [
    {
      type: "message",
      message: {
        role: "assistant",
        timestamp: 3,
        content: "answer",
        provider: "openai",
        model: "gpt",
        usage: { input: 4, output: 6, totalTokens: 10, cost: { total: 0.03 }, models: [{ model: "gpt", input: 4, output: 6, totalTokens: 10, cost: 0.03 }] },
      },
    },
  ]);
  const merged = await indexEntry(index, file);
  assert.deepEqual(merged, await fullScan(file));
  assert.equal(merged?.messageCount, 2);
  assert.equal(merged?.tokens.total, 10);
});

test("truncation falls back to the exact full scan", async () => {
  const dir = tempDir("pipi-session-index-truncate-");
  const file = path.join(dir, "session.jsonl");
  piFixture(file);
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);
  writeLines(file, [{ type: "session", id: "s_incremental", timestamp: "2025-01-01T00:00:00.000Z" }]);
  bumpMtime(file);
  const rescanned = await indexEntry(index, file);
  assert.deepEqual(rescanned, await fullScan(file));
  assert.equal(rescanned?.messageCount, 0);
});

test("a rewritten header falls back instead of merging onto another session", async () => {
  const dir = tempDir("pipi-session-index-rewrite-");
  const file = path.join(dir, "session.jsonl");
  piFixture(file);
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);
  writeLines(file, [
    { type: "session", id: "s_rewritten", timestamp: "2025-01-01T00:00:00.000Z" },
    { type: "message", timestamp: "2025-01-01T00:00:01.000Z", message: { role: "user", content: "rewritten task", timestamp: 1 } },
    { type: "message", timestamp: "2025-01-01T00:00:02.000Z", message: { role: "assistant", content: "answer", timestamp: 2 } },
  ]);
  bumpMtime(file);
  const rescanned = await indexEntry(index, file);
  assert.deepEqual(rescanned, await fullScan(file));
  assert.equal(rescanned?.id, "s_rewritten");
  assert.equal(rescanned?.firstMessage, "rewritten task");
});

test("a bad appended JSONL line is safe and external line counts stay exact", async () => {
  const dir = tempDir("pipi-session-index-badline-");
  const file = path.join(dir, "external.pipi-agent.jsonl");
  writeLines(file, [
    { type: "pipi_external_session", version: 2, id: "external", agentId: "fake", created: 1, modified: 1, firstMessage: "external task" },
    { type: "message", message: { role: "user", timestamp: 2, content: "external task" } },
  ]);
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);
  appendLines(file, ['{"type":"message","message":', { type: "message", message: { role: "assistant", timestamp: 3, content: "answer" } }]);
  const rescanned = await indexEntry(index, file);
  assert.deepEqual(rescanned, await fullScan(file));
  assert.equal(rescanned?.messageCount, 3);
});

test("cache entries without scanner metadata fall back to a full scan", async () => {
  const dir = tempDir("pipi-session-index-legacy-");
  const file = path.join(dir, "session.jsonl");
  piFixture(file);
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);
  for (const key of ["scanFormat", "scannedSize", "scanLineEnd", "headerBytes", "headerHash", "scanModified", "scanUsageUnread", "scanVolatileModified"]) {
    delete index.files[file][key];
  }
  appendLines(file, [{ type: "message", timestamp: "2025-01-01T00:00:02.000Z", message: { role: "assistant", content: "answer", timestamp: 2 } }]);
  const rescanned = await indexEntry(index, file);
  assert.deepEqual(rescanned, await fullScan(file));
  assert.equal(rescanned?.messageCount, 2);
});

test("an unterminated appended line falls back and remains exact", async () => {
  const dir = tempDir("pipi-session-index-partial-");
  const file = path.join(dir, "session.jsonl");
  piFixture(file);
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);
  appendLines(file, ['{"type":"message","timestamp":"2025-01-01T00:00:02.000Z"'], false);
  const rescanned = await indexEntry(index, file);
  assert.deepEqual(rescanned, await fullScan(file));
  assert.equal(rescanned?.scanLineEnd, false);
});

test("concurrent incremental index reads are stable", async () => {
  const dir = tempDir("pipi-session-index-concurrent-");
  const file = path.join(dir, "session.jsonl");
  piFixture(file);
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);
  appendLines(file, [{ type: "message", timestamp: "2025-01-01T00:00:02.000Z", message: { role: "assistant", content: "answer", timestamp: 2 } }]);
  const [a, b, c] = await Promise.all([indexEntry(index, file), indexEntry(index, file), indexEntry(index, file)]);
  const full = await fullScan(file);
  assert.deepEqual(a, full);
  assert.deepEqual(b, full);
  assert.deepEqual(c, full);
});

test("an old on-disk index version is rejected wholesale", async () => {
  const dir = tempDir("pipi-session-index-version-");
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "pipi-session-index.json"), JSON.stringify({ version: 2, files: { stale: { size: 1 } } }));
  const before = process.env.PI_CODING_AGENT_DIR;
  const home = process.env.PIPI_HOME;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PIPI_HOME = path.join(dir, "pipi");
  try {
    assert.deepEqual((await loadIndex()).files, {});
  } finally {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    if (home === undefined) delete process.env.PIPI_HOME;
    else process.env.PIPI_HOME = home;
  }
});

test("legacy external usage stays ignored across an incremental append", async () => {
  const dir = tempDir("pipi-session-index-legacy-usage-");
  const file = path.join(dir, "external.pipi-agent.jsonl");
  writeLines(file, [
    { type: "pipi_external_session", version: 1, id: "external", agentId: "fake", created: 1, modified: 1, firstMessage: "external task" },
    { type: "message", message: { role: "assistant", timestamp: 2, content: "old total", usage: { input: 10, output: 10, totalTokens: 20, cost: { total: 1 } } } },
  ]);
  const index = { files: {}, dirty: false };
  await indexEntry(index, file);
  appendLines(file, [{ type: "usage", timestamp: 3, usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 0.5 } } }]);
  const rescanned = await indexEntry(index, file);
  assert.deepEqual(rescanned, await fullScan(file));
  assert.equal(rescanned?.tokens.total, 0);
  assert.equal(rescanned?.cost, 0);
});

test("the light listing strips `.pipi-agent` from a filename id and clips titles at their real limits", async (t) => {
  const dir = tempDir("pipi-session-index-light-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const external = path.join(dir, "abc-123.pipi-agent.jsonl");
  writeLines(external, [
    { type: "pipi_external_session", version: 2, agentId: "fake", created: 1, firstMessage: "external task" },
  ]);
  const entry = await scanSessionListFile(external, fs.statSync(external));
  assert.equal(entry?.id, "abc-123", "the suffix regex must match one literal dot, not a backslash");

  const pi = path.join(dir, "session.jsonl");
  writeLines(pi, [
    { type: "session", id: "s_title", timestamp: "2025-01-01T00:00:00.000Z" },
    { type: "message", timestamp: "2025-01-01T00:00:01.000Z", message: { role: "user", content: "word ".repeat(40), timestamp: 1 } },
  ]);
  const listed = await scanSessionListFile(pi, fs.statSync(pi));
  assert.ok(listed?.titleFirstMessage, "the title is present");
  assert.equal([...listed.titleFirstMessage].length, 49, "clipped to 48 characters plus the ellipsis");
  assert.ok(listed.titleFirstMessage.endsWith("…"));
});

const streamingPiHeader = { type: "session", id: "s_stream", timestamp: "2025-01-01T00:00:00.000Z" };
const streamingUser = {
  type: "message",
  timestamp: "2025-01-01T00:00:01.000Z",
  message: { role: "user", content: "opening prompt", timestamp: 1 },
};
const streamingAssistant = (text) => ({
  type: "message",
  timestamp: "2025-01-01T00:00:02.000Z",
  message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 },
});

const writeBoundaryTranscript = (file, mark, markByteOffset) => {
  const placeholder = "PIPI_STREAM_PADDING";
  const template = JSON.stringify(streamingAssistant(placeholder));
  const beforeRows = `${JSON.stringify(streamingPiHeader)}\n${JSON.stringify(streamingUser)}\n`;
  const placeholderAt = template.indexOf(placeholder);
  const textStart = Buffer.byteLength(beforeRows + template.slice(0, placeholderAt), "utf8");
  const padding = markByteOffset - textStart;
  assert.ok(padding >= 0, "the fixture can place its multibyte marker exactly");
  const text = `${"x".repeat(padding)}${mark}${"中🚀".repeat(20_000)}`;
  const row = template.replace(placeholder, () => text);
  fs.writeFileSync(file, `${beforeRows}${row}\n`);
  return text;
};

test("streaming scan keeps Chinese and emoji exactly on chunk boundaries intact", async () => {
  const boundary = 128 * 1024;
  for (const [name, mark, at] of [
    ["split-emoji", "🚀", boundary - 1],
    ["split-cjk", "中", boundary],
  ]) {
    const dir = tempDir(`pipi-session-index-${name}-`);
    const file = path.join(dir, "session.jsonl");
    const expected = writeBoundaryTranscript(file, mark, at);
    const stat = fs.statSync(file);
    const entry = await scanSessionFile(file, stat);
    assert.equal(entry?.messageCount, 2, `${name} parsed both message records`);
    assert.ok(entry?.readIndex, `${name} is large enough to carry byte offsets`);
    const listed = await scanSessionListFile(file, stat);
    assert.equal(listed?.messageCount, 2, `${name} light scan parsed both records`);
    const read = await readSessionFileFull(file, {});
    assert.equal(read?.answer, expected, `${name} preserved the split multibyte bytes exactly`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("streaming scan handles one super-long line and keeps U+2028/U+2029 inside the record", async () => {
  const dir = tempDir("pipi-session-index-long-line-");
  const file = path.join(dir, "session.jsonl");
  const answer = `start\u2028中文\u2029🚀${"中🚀x".repeat(60_000)}end`;
  const rows = [streamingPiHeader, streamingUser, streamingAssistant(answer)];
  // No trailing LF: the final huge record is also the truncated-tail boundary case.
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
  const stat = fs.statSync(file);
  assert.ok(stat.size > 3 * 128 * 1024, "the single answer crosses several read windows");

  const entry = await scanSessionFile(file, stat);
  assert.equal(entry?.scanLineEnd, false);
  assert.equal(entry?.scannedSize, stat.size);
  assert.equal(entry?.messageCount, 2);
  const read = await readSessionFileFull(file, {});
  assert.equal(read?.answer, answer);
  assert.ok(read?.answer.includes("\u2028"), "U+2028 stayed inside the LF-only JSONL record");
  assert.ok(read?.answer.includes("\u2029"), "U+2029 stayed inside the LF-only JSONL record");
  assert.equal(read?.count, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("large transcript scans use bounded reads and never the whole-file readFile path", async (t) => {
  const dir = tempDir("pipi-session-index-streaming-large-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  const rows = [streamingPiHeader, streamingUser];
  for (let index = 0; index < 160; index++) rows.push(streamingAssistant(`answer ${index} ${"y".repeat(8192)}`));
  writeLines(file, rows);
  assert.ok(fs.statSync(file).size > 1024 * 1024, "the regression fixture spans many chunks");

  const originalReadFile = fs.promises.readFile;
  const originalOpen = fs.promises.open;
  let wholeFileReads = 0;
  let maxRead = 0;
  fs.promises.readFile = async function (target, ...args) {
    if (String(target) === file) wholeFileReads++;
    return originalReadFile.call(this, target, ...args);
  };
  fs.promises.open = async function (target, ...args) {
    const handle = await originalOpen.call(this, target, ...args);
    if (String(target) !== file) return handle;
    const read = handle.read.bind(handle);
    handle.read = async (buffer, offset, length, position) => {
      maxRead = Math.max(maxRead, length);
      return read(buffer, offset, length, position);
    };
    return handle;
  };
  t.after(() => {
    fs.promises.readFile = originalReadFile;
    fs.promises.open = originalOpen;
  });

  const stat = fs.statSync(file);
  const entry = await scanSessionFile(file, stat);
  assert.equal(entry?.scannedSize, stat.size);
  assert.ok(entry?.readIndex, "the multi-megabyte transcript still receives its ring");
  const listed = await scanSessionListFile(file, stat);
  assert.equal(listed?.messageCount, entry?.messageCount);
  const read = await readSessionFileFull(file, {});
  assert.equal(read?.count, rows.length - 1);
  assert.ok(read?.answer.startsWith("answer 159 "));
  assert.equal(wholeFileReads, 0, "no transcript path fell back to fsp.readFile");
  assert.ok(maxRead > 0 && maxRead <= 256 * 1024, `each read stayed in the bounded window, got ${maxRead}`);
});

async function withAgentDir(t, prefix) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const home = process.env.PIPI_HOME;
  const dir = tempDir(prefix);
  process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
  process.env.PIPI_HOME = path.join(dir, "pipi");
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (home === undefined) delete process.env.PIPI_HOME;
    else process.env.PIPI_HOME = home;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("saveIndex clears only the keys it flushed, so a concurrent scan stays dirty", async (t) => {
  const dir = await withAgentDir(t, "pipi-session-index-race-");
  const fileA = path.join(dir, "a.jsonl");
  const fileB = path.join(dir, "b.jsonl");
  piFixture(fileA);
  piFixture(fileB);
  const index = { files: {}, dirty: false };
  await indexEntry(index, fileA);

  const originalAppend = fs.promises.appendFile;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let started;
  const startedP = new Promise((resolve) => (started = resolve));
  fs.promises.appendFile = async (...args) => {
    started();
    await gate;
    return originalAppend.apply(fs.promises, args);
  };
  try {
    const saving = saveIndex(index);
    await startedP;
    // A scan landing while the delta append is in flight must not be wiped by
    // the save that never owned it.
    await indexEntry(index, fileB);
    release();
    await saving;
  } finally {
    fs.promises.appendFile = originalAppend;
  }

  assert.ok(index.dirtyPaths.has(fileB), "the concurrent path is still dirty");
  assert.equal(index.dirty, true);
  await saveIndex(index);
  assert.ok(fs.readFileSync(indexDeltaPath(), "utf8").includes(fileB), "the next save writes the concurrent entry");
});

test("compaction merges entries scanned while the snapshot is being written", async (t) => {
  const dir = await withAgentDir(t, "pipi-session-index-compact-race-");
  const fileA = path.join(dir, "a.jsonl");
  const fileB = path.join(dir, "b.jsonl");
  const fileC = path.join(dir, "c.jsonl");
  for (const file of [fileA, fileB, fileC]) piFixture(file);
  const index = { files: {}, dirty: false };
  await indexEntry(index, fileA);
  await indexEntry(index, fileB);
  index.deltaLines = 600; // force the compaction branch after the delta append
  index.deltaBytes = 1;

  const originalWrite = fs.promises.writeFile;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let started;
  const startedP = new Promise((resolve) => (started = resolve));
  fs.promises.writeFile = async (target, ...rest) => {
    if (typeof target === "string" && target.includes("pipi-session-index.json.tmp")) {
      started();
      await gate;
    }
    return originalWrite.apply(fs.promises, [target, ...rest]);
  };
  try {
    const saving = saveIndex(index);
    await startedP;
    await indexEntry(index, fileC);
    release();
    await saving;
  } finally {
    fs.promises.writeFile = originalWrite;
  }

  assert.ok(index.files[fileC], "the concurrently scanned entry survives compaction");
  assert.ok(index.dirtyPaths.has(fileC));
  await saveIndex(index);
  const reloaded = await loadIndex();
  assert.ok(reloaded.files[fileC], "the entry is readable after the next save");
  assert.ok(fs.readFileSync(indexPath(), "utf8").length > 0);
});

test("cached full entries lacking usageFold rescan on full indexEntries while light listing hits cache untouched", async () => {
  const dir = tempDir("pipi-session-index-usagefold-");
  const file = path.join(dir, "session.jsonl");
  const t = new Date(2026, 11, 15, 10, 15, 0);
  writeLines(file, [
    { type: "session", id: "s_fold", timestamp: t.toISOString() },
    { type: "message", timestamp: t.toISOString(), message: { role: "user", content: "hi", timestamp: t.getTime() } },
  ]);
  const stat = fs.statSync(file);
  const legacyFull = await scanSessionFile(file, stat);
  delete legacyFull.usageFold;
  for (const part of Object.values(legacyFull.daily)) delete part.hours;

  const index = { files: { [file]: legacyFull }, dirty: false };
  const [lightHit] = await indexEntries(index, [file], { light: true });
  assert.equal(lightHit, legacyFull, "light listing returns legacy full entry without rescanning");
  assert.equal(lightHit.usageFold, undefined);
  assert.equal(index.dirty, false);

  const [fullRescanned] = await indexEntries(index, [file]);
  assert.equal(fullRescanned.usageFold, USAGE_FOLD);
  const dayKey = Object.keys(fullRescanned.daily)[0];
  assert.deepEqual(fullRescanned.daily[dayKey].hours["10"], [0, 0, 0]);
  assert.equal(index.dirty, true);
});

test("appending into a new hour matches fullScan and never mutates prior hours arrays", async () => {
  const dir = tempDir("pipi-session-index-append-hour-");
  const file = path.join(dir, "session.jsonl");
  const h9 = new Date(2026, 11, 15, 9, 20, 0);
  const h10 = new Date(2026, 11, 15, 10, 5, 0);
  writeLines(file, [
    { type: "session", id: "s_hour_append", timestamp: h9.toISOString() },
    { type: "message", timestamp: h9.toISOString(), message: { role: "user", content: "hour nine", timestamp: h9.getTime() } },
    {
      type: "message",
      timestamp: h9.toISOString(),
      message: {
        role: "assistant",
        timestamp: h9.getTime(),
        content: [],
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: { input: 100, output: 50, totalTokens: 150, cost: { total: 0.01 } },
      },
    },
  ]);
  const index = { files: {}, dirty: false };
  const prior = await indexEntry(index, file);
  const dayKey = Object.keys(prior.daily)[0];
  const priorHoursSnapshot = JSON.parse(JSON.stringify(prior.daily[dayKey].hours));

  appendLines(file, [
    { type: "message", timestamp: h10.toISOString(), message: { role: "user", content: "hour ten", timestamp: h10.getTime() } },
    {
      type: "message",
      timestamp: h10.toISOString(),
      message: {
        role: "assistant",
        timestamp: h10.getTime(),
        content: [],
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: { input: 200, output: 100, totalTokens: 300, cost: { total: 0.02 } },
      },
    },
  ]);

  const merged = await indexEntry(index, file);
  const full = await fullScan(file);
  assert.deepEqual(merged, full);
  assert.deepEqual(merged.daily[dayKey].hours["9"], [150, 0.01, 0]);
  assert.deepEqual(merged.daily[dayKey].hours["10"], [300, 0.02, 0]);
  assert.deepEqual(prior.daily[dayKey].hours, priorHoursSnapshot, "prior cached hours were not mutated in place");
});

test("compareEntries prefers current usageFold when mtime and full scan tie", () => {
  const older = { mtimeMs: 1000, scan: "full" };
  const newer = { mtimeMs: 1000, scan: "full", usageFold: USAGE_FOLD };
  assert.ok(compareEntries(newer, older) > 0);
  assert.ok(compareEntries(older, newer) < 0);
  assert.equal(compareEntries(newer, { ...newer }), 0);
});
