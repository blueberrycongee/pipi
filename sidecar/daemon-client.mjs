// Shared client for pipi's session daemon (`sidecar/daemon-client.mjs`):
//
//   const conn = await connectDaemon({ home, kind: "ui" });
//   conn.send({ id: "1", type: "attach", session: {...} });
//   conn.onLine((msg) => ...);
//
// `connectDaemon` reads `<home>/daemon.json`; when it is absent or stale it
// starts `pipi-daemon.mjs` detached (the daemon outlives whichever app asked
// for it) and retries until the instance file reports live ports. The
// returned `conn` is a line channel over the daemon's TCP control channel:
// `send` writes one record, `onLine` receives each one the daemon pushes.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expandedPathEnv, pipiNodeExecutable } from "./env-paths.mjs";
import { currentMacosLoginSessionId, isMacosLoginSessionMismatch } from "./macos-session.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.join(__dirname, "pipi-daemon.mjs");

const FINGERPRINT_FILES = [
  "pipi-daemon.mjs",
  "pi-session-repair.mjs",
  "pipi-capabilities.mjs",
  "preview-text.mjs",
  "memory-db.mjs",
  "mobile-beta.mjs",
  "daemon-client.mjs",
  "daemon-link.mjs",
  "macos-session.mjs",
  "message-edits.mjs",
  "message-edits-core.mjs",
  "sync-log.mjs",
  "remote-scope.mjs",
  "remote-protocol.mjs",
  "push-crypto.mjs",
  "cloud-race.mjs",
  "mesh-client.mjs",
  "triggers.mjs",
  "external-agent.mjs",
  "session-heal.mjs",
  "session-heal-core.mjs",
  "session-lineage-core.mjs",
  "codex-app-server.mjs",
  "external-bridge-host.mjs",
  "launch-pi.mjs",
  "pipi-orchestrator-extension.mjs",
  "persona-presets.mjs",
  "pipi-mcp-stdio.mjs",
  "acp-form.mjs",
  "acp-registry.mjs",
  "agent-updates.mjs",
  "agent-usage.mjs",
  "pricing.mjs",
  "env-paths.mjs",
  "discover-bots.mjs",
  "editors.mjs",
  "probe-agents-core.mjs",
  "cli-install.mjs",
  "session-index.mjs",
  "list-sessions-core.mjs",
  "worktree-core.mjs",
  "local-path.mjs",
  "worktree-path.mjs",
  "workspace-path.mjs",
  "worktree.mjs",
  "media-cache.mjs",
  "groups.mjs",
  "group-mentions.mjs",
  "channel-registry.mjs",
  "weixin-ilink.mjs",
  "slack-socket.mjs",
  "imessage-local.mjs",
];

/**
 * Deterministic fingerprint of the sidecar runtime code — content only, never
 * the directory it sits in. Lets a newly updated UI detect when an older
 * detached `pipi-daemon` from a previous install/package is still listening on
 * `daemon.json`. An update that leaves these bytes untouched leaves the
 * fingerprint untouched too, so byte-identical generations never strand a
 * running daemon (nor the sessions it owns) over a pure version bump.
 */
