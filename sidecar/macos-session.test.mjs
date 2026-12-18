import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";
import { connectDaemon } from "./daemon-client.mjs";
import {
  currentMacosLoginSessionId,
  detectProcessAquaLoginSessionId,
  detectProcessAuditSessionId,
  extractAquaAuditSessionId,
  formatAquaLoginSessionId,
  isMacosLoginSessionMismatch,
  normalizeMacosLoginSessionId,
  parseLaunchctlAuditSessionId,
  parseLaunchctlManagerName,
  parseMacosLoginSessionOutput,
} from "./macos-session.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(__dirname, "pipi-daemon.mjs");
const FAKE_DEVIN = path.join(__dirname, "..", "dev", "fake-devin-acp.mjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const removeTmp = async (dir) => {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== "ENOTEMPTY" && error.code !== "EBUSY") throw error;
      await sleep(50);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
};

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitUntil(pred, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

function readInstance(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function sendCall(channel, type, payload = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const id = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
    channel.onLine((msg) => {
      if (msg?.id !== id) return;
      clearTimeout(timer);
      if (msg.type === "error") reject(new Error(msg.error || `${type} failed`));
      else resolve(msg);
    });
    channel.send({ id, type, ...payload });
  });
}

function waitHello(channel, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for hello")), timeoutMs);
    channel.onLine((msg) => {
      if (msg?.type !== "hello") return;
      clearTimeout(timer);
      resolve(msg);
    });
  });
}

