// Builds the user-facing `pipi` CLI shim for the daemon's home. Kept apart
// from the daemon so the platform-specific quoting and PATH placement are
// testable without booting a daemon.
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultPipiAppDataDir } from "./env-paths.mjs";

const pathApi = (platform) => (platform === "win32" ? path.win32 : path.posix);

/** Single-quote a POSIX shell word, including embedded single quotes. */
export function posixShellQuote(value) {
  return `'${`${value}`.replace(/'/g, `'\\''`)}'`;
}

/** Quote a literal path inside a Windows batch file (`%` is expanded even inside quotes). */
export function windowsBatchQuote(value) {
  return `"${`${value}`.replace(/%/g, "%%")}"`;
}

/** A literal value inside a batch file, where `%` must be doubled to survive expansion. */
function windowsBatchLiteral(value) {
  return `${value}`.replace(/%/g, "%%");
}

function normalizeForPathCompare(value, platform) {
  const api = pathApi(platform);
  let normalized = api.normalize(`${value}`);
  while (normalized.length > 1 && (normalized.endsWith("/") || normalized.endsWith("\\"))) normalized = normalized.slice(0, -1);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** True when `dir` is literally present in a PATH-like variable. */
export function pathListIncludes(pathValue, dir, platform = process.platform) {
  if (!pathValue || !dir) return false;
  const delimiter = platform === "win32" ? ";" : ":";
  const wanted = normalizeForPathCompare(dir, platform);
  return `${pathValue}`
    .split(delimiter)
    .filter(Boolean)
    .some((entry) => normalizeForPathCompare(entry, platform) === wanted);
}

function envPathValue(env, platform) {
  if (platform !== "win32") return env.PATH || "";
  const key = Object.keys(env).find((name) => name.toLowerCase() === "path");
  return key ? env[key] || "" : "";
}

/** The user-writable Windows bin directory: npm's bin when already on PATH, else a conventional Programs folder. */
export function windowsCliBinDir(homeDir, env = process.env) {
  const api = path.win32;
  const appData = env.APPDATA || api.join(homeDir, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA || api.join(homeDir, "AppData", "Local");
  const npmBin = api.join(appData, "npm");
  if (pathListIncludes(envPathValue(env, "win32"), npmBin, "win32")) return npmBin;
  return api.join(localAppData, "Programs", "pipi");
}

/**
 * Installs the shim and reports whether its directory is already on the caller's PATH.
 * The shim uses this daemon's resolved Node executable rather than relying on `node`.
 */
export async function installPipiCli({
  home,
  cliPath,
  execPath = process.execPath,
  platform = process.platform,
  env = process.env,
}) {
  const api = pathApi(platform);
  const homeDir = platform === "win32" ? env.USERPROFILE || env.HOME || home : env.HOME || env.USERPROFILE || home;
  const nodePath = await fsp.realpath(execPath).catch(() => execPath);
  const binDir =
    platform === "win32" ? windowsCliBinDir(homeDir, env) : api.join(homeDir, ".local", "bin");
  await fsp.mkdir(binDir, { recursive: true });

  const target = api.join(binDir, platform === "win32" ? "pipi.cmd" : "pipi");
  const script = cliShimScript({ nodePath, cliPath, home, platform });
  if (platform === "win32") {
    await fsp.writeFile(target, script);
  } else {
    await fsp.writeFile(target, script, { mode: 0o755 });
    await fsp.chmod(target, 0o755).catch(() => {});
  }

  const onPath = pathListIncludes(envPathValue(env, platform), binDir, platform);
  return {
    path: target,
    binDir,
    onPath,
    ...(onPath ? {} : { pathHint: `Add ${binDir} to your ${platform === "win32" ? "user " : ""}PATH to run \`pipi\` directly.` }),
  };
}

/** The exact shim body, exported so Windows quoting is testable off Windows. */
export function cliShimScript({ nodePath, cliPath, home, platform = process.platform }) {
  if (platform === "win32") {
    return `@echo off\r\nif not defined PIPI_HOME set "PIPI_HOME=${windowsBatchLiteral(home)}"\r\n${windowsBatchQuote(nodePath)} ${windowsBatchQuote(cliPath)} %*\r\nexit /b %ERRORLEVEL%\r\n`;
  }
  return `#!/bin/sh\nif [ -z "\${PIPI_HOME:-}" ]; then\n  PIPI_HOME=${posixShellQuote(home)}\n  export PIPI_HOME\nfi\nexec ${posixShellQuote(nodePath)} ${posixShellQuote(cliPath)} "$@"\n`;
}

