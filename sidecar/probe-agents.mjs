// Fast, non-intrusive probe of built-in and custom external coding agents:
//
//   node sidecar/probe-agents.mjs [json-payload]
//
// Never triggers browser OAuth popups or project hooks.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentDirPath, childEnv, execBinary, readAuthStore, resolveAgentApiKey, resolveBinary } from "./env-paths.mjs";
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
// path, keyed by (size, mtimeMs), at `<agent-dir>/pipi-probe-cache.json`.
const probeCachePath = () => path.join(agentDirPath(), "pipi-probe-cache.json");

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
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, bins }), { mode: 0o600 });
    await fsp.rename(tmp, target);
  } catch {}
}

const probeCache = await loadProbeCache();
let probeCacheDirty = false;

/** `bin`'s version line — the cached one while the binary's (size, mtime) stands. */
async function versionFor(bin) {
  const stat = fs.existsSync(bin) ? fs.statSync(bin) : undefined;
  if (!stat) return undefined;
  const hit = probeCache[bin];
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.version;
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
  const key = resolveAgentApiKey("codex", "OPENAI_API_KEY");
  if (key) return key.source === "auth" ? "API key saved" : "OPENAI_API_KEY in env";
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  if (fs.existsSync(path.join(codexHome, "auth.json"))) return "Signed in (~/.codex/auth.json)";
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

function checkGenericAuth(id, envVar, configDir) {
  return () => {
    const key = envVar ? resolveAgentApiKey(id, envVar) : undefined;
    if (key) return key.source === "auth" ? "API key saved" : `${envVar} in env`;
    if (configDir && fs.existsSync(configDir)) return "Signed in";
    return "CLI ready";
  };
}

let input = { overrides: {}, customAgents: [] };
if (process.argv[2]) {
  try {
    input = { ...input, ...JSON.parse(process.argv[2]) };
  } catch {}
}

const overrides = input.overrides || {};
const customAgents = Array.isArray(input.customAgents) ? input.customAgents : [];

/** The install snippet this machine's native shell can run. */
function platformInstallCommand(spec) {
  return process.platform === "win32" ? spec.installCommandWindows || spec.installCommand : spec.installCommand;
}

const SPECS = [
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
    description: "OpenAI's Codex CLI agent (uses your ChatGPT sign-in or OPENAI_API_KEY).",
    models: defaultModelEntry("codex", "Codex"),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    envVar: "OPENAI_API_KEY",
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
    envVar: "AMP_API_KEY",
    installCommand: "npm install -g amp-acp",
    docsUrl: "https://github.com/tao12345666333/amp-acp",
    category: "acp",
    authFn: checkGenericAuth("amp", "AMP_API_KEY", path.join(os.homedir(), ".config", "amp")),
  },
];

async function probeBuiltin(spec) {
  const enabled = overrides[spec.id]?.enabled !== false;
  const hasApiKey = spec.envVar ? !!resolveAgentApiKey(spec.id, spec.envVar) : false;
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
  const version = spec.skipVersion || binBase === "agy_acp_server" ? undefined : await versionFor(resolved);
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

const results = await Promise.all([
  ...SPECS.map((spec) => probeBuiltin(spec)),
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

process.stdout.write(JSON.stringify(results));
if (probeCacheDirty) await saveProbeCache(probeCache);
