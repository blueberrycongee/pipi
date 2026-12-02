// Builds the user-facing `pipi` CLI shim for the daemon's home. Kept apart
// from the daemon so the platform-specific quoting and PATH placement are
// testable without booting a daemon.
import fsp from "node:fs/promises";
import path from "node:path";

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
