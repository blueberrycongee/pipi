// External coding-agent CLI update detection, install-channel recognition,
// and safe one-click upgrade runner (`sidecar/agent-updates.mjs`):
//
//   node sidecar/agent-updates.mjs check  '{"agents":[...],"force":false,"ignoredAgents":[...]}'
//   node sidecar/agent-updates.mjs skip   '{"agentId":"codex","version":"0.172.0"}'
//   node sidecar/agent-updates.mjs ignore '{"agentId":"codex","ignored":true}'
//   node sidecar/agent-updates.mjs run    '{"agentId":"codex","binaryPath":"/opt/homebrew/bin/codex"}'
//
// Zero external dependencies. Runs inside the session daemon (or as a helper
// fallback) so the UI renderer stays off the network (`nsh.json` loopback-only).
//
// Design principles:
// - Only installed & enabled built-in CLIs with an authoritative lightweight
//   version source are checked; disabled or absent engines never touch the network.
// - Strict SemVer 2.0.0 parsing & comparison (never alerts on prerelease noise
//   or unparseable `--version` output).
// - Realpath + adjacent package.json inspection detects the actual install
//   channel (Homebrew formula/cask, pnpm, bun, volta, nvm, fnm, mise, npm, or
//   verified native self-updater). Only high-confidence channels allow one-click
//   execution; Nix, custom builds, and unrecognized paths degrade gracefully to
//   copyable commands + release links.
// - Never invokes a shell (`shell: false`, strict arg/package validation).
// - Offline / timeout failures stay completely silent during automatic checks.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { childEnv, execBinary, pipiStateDir, resolveBinary, spawnBinary } from "./env-paths.mjs";
import { detectPiManagedInstall, flushVersionCache, versionFor } from "./probe-agents-core.mjs";
import { proxiedFetch } from "./triggers.mjs";

export const AGENT_UPDATES_STATE_FILE = "agent-updates.json";
export const AGENT_UPDATES_TTL_MS = 18 * 60 * 60 * 1000; // 18 hours
export const AGENT_UPDATES_FETCH_TIMEOUT_MS = 4500;
export const AGENT_UPDATES_UPGRADE_TIMEOUT_MS = 120_000;
export const AGENT_UPDATES_MAX_BYTES = 256 * 1024;
export const AGENT_UPDATES_MAX_LOGS = 120;
const FETCH_CONCURRENCY = 4;

