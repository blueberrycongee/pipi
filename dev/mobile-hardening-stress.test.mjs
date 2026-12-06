// Mobile Stress & Fuzz Hardening Wave 1: deterministic adversarial coverage of
// reliable remote replay/catch-up, daemon cold-start locking, remote-media's
// security boundary, and the Mobile Beta hot switch. Everything here is local,
// fast, and uses seeded inputs — no network outside 127.0.0.1 and no flaky wall-clock dependency.
//
//   node --test dev/mobile-hardening-stress.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";
import { connectDaemon } from "../sidecar/daemon-client.mjs";
import { createRemoteMediaService, REMOTE_MEDIA_BINARY_MAX_BYTES, REMOTE_MEDIA_TEXT_MAX_BYTES } from "../sidecar/remote-media.mjs";
import { createPacketQueue, ReliableSession } from "../sidecar/remote-protocol.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(pred, timeoutMs = 2500, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await pred();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(intervalMs);
  }
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two ends of one in-memory text pipe, as `SecureChannel` shapes them. */
function channelPair() {
  const a = createPacketQueue();
  const b = createPacketQueue();
  const cut = () => {
    a.end();
    b.end();
  };
  return [
    { send: async (message) => b.push(message), read: () => a.read(), close: cut },
    { send: async (message) => a.push(message), read: () => b.read(), close: cut },
  ];
}

let clientModule;
/** Imports the real TypeScript client with only its UI/route seams stubbed, as dev/catchup-silent.test.mjs does. */
async function loadClient() {
  if (clientModule) return clientModule;
  const nsh = `export function signal(value) {
    const read = () => value;
    read.set = (next) => { value = next; };
    read.update = (fn) => { value = fn(value); };
    return read;
  }`;
  const cloud = `export function configuredCloudEndpoints() { return []; }`;
  const link = `export async function openDirectPipe() { throw new Error("not used in this test"); }
    export async function openRelayPipeRace() { throw new Error("not used in this test"); }
    export async function probeDirectHost() { return false; }`;
  const encode = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const loader = `
    const encode = (source) => \`data:text/javascript;base64,\${Buffer.from(source).toString("base64")}\`;
    const nsh = ${JSON.stringify(nsh)};
    const cloud = ${JSON.stringify(cloud)};
    const link = ${JSON.stringify(link)};
    export async function resolve(specifier, context, next) {
      if (specifier === "nsh") return { url: encode(nsh), shortCircuit: true };
      if (specifier === "./cloud" && context.parentURL?.endsWith("/remote/client.ts")) return { url: encode(cloud), shortCircuit: true };
      if (specifier === "./link" && context.parentURL?.endsWith("/remote/client.ts")) return { url: encode(link), shortCircuit: true };
      return next(specifier, context);
    }
  `;
  register(encode(loader), import.meta.url);
  clientModule = await import("../remote/client.ts");
  return clientModule;
}

// ── ReliableSession / CatchupBatcher ─────────────────────────────────────────

test("reliable replay duplicates are acknowledged instead of starving the sender", async () => {
  const host = new ReliableSession({ heartbeatMs: 0 });
  const device = new ReliableSession({ heartbeatMs: 0 });
  const first = channelPair();
  let firstArrived;
  const firstPromise = new Promise((resolve) => (firstArrived = resolve));
  device.onMessage = (message) => {
    if (message.n === 1) firstArrived();
  };
  host.attach(first[0], 0);
  device.attach(first[1], 0);
  host.send({ n: 1 });
  await firstPromise;

  // Drop the link long before the receiver's coalesced 400ms ACK timer. The
  // sender therefore still owns the frame and will replay it on the next attach.
  host.detach();
  device.detach();
  await sleep(5);
  assert.equal(host.pendingBytes > 0, true, "the unacknowledged frame must survive the drop");

  const second = channelPair();
  host.attach(second[0], 0);
  device.attach(second[1], 0);
  await waitUntil(() => host.pendingBytes === 0, 900, 10);
  host.detach();
  device.detach();
});

