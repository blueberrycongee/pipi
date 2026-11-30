import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectDaemon } from "./daemon-client.mjs";

function writeSyncMockAgent(dir) {
  const scriptPath = path.join(dir, "mock-pi.mjs");
  const sessionDir = path.join(dir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const sessionFile = path.join(${JSON.stringify(sessionDir)}, \`sess-\${process.pid}.jsonl\`);
const messages = [];
function save() {
  fs.writeFileSync(sessionFile, messages.map((message) => JSON.stringify({ type: "message", message })).join("\\n") + "\\n");
}
function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
save();
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let at = buf.indexOf("\\n");
  while (at !== -1) {
    const line = buf.slice(0, at).replace(/\\r$/, "");
    buf = buf.slice(at + 1);
    at = buf.indexOf("\\n");
    if (!line) continue;
    let cmd;
    try { cmd = JSON.parse(line); } catch { continue; }
    if (cmd.type === "extension_ui_response") continue;
    if (cmd.type === "get_state") {
      emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: {
        sessionId: path.basename(sessionFile, ".jsonl"), sessionFile, isStreaming: false, isCompacting: false,
        messageCount: messages.length, pendingMessageCount: 0, thinkingLevel: "medium",
        steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true,
        model: { id: "mock-1", name: "Mock 1", api: "mock", provider: "mock", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      } });
      continue;
    }
    if (cmd.type === "get_messages") {
      emit({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages } });
      continue;
    }
    if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
      const text = String(cmd.message ?? "");
      const user = { role: "user", content: text, timestamp: Date.now() };
      const assistant = { role: "assistant", content: [{ type: "text", text: \`echo:\${text}\` }], stopReason: "stop", timestamp: Date.now() };
      messages.push(user, assistant);
      save();
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
      emit({ type: "agent_start" });
      emit({ type: "turn_start" });
      emit({ type: "message_start", message: user });
      emit({ type: "message_end", message: user });
      emit({ type: "message_start", message: assistant });
      emit({ type: "message_end", message: assistant });
      emit({ type: "turn_end" });
      emit({ type: "agent_end", willRetry: false });
      emit({ type: "agent_settled", aborted: false });
      continue;
    }
    emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
  }
});
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

async function openControl(homeDir, connectOptions = {}, envOverrides = {}) {
  const saved = {};
  for (const [key, value] of Object.entries(envOverrides)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  let client;
  try {
    client = await connectDaemon({ home: homeDir, ...connectOptions });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  let reqSeq = 0;
  const pending = new Map();
  const events = [];
  const sessions = new Map();
  let helloResolve;
  const helloPromise = new Promise((resolve) => (helloResolve = resolve));
  let hello;
  client.onLine((msg) => {
    events.push(msg);
    if (msg.type === "hello" && !hello) {
      hello = msg;
      for (const session of msg.sessions || []) sessions.set(session.id, session);
      helloResolve(msg);
      return;
    }
    if (msg.type === "session" && msg.session && !msg.id) sessions.set(msg.session.id, msg.session);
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
    const id = `t_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  const waitUntil = async (pred, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await pred();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("Timed out waiting for condition");
  };
  return { client, call, events, sessions, waitUntil, hello };
}

async function configureMockAgent(ctrl, mockBin) {
  await ctrl.call("config", {
    agents: [{
      id: "pi",
      name: "Pi",
      driver: "pi",
      available: true,
      enabled: true,
      binaryPath: mockBin,
      models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text"] }],
      supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      supportsWorktree: false,
    }],
    overrides: { pi: { binaryPath: mockBin } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });
}

function cleanupDaemon(t, homeDir, clients) {
  t.after(async () => {
    for (const client of clients) client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
}

async function startSyncDaemon(t, prefix, connectOptions = {}, envOverrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeSyncMockAgent(tmp);
  const ctrl = await openControl(homeDir, connectOptions, envOverrides);
  cleanupDaemon(t, homeDir, [ctrl.client]);
  await configureMockAgent(ctrl, mockBin);
  return { tmp, homeDir, workDir, mockBin, ctrl };
}

const sessionSpec = (workDir) => ({
  cwd: workDir,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  worktree: false,
});

test("sync events annotate broadcasts, resume incrementally with heldIds, and read-only scope is enforced per RPC", async (t) => {
  const { ctrl, homeDir, workDir } = await startSyncDaemon(t, "pipi-sync-test-");
  assert.equal(ctrl.hello.clientScope, "full-control");
  assert.equal(typeof ctrl.hello.sync.epoch, "string");
  assert.deepEqual(ctrl.hello.sync.cursor, { epoch: ctrl.hello.sync.epoch, seq: 0 });

  const observer = await openControl(homeDir, { clientScope: "read-only", syncEvents: true });
  t.after(() => observer.client.close());
  assert.equal(observer.hello.clientScope, "read-only");
  assert.equal(observer.hello.sync.epoch, ctrl.hello.sync.epoch);

  const attached = await ctrl.call("attach", { session: sessionSpec(workDir) });
  const sid = attached.session.id;
  const sessionSync = await observer.waitUntil(() => observer.events.find((msg) => msg.type === "sync_event" && msg.event?.kind === "session" && msg.event.sessionId === sid));
  const sessionFrame = observer.events.find((msg) => msg.type === "session" && msg.session?.id === sid && !msg.id);
  assert.equal(sessionFrame.epoch, sessionSync.event.epoch);
  assert.equal(sessionFrame.seq, sessionSync.event.seq);
  assert.equal(sessionFrame.eventId, sessionSync.event.id);

  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "prompt-1", type: "prompt", message: "hello sync" }) });
  const outputSync = await observer.waitUntil(() => observer.events.find((msg) => msg.type === "sync_event" && msg.event?.kind === "message" && msg.event.sessionId === sid));
  assert.equal(outputSync.event.payload.recordType, "message_start");
  assert.equal(typeof outputSync.event.payload.line, "string");
  const outFrame = await ctrl.waitUntil(() => ctrl.events.find((msg) => msg.type === "out" && msg.sessionId === sid && msg.line?.includes('"message_start"')));
  assert.equal(outFrame.epoch, ctrl.hello.sync.epoch);
  assert.equal(typeof outFrame.seq, "number");
  assert.match(outFrame.eventId, /^e_/);

  const base = 0;
  const resumed = await observer.call("sync_resume", { epoch: ctrl.hello.sync.epoch, lastSeq: base, generation: 7 });
  assert.equal(resumed.type, "sync_resume");
  assert.equal(resumed.horizonReset, false);
  assert.equal(resumed.generation, 7);
  assert.equal(resumed.cursor.epoch, ctrl.hello.sync.epoch);
  assert.ok(resumed.cursor.seq >= outputSync.event.seq);
  assert.ok(resumed.events.some((event) => event.id === sessionSync.event.id));
  assert.ok(resumed.events.every((event, index, all) => index === 0 || event.seq > all[index - 1].seq));

  const held = await observer.call("sync_resume", {
    epoch: ctrl.hello.sync.epoch,
    lastSeq: base,
    heldIds: [sessionSync.event.id],
  });
  assert.equal(held.horizonReset, false);
  assert.ok(!held.events.some((event) => event.id === sessionSync.event.id));
  assert.equal(held.cursor.seq, resumed.cursor.seq);

  const tooMany = await observer.call("sync_resume", { epoch: ctrl.hello.sync.epoch, lastSeq: base, limit: 1 });
  assert.equal(tooMany.horizonReset, true);
  assert.equal(tooMany.reason, "too_many");
  assert.deepEqual(tooMany.events, []);

  const epochReset = await observer.call("sync_resume", { epoch: "e_previous_generation", lastSeq: 1 });
  assert.equal(epochReset.horizonReset, true);
  assert.equal(epochReset.reason, "epoch_changed");
  assert.equal(epochReset.epoch, ctrl.hello.sync.epoch);

  await observer.call("list");
  await observer.call("tool", { name: "session_read", args: { session: sid, verbose: true } });
  await assert.rejects(observer.call("in", { sessionId: sid, line: "{}" }), /requires full-control/);
  await assert.rejects(observer.call("attach", { session: sessionSpec(workDir) }), /requires full-control/);
  await assert.rejects(observer.call("stop", { sessionId: sid }), /requires full-control/);
  await assert.rejects(observer.call("set_runtime_mode", { sessionId: sid, mode: "full-access" }), /requires full-control/);
  await assert.rejects(observer.call("tool", { name: "session_send", args: { session: sid, message: "no" } }), /requires full-control/);
  await assert.rejects(observer.call("shutdown_now"), /requires full-control/);
});

test("small rings report too_old, and malformed or unknown scopes fail closed at hello", async (t) => {
  const { ctrl, homeDir, workDir } = await startSyncDaemon(t, "pipi-sync-ring-", {}, { PIPI_SYNC_LOG_CAPACITY: "4" });
  const attached = await ctrl.call("attach", { session: sessionSpec(workDir) });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "prompt-1", type: "prompt", message: "overflow" }) });
  await ctrl.waitUntil(() => ctrl.events.some((msg) => msg.type === "out" && msg.line?.includes("agent_settled")));

  const reset = await ctrl.call("sync_resume", { epoch: ctrl.hello.sync.epoch, lastSeq: 0 });
  assert.equal(reset.horizonReset, true);
  assert.equal(reset.reason, "too_old");
  assert.equal(reset.cursor.epoch, ctrl.hello.sync.epoch);

  const instancePath = path.join(homeDir, "daemon.json");
  const beforeReadOnly = JSON.parse(fs.readFileSync(instancePath, "utf8"));
  fs.writeFileSync(instancePath, JSON.stringify({ ...beforeReadOnly, fingerprint: "stale-before-read-only" }, null, 2), { mode: 0o600 });
  const readOnly = await openControl(homeDir, { clientScope: "read-only" });
  t.after(() => readOnly.client.close());
  assert.equal(readOnly.hello.clientScope, "read-only");
  const afterReadOnly = JSON.parse(fs.readFileSync(instancePath, "utf8"));
  assert.equal(afterReadOnly.pid, beforeReadOnly.pid, "a read-only client must not probe or recycle a stale daemon");
  assert.equal(afterReadOnly.fingerprint, "stale-before-read-only");
  assert.doesNotThrow(() => process.kill(beforeReadOnly.pid, 0));

  const instance = JSON.parse(fs.readFileSync(instancePath, "utf8"));
  const greeting = await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: instance.controlPort });
    let buf = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timed out waiting for invalid-scope error"));
    }, 3000);
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ type: "hello", token: instance.token, clientScope: "admin" })}\n`);
    });
    socket.on("data", (chunk) => {
      buf += chunk;
      const at = buf.indexOf("\n");
      if (at === -1) return;
      clearTimeout(timer);
      socket.destroy();
      resolve(JSON.parse(buf.slice(0, at)));
    });
    socket.on("error", reject);
  });
  assert.equal(greeting.type, "error");
  assert.match(greeting.error, /unknown clientScope/);
});
