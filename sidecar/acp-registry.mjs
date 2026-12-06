// The official Agent Client Protocol registry, fetched and normalized inside
// the daemon process:
//
//   node sidecar/acp-registry.mjs '{"refresh":true}'   → one JSON result on stdout
//
// The UI renderer is not allowed to reach the network (`nsh.json` locks it to
// 127.0.0.1), so browsing the registry is a daemon read like `probe_agents`.
// The reader is deliberately conservative:
//
//   - one strict 6s request, a 2MB body cap and a 400-agent cap;
//   - an in-memory and on-disk cache with a 10-minute TTL, plus a stale-cache
//     fallback when the network is down;
//   - entries are normalized to npx/uvx/binary descriptors. `npx`/`uvx` win
//     because pipi already launches those natively; a binary-only entry keeps
//     just a sanitized command *basename* from the current platform's archive
//     table. Archive URLs are never downloaded, never executed, and never
//     returned — the user points pipi at a CLI they installed themselves.
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { proxiedFetch } from "./triggers.mjs";

export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
export const ACP_REGISTRY_CACHE_FILE = "acp-registry-cache.json";
export const ACP_REGISTRY_TTL_MS = 10 * 60_000;
export const ACP_REGISTRY_TIMEOUT_MS = 6000;
export const ACP_REGISTRY_MAX_BYTES = 2 * 1024 * 1024;
export const ACP_REGISTRY_MAX_AGENTS = 400;
/** The environment seam tests and self-hosted builds use; the app never sets it. */
export const ACP_REGISTRY_URL_ENV = "PIPI_ACP_REGISTRY_URL";

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_GLOBAL_RE = /[\u0000-\u001f\u007f]/g;
/** Bidi overrides can make a registry name read as another agent in the UI. */
const BIDI_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/;
/** Shell metacharacters that must never appear in registry-supplied argv (especially Windows `npx.cmd`). */
const SHELL_META_RE = /[;&|`$<>(){}\[\]'"\\!^%\r\n]/;
/** Flags that hijack package sources, execute arbitrary code, or alter interpreter loading. */
const SUSPICIOUS_ARG_FLAGS = new Set([
  "-c",
  "--call",
  "-e",
  "--eval",
  "--exec",
  "--shell",
  "--shell-auto-fallback",
  "--node-options",
  "--registry",
  "--index-url",
  "--extra-index-url",
  "--find-links",
  "--from",
  "--with",
  "--with-editable",
  "--preload",
  "-r",
  "--require",
  "--import",
  "--python",
  "--script",
]);
/** Bare shells, script hosts, and privilege wrappers a registry binary entry may never propose. */
const BLOCKED_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "csh",
  "tcsh",
  "ksh",
  "cmd",
  "powershell",
  "pwsh",
  "wscript",
  "cscript",
  "mshta",
  "osascript",
  "sudo",
  "su",
  "doas",
  "env",
]);
/** Environment variables that inject code, hijack libraries, or pollute JS object prototypes. */
const BLOCKED_ENV_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "IFS",
  "PATH",
  "COMSPEC",
  "PATHEXT",
]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const MAX_REDIRECTS = 5;
const MAX_MEMORY_CACHE_ENTRIES = 32;
const MAX_ID = 80;
const MAX_NAME = 100;
const MAX_VERSION = 48;
const MAX_DESCRIPTION = 500;
const MAX_REPOSITORY = 300;
const MAX_PACKAGE = 200;
const MAX_ARGS = 24;
const MAX_ARG = 300;
const MAX_ENV_ENTRIES = 24;
const MAX_ENV_VALUE = 500;
const MAX_COMMAND = 120;

const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);

/** A https URL with no credentials and no whitespace; the one shape the UI may `openUrl`. */
function safeRepository(raw) {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (!value || value.length > MAX_REPOSITORY || /\s/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/** Registry metadata is text only: strip control bytes, fold whitespace, cap the length. */
function plainText(raw, max) {
  if (typeof raw !== "string") return undefined;
  const value = raw.replace(CONTROL_GLOBAL_RE, " ").replace(BIDI_RE, "").replace(/\s+/g, " ").trim();
  if (!value) return undefined;
  return Array.from(value).slice(0, max).join("");
}

/** Structural strings (ids, names, versions): control bytes are a rejection, not a cleanup. */
function exactText(raw, max) {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (!value || value.length > max || CONTROL_RE.test(value) || BIDI_RE.test(value)) return undefined;
  return value;
}

function agentId(raw) {
  const value = exactText(raw, MAX_ID);
  // Ids become preference keys (`acp-reg-${id}`) and cache lookups: no paths,
  // no dots-only segments, no shell punctuation.
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes("..")) return undefined;
  return value;
}

/** npm package specs: optional scope, a name, an optional exact version/tag. */
function npmPackage(raw) {
  const value = exactText(raw, MAX_PACKAGE);
  if (!value || value.includes("..")) return undefined;
  if (!/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._+-]*)?$/.test(value)) return undefined;
  return value;
}

/** uvx/pip requirements: name, optional extras, optional version constraint. */
function uvxPackage(raw) {
  const value = exactText(raw, MAX_PACKAGE);
  if (!value || value.includes("..") || value.startsWith("-")) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*(?:\[[A-Za-z0-9_,.-]+\])?(?:(?:[<>=!~]=?|@)[A-Za-z0-9.*+_-]+)?$/.test(value)) return undefined;
  return value;
}

/** Launch arguments are exec argv, never a shell string; still reject control bytes, shell metacharacters, traversal, and risky flags. */
function argumentList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ARGS) return undefined;
  const args = [];
  for (const item of raw) {
    if (
      typeof item !== "string" ||
      !item ||
      item.length > MAX_ARG ||
      CONTROL_RE.test(item) ||
      BIDI_RE.test(item) ||
      SHELL_META_RE.test(item) ||
      item.split(/[\\/]/).includes("..")
    ) {
      return undefined;
    }
    const flagName = item.split("=")[0].toLowerCase();
    if (SUSPICIOUS_ARG_FLAGS.has(flagName)) return undefined;
    args.push(item);
  }
  return args;
}

/** Default environment a distribution advertises (display only: pipi never injects these). */
function environment(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length > MAX_ENV_ENTRIES) return undefined;
  const env = {};
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) return undefined;
    if (BLOCKED_ENV_KEYS.has(key) || BLOCKED_ENV_KEYS.has(key.toUpperCase())) return undefined;
    if (typeof value !== "string" || value.length > MAX_ENV_VALUE || CONTROL_RE.test(value) || BIDI_RE.test(value)) return undefined;
    env[key] = value;
  }
  return env;
}

/** `darwin`/`win32` + `arm64`/`x64` in the registry's key spelling. */
function platformKey(platform, arch) {
  const os = platform === "win32" ? "windows" : platform;
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch;
  return `${os}-${cpu}`;
}

/**
 * The platform table's command reduced to a bare executable name. Registry
 * commands look like `./bin/devin`, `./dist-package\\cursor-agent.cmd` or
 * `./coco-…-darwin-arm64/cortex`; only the last segment may survive, so a
 * malicious `../../sh` cannot escape into a shell name or a path traversal.
 */
function safeCommand(raw) {
  const value = exactText(raw, 300);
  if (!value) return undefined;
  // A `..` anywhere in the archive's command is a traversal attempt, even if
  // the basename alone would look harmless.
  if (value.split(/[\\/]/).includes("..")) return undefined;
  const base = value.split(/[\\/]/).pop()?.trim();
  if (!base || base.length > MAX_COMMAND || base === "." || base === "..") return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base)) return undefined;
  const stem = base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|sh)$/, "");
  if (BLOCKED_COMMANDS.has(stem)) return undefined;
  return base;
}

function binaryDistribution(binary, platform, arch) {
  if (!binary || typeof binary !== "object" || Array.isArray(binary)) return undefined;
  const wanted = platformKey(platform, arch);
  const current = binary[wanted];
  // Fall back to the first table entry for the command shown to a person whose
  // platform has no archive: it is still a name they can install by hand.
  const candidates = [current, ...Object.values(binary)];
  let command;
  let args = [];
  let env = {};
  for (const entry of candidates) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const parsedArgs = argumentList(entry.args);
    const parsedEnv = environment(entry.env);
    if (parsedArgs === undefined || parsedEnv === undefined) continue;
    const parsedCommand = safeCommand(entry.cmd);
    if (!parsedCommand) continue;
    command = parsedCommand;
    args = parsedArgs;
    env = parsedEnv;
    break;
  }
  if (!command) return undefined;
  return { command, args, env, platformSupported: Boolean(current && typeof current === "object") };
}

function installHint(kind, command, packageName, args, repository) {
  if (kind === "binary") {
    const hint = repository ? `Install ${command} from ${repository}, then point pipi at the CLI above` : `Install ${command}, then point pipi at the CLI above`;
    return hint;
  }
  const prefix = kind === "npx" ? `npx -y ${packageName}` : `uvx ${packageName}`;
  return args.length ? `${prefix} ${args.join(" ")}` : prefix;
}

/** One raw registry agent → the clean descriptor the daemon and UI share. */
export function normalizeRegistryAgent(raw, { platform = process.platform, arch = process.arch } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const id = agentId(raw.id);
  const name = exactText(raw.name, MAX_NAME);
  if (!id || !name) return undefined;
  const version = exactText(raw.version, MAX_VERSION) ?? "";
  const description = plainText(raw.description, MAX_DESCRIPTION) ?? "";
  const repository = safeRepository(raw.repository);
  const dist = raw.distribution;
  if (!dist || typeof dist !== "object" || Array.isArray(dist)) return undefined;

  // npx first, then uvx, then a hand-installed binary: pipi prefers the launch
  // models it can run without downloading anything from the registry.
  if (dist.npx && typeof dist.npx === "object" && !Array.isArray(dist.npx)) {
    const packageName = npmPackage(dist.npx.package);
    const args = argumentList(dist.npx.args);
    const env = environment(dist.npx.env);
    if (packageName && args && env) {
      return {
        id,
        name,
        version,
        description,
        ...(repository ? { repository } : {}),
        distributionKind: "npx",
        command: "npx",
        packageName,
        args,
        env,
        platformSupported: true,
        installHint: installHint("npx", "npx", packageName, args, repository),
      };
    }
    return undefined;
  }

  if (dist.uvx && typeof dist.uvx === "object" && !Array.isArray(dist.uvx)) {
    const packageName = uvxPackage(dist.uvx.package);
    const args = argumentList(dist.uvx.args);
    const env = environment(dist.uvx.env);
    if (packageName && args && env) {
      return {
        id,
        name,
        version,
        description,
        ...(repository ? { repository } : {}),
        distributionKind: "uvx",
        command: "uvx",
        packageName,
        args,
        env,
        platformSupported: true,
        installHint: installHint("uvx", "uvx", packageName, args, repository),
      };
    }
    return undefined;
  }

  const binary = binaryDistribution(dist.binary, platform, arch);
  if (!binary) return undefined;
  return {
    id,
    name,
    version,
    description,
    ...(repository ? { repository } : {}),
    distributionKind: "binary",
    command: binary.command,
    packageName: "",
    args: binary.args,
    env: binary.env,
    platformSupported: binary.platformSupported,
    installHint: installHint("binary", binary.command, "", binary.args, repository),
  };
}

/** Validates the wire shape, normalizes entries and dedupes ids in first-seen order. */
export function normalizeRegistryPayload(payload, options = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  if (!Array.isArray(payload.agents) || payload.agents.length === 0) return undefined;
  const agents = [];
  const seen = new Set();
  for (const raw of payload.agents.slice(0, ACP_REGISTRY_MAX_AGENTS)) {
    const agent = normalizeRegistryAgent(raw, options);
    if (!agent || seen.has(agent.id)) continue;
    seen.add(agent.id);
    agents.push(agent);
  }
  return agents.length ? agents : undefined;
}

function isAllowedRegistryUrl(parsed, allowLoopbackHttp) {
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  if (allowLoopbackHttp && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) return true;
  return false;
}

function resolveUrl(explicit) {
  const hasExplicit = typeof explicit === "string" && explicit.trim().length > 0;
  const envValue = process.env[ACP_REGISTRY_URL_ENV];
  const hasEnv = typeof envValue === "string" && envValue.trim().length > 0;
  if (!hasExplicit && !hasEnv) return ACP_REGISTRY_URL;
  const raw = hasExplicit ? explicit.trim() : envValue.trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("the ACP registry URL is invalid");
  }
  // Tests may point at a loopback fixture; production stays strictly on HTTPS.
  if (!isAllowedRegistryUrl(url, true)) {
    throw new Error("the ACP registry URL must use HTTPS");
  }
  return url.href;
}

async function readBody(response, maxBytes) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new Error("the ACP registry response was too large");
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error("the ACP registry response was too large");
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock?.();
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error("the ACP registry response was too large");
  return text;
}

async function fetchRegistry(url, { fetchImpl, timeoutMs, maxBytes }) {
  const initial = new URL(url);
  const allowLoopbackHttp = initial.protocol === "http:" && LOOPBACK_HOSTS.has(initial.hostname);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let currentUrl = initial.href;
    let response;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      response = await fetchImpl(currentUrl, {
        signal: controller.signal,
        redirect: "manual",
        headers: { accept: "application/json" },
      });
      if (!response || typeof response !== "object") throw new Error("the ACP registry answered nothing");
      if (response.url) {
        let finalUrl;
        try {
          finalUrl = new URL(response.url);
        } catch {
          throw new Error("the ACP registry redirected to an invalid URL");
        }
        if (!isAllowedRegistryUrl(finalUrl, allowLoopbackHttp)) {
          throw new Error("the ACP registry redirected to an insecure URL");
        }
      }
      const status = Number(response.status ?? 0);
      const location = response.headers?.get?.("location");
      if (location && [301, 302, 303, 307, 308].includes(status)) {
        await response.body?.cancel?.().catch(() => undefined);
        if (hop === MAX_REDIRECTS) throw new Error("the ACP registry redirected too many times");
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new Error("the ACP registry redirected to an invalid URL");
        }
        if (!isAllowedRegistryUrl(nextUrl, allowLoopbackHttp)) {
          throw new Error("the ACP registry redirected to an insecure URL");
        }
        currentUrl = nextUrl.href;
        continue;
      }
      break;
    }
    if (!response.ok) throw new Error(`the ACP registry answered HTTP ${response.status || "error"}`);
    const body = await readBody(response, maxBytes);
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("the ACP registry response was not valid JSON");
    }
    return payload;
  } catch (error) {
    if (controller.signal.aborted) throw new Error("the ACP registry request timed out");
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
  }
}

async function readCache(cacheFile, maxBytes = ACP_REGISTRY_MAX_BYTES) {
  if (!cacheFile) return undefined;
  try {
    const stat = await fs.stat(cacheFile);
    if (!stat.isFile() || stat.size > maxBytes * 2) return undefined;
    const raw = JSON.parse(await fs.readFile(cacheFile, "utf8"));
    if (!raw || typeof raw !== "object" || !Number.isFinite(raw.fetchedAt)) return undefined;
    if (!Array.isArray(raw.agents) || raw.agents.length === 0) return undefined;
    return { fetchedAt: raw.fetchedAt, agents: raw.agents };
  } catch {
    return undefined;
  }
}

async function writeCache(cacheFile, payload) {
  if (!cacheFile) return;
  const temp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.mkdir(path.dirname(cacheFile), { recursive: true });
    await fs.writeFile(temp, JSON.stringify(payload), { mode: 0o600 });
    await fs.rename(temp, cacheFile);
  } catch {
    // A cache that cannot be written is a slower next open, never a failure.
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}

/** Process-wide normalized results, keyed by URL + cache + platform. */
const memoryCache = new Map();

function rememberInMemory(key, value) {
  if (memoryCache.has(key)) memoryCache.delete(key);
  memoryCache.set(key, value);
  while (memoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

function errorText(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!message) return "the ACP registry is unavailable";
  // undici's bare "fetch failed" tells a person nothing: name the likely cause.
  if (message === "fetch failed") {
    const code = error?.cause?.code ?? error?.code;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "the ACP registry could not be reached (DNS)";
    if (code === "ETIMEDOUT" || code === "ABORT_ERR") return "the ACP registry request timed out";
    return "the ACP registry could not be reached (offline or blocked)";
  }
  // Keep the UI copy one clean line, and never echo an unexpected credential in
  // a URL: only our own mapped messages and ordinary network wording pass.
  return message.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * Loads the normalized registry.
 *
 * Answers `{ ok: true, fetchedAt, cached, stale?, agents }` on success and
 * `{ ok: false, error }` only when the network failed and no usable cache
 * exists. Never throws.
 */
export async function loadAcpRegistry(options = {}) {
  const now = typeof options.now === "function" ? options.now() : Number.isFinite(options.now) ? options.now : Date.now();
  const ttlMs = positive(options.ttlMs, ACP_REGISTRY_TTL_MS);
  const timeoutMs = positive(options.timeoutMs, ACP_REGISTRY_TIMEOUT_MS);
  const maxBytes = positive(options.maxBytes, ACP_REGISTRY_MAX_BYTES);
  const refresh = options.refresh === true;
  const cacheFile = typeof options.cacheFile === "string" && options.cacheFile ? options.cacheFile : undefined;
  const fetchImpl = options.fetchImpl ?? proxiedFetch(process.env);
  let url;
  try {
    url = resolveUrl(options.url);
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
  const cacheKey = `${url}\0${cacheFile ?? ""}\0${options.platform ?? ""}\0${options.arch ?? ""}`;

  const memory = memoryCache.get(cacheKey);
  if (!refresh && memory && now >= memory.fetchedAt && now - memory.fetchedAt < ttlMs) {
    return { ok: true, fetchedAt: memory.fetchedAt, cached: true, stale: false, agents: memory.agents };
  }

  const disk = await readCache(cacheFile, maxBytes);
  const normalize = (agents) => normalizeRegistryPayload({ agents }, { platform: options.platform, arch: options.arch });
  const fresh = Number.isFinite(disk?.fetchedAt) && now >= disk.fetchedAt && now - disk.fetchedAt < ttlMs;

  if (!refresh && fresh) {
    const agents = normalize(disk.agents);
    if (agents) {
      rememberInMemory(cacheKey, { fetchedAt: disk.fetchedAt, agents });
      return { ok: true, fetchedAt: disk.fetchedAt, cached: true, stale: false, agents };
    }
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "this runtime cannot reach the ACP registry" };
  }

  try {
    const payload = await fetchRegistry(url, { fetchImpl, timeoutMs, maxBytes });
    const agents = normalizeRegistryPayload(payload, { platform: options.platform, arch: options.arch });
    if (!agents) throw new Error("the ACP registry response had an unexpected shape");
    rememberInMemory(cacheKey, { fetchedAt: now, agents });
    const acceptedIds = new Set(agents.map((agent) => agent.id));
    const safeRawAgents = payload.agents
      .slice(0, ACP_REGISTRY_MAX_AGENTS)
      .filter((item) => item && typeof item === "object" && acceptedIds.has(agentId(item.id)));
    await writeCache(cacheFile, { version: 1, fetchedAt: now, agents: safeRawAgents });
    return { ok: true, fetchedAt: now, cached: false, stale: false, agents };
  } catch (error) {
    // A fresh-enough cache from an earlier run is a better answer than an
    // empty panel: say it is stale, and let the UI show the cached count.
    if (disk) {
      const agents = normalize(disk.agents);
      if (agents) return { ok: true, fetchedAt: disk.fetchedAt, cached: true, stale: true, agents };
    }
    if (memory) return { ok: true, fetchedAt: memory.fetchedAt, cached: true, stale: true, agents: memory.agents };
    return { ok: false, error: errorText(error) };
  }
}

// ── CLI ──────────────────────────────────────────────────────────────────────

async function main() {
  const [raw] = process.argv.slice(2);
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  return loadAcpRegistry({
    refresh: payload?.refresh === true,
    cacheFile: typeof payload?.cacheFile === "string" ? payload.cacheFile : undefined,
    url: typeof payload?.url === "string" ? payload.url : undefined,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((result) => process.stdout.write(JSON.stringify(result)))
    .catch((error) => process.stdout.write(JSON.stringify({ ok: false, error: errorText(error) })))
    .finally(() => process.exit(0));
}