test("seeded reliable reconnect fuzz delivers every message once and in order", async () => {
  const random = mulberry32(0x5eed01);
  const host = new ReliableSession({ heartbeatMs: 0 });
  const device = new ReliableSession({ heartbeatMs: 0 });
  const hostSeen = [];
  const deviceSeen = [];
  host.onMessage = (message) => hostSeen.push(message.n);
  device.onMessage = (message) => deviceSeen.push(message.n);
  const hostSent = [];
  const deviceSent = [];
  let hostNext = 1;
  let deviceNext = 1;
  const sendHost = () => {
    const n = hostNext++;
    hostSent.push(n);
    host.send({ n });
  };
  const sendDevice = () => {
    const n = deviceNext++;
    deviceSent.push(n);
    device.send({ n });
  };

  for (let round = 0; round < 9; round++) {
    // Backlog created while detached is replayed; traffic created while attached
    // races the next drop. Deterministic seeds cover both burst shapes.
    for (let count = 1 + Math.floor(random() * 4); count > 0; count--) sendHost();
    for (let count = 1 + Math.floor(random() * 4); count > 0; count--) sendDevice();
    const ends = channelPair();
    host.attach(ends[0], device.received);
    device.attach(ends[1], host.received);
    for (let count = Math.floor(random() * 4); count > 0; count--) sendHost();
    for (let count = Math.floor(random() * 4); count > 0; count--) sendDevice();
    await sleep(1 + Math.floor(random() * 5));
    host.detach();
    device.detach();
  }

  const finalEnds = channelPair();
  host.attach(finalEnds[0], device.received);
  device.attach(finalEnds[1], host.received);
  await waitUntil(() => hostSeen.length === deviceSent.length && deviceSeen.length === hostSent.length, 1800, 10);
  assert.deepEqual(hostSeen, deviceSent, "device → host order/exactly-once mismatch");
  assert.deepEqual(deviceSeen, hostSent, "host → device order/exactly-once mismatch");
  host.detach();
  device.detach();
});

test("impossible or malformed acknowledgements cannot discard reliable backlog", async () => {
  for (const raw of ['{"a":999}', '{"a":1.5}', '{"a":-1}']) {
    const host = new ReliableSession({ heartbeatMs: 0 });
    const ends = channelPair();
    let failure;
    host.onDetach = (error) => (failure = error);
    host.attach(ends[0], 0);
    host.send({ n: 1, payload: "still owed" });
    assert.equal(host.pendingBytes > 0, true);
    await ends[1].send(raw);
    await waitUntil(() => failure, 700, 5);
    assert.equal(failure?.code, "protocol", `${raw} must be rejected as impossible`);
    assert.equal(host.pendingBytes > 0, true, `${raw} must not acknowledge bytes the peer cannot have`);
    host.detach();
  }

  const attachCheck = new ReliableSession({ heartbeatMs: 0 });
  attachCheck.send({ n: 1 });
  const ends = channelPair();
  assert.throws(() => attachCheck.attach(ends[0], 2), /acknowledged messages it cannot have received/);
  ends[0].close();
});

test("impossible sequence numbers are rejected instead of wedging or bypassing the ordered stream", async () => {
  for (const raw of ['{"s":1.5,"m":{"n":1}}', '{"s":0,"m":{"n":1}}', '{"s":-2,"m":{"n":1}}']) {
    const session = new ReliableSession({ heartbeatMs: 0 });
    const ends = channelPair();
    const received = [];
    let failure;
    session.onMessage = (message) => received.push(message);
    session.onDetach = (error) => (failure = error);
    session.attach(ends[0], 0);
    await ends[1].send(raw);
    await waitUntil(() => failure, 700, 5);
    assert.equal(failure?.code, "protocol");
    assert.match(failure?.message ?? "", /message number is impossible/i);
    assert.deepEqual(received, []);
    session.detach();
  }
});

test("catch-up start followed by an immediate detach lands the partial batch once", async () => {
  const { CatchupBatcher } = await loadClient();
  const immediate = [];
  const buffered = [];
  const flushes = [];
  const batcher = new CatchupBatcher({
    dispatch: (message) => immediate.push(message),
    dispatchBuffered: (message) => buffered.push(message),
    idleMs: 20,
    flush: (flush, info) => {
      flushes.push(info);
      flush();
    },
  });

  batcher.start(4);
  batcher.message({ op: "stdout", pid: 9, data: "partial-1\n" });
  batcher.abort("detach");
  batcher.end();
  batcher.abort("detach");
  await sleep(45);

  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].complete, false);
  assert.equal(flushes[0].reason, "detach");
  assert.equal(buffered.length, 1);
  assert.equal(buffered[0].data, "partial-1\n");
  assert.equal(immediate.length, 0);
  assert.equal(batcher.active, false);
});

