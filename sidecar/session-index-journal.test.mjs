// The session index is a cache with two files: a full snapshot and an
// append-only delta journal.  A save appends one line per dirty entry; a load
// replays the delta (last line wins); compaction folds both back into the
// snapshot.  A torn final line is the only thing a crash may lose.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { indexDeltaPath, indexEntry, indexPath, loadIndex, saveIndex } from "./session-index.mjs";

const withAgentDir = async (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-index-journal-"));
  const before = process.env.PI_CODING_AGENT_DIR;
  const home = process.env.PIPI_HOME;
  process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
  process.env.PIPI_HOME = dir;
  try {
    return await fn(dir);
  } finally {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    if (home === undefined) delete process.env.PIPI_HOME;
    else process.env.PIPI_HOME = home;
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const writeSession = (file, id, text = "hello") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [
    { type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00.000Z" },
    { type: "message", timestamp: "2025-01-01T00:00:01.000Z", message: { role: "user", content: text, timestamp: 1 } },
    { type: "message", timestamp: "2025-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", timestamp: 2 } },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return file;
};

const bump = (file) => {
  const stat = fs.statSync(file);
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 25));
};

test("a dirty save appends one delta line and load replays it", async () => {
  await withAgentDir(async (dir) => {
    const a = writeSession(path.join(dir, "work", "a.jsonl"), "a", "first");
    const b = writeSession(path.join(dir, "work", "b.jsonl"), "b", "second");
    const index = await loadIndex();
    await indexEntry(index, a);
    await indexEntry(index, b);
    await saveIndex(index);

    const delta = fs.readFileSync(indexDeltaPath(), "utf8");
    assert.equal(delta.trim().split("\n").length, 2);
    assert.equal(fs.existsSync(indexPath()), false, "a hot save must not rewrite the snapshot");

    const replayed = await loadIndex();
    assert.equal(replayed.files[a]?.id, "a");
    assert.equal(replayed.files[b]?.firstMessage, "second");
    assert.equal(replayed.deltaLines, 2);
  });
});

test("the last delta line for a path wins", async () => {
  await withAgentDir(async (dir) => {
    const file = path.join(dir, "work", "a.jsonl");
    writeSession(file, "a");
    const first = await loadIndex();
    await indexEntry(first, file);
    await saveIndex(first);

    fs.appendFileSync(
      indexDeltaPath(),
      `${JSON.stringify({ path: file, entry: { ...first.files[file], firstMessage: "newer" } })}\n`,
    );
    const replayed = await loadIndex();
    assert.equal(replayed.files[file]?.firstMessage, "newer");
  });
});

test("a torn last delta line is ignored, the complete lines before it replay", async () => {
  await withAgentDir(async (dir) => {
    const file = path.join(dir, "work", "a.jsonl");
    writeSession(file, "a");
    const index = await loadIndex();
    await indexEntry(index, file);
    await saveIndex(index);
    fs.appendFileSync(indexDeltaPath(), '{"path":"torn","entry":{');
    const replayed = await loadIndex();
    assert.equal(replayed.files[file]?.id, "a");
    assert.equal(replayed.files.torn, undefined);
    assert.equal(replayed.deltaLines, 1, "only the complete line counts");
  });
});

test("reaching the delta budget compacts into a snapshot and truncates the delta", async () => {
  await withAgentDir(async (dir) => {
    const file = path.join(dir, "work", "a.jsonl");
    writeSession(file, "a");
    const index = await loadIndex();
    await indexEntry(index, file);
    index.deltaLines = 600; // pretend this save crosses the 512-line budget
    await saveIndex(index);

    assert.equal(fs.existsSync(indexPath()), true);
    assert.equal(fs.readFileSync(indexDeltaPath(), "utf8"), "");
    assert.equal(fs.statSync(indexPath()).mode & 0o777, 0o600);
    const replayed = await loadIndex();
    assert.equal(replayed.files[file]?.firstMessage, "hello");
    assert.equal(replayed.deltaLines, 0);
  });
});