export function sidecarFingerprint(dir = __dirname) {
  if (process.env.PIPI_DAEMON_FINGERPRINT) return String(process.env.PIPI_DAEMON_FINGERPRINT);
  const hash = crypto.createHash("sha256");
  for (const name of FINGERPRINT_FILES) {
    hash.update(name);
    hash.update("\0");
    try {
      hash.update(fs.readFileSync(path.join(dir, name)));
    } catch {}
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

const pathApi = (platform) => (platform === "win32" ? path.win32 : path.posix);
const envHomeDir = (env) => env.HOME || env.USERPROFILE || ".";
const defaultHome = (env = process.env, platform = process.platform) => pathApi(platform).join(envHomeDir(env), ".pipi");

/**
 * The desktop app's daemon home for a platform. Keeping this resolution in one
 * place lets the CLI find the already-running app daemon instead of booting a
 * second, contextless daemon under `~/.pipi`.
 */
export function desktopAppDaemonHome(platform = process.platform, env = process.env) {
  const api = pathApi(platform);
  const homeDir = envHomeDir(env);
  if (platform === "darwin") return api.join(homeDir, "Library", "Application Support", "dev.pipi.app", "daemon");
  if (platform === "win32") return api.join(env.APPDATA || api.join(homeDir, "AppData", "Roaming"), "dev.pipi.app", "daemon");
  return api.join(env.XDG_DATA_HOME || api.join(homeDir, ".local", "share"), "dev.pipi.app", "daemon");
}

const instanceFile = (home) => path.join(home || defaultHome(), "daemon.json");
const spawnLockDir = (home) => path.join(home || defaultHome(), "daemon.spawn.lock");
const spawnLockOwnerFile = (lock) => path.join(lock, "owner.json");
const SPAWN_LOCK_STALE_MS = 30_000;

function spawnLockProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function inspectSpawnLock(lock) {
  try {
    const stat = await fsp.lstat(lock);
    let owner;
    if (stat.isDirectory()) {
      try {
        const parsed = JSON.parse(await fsp.readFile(spawnLockOwnerFile(lock), "utf8"));
        if (typeof parsed?.token === "string" && parsed.token) owner = parsed;
      } catch {}
    }
    return { stat, owner, isDirectory: stat.isDirectory() };
  } catch {
    return undefined;
  }
}

function spawnLockStale(state) {
  if (!state) return false;
  const pid = Number(state.owner?.pid);
  if (Number.isInteger(pid) && pid > 0 && !spawnLockProcessAlive(pid)) return true;
  return Date.now() - state.stat.mtimeMs >= SPAWN_LOCK_STALE_MS;
}

async function clearStaleSpawnLock(lock) {
  const state = await inspectSpawnLock(lock);
  if (!state || !spawnLockStale(state)) return false;
  const ownerKey = state.owner ? `${state.owner.pid}:${state.owner.token}:${state.owner.createdAt}` : "";
  try {
    if (!state.isDirectory) {
      await fsp.rm(lock, { force: true });
      return true;
    }
    const current = await inspectSpawnLock(lock);
    const currentKey = current?.owner ? `${current.owner.pid}:${current.owner.token}:${current.owner.createdAt}` : "";
    if (!current?.isDirectory || current.stat.dev !== state.stat.dev || current.stat.ino !== state.stat.ino || currentKey !== ownerKey) return false;
    await fsp.rm(spawnLockOwnerFile(lock), { force: true });
    await fsp.rmdir(lock);
    return true;
  } catch {
    return false;
  }
}

async function acquireSpawnLock(home) {
  const lock = spawnLockDir(home);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fsp.mkdir(home, { recursive: true, mode: 0o700 });
      await fsp.mkdir(lock);
    } catch (error) {
      if (error?.code !== "EEXIST") return false;
      if (!(await inspectSpawnLock(lock))) continue;
      if (!(await clearStaleSpawnLock(lock))) return false;
      continue;
    }
    const owner = { pid: process.pid, token: crypto.randomBytes(12).toString("hex"), createdAt: Date.now() };
    try {
      await fsp.writeFile(spawnLockOwnerFile(lock), `${JSON.stringify(owner)}\n`, { mode: 0o600, flag: "wx" });
    } catch {
      await fsp.rmdir(lock).catch(() => undefined);
      return false;
    }
    const verify = await inspectSpawnLock(lock);
    if (verify?.owner?.token !== owner.token) return false;
    return owner;
  }
  return false;
}

async function releaseSpawnLock(home, owner) {
  const lock = spawnLockDir(home);
  if (owner?.token) {
    const state = await inspectSpawnLock(lock);
    if (state?.owner) {
      if (state.owner.token !== owner.token) return;
      await fsp.rm(spawnLockOwnerFile(lock), { force: true }).catch(() => undefined);
    } else if (state && !state.isDirectory) {
      return;
    }
  } else {
    await fsp.rm(spawnLockOwnerFile(lock), { force: true }).catch(() => undefined);
  }
  await fsp.rmdir(lock).catch(() => undefined);
}

function pathExists(fsLike, file) {
  try {
    return fsLike.existsSync(file) === true;
  } catch {
    return false;
  }
}

