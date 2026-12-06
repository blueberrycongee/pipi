// Account-owned Super Agent E2EE mesh acceptance:
// 1. Cross-host Super Agent summary aggregation (`coat`, `avatar`/`avatarHash`,
//    `description`, `lastPreview`, and child `activeSubtasks`/`blockedSubtasks`/
//    `failedSubtasks`/`totalUnread`) plus `aggregateAccountSuperAgents` ordering.
// 2. Computer A <-> Computer B same-account delegated mesh: cross-device
//    `sessions_list({ device: "all", personaOnly: true })`, direct
//    `session_send({ device, personaId })` auto-wake (`ensurePersonaSession`),
//    and `session_read({ device, personaId })`, while keeping the cloud relay
//    free of plaintext previews and private keys.
// 3. S1/S2 security boundaries: `read-only` scope blocks remote Super Agent
//    writes while permitting reads; revocation tombstones fail closed.
//
//   node --test dev/account-superagent-mesh.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { aggregateAccountSuperAgents, normalizeRemoteSessionSummary } from "../remote/super-agents.ts";
import { connectDaemon } from "../sidecar/daemon-client.mjs";
import { pairPeer } from "../sidecar/mesh-client.mjs";
import { RemoteHostControl } from "../sidecar/remote-host-client.mjs";
import { clientConnect, createPacketQueue, meshDelegatedDeviceId, ReliableSession } from "../sidecar/remote-protocol.mjs";
import { startCloudServer } from "./cloud-test-server.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CODE = "TESTC0DE2345";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const children = [];
const controls = [];
const daemonHomes = [];
const tempDirs = [];

async function stopDaemonHome(home) {
  let pid;
  try {
    const info = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    if (Number.isInteger(info?.pid) && info.pid > 0) pid = info.pid;
  } catch {
    return;
  }
  if (!pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(40);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

async function cleanupAll() {
  for (const control of controls.splice(0)) {
    try {
      control.close?.();
    } catch {}
    try {
      control.detach?.();
    } catch {}
  }
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  await Promise.all(daemonHomes.splice(0).map((home) => stopDaemonHome(home)));
  await sleep(120);
  for (const dir of tempDirs.splice(0)) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
      if (!fs.existsSync(dir)) break;
      await sleep(50);
    }
  }
}

after(cleanupAll);

