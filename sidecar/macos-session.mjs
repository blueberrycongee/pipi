// macOS Aqua login-session (kernel Audit Session ID) detection.
//
// A detached `pipi-daemon` that survives a macOS graphical logout keeps its old
// Mach bootstrap namespace and audit session. After re-login, child processes
// spawned by that stale daemon (such as ACP CLIs connecting to
// `com.apple.trustd.agent` for TLS verification) fail with `OSStatus -26276` /
// XPC errors. Recording each process's kernel `asid` for Aqua graphical
// sessions lets a UI client in a newer login session replace the stale daemon
// cleanly while preserving every saved session and memory record.
import { execFileSync as defaultExecFileSync } from "node:child_process";

const LAUNCHCTL_PATH = "/bin/launchctl";
const LAUNCHCTL_BUDGET_MS = 1500;
const AQUA_SESSION_RE = /^aqua:([1-9]\d*)$/;

/** Normalizes a canonical Aqua login session identifier (`aqua:<asid>`), or returns undefined. */
export function normalizeMacosLoginSessionId(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  const match = AQUA_SESSION_RE.exec(trimmed);
  return match ? `aqua:${match[1]}` : undefined;
}

/** Formats a positive integer audit session ID as a canonical Aqua login session ID. */
export function formatAquaLoginSessionId(asid) {
  const text = typeof asid === "number" && Number.isInteger(asid) && asid > 0 ? String(asid) : typeof asid === "string" ? asid.trim() : "";
  return /^[1-9]\d*$/.test(text) ? `aqua:${text}` : undefined;
}

/** Extracts the numeric audit session ID from a canonical `aqua:<asid>` string. */
export function extractAquaAuditSessionId(sessionId) {
  const normalized = normalizeMacosLoginSessionId(sessionId);
  return normalized ? normalized.slice("aqua:".length) : undefined;
}

/** Parses `launchctl managername` output (e.g. `Aqua`, `Background`, `StandardIO`). */
export function parseLaunchctlManagerName(stdout) {
  if (typeof stdout !== "string") return undefined;
  const first = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return first || undefined;
}

/**
 * Extracts the kernel audit session ID from `launchctl procinfo <pid>` or
 * strictly within the `security context = { ... }` block of
 * `launchctl print pid/<pid>` / `launchctl print gui/<uid>`.
 * Never falls back to scanning arbitrary lines outside `security context`.
 */
export function parseLaunchctlAuditSessionId(stdout) {
  if (typeof stdout !== "string" || !stdout) return undefined;
  // `launchctl procinfo <pid>`: `audit session id = 100021`
  const procinfo = /^\s*audit session id\s*=\s*([1-9]\d*)\s*$/m.exec(stdout);
  if (procinfo) return procinfo[1];
  // `launchctl print pid/<pid>` / `launchctl print gui/<uid>`:
  //   security context = {
  //       uid = 501
  //       asid = 100021
  //   }
  const securityBlock = /security context\s*=\s*\{([\s\S]*?)\}/m.exec(stdout);
  if (!securityBlock) return undefined;
  const asid = /^\s*asid\s*=\s*([1-9]\d*)\s*$/m.exec(securityBlock[1]);
  return asid ? asid[1] : undefined;
}

/** Extracts `session = <type>` when present in `launchctl procinfo` or `launchctl print` output. */
export function parseLaunchctlSessionType(stdout) {
  if (typeof stdout !== "string" || !stdout) return undefined;
  const match = /^\s*session\s*=\s*(\S+)\s*$/m.exec(stdout);
  return match ? match[1] : undefined;
}

/**
 * Parses a combined probe or `launchctl procinfo` text into a canonical Aqua
 * login session ID. Non-Aqua sessions (Background, StandardIO, LoginWindow,
 * etc.) return `undefined` so headless/SSH environments are never misclassified.
 */
export function parseMacosLoginSessionOutput(stdout, managerName) {
  const sessionType = parseLaunchctlManagerName(managerName) ?? parseLaunchctlSessionType(stdout);
  if (sessionType !== "Aqua") return undefined;
  const asid = parseLaunchctlAuditSessionId(stdout);
  return formatAquaLoginSessionId(asid);
}

function remainingBudgetMs(deadlineMs) {
  if (!Number.isFinite(deadlineMs)) return LAUNCHCTL_BUDGET_MS;
  return Math.max(0, Math.floor(deadlineMs - Date.now()));
}