const SAFE_NPM_PACKAGE_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const SAFE_BREW_NAME_RE = /^[a-z0-9][a-z0-9@+._-]*$/i;
const SAFE_AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FORBIDDEN_AGENT_IDS = new Set(["__proto__", "constructor", "prototype"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * Declarative update specifications for built-in external coding-agent CLIs.
 * Only engines with verifiable, lightweight public version endpoints belong here.
 * Native self-update commands are listed ONLY when genuinely documented by the CLI.
 */
export const AGENT_UPDATE_SPECS = Object.freeze({
  codex: {
    id: "codex",
    name: "Codex",
    npmPackage: "@openai/codex",
    npmPackages: ["@openai/codex"],
    brewFormula: "codex",
    brewCask: "codex",
    releaseUrl: "https://github.com/openai/codex/releases",
    suggestedManualCommand: "npm install -g @openai/codex@latest",
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    npmPackage: "@anthropic-ai/claude-code",
    npmPackages: ["@anthropic-ai/claude-code"],
    brewCask: "claude-code",
    nativeUpdateArgs: ["update"],
    nativePathMarkers: ["/.local/share/claude/", "/.local/bin/claude", "/.claude/"],
    releaseUrl: "https://github.com/anthropics/claude-code/releases",
    suggestedManualCommand: "npm install -g @anthropic-ai/claude-code@latest",
  },
  devin: {
    id: "devin",
    name: "Devin",
    npmPackage: "devin",
    npmPackages: ["devin"],
    brewCask: "devin-cli",
    releaseUrl: "https://docs.devin.ai/cli",
    suggestedManualCommand: "curl -fsSL https://cli.devin.ai/install.sh | bash",
    suggestedManualCommandWindows: "irm https://static.devin.ai/cli/setup.ps1 | iex",
  },
  pi: {
    id: "pi",
    name: "Pi",
    npmPackage: "@earendil-works/pi-coding-agent",
    npmPackages: ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"],
    npmInstallFlagsByPackage: {
      "@earendil-works/pi-coding-agent": ["--ignore-scripts"],
    },
    releaseUrl: "https://pi.dev",
    suggestedManualCommand: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest",
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    npmPackage: "@google/gemini-cli",
    npmPackages: ["@google/gemini-cli"],
    brewFormula: "gemini-cli",
    releaseUrl: "https://github.com/google-gemini/gemini-cli/releases",
    suggestedManualCommand: "npm install -g @google/gemini-cli@latest",
  },
  copilot: {
    id: "copilot",
    name: "GitHub Copilot",
    npmPackage: "@github/copilot",
    npmPackages: ["@github/copilot"],
    brewCask: "copilot-cli",
    releaseUrl: "https://github.com/github/copilot-cli/releases",
    suggestedManualCommand: "npm install -g @github/copilot@latest",
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    npmPackage: "opencode-ai",
    npmPackages: ["opencode-ai", "@opencode/cli"],
    githubRepo: "anomalyco/opencode",
    brewFormula: "opencode",
    nativeUpdateArgs: ["upgrade"],
    nativePathMarkers: ["/.opencode/bin/", "/.local/bin/opencode"],
    releaseUrl: "https://github.com/anomalyco/opencode/releases",
    suggestedManualCommand: "npm install -g opencode-ai@latest",
  },
  qwen: {
    id: "qwen",
    name: "Qwen Code",
    npmPackage: "@qwen-code/qwen-code",
    npmPackages: ["@qwen-code/qwen-code"],
    releaseUrl: "https://github.com/QwenLM/qwen-code/releases",
    suggestedManualCommand: "npm install -g @qwen-code/qwen-code@latest",
  },
  cline: {
    id: "cline",
    name: "Cline",
    npmPackage: "cline",
    npmPackages: ["cline"],
    releaseUrl: "https://github.com/cline/cline/releases",
    suggestedManualCommand: "npm install -g cline@latest",
  },
  auggie: {
    id: "auggie",
    name: "Auggie",
    npmPackage: "@augmentcode/auggie",
    npmPackages: ["@augmentcode/auggie"],
    releaseUrl: "https://docs.augmentcode.com/cli/overview",
    suggestedManualCommand: "npm install -g @augmentcode/auggie@latest",
  },
  kilo: {
    id: "kilo",
    name: "Kilo Code",
    npmPackage: "@kilocode/cli",
    npmPackages: ["@kilocode/cli"],
    releaseUrl: "https://github.com/Kilo-Org/kilocode/releases",
    suggestedManualCommand: "npm install -g @kilocode/cli@latest",
  },
  minimax: {
    id: "minimax",
    name: "MiniMax Code",
    npmPackage: "@minimax-ai/code",
    npmPackages: ["@minimax-ai/code"],
    releaseUrl: "https://code.minimax.io/docs/cli/quick-start",
    suggestedManualCommand: "npm install -g @minimax-ai/code@latest",
  },
  dsh: {
    id: "dsh",
    name: "DeepSeek Harness",
    npmPackage: "@deepseek-ai/dsh",
    npmPackages: ["@deepseek-ai/dsh"],
    releaseUrl: "https://github.com/deepseek-ai/deepseek-harness/releases",
    suggestedManualCommand: "npm install -g @deepseek-ai/dsh@latest",
  },
  grok: {
    id: "grok",
    name: "Grok",
    npmPackage: "@xai-org/grok",
    npmPackages: ["@xai-org/grok"],
    releaseUrl: "https://docs.x.ai",
    suggestedManualCommand: "npm install -g @xai-org/grok@latest",
  },
  goose: {
    id: "goose",
    name: "Goose",
    githubRepo: "block/goose",
    brewFormula: "block-goose-cli",
    releaseUrl: "https://github.com/block/goose/releases",
    suggestedManualCommand: "brew upgrade block-goose-cli",
  },
  omp: {
    id: "omp",
    name: "Oh My Pi",
    githubRepo: "can1357/oh-my-pi",
    releaseUrl: "https://github.com/can1357/oh-my-pi/releases",
    suggestedManualCommand: "curl -fsSL https://omp.sh/install | sh",
    suggestedManualCommandWindows: "irm https://omp.sh/install.ps1 | iex",
  },
});

export const CHANNEL_LABELS = Object.freeze({
  homebrew: "Homebrew",
  npm: "npm",
  pnpm: "pnpm",
  bun: "Bun",
  nvm: "nvm",
  volta: "Volta",
  fnm: "fnm",
  mise: "mise",
  native: "Native",
  nix: "Nix",
  unknown: "Custom",
});

// ── Strict SemVer 2.0.0 Parsing & Comparison ─────────────────────────────────

/**
 * Extracts the first SemVer `MAJOR.MINOR.PATCH[-prerelease][+build]` string
 * from raw CLI `--version` output (e.g. `"codex-cli 0.171.0"`, `"2.1.37 (Claude Code)"`).
 * Returns normalized `major.minor.patch[-prerelease]` without leading `v` or build metadata.
 */
export function extractSemver(raw) {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const match = /\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?\b/.exec(raw);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined;
  const pre = match[4] ? `-${match[4]}` : "";
  return `${major}.${minor}.${patch}${pre}`;
}

/** Parses a normalized or raw semver string into structured numeric parts. */
export function parseSemver(raw) {
  const clean = extractSemver(raw);
  if (!clean) return undefined;
  const dash = clean.indexOf("-");
  const core = dash === -1 ? clean : clean.slice(0, dash);
  const prerelease = dash === -1 ? [] : clean.slice(dash + 1).split(".");
  const [major, minor, patch] = core.split(".").map((part) => Number(part));
  return { raw: clean, major, minor, patch, prerelease };
}

/**
 * Strict SemVer 2.0.0 precedence comparison.
 * Returns `-1` if `a < b`, `0` if equal, `1` if `a > b`, or `null` if either is invalid.
 */
export function compareSemver(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va || !vb) return null;
  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1;
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1;
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1;

  const aPre = va.prerelease;
  const bPre = vb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const pa = aPre[i];
    const pb = bPre[i];
    if (pa === pb) continue;
    const aNum = /^\d+$/.test(pa);
    const bNum = /^\d+$/.test(pb);
    if (aNum && bNum) {
      const na = Number(pa);
      const nb = Number(pb);
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * True only when `latest` is strictly newer than `current` and not an unwanted
 * prerelease upgrade for a user currently on a stable release.
 */
export function isUpdateAvailable(currentRaw, latestRaw) {
  const cur = parseSemver(currentRaw);
  const lat = parseSemver(latestRaw);
  if (!cur || !lat) return false;
  if (cur.prerelease.length === 0 && lat.prerelease.length > 0) return false;
  return compareSemver(cur.raw, lat.raw) === -1;
}

// ── Install Channel Detection (realpath + package metadata) ──────────────────

function toPosixPath(value) {
  return `${value ?? ""}`.replace(/\\/g, "/");
}

function defaultManualCommand(spec, platform = process.platform) {
  if (!spec) return "";
  if (platform === "win32" && spec.suggestedManualCommandWindows) return spec.suggestedManualCommandWindows;
  return spec.suggestedManualCommand || (spec.npmPackage ? `npm install -g ${spec.npmPackage}@latest` : "");
}

/**
 * Walks up from a resolved file inside `node_modules` to find the nearest
 * `package.json` and returns its validated npm package name, if any.
 */
function readNearestPackageName(realPath, fsImpl = fs, platform = process.platform) {
  const api = platform === "win32" ? path.win32 : path.posix;
  let dir = api.dirname(realPath);
  for (let depth = 0; depth < 6; depth++) {
    const pkgFile = api.join(dir, "package.json");
    try {
      if (fsImpl.existsSync?.(pkgFile)) {
        const parsed = JSON.parse(fsImpl.readFileSync(pkgFile, "utf8"));
        if (typeof parsed?.name === "string" && SAFE_NPM_PACKAGE_RE.test(parsed.name.trim())) {
          return parsed.name.trim();
        }
      }
    } catch {}
    const parent = api.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function extractNodeModulesPackage(posixPath) {
  const idx = posixPath.lastIndexOf("/node_modules/");
  if (idx === -1) return undefined;
  const rest = posixPath.slice(idx + "/node_modules/".length);
  const parts = rest.split("/").filter(Boolean);
  if (!parts.length) return undefined;
  const candidate = parts[0].startsWith("@") && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
  return SAFE_NPM_PACKAGE_RE.test(candidate) ? candidate : undefined;
}

function resolveDetectedNpmPackage(spec, realPath, fsImpl, platform) {
  const fromPath = extractNodeModulesPackage(toPosixPath(realPath));
  const fromJson = readNearestPackageName(realPath, fsImpl, platform);
  const candidates = [fromJson, fromPath].filter((pkg) => pkg && SAFE_NPM_PACKAGE_RE.test(pkg));
  const allowed = Array.isArray(spec?.npmPackages) && spec.npmPackages.length ? spec.npmPackages : spec?.npmPackage ? [spec.npmPackage] : [];
  for (const candidate of candidates) {
    if (!allowed.length || allowed.includes(candidate)) return candidate;
  }
  return spec?.npmPackage;
}

function siblingToolBinary(binaryPath, toolName, fsImpl = fs, platform = process.platform) {
  const api = platform === "win32" ? path.win32 : path.posix;
  const dir = api.dirname(binaryPath);
  const names = platform === "win32" ? [`${toolName}.cmd`, `${toolName}.exe`, toolName] : [toolName];
  for (const name of names) {
    const candidate = api.join(dir, name);
    try {
      if (fsImpl.existsSync?.(candidate)) return candidate;
    } catch {}
  }
  return undefined;
}

function npmFlagsFor(spec, packageName) {
  const map = spec?.npmInstallFlagsByPackage;
  if (!map || typeof map !== "object") return [];
  const flags = map[packageName];
  return Array.isArray(flags) ? flags.filter((f) => typeof f === "string" && /^--[a-z0-9-]+$/i.test(f)) : [];
}

/**
 * Inspects `binaryPath` + its `realpath` + adjacent package metadata to classify
 * the true installation channel and construct a safe, shell-free upgrade argv.
 */
export function detectInstallChannel({
  agentId,
  binaryPath,
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
  fsImpl = fs,
  resolveBinaryImpl = resolveBinary,
} = {}) {
  const spec = AGENT_UPDATE_SPECS[agentId];
  const fallbackCommand = defaultManualCommand(spec, platform);
  const releaseUrl = spec?.releaseUrl;

  if (!binaryPath || typeof binaryPath !== "string") {
    return {
      channel: "unknown",
      channelLabel: CHANNEL_LABELS.unknown,
      confidence: "low",
      canAutoUpgrade: false,
      realPath: "",
      packageName: spec?.npmPackage,
      execBin: undefined,
      execArgs: undefined,
      upgradeCommand: fallbackCommand,
      releaseUrl,
    };
  }

  let realPath = binaryPath;
  try {
    realPath = fsImpl.realpathSync(binaryPath);
  } catch {
    realPath = binaryPath;
  }

  const origPosix = toPosixPath(binaryPath);
  const realPosix = toPosixPath(realPath);
  const origLower = origPosix.toLowerCase();
  const realLower = realPosix.toLowerCase();
  const homePosix = toPosixPath(home).replace(/\/+$/, "");

  const unknownResult = (channel = "unknown") => ({
    channel,
    channelLabel: CHANNEL_LABELS[channel] || CHANNEL_LABELS.unknown,
    confidence: "low",
    canAutoUpgrade: false,
    realPath,
    packageName: spec?.npmPackage,
    execBin: undefined,
    execArgs: undefined,
    upgradeCommand: fallbackCommand,
    releaseUrl,
  });

  // 1. Nix store / Nix profiles are immutable — never attempt mutating upgrades.
  if (
    realLower.startsWith("/nix/store/") ||
    origLower.startsWith("/nix/store/") ||
    origLower.includes("/.nix-profile/") ||
    realLower.includes("/.nix-profile/")
  ) {
    return unknownResult("nix");
  }

  // 2. Homebrew Cellar (formula) or Caskroom (cask).
  const cellarMatch = /\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/cellar\/([^/]+)\//i.exec(realPosix)
    || /\/cellar\/([^/]+)\//i.exec(realPosix);
  if (cellarMatch) {
    const formula = cellarMatch[1];
    if (SAFE_BREW_NAME_RE.test(formula)) {
      const brewBin = resolveBinaryImpl?.("brew");
      const display = `brew upgrade ${formula}`;
      return {
        channel: "homebrew",
        channelLabel: CHANNEL_LABELS.homebrew,
        confidence: brewBin ? "high" : "low",
        canAutoUpgrade: Boolean(brewBin),
        realPath,
        packageName: formula,
        execBin: brewBin || undefined,
        execArgs: brewBin ? ["upgrade", formula] : undefined,
        upgradeCommand: display,
        releaseUrl,
      };
    }
    return unknownResult("unknown");
  }

  const caskMatch = /\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/caskroom\/([^/]+)\//i.exec(realPosix)
    || /\/caskroom\/([^/]+)\//i.exec(realPosix);
  if (caskMatch) {
    const cask = caskMatch[1];
    if (SAFE_BREW_NAME_RE.test(cask)) {
      const brewBin = resolveBinaryImpl?.("brew");
      const display = `brew upgrade --cask ${cask}`;
      return {
        channel: "homebrew",
        channelLabel: CHANNEL_LABELS.homebrew,
        confidence: brewBin ? "high" : "low",
        canAutoUpgrade: Boolean(brewBin),
        realPath,
        packageName: cask,
        execBin: brewBin || undefined,
        execArgs: brewBin ? ["upgrade", "--cask", cask] : undefined,
        upgradeCommand: display,
        releaseUrl,
      };
    }
    return unknownResult("unknown");
  }

  // 2b. Pi official managed install (`~/.pi/agent/install/managed-install.json` with `kind: "pi-managed-install"`).
  // Managed Pi owns its launcher, standalone Node runtime, and versioned `releases/<ver>` tree —
  // it updates natively via `pi update`, never via `npm install -g`.
  if (agentId === "pi" && spec) {
    const managed = detectPiManagedInstall({ binaryPath, realPath, home, env, fsImpl, platform });
    if (managed) {
      const canAuto = !managed.wslWindowsInstall;
      return {
        channel: "native",
        channelLabel: CHANNEL_LABELS.native,
        confidence: canAuto ? "high" : "low",
        canAutoUpgrade: canAuto,
        realPath,
        packageName: spec.npmPackage,
        execBin: canAuto ? binaryPath : undefined,
        execArgs: canAuto ? ["update"] : undefined,
        upgradeCommand: "pi update",
        releaseUrl,
      };
    }
  }

  const detectedPkg = resolveDetectedNpmPackage(spec, realPath, fsImpl, platform);
  const validPkg = detectedPkg && SAFE_NPM_PACKAGE_RE.test(detectedPkg) ? detectedPkg : undefined;

  // 3. pnpm global installs.
  const isPnpm =
    origLower.includes("/pnpm/") ||
    realLower.includes("/pnpm/") ||
    realLower.includes("/.pnpm/") ||
    origLower.includes("/.local/share/pnpm/") ||
    realLower.includes("/.local/share/pnpm/") ||
    origLower.includes("/library/pnpm/") ||
    realLower.includes("/library/pnpm/");
  if (isPnpm && validPkg) {
    const pnpmBin = siblingToolBinary(binaryPath, "pnpm", fsImpl, platform) || resolveBinaryImpl?.("pnpm");
    const display = `pnpm add -g ${validPkg}@latest`;
    return {
      channel: "pnpm",
      channelLabel: CHANNEL_LABELS.pnpm,
      confidence: pnpmBin ? "high" : "low",
      canAutoUpgrade: Boolean(pnpmBin),
      realPath,
      packageName: validPkg,
      execBin: pnpmBin || undefined,
      execArgs: pnpmBin ? ["add", "-g", `${validPkg}@latest`] : undefined,
      upgradeCommand: display,
      releaseUrl,
    };
  }

  // 4. Bun global installs.
  const isBun =
    origLower.includes("/.bun/bin/") ||
    realLower.includes("/.bun/install/global/") ||
    realLower.includes("/.bun/bin/");
  if (isBun && validPkg) {
    const bunBin = siblingToolBinary(binaryPath, "bun", fsImpl, platform) || resolveBinaryImpl?.("bun");
    const display = `bun add -g ${validPkg}@latest`;
    return {
      channel: "bun",
      channelLabel: CHANNEL_LABELS.bun,
      confidence: bunBin ? "high" : "low",
      canAutoUpgrade: Boolean(bunBin),
      realPath,
      packageName: validPkg,
      execBin: bunBin || undefined,
      execArgs: bunBin ? ["add", "-g", `${validPkg}@latest`] : undefined,
      upgradeCommand: display,
      releaseUrl,
    };
  }

  // 5. Volta shims / tool images.
  const isVolta =
    origLower.includes("/.volta/") ||
    realLower.includes("/.volta/") ||
    origLower.includes("/volta/bin/") ||
    realLower.includes("/volta/tools/");
  if (isVolta && validPkg) {
    const voltaBin = siblingToolBinary(binaryPath, "volta", fsImpl, platform) || resolveBinaryImpl?.("volta");
    const display = `volta install ${validPkg}@latest`;
    return {
      channel: "volta",
      channelLabel: CHANNEL_LABELS.volta,
      confidence: voltaBin ? "high" : "low",
      canAutoUpgrade: Boolean(voltaBin),
      realPath,
      packageName: validPkg,
      execBin: voltaBin || undefined,
      execArgs: voltaBin ? ["install", `${validPkg}@latest`] : undefined,
      upgradeCommand: display,
      releaseUrl,
    };
  }

  // 6. Node version managers (nvm, fnm, mise) & global npm (`node_modules` / npm prefix).
  const isNvm =
    origLower.includes("/.nvm/versions/node/") ||
    realLower.includes("/.nvm/versions/node/") ||
    origLower.includes("/nvm/v") ||
    realLower.includes("/nvm/v");
  const isFnm =
    origLower.includes("/.fnm/") ||
    realLower.includes("/.fnm/") ||
    origLower.includes("/fnm/") ||
    realLower.includes("/fnm/") ||
    origLower.includes("/fnm_multishells/") ||
    realLower.includes("/fnm_multishells/");
  const isMise =
    origLower.includes("/.mise/") ||
    realLower.includes("/.mise/") ||
    origLower.includes("/mise/installs/node/") ||
    realLower.includes("/mise/installs/node/") ||
    origLower.includes("/mise/shims/") ||
    realLower.includes("/mise/shims/");
  const isNpmGlobal =
    realLower.includes("/node_modules/") ||
    origLower.includes("/.npm-global/") ||
    realLower.includes("/.npm-global/") ||
    origLower.includes("/appdata/roaming/npm/");

  if ((isNvm || isFnm || isMise || isNpmGlobal) && validPkg) {
    const channel = isNvm ? "nvm" : isFnm ? "fnm" : isMise ? "mise" : "npm";
    const npmBin = siblingToolBinary(binaryPath, "npm", fsImpl, platform) || resolveBinaryImpl?.("npm");
    const flags = npmFlagsFor(spec, validPkg);
    const args = ["install", "-g", ...flags, `${validPkg}@latest`];
    const display = `npm ${args.join(" ")}`;
    return {
      channel,
      channelLabel: CHANNEL_LABELS[channel],
      confidence: npmBin ? "high" : "low",
      canAutoUpgrade: Boolean(npmBin),
      realPath,
      packageName: validPkg,
      execBin: npmBin || undefined,
      execArgs: npmBin ? args : undefined,
      upgradeCommand: display,
      releaseUrl,
    };
  }

  // 7. Verified native self-updating binaries (e.g. Claude native installer, OpenCode native binary).
  if (spec && Array.isArray(spec.nativeUpdateArgs) && spec.nativeUpdateArgs.length > 0 && Array.isArray(spec.nativePathMarkers)) {
    const matchesNativePath = spec.nativePathMarkers.some((marker) => {
      const m = marker.toLowerCase();
      return (
        realLower.includes(m) ||
        origLower.includes(m) ||
        (homePosix && (realLower.startsWith(`${homePosix.toLowerCase()}${m}`) || origLower.startsWith(`${homePosix.toLowerCase()}${m}`)))
      );
    });
    if (matchesNativePath && !realLower.includes("/node_modules/")) {
      const cmdName = path.basename(binaryPath);
      const display = `${cmdName} ${spec.nativeUpdateArgs.join(" ")}`;
      return {
        channel: "native",
        channelLabel: CHANNEL_LABELS.native,
        confidence: "high",
        canAutoUpgrade: true,
        realPath,
        packageName: spec.npmPackage,
        execBin: binaryPath,
        execArgs: [...spec.nativeUpdateArgs],
        upgradeCommand: display,
        releaseUrl,
      };
    }
  }

  // 8. Anything else (custom path, local build, unrecognized wrapper): never force-run.
  return unknownResult("unknown");
}

// ── Persisted Cache & Skipped Versions (`agent-updates.json`, 0o600) ─────────

export function defaultAgentUpdatesStatePath() {
  return path.join(pipiStateDir(), AGENT_UPDATES_STATE_FILE);
}

export function isValidAgentUpdateId(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed === value &&
    SAFE_AGENT_ID_RE.test(trimmed) &&
    !FORBIDDEN_AGENT_IDS.has(trimmed) &&
    Object.prototype.hasOwnProperty.call(AGENT_UPDATE_SPECS, trimmed)
  );
}

function normalizeIgnoredAgents(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (isValidAgentUpdateId(id)) {
      seen.add(id);
    }
  }
  return [...seen].sort();
}

export async function readUpdateState(stateFile = defaultAgentUpdatesStatePath()) {
  const empty = { version: 1, lastCheckedAt: 0, entries: {}, skippedVersions: {}, ignoredAgents: [] };
  if (!stateFile) return empty;
  try {
    const raw = JSON.parse(await fsp.readFile(stateFile, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
    const entries = {};
    if (raw.entries && typeof raw.entries === "object" && !Array.isArray(raw.entries)) {
      for (const [id, entry] of Object.entries(raw.entries)) {
        if (!entry || typeof entry !== "object") continue;
        const latestVersion = extractSemver(entry.latestVersion);
        if (!latestVersion) continue;
        entries[id] = {
          latestVersion,
          checkedAt: Number.isFinite(entry.checkedAt) ? entry.checkedAt : 0,
          ...(typeof entry.releaseUrl === "string" && entry.releaseUrl.startsWith("https://") ? { releaseUrl: entry.releaseUrl } : {}),
        };
      }
    }
    const skippedVersions = {};
    if (raw.skippedVersions && typeof raw.skippedVersions === "object" && !Array.isArray(raw.skippedVersions)) {
      for (const [id, ver] of Object.entries(raw.skippedVersions)) {
        const clean = extractSemver(ver);
        if (clean) skippedVersions[id] = clean;
      }
    }
    const ignoredAgents = normalizeIgnoredAgents(raw.ignoredAgents);
    return {
      version: 1,
      lastCheckedAt: Number.isFinite(raw.lastCheckedAt) ? raw.lastCheckedAt : 0,
      entries,
      skippedVersions,
      ignoredAgents,
    };
  } catch {
    return empty;
  }
}

const stateWriteQueues = new Map();
let stateTmpSeq = 0;
const STATE_LOCK_RETRY_MS = 15;
const STATE_LOCK_TIMEOUT_MS = 2_000;
const STATE_LOCK_STALE_MS = 15_000;

async function acquireStateFileLock(stateFile) {
  if (!stateFile) return { ok: false, error: "State file path is missing." };
  const lockFile = `${stateFile}.lock`;
  try {
    await fsp.mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${process.pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return {
        ok: true,
        release: () => fsp.rm(lockFile, { force: true }).catch(() => undefined),
      };
    } catch (error) {
      const code = error && typeof error === "object" ? error.code : undefined;
      if (code !== "EEXIST") {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      try {
        const stat = await fsp.stat(lockFile);
        if (Date.now() - stat.mtimeMs > STATE_LOCK_STALE_MS) {
          await fsp.rm(lockFile, { force: true }).catch(() => undefined);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        return { ok: false, error: `Timed out waiting for update state lock (${lockFile}).` };
      }
      await new Promise((resolve) => setTimeout(resolve, STATE_LOCK_RETRY_MS));
    }
  }
}

export async function writeUpdateState(stateFile, state) {
  if (!stateFile) return { ok: false, error: "State file path is missing." };
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.${++stateTmpSeq}.tmp`;
  try {
    await fsp.mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, ...state }, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, stateFile);
    return { ok: true };
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Serializes read-modify-write mutations per `stateFile` (in-process queue + atomic
 * cross-process `.lock` file) so concurrent operations never overwrite each other's
 * latest disk state with stale snapshots.
 * Return `false` from `mutator` to skip writing when no disk update is needed.
 */
export function mutateUpdateState(stateFile, mutator) {
  const key = stateFile ? path.resolve(stateFile) : "";
  const prev = stateWriteQueues.get(key) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then(async () => {
      const lock = await acquireStateFileLock(stateFile);
      if (!lock.ok) {
        const current = await readUpdateState(stateFile);
        return { ok: false, state: current, written: false, error: lock.error };
      }
      try {
        const current = await readUpdateState(stateFile);
        const mutated = await mutator(current);
        if (mutated === false) {
          return { ok: true, state: current, written: false };
        }
        const nextState = mutated && typeof mutated === "object" ? mutated : current;
        const writeRes = await writeUpdateState(stateFile, nextState);
        if (!writeRes.ok) {
          return { ok: false, state: current, written: false, error: writeRes.error };
        }
        return { ok: true, state: nextState, written: true };
      } finally {
        await lock.release();
      }
    });
  const tail = run.then(() => undefined, () => undefined);
  stateWriteQueues.set(key, tail);
  void tail.finally(() => {
    if (stateWriteQueues.get(key) === tail) stateWriteQueues.delete(key);
  });
  return run;
}

export async function skipAgentUpdateVersion({ agentId, version, stateFile = defaultAgentUpdatesStatePath() } = {}) {
  const clean = extractSemver(version);
  if (!isValidAgentUpdateId(agentId) || !clean) {
    const existing = await readUpdateState(stateFile);
    return { ok: false, skippedVersions: { ...existing.skippedVersions } };
  }
  const res = await mutateUpdateState(stateFile, (state) => {
    state.skippedVersions[agentId] = clean;
    return state;
  });
  if (!res.ok) {
    return { ok: false, skippedVersions: { ...res.state.skippedVersions }, error: res.error };
  }
  return { ok: true, skippedVersions: { ...res.state.skippedVersions } };
}

/**
 * Persists whether update checks are skipped for a single built-in engine (`agentId`).
 * Accepts either `(agentId, ignored, { stateFile })` or `({ agentId, ignored, stateFile })`.
 */
export async function setAgentUpdateIgnored(agentIdOrOpts, ignoredArg, optionsArg = {}) {
  const opts =
    agentIdOrOpts && typeof agentIdOrOpts === "object"
      ? agentIdOrOpts
      : { agentId: agentIdOrOpts, ignored: ignoredArg, stateFile: optionsArg?.stateFile };
  const stateFile = opts.stateFile === undefined ? defaultAgentUpdatesStatePath() : opts.stateFile;
  if (!isValidAgentUpdateId(opts.agentId) || typeof opts.ignored !== "boolean") {
    const existing = await readUpdateState(stateFile);
    return { ok: false, ignoredAgents: [...existing.ignoredAgents] };
  }
  const id = opts.agentId;
  const res = await mutateUpdateState(stateFile, (state) => {
    const next = new Set(state.ignoredAgents);
    if (opts.ignored) {
      next.add(id);
      // Drop cached entry so an ignored engine leaves no stale update metadata behind.
      delete state.entries[id];
    } else {
      next.delete(id);
    }
    state.ignoredAgents = [...next].sort();
    return state;
  });
  if (!res.ok) {
    return { ok: false, ignoredAgents: [...res.state.ignoredAgents], error: res.error };
  }
  return { ok: true, ignoredAgents: [...res.state.ignoredAgents] };
}

// ── Lightweight Remote Version Fetching ──────────────────────────────────────

function isAllowedEndpointUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

async function fetchJsonBounded(url, { fetchImpl, timeoutMs = AGENT_UPDATES_FETCH_TIMEOUT_MS, maxBytes = AGENT_UPDATES_MAX_BYTES, headers = {} }) {
  if (!isAllowedEndpointUrl(url) || typeof fetchImpl !== "function") return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "user-agent": "pipi-agent-updater",
        ...headers,
      },
    });
    if (!res || !res.ok) return undefined;
    const declared = Number(res.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => undefined);
      return undefined;
    }
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) return undefined;
    return JSON.parse(text);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches the latest stable semver for one agent spec from its lightweight
 * authoritative registry (npm `/latest` or GitHub `/releases/latest`).
 * Returns `undefined` silently on any offline, timeout, or format error.
 */
export async function fetchLatestVersion(spec, { packageName, channel, fetchImpl, timeoutMs = AGENT_UPDATES_FETCH_TIMEOUT_MS, npmRegistryBase = "https://registry.npmjs.org", githubApiBase = "https://api.github.com" } = {}) {
  if (!spec) return undefined;

  // Prefer GitHub Releases for non-npm channels (e.g. Homebrew/native opencode, goose, omp)
  // when `githubRepo` is declared and the install isn't an npm-family package.
  // Only trust `packageName` as an npm package when the detected channel is npm-family
  // (Homebrew formula/cask names like `codex` or `claude-code` are not npm package names).
  const isNpmFamily = ["npm", "pnpm", "bun", "nvm", "volta", "fnm", "mise"].includes(channel);
  const pkg = isNpmFamily && packageName && SAFE_NPM_PACKAGE_RE.test(packageName) ? packageName : spec.npmPackage;

  const tryNpm = async () => {
    if (!pkg) return undefined;
    const encoded = pkg.startsWith("@") ? `@${encodeURIComponent(pkg.slice(1)).replace(/%2F/gi, "%2f")}` : encodeURIComponent(pkg);
    const url = `${npmRegistryBase.replace(/\/+$/, "")}/${encoded}/latest`;
    const json = await fetchJsonBounded(url, { fetchImpl, timeoutMs });
    const version = extractSemver(json?.version);
    if (!version) return undefined;
    return { latestVersion: version, releaseUrl: spec.releaseUrl };
  };

  const tryGitHub = async () => {
    if (!spec.githubRepo) return undefined;
    const url = `${githubApiBase.replace(/\/+$/, "")}/repos/${spec.githubRepo}/releases/latest`;
    const json = await fetchJsonBounded(url, { fetchImpl, timeoutMs });
    if (json?.prerelease === true || json?.draft === true) return undefined;
    const version = extractSemver(json?.tag_name || json?.name);
    if (!version) return undefined;
    const htmlUrl = typeof json?.html_url === "string" && json.html_url.startsWith("https://") ? json.html_url : spec.releaseUrl;
    return { latestVersion: version, releaseUrl: htmlUrl };
  };

  if (spec.githubRepo && !isNpmFamily && !pkg) {
    return await tryGitHub();
  }
  if (spec.githubRepo && !isNpmFamily && (channel === "homebrew" || channel === "native")) {
    return (await tryGitHub()) ?? (await tryNpm());
  }
  return (await tryNpm()) ?? (await tryGitHub());
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  };
  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => run()));
  return results;
}

// ── Public Check Entrypoint ──────────────────────────────────────────────────

/**
 * Checks installed and enabled built-in agent CLIs for newer releases.
 *
 * - Strictly ignores uninstalled (`!available`), disabled (`enabled === false`),
 *   custom (`isCustom`), and unversioned engines.
 * - Respects `ttlMs` (18h default) when `force !== true`.
 * - Completely silent on offline/network failures (returns cached/empty results, never throws).
 */
export async function checkAgentUpdates({
  agents = [],
  force = false,
  reprobeLocal = force,
  ignoredAgents,
  now = Date.now(),
  ttlMs = AGENT_UPDATES_TTL_MS,
  stateFile = defaultAgentUpdatesStatePath(),
  fetchImpl,
  timeoutMs = AGENT_UPDATES_FETCH_TIMEOUT_MS,
  npmRegistryBase,
  githubApiBase,
  fsImpl = fs,
  resolveBinaryImpl = resolveBinary,
  readVersionImpl,
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const effectiveNow = typeof now === "function" ? now() : Number.isFinite(now) ? now : Date.now();
  const callerIgnored = normalizeIgnoredAgents(ignoredAgents);
  const state = await readUpdateState(stateFile);
  const effectiveIgnoredSet = new Set([...state.ignoredAgents, ...callerIgnored]);
  const effectiveIgnored = [...effectiveIgnoredSet].sort();

  // Strict eligibility gate: installed, enabled, built-in, non-ignored, known spec, parseable version.
  const candidates = [];
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!agent || agent.available !== true || agent.enabled === false || agent.isCustom === true) continue;
    if (effectiveIgnoredSet.has(agent.id)) continue;
    const spec = AGENT_UPDATE_SPECS[agent.id];
    if (!spec) continue;
    if (!agent.binaryPath || typeof agent.binaryPath !== "string") continue;
    candidates.push({ agent, spec });
  }

  // When `force` (and `reprobeLocal`) is true, bypass the local version probe
  // cache and re-execute `--version` without wiping existing valid cache entries
  // on transient probe failures. Callers like `pipi-daemon.mjs` that already ran
  // a fresh `probeAgentsRpc({ force: true })` pass `reprobeLocal: false` to avoid
  // spawning every CLI twice.
  const shouldReprobeLocal = Boolean(reprobeLocal) && (typeof readVersionImpl === "function" || fsImpl === fs);
  const reprobedRaw = shouldReprobeLocal
    ? await Promise.all(
        candidates.map(async ({ agent }) => {
          if (typeof readVersionImpl === "function") {
            return readVersionImpl(agent.binaryPath).catch(() => undefined);
          }
          return versionFor(agent.binaryPath, { bypassCache: true }).catch(() => undefined);
        }),
      )
    : undefined;
  if (shouldReprobeLocal && fsImpl === fs && typeof readVersionImpl !== "function" && candidates.length > 0) {
    await flushVersionCache();
  }

  const eligible = [];
  for (let i = 0; i < candidates.length; i++) {
    const { agent, spec } = candidates[i];
    const freshVersion = reprobedRaw ? extractSemver(reprobedRaw[i]) : undefined;
    const currentVersion = freshVersion || extractSemver(agent.version || agent.statusText || "");
    if (!currentVersion) continue;
    const detection = detectInstallChannel({
      agentId: agent.id,
      binaryPath: agent.binaryPath,
      home,
      platform,
      env,
      fsImpl,
      resolveBinaryImpl,
    });
    eligible.push({ agent, spec, currentVersion, detection });
  }

  const buildUpdateInfo = ({ agent, spec, currentVersion, detection }, cachedEntry, stateView = state) => {
    if (!cachedEntry?.latestVersion) return undefined;
    const updateAvailable = isUpdateAvailable(currentVersion, cachedEntry.latestVersion);
    const skipped = updateAvailable && stateView.skippedVersions[agent.id] === cachedEntry.latestVersion;
    return {
      agentId: agent.id,
      agentName: agent.name || spec.name,
      binaryPath: agent.binaryPath,
      realPath: detection.realPath,
      currentVersion,
      latestVersion: cachedEntry.latestVersion,
      updateAvailable,
      skipped,
      channel: detection.channel,
      channelLabel: detection.channelLabel,
      confidence: detection.confidence,
      canAutoUpgrade: detection.canAutoUpgrade,
      upgradeCommand: detection.upgradeCommand,
      releaseUrl: cachedEntry.releaseUrl || detection.releaseUrl || spec.releaseUrl,
      checkedAt: cachedEntry.checkedAt || stateView.lastCheckedAt || effectiveNow,
    };
  };

  if (eligible.length === 0) {
    return {
      ok: true,
      checkedAt: state.lastCheckedAt || effectiveNow,
      cached: !force,
      updates: [],
      skippedVersions: { ...state.skippedVersions },
      ignoredAgents: effectiveIgnored,
    };
  }

  // Throttle window: if checked recently and every eligible engine already has a fresh entry, reuse cache.
  const withinTtl = !force && state.lastCheckedAt > 0 && effectiveNow >= state.lastCheckedAt && effectiveNow - state.lastCheckedAt < ttlMs;
  const allCovered = withinTtl && eligible.every((item) => Boolean(state.entries[item.agent.id]?.latestVersion));
  if (allCovered) {
    const updates = eligible
      .map((item) => buildUpdateInfo(item, state.entries[item.agent.id], state))
      .filter(Boolean);
    return {
      ok: true,
      checkedAt: state.lastCheckedAt,
      cached: true,
      updates,
      skippedVersions: { ...state.skippedVersions },
      ignoredAgents: effectiveIgnored,
    };
  }

  const activeFetch = fetchImpl ?? proxiedFetch(childEnv());
  const fetchedEntries = new Map();

  await mapWithConcurrency(eligible, FETCH_CONCURRENCY, async (item) => {
    const remote = await fetchLatestVersion(item.spec, {
      packageName: item.detection.packageName,
      channel: item.detection.channel,
      fetchImpl: activeFetch,
      timeoutMs,
      ...(npmRegistryBase ? { npmRegistryBase } : {}),
      ...(githubApiBase ? { githubApiBase } : {}),
    });
    if (remote?.latestVersion) {
      fetchedEntries.set(item.agent.id, {
        latestVersion: remote.latestVersion,
        checkedAt: effectiveNow,
        ...(remote.releaseUrl ? { releaseUrl: remote.releaseUrl } : {}),
      });
    }
  });

  const anyFetched = fetchedEntries.size > 0;
  let latestState = state;
  if (anyFetched) {
    const mergeRes = await mutateUpdateState(stateFile, (diskState) => {
      const diskIgnoredSet = new Set([...diskState.ignoredAgents, ...callerIgnored]);
      let mergedAny = false;
      for (const [id, entry] of fetchedEntries.entries()) {
        if (diskIgnoredSet.has(id)) {
          delete diskState.entries[id];
          continue;
        }
        diskState.entries[id] = entry;
        mergedAny = true;
      }
      if (!mergedAny) return false;
      diskState.lastCheckedAt = Math.max(diskState.lastCheckedAt || 0, effectiveNow);
      return diskState;
    });
    latestState = mergeRes.state;
  } else {
    latestState = await readUpdateState(stateFile);
  }

  const finalIgnoredSet = new Set([...latestState.ignoredAgents, ...callerIgnored]);
  const finalIgnored = [...finalIgnoredSet].sort();
  const updates = eligible
    .filter((item) => !finalIgnoredSet.has(item.agent.id))
    .map((item) => buildUpdateInfo(item, latestState.entries[item.agent.id] ?? fetchedEntries.get(item.agent.id), latestState))
    .filter(Boolean);

  return {
    ok: true,
    checkedAt: anyFetched ? effectiveNow : latestState.lastCheckedAt || effectiveNow,
    cached: !anyFetched,
    updates,
    skippedVersions: { ...latestState.skippedVersions },
    ignoredAgents: finalIgnored,
  };
}

// ── Safe Streaming Upgrade Runner ────────────────────────────────────────────

export function sanitizeLogLine(line) {
  return `${line ?? ""}`
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, "")
    .trimEnd()
    .slice(0, 400);
}

/**
 * Safely executes a high-confidence upgrade for one installed agent CLI.
 * Never uses a shell; streams sanitized stdout/stderr lines via `onProgress`;
 * re-probes the binary version after a successful exit; degrades cleanly on
 * low-confidence channels or command failures.
 */
export async function upgradeAgentCli({
  agentId,
  binaryPath,
  currentVersion,
  latestVersion,
  stateFile = defaultAgentUpdatesStatePath(),
  onProgress,
  spawnImpl = spawnBinary,
  readVersionImpl,
  fsImpl = fs,
  resolveBinaryImpl = resolveBinary,
  home = os.homedir(),
  platform = process.platform,
  env,
  timeoutMs = AGENT_UPDATES_UPGRADE_TIMEOUT_MS,
} = {}) {
  const spec = AGENT_UPDATE_SPECS[agentId];
  if (!spec) {
    return {
      ok: false,
      agentId: agentId || "",
      previousVersion: extractSemver(currentVersion),
      channel: "unknown",
      channelLabel: CHANNEL_LABELS.unknown,
      fallbackCommand: "",
      logs: [],
      error: "This engine does not support managed CLI upgrades.",
    };
  }

  const detection = detectInstallChannel({
    agentId,
    binaryPath,
    home,
    platform,
    env: env ?? process.env,
    fsImpl,
    resolveBinaryImpl,
  });

  const previousVersion = extractSemver(currentVersion);
  const baseMeta = {
    agentId,
    previousVersion,
    channel: detection.channel,
    channelLabel: detection.channelLabel,
    fallbackCommand: detection.upgradeCommand,
    releaseUrl: detection.releaseUrl,
  };

  if (!detection.canAutoUpgrade || !detection.execBin || !Array.isArray(detection.execArgs)) {
    const error = `Automatic upgrade is unavailable for ${detection.channelLabel} installations. Run the suggested command manually.`;
    onProgress?.({ agentId, phase: "failed", channel: detection.channel, channelLabel: detection.channelLabel, error });
    return {
      ok: false,
      ...baseMeta,
      logs: [],
      error,
    };
  }

  const logs = [];
  const pushLog = (raw) => {
    const clean = sanitizeLogLine(raw);
    if (!clean) return;
    logs.push(clean);
    if (logs.length > AGENT_UPDATES_MAX_LOGS) logs.shift();
    onProgress?.({ agentId, phase: "running", channel: detection.channel, channelLabel: detection.channelLabel, line: clean });
  };

  onProgress?.({
    agentId,
    phase: "starting",
    channel: detection.channel,
    channelLabel: detection.channelLabel,
    line: `$ ${detection.upgradeCommand}`,
  });

  const execEnv = env ?? childEnv({ CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" });
  const result = await new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    let child;
    try {
      child = spawnImpl(detection.execBin, detection.execArgs, {
        env: execEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ code: null, error: error instanceof Error ? error.message : String(error) });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 2000).unref?.();
    }, timeoutMs);
    timer.unref?.();

    // INV-13: split on LF only (never readline/createInterface).
    const attachStream = (stream) => {
      if (!stream) return;
      let buf = "";
      stream.setEncoding?.("utf8");
      stream.on("data", (chunk) => {
        buf += String(chunk).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          pushLog(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      });
      stream.on("end", () => {
        if (buf.trim()) pushLog(buf);
        buf = "";
      });
    };
    attachStream(child.stdout);
    attachStream(child.stderr);

    child.on("error", (error) => {
      finish({ code: null, error: error instanceof Error ? error.message : String(error) });
    });
    child.on("close", (code, signalName) => {
      if (timedOut) {
        finish({ code, error: "Upgrade timed out." });
        return;
      }
      if (code === 0) {
        finish({ code: 0 });
        return;
      }
      const tail = logs.slice(-2).join(" · ");
      const detail = signalName ? `terminated by ${signalName}` : `exited with code ${code ?? "unknown"}`;
      finish({ code, error: tail ? `${detail}: ${tail}` : detail });
    });
  });

  if (result.code !== 0) {
    const error = result.error || "Upgrade failed.";
    onProgress?.({ agentId, phase: "failed", channel: detection.channel, channelLabel: detection.channelLabel, error });
    return {
      ok: false,
      ...baseMeta,
      logs,
      error,
    };
  }

  onProgress?.({ agentId, phase: "verifying", channel: detection.channel, channelLabel: detection.channelLabel });

  // Re-probe the binary version directly (bypassing cache without erasing valid entries on failure).
  let freshRaw;
  if (typeof readVersionImpl === "function") {
    freshRaw = await readVersionImpl(binaryPath).catch(() => undefined);
  } else {
    freshRaw = await versionFor(binaryPath, { bypassCache: true }).catch(() => undefined);
    await flushVersionCache();
    if (!freshRaw) {
      try {
        const { stdout, stderr } = await execBinary(binaryPath, ["--version"], { env: childEnv(), timeout: 3500 });
        freshRaw = (stdout || stderr || "").trim().split("\n")[0]?.trim();
      } catch {}
    }
  }
  const newVersion = extractSemver(freshRaw) || previousVersion;
  const updated = Boolean(newVersion && previousVersion && compareSemver(previousVersion, newVersion) === -1);

  // Clear skippedVersion for this agent if we reached or passed it (serialized against concurrent state writes).
  if (stateFile && newVersion) {
    await mutateUpdateState(stateFile, (state) => {
      let changed = false;
      if (state.skippedVersions[agentId] && compareSemver(newVersion, state.skippedVersions[agentId]) >= 0) {
        delete state.skippedVersions[agentId];
        changed = true;
      }
      if (latestVersion && state.entries[agentId] && compareSemver(newVersion, state.entries[agentId].latestVersion) > 0) {
        state.entries[agentId].latestVersion = newVersion;
        changed = true;
      }
      return changed ? state : false;
    });
  }

  onProgress?.({ agentId, phase: "done", channel: detection.channel, channelLabel: detection.channelLabel, newVersion });

  return {
    ok: true,
    ...baseMeta,
    newVersion,
    updated,
    logs,
  };
}

// ── CLI Helper Entrypoint (fallback when daemon is absent) ───────────────────

async function main() {
  const [action, raw] = process.argv.slice(2);
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  if (action === "check") {
    return checkAgentUpdates({
      agents: Array.isArray(payload.agents) ? payload.agents : [],
      force: payload.force === true,
      ignoredAgents: Array.isArray(payload.ignoredAgents) ? payload.ignoredAgents : undefined,
      stateFile: typeof payload.stateFile === "string" ? payload.stateFile : undefined,
    });
  }
  if (action === "skip") {
    return skipAgentUpdateVersion({
      agentId: typeof payload.agentId === "string" ? payload.agentId : "",
      version: typeof payload.version === "string" ? payload.version : "",
      stateFile: typeof payload.stateFile === "string" ? payload.stateFile : undefined,
    });
  }
  if (action === "ignore") {
    return setAgentUpdateIgnored({
      agentId: typeof payload.agentId === "string" ? payload.agentId : "",
      ignored: typeof payload.ignored === "boolean" ? payload.ignored : undefined,
      stateFile: typeof payload.stateFile === "string" ? payload.stateFile : undefined,
    });
  }
  if (action === "run") {
    return upgradeAgentCli({
      agentId: typeof payload.agentId === "string" ? payload.agentId : "",
      binaryPath: typeof payload.binaryPath === "string" ? payload.binaryPath : "",
      currentVersion: typeof payload.currentVersion === "string" ? payload.currentVersion : undefined,
      latestVersion: typeof payload.latestVersion === "string" ? payload.latestVersion : undefined,
      stateFile: typeof payload.stateFile === "string" ? payload.stateFile : undefined,
    });
  }
  return { ok: false, error: `unknown action: ${action || ""}` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((result) => process.stdout.write(JSON.stringify(result)))
    .catch((error) => process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })))
    .finally(() => process.exit(0));
}