test("snapshot jumps inside catch-up keep only the newest snapshot without reordering streams", async () => {
  const { CatchupBatcher } = await loadClient();
  const buffered = [];
  const batcher = new CatchupBatcher({
    dispatch: () => {},
    dispatchBuffered: (message) => buffered.push(message),
    flush: (flush) => flush(),
  });
  const summary = (revision) => ({ op: "session_summary", session: { sessionId: "s_jump", revision } });

  batcher.start(6);
  batcher.message({ op: "stdout", pid: 2, data: "before\n" });
  batcher.message(summary(1));
  batcher.message({ op: "stdout", pid: 2, data: "middle\n" });
  batcher.message(summary(2));
  batcher.message(summary(3));
  batcher.message({ op: "stdout", pid: 2, data: "after\n" });
  batcher.end();

  const summaries = buffered.filter((message) => message.op === "session_summary");
  assert.equal(summaries.length, 1, "superseded snapshots must not repaint a snapshot jump");
  assert.equal(summaries[0].session.revision, 3);
  const streamOrder = buffered.filter((message) => message.op === "stdout").map((message) => message.data);
  assert.deepEqual(streamOrder, ["before\n", "middle\n", "after\n"]);
});

test("a high-frequency burst promoted to an explicit window flushes as one ordered batch", async () => {
  const { CatchupBatcher } = await loadClient();
  const immediate = [];
  const buffered = [];
  const flushes = [];
  const batcher = new CatchupBatcher({
    dispatch: (message) => immediate.push(message),
    dispatchBuffered: (message) => buffered.push(message),
    idleMs: 20,
    flush: (flush, info) => {
      flushes.push(info);
      flush();
    },
  });

  batcher.noteForeground(true);
  batcher.message({ op: "stdout", pid: 4, data: "piece 0\n" });
  batcher.message({ op: "stdout", pid: 4, data: "piece 1\n" });
  batcher.start(260);
  for (let index = 2; index < 260; index++) batcher.message({ op: "stdout", pid: 4, data: `piece ${index}\n` });
  batcher.end();

  assert.equal(immediate.length, 0);
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].frames, 260);
  assert.equal(flushes[0].explicit, true);
  assert.equal(buffered.length, 1, "same-process stdout pieces must coalesce");
  for (let index = 0; index < 260; index++) {
    assert.equal(buffered[0].data.includes(`piece ${index}\n`), true, `missing piece ${index}`);
    if (index) assert.equal(buffered[0].data.indexOf(`piece ${index - 1}\n`) < buffered[0].data.indexOf(`piece ${index}\n`), true, "stream order inverted");
  }
});

test("oversized byte backlogs cross the snapshot-reconciliation boundary exactly once", async () => {
  const { CatchupBatcher, CATCHUP_SNAPSHOT_BYTES } = await loadClient();
  const flushes = [];
  const batcher = new CatchupBatcher({
    dispatch: () => {},
    dispatchBuffered: () => {},
    flush: (flush, info) => {
      flushes.push(info);
      flush();
    },
  });
  batcher.start(3);
  batcher.message({ op: "stdout", pid: 5, data: "x".repeat(CATCHUP_SNAPSHOT_BYTES) });
  batcher.message({ op: "stdout", pid: 5, data: "tail\n" });
  batcher.end();
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].bytes > CATCHUP_SNAPSHOT_BYTES, true);
  assert.equal(flushes[0].oversized, true);
  assert.equal(flushes[0].complete, true);
});

test("a flush hook throwing after delivery cannot duplicate the catch-up batch", async () => {
  const { CatchupBatcher } = await loadClient();
  const buffered = [];
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    const batcher = new CatchupBatcher({
      dispatch: () => {},
      dispatchBuffered: (message) => buffered.push(message),
      flush: (flush) => {
        flush();
        throw new Error("hook failed after delivering");
      },
    });
    batcher.start(1);
    batcher.message({ op: "stdout", pid: 6, data: "exactly-once\n" });
    batcher.end();
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(buffered.length, 1, "delivery must be idempotent even if the hook fails after invoking flush");
  assert.equal(buffered[0].data, "exactly-once\n");
  assert.equal(warnings.length > 0, true, "the hook failure should still be reported");
});

test("seeded adversarial batcher operation fuzz never applies one frame twice", async () => {
  const { CatchupBatcher } = await loadClient();
  for (let seed = 1; seed <= 8; seed++) {
    const random = mulberry32(seed * 977);
    const tokens = new Map();
    const delivered = [];
    const batcher = new CatchupBatcher({
      dispatch: (message) => delivered.push(message),
      dispatchBuffered: (message) => delivered.push(message),
      idleMs: 12,
      flush: (flush) => flush(),
    });
    if (seed % 2) batcher.noteForeground(true);
    for (let step = 0; step < 140; step++) {
      const pick = random();
      if (pick < 0.58) {
        const token = `s${seed}-f${step}`;
        tokens.set(token, 0);
        batcher.message({ op: random() < 0.8 ? "stdout" : "stderr", pid: 1 + Math.floor(random() * 3), data: `${token}\n` });
      } else if (pick < 0.68) {
        batcher.start(Math.floor(random() * 30));
      } else if (pick < 0.78) {
        batcher.end();
      } else if (pick < 0.86) {
        batcher.abort(random() < 0.5 ? "detach" : "reset");
      } else if (pick < 0.93) {
        batcher.reset();
      } else {
        batcher.cancel();
      }
    }
    batcher.abort("reset");
    await sleep(38);
    const allText = delivered.map((message) => String(message.data ?? "")).join("");
    for (const token of tokens.keys()) {
      const occurrences = allText.split(`${token}\n`).length - 1;
      assert.equal(occurrences <= 1, true, `${token} was applied ${occurrences} times in seed ${seed}`);
    }
  }
});

