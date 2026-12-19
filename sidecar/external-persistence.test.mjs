// External-session persistence edges: the bridge reuses a growing append
// handle, so `close()`/session switches must never double-append a range, leak
// the handle, or drop a save that was still inside its coalescing window.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createExternalAgentSession } from "./external-agent.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(pred, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = pred();
    if (value) return value;
    await sleep(10);
  }
  throw new Error("timed out waiting for condition");
}

function startSession(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-external-persistence-"));
  t.mock.property(process, "env", { ...process.env, PIPI_HOME: path.join(dir, "daemon") });
  const records = [];
  const watchers = [];
  const session = createExternalAgentSession(
    {
      cwd: dir,
      agentId: "test-agent",
      driver: "test",
      runtimeMode: "full-access",
      ...config,
    },
    {
      emit: (record) => {
        records.push(record);
        for (const watcher of [...watchers]) {
          if (watcher(record)) watchers.splice(watchers.indexOf(watcher), 1);
        }
      },
      onStderr: () => {},
      onExit: () => {},
    },
  );
  t.after(() => session.close());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const send = (record) => session.handleLine(JSON.stringify(record));
  const waitRecord = (pred, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const found = records.find(pred);
      if (found) {
        resolve(found);
        return;
      }
      const timer = setTimeout(() => {
        watchers.splice(watchers.indexOf(check), 1);
        reject(new Error(`timed out waiting for record; saw ${records.map((r) => r.type).join(",")}`));
      }, timeoutMs);
      const check = (record) => {
        if (!pred(record)) return false;
        clearTimeout(timer);
        resolve(record);
        return true;
      };
      watchers.push(check);
    });
  return { dir, records, send, waitRecord, session };
}

/** A media block is a normal persisted message and needs no engine turn. */
function present(bridge, index) {
  bridge.send({
    type: "present_media",
    payload: { items: [{ path: path.join(bridge.dir, `shot-${index}.png`), name: `shot-${index}.png` }] },
  });
}

const messageLines = (file) =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((line) => JSON.parse(line)?.type === "message");

