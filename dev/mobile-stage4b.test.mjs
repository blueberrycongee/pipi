// Stage 4B remote-host acceptance: controlled E2EE file upload, persona-note
// scope enforcement, and Diff v2. Everything runs headless against the real host.
//
//   node --test dev/mobile-stage4b.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectDaemon } from "../sidecar/daemon-client.mjs";
import { collectGitDiff } from "../sidecar/git-diff.mjs";
import { clientConnect, createPacketQueue, ReliableSession } from "../sidecar/remote-protocol.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.PIPI_REMOTE_TEST_AGENT = path.join(root, "dev/fake-rpc-agent.mjs");
const children = [];
const daemonHomes = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function stopTestDaemon(home) {
  let pid;
  for (let at = 0; at < 20 && !pid; at++) {
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      if (Number.isInteger(instance.pid) && instance.pid > 0) pid = instance.pid;
    } catch {}
    if (!pid) await sleep(50);
  }
  if (!pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(50);
  }
}

after(async () => {
  for (const child of children) child.kill();
  await Promise.all([...daemonHomes].map((home) => stopTestDaemon(home)));
});
const CODE = "TESTC0DE2345";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-4b-repo-")));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "pip@example.com"]);
  git(dir, ["config", "user.name", "Pip"]);
  fs.writeFileSync(path.join(dir, "tracked.txt"), "one\ntwo\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  fs.writeFileSync(path.join(dir, "tracked.txt"), "one\nTWO\nthree\n");
  fs.writeFileSync(path.join(dir, "staged.txt"), "staged\n");
  git(dir, ["add", "staged.txt"]);
  fs.writeFileSync(path.join(dir, "untracked.txt"), "untracked\n");
  return dir;
}

function jsonLines(child) {
  const seen = [];
  const waiting = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let event; try { event = JSON.parse(line); } catch { continue; }
      const at = waiting.findIndex((waiter) => waiter.match(event));
      if (at >= 0) waiting.splice(at, 1)[0].resolve(event); else seen.push(event);
    }
  });
  return {
    send: (command) => child.stdin.write(`${JSON.stringify(command)}\n`),
    next(type, matchExtra = () => true, ms = 10_000) {
      const match = (event) => event.type === type && matchExtra(event);
      const at = seen.findIndex(match);
      if (at >= 0) return Promise.resolve(seen.splice(at, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} event`)), ms);
        waiting.push({ match, resolve: (event) => (clearTimeout(timer), resolve(event)) });
      });
    },
  };
}

async function startHost(workspaces, env = {}) {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-4b-host-")));
  daemonHomes.add(path.join(dataDir, "daemon"));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir, port, name: "Stage 4B Mac" })], {
    env: { ...process.env, PIPI_REMOTE_TEST_CODE: CODE, PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const io = jsonLines(child);
  const ready = await io.next("ready");
  io.send({ type: "configure", workspaces, activeWorkspace: workspaces[0] });
  io.send({ type: "pairing_start" });
  await io.next("pairing");
  return { ...io, child, dataDir, port: ready.port, hostId: ready.hostId };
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

async function pairDevice(host) {
  let credentials;
  const conn = await clientConnect(await wsPipe(`ws://127.0.0.1:${host.port}/v1/link`), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Stage 4B iPhone", platform: "ios", role: "mobile" },
    onPaired: (paired) => (credentials = paired),
  });
  const session = new ReliableSession();
  const results = new Map();
  let seq = 0;
  session.onMessage = (message) => { if (message.op === "result") results.get(message.id)?.(message); };
  session.attach(conn.channel, conn.received);
  return {
    session,
    credentials,
    call(name, args) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        results.set(id, (message) => (message.ok ? resolve(message.data) : reject(Object.assign(new Error(message.error), { reason: message.reason }))));
        session.send({ op: "call", id, name, args });
      });
    },
  };
}

async function setScope(host, device, scope) {
  host.send({ type: "set_device_scope", deviceId: device.credentials.deviceId, scope });
  await host.next("devices", (event) => event.devices.some((entry) => entry.id === device.credentials.deviceId && entry.scope === scope));
  await sleep(80);
}