// ── daemon-client cross-process spawn locking ────────────────────────────────

function writeColdStartWorker(file) {
  const clientUrl = pathToFileURL(path.join(root, "sidecar/daemon-client.mjs")).href;
  fs.writeFileSync(
    file,
    `import fs from "node:fs";\nimport path from "node:path";\nimport { connectDaemon } from ${JSON.stringify(clientUrl)};\nconst home = process.argv[2];\ntry {\n  const conn = await connectDaemon({ home, kind: "cli", timeoutMs: 9000 });\n  const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));\n  conn.close();\n  process.stdout.write(JSON.stringify({ pid: instance.pid }) + "\\n");\n} catch (error) {\n  process.stderr.write(String(error?.stack || error) + "\\n");\n  process.exit(1);\n}\n`,
  );
}

function runColdStartWorker(worker, home, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, home], {
      env: { ...process.env, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "10000", PIPI_DAEMON_HOME_WATCHDOG_MS: "500", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`cold-start worker timed out: ${stderr}`));
    }, 12000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(JSON.parse(stdout.trim() || "{}"));
      else reject(new Error(`cold-start worker exited ${code}: ${stderr}`));
    });
  });
}

function makeStaleLock(home, shape = "dir") {
  const lock = path.join(home, "daemon.spawn.lock");
  fs.mkdirSync(home, { recursive: true });
  if (shape === "file") fs.writeFileSync(lock, "stale");
  else fs.mkdirSync(lock, { recursive: true });
  const old = new Date(Date.now() - 45_000);
  fs.utimesSync(lock, old, old);
  return lock;
}

function stopDaemonAt(home) {
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
    return instance.pid;
  } catch {
    return undefined;
  }
}

test("six cross-process cold starts over one stale lock converge on exactly one daemon", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-spawn-lock-race-"));
  const home = path.join(tmp, "daemon");
  const worker = path.join(tmp, "cold-start-worker.mjs");
  writeColdStartWorker(worker);
  makeStaleLock(home, "dir");
  const startedPids = new Set();
  t.after(async () => {
    const pid = stopDaemonAt(home);
    if (pid) await sleep(100);
    for (const extra of startedPids) {
      if (extra !== pid) {
        try { process.kill(extra, "SIGTERM"); } catch {}
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const results = await Promise.all(Array.from({ length: 6 }, () => runColdStartWorker(worker, home, {})));
  for (const result of results) if (result.pid) startedPids.add(result.pid);
  assert.equal(startedPids.size, 1, `six clients saw different daemon pids: ${[...startedPids].join(",")}`);
  const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
  assert.equal(instance.pid, [...startedPids][0]);
  assert.equal(fs.existsSync(path.join(home, "daemon.spawn.lock")), false, "the successful spawn lock must be released");
}, { timeout: 15_000 });

test("a daemon that never comes up does not leak daemon.spawn.lock across the timeout path", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-spawn-lock-crash-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const copied = path.join(tmp, "sidecar");
  fs.cpSync(path.join(root, "sidecar"), copied, { recursive: true });
  fs.writeFileSync(path.join(copied, "pipi-daemon.mjs"), "process.exit(1);\n");
  const crashingClient = await import(pathToFileURL(path.join(copied, "daemon-client.mjs")).href);
  const home = path.join(tmp, "daemon");

  await assert.rejects(crashingClient.connectDaemon({ home, kind: "cli", timeoutMs: 520 }), /did not come up/);
  assert.equal(fs.existsSync(path.join(home, "daemon.spawn.lock")), false, "timeout while holding the spawn lock must release it");
}, { timeout: 8_000 });

test("a crashed holder's fresh owned lock is recovered without waiting for the stale window", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-spawn-lock-owner-"));
  const home = path.join(tmp, "daemon");
  const lock = path.join(home, "daemon.spawn.lock");
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "owner.json"), `${JSON.stringify({ pid: 99999999, token: "crashed", createdAt: Date.now() })}\n`, { mode: 0o600 });
  let conn;
  try {
    conn = await connectDaemon({ home, kind: "cli", timeoutMs: 7000 });
    assert.equal(fs.existsSync(lock), false);
  } finally {
    conn?.close();
    stopDaemonAt(home);
    await sleep(80);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, { timeout: 10_000 });

test("a synchronous spawnDaemon throw releases the lock before the error escapes", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-spawn-throw-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "daemon");
  const originalExecPath = process.execPath;
  process.execPath = "/tmp/pipi\0invalid-node";
  try {
    await assert.rejects(connectDaemon({ home, kind: "cli", timeoutMs: 1200 }), /null bytes/);
  } finally {
    process.execPath = originalExecPath;
  }
  assert.equal(fs.existsSync(path.join(home, "daemon.spawn.lock")), false);
}, { timeout: 8_000 });

