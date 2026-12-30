// Library form of pipi's fast, non-intrusive coding-agent probe.
// Never triggers browser OAuth popups or project hooks.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentDirPath, execBinary, expandedPathEnv, pipiStateDir, readAuthStore, resolveAgentApiKey, resolveBinary } from "./env-paths.mjs";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Agents report a single honest pre-connect entry: the engine's own default.
// Real catalogs are adopted at runtime (ACP `models`/`configOptions`), never fabricated.
export function isDefaultModelOnly(models) {
  return models.length === 1 && models[0]?.id === "default" && !models[0].reasoning;
}

function defaultModelEntry(provider, name) {
  return [
    {
      id: "default",
      name: `${name} Default`,
      api: provider,
      provider,
      reasoning: false,
      input: ["text"],
      cost: zeroCost,
    },
  ];
}

const activeProbes = new Map();
const versionEnv = /^(?:SystemRoot|SystemDrive|ComSpec|windir|PATHEXT|ProgramFiles(?:\(x86\))?|LANG|LC_ALL|SHELL|NODE_PATH|JAVA_HOME|VOLTA_HOME|PYENV_ROOT|ASDF_DATA_DIR|MISE_DATA_DIR|PI_MANAGED_INSTALL_ROOT)$/i;
let stopping = false;

export function stopVersionProbes() {
  stopping = true;
  const probes = [...activeProbes.values()];
  for (const { controller } of probes) controller.abort();
  return Promise.allSettled(probes.map(({ result }) => result));
}

export function readVersion(bin, { timeout = 2500, key = Symbol() } = {}) {
  if (stopping) return;
  const controller = new AbortController();
  const result = runVersion(bin, timeout, controller.signal).finally(() => activeProbes.delete(key));
  activeProbes.set(key, { controller, result });
  return result;
}

