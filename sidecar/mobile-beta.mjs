// Shared fail-closed Mobile Beta flag for the session daemon and `pipi` CLI.
// The desktop UI writes the exact same `<dataDir>/mobile-beta.json` file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const pathApi = (platform) => (platform === "win32" ? path.win32 : path.posix);
const envHomeDir = (env) => env.HOME || env.USERPROFILE || os.homedir() || ".";

/** The desktop app's data directory for a platform (`<dataDir>/mobile-beta.json`). */
export function desktopAppDataDir(platform = process.platform, env = process.env) {
  const api = pathApi(platform);
  const homeDir = envHomeDir(env);
  if (platform === "darwin") return api.join(homeDir, "Library", "Application Support", "dev.pipi.app");
  if (platform === "win32") return api.join(env.APPDATA || api.join(homeDir, "AppData", "Roaming"), "dev.pipi.app");
  return api.join(env.XDG_DATA_HOME || api.join(homeDir, ".local", "share"), "dev.pipi.app");
}

function pathExists(fsLike, file) {
  try {
    return fsLike.existsSync(file) === true;
  } catch {
    return false;
  }
}

export function mobileBetaDataDirForDaemonHome(home, { env = process.env } = {}) {
  if (env.PIPI_REMOTE_DATA_DIR) return path.resolve(env.PIPI_REMOTE_DATA_DIR);
  const resolved = path.resolve(home || path.join(os.homedir(), ".pipi"));
  // Both the installed daemon and a development checkout's isolated daemon
  // live one level below the app data directory. Other explicit test homes are
  // their own data root.
  return ["daemon", "daemon-dev"].includes(path.basename(resolved)) ? path.dirname(resolved) : resolved;
}

/**
 * Resolves the `<dataDir>` for `pipi beta mobile`:
 * - explicit `PIPI_REMOTE_DATA_DIR`, `--home`, or `PIPI_HOME` win;
 * - otherwise defaults to the desktop app's data directory so a single
 *   zero-flag command unlocks `/Applications/pipi.app` even on a fresh install
 *   before `daemon.json` or `sessions.jsonl` exist (while Linux CLI-only
 *   setups with `~/.pipi/daemon.json` and no desktop dir still target `~/.pipi`).
 */
export function resolveMobileBetaDataDir({ home, env = process.env, platform = process.platform, fs: fsLike = fs } = {}) {
  if (env.PIPI_REMOTE_DATA_DIR) return path.resolve(env.PIPI_REMOTE_DATA_DIR);
  if (home) return mobileBetaDataDirForDaemonHome(home, { env });
  if (typeof env.PIPI_HOME === "string" && env.PIPI_HOME.trim()) {
    return mobileBetaDataDirForDaemonHome(env.PIPI_HOME.trim(), { env });
  }
  const desktopDir = desktopAppDataDir(platform, env);
  if (platform === "linux") {
    const api = pathApi(platform);
    const legacy = api.join(envHomeDir(env), ".pipi");
    if (!pathExists(fsLike, desktopDir) && pathExists(fsLike, api.join(legacy, "daemon.json"))) {
      return legacy;
    }
  }
  return desktopDir;
}

export function mobileBetaFile(dataDir) {
  return path.join(dataDir, "mobile-beta.json");
}

export function mobileBetaEnvOverride(env = process.env) {
  const raw = String(env.PIPI_MOBILE_BETA || "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return undefined;
}

export function readMobileBeta(dataDir, { env = process.env } = {}) {
  const forced = mobileBetaEnvOverride(env);
  if (forced !== undefined) return { enabled: forced, source: "env" };
  try {
    const parsed = JSON.parse(fs.readFileSync(mobileBetaFile(dataDir), "utf8"));
    if (typeof parsed?.enabled === "boolean") return { enabled: parsed.enabled, source: "config" };
  } catch {
    // Fail closed.
  }
  return { enabled: false, source: "default" };
}

export function writeMobileBeta(dataDir, enabled) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = mobileBetaFile(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, enabled: enabled === true, updatedAt: Date.now() }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  return readMobileBeta(dataDir);
}