test("stale lock cleanup accepts stale directories and stale files without a second daemon", async (t) => {
  for (const shape of ["dir", "file"]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `pipi-spawn-lock-stale-${shape}-`));
    const home = path.join(tmp, "daemon");
    makeStaleLock(home, shape);
    let conn;
    try {
      conn = await connectDaemon({ home, kind: "cli", timeoutMs: 7000 });
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      assert.equal(Number.isInteger(instance.pid), true);
      assert.equal(fs.existsSync(path.join(home, "daemon.spawn.lock")), false);
    } finally {
      conn?.close();
      stopDaemonAt(home);
      await sleep(80);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}, { timeout: 18_000 });

// ── remote-media adversarial boundary ────────────────────────────────────────

function mediaFixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-media-hardening-")));
  const dataDir = path.join(base, "data");
  const home = path.join(base, "home");
  const workspace = path.join(base, "workspace with 中文");
  for (const dir of [dataDir, home, workspace]) fs.mkdirSync(dir, { recursive: true });
  const service = createRemoteMediaService({ dataDir, home, roots: () => [workspace] });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, dataDir, home, workspace, service };
}

async function expectForbidden(promise, label) {
  const error = await promise.then(() => undefined, (reason) => reason);
  assert.equal(error?.code, "forbidden", `${label} must be forbidden, got ${error?.code ?? "success"}`);
}

test("remote-media refuses nested symlink escapes and every form of dot-dot traversal", async (t) => {
  const { workspace, service } = mediaFixture(t);
  fs.mkdirSync(path.join(workspace, "nested"), { recursive: true });
  fs.symlinkSync("/etc", path.join(workspace, "nested", "link-two"), "dir");
  fs.symlinkSync(path.join(workspace, "nested", "link-two"), path.join(workspace, "nested", "link-one"), "dir");

  await expectForbidden(service.stat({ path: path.join(workspace, "nested", "link-one", "hosts") }), "nested symlink escape");
  await expectForbidden(service.read({ path: path.join(workspace, "nested", "link-one", "hosts"), encoding: "utf8" }), "nested symlink read");
  await expectForbidden(service.stat({ path: `${workspace}/../../../../../../../../etc/hosts` }), "raw .. traversal");

  // Percent/composed spellings are not paths as POSIX sees them: they must not
  // decode into a traversal, and they must fail closed without exposing bytes.
  for (const encoded of ["%2e%2e", "%252e%252e", "..%2f", "%u002e%u002e"]) {
    const probe = path.join(workspace, encoded, encoded, "etc", "passwd");
    const stat = await service.stat({ path: probe });
    assert.equal(stat.exists, false, `${encoded} must not become a live traversal path`);
    const error = await service.read({ path: probe, encoding: "utf8" }).then(() => undefined, (reason) => reason);
    assert.equal(error?.code === "not_found" || error?.code === "forbidden", true, `${encoded} must fail closed`);
  }

  const longMissing = path.join(workspace, `${"长".repeat(120)} ${"space ".repeat(20)}over.md`);
  assert.equal((await service.stat({ path: longMissing })).exists, false);
  const error = await service.read({ path: longMissing, encoding: "utf8" }).then(() => undefined, (reason) => reason);
  assert.equal(error?.code, "not_found");
});