/** Legacy pipi-only cache files previously written under `~/.pi/agent/`. */
export const LEGACY_PIPI_AGENT_CACHE_FILES = [
  "pipi-path-cache.json",
  "pipi-probe-cache.json",
  "pipi-session-index.json",
  "pipi-session-index.delta.jsonl",
];

const PIPI_DAEMON_HOME_MARKERS = [
  "daemon.json",
  "sessions.jsonl",
  "sessions.jsonl.bak",
  "external.json",
  "triggers.json",
  "persona",
  "personas",
  "external-sessions",
  "media-cache",
  "pipi-path-cache.json",
  "pipi-probe-cache.json",
  "pipi-session-index.json",
  "pipi-session-index.delta.jsonl",
];

const SHIM_MAX_BYTES = 16 * 1024;

/**
 * Verifies that a file's contents match a pipi-generated CLI shim (POSIX sh or
 * Windows cmd, current `PIPI_HOME` form or older `--home` form) so uninstall
 * never deletes an unrelated user binary or script named `pipi`.
 */
export function isPipiCliShim(content) {
  if (typeof content !== "string" || !content || content.length > SHIM_MAX_BYTES) return false;
  if (!content.includes("pipi-cli.mjs")) return false;
  const hasHomeRef = content.includes("PIPI_HOME") || content.includes("--home");
  if (!hasHomeRef) return false;
  const isPosix = content.startsWith("#!/bin/sh") && content.includes("exec ");
  const isWindows = /^@echo off\r?\n/i.test(content);
  return isPosix || isWindows;
}

