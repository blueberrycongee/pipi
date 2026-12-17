import { platform } from "nsh";
import type { Model } from "../pi/protocol";
import type {
  AgentDriver,
  AgentHarnessStatus,
  AgentOverride,
  AgentProtocol,
  CustomAgentConfig,
  RuntimeMode,
} from "./types";

/** Built-in coding agent harnesses known to pipi out of the box (no manual setup required). */
export interface BuiltinAgentSpec {
  id: string;
  name: string;
  driver: AgentDriver;
  protocol: AgentProtocol;
  binary: string;
  /** Optional alternate executable names probed in order if `binary` is absent. */
  fallbackBinaries?: readonly string[];
  /** Built-in stdio ACP launch flags when `driver === "acp"`. */
  acpArgs?: readonly string[];
  descriptionEn: string;
  descriptionZh: string;
  supportedRuntimeModes: RuntimeMode[];
  supportsResume?: boolean;
  defaultModels: Model[];
  /** Primary API key environment variable (also injectable via `<agent-dir>/auth.json`). */
  envVar?: string;
  /** One-click shell install snippet shown when the CLI is not yet installed (macOS/Linux, or every OS when no Windows variant is needed). */
  installCommand?: string;
  /** PowerShell install snippet shown on Windows when `installCommand` is POSIX-only. */
  installCommandWindows?: string;
  /** Official CLI / ACP documentation URL. */
  docsUrl?: string;
  category: "featured" | "acp";
}

/** The install snippet a platform can paste into its native shell. */
export function installCommandFor(
  spec: Pick<BuiltinAgentSpec, "installCommand" | "installCommandWindows">,
  os: string = platform.os,
): string | undefined {
  return os === "windows" ? spec.installCommandWindows ?? spec.installCommand : spec.installCommand;
}

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function makeModel(provider: string, id: string, name: string, image = true, cost = zeroCost): Model {
  return {
    id,
    name,
    api: provider,
    provider,
    reasoning: true,
    input: image ? ["text", "image"] : ["text"],
    cost,
  };
}

/**
 * A harness's only honest pre-connect model: "whatever the engine itself is
 * configured to use". Real model catalogs are discovered at runtime — ACP
 * agents advertise them on `session/new` (`models.availableModels` or
 * Devin-style `configOptions`), and CLI drivers take an explicit model via
 * `extraArgs`. No fabricated lists.
 */
function defaultEngineModels(provider: string, name: string): Model[] {
  const model = makeModel(provider, "default", `${name} Default`, false);
  model.reasoning = false;
  return [model];
}