test("remote-media handles Unicode, spaces, empty files, exact caps, and concurrent reads", async (t) => {
  const { workspace, service } = mediaFixture(t);
  const unicode = path.join(workspace, "中文 文件名 with spaces 😀.md");
  const empty = path.join(workspace, "empty.txt");
  const smallImage = path.join(workspace, "small.png");
  fs.writeFileSync(unicode, "# 标题\n\n中文 content with spaces\n");
  fs.writeFileSync(empty, "");
  fs.writeFileSync(smallImage, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));

  const unicodeRead = await service.read({ path: unicode, encoding: "utf8" });
  assert.equal(unicodeRead.data.includes("中文"), true, "file bytes come back for a Unicode path");
  assert.equal(unicodeRead.data.includes("标题"), true);
  assert.equal((await service.read({ path: empty, encoding: "utf8" })).data, "");
  assert.equal((await service.read({ path: smallImage, encoding: "base64" })).size, 7);

  const exactText = path.join(workspace, "exact.md");
  const exactBinary = path.join(workspace, "exact.png");
  fs.writeFileSync(exactText, "x".repeat(REMOTE_MEDIA_TEXT_MAX_BYTES));
  fs.writeFileSync(exactBinary, Buffer.alloc(1));
  fs.truncateSync(exactBinary, REMOTE_MEDIA_BINARY_MAX_BYTES);
  const [textRead, binaryRead] = await Promise.all([
    service.read({ path: exactText, encoding: "utf8" }),
    service.read({ path: exactBinary, encoding: "base64" }),
  ]);
  assert.equal(textRead.data.length, REMOTE_MEDIA_TEXT_MAX_BYTES);
  assert.equal(Math.ceil((REMOTE_MEDIA_BINARY_MAX_BYTES / 3)) * 4, binaryRead.data.length);

  const overText = path.join(workspace, "over.md");
  const overBinary = path.join(workspace, "over.png");
  fs.writeFileSync(overText, "x".repeat(REMOTE_MEDIA_TEXT_MAX_BYTES + 1));
  fs.writeFileSync(overBinary, Buffer.alloc(1));
  fs.truncateSync(overBinary, REMOTE_MEDIA_BINARY_MAX_BYTES + 1);
  for (const [file, encoding] of [[overText, "utf8"], [overBinary, "base64"]]) {
    const error = await service.read({ path: file, encoding }).then(() => undefined, (reason) => reason);
    assert.equal(error?.code, "too_large");
  }

  const concurrent = await Promise.all(
    Array.from({ length: 32 }, (_, index) =>
      service.read({ path: index % 2 ? unicode : smallImage, encoding: index % 2 ? "utf8" : "base64" }),
    ),
  );
  assert.equal(concurrent.length, 32);
  assert.equal(concurrent.every((entry) => entry.ok === true && typeof entry.data === "string"), true);
}, { timeout: 15_000 });

test("remote-media never serves credential-shaped files, even through innocuous symlinks", async (t) => {
  const { workspace, home, service } = mediaFixture(t);
  const sensitiveNames = [".env", ".env.production", "id_rsa", "id_ed25519", "auth.json", "host.json", "credentials", "credentials.json", "token.json", "secret.pem"];
  for (const name of sensitiveNames) {
    const file = path.join(workspace, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `secret ${name}\n`);
    await expectForbidden(service.stat({ path: file }), name);
    await expectForbidden(service.read({ path: file, encoding: "utf8" }), `${name} read`);
  }

  const ssh = path.join(home, ".ssh");
  fs.mkdirSync(ssh, { recursive: true });
  fs.writeFileSync(path.join(ssh, "config"), "Host example\n");
  await expectForbidden(service.stat({ path: path.join(ssh, "config") }), ".ssh folder contents");

  fs.writeFileSync(path.join(workspace, ".env"), "TOKEN=secret\n");
  fs.symlinkSync(path.join(workspace, ".env"), path.join(workspace, "innocuous.md"));
  await expectForbidden(service.read({ path: path.join(workspace, "innocuous.md"), encoding: "utf8" }), "symlink to .env");
});

// ── Mobile Beta hot-switch and mesh shutdown ─────────────────────────────────

