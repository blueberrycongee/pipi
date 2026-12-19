import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectDaemon } from "./daemon-client.mjs";

/** A boot-time agent probe can still be writing its cache while a daemon test
 *  tears down; remove once it has settled instead of racing the child. */
const removeTmp = async (dir) => {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== "ENOTEMPTY" && error.code !== "EBUSY") throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
};


const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = path.join(__dirname, "..", "dev", "fake-acp.mjs");

const PROBE_BINARIES = [
  "pi",
  "claude",
  "codex",
  "devin",
  "cursor-agent",
  "opencode",
  "gemini",
  "copilot",
  "grok",
  "goose",
  "kimi",
  "qwen",
  "mcode",
  "minimax-code",
  "qodercli",
  "qoder",
  "dsh",
  "agy",
  "agy_acp_server",
  "hermes",
  "kiro-cli",
  "kiro",
  "droid",
  "amp-acp",
];

function writeProbeBin(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of PROBE_BINARIES) fs.writeFileSync(path.join(dir, name), "#!/bin/sh\necho test-version\n", { mode: 0o755 });
}

function writeMockPi(dir) {
  const file = path.join(dir, "mock-pi-host-test.mjs");
  const sessionFile = path.join(dir, "mock-pi-session.jsonl");
  fs.writeFileSync(sessionFile, "");
  const code = `#!/usr/bin/env node
let buf = "";
process.stdin.setEncoding("utf8");
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
function answer(cmd, text) {
  const user = { role: "user", content: text, timestamp: Date.now() };
  const assistant = { role: "assistant", content: [{ type: "text", text: "pi:" + text }], stopReason: "stop", timestamp: Date.now() };
  emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: user });
  emit({ type: "message_end", message: user });
  emit({ type: "message_start", message: assistant });
  emit({ type: "message_end", message: assistant });
  emit({ type: "turn_end" });
  emit({ type: "agent_end", willRetry: false });
  emit({ type: "agent_settled" });
}
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "prompt") {
      answer(cmd, String(cmd.message || ""));
    } else if (cmd.type === "get_state") {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { sessionFile: ${JSON.stringify(sessionFile)}, model: { id: "mock", provider: "mock", input: ["text"] }, thinkingLevel: "medium" } });
    } else {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
`;
  fs.writeFileSync(file, code, { mode: 0o755 });
  return file;
}

