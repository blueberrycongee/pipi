// Shared Node utilities for pipi sidecar helpers (`sidecar/*.mjs`):
// PATH expansion for GUI/Dock launches, binary resolution across Homebrew/NVM/Bun/uv/local,
// `<agent-dir>/auth.json` secret injection, and external session storage paths.
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

// What a parent sidecar already read — the login PATH, the system proxy —
// handed down so this process does not stop to read them again. Ours alone:
// taken out of the environment before any child of this process can inherit it.
const LOGIN_PATH_ENV = "PIPI_LOGIN_PATH";
const SYSTEM_PROXY_ENV = "PIPI_SYSTEM_PROXY";
const handedLoginPath = process.platform === "win32" ? undefined : process.env[LOGIN_PATH_ENV];
const handedSystemProxy = process.env[SYSTEM_PROXY_ENV];
delete process.env[LOGIN_PATH_ENV];
delete process.env[SYSTEM_PROXY_ENV];

const LOGIN_PATH_TTL_MS = 15_000;
let cachedLoginShellDirs;
let loginShellDirsAt = 0;
let loginShellRcStamp = "";
// Handed down and not yet read here: a lookup that misses reads it for itself once.
let loginShellDirsUnconfirmed = false;
let loginShellRead;
let cachedWindowsRegistryDirs;

/** Reads an environment variable case-insensitively, as Windows treats its environment block. */
export function environmentVariable(env, name) {
  if (!env) return undefined;
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

/** Keeps one PATH spelling on Windows, where `Path`, `path` and `PATH` are one variable. */
export function setEnvironmentPath(env, value, windows = process.platform === "win32") {
  if (windows) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "PATH") delete env[key];
    }
  }
  env.PATH = value;
  return env;
}

/** Expands `%NAME%` Windows environment variables; unknown names are left as written. */
export function expandWindowsEnvVars(value, env = process.env) {
  const byUpperName = new Map(Object.keys(env).map((name) => [name.toUpperCase(), name]));
  return `${value ?? ""}`.replace(/%([^%]+)%/g, (whole, name) => {
    const key = byUpperName.get(name.toUpperCase());
    return key ? env[key] : whole;
  });
}

/** One `reg.exe query` output's Path value, or an empty string when the value is absent. */
export function parseWindowsRegistryPath(output) {
  if (typeof output !== "string" || !output) return "";
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*Path\s+REG(?:_EXPAND)?_SZ\s+(.+?)\s*$/i.exec(line);
    if (match) return match[1].trim();
  }
  return "";
}

/** Splits a Windows PATH value, expanding environment variables and trimming optional quotes. */
export function windowsPathEntries(value, env = process.env) {
  const home = env.USERPROFILE || env.HOME || "";
  const defaults = home
    ? {
        USERPROFILE: home,
        APPDATA: path.win32.join(home, "AppData", "Roaming"),
        LOCALAPPDATA: path.win32.join(home, "AppData", "Local"),
        ProgramFiles: "C:\\Program Files",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
        SystemDrive: "C:",
      }
    : { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", SystemDrive: "C:" };
  const expandedEnv = { ...defaults, ...env };
  const out = [];
  for (const piece of `${value ?? ""}`.split(";")) {
    let dir = expandWindowsEnvVars(piece, expandedEnv).trim();
    if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) dir = dir.slice(1, -1);
    if (dir) out.push(dir);
  }
  return out;
}

/**
 * The machine and user `Path` values Windows keeps in the registry. GUI apps often
 * inherit a snapshot taken at login; these keys carry the current values. Bounded,
 * quiet, and cached — a missing `reg.exe` or a slow query simply yields no entries.
 */
function readWindowsRegistryPathDirs() {
  if (cachedWindowsRegistryDirs) return cachedWindowsRegistryDirs;
  cachedWindowsRegistryDirs = [];
  if (process.platform !== "win32") return cachedWindowsRegistryDirs;
  const keys = [
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
    "HKCU\\Environment",
  ];
  const seen = new Set();
  for (const key of keys) {
    try {
      const raw = execFileSync("reg.exe", ["query", key, "/v", "Path"], {
        encoding: "utf8",
        timeout: 900,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const dir of windowsPathEntries(parseWindowsRegistryPath(raw))) {
        const id = dir.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        cachedWindowsRegistryDirs.push(dir);
      }
    } catch {}
  }
  return cachedWindowsRegistryDirs;
}

function compareVersionNamesDesc(a, b) {
  const parse = (name) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(name);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
  };
  const va = parse(a);
  const vb = parse(b);
  if (va && vb) {
    if (vb[0] !== va[0]) return vb[0] - va[0];
    if (vb[1] !== va[1]) return vb[1] - va[1];
    return vb[2] - va[2];
  }
  if (va) return -1;
  if (vb) return 1;
  return b.localeCompare(a);
}

/**
 * Existing version directories under `root`, newest first, each with `suffix`
 * appended (fnm's `installation`, Scoop's `current`). Dependency-injected so
 * Windows layouts are testable off Windows.
 */