function controlOps(conn) {
  const pending = new Map();
  let next = 0;
  conn.onLine((msg) => {
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    clearTimeout(waiter.timer);
    if (msg.type === "error") waiter.reject(new Error(msg.error));
    else waiter.resolve(msg);
  });
  return {
    op(type, payload = {}, timeoutMs = 5000) {
      const id = `stress_${++next}`;
      const answer = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`daemon did not answer ${type}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
      });
      conn.send({ id, type, ...payload });
      return answer;
    },
  };
}

async function connectDaemonWithEnv(home, extraEnv = {}, timeoutMs = 8000) {
  const keys = ["PIPI_MOBILE_BETA", "PIPI_DAEMON_POOL", "PIPI_DAEMON_IDLE_EXIT_MS", "PIPI_DAEMON_HOME_WATCHDOG_MS", "PIPI_MESH_RETRY_MS", "PIPI_MESH_RETRY_CAP_MS"];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  const base = {
    PIPI_DAEMON_POOL: "0",
    PIPI_DAEMON_IDLE_EXIT_MS: "10000",
    PIPI_DAEMON_HOME_WATCHDOG_MS: "500",
    PIPI_MESH_RETRY_MS: "2000",
    PIPI_MESH_RETRY_CAP_MS: "4000",
    ...extraEnv,
  };
  for (const key of keys) {
    if (base[key] === undefined) delete process.env[key];
    else process.env[key] = base[key];
  }
  try {
    return await connectDaemon({ home, kind: "cli", timeoutMs });
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function stopTestDaemon(home, conn) {
  conn?.close();
  const pid = stopDaemonAt(home);
  if (pid) await waitUntil(() => !fs.existsSync(path.join(home, "daemon.json")), 1800, 20).catch(() => undefined);
}

async function startStressDaemon(t, dataDir, extraEnv = {}) {
  const home = path.join(dataDir, "daemon");
  const conn = await connectDaemonWithEnv(home, extraEnv);
  t.after(async () => stopTestDaemon(home, conn));
  return { home, conn, ops: controlOps(conn) };
}

async function mcpTools(home, token) {
  const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
  const response = await fetch(`http://127.0.0.1:${instance.mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.error, undefined);
  return body.result.tools;
}

function assertMeshSchema(tools, expected) {
  const names = tools.map((tool) => tool.name);
  assert.equal(names.includes("devices_list"), expected, `devices_list visibility mismatch in ${names.join(",")}`);
  if (expected) {
    assert.equal(Boolean(tools.find((tool) => tool.name === "session_start")?.inputSchema?.properties?.device), true, "session_start loses mesh routing schema while open");
    return;
  }
  for (const tool of tools) {
    assert.equal(Boolean(tool.inputSchema?.properties?.device), false, `${tool.name} leaks mesh routing schema while closed`);
  }
}

async function hangingHostDescriptor(t) {
  const state = { requests: 0, closed: 0 };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (!req.url?.startsWith("/v1/host")) {
      res.writeHead(404).end();
      return;
    }
    state.requests++;
    req.socket.once("close", () => state.closed++);
    // Deliberately never answer: mesh cancellation, not the peer's politeness,
    // is what must reclaim this dial when Mobile Beta closes.
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { port: server.address().port, state };
}

async function fastFailingHostDescriptor(t) {
  const state = { requests: 0 };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    state.requests++;
    res.writeHead(500, { "content-type": "application/json" }).end("{}");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { port: server.address().port, state };
}

test("mesh peer seen patches one record and removal tombstones stop silent resurrection", async (t) => {
  const meshModule = await import("../sidecar/mesh-client.mjs");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mesh-state-race-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const at = Date.now();
  const peer = (id, name) => ({
    id,
    deviceId: `d_${id}`,
    key: "not-a-real-key",
    name,
    platform: "darwin",
    role: "desktop",
    addresses: [],
    addedAt: at,
  });
  const alpha = peer("h_alpha", "Alpha");
  const beta = peer("h_beta", "Beta");
  const gamma = peer("h_gamma", "Gamma");
  meshModule.savePeers(dataDir, [alpha, beta]);

  // The long-lived client has the old table in memory when another writer pairs
  // one computer and removes another. A later last-seen patch may update only
  // its own row; it must never turn that stale snapshot into a full-table write.
  const client = meshModule.createMeshClient({ dataDir, role: "desktop", delegatedSync: false });
  t.after(() => client.stop());
  meshModule.upsertPeer(dataDir, gamma);
  assert.equal(meshModule.removePeer(dataDir, beta.id), true);
  client.peerSeen(alpha.id, { name: "Alpha Renamed", platform: "darwin", role: "desktop", addresses: ["127.0.0.1:47600"] }, { endpoint: "127.0.0.1:47600", route: "lan" });

  const peers = meshModule.loadPeers(dataDir);
  assert.equal(peers.find((entry) => entry.id === alpha.id)?.name, "Alpha Renamed");
  assert.equal(typeof peers.find((entry) => entry.id === alpha.id)?.updatedAt, "number", "each peer record carries merge ordering metadata");
  assert.equal(peers.some((entry) => entry.id === gamma.id), true, "a peer paired by another writer is preserved");
  assert.equal(peers.some((entry) => entry.id === beta.id), false, "a peer removed by another writer stays removed");
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "remote", "peers.json"), "utf8"));
  assert.equal(typeof raw.removed?.[beta.id], "number", "removal leaves a local tombstone");

  // Automatic directory/connection writers do not clear that tombstone; only an
  // explicit new pairing may bring the same computer back.
  meshModule.upsertPeer(dataDir, { ...beta, name: "Beta Resurrected" });
  assert.equal(meshModule.loadPeers(dataDir).some((entry) => entry.id === beta.id), false);
  meshModule.upsertPeer(dataDir, { ...beta, name: "Beta Repaired" }, { explicit: true });
  assert.equal(meshModule.loadPeers(dataDir).find((entry) => entry.id === beta.id)?.name, "Beta Repaired", "an explicit new pairing clears the tombstone");
});