function normalizeHomeForCompare(home, platform) {
  const api = pathApi(platform);
  let normalized = api.normalize(String(home || ""));
  while (normalized.length > 1 && (normalized.endsWith("/") || normalized.endsWith("\\"))) normalized = normalized.slice(0, -1);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** The well-known daemon homes, most specific first, with duplicates removed. */
export function daemonHomeCandidates({ env = process.env, platform = process.platform } = {}) {
  const out = [];
  for (const candidate of [desktopAppDaemonHome(platform, env), defaultHome(env, platform)]) {
    if (!out.some((known) => normalizeHomeForCompare(known, platform) === normalizeHomeForCompare(candidate, platform))) out.push(candidate);
  }
  return out;
}

/** Well-known daemon homes other than the one this client resolved, for multi-home warnings. */
export function alternateDaemonHomes(resolvedHome, { env = process.env, platform = process.platform } = {}) {
  const resolved = normalizeHomeForCompare(resolvedHome, platform);
  return daemonHomeCandidates({ env, platform }).filter((candidate) => normalizeHomeForCompare(candidate, platform) !== resolved);
}

async function readInstance(home) {
  try {
    const data = JSON.parse(await fsp.readFile(instanceFile(home), "utf8"));
    if (data?.controlPort && data?.token) return data;
  } catch {}
  return undefined;
}

function tryConnect(data) {
  return new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    const conn = net.createConnection({ host: "127.0.0.1", port: data.controlPort }, () => {
      conn.removeListener("error", onErr);
      resolve(conn);
    });
    conn.once("error", onErr);
  });
}

function connectAbortError() {
  const error = new Error("pipi daemon connection was cancelled");
  error.name = "AbortError";
  return error;
}

function throwIfConnectAborted(signal) {
  if (signal?.aborted) throw connectAbortError();
}

function sleepUnlessConnectAborted(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(connectAbortError());
      return;
    }
    const cleanup = () => signal?.removeEventListener("abort", aborted);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const aborted = () => {
      clearTimeout(timer);
      cleanup();
      reject(connectAbortError());
    };
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

function spawnDaemon(home) {
  // Materialize the persistent login-PATH cache in this short-lived launcher,
  // never inside the daemon's control-plane event loop.
  try {
    expandedPathEnv();
  } catch {}
  const args = [DAEMON, "--home", home];
  if (process.platform === "win32") spawnOutsideJob(pipiNodeExecutable(), args, () => spawnDetached(args));
  else spawnDetached(args);
}

function spawnDetached(args) {
  const child = spawn(pipiNodeExecutable(), args, {
    detached: true,
    stdio: "ignore",
    env: process.env,
    windowsHide: true,
  });
  child.unref();
}

// A Windows host may run this launcher in a job object that ends every process
// in it, detached ones included, once the launcher exits (nsh does). WMI starts
// the daemon outside any job, with this process's environment.
const WMI_CREATE = [
  "$ErrorActionPreference = 'Stop'",
  "$command = $env:PIPI_DAEMON_COMMAND; $cwd = $env:PIPI_DAEMON_CWD",
  "Remove-Item Env:PIPI_DAEMON_COMMAND, Env:PIPI_DAEMON_CWD",
  '$vars = [string[]](Get-ChildItem Env: | ForEach-Object { "$($_.Name)=$($_.Value)" })',
  "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; CreateFlags = [uint32]8; EnvironmentVariables = $vars }",
  "$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; CurrentDirectory = $cwd; ProcessStartupInformation = $startup }",
  "if ($result.ReturnValue -ne 0) { exit 1 }",
].join("\n");

function spawnOutsideJob(command, args, fallback) {
  const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let fellBack = false;
  const fallBack = () => {
    if (fellBack) return;
    fellBack = true;
    fallback();
  };
  const launcher = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WMI_CREATE, "utf16le").toString("base64")], {
    stdio: "ignore",
    env: { ...process.env, PIPI_DAEMON_COMMAND: [command, ...args].map(windowsQuote).join(" "), PIPI_DAEMON_CWD: process.cwd() },
    windowsHide: true,
  });
  launcher.once("error", fallBack);
  launcher.once("exit", (code) => {
    if (code !== 0) fallBack();
  });
}