export const BUILTIN_AGENTS: readonly BuiltinAgentSpec[] = [
  {
    id: "pi",
    name: "Pi",
    driver: "pi",
    protocol: "rpc",
    binary: "pi",
    descriptionEn: "Pi coding agent over its native JSONL RPC — shares your Pi providers, sessions, and extensions.",
    descriptionZh: "Pi 编码智能体，通过原生 JSONL RPC 驱动，复用你本机的 Pi 提供商、会话与扩展。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: [],
    installCommand: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
    docsUrl: "https://pi.dev",
    category: "featured",
  },
  {
    id: "claude",
    name: "Claude Code",
    driver: "claude",
    protocol: "cli",
    binary: "claude",
    descriptionEn: "Anthropic's Claude Code CLI agent (uses your Claude subscription or ANTHROPIC_API_KEY).",
    descriptionZh: "Anthropic 官方 Claude Code 智能体（复用本地订阅登录或 API 密钥）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("claude-code", "Claude Code"),
    envVar: "ANTHROPIC_API_KEY",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    docsUrl: "https://code.claude.com/docs/en/setup",
    category: "featured",
  },
  {
    id: "codex",
    name: "Codex",
    driver: "codex",
    protocol: "cli",
    binary: "codex",
    descriptionEn: "OpenAI's Codex coding agent driven natively via `codex app-server` (uses ChatGPT sign-in or CODEX_API_KEY / OPENAI_API_KEY).",
    descriptionZh: "OpenAI 官方 Codex 编码智能体，通过原生 `codex app-server` 驱动（支持 ChatGPT 登录或 API 密钥）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("codex", "Codex"),
    envVar: "OPENAI_API_KEY",
    installCommand: "npm install -g @openai/codex",
    docsUrl: "https://developers.openai.com/codex/cli",
    category: "featured",
  },
  {
    id: "devin",
    name: "Devin",
    driver: "acp",
    protocol: "acp",
    binary: "devin",
    acpArgs: ["acp"],
    descriptionEn: "Cognition's Devin coding engineer driven natively over ACP (`devin acp`).",
    descriptionZh: "Cognition 官方 Devin 研发智能体，通过原生 ACP 协议（`devin acp`）开箱即用。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("devin", "Devin"),
    envVar: "DEVIN_API_KEY",
    installCommand: "curl -fsSL https://cli.devin.ai/install.sh | sh",
    installCommandWindows: "irm https://static.devin.ai/cli/setup.ps1 | iex",
    docsUrl: "https://docs.devin.ai/cli",
    category: "featured",
  },
  {
    id: "cursor",
    name: "Cursor",
    driver: "cursor",
    protocol: "cli",
    binary: "cursor-agent",
    descriptionEn: "Cursor CLI coding agent (`cursor-agent`) driven over stream-json.",
    descriptionZh: "Cursor 官方 CLI 编码智能体（`cursor-agent`），通过流式 JSON 驱动。",
    supportedRuntimeModes: ["approval-required", "full-access"],
    defaultModels: defaultEngineModels("cursor", "Cursor"),
    envVar: "CURSOR_API_KEY",
    installCommand: "curl https://cursor.com/install -fsS | bash",
    installCommandWindows: "irm 'https://cursor.com/install?win32=true' | iex",
    docsUrl: "https://cursor.com/docs/cli/acp",
    category: "featured",
  },
  {
    id: "opencode",
    name: "OpenCode",
    driver: "opencode",
    protocol: "cli",
    binary: "opencode",
    descriptionEn: "OpenCode terminal coding agent driven over JSON event stream.",
    descriptionZh: "OpenCode 开源终端编码智能体，通过 JSON 事件流驱动。",
    supportedRuntimeModes: ["auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("opencode", "OpenCode"),
    envVar: "OPENCODE_API_KEY",
    installCommand: "npm install -g opencode-ai",
    docsUrl: "https://opencode.ai/docs",
    category: "featured",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    driver: "acp",
    protocol: "acp",
    binary: "gemini",
    acpArgs: ["--experimental-acp"],
    descriptionEn: "Google's Gemini CLI coding agent connected over native ACP stdio.",
    descriptionZh: "Google 官方 Gemini CLI 编码智能体，通过原生 ACP 接入。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("gemini", "Gemini CLI"),
    envVar: "GEMINI_API_KEY",
    installCommand: "npm install -g @google/gemini-cli",
    docsUrl: "https://github.com/google-gemini/gemini-cli",
    category: "featured",
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    driver: "acp",
    protocol: "acp",
    binary: "copilot",
    acpArgs: ["--acp"],
    descriptionEn: "GitHub Copilot CLI agent (`copilot --acp`) using your Copilot subscription.",
    descriptionZh: "GitHub Copilot 官方 CLI 智能体（`copilot --acp`），复用 Copilot 订阅。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("copilot", "GitHub Copilot"),
    envVar: "COPILOT_GITHUB_TOKEN",
    installCommand: "npm install -g @github/copilot",
    docsUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli",
    category: "featured",
  },
  {
    id: "grok",
    name: "Grok",
    driver: "acp",
    protocol: "acp",
    binary: "grok",
    acpArgs: ["--no-auto-update", "agent", "--no-leader", "stdio"],
    descriptionEn: "xAI's Grok coding agent CLI driven over stdio agent protocol.",
    descriptionZh: "xAI 官方 Grok 编码智能体 CLI，通过 stdio 协议驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("grok", "Grok"),
    envVar: "XAI_API_KEY",
    installCommand: "npm install -g @xai-org/grok",
    docsUrl: "https://docs.x.ai",
    category: "acp",
  },
  {
    id: "goose",
    name: "Goose",
    driver: "acp",
    protocol: "acp",
    binary: "goose",
    acpArgs: ["acp"],
    descriptionEn: "Block's open-source Goose engineering agent (`goose acp`).",
    descriptionZh: "Block 开源 Goose 工程智能体（`goose acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("goose", "Goose"),
    installCommand: "brew install block-goose-cli",
    installCommandWindows: "Invoke-WebRequest -Uri \"https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1\" -OutFile \"download_cli.ps1\"; .\\download_cli.ps1",
    docsUrl: "https://block.github.io/goose/docs/quickstart",
    category: "acp",
  },
  {
    id: "kimi",
    name: "Kimi Code",
    driver: "acp",
    protocol: "acp",
    binary: "kimi",
    acpArgs: ["acp"],
    descriptionEn: "Moonshot AI's Kimi Code CLI coding agent (`kimi acp`).",
    descriptionZh: "月之暗面 Kimi Code 官方编码智能体（`kimi acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("kimi", "Kimi Code"),
    envVar: "MOONSHOT_API_KEY",
    installCommand: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
    installCommandWindows: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
    docsUrl: "https://github.com/MoonshotAI/kimi-code",
    category: "acp",
  },
  {
    id: "qwen",
    name: "Qwen Code",
    driver: "acp",
    protocol: "acp",
    binary: "qwen",
    acpArgs: ["--acp"],
    descriptionEn: "Alibaba Qwen Code CLI coding agent (`qwen --acp`).",
    descriptionZh: "通义千问 Qwen Code 官方编码智能体（`qwen --acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("qwen", "Qwen Code"),
    envVar: "DASHSCOPE_API_KEY",
    installCommand: "npm install -g @qwen-code/qwen-code",
    docsUrl: "https://github.com/QwenLM/qwen-code",
    category: "acp",
  },
  {
    id: "minimax",
    name: "MiniMax Code",
    driver: "acp",
    protocol: "acp",
    binary: "mcode",
    fallbackBinaries: ["minimax-code"],
    acpArgs: ["acp"],
    descriptionEn: "MiniMax Code CLI coding agent (`mcode acp`).",
    descriptionZh: "MiniMax Code 官方编码智能体（`mcode acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("minimax", "MiniMax Code"),
    envVar: "MINIMAX_API_KEY",
    installCommand: "npm install -g @minimax-ai/code",
    docsUrl: "https://code.minimax.io/docs/cli/quick-start",
    category: "acp",
  },
  {
    id: "qoder",
    name: "Qoder CLI",
    driver: "acp",
    protocol: "acp",
    binary: "qodercli",
    fallbackBinaries: ["qoder"],
    acpArgs: ["--acp"],
    descriptionEn: "Qoder CLI coding agent (`qodercli --acp`, or `qoder --acp`).",
    descriptionZh: "Qoder 官方 CLI 编码智能体（`qodercli --acp`，或 `qoder --acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("qoder", "Qoder CLI"),
    envVar: "QODER_PERSONAL_ACCESS_TOKEN",
    installCommand: "curl -fsSL https://qoder.com/install | bash",
    installCommandWindows: "irm https://qoder.com/install.ps1 | iex",
    docsUrl: "https://docs.qoder.com/cli/acp",
    category: "acp",
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    driver: "acp",
    protocol: "acp",
    binary: "dsh",
    acpArgs: ["--profile", "acp"],
    descriptionEn: "DeepSeek Harness CLI coding agent (`dsh --profile acp`).",
    descriptionZh: "DeepSeek Harness 编码智能体（`dsh --profile acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("dsh", "DeepSeek Harness"),
    envVar: "DEEPSEEK_API_KEY",
    installCommand: "npm install -g @deepseek-ai/dsh",
    docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
    category: "acp",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    driver: "acp",
    protocol: "acp",
    binary: "agy",
    fallbackBinaries: ["agy_acp_server"],
    acpArgs: ["acp", "--process-per-session"],
    descriptionEn: "Google Antigravity agent harness (`agy acp --process-per-session` / `agy_acp_server`).",
    descriptionZh: "Google Antigravity 编码智能体（`agy acp --process-per-session` / `agy_acp_server`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("antigravity", "Antigravity"),
    docsUrl: "https://antigravity.google/docs",
    category: "acp",
  },
  {
    id: "hermes",
    name: "Hermes",
    driver: "acp",
    protocol: "acp",
    binary: "hermes",
    acpArgs: ["acp"],
    descriptionEn: "Nous Research's Hermes autonomous coding agent (`hermes acp`).",
    descriptionZh: "Nous Research Hermes 自主研发智能体（`hermes acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("hermes", "Hermes"),
    docsUrl: "https://hermes-agent.nousresearch.com/docs/user-guide/features/acp",
    category: "acp",
  },
  {
    id: "kiro",
    name: "Kiro",
    driver: "acp",
    protocol: "acp",
    binary: "kiro-cli",
    fallbackBinaries: ["kiro"],
    acpArgs: ["acp"],
    descriptionEn: "AWS Kiro spec-driven coding agent (`kiro-cli acp`).",
    descriptionZh: "AWS Kiro 规范驱动编码智能体（`kiro-cli acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("kiro", "Kiro"),
    docsUrl: "https://kiro.dev/cli",
    category: "acp",
  },
  {
    id: "droid",
    name: "Factory Droid",
    driver: "acp",
    protocol: "acp",
    binary: "droid",
    acpArgs: ["acp"],
    descriptionEn: "Factory's Droid software engineering agent (`droid acp`).",
    descriptionZh: "Factory Droid 软件工程智能体（`droid acp`）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("droid", "Factory Droid"),
    envVar: "FACTORY_API_KEY",
    installCommand: "curl -fsSL https://app.factory.ai/cli | sh",
    installCommandWindows: "irm https://app.factory.ai/cli/windows | iex",
    docsUrl: "https://docs.factory.ai/cli",
    category: "acp",
  },
  {
    id: "amp",
    name: "Amp",
    driver: "acp",
    protocol: "acp",
    binary: "amp-acp",
    acpArgs: [],
    descriptionEn: "Sourcegraph's Amp frontier coding agent via the `amp-acp` ACP adapter.",
    descriptionZh: "Sourcegraph Amp 编码智能体（经 `amp-acp` ACP 适配器）。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("amp", "Amp"),
    envVar: "AMP_API_KEY",
    installCommand: "npm install -g amp-acp",
    docsUrl: "https://github.com/tao12345666333/amp-acp",
    category: "acp",
  },
  {
    id: "cline",
    name: "Cline",
    driver: "acp",
    protocol: "acp",
    binary: "cline",
    acpArgs: ["--acp"],
    descriptionEn: "Cline autonomous coding agent CLI driven natively over ACP (`cline --acp`).",
    descriptionZh: "Cline 自主编程智能体 CLI，通过原生 ACP 协议（`cline --acp`）驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsResume: true,
    defaultModels: defaultEngineModels("cline", "Cline"),
    envVar: "CLINE_API_KEY",
    installCommand: "npm install -g cline",
    docsUrl: "https://cline.bot/cli",
    category: "acp",
  },
  {
    id: "muse",
    name: "Muse Code",
    driver: "acp",
    protocol: "acp",
    binary: "muse",
    fallbackBinaries: ["muse-acp"],
    acpArgs: ["acp"],
    descriptionEn: "Meta's Muse Code terminal coding agent driven over ACP (`muse acp`).",
    descriptionZh: "Meta 官方 Muse Code 终端编程智能体，通过 ACP 协议（`muse acp`）驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("muse", "Muse Code"),
    envVar: "META_API_KEY",
    installCommand: "curl -fsSL https://dev.meta.ai/install.sh | bash",
    installCommandWindows: "irm https://dev.meta.ai/install.ps1 | iex",
    docsUrl: "https://dev.meta.ai/docs/muse-code",
    category: "acp",
  },
  {
    id: "fx",
    name: "fx",
    driver: "acp",
    protocol: "acp",
    binary: "fx",
    acpArgs: ["acp"],
    descriptionEn: "Vercel Labs' minimal native coding agent CLI driven over ACP (`fx acp`).",
    descriptionZh: "Vercel Labs 极简原生编程智能体 CLI，通过 ACP 协议（`fx acp`）驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("fx", "fx"),
    envVar: "AI_GATEWAY_API_KEY",
    installCommand: "curl -fsSL https://fx.sh/setup.sh | bash",
    docsUrl: "https://github.com/vercel-labs/fx",
    category: "acp",
  },
  {
    id: "omp",
    name: "Oh My Pi",
    driver: "acp",
    protocol: "acp",
    binary: "omp",
    acpArgs: ["acp"],
    descriptionEn: "Oh My Pi terminal coding agent driven natively over ACP (`omp acp`).",
    descriptionZh: "Oh My Pi 终端编程智能体，通过原生 ACP 协议（`omp acp`）驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("omp", "Oh My Pi"),
    installCommand: "curl -fsSL https://omp.sh/install | sh",
    installCommandWindows: "irm https://omp.sh/install.ps1 | iex",
    docsUrl: "https://github.com/can1357/oh-my-pi",
    category: "acp",
  },
  {
    id: "vibe",
    name: "Mistral Vibe",
    driver: "acp",
    protocol: "acp",
    binary: "vibe-acp",
    acpArgs: [],
    descriptionEn: "Mistral's open-source Vibe coding assistant over its native ACP server (`vibe-acp`).",
    descriptionZh: "Mistral 开源 Vibe 编程助手，通过原生 ACP 服务（`vibe-acp`）接入。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("vibe", "Mistral Vibe"),
    envVar: "MISTRAL_API_KEY",
    installCommand: "curl -LsSf https://mistral.ai/vibe/install.sh | bash",
    installCommandWindows: "uv tool install mistral-vibe",
    docsUrl: "https://github.com/mistralai/mistral-vibe",
    category: "acp",
  },
  {
    id: "auggie",
    name: "Auggie",
    driver: "acp",
    protocol: "acp",
    binary: "auggie",
    acpArgs: ["--acp"],
    descriptionEn: "Augment Code's Auggie CLI coding agent driven natively over ACP (`auggie --acp`).",
    descriptionZh: "Augment Code 官方 Auggie CLI 编程智能体，通过原生 ACP（`auggie --acp`）驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("auggie", "Auggie"),
    envVar: "AUGMENT_SESSION_AUTH",
    installCommand: "npm install -g @augmentcode/auggie",
    docsUrl: "https://docs.augmentcode.com/cli/overview",
    category: "acp",
  },
  {
    id: "junie",
    name: "JetBrains Junie",
    driver: "acp",
    protocol: "acp",
    binary: "junie",
    acpArgs: ["--acp=true"],
    descriptionEn: "JetBrains Junie AI coding agent CLI driven natively over ACP (`junie --acp=true`).",
    descriptionZh: "JetBrains 官方 Junie 编程智能体 CLI，通过原生 ACP（`junie --acp=true`）驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("junie", "JetBrains Junie"),
    envVar: "JUNIE_API_KEY",
    installCommand: "curl -fsSL https://junie.jetbrains.com/install.sh | bash",
    installCommandWindows: "irm https://junie.jetbrains.com/install.ps1 | iex",
    docsUrl: "https://junie.jetbrains.com",
    category: "acp",
  },
  {
    id: "kilo",
    name: "Kilo Code",
    driver: "acp",
    protocol: "acp",
    binary: "kilo",
    fallbackBinaries: ["kilocode"],
    acpArgs: ["acp"],
    descriptionEn: "Kilo Code open-source coding agent CLI driven natively over ACP (`kilo acp`).",
    descriptionZh: "Kilo Code 开源编程智能体 CLI，通过原生 ACP 协议（`kilo acp`）驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("kilo", "Kilo Code"),
    envVar: "KILO_API_KEY",
    installCommand: "npm install -g @kilocode/cli",
    docsUrl: "https://kilo.ai/docs/cli",
    category: "acp",
  },
  {
    id: "openhands",
    name: "OpenHands",
    driver: "acp",
    protocol: "acp",
    binary: "openhands",
    acpArgs: ["acp"],
    descriptionEn: "OpenHands open-source coding agent CLI driven natively over ACP (`openhands acp`).",
    descriptionZh: "OpenHands 开源编程智能体 CLI，通过原生 ACP 协议（`openhands acp`）驱动。",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    defaultModels: defaultEngineModels("openhands", "OpenHands"),
    envVar: "LLM_API_KEY",
    installCommand: "uv tool install openhands --python 3.12",
    docsUrl: "https://docs.openhands.dev/openhands/usage/cli/acp",
    category: "acp",
  },
];

export function builtinAgentSpec(id: string): BuiltinAgentSpec | undefined {
  return BUILTIN_AGENTS.find((spec) => spec.id === id);
}

export function acpDefaultModel(custom: CustomAgentConfig): Model {
  const id = custom.defaultModel || "default";
  return {
    id,
    name: custom.defaultModel || `${custom.name} Default`,
    api: "acp",
    provider: custom.id,
    reasoning: true,
    input: ["text"],
    cost: zeroCost,
  };
}

/** Fallback catalog before `probe-agents.mjs` finishes or in offline environments. */
export function defaultAgentStatuses(
  customs: readonly CustomAgentConfig[] = [],
  overrides: Record<string, AgentOverride> = {},
): AgentHarnessStatus[] {
  const builtins: AgentHarnessStatus[] = BUILTIN_AGENTS.map((spec) => ({
    id: spec.id,
    name: spec.name,
    driver: spec.driver,
    protocol: spec.protocol,
    description: spec.descriptionEn,
    available: false,
    enabled: overrides[spec.id]?.enabled !== false,
    binaryPath: undefined,
    statusText: "Checking…",
    models: spec.defaultModels,
    supportedRuntimeModes: spec.supportedRuntimeModes,
    supportsWorktree: true,
    supportsResume: !!spec.supportsResume,
    envVar: spec.envVar,
    installCommand: installCommandFor(spec),
    docsUrl: spec.docsUrl,
    category: spec.category,
  }));
  const customStatuses: AgentHarnessStatus[] = customs.map((custom) => ({
    id: custom.id,
    name: custom.name,
    driver: "acp",
    protocol: "acp",
    description: `${custom.command} ${custom.args.join(" ")}`.trim(),
    available: true,
    enabled: overrides[custom.id]?.enabled !== false,
    binaryPath: custom.command,
    statusText: "ACP command",
    models: [acpDefaultModel(custom)],
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    supportsWorktree: true,
    supportsResume: false,
    isCustom: true,
    envVar: custom.envVar,
    category: "custom",
  }));
  return [...builtins, ...customStatuses];
}

// ── Runtime Mode Ceiling ─────────────────────────────────────────────────────

export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "full-access":
      return 2;
  }
}