test("Agy backfills only the anchored suffix: newer, edit-aware, and bounded by the next user", async (t) => {
  const bridge = startSession(t, { agentId: "antigravity", driver: "acp" });
  const original = process.env.ANTIGRAVITY_CLI_HOME;
  process.env.ANTIGRAVITY_CLI_HOME = bridge.dir;
  t.after(() => {
    if (original === undefined) delete process.env.ANTIGRAVITY_CLI_HOME;
    else process.env.ANTIGRAVITY_CLI_HOME = original;
  });
  const now = Date.now();
  const text = (value) => ({ type: "text", text: value });
  const step = (type, content, at) => ({ type, content, status: "DONE", created_at: new Date(at).toISOString() });
  const nativeThreadId = "native-wake";
  const header = { type: "pipi_external_session", version: 2, id: "current", driver: "acp", agentId: "antigravity", nativeThreadId, cwd: bridge.dir };
  const logs = path.join(bridge.dir, "brain", nativeThreadId, ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  const file = path.join(bridge.dir, "current.pipi-agent.jsonl");
  const write = (messages, steps) => {
    fs.writeFileSync(file, `${[header, ...messages.map((message) => ({ type: "message", message }))].map((row) => JSON.stringify(row)).join("\n")}\n`);
    fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n"));
  };
  let seq = 0;
  const rpc = async (type, params) => {
    const id = `req${++seq}`;
    bridge.send({ id, type, ...params });
    const reply = await bridge.waitRecord((r) => r.type === "response" && r.id === id);
    assert.equal(reply.success, true, reply.error);
    return reply.data;
  };
  const load = async () => {
    await rpc("switch_session", { sessionPath: file });
    return (await rpc("get_messages")).messages;
  };
  const user = { role: "user", content: [text("继续")], timestamp: now };
  write([user], [
    step("USER_INPUT", "继续", now - 8 * 3600_000), step("PLANNER_RESPONSE", "old answer", now + 100),
  ]);
  assert.deepEqual(await load(), [user], "equal text from hours ago cannot anchor even a newer answer");
  await rpc("new_session");

  const assistant = { role: "assistant", content: [text("first"), text("second")], stopReason: "stop", timestamp: now + 10 };
  write([user, assistant], [
    step("USER_INPUT", "继续", now), step("PLANNER_RESPONSE", "second", now + 10),
    step("PLANNER_RESPONSE", "backdated", now + 5), step("PLANNER_RESPONSE", "first", now + 11),
    step("PLANNER_RESPONSE", "edited away", now + 12), step("PLANNER_RESPONSE", "wake", now + 13),
    step("USER_INPUT", "继续", now + 14), step("PLANNER_RESPONSE", "unseen turn", now + 15),
  ]);
  fs.writeFileSync(`${file}.pipi-edits.jsonl`, JSON.stringify({ type: "message_edit", key: "old", original: "edited away", content: "", at: now }));
  const first = await load();
  assert.deepEqual(first.slice(0, 2), [user, assistant]);
  assert.deepEqual(first.slice(2).map((m) => m.content), [[text("wake")]]);
  assert.equal(first[2].turnStart, true);
  assert.deepEqual(messageLines(file).map((line) => JSON.parse(line).message), first);
  await rpc("new_session");
  assert.deepEqual(await load(), first, "a second load must not replay the same suffix");
});

test("P1-5: changeSession flushes a pending coalesced save before new_session replaces messages", async (t) => {
  const bridge = startSession(t);
  present(bridge, 1);
  const fileRecord = await bridge.waitRecord((record) => record.type === "pipi_session_file");
  assert.ok(fileRecord.file, "the first save announces its transcript");

  // The second and third messages only schedule the 180ms trailing save.
  present(bridge, 2);
  present(bridge, 3);
  bridge.send({ type: "new_session" });
  await bridge.waitRecord((record) => record.type === "response" && record.command === "new_session" && record.success === true);

  assert.equal(messageLines(fileRecord.file).length, 3, "the switch must land the messages it left behind");
});

test("P1-5: close during an in-flight append neither double-appends nor leaks the handle", async (t) => {
  const bridge = startSession(t);
  const opened = [];
  const originalOpen = fs.promises.open;
  let gate = Promise.resolve();
  let onAppend = () => {};

  fs.promises.open = async (...args) => {
    const handle = await originalOpen.apply(fs.promises, args);
    if (args[1] === "a") {
      const originalAppendFile = handle.appendFile.bind(handle);
      const originalClose = handle.close.bind(handle);
      const entry = { closed: false };
      opened.push(entry);
      handle.appendFile = async (...appendArgs) => {
        onAppend();
        await gate;
        return originalAppendFile(...appendArgs);
      };
      handle.close = async (...closeArgs) => {
        entry.closed = true;
        return originalClose(...closeArgs);
      };
    }
    return handle;
  };
  t.after(() => {
    fs.promises.open = originalOpen;
  });
  let release;

  try {
    present(bridge, 1);
    const fileRecord = await bridge.waitRecord((record) => record.type === "pipi_session_file");
    const file = fileRecord.file;

    gate = new Promise((resolve) => (release = resolve));
    let appendStarted;
    const appendStartedP = new Promise((resolve) => (appendStarted = resolve));
    onAppend = appendStarted;

    for (let i = 2; i <= 6; i++) present(bridge, i);
    // `flush` starts the queued save immediately; wait until its O_APPEND write
    // is actually in flight, then close while the promise is still pending.
    bridge.send({ type: "flush" });
    await appendStartedP;
    // A message landing while the append is in flight must end up after it in
    // the file, not before it.
    present(bridge, 7);
    const closedNow = bridge.session.close();
    assert.equal(closedNow, true);
    release();
    await waitFor(() => opened.length > 0 && opened.every((entry) => entry.closed));

    const messages = messageLines(file);
    assert.equal(messages.length, 7, "every message is on disk exactly once");
    const names = messages.map((line) => path.basename(JSON.parse(line).message.content[0].items[0].path));
    assert.deepEqual(names, ["shot-1.png", "shot-2.png", "shot-3.png", "shot-4.png", "shot-5.png", "shot-6.png", "shot-7.png"]);
    assert.ok(opened.every((entry) => entry.closed), "the append handle was closed after the race");
  } finally {
    release?.();
    fs.promises.open = originalOpen;
  }
});

test("full rewrites stage atomically and preserve concurrent reader/append ordering", async (t) => {
  const bridge = startSession(t);
  const loadedFile = path.join(bridge.dir, "loaded.pipi-agent.jsonl");
  const backgroundAssistant = {
    role: "assistant",
    content: [{ type: "toolCall", id: "bg-1", name: "bash", arguments: { command: "sleep 1" }, background: true }],
    stopReason: "toolUse",
    timestamp: 1,
  };
  const originalBody = `${JSON.stringify({ type: "pipi_external_session", version: 2, id: "loaded", driver: "test", cwd: bridge.dir })}\n${JSON.stringify({ type: "message", message: backgroundAssistant })}\n`;
  fs.writeFileSync(loadedFile, originalBody, { mode: 0o600 });
  const legacyState = JSON.stringify({ context: { tokens: 49, window: 1000 } });
  fs.writeFileSync(`${loadedFile}.state.json`, legacyState);

  const originalOpen = fs.promises.open;
  const originalWriteFile = fs.promises.writeFile;
  const originalRename = fs.promises.rename;
  const writeFileTargets = [];
  const openedWrites = [];
  const stagingWrites = [];
  const renamesToTarget = [];
  let renameSawStableTarget = false;
  const writeFlag = (flag) => typeof flag === "string" && /^(?:w|a)/.test(flag);
  fs.promises.open = async (target, flag, ...args) => {
    const handle = await originalOpen.call(fs.promises, target, flag, ...args);
    const targetText = String(target);
    if (writeFlag(flag)) {
      openedWrites.push({ target: targetText, flag });
      if (targetText.startsWith(`${loadedFile}.tmp-`)) {
        const entry = { target: targetText, writeCalls: 0, writeFileCalls: 0, bytes: 0, closed: false };
        stagingWrites.push(entry);
        const originalHandleWrite = handle.write.bind(handle);
        const originalHandleWriteFile = handle.writeFile.bind(handle);
        const originalHandleClose = handle.close.bind(handle);
        handle.write = async (...writeArgs) => {
          entry.writeCalls += 1;
          const chunk = writeArgs[0];
          entry.bytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : Buffer.isBuffer(chunk) ? chunk.length : 0;
          return originalHandleWrite(...writeArgs);
        };
        handle.writeFile = async (...writeFileArgs) => {
          entry.writeFileCalls += 1;
          return originalHandleWriteFile(...writeFileArgs);
        };
        handle.close = async (...closeArgs) => {
          entry.closed = true;
          return originalHandleClose(...closeArgs);
        };
      }
    }
    return handle;
  };
  fs.promises.writeFile = async (target, ...args) => {
    writeFileTargets.push(String(target));
    return originalWriteFile.call(fs.promises, target, ...args);
  };
  fs.promises.rename = async (from, to) => {
    const rename = { from: String(from), to: String(to) };
    if (rename.to === loadedFile) {
      renamesToTarget.push(rename);
      // Until the rename itself, a concurrent reader still sees the complete old
      // generation — never an O_TRUNC empty or partially written target file.
      for (let i = 0; i < 3; i++) {
        assert.equal(fs.readFileSync(loadedFile, "utf8"), originalBody);
        await sleep(2);
      }
      renameSawStableTarget = true;
    }
    return originalRename.call(fs.promises, from, to);
  };
  t.after(() => {
    fs.promises.open = originalOpen;
    fs.promises.writeFile = originalWriteFile;
    fs.promises.rename = originalRename;
  });

  bridge.send({ id: "switch-rewrite", type: "switch_session", sessionPath: loadedFile });
  await bridge.waitRecord((record) => record.type === "response" && record.id === "switch-rewrite" && record.success === true);

  assert.equal(renameSawStableTarget, true, "rewrite completed through rename");
  assert.equal(writeFileTargets.includes(loadedFile), false, `rewrite never writes the target directly: ${writeFileTargets.join(",")}`);
  assert.equal(openedWrites.some((write) => write.target === loadedFile && write.flag.startsWith("w")), false, "rewrite never truncates the target in place");
  assert.equal(writeFileTargets.some((target) => target.startsWith(`${loadedFile}.tmp-`)), false, "streaming rewrite does not whole-write its staging file through fs.writeFile");
  assert.equal(renamesToTarget.length, 1, "rewrite renames exactly one staging file into place");
  const stagedFrom = renamesToTarget[0]?.from || "";
  assert.ok(stagedFrom.startsWith(`${loadedFile}.tmp-`), `rename source is a unique same-directory staging file: ${stagedFrom}`);
  assert.ok(stagedFrom.length > `${loadedFile}.tmp-`.length, "the staging file name carries a unique suffix");
  assert.equal(path.dirname(stagedFrom), path.dirname(loadedFile));
  const stagedWrites = stagingWrites.filter((entry) => entry.target === stagedFrom);
  assert.equal(stagedWrites.length, 1, "the renamed staging file is the unique streaming open target");
  assert.ok(stagedWrites[0].writeCalls > 0, "the staging file is written through the streaming FileHandle write path");
  assert.equal(stagedWrites[0].writeFileCalls, 0, "the staging file is not written through FileHandle.writeFile");
  assert.equal(stagedWrites[0].closed, true, "the staging handle closes before rename completes");
  assert.ok(stagedWrites[0].bytes > 0, "the streaming writer emits non-zero content");
  const rewritten = fs.readFileSync(loadedFile, "utf8");
  assert.equal(rewritten.includes('"background":true'), false, "the in-place stale-background mutation is serialized exactly once");

  present(bridge, 9);
  await waitFor(() => messageLines(loadedFile).length === 2);
  const lines = messageLines(loadedFile);
  assert.equal(lines.filter((line) => line.includes("shot-9.png")).length, 1, "a message appended after the rewrite body is written once, not duplicated");
  bridge.session.close();
  const root = path.join(bridge.dir, "daemon", "external-sessions");
  const state = fs.readdirSync(root).filter((name) => name.endsWith(".state.json"));
  assert.equal(state.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, state[0]), "utf8")).context, JSON.parse(legacyState).context);
  assert.equal(fs.readFileSync(`${loadedFile}.state.json`, "utf8"), legacyState);
});