test("concurrent writers append separate lines and both survive replay", async () => {
  await withAgentDir(async (dir) => {
    const a = writeSession(path.join(dir, "work", "a.jsonl"), "a", "alpha");
    const b = writeSession(path.join(dir, "work", "b.jsonl"), "b", "beta");
    const left = await loadIndex();
    const right = await loadIndex();
    await indexEntry(left, a);
    await indexEntry(right, b);
    await Promise.all([saveIndex(left), saveIndex(right)]);

    const replayed = await loadIndex();
    assert.equal(replayed.files[a]?.firstMessage, "alpha");
    assert.equal(replayed.files[b]?.firstMessage, "beta");
  });
});

test("an old snapshot version is rejected wholesale, a v4 delta still replays", async () => {
  await withAgentDir(async (dir) => {
    fs.writeFileSync(indexPath(), JSON.stringify({ version: 3, files: { stale: { id: "stale" } } }));
    const file = writeSession(path.join(dir, "work", "a.jsonl"), "a", "fresh");
    const old = await loadIndex();
    assert.deepEqual(old.files, {});
    await indexEntry(old, file);
    await saveIndex(old);
    fs.writeFileSync(indexPath(), JSON.stringify({ version: 3, files: { stale: { id: "stale" } } }));
    const replayed = await loadIndex();
    assert.equal(replayed.files.stale, undefined);
    assert.equal(replayed.files[file]?.firstMessage, "fresh");
  });
});

test("compaction prunes entries whose file is gone", async () => {
  await withAgentDir(async (dir) => {
    const gone = writeSession(path.join(dir, "work", "gone.jsonl"), "gone");
    const kept = writeSession(path.join(dir, "work", "kept.jsonl"), "kept");
    const index = await loadIndex();
    await indexEntry(index, gone);
    await indexEntry(index, kept);
    await saveIndex(index);
    fs.unlinkSync(gone);

    const compact = await loadIndex();
    assert.equal(compact.files[gone]?.id, "gone");
    compact.dirty = true;
    compact.deltaLines = 600;
    await saveIndex(compact);
    const replayed = await loadIndex();
    assert.equal(replayed.files[gone], undefined);
    assert.equal(replayed.files[kept]?.id, "kept");
  });
});

test("a light listing entry is upgraded to a full scan by a read", async () => {
  await withAgentDir(async (dir) => {
    const file = writeSession(path.join(dir, "work", "a.jsonl"), "a", "hello");
    const index = await loadIndex();
    const light = await indexEntry(index, file, { light: true });
    assert.equal(light.scan, "light");
    assert.equal(light.counted, false);
    await saveIndex(index);

    const replayed = await loadIndex();
    const hit = await indexEntry(replayed, file, { light: true });
    assert.equal(hit.scan, "light");
    const full = await indexEntry(replayed, file);
    assert.equal(full.scan, "full");
    assert.equal(full.counted, true);
    assert.ok(full.messageCount >= 1);
  });
});

test("an append keeps the full entry fresh without a rescan", async () => {
  await withAgentDir(async (dir) => {
    const file = writeSession(path.join(dir, "work", "a.jsonl"), "a", "hello");
    const index = await loadIndex();
    await indexEntry(index, file);
    await saveIndex(index);
    fs.appendFileSync(
      file,
      `${JSON.stringify({ type: "message", timestamp: "2025-01-01T00:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: "more" }], stopReason: "stop", timestamp: 3 } })}\n`,
    );
    bump(file);
    const replayed = await loadIndex();
    const merged = await indexEntry(replayed, file, { light: true });
    assert.equal(merged.scan, "full", "the listing path keeps a full cached entry full");
    assert.equal(merged.messageCount, 3);
  });
});

test("delta and snapshot stay owner-only", async () => {
  await withAgentDir(async (dir) => {
    const file = writeSession(path.join(dir, "work", "a.jsonl"), "a");
    const index = await loadIndex();
    await indexEntry(index, file);
    await saveIndex(index);
    assert.equal(fs.statSync(indexDeltaPath()).mode & 0o777, 0o600);
  });
});