/** Quotes one argument the way the Windows C runtime splits a command line. */
export function windowsQuote(arg) {
  return `"${String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * Waits until a stale daemon has actually closed its control port or removed
 * its `daemon.json` entry so the replacement never races on the instance file.
 * Answers whether it is gone; a survivor must keep its connection rather than
 * have a second daemon spawned underneath it.
 */
async function waitForDaemonGone(home, oldData, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const current = await readInstance(home);
    if (!current || current.pid !== oldData.pid || current.controlPort !== oldData.controlPort) return true;
    const stillListening = await tryConnect(oldData).then(
      (probe) => {
        probe.destroy();
        return true;
      },
      () => false,
    );
    if (!stillListening) return true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return false;
}

function rawLineRecord(raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString("utf8", 0, raw.length - 1).replace(/\r$/, ""));
  } catch {}
  return { raw, msg };
}

function captureRawLines(conn) {
  const records = [];
  const waiters = new Set();
  let remainder = Buffer.alloc(0);
  let closed = false;
  const finishAll = () => {
    if (closed) return;
    closed = true;
    for (const waiter of [...waiters]) waiter.finish(undefined);
  };
  const onData = (chunk) => {
    const data = remainder.length ? Buffer.concat([remainder, chunk], remainder.length + chunk.length) : chunk;
    let start = 0;
    for (;;) {
      const at = data.indexOf(0x0a, start);
      if (at < 0) break;
      records.push(rawLineRecord(Buffer.from(data.subarray(start, at + 1))));
      start = at + 1;
    }
    remainder = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0);
    for (const waiter of [...waiters]) waiter.check();
  };
  conn.on("data", onData);
  conn.once("close", finishAll);
  conn.once("error", finishAll);
  return {
    records,
    write(record) {
      if (!conn.destroyed) conn.write(`${JSON.stringify(record)}\n`);
    },
    waitMessage(pred, ms) {
      const existing = records.find((record) => pred(record.msg));
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve(value);
        };
        const waiter = {
          finish,
          check() {
            const found = records.find((record) => pred(record.msg));
            if (found) finish(found);
          },
        };
        const timer = setTimeout(() => finish(undefined), ms);
        timer.unref?.();
        if (closed) {
          finish(undefined);
          return;
        }
        waiters.add(waiter);
      });
    },
    stop() {
      conn.pause();
      conn.removeListener("data", onData);
      conn.removeListener("close", finishAll);
      conn.removeListener("error", finishAll);
      for (const waiter of [...waiters]) waiter.finish(undefined);
      return remainder;
    },
  };
}

function rawReplayChunks(records, remainder) {
  const chunks = records.map((record) => record.raw);
  if (remainder.length) chunks.push(remainder);
  return chunks;
}

function makeRawChannel(conn, replayChunks) {
  conn.on("error", () => {});
  return {
    conn,
    raw: true,
    replayChunks,
    send(record) {
      if (!conn.destroyed) conn.write(`${JSON.stringify(record)}\n`);
    },
    close() {
      conn.destroy();
    },
    onLine() {
      throw new Error("raw daemon channels do not decode lines");
    },
  };
}

async function wireRaw(conn, token, kind, helloExtras = {}) {
  const capture = captureRawLines(conn);
  capture.write({ type: "hello", token, kind, ...helloExtras });
  await capture.waitMessage((msg) => msg?.type === "hello", 2000);
  const remainder = capture.stop();
  return makeRawChannel(conn, rawReplayChunks(capture.records, remainder));
}

async function probeAndMaybeUpgradeRaw(conn, data, home, kind, helloExtras) {
  const capture = captureRawLines(conn);
  capture.write({ type: "hello", token: data.token, kind, ...helloExtras });
  const hello = await capture.waitMessage((msg) => msg?.type === "hello", 2000);
  if (!hello) {
    const remainder = capture.stop();
    return { upgraded: false, channel: makeRawChannel(conn, rawReplayChunks(capture.records, remainder)) };
  }

  const upgradeReqId = `u_up_${Date.now()}`;
  const replyPromise = capture.waitMessage((msg) => msg?.id === upgradeReqId, 1500);
  capture.write({ id: upgradeReqId, type: "shutdown_now" });
  const reply = await replyPromise;
  const remainder = capture.stop();
  const replay = rawReplayChunks(capture.records.filter((record) => record !== reply), remainder);
  const channel = makeRawChannel(conn, replay);
  const answer = reply?.msg;

  if (answer?.type === "ok" && answer.shuttingDown === true) {
    if (await waitForDaemonGone(home, data)) {
      channel.close();
      return { upgraded: true };
    }
    return { upgraded: false, channel };
  }
  if (Number.isInteger(data.pid) && data.pid > 0 && data.pid !== process.pid) {
    try {
      process.kill(data.pid, "SIGTERM");
    } catch {}
    if (await waitForDaemonGone(home, data)) {
      channel.close();
      return { upgraded: true };
    }
    return { upgraded: false, channel };
  }
  return { upgraded: false, channel };
}

/**
 * When a UI client connects to an older detached daemon (mismatched sidecar
 * fingerprint), replaces it — unconditionally. The mismatch only ever appears
 * across an app restart boundary (an applied update, or the user's own
 * quit-and-relaunch), which is the one sanctioned place to cut a run short:
 * the daemon's shutdown snapshot marks running sessions `interrupted`, tells
 * their initiators once the replacement is up, and every idle session comes
 * back from its file. Deferring the upgrade instead used to strand the daemon
 * for days whenever something was always running.
 */
async function probeAndMaybeUpgrade(conn, data, home, kind, helloExtras, raw = false) {
  if (raw) return probeAndMaybeUpgradeRaw(conn, data, home, kind, helloExtras);
  const channel = wire(conn, data.token, kind, helloExtras);
  const bufferedBeforeCaller = [];
  const waitMessage = (pred, ms) =>
    new Promise((resolve) => {
      let done = false;
      const fn = (msg) => {
        if (!pred(msg)) return;
        finish(msg);
      };
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const at = channel._handlers.indexOf(fn);
        if (at >= 0) channel._handlers.splice(at, 1);
        resolve(val);
      };
      const timer = setTimeout(() => finish(undefined), ms);
      timer.unref?.();
      channel._handlers.push(fn);
    });

  // Capture every message arriving while we inspect `hello` so nothing is lost
  // if we decide to keep this connection (active runs in flight).
  const capture = (msg) => bufferedBeforeCaller.push(msg);
  channel._handlers.push(capture);
  const hello = await waitMessage((m) => m?.type === "hello", 2000);
  if (!hello) {
    channel._handlers.splice(channel._handlers.indexOf(capture), 1);
    return { upgraded: false, channel, replay: bufferedBeforeCaller };
  }

  const upgradeReqId = `u_up_${Date.now()}`;
  const replyPromise = waitMessage((m) => m?.id === upgradeReqId, 1500);
  channel.send({ id: upgradeReqId, type: "shutdown_now" });
  const reply = await replyPromise;

  // Strip our internal probe reply so callers never see an unsolicited response.
  const captureAt = channel._handlers.indexOf(capture);
  if (captureAt >= 0) channel._handlers.splice(captureAt, 1);
  const replay = bufferedBeforeCaller.filter((m) => m?.id !== upgradeReqId);

  if (reply?.type === "ok" && reply.shuttingDown === true) {
    if (await waitForDaemonGone(home, data)) {
      channel.close();
      return { upgraded: true };
    }
    return { upgraded: false, channel, replay };
  }
  // A daemon that cannot honor `shutdown_now` — older builds answer "unknown
  // op", a wedged one answers nothing — gets the same graceful shutdown its
  // SIGTERM handler runs for the op. Only a daemon with no pid to signal (or
  // this very process), or one that survives the signal, is kept — marked stale
  // as before rather than competed with.
  if (Number.isInteger(data.pid) && data.pid > 0 && data.pid !== process.pid) {
    try {
      process.kill(data.pid, "SIGTERM");
    } catch {}
    if (await waitForDaemonGone(home, data)) {
      channel.close();
      return { upgraded: true };
    }
    return { upgraded: false, channel, replay };
  }
  return { upgraded: false, channel, replay };
}

/**
 * Opens the daemon's control channel, starting the daemon detached when the
 * instance file is missing or its ports refuse a connection. When a desktop UI
 * connects to a stale daemon from an older build, the stale daemon is replaced
 * before returning — a UI connect is always an app restart boundary, the one
 * moment interrupting runs is expected.
 */
export async function connectDaemon({ home, kind = "ui", timeoutMs = 8000, clientScope, syncEvents, persistent, raw = false, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  const sessionProbeBudgetMs = () => Math.min(deadline, Date.now() + 1500);
  const resolvedHome = daemonHome(home);
  const fullControlUi = kind === "ui" && clientScope !== "read-only";
  const expectedFingerprint = fullControlUi ? sidecarFingerprint(__dirname) : undefined;
  const expectedLoginSessionId = fullControlUi ? currentMacosLoginSessionId({ deadlineMs: sessionProbeBudgetMs() }) : undefined;
  const helloExtras = {
    ...(clientScope !== undefined ? { clientScope } : {}),
    ...(syncEvents !== undefined ? { syncEvents } : {}),
    ...(persistent === true ? { persistent: true } : {}),
  };
  const needsReplace = (candidate) => {
    if (!candidate) return { fingerprintMismatch: false, sessionMismatch: false };
    const fingerprintMismatch = Boolean(expectedFingerprint && candidate.fingerprint !== expectedFingerprint);
    const sessionMismatch = Boolean(
      expectedLoginSessionId &&
        isMacosLoginSessionMismatch({
          clientSessionId: expectedLoginSessionId,
          daemonSessionId: candidate.loginSessionId,
          daemonPid: candidate.pid,
          deadlineMs: sessionProbeBudgetMs(),
        }),
    );
    return { fingerprintMismatch, sessionMismatch };
  };
  let data = await readInstance(resolvedHome);
  let spawned = false;
  let spawnLockOwner;
  let upgradedOnce = false;
  try {
    for (;;) {
      throwIfConnectAborted(signal);
      if (data) {
        if (spawnLockOwner) {
          const owner = spawnLockOwner;
          spawnLockOwner = undefined;
          await releaseSpawnLock(resolvedHome, owner);
        }
        try {
          const conn = await tryConnect(data);
          if (signal?.aborted) {
            conn.destroy();
            throw connectAbortError();
          }
          const { fingerprintMismatch, sessionMismatch } = needsReplace(data);
          if ((fingerprintMismatch || sessionMismatch) && !upgradedOnce) {
            upgradedOnce = true;
            if (sessionMismatch) {
              process.stderr.write(
                `daemon-client: macOS login session changed (daemon=${data.loginSessionId || `pid:${data.pid ?? "?"}`}, client=${expectedLoginSessionId}); restarting daemon safely\n`,
              );
            }
            const res = await probeAndMaybeUpgrade(conn, data, resolvedHome, kind, helloExtras, raw);
            if (res.upgraded) {
              data = await readInstance(resolvedHome);
              const nextState = needsReplace(data);
              if (!data || nextState.fingerprintMismatch || nextState.sessionMismatch) {
                data = undefined;
                spawned = false;
              }
              continue;
            }
            return markStaleDaemon(
              raw ? res.channel : attachReplayBuffer(res.channel, res.replay),
              data,
              expectedFingerprint,
              sessionMismatch ? expectedLoginSessionId : undefined,
            );
          }
          if (sessionMismatch && upgradedOnce) {
            process.stderr.write(
              `daemon-client: macOS login session still mismatched after daemon restart (daemon=${data.loginSessionId || `pid:${data.pid ?? "?"}`}, client=${expectedLoginSessionId}); keeping connection to avoid restart loop\n`,
            );
            const ch = raw ? await wireRaw(conn, data.token, kind, helloExtras) : wire(conn, data.token, kind, helloExtras);
            return markStaleDaemon(ch, data, expectedFingerprint, expectedLoginSessionId);
          }
          return raw ? wireRaw(conn, data.token, kind, helloExtras) : wire(conn, data.token, kind, helloExtras);
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          data = undefined; // stale instance file — the daemon is gone
          spawned = false;
        }
      }
      if (!spawned) {
        if (!spawnLockOwner) spawnLockOwner = await acquireSpawnLock(resolvedHome);
        if (spawnLockOwner) {
          throwIfConnectAborted(signal);
          // Re-check disk under the spawn lock before spawning: probe ANY live
          // instance first so we never spawn a second daemon alongside one a
          // racing client already started. If it is healthy we reuse it; if it
          // is still stale/mismatched we route back through graceful replace
          // (or stop at the single-rebuild cap) instead of double-spawning.
          const latest = await readInstance(resolvedHome);
          if (latest) {
            const live = await tryConnect(latest).then(
              (probe) => {
                probe.destroy();
                return true;
              },
              () => false,
            );
            if (live) {
              const owner = spawnLockOwner;
              spawnLockOwner = undefined;
              await releaseSpawnLock(resolvedHome, owner);
              data = latest;
              continue;
            }
          }
          spawnDaemon(resolvedHome);
          spawned = true;
        }
      }
      if (Date.now() > deadline) throw new Error("pipi daemon did not come up");
      await sleepUnlessConnectAborted(150, signal);
      data = await readInstance(resolvedHome);
    }
  } catch (error) {
    if (spawnLockOwner) {
      const owner = spawnLockOwner;
      spawnLockOwner = undefined;
      await releaseSpawnLock(resolvedHome, owner);
    }
    throw error;
  }
}

function markStaleDaemon(channel, data, expectedFingerprint, expectedLoginSessionId) {
  channel.staleDaemon = true;
  channel.daemonFingerprint = data.fingerprint;
  channel.expectedFingerprint = expectedFingerprint;
  if (expectedLoginSessionId) {
    channel.staleLoginSession = true;
    channel.daemonLoginSessionId = data.loginSessionId;
    channel.expectedLoginSessionId = expectedLoginSessionId;
  }
  return channel;
}

function attachReplayBuffer(channel, replay) {
  const origOnLine = channel.onLine;
  channel.onLine = (handler) => {
    for (const msg of replay.splice(0)) {
      try {
        handler(msg);
      } catch {}
    }
    origOnLine(handler);
  };
  return channel;
}

function wire(conn, token, kind, helloExtras = {}) {
  conn.setEncoding("utf8");
  conn.on("error", () => {});
  const buffered = [];
  const channel = {
    conn,
    send(record) {
      if (!conn.destroyed) conn.write(`${JSON.stringify(record)}\n`);
    },
    close() {
      conn.destroy();
    },
    _handlers: [],
    onLine(handler) {
      channel._handlers.push(handler);
      if (buffered.length) {
        const early = buffered.splice(0);
        for (const msg of early) {
          try {
            handler(msg);
          } catch {}
        }
      }
    },
  };
  conn.write(`${JSON.stringify({ type: "hello", token, kind, ...helloExtras })}\n`);
  let buf = "";
  conn.on("data", (chunk) => {
    buf += chunk;
    // A read cursor: complete records advance `pos`, the remainder is copied once.
    let pos = 0;
    for (;;) {
      const at = buf.indexOf("\n", pos);
      if (at === -1) break;
      const line = buf.slice(pos, at).replace(/\r$/, "");
      pos = at + 1;
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (channel._handlers.length === 0) {
        buffered.push(msg);
        continue;
      }
      for (const handler of channel._handlers) {
        try {
          handler(msg);
        } catch {}
      }
    }
    if (pos > 0) buf = buf.slice(pos);
  });
  return channel;
}

/**
 * Resolves the daemon home a client should talk to:
 * explicit `--home`, then `PIPI_HOME`, then the desktop app's home when it has
 * daemon state, and finally the legacy CLI-only `~/.pipi` fallback.
 */
export function daemonHome(home, { env = process.env, platform = process.platform, fs: fsLike = fs } = {}) {
  if (home) return home;
  if (typeof env.PIPI_HOME === "string" && env.PIPI_HOME.trim()) return env.PIPI_HOME;
  const api = pathApi(platform);
  const desktop = desktopAppDaemonHome(platform, env);
  if (pathExists(fsLike, api.join(desktop, "daemon.json")) || pathExists(fsLike, api.join(desktop, "sessions.jsonl"))) return desktop;
  return defaultHome(env, platform);
}


/**
 * One-shot daemon ensure used by the native UI: start or replace the detached
 * daemon exactly as a control connection would, print the resulting instance
 * summary, close the probe connection, and exit. No relay process stays behind.
 */
async function ensureMain() {
  const args = process.argv.slice(2);
  const homeAt = args.indexOf("--home");
  const home = daemonHome(homeAt >= 0 ? args[homeAt + 1] : undefined);
  try {
    const channel = await connectDaemon({ home, kind: "ui", timeoutMs: 10_000 });
    const instance = await readInstance(home);
    channel.close();
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        home,
        pid: instance?.pid,
        controlPort: instance?.controlPort,
        mcpPort: instance?.mcpPort,
        httpPort: instance?.httpPort ?? instance?.mcpPort,
        fingerprint: instance?.fingerprint,
        ...(instance?.loginSessionId ? { loginSessionId: instance.loginSessionId } : {}),
        staleDaemon: channel.staleDaemon === true,
        ...(channel.staleLoginSession ? { staleLoginSession: true } : {}),
        ...(channel.daemonLoginSessionId ? { daemonLoginSessionId: channel.daemonLoginSessionId } : {}),
        ...(channel.expectedLoginSessionId ? { expectedLoginSessionId: channel.expectedLoginSessionId } : {}),
      })}\n`,
    );
  } catch (error) {
    process.stderr.write(`daemon-client ensure: ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  }
}

const invokedAs = process.argv[1] ? path.resolve(process.argv[1]) : "";
const moduleFile = path.resolve(fileURLToPath(import.meta.url));
if (invokedAs === moduleFile && process.argv.includes("--ensure")) {
  void ensureMain();
}
