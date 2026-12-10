// The computer-side read-only media/document door (`sidecar/remote-media.mjs`)
// as a unit, then once through the real remote-host RPC with a read-only phone.
//
//   node --test dev/remote-media.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRemoteMediaService, REMOTE_MEDIA_BINARY_MAX_BYTES, REMOTE_MEDIA_TEXT_MAX_BYTES } from "../sidecar/remote-media.mjs";
import { clientConnect, createPacketQueue, ReliableSession } from "../sidecar/remote-protocol.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
after(() => {
  for (const child of children) child.kill();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CODE = "TESTC0DE2345";
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-remote-media-")));
  const dataDir = path.join(base, "data");
  const home = path.join(base, "home");
  const workspace = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  const personaNotes = path.join(dataDir, "daemon", "personas", "persona-3", "notes");
  for (const dir of [dataDir, home, workspace, outside, personaNotes]) fs.mkdirSync(dir, { recursive: true });
  const note = path.join(personaNotes, "weekend-plan.md");
  const image = path.join(workspace, "shot.png");
  fs.writeFileSync(note, "# Weekend plan\n\n- review the mesh\n- ship the reader\n");
  fs.writeFileSync(image, Buffer.from(PNG_1X1, "base64"));
  const service = createRemoteMediaService({ dataDir, home, roots: () => [workspace] });
  return { base, dataDir, home, workspace, outside, note, image, service };
}

async function forbidden(promise, pattern = /never shared|outside the folders/) {
  const error = await promise.then(() => undefined, (reason) => reason);
  assert.equal(error?.code, "forbidden");
  assert.match(error?.message ?? "", pattern);
}

test("media.stat and media.read open persona notes and workspace images with honest metadata", async () => {
  const { note, image, service } = fixture();

  const noteStat = await service.stat({ path: note });
  assert.equal(noteStat.exists, true);
  assert.equal(noteStat.mimeType, "text/markdown");
  assert.equal(noteStat.isMarkdown, true);
  assert.equal(noteStat.size > 20, true);
  assert.equal(typeof noteStat.mtimeMs, "number");

  const readNote = await service.read({ path: note, encoding: "utf8" });
  assert.equal(readNote.ok, true);
  assert.equal(readNote.encoding, "utf8");
  assert.match(readNote.data, /# Weekend plan/);
  assert.equal(readNote.mimeType, "text/markdown");

  const imageStat = await service.stat({ path: image });
  assert.equal(imageStat.exists, true);
  assert.equal(imageStat.mimeType, "image/png");
  assert.equal(imageStat.isMarkdown, false);
  const readImage = await service.read({ path: image, encoding: "base64" });
  assert.equal(readImage.ok, true);
  assert.equal(readImage.data, PNG_1X1);
  assert.equal(readImage.mimeType, "image/png");

  assert.equal((await service.stat({ path: path.join(path.dirname(note), "not-here.md") })).exists, false);
});

test("media.read assembles multi-chunk text and binary files exactly", async () => {
  const { workspace, service } = fixture();
  const longNote = path.join(workspace, "long-note.md");
  const text = Array.from({ length: 3_000 }, (_, index) => `line ${index}: ${"abcdefghijklmnopqrstuvwxyz".repeat(3)}`).join("\n");
  assert.ok(Buffer.byteLength(text) > 256 * 1024, "the text fixture crosses the bounded read chunk size");
  fs.writeFileSync(longNote, text);

  const image = path.join(workspace, "multi-chunk.png");
  const binary = Buffer.alloc(300 * 1024 + 123);
  for (let index = 0; index < binary.length; index++) binary[index] = index % 251;
  fs.writeFileSync(image, binary);

  const readText = await service.read({ path: longNote, encoding: "utf8" });
  assert.equal(readText.data, text);
  assert.equal(readText.size, Buffer.byteLength(text));
  const readBinary = await service.read({ path: image, encoding: "base64" });
  assert.equal(readBinary.data, binary.toString("base64"));
  assert.equal(readBinary.size, binary.length);
});

test("credential files, key folders, symlink escapes, and arbitrary paths are refused", async () => {
  const { home, workspace, outside, service } = fixture();
  const sshDir = path.join(home, ".ssh");
  fs.mkdirSync(sshDir, { recursive: true });
  const key = path.join(sshDir, "id_rsa");
  fs.writeFileSync(key, "not a real key, but shaped like one");
  const env = path.join(workspace, ".env");
  fs.writeFileSync(env, "TOKEN=secret\n");
  const visibleOutside = path.join(outside, "visible.md");
  fs.writeFileSync(visibleOutside, "# outside\n");
  fs.symlinkSync("/etc", path.join(workspace, "linked-outside"), "dir");

  await forbidden(service.stat({ path: key }));
  await forbidden(service.read({ path: key, encoding: "utf8" }));
  await forbidden(service.stat({ path: env }));
  await forbidden(service.read({ path: visibleOutside, encoding: "utf8" }), /outside the folders|temporary namespace/);
  await forbidden(service.stat({ path: path.join(workspace, "linked-outside", "hosts") }));
  await forbidden(service.read({ path: "/etc/passwd", encoding: "utf8" }));
});

test("pipi state, credential dotfiles, case-folded key folders, and arbitrary temp files are refused", async (t) => {
  const { dataDir, home, workspace, service } = fixture();
  const remoteSecret = path.join(dataDir, "remote", "host.json");
  const daemonSecret = path.join(dataDir, "daemon", "daemon.json");
  const meshSecret = path.join(dataDir, "remote", "peers.json");
  for (const file of [remoteSecret, daemonSecret, meshSecret]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"privateKey":"secret"}\n');
    await forbidden(service.stat({ path: file }));
    await forbidden(service.read({ path: file, encoding: "utf8" }));
  }

  // When the home folder itself is a declared workspace the boundary still may
  // never widen into credentials. On macOS/Windows the same rule applies to
  // case-folded spellings such as `.SSH`.
  const homeService = createRemoteMediaService({ dataDir, home, roots: () => [home] });
  const netrc = path.join(home, ".netrc");
  fs.writeFileSync(netrc, "machine example login token password secret\n");
  await forbidden(homeService.read({ path: netrc, encoding: "utf8" }));
  const ssh = path.join(home, ".ssh");
  fs.mkdirSync(ssh, { recursive: true });
  fs.writeFileSync(path.join(ssh, "config"), "Host example\n");
  const sshSpelling = process.platform === "darwin" || process.platform === "win32" ? path.join(home, ".SSH", "config") : path.join(ssh, "config");
  await forbidden(homeService.read({ path: sshSpelling, encoding: "utf8" }));

  // The temporary namespace belongs to every process on the machine. Only the
  // app's own scratch subtree is inside the boundary.
  const arbitraryTmp = path.join(fs.realpathSync(os.tmpdir()), `pipi-not-shared-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(arbitraryTmp, "not pipi's scratch file\n");
  t.after(() => fs.rmSync(arbitraryTmp, { force: true }));
  await forbidden(service.read({ path: arbitraryTmp, encoding: "utf8" }), /outside the folders|temporary namespace/);
  const tmpRootService = createRemoteMediaService({ dataDir, home, roots: () => [fs.realpathSync(os.tmpdir()), "/tmp"] });
  await forbidden(tmpRootService.read({ path: arbitraryTmp, encoding: "utf8" }), /outside the folders|temporary namespace/);
  const broadRootService = createRemoteMediaService({ dataDir, home, roots: () => [path.parse(workspace).root] });
  await forbidden(broadRootService.read({ path: arbitraryTmp, encoding: "utf8" }), /temporary namespace/);
  const scratch = path.join(fs.realpathSync(os.tmpdir()), "pipi-media", `fixture-${process.pid}-${Date.now()}.md`);
  fs.mkdirSync(path.dirname(scratch), { recursive: true });
  fs.writeFileSync(scratch, "pipi scratch\n");
  t.after(() => fs.rmSync(scratch, { force: true }));
  assert.equal((await service.read({ path: scratch, encoding: "utf8" })).data, "pipi scratch\n");

  // A link whose canonical target remains inside the boundary is still just
  // that target; credential and outside targets above are the ones refused.
  const publicFile = path.join(workspace, "public.md");
  fs.writeFileSync(publicFile, "public\n");
  fs.symlinkSync(publicFile, path.join(workspace, "linked-public.md"));
  assert.equal((await service.read({ path: path.join(workspace, "linked-public.md"), encoding: "utf8" })).data, "public\n");
});

test("text and binary caps are enforced before bytes are returned", async () => {
  const { workspace, service } = fixture();
  const largeText = path.join(workspace, "large.md");
  const largeImage = path.join(workspace, "large.png");
  fs.writeFileSync(largeText, "x".repeat(REMOTE_MEDIA_TEXT_MAX_BYTES + 1));
  fs.writeFileSync(largeImage, Buffer.alloc(1));
  fs.truncateSync(largeImage, REMOTE_MEDIA_BINARY_MAX_BYTES + 1);

  const textError = await service.read({ path: largeText, encoding: "utf8" }).then(() => undefined, (reason) => reason);
  assert.equal(textError?.code, "too_large");
  const imageError = await service.read({ path: largeImage, encoding: "base64" }).then(() => undefined, (reason) => reason);
  assert.equal(imageError?.code, "too_large");
  assert.equal((await service.stat({ path: largeText })).exists, true, "stat still reports a large file without sending its bytes");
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
      try { event = JSON.parse(line); } catch { continue; }
      const at = waiting.findIndex((waiter) => waiter.match(event));
      if (at >= 0) waiting.splice(at, 1)[0].resolve(event);
      else seen.push(event);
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
    intro: { name: "Media iPhone", platform: "ios", role: "mobile" },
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

test("the remote-host media RPC serves workspace files to a read-only device and refuses sensitive paths", async () => {
  const { dataDir, workspace, note, image } = fixture();
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir, port, name: "Media Mac" })], {
    env: { ...process.env, PIPI_REMOTE_TEST_CODE: CODE },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  const host = jsonLines(child);
  const ready = await host.next("ready");
  host.port = ready.port;
  host.send({ type: "configure", workspaces: [workspace], activeWorkspace: workspace });
  host.send({ type: "pairing_start" });
  await host.next("pairing");
  const device = await pairDevice(host);

  assert.equal((await device.call("media.stat", { path: note })).exists, true);
  assert.equal((await device.call("media.read", { path: note, encoding: "utf8" })).data.includes("Weekend plan"), true);
  assert.equal((await device.call("media.read", { path: image, encoding: "base64" })).data, PNG_1X1);
  const cachedImage = path.join(dataDir, "media-cache", "cached-external-image.png");
  fs.mkdirSync(path.dirname(cachedImage), { recursive: true });
  fs.writeFileSync(cachedImage, Buffer.from(PNG_1X1, "base64"));
  assert.equal((await device.call("media.read", { path: cachedImage, encoding: "base64" })).data, PNG_1X1);

  host.send({ type: "set_device_scope", deviceId: device.credentials.deviceId, scope: "read-only" });
  await host.next("devices", (event) => event.devices.some((entry) => entry.id === device.credentials.deviceId && entry.scope === "read-only"));
  await sleep(100);
  assert.equal((await device.call("media.stat", { path: note })).exists, true);
  assert.match((await device.call("media.read", { path: note, encoding: "utf8" })).data, /ship the reader/);
  const error = await device.call("media.stat", { path: path.join(os.homedir(), ".ssh", "id_rsa") }).then(() => undefined, (reason) => reason);
  assert.equal(error?.reason, "forbidden");
  device.session.detach();
}, { timeout: 20_000 });
