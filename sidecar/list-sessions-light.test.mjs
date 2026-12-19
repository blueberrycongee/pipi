// The listing scan reads a transcript's head, tail, and byte-level record
// markers — never the whole usage fold.  It must produce exactly the list view
// a full scan does: title precedence, first message, count, and the
// conversation's last time.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { externalSessionsDir } from "./env-paths.mjs";
import { listSessionsForCwds, piSessionsDir } from "./list-sessions-core.mjs";
import { scanSessionFile, scanSessionListFile } from "./session-index.mjs";

const LIST_FIELDS = ["kind", "id", "agent", "name", "firstMessage", "titleFirstMessage", "messageCount", "created", "modified"];

const withHome = async (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-list-light-"));
  const before = process.env.PI_CODING_AGENT_DIR;
  const home = process.env.PIPI_HOME;
  const beforeSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PIPI_HOME = path.join(dir, "pipi");
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  try {
    return await fn(dir);
  } finally {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    if (home === undefined) delete process.env.PIPI_HOME;
    else process.env.PIPI_HOME = home;
    if (beforeSessions === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = beforeSessions;
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const piHeader = (id, timestamp = "2025-01-01T00:00:00.000Z") => ({ type: "session", version: 3, id, timestamp, cwd: "/tmp/work" });
const user = (text, at = 1) => ({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "user", content: text, timestamp: at } });
const assistant = (text, at = 2) => ({
  type: "message",
  timestamp: new Date(at).toISOString(),
  message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: at },
});
const toolResult = (text, at = 3) => ({
  type: "message",
  timestamp: new Date(at).toISOString(),
  message: { role: "toolResult", content: [{ type: "text", text }], timestamp: at },
});
const write = (file, rows, trailing = true) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + (trailing ? "\n" : ""));
  return file;
};

const compareFile = async (file) => {
  const stat = fs.statSync(file);
  const full = await scanSessionFile(file, stat);
  const light = await scanSessionListFile(file, stat);
  for (const key of LIST_FIELDS) {
    assert.equal(light?.[key], full?.[key], `${path.basename(file)} · ${key}`);
  }
  return { full, light };
};

test("a light scan matches the full fold across session shapes", async () => {
  await withHome(async (dir) => {
    const work = path.join(dir, "work");

    // A rename near the front, then more than 64 KB of tool output after it:
    // the name is beyond any tail window and still wins.
    const renamed = write(path.join(dir, "renamed.jsonl"), [
      piHeader("renamed"),
      user("opening words", 1),
      { type: "session_info", name: "Named far from the tail" },
      ...Array.from({ length: 40 }, (_, i) => toolResult(`chunk ${i} ${"x".repeat(4096)}`, 10 + i)),
      assistant("final answer", 100),
    ]);
    const renamedEntry = await compareFile(renamed);
    assert.equal(renamedEntry.light.name, "Named far from the tail");
    assert.equal(renamedEntry.light.firstMessage, "opening words");

    // No rename: the first user message titles the session, including a
    // multi-block prompt whose joined reading differs from the first block.
    const untitled = write(path.join(dir, "untitled.jsonl"), [
      piHeader("untitled"),
      { ...user([{ type: "text", text: "first block" }, { type: "text", text: "second block" }], 1) },
      assistant("answer", 2),
    ]);
    const untitledEntry = await compareFile(untitled);
    assert.equal(untitledEntry.light.firstMessage, "first block");
    assert.equal(untitledEntry.light.titleFirstMessage, "first block second block");

    // A header-only session has a title only when one is named.
    const empty = write(path.join(dir, "empty.jsonl"), [piHeader("empty")]);
    const emptyEntry = await compareFile(empty);
    assert.equal(emptyEntry.light.messageCount, 0);
    assert.equal(emptyEntry.light.firstMessage, "");

    // A torn trailing record is not a message; the count stays exact.
    const torn = write(
      path.join(dir, "torn.jsonl"),
      [piHeader("torn"), user("kept prompt", 1), '{"type":"message","timestamp":"2025-01-01T00:00:09.000Z"'],
      false,
    );
    const tornEntry = await compareFile(torn);
    assert.equal(tornEntry.light.messageCount, 1);
    assert.equal(tornEntry.light.firstMessage, "kept prompt");

    // External sessions count every non-header line and take their title from
    // the header, exactly as the full fold does.
    const external = write(path.join(externalSessionsDir(work), "ext.pipi-agent.jsonl"), [
      { type: "pipi_external_session", version: 2, id: "ext", agentId: "claude", created: 5, modified: 6, firstMessage: "external task" },
      { type: "message", message: { role: "user", timestamp: 7, content: "external task" } },
      { type: "usage", timestamp: 8, usage: { input: 1, output: 2, totalTokens: 3 } },
      { type: "message", message: { role: "assistant", timestamp: 9, content: [{ type: "text", text: "done" }] } },
    ]);
    const externalEntry = await compareFile(external);
    assert.equal(externalEntry.light.messageCount, 3);
    assert.equal(externalEntry.light.modified, 9);

    // A .jsonl whose header is neither Pi nor external is `other` to both.
    const other = write(path.join(dir, "other.jsonl"), [{ hello: "world" }, user("not a session", 1)]);
    const otherEntry = await compareFile(other);
    assert.equal(otherEntry.light.kind, "other");
    assert.equal(otherEntry.light.messageCount, 0);
  });
});