test("collectGitDiff v2 separates unstaged and staged changes and returns commit patches, recent commits, and hunk summaries", async () => {
  const repo = makeRepo();
  const all = await collectGitDiff(repo, { mode: "all" });
  assert.deepEqual(all.files.map((file) => file.path).sort(), ["staged.txt", "tracked.txt", "untracked.txt"]);
  assert.ok(all.recentCommits?.[0]?.hash);
  assert.equal(all.files.find((file) => file.path === "tracked.txt")?.hunks?.[0]?.newStart, 1);

  const unstaged = await collectGitDiff(repo, { mode: "unstaged" });
  assert.deepEqual(unstaged.files.map((file) => file.path).sort(), ["tracked.txt", "untracked.txt"]);
  const staged = await collectGitDiff(repo, { mode: "staged" });
  assert.deepEqual(staged.files.map((file) => file.path), ["staged.txt"]);

  const history = await collectGitDiff(repo, { mode: "commits" });
  assert.equal(history.files.length, 0);
  assert.equal(history.recentCommits.length, 1);
  const commit = history.recentCommits[0].hash;
  const one = await collectGitDiff(repo, { mode: "commits", commit });
  assert.equal(one.files.length, 1);
  assert.equal(one.files[0].path, "tracked.txt");
  assert.match(one.files[0].patch, /\+two/);
  assert.equal(one.files[0].hunks.length, 1);
  const bad = await collectGitDiff(repo, { mode: "commits", commit: "deadbeef" });
  assert.match(bad.error ?? "", /unknown commit/);
});

test("file.upload writes only inside the device's controlled directory, rejects traversal/oversize/read-only, and expires old uploads", async (t) => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-4b-work-")));
  const host = await startHost([workspace], { PIPI_REMOTE_UPLOAD_TTL_MS: "30000" });
  const device = await pairDevice(host);
  t.after(() => device.session.detach());

  const uploaded = await device.call("file.upload", {
    name: "../../logs/../../evil report.txt",
    mimeType: "text/plain",
    dataBase64: Buffer.from("hello agent\n").toString("base64"),
  });
  assert.equal(uploaded.name, "evil report.txt");
  assert.equal(uploaded.size, 12);
  assert.equal(fs.readFileSync(uploaded.path, "utf8"), "hello agent\n");
  const uploadRoot = path.join(host.dataDir, "remote", "uploads", device.credentials.deviceId);
  assert.equal(path.dirname(uploaded.path), uploadRoot);
  assert.equal(path.resolve(uploaded.path).startsWith(path.resolve(uploadRoot) + path.sep), true);
  assert.ok(uploaded.expiresAt > Date.now());

  // Chunked upload: offsets are authoritative, a wrong resume offset conflicts,
  // and only the final chunk produces the agent-visible file.
  const uploadId = "u_chunktest01";
  const first = await device.call("file.upload", {
    name: "chunks.txt",
    mimeType: "text/plain",
    uploadId,
    offset: 0,
    chunkBase64: Buffer.from("hello ").toString("base64"),
    dataBase64: "",
  });
  assert.equal(first.done, false);
  assert.equal(first.received, 6);
  await assert.rejects(
    device.call("file.upload", { name: "chunks.txt", mimeType: "text/plain", uploadId, offset: 0, chunkBase64: Buffer.from("again").toString("base64"), dataBase64: "" }),
    /byte 6|not 0|conflict/i,
  );
  const final = await device.call("file.upload", {
    name: "chunks.txt",
    mimeType: "text/plain",
    uploadId,
    offset: 6,
    chunkBase64: Buffer.from("chunks").toString("base64"),
    dataBase64: "",
    final: true,
  });
  assert.equal(final.done, true);
  assert.equal(final.size, 12);
  assert.equal(fs.readFileSync(final.path, "utf8"), "hello chunks");
  assert.equal(path.dirname(final.path), uploadRoot);

  const tooLarge = Buffer.alloc(20 * 1024 * 1024 + 1, 65).toString("base64");
  await assert.rejects(device.call("file.upload", { name: "huge.bin", mimeType: "application/octet-stream", dataBase64: tooLarge }), /20 MiB|too large|Files over/);

  // Expiry is automatic before the next write: age the first file past its TTL.
  const old = Date.now() - 40_000;
  fs.utimesSync(uploaded.path, old / 1000, old / 1000);
  const second = await device.call("file.upload", { name: "second.txt", mimeType: "text/plain", dataBase64: Buffer.from("second").toString("base64") });
  assert.equal(fs.existsSync(uploaded.path), false);
  assert.equal(fs.existsSync(second.path), true);

  await setScope(host, device, "read-only");
  await assert.rejects(device.call("file.upload", { name: "no.txt", mimeType: "text/plain", dataBase64: "bm8=" }), /full-control|read-only/i);
}, { timeout: 30_000 });