test("a stopped mesh peer neither keeps retry backoff alive nor redials afterward", async (t) => {
  const savedRetry = process.env.PIPI_MESH_RETRY_MS;
  const savedCap = process.env.PIPI_MESH_RETRY_CAP_MS;
  process.env.PIPI_MESH_RETRY_MS = "120";
  process.env.PIPI_MESH_RETRY_CAP_MS = "120";
  let meshModule;
  try {
    meshModule = await import("../sidecar/mesh-client.mjs");
  } finally {
    if (savedRetry === undefined) delete process.env.PIPI_MESH_RETRY_MS;
    else process.env.PIPI_MESH_RETRY_MS = savedRetry;
    if (savedCap === undefined) delete process.env.PIPI_MESH_RETRY_CAP_MS;
    else process.env.PIPI_MESH_RETRY_CAP_MS = savedCap;
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mesh-stop-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const descriptor = await fastFailingHostDescriptor(t);
  fs.mkdirSync(path.join(dataDir, "remote"), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "remote", "peers.json"),
    `${JSON.stringify({ peers: [{ id: "h_fastfail", deviceId: "d_fastfail", key: "not-a-real-key", name: "Fast Fail Peer", platform: "darwin", role: "desktop", addresses: [`127.0.0.1:${descriptor.port}`], addedAt: Date.now() }] }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const client = meshModule.createMeshClient({ dataDir, role: "desktop" });
  t.after(() => client.stop());
  client.start();
  await waitUntil(() => descriptor.state.requests > 0 && client.connections.size === 1, 1500, 5);
  const conn = [...client.connections.values()][0];
  await waitUntil(() => conn.lastError, 1500, 5);
  client.stop();
  await waitUntil(() => conn.running === false, 500, 5);
  await sleep(280);
  assert.equal(descriptor.state.requests, 1, "a stopped peer retried after its backoff should have been cancelled");
  assert.equal(client.connections.size, 0);
  assert.equal(client.started, false);
}, { timeout: 8_000 });

test("rapid Mobile Beta hot switches remove the schema and cancel in-flight mesh dials", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-beta-hotmesh-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const descriptor = await hangingHostDescriptor(t);
  fs.mkdirSync(path.join(dataDir, "remote"), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "remote", "peers.json"),
    `${JSON.stringify({ peers: [{ id: "h_hanging", deviceId: "d_hanging", key: "not-a-real-key", name: "Hanging Peer", platform: "darwin", role: "desktop", addresses: [`127.0.0.1:${descriptor.port}`], addedAt: Date.now() }] }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const { home, ops } = await startStressDaemon(t, dataDir, {});
  const external = await ops.op("external_token");
  assertMeshSchema(await mcpTools(home, external.token), false);

  await ops.op("config", { mobileBeta: true });
  await waitUntil(() => descriptor.state.requests > 0, 2500, 10);
  await ops.op("config", { mobileBeta: false });
  await waitUntil(() => descriptor.state.closed >= descriptor.state.requests && descriptor.state.requests > 0, 700, 10);
  assertMeshSchema(await mcpTools(home, external.token), false);

  for (let round = 0; round < 3; round++) {
    await ops.op("config", { mobileBeta: true });
    assertMeshSchema(await mcpTools(home, external.token), true);
    await ops.op("config", { mobileBeta: false });
    assertMeshSchema(await mcpTools(home, external.token), false);
  }
  await assert.rejects(ops.op("tool", { name: "devices_list" }), /Mobile Beta is disabled/);
}, { timeout: 18_000 });

test("PIPI_MOBILE_BETA=0 is a hard veto against every hot-open attempt", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-beta-veto-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { home, ops } = await startStressDaemon(t, dataDir, { PIPI_MOBILE_BETA: "0" });
  const external = await ops.op("external_token");
  assertMeshSchema(await mcpTools(home, external.token), false);
  for (let round = 0; round < 3; round++) {
    await ops.op("config", { mobileBeta: true });
    assertMeshSchema(await mcpTools(home, external.token), false);
    await assert.rejects(ops.op("tool", { name: "devices_list" }), /Mobile Beta is disabled/);
  }
}, { timeout: 12_000 });