function jsonChild(args, env) {
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), ...args], {
    env: {
      ...process.env,
      PIPI_MOBILE_BETA: "1",
      PIPI_REMOTE_TEST_CODE: CODE,
      PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"),
      PIPI_TRUST_SYNC_MS: "250",
      PIPI_MESH_RETRY_MS: "100",
      PIPI_MESH_RETRY_CAP_MS: "500",
      PIPI_MESH_DELEGATED_SYNC_MS: "300",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const lines = [];
  const waiting = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const at = waiting.findIndex((waiter) => waiter.match(event));
      if (at >= 0) waiting.splice(at, 1)[0].resolve(event);
      else lines.push(event);
    }
  });
  return {
    child,
    next(type, matchExtra = () => true, ms = 10_000) {
      const match = (event) => event.type === type && matchExtra(event);
      const at = lines.findIndex(match);
      if (at >= 0) return Promise.resolve(lines.splice(at, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} event`)), ms);
        waiting.push({ match, resolve: (event) => (clearTimeout(timer), resolve(event)) });
      });
    },
  };
}

async function daemonOp(daemon, type, payload = {}, timeoutMs = 15_000) {
  const id = `t${Math.random().toString(36).slice(2)}`;
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`daemon did not answer ${type}`)), timeoutMs);
    const onLine = (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      daemon.removeLineHandler?.(onLine);
      if (msg.type === "error") reject(new Error(msg.error));
      else resolve(msg.result ?? msg);
    };
    daemon.onLine(onLine);
  });
  daemon.send({ id, type, ...payload });
  return result;
}

async function daemonTool(daemon, name, args = {}, timeoutMs = 15_000) {
  return daemonOp(daemon, "tool", { name, args }, timeoutMs);
}

async function waitFor(fn, label, timeoutMs = 12_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
}

async function startNode(name, { cloud, env = {} } = {}) {
  const preferredPort = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `pipi-account-mesh-${name}-`));
  tempDirs.push(dataDir);
  const workspace = path.join(dataDir, "project");
  const daemonHome = path.join(dataDir, "daemon");
  daemonHomes.push(daemonHome);
  fs.mkdirSync(workspace, { recursive: true });
  const host = jsonChild([JSON.stringify({ dataDir, port: preferredPort, name }), "--standalone"], { HOME: dataDir, ...env });
  const ready = await host.next("ready");
  const control = await RemoteHostControl.connect(dataDir);
  controls.push(control);
  control.send({
    type: "configure",
    workspaces: [workspace],
    activeWorkspace: workspace,
    defaultAgentId: "pi",
    name,
    ...(cloud ? { cloud: { url: cloud.base, token: cloud.token } } : {}),
  });
  const prevHome = process.env.HOME;
  const prevBeta = process.env.PIPI_MOBILE_BETA;
  const prevAgent = process.env.PIPI_REMOTE_TEST_AGENT;
  const prevPace = process.env.FAKE_AGENT_PACE;
  const prevDelegatedSync = process.env.PIPI_MESH_DELEGATED_SYNC_MS;
  process.env.HOME = dataDir;
  process.env.PIPI_MOBILE_BETA = "1";
  process.env.PIPI_REMOTE_TEST_AGENT = path.join(root, "dev/fake-rpc-agent.mjs");
  process.env.PIPI_MESH_DELEGATED_SYNC_MS = "300";
  if (env.FAKE_AGENT_PACE !== undefined) process.env.FAKE_AGENT_PACE = String(env.FAKE_AGENT_PACE);
  let daemon;
  try {
    daemon = await connectDaemon({ home: daemonHome, kind: "cli" });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevBeta === undefined) delete process.env.PIPI_MOBILE_BETA;
    else process.env.PIPI_MOBILE_BETA = prevBeta;
    if (prevAgent === undefined) delete process.env.PIPI_REMOTE_TEST_AGENT;
    else process.env.PIPI_REMOTE_TEST_AGENT = prevAgent;
    if (prevPace === undefined) delete process.env.FAKE_AGENT_PACE;
    else process.env.FAKE_AGENT_PACE = prevPace;
    if (prevDelegatedSync === undefined) delete process.env.PIPI_MESH_DELEGATED_SYNC_MS;
    else process.env.PIPI_MESH_DELEGATED_SYNC_MS = prevDelegatedSync;
  }
  controls.push(daemon);
  await daemonOp(daemon, "config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, supportedRuntimeModes: ["full-access", "approval-required"] }],
    allowAgentTools: true,
    worktreeDefault: false,
    mobileBeta: true,
  });
  return { ...host, name, dataDir, daemonHome, workspace, control, daemon, port: ready.port, hostId: ready.hostId };
}

function wsPipe(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    const queue = createPacketQueue();
    const pipe = { read: () => queue.read(), write: (packet) => socket.send(packet), close: () => socket.close() };
    socket.onopen = () => resolve(pipe);
    socket.onmessage = (event) => queue.push(typeof event.data === "string" ? event.data : new Uint8Array(event.data));
    socket.onclose = () => queue.end();
    socket.onerror = () => reject(new Error(`could not connect to ${url}`));
  });
}

async function pairMobile(node) {
  node.control.send({ type: "pairing_start" });
  await node.next("pairing");
  let credentials;
  const pipe = await wsPipe(`ws://127.0.0.1:${node.port}/v1/link`);
  controls.push(pipe);
  const conn = await clientConnect(pipe, {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Test iPhone", platform: "ios", role: "mobile" },
    onPaired: (paired) => (credentials = paired),
  });
  controls.push(conn.channel);
  const session = new ReliableSession();
  const results = new Map();
  const summaryEvents = [];
  let seq = 0;
  session.onMessage = (message) => {
    if (message.op === "result") results.get(message.id)?.(message);
    if (message.op === "session_summary") summaryEvents.push(message);
  };
  session.attach(conn.channel, conn.received);
  controls.push(session);
  return {
    session,
    credentials,
    summaryEvents,
    call(name, args = {}) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        results.set(id, (message) => (message.ok ? resolve(message.data) : reject(Object.assign(new Error(message.error), { reason: message.reason }))));
        session.send({ op: "call", id, name, args });
      });
    },
  };
}