function waitSessionResponse(channel, sessionId, requestId, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for session response ${requestId}`)), timeoutMs);
    channel.onLine((msg) => {
      if (msg?.type !== "out" || msg.sessionId !== sessionId || typeof msg.line !== "string") return;
      try {
        const rec = JSON.parse(msg.line);
        if (rec?.type === "response" && rec.id === requestId) {
          clearTimeout(timer);
          resolve(rec);
        }
      } catch {}
    });
  });
}

test("macOS launchctl parsers strictly require security context asid and Aqua session type", () => {
  const pidOutput = `pid/12345 = {\n\ttype = pid\n\thandle = 12345\n\tsecurity context = {\n\t\tuid = 501\n\t\tasid = 100021\n\t}\n}`;
  const strayAsidOutput = `pid/12345 = {\n\ttype = pid\n\tasid = 999999\n\tsecurity context = {\n\t\tuid = 501\n\t}\n}`;
  const procinfoOutput = `program path = /Applications/pipi.app/Contents/MacOS/pipi\n\taudit session id = 100042\n\tsession = Aqua\n`;
  const backgroundProcinfo = `program path = /usr/bin/sshd\n\taudit session id = 100053\n\tsession = Background\n`;

  assert.equal(parseLaunchctlManagerName("Aqua\n"), "Aqua");
  assert.equal(parseLaunchctlManagerName("  StandardIO \n"), "StandardIO");
  assert.equal(parseLaunchctlAuditSessionId(pidOutput), "100021");
  assert.equal(parseLaunchctlAuditSessionId(strayAsidOutput), undefined, "must never read stray asid outside security context");
  assert.equal(parseLaunchctlAuditSessionId(procinfoOutput), "100042");
  assert.equal(parseMacosLoginSessionOutput(pidOutput, "Aqua\n"), "aqua:100021");
  assert.equal(parseMacosLoginSessionOutput(procinfoOutput), "aqua:100042");
  assert.equal(parseMacosLoginSessionOutput(pidOutput, "Background\n"), undefined);
  assert.equal(parseMacosLoginSessionOutput(pidOutput, "StandardIO\n"), undefined);
  assert.equal(parseMacosLoginSessionOutput(backgroundProcinfo), undefined);
  assert.equal(formatAquaLoginSessionId(100021), "aqua:100021");
  assert.equal(formatAquaLoginSessionId(0), undefined);
  assert.equal(normalizeMacosLoginSessionId("  AQUA:100021 "), "aqua:100021");
  assert.equal(normalizeMacosLoginSessionId("100021"), undefined);
  assert.equal(extractAquaAuditSessionId("aqua:100021"), "100021");

  let launchctlCalls = 0;
  const fakeExec = (_cmd, args) => {
    launchctlCalls++;
    if (args[0] === "managername") return "Aqua\n";
    if (args[0] === "print" && args[1] === "pid/777") return pidOutput;
    throw new Error("unexpected args");
  };

  assert.equal(currentMacosLoginSessionId({ platform: "linux", env: {}, pid: 777, execFileSync: fakeExec }), undefined);
  assert.equal(currentMacosLoginSessionId({ platform: "win32", env: {}, pid: 777, execFileSync: fakeExec }), undefined);
  assert.equal(launchctlCalls, 0, "non-macOS never invokes launchctl");

  assert.equal(currentMacosLoginSessionId({ platform: "darwin", env: {}, pid: 777, execFileSync: fakeExec }), "aqua:100021");
  assert.equal(
    currentMacosLoginSessionId({
      platform: "darwin",
      env: {},
      pid: 777,
      execFileSync: (_cmd, args) => (args[0] === "managername" ? "Background\n" : pidOutput),
    }),
    undefined,
    "non-Aqua Background/SSH sessions return undefined",
  );
  assert.equal(
    currentMacosLoginSessionId({
      platform: "darwin",
      env: { PIPI_MACOS_LOGIN_SESSION_ID: "" },
      pid: 777,
      execFileSync: fakeExec,
    }),
    undefined,
    "explicit empty override disables Aqua session detection",
  );
  assert.equal(detectProcessAuditSessionId(777, { platform: "darwin", execFileSync: fakeExec }), "100021");
});

test("isMacosLoginSessionMismatch requires both sides confirmed Aqua and never kills Background/SSH daemons", () => {
  assert.equal(isMacosLoginSessionMismatch({ clientSessionId: "aqua:100042", daemonSessionId: "aqua:100042" }), false);
  assert.equal(isMacosLoginSessionMismatch({ clientSessionId: "aqua:100042", daemonSessionId: "aqua:100021" }), true);
  assert.equal(
    isMacosLoginSessionMismatch({ clientSessionId: undefined, daemonSessionId: "aqua:100021" }),
    false,
    "headless/SSH client never kills a running daemon",
  );

  // Aqua client connecting to a Background/SSH daemon with NO loginSessionId and a different numeric ASID (100053):
  // `login/100053` is NOT an Aqua domain -> must NEVER trigger mismatch/kill.
  const backgroundDaemonExec = (_cmd, args) => {
    if (args[0] === "print" && args[1] === "pid/88") {
      return `pid/88 = {\n\tsecurity context = {\n\t\tuid = 501\n\t\tasid = 100053\n\t}\n}`;
    }
    throw new Error("Could not print domain: 125");
  };
  assert.equal(
    detectProcessAquaLoginSessionId(88, { platform: "darwin", execFileSync: backgroundDaemonExec }),
    undefined,
  );
  assert.equal(
    isMacosLoginSessionMismatch({
      clientSessionId: "aqua:100042",
      daemonSessionId: undefined,
      daemonPid: 88,
      platform: "darwin",
      execFileSync: backgroundDaemonExec,
    }),
    false,
    "Aqua client must never kill a Background/SSH daemon without confirmed Aqua session type",
  );

  // Older daemon explicitly confirmed as Aqua via `login/<asid>` with a different ASID IS a mismatch.
  const olderAquaDaemonExec = (_cmd, args) => {
    if (args[0] === "print" && args[1] === "pid/99") {
      return `pid/99 = {\n\tsecurity context = {\n\t\tuid = 501\n\t\tasid = 100021\n\t}\n}`;
    }
    if (args[0] === "print" && args[1] === "login/100021") {
      return `gui/501 = {\n\tsession = Aqua\n\tsecurity context = {\n\t\tuid = 501\n\t\tasid = 100021\n\t}\n}`;
    }
    throw new Error("unexpected args");
  };
  assert.equal(
    isMacosLoginSessionMismatch({
      clientSessionId: "aqua:100042",
      daemonSessionId: undefined,
      daemonPid: 99,
      platform: "darwin",
      execFileSync: olderAquaDaemonExec,
    }),
    true,
    "older daemon explicitly confirmed as another Aqua session triggers safe rebuild",
  );
});

test("Aqua UI never kills a Background/no-loginSessionId daemon with a real live PID on connect", async (t) => {
  const tmp = tempDir("pipi-bg-daemon-keep-");
  const home = path.join(tmp, "home");
  const prevLoginEnv = process.env.PIPI_MACOS_LOGIN_SESSION_ID;
  t.after(async () => {
    if (prevLoginEnv === undefined) delete process.env.PIPI_MACOS_LOGIN_SESSION_ID;
    else process.env.PIPI_MACOS_LOGIN_SESSION_ID = prevLoginEnv;
    const inst = readInstance(home);
    if (inst?.pid) {
      try {
        process.kill(inst.pid, "SIGTERM");
      } catch {}
    }
    await removeTmp(tmp);
  });

  // Start a real daemon without `loginSessionId` (real live PID > 0).
  const bgDaemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
    env: { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "10000", PIPI_MACOS_LOGIN_SESSION_ID: "" },
    stdio: "ignore",
  });
  t.after(() => {
    try {
      bgDaemon.kill("SIGTERM");
    } catch {}
  });
  await waitUntil(() => Boolean(readInstance(home)));
  const bgInst = readInstance(home);
  assert.ok(Number.isInteger(bgInst.pid) && bgInst.pid > 0, "daemon has a real live PID");
  assert.equal(processAlive(bgInst.pid), true);
  assert.equal(bgInst.loginSessionId, undefined);

  // Verify PID fallback against this real live PID returns false when launchd reports Background.
  assert.equal(
    isMacosLoginSessionMismatch({
      clientSessionId: "aqua:100099",
      daemonSessionId: undefined,
      daemonPid: bgInst.pid,
      platform: "darwin",
      execFileSync: (_cmd, args) => {
        if (args[0] === "print" && args[1] === `pid/${bgInst.pid}`) {
          return `pid/${bgInst.pid} = {\n\tsecurity context = {\n\t\tuid = 501\n\t\tasid = 100053\n\t}\n}`;
        }
        throw new Error("Could not print domain: 125");
      },
    }),
    false,
    "real live PID in Background session is never classified as an Aqua mismatch",
  );

  // Connect end-to-end using the host's real macOS session detection (no override) against the live PID daemon:
  // `connectDaemon` probes `bgInst.pid` via real launchctl and must keep the daemon alive without killing it.
  delete process.env.PIPI_MACOS_LOGIN_SESSION_ID;
  const ch = await connectDaemon({ home, kind: "ui", timeoutMs: 5000 });
  t.after(() => ch.close());
  await waitHello(ch);
  assert.equal(readInstance(home)?.pid, bgInst.pid, "live daemon without loginSessionId is preserved without false kill");
  assert.equal(processAlive(bgInst.pid), true);
  assert.equal(ch.staleDaemon, undefined);
});

test("connectDaemon safely rebuilds cross-session daemon, preserves state, and reaps BOTH bridge host and independent-PGID ACP child", async (t) => {
  const tmp = tempDir("pipi-macos-session-rebuild-");
  const home = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLoginEnv = process.env.PIPI_MACOS_LOGIN_SESSION_ID;
  t.after(async () => {
    if (prevLoginEnv === undefined) delete process.env.PIPI_MACOS_LOGIN_SESSION_ID;
    else process.env.PIPI_MACOS_LOGIN_SESSION_ID = prevLoginEnv;
    const inst = readInstance(home);
    if (inst?.pid) {
      try {
        process.kill(inst.pid, "SIGTERM");
      } catch {}
    }
    await removeTmp(tmp);
  });

  const oldDaemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
    env: {
      ...process.env,
      HOME: tmp,
      PIPI_DAEMON_POOL: "0",
      PIPI_DAEMON_IDLE_EXIT_MS: "10000",
      PIPI_MACOS_LOGIN_SESSION_ID: "aqua:100001",
    },
    stdio: "ignore",
  });
  t.after(() => {
    try {
      oldDaemon.kill("SIGTERM");
    } catch {}
  });
  await waitUntil(() => Boolean(readInstance(home)));
  const oldInst = readInstance(home);
  assert.equal(oldInst.loginSessionId, "aqua:100001");

  process.env.PIPI_MACOS_LOGIN_SESSION_ID = "aqua:100001";
  const sameConn = await connectDaemon({ home, kind: "ui", timeoutMs: 6000 });
  const sameHello = await waitHello(sameConn);
  assert.equal(sameHello.loginSessionId, "aqua:100001");
  assert.equal(readInstance(home)?.pid, oldInst.pid, "same Aqua login session must not restart daemon");

  // Wrapper records BOTH its own PID (independent-PGID ACP child) AND its parent PID (external-bridge-host.mjs).
  const pidInfoFile = path.join(tmp, "acp-pids.json");
  const fakeWrapper = path.join(tmp, "fake-devin-wrapper.mjs");
  fs.writeFileSync(
    fakeWrapper,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(pidInfoFile)}, JSON.stringify({ acpPid: process.pid, bridgeHostPid: process.ppid }));\nawait import(${JSON.stringify(FAKE_DEVIN)});\n`,
  );
  await sendCall(sameConn, "config", {
    linger: true,
    agents: [{ id: "devin", name: "Devin", driver: "acp", available: true, enabled: true }],
    customAgents: [{ id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper] }],
  });
  const attached = await sendCall(sameConn, "attach", {
    session: {
      title: "Survives rebuild",
      cwd: workDir,
      agentId: "devin",
      agentName: "Devin",
      driver: "acp",
      runtimeMode: "full-access",
      customAgent: { id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper] },
    },
  });
  const savedSessionId = attached.session.id;
  // Wait on real RPC response instead of fixed sleep so handshake readiness is deterministic.
  const modelsDone = waitSessionResponse(sameConn, savedSessionId, "m_ready");
  sameConn.send({ type: "in", sessionId: savedSessionId, line: JSON.stringify({ id: "m_ready", type: "get_available_models" }) });
  const modelsResp = await modelsDone;
  assert.equal(modelsResp.success, true, "ACP handshake completed");

  const { acpPid: oldAcpPid, bridgeHostPid: oldBridgeHostPid } = JSON.parse(fs.readFileSync(pidInfoFile, "utf8"));
  assert.equal(processAlive(oldBridgeHostPid), true, "external-bridge-host is alive before rebuild");
  assert.equal(processAlive(oldAcpPid), true, "independent-PGID ACP child is alive before rebuild");
  sameConn.close();

  // Headless/SSH UI must NOT kill running Aqua daemon.
  process.env.PIPI_MACOS_LOGIN_SESSION_ID = "";
  const headlessConn = await connectDaemon({ home, kind: "ui", timeoutMs: 6000 });
  await waitHello(headlessConn);
  assert.equal(readInstance(home)?.pid, oldInst.pid, "headless/SSH UI must not kill running Aqua daemon");
  headlessConn.close();

  // Concurrent UI clients connecting from NEW Aqua session aqua:100002 must produce ONE healthy replacement daemon.
  process.env.PIPI_MACOS_LOGIN_SESSION_ID = "aqua:100002";
  const [newConnA, newConnB] = await Promise.all([
    connectDaemon({ home, kind: "ui", timeoutMs: 8000 }),
    connectDaemon({ home, kind: "ui", timeoutMs: 8000 }),
  ]);
  t.after(() => {
    newConnA.close();
    newConnB.close();
  });
  const [helloA, helloB] = await Promise.all([waitHello(newConnA), waitHello(newConnB)]);
  const newInst = readInstance(home);

  assert.notEqual(newInst.pid, oldInst.pid, "mismatched Aqua session triggers safe daemon rebuild");
  assert.equal(newInst.loginSessionId, "aqua:100002");
  assert.equal(helloA.loginSessionId, "aqua:100002");
  assert.equal(helloB.loginSessionId, "aqua:100002");
  assert.equal(newConnA.conn.remotePort, newInst.controlPort, "client A landed on the single replacement daemon port");
  assert.equal(newConnB.conn.remotePort, newInst.controlPort, "client B landed on the exact same replacement daemon port (no double spawn)");
  assert.equal(helloA.sessions.some((s) => s.id === savedSessionId), true, "saved session registry survives rebuild");
  await waitUntil(() => !processAlive(oldInst.pid), 4000);
  await waitUntil(() => !processAlive(oldBridgeHostPid), 4000);
  await waitUntil(() => !processAlive(oldAcpPid), 4000);
  assert.equal(processAlive(oldBridgeHostPid), false, "old external-bridge-host is cleanly reaped");
  assert.equal(processAlive(oldAcpPid), false, "old ACP child is cleanly reaped");
  assert.equal(readInstance(home)?.pid, newInst.pid, "new daemon.json remains intact");

  // Also verify SIGKILLing external-bridge-host causes daemon to reap its tracked independent-PGID ACP child.
  const pidInfoFile2 = path.join(tmp, "acp-pids-2.json");
  const fakeWrapper2 = path.join(tmp, "fake-devin-wrapper-2.mjs");
  fs.writeFileSync(
    fakeWrapper2,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(pidInfoFile2)}, JSON.stringify({ acpPid: process.pid, bridgeHostPid: process.ppid }));\nawait import(${JSON.stringify(FAKE_DEVIN)});\n`,
  );
  await sendCall(newConnA, "config", {
    linger: true,
    agents: [{ id: "devin", name: "Devin", driver: "acp", available: true, enabled: true }],
    customAgents: [{ id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper2] }],
  });
  const attached2 = await sendCall(newConnA, "attach", {
    session: {
      title: "Crash reap test",
      cwd: workDir,
      agentId: "devin",
      agentName: "Devin",
      driver: "acp",
      runtimeMode: "full-access",
      customAgent: { id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper2] },
    },
  });
  const ready2 = waitSessionResponse(newConnA, attached2.session.id, "m_ready2");
  newConnA.send({ type: "in", sessionId: attached2.session.id, line: JSON.stringify({ id: "m_ready2", type: "get_available_models" }) });
  await ready2;
  const { acpPid: crashAcpPid, bridgeHostPid: crashBridgePid } = JSON.parse(fs.readFileSync(pidInfoFile2, "utf8"));
  assert.equal(processAlive(crashBridgePid), true);
  assert.equal(processAlive(crashAcpPid), true);
  process.kill(crashBridgePid, "SIGKILL");
  await waitUntil(() => !processAlive(crashAcpPid), 4000);
  assert.equal(processAlive(crashAcpPid), false, "daemon reaps independent-PGID ACP child after bridge host SIGKILL crash");
});

test("old daemon shutdown never deletes a replacement daemon's daemon.json", async (t) => {
  const tmp = tempDir("pipi-daemon-json-owner-");
  const home = path.join(tmp, "home");
  const prevLoginEnv = process.env.PIPI_MACOS_LOGIN_SESSION_ID;
  process.env.PIPI_MACOS_LOGIN_SESSION_ID = "";
  t.after(async () => {
    if (prevLoginEnv === undefined) delete process.env.PIPI_MACOS_LOGIN_SESSION_ID;
    else process.env.PIPI_MACOS_LOGIN_SESSION_ID = prevLoginEnv;
    await removeTmp(tmp);
  });

  const daemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
    env: { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "10000" },
    stdio: "ignore",
  });
  t.after(() => {
    try {
      daemon.kill("SIGTERM");
    } catch {}
  });
  await waitUntil(() => Boolean(readInstance(home)));
  const oldInst = readInstance(home);

  // Overwrite daemon.json as if a newer replacement daemon already claimed the home.
  const replacementInst = { ...oldInst, pid: oldInst.pid + 99999, token: "newer-replacement-token" };
  fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify(replacementInst, null, 2), { mode: 0o600 });

  daemon.kill("SIGTERM");
  await waitUntil(() => !processAlive(oldInst.pid), 4000);
  const after = readInstance(home);
  assert.equal(after?.token, "newer-replacement-token", "exiting old daemon must not unlink a newer daemon's daemon.json");
});

test("connectDaemon caps cross-session restart at one attempt and marks staleLoginSession", async (t) => {
  const tmp = tempDir("pipi-macos-session-noloop-");
  const home = path.join(tmp, "home");
  const prevLoginEnv = process.env.PIPI_MACOS_LOGIN_SESSION_ID;
  const prevDaemonEnv = process.env.PIPI_DAEMON_LOGIN_SESSION_ID;
  t.after(async () => {
    if (prevLoginEnv === undefined) delete process.env.PIPI_MACOS_LOGIN_SESSION_ID;
    else process.env.PIPI_MACOS_LOGIN_SESSION_ID = prevLoginEnv;
    if (prevDaemonEnv === undefined) delete process.env.PIPI_DAEMON_LOGIN_SESSION_ID;
    else process.env.PIPI_DAEMON_LOGIN_SESSION_ID = prevDaemonEnv;
    const inst = readInstance(home);
    if (inst?.pid) {
      try {
        process.kill(inst.pid, "SIGTERM");
      } catch {}
    }
    await removeTmp(tmp);
  });

  process.env.PIPI_DAEMON_LOGIN_SESSION_ID = "aqua:100001";
  process.env.PIPI_MACOS_LOGIN_SESSION_ID = "aqua:100002";

  const first = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
    env: { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "10000" },
    stdio: "ignore",
  });
  t.after(() => {
    try {
      first.kill("SIGTERM");
    } catch {}
  });
  await waitUntil(() => Boolean(readInstance(home)));
  const firstPid = readInstance(home).pid;

  const conn = await connectDaemon({ home, kind: "ui", timeoutMs: 8000 });
  t.after(() => conn.close());
  const hello = await waitHello(conn);
  const secondPid = readInstance(home).pid;

  assert.notEqual(secondPid, firstPid, "attempts one rebuild on mismatch");
  assert.equal(hello.loginSessionId, "aqua:100001", "keeps the connection after one attempt instead of looping forever");
  assert.equal(conn.staleLoginSession, true, "surfaces staleLoginSession explicitly instead of pretending healthy");
});

test("background-off daemon lifecycle protects persistent monitors, triggers, linger, and running bash, while exiting promptly when truly idle", async (t) => {
  const tmp = tempDir("pipi-bg-off-lifecycle-");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLoginEnv = process.env.PIPI_MACOS_LOGIN_SESSION_ID;
  process.env.PIPI_MACOS_LOGIN_SESSION_ID = "";
  t.after(async () => {
    if (prevLoginEnv === undefined) delete process.env.PIPI_MACOS_LOGIN_SESSION_ID;
    else process.env.PIPI_MACOS_LOGIN_SESSION_ID = prevLoginEnv;
    await removeTmp(tmp);
  });

  // 1. linger=false + abrupt UI socket drop -> exits after grace window; stalled socket times out; reconnect keeps alive.
  {
    const home = path.join(tmp, "home-abrupt");
    const daemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
      env: {
        ...process.env,
        HOME: tmp,
        PIPI_DAEMON_POOL: "0",
        PIPI_DAEMON_IDLE_EXIT_MS: "300",
        PIPI_DAEMON_HANDSHAKE_TIMEOUT_MS: "150",
        PIPI_DAEMON_HOME_WATCHDOG_MS: "1000",
      },
      stdio: "ignore",
    });
    t.after(() => {
      try {
        daemon.kill("SIGTERM");
      } catch {}
    });
    await waitUntil(() => Boolean(readInstance(home)));
    const inst = readInstance(home);

    const ui = await connectDaemon({ home, kind: "ui", timeoutMs: 5000 });
    await waitHello(ui);
    await sendCall(ui, "config", { linger: false });

    const stalled = net.createConnection({ host: "127.0.0.1", port: inst.controlPort });
    stalled.on("error", () => {});
    t.after(() => stalled.destroy());

    ui.conn.destroy();
    await sleep(120);
    const ui2 = await connectDaemon({ home, kind: "ui", timeoutMs: 5000 });
    await waitHello(ui2);
    await sleep(350);
    assert.equal(processAlive(inst.pid), true, "UI reconnect within grace window keeps daemon alive");

    ui2.conn.destroy();
    await waitUntil(() => !processAlive(inst.pid), 4000);
    assert.equal(processAlive(inst.pid), false, "daemon exits after last UI disconnects with background off");
  }

  // 2. linger=true keeps daemon resident after last UI disconnects AND blocks quit shutdown_if_idle.
  {
    const home = path.join(tmp, "home-linger-on");
    const daemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
      env: { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "250" },
      stdio: "ignore",
    });
    t.after(() => {
      try {
        daemon.kill("SIGTERM");
      } catch {}
    });
    await waitUntil(() => Boolean(readInstance(home)));
    const inst = readInstance(home);

    const ui = await connectDaemon({ home, kind: "ui", timeoutMs: 5000 });
    await waitHello(ui);
    await sendCall(ui, "config", { linger: true });
    const deferred = await sendCall(ui, "shutdown_if_idle", { respectTriggers: true });
    assert.equal(deferred.shuttingDown, false, "linger=true blocks quit shutdown_if_idle");
    ui.conn.destroy();

    await sleep(450);
    assert.equal(processAlive(inst.pid), true, "linger=true keeps daemon alive past grace window");
    daemon.kill("SIGTERM");
    await waitUntil(() => !processAlive(inst.pid), 4000);
  }

  // 3. Persistent remote-host monitor, enabled trigger, and running bash all block quit shutdown_if_idle until cleared.
  {
    const home = path.join(tmp, "home-guards");
    const daemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
      env: { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "10000" },
      stdio: "ignore",
    });
    t.after(() => {
      try {
        daemon.kill("SIGTERM");
      } catch {}
    });
    await waitUntil(() => Boolean(readInstance(home)));
    const inst = readInstance(home);

    const ui = await connectDaemon({ home, kind: "ui", timeoutMs: 5000 });
    await waitHello(ui);
    await sendCall(ui, "config", {
      linger: false,
      agents: [{ id: "devin", name: "Devin", driver: "acp", available: true, enabled: true }],
      customAgents: [{ id: "devin", name: "Devin", command: process.execPath, args: [FAKE_DEVIN] }],
    });

    // Persistent remote-host monitor (`kind: "cli", persistent: true`) blocks quit shutdown.
    const monitor = await connectDaemon({ home, kind: "cli", persistent: true, timeoutMs: 5000 });
    await waitHello(monitor);
    const blockedByMonitor = await sendCall(ui, "shutdown_if_idle", { respectTriggers: true });
    assert.equal(blockedByMonitor.shuttingDown, false, "persistent remote-host monitor protects daemon from quit shutdown");
    monitor.close();
    await sleep(50);

    // Running bash command blocks quit shutdown until its response arrives.
    const attached = await sendCall(ui, "attach", {
      session: {
        title: "Bash guard",
        cwd: workDir,
        agentId: "devin",
        agentName: "Devin",
        driver: "acp",
        runtimeMode: "full-access",
        customAgent: { id: "devin", name: "Devin", command: process.execPath, args: [FAKE_DEVIN] },
      },
    });
    const bashDone = waitSessionResponse(ui, attached.session.id, "bash_1");
    ui.send({
      type: "in",
      sessionId: attached.session.id,
      line: JSON.stringify({ id: "bash_1", type: "bash", command: "node -e 'setTimeout(() => console.log(1), 350)'" }),
    });
    await sleep(40);
    const blockedByBash = await sendCall(ui, "shutdown_if_idle", { respectTriggers: true });
    assert.equal(blockedByBash.shuttingDown, false, "in-flight bash execution blocks quit shutdown");
    const bashRes = await bashDone;
    assert.equal(bashRes.success, true);

    // Real enabled trigger blocks quit shutdown_if_idle({ respectTriggers: true }) until deleted/paused.
    const createdTrigger = await sendCall(ui, "create_trigger", {
      trigger: {
        name: "Quit guard automation",
        source: { type: "schedule", cron: "0 0 1 1 *" },
        target: { type: "persona" },
        prompt: "ping",
      },
    });
    const blockedByTrigger = await sendCall(ui, "shutdown_if_idle", { respectTriggers: true });
    assert.equal(blockedByTrigger.shuttingDown, false, "enabled trigger protects daemon from quit shutdown");
    await sendCall(ui, "delete_trigger", { triggerId: createdTrigger.trigger.id });

    // Once monitor is gone, bash finished, and trigger removed, quit shutdown succeeds immediately.
    const shuttingDown = await sendCall(ui, "shutdown_if_idle", { respectTriggers: true });
    assert.equal(shuttingDown.shuttingDown, true, "quit shutdown proceeds once alone and idle");
    ui.close();
    await waitUntil(() => !processAlive(inst.pid), 4000);
  }
});

test("shutdown_now requires full-control UI, overrides linger and triggers, and cleanly reaps bridge host and ACP children", async (t) => {
  const tmp = tempDir("pipi-shutdown-now-");
  const home = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLoginEnv = process.env.PIPI_MACOS_LOGIN_SESSION_ID;
  process.env.PIPI_MACOS_LOGIN_SESSION_ID = "";
  t.after(async () => {
    if (prevLoginEnv === undefined) delete process.env.PIPI_MACOS_LOGIN_SESSION_ID;
    else process.env.PIPI_MACOS_LOGIN_SESSION_ID = prevLoginEnv;
    await removeTmp(tmp);
  });

  const pidInfoFile = path.join(tmp, "acp-pids.json");
  const fakeWrapper = path.join(tmp, "fake-devin-shutdown-wrapper.mjs");
  fs.writeFileSync(
    fakeWrapper,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(pidInfoFile)}, JSON.stringify({ acpPid: process.pid, bridgeHostPid: process.ppid }));\nawait import(${JSON.stringify(FAKE_DEVIN)});\n`,
  );

  const daemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
    env: { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "10000" },
    stdio: "ignore",
  });
  t.after(() => {
    try {
      daemon.kill("SIGTERM");
    } catch {}
  });
  await waitUntil(() => Boolean(readInstance(home)));
  const inst = readInstance(home);

  const ui = await connectDaemon({ home, kind: "ui", timeoutMs: 5000 });
  t.after(() => ui.close());
  await waitHello(ui);

  // Non-UI client is rejected.
  const cli = await connectDaemon({ home, kind: "cli", persistent: true, timeoutMs: 5000 });
  t.after(() => cli.close());
  await waitHello(cli);
  await assert.rejects(() => sendCall(cli, "shutdown_now"), /ui client required/);

  // Configure linger=true, enable a schedule trigger, and boot an ACP session under external-bridge-host.
  await sendCall(ui, "config", {
    linger: true,
    agents: [{ id: "devin", name: "Devin", driver: "acp", available: true, enabled: true }],
    customAgents: [{ id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper] }],
  });
  await sendCall(ui, "create_trigger", {
    trigger: {
      name: "Complete quit override test",
      source: { type: "schedule", cron: "0 0 1 1 *" },
      target: { type: "persona" },
      prompt: "ping",
    },
  });
  const attached = await sendCall(ui, "attach", {
    session: {
      title: "Shutdown now ACP session",
      cwd: workDir,
      agentId: "devin",
      agentName: "Devin",
      driver: "acp",
      runtimeMode: "full-access",
      customAgent: { id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper] },
    },
  });
  const ready = waitSessionResponse(ui, attached.session.id, "m_ready");
  ui.send({ type: "in", sessionId: attached.session.id, line: JSON.stringify({ id: "m_ready", type: "get_available_models" }) });
  await ready;

  const { acpPid, bridgeHostPid } = JSON.parse(fs.readFileSync(pidInfoFile, "utf8"));
  assert.equal(processAlive(bridgeHostPid), true);
  assert.equal(processAlive(acpPid), true);

  // Normal quit (`shutdown_if_idle`) stays deferred under linger + trigger + monitor.
  const deferred = await sendCall(ui, "shutdown_if_idle", { respectTriggers: true });
  assert.equal(deferred.shuttingDown, false);

  // Complete quit (`shutdown_now`) overrides linger, trigger, and persistent monitor, and reaps daemon + bridge + ACP child.
  const res = await sendCall(ui, "shutdown_now");
  assert.equal(res.shuttingDown, true);
  await waitUntil(() => !processAlive(inst.pid), 5000);
  await waitUntil(() => !processAlive(bridgeHostPid), 5000);
  await waitUntil(() => !processAlive(acpPid), 5000);
  assert.equal(processAlive(inst.pid), false, "daemon exited cleanly on shutdown_now");
  assert.equal(processAlive(bridgeHostPid), false, "external-bridge-host was reaped on shutdown_now");
  assert.equal(processAlive(acpPid), false, "ACP child was reaped on shutdown_now");
  assert.equal(fs.existsSync(path.join(home, "daemon.json")), false, "daemon.json file removed after clean shutdown_now");
});

