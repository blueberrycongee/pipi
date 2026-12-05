import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { alternateDaemonHomes, connectDaemon, daemonHome, daemonHomeCandidates, desktopAppDaemonHome, sidecarFingerprint } from "./daemon-client.mjs";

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


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LINK_SCRIPT = path.join(__dirname, "daemon-link.mjs");
const DAEMON_SCRIPT = path.join(__dirname, "pipi-daemon.mjs");

const fsWith = (files) => ({ existsSync: (file) => files.includes(file) });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(pred, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

function daemonHelloLine() {
  return `${JSON.stringify({ type: "hello", sessions: [], config: {}, catalogs: [], sync: { epoch: 1, cursor: 0, capacity: 1 } })}\n`;
}

async function fakeDaemon(t, home, { fingerprint = sidecarFingerprint(), pid = 0, onSocket } = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    onSocket?.(socket);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, "daemon.json"),
    JSON.stringify(
      {
        pid,
        controlPort: server.address().port,
        mcpPort: 0,
        token: "test-token",
        started: Date.now(),
        fingerprint,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  return { server, sockets, port: server.address().port };
}

function greetOnHello(socket, answer = daemonHelloLine(), onRecord) {
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const at = buf.indexOf("\n");
      if (at < 0) return;
      const line = buf.slice(0, at).replace(/\r$/, "");
      buf = buf.slice(at + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "hello" && !socket.greeted) {
        socket.greeted = true;
        socket.write(answer);
      }
      onRecord?.(socket, msg);
    }
  });
}

async function exitCode(child, timeoutMs = 3000) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(-2), timeoutMs);
  });
  const code = await Promise.race([new Promise((resolve) => child.once("exit", (exit) => resolve(exit ?? -1))), expired]);
  clearTimeout(timer);
  return code;
}

test("desktopAppDaemonHome follows each platform's application data directory", () => {
  assert.equal(desktopAppDaemonHome("darwin", { HOME: "/Users/u" }), "/Users/u/Library/Application Support/dev.pipi.app/daemon");
  assert.equal(desktopAppDaemonHome("linux", { HOME: "/home/u" }), "/home/u/.local/share/dev.pipi.app/daemon");
  assert.equal(desktopAppDaemonHome("linux", { HOME: "/home/u", XDG_DATA_HOME: "/xdg" }), "/xdg/dev.pipi.app/daemon");
  assert.equal(
    desktopAppDaemonHome("win32", { USERPROFILE: String.raw`C:\Users\u` }),
    String.raw`C:\Users\u\AppData\Roaming\dev.pipi.app\daemon`,
  );
  assert.equal(
    desktopAppDaemonHome("win32", { USERPROFILE: String.raw`C:\Users\u`, APPDATA: String.raw`D:\Roaming` }),
    String.raw`D:\Roaming\dev.pipi.app\daemon`,
  );
});

test("daemonHome prefers an explicit home over PIPI_HOME and desktop auto-detection", () => {
  const env = { HOME: "/home/u", PIPI_HOME: "/env-home" };
  const desktop = desktopAppDaemonHome("linux", env);
  const fs = fsWith([`${desktop}/daemon.json`]);
  assert.equal(daemonHome("/explicit", { env, platform: "linux", fs }), "/explicit");
});

test("daemonHome honors PIPI_HOME before desktop auto-detection", () => {
  const env = { HOME: "/home/u", PIPI_HOME: "/env-home" };
  const desktop = desktopAppDaemonHome("linux", env);
  const fs = fsWith([`${desktop}/daemon.json`]);
  assert.equal(daemonHome(undefined, { env, platform: "linux", fs }), "/env-home");
});

test("daemonHome auto-detects the desktop app daemon from daemon.json or the session registry", () => {
  const env = { HOME: "/Users/u" };
  const desktop = desktopAppDaemonHome("darwin", env);
  assert.equal(daemonHome(undefined, { env, platform: "darwin", fs: fsWith([`${desktop}/daemon.json`]) }), desktop);
  assert.equal(daemonHome(undefined, { env, platform: "darwin", fs: fsWith([`${desktop}/sessions.jsonl`]) }), desktop);
});

test("daemonHome falls back to ~/.pipi when no desktop daemon state exists", () => {
  const env = { HOME: "/home/u", PIPI_HOME: "" };
  assert.equal(daemonHome(undefined, { env, platform: "linux", fs: fsWith([]) }), "/home/u/.pipi");
});