function hostState(node) {
  return JSON.parse(fs.readFileSync(path.join(node.dataDir, "remote", "host.json"), "utf8"));
}

async function startCloud() {
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-account-mesh-cloud-"));
  tempDirs.push(cloudDir);
  const server = await startCloudServer({ dataDir: cloudDir, env: { PIPI_CLOUD_SECRET: "account-mesh-secret" } });
  children.push(server.child);
  const response = await fetch(`${server.base}/v1/auth/secret`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: "account-mesh-secret", device: { name: "Account Mesh Test", platform: "darwin" } }),
  });
  assert.equal(response.ok, true);
  const body = await response.json();
  return { base: server.base, token: body.token, account: body.account, cloudDir };
}

test("aggregateAccountSuperAgents ranks blocked > unread > working > lastActive and folds legacy subtasks", () => {
  const rawHostA = [
    normalizeRemoteSessionSummary({
      sessionId: "s_p_idle",
      title: "Idle Pip",
      cwd: "/a/persona",
      agentId: "pi",
      status: "idle",
      unreadCount: 0,
      lastActive: 500,
      persona: true,
      personaId: "default",
      coat: "ghost",
      lastPreview: "Everything is green.",
      activeSubtasks: 0,
      blockedSubtasks: 0,
      failedSubtasks: 0,
      totalUnread: 0,
    }),
    normalizeRemoteSessionSummary({
      sessionId: "s_p_work",
      title: "Worker Nova",
      cwd: "/a/personas/nova",
      agentId: "pi",
      status: "idle",
      unreadCount: 0,
      lastActive: 400,
      persona: true,
      personaId: "nova",
      coat: "shiba",
      description: "Builds releases",
      activeSubtasks: 2,
      blockedSubtasks: 0,
      failedSubtasks: 0,
      totalUnread: 0,
    }),
  ].filter(Boolean);

  // Older host without pre-aggregated counts: subtask status/unread still folds cleanly from parentId.
  const rawHostB = [
    normalizeRemoteSessionSummary({
      sessionId: "s_p_blocked",
      title: "Ops Captain",
      cwd: "/b/personas/ops",
      agentId: "pi",
      status: "idle",
      unreadCount: 0,
      lastActive: 200,
      persona: true,
      personaId: "ops",
      coat: "calico",
      avatar: "/b/personas/ops/avatar-1.png",
      lastPreview: "Deploy is staged.",
    }),
    normalizeRemoteSessionSummary({
      sessionId: "s_child_blocked",
      title: "Deploy prod",
      cwd: "/b/repo",
      agentId: "pi",
      status: "blocked",
      unreadCount: 1,
      lastActive: 250,
      parentId: "s_p_blocked",
      pendingPromptSummary: "Approve shell command",
    }),
    normalizeRemoteSessionSummary({
      sessionId: "s_p_unread",
      title: "Researcher",
      cwd: "/b/personas/research",
      agentId: "pi",
      status: "idle",
      unreadCount: 2,
      lastActive: 300,
      persona: true,
      personaId: "research",
      coat: "blue",
      lastPreview: "Found 3 benchmarks.",
      activeSubtasks: 0,
      blockedSubtasks: 0,
      failedSubtasks: 0,
      totalUnread: 2,
    }),
  ].filter(Boolean);

  const list = aggregateAccountSuperAgents([
    {
      host: { hostId: "h_a", hostName: "Mac Studio", hostOnline: true, isActiveHost: true, platform: "darwin", route: "lan" },
      summaries: rawHostA,
    },
    {
      host: { hostId: "h_b", hostName: "Linux Box", hostOnline: false, isActiveHost: false, platform: "linux" },
      summaries: rawHostB,
    },
  ]);

  assert.deepEqual(
    list.map((entry) => entry.personaId),
    ["ops", "research", "nova", "default"],
  );
  assert.equal(list[0].hostName, "Linux Box");
  assert.equal(list[0].hostOnline, false);
  assert.equal(list[0].status, "blocked");
  assert.equal(list[0].blockedSubtasks, 1);
  assert.equal(list[0].unreadCount, 1);
  assert.equal(list[0].preview, "Approve shell command");
  assert.equal(list[0].hasAvatar, true);
  assert.equal(list[0].avatar, "/b/personas/ops/avatar-1.png");
  assert.equal(list[1].unreadCount, 2);
  assert.equal(list[1].preview, "Found 3 benchmarks.");
  assert.equal(list[2].status, "working");
  assert.equal(list[2].activeSubtasks, 2);
  assert.equal(list[2].preview, "Builds releases");
  assert.equal(list[3].status, "idle");
  assert.equal(list[3].preview, "Everything is green.");
});