function cliShimCandidates(homeDir, platform, env) {
  const api = pathApi(platform);
  if (platform === "win32") {
    const appData = env.APPDATA || api.join(homeDir, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || api.join(homeDir, "AppData", "Local");
    return [
      ...new Set([
        api.join(appData, "npm", "pipi.cmd"),
        api.join(localAppData, "Programs", "pipi", "pipi.cmd"),
      ]),
    ];
  }
  return [api.join(homeDir, ".local", "bin", "pipi")];
}

/**
 * Removes installed `pipi` CLI shim(s) after verifying their content signature.
 * Never removes an unrelated binary or script.
 */
export async function uninstallPipiCli({
  platform = process.platform,
  env = process.env,
  dryRun = false,
} = {}) {
  const api = pathApi(platform);
  const homeDir =
    (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || os.homedir() || ".";
  const candidates = cliShimCandidates(homeDir, platform, env);
  const removed = [];
  const wouldRemove = [];
  const skipped = [];

  for (const candidate of candidates) {
    let stat;
    try {
      stat = await fsp.lstat(candidate);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      skipped.push({ path: candidate, reason: "not a regular file" });
      continue;
    }
    if (stat.size > SHIM_MAX_BYTES) {
      skipped.push({ path: candidate, reason: "not a pipi CLI shim" });
      continue;
    }
    let content = "";
    try {
      content = await fsp.readFile(candidate, "utf8");
    } catch {
      skipped.push({ path: candidate, reason: "unreadable file" });
      continue;
    }
    if (!isPipiCliShim(content)) {
      skipped.push({ path: candidate, reason: "not a pipi CLI shim" });
      continue;
    }
    if (dryRun) {
      wouldRemove.push(candidate);
    } else {
      await fsp.unlink(candidate);
      removed.push(candidate);
      if (platform === "win32") {
        const parent = api.dirname(candidate);
        if (api.basename(parent).toLowerCase() === "pipi") {
          await fsp.rmdir(parent).catch(() => undefined);
        }
      }
    }
  }

  return { removed, wouldRemove, skipped, dryRun };
}

function isPathInsideOrSame(parent, child, platform) {
  const api = pathApi(platform);
  const a = normalizeForPathCompare(api.resolve(parent), platform);
  const b = normalizeForPathCompare(api.resolve(child), platform);
  if (a === b) return true;
  const sep = platform === "win32" ? "\\" : "/";
  return b.startsWith(a.endsWith(sep) ? a : `${a}${sep}`);
}

async function looksLikePipiDaemonHome(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return false;
  }
  return entries.some((name) => PIPI_DAEMON_HOME_MARKERS.includes(name));
}

async function pathExists(target) {
  try {
    await fsp.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Computes every pipi-owned path that `--purge-data` will remove.
 * Never touches `~/.pi/agent/sessions/`, `~/.pi/agent/auth.json`, or any non-pipi file.
 */
export async function planPipiDataPurge({
  home,
  appDataDir,
  agentDir,
  platform = process.platform,
  env = process.env,
} = {}) {
  const api = pathApi(platform);
  const homeDir =
    (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || os.homedir() || ".";
  const resolvedAppDataDir = api.resolve(appDataDir || defaultPipiAppDataDir(platform, env));
  const resolvedAgentDir = api.resolve(
    agentDir || (env.PI_CODING_AGENT_DIR?.trim() ? env.PI_CODING_AGENT_DIR.trim() : api.join(homeDir, ".pi", "agent")),
  );

  const items = [];
  const seen = new Set();
  const push = (target, kind) => {
    const key = normalizeForPathCompare(target, platform);
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ path: target, kind });
  };

  if (await pathExists(resolvedAppDataDir)) {
    push(resolvedAppDataDir, "app-data");
  }

  if (home) {
    const resolvedHome = api.resolve(home);
    const isUserHome = normalizeForPathCompare(resolvedHome, platform) === normalizeForPathCompare(homeDir, platform);
    const isRootDir = api.dirname(resolvedHome) === resolvedHome;
    if (
      !isUserHome &&
      !isRootDir &&
      !isPathInsideOrSame(resolvedAppDataDir, resolvedHome, platform) &&
      (await pathExists(resolvedHome)) &&
      (await looksLikePipiDaemonHome(resolvedHome))
    ) {
      push(resolvedHome, "daemon-home");
    }
  }

  // Legacy pipi-only cache files and external sessions in `~/.pi/agent/` (never touching Pi's own files).
  const legacyNames = [...LEGACY_PIPI_AGENT_CACHE_FILES, "pipi-external-sessions"];
  const legacyRemovedNames = new Set();
  for (const name of legacyNames) {
    const candidate = api.join(resolvedAgentDir, name);
    if (await pathExists(candidate)) {
      push(candidate, name === "pipi-external-sessions" ? "legacy-external-sessions" : "legacy-cache");
      legacyRemovedNames.add(name);
    }
  }

  // Only prune `~/.pi/agent` (and `~/.pi`) if nothing non-pipi remains inside.
  const pruneIfEmpty = [];
  if (await pathExists(resolvedAgentDir)) {
    let entries = [];
    try {
      entries = await fsp.readdir(resolvedAgentDir);
    } catch {}
    const remaining = entries.filter((name) => !legacyRemovedNames.has(name));
    if (remaining.length === 0) {
      pruneIfEmpty.push(resolvedAgentDir);
      const piRoot = api.dirname(resolvedAgentDir);
      if (api.basename(piRoot) === ".pi") {
        let rootEntries = [];
        try {
          rootEntries = await fsp.readdir(piRoot);
        } catch {}
        const rootRemaining = rootEntries.filter((name) => name !== api.basename(resolvedAgentDir));
        if (rootRemaining.length === 0) {
          pruneIfEmpty.push(piRoot);
        }
      }
    }
  }

  return { items, pruneIfEmpty, appDataDir: resolvedAppDataDir, agentDir: resolvedAgentDir };
}

/**
 * Purges pipi's own data container and legacy pipi-only files under `~/.pi/agent/`.
 * With `dryRun: true`, returns the exact removal plan without modifying disk.
 */
export async function purgePipiData({
  home,
  appDataDir,
  agentDir,
  platform = process.platform,
  env = process.env,
  dryRun = false,
} = {}) {
  const plan = await planPipiDataPurge({ home, appDataDir, agentDir, platform, env });
  if (dryRun) {
    return {
      removed: [],
      wouldRemove: [...plan.items.map((item) => item.path), ...plan.pruneIfEmpty],
      items: plan.items,
      pruneIfEmpty: plan.pruneIfEmpty,
      dryRun: true,
    };
  }
  const removed = [];
  for (const item of plan.items) {
    await fsp.rm(item.path, { recursive: true, force: true });
    removed.push(item.path);
  }
  for (const dir of plan.pruneIfEmpty) {
    try {
      await fsp.rmdir(dir);
      removed.push(dir);
    } catch {
      // Directory was not empty or already gone — never force-delete.
    }
  }
  return {
    removed,
    wouldRemove: [],
    items: plan.items,
    pruneIfEmpty: plan.pruneIfEmpty,
    dryRun: false,
  };
}