test("daemon home candidates expose the other well-known home for CLI warnings", () => {
  const env = { HOME: "/Users/u" };
  const desktop = "/Users/u/Library/Application Support/dev.pipi.app/daemon";
  const legacy = "/Users/u/.pipi";
  assert.deepEqual(daemonHomeCandidates({ env, platform: "darwin" }), [desktop, legacy]);
  assert.deepEqual(alternateDaemonHomes(desktop, { env, platform: "darwin" }), [legacy]);
  assert.deepEqual(alternateDaemonHomes(legacy, { env, platform: "darwin" }), [desktop]);
});

test("connectDaemon raw preserves the hello replay and never JSON-decodes steady-state bytes", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-raw-client-"));
  t.after(() => removeTmp(tmp));
  const home = path.join(tmp, "home");
  const hello = daemonHelloLine();
  let daemonSocket;
  await fakeDaemon(t, home, {
    onSocket(socket) {
      daemonSocket = socket;
      greetOnHello(socket, hello);
    },
  });

  const channel = await connectDaemon({ home, kind: "ui", raw: true });
  t.after(() => channel.close());
  assert.equal(channel.raw, true);
  assert.equal(Buffer.concat(channel.replayChunks).toString("utf8"), hello);
  assert.throws(() => channel.onLine(() => {}), /raw daemon channels/);

  const originalParse = JSON.parse;
  let parses = 0;
  JSON.parse = function patchedParse(...args) {
    parses += 1;
    return originalParse.apply(this, args);
  };
  try {
    const steady = `${JSON.stringify({ type: "session", session: { id: "s_1", payload: "x".repeat(64 * 1024) } })}\n`;
    await new Promise((resolve, reject) => daemonSocket.write(steady, (error) => (error ? reject(error) : resolve())));
    await sleep(100);
    assert.equal(parses, 0, "a raw channel has no line parser observing steady-state traffic");
  } finally {
    JSON.parse = originalParse;
  }
});

test("connectDaemon raw keeps stale-daemon replay bytes and strips only the upgrade probe reply", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-raw-upgrade-"));
  t.after(() => removeTmp(tmp));
  const home = path.join(tmp, "home");
  const hello = daemonHelloLine();
  const early = `${JSON.stringify({ type: "out", sessionId: "s_1", line: JSON.stringify({ type: "agent_start" }) })}\n`;
  const late = `${JSON.stringify({ type: "out", sessionId: "s_1", line: JSON.stringify({ type: "turn_start" }) })}\n`;
  const tail = `{"type":"out","sessionId":"s_1","line":"partial`;
  let probeId = "";
  await fakeDaemon(t, home, {
    fingerprint: "older-build",
    onSocket(socket) {
      greetOnHello(socket, hello, (conn, msg) => {
        if (msg.type === "hello") {
          conn.write(early);
          return;
        }
        if (msg.type === "shutdown_now") {
          probeId = msg.id;
          conn.write(`${late}${JSON.stringify({ id: msg.id, type: "error", error: 'unknown op "shutdown_now"' })}\n${tail}`);
        }
      });
    },
  });

  const channel = await connectDaemon({ home, kind: "ui", raw: true });
  t.after(() => channel.close());
  assert.equal(channel.staleDaemon, true);
  assert.equal(channel.daemonFingerprint, "older-build");
  assert.ok(channel.expectedFingerprint);
  assert.ok(probeId, "the upgrade probe reached the stale daemon");
  const replay = Buffer.concat(channel.replayChunks).toString("utf8");
  assert.equal(replay, `${hello}${early}${late}${tail}`);
  assert.equal(replay.includes(probeId), false, "the internal shutdown probe reply is not replayed to the app");
});