test("E2EE cross-host Super Agent summaries carry coat, avatarHash, lastPreview, and subtask rollups", async (t) => {
  t.after(cleanupAll);
  const a = await startNode("ComputerA", { env: { FAKE_AGENT_PACE: "35" } });
  const b = await startNode("ComputerB");

  const avatarFixture = path.join(root, "dev/persona-avatar-fixture.png");
  const alpha = await daemonTool(a.daemon, "persona_create", {
    name: "Alpha",
    coat: "shiba",
    description: "Handles Mac Studio builds.",
    avatar: avatarFixture,
    agent: "pi",
  });
  const beta = await daemonTool(b.daemon, "persona_create", {
    name: "Beta",
    coat: "calico",
    description: "Handles Linux GPU jobs.",
    agent: "pi",
  });

  // Drive both Super Agents once so each settles with a real visible reply preview + unread count.
  await daemonTool(a.daemon, "session_send", { personaId: alpha.personaId, message: "Give a status report" });
  await daemonTool(b.daemon, "session_send", { personaId: beta.personaId, message: "Summarize GPU queue" });

  await waitFor(async () => {
    const read = await daemonTool(a.daemon, "session_read", { personaId: alpha.personaId });
    return read.status === "idle" && read.lastPreview ? read : undefined;
  }, "Alpha lastPreview");
  await waitFor(async () => {
    const read = await daemonTool(b.daemon, "session_read", { personaId: beta.personaId });
    return read.status === "idle" && read.lastPreview ? read : undefined;
  }, "Beta lastPreview");

  // Spawn subtasks under Alpha: one blocked (approval), one actively working (slow), one idle with unread.
  const childBlocked = await daemonOp(a.daemon, "start_session", {
    input: {
      title: "Prod migration",
      agentId: "pi",
      cwd: a.workspace,
      parentId: alpha.sessionId,
      runtimeMode: "approval-required",
      message: "approve this migration",
    },
  });
  const childWorking = await daemonOp(a.daemon, "start_session", {
    input: {
      title: "Long compile",
      agentId: "pi",
      cwd: a.workspace,
      parentId: alpha.sessionId,
      message: "slow compile",
    },
  });
  const childDone = await daemonOp(a.daemon, "start_session", {
    input: {
      title: "Quick check",
      agentId: "pi",
      cwd: a.workspace,
      parentId: alpha.sessionId,
      message: "quick ping",
    },
  });
  assert.ok(childBlocked.session?.id && childWorking.session?.id && childDone.session?.id);

  // Pair one mobile client to both hosts over E2EE.
  const phoneA = await pairMobile(a);
  const phoneB = await pairMobile(b);

  const summaryA = await waitFor(async () => {
    const reply = await phoneA.call("daemon.sessions_summary");
    const entry = reply.sessions.find((s) => s.persona === true && s.personaId === alpha.personaId);
    return entry && entry.blockedSubtasks >= 1 && entry.activeSubtasks >= 1 && entry.lastPreview ? reply : undefined;
  }, "ComputerA aggregated Alpha summary", 15_000);

  const summaryB = await waitFor(async () => {
    const reply = await phoneB.call("daemon.sessions_summary");
    const entry = reply.sessions.find((s) => s.persona === true && s.personaId === beta.personaId);
    return entry && entry.lastPreview ? reply : undefined;
  }, "ComputerB Beta summary", 10_000);

  const alphaRaw = summaryA.sessions.find((s) => s.personaId === alpha.personaId);
  assert.equal(alphaRaw.coat, "shiba");
  assert.equal(alphaRaw.hasAvatar, true);
  assert.match(alphaRaw.avatarHash, /^[0-9a-f]{12}$/);
  assert.equal(alphaRaw.description, "Handles Mac Studio builds.");
  assert.ok(alphaRaw.lastPreview.length > 0 && alphaRaw.lastPreview.length <= 120);
  assert.equal(alphaRaw.blockedSubtasks, 1);
  assert.ok(alphaRaw.activeSubtasks >= 1);
  assert.ok(alphaRaw.totalUnread >= alphaRaw.unreadCount);

  const betaRaw = summaryB.sessions.find((s) => s.personaId === beta.personaId);
  assert.equal(betaRaw.coat, "calico");
  assert.equal(betaRaw.hasAvatar, false);
  assert.equal(betaRaw.description, "Handles Linux GPU jobs.");
  assert.ok(betaRaw.lastPreview.length > 0 && betaRaw.lastPreview.length <= 120);
  assert.equal(betaRaw.blockedSubtasks, 0);
  assert.equal(betaRaw.activeSubtasks, 0);

  // Aggregate across both computers with the exact store projection function.
  const aggregated = aggregateAccountSuperAgents([
    {
      host: { hostId: a.hostId, hostName: a.name, hostOnline: true, isActiveHost: true, platform: process.platform, route: "lan" },
      summaries: summaryA.sessions.map(normalizeRemoteSessionSummary).filter(Boolean),
    },
    {
      host: { hostId: b.hostId, hostName: b.name, hostOnline: true, isActiveHost: false, platform: process.platform, route: "lan" },
      summaries: summaryB.sessions.map(normalizeRemoteSessionSummary).filter(Boolean),
    },
  ]);

  assert.equal(aggregated.length, 2);
  assert.equal(aggregated[0].personaId, alpha.personaId, "blocked subtask Super Agent ranks first");
  assert.equal(aggregated[0].hostId, a.hostId);
  assert.equal(aggregated[0].hostName, "ComputerA");
  assert.equal(aggregated[0].hostOnline, true);
  assert.equal(aggregated[0].status, "blocked");
  assert.equal(aggregated[0].coat, "shiba");
  assert.equal(aggregated[0].hasAvatar, true);
  assert.equal(aggregated[0].blockedSubtasks, 1);
  assert.ok(aggregated[0].activeSubtasks >= 1);

  assert.equal(aggregated[1].personaId, beta.personaId);
  assert.equal(aggregated[1].hostId, b.hostId);
  assert.equal(aggregated[1].hostName, "ComputerB");
  assert.equal(aggregated[1].coat, "calico");
  assert.ok(aggregated[1].preview.length > 0);

  // Cleanly stop the slow/blocked subtasks before teardown.
  await daemonOp(a.daemon, "stop_all");
}, { timeout: 45_000 });