function runLaunchctl(args, execFileSync = defaultExecFileSync, deadlineMs = Date.now() + LAUNCHCTL_BUDGET_MS) {
  const timeout = remainingBudgetMs(deadlineMs);
  if (timeout <= 0) return undefined;
  try {
    const out = execFileSync(LAUNCHCTL_PATH, args, {
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return typeof out === "string" ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Queries the kernel audit session ID for a specific macOS PID (`launchctl print pid/<pid>`). */
export function detectProcessAuditSessionId(
  pid,
  { platform = process.platform, execFileSync = defaultExecFileSync, deadlineMs = Date.now() + LAUNCHCTL_BUDGET_MS } = {},
) {
  if (platform !== "darwin") return undefined;
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const out = runLaunchctl(["print", `pid/${pid}`], execFileSync, deadlineMs);
  return parseLaunchctlAuditSessionId(out);
}

/**
 * Verifies whether `pid` belongs to an `Aqua` graphical login session and
 * returns its canonical `aqua:<asid>`, or `undefined` if the process is in a
 * Background / SSH / non-Aqua session or cannot be proven to be Aqua.
 */
export function detectProcessAquaLoginSessionId(
  pid,
  { platform = process.platform, execFileSync = defaultExecFileSync, deadlineMs = Date.now() + LAUNCHCTL_BUDGET_MS } = {},
) {
  if (platform !== "darwin") return undefined;
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const pidOut = runLaunchctl(["print", `pid/${pid}`], execFileSync, deadlineMs);
  const asid = parseLaunchctlAuditSessionId(pidOut);
  if (!asid) return undefined;
  const pidSessionType = parseLaunchctlSessionType(pidOut);
  if (pidSessionType !== undefined) {
    return pidSessionType === "Aqua" ? formatAquaLoginSessionId(asid) : undefined;
  }
  // `launchctl print pid/<pid>` on macOS does not always repeat `session = Aqua`;
  // verify the owning login domain explicitly before classifying the PID as Aqua.
  const loginOut = runLaunchctl(["print", `login/${asid}`], execFileSync, deadlineMs);
  if (parseLaunchctlSessionType(loginOut) !== "Aqua") return undefined;
  const loginAsid = parseLaunchctlAuditSessionId(loginOut);
  if (loginAsid && loginAsid !== asid) return undefined;
  return formatAquaLoginSessionId(asid);
}

/**
 * Returns this process's canonical macOS Aqua login session ID (`aqua:<asid>`),
 * or `undefined` off macOS, outside an Aqua graphical session (SSH / headless /
 * Background), or when launchd cannot be queried.
 *
 * `PIPI_MACOS_LOGIN_SESSION_ID` is a deterministic test override (empty string
 * explicitly simulates an unavailable/non-Aqua session).
 */
export function currentMacosLoginSessionId({
  platform = process.platform,
  env = process.env,
  pid = process.pid,
  uid = typeof process.getuid === "function" ? process.getuid() : undefined,
  execFileSync = defaultExecFileSync,
  deadlineMs = Date.now() + LAUNCHCTL_BUDGET_MS,
} = {}) {
  if (typeof env?.PIPI_MACOS_LOGIN_SESSION_ID === "string") {
    return normalizeMacosLoginSessionId(env.PIPI_MACOS_LOGIN_SESSION_ID);
  }
  if (platform !== "darwin") return undefined;
  const manager = parseLaunchctlManagerName(runLaunchctl(["managername"], execFileSync, deadlineMs));
  if (manager !== "Aqua") return undefined;
  let asid = detectProcessAuditSessionId(pid, { platform, execFileSync, deadlineMs });
  if (!asid && Number.isInteger(uid) && uid >= 0) {
    const guiOut = runLaunchctl(["print", `gui/${uid}`], execFileSync, deadlineMs);
    const guiSession = parseLaunchctlSessionType(guiOut);
    if (!guiSession || guiSession === "Aqua") {
      asid = parseLaunchctlAuditSessionId(guiOut);
    }
  }
  return formatAquaLoginSessionId(asid);
}

/**
 * Returns `true` ONLY when BOTH client and daemon are explicitly confirmed to
 * belong to `Aqua` graphical login sessions and their audit session IDs differ.
 * Background / SSH / headless daemons (or daemons whose session type cannot be
 * proven Aqua) are NEVER classified as a mismatch so they are never killed.
 */
export function isMacosLoginSessionMismatch({
  clientSessionId,
  daemonSessionId,
  daemonPid,
  platform = process.platform,
  execFileSync = defaultExecFileSync,
  deadlineMs = Date.now() + LAUNCHCTL_BUDGET_MS,
} = {}) {
  const client = normalizeMacosLoginSessionId(clientSessionId);
  if (!client) return false;
  const daemon = normalizeMacosLoginSessionId(daemonSessionId);
  if (daemon) return daemon !== client;
  if (Number.isInteger(daemonPid) && daemonPid > 0) {
    const detectedAqua = detectProcessAquaLoginSessionId(daemonPid, { platform, execFileSync, deadlineMs });
    if (detectedAqua) return detectedAqua !== client;
  }
  return false;
}