async function openControl(t, home, envOverrides = {}) {
  const probeBin = path.join(path.dirname(home), "probe-bin");
  writeProbeBin(probeBin);
  const controlledEnv = {
    PATH: `${probeBin}:/usr/bin:/bin`,
    PIPI_LOGIN_PATH: `${probeBin}:/usr/bin:/bin`,
    ...envOverrides,
  };
  const saved = {};
  for (const [key, value] of Object.entries(controlledEnv)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  let client;
  try {
    client = await connectDaemon({ home, kind: "ui", timeoutMs: 10_000 });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const events = [];
  const sessions = new Map();
  const pending = new Map();
  let seq = 0;
  let helloResolve;
  const hello = new Promise((resolve) => (helloResolve = resolve));
  client.onLine((msg) => {
    events.push(msg);
    if (msg.type === "hello") {
      for (const session of msg.sessions ?? []) sessions.set(session.id, session);
      helloResolve(msg);
      return;
    }
    if ((msg.type === "session" || msg.type === "attach_start") && msg.session && !msg.id) sessions.set(msg.session.id, msg.session);
    if (msg.type === "session_removed" && msg.sessionId) sessions.delete(msg.sessionId);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await hello;
  const call = (type, args = {}) => {
    const id = `h${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  const waitUntil = async (pred, timeoutMs = 9_000, label = "condition") => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await pred();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const daemonPid = () => JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
  t.after(async () => {
    client.close();
    try {
      process.kill(daemonPid(), "SIGTERM");
    } catch {}
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        process.kill(daemonPid(), 0);
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  });
  return { client, call, events, sessions, waitUntil, daemonPid };
}

function configureAgents(ctrl, mockPi) {
  return ctrl.call("config", {
    agents: [
      { id: "pi", name: "Pi", driver: "pi", binaryPath: mockPi, available: true, enabled: true, supportedRuntimeModes: ["full-access"] },
      {
        id: "fake",
        name: "Fake",
        driver: "acp",
        customAgent: { id: "fake", name: "Fake", command: process.execPath, args: [FAKE_ACP] },
        available: true,
        enabled: true,
        supportedRuntimeModes: ["full-access"],
      },
    ],
    allowAgentTools: true,
    worktreeDefault: false,
  });
}

async function childProcessRows(pid) {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,command="]);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match ? { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] } : undefined;
    })
    .filter((row) => row && row.ppid === pid);
}

const hostRows = async (pid) => (await childProcessRows(pid)).filter((row) => row.command.includes("external-bridge-host.mjs"));
const isolatedRows = async (pid) => (await childProcessRows(pid)).filter((row) => row.command.includes("external-agent.mjs"));

function fakeSessionSpec(cwd) {
  return { cwd, agentId: "fake", agentName: "Fake", driver: "acp", runtimeMode: "full-access" };
}

function sendPrompt(ctrl, sessionId, id, message) {
  ctrl.client.send({ type: "in", sessionId, line: JSON.stringify({ id, type: "prompt", message }) });
}

function settledEvents(ctrl, sessionId) {
  return ctrl.events.filter((event) => event.type === "out" && event.sessionId === sessionId && typeof event.line === "string" && event.line.includes('"agent_settled"')).length;
}

test("shared external bridge host multiplexes concurrent sessions with no cross-talk", async (t) => {
  const tmp = tempDir("pipi-host-mux-");
  const home = path.join(tmp, "home");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const mockPi = writeMockPi(tmp);
  const ctrl = await openControl(t, home, {
    HOME: tmp,
    PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
    PIPI_EXTERNAL_HOST_IDLE_MS: "700",
    PIPI_DAEMON_POOL_LIMIT: "0",
  });
  t.after(() => removeTmp(tmp));
  await configureAgents(ctrl, mockPi);

  const attached = await Promise.all([0, 1, 2, 3].map((index) => ctrl.call("attach", { session: fakeSessionSpec(cwd) })));
  const ids = attached.map((reply) => reply.session.id);
  ids.forEach((sid, index) => sendPrompt(ctrl, sid, `p${index}`, `echo token-${index}`));
  await ctrl.waitUntil(() => ids.every((sid, index) => settledEvents(ctrl, sid) >= 1), 9000, "all external sessions to settle");

  for (const [index, sid] of ids.entries()) {
    const read = await ctrl.call("tool", { name: "session_read", args: { session: sid, verbose: true } });
    const wire = JSON.stringify(read.result.messages ?? []);
    assert.equal(wire.includes(`token-${index}`), true, `session ${index} lost its own prompt`);
    for (const other of [0, 1, 2, 3].filter((n) => n !== index)) {
      assert.equal(wire.includes(`token-${other}`), false, `session ${index} saw token-${other}`);
    }
  }

  const hosts = await hostRows(ctrl.daemonPid());
  assert.equal(hosts.length, 1, `expected one shared host, got ${JSON.stringify(hosts)}`);
  assert.equal((await isolatedRows(ctrl.daemonPid())).length, 0, "isolated external-agent wrappers stayed in use");
});

test("SIGKILLing the shared host fails only external sessions; pi survives and the next external run starts a fresh host", async (t) => {
  const tmp = tempDir("pipi-host-crash-");
  const home = path.join(tmp, "home");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const mockPi = writeMockPi(tmp);
  const ctrl = await openControl(t, home, {
    HOME: tmp,
    PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
    PIPI_EXTERNAL_HOST_IDLE_MS: "700",
    PIPI_DAEMON_POOL_LIMIT: "0",
  });
  t.after(() => removeTmp(tmp));
  await configureAgents(ctrl, mockPi);

  const external = (await ctrl.call("attach", { session: fakeSessionSpec(cwd) })).session;
  const pi = (await ctrl.call("attach", { session: { cwd, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" } })).session;
  sendPrompt(ctrl, external.id, "tick1", "tick for me");
  await ctrl.waitUntil(() => ctrl.sessions.get(external.id)?.status === "working", 6000, "external session to work");
  const beforeHosts = await hostRows(ctrl.daemonPid());
  assert.equal(beforeHosts.length, 1);
  process.kill(beforeHosts[0].pid, "SIGKILL");

  await ctrl.waitUntil(() => ctrl.sessions.get(external.id)?.status === "failed", 7000, "external session failure state");
  assert.equal(ctrl.sessions.get(pi.id)?.loaded, true, "pi session was unloaded by the external host crash");
  assert.doesNotThrow(() => process.kill(ctrl.daemonPid(), 0), "daemon died with its bridge host");
  sendPrompt(ctrl, pi.id, "pi-after", "after crash");
  await ctrl.waitUntil(() => settledEvents(ctrl, pi.id) >= 1, 6000, "pi turn after bridge host crash");

  await ctrl.call("send", { sessionId: external.id, message: "echo recovered" });
  await ctrl.waitUntil(async () => {
    const hosts = await hostRows(ctrl.daemonPid());
    return hosts.length === 1 && hosts[0].pid !== beforeHosts[0].pid && ctrl.sessions.get(external.id)?.loaded === true;
  }, 8000, "replacement bridge host");
  await ctrl.waitUntil(() => settledEvents(ctrl, external.id) >= 1, 9000, "recovered external turn");
});

test("PIPI_ISOLATED_EXTERNAL_BRIDGE=1 keeps the one-process-per-session escape hatch", async (t) => {
  const tmp = tempDir("pipi-host-isolated-");
  const home = path.join(tmp, "home");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const mockPi = writeMockPi(tmp);
  const ctrl = await openControl(t, home, {
    HOME: tmp,
    PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
    PIPI_ISOLATED_EXTERNAL_BRIDGE: "1",
    PIPI_DAEMON_POOL_LIMIT: "0",
  });
  t.after(() => removeTmp(tmp));
  await configureAgents(ctrl, mockPi);
  await ctrl.call("attach", { session: fakeSessionSpec(cwd) });
  await ctrl.waitUntil(async () => (await isolatedRows(ctrl.daemonPid())).length === 1, 5000, "isolated external bridge");
  assert.equal((await hostRows(ctrl.daemonPid())).length, 0, "shared host started despite the escape hatch");
});

test("sessions.jsonl compacts itself at runtime after crossing the append threshold", async (t) => {
  const tmp = tempDir("pipi-registry-compact-");
  const home = path.join(tmp, "home");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const mockPi = writeMockPi(tmp);
  const ctrl = await openControl(t, home, {
    HOME: tmp,
    PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
    PIPI_REGISTRY_COMPACT_LINES: "3",
    PIPI_DAEMON_POOL_LIMIT: "0",
  });
  t.after(() => removeTmp(tmp));
  await configureAgents(ctrl, mockPi);
  const count = 8;
  for (let index = 0; index < count; index++) {
    await ctrl.call("start_session", { input: { cwd, agentId: "fake", title: `compact ${index}`, runtimeMode: "full-access" } });
  }
  const registry = path.join(home, "sessions.jsonl");
  await ctrl.waitUntil(
    () => {
      if (!fs.existsSync(registry)) return false;
      const lines = fs.readFileSync(registry, "utf8").split("\n").filter(Boolean);
      return lines.length <= count + 3 && lines.every((line) => {
        try {
          const record = JSON.parse(line);
          return record.type === "session" || record.type === "queue";
        } catch {
          return false;
        }
      });
    },
    6000,
    "runtime registry compaction",
  );
});


test("one malformed session is isolated inside the host, siblings continue, and the empty host idles out", async (t) => {
  const tmp = tempDir("pipi-host-isolation-");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const host = spawn(process.execPath, [path.join(__dirname, "external-bridge-host.mjs")], {
    env: { ...process.env, PIPI_EXTERNAL_HOST_IDLE_MS: "250", PIPI_HOME: path.join(tmp, "pipi"), PI_CODING_AGENT_DIR: path.join(tmp, "agent"), HOME: tmp },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => {
    try {
      host.kill("SIGKILL");
    } catch {}
  });
  t.after(() => removeTmp(tmp));
  const frames = [];
  let outBuf = "";
  host.stdout.setEncoding("utf8");
  host.stdout.on("data", (chunk) => {
    outBuf += chunk;
    for (let at = outBuf.indexOf("\n"); at >= 0; at = outBuf.indexOf("\n")) {
      const line = outBuf.slice(0, at);
      outBuf = outBuf.slice(at + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  const send = (frame) => host.stdin.write(`${JSON.stringify(frame)}\n`);
  send({ op: "open", sessionId: "bad", config: { cwd: {}, agentId: "fake", driver: "acp" } });
  send({
    op: "open",
    sessionId: "good",
    config: {
      cwd,
      agentId: "fake",
      driver: "acp",
      runtimeMode: "full-access",
      customAgent: { id: "fake", name: "Fake", command: process.execPath, args: [FAKE_ACP] },
    },
  });
  send({ op: "in", sessionId: "good", line: JSON.stringify({ id: "p", type: "prompt", message: "echo direct-host" }) });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const badExit = frames.find((frame) => frame.type === "exit" && frame.sessionId === "bad");
    const goodSettled = frames.some((frame) => frame.type === "out" && frame.sessionId === "good" && frame.line?.includes('"agent_settled"'));
    if (badExit && goodSettled) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(frames.some((frame) => frame.type === "err" && frame.sessionId === "bad"), "bad session failure was not attributed");
  assert.ok(frames.some((frame) => frame.type === "exit" && frame.sessionId === "bad"), "bad session did not exit alone");
  assert.equal(frames.some((frame) => frame.type === "exit" && frame.sessionId === "good"), false, "sibling exited with the bad session");
  assert.ok(frames.some((frame) => frame.type === "out" && frame.sessionId === "good" && frame.line?.includes('"agent_settled"')), "sibling did not finish");

  send({ op: "close", sessionId: "good" });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("host did not idle out")), 3000);
    host.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
});


test("an open during the idle countdown cancels host exit and carries an opened acknowledgement", async (t) => {
  const tmp = tempDir("pipi-host-idle-cancel-");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const host = spawn(process.execPath, [path.join(__dirname, "external-bridge-host.mjs")], {
    env: { ...process.env, PIPI_BRIDGE_IDLE_EXIT_MS: "220", PIPI_EXTERNAL_HOST_IDLE_MS: "", PIPI_HOME: path.join(tmp, "pipi"), PI_CODING_AGENT_DIR: path.join(tmp, "agent"), HOME: tmp },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => {
    try {
      host.kill("SIGKILL");
    } catch {}
  });
  t.after(() => removeTmp(tmp));
  let exited = false;
  host.once("exit", () => {
    exited = true;
  });
  const frames = [];
  let outBuf = "";
  host.stdout.setEncoding("utf8");
  host.stdout.on("data", (chunk) => {
    outBuf += chunk;
    for (let at = outBuf.indexOf("\n"); at >= 0; at = outBuf.indexOf("\n")) {
      const line = outBuf.slice(0, at);
      outBuf = outBuf.slice(at + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  const send = (frame) => host.stdin.write(`${JSON.stringify(frame)}\n`);

  await new Promise((resolve) => setTimeout(resolve, 120));
  send({
    op: "open",
    sessionId: "late",
    config: {
      cwd,
      agentId: "fake",
      driver: "acp",
      runtimeMode: "full-access",
      customAgent: { id: "fake", name: "Fake", command: process.execPath, args: [FAKE_ACP] },
    },
  });
  const deadline = Date.now() + 3000;
  while (!frames.some((frame) => frame.type === "opened" && frame.sessionId === "late") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(frames.some((frame) => frame.type === "opened" && frame.sessionId === "late"), "host never acknowledged the open");
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(exited, false, "the old idle timer fired after a new session cancelled it");

  send({ op: "close", sessionId: "late" });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("host did not idle out after its last session closed")), 3000);
    host.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
});

test("the daemon transparently relaunches an idle-exited shared host for the next external turn", async (t) => {
  const tmp = tempDir("pipi-host-relaunch-");
  const home = path.join(tmp, "home");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const mockPi = writeMockPi(tmp);
  const ctrl = await openControl(t, home, {
    HOME: tmp,
    PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
    PIPI_BRIDGE_IDLE_EXIT_MS: "150",
    PIPI_DAEMON_POOL_LIMIT: "0",
  });
  t.after(() => removeTmp(tmp));
  await configureAgents(ctrl, mockPi);

  const external = (await ctrl.call("attach", { session: fakeSessionSpec(cwd) })).session;
  await ctrl.waitUntil(async () => (await hostRows(ctrl.daemonPid())).length === 1, 5000, "initial shared host");
  await ctrl.call("kill", { sessionId: external.id });
  await ctrl.waitUntil(() => ctrl.sessions.get(external.id)?.loaded === false, 5000, "external session unload");
  await ctrl.waitUntil(async () => (await hostRows(ctrl.daemonPid())).length === 0, 5000, "empty shared host to idle out");

  await ctrl.call("send", { sessionId: external.id, message: "echo after idle relaunch" });
  await ctrl.waitUntil(async () => (await hostRows(ctrl.daemonPid())).length === 1, 6000, "relaunched shared host");
  await ctrl.waitUntil(() => settledEvents(ctrl, external.id) >= 1, 9000, "turn after idle host relaunch");
  const read = await ctrl.call("tool", { name: "session_read", args: { session: external.id, verbose: true } });
  assert.equal(JSON.stringify(read.result.messages ?? []).includes("after idle relaunch"), true, "first post-relaunch message was lost");
});


test("stale bridge generations cannot close or write into a replacement session", async (t) => {
  const tmp = tempDir("pipi-host-instance-fencing-");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const host = spawn(process.execPath, [path.join(__dirname, "external-bridge-host.mjs")], {
    env: { ...process.env, PIPI_BRIDGE_IDLE_EXIT_MS: "0", PIPI_EXTERNAL_HOST_IDLE_MS: "", PIPI_HOME: path.join(tmp, "pipi"), PI_CODING_AGENT_DIR: path.join(tmp, "agent"), HOME: tmp },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => {
    try {
      host.kill("SIGKILL");
    } catch {}
  });
  t.after(() => removeTmp(tmp));
  const frames = [];
  let outBuf = "";
  host.stdout.setEncoding("utf8");
  host.stdout.on("data", (chunk) => {
    outBuf += chunk;
    for (let at = outBuf.indexOf("\n"); at >= 0; at = outBuf.indexOf("\n")) {
      const line = outBuf.slice(0, at);
      outBuf = outBuf.slice(at + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  const send = (frame) => host.stdin.write(`${JSON.stringify(frame)}\n`);
  const config = {
    cwd,
    agentId: "fake",
    driver: "acp",
    runtimeMode: "full-access",
    customAgent: { id: "fake", name: "Fake", command: process.execPath, args: [FAKE_ACP] },
  };
  const waitFrame = async (pred, label) => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const hit = frames.find(pred);
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  send({ op: "open", sessionId: "s", instanceId: 1, config });
  const opened1 = await waitFrame((frame) => frame.type === "opened" && frame.sessionId === "s" && frame.instanceId === 1, "first generation open");
  assert.equal(opened1.instanceId, 1);
  send({ op: "open", sessionId: "s", instanceId: 2, config });
  const replaced = await waitFrame((frame) => frame.type === "exit" && frame.sessionId === "s" && frame.instanceId === 1, "old generation exit");
  assert.equal(replaced.signal, "SIGKILL");
  const opened2 = await waitFrame((frame) => frame.type === "opened" && frame.sessionId === "s" && frame.instanceId === 2, "replacement generation open");
  assert.equal(opened2.instanceId, 2);

  const before = frames.length;
  send({ op: "close", sessionId: "s", instanceId: 1, force: true, signal: "SIGKILL" });
  send({ op: "in", sessionId: "s", instanceId: 1, line: JSON.stringify({ id: "stale", type: "get_state" }) });
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(frames.slice(before).some((frame) => frame.type === "exit" && frame.instanceId === 2), false, "a stale close killed the replacement");
  assert.equal(frames.slice(before).some((frame) => frame.type === "out" && String(frame.line || "").includes('"stale"')), false, "a stale input reached the replacement");

  send({ op: "close", sessionId: "s", instanceId: 2, force: true });
  const exit2 = await waitFrame((frame) => frame.type === "exit" && frame.sessionId === "s" && frame.instanceId === 2, "current generation close");
  assert.equal(exit2.instanceId, 2);
});

test("a message written in the POSIX idle-eviction window survives the external host restart", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group eviction window");
    return;
  }
  const tmp = tempDir("pipi-host-eviction-");
  const home = path.join(tmp, "home");
  const cwd = path.join(tmp, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const mockPi = writeMockPi(tmp);
  const ctrl = await openControl(t, home, {
    HOME: tmp,
    PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
    PIPI_EXTERNAL_HOST_IDLE_MS: "700",
    PIPI_DAEMON_POOL_LIMIT: "0",
  });
  t.after(() => removeTmp(tmp));
  await configureAgents(ctrl, mockPi);
  const sessionId = (await ctrl.call("attach", { session: fakeSessionSpec(cwd) })).session.id;
  await ctrl.call("send", { sessionId, message: "echo eviction-warm" });
  await ctrl.waitUntil(() => settledEvents(ctrl, sessionId) >= 1, 9000, "warm external turn");

  // The two control frames are written back-to-back: the send is handled while
  // killProcess has ended stdin/SIGTERM'd the group but before the child exit
  // event can clear loaded/exitExpected.
  const killReply = ctrl.call("kill", { sessionId });
  const sendReply = ctrl.call("send", { sessionId, message: "echo eviction-survivor" });
  await killReply;
  const sent = await sendReply;
  assert.equal(sent.queued, true);
  assert.equal(sent.delivery, "reviving");
  await ctrl.waitUntil(() => settledEvents(ctrl, sessionId) >= 2, 15_000, "surviving external turn");
  const read = await ctrl.call("tool", { name: "session_read", args: { session: sessionId, verbose: true } });
  assert.ok(JSON.stringify(read.result.messages ?? []).includes("eviction-survivor"), `surviving prompt was lost: ${JSON.stringify(read.result.messages ?? [])}`);
  assert.ok(!read.result.lastAnswer?.includes("was stopped"), `revived prompt was falsely reported stopped: ${read.result.lastAnswer}`);
});
