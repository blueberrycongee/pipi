import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { clientConnect, createPacketQueue, ReliableSession } from "../sidecar/remote-protocol.mjs";
import { freePort } from "./test-net.mjs";
import { isRemotePersonaAvatarPath, RemoteAvatarCache, remotePersonaAvatarCacheKey } from "../remote/avatar-cache.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
const CODE = "TESTC0DE2345";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

after(() => {
  for (const child of children.splice(0)) child.kill("SIGTERM");
});

function jsonLines(child) {
  const seen = [];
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
      else seen.push(event);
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

async function startHost(workspaces) {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-avatar-host-")));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir, port, name: "Avatar Test Mac" })], {
    env: { ...process.env, PIPI_REMOTE_TEST_CODE: CODE },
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
    intro: { name: "Avatar Test iPhone", platform: "ios", role: "mobile" },
    onPaired: (paired) => (credentials = paired),
  });
  const session = new ReliableSession();
  const results = new Map();
  let seq = 0;
  session.onMessage = (message) => {
    if (message.op === "result") results.get(message.id)?.(message);
  };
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

async function refuses(device, avatarPath, expected) {
  await assert.rejects(
    device.call("persona.avatar", { path: avatarPath }),
    (error) => error instanceof Error && error.message.includes(expected),
  );
}

test("persona.avatar reads persona image files and refuses everything outside the avatar folders", async () => {
  const host = await startHost([root]);
  const device = await pairDevice(host);
  const fixture = fs.readFileSync(path.join(root, "dev/persona-avatar-fixture.png"));
  const cases = [
    [path.join(host.dataDir, "daemon", "personas", "persona-3", "avatar-test.png"), "image/png"],
    [path.join(host.dataDir, "daemon", "persona", "avatar-default.jpg"), "image/jpeg"],
    [path.join(host.dataDir, "daemon-dev", "personas", "dev-agent", "avatar-dev.webp"), "image/webp"],
  ];
  for (const [avatar] of cases) {
    fs.mkdirSync(path.dirname(avatar), { recursive: true });
    fs.writeFileSync(avatar, fixture);
  }

  for (const [avatar, mimeType] of cases) {
    const result = await device.call("persona.avatar", { path: avatar });
    assert.equal(result.ok, true);
    assert.equal(result.mimeType, mimeType);
    assert.equal(typeof result.mtimeMs, "number");
    assert.equal(Buffer.compare(Buffer.from(result.data, "base64"), fixture), 0);
  }

  const personaDir = path.join(host.dataDir, "daemon", "personas", "persona-3");
  const secret = path.join(host.dataDir, "daemon", "secret.png");
  fs.writeFileSync(secret, fixture);
  await refuses(device, "personas/persona-3/avatar-test.png", "absolute");
  await refuses(device, secret, "outside");
  await refuses(device, path.join(host.dataDir, "daemon", "missing.png"), "outside");
  await refuses(device, `${personaDir}${path.sep}..${path.sep}..${path.sep}secret.png`, "outside");

  const text = path.join(personaDir, "notes.txt");
  fs.writeFileSync(text, "not an avatar");
  await refuses(device, text, "image");
  const svg = path.join(personaDir, "avatar-vector.svg");
  fs.writeFileSync(svg, "<svg/>");
  await refuses(device, svg, "image");

  const large = path.join(personaDir, "avatar-too-large.png");
  fs.writeFileSync(large, Buffer.alloc(5 * 1024 * 1024 + 1));
  await refuses(device, large, "5 MiB");

  const linked = path.join(personaDir, "avatar-linked.png");
  try {
    fs.symlinkSync(secret, linked);
    await refuses(device, linked, "outside");
  } catch (error) {
    if (!["EPERM", "EEXIST"].includes(error?.code)) throw error;
  }

  await setScope(host, device, "read-only");
  const readOnly = await device.call("persona.avatar", { path: cases[0][0] });
  assert.equal(readOnly.ok, true);
  assert.equal(readOnly.mimeType, "image/png");

  device.session.detach();
});

test("RemoteAvatarCache dedupes in-flight reads, keys by host and path, and retries failures", async () => {
  assert.equal(isRemotePersonaAvatarPath("/Users/host/avatar.png"), true);
  assert.equal(isRemotePersonaAvatarPath("C:\\Users\\host\\avatar.png"), true);
  assert.equal(isRemotePersonaAvatarPath("\\\\host\\share\\avatar.png"), true);
  assert.equal(isRemotePersonaAvatarPath("data:image/png;base64,aaaa"), false);
  assert.equal(isRemotePersonaAvatarPath("https://example.com/avatar.png"), false);
  assert.equal(isRemotePersonaAvatarPath("relative/avatar.png"), false);
  assert.equal(remotePersonaAvatarCacheKey("h1", "/a.png") === remotePersonaAvatarCacheKey("h2", "/a.png"), false);

  const cache = new RemoteAvatarCache({ maxEntries: 2, maxBytes: 1024 * 1024 });
  let reads = 0;
  const reader = async (avatarPath) => {
    reads++;
    await sleep(10);
    return { data: Buffer.from(avatarPath).toString("base64"), mimeType: "image/png" };
  };
  const avatarPath = "/Users/host/Library/Application Support/dev.pipi.app/daemon/personas/persona-3/avatar-one.png";
  const [first, second] = await Promise.all([
    cache.load("host-one", avatarPath, reader),
    cache.load("host-one", avatarPath, reader),
  ]);
  assert.strictEqual(first, second);
  assert.equal(reads, 1);
  assert.strictEqual(await cache.load("host-one", avatarPath, reader), first);
  assert.equal(reads, 1);
  const otherHost = await cache.load("host-two", avatarPath, reader);
  assert.equal(reads, 2);
  assert.notStrictEqual(otherHost, first);
  assert.equal(await cache.load("host-one", "data:image/png;base64,aaaa", reader), undefined);
  assert.equal(await cache.load("host-one", "https://example.com/avatar.png", reader), undefined);
  assert.equal(reads, 2);

  const lru = new RemoteAvatarCache({ maxEntries: 2, maxBytes: 1024 * 1024 });
  const lruReads = [];
  const lruReader = async (avatarPath) => {
    lruReads.push(avatarPath);
    return { data: Buffer.from(avatarPath).toString("base64"), mimeType: "image/png" };
  };
  await lru.load("host-one", "/avatar-a.png", lruReader);
  await lru.load("host-one", "/avatar-b.png", lruReader);
  await lru.load("host-one", "/avatar-a.png", lruReader);
  await lru.load("host-one", "/avatar-c.png", lruReader);
  await lru.load("host-one", "/avatar-b.png", lruReader);
  assert.deepEqual(lruReads, ["/avatar-a.png", "/avatar-b.png", "/avatar-c.png", "/avatar-b.png"]);

  let attempts = 0;
  const flaky = async () => {
    attempts++;
    if (attempts === 1) throw new Error("The computer is offline");
    return { data: "cmV0cnk=", mimeType: "image/png" };
  };
  await assert.rejects(cache.load("host-one", "/avatar-retry.png", flaky), /offline/);
  assert.deepEqual(await cache.load("host-one", "/avatar-retry.png", flaky), { data: "cmV0cnk=", mimeType: "image/png" });
  assert.equal(attempts, 2);
});