export function windowsVersionedDirs(root, { suffix = "", exists = fs.existsSync, readdir = fs.readdirSync } = {}) {
  try {
    if (!root || !exists(root)) return [];
    const dirs = readdir(root).filter((name) => /^v?\d+\.\d+/.test(name) || /^nodejs/i.test(name) || /^\d+_/.test(name));
    dirs.sort(compareVersionNamesDesc);
    const out = [];
    for (const name of dirs) {
      const dir = suffix ? path.win32.join(root, name, suffix) : path.win32.join(root, name);
      if (exists(dir)) out.push(dir);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Windows install locations a GUI launch does not reliably inherit: Node itself,
 * version managers, package-manager shims, agent CLIs and Git. Only directories
 * that exist are returned; order is stable and duplicates are removed ignoring case.
 */
export function windowsPathExtras({
  env = process.env,
  home = os.homedir(),
  exists = fs.existsSync,
  readdir = fs.readdirSync,
} = {}) {
  const win = path.win32;
  const appData = env.APPDATA || win.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA || win.join(home, "AppData", "Local");
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const systemDrive = env.SystemDrive || env.SYSTEMDRIVE || "C:";
  const out = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir) return;
    let expanded = expandWindowsEnvVars(dir, env).trim();
    if (!expanded) return;
    expanded = expanded.replace(/[\\/]+$/, "");
    const id = expanded.toLowerCase();
    if (seen.has(id) || !exists(expanded)) return;
    seen.add(id);
    out.push(expanded);
  };
  const addTree = (root, suffix = "") => {
    for (const dir of windowsVersionedDirs(root, { suffix, exists, readdir })) add(dir);
  };

  // Version managers first: they are the install the user most recently chose.
  add(env.NVM_SYMLINK);
  add(env.NVM_SYMLINK && win.join(env.NVM_SYMLINK, "nodejs"));
  add(env.NVM_HOME);
  add(env.NVM_HOME && win.join(env.NVM_HOME, "nodejs"));
  addTree(win.join(appData, "nvm"));
  addTree(win.join(localAppData, "fnm_multishells"));
  addTree(win.join(appData, "fnm", "node-versions"), "installation");
  addTree(win.join(localAppData, "fnm", "node-versions"), "installation");
  addTree(win.join(localAppData, "mise", "installs", "node"));
  add(win.join(localAppData, "mise", "shims"));
  add(win.join(localAppData, "Volta", "bin"));
  add(win.join(home, ".volta", "bin"));
  add(win.join(localAppData, "nvs", "default"));
  add(win.join(home, ".asdf", "shims"));

  // System-wide and package-manager installs.
  add(win.join(programFiles, "nodejs"));
  add(win.join(programFilesX86, "nodejs"));
  add(win.join(localAppData, "Programs", "nodejs"));
  add(win.join(home, "scoop", "shims"));
  try {
    const scoopApps = win.join(home, "scoop", "apps");
    if (exists(scoopApps)) {
      for (const name of readdir(scoopApps).filter((entry) => /^nodejs/i.test(entry)).sort().reverse()) {
        add(win.join(scoopApps, name, "current"));
      }
    }
  } catch {}
  add(win.join(appData, "npm"));
  add(win.join(localAppData, "pnpm"));
  add(win.join(home, ".bun", "bin"));
  add(win.join(home, ".local", "bin"));
  add(win.join(home, ".cargo", "bin"));

  // Coding-agent CLIs and the Git for Windows tools shell scripts often need.
  for (const dir of [
    win.join(home, ".opencode", "bin"),
    win.join(home, ".cursor", "bin"),
    win.join(home, ".devin", "bin"),
    win.join(home, ".grok", "bin"),
    win.join(home, ".hermes", "bin"),
    win.join(home, ".kiro", "bin"),
    win.join(home, ".minimax-code", "bin"),
    win.join(home, ".minimax", "bin"),
    win.join(home, ".mcode", "bin"),
    win.join(home, ".qoder", "bin"),
    win.join(home, ".amp", "bin"),
    win.join(home, ".factory", "bin"),
    win.join(programFiles, "Git", "cmd"),
    win.join(programFiles, "Git", "bin"),
    win.join(systemDrive, "Program Files", "Git", "cmd"),
    win.join(localAppData, "Programs", "Antigravity", "bin"),
  ]) add(dir);
  return out;
}

/**
 * Login shells to ask, in order: the session's `$SHELL`, the account's shell
 * from the user database, then the platform default — first one to answer wins.
 */
function loginShellCandidates() {
  const fallback = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  const seen = new Set();
  const candidates = [];
  for (const candidate of [process.env.SHELL, os.userInfo().shell, fallback]) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    candidates.push(candidate);
  }
  return candidates;
}

/**
 * The user's real PATH, from the horse's mouth: `$SHELL -ilc` sources the
 * login/interactive rc files (~/.zprofile, ~/.zshrc, /etc/profile →
 * path_helper, nvm/mise hooks, …) that a GUI-launched process never sees, and
 * prints the PATH they build. Only what sits between the markers is ours —
 * rc chatter, MOTDs and prompts around it are ignored. Bounded and silent: a
 * slow, chatty or non-POSIX shell (nushell, …) just yields no dirs, and the
 * hardcoded fallbacks below still apply.
 *
 * The read is the slow part (hundreds of ms, seconds under a heavy rc) and it
 * is paid once per session owner, not once per process: the daemon reads it
 * off its event loop (`freshLoginShellPath`) and hands it to the helpers it
 * starts (`sidecarHandoffEnv`), which read it for themselves only when a
 * lookup misses on what they were handed.
 */
const LOGIN_PATH_BEGIN = "__PIPI_LOGIN_PATH_BEGIN__";
const LOGIN_PATH_END = "__PIPI_LOGIN_PATH_END__";
const LOGIN_PATH_ARGS = ["-ilc", `command echo ${LOGIN_PATH_BEGIN}; command printenv PATH || true; command echo ${LOGIN_PATH_END}`];
const loginShellOptions = () => ({
  encoding: "utf8",
  timeout: 5000,
  env: { ...process.env, TERM: "dumb" },
  maxBuffer: 256 * 1024,
});

export function parseLoginShellPath(out) {
  const text = `${out ?? ""}`;
  const line = text
    .slice(text.lastIndexOf(LOGIN_PATH_BEGIN) + LOGIN_PATH_BEGIN.length, text.indexOf(LOGIN_PATH_END) === -1 ? text.length : text.lastIndexOf(LOGIN_PATH_END))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("/"));
  return line ? line.split(path.delimiter).filter(Boolean) : undefined;
}

/**
 * What the rc files a login shell sources look like on disk — the cheap tell
 * that the PATH they build may have changed, so a session started after an
 * edit waits for a new read rather than taking the one from before it.
 */
function loginShellRcState() {
  const home = os.homedir();
  const zdot = process.env.ZDOTDIR || home;
  const files = [
    ...[".zshenv", ".zprofile", ".zshrc", ".zlogin"].map((f) => path.join(zdot, f)),
    ...[".bash_profile", ".bash_login", ".profile", ".bashrc", path.join(".config", "fish", "config.fish")].map((f) => path.join(home, f)),
    "/etc/zshenv",
    "/etc/zprofile",
    "/etc/zshrc",
    "/etc/profile",
    "/etc/profile.d",
    "/etc/bashrc",
    "/etc/bash.bashrc",
    "/etc/environment",
    "/etc/paths",
    "/etc/paths.d",
  ];
  // `SHELL` and `ZDOTDIR` name what is read, not just when it was last touched:
  // switching shell or dotfile root changes the PATH even with every rc unchanged.
  const shell = process.env.SHELL || "";
  const state = files
    .map((file) => {
      try {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return stat ? `${stat.mtimeMs}:${stat.size}` : "";
      } catch {
        return "";
      }
    })
    .join("|");
  return `${process.platform}\u0000${shell}\u0000${zdot}\u0000${state}`;
}

const loginShellCachePath = () => path.join(pipiStateDir(), "pipi-path-cache.json");
/** A persisted login PATH is a cache, not truth: a toolchain switch must be found within a day at most. */
const LOGIN_PATH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const LOGIN_PATH_CACHE_VERSION = 3;

function readLoginShellPathCache(rcState) {
  try {
    const parsed = JSON.parse(fs.readFileSync(loginShellCachePath(), "utf8"));
    if (parsed?.version !== LOGIN_PATH_CACHE_VERSION || parsed.signature !== rcState || !Array.isArray(parsed.dirs)) return undefined;
    const updatedAt = Number(parsed.updatedAt);
    if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > LOGIN_PATH_CACHE_TTL_MS) return undefined;
    const dirs = parsed.dirs.filter((dir) => typeof dir === "string" && dir);
    return dirs.length ? dirs : undefined;
  } catch {
    return undefined;
  }
}

