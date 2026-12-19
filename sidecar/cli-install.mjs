// Builds the user-facing `pipi` CLI shim for the daemon's home. Kept apart
// from the daemon so the platform-specific quoting and PATH placement are
// testable without booting a daemon.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultPipiAppDataDir } from "./env-paths.mjs";

const pathApi = (platform) => (platform === "win32" ? path.win32 : path.posix);
const statAt = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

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
  const existing = statAt(target);
  const issue = existing && cliShimIssue(target, existing);
  if (issue) throw new Error(`Cannot install pipi at ${target}: ${issue}`);
  const file = existing ? `${target}.${randomUUID()}.tmp` : target;
  const fd = fs.openSync(file, "wx", 0o755);
  try {
    try {
      fs.writeFileSync(fd, script);
      if (platform !== "win32") fs.fchmodSync(fd, 0o755);
    } finally {
      fs.closeSync(fd);
    }
    if (existing) {
      const current = statAt(target);
      if (current?.ino !== existing.ino || current.dev !== existing.dev || current.ctimeMs !== existing.ctimeMs) {
        throw new Error(`File changed during pipi installation: ${target}`);
      }
      fs.renameSync(file, target);
    }
  } catch (error) {
    fs.unlinkSync(file);
    throw error;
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

const PIPI_DAEMON_FILES = [
  "sessions.jsonl.bak", "external.json", "triggers.json", "events.jsonl",
  "catalog-cache.json", "acp-registry-cache.json", "agent-updates.json", "groups.json",
  "memory.sqlite", "memory.sqlite-wal", "memory.sqlite-shm", "memory.sqlite-journal",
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
  if (/^#!\/bin\/sh\nexec node "(?:[^"\\\n]|\\.)*\/pipi-cli\.mjs" --home "(?:[^"\\\n]|\\.)*" "\$@"\n$/.test(content)) return true;
  const windows = content.startsWith("@echo off");
  const args = content.match(windows ? /"[^"\r\n]*"/g : /'(?:[^']|'\\'')*'/g);
  if (args?.length !== 3) return false;
  const platform = windows ? "win32" : "linux";
  const [first, second, third] = args.map((arg) => {
    const value = arg.slice(1, -1);
    return windows ? value.replaceAll("%%", "%") : value.replaceAll("'\\''", "'");
  });
  if (pathApi(platform).basename(third) === "pipi-cli.mjs") {
    const home = windows ? first.slice("PIPI_HOME=".length) : first;
    return content === cliShimScript({ home, nodePath: second, cliPath: third, platform });
  }
  if (pathApi(platform).basename(second) !== "pipi-cli.mjs") return false;
  return content === (windows
    ? `@echo off\r\n${args[0]} ${args[1]} --home ${args[2]} %*\r\nexit /b %ERRORLEVEL%\r\n`
    : `#!/bin/sh\nexec ${args[0]} ${args[1]} --home ${args[2]} "$@"\n`);
}

function cliShimIssue(file, stat) {
  if (!stat.isFile() || stat.nlink !== 1) return "not a standalone regular file";
  try {
    if (stat.size > SHIM_MAX_BYTES || !isPipiCliShim(fs.readFileSync(file, "utf8"))) return "not a pipi CLI shim";
  } catch {
    return "unreadable file";
  }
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
    const stat = statAt(candidate);
    if (!stat) continue;
    const reason = cliShimIssue(candidate, stat);
    if (reason) {
      skipped.push({ path: candidate, reason });
      continue;
    }
    if (dryRun) {
      wouldRemove.push(candidate);
    } else {
      fs.unlinkSync(candidate);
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

function readState(file, firstLine = false) {
  const stat = statAt(file);
  if (!stat?.isFile() || stat.nlink !== 1) return;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const bytes = Buffer.alloc(Math.min(stat.size, 256 * 1024));
    const text = bytes.toString("utf8", 0, fs.readSync(fd, bytes));
    if (stat.size > bytes.length && (!firstLine || !text.includes("\n"))) return;
    return JSON.parse(firstLine ? text.split("\n", 1)[0] : text);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function daemonStateFiles(dir, api) {
  const files = [];
  const instance = readState(api.join(dir, "daemon.json"));
  if (instance?.controlPort && instance.mcpPort && instance.token && instance.pid) files.push("daemon.json");
  const record = readState(api.join(dir, "sessions.jsonl"), true);
  if ((record?.type === "registry_meta" && record.version === 1 && record.empty === true) ||
      (record?.type === "session" && record.info?.id && record.info.token)) files.push("sessions.jsonl");
  return files;
}

function realLocation(dir, api) {
  try {
    return fs.realpathSync.native(dir);
  } catch (error) {
    if (error.code !== "ENOENT" || dir === api.dirname(dir)) throw error;
    return api.join(realLocation(api.dirname(dir), api), api.basename(dir));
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

  const key = (dir) => normalizeForPathCompare(api.resolve(dir), platform);
  const inside = (parent, child) => isPathInsideOrSame(parent, child, platform);
  const userHome = realLocation(api.resolve(homeDir), api);
  const defaultAgent = api.resolve(homeDir, ".pi", "agent");
  const agents = [...new Set([defaultAgent, resolvedAgentDir])];
  const personal = agents.flatMap((dir) => ["sessions", "auth.json", "settings.json"].map((name) => api.join(dir, name)));
  personal.push(...cliShimCandidates(homeDir, platform, env));
  if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) personal.push(api.resolve(env.PI_CODING_AGENT_SESSION_DIR.trim()));
  const locations = (dir) => [dir, realLocation(dir, api)];
  const protectedFiles = personal.flatMap(locations);
  const protectedPaths = [...agents.flatMap(locations), ...protectedFiles];
  const overlaps = (dir, paths) => locations(dir).some((p) => paths.some((other) => inside(p, other) || inside(other, p)));
  const direct = (dir) => {
    const actual = key(realLocation(dir, api));
    return actual === key(dir) || actual === key(api.resolve(userHome, api.relative(homeDir, dir)));
  };
  const safeRoot = (dir) => api.dirname(dir) !== dir && direct(dir) && !inside(dir, homeDir) &&
    !inside(realLocation(dir, api), userHome) && !overlaps(dir, protectedPaths);

  const items = [];
  const pruneIfEmpty = [];
  const seen = new Set();
  const push = (target, kind) => {
    if (seen.has(key(target))) return;
    seen.add(key(target));
    if (kind) items.push({ path: target, kind });
    else pruneIfEmpty.push(target);
  };
  const entries = (dir) => statAt(dir)?.isDirectory() ? fs.readdirSync(dir, { withFileTypes: true }) : [];
  const collect = (dir, kind, accept, prune = true) => {
    const names = entries(dir);
    for (const entry of names) {
      const file = api.join(dir, entry.name);
      if (entry.isFile() && accept(entry.name, file) && statAt(file)?.nlink === 1) push(file, kind);
    }
    if (prune && names.length && names.every((entry) => seen.has(key(api.join(dir, entry.name))))) push(dir);
  };
  const collectSessions = (dir, kind) => {
    for (const entry of entries(dir)) {
      if (!entry.isDirectory()) continue;
      collect(api.join(dir, entry.name), kind, (name, file) => {
        if (/^.+\.pipi-agent\.jsonl\.(?:state\.json|pipi-edits\.jsonl)$/.test(name)) return true;
        if (!name.endsWith(".pipi-agent.jsonl")) return false;
        const header = readState(file, true);
        if (header?.type) return header.type === "pipi_external_session";
        return JSON.stringify(readState(file)) === "{}";
      });
    }
    collect(dir, kind, (name) => /^[a-f0-9]{64}\.state\.json$/.test(name));
  };
  const collectPersona = (dir, id) => {
    if (!statAt(dir)?.isDirectory()) return;
    const manifest = readState(api.join(dir, "persona.json"));
    if (manifest?.version !== 1 || manifest.personaId !== id || !manifest.sessionId) return;
    collect(dir, "daemon-home", (name) => /^(?:persona\.json|PERSONA\.md|MEMORY\.md|avatar(?:-\d+)?\.(?:png|jpe?g|webp|gif))$/.test(name));
  };

  const standardApp = key(resolvedAppDataDir) === key(defaultPipiAppDataDir(platform, env)) && safeRoot(resolvedAppDataDir) &&
    (platform !== "darwin" || safeRoot(resolvedAppDataDir + ".storage"));
  if (standardApp && statAt(resolvedAppDataDir)?.isDirectory()) push(resolvedAppDataDir, "app-data");

  const standalone = api.resolve(homeDir, ".pipi");
  const homes = new Set([api.join(standalone, "daemon"), standalone]);
  if (home) homes.add(api.resolve(home));
  for (const dir of homes) {
    if (inside(resolvedAppDataDir, dir) || !statAt(dir)?.isDirectory() || !safeRoot(dir)) continue;
    if (dir === standalone) {
      const remote = api.join(dir, "remote");
      if (statAt(remote)?.isDirectory()) {
        const state = readState(api.join(remote, "host.json"));
        if (state?.hostId && state.hostKey && Array.isArray(state.devices)) {
          collect(remote, "remote", (name) => ["host.json", "host-control.json", "host-config.json", "peers.json", "mesh-cloud.json"].includes(name));
        }
      }
    }
    const state = daemonStateFiles(dir, api);
    if (state.length) {
      collectSessions(api.join(dir, "external-sessions"), "daemon-home");
      collect(api.join(dir, "credentials"), "daemon-home", (name, file) => {
        const auth = name === "auth.json" && readState(file);
        return auth && typeof auth === "object" && !Array.isArray(auth) && Object.keys(auth).every((k) => k.startsWith("agent:"));
      });
      collect(api.join(dir, "message-edits"), "daemon-home", (name) => /^[a-f0-9]{64}\.pipi-edits\.jsonl$/.test(name));
      collect(api.join(dir, "media-cache"), "daemon-home", (name) => /^[a-f0-9]{64}\.\w+$/.test(name));
      collect(api.join(dir, "channels"), "daemon-home", (name) => ["imessage.json", "slack.json", "weixin.json"].includes(name));
      collectPersona(api.join(dir, "persona"), "default");
      const personas = api.join(dir, "personas");
      for (const entry of entries(personas)) {
        if (entry.isDirectory()) collectPersona(api.join(personas, entry.name), entry.name);
      }
      collect(personas, "daemon-home", () => false);
    }
    const owned = (name) => LEGACY_PIPI_AGENT_CACHE_FILES.includes(name) || state.includes(name);
    const dedicated = state.length && entries(dir).every((entry) => seen.has(key(api.join(dir, entry.name))) ||
      (entry.isFile() && (owned(entry.name) || PIPI_DAEMON_FILES.includes(entry.name))));
    collect(dir, "daemon-home", (name) => owned(name) || (dedicated && PIPI_DAEMON_FILES.includes(name)), state.length || dir === standalone);
  }

  if (direct(resolvedAgentDir) && statAt(resolvedAgentDir)?.isDirectory()) {
    const legacy = api.join(resolvedAgentDir, "pipi-external-sessions");
    if (!overlaps(legacy, protectedFiles)) collectSessions(legacy, "legacy-external-sessions");
    const pruneDefault = key(resolvedAgentDir) === key(defaultAgent);
    collect(resolvedAgentDir, "legacy-cache", (name, file) =>
      LEGACY_PIPI_AGENT_CACHE_FILES.includes(name) && !overlaps(file, protectedFiles), pruneDefault);
    if (pruneDefault && seen.has(key(defaultAgent))) collect(api.dirname(defaultAgent), "legacy-cache", () => false);
  }

  if (platform === "darwin" && standardApp) {
    const { memoryStoragePurgePlan } = await import("./memory-db.mjs");
    const memory = memoryStoragePurgePlan(resolvedAppDataDir);
    items.unshift(...memory.files.map((path) => ({ path, kind: "memory-db" })));
    if (memory.dir) pruneIfEmpty.push(memory.dir);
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
    if (item.kind === "app-data") await fsp.rm(item.path, { recursive: true, force: true });
    else fs.unlinkSync(item.path);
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