test("the list RPC keeps one shared light cache and exact summaries", async () => {
  await withHome(async (dir) => {
    const work = path.join(dir, "work");
    fs.mkdirSync(work, { recursive: true });
    const piDir = piSessionsDir(work);
    const extDir = externalSessionsDir(work);
    const piFile = write(path.join(piDir, "one.jsonl"), [
      piHeader("one", "2025-01-01T00:00:00.000Z"),
      user("list me", 1),
      assistant("done", 2),
      { type: "session_info", name: "Listed name" },
    ]);
    const extFile = write(path.join(extDir, "two.pipi-agent.jsonl"), [
      { type: "pipi_external_session", version: 2, id: "two", agentId: "codex", created: 10, modified: 11, firstMessage: "external list" },
      { type: "message", message: { role: "user", timestamp: 12, content: "external list" } },
    ]);
    write(path.join(piDir, "notes.txt"), ["ignored"], true);
    write(path.join(extDir, "notes.jsonl"), [{ hello: "not external" }]);

    const index = { files: {}, dirty: false };
    const listed = await listSessionsForCwds([work], index);
    assert.equal(listed.length, 2);
    const byPath = new Map(listed.map((item) => [item.path, item]));

    const piFull = await scanSessionFile(piFile, fs.statSync(piFile));
    assert.deepEqual(byPath.get(piFile), {
      path: piFile,
      id: piFull.id,
      name: "Listed name",
      firstMessage: piFull.firstMessage,
      messageCount: 2,
      created: piFull.created,
      modified: piFull.modified,
      agentId: "pi",
    });
    const extFull = await scanSessionFile(extFile, fs.statSync(extFile));
    assert.deepEqual(byPath.get(extFile), {
      path: extFile,
      id: extFull.id,
      name: undefined,
      firstMessage: extFull.firstMessage,
      messageCount: 1,
      created: extFull.created,
      modified: extFull.modified,
      agentId: "codex",
    });
    assert.ok(Object.values(index.files).every((entry) => entry.scan === "light"), "the list RPC persists only light entries");
  });
});

test("a CRLF transcript keeps the same title, count and last time", async () => {
  await withHome(async (dir) => {
    const file = path.join(dir, "crlf.jsonl");
    const rows = [piHeader("crlf"), user("windows words", 1), assistant("reply", 2)];
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\r\n")}\r\n`);
    await compareFile(file);
  });
});

test("a session that starts with a delegated envelope is listed by the inner task", async () => {
  await withHome(async (dir) => {
    const file = write(path.join(dir, "delegated.jsonl"), [
      piHeader("delegated"),
      user('<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\nInspect the build\n</pipi-message>', 1),
      assistant("on it", 2),
    ]);
    const { light } = await compareFile(file);
    assert.equal(light.firstMessage, "Inspect the build");
  });
});

test("reverse marker scans terminate on nameless renames and malformed matching lines", async () => {
  await withHome(async (dir) => {
    const file = write(path.join(dir, "reverse.jsonl"), [
      piHeader("reverse"),
      { type: "session_info", name: "The earlier real name" },
      user("first prompt", 1),
      { type: "session_info" }, // no name: the reverse scan must keep walking
      assistant("answer", 2),
      '{"type":"message",}', // starts with the marker but is not a record
      { type: "session_info" }, // another nameless rename at the very end
    ]);
    const { full, light } = await compareFile(file);
    assert.equal(light.name, "The earlier real name");
    assert.equal(light.name, full.name);
    assert.equal(light.messageCount, 2);
    assert.equal(light.modified, full.modified);
    assert.equal(light.firstMessage, "first prompt");
  });
});