/**
 * Resolves the runtime permission mode for a child session:
 * - `"inherit"` or `undefined` inherits `parentMode` (clamped to what the target offers).
 * - Explicit escalation above `parentMode` throws an error (`runtime_mode_escalation_denied`).
 * Mirrored by `clampMode` in `sidecar/pipi-daemon.mjs`, which enforces it at session_start.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested?: RuntimeMode | "inherit",
  supported?: readonly RuntimeMode[],
): RuntimeMode {
  const inherited = requested === undefined || requested === "inherit";
  const candidate = inherited ? parentMode : requested;
  if (runtimeModeRank(candidate) > runtimeModeRank(parentMode)) {
    throw new Error(`Child runtime mode "${candidate}" cannot escalate above parent mode "${parentMode}".`);
  }
  if (!supported || supported.length === 0 || supported.includes(candidate)) {
    return candidate;
  }
  if (!inherited) {
    throw new Error(`Target agent does not support runtime mode "${candidate}". Supported: ${supported.join(", ")}.`);
  }
  const allowed = supported
    .filter((m) => runtimeModeRank(m) <= runtimeModeRank(candidate))
    .sort((a, b) => runtimeModeRank(b) - runtimeModeRank(a));
  return allowed[0] ?? "approval-required";
}

/**
 * Built-in agent IDs with an authoritative CLI update specification in `sidecar/agent-updates.mjs` (`AGENT_UPDATE_SPECS`).
 * Strict parity is verified in `sidecar/agent-updates.test.mjs`.
 */
export const CLI_UPDATE_SUPPORTED_AGENT_IDS: readonly string[] = [
  "auggie",
  "claude",
  "cline",
  "codex",
  "copilot",
  "devin",
  "dsh",
  "gemini",
  "goose",
  "grok",
  "kilo",
  "minimax",
  "omp",
  "opencode",
  "pi",
  "qwen",
] as const;

const CLI_UPDATE_SUPPORTED_SET = new Set<string>(CLI_UPDATE_SUPPORTED_AGENT_IDS);

export function supportsAgentCliUpdates(agentId: string | undefined): boolean {
  return Boolean(agentId && CLI_UPDATE_SUPPORTED_SET.has(agentId));
}