test("same-account computers list, auto-wake, message remote Super Agents by device+personaId, and enforce scope/revocation", async (t) => {
  t.after(cleanupAll);
  const cloud = await startCloud();
  const a = await startNode("ComputerA", { cloud });

  // Computer A becomes the account trust anchor.
  await waitFor(() => {
    const trust = hostState(a).trust;
    return trust?.anchor && trust.hostCertificate && trust.hostKeyPair?.privateKey ? trust : undefined;
  }, "ComputerA trust anchor");

  const b = await startNode("ComputerB", { cloud });
  await waitFor(() => hostState(b).trust?.hostKeyPair?.publicKey, "ComputerB delegated host key");

  // One explicit approval pins Computer B's delegated key on the account anchor;
  // afterwards same-account delegated trust auto-meshes A <-> B.
  a.control.send({ type: "pairing_start", allowComputerRole: true });
  await a.next("pairing");
  await pairPeer({ dataDir: b.dataDir, input: "", address: `127.0.0.1:${a.port}`, code: CODE, role: "headless", name: "ComputerB" });

  await waitFor(() => {
    const file = path.join(a.dataDir, "remote", "peers.json");
    if (!fs.existsSync(file)) return false;
    const peers = JSON.parse(fs.readFileSync(file, "utf8")).peers ?? [];
    return peers.some((peer) => peer.id === b.hostId && peer.deviceId === meshDelegatedDeviceId(a.hostId));
  }, "ComputerA delegated peer for ComputerB", 15_000);

  // Create distinct Super Agents: `atlas` on Computer A, `nova` on Computer B.
  // Deliberately do NOT start `default` (Pip) on Computer B so we verify auto-wake!
  const atlas = await daemonTool(a.daemon, "persona_create", { name: "Atlas", coat: "husky", description: "Local coordinator", agent: "pi" });
  const nova = await daemonTool(b.daemon, "persona_create", { name: "Nova", coat: "ginger", description: "Remote specialist", agent: "pi" });

  // Wait for Computer B to come online in Computer A's mesh view.
  await waitFor(async () => {
    const listed = await daemonTool(a.daemon, "devices_list");
    return listed.devices.find((d) => d.id === b.hostId && d.online);
  }, "ComputerB online in devices_list");

  // 1. Cross-device Super Agent listing (`sessions_list({ device: "all", personaOnly: true })`).
  const allPersonas = await daemonTool(a.daemon, "sessions_list", { device: "all", personaOnly: true });
  assert.equal(allPersonas.allDevices, true);
  assert.equal(allPersonas.personaOnly, true);
  assert.ok(allPersonas.sessions.some((s) => s.personaId === atlas.personaId && s.device === a.hostId && s.self === true), JSON.stringify(allPersonas));
  assert.ok(allPersonas.sessions.some((s) => s.personaId === nova.personaId && s.device === b.hostId && s.remote === true && s.coat === "ginger"), JSON.stringify(allPersonas));
  assert.equal(allPersonas.sessions.some((s) => s.personaId === "default" && s.device === b.hostId), false, "ComputerB default Pip is not awake yet");

  // 2. Computer A directly wakes & messages Computer B's unstarted `default` Super Agent via device + personaId!
  const wakeReceipt = await daemonTool(a.daemon, "session_send", {
    device: "ComputerB",
    personaId: "default",
    message: "Hello remote default Pip from ComputerA",
  });
  assert.equal(wakeReceipt.remote, true);
  assert.equal(wakeReceipt.device, b.hostId);
  assert.equal(wakeReceipt.persona, true);
  assert.equal(wakeReceipt.personaId, "default");
  assert.equal(wakeReceipt.awakened, true);
  assert.ok(wakeReceipt.sessionId);

  // Read the remote Super Agent's complete reply directly by device + personaId (no manual sessionId needed).
  const pipReply = await waitFor(async () => {
    const read = await daemonTool(a.daemon, "session_read", { device: "ComputerB", personaId: "default" });
    return read.status === "idle" && read.lastAnswer && read.lastPreview ? read : undefined;
  }, "ComputerB default Pip reply");
  assert.equal(pipReply.remote, true);
  assert.equal(pipReply.device, b.hostId);
  assert.equal(pipReply.personaId, "default");
  assert.ok(pipReply.lastAnswer.length > 0);
  assert.ok(pipReply.lastPreview.length > 0 && pipReply.lastPreview.length <= 120);

  // Also message existing custom Super Agent `nova` by device + personaId (not newly awakened).
  const novaReceipt = await daemonTool(a.daemon, "session_send", {
    device: "ComputerB",
    personaId: nova.personaId,
    message: "Check remote build status",
  });
  assert.equal(novaReceipt.remote, true);
  assert.equal(novaReceipt.personaId, nova.personaId);
  assert.equal(novaReceipt.awakened, undefined);
  const novaReply = await waitFor(async () => {
    const read = await daemonTool(a.daemon, "session_read", { device: "ComputerB", personaId: nova.personaId });
    return read.status === "idle" && read.lastAnswer ? read : undefined;
  }, "ComputerB Nova reply");
  assert.equal(novaReply.personaId, nova.personaId);
  assert.ok(novaReply.lastAnswer.length > 0);

  // Unknown custom personaId fails cleanly instead of fabricating one.
  await assert.rejects(
    daemonTool(a.daemon, "session_send", { device: "ComputerB", personaId: "nonexistent-persona", message: "hello" }),
    /no such Super Agent/i,
  );

  // Verify the cloud relay never stores plaintext chat previews or private keys.
  const cloudBytes = fs.readFileSync(path.join(cloud.cloudDir, "cloud.json"), "utf8");
  assert.equal(cloudBytes.includes("privateKey"), false);
  assert.equal(cloudBytes.includes("Hello remote default Pip"), false);
  assert.equal(cloudBytes.includes(pipReply.lastPreview), false);

  // 3. Read-only scope on Computer B blocks cross-computer `session_send` while allowing reads.
  const delegatedIdOfA = meshDelegatedDeviceId(a.hostId);
  b.control.send({ type: "set_device_scope", deviceId: delegatedIdOfA, scope: "read-only" });
  await waitFor(
    () => hostState(b).devices.find((d) => d.id === delegatedIdOfA)?.scope === "read-only",
    "ComputerB read-only scope for ComputerA",
  );
  await assert.rejects(
    daemonTool(a.daemon, "session_send", { device: "ComputerB", personaId: "default", message: "must be blocked by read-only" }),
    /forbidden|read-only|full-control/i,
  );
  const readOnlyList = await daemonTool(a.daemon, "sessions_list", { device: "ComputerB", personaOnly: true });
  assert.equal(readOnlyList.remote, true);
  assert.ok(readOnlyList.sessions.some((s) => s.personaId === "default"));
  const readOnlyRead = await daemonTool(a.daemon, "session_read", { device: "ComputerB", personaId: "default" });
  assert.equal(readOnlyRead.remote, true);
  assert.equal(readOnlyRead.personaId, "default");

  // 4. Revocation tombstone on Computer B fails closed and prevents silent re-enrollment.
  b.control.send({ type: "revoke", deviceId: delegatedIdOfA });
  await waitFor(() => hostState(b).revoked?.[delegatedIdOfA], "ComputerB revocation tombstone");
  await sleep(250);
  await assert.rejects(
    daemonTool(a.daemon, "session_send", { device: "ComputerB", personaId: "default", message: "must fail closed after revoke" }, 6_000),
    /no longer paired|revoked|unknown_device/i,
  );
  // Wait past one delegated sync interval to prove the tombstone is never bypassed.
  await sleep(450);
  await assert.rejects(
    daemonTool(a.daemon, "session_send", { device: "ComputerB", personaId: "default", message: "still revoked" }, 6_000),
    /no longer paired|revoked|unknown_device/i,
  );
}, { timeout: 60_000 });
