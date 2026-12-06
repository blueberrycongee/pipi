// Stage 3 folder-first git.diff RPC, byte caps, unified-diff parsing, and
// line-level annotation formatting.
//
//   node --test dev/mobile-diff.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectGitDiff } from "../sidecar/git-diff.mjs";
import { clientConnect, createPacketQueue, ReliableSession } from "../sidecar/remote-protocol.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
after(() => { for (const child of children) child.kill(); });
const CODE = "TESTC0DE2345";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-diff-repo-")));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "pip@example.com"]);
  git(dir, ["config", "user.name", "Pip"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.txt"), "one\ntwo\nthree\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  fs.writeFileSync(path.join(dir, "src/app.txt"), "one\nTWO\nthree\nfour\n");
  fs.writeFileSync(path.join(dir, "notes.txt"), "fresh\nfile\n");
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
    next(type, matchExtra = () => true, ms = 8_000) {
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

async function startHost(workspaces) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-diff-host-"));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir, port, name: "Diff Mac" })], {
    env: { ...process.env, PIPI_REMOTE_TEST_CODE: CODE },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const io = jsonLines(child);
  const ready = await io.next("ready");
  io.send({ type: "configure", workspaces, activeWorkspace: workspaces[0] });
  io.send({ type: "pairing_start" });
  await io.next("pairing");
  return { ...io, child, port: ready.port, hostId: ready.hostId };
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
    intro: { name: "Diff iPhone", platform: "ios", role: "mobile" },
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

test("collectGitDiff reports modified and untracked files with unified patches, and non-git folders gracefully empty", async () => {
  const repo = makeRepo();
  const result = await collectGitDiff(repo);
  assert.equal(result.isGitRepo, true);
  assert.match(result.branch, /^(main|master)$/);
  const app = result.files.find((file) => file.path === "src/app.txt");
  const notes = result.files.find((file) => file.path === "notes.txt");
  assert.equal(app.status, "M");
  assert.equal(app.additions >= 2, true);
  assert.equal(app.deletions >= 1, true);
  assert.match(app.patch, /^diff --git/m);
  assert.match(app.patch, /-two/);
  assert.match(app.patch, /\+TWO/);
  assert.equal(notes.status, "??");
  assert.match(notes.patch, /new file mode/);
  assert.match(notes.patch, /\+fresh/);

  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-not-git-"));
  const empty = await collectGitDiff(plain);
  assert.deepEqual({ isGitRepo: empty.isGitRepo, files: empty.files }, { isGitRepo: false, files: [] });
});

test("collectGitDiff byte caps truncate giant diffs instead of reading unbounded output", async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, "huge.txt"), Array.from({ length: 3000 }, (_, index) => `line ${index}`).join("\n"));
  const result = await collectGitDiff(repo, { totalBytes: 4_000, fileBytes: 2_000, maxFiles: 20 });
  assert.equal(result.isGitRepo, true);
  assert.equal(result.bytes <= 4_200, true);
  assert.equal(result.truncated, true);
  assert.equal(result.files.some((file) => file.truncated), true);
});

test("the host git.diff RPC is read-only-compatible, workspace-scoped, and byte-capped", async () => {
  const repo = makeRepo();
  const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-diff-plain-")));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-diff-outside-")));
  const host = await startHost([repo, plain]);
  const device = await pairDevice(host);

  const diff = await device.call("git.diff", { cwd: repo });
  assert.equal(diff.isGitRepo, true);
  assert.equal(diff.files.some((file) => file.path === "src/app.txt"), true);

  const empty = await device.call("git.diff", { cwd: plain });
  assert.equal(empty.isGitRepo, false);
  assert.deepEqual(empty.files, []);

  // Host-owned read-only scope may inspect the folder diff: this RPC is read-only by design.
  host.send({ type: "set_device_scope", deviceId: device.credentials.deviceId, scope: "read-only" });
  await host.next("devices", (event) => event.devices.some((entry) => entry.id === device.credentials.deviceId && entry.scope === "read-only"));
  await sleep(100);
  const readOnly = await device.call("git.diff", { cwd: repo });
  assert.equal(readOnly.isGitRepo, true);
  await assert.rejects(device.call("git.diff", { cwd: outside }), /not one of this computer's workspaces|forbidden/);
  device.session.detach();
}, { timeout: 20_000 });
