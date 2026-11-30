// Shared Node utilities for pipi sidecar helpers (`sidecar/*.mjs`):
// PATH expansion for GUI/Dock launches, binary resolution across Homebrew/NVM/Bun/uv/local,
// `<agent-dir>/auth.json` secret injection, and external session storage paths.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

let cachedLoginShellDirs;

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
 * hardcoded fallbacks below still apply. Resolved once per process — several
 * helpers pay one rc read each, never per lookup.
 */
function loginShellPathDirs() {
  if (cachedLoginShellDirs) return cachedLoginShellDirs;
  cachedLoginShellDirs = [];
  if (process.platform === "win32") return cachedLoginShellDirs;
  const begin = "__PIPI_LOGIN_PATH_BEGIN__";
  const end = "__PIPI_LOGIN_PATH_END__";
  for (const shell of loginShellCandidates()) {
    try {
      const out = execFileSync(shell, ["-ilc", `command echo ${begin}; command printenv PATH || true; command echo ${end}`], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, TERM: "dumb" },
        maxBuffer: 256 * 1024,
      });
      const line = out
        .slice(out.lastIndexOf(begin) + begin.length, out.indexOf(end) === -1 ? out.length : out.lastIndexOf(end))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith("/"));
      if (line) {
        cachedLoginShellDirs = line.split(path.delimiter).filter(Boolean);
        break;
      }
    } catch {}
  }
  return cachedLoginShellDirs;
}

export function expandedPathEnv() {
  const home = os.homedir();
  const existing = [...loginShellPathDirs(), ...(process.env.PATH || "").split(path.delimiter)].filter(Boolean);
  const extra = [path.dirname(process.execPath)];

  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    extra.push(
      path.join(programFiles, "nodejs"),
      path.join(programFilesX86, "nodejs"),
      path.join(localAppData, "Programs", "nodejs"),
      path.join(appData, "npm"),
      path.join(localAppData, "pnpm"),
      path.join(home, "scoop", "shims"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".local", "bin"),
      path.join(home, ".cargo", "bin"),
      path.join(home, ".opencode", "bin"),
      path.join(home, ".cursor", "bin"),
      path.join(home, ".devin", "bin"),
      path.join(home, ".grok", "bin"),
      path.join(home, ".hermes", "bin"),
      path.join(home, ".kiro", "bin"),
      path.join(home, ".amp", "bin"),
      path.join(home, ".factory", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(localAppData, "Volta", "bin"),
      path.join(localAppData, "fnm_multishells"),
      path.join(localAppData, "mise", "shims"),
      path.join(home, ".asdf", "shims"),
      path.join(localAppData, "nvs", "default"),
      path.join(programFiles, "Git", "cmd"),
      path.join(programFiles, "Git", "bin"),
      path.join(localAppData, "Programs", "Antigravity", "bin"),
    );
    // nvm-windows symlinks its active Node into `NVM_SYMLINK` (usually C:\nvm4w\nodejs).
    for (const dir of [process.env.NVM_SYMLINK, process.env.NVM_HOME && path.join(process.env.NVM_HOME, "nodejs")]) {
      if (dir) extra.unshift(dir);
    }
    // fnm on Windows materializes the active install under `fnm_multishells/<pid>_<ts>`.
    try {
      const fnmRoot = path.join(localAppData, "fnm_multishells");
      if (fs.existsSync(fnmRoot)) {
        const dirs = fs.readdirSync(fnmRoot).sort().reverse();
        for (const d of dirs) extra.unshift(path.join(fnmRoot, d));
      }
    } catch {}
    // mise on Windows installs Node under `%LOCALAPPDATA%\mise\installs\node\<ver>`.
    try {
      const miseNode = path.join(localAppData, "mise", "installs", "node");
      if (fs.existsSync(miseNode)) {
        const dirs = fs.readdirSync(miseNode).sort().reverse();
        for (const d of dirs) extra.unshift(path.join(miseNode, d));
      }
    } catch {}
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
  for (const dir of [...existing, ...extra]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  return merged.join(path.delimiter);
}

export function agentDirPath() {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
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
  return {
    ...process.env,
    ...systemProxyEnv(),
    HOME: process.env.HOME || os.homedir(),
    ...(process.platform === "win32" ? { USERPROFILE: process.env.USERPROFILE || os.homedir() } : {}),
    PATH: expandedPathEnv(),
    ...extra,
  };
}

/** File extensions Windows treats as runnable when a bare name resolves on PATH. */
const WINDOWS_EXTS = [".exe", ".cmd", ".bat", ".ps1", ""];

function windowsExtensions() {
  const pathext = (process.env.PATHEXT || "").split(";").filter(Boolean);
  const merged = [...WINDOWS_EXTS];
  for (const ext of pathext) {
    const lower = ext.toLowerCase();
    if (!merged.includes(lower)) merged.push(lower);
  }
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
  const dirs = expandedPathEnv().split(path.delimiter);
  const names = process.platform === "win32" && !path.extname(expanded) ? windowsExtensions().map((ext) => expanded + ext) : [expanded];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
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
  if (process.platform === "win32") {
    if (/\.ps1$/i.test(bin)) {
      const shell = resolveBinary("pwsh") || "powershell.exe";
      return spawn(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", bin, ...args], options);
    }
    if (needsCmdShim(bin)) {
      const content = readCmdShim(bin);
      const nodeTarget = resolveNodeCmdShimTarget(bin, content);
      if (nodeTarget) return spawn(process.execPath, [nodeTarget, ...args], options);
      const plan = windowsCmdSpawnPlan(bin, args, {
        doubleEscapeMetaChars: isNodeModulesBinShim(bin) || batchReinsertsArguments(content),
      });
      return spawn(plan.file, plan.args, { ...options, windowsVerbatimArguments: true });
    }
  }
  return spawn(bin, args, options);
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

export function externalSessionsDir(cwd) {
  const base =
    process.env.PI_CODING_AGENT_SESSION_DIR ||
    path.join(agentDirPath(), "pipi-external-sessions");
  const hash = crypto.createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 14);
  const slug = path.basename(cwd).replace(/[^a-zA-Z0-9._-]+/g, "-") || "root";
  return path.join(base, `${slug}-${hash}`);
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}