function writeLoginShellPathCache(rcState, dirs) {
  if (!dirs?.length) return;
  try {
    const target = loginShellCachePath();
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const tmp = `${target}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: LOGIN_PATH_CACHE_VERSION, signature: rcState, dirs, updatedAt: Date.now() }), { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {}
}

function adoptLoginShellDirs(dirs, rcState) {
  // A read that came back with nothing (a shell that timed out under load)
  // does not take away the dirs an earlier one found.
  if (dirs?.length || !cachedLoginShellDirs) cachedLoginShellDirs = dirs ?? [];
  loginShellDirsAt = Date.now();
  loginShellRcStamp = rcState;
  loginShellDirsUnconfirmed = false;
  if (dirs?.length) writeLoginShellPathCache(rcState, cachedLoginShellDirs);
}

function readLoginShellPathSync() {
  for (const shell of loginShellCandidates()) {
    try {
      const dirs = parseLoginShellPath(execFileSync(shell, LOGIN_PATH_ARGS, { ...loginShellOptions(), stdio: ["ignore", "pipe", "ignore"] }));
      if (dirs) return dirs;
    } catch {}
  }
  return [];
}

async function readLoginShellPathAsync() {
  for (const shell of loginShellCandidates()) {
    const out = await new Promise((resolve) => {
      try {
        const child = execFile(shell, LOGIN_PATH_ARGS, loginShellOptions(), (error, stdout) => resolve(error ? "" : stdout));
        child.stdin?.end();
      } catch {
        resolve("");
      }
    });
    const dirs = parseLoginShellPath(out);
    if (dirs) return dirs;
  }
  return [];
}

function loginShellPathDirs() {
  if (cachedLoginShellDirs) return cachedLoginShellDirs;
  if (process.platform === "win32") return (cachedLoginShellDirs = []);
  if (handedLoginPath !== undefined) {
    cachedLoginShellDirs = handedLoginPath.split(path.delimiter).filter(Boolean);
    loginShellDirsUnconfirmed = true;
    return cachedLoginShellDirs;
  }
  const rcState = loginShellRcState();
  const persisted = readLoginShellPathCache(rcState);
  if (persisted) {
    adoptLoginShellDirs(persisted, rcState);
    return cachedLoginShellDirs;
  }
  adoptLoginShellDirs(readLoginShellPathSync(), rcState);
  return cachedLoginShellDirs;
}

/** Reads the login PATH here after all; true when it differs from what was handed down. */
function confirmLoginShellDirs() {
  if (!loginShellDirsUnconfirmed) return false;
  const before = cachedLoginShellDirs.join(path.delimiter);
  adoptLoginShellDirs(readLoginShellPathSync(), loginShellRcState());
  return cachedLoginShellDirs.join(path.delimiter) !== before;
}

/**
 * The login PATH kept current without stopping the event loop — for a process
 * that outlives its children. Resolves once `expandedPathEnv()` can answer
 * from memory: at once when the rc files are as last read (a read older than
 * the TTL is renewed behind the caller, for the next one), after a new read
 * when they changed or nothing was read yet.
 */
export async function freshLoginShellPath() {
  if (process.platform === "win32") return;
  for (let round = 0; round < 2; round++) {
    const rcState = loginShellRcState();
    const read = () =>
      (loginShellRead ??= readLoginShellPathAsync()
        .then((dirs) => adoptLoginShellDirs(dirs, rcState))
        .finally(() => {
          loginShellRead = undefined;
        }));
    if (cachedLoginShellDirs && !loginShellDirsUnconfirmed && rcState === loginShellRcStamp) {
      if (Date.now() - loginShellDirsAt > LOGIN_PATH_TTL_MS) void read();
      return;
    }
    await read();
  }
}

/**
 * Environment entries that spare a Node helper of ours the reads this process
 * already made: spread them after `childEnv()`, which makes both.
 */
export function sidecarHandoffEnv() {
  const env = {};
  if (process.platform !== "win32") env[LOGIN_PATH_ENV] = loginShellPathDirs().join(path.delimiter);
  if (cachedSystemProxy) env[SYSTEM_PROXY_ENV] = JSON.stringify({ at: cachedSystemProxyAt, proxy: cachedSystemProxy });
  return env;
}

export function expandedPathEnv() {
  const home = os.homedir();
  const inheritedPath = environmentVariable(process.env, "PATH") || "";
  const existing = [...loginShellPathDirs(), ...inheritedPath.split(path.delimiter)].filter(Boolean);
  const extra = [];

  if (process.platform === "win32") {
    // GUI launches often receive the PATH snapshot from login. The registry keys
    // are the machine/user values installers update now; append them before the
    // well-known locations, keeping whatever the process already had first.
    existing.push(...readWindowsRegistryPathDirs());
    extra.push(...windowsPathExtras({ env: process.env, home }));
  } else {
    extra.push(
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      path.join(home, ".local", "bin"),
      path.join(home, "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".cargo", "bin"),
      path.join(home, ".opencode", "bin"),
      path.join(home, ".cursor", "bin"),
      path.join(home, ".devin", "bin"),
      path.join(home, ".grok", "bin"),
      path.join(home, ".hermes", "bin"),
      path.join(home, ".kiro", "bin"),
      path.join(home, ".kimi-code", "bin"),
      path.join(home, ".minimax-code", "bin"),
      path.join(home, ".minimax", "bin"),
      path.join(home, ".mcode", "bin"),
      path.join(home, ".qoder", "bin"),
      path.join(home, ".amp", "bin"),
      path.join(home, ".factory", "bin"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(home, ".fnm", "aliases", "default", "bin"),
      path.join(home, ".asdf", "shims"),
      path.join(home, ".local", "share", "mise", "shims"),
      "/Applications/Antigravity.app/Contents/Resources/app/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    );
    if (process.platform === "linux") {
      extra.push("/snap/bin", "/var/lib/flatpak/exports/bin", path.join(home, ".local", "share", "flatpak", "exports", "bin"));
    }
    // Discover NVM node bins if present (`~/.nvm/versions/node/*/bin`)
    try {
      const nvmVersions = path.join(home, ".nvm", "versions", "node");
      if (fs.existsSync(nvmVersions)) {
        const dirs = fs.readdirSync(nvmVersions).sort().reverse();
        for (const d of dirs) extra.unshift(path.join(nvmVersions, d, "bin"));
      }
    } catch {}
  }

  const seen = new Set();
  const merged = [];
  const push = (dir) => {
    if (!dir) return;
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(dir);
  };
  for (const dir of [...existing, ...extra]) push(dir);
  // pipi's own Node is only a last-resort host for JavaScript CLIs, never an
  // override for the user's installed Node or version manager.
  push(path.dirname(process.execPath));
  return merged.join(path.delimiter);
}

/**
 * The runtime the first pipi sidecar was launched with. Node resolution happens
 * once in the nsh/QuickJS host (bundled runtime first, user Node as development
 * fallback); every Node-side child must reuse this executable rather than asking
 * PATH for a different `node`.
 */
export function pipiNodeExecutable() {
  return process.execPath;
}

const ENV_PATHS_DIR = path.dirname(fileURLToPath(import.meta.url));

function isExecutableFile(file, windows = process.platform === "win32") {
  if (!file) return false;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    return windows || (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Resolves the native C99 `pipi-mcp-stdio` proxy executable when available.
 * Checks (1) explicit `PIPI_MCP_STDIO_BIN` override (or `"node"`/`"none"`/`"0"`/`"false"` to force JS fallback),
 * (2) beside `pipiNodeExecutable()` (`Contents/Resources/nsh/runtime/` or copied `<dataDir>/runtime/<leaf>/`),
 * (3) packaged bundle `runtime/` relative to `assets/sidecar`, and (4) local dev build outputs.
 */
export function resolveMcpStdioBinary({
  env = process.env,
  nodeExecutable = pipiNodeExecutable(),
  sidecarDir = ENV_PATHS_DIR,
  platform = process.platform,
} = {}) {
  const windows = platform === "win32";
  const binaryName = windows ? "pipi-mcp-stdio.exe" : "pipi-mcp-stdio";
  const override = typeof env?.PIPI_MCP_STDIO_BIN === "string" ? env.PIPI_MCP_STDIO_BIN.trim() : "";
  if (override) {
    const lowered = override.toLowerCase();
    if (lowered === "0" || lowered === "false" || lowered === "none" || lowered === "node") return undefined;
    if (isExecutableFile(override, windows)) return override;
  }
  const candidates = [];
  if (nodeExecutable) candidates.push(path.join(path.dirname(nodeExecutable), binaryName));
  if (sidecarDir) {
    candidates.push(
      path.join(sidecarDir, "..", "..", "runtime", binaryName),
      path.join(sidecarDir, "..", ".nsh", "runtime", binaryName),
      path.join(sidecarDir, "..", "native", "bin", binaryName),
    );
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate, windows)) return candidate;
  }
  return undefined;
}

/**
 * Returns `{ command, args }` for launching the stdio MCP proxy: prefers the
 * zero-dependency native `pipi-mcp-stdio` binary and falls back cleanly to
 * `[pipiNodeExecutable(), mcpStdioScript]` when unavailable (e.g. OTA-only JS
 * updates or platforms without a prebuilt binary).
 */
export function resolveMcpStdioCommand({
  env = process.env,
  nodeExecutable = pipiNodeExecutable(),
  sidecarDir = ENV_PATHS_DIR,
  mcpStdioScript = path.join(sidecarDir, "pipi-mcp-stdio.mjs"),
  platform = process.platform,
} = {}) {
  const nativeBin = resolveMcpStdioBinary({ env, nodeExecutable, sidecarDir, platform });
  if (nativeBin) return { command: nativeBin, args: [] };
  if (mcpStdioScript && fs.existsSync(mcpStdioScript)) {
    return { command: nodeExecutable, args: [mcpStdioScript] };
  }
  return undefined;
}

export function agentDirPath() {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

const platformPathApi = (platform) => (platform === "win32" ? path.win32 : path.posix);

function resolvedHomeDir(env = process.env, platform = process.platform) {
  const fromEnv = platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
  return fromEnv || os.homedir() || ".";
}

/**
 * pipi's own per-user application data container (matches `desktopAppDaemonHome`
 * parent in `daemon-client.mjs` and `mobile-beta.mjs`, with zero circular imports):
 * - macOS:   `~/Library/Application Support/dev.pipi.app`
 * - Windows: `%APPDATA%/dev.pipi.app`
 * - Linux:   `${XDG_DATA_HOME:-~/.local/share}/dev.pipi.app`
 */
export function defaultPipiAppDataDir(platform = process.platform, env = process.env) {
  const api = platformPathApi(platform);
  const homeDir = resolvedHomeDir(env, platform);
  if (platform === "darwin") return api.join(homeDir, "Library", "Application Support", "dev.pipi.app");
  if (platform === "win32") return api.join(env.APPDATA || api.join(homeDir, "AppData", "Roaming"), "dev.pipi.app");
  return api.join(env.XDG_DATA_HOME || api.join(homeDir, ".local", "share"), "dev.pipi.app");
}

/** pipi's default daemon home inside its own platform application container. */
export function defaultPipiDaemonHome(platform = process.platform, env = process.env) {
  return platformPathApi(platform).join(defaultPipiAppDataDir(platform, env), "daemon");
}

/**
 * Directory where pipi stores its own caches (`pipi-path-cache.json`,
 * `pipi-probe-cache.json`, `pipi-session-index.json`, `pipi-session-index.delta.jsonl`).
 *
 * Precedence:
 * 1. Explicit `PI_CODING_AGENT_DIR` (honors dev/test sandboxing).
 * 2. Explicit `PIPI_HOME` (honors daemon/CLI home overrides).
 * 3. `defaultPipiDaemonHome()` — inside `dev.pipi.app/daemon`, NEVER creating `~/.pi/agent/`.
 */
export function pipiStateDir(env = process.env, platform = process.platform) {
  const explicitAgent = env.PI_CODING_AGENT_DIR?.trim();
  if (explicitAgent) return platformPathApi(platform).resolve(explicitAgent);
  const explicitHome = env.PIPI_HOME?.trim();
  if (explicitHome) return platformPathApi(platform).resolve(explicitHome);
  return defaultPipiDaemonHome(platform, env);
}

/** Reads `<agent-dir>/auth.json` safely without throwing when absent. */
export function readAuthStore() {
  try {
    const raw = fs.readFileSync(path.join(agentDirPath(), "auth.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const PROVIDER_FALLBACKS_BY_ENV = {
  ANTHROPIC_API_KEY: ["anthropic"],
  OPENAI_API_KEY: ["openai"],
  GEMINI_API_KEY: ["google", "gemini"],
  XAI_API_KEY: ["xai"],
  DEEPSEEK_API_KEY: ["deepseek"],
  MOONSHOT_API_KEY: ["moonshot", "kimi"],
  MINIMAX_API_KEY: ["minimax"],
  DASHSCOPE_API_KEY: ["qwen", "dashscope"],
  COPILOT_GITHUB_TOKEN: ["github-copilot"],
};

/**
 * Resolves any stored API key for `agentId` / `envVar` from `<agent-dir>/auth.json`
 * (`agent:<agentId>` first, then matching Pi provider entries when `process.env[envVar]` is unset).
 */
export function resolveAgentApiKey(agentId, envVar) {
  if (!envVar) return undefined;
  if (process.env[envVar]) return { key: process.env[envVar], source: "env" };
  const auth = readAuthStore();
  const direct = auth[`agent:${agentId}`];
  if (direct?.type === "api_key" && typeof direct.key === "string" && direct.key.trim()) {
    return { key: direct.key.trim(), source: "auth" };
  }
  for (const alias of PROVIDER_FALLBACKS_BY_ENV[envVar] || []) {
    const entry = auth[alias];
    if (entry?.type === "api_key" && typeof entry.key === "string" && entry.key.trim()) {
      return { key: entry.key.trim(), source: "provider" };
    }
  }
  return undefined;
}

export function agentAuthEnv(agentId, envVar) {
  const found = resolveAgentApiKey(agentId, envVar);
  if (!found || !envVar) return {};
  return { [envVar]: found.key };
}

const SYSTEM_PROXY_TTL_MS = 15_000;
let cachedSystemProxy = undefined;
let cachedSystemProxyAt = 0;
try {
  // A parent's reading keeps the age it had there: it expires here on the same clock.
  const handed = handedSystemProxy ? JSON.parse(handedSystemProxy) : undefined;
  if (handed && typeof handed.at === "number" && handed.proxy && typeof handed.proxy === "object") {
    cachedSystemProxy = handed.proxy;
    cachedSystemProxyAt = Math.min(handed.at, Date.now());
  }
} catch {}

/**
 * Parses `scutil --proxy` output into standard HTTP(S)/SOCKS/NO_PROXY env vars.
 * macOS GUI apps launched from Finder/Dock do not inherit shell proxy exports,
 * while CLI coding agents (`agy`, `claude`, `codex`, `gemini`, `pi`, …) read
 * environment variables rather than CFNetwork's system proxy dictionary.
 */
export function parseScutilProxy(output) {
  if (typeof output !== "string" || !output) return {};
  const scalar = (key) => {
    const m = new RegExp(`^\\s*${key}\\s*:\\s*(.+)\\s*$`, "m").exec(output);
    return m ? m[1].trim() : "";
  };
  const httpUrl =
    scalar("HTTPEnable") === "1" && scalar("HTTPProxy") && scalar("HTTPPort")
      ? `http://${scalar("HTTPProxy")}:${scalar("HTTPPort")}`
      : "";
  const httpsUrl =
    scalar("HTTPSEnable") === "1" && scalar("HTTPSProxy") && scalar("HTTPSPort")
      ? `http://${scalar("HTTPSProxy")}:${scalar("HTTPSPort")}`
      : "";
  const socksUrl =
    scalar("SOCKSEnable") === "1" && scalar("SOCKSProxy") && scalar("SOCKSPort")
      ? `socks5://${scalar("SOCKSProxy")}:${scalar("SOCKSPort")}`
      : "";
  if (!httpUrl && !httpsUrl && !socksUrl) return {};

  const noProxySet = new Set(["127.0.0.1", "localhost", "::1"]);
  const listMatch = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/.exec(output);
  if (listMatch) {
    for (const line of listMatch[1].split("\n")) {
      const item = /^\s*\d+\s*:\s*(.+?)\s*$/.exec(line)?.[1];
      if (!item || item === "<local>") continue;
      noProxySet.add(item.startsWith("*.") ? item.slice(1) : item);
    }
  }
  const noProxy = [...noProxySet].join(",");

  const env = { NO_PROXY: noProxy, no_proxy: noProxy };
  if (httpUrl) {
    env.HTTP_PROXY = httpUrl;
    env.http_proxy = httpUrl;
  }
  if (httpsUrl || httpUrl) {
    env.HTTPS_PROXY = httpsUrl || httpUrl;
    env.https_proxy = httpsUrl || httpUrl;
  }
  if (socksUrl) {
    env.ALL_PROXY = socksUrl;
    env.all_proxy = socksUrl;
  }
  return env;
}

function parseGvariantString(raw) {
  const text = `${raw ?? ""}`.trim();
  if (!text.startsWith("'") || !text.endsWith("'")) return text;
  const body = text.slice(1, -1);
  let out = "";
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && i + 1 < body.length) out += body[++i];
    else out += body[i];
  }
  return out;
}

function parseGvariantStringArray(raw) {
  const text = `${raw ?? ""}`.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return [];
  return text
    .slice(1, -1)
    .split(",")
    .map((item) => parseGvariantString(item))
    .filter(Boolean);
}

function proxyEnvFromParts({ http, https, socks, noProxyItems = [] }) {
  if (!http && !https && !socks) return {};
  const noProxySet = new Set(["127.0.0.1", "localhost", "::1"]);
  for (const item of noProxyItems) {
    const trimmed = `${item}`.trim();
    if (trimmed) noProxySet.add(trimmed.startsWith("*.") ? trimmed.slice(1) : trimmed);
  }
  const noProxy = [...noProxySet].join(",");
  const env = { NO_PROXY: noProxy, no_proxy: noProxy };
  if (http) {
    env.HTTP_PROXY = http;
    env.http_proxy = http;
  }
  if (https) {
    env.HTTPS_PROXY = https;
    env.https_proxy = https;
  }
  if (socks) {
    env.ALL_PROXY = socks;
    env.all_proxy = socks;
  }
  return env;
}

/** Parses one bounded `gsettings list-recursively org.gnome.system.proxy` output. */
export function parseGsettingsProxy(output) {
  if (typeof output !== "string" || !output) return {};
  const entries = {};
  for (const line of output.split(/\r?\n/)) {
    const match = /^org\.gnome\.system\.proxy(?:\.([a-z-]+))?\s+([a-z-]+)\s+(.+?)\s*$/i.exec(line.trim());
    if (!match) continue;
    entries[`${match[1] ? `${match[1]}.` : ""}${match[2]}`] = match[3];
  }
  if (parseGvariantString(entries.mode).toLowerCase() !== "manual") return {};
  const text = (key) => parseGvariantString(entries[key] || "");
  const integer = (key) => Number.parseInt(`${entries[key] ?? ""}`.replace(/^[a-z0-9]+\s+/i, ""), 10) || 0;
  const urlFor = (proto) => {
    const host = text(`${proto}.host`);
    const port = integer(`${proto}.port`);
    return host && port ? `http://${host}:${port}` : "";
  };
  const http = urlFor("http");
  const same = `${entries["use-same-proxy"] ?? ""}`.trim() === "true";
  const https = urlFor("https") || (same ? http : "");
  const socksHost = text("socks.host");
  const socksPort = integer("socks.port");
  const socks = socksHost && socksPort ? `socks5://${socksHost}:${socksPort}` : "";
  return proxyEnvFromParts({ http, https, socks, noProxyItems: parseGvariantStringArray(entries["ignore-hosts"]) });
}

function normalizeKdeProxyUrl(raw, scheme) {
  let value = `${raw ?? ""}`.trim();
  if (!value) return "";
  const spacedPort = /\s+(\d+)\s*$/.exec(value);
  if (spacedPort) value = `${value.slice(0, spacedPort.index)}:${spacedPort[1]}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `${scheme}://${value}`;
  return value;
}

/** Parses the manual proxy section of KDE's `kioslaverc`. */
export function parseKdeProxyConfig(text) {
  if (typeof text !== "string" || !text) return {};
  let inProxySettings = false;
  const entries = {};
  for (const line of text.split(/\r?\n/)) {
    const group = /^\s*\[(.+)\]\s*$/.exec(line);
    if (group) {
      inProxySettings = group[1] === "Proxy Settings";
      continue;
    }
    if (!inProxySettings) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    entries[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  if (entries.ProxyType !== "1") return {};
  const http = normalizeKdeProxyUrl(entries.httpProxy, "http");
  const https = normalizeKdeProxyUrl(entries.httpsProxy, "http");
  const socks = normalizeKdeProxyUrl(entries.socksProxy, "socks5");
  return proxyEnvFromParts({ http, https, socks, noProxyItems: `${entries.NoProxyFor ?? ""}`.split(",") });
}

function readLinuxSystemProxy() {
  try {
    const raw = execFileSync("gsettings", ["list-recursively", "org.gnome.system.proxy"], {
      encoding: "utf8",
      timeout: 800,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = parseGsettingsProxy(raw);
    if (Object.keys(parsed).length) return parsed;
  } catch {}
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  for (const file of [path.join(configHome, "kioslaverc"), path.join(os.homedir(), ".kde", "share", "config", "kioslaverc")]) {
    try {
      const parsed = parseKdeProxyConfig(fs.readFileSync(file, "utf8"));
      if (Object.keys(parsed).length) return parsed;
    } catch {}
  }
  return {};
}

export function systemProxyEnv() {
  if (process.platform === "darwin") {
    const now = Date.now();
    if (!cachedSystemProxy || now - cachedSystemProxyAt > SYSTEM_PROXY_TTL_MS) {
      try {
        const raw = execFileSync("/usr/sbin/scutil", ["--proxy"], {
          encoding: "utf8",
          timeout: 800,
          stdio: ["ignore", "pipe", "ignore"],
        });
        cachedSystemProxy = parseScutilProxy(raw);
      } catch {
        cachedSystemProxy = {};
      }
      cachedSystemProxyAt = now;
    }
  } else if (process.platform === "win32") {
    const now = Date.now();
    if (!cachedSystemProxy || now - cachedSystemProxyAt > SYSTEM_PROXY_TTL_MS) {
      cachedSystemProxy = readWindowsSystemProxy();
      cachedSystemProxyAt = now;
    }
  } else if (process.platform === "linux") {
    const now = Date.now();
    if (!cachedSystemProxy || now - cachedSystemProxyAt > SYSTEM_PROXY_TTL_MS) {
      cachedSystemProxy = readLinuxSystemProxy();
      cachedSystemProxyAt = now;
    }
  } else {
    return {};
  }
  const out = {};
  const has = (upper, lower) => upper in process.env || lower in process.env;
  if (!has("HTTP_PROXY", "http_proxy") && cachedSystemProxy.HTTP_PROXY) {
    out.HTTP_PROXY = cachedSystemProxy.HTTP_PROXY;
    out.http_proxy = cachedSystemProxy.http_proxy;
  }
  if (!has("HTTPS_PROXY", "https_proxy") && cachedSystemProxy.HTTPS_PROXY) {
    out.HTTPS_PROXY = cachedSystemProxy.HTTPS_PROXY;
    out.https_proxy = cachedSystemProxy.https_proxy;
  }
  if (!has("ALL_PROXY", "all_proxy") && cachedSystemProxy.ALL_PROXY) {
    out.ALL_PROXY = cachedSystemProxy.ALL_PROXY;
    out.all_proxy = cachedSystemProxy.all_proxy;
  }
  if (!has("NO_PROXY", "no_proxy") && cachedSystemProxy.NO_PROXY) {
    out.NO_PROXY = cachedSystemProxy.NO_PROXY;
    out.no_proxy = cachedSystemProxy.no_proxy;
  } else if (
    (process.env.HTTP_PROXY || process.env.http_proxy || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy) &&
    !has("NO_PROXY", "no_proxy")
  ) {
    out.NO_PROXY = "127.0.0.1,localhost,::1";
    out.no_proxy = "127.0.0.1,localhost,::1";
  }
  return out;
}

export function childEnv(extra = {}) {
  const env = {
    ...process.env,
    ...systemProxyEnv(),
    HOME: process.env.HOME || os.homedir(),
    ...(process.platform === "win32" ? { USERPROFILE: process.env.USERPROFILE || os.homedir() } : {}),
    ...extra,
  };
  const windows = process.platform === "win32";
  const override = Object.keys(extra).find((key) => (windows ? key.toUpperCase() === "PATH" : key === "PATH"));
  setEnvironmentPath(env, override === undefined ? expandedPathEnv() : env[override], windows);
  return env;
}

/** File extensions Windows treats as runnable when a bare name resolves on PATH. */
const WINDOWS_EXTS = [".exe", ".cmd", ".bat", ".ps1"];

/**
 * Extension candidates in the order the machine's PATHEXT asks for them, with
 * the common executable/script forms kept as fallbacks. The extensionless
 * candidate is deliberately last: npm installs a POSIX shell shim named exactly
 * `pi` beside `pi.cmd`, and Windows itself never resolves that extensionless
 * shim for a bare command — picking it first makes every npm CLI unstartable.
 */
export function windowsExtensions(env = process.env) {
  const merged = [];
  const add = (ext) => {
    const lower = `${ext}`.trim().toLowerCase();
    if (!lower) return;
    const normalized = lower.startsWith(".") ? lower : `.${lower}`;
    if (!merged.includes(normalized)) merged.push(normalized);
  };
  for (const ext of (environmentVariable(env, "PATHEXT") || "").split(";")) add(ext);
  for (const ext of WINDOWS_EXTS) add(ext);
  merged.push("");
  return merged;
}

function isExecutable(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBinary(nameOrPath) {
  if (!nameOrPath) return undefined;
  const expanded = nameOrPath.startsWith("~/") || nameOrPath.startsWith("~\\") ? path.join(os.homedir(), nameOrPath.slice(2)) : nameOrPath;
  const hasSeparator = expanded.includes("/") || expanded.includes("\\") || /^[a-zA-Z]:/.test(expanded);
  if (hasSeparator) {
    if (isExecutable(expanded)) return expanded;
    if (process.platform === "win32" && !path.extname(expanded)) {
      for (const ext of windowsExtensions()) {
        if (ext && isExecutable(expanded + ext)) return expanded + ext;
      }
    }
    return undefined;
  }
  const names = process.platform === "win32" && !path.extname(expanded) ? windowsExtensions().map((ext) => expanded + ext) : [expanded];
  const search = () => {
    for (const dir of expandedPathEnv().split(path.delimiter)) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isExecutable(candidate)) return candidate;
      }
    }
    return undefined;
  };
  // A miss on a handed-down PATH may be a directory added since it was read.
  return search() ?? (confirmLoginShellDirs() ? search() : undefined);
}

/** True when Windows can only run `file` through `cmd.exe` (`.cmd`/`.bat` shims, e.g. npm-installed CLIs). */
export function needsCmdShim(file) {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(file);
}

// cmd.exe metacharacters, as escaped by cross-spawn.
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

/** Escapes the batch file itself for a `cmd /d /s /c` command line. */
export function escapeWindowsCmdCommand(value) {
  return `${value}`.replace(CMD_META_CHARS, "^$1");
}

/**
 * Escapes one argv item for a `cmd /d /s /c` command line. `doubleEscapeMetaChars`
 * is needed when a batch shim reinserts `%*`/`%1` into another command line:
 * the first parse must leave one caret for the batch file's second parse.
 */
export function escapeWindowsCmdArgument(value, doubleEscapeMetaChars = false) {
  let arg = `${value}`;
  // qntm.org/cmd: double backslashes before quotes/end, then quote the whole argument.
  arg = arg.replace(/(?=(\\+?)?)\1"/g, "$1$1\\\"");
  arg = arg.replace(/(?=(\\+?)?)\1$/, "$1$1");
  arg = `"${arg}"`;
  arg = arg.replace(CMD_META_CHARS, "^$1");
  if (doubleEscapeMetaChars) arg = arg.replace(CMD_META_CHARS, "^$1");
  return arg;
}

const normalizeWindowsCommandPath = (file) => `${file}`.replace(/\//g, "\\");

/**
 * The already-escaped argv for running a batch file through cmd.exe. Node must
 * receive this verbatim; its own `shell: true` joins argv without quoting and is
 * never safe for paths or user-controlled arguments.
 */
export function windowsCmdSpawnPlan(file, args = [], { doubleEscapeMetaChars = false, comspec } = {}) {
  const command = escapeWindowsCmdCommand(normalizeWindowsCommandPath(file));
  const escaped = args.map((arg) => escapeWindowsCmdArgument(arg, doubleEscapeMetaChars));
  const shellCommand = [command, ...escaped].join(" ");
  return {
    file: comspec || process.env.ComSpec || process.env.comspec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${shellCommand}"`],
  };
}

function readCmdShim(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return "";
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function unquoteCmdToken(token) {
  return token.length >= 2 && token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token;
}

function expandCmdShimTarget(token, shimDir) {
  const unquoted = unquoteCmdToken(token);
  const dirWithSep = shimDir.endsWith("/") || shimDir.endsWith("\\") ? shimDir : `${shimDir}${path.sep}`;
  let expanded = unquoted.replace(/%~dp0/gi, dirWithSep).replace(/%dp0%/gi, dirWithSep);
  if (expanded.includes("%")) return undefined;
  // `.cmd` paths use `\` even though these helpers are unit-tested off Windows.
  expanded = expanded.replace(/\\/g, "/");
  if (!path.isAbsolute(expanded) && !/^[a-zA-Z]:\//.test(expanded)) expanded = path.join(shimDir, expanded);
  return path.normalize(expanded);
}

// npm cmd-shim's complete output shape (cmd-shim v4–v9). Matching the whole
// file, not just the final invocation, is what makes bypassing cmd.exe safe:
// a shim edited to set environment or run setup no longer matches and falls
// back to the explicitly quoted batch path below.
const NPM_NODE_CMD_SHIM =
  /^@ECHO off\r?\nGOTO start\r?\n:find_dp0\r?\nSET dp0=%~dp0\r?\nEXIT \/b\r?\n:start\r?\nSETLOCAL\r?\nCALL :find_dp0\r?\n(?:\r?\n)?IF EXIST "%dp0%\\node\.exe" \(\r?\n  SET "_prog=%dp0%\\node\.exe"\r?\n\) ELSE \(\r?\n  SET "_prog=node"\r?\n(?:  SET PATHEXT=%PATHEXT:;\.JS;=;%\r?\n)?\)\r?\n\r?\nendLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & (?:set PATHEXT=%PATHEXT:;\.JS;=;% & )?"%_prog%" +("%dp0%\\[^"\r\n]+") %\*\r?\n?$/i;

/** Resolves the JavaScript entry point of a byte-shape-valid npm Node `.cmd` shim. */
export function resolveNodeCmdShimTarget(file, content = readCmdShim(file)) {
  if (!content) return undefined;
  const invocation = NPM_NODE_CMD_SHIM.exec(content);
  if (!invocation) return undefined;
  const target = expandCmdShimTarget(invocation[1], path.dirname(file));
  if (!target) return undefined;
  try {
    if (!fs.statSync(target).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return target;
}

const batchReinsertsArguments = (content) => /%(?:~?[1-9]\b|\*)/.test(content);
const isNodeModulesBinShim = (file) => /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);

/**
 * Spawns a resolved binary, routing `.cmd`/`.bat` shims through `cmd.exe` and
 * `.ps1` scripts through PowerShell on Windows. npm's Node shims are unwrapped
 * and launched directly when recognizable; generic batch files use explicit
 * cmd quoting with `windowsVerbatimArguments`, never Node's lossy `shell: true`.
 */
export function spawnBinary(bin, args = [], options = {}) {
  const spawnOptions =
    process.platform === "win32" && options.windowsHide === undefined ? { ...options, windowsHide: true } : options;
  if (process.platform === "win32") {
    if (/\.ps1$/i.test(bin)) {
      const shell = resolveBinary("pwsh") || "powershell.exe";
      return spawn(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", bin, ...args], spawnOptions);
    }
    if (needsCmdShim(bin)) {
      const content = readCmdShim(bin);
      const nodeTarget = resolveNodeCmdShimTarget(bin, content);
      if (nodeTarget) return spawn(pipiNodeExecutable(), [nodeTarget, ...args], spawnOptions);
      const plan = windowsCmdSpawnPlan(bin, args, {
        doubleEscapeMetaChars: isNodeModulesBinShim(bin) || batchReinsertsArguments(content),
      });
      return spawn(plan.file, plan.args, { ...spawnOptions, windowsVerbatimArguments: true });
    }
  }
  return spawn(bin, args, spawnOptions);
}

/**
 * Terminates a child process tree. POSIX children are spawned detached so their
 * process group can be signalled; Windows has no signal/tree-kill primitive in
 * Node, so use taskkill's tree mode and fall back to the front process.
 */
export function killProcessTree(child, signal = "SIGKILL", { platform = process.platform, runTaskkill, killProcess } = {}) {
  const pid = child?.pid;
  if (!pid || pid <= 0) return false;
  if (platform === "win32") {
    try {
      (runTaskkill ||
        ((target) => {
          const args = ["/pid", String(target), "/T", "/F"];
          const options = { timeout: 1500, stdio: ["ignore", "ignore", "ignore"], windowsHide: true };
          const systemRoot = process.env.SystemRoot || process.env.windir;
          const absolute = systemRoot ? path.win32.join(systemRoot, "System32", "taskkill.exe") : "taskkill.exe";
          try {
            execFileSync(absolute, args, options);
          } catch (error) {
            if (absolute === "taskkill.exe") throw error;
            execFileSync("taskkill.exe", args, options);
          }
        }))(pid);
      return true;
    } catch {
      try {
        child.kill(signal);
        return true;
      } catch {
        return false;
      }
    }
  }
  try {
    (killProcess || ((target, sig) => process.kill(target, sig)))(-pid, signal);
    return true;
  } catch {
    try {
      child.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * `execFile` equivalent that also runs `.cmd`/`.bat` shims on Windows
 * (plain `execFile` refuses them). Resolves `{ stdout, stderr, code }`,
 * rejecting only on spawn failure.
 */
export function execBinary(bin, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnBinary(bin, args, {
        ...options,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = options.timeout
      ? setTimeout(() => {
          killProcessTree(child, "SIGKILL");
        }, options.timeout)
      : undefined;
    child.on("error", reject);
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 1 });
    });
  });
}

/** Picks a POSIX shell for commands documented as bash, independent of the login shell. */
export function posixShellForCommand(command, executableExists = isExecutable) {
  const bash = ["/bin/bash", "/usr/bin/bash"].find((candidate) => executableExists(candidate));
  if (bash) return { file: bash, args: ["-lc", command] };
  return { file: "/bin/sh", args: ["-c", command] };
}

/** The shell used for user-facing `bash` command execution: bash on POSIX, `cmd /c` on Windows. */
export function shellForCommand(command) {
  if (process.platform === "win32") {
    return { file: process.env.ComSpec || process.env.comspec || "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return posixShellForCommand(command);
}

/** Reads the Windows system proxy (HKCU Internet Settings) into standard proxy env vars. */
function readWindowsSystemProxy() {
  const out = {};
  try {
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const query = (value) => {
      const raw = execFileSync("reg.exe", ["query", key, "/v", value], {
        encoding: "utf8",
        timeout: 800,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = new RegExp(`${value}\\s+REG_[A-Z_]+\\s+(.+)`, "i").exec(raw);
      return m ? m[1].trim() : "";
    };
    if (query("ProxyEnable") === "0x1" || query("ProxyEnable") === "1") {
      const server = query("ProxyServer");
      if (server) {
        const url = server.includes("://") ? server : `http://${server}`;
        out.HTTP_PROXY = url;
        out.http_proxy = url;
        out.HTTPS_PROXY = url;
        out.https_proxy = url;
      }
      const override = query("ProxyOverride");
      const noProxy = ["127.0.0.1", "localhost", "::1"];
      if (override) {
        for (const item of override.split(";")) {
          const trimmed = item.trim();
          if (trimmed && trimmed !== "<local>") noProxy.push(trimmed.startsWith("*.") ? trimmed.slice(1) : trimmed);
        }
      }
      out.NO_PROXY = noProxy.join(",");
      out.no_proxy = out.NO_PROXY;
    }
  } catch {
    return {};
  }
  return out;
}

function externalSessionSlug(cwd) {
  const hash = crypto.createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 14);
  const slug = path.basename(cwd).replace(/[^a-zA-Z0-9._-]+/g, "-") || "root";
  return `${slug}-${hash}`;
}

/**
 * Root directory for new external-agent session transcripts.
 *
 * Precedence:
 * 1. Explicit `PI_CODING_AGENT_SESSION_DIR` (exact existing override).
 * 2. Explicit `PI_CODING_AGENT_DIR` → `<PI_CODING_AGENT_DIR>/pipi-external-sessions` (preserves dev/test sandboxing).
 * 3. Explicit `PIPI_HOME` → `<PIPI_HOME>/external-sessions`.
 * 4. `defaultPipiDaemonHome()` → `<dev.pipi.app/daemon>/external-sessions` (zero `~/.pi/` pollution).
 */
export function externalSessionsBase(env = process.env, platform = process.platform) {
  const api = platformPathApi(platform);
  if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) return api.resolve(env.PI_CODING_AGENT_SESSION_DIR.trim());
  if (env.PI_CODING_AGENT_DIR?.trim()) return api.join(api.resolve(env.PI_CODING_AGENT_DIR.trim()), "pipi-external-sessions");
  if (env.PIPI_HOME?.trim()) return api.join(api.resolve(env.PIPI_HOME.trim()), "external-sessions");
  return api.join(defaultPipiDaemonHome(platform, env), "external-sessions");
}

/**
 * Legacy `~/.pi/agent/pipi-external-sessions` root (read-only backward compatibility
 * for pre-v0.2.92 transcripts; callers must never create this directory on write).
 */
export function legacyExternalSessionsBase(env = process.env, platform = process.platform) {
  const api = platformPathApi(platform);
  if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) return api.resolve(env.PI_CODING_AGENT_SESSION_DIR.trim());
  const agentDir = env.PI_CODING_AGENT_DIR?.trim()
    ? api.resolve(env.PI_CODING_AGENT_DIR.trim())
    : api.join(resolvedHomeDir(env, platform), ".pi", "agent");
  return api.join(agentDir, "pipi-external-sessions");
}

export function externalSessionsDir(cwd) {
  return path.join(externalSessionsBase(), externalSessionSlug(cwd));
}

export function legacyExternalSessionsDir(cwd) {
  return path.join(legacyExternalSessionsBase(), externalSessionSlug(cwd));
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

// ── V8 SlicedString / ConsString detachment ─────────────────────────────────
// V8 represents `.slice()` results and string concatenations as views
// (`SlicedString` / `ConsString`) over their parent backing string without
// copying bytes. Keeping a short slice (a line in a replay ring, a truncated
// preview, a stream remainder, or a clipped title) pins a multi-megabyte parent
// chunk in V8's `LO_SPACE` until the slice itself is collected.

export const DETACH_PARENT_MIN_CHARS = 4096;

/** Materializes a non-empty string into an independent flat V8 SeqString. */
export function detachString(str) {
  if (typeof str !== "string" || !str) return str;
  return Buffer.from(str, "utf8").toString("utf8");
}

/**
 * Slices `str` and detaches the result when the parent string is large enough
 * to pin significant backing storage (`>= minParentChars`). Small strings pay
 * zero copy overhead.
 */
export function detachSlice(str, start = 0, end = undefined, minParentChars = DETACH_PARENT_MIN_CHARS) {
  if (typeof str !== "string" || !str) return "";
  const sliced = end === undefined ? str.slice(start) : str.slice(start, end);
  if (!sliced) return "";
  return str.length >= minParentChars && sliced.length < str.length ? detachString(sliced) : sliced;
}

/**
 * Keeps the unread tail of a streaming line buffer from `pos` onward, detaching
 * it from large chunks so a short incomplete tail never pins a multi-MB chunk.
 */
export function detachRemainder(buf, pos, minParentChars = DETACH_PARENT_MIN_CHARS) {
  if (typeof buf !== "string" || !buf) return "";
  if (pos <= 0) return buf;
  if (pos >= buf.length) return "";
  const rest = buf.slice(pos);
  return buf.length >= minParentChars ? detachString(rest) : rest;
}