test("connectDaemon raw replaces a stale daemon and returns the replacement hello", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-raw-replace-"));
  t.after(() => removeTmp(tmp));
  const home = path.join(tmp, "home");
  const instanceFile = path.join(home, "daemon.json");
  const stale = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
    env: { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_FINGERPRINT: "older-build", PIPI_DAEMON_IDLE_EXIT_MS: "10000" },
    stdio: "ignore",
  });
  t.after(() => {
    stale.kill("SIGTERM");
    try {
      process.kill(JSON.parse(fs.readFileSync(instanceFile, "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await waitUntil(() => fs.existsSync(instanceFile));
  const stalePid = JSON.parse(fs.readFileSync(instanceFile, "utf8")).pid;

  const channel = await connectDaemon({ home, kind: "ui", raw: true, timeoutMs: 8000 });
  t.after(() => channel.close());
  assert.equal(channel.staleDaemon, undefined);
  const firstLine = Buffer.concat(channel.replayChunks).toString("utf8").split("\n")[0];
  assert.equal(JSON.parse(firstLine).type, "hello");
  const replacement = JSON.parse(fs.readFileSync(instanceFile, "utf8"));
  assert.notEqual(replacement.pid, stalePid, "the stale daemon was replaced");
  assert.notEqual(replacement.fingerprint, "older-build");
});

test("daemon-link writes the stale notice before handshake replay", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-link-stale-"));
  t.after(() => removeTmp(tmp));
  const home = path.join(tmp, "home");
  const hello = daemonHelloLine();
  await fakeDaemon(t, home, {
    fingerprint: "older-build",
    onSocket(socket) {
      greetOnHello(socket, hello, (conn, msg) => {
        if (msg.type === "shutdown_now") {
          conn.write(`${JSON.stringify({ id: msg.id, type: "error", error: 'unknown op "shutdown_now"' })}\n`);
        }
      });
    },
  });

  const child = spawn(process.execPath, [LINK_SCRIPT, "--home", home], {
    env: { ...process.env, PIPI_DAEMON_FINGERPRINT: "current-build" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (out += chunk));
  await waitUntil(() => (out.match(/\n/g) ?? []).length >= 2);
  const [staleLine, helloLine] = out.split("\n");
  const stale = JSON.parse(staleLine);
  assert.equal(stale.type, "link");
  assert.equal(stale.staleDaemon, true);
  assert.equal(stale.daemonFingerprint, "older-build");
  assert.equal(stale.expectedFingerprint, "current-build");
  assert.equal(JSON.parse(helloLine).type, "hello", "the daemon hello remains the first replayed daemon record");

  const done = exitCode(child);
  child.stdin.end();
  assert.equal(await done, 0);
});

test("daemon-link passes bytes through in both directions and applies stdout backpressure", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-link-pipe-"));
  t.after(() => removeTmp(tmp));
  const home = path.join(tmp, "home");
  const fingerprint = "raw-link-current";
  const hello = daemonHelloLine();
  let daemonSocket;
  let inbound = "";
  await fakeDaemon(t, home, {
    fingerprint,
    onSocket(socket) {
      daemonSocket = socket;
      socket.on("data", (chunk) => (inbound += chunk.toString("utf8")));
      greetOnHello(socket, hello);
    },
  });

  const child = spawn(process.execPath, [LINK_SCRIPT, "--home", home], {
    env: { ...process.env, PIPI_DAEMON_FINGERPRINT: fingerprint },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  let outputBytes = 0;
  let outputHead = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    outputBytes += chunk.length;
    if (outputHead.length < 4096) {
      outputHead = Buffer.concat([outputHead, chunk.subarray(0, 4096 - outputHead.length)]);
    }
  });
  await waitUntil(() => outputHead.toString("utf8").includes('"type":"hello"'));
  child.stdout.pause();
  await waitUntil(() => inbound.includes('"type":"hello"'));
  const inboundBaseline = inbound.length;

  const first = `${JSON.stringify({ id: "in_1", type: "ping" })}\n`;
  const second = `${JSON.stringify({ id: "in_2", type: "ping" })}\n`;
  child.stdin.write(first.slice(0, 7));
  child.stdin.write(first.slice(7));
  child.stdin.write(second);
  await waitUntil(() => inbound.slice(inboundBaseline) === first + second);

  const payload = Buffer.from(`{ "type":"out","sessionId":"s_big","line":"${"x".repeat(64 * 1024 - 96)}" }\n`);
  const total = payload.length * 128;
  let written = 0;
  let sawBackpressure = false;
  let writeFinished = false;
  const pump = () => {
    if (writeFinished || daemonSocket.destroyed) return;
    while (written < total) {
      const accepted = daemonSocket.write(payload);
      written += payload.length;
      if (!accepted) {
        sawBackpressure = true;
        daemonSocket.once("drain", pump);
        return;
      }
    }
    writeFinished = true;
  };
  pump();
  await waitUntil(() => sawBackpressure, 3000);
  await sleep(500);
  assert.equal(writeFinished, false, "a paused stdout holds the daemon socket back instead of buffering the stream in the link");
  assert.ok(written < total / 2, `backpressure should stop the byte pump early, wrote ${written} of ${total}`);

  const outputBaseline = outputBytes;
  child.stdout.resume();
  await waitUntil(() => writeFinished, 8000);
  await waitUntil(() => outputBytes >= outputBaseline + total, 8000);

  const done = exitCode(child);
  child.stdin.end();
  assert.equal(await done, 0);
});