test("shutdown_now rejects late attach/prewarm/session_start work and leaves no orphan child processes", async (t) => {
  const tmp = tempDir("pipi-shutdown-drain-");
  const home = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLoginEnv = process.env.PIPI_MACOS_LOGIN_SESSION_ID;
  process.env.PIPI_MACOS_LOGIN_SESSION_ID = "";
  t.after(async () => {
    if (prevLoginEnv === undefined) delete process.env.PIPI_MACOS_LOGIN_SESSION_ID;
    else process.env.PIPI_MACOS_LOGIN_SESSION_ID = prevLoginEnv;
    await removeTmp(tmp);
  });

  const lateSpawnMarker = path.join(tmp, "late-spawn-pid.json");
  const fakeWrapper = path.join(tmp, "fake-devin-late-wrapper.mjs");
  fs.writeFileSync(
    fakeWrapper,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(lateSpawnMarker)}, JSON.stringify({ acpPid: process.pid, bridgeHostPid: process.ppid }));\nawait import(${JSON.stringify(FAKE_DEVIN)});\n`,
  );

  const daemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", home], {
    env: { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "1", PIPI_DAEMON_POOL_DELAY_MS: "20", PIPI_DAEMON_IDLE_EXIT_MS: "10000" },
    stdio: "ignore",
  });
  t.after(() => {
    try {
      daemon.kill("SIGTERM");
    } catch {}
  });
  await waitUntil(() => Boolean(readInstance(home)));
  const inst = readInstance(home);

  const ui = await connectDaemon({ home, kind: "ui", timeoutMs: 5000 });
  t.after(() => ui.close());
  await waitHello(ui);
  await sendCall(ui, "config", {
    linger: true,
    agents: [{ id: "devin", name: "Devin", driver: "acp", available: true, enabled: true }],
    customAgents: [{ id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper] }],
  });

  // Trigger shutdown_now and immediately fire late attach, prewarm, and session_start tool requests during the drain window.
  const shutdownReq = sendCall(ui, "shutdown_now");
  const lateAttach = sendCall(ui, "attach", {
    session: {
      title: "Late attach during shutdown",
      cwd: workDir,
      agentId: "devin",
      agentName: "Devin",
      driver: "acp",
      runtimeMode: "full-access",
      customAgent: { id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper] },
    },
  });
  const latePrewarm = sendCall(ui, "prewarm", {
    session: {
      cwd: workDir,
      agentId: "devin",
      agentName: "Devin",
      driver: "acp",
      runtimeMode: "full-access",
      customAgent: { id: "devin", name: "Devin", command: process.execPath, args: [fakeWrapper] },
    },
  });
  const lateTool = sendCall(ui, "tool", {
    name: "session_start",
    args: { agent: "devin", cwd: workDir, prompt: "hello" },
  });

  const shutdownRes = await shutdownReq;
  assert.equal(shutdownRes.shuttingDown, true);
  await assert.rejects(() => lateAttach, /daemon shutting down/);
  await assert.rejects(() => latePrewarm, /daemon shutting down/);
  await assert.rejects(() => lateTool, /daemon shutting down/);

  await waitUntil(() => !processAlive(inst.pid), 5000);
  await sleep(150);
  assert.equal(fs.existsSync(path.join(home, "daemon.json")), false, "daemon.json file removed after shutdown_now drain");
  assert.equal(fs.existsSync(lateSpawnMarker), false, "no late ACP child process was spawned during shutdown drain");
});
