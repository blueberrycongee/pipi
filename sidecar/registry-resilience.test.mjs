// The session registry's durability edges: a clean shutdown must keep the
// coarse activity clock, a torn trailing record must not roll every earlier
// session back to `.bak`, and an intentionally empty registry must not bring
// deleted sessions back on the next boot.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectDaemon } from "./daemon-client.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A daemon may still be releasing a catalog cache when the test ends. */
const removeTree = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {}
};

async function waitFor(pred, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await sleep(25);
  }
  throw new Error("timed out waiting for condition");
}

/** Connects to (or boots) an isolated daemon and folds its session snapshots. */
async function openControl(homeDir, envOverrides) {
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
  let hello;
  let resolveHello;
  const helloPromise = new Promise((resolve) => (resolveHello = resolve));
  const sessions = new Map();
  const pending = new Map();
  let seq = 0;
  client.onLine((msg) => {
    if (msg.type === "hello" && !hello) {
      hello = msg;
      for (const session of msg.sessions ?? []) sessions.set(session.id, session);
      resolveHello(msg);
      return;
    }
    if ((msg.type === "session" || msg.type === "attach_start") && msg.session) sessions.set(msg.session.id, msg.session);
    if (msg.type === "session_removed" && msg.sessionId) sessions.delete(msg.sessionId);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await helloPromise;
  const call = (type, args = {}) => {
    const id = `t_${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  return { client, call, hello, sessions };
}

async function stopDaemon(homeDir) {
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
  } catch {}
  await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5000).catch(() => undefined);
}

function sessionRecord(id, title, cwd) {
  return JSON.stringify({
    type: "session",
    info: {
      id,
      title,
      titleLocked: true,
      cwd,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      initiator: "user",
      upstreamInitiator: "user",
      runtimeMode: "full-access",
      status: "idle",
      loaded: false,
      depth: 0,
      unread: false,
      unreadCount: 0,
      stopRequested: false,
      createdAt: Date.now() - 10_000,
      lastActive: Date.now() - 5_000,
    },
    launch: {},
  });
}

test("P0-2: a clean shutdown preserves lastActive for every replayed session", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-registry-lastactive-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const env = { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") };

  const ctrl = await openControl(homeDir, env);
  t.after(async () => {
    ctrl.client.close();
    await stopDaemon(homeDir);
  });
  const created = await ctrl.call("start_session", {
    input: { title: "LastActive Kept", cwd: workDir, agentId: "pi" },
  });
  const sessionId = created.session.id;
  assert.equal(typeof created.session.lastActive, "number", "the live session carries a clock");

  await ctrl.call("shutdown_now");
  await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")));
  ctrl.client.close();

  const restarted = await openControl(homeDir, env);
  t.after(async () => {
    restarted.client.close();
    await stopDaemon(homeDir);
  });
  const restored = restarted.sessions.get(sessionId);
  assert.ok(restored, "the session survived the clean restart");
  assert.equal(typeof restored.lastActive, "number", "shutdown snapshot must not drop lastActive");
  assert.ok(restored.lastActive > 0);
  for (const session of restarted.sessions.values()) {
    assert.equal(typeof session.lastActive, "number", `every session keeps a clock (${session.id})`);
  }
  t.after(() => removeTree(tmp));
});

test("P0-3a: one torn trailing registry line replays every valid session instead of rolling back to .bak", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-registry-torn-line-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const registryFile = path.join(homeDir, "sessions.jsonl");
  const backupFile = path.join(homeDir, "sessions.jsonl.bak");
  // The primary has two complete records and one torn final write; the backup
  // names only an older, already-retired session.
  fs.writeFileSync(registryFile, `${sessionRecord("s_kept_a", "Kept A", workDir)}\n${sessionRecord("s_kept_b", "Kept B", workDir)}\n{"type":"session","info":{"id":"s_torn`);
  fs.writeFileSync(backupFile, `${sessionRecord("s_stale_backup", "Stale Backup", workDir)}\n`);

  const ctrl = await openControl(homeDir, { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") });
  t.after(async () => {
    ctrl.client.close();
    await stopDaemon(homeDir);
  });
  assert.ok(ctrl.sessions.get("s_kept_a"), "the first valid record replays");
  assert.ok(ctrl.sessions.get("s_kept_b"), "the valid record before the torn line replays");
  assert.equal(ctrl.sessions.has("s_stale_backup"), false, "the stale .bak must not replace a recoverable primary");
  assert.equal(ctrl.sessions.has("s_torn"), false, "the torn record itself is not replayed");
  assert.match(fs.readFileSync(registryFile, "utf8"), /s_kept_a/);
  t.after(() => removeTree(tmp));
});

test("P0-3b: an intentionally empty registry keeps its sentinel and never resurrects .bak sessions", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-registry-empty-sentinel-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const registryFile = path.join(homeDir, "sessions.jsonl");
  const backupFile = path.join(homeDir, "sessions.jsonl.bak");
  fs.writeFileSync(registryFile, `${JSON.stringify({ type: "registry_meta", version: 1, empty: true })}\n`);
  fs.writeFileSync(backupFile, `${sessionRecord("s_deleted_persona", "Deleted Persona", workDir)}\n`);

  const ctrl = await openControl(homeDir, { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") });
  t.after(async () => {
    ctrl.client.close();
    await stopDaemon(homeDir);
  });
  assert.equal(ctrl.sessions.has("s_deleted_persona"), false, "a deleted session must not come back from .bak");
  const registry = fs.readFileSync(registryFile, "utf8");
  assert.match(registry, /"registry_meta"/, "an empty snapshot keeps the intentional-empty sentinel");
  assert.doesNotMatch(registry, /s_deleted_persona/);
  t.after(() => removeTree(tmp));
});

test("P0-3b: removing the last session writes the empty sentinel and a restart does not resurrect it from .bak", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-registry-prune-empty-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const env = { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") };
  const registryFile = path.join(homeDir, "sessions.jsonl");
  const backupFile = path.join(homeDir, "sessions.jsonl.bak");

  const ctrl = await openControl(homeDir, env);
  t.after(async () => {
    ctrl.client.close();
    await stopDaemon(homeDir);
  });
  const created = await ctrl.call("start_session", { input: { title: "About To Delete", cwd: workDir, agentId: "pi" } });
  const sessionId = created.session.id;
  await waitFor(() => fs.existsSync(registryFile) && fs.readFileSync(registryFile, "utf8").includes(sessionId));
  // The last-known-good copy still remembers the session about to be deleted.
  fs.copyFileSync(registryFile, backupFile);
  await ctrl.call("remove", { sessionId });
  await waitFor(() => ctrl.sessions.has(sessionId) === false);

  await ctrl.call("shutdown_now");
  await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")));
  ctrl.client.close();
  const registry = fs.readFileSync(registryFile, "utf8");
  assert.match(registry, /"registry_meta"/, "an emptied registry is marked intentionally empty");
  assert.doesNotMatch(registry, new RegExp(sessionId), "the shutdown snapshot carries no deleted session");

  const restarted = await openControl(homeDir, env);
  t.after(async () => {
    restarted.client.close();
    await stopDaemon(homeDir);
  });
  assert.equal(restarted.sessions.has(sessionId), false, "the deleted session must not come back from .bak");
  t.after(() => removeTree(tmp));
});
