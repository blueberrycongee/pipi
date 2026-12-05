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