async function runVersion(bin, timeout, signal) {
  let home;
  try {
    home = await fsp.mkdtemp(path.join(os.tmpdir(), "pipi-probe-"));
    const env = { PATH: expandedPathEnv(), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMPDIR: home, TMP: home, TEMP: home };
    for (const key of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) env[key] = home;
    for (const [key, value] of Object.entries(process.env)) if (versionEnv.test(key)) env[key] = value;
    const res = await execBinary(path.resolve(bin), ["--version"], { env, cwd: home, timeout, signal, detached: process.platform !== "win32" });
    if (!res || res.code !== 0) return undefined;
    const line = (res.stdout || res.stderr || "").trim().split("\n")[0]?.trim() || "";
    return line ? line.slice(0, 80) : undefined;
  } catch {
    return undefined;
  } finally {
    if (home) await fsp.rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

// `--version` on every installed agent is a boot-time burst of CLI spawns whose
// answer only changes when the binary or its underlying target/version-pointer
// does: the last result is kept per binary path, keyed by a lightweight stat +
// realpath + wrapper/managed-install fingerprint, at `<pipi-state-dir>/pipi-probe-cache.json`.
const PROBE_CACHE_VERSION = 2;
const MAX_WRAPPER_BYTES = 8192;
const MAX_MARKER_BYTES = 65_536;
const MAX_CURRENT_VERSION_BYTES = 256;
const MAX_SHIM_META_BYTES = 16_384;
const MANAGED_RELEASE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_PKG_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const probeCachePath = () => path.join(pipiStateDir(), "pipi-probe-cache.json");

function stripBom(raw) {
  return typeof raw === "string" ? raw.replace(/^\uFEFF/, "") : "";
}

function toPosixPath(value) {
  return `${value ?? ""}`.replace(/\\/g, "/");
}

function statStamp(filePath) {
  try {
    const s = fs.statSync(filePath);
    return `${s.size}:${Math.trunc(s.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

function lstatStamp(filePath) {
  try {
    const s = fs.lstatSync(filePath);
    return `${s.size}:${Math.trunc(s.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

/**
 * Reads at most `maxBytes` from a verified regular file using `openSync`/`readSync`,
 * preventing unbounded reads or blocking on FIFOs/device nodes/huge binaries.
 * Falls back cleanly to mocked `fsImpl` objects in unit tests.
 */
export function readBoundedRegularFile(filePath, maxBytes, fsImpl = fs) {
  if (!filePath || typeof filePath !== "string" || !Number.isFinite(maxBytes) || maxBytes <= 0) return undefined;
  try {
    if (typeof fsImpl.openSync === "function" && typeof fsImpl.readSync === "function" && typeof fsImpl.closeSync === "function") {
      const s = fsImpl.statSync?.(filePath);
      if (!s || (typeof s.isFile === "function" && !s.isFile())) return undefined;
      const toRead = Math.min(s.size, maxBytes);
      if (toRead <= 0) return Buffer.alloc(0);
      const fd = fsImpl.openSync(filePath, "r");
      try {
        const buf = Buffer.alloc(toRead);
        const bytesRead = fsImpl.readSync(fd, buf, 0, toRead, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        fsImpl.closeSync(fd);
      }
    }
    if (!fsImpl.existsSync?.(filePath)) return undefined;
    if (typeof fsImpl.statSync === "function") {
      const s = fsImpl.statSync(filePath);
      if (s && typeof s.isFile === "function" && !s.isFile()) return undefined;
    }
    const raw = fsImpl.readFileSync?.(filePath, "utf8");
    if (raw === undefined || raw === null) return undefined;
    return Buffer.from(String(raw), "utf8").subarray(0, maxBytes);
  } catch {
    return undefined;
  }
}

function readBoundedUtf8(filePath, maxBytes, fsImpl = fs) {
  const buf = readBoundedRegularFile(filePath, maxBytes, fsImpl);
  if (!buf || buf.includes(0)) return undefined;
  return stripBom(buf.toString("utf8"));
}

function findNearestPackageJson(filePath, maxDepth = 6) {
  let dir = path.dirname(filePath);
  for (let depth = 0; depth < maxDepth; depth++) {
    const pkgPath = path.join(dir, "package.json");
    try {
      if (fs.existsSync(pkgPath)) return pkgPath;
    } catch {}
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function packageVersion({ packageJson, realPath }) {
  if (!packageJson) return undefined;
  try {
    const pkg = JSON.parse(readBoundedUtf8(packageJson, MAX_MARKER_BYTES));
    const command = pkg.name === "@github/copilot" ? "copilot" : pkg.name === "@openai/codex" ? "codex" : undefined;
    if (!command || typeof pkg.version !== "string" || pkg.version.length > 80 || !MANAGED_RELEASE_VERSION_RE.test(pkg.version)) return undefined;
    const entry = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[command];
    if (entry && fs.realpathSync(path.resolve(path.dirname(packageJson), entry)) === realPath) return pkg.version;
  } catch {}
}

/**
 * Detects Pi's official managed installation (`managed-install.json` with
 * `kind: "pi-managed-install"`, `schemaVersion: 1`, `layout: "releases-v1"`),
 * supporting `~/.pi/agent/install/`, `$PI_CODING_AGENT_DIR/install/`,
 * `$PI_MANAGED_INSTALL_ROOT`, and upward derivation from the launcher's resolved
 * path (`.../bin/pi` → `../install/`).
 *
 * Ownership is strictly grounded in `realPath`: a binary whose resolved target
 * sits in external `node_modules` or outside the managed tree is never classified
 * as managed even if a stale `managed-install.json` with a historical
 * `entrypoint.path` remains on disk.
 */
export function detectPiManagedInstall({
  binaryPath,
  realPath,
  home = os.homedir(),
  env = process.env,
  fsImpl = fs,
  platform = process.platform,
} = {}) {
  if (!binaryPath || typeof binaryPath !== "string") return undefined;
  const api = platform === "win32" ? path.win32 : path.posix;
  const isWin = platform === "win32";
  const sep = isWin ? "\\" : "/";

  let resolvedReal = realPath;
  if (!resolvedReal) {
    try {
      resolvedReal = fsImpl.realpathSync?.(binaryPath) || binaryPath;
    } catch {
      resolvedReal = binaryPath;
    }
  }

  const stripExt = (p) => api.basename(p).replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
  if (stripExt(binaryPath) !== "pi" && stripExt(resolvedReal) !== "pi") return undefined;

  const norm = (p) => {
    const normalized = api.normalize(p).replace(/[\\/]+$/, "");
    return isWin ? normalized.toLowerCase() : normalized;
  };
  const isWithin = (child, parent) => {
    if (!child || !parent) return false;
    const nc = norm(child);
    const np = norm(parent);
    return nc === np || nc.startsWith(`${np}${sep}`);
  };

  const candidates = [];
  const seen = new Set();
  const addCandidate = (dir) => {
    if (!dir || typeof dir !== "string") return;
    const trimmed = dir.trim();
    if (!trimmed) return;
    const key = norm(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };

  const addFromBinary = (p) => {
    const dir = api.dirname(p);
    if (api.basename(dir).toLowerCase() === "bin") {
      const parent = api.dirname(dir);
      if (parent && parent !== dir) addCandidate(api.join(parent, "install"));
    }
    // Also support binaries pointing directly inside `<managedRoot>/releases/<ver>/...`.
    let cur = dir;
    for (let depth = 0; depth < 8; depth++) {
      if (api.basename(cur).toLowerCase() === "releases") {
        const parent = api.dirname(cur);
        if (parent && parent !== cur) addCandidate(parent);
        break;
      }
      const parent = api.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  };

  addFromBinary(resolvedReal);
  if (resolvedReal !== binaryPath) addFromBinary(binaryPath);
  if (env?.PI_MANAGED_INSTALL_ROOT?.trim()) addCandidate(env.PI_MANAGED_INSTALL_ROOT.trim());
  const configuredAgentDir = env?.PI_CODING_AGENT_DIR?.trim() || (home ? api.join(home, ".pi", "agent") : "");
  if (configuredAgentDir) addCandidate(api.join(configuredAgentDir, "install"));

  const realPosixLower = toPosixPath(resolvedReal).toLowerCase();

  for (const managedRoot of candidates) {
    const markerPath = api.join(managedRoot, "managed-install.json");
    const markerRaw = readBoundedUtf8(markerPath, MAX_MARKER_BYTES, fsImpl);
    if (!markerRaw) continue;
    let marker;
    try {
      marker = JSON.parse(markerRaw);
    } catch {
      continue;
    }
    if (
      !marker ||
      typeof marker !== "object" ||
      marker.kind !== "pi-managed-install" ||
      marker.schemaVersion !== 1 ||
      marker.layout !== "releases-v1"
    ) {
      continue;
    }

    let managedRootReal = managedRoot;
    try {
      managedRootReal = fsImpl.realpathSync?.(managedRoot) || managedRoot;
    } catch {}
    const releasesDir = api.join(managedRoot, "releases");
    const releasesDirReal = api.join(managedRootReal, "releases");
    // A resolved target inside external `node_modules` (outside this managed root's `releases/`)
    // belongs to npm/nvm/pnpm/bun, never to a stale `managed-install.json`.
    if (realPosixLower.includes("/node_modules/") && !isWithin(resolvedReal, releasesDir) && !isWithin(resolvedReal, releasesDirReal)) {
      continue;
    }

    const rootParent = api.dirname(managedRoot);
    const rootParentReal = api.dirname(managedRootReal);
    const managedBinDir = rootParent && rootParent !== managedRoot ? api.join(rootParent, "bin") : "";
    const managedBinDirReal = rootParentReal && rootParentReal !== managedRootReal ? api.join(rootParentReal, "bin") : "";
    const inManagedRoot = (p) =>
      isWithin(p, managedRoot) ||
      isWithin(p, managedRootReal) ||
      Boolean(managedBinDir && isWithin(p, managedBinDir)) ||
      Boolean(managedBinDirReal && isWithin(p, managedBinDirReal));
    const inManagedTree = inManagedRoot(resolvedReal);

    let launcherExecsIntoManaged = false;
    if (!inManagedTree && !realPosixLower.includes("/node_modules/")) {
      const text = readBoundedUtf8(resolvedReal, MAX_WRAPPER_BYTES, fsImpl);
      if (text) {
        for (const line of text.split(/\r?\n/, 80)) {
          const execTarget = extractLinearExecTarget(line);
          if (!execTarget) continue;
          let resolvedExec;
          try {
            resolvedExec = fsImpl.realpathSync?.(execTarget);
          } catch {
            resolvedExec = undefined;
          }
          if (resolvedExec && inManagedRoot(resolvedExec)) {
            launcherExecsIntoManaged = true;
            break;
          }
        }
      }
    }

    if (!inManagedTree && !launcherExecsIntoManaged) continue;

    const currentVersionPath = api.join(managedRoot, "current-version");
    let currentVersion;
    const rawVer = readBoundedUtf8(currentVersionPath, MAX_CURRENT_VERSION_BYTES, fsImpl);
    if (rawVer) {
      const line = rawVer.trim().split(/\r?\n/)[0]?.trim();
      if (
        line &&
        !line.includes("/") &&
        !line.includes("\\") &&
        !line.includes("..") &&
        MANAGED_RELEASE_VERSION_RE.test(line)
      ) {
        currentVersion = line;
      }
    }

    let releaseDir;
    if (currentVersion) {
      const candidateReleaseDir = api.join(releasesDir, currentVersion);
      if (isWithin(candidateReleaseDir, releasesDir)) releaseDir = candidateReleaseDir;
    }

    const entrypointPath = typeof marker.entrypoint?.path === "string" ? marker.entrypoint.path.trim() : "";
    const wslWindowsInstall = !isWin && Boolean(entrypointPath) && /^(?:[A-Za-z]:\\|\\\\)/.test(entrypointPath);

    return {
      managedRoot,
      markerPath,
      marker,
      currentVersionPath,
      currentVersion,
      releaseDir,
      entrypointPath: entrypointPath || undefined,
      wslWindowsInstall,
    };
  }

  return undefined;
}

function extractNodeModulesRefFromToken(token) {
  const cleaned = token.replace(/^["'`(]+|["'`);,]+$/g, "");
  if (!cleaned) return undefined;
  const posix = toPosixPath(cleaned);
  const idx = posix.indexOf("node_modules/");
  if (idx === -1) return undefined;
  const rest = posix.slice(idx + "node_modules/".length);
  const parts = rest.split("/").filter(Boolean);
  if (!parts.length) return undefined;
  const pkgName = parts[0].startsWith("@") && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
  if (!SAFE_PKG_NAME_RE.test(pkgName) || pkgName.includes("..")) return undefined;
  const prefix = posix.slice(0, idx);
  return { prefix, pkgName };
}

function stripShellVarPrefix(prefix) {
  if (!prefix) return "";
  let p = prefix;
  if (p.startsWith("${")) {
    const close = p.indexOf("}");
    if (close > 2) p = p.slice(close + 1);
  } else if (p.startsWith("$")) {
    let i = 1;
    while (i < p.length && /[A-Za-z0-9_]/.test(p[i])) i++;
    p = p.slice(i);
  } else if (p.startsWith("%")) {
    const close = p.indexOf("%", 1);
    if (close > 1) p = p.slice(close + 1);
  }
  return p.replace(/^\/+/, "");
}

function extractLinearExecTarget(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("exec ") && !trimmed.startsWith("exec\t")) return undefined;
  const rest = trimmed.slice(4).trim();
  if (!rest) return undefined;
  if (rest[0] === '"') {
    const end = rest.indexOf('"', 1);
    if (end <= 1) return undefined;
    const candidate = rest.slice(1, end);
    return candidate.includes("$") ? undefined : candidate;
  }
  if (rest[0] === "'") {
    const end = rest.indexOf("'", 1);
    return end > 1 ? rest.slice(1, end) : undefined;
  }
  let end = 0;
  while (end < rest.length && !/[\s"'`;]/.test(rest[end])) end++;
  const candidate = rest.slice(0, end);
  return candidate.includes("$") ? undefined : candidate;
}

function inspectWrapperTargets(bin, realPath, stat) {
  const extra = [];
  if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > MAX_WRAPPER_BYTES) return extra;
  const text = readBoundedUtf8(realPath, MAX_WRAPPER_BYTES);
  if (!text) return extra;

  const baseDirs = [path.dirname(realPath)];
  if (path.dirname(bin) !== baseDirs[0]) baseDirs.push(path.dirname(bin));
  const lines = text.split(/\r?\n/, 80);

  // 1. pnpm global shims, Windows npm `.cmd`/`.ps1` wrappers, `.bin` wrappers, or custom Node wrappers
  // referencing `node_modules/<pkg>/...` without changing the outer wrapper on upgrade.
  const seenPkgs = new Set();
  for (const line of lines) {
    if (!line.includes("node_modules")) continue;
    for (const token of line.split(/[\s;|&]+/)) {
      if (seenPkgs.size >= 4) break;
      const ref = extractNodeModulesRefFromToken(token);
      if (!ref) continue;
      const candidates = [];
      if (ref.prefix.startsWith("/") || /^[A-Za-z]:\//.test(ref.prefix)) {
        candidates.push(path.join(ref.prefix, "node_modules", ref.pkgName, "package.json"));
      } else {
        const relPrefix = stripShellVarPrefix(ref.prefix);
        for (const dir of baseDirs) {
          if (relPrefix) candidates.push(path.join(dir, relPrefix, "node_modules", ref.pkgName, "package.json"));
          candidates.push(path.join(dir, "node_modules", ref.pkgName, "package.json"));
        }
      }
      for (const pkgPath of candidates) {
        try {
          if (!fs.existsSync(pkgPath)) continue;
          let realPkgPath = pkgPath;
          try {
            realPkgPath = fs.realpathSync(pkgPath);
          } catch {}
          if (seenPkgs.has(realPkgPath)) break;
          seenPkgs.add(realPkgPath);
          extra.push(`wrap-pkg:${realPkgPath}:${statStamp(realPkgPath)}`);
          break;
        } catch {}
      }
    }
    if (seenPkgs.size >= 4) break;
  }

  // 2. Python venv / `uv tool` / `pipx` entrypoints (`#!/.../venv/bin/python` or `Scripts/python.exe`).
  const firstLine = lines[0] || "";
  if (firstLine.startsWith("#!")) {
    const shebangTarget = firstLine.slice(2).trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, "");
    if (shebangTarget && path.isAbsolute(shebangTarget) && /python[^\\/]*$/i.test(path.basename(shebangTarget))) {
      const binDir = path.dirname(shebangTarget);
      const venvRoot = path.dirname(binDir);
      const pyvenvCfg = path.join(venvRoot, "pyvenv.cfg");
      if (fs.existsSync(pyvenvCfg)) {
        extra.push(`venv-cfg:${statStamp(pyvenvCfg)}`);
        extra.push(`venv-bin:${statStamp(binDir)}`);
        const uvReceipt = path.join(venvRoot, "uv-receipt.toml");
        if (fs.existsSync(uvReceipt)) extra.push(`uv-receipt:${statStamp(uvReceipt)}`);
        const pipxMeta = path.join(venvRoot, "pipx_metadata.json");
        if (fs.existsSync(pipxMeta)) extra.push(`pipx-meta:${statStamp(pipxMeta)}`);
        const libDir = path.join(venvRoot, "lib");
        try {
          if (fs.existsSync(libDir)) {
            for (const entry of fs.readdirSync(libDir)) {
              if (!entry.startsWith("python")) continue;
              const sitePkgs = path.join(libDir, entry, "site-packages");
              if (fs.existsSync(sitePkgs)) {
                extra.push(`venv-sp:${statStamp(sitePkgs)}`);
                break;
              }
            }
          }
        } catch {}
      }
    }
  }

  // 3. Simple POSIX `exec "/abs/path/to/binary" "$@"` launchers (linear line scan).
  for (const line of lines) {
    const execTarget = extractLinearExecTarget(line);
    if (execTarget && path.isAbsolute(execTarget) && execTarget !== realPath) {
      try {
        const targetReal = fs.realpathSync(execTarget);
        extra.push(`exec:${targetReal}:${statStamp(targetReal)}`);
      } catch {}
      break;
    }
  }

  return extra;
}

function isWithinDir(childPath, dirPath) {
  if (!childPath || !dirPath) return false;
  const rel = path.relative(path.resolve(dirPath), path.resolve(childPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Builds a lightweight, zero-subprocess fingerprint for `bin` that invalidates
 * whenever the launcher, its symlink target, Pi managed-install version pointer,
 * package metadata, or version-manager shim target changes.
 */
export function buildVersionFingerprint(bin, { platform = process.platform, env = process.env } = {}) {
  let stat;
  try {
    stat = fs.statSync(bin);
    if (!stat.isFile()) return undefined;
  } catch {
    return undefined;
  }

  let realPath = bin;
  try {
    realPath = fs.realpathSync(bin);
  } catch {
    realPath = bin;
  }

  const parts = [`l:${lstatStamp(bin)}`, `rp:${realPath}`, `s:${stat.size}:${Math.trunc(stat.mtimeMs)}`];
  let cacheable = true;

  // 1. Pi official managed install (`~/.pi/agent/install/managed-install.json` + `current-version`).
  const managed = detectPiManagedInstall({ binaryPath: bin, realPath, env, platform });
  if (managed) {
    parts.push(`pi-managed:${managed.managedRoot}`);
    parts.push(`pi-marker:${statStamp(managed.markerPath)}`);
    parts.push(`pi-cur:${managed.currentVersion || ""}:${statStamp(managed.currentVersionPath)}`);
    if (managed.releaseDir) {
      parts.push(`pi-rel:${statStamp(managed.releaseDir)}`);
      parts.push(`pi-rel-pkg:${statStamp(path.join(managed.releaseDir, "package.json"))}`);
      const relBin = path.join(managed.releaseDir, "node_modules", ".bin", platform === "win32" ? "pi.cmd" : "pi");
      parts.push(`pi-rel-bin:${statStamp(relBin)}`);
    }
    return { stat, realPath, fingerprint: parts.join("|"), cacheable };
  }

  const origLower = toPosixPath(bin).toLowerCase();
  const realLower = toPosixPath(realPath).toLowerCase();
  const binBase = path.basename(bin).replace(/\.(exe|cmd|bat|ps1)$/i, "");

  // 2. Volta shims (`~/.volta/bin/<cmd>` → `volta-shim`, whose binary never changes on upgrade).
  const voltaEnvHome = env?.VOLTA_HOME?.trim();
  const isVoltaShim =
    origLower.includes("/.volta/bin/") ||
    realLower.includes("/.volta/bin/") ||
    realLower.endsWith("/volta-shim") ||
    realLower.endsWith("/volta-shim.exe") ||
    Boolean(voltaEnvHome && (isWithinDir(bin, path.join(voltaEnvHome, "bin")) || isWithinDir(realPath, path.join(voltaEnvHome, "bin"))));
  if (isVoltaShim) {
    const voltaHome =
      voltaEnvHome ||
      (path.basename(path.dirname(realPath)).toLowerCase() === "bin" ? path.dirname(path.dirname(realPath)) : path.dirname(path.dirname(bin)));
    const binsDir = path.join(voltaHome, "tools", "user", "bins");
    const packagesDir = path.join(voltaHome, "tools", "user", "packages");
    const binMetaPath = path.join(binsDir, `${binBase}.json`);
    const platformMetaPath = path.join(voltaHome, "tools", "user", "platform.json");
    if (isWithinDir(binMetaPath, binsDir) && fs.existsSync(binMetaPath)) {
      parts.push(`volta-bin:${statStamp(binMetaPath)}`);
      parts.push(`volta-plat:${statStamp(platformMetaPath)}`);
      const metaRaw = readBoundedUtf8(binMetaPath, MAX_SHIM_META_BYTES);
      if (metaRaw) {
        try {
          const meta = JSON.parse(metaRaw);
          if (typeof meta?.package === "string" && SAFE_PKG_NAME_RE.test(meta.package) && !meta.package.includes("..")) {
            const pkgMetaPath = path.join(packagesDir, `${meta.package}.json`);
            if (isWithinDir(pkgMetaPath, packagesDir)) {
              parts.push(`volta-pkg:${statStamp(pkgMetaPath)}`);
            }
          }
        } catch {}
      }
    } else {
      cacheable = false;
    }
    return { stat, realPath, fingerprint: parts.join("|"), cacheable };
  }

  // 3. Opaque dynamic shims (`asdf`, `mise`, `pyenv`) resolve targets dynamically per config/cwd
  // without ever modifying the shim file itself — bypass persistent version caching.
  const asdfDir = env?.ASDF_DATA_DIR?.trim();
  const miseDir = env?.MISE_DATA_DIR?.trim();
  const pyenvDir = env?.PYENV_ROOT?.trim();
  const isOpaqueShim =
    origLower.includes("/.asdf/shims/") ||
    realLower.includes("/.asdf/shims/") ||
    origLower.includes("/.local/share/mise/shims/") ||
    realLower.includes("/.local/share/mise/shims/") ||
    origLower.includes("/.mise/shims/") ||
    realLower.includes("/.mise/shims/") ||
    origLower.includes("/.pyenv/shims/") ||
    realLower.includes("/.pyenv/shims/") ||
    Boolean(asdfDir && isWithinDir(bin, path.join(asdfDir, "shims"))) ||
    Boolean(miseDir && isWithinDir(bin, path.join(miseDir, "shims"))) ||
    Boolean(pyenvDir && isWithinDir(bin, path.join(pyenvDir, "shims")));
  if (isOpaqueShim) {
    return { stat, realPath, fingerprint: parts.join("|"), cacheable: false };
  }

  // 4. Scoop shims (Windows-only `scoop/shims/<cmd>.exe` + sibling `<cmd>.shim` pointing at `apps/<name>/current/...`).
  if (platform === "win32") {
    const shimMetaPath = `${bin.replace(/\.(exe|cmd|bat|ps1)$/i, "")}.shim`;
    const shimText = readBoundedUtf8(shimMetaPath, MAX_SHIM_META_BYTES);
    if (shimText) {
      parts.push(`scoop-shim:${statStamp(shimMetaPath)}`);
      for (const line of shimText.split(/\r?\n/, 16)) {
        const m = /^\s*path\s*=\s*"?([^"\r\n]+)"?/i.exec(line);
        if (m?.[1]) {
          const target = m[1].trim();
          let targetReal = target;
          try {
            targetReal = fs.realpathSync(target);
          } catch {}
          parts.push(`scoop-target:${targetReal}:${statStamp(targetReal)}`);
          break;
        }
      }
    }
  }

  // 5. `node_modules/.bin` shims (e.g. wrapper scripts rather than symlinks) and `node_modules` entrypoints.
  if (realLower.includes("/node_modules/.bin/")) {
    const wrapped = inspectWrapperTargets(bin, realPath, stat);
    for (const item of wrapped) parts.push(item);
    if (wrapped.length === 0) {
      const pkgPath = findNearestPackageJson(realPath);
      if (pkgPath) {
        let realPkg = pkgPath;
        try {
          realPkg = fs.realpathSync(pkgPath);
        } catch {}
        parts.push(`pkg:${realPkg}:${statStamp(realPkg)}`);
      }
    }
    return { stat, realPath, fingerprint: parts.join("|"), cacheable };
  }

  if (realLower.includes("/node_modules/")) {
    const pkgPath = findNearestPackageJson(realPath);
    if (pkgPath) {
      let realPkg = pkgPath;
      try {
        realPkg = fs.realpathSync(pkgPath);
      } catch {}
      parts.push(`pkg:${realPkg}:${statStamp(realPkg)}`);
    }
    return { stat, realPath, fingerprint: parts.join("|"), cacheable, packageJson: pkgPath };
  }

  // 6. Small text wrapper scripts (pnpm global shims, Windows npm `.cmd`, uv tool / pipx venvs, `exec` wrappers).
  for (const item of inspectWrapperTargets(bin, realPath, stat)) {
    parts.push(item);
  }

  return { stat, realPath, fingerprint: parts.join("|"), cacheable };
}

async function loadProbeCache(target = probeCachePath()) {
  try {
    const parsed = JSON.parse(await fsp.readFile(target, "utf8"));
    if (parsed?.version === PROBE_CACHE_VERSION && parsed.bins && typeof parsed.bins === "object") return parsed.bins;
  } catch {}
  return {};
}

let probeCacheSaveSeq = 0;

async function saveProbeCache(bins, target = probeCachePath()) {
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}.${++probeCacheSaveSeq}`;
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.writeFile(tmp, JSON.stringify({ version: PROBE_CACHE_VERSION, bins }), { mode: 0o600 });
    await fsp.rename(tmp, target);
    return true;
  } catch {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    return false;
  }
}

let loadedProbeCachePath = probeCachePath();
let probeCache = await loadProbeCache(loadedProbeCachePath);
let probeCacheLoadPromise = undefined;
let probeCacheLoadingPath = undefined;
let probeCacheGen = 0;
let probeCacheFlushedGen = 0;
const flushQueues = new Map();

async function ensureProbeCacheLoaded() {
  const target = probeCachePath();
  if (target === loadedProbeCachePath && !probeCacheLoadPromise) return;
  if (probeCacheLoadPromise && probeCacheLoadingPath === target) {
    await probeCacheLoadPromise;
    return;
  }
  const loadTarget = target;
  const run = loadProbeCache(loadTarget).then((loaded) => {
    if (probeCacheLoadingPath === loadTarget) {
      loadedProbeCachePath = loadTarget;
      probeCache = loaded;
      probeCacheGen = 0;
      probeCacheFlushedGen = 0;
    }
  });
  probeCacheLoadingPath = loadTarget;
  const tracked = run.finally(() => {
    if (probeCacheLoadPromise === tracked) {
      probeCacheLoadPromise = undefined;
      probeCacheLoadingPath = undefined;
    }
  });
  probeCacheLoadPromise = tracked;
  await tracked;
}

/** Persists pending version-cache mutations to `<pipi-state-dir>/pipi-probe-cache.json` serially. */
export async function flushVersionCache() {
  await ensureProbeCacheLoaded();
  if (probeCacheGen <= probeCacheFlushedGen) return;
  const target = loadedProbeCachePath;
  const prev = flushQueues.get(target) || Promise.resolve();
  const next = prev.then(async () => {
    if (target !== loadedProbeCachePath) return;
    if (probeCacheGen <= probeCacheFlushedGen) return;
    const snapGen = probeCacheGen;
    const snapshot = { ...probeCache };
    const ok = await saveProbeCache(snapshot, target);
    if (ok && target === loadedProbeCachePath && snapGen > probeCacheFlushedGen) {
      probeCacheFlushedGen = snapGen;
    }
  });
  const tracked = next.finally(() => {
    if (flushQueues.get(target) === tracked) flushQueues.delete(target);
  });
  flushQueues.set(target, tracked);
  await tracked;
}

/** Drops cached `--version` output for one binary (or all binaries) so the next probe re-executes `--version`. */
export function invalidateVersionCache(bin) {
  if (typeof bin === "string" && bin) {
    if (bin in probeCache) {
      delete probeCache[bin];
      probeCacheGen += 1;
    }
    return;
  }
  for (const key of Object.keys(probeCache)) {
    delete probeCache[key];
    probeCacheGen += 1;
  }
}

/** `bin`'s version line — cached while its full launcher/target/version-pointer fingerprint stands. */
export async function versionFor(bin, { bypassCache = false } = {}) {
  await ensureProbeCacheLoaded();
  const fp = buildVersionFingerprint(bin);
  if (!fp) return undefined;
  if (!bypassCache && fp.cacheable) {
    const hit = probeCache[bin];
    if (hit && hit.fingerprint === fp.fingerprint && typeof hit.version === "string" && hit.version.length > 0) {
      return hit.version;
    }
  }
  const key = !bypassCache && fp.cacheable ? JSON.stringify([loadedProbeCachePath, bin, fp.fingerprint]) : undefined;
  if (key && activeProbes.has(key)) return activeProbes.get(key).result;
  const version = packageVersion(fp) ?? await readVersion(bin, { key });
  if (fp.cacheable) {
    // Only persist valid, non-empty probe results — never cache failures, timeouts, or empty output.
    if (typeof version === "string" && version.length > 0) {
      probeCache[bin] = {
        size: fp.stat.size,
        mtimeMs: fp.stat.mtimeMs,
        realPath: fp.realPath,
        fingerprint: fp.fingerprint,
        version,
      };
      probeCacheGen += 1;
    }
  } else if (bin in probeCache) {
    delete probeCache[bin];
    probeCacheGen += 1;
  }
  return version;
}

function checkPiAuth() {
  const auth = readAuthStore();
  if (Object.keys(auth).some((k) => !k.startsWith("agent:"))) return "Signed in (~/.pi/agent/auth.json)";
  if (fs.existsSync(agentDirPath())) return "CLI ready";
  return "Installed (run `pi` to configure)";
}

function checkClaudeAuth() {
  const key = resolveAgentApiKey("claude", "ANTHROPIC_API_KEY");
  if (key || process.env.CLAUDE_CODE_OAUTH_TOKEN) return key?.source === "auth" ? "API key saved" : "API key in env";
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const jsonFile = path.join(os.homedir(), ".claude.json");
  if (fs.existsSync(dir) || fs.existsSync(jsonFile)) return "Signed in";
  return "Installed (run `claude` to sign in)";
}

function checkCodexAuth() {
  if (process.env.CODEX_API_KEY?.trim()) return "CODEX_API_KEY in env";
  if (process.env.OPENAI_API_KEY?.trim()) return "OPENAI_API_KEY in env";
  const key = resolveAgentApiKey("codex", "OPENAI_API_KEY");
  if (key) return "API key saved";
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  if (fs.existsSync(path.join(codexHome, "auth.json"))) return "Signed in (~/.codex/auth.json)";
  if (fs.existsSync(path.join(codexHome, "config.toml"))) return "Configured (~/.codex/config.toml)";
  if (fs.existsSync(codexHome)) return "CLI ready";
  return "Installed (run `codex login` to sign in)";
}

function checkDevinAuth() {
  const key = resolveAgentApiKey("devin", "DEVIN_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "DEVIN_API_KEY in env";
  if (fs.existsSync(path.join(os.homedir(), ".devin")) || fs.existsSync(path.join(os.homedir(), ".config", "devin"))) return "Signed in";
  return "ACP ready";
}

function checkQoderAuth() {
  const key = resolveAgentApiKey("qoder", "QODER_PERSONAL_ACCESS_TOKEN");
  if (key) return key.source === "auth" ? "Personal access token saved" : "QODER_PERSONAL_ACCESS_TOKEN in env";
  const dir = process.env.QODER_CONFIG_DIR || path.join(os.homedir(), ".qoder");
  const authDir = path.join(dir, ".auth");
  try {
    if (fs.existsSync(authDir) && fs.readdirSync(authDir).some((name) => !name.startsWith(".credential-transaction") && name !== "machine_id")) return "Signed in";
  } catch {}
  if (fs.existsSync(dir)) return "CLI ready (run `qodercli login` to sign in)";
  return "Installed (run `qodercli login` to sign in)";
}

function checkAntigravityAuth() {
  const key = resolveAgentApiKey("antigravity", "GEMINI_API_KEY") || resolveAgentApiKey("antigravity", "GOOGLE_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "API key in env";
  const dir = process.env.ANTIGRAVITY_CLI_HOME || path.join(os.homedir(), ".gemini", "antigravity-cli");
  const authMarkers = ["oauth_creds.json", "google_accounts.json", "credentials.json", "auth.json", "token.json", "state.json", "brain"];
  if (authMarkers.some((name) => fs.existsSync(path.join(dir, name)))) return "Signed in";
  const sharedGeminiAuth = path.join(os.homedir(), ".gemini", "oauth_creds.json");
  if (fs.existsSync(sharedGeminiAuth)) return "Signed in";
  return "Installed (run `agy acp --login` to sign in)";
}

function checkKimiAuth() {
  const codeHome = process.env.KIMI_CODE_HOME || path.join(os.homedir(), ".kimi-code");
  if (fs.existsSync(path.join(codeHome, "credentials")) || fs.existsSync(path.join(codeHome, "config.toml"))) return "Signed in";
  const key = resolveAgentApiKey("kimi", "MOONSHOT_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "MOONSHOT_API_KEY in env";
  if (fs.existsSync(path.join(os.homedir(), ".kimi"))) return "Signed in (legacy ~/.kimi)";
  return "CLI ready";
}

function checkMiniMaxAuth() {
  const key = resolveAgentApiKey("minimax", "MINIMAX_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "MINIMAX_API_KEY in env";
  const home = os.homedir();
  const override = process.env.MINIMAX_DATA_DIR?.trim() || process.env.MAVIS_DATA_DIR?.trim();
  const candidates = override
    ? [override]
    : [
        path.join(home, ".minimax"),
        path.join(home, ".minimax-code"),
        path.join(home, ".mcode"),
        path.join(home, ".config", "minimax"),
        path.join(home, ".config", "mcode"),
      ];
  const existing = [...new Set(candidates)].filter((dir) => fs.existsSync(dir));
  const authFiles = ["auth.json", "auth.lastgood.json"];
  const legacyAuthFiles = [...authFiles, "credentials", "credentials.json", "token.json", "oauth.json"];
  const signedIn = existing.some(
    (dir) =>
      legacyAuthFiles.some((name) => fs.existsSync(path.join(dir, name))) ||
      authFiles.some((name) => fs.existsSync(path.join(dir, "auth", name))),
  );
  if (signedIn) return "Signed in";
  if (existing.length) return "CLI ready";
  return "Installed (run `mcode login` to sign in)";
}

function checkClineAuth() {
  const key = resolveAgentApiKey("cline", "CLINE_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "CLINE_API_KEY in env";
  const dir = process.env.CLINE_DIR?.trim() || path.join(os.homedir(), ".cline");
  const dataDir = process.env.CLINE_DATA_DIR?.trim() || path.join(dir, "data");
  if (
    fs.existsSync(path.join(dataDir, "secrets.json")) ||
    fs.existsSync(path.join(dataDir, "globalState.json")) ||
    fs.existsSync(path.join(dataDir, "settings"))
  ) {
    return "Signed in";
  }
  if (fs.existsSync(dir) || fs.existsSync(dataDir)) return "CLI ready";
  return "Installed (run `cline auth` to sign in)";
}

function checkMuseAuth() {
  const key = resolveAgentApiKey("muse", "META_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "META_API_KEY in env";
  const home = os.homedir();
  if (fs.existsSync(path.join(home, ".muse")) || fs.existsSync(path.join(home, ".config", "muse"))) return "Signed in";
  return "CLI ready";
}

function checkOmpAuth() {
  const dir = process.env.PI_CONFIG_DIR?.trim() || path.join(os.homedir(), ".omp");
  const agentDir = path.join(dir, "agent");
  if (fs.existsSync(path.join(agentDir, "auth.json")) || fs.existsSync(path.join(agentDir, "config.yml"))) return "Signed in";
  if (fs.existsSync(dir)) return "CLI ready";
  return "Installed (run `omp` to configure)";
}

function checkVibeAuth() {
  const key = resolveAgentApiKey("vibe", "MISTRAL_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "MISTRAL_API_KEY in env";
  const vibeHome = process.env.VIBE_HOME?.trim() || path.join(os.homedir(), ".vibe");
  if (fs.existsSync(path.join(vibeHome, ".env")) || fs.existsSync(path.join(vibeHome, "config.toml"))) return "Signed in";
  if (fs.existsSync(vibeHome)) return "CLI ready";
  return "ACP ready";
}

function checkAuggieAuth() {
  const key = resolveAgentApiKey("auggie", "AUGMENT_SESSION_AUTH") || resolveAgentApiKey("auggie", "AUGMENT_API_TOKEN");
  if (key) return key.source === "auth" ? "API key saved" : `${key.envVar || "AUGMENT_SESSION_AUTH"} in env`;
  const dir = path.join(os.homedir(), ".augment");
  if (fs.existsSync(path.join(dir, "session.json"))) return "Signed in";
  if (fs.existsSync(dir)) return "CLI ready";
  return "Installed (run `auggie login` to sign in)";
}

function checkJunieAuth() {
  const key = resolveAgentApiKey("junie", "JUNIE_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "JUNIE_API_KEY in env";
  const dir = process.env.JUNIE_HOME?.trim() || path.join(os.homedir(), ".junie");
  if (fs.existsSync(path.join(dir, "config.json")) || fs.existsSync(dir)) return "Signed in";
  return "CLI ready";
}

function checkKiloAuth() {
  const key = resolveAgentApiKey("kilo", "KILO_API_KEY") || resolveAgentApiKey("kilo", "KILOCODE_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : `${key.envVar || "KILO_API_KEY"} in env`;
  const home = os.homedir();
  const dataAuth = path.join(home, ".local", "share", "kilo", "auth.json");
  const configDir = path.join(home, ".config", "kilo");
  const legacyDir = path.join(home, ".kilocode");
  if (fs.existsSync(dataAuth) || fs.existsSync(path.join(configDir, "kilo.jsonc")) || fs.existsSync(legacyDir)) return "Signed in";
  if (fs.existsSync(configDir)) return "CLI ready";
  return "CLI ready";
}

function checkGenericAuth(id, envVar, configDir) {
  return () => {
    const key = envVar ? resolveAgentApiKey(id, envVar) : undefined;
    if (key) return key.source === "auth" ? "API key saved" : `${envVar} in env`;
    if (configDir && fs.existsSync(configDir)) return "Signed in";
    return "CLI ready";
  };
}

/** The install snippet this machine's native shell can run. */
function platformInstallCommand(spec) {
  return process.platform === "win32" ? spec.installCommandWindows || spec.installCommand : spec.installCommand;
}

export const SPECS = [
  {
    id: "pi",
    name: "Pi",
    driver: "pi",
    protocol: "rpc",
    binary: "pi",
    description: "Pi coding agent driven over its native JSONL RPC, sharing your Pi providers, sessions, and extensions.",
    models: [],
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    installCommand: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
    docsUrl: "https://pi.dev",
    category: "featured",
    authFn: checkPiAuth,
  },
  {
    id: "claude",
    name: "Claude Code",
    driver: "claude",
    protocol: "cli",
    binary: "claude",
    description: "Anthropic's Claude Code CLI agent (uses your Claude subscription or ANTHROPIC_API_KEY).",
    models: defaultModelEntry("claude-code", "Claude Code"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    envVar: "ANTHROPIC_API_KEY",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    docsUrl: "https://code.claude.com/docs/en/setup",
    category: "featured",
    authFn: checkClaudeAuth,
  },
  {
    id: "codex",
    name: "Codex",
    driver: "codex",
    protocol: "cli",
    binary: "codex",
    description: "OpenAI's Codex coding agent driven natively via `codex app-server` (uses ChatGPT sign-in or CODEX_API_KEY / OPENAI_API_KEY).",
    models: defaultModelEntry("codex", "Codex"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    envVar: "OPENAI_API_KEY",
    fallbackEnvVars: ["CODEX_API_KEY"],
    installCommand: "npm install -g @openai/codex",
    docsUrl: "https://developers.openai.com/codex/cli",
    category: "featured",
    authFn: checkCodexAuth,
  },
  {
    id: "devin",
    name: "Devin",
    driver: "acp",
    protocol: "acp",
    binary: "devin",
    description: "Cognition's Devin coding engineer driven natively over ACP (`devin acp`).",
    models: defaultModelEntry("devin", "Devin"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "DEVIN_API_KEY",
    installCommand: "curl -fsSL https://cli.devin.ai/install.sh | sh",
    installCommandWindows: "irm https://static.devin.ai/cli/setup.ps1 | iex",
    docsUrl: "https://docs.devin.ai/cli",
    category: "featured",
    authFn: checkDevinAuth,
  },
  {
    id: "cursor",
    name: "Cursor",
    driver: "cursor",
    protocol: "cli",
    binary: "cursor-agent",
    description: "Cursor CLI coding agent (`cursor-agent`) driven over stream-json.",
    models: defaultModelEntry("cursor", "Cursor"),
    supportedRuntimeModes: ["approval-required", "full-access"],
    envVar: "CURSOR_API_KEY",
    installCommand: "curl https://cursor.com/install -fsS | bash",
    installCommandWindows: "irm 'https://cursor.com/install?win32=true' | iex",
    docsUrl: "https://cursor.com/docs/cli/acp",
    category: "featured",
    authFn: checkGenericAuth("cursor", "CURSOR_API_KEY", path.join(os.homedir(), ".cursor")),
  },
  {
    id: "opencode",
    name: "OpenCode",
    driver: "opencode",
    protocol: "cli",
    binary: "opencode",
    description: "OpenCode terminal coding agent driven over JSON event stream.",
    models: defaultModelEntry("opencode", "OpenCode"),
    supportedRuntimeModes: ["auto-accept-edits", "full-access"],
    envVar: "OPENCODE_API_KEY",
    installCommand: "npm install -g opencode-ai",
    docsUrl: "https://opencode.ai/docs",
    category: "featured",
    authFn: checkGenericAuth("opencode", "OPENCODE_API_KEY", path.join(os.homedir(), ".local", "share", "opencode")),
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    driver: "acp",
    protocol: "acp",
    binary: "gemini",
    description: "Google's Gemini CLI coding agent connected over native ACP stdio.",
    models: defaultModelEntry("gemini", "Gemini CLI"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "GEMINI_API_KEY",
    installCommand: "npm install -g @google/gemini-cli",
    docsUrl: "https://github.com/google-gemini/gemini-cli",
    category: "featured",
    authFn: checkGenericAuth("gemini", "GEMINI_API_KEY", path.join(os.homedir(), ".gemini")),
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    driver: "acp",
    protocol: "acp",
    binary: "copilot",
    description: "GitHub Copilot CLI agent (`copilot --acp`) using your Copilot subscription.",
    models: defaultModelEntry("copilot", "GitHub Copilot"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "COPILOT_GITHUB_TOKEN",
    installCommand: "npm install -g @github/copilot",
    docsUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli",
    category: "featured",
    authFn: checkGenericAuth("copilot", "COPILOT_GITHUB_TOKEN", path.join(os.homedir(), ".copilot")),
  },
  {
    id: "grok",
    name: "Grok",
    driver: "acp",
    protocol: "acp",
    binary: "grok",
    description: "xAI's Grok coding agent CLI driven over stdio agent protocol.",
    models: defaultModelEntry("grok", "Grok"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "XAI_API_KEY",
    installCommand: "npm install -g @xai-org/grok",
    docsUrl: "https://docs.x.ai",
    category: "acp",
    authFn: checkGenericAuth("grok", "XAI_API_KEY", path.join(os.homedir(), ".grok")),
  },
  {
    id: "goose",
    name: "Goose",
    driver: "acp",
    protocol: "acp",
    binary: "goose",
    description: "Block's open-source Goose engineering agent (`goose acp`).",
    models: defaultModelEntry("goose", "Goose"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    installCommand: "brew install block-goose-cli",
    installCommandWindows: "Invoke-WebRequest -Uri \"https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1\" -OutFile \"download_cli.ps1\"; .\\download_cli.ps1",
    docsUrl: "https://block.github.io/goose/docs/quickstart",
    category: "acp",
    authFn: checkGenericAuth("goose", undefined, path.join(os.homedir(), ".config", "goose")),
  },
  {
    id: "kimi",
    name: "Kimi Code",
    driver: "acp",
    protocol: "acp",
    binary: "kimi",
    description: "Moonshot AI's Kimi Code CLI coding agent (`kimi acp`).",
    models: defaultModelEntry("kimi", "Kimi Code"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    envVar: "MOONSHOT_API_KEY",
    installCommand: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
    installCommandWindows: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
    docsUrl: "https://github.com/MoonshotAI/kimi-code",
    category: "acp",
    authFn: checkKimiAuth,
  },
  {
    id: "qwen",
    name: "Qwen Code",
    driver: "acp",
    protocol: "acp",
    binary: "qwen",
    description: "Alibaba Qwen Code CLI coding agent (`qwen --acp`).",
    models: defaultModelEntry("qwen", "Qwen Code"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "DASHSCOPE_API_KEY",
    installCommand: "npm install -g @qwen-code/qwen-code",
    docsUrl: "https://github.com/QwenLM/qwen-code",
    category: "acp",
    authFn: checkGenericAuth("qwen", "DASHSCOPE_API_KEY", path.join(os.homedir(), ".qwen")),
  },
  {
    id: "minimax",
    name: "MiniMax Code",
    driver: "acp",
    protocol: "acp",
    binary: "mcode",
    fallbackBinaries: ["minimax-code"],
    description: "MiniMax Code CLI coding agent (`mcode acp`).",
    models: defaultModelEntry("minimax", "MiniMax Code"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    envVar: "MINIMAX_API_KEY",
    installCommand: "npm install -g @minimax-ai/code",
    docsUrl: "https://code.minimax.io/docs/cli/quick-start",
    category: "acp",
    authFn: checkMiniMaxAuth,
  },
  {
    id: "qoder",
    name: "Qoder CLI",
    driver: "acp",
    protocol: "acp",
    binary: "qodercli",
    fallbackBinaries: ["qoder"],
    description: "Qoder CLI coding agent (`qodercli --acp`, or `qoder --acp`).",
    models: defaultModelEntry("qoder", "Qoder CLI"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    envVar: "QODER_PERSONAL_ACCESS_TOKEN",
    installCommand: "curl -fsSL https://qoder.com/install | bash",
    installCommandWindows: "irm https://qoder.com/install.ps1 | iex",
    docsUrl: "https://docs.qoder.com/cli/acp",
    category: "acp",
    authFn: checkQoderAuth,
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    driver: "acp",
    protocol: "acp",
    binary: "dsh",
    description: "DeepSeek Harness CLI coding agent (`dsh --profile acp`).",
    models: defaultModelEntry("dsh", "DeepSeek Harness"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    envVar: "DEEPSEEK_API_KEY",
    installCommand: "npm install -g @deepseek-ai/dsh",
    docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
    category: "acp",
    authFn: checkGenericAuth("dsh", "DEEPSEEK_API_KEY", path.join(os.homedir(), ".dsh")),
  },
  {
    id: "antigravity",
    name: "Antigravity",
    driver: "acp",
    protocol: "acp",
    binary: "agy",
    fallbackBinaries: ["agy_acp_server"],
    description: "Google Antigravity agent harness (`agy acp --process-per-session` / `agy_acp_server`).",
    models: defaultModelEntry("antigravity", "Antigravity"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    docsUrl: "https://antigravity.google/docs",
    category: "acp",
    authFn: checkAntigravityAuth,
  },
  {
    id: "hermes",
    name: "Hermes",
    driver: "acp",
    protocol: "acp",
    binary: "hermes",
    description: "Nous Research's Hermes autonomous coding agent (`hermes acp`).",
    models: defaultModelEntry("hermes", "Hermes"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    docsUrl: "https://hermes-agent.nousresearch.com/docs/user-guide/features/acp",
    category: "acp",
    authFn: checkGenericAuth("hermes", undefined, path.join(os.homedir(), ".hermes")),
  },
  {
    id: "kiro",
    name: "Kiro",
    driver: "acp",
    protocol: "acp",
    binary: "kiro-cli",
    fallbackBinaries: ["kiro"],
    description: "AWS Kiro spec-driven coding agent (`kiro-cli acp`).",
    models: defaultModelEntry("kiro", "Kiro"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    docsUrl: "https://kiro.dev/cli",
    category: "acp",
    authFn: checkGenericAuth("kiro", undefined, path.join(os.homedir(), ".kiro")),
  },
  {
    id: "droid",
    name: "Factory Droid",
    driver: "acp",
    protocol: "acp",
    binary: "droid",
    description: "Factory's Droid software engineering agent (`droid acp`).",
    models: defaultModelEntry("droid", "Factory Droid"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "FACTORY_API_KEY",
    installCommand: "curl -fsSL https://app.factory.ai/cli | sh",
    installCommandWindows: "irm https://app.factory.ai/cli/windows | iex",
    docsUrl: "https://docs.factory.ai/cli",
    category: "acp",
    authFn: checkGenericAuth("droid", "FACTORY_API_KEY", path.join(os.homedir(), ".factory")),
  },
  {
    id: "amp",
    name: "Amp",
    driver: "acp",
    protocol: "acp",
    binary: "amp-acp",
    description: "Sourcegraph's Amp frontier coding agent (`amp-acp` adapter).",
    models: defaultModelEntry("amp", "Amp"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    skipVersion: true,
    envVar: "AMP_API_KEY",
    installCommand: "npm install -g amp-acp",
    docsUrl: "https://github.com/tao12345666333/amp-acp",
    category: "acp",
    authFn: checkGenericAuth("amp", "AMP_API_KEY", path.join(os.homedir(), ".config", "amp")),
  },
  {
    id: "cline",
    name: "Cline",
    driver: "acp",
    protocol: "acp",
    binary: "cline",
    description: "Cline autonomous coding agent CLI driven natively over ACP (`cline --acp`).",
    models: defaultModelEntry("cline", "Cline"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    envVar: "CLINE_API_KEY",
    installCommand: "npm install -g cline",
    docsUrl: "https://cline.bot/cli",
    category: "acp",
    authFn: checkClineAuth,
  },
  {
    id: "muse",
    name: "Muse Code",
    driver: "acp",
    protocol: "acp",
    binary: "muse",
    fallbackBinaries: ["muse-acp"],
    description: "Meta's Muse Code terminal coding agent driven over ACP (`muse acp`).",
    models: defaultModelEntry("muse", "Muse Code"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "META_API_KEY",
    installCommand: "curl -fsSL https://dev.meta.ai/install.sh | bash",
    installCommandWindows: "irm https://dev.meta.ai/install.ps1 | iex",
    docsUrl: "https://dev.meta.ai/docs/muse-code",
    category: "acp",
    authFn: checkMuseAuth,
  },
  {
    id: "fx",
    name: "fx",
    driver: "acp",
    protocol: "acp",
    binary: "fx",
    description: "Vercel Labs' minimal native coding agent CLI driven over ACP (`fx acp`).",
    models: defaultModelEntry("fx", "fx"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "AI_GATEWAY_API_KEY",
    installCommand: "curl -fsSL https://fx.sh/setup.sh | bash",
    docsUrl: "https://github.com/vercel-labs/fx",
    category: "acp",
    authFn: checkGenericAuth("fx", "AI_GATEWAY_API_KEY", path.join(os.homedir(), ".fx")),
  },
  {
    id: "omp",
    name: "Oh My Pi",
    driver: "acp",
    protocol: "acp",
    binary: "omp",
    description: "Oh My Pi terminal coding agent driven natively over ACP (`omp acp`).",
    models: defaultModelEntry("omp", "Oh My Pi"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    installCommand: "curl -fsSL https://omp.sh/install | sh",
    installCommandWindows: "irm https://omp.sh/install.ps1 | iex",
    docsUrl: "https://github.com/can1357/oh-my-pi",
    category: "acp",
    authFn: checkOmpAuth,
  },
  {
    id: "vibe",
    name: "Mistral Vibe",
    driver: "acp",
    protocol: "acp",
    binary: "vibe-acp",
    description: "Mistral's open-source Vibe coding assistant over its native ACP server (`vibe-acp`).",
    skipVersion: true,
    models: defaultModelEntry("vibe", "Mistral Vibe"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "MISTRAL_API_KEY",
    installCommand: "curl -LsSf https://mistral.ai/vibe/install.sh | bash",
    installCommandWindows: "uv tool install mistral-vibe",
    docsUrl: "https://github.com/mistralai/mistral-vibe",
    category: "acp",
    authFn: checkVibeAuth,
  },
  {
    id: "auggie",
    name: "Auggie",
    driver: "acp",
    protocol: "acp",
    binary: "auggie",
    description: "Augment Code's Auggie CLI coding agent driven natively over ACP (`auggie --acp`).",
    models: defaultModelEntry("auggie", "Auggie"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "AUGMENT_SESSION_AUTH",
    installCommand: "npm install -g @augmentcode/auggie",
    docsUrl: "https://docs.augmentcode.com/cli/overview",
    category: "acp",
    authFn: checkAuggieAuth,
  },
  {
    id: "junie",
    name: "JetBrains Junie",
    driver: "acp",
    protocol: "acp",
    binary: "junie",
    description: "JetBrains Junie AI coding agent CLI driven natively over ACP (`junie --acp=true`).",
    models: defaultModelEntry("junie", "JetBrains Junie"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "JUNIE_API_KEY",
    installCommand: "curl -fsSL https://junie.jetbrains.com/install.sh | bash",
    installCommandWindows: "irm https://junie.jetbrains.com/install.ps1 | iex",
    docsUrl: "https://junie.jetbrains.com",
    category: "acp",
    authFn: checkJunieAuth,
  },
  {
    id: "kilo",
    name: "Kilo Code",
    driver: "acp",
    protocol: "acp",
    binary: "kilo",
    fallbackBinaries: ["kilocode"],
    description: "Kilo Code open-source coding agent CLI driven natively over ACP (`kilo acp`).",
    models: defaultModelEntry("kilo", "Kilo Code"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "KILO_API_KEY",
    installCommand: "npm install -g @kilocode/cli",
    docsUrl: "https://kilo.ai/docs/cli",
    category: "acp",
    authFn: checkKiloAuth,
  },
  {
    id: "openhands",
    name: "OpenHands",
    driver: "acp",
    protocol: "acp",
    binary: "openhands",
    description: "OpenHands open-source coding agent CLI driven natively over ACP (`openhands acp`).",
    models: defaultModelEntry("openhands", "OpenHands"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    envVar: "LLM_API_KEY",
    installCommand: "uv tool install openhands --python 3.12",
    docsUrl: "https://docs.openhands.dev/openhands/usage/cli/acp",
    category: "acp",
    authFn: checkGenericAuth("openhands", "LLM_API_KEY", path.join(os.homedir(), ".openhands")),
  },
];

async function probeBuiltin(spec, overrides = {}, { bypassCache = false } = {}) {
  const enabled = overrides[spec.id]?.enabled !== false;
  const envVars = [spec.envVar, ...(spec.fallbackEnvVars || [])].filter(Boolean);
  const hasApiKey = envVars.some((name) => !!resolveAgentApiKey(spec.id, name));
  const customWanted = overrides[spec.id]?.binaryPath;
  let resolved = customWanted ? resolveBinary(customWanted) : resolveBinary(spec.binary);
  if (!resolved && !customWanted && Array.isArray(spec.fallbackBinaries)) {
    for (const alt of spec.fallbackBinaries) {
      resolved = resolveBinary(alt);
      if (resolved) break;
    }
  }

  if (!resolved) {
    const wanted = customWanted || spec.binary;
    return {
      id: spec.id,
      name: spec.name,
      driver: spec.driver,
      protocol: spec.protocol,
      description: spec.description,
      available: false,
      enabled,
      binaryPath: undefined,
      statusText: hasApiKey ? `API key saved · install ${wanted}` : `Not installed (${wanted} not found on PATH)`,
      models: spec.models,
      supportedRuntimeModes: spec.supportedRuntimeModes,
      supportsWorktree: true,
      supportsResume: !!spec.supportsResume,
      envVar: spec.envVar,
      hasApiKey,
      installCommand: platformInstallCommand(spec),
      docsUrl: spec.docsUrl,
      category: spec.category,
    };
  }

  const binBase = path.basename(resolved).replace(/\.(exe|cmd|bat|ps1)$/i, "");
  const version =
    spec.skipVersion || binBase === "agy_acp_server" || binBase === "muse-acp"
      ? undefined
      : await versionFor(resolved, { bypassCache });
  const authNote = spec.authFn ? spec.authFn() : "CLI ready";
  return {
    id: spec.id,
    name: spec.name,
    driver: spec.driver,
    protocol: spec.protocol,
    description: spec.description,
    available: true,
    enabled,
    binaryPath: resolved,
    version,
    statusText: version ? `${authNote} · ${version}` : authNote,
    models: spec.models,
    supportedRuntimeModes: spec.supportedRuntimeModes,
    supportsWorktree: true,
    supportsResume: !!spec.supportsResume,
    envVar: spec.envVar,
    hasApiKey,
    installCommand: platformInstallCommand(spec),
    docsUrl: spec.docsUrl,
    category: spec.category,
  };
}

export async function probeAgents(input = {}) {
  const overrides = input.overrides || {};
  const customAgents = Array.isArray(input.customAgents) ? input.customAgents : [];
  const bypassCache = input.force === true || input.bypassCache === true;
  const onlyEnabledBuiltins = input.onlyEnabledBuiltins === true;
  const targetSpecs = onlyEnabledBuiltins
    ? SPECS.filter((spec) => overrides[spec.id]?.enabled !== false)
    : SPECS;
  const targetCustom = onlyEnabledBuiltins ? [] : customAgents;
  const results = await Promise.all([
    ...targetSpecs.map((spec) => probeBuiltin(spec, overrides, { bypassCache: bypassCache && overrides[spec.id]?.enabled !== false })),
    ...targetCustom.map(async (custom) => {
      const enabled = overrides[custom.id]?.enabled !== false;
      const dist = custom.distribution || "binary";
      const launcher = dist === "npx" ? "npx" : dist === "uvx" ? "uvx" : custom.command;
      const resolved = resolveBinary(launcher);
      const version =
        resolved && dist === "binary" ? await versionFor(resolved, { bypassCache: bypassCache && enabled }).catch(() => undefined) : undefined;
      const modelId = custom.defaultModel || "default";
      const hasApiKey = custom.envVar ? !!resolveAgentApiKey(custom.id, custom.envVar) : false;
      const cmdPreview =
        dist === "npx"
          ? `npx -y ${custom.packageName || custom.command} ${(custom.args || []).join(" ")}`.trim()
          : dist === "uvx"
            ? `uvx ${custom.packageName || custom.command} ${(custom.args || []).join(" ")}`.trim()
            : `${custom.command} ${(custom.args || []).join(" ")}`.trim();
      return {
        id: custom.id,
        name: custom.name,
        driver: "acp",
        protocol: "acp",
        description: cmdPreview,
        available: !!resolved,
        enabled,
        binaryPath: resolved || launcher,
        version,
        statusText: resolved ? `ACP ready · ${cmdPreview}` : `Command not found: ${launcher}`,
        models: [
          {
            id: modelId,
            name: custom.defaultModel || `${custom.name} Default`,
            api: "acp",
            provider: custom.id,
            reasoning: true,
            input: ["text"],
            cost: zeroCost,
          },
        ],
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
        supportsWorktree: true,
        supportsResume: false,
        isCustom: true,
        envVar: custom.envVar,
        hasApiKey,
        category: "custom",
      };
    }),
  ]);
  await flushVersionCache();
  return results;
}