async function eventuallyCall(device, method, params, tries = 12) {
  let last;
  for (let at = 0; at < tries; at++) {
    try {
      return await device.call(method, params);
    } catch (error) {
      last = error;
      if (!String(error?.message ?? "").includes("not registered")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw last;
}

test("persona notes are limited to registered persona directories: read-only reads, only full-control writes", async (t) => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-4b-persona-work-")));
  const host = await startHost([workspace]);
  const device = await pairDevice(host);
  t.after(() => device.session.detach());

  const daemonHome = path.join(host.dataDir, "daemon");
  const control = await connectDaemon({ home: daemonHome, kind: "ui" });
  t.after(() => control.close());
  let seq = 0;
  const pending = new Map();
  control.onLine((message) => {
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    message.type === "error" ? reject(new Error(message.error)) : resolve(message);
  });
  const call = (type, args = {}) => new Promise((resolve, reject) => {
    const id = `p_${++seq}`;
    pending.set(id, { resolve, reject });
    control.send({ id, type, ...args });
  });
  await call("config", { agents: [{ id: "pi", name: "Pi", driver: "pi" }] });
  const started = await call("start_session", { input: { persona: true, personaId: "nova", personaName: "Nova", personaDescription: "A careful researcher.", agentId: "pi" } });
  assert.equal(started.session.personaId, "nova");
  const personaDir = path.join(daemonHome, "personas", "nova");
  assert.equal(fs.existsSync(path.join(personaDir, "PERSONA.md")), true);

  const note = await device.call("persona.read", { personaId: "nova", file: "PERSONA.md" });
  assert.equal(note.personaId, "nova");
  assert.equal(path.dirname(note.path), fs.realpathSync(personaDir));
  assert.match(note.content, /Nova/);

  await device.call("persona.write", { personaId: "nova", file: "MEMORY.md", content: "remember: mobile writes\n" });
  assert.equal(fs.readFileSync(path.join(personaDir, "MEMORY.md"), "utf8"), "remember: mobile writes\n");
  const reread = await device.call("persona.read", { sessionId: started.session.id, file: "MEMORY.md" });
  assert.equal(reread.content, "remember: mobile writes\n");

  await assert.rejects(device.call("persona.read", { personaId: "nova", file: "../PERSONA.md" }), /Only PERSONA|forbidden/);
  await assert.rejects(device.call("persona.read", { personaId: "ghost", file: "PERSONA.md" }), /not registered|forbidden/);

  await setScope(host, device, "read-only");
  const readable = await device.call("persona.read", { personaId: "nova", file: "PERSONA.md" });
  assert.match(readable.content, /Nova/);
  await assert.rejects(device.call("persona.write", { personaId: "nova", file: "MEMORY.md", content: "no\n" }), /full-control|read-only/i);
}, { timeout: 25_000 });

test("the host git.diff RPC exposes v2 modes while remaining read-only-compatible and workspace-scoped", async (t) => {
  const repo = makeRepo();
  const host = await startHost([repo]);
  const device = await pairDevice(host);
  t.after(() => device.session.detach());

  const all = await device.call("git.diff", { cwd: repo, mode: "all" });
  assert.equal(all.mode, "all");
  assert.equal(all.files.length, 3);
  assert.ok(all.recentCommits.length);
  assert.ok(all.files[0].hunks);

  const unstaged = await device.call("git.diff", { cwd: repo, mode: "unstaged" });
  assert.deepEqual(unstaged.files.map((file) => file.path).sort(), ["tracked.txt", "untracked.txt"]);
  const staged = await device.call("git.diff", { cwd: repo, mode: "staged" });
  assert.deepEqual(staged.files.map((file) => file.path), ["staged.txt"]);
  const commits = await device.call("git.diff", { cwd: repo, mode: "commits" });
  assert.equal(commits.files.length, 0);
  assert.equal(commits.recentCommits.length, 1);
  const commit = await device.call("git.diff", { cwd: repo, mode: "commits", commit: commits.recentCommits[0].hash });
  assert.equal(commit.files[0].path, "tracked.txt");
  assert.match(commit.files[0].patch, /\+two/);
  await assert.rejects(device.call("git.diff", { cwd: repo, mode: "commits", commit: "../../HEAD" }), /hexadecimal|invalid/);

  await setScope(host, device, "read-only");
  const readOnly = await device.call("git.diff", { cwd: repo, mode: "staged" });
  assert.equal(readOnly.files.length, 1);
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-4b-outside-")));
  await assert.rejects(device.call("git.diff", { cwd: outside, mode: "all" }), /not one of this computer's workspaces|forbidden/);
}, { timeout: 25_000 });


test("nsh-extra Keychain and Push adapters use the exact native contracts with shared-access-group secrets", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-4b-adapters-"));
  fs.mkdirSync(path.join(scratch, "remote"), { recursive: true });
  fs.copyFileSync(path.join(root, "remote/keychain.ts"), path.join(scratch, "remote/keychain.ts"));
  const pushSource = fs.readFileSync(path.join(root, "remote/push.ts"), "utf8")
    .replace('from "./keychain"', 'from "./keychain.ts"')
    .replace('from "../sidecar/push-crypto.mjs"', `from "${pathToFileURL(path.join(root, "sidecar/push-crypto.mjs")).href}"`)
    .replace('import { Push as NativePush } from "nsh-extra";', "const NativePush = undefined;");
  fs.writeFileSync(path.join(scratch, "remote/push.ts"), pushSource);
  const keychain = await import(pathToFileURL(path.join(scratch, "remote/keychain.ts")).href);
  const push = await import(pathToFileURL(path.join(scratch, "remote/push.ts")).href);

  const memory = new Map();
  keychain.configureKeychainStorage({
    getItem: (key) => memory.get(key),
    setItem: (key, value) => void memory.set(key, value),
    removeItem: (key) => void memory.delete(key),
  });
  keychain.resetKeychainForTests();
  const native = new Map();
  const keychainCalls = [];
  keychain.configureKeychainBridgeForTests({
    available: () => true,
    get: (key, options) => {
      keychainCalls.push(["get", key, options]);
      return native.get(key) ?? null;
    },
    set: (key, value, options) => {
      keychainCalls.push(["set", key, value, options]);
      native.set(key, value);
    },
    remove: (key, options) => {
      keychainCalls.push(["remove", key, options]);
      native.delete(key);
    },
  });
  await keychain.setHostKey("h_contract", "secret-key");
  assert.equal(await keychain.getHostKey("h_contract"), "secret-key");
  assert.equal(native.get("pipi.host.h_contract.device-key"), "secret-key");
  const write = keychainCalls.find((call) => call[0] === "set");
  assert.equal(write[2], "secret-key");
  assert.equal(write[3].service, "app.pipi.push");
  assert.equal(write[3].accessGroup, "group.dev.pipi.app");
  assert.equal(write[3].accessible, "afterFirstUnlockThisDeviceOnly");
  assert.equal(memory.has("pipi.remote.secrets.v1"), false);
  keychain.configureKeychainBridgeForTests(null);

  const events = new Map();
  const calls = [];
  let tokenValue = "a".repeat(64);
  push.configurePushBridgeForTests({
    available: () => true,
    register: () => {
      calls.push("register");
    },
    token: () => {
      calls.push("token");
      return tokenValue;
    },
    on: (event, listener) => {
      calls.push(`on:${event}`);
      events.set(event, listener);
    },
  });
  assert.equal(typeof events.get("token"), "undefined", "token listening starts with registration, not import");
  const registrations = [];
  const { createServer } = await import("node:http");
  const server = await new Promise((resolve) => {
    const created = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        registrations.push({ url: req.url, body: JSON.parse(body || "{}") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    created.listen(0, "127.0.0.1", () => resolve(created));
  });
  try {
    const account = { url: `http://127.0.0.1:${server.address().port}`, token: "cloud-token", email: "pip@example.com" };
    const result = await push.syncPushRegistration(account, [{ id: "h_contract", deviceId: "dev-contract", deviceKey: "secret-key" }], { force: true });
    assert.equal(result.ok, true);
    assert.equal(calls.includes("on:token"), true);
    assert.equal(calls.indexOf("register") >= 0 && calls.indexOf("token") > calls.indexOf("register"), true);
    assert.equal(registrations[0].body.pushToken, tokenValue);
    assert.equal(typeof events.get("token"), "function", "the exact Push.on('token') rotation hook is installed");
    const offPress = push.onPushEvent("press", () => undefined);
    assert.equal(typeof events.get("press"), "function");
    offPress();
  } finally {
    server.close();
    push.configurePushBridgeForTests(undefined);
  }
});
