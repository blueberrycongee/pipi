// Shared data-plane host for external coding-agent bridges.
//
// pipi-daemon speaks one NDJSON envelope per LF-terminated line over stdin/stdout:
//   daemon → host: {op:"open",sessionId,config} | {op:"in",sessionId,line}
//                  | {op:"close",sessionId,force?} | {op:"shutdown"}
//   host → daemon: {type:"opened",sessionId} | {type:"out",sessionId,line}
//                  | {type:"err",sessionId,text} | {type:"exit",sessionId,code,signal}
//
// Each `open` creates an isolated in-memory external-agent session. Keeping those
// adapters here — rather than inside pipi-daemon — preserves the control plane's
// crash isolation while replacing N resident bridge processes with one host.
import { AsyncLocalStorage } from "node:async_hooks";
import { detachRemainder } from "./env-paths.mjs";
import { createExternalAgentSession } from "./external-agent.mjs";

function idleExitMs() {
  const primary = process.env.PIPI_BRIDGE_IDLE_EXIT_MS;
  const legacy = process.env.PIPI_EXTERNAL_HOST_IDLE_MS;
  const raw = primary !== undefined && primary !== "" ? primary : legacy;
  if (raw !== undefined && raw !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return Math.floor(value);
  }
  return 5 * 60_000;
}
const sessions = new Map();
const sessionContext = new AsyncLocalStorage();
let idleTimer;
let shuttingDown = false;
let inFlight = 0;

function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function writeOutFrame(sessionId, line, instanceId) {
  process.stdout.write(`{"type":"out","sessionId":${JSON.stringify(sessionId)},"instanceId":${JSON.stringify(instanceId ?? null)},"line":${JSON.stringify(line)}}\n`);
}

function hostError(text) {
  try {
    process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
  } catch {}
}

function errorText(error) {
  return error instanceof Error ? error.stack || error.message : String(error);
}

function sendExit(entry, code, signal) {
  if (!entry || entry.exitSent) return;
  entry.exitSent = true;
  write({ type: "exit", sessionId: entry.id, instanceId: entry.instanceId, code: code ?? null, signal: signal ?? null });
}

function cancelIdleTimer() {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = undefined;
}

function armIdleTimer() {
  cancelIdleTimer();
  const idleMs = idleExitMs();
  if (shuttingDown || idleMs === 0 || sessions.size > 0 || inFlight > 0) return;
  idleTimer = setTimeout(() => shutdown(0), idleMs);
  idleTimer.unref?.();
}

function closeSession(sessionId, { force = false, error, instanceId } = {}) {
  const entry = sessions.get(sessionId);
  if (!entry) return false;
  if (instanceId !== undefined && entry.instanceId !== instanceId) return false;
  sessions.delete(sessionId);
  if (error) write({ type: "err", sessionId, instanceId: entry.instanceId, text: errorText(error) });
  try {
    entry.session?.close({ force });
  } catch (closeError) {
    write({ type: "err", sessionId, instanceId: entry.instanceId, text: errorText(closeError) });
  }
  sendExit(entry, force ? null : 0, force ? "SIGKILL" : null);
  armIdleTimer();
  return true;
}

function openSession(sessionId, config, instanceId) {
  if (!sessionId || shuttingDown) return;
  const previous = sessions.get(sessionId);
  if (previous) closeSession(sessionId, { force: true, instanceId: previous.instanceId });
  const entry = { id: sessionId, instanceId, session: undefined, exitSent: false };
  sessions.set(sessionId, entry);
  try {
    sessionContext.run(sessionId, () => {
      entry.session = createExternalAgentSession(config && typeof config === "object" ? config : {}, {
        emit(record) {
          writeOutFrame(sessionId, JSON.stringify(record), instanceId);
        },
        onStderr(text) {
          write({ type: "err", sessionId, instanceId, text: String(text) });
        },
        onExit(code, signal) {
          sendExit(entry, code, signal);
        },
        onChildProcess(event) {
          if (!event || !Number.isInteger(event.pid) || event.pid <= 0) return;
          write({
            type: "child_process",
            sessionId,
            instanceId,
            action: event.action === "exited" ? "exited" : "started",
            pid: event.pid,
            pgid: Number.isInteger(event.pgid) && event.pgid > 0 ? event.pgid : event.pid,
          });
        },
      });
    });
  } catch (error) {
    closeSession(sessionId, { force: true, error });
    return;
  }
  write({ type: "opened", sessionId, instanceId });
  armIdleTimer();
}

function isolateFailure(error) {
  const sessionId = sessionContext.getStore();
  if (sessionId && sessions.has(sessionId)) {
    closeSession(sessionId, { force: true, error });
    return true;
  }
  return false;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  for (const sessionId of [...sessions.keys()]) {
    try {
      closeSession(sessionId, { force: true });
    } catch {}
  }
  setImmediate(() => process.exit(code));
}

function handleRecord(record) {
  if (!record || typeof record !== "object") return;
  cancelIdleTimer();
  inFlight++;
  try {
    handleRecordInFlight(record);
  } finally {
    inFlight--;
    armIdleTimer();
  }
}

function handleRecordInFlight(record) {
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : "";
  switch (record.op) {
    case "open":
      openSession(sessionId, record.config, record.instanceId);
      return;
    case "in": {
      const entry = sessions.get(sessionId);
      if (!entry?.session || typeof record.line !== "string") return;
      if (record.instanceId !== undefined && entry.instanceId !== record.instanceId) return;
      try {
        sessionContext.run(sessionId, () => entry.session.handleLine(record.line));
      } catch (error) {
        closeSession(sessionId, { force: true, error });
      }
      return;
    }
    case "close":
      closeSession(sessionId, { force: record.force === true, instanceId: record.instanceId });
      return;
    case "shutdown":
      shutdown(0);
      return;
    default:
      break;
  }
}

process.on("uncaughtException", (error) => {
  if (!isolateFailure(error)) {
    hostError(`external-bridge-host[${process.pid}] uncaught exception: ${errorText(error)}`);
    shutdown(1);
  }
});

process.on("unhandledRejection", (reason) => {
  if (!isolateFailure(reason)) {
    hostError(`external-bridge-host[${process.pid}] unhandled rejection: ${errorText(reason)}`);
    shutdown(1);
  }
});

for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"]) {
  process.on(sig, () => shutdown(128 + { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[sig]));
}

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const buf = stdinBuf + chunk;
  let pos = 0;
  for (;;) {
    const at = buf.indexOf("\n", pos);
    if (at === -1) break;
    const line = buf.slice(pos, at).replace(/\r$/, "");
    pos = at + 1;
    if (line.trim()) {
      try {
        handleRecord(JSON.parse(line));
      } catch (error) {
        hostError(`external-bridge-host[${process.pid}] bad command: ${errorText(error)}`);
      }
    }
  }
  stdinBuf = detachRemainder(buf, pos);
});
process.stdin.on("end", () => shutdown(0));
armIdleTimer();
