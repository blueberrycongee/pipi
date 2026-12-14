// Library form of pipi's fast, non-intrusive coding-agent probe.
// Never triggers browser OAuth popups or project hooks.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentDirPath, childEnv, execBinary, pipiStateDir, readAuthStore, resolveAgentApiKey, resolveBinary } from "./env-paths.mjs";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Agents report a single honest pre-connect entry: the engine's own default.
// Real catalogs are adopted at runtime (ACP `models`/`configOptions`), never fabricated.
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

async function readVersion(bin, args = ["--version"]) {
  try {
    const { stdout, stderr } = await execBinary(bin, args, { env: childEnv(), timeout: 2500 });
    const line = (stdout || stderr || "").trim().split("\n")[0]?.trim() || "";
    return line.slice(0, 80);
  } catch {
    return undefined;
  }
}

// `--version` on every installed agent is a boot-time burst of CLI spawns whose
// answer only changes when the binary does: the last result is kept per binary
// path, keyed by (size, mtimeMs), at `<pipi-state-dir>/pipi-probe-cache.json`.
const probeCachePath = () => path.join(pipiStateDir(), "pipi-probe-cache.json");

async function loadProbeCache() {
  try {
    const parsed = JSON.parse(await fsp.readFile(probeCachePath(), "utf8"));
    if (parsed?.version === 1 && parsed.bins && typeof parsed.bins === "object") return parsed.bins;
  } catch {}
  return {};
}

async function saveProbeCache(bins) {
  const target = probeCachePath();
  const tmp = `${target}.tmp.${process.pid}`;
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, bins }), { mode: 0o600 });
    await fsp.rename(tmp, target);
  } catch {}
}

const probeCache = await loadProbeCache();
let probeCacheDirty = false;

/** Drops cached `--version` output for one binary (or all binaries) so the next probe re-executes `--version`. */
export function invalidateVersionCache(bin) {
  if (typeof bin === "string" && bin) {
    if (bin in probeCache) {
      delete probeCache[bin];
      probeCacheDirty = true;
    }
    return;
  }
  for (const key of Object.keys(probeCache)) {
    delete probeCache[key];
    probeCacheDirty = true;
  }
}

/** `bin`'s version line — the cached one while the binary's (size, mtime) stands. */
export async function versionFor(bin, { bypassCache = false } = {}) {
  const stat = fs.existsSync(bin) ? fs.statSync(bin) : undefined;
  if (!stat) return undefined;
  if (!bypassCache) {
    const hit = probeCache[bin];
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.version;
  }
  const version = await readVersion(bin);
  probeCache[bin] = { size: stat.size, mtimeMs: stat.mtimeMs, version };
  probeCacheDirty = true;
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

async function probeBuiltin(spec, overrides = {}) {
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
  const version = spec.skipVersion || binBase === "agy_acp_server" || binBase === "muse-acp" ? undefined : await versionFor(resolved);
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
  const results = await Promise.all([
    ...SPECS.map((spec) => probeBuiltin(spec, overrides)),
    ...customAgents.map(async (custom) => {
      const enabled = overrides[custom.id]?.enabled !== false;
      const dist = custom.distribution || "binary";
      const launcher = dist === "npx" ? "npx" : dist === "uvx" ? "uvx" : custom.command;
      const resolved = resolveBinary(launcher);
      const version = resolved && dist === "binary" ? await versionFor(resolved).catch(() => undefined) : undefined;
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
  if (probeCacheDirty) await saveProbeCache(probeCache);
  return results;
}
