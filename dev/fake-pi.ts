import * as fs from "fs/promises";
import { platform, Storage } from "nsh";
import { acpDefaultModel, builtinAgentSpec, defaultAgentStatuses } from "../agents/catalog";
import type { AcpRegistryResult, AgentCliUpdateInfo, AgentHarnessStatus, CustomAgentConfig, RuntimeMode, WorktreeInfo } from "../agents/types";
import { splitDocMessage, titleWords } from "../lib/doc-wire";
import type { DiscoveredBot } from "../lib/bot-import";
import type { EditorInfo } from "../lib/editors";
import type { Exit, Transport } from "../pi/client";
import type {
  AgentCatalog,
  DaemonAttachSpec,
  DaemonCallbacks,
  DaemonClient,
  DaemonSession,
  GroupMessage,
  GroupRecord,
  MemoryForgetResult,
  MemoryListInput,
  MemoryListResult,
  MemoryRecord,
  MemoryRememberInput,
  MemoryRememberResult,
  PersonaImportInput,
  PersonaPresetAdoptInput,
  SessionLineageSegment,
} from "../pi/daemon";
import { extendSessionLineage, sanitizeSessionLineage } from "../sidecar/session-lineage-core.mjs";
import { channelTypeForPreset, RADAR_TOPIC_PACKS, SOURCE_FILE_EXTENSIONS, visiblePersonaPresets, type PresetProbeResult } from "../lib/persona-presets";
import type { AgentMessage, ExtensionUiForm, HistoryWatermark, ImageContent, Model, SessionModelConfig, SessionState } from "../pi/protocol";
import type { SessionSummary } from "../pi/sessions";
import type { Trigger, TriggerEvent, TriggerInput, TriggersSnapshot, TriggerSource, TriggerTestMode, TriggerTestResult } from "../pi/triggers";
import type { UsageHour, UsageSlice, UsageStats } from "../pi/usage";
import type { Backend } from "../store/backend";

/**
 * A scripted Pi for headless tests and the design harness: a `Backend` whose
 * transport answers RPC commands from memory and plays a short run when
 * prompted, in the record shapes Pi's event docs define. No process, no disk.
 */
/** Test-only handle into the scripted daemon registry, so harness steps can imitate an outside daemon push. */
export const fakeDaemonHarness: {
  updateSession?: (id: string, patch: Partial<DaemonSession>) => boolean;
  lifecycle: {
    stopAllCalls: number;
    shutdownIfIdleCalls: number;
    shutdownNowCalls: number;
  };
} = {
  lifecycle: {
    stopAllCalls: 0,
    shutdownIfIdleCalls: 0,
    shutdownNowCalls: 0,
  },
};
/** The scripted Mac's music (`FakeOptions.musicPlaying`): turn it on or off, and count the probes that read it. */
export const fakeAudioHarness: { setPlaying?: (playing: boolean) => void; probes: number } = { probes: 0 };
/** How many times the scripted ACP registry was read: Settings must stay lazy until its panel opens. */
export const fakeAcpRegistryHarness: { calls: number } = { calls: 0 };
export const fakeAppUpdateHarness: {
  checkCalls: number;
  downloadCalls: number;
  installCalls: number;
  installOnQuitCalls: number;
} = {
  checkCalls: 0,
  downloadCalls: 0,
  installCalls: 0,
  installOnQuitCalls: 0,
};
export const fakeAgentCliUpdatesHarness: {
  checkCalls: number;
  upgradeCalls: number;
  skipped: Record<string, string>;
  ignored: string[];
} = {
  checkCalls: 0,
  upgradeCalls: 0,
  skipped: {},
  ignored: [],
};

export interface FakeOptions {
  /** No provider is connected: no models, as a fresh install. */
  noModels?: boolean;
  /** Pi fails to start. */
  failStart?: boolean;
  /** Messages of the session that is open at the start. */
  history?: AgentMessage[];
  sessions?: SessionSummary[];
  /** Per-workspace saved sessions for multi-project sidebar testing. */
  workspaceSessions?: Record<string, SessionSummary[]>;
  /**
   * Initial daemon session records to seed before connect (e.g. failed or interrupted
   * background sessions). A record may carry `pendingDialogs` — the requests a blocked
   * session is waiting on — which the fake daemon replays on attach, as the real one does.
   */
  daemonSessions?: Array<DaemonSession & { pendingDialogs?: Record<string, unknown>[] }>;
  /** Daemon sessions the registry holds but never pushes at connect: the UI's mirror must catch up by other means. */
  unannouncedDaemonSessions?: DaemonSession[];
  /** What the daemon's read-only `workspace_health` probe reports for the sidebar's folder list. */
  workspaceHealth?: { missingWorkspaces?: string[]; ephemeralWorkspaces?: string[]; staleSessionIds?: string[] };
  legacyPersonaDaemon?: boolean;
  /** Number of `shutdownNow` calls that should fail (return false) before succeeding. */
  shutdownNowFailCount?: number;
  /** Delay in ms before `shutdownNow` settles (to exercise bounded timeout and `exitPrompting` races). */
  shutdownNowDelay?: number;
  /** Skip exposing `connectDaemon` on the fake backend (simulates a session with no live daemon). */
  noDaemon?: boolean;
  /** The automations the daemon already runs, and the events its ledger holds (`pausedAll`, `webhookPort` too). */
  triggers?: Partial<TriggersSnapshot>;
  /** Durable Super Agent memory rows seeded before connect; missing row fields take the daemon's defaults. */
  memories?: Array<Partial<MemoryRecord> & { id: string; content: string }>;
  /** Folder path returned when `pickFolder` is called. */
  pickedFolder?: string;
  /** Image path returned when `pickImage` is called. */
  pickedImage?: string;
  /** File path returned when `pickFile` is called. */
  pickedFile?: string;
  /** Destination path returned when `pickSaveFile` is called. */
  pickedSaveFile?: string;
  /** The editors "installed" on the machine, as `probeEditors` finds them. */
  editors?: EditorInfo[];
  /** The bots the discovery scan finds on this machine, in the shape `sidecar/discover-bots.mjs` prints. */
  discoveredBots?: DiscoveredBot[];
  /** What the official ACP registry answers, in the shape `sidecar/acp-registry.mjs` returns. */
  acpRegistry?: AcpRegistryResult;
  /** Scripted external agent CLI update results for UI & screenshot tests. */
  agentCliUpdates?: AgentCliUpdateInfo[];
  /** Agent ids whose scripted CLI upgrade should fail cleanly with fallback guidance. */
  agentCliUpgradeFailIds?: string[];
  /** Milliseconds a scripted CLI upgrade runs before settling (simulates streaming progress). */
  agentCliUpgradeDelay?: number;
  /** Milliseconds the bot scan takes, as a slow disk does (the guide's latch test). */
  botScanDelay?: number;
  /** Bot keys (`${source}:${sourceId}`) whose import fails, as a note that vanished mid-import does. */
  botImportFailIds?: string[];
  /** Scripted preset dependency probe facts (`gh` defaults installed/authenticated; a workspace named like a repo defaults to git). */
  presetProbe?: Partial<PresetProbeResult>;
  /** Preset ids whose adoption fails, as a partial automation write does. */
  presetAdoptFailIds?: string[];
  /** Records each adoption RPC for UI regression tests. */
  onPresetAdopt?: (input: PersonaPresetAdoptInput) => void;
  /** Makes the labelled kickoff send fail after adoption succeeds. */
  presetKickoffFail?: boolean;
  /** Told each time a file is opened outside the app: by which editor (`"system"` for the system's handler), and all opens so far. */
  onOpened?: (opens: { editor: string; path: string }[]) => void;
  /** The app's data folder (notes live in its `docs/`): a real, writable one for the tests that save. */
  dataDir?: string;
  /** Milliseconds between streamed records (0: all at once). */
  pace?: number;
  /** Milliseconds an agent takes to start and to load a saved session, as real CLIs do (0: at once). */
  startDelay?: number;
  /** Milliseconds a saved-session snapshot takes to read, as a large file or a busy disk does (0: at once). */
  snapshotDelay?: number;
  /** Milliseconds between a prompt and its run's first events (the wire latency a cloud agent adds before the echo). */
  runDelay?: number;
  /** Each saved session opens on a history of its own (its title asked, then answered) instead of the shared sample. */
  distinctHistories?: boolean;
  /** Each saved session's history ends on a reply longer than the window (`LONG_REPLY`): where a conversation lands shows. */
  longHistories?: boolean;
  /** Each saved session's history opens on turns that never got an answer: one a message was sent into, one stopped, one that failed. */
  cutHistories?: boolean;
  /** The reply a run streams: the answer text instead of `REPLY`/`STEPS_REPLY`. */
  reply?: string;
  /** Every `get_state`/`get_messages`/`get_entries` carries the daemon's history watermark, so a warm switch can hit it. */
  historyWatermark?: boolean;
  /** When set, `get_entries` returns only the trailing N user turns and sets `truncatedHead: true`. */
  tailTurns?: number;
  /**
   * The first `times` agent processes go away on their own `after` ms after
   * starting, as one whose input closed does: exit code 0, nothing on stderr.
   */
  dies?: { after: number; times: number };
  /** Only this many agent processes can start; one asked for after that fails as `failStart` does. */
  starts?: number;
  /** Harness control for agent probing: ids reported as installed (omitted means the standard Pi/Claude/Codex fixture). */
  availableAgentIds?: string[];
  /** Milliseconds the agent probe takes, as a cold PATH scan does. */
  probeDelay?: number;
  /** Seeded per-agent daemon catalogs pushed on `connectDaemon` (models, thinkingLevels, modelConfigs). */
  catalogs?: Record<string, AgentCatalog>;
  /** Groups the scripted daemon already holds, for headless group-chat tests. */
  groups?: GroupRecord[];
  /** Delayed catalogs pushed when `daemon.prewarm()` is requested for an agent (simulates cold-cache local probe). */
  prewarmCatalogs?: Record<string, { delayMs?: number; catalog: AgentCatalog }>;
  /** With remote access on, a phone of the account asks to be let in as the daemon starts. */
  accessRequest?: boolean;
  deliveryEchoImages?: number;
  /**
   * An app update for the checker to find: the card comes up on its own.
   * `rate` is the download's speed in bytes per ms; `unknownSize` streams
   * progress without a total, the indeterminate track. `package` offers it as
   * a signed code package too — the check should pick the package's small
   * `bytes`, not the archive's.
   */
  update?: {
    version?: string;
    notes?: string;
    canInstall?: boolean;
    appTranslocated?: boolean;
    bytes?: number;
    rate?: number;
    unknownSize?: boolean;
    shell?: boolean;
    package?: boolean;
    build?: number;
    failInstallOnQuit?: boolean;
    installOnQuitDelay?: number;
  };
  /** The machine can tell whether music plays (macOS's probe), and does: Pip's listening companion. Unset, there is no probe at all. */
  musicPlaying?: boolean | (() => boolean);
  /** Simulate an older daemon UsageStats payload without `rhythm`, `hourly`, or `daily[].sessions`. */
  usageLegacy?: boolean;
}

const MODELS: Model[] = [
  { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", api: "anthropic-messages", provider: "anthropic", reasoning: true, input: ["text", "image"], contextWindow: 200000, maxTokens: 16384, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", api: "anthropic-messages", provider: "anthropic", reasoning: true, input: ["text", "image"], contextWindow: 200000, maxTokens: 16384, cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } },
  { id: "gpt-5.1", name: "GPT-5.1", api: "openai-responses", provider: "openai", reasoning: true, input: ["text", "image"], contextWindow: 400000, maxTokens: 32768, cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 } },
  { id: "deepseek-chat", name: "DeepSeek Chat", api: "openai-completions", provider: "deepseek", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 8192, cost: { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 } },
];

const DAY = 86_400_000;
const dayKey = (back: number) => {
  const at = new Date(Date.now() - back * DAY);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
};
const tokens = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({ input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite });
const DELIVERY_ECHO_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/**
 * Usage as the scanner reports it from a machine with each kind of agent: Pi and
 * Claude Code name a cost, Codex reports tokens without one, Kimi reports nothing.
 */
function sampleUsage(legacy = false): UsageStats {
  const pi = tokens(41_200, 96_400, 3_812_000, 268_000);
  const claude = tokens(1_840, 38_600, 1_944_000, 121_500);
  const codex = tokens(212_000, 18_400, 1_506_000, 0);
  const allTokens = tokens(
    pi.input + claude.input + codex.input,
    pi.output + claude.output + codex.output,
    pi.cacheRead + claude.cacheRead + codex.cacheRead,
    pi.cacheWrite + claude.cacheWrite + codex.cacheWrite,
  );
  const dailySessionCounts = [2, 3, 2, 4, 5, 3, 4, 4];
  const allSlice: UsageSlice = {
    totals: {
      ...allTokens,
      reportedCost: 7.42,
      estimatedCost: 0.89,
      cost: 8.31,
      unpriced: 0,
      cacheSavings: 21.39,
      sessions: 31,
      userMessages: 148,
      assistantMessages: 612,
      toolCalls: 1_904,
    },
    agents: [
      { agentId: "pi", sessions: 17, messages: 498, tokens: pi, reportedCost: 4.31, estimatedCost: 0, cost: 4.31, unpriced: 0, cacheSavings: 10.29 },
      { agentId: "claude", sessions: 8, messages: 164, tokens: claude, reportedCost: 3.11, estimatedCost: 0, cost: 3.11, unpriced: 0, cacheSavings: 8.75 },
      { agentId: "codex", sessions: 4, messages: 86, tokens: codex, reportedCost: 0, estimatedCost: 0.89, cost: 0.89, unpriced: 0, cacheSavings: 2.35 },
      { agentId: "kimi", sessions: 2, messages: 12, tokens: tokens(0, 0, 0, 0), reportedCost: 0, estimatedCost: 0, cost: 0, unpriced: 0, cacheSavings: 0 },
    ],
    models: [
      { provider: "anthropic", model: "claude-sonnet-4-5", messages: 402, tokens: pi, reportedCost: 4.31, estimatedCost: 0, cost: 4.31, unpriced: 0, cacheSavings: 10.29 },
      { provider: "claude", model: "claude-opus-4-5", messages: 96, tokens: claude, reportedCost: 3.11, estimatedCost: 0, cost: 3.11, unpriced: 0, cacheSavings: 8.75 },
      { provider: "codex", model: "gpt-5.3-codex", messages: 52, tokens: codex, reportedCost: 0, estimatedCost: 0.89, cost: 0.89, unpriced: 0, cacheSavings: 2.35 },
      {
        provider: "antigravity",
        model: "gemini-pro-orchestrator-neon",
        messages: 14,
        tokens: tokens(18_000, 6_000, 240_000, 0),
        reportedCost: 0,
        estimatedCost: 0.18,
        cost: 0.18,
        unpriced: 0,
        cacheSavings: 0.68,
        pricing: { status: "priced", key: "gemini-4-neon", via: "alias" },
      },
      {
        provider: "devin",
        model: "swe-2-1-medium",
        messages: 9,
        tokens: tokens(12_000, 4_000, 160_000, 0),
        reportedCost: 0,
        estimatedCost: 0,
        cost: 0,
        unpriced: 176_000,
        cacheSavings: 0,
        pricing: { status: "no-public-price" },
      },
    ],
    daily: [9, 8, 6, 5, 4, 2, 1, 0].map((back, index) => {
      const reportedCost = 0.2 * (index + 1);
      const estimatedCost = index % 2 === 0 ? 0.05 * (index + 1) : 0;
      return {
        day: dayKey(back),
        tokens: Math.round((allTokens.total / 36) * (index + 1)),
        reportedCost,
        estimatedCost,
        cost: reportedCost + estimatedCost,
        ...(legacy ? {} : { sessions: dailySessionCounts[index] }),
      };
    }),
  };
  const todayTokens = tokens(12_000, 14_000, 420_000, 18_000);
  const hourlySeed: Record<number, { sessions: number; tokens: number; cost: number }> = {
    9: { sessions: 1, tokens: 40_000, cost: 0.14 },
    10: { sessions: 3, tokens: 160_000, cost: 0.55 },
    11: { sessions: 2, tokens: 120_000, cost: 0.41 },
    14: { sessions: 1, tokens: 44_000, cost: 0.15 },
    15: { sessions: 2, tokens: 100_000, cost: 0.35 },
  };
  const todayHourly: UsageHour[] = Array.from({ length: 24 }, (_, hour) => {
    const seed = hourlySeed[hour];
    return {
      hour,
      sessions: seed?.sessions ?? 0,
      tokens: seed?.tokens ?? 0,
      reportedCost: seed?.cost ?? 0,
      estimatedCost: 0,
      cost: seed?.cost ?? 0,
    };
  });
  const todaySlice: UsageSlice = {
    totals: {
      ...todayTokens,
      reportedCost: 1.6,
      estimatedCost: 0,
      cost: 1.6,
      unpriced: 0,
      cacheSavings: 1.13,
      sessions: 4,
      userMessages: 18,
      assistantMessages: 62,
      toolCalls: 140,
    },
    agents: [
      { agentId: "pi", sessions: 4, messages: 80, tokens: todayTokens, reportedCost: 1.6, estimatedCost: 0, cost: 1.6, unpriced: 0, cacheSavings: 1.13 },
    ],
    models: [
      { provider: "anthropic", model: "claude-sonnet-4-5", messages: 62, tokens: todayTokens, reportedCost: 1.6, estimatedCost: 0, cost: 1.6, unpriced: 0, cacheSavings: 1.13 },
    ],
    daily: [
      {
        day: dayKey(0),
        tokens: todayTokens.total,
        reportedCost: 1.6,
        estimatedCost: 0,
        cost: 1.6,
        ...(legacy ? {} : { sessions: 4 }),
      },
    ],
    ...(legacy ? {} : { hourly: todayHourly }),
  };
  const d7Slice: UsageSlice = {
    ...allSlice,
    daily: allSlice.daily.slice(-5),
  };
  const nowDate = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const fmtLocal = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const weekStart = fmtLocal(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - ((nowDate.getDay() + 6) % 7)));
  const monthStart = fmtLocal(new Date(nowDate.getFullYear(), nowDate.getMonth(), 1));
  return {
    scannedAt: Date.now(),
    pricingSnapshot: "2026-12-15",
    ...allSlice,
    ranges: {
      today: todaySlice,
      d7: d7Slice,
      d30: allSlice,
      all: allSlice,
    },
    ...(legacy
      ? {}
      : {
          rhythm: {
            nowHour: 15,
            weekStart,
            weekSessions: 9,
            monthStart,
            monthSessions: 27,
          },
        }),
  };
}

const UNKNOWN: Model = { id: "unknown", name: "unknown", api: "unknown", provider: "unknown", reasoning: false, input: [], contextWindow: 0, maxTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

const usage = { input: 1820, output: 180, cacheRead: 0, cacheWrite: 0, totalTokens: 2000, cost: { input: 0.005, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.008 } };

export const REPLY = "Here is the plan.\n\n## Steps\n\n1. Read the **manifest**.\n2. Run the tests.\n\n```ts\nconst answer = 42;\n```\n";

/** The answer of the run in steps: the kinds of block a reply mixes. */
export const STEPS_REPLY =
  "The list now follows the reply **natively**.\n\n## What changed\n\n- `Chat.tsx` hands following to the list\n- The fold closes *once*, when the answer is known\n\n```ts\nconst FOLLOW_THRESHOLD = 24;\nlist.scrollToEnd();\n```\n\nEverything else is as it was, and the tests pass.";

/** A reply long enough to scroll a window of test size, for scroll-during-streaming tests. */
export const LONG_REPLY = Array.from(
  { length: 24 },
  (_, i) => `### Part ${i + 1} of the plan\n\nSection ${i + 1} explains a step of the work in a few lines, so the reply grows past the viewport while it streams.`,
).join("\n\n");

/** A finished exchange with thinking, a tool call and prose: a session's history. */
export function sampleHistory(): AgentMessage[] {
  return [
    { role: "user", content: "Look around and tell me what this project is", timestamp: 1 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I'll list the directory, then read the manifest." },
        { type: "text", text: "Let me take a look around." },
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls -la" } },
        { type: "toolCall", id: "call_2", name: "read", arguments: { path: "package.json" } },
      ],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage,
      stopReason: "toolUse",
      timestamp: 2,
    },
    { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "App.tsx\nnsh.json\npackage.json" }], isError: false, timestamp: 3 },
    { role: "toolResult", toolCallId: "call_2", toolName: "read", content: [{ type: "text", text: '{ "name": "pipi" }' }], isError: false, timestamp: 4 },
    { role: "assistant", content: [{ type: "text", text: REPLY }], provider: "anthropic", model: "claude-sonnet-4-5", usage, stopReason: "stop", timestamp: 5 },
  ];
}

/**
 * Turns that ended with no answer, as sessions hold them: the agent at work when a message was sent
 * into the run, a run the reader stopped, and one that failed. Each is over, and reads as any finished turn.
 */
export function cutHistory(): AgentMessage[] {
  const working = (id: string, said: string, path: string): AgentMessage[] => [
    {
      role: "assistant",
      content: [
        { type: "text", text: said },
        { type: "toolCall", id, name: "read", arguments: { path } },
      ],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage,
      stopReason: "toolUse",
      timestamp: 2,
    },
    { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
  ];
  return [
    { role: "user", content: "Start on the sidebar", timestamp: 1 },
    ...working("cut_1", "Looking at the sidebar first.", "views/Sidebar.tsx"),
    { role: "user", content: "Do the composer instead", timestamp: 4 },
    ...working("cut_2", "Switching to the composer.", "views/Composer.tsx"),
    { role: "assistant", content: [], provider: "anthropic", model: "claude-sonnet-4-5", usage, stopReason: "aborted", timestamp: 5 } as unknown as AgentMessage,
    { role: "user", content: "Now try the settings", timestamp: 6 },
    ...working("cut_3", "Opening the settings.", "views/Settings.tsx"),
    { role: "assistant", content: [], provider: "anthropic", model: "claude-sonnet-4-5", usage, stopReason: "error", errorMessage: "529 overloaded", timestamp: 8 } as unknown as AgentMessage,
  ];
}

export function fakeBackend(options: FakeOptions = {}): Backend & { sent: Record<string, unknown>[] } {
  fakeAcpRegistryHarness.calls = 0;
  const sent: Record<string, unknown>[] = [];
  const upgradedVersions = new Map<string, string>();
  const opens: { editor: string; path: string }[] = [];
  let sessions = options.sessions ?? [];
  /** What each session file holds, as Pi's session files do: a session keeps its messages across opens. */
  const sessionMessages = new Map<string, AgentMessage[]>();
  /** The id each session file names, as Pi's header does: a session is the same one however often it is opened. */
  const sessionIds = new Map<string, string>();
  const dataDir = options.dataDir ?? "/Users/pip/Library/Application Support/dev.pipi.app";
  // The chat folder is the app's own and starts with nothing in it.
  const byWorkspace: Record<string, SessionSummary[]> = { [`${dataDir}/chat`]: [], ...(options.workspaceSessions ?? {}) };
  let activeCwd = "/Users/pip";
  // Settings the app changes live; each process reads them, like Pi's shared config.
  let defaultModel: Model = options.noModels ? UNKNOWN : MODELS[0];
  let defaultThinking: SessionState["thinkingLevel"] = options.noModels ? "off" : "medium";
  let steeringMode: SessionState["steeringMode"] = "one-at-a-time";
  let followUpMode: SessionState["followUpMode"] = "one-at-a-time";
  let autoCompactionEnabled = true;
  let sessionSeq = 0;
  let deathsLeft = options.dies?.times ?? 0;
  let startsLeft = options.starts ?? Infinity;

  /** One agent process: its own session, messages and stream state, as Pi has per process. */
  const transport = (cwd: string, agentId: string, initial: AgentMessage[], custom?: { id: string; name: string; defaultModel?: string }): Transport => {
    // A fresh session opens on the engine's configured default, like Pi — not on the last pick.
    const agentModels = modelsForAgent(agentId, custom);
    const engineModel = agentId === "pi" ? defaultModel : (agentModels[0] ?? UNKNOWN);
    const engineThinking: SessionState["thinkingLevel"] = engineModel.reasoning ? (agentId === "pi" ? defaultThinking : "medium") : "off";
    let currentModel = engineModel;
    let currentThinking = engineThinking;
    let currentModelConfigs: SessionModelConfig[] | undefined = liveCatalogs[agentId]?.modelConfigs?.map((c) => ({ ...c }));
    let currentRuntimeMode: RuntimeMode = "full-access";
    let messages = initial;
    let sessionFile: string | undefined = initial.length ? "/sessions/one.jsonl" : undefined;
    // A session opened on history carries the name its file was saved with.
    let sessionName: string | undefined = sessionFile ? sessions.find((s) => s.path === sessionFile)?.name : undefined;
    let sessionId = (sessionFile && sessionIds.get(sessionFile)) || `session-${++sessionSeq}`;
    if (sessionFile) sessionIds.set(sessionFile, sessionId);
    let isStreaming = false;
    let refusedOnce = false;
    /** The in-flight merged ACP assistant snapshot `get_messages` exposes while its bridge is mid-turn. */
    let pendingAssistant: AgentMessage | undefined;
    /** Calls made so far: each has an id of its own, as an engine's do. */
    let calls = 0;
    const queued = { steering: [] as { text: string; images?: ImageContent[] }[], followUp: [] as { text: string; images?: ImageContent[] }[] };
    const queueTexts = () => ({ steering: queued.steering.map((q) => q.text), followUp: queued.followUp.map((q) => q.text) });
    let isCompacting = false;
    const historyWatermark = (): HistoryWatermark | undefined =>
      options.historyWatermark
        ? { file: sessionFile ?? "", size: messages.length, mtimeMs: 0, messageCount: messages.length, editCount: 0, editsSize: 0, editsMtimeMs: 0 }
        : undefined;
    const snapshotState = (): SessionState => {
      const watermark = historyWatermark();
      return {
        model: currentModel,
        thinkingLevel: currentThinking,
        isStreaming,
        isCompacting,
        steeringMode,
        followUpMode,
        sessionId,
        sessionFile,
        sessionName,
        autoCompactionEnabled,
        messageCount: messages.length,
        pendingMessageCount: queued.steering.length + queued.followUp.length,
        ...(currentModelConfigs?.length ? { modelConfigs: currentModelConfigs } : {}),
        ...(watermark ? { historyWatermark: watermark } : {}),
      };
    };
    let out: (chunk: string) => void = () => undefined;
    let exit: (exit: Exit) => void = () => undefined;
    let aborted = false;
    /** The process is gone: it writes nothing more, and ends once. */
    let gone = false;
    const die = (how: Exit) => {
      if (gone) return;
      gone = true;
      aborted = true;
      exit(how);
    };
    const emit = (record: object) => {
      if (!gone) out(`${JSON.stringify(record)}\n`);
    };
    const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    /** One run: thinking, a tool call that "executes", then streamed prose. */
    const uiWaiters = new Map<string, (response: Record<string, unknown>) => void>();

    const dequeueNextBatch = (): { text: string; images?: ImageContent[] }[] => {
      if (queued.steering.length > 0) {
        return steeringMode === "all" ? queued.steering.splice(0) : [queued.steering.shift()!];
      }
      if (queued.followUp.length > 0) {
        return followUpMode === "all" ? queued.followUp.splice(0) : [queued.followUp.shift()!];
      }
      return [];
    };

    const bumpListedSession = () => {
      if (!sessionFile) return;
      const listed = byWorkspace[cwd] ?? sessions;
      const known = listed.find((s) => s.path === sessionFile);
      if (!known) return;
      const updated = { ...known, messageCount: known.messageCount + 1, modified: Date.now() };
      const relisted = [updated, ...listed.filter((s) => s.path !== sessionFile)];
      if (byWorkspace[cwd]) byWorkspace[cwd] = relisted;
      else sessions = relisted;
    };

    async function drainQueuedTurns(
      step: (record: object) => Promise<void>,
      update: (event: object) => Promise<void>,
      recordMessage: (msg: AgentMessage) => void,
    ) {
      while (!aborted) {
        const batch = dequeueNextBatch();
        if (batch.length === 0) break;
        emit({ type: "queue_update", ...queueTexts() });
        await step({ type: "agent_start" });
        await step({ type: "turn_start" });
        for (const item of batch) {
          if (aborted) break;
          bumpListedSession();
          const queuedUser: AgentMessage = { role: "user", content: [{ type: "text", text: item.text }, ...(item.images ?? [])], timestamp: Date.now() };
          await step({ type: "message_start", message: queuedUser });
          await step({ type: "message_end", message: queuedUser });
          recordMessage(queuedUser);
        }
        if (aborted) break;
        const replyText = options.reply ?? REPLY;
        const queuedReply: AgentMessage = {
          role: "assistant",
          content: [{ type: "text", text: replyText }],
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage,
          stopReason: "stop",
          timestamp: Date.now(),
        };
        await step({ type: "message_start", message: { ...queuedReply, content: [], stopReason: "pending" } });
        await update({ type: "text_start", contentIndex: 0 });
        for (const piece of replyText.match(/[\s\S]{1,24}/g) ?? []) await update({ type: "text_delta", contentIndex: 0, delta: piece });
        await update({ type: "text_end", contentIndex: 0, content: replyText });
        await step({ type: "message_end", message: queuedReply });
        await step({ type: "turn_end" });
        recordMessage(queuedReply);
        emit({ type: "agent_end", willRetry: false });
      }
      // An abort strands whatever is still queued, as Pi's does: the messages stay
      // in memory unannounced until a later run's end or a `clear_queue` takes them.
    }

    /** A longer run, as agents work: prose between steps, several tool calls at a time, then the answer. */
    async function runSteps(
      user: AgentMessage,
      prompt: string,
      step: (record: object, pauseMs?: number) => Promise<void>,
      update: (event: object, pauseMs?: number) => Promise<void>,
    ) {
      isStreaming = true;
      const pieces = (text: string) => text.match(/[\s\S]{1,24}/g) ?? [];
      const before = messages;
      const sent: AgentMessage[] = [];
      /** A message is on file once it has ended, as Pi writes it: a session opened again mid-run has the run so far. */
      const file = (message: AgentMessage) => {
        if (aborted) return;
        sent.push(message);
        messages = [...before, ...sent];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
      };
      /** A message sent into the run goes in between the agent's own, as Pi delivers it: after the calls of the one before. */
      const steer = async () => {
        const next = queued.steering.shift();
        if (next === undefined || aborted) return;
        emit({ type: "queue_update", ...queueTexts() });
        const steered: AgentMessage = { role: "user", content: [{ type: "text", text: next.text }, ...(next.images ?? [])], timestamp: Date.now() };
        await step({ type: "message_start", message: steered });
        await step({ type: "message_end", message: steered });
        file(steered);
      };
      /** One assistant message: optional thinking, prose, then its tool calls, which run after it ends. */
      const message = async (parts: {
        thinking?: string;
        text?: string;
        tools?: { name: string; args: Record<string, unknown>; out: string }[];
        /** The last word and the message's end land inside one fade, as a fast stream's do. */
        tight?: boolean;
      }) => {
        await steer();
        const end = parts.tight ? 0 : undefined;
        const content: Record<string, unknown>[] = [];
        const tools = (parts.tools ?? []).map((tool) => ({ ...tool, id: `call_s${++calls}` }));
        const base = { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", usage, timestamp: Date.now() };
        await step({ type: "message_start", message: { ...base, content: [], stopReason: "pending" } });
        if (parts.thinking) {
          const at = content.length;
          content.push({ type: "thinking", thinking: parts.thinking });
          await update({ type: "thinking_start", contentIndex: at });
          for (const piece of pieces(parts.thinking)) await update({ type: "thinking_delta", contentIndex: at, delta: piece });
          await update({ type: "thinking_end", contentIndex: at, content: parts.thinking });
        }
        if (parts.text) {
          const at = content.length;
          content.push({ type: "text", text: parts.text });
          await update({ type: "text_start", contentIndex: at });
          const deltas = pieces(parts.text);
          for (let i = 0; i < deltas.length; i++) {
            await update({ type: "text_delta", contentIndex: at, delta: deltas[i] }, parts.tight && i === deltas.length - 1 ? 0 : undefined);
          }
          await update({ type: "text_end", contentIndex: at, content: parts.text }, end);
        }
        for (const tool of tools) {
          const at = content.length;
          const toolCall = { type: "toolCall", id: tool.id, name: tool.name, arguments: tool.args };
          content.push(toolCall);
          await update({ type: "toolcall_start", contentIndex: at, id: tool.id, toolName: tool.name });
          await update({ type: "toolcall_delta", contentIndex: at, delta: JSON.stringify(tool.args) });
          await update({ type: "toolcall_end", contentIndex: at, toolCall });
        }
        const done = { ...base, content, stopReason: tools.length ? "toolUse" : "stop" } as unknown as AgentMessage;
        await step({ type: "message_end", message: done }, end);
        file(done);
        for (const tool of tools) {
          await step({ type: "tool_execution_start", toolCallId: tool.id, toolName: tool.name, args: tool.args });
          await step({ type: "tool_execution_end", toolCallId: tool.id, toolName: tool.name, result: { content: [{ type: "text", text: tool.out }] }, isError: false, durationMs: 40 });
          const result = { role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [{ type: "text", text: tool.out }], isError: false, timestamp: Date.now() } as unknown as AgentMessage;
          await step({ type: "message_start", message: result });
          await step({ type: "message_end", message: result });
          file(result);
        }
        await step({ type: "turn_end" }, end);
      };
      await step({ type: "agent_start" });
      await step({ type: "turn_start" });
      await step({ type: "message_start", message: user });
      await step({ type: "message_end", message: user });
      file(user);
      await message({
        thinking: "The user wants this done in steps. I will look at the project first.",
        text: "I'll start by looking at how the project is laid out.",
        tools: [
          { name: "read", args: { path: "package.json" }, out: '{ "name": "pipi" }' },
          { name: "read", args: { path: "views/Chat.tsx" }, out: "export function Chat() {}" },
          { name: "grep", args: { pattern: "scrollToEnd", path: "views" }, out: "views/Chat.tsx:12" },
        ],
      });
      await message({
        text: "The list follows by hand. Let me check the tests before changing it.",
        tools: [{ name: "bash", args: { command: "nsh test Scroll.test.tsx" }, out: "2 passed" }],
      });
      await message({
        thinking: "Tests pass. Now make the edit.",
        tools: [
          { name: "edit", args: { path: "views/Chat.tsx", oldText: "a\nb", newText: "c" }, out: "ok" },
          { name: "bash", args: { command: "nsh check ." }, out: "ok" },
        ],
      });
      await message({ thinking: options.reply ? "The user asked a follow-up; let me write the answer in full." : undefined, text: options.reply ?? STEPS_REPLY, tight: prompt.includes("tight") });
      emit({ type: "agent_end", willRetry: false });
      await drainQueuedTurns(step, update, file);
      isStreaming = false;
      emit({ type: "agent_settled", aborted });
      aborted = false;
    }

    /**
     * A high-frequency burst of tool calls (token-by-token partial JSON args,
     * parallel launches finishing out of order, and sub-100ms inter-step gaps)
     * that stresses aggregated toolcall choreography against flickering.
     */
    async function runBurst(user: AgentMessage, step: (record: object, pauseMs?: number) => Promise<void>, update: (event: object, pauseMs?: number) => Promise<void>) {
      isStreaming = true;
      const base = { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", usage, timestamp: Date.now() };
      await step({ type: "agent_start" }, 0);
      await step({ type: "turn_start" }, 0);
      await step({ type: "message_start", message: user }, 0);
      await step({ type: "message_end", message: user }, 0);
      // Let the composer dock animation settle (`app.submit` runs the manual clock ~1s) before filming the burst.
      await later(1600);

      // Wave 1: partial-arg streaming into 4 parallel fast reads finishing out of order.
      const wave1 = [
        { id: `call_${++calls}`, name: "read", args: { path: "views/Rows.tsx" }, out: "rows" },
        { id: `call_${++calls}`, name: "read", args: { path: "pi/turns.ts" }, out: "turns" },
        { id: `call_${++calls}`, name: "read", args: { path: "ui/RollingText.tsx" }, out: "rolling" },
        { id: `call_${++calls}`, name: "read", args: { path: "views/Chat.tsx" }, out: "chat" },
      ];
      await step({ type: "message_start", message: { ...base, content: [], stopReason: "pending" } }, 0);
      await update({ type: "toolcall_start", contentIndex: 0, id: wave1[0].id, toolName: "read" }, 0);
      await update({ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"views/Ro' }, 100);
      await update({ type: "toolcall_delta", contentIndex: 0, delta: 'ws.ts' }, 100);
      await update({ type: "toolcall_delta", contentIndex: 0, delta: 'x"}' }, 100);
      await update({ type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: wave1[0].id, name: "read", arguments: wave1[0].args } }, 16);
      for (let i = 1; i < wave1.length; i++) {
        const t = wave1[i];
        await update({ type: "toolcall_start", contentIndex: i, id: t.id, toolName: t.name }, 16);
        await update({ type: "toolcall_delta", contentIndex: i, delta: JSON.stringify(t.args) }, 16);
        await update({ type: "toolcall_end", contentIndex: i, toolCall: { type: "toolCall", id: t.id, name: t.name, arguments: t.args } }, 16);
      }
      await step({ type: "message_end", message: { ...base, content: wave1.map((t) => ({ type: "toolCall", id: t.id, name: t.name, arguments: t.args })), stopReason: "toolUse" } }, 16);
      for (const t of wave1) await step({ type: "tool_execution_start", toolCallId: t.id, toolName: t.name, args: t.args }, 16);
      // Finish in reverse order (3 -> 2 -> 1 -> 0) within 80ms.
      for (let i = wave1.length - 1; i >= 0; i--) {
        const t = wave1[i];
        await step({ type: "tool_execution_end", toolCallId: t.id, toolName: t.name, result: { content: [{ type: "text", text: t.out }] }, isError: false, durationMs: 30 }, 20);
      }

      // Brief 90ms inter-turn gap (must NOT ping-pong to "Read 4 files" before Wave 2 arrives).
      await later(90);

      // Wave 2: grep + bash, streaming partial command before closing.
      const grepCall = { id: `call_${++calls}`, name: "grep", args: { pattern: "RollingText", path: "views" }, out: "Rows.tsx:32" };
      const bashCall = { id: `call_${++calls}`, name: "bash", args: { command: "git status --short" }, out: "M ui/RollingText.tsx" };
      await step({ type: "message_start", message: { ...base, content: [], stopReason: "pending" } }, 0);
      await update({ type: "toolcall_start", contentIndex: 0, id: grepCall.id, toolName: "grep" }, 0);
      await update({ type: "toolcall_delta", contentIndex: 0, delta: '{"pattern":"Roll' }, 100);
      await update({ type: "toolcall_delta", contentIndex: 0, delta: 'ingText","path":"views"}' }, 100);
      await update({ type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: grepCall.id, name: "grep", arguments: grepCall.args } }, 16);
      await update({ type: "toolcall_start", contentIndex: 1, id: bashCall.id, toolName: "bash" }, 16);
      await update({ type: "toolcall_delta", contentIndex: 1, delta: '{"command":"git ' }, 100);
      await update({ type: "toolcall_delta", contentIndex: 1, delta: 'status --short"}' }, 100);
      await update({ type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: bashCall.id, name: "bash", arguments: bashCall.args } }, 16);
      await step({ type: "message_end", message: { ...base, content: [{ type: "toolCall", id: grepCall.id, name: "grep", arguments: grepCall.args }, { type: "toolCall", id: bashCall.id, name: "bash", arguments: bashCall.args }], stopReason: "toolUse" } }, 16);
      await step({ type: "tool_execution_start", toolCallId: grepCall.id, toolName: grepCall.name, args: grepCall.args }, 16);
      await step({ type: "tool_execution_end", toolCallId: grepCall.id, toolName: grepCall.name, result: { content: [{ type: "text", text: grepCall.out }] }, isError: false, durationMs: 25 }, 420);
      await step({ type: "tool_execution_start", toolCallId: bashCall.id, toolName: bashCall.name, args: bashCall.args }, 16);
      await step({ type: "tool_execution_end", toolCallId: bashCall.id, toolName: bashCall.name, result: { content: [{ type: "text", text: bashCall.out }] }, isError: false, durationMs: 35 }, 420);

      // Commentary seals the activity group so the final settled summary appears before the final answer.
      const commentary = "All checks are green.";
      await step({ type: "message_start", message: { ...base, content: [], stopReason: "pending" } }, 0);
      await update({ type: "text_start", contentIndex: 0 }, 16);
      await update({ type: "text_delta", contentIndex: 0, delta: commentary }, 16);
      await update({ type: "text_end", contentIndex: 0, content: commentary }, 400);
      await step({ type: "message_end", message: { ...base, content: [{ type: "text", text: commentary }], stopReason: "stop" } }, 16);
      emit({ type: "agent_end", willRetry: false });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }

    /** A long inline shell script held open mid-run, for the compact live-status card. */
    async function runLongCommand(user: AgentMessage, step: (record: object, pauseMs?: number) => Promise<void>, update: (event: object, pauseMs?: number) => Promise<void>) {
      isStreaming = true;
      const command =
        "node -e 'const data = JSON.parse(require(\"fs\").readFileSync(\"/Users/pip/.gemini/antigravity-cli/brain/session-output.json\", \"utf8\"));\nconsole.log(data.sessions.filter((session) => session.persona).map((session) => ({ id: session.id, title: session.title }))))'";
      const callId = `call_long_${++calls}`;
      const base = { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", usage, timestamp: Date.now() };
      const toolCall = { type: "toolCall", id: callId, name: "bash", arguments: { command } };
      const first = {
        ...base,
        content: [toolCall],
        stopReason: "toolUse",
      } as unknown as AgentMessage;
      const resultContent = [{ type: "text", text: "[]" }];
      const result = {
        role: "toolResult",
        toolCallId: callId,
        toolName: "bash",
        content: resultContent,
        isError: false,
        timestamp: Date.now(),
      } as unknown as AgentMessage;
      const answer = { ...base, content: [{ type: "text", text: "The command finished." }], stopReason: "stop" } as unknown as AgentMessage;
      await step({ type: "agent_start" }, 0);
      await step({ type: "turn_start" }, 0);
      await step({ type: "message_start", message: user }, 0);
      await step({ type: "message_end", message: user }, 0);
      await step({ type: "message_start", message: { ...first, content: [], stopReason: "pending" } }, 0);
      await update({ type: "toolcall_start", contentIndex: 0, id: callId, toolName: "bash" }, 0);
      await update({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify({ command }) }, 0);
      await update({ type: "toolcall_end", contentIndex: 0, toolCall }, 0);
      await step({ type: "message_end", message: first }, 0);
      await step({ type: "tool_execution_start", toolCallId: callId, toolName: "bash", args: { command } }, 0);
      messages = [...messages, user, first];
      if (sessionFile) sessionMessages.set(sessionFile, messages);
      await later(10_000);
      if (aborted) return;
      await step({ type: "tool_execution_end", toolCallId: callId, toolName: "bash", result: { content: resultContent }, isError: false, durationMs: 10_000 }, 0);
      await step({ type: "message_start", message: result }, 0);
      await step({ type: "message_end", message: result }, 0);
      await step({ type: "message_start", message: answer }, 0);
      await step({ type: "message_end", message: answer }, 0);
      await step({ type: "turn_end" }, 0);
      messages = [...messages, result, answer];
      if (sessionFile) sessionMessages.set(sessionFile, messages);
      emit({ type: "agent_end", willRetry: false });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }

    /**
     * A run as the external-agent bridge plays an ACP harness's (Devin's): the
     * whole turn is one assistant message — reasoning, calls that run inside
     * it, then the answer — so its prose is final only when the run settles.
     */
    async function runAcp(user: AgentMessage, prompt: string, step: (record: object) => Promise<void>, update: (event: object) => Promise<void>) {
      isStreaming = true;
      const text = options.reply ?? STEPS_REPLY;
      const plain = prompt.includes("plain");
      const thinking = "Let me check the working tree first.";
      // "titled": ACP harnesses name a call by its title, not its tool.
      const tools = plain
        ? []
        : prompt.includes("long-titled")
          ? [
              {
                id: "acp_1",
                name: 'git add README.md README.en.md Promo.tsx scripts/render-promo.py assets/promo/*.png && git commit -m "docs(readme): rewrite Chinese and English READMEs with transparent promo shots"',
                args: { description: 'git add README.md README.en.md Promo.tsx scripts/render-promo.py assets/promo/*.png && git commit -m "docs(readme): rewrite Chinese and English READMEs with transparent promo shots"' },
                out: "[main 37f23d0] docs(readme)",
              },
            ]
          : prompt.includes("titled")
          ? [
              { id: "acp_1", name: "Search for 'animate Layout On|animate Next Layout|Layout Animation'", args: { path: "." }, out: "views/Chat.tsx:12" },
              { id: "acp_2", name: "Search for 'veil|fold'", args: { path: "." }, out: "lib/veil.ts:1" },
              { id: "acp_3", name: "Listed ./views, ./pi, ./lib, ./store", args: { command: "ls views pi lib store" }, out: "views pi lib store" },
            ]
          : [
              { id: "acp_1", name: "bash", args: { command: "git status --short" }, out: " M Clip.test.tsx" },
              { id: "acp_2", name: "bash", args: { command: "git diff --stat" }, out: "2 files changed" },
            ];
      const base = { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", usage, timestamp: Date.now() };
      const content: Record<string, unknown>[] = plain ? [] : [{ type: "thinking", thinking }];
      const remember = (message: AgentMessage) => {
        messages = [...messages, message];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
      };
      const snapshotPending = () => {
        pendingAssistant = { ...base, turnStart: true, content: content.map((block) => ({ ...block })), stopReason: "pending" } as unknown as AgentMessage;
      };
      await step({ type: "agent_start" });
      await step({ type: "turn_start" });
      await step({ type: "message_start", message: user });
      await step({ type: "message_end", message: user });
      remember(user);
      snapshotPending();
      await step({ type: "message_start", message: { ...base, turnStart: true, content: [], stopReason: "pending" } });
      if (!plain) {
        await update({ type: "thinking_start", contentIndex: 0 });
        await update({ type: "thinking_delta", contentIndex: 0, delta: thinking });
        await update({ type: "thinking_end", contentIndex: 0, content: thinking });
        snapshotPending();
      }
      for (const tool of tools) {
        const at = content.length;
        const toolCall = { type: "toolCall", id: tool.id, name: tool.name, arguments: tool.args };
        content.push(toolCall);
        snapshotPending();
        await update({ type: "toolcall_start", contentIndex: at, id: tool.id, toolName: tool.name });
        await update({ type: "toolcall_end", contentIndex: at, toolCall });
        await step({ type: "tool_execution_start", toolCallId: tool.id, toolName: tool.name, args: tool.args });
        const result = { role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [{ type: "text", text: tool.out }], isError: false, timestamp: Date.now() };
        await step({ type: "tool_execution_end", toolCallId: tool.id, toolName: tool.name, result: { content: result.content }, isError: false, durationMs: 40 });
        await step({ type: "message_end", message: result });
        remember(result as unknown as AgentMessage);
      }
      const at = content.length;
      content.push({ type: "text", text });
      snapshotPending();
      await update({ type: "text_start", contentIndex: at });
      const chunks = prompt.includes("whole") ? [text] : (text.match(/[\s\S]{1,24}/g) ?? []);
      for (const piece of chunks) await update({ type: "text_delta", contentIndex: at, delta: piece });
      await update({ type: "text_end", contentIndex: at, content: text });
      const done = { ...base, turnStart: true, content, stopReason: "stop" } as unknown as AgentMessage;
      await step({ type: "message_end", message: done });
      remember(done);
      pendingAssistant = undefined;
      // "split" settles the turn a beat after the text: the fold and the
      // final flip land on a different frame than the last delta.
      if (prompt.includes("split")) await later(400);
      await step({ type: "turn_end" });
      isStreaming = false;
      emit({ type: "agent_end", willRetry: false });
      emit({ type: "agent_settled", aborted });
      aborted = false;
    }

    /** Ends the wait before a retry early (`abort_retry`). */
    let cancelRetry: (() => void) | undefined;

    /**
     * A run through Pi's automatic retry, record for record as Pi 1.5 emits it:
     * a failed attempt ends its low-level run (`agent_end`, `willRetry`), Pi
     * says it will retry and waits, then runs again. "flaky" answers on the
     * second attempt; "outage" fails every attempt until Pi gives up. A retry
     * cancelled while it waits settles as not aborted, as Pi's does.
     */
    async function runRetries(user: AgentMessage, prompt: string, step: (record: object) => Promise<void>, update: (event: object) => Promise<void>) {
      isStreaming = true;
      const outage = prompt.includes("outage");
      const maxAttempts = 2;
      const wait = Math.max(options.pace ?? 0, 50) * 4;
      const error = "529 overloaded";
      const base = { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", usage, timestamp: Date.now() };
      const failed = { ...base, content: [], stopReason: "error", errorMessage: error } as unknown as AgentMessage;
      const text = "Back on my feet: here is the plan.";
      const done = { ...base, content: [{ type: "text", text }], stopReason: "stop" } as unknown as AgentMessage;
      let last: AgentMessage | undefined;
      let retries = 0;
      await step({ type: "agent_start" });
      await step({ type: "turn_start" });
      await step({ type: "message_start", message: user });
      await step({ type: "message_end", message: user });
      while (!aborted) {
        if (outage || retries === 0) {
          await step({ type: "message_start", message: { ...failed, stopReason: "pending" } });
          await step({ type: "message_end", message: failed });
          await step({ type: "turn_end" });
          const willRetry = retries < maxAttempts && !aborted;
          emit({ type: "agent_end", willRetry });
          if (!willRetry) {
            // The attempt Pi gives up on stays in its history; the ones it retried do not.
            last = failed;
            if (retries) emit({ type: "auto_retry_end", success: false, attempt: retries, finalError: error });
            break;
          }
          retries++;
          emit({ type: "auto_retry_start", attempt: retries, maxAttempts, delayMs: wait, errorMessage: error });
          const cancelled = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), wait);
            cancelRetry = () => {
              clearTimeout(timer);
              resolve(true);
            };
          });
          cancelRetry = undefined;
          if (cancelled) {
            emit({ type: "auto_retry_end", success: false, attempt: retries, finalError: "Retry cancelled" });
            break;
          }
          await step({ type: "agent_start" });
          await step({ type: "turn_start" });
          continue;
        }
        await step({ type: "message_start", message: { ...done, content: [], stopReason: "pending" } });
        await update({ type: "text_start", contentIndex: 0 });
        for (const piece of text.match(/[\s\S]{1,24}/g) ?? []) await update({ type: "text_delta", contentIndex: 0, delta: piece });
        await update({ type: "text_end", contentIndex: 0, content: text });
        await step({ type: "message_end", message: done });
        if (!aborted) emit({ type: "auto_retry_end", success: true, attempt: retries });
        await step({ type: "turn_end" });
        emit({ type: "agent_end", willRetry: false });
        last = done;
        break;
      }
      if (!aborted) {
        messages = [...messages, user, ...(last ? [last] : [])];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
      }
      isStreaming = false;
      emit({ type: "agent_settled", aborted });
      aborted = false;
    }

    /**
     * A background `<pipi-message>` wake the personal agent answers silently:
     * one successful `message_edit` orchestration action, then the protocol-only
     * ending. `delivery-chain` in the delivered text relays one more envelope
     * from the same child after the settle, as the daemon does while a chat is open.
     */
    async function runSilentDelivery(
      user: AgentMessage,
      prompt: string,
      step: (record: object, pauseMs?: number) => Promise<void>,
      update: (event: object, pauseMs?: number) => Promise<void>,
    ) {
      isStreaming = true;
      const base = { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", usage, timestamp: Date.now() };
      const callId = `call_edit_${++calls}`;
      const editCall = { type: "toolCall", id: callId, name: "message_edit", arguments: { content: "Progress updated." } };
      const editMessage = { ...base, content: [editCall], stopReason: "toolUse" } as unknown as AgentMessage;
      const result: AgentMessage = {
        role: "toolResult",
        toolCallId: callId,
        toolName: "message_edit",
        content: [{ type: "text", text: "edited" }],
        isError: false,
        timestamp: Date.now(),
      };
      const silentMessage = { ...base, content: [{ type: "text", text: "<no-reply/>" }], stopReason: "stop" } as unknown as AgentMessage;
      const editTarget = /edit-target=([^|\n]+)\|([^|\n]+)\|([^|\n]+)/.exec(prompt);
      await step({ type: "agent_start" });
      await step({ type: "turn_start" });
      await step({ type: "message_start", message: user });
      await step({ type: "message_end", message: user });
      await step({ type: "message_start", message: { ...editMessage, content: [], stopReason: "pending" } });
      await update({ type: "toolcall_start", contentIndex: 0, id: callId, toolName: "message_edit" });
      await update({ type: "toolcall_end", contentIndex: 0, toolCall: editCall });
      await step({ type: "message_end", message: editMessage });
      await step({ type: "tool_execution_start", toolCallId: callId, toolName: "message_edit", args: editCall.arguments });
      if (editTarget) {
        await later(1600);
        await step({
          type: "message_edit",
          key: editTarget[1],
          versions: [
            { content: editTarget[2], at: 1 },
            { content: editTarget[3], at: Date.now() },
          ],
        });
      }
      await step({ type: "tool_execution_end", toolCallId: callId, toolName: "message_edit", result: { content: result.content }, isError: false, durationMs: 20 });
      await step({ type: "message_start", message: result });
      await step({ type: "message_end", message: result });
      await step({ type: "message_start", message: { ...silentMessage, content: [], stopReason: "pending" } });
      await update({ type: "text_start", contentIndex: 0 });
      await update({ type: "text_delta", contentIndex: 0, delta: "<no-reply/>" });
      await update({ type: "text_end", contentIndex: 0, content: "<no-reply/>" });
      await step({ type: "message_end", message: silentMessage });
      await step({ type: "turn_end" });
      messages = [...messages, user, editMessage, result, silentMessage];
      if (sessionFile) sessionMessages.set(sessionFile, messages);
      emit({ type: "agent_end", willRetry: false });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
      if (prompt.includes("delivery-chain")) {
        void (async () => {
          await later(1600);
          if (gone) return;
          const head = /<pipi-message from="([^"]*)" title="([^"]*)" agent="([^"]*)" status="([^"]*)">/.exec(prompt);
          if (!head) return;
          const followText = `<pipi-message from="${head[1]}" title="${head[2]}" agent="${head[3]}" status="${head[4]}">\nFollow-up answer\n</pipi-message>`;
          const follow: AgentMessage = { role: "user", content: [{ type: "text", text: followText }], timestamp: Date.now() };
          emit({ type: "message_start", message: follow });
          emit({ type: "message_end", message: follow });
          messages = [...messages, follow];
          if (sessionFile) sessionMessages.set(sessionFile, messages);
        })();
      }
    }

    async function run(prompt: string, images?: ImageContent[]) {
      const pace = options.pace ?? 0;
      const needsConfirm = prompt.includes("confirm");
      const asksQuestion = prompt.includes("ask a question");
      const bashCmd = 'ls -la thirdparty/ 2>/dev/null && echo "---"';
      const step = async (record: object, pauseMs = pace) => {
        if (aborted) return;
        emit(record);
        if (pauseMs) await later(pauseMs);
      };
      const update = (event: object, pauseMs = pace) => step({ type: "message_update", usage, assistantMessageEvent: event }, pauseMs);
      const echoImages =
        images ??
        (options.deliveryEchoImages && prompt.includes("<pipi-message")
          ? Array.from({ length: options.deliveryEchoImages }, () => ({ type: "image" as const, data: DELIVERY_ECHO_PNG, mimeType: "image/png" }))
          : undefined);
      const user: AgentMessage = { role: "user", content: [{ type: "text", text: prompt }, ...(echoImages ?? [])], timestamp: Date.now() };
      const toolName = needsConfirm ? "bash" : "read";
      const toolArgs = needsConfirm ? { command: bashCmd } : { path: "package.json" };
      const callId = `call_${9 + calls++}`;
      const first: AgentMessage = {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "The user wants a plan. I will check the manifest first." },
          { type: "toolCall", id: callId, name: toolName, arguments: toolArgs },
        ],
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage,
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      let approved = true;
      let reply = options.reply ?? (prompt.includes("long") ? LONG_REPLY : REPLY);
      // A document rode on the prompt (`lib/doc-wire.ts`) and the words ask to "rewrite" it: the agent
      // changes the file where it lives, as one with file tools does — every "draft" in it becomes "final".
      const saidPrompt = splitDocMessage(prompt).said;
      const attached = /<(?:document|selection) path="([^"]+)">/.exec(prompt)?.[1];
      const editableCtx = /<doc_editor_context\b[^>]*editable="true"/.test(prompt);
      if (attached && saidPrompt.includes("rewrite")) {
        // "slowly": the file is written a while into the run — time for the person to go on typing in it.
        if (saidPrompt.includes("slowly")) await later(1500);
        const text = await fs.readFile(attached, "utf8").catch(() => undefined);
        if (text !== undefined) await fs.writeFile(attached, text.replace(/draft/g, "final").replace(/Draft/g, "Final")).catch(() => undefined);
      } else if (attached && editableCtx && saidPrompt.includes("draft doc")) {
        // "draft doc": writes into a newly materialized blank document after a short beat so drafting skeleton + refresh sweep show.
        const text = await fs.readFile(attached, "utf8").catch(() => undefined);
        if (text !== undefined) {
          if (saidPrompt.includes("slowly")) await later(1200);
          await fs
            .writeFile(
              attached,
              "# Generated Plan\n\nWritten directly into this live document so you see the update immediately.\n\n## Next\n\n- Review the wording\n- Share with the team\n",
            )
            .catch(() => undefined);
          reply = "Drafted the plan directly into the document.";
        }
      }
      // "recite <path>": the reply is what that file holds now — how a test reads the disk.
      const recited = /^recite (\S+)/.exec(prompt)?.[1];
      if (recited) reply = `\`\`\`\n${await fs.readFile(recited, "utf8").catch(() => "(no file)")}\n\`\`\``;
      if (prompt.includes("long-command")) return runLongCommand(user, step, update);
      if (prompt.includes("burst")) return runBurst(user, step, update);
      if (prompt.includes("steps")) return runSteps(user, prompt, step, update);
      if (prompt.includes("acp")) return runAcp(user, prompt, step, update);
      isStreaming = true;
      // Pi writes the session file as soon as the run starts, so a session can be found again.
      if (!sessionFile) sessionFile = `/sessions/${encodeURIComponent(cwd)}-${sessionId}.jsonl`;
      sessionIds.set(sessionFile, sessionId);
      // The listing is newest first by last message (`sidecar/list-sessions.mjs`): a session that takes one leads it.
      const listed = byWorkspace[cwd] ?? sessions;
      const known = listed.find((s) => s.path === sessionFile);
      const entry = known
        ? { ...known, messageCount: known.messageCount + 1, modified: Date.now() }
        : { path: sessionFile, id: sessionId, firstMessage: prompt, messageCount: 1, created: Date.now(), modified: Date.now() };
      const relisted = [entry, ...listed.filter((s) => s.path !== sessionFile)];
      if (byWorkspace[cwd]) byWorkspace[cwd] = relisted;
      else sessions = relisted;
      if (prompt.includes("<pipi-message")) return runSilentDelivery(user, prompt, step, update);
      if (prompt.includes("show media")) {
        const presentId = `call_${9 + calls++}`;
        const shotId = `call_${9 + calls++}`;
        const custom = /show media:\s*([^\s,]+)\s*,\s*([^\s,]+)/.exec(prompt);
        const firstPath = custom?.[1] ?? "icon.png";
        const secondPath = custom?.[2] ?? "assets/brand/dmg-background@2x.png";
        const customTitle = (path: string, fallback: string) => (custom ? path.split(/[\\/]/).pop() || fallback : fallback);
        const presentedDetails = {
          pipiMedia: true,
          title: "Generated deliverables",
          items: [
            { path: firstPath, kind: "image", title: customTitle(firstPath, "App icon"), caption: "1024x1024 PNG" },
            { path: secondPath, kind: "image", title: customTitle(secondPath, "Background artwork") },
          ],
        };
        const firstMedia: AgentMessage = {
          role: "assistant",
          content: [
            { type: "toolCall", id: presentId, name: "present_files", arguments: { title: "Generated deliverables", files: [{ path: firstPath }, { path: secondPath }] } },
            { type: "toolCall", id: shotId, name: "screenshot", arguments: { target: "preview" } },
          ],
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage,
          stopReason: "toolUse",
          timestamp: Date.now(),
        };
        const r1: AgentMessage = {
          role: "toolResult",
          toolCallId: presentId,
          toolName: "present_files",
          content: [{ type: "text", text: JSON.stringify(presentedDetails) }],
          details: presentedDetails,
          isError: false,
          timestamp: Date.now(),
        };
        const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEwDiqAAAWBAQCAQIDAgAAAABJRU5ErkJggg==";
        const r2: AgentMessage = {
          role: "toolResult",
          toolCallId: shotId,
          toolName: "screenshot",
          content: [{ type: "text", text: "Captured preview" }, { type: "image", data: tinyPng, mimeType: "image/png" }],
          isError: false,
          timestamp: Date.now(),
        };
        const finalMsg: AgentMessage = {
          role: "assistant",
          content: [{ type: "text", text: reply }],
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage,
          stopReason: "stop",
          timestamp: Date.now(),
        };
        await step({ type: "agent_start" });
        await step({ type: "turn_start" });
        await step({ type: "message_start", message: user });
        await step({ type: "message_end", message: user });
        await step({ type: "message_start", message: firstMedia });
        await step({ type: "message_end", message: firstMedia });
        await step({ type: "tool_execution_start", toolCallId: presentId, toolName: "present_files", args: { files: [{ path: firstPath }, { path: secondPath }] } });
        await step({ type: "tool_execution_end", toolCallId: presentId, toolName: "present_files", result: { content: r1.content, details: presentedDetails }, isError: false, durationMs: 5 });
        await step({ type: "message_start", message: r1 });
        await step({ type: "message_end", message: r1 });
        await step({ type: "tool_execution_start", toolCallId: shotId, toolName: "screenshot", args: { target: "preview" } });
        await step({ type: "tool_execution_end", toolCallId: shotId, toolName: "screenshot", result: { content: r2.content }, isError: false, durationMs: 5 });
        await step({ type: "message_start", message: r2 });
        await step({ type: "message_end", message: r2 });
        await step({ type: "turn_end" });
        await step({ type: "turn_start" });
        await step({ type: "message_start", message: { ...finalMsg, content: [], stopReason: "pending" } });
        await update({ type: "text_start", contentIndex: 0 });
        for (const piece of reply.match(/[\s\S]{1,24}/g) ?? []) await update({ type: "text_delta", contentIndex: 0, delta: piece });
        await update({ type: "text_end", contentIndex: 0, content: reply });
        await step({ type: "message_end", message: finalMsg });
        await step({ type: "turn_end" });
        messages = [...messages, user, firstMedia, r1, r2, finalMsg];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
        isStreaming = false;
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: false });
        return;
      }
      if (prompt.includes("flaky") || prompt.includes("outage")) return runRetries(user, prompt, step, update);
      // "external-never-settle": the external bridge's ordering — the user
      // message is readable from `get_messages` before its echo has finished —
      // then the run wedges after `message_start`, before `message_end`.
      if (prompt.includes("external-never-settle")) {
        isStreaming = true;
        messages = [...messages, user];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
        await step({ type: "agent_start" });
        await step({ type: "turn_start" });
        await step({ type: "message_start", message: user });
        await new Promise<void>(() => undefined);
        return;
      }
      // "never settle": a wedged agent — the run starts and answers commands,
      // but no abort ever ends it. Only killing the process can stop it.
      if (prompt.includes("never settle")) {
        isStreaming = true;
        await step({ type: "agent_start" });
        await step({ type: "turn_start" });
        await step({ type: "message_start", message: user });
        await step({ type: "message_end", message: user });
        messages = [...messages, user];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
        await new Promise<void>(() => undefined);
        return;
      }
      // "crash": the process dies under the run. Pi has the message on file by then, as it writes one when it is sent.
      if (prompt.includes("crash")) {
        await step({ type: "agent_start" });
        await step({ type: "turn_start" });
        await step({ type: "message_start", message: user });
        await step({ type: "message_end", message: user });
        messages = [...messages, user];
        sessionMessages.set(sessionFile, messages);
        await later(60);
        return die({ code: 1 });
      }
      // `runDelay`: the wire latency a cloud agent (ACP/Devin) puts between the
      // prompt and its echo — the staged bubble sits alone for that long.
      if (options.runDelay) await later(options.runDelay);
      // "wake": the cloud agent's own burst lands before this prompt's turn — a
      // wake turn whose second assistant message carries no `turnStart`, the
      // ordering ACP emits when the daemon breathes between send and echo. That
      // message commits the staged bubble early; the echo must confirm it, not
      // twin it.
      if (prompt.includes("wake")) {
        const wakeMsg: AgentMessage = { role: "assistant", turnStart: true, content: [{ type: "text", text: "Background check done." }], provider: "anthropic", model: "claude-sonnet-4-5", usage, stopReason: "stop", timestamp: Date.now() };
        const wakeSecond: AgentMessage = { role: "assistant", content: [{ type: "text", text: "All clear." }], provider: "anthropic", model: "claude-sonnet-4-5", usage, stopReason: "stop", timestamp: Date.now() };
        await step({ type: "agent_start" });
        await step({ type: "turn_start" });
        await step({ type: "message_start", message: { ...wakeMsg, content: [], stopReason: "pending" } });
        await update({ type: "text_start", contentIndex: 0 });
        await update({ type: "text_delta", contentIndex: 0, delta: "Background check done." });
        await update({ type: "text_end", contentIndex: 0, content: "Background check done." });
        await step({ type: "message_end", message: wakeMsg });
        await step({ type: "message_start", message: { ...wakeSecond, content: [], stopReason: "pending" } });
        await update({ type: "text_start", contentIndex: 0 });
        await update({ type: "text_delta", contentIndex: 0, delta: "All clear." });
        await update({ type: "text_end", contentIndex: 0, content: "All clear." });
        await step({ type: "message_end", message: wakeSecond });
        await step({ type: "turn_end" });
        await step({ type: "agent_end", willRetry: false });
        await step({ type: "agent_settled", aborted: false });
        messages = [...messages, wakeMsg, wakeSecond];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
      }
      await step({ type: "agent_start" });
      await step({ type: "turn_start" });
      await step({ type: "message_start", message: user });
      await step({ type: "message_end", message: user });
      await step({ type: "message_start", message: { ...first, content: [], stopReason: "pending" } });
      await update({ type: "thinking_start", contentIndex: 0 });
      await update({ type: "thinking_delta", contentIndex: 0, delta: "The user wants a plan. " });
      await update({ type: "thinking_delta", contentIndex: 0, delta: "I will check the manifest first." });
      await update({ type: "thinking_end", contentIndex: 0, content: "The user wants a plan. I will check the manifest first." });
      await update({ type: "toolcall_start", contentIndex: 1, id: callId, toolName });
      await update({ type: "toolcall_delta", contentIndex: 1, delta: JSON.stringify(toolArgs) });
      await update({ type: "toolcall_end", contentIndex: 1, toolCall: first.content[1] });
      await step({ type: "message_end", message: first });
      await step({ type: "tool_execution_start", toolCallId: callId, toolName, args: toolArgs });
      if (needsConfirm && !aborted) {
        const uiId = `ui-${Date.now()}`;
        const response = await new Promise<Record<string, unknown>>((resolve) => {
          uiWaiters.set(uiId, resolve);
          emit({
            type: "extension_ui_request",
            id: uiId,
            method: "confirm",
            title: "Allow bash?",
            message: JSON.stringify({ command: bashCmd }, null, 2),
          });
        });
        approved = response.confirmed === true;
      }
      let questionReply: string | undefined;
      if (asksQuestion && !aborted) {
        const uiId = `form-${callId}`;
        const response = await new Promise<Record<string, unknown>>((resolve) => {
          uiWaiters.set(uiId, resolve);
          emit({
            type: "extension_ui_request",
            id: uiId,
            method: "form",
            agent: "Antigravity",
            title: "",
            message: "The agent has 2 questions.",
            fields: [
              { id: "q1", label: "Which fruit should we use for the recipe?", required: true, kind: "choice", options: [{ value: "1", label: "Apple" }, { value: "2", label: "Pear" }], other: { id: "q1_other" } },
              { id: "q2", label: "Which toppings do you want?", required: true, kind: "multiChoice", options: [{ value: "1", label: "Honey" }, { value: "2", label: "Yogurt" }], other: { id: "q2_other" } },
            ],
          } satisfies ExtensionUiForm);
        });
        questionReply = response.cancelled ? "Question cancelled." : response.declined ? "Question declined." : `Answers received: ${JSON.stringify(response.answers)}`;
      }
      const outText = approved ? '{ "name": "pipi" }' : "bash was declined by the user in pipi.";
      const result: AgentMessage = { role: "toolResult", toolCallId: callId, toolName, content: [{ type: "text", text: outText }], isError: !approved, timestamp: Date.now() };
      const finalReply = questionReply ?? (approved ? reply : "Understood, skipped the shell command.");
      const second: AgentMessage = { role: "assistant", content: [{ type: "text", text: finalReply }], provider: "anthropic", model: "claude-sonnet-4-5", usage, stopReason: "stop", timestamp: Date.now() };
      await step({ type: "tool_execution_end", toolCallId: callId, toolName, result: { content: [{ type: "text", text: outText }] }, isError: !approved, durationMs: 3 });
      await step({ type: "message_start", message: result });
      await step({ type: "message_end", message: result });
      await step({ type: "turn_end" });
      await step({ type: "turn_start" });
      await step({ type: "message_start", message: { ...second, content: [], stopReason: "pending" } });
      await update({ type: "text_start", contentIndex: 0 });
      for (const piece of finalReply.match(/[\s\S]{1,24}/g) ?? []) await update({ type: "text_delta", contentIndex: 0, delta: piece });
      await update({ type: "text_end", contentIndex: 0, content: finalReply });
      await step({ type: "message_end", message: second });
      await step({ type: "turn_end" });
      if (!aborted) {
        messages = [...messages, user, first, result, second];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
      }
      emit({ type: "agent_end", willRetry: false });
      await drainQueuedTurns(step, update, (msg) => {
        if (aborted) return;
        messages = [...messages, msg];
        if (sessionFile) sessionMessages.set(sessionFile, messages);
      });
      isStreaming = false;
      emit({ type: "agent_settled", aborted });
      const editAfter = /edit-after=([^|\n]+)\|([^|\n]+)\|([^|\n]+)/.exec(prompt);
      if (editAfter) {
        void (async () => {
          await later(700);
          if (gone) return;
          emit({
            type: "message_edit",
            key: editAfter[1],
            versions: [
              { content: editAfter[2], at: 1 },
              { content: editAfter[3], at: Date.now() },
            ],
          });
        })();
      }
      // "cross": another client writes into the settled session a beat later, as the daemon can relay it.
      if (prompt.includes("cross")) {
        void (async () => {
          await later(1);
          if (gone) return;
          const crossed: AgentMessage = { role: "user", content: [{ type: "text", text: "wait, one more thing" }], timestamp: Date.now() };
          emit({ type: "message_start", message: crossed });
          emit({ type: "message_end", message: crossed });
          messages = [...messages, crossed];
          if (sessionFile) sessionMessages.set(sessionFile, messages);
        })();
      }
      aborted = false;
    }

    const answer = (command: Record<string, unknown>): unknown => {
      switch (command.type) {
        case "get_state":
          return snapshotState();
        case "get_entries": {
          if (agentId !== "pi") throw new Error("Unknown command: get_entries");
          const allEntries = messages.map((message, i) => ({
            id: String(i), parentId: i ? String(i - 1) : null,
            ...(message.role === "compactionSummary"
              ? { type: "compaction", firstKeptEntryId: String(i), summary: message.summary, tokensBefore: message.tokensBefore, timestamp: message.timestamp }
              : { type: "message", message }),
          }));
          let start = 0;
          let truncatedHead = false;
          if (options.tailTurns && options.tailTurns > 0) {
            let seenUsers = 0;
            for (let i = messages.length - 1; i >= 0; i--) {
              if (messages[i].role === "user") {
                seenUsers++;
                if (seenUsers >= options.tailTurns) {
                  start = i;
                  break;
                }
              }
            }
            if (start > 0) truncatedHead = true;
          }
          const entries = truncatedHead
            ? allEntries.slice(start).map((entry, idx) => (idx === 0 ? { ...entry, parentId: null } : entry))
            : allEntries;
          const watermark = historyWatermark();
          return {
            entries,
            leafId: entries.at(-1)?.id ?? null,
            ...(truncatedHead ? { truncatedHead: true } : {}),
            ...(watermark ? { historyWatermark: watermark } : {}),
          };
        }
        case "get_fork_messages": {
          const forkMessages: { entryId: string; text: string }[] = [];
          for (let i = 0; i < messages.length; i++) {
            const m = messages[i];
            if (m.role !== "user") continue;
            const text =
              typeof m.content === "string"
                ? m.content
                : m.content
                    .filter((b): b is { type: "text"; text: string } => b.type === "text")
                    .map((b) => b.text)
                    .join("\n");
            forkMessages.push({ entryId: String(i), text });
          }
          return { messages: forkMessages };
        }
        case "fork": {
          const entryId = String(command.entryId ?? "");
          const idx = messages.findIndex((_, i) => String(i) === entryId);
          if (idx < 0 || messages[idx]?.role !== "user") return { cancelled: true };
          const target = messages[idx];
          const text =
            typeof target.content === "string"
              ? target.content
              : target.content
                  .filter((b): b is { type: "text"; text: string } => b.type === "text")
                  .map((b) => b.text)
                  .join("\n");
          messages = messages.slice(0, idx);
          sessionId = `session-${++sessionSeq}`;
          return { text, cancelled: false };
        }
        case "get_messages": {
          // The fake Pi's compactions retain no older messages in model context.
          const boundary = agentId === "pi" ? messages.findLastIndex(m => m.role === "compactionSummary") : -1;
          const visible = boundary < 0 ? messages : messages.slice(boundary);
          // External bridges expose the in-flight merged turn as a trailing
          // pending assistant snapshot; it is not part of settled history.
          const watermark = historyWatermark();
          return { messages: pendingAssistant ? [...visible, pendingAssistant] : visible, ...(watermark ? { historyWatermark: watermark } : {}) };
        }
        case "get_available_models":
          return { models: modelsForAgent(agentId, custom) };
        case "get_available_thinking_levels":
          return { levels: currentModel.reasoning ? ["off", "minimal", "low", "medium", "high"] : ["off"] };
        case "get_commands":
          // Pi lists the command pipi's own extension registers too (`pipi-runtime-mode`): plumbing the menu must not show.
          // Another engine reports its own commands through the bridge (`source: "agent"`): as Claude Code does,
          // some under the names of things the shell owns (the session, its name, the model).
          return agentId === "pi"
            ? {
                commands: [
                  { name: "pipi-runtime-mode", description: "Set pipi runtime permission mode", source: "extension" },
                  { name: "fix-tests", description: "Fix failing tests", source: "prompt" },
                  { name: "skill:review", description: "Review a change", source: "skill" },
                ],
              }
            : {
                commands: [
                  { name: "clear", description: "Start a new session with empty context", source: "agent", argumentHint: "[name]" },
                  { name: "model", description: "Set the AI model", source: "agent", argumentHint: "<model>" },
                  { name: "rename", description: "Rename the current conversation", source: "agent", argumentHint: "[name]" },
                  { name: "security-review", description: "Review the pending changes for security issues", source: "agent", argumentHint: "[path]" },
                ],
              };
        case "get_session_stats":
          return { sessionId, sessionFile, userMessages: 1, assistantMessages: 2, toolCalls: 2, toolResults: 2, totalMessages: messages.length, tokens: { input: 4570, output: 360, cacheRead: 0, cacheWrite: 0, total: 4930 }, cost: 0.016, contextUsage: { tokens: 24000, contextWindow: 200000, percent: 12 } };
        case "prompt": {
          const msgText = String(command.message);
          if (msgText.startsWith("/pipi-runtime-mode ")) {
            const next = msgText.slice("/pipi-runtime-mode ".length).trim();
            if (next === "approval-required" || next === "auto-accept-edits" || next === "full-access") {
              currentRuntimeMode = next;
            }
            return { disposition: "handled" };
          }
          if (options.noModels) throw new Error("No API key found for the selected model.");
          // "refuse": Pi turns the prompt down before any run starts (a key gone missing, a model that left).
          // "refuse once" fails only the first wire attempt, letting a retry exercise success.
          if (msgText.includes("refuse once")) {
            if (!refusedOnce) {
              refusedOnce = true;
              throw new Error("No API key found for the selected model.");
            }
          } else if (msgText.includes("refuse")) throw new Error("No API key found for the selected model.");
          if (isStreaming) {
            const bucket = command.streamingBehavior === "steer" ? queued.steering : queued.followUp;
            bucket.push({ text: msgText, images: command.images as ImageContent[] | undefined });
            emit({ type: "queue_update", ...queueTexts() });
            return { disposition: "queued" };
          }
          void run(msgText, command.images as ImageContent[] | undefined);
          return { disposition: "started" };
        }
        case "steer":
        case "follow_up": {
          const msgText = String(command.message);
          const bucket = command.type === "steer" ? queued.steering : queued.followUp;
          if (isStreaming) {
            bucket.push({ text: msgText, images: command.images as ImageContent[] | undefined });
            emit({ type: "queue_update", ...queueTexts() });
            return { disposition: "queued" };
          }
          void run(msgText, command.images as ImageContent[] | undefined);
          return { disposition: "handled" };
        }
        case "abort":
          // As Pi does: an abort strands the queue in place — no `queue_update`,
          // no drain; the messages wait in memory for the next run's end, unless
          // someone takes them back out (`clear_queue`).
          aborted = isStreaming;
          pendingAssistant = undefined;
          return undefined;
        case "abort_retry":
          cancelRetry?.();
          return undefined;
        case "clear_queue": {
          const cleared = queueTexts();
          queued.steering.length = 0;
          queued.followUp.length = 0;
          emit({ type: "queue_update", steering: [], followUp: [] });
          return cleared;
        }
        case "new_session":
          messages = [];
          pendingAssistant = undefined;
          queued.steering.length = 0;
          queued.followUp.length = 0;
          sessionFile = undefined;
          sessionName = undefined;
          sessionId = `session-${++sessionSeq}`;
          currentModel = engineModel;
          currentThinking = engineThinking;
          return { cancelled: false };
        case "switch_session": {
          pendingAssistant = undefined;
          queued.steering.length = 0;
          queued.followUp.length = 0;
          sessionFile = String(command.sessionPath);
          messages = sessionMessages.get(sessionFile) ?? historyOf(sessionFile);
          sessionMessages.set(sessionFile, messages);
          const allKnown = [...sessions, ...Object.values(byWorkspace).flat()];
          sessionName = allKnown.find((s) => s.path === command.sessionPath)?.name;
          sessionId = sessionIds.get(sessionFile) ?? `session-${++sessionSeq}`;
          sessionIds.set(sessionFile, sessionId);
          return { cancelled: false };
        }
        case "set_model": {
          const model = modelsForAgent(agentId, custom).find((m) => m.id === command.modelId && m.provider === command.provider);
          if (!model) throw new Error(`Model not found: ${command.provider}/${command.modelId}`);
          currentModel = model;
          return model;
        }
        case "set_thinking_level":
          currentThinking = command.level as SessionState["thinkingLevel"];
          return undefined;
        case "set_model_config":
          if (currentModelConfigs) {
            currentModelConfigs = currentModelConfigs.map((cfg) =>
              cfg.id === command.configId ? { ...cfg, currentValue: command.value as string | boolean } : cfg,
            );
          }
          return undefined;
        case "set_runtime_mode": {
          const next = String(command.mode ?? "");
          if (next === "approval-required" || next === "auto-accept-edits" || next === "full-access") {
            currentRuntimeMode = next;
          }
          return { mode: currentRuntimeMode };
        }
        case "set_session_name":
          sessionName = String(command.name);
          sessions = sessions.map((s) => (s.path === sessionFile ? { ...s, name: sessionName } : s));
          for (const list of Object.values(byWorkspace)) {
            const at = list.findIndex((s) => s.path === sessionFile);
            if (at >= 0) list[at] = { ...list[at], name: sessionName };
          }
          return undefined;
        case "set_steering_mode":
          steeringMode = command.mode as SessionState["steeringMode"];
          return undefined;
        case "set_follow_up_mode":
          followUpMode = command.mode as SessionState["followUpMode"];
          return undefined;
        case "set_auto_compaction":
          autoCompactionEnabled = !!command.enabled;
          return undefined;
        case "bash":
          return { output: "hello\n", exitCode: 0, cancelled: false, truncated: false };
        default:
          return undefined;
      }
    };

    if (options.dies && deathsLeft > 0) {
      deathsLeft--;
      setTimeout(() => die({ code: 0 }), options.dies.after);
    }

    return {
      write(text) {
        if (gone) throw new Error("Process has exited");
        for (const line of text.split("\n").filter(Boolean)) {
          const command = JSON.parse(line) as Record<string, unknown>;
          sent.push(command);
          if (command.type === "extension_ui_response") {
            const waiter = uiWaiters.get(String(command.id));
            if (waiter) {
              uiWaiters.delete(String(command.id));
              setTimeout(() => waiter(command), 0);
            }
            continue;
          }
          // Pi answers asynchronously: never inside the write.
          setTimeout(() => {
            try {
              emit({ id: command.id, type: "response", command: command.type, success: true, data: answer(command) });
            } catch (error) {
              emit({ id: command.id, type: "response", command: command.type, success: false, error: (error as Error).message });
            }
          }, command.type === "switch_session" && !String(command.id ?? "").startsWith("d_") ? (options.startDelay ?? 0) : 0);
        }
      },
      onStdout: (handler) => void (out = handler),
      onStderr: () => undefined,
      onExit: (handler) => void (exit = handler),
      end: () => setTimeout(() => die({ code: 0 }), 0),
      kill: () => die({ code: null, signal: "SIGKILL" }),
    };
  };

  /** What a session file not opened before holds. */
  const historyOf = (file: string): AgentMessage[] => {
    const sample = sampleHistory();
    const history = options.longHistories
      ? sample.map((message, at) => (at === sample.length - 1 ? ({ ...message, content: [{ type: "text", text: LONG_REPLY }] } as AgentMessage) : message))
      : sample;
    const summary = [...sessions, ...Object.values(byWorkspace).flat()].find((s) => s.path === file);
    const asked = options.distinctHistories ? summary?.name || summary?.firstMessage : undefined;
    const own = asked ? [{ ...history[0], content: asked } as AgentMessage, ...history.slice(1)] : history;
    return options.cutHistories ? [...cutHistory(), ...own] : own;
  };

  const startup = () => (options.startDelay ? new Promise<void>((resolve) => setTimeout(resolve, options.startDelay)) : Promise.resolve());
  let stored: Record<string, "api_key" | "oauth"> = options.noModels ? {} : { anthropic: "api_key", openai: "oauth" };
  let activeAgent = "pi";
  let worktreeSeq = 1;
  let daemonSeq = 0;
  let legacyPersonaDaemon = Boolean(options.legacyPersonaDaemon);
  const FAKE_PERSONA_DIR = "/Users/pip/.pipi/persona";
  const FAKE_PERSONAS_ROOT = "/Users/pip/.pipi/personas";
  const fakePersonaDir = (personaId = "default") => (personaId === "default" ? FAKE_PERSONA_DIR : `${FAKE_PERSONAS_ROOT}/${personaId}`);
  let daemonCmdSeq = 0;
  const fakeWorktrees: WorktreeInfo[] = [];
  const liveCatalogs: Record<string, AgentCatalog> = { ...(options.catalogs ?? {}) };

  const modelsForAgent = (agentId: string, custom?: { id: string; name: string; defaultModel?: string }): Model[] => {
    if (options.noModels) return [];
    const seeded = liveCatalogs[agentId]?.models;
    if (seeded && seeded.length > 0) return seeded;
    if (custom) return [acpDefaultModel(custom as Parameters<typeof acpDefaultModel>[0])];
    const spec = builtinAgentSpec(agentId);
    if (spec) return spec.defaultModels.length ? spec.defaultModels : MODELS;
    return MODELS;
  };

  const agentNameOf = (agentId: string) => builtinAgentSpec(agentId)?.name ?? agentId;
  const driverOf = (agentId: string): string => builtinAgentSpec(agentId)?.driver ?? (agentId === "pi" ? "pi" : "acp");

  // ── A scripted session daemon ──────────────────────────────────────────────
  //
  // The in-process counterpart of `pipi-daemon.mjs`: one registry of daemon
  // sessions, each holding the fake agent process the session's attach spawns.
  // Detaching a session only stops forwarding its records — its process keeps
  // running, so a session left mid-run keeps going exactly as under the real
  // daemon (Sidebar/Switch tests lean on that).

  interface FakeDaemonSession extends DaemonSession {
    inner?: Transport;
    viewers?: {
      out: Array<(chunk: string) => void>;
      err: Array<(chunk: string) => void>;
      exit: Array<(e: Exit) => void>;
    };
    custom?: CustomAgentConfig;
    pendingQueue?: { steering: string[]; followUp: string[] };
    promptPending?: boolean;
    pendingDialogs?: Map<string, Record<string, unknown>>;
    liveReplay?: string[];
    liveReplayActive?: boolean;
    /** Whether the sole attached fake viewer is actively looking at the session. */
    viewing?: boolean;
    turnUnseenReply?: boolean;
    unseenTurns?: number;
    turnsCompleted?: number;
    turnCountingActive?: boolean;
    toolCallArgs?: Map<string, Record<string, unknown>>;
    /** Held in the registry but never pushed at connect: `list`/`startSession` still see it. */
    unannounced?: boolean;
  }

  type SeededDaemonSession = DaemonSession & { pendingDialogs?: Record<string, unknown>[]; unannounced?: boolean };
  const seededDaemonSessions: SeededDaemonSession[] = [
    ...(options.daemonSessions ?? []),
    ...(options.unannouncedDaemonSessions ?? []).map((seed): SeededDaemonSession => ({ ...seed, unannounced: true })),
  ];
  const daemonSessions = new Map<string, FakeDaemonSession>(
    seededDaemonSessions.map((seed) => {
      const unreadCount = seed.unreadCount ?? (seed.unread ? 1 : 0);
      // A session blocked on a question carries the requests themselves: the registry never
      // does, its own attach replays them (`pendingDialogs`), exactly as the real daemon's.
      const { pendingDialogs: seededDialogs, ...record } = seed;
      const dialogs = Array.isArray(seededDialogs)
        ? new Map(seededDialogs.filter((dialog) => dialog && typeof dialog.id === "string").map((dialog) => [String(dialog.id), dialog]))
        : undefined;
      return [seed.id, { ...record, unreadCount, unread: unreadCount > 0, ...(dialogs && dialogs.size ? { pendingDialogs: dialogs } : {}) }];
    }),
  );
  let daemonCallbacks: DaemonCallbacks | undefined;
  const attachStarts = new Map<string, DaemonSession>();

  // The daemon's trigger engine in miniature: the same control calls, answered from memory.
  // Nothing watches anything here — a trigger fires when a test asks it to.
  const triggerState: TriggersSnapshot = {
    pausedAll: options.triggers?.pausedAll ?? false,
    webhookPort: options.triggers?.webhookPort,
    triggers: [...(options.triggers?.triggers ?? [])],
    events: [...(options.triggers?.events ?? [])],
  };
  let triggerSeq = 0;
  let secretRotations = 0;
  const triggersSnapshot = (): TriggersSnapshot => ({ ...triggerState, triggers: [...triggerState.triggers], events: [...triggerState.events] });
  const pushTriggers = () => daemonCallbacks?.onTriggers?.(triggersSnapshot());
  const triggerOf = (id: string) => {
    const trigger = triggerState.triggers.find((t) => t.id === id);
    if (!trigger) throw new Error(`No trigger ${id}`);
    return trigger;
  };
  const replaceTrigger = (next: Trigger) => {
    triggerState.triggers = triggerState.triggers.map((t) => (t.id === next.id ? next : t));
    return next;
  };
  const webhookUrl = (id: string) => `http://127.0.0.1:${triggerState.webhookPort ?? 49999}/hooks/${id}`;
  /** A source as the daemon lists it: a webhook comes back with its secret and its address. */
  const withAddress = (trigger: Trigger): Trigger => {
    if (trigger.source.type !== "webhook") return { ...trigger, webhook: undefined };
    const secret = trigger.source.secret ?? `whsec_fake${trigger.id}`;
    return {
      ...trigger,
      source: { type: "webhook", secret, secretHint: `whsec_…${secret.slice(-4)}` },
      webhook: { url: webhookUrl(trigger.id), ...(triggerState.webhookPort ? {} : { ephemeral: true }) },
    };
  };
  const fakeScheduleNextAt = (source: TriggerInput["source"], at: number): number | undefined => {
    if (source?.type !== "schedule") return undefined;
    if (source.everyMinutes) return at + source.everyMinutes * 60_000;
    if (source.at) {
      const when = Date.parse(source.at);
      return Number.isFinite(when) && when > at ? when : undefined;
    }
    return at + 60_000;
  };
  const createFakeTrigger = (input: TriggerInput): Trigger => {
    if (!input.source) throw new Error("A trigger needs a source");
    if (!input.target) throw new Error("A trigger needs a target");
    const at = Date.now();
    const recurring = input.source.type === "schedule" && Boolean(input.source.cron || input.source.everyMinutes);
    const trigger = withAddress({
      id: `t_fake_${++triggerSeq}`,
      name: input.name || "Untitled",
      enabled: input.enabled ?? true,
      source: input.source,
      ...(input.filter ? { filter: input.filter } : {}),
      guard: { dedupWindowMs: 60_000, debounceMs: input.source.type === "fs" ? 1500 : 0, cooldownMs: 0, maxPerHour: 30, ...input.guard },
      target: input.target,
      prompt: input.prompt ?? "",
      ...(input.once || (input.source.type === "schedule" && input.source.at) ? { once: true } : {}),
      ...(input.source.type === "schedule"
        ? {
            missedPolicy: input.missedPolicy ?? (recurring ? "skip" : "fire-once"),
            skipIfBusy: input.skipIfBusy ?? recurring,
            ...(fakeScheduleNextAt(input.source, at) ? { nextAt: fakeScheduleNextAt(input.source, at) } : {}),
          }
        : {}),
      createdAt: at,
      updatedAt: at,
      createdBy: "user",
      ceiling: "full-access",
      fireCount: 0,
    });
    triggerState.triggers = [...triggerState.triggers, trigger];
    pushTriggers();
    return trigger;
  };
  const updateFakeTrigger = (id: string, patch: TriggerInput): Trigger => {
    const before = triggerOf(id);
    const { filter, guard, ...rest } = patch;
    const next: Trigger = { ...before, ...rest, guard: { ...before.guard, ...guard }, updatedAt: Date.now() };
    if (filter === null) delete next.filter;
    else if (filter) next.filter = filter;
    // A webhook keeps its secret through an edit; `rotateSecret` mints a new one, as the daemon does.
    if (patch.source?.type === "webhook" && before.source.type === "webhook") {
      next.source = { type: "webhook", secret: patch.source.rotateSecret ? `whsec_rotated${++secretRotations}` : before.source.secret };
    }
    // Turning one back on is a fresh start, as the daemon has it: a one-time trigger watches again.
    if (patch.enabled === true && !before.enabled) {
      delete next.completedAt;
      delete next.disabledReason;
    }
    const updated = replaceTrigger(withAddress(next));
    pushTriggers();
    return updated;
  };
  const SAMPLE_READING = "v2.4.1";
  const testFakeTrigger = (id: string, mode: TriggerTestMode): TriggerTestResult => {
    const trigger = triggerOf(id);
    const at = Date.now();
    if (mode === "baseline") {
      const polled = trigger.source.type === "http" || trigger.source.type === "command";
      if (polled) {
        const next: Trigger = { ...trigger, watch: { checkedAt: at, value: SAMPLE_READING, matched: false } };
        delete next.sourceError;
        replaceTrigger(next);
      } else if (trigger.source.type === "fs" && trigger.sourceError) {
        const next: Trigger = { ...trigger };
        delete next.sourceError;
        replaceTrigger(next);
      }
      pushTriggers();
      if (polled) return { mode: "baseline", ok: true, currentValue: SAMPLE_READING, conditionMet: false };
      if (trigger.source.type === "schedule") {
        const source = trigger.source;
        const schedule = source.everyMinutes ? `every ${source.everyMinutes} minutes` : source.cron ? `cron \`${source.cron}\`` : "one-shot reminder";
        return { mode: "baseline", ok: true, schedule, nextAt: trigger.nextAt ? new Date(trigger.nextAt).toISOString() : undefined, nextAtMs: trigger.nextAt, missedPolicy: trigger.missedPolicy, skipIfBusy: trigger.skipIfBusy };
      }
      return { mode: "baseline", ok: true };
    }
    const summary = `Test event for ${trigger.name}`;
    const envelope = `<pipi-event id="e_fake" trigger="${trigger.id}" name="${trigger.name}" source="${trigger.source.type}" at="${at}" summary="${summary}" test="true">\n${trigger.prompt}\n</pipi-event>`;
    if (mode === "dry-run") return { dryRun: true, wouldFire: !triggerState.pausedAll, envelope };
    const target = trigger.target;
    const targetSessionId =
      target.type === "session" ? target.sessionId : target.type === "persona" ? [...daemonSessions.values()].find((k) => k.persona)?.id : undefined;
    const outcome = triggerState.pausedAll ? "paused" : "fired";
    const event: TriggerEvent = {
      id: `e_fake_${++triggerSeq}`,
      triggerId: trigger.id,
      triggerName: trigger.name,
      source: trigger.source.type,
      ...(trigger.source.type === "topic" ? { topic: trigger.source.topic } : {}),
      at,
      outcome,
      ...(outcome === "paused" ? { reason: "all automations are paused" } : {}),
      summary,
      ...(targetSessionId ? { targetSessionId } : {}),
      test: true,
    };
    triggerState.events = [...triggerState.events, event].slice(-50);
    const fired = outcome === "fired";
    replaceTrigger({
      ...trigger,
      lastEvent: { at, outcome, summary, ...(targetSessionId ? { targetSessionId } : {}) },
      ...(fired ? { lastFiredAt: at, fireCount: trigger.fireCount + 1 } : {}),
      ...(fired && trigger.once ? { enabled: false, completedAt: at } : {}),
    });
    pushTriggers();
    return { eventId: event.id, outcome, ...(event.reason ? { reason: event.reason } : {}), ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
  };

  // The daemon memory store in miniature: same visibility, ordering, soft archive,
  // pin budget arithmetic, and lightweight change pushes, all answered in memory.
  const cloneMemory = (row: MemoryRecord): MemoryRecord => JSON.parse(JSON.stringify(row)) as MemoryRecord;
  const memoryRows: MemoryRecord[] = (options.memories ?? []).map((seed, index) => {
    const at = Date.now() - index * 1000;
    const scope = seed.scope ?? "persona";
    return {
      id: seed.id,
      persona_id: seed.persona_id ?? (scope === "global" ? "global" : "default"),
      scope,
      ...(seed.project ? { project: seed.project } : {}),
      kind: seed.kind ?? "fact",
      title: seed.title ?? seed.content.split("\n")[0].slice(0, 80),
      content: seed.content,
      tags: seed.tags ?? "",
      pinned: seed.pinned === true || Number(seed.pinned) === 1 ? 1 : 0,
      ...(seed.source_session_id ? { source_session_id: seed.source_session_id } : {}),
      created_at: seed.created_at ?? at,
      updated_at: seed.updated_at ?? at,
      archived_at: seed.archived_at ?? null,
    };
  });
  let memorySeq = 0;
  let memoryRevision = 0;
  const normalizeMemoryPersona = (personaId?: string) => personaId || "default";
  const memoryPinned = (row: MemoryRecord) => row.pinned === true || Number(row.pinned) === 1;
  const memoryActive = (row: MemoryRecord) => !row.archived_at;
  const memoryVisible = (row: MemoryRecord, personaId: string) => row.scope === "global" || row.persona_id === "global" || row.persona_id === personaId;
  const memoryByteLength = (text: string) => {
    try {
      return new TextEncoder().encode(text).length;
    } catch {
      return text.length;
    }
  };
  const memoryUtf8Slice = (text: string, maxBytes: number) => {
    let out = "";
    let used = 0;
    for (const char of text) {
      const size = memoryByteLength(char);
      if (used + size > maxBytes) break;
      out += char;
      used += size;
    }
    return out;
  };
  const memoryPinnedBytes = (rows: MemoryRecord[]) => {
    let bytes = 0;
    let lines = 0;
    const ordered = [...rows].sort((a, b) => b.updated_at - a.updated_at).slice(0, 31);
    for (const row of ordered) {
      if (lines >= 30) break;
      const title = String(row.title ?? "").replace(/\s+/g, " ").trim();
      const content = String(row.content ?? "").replace(/\s+/g, " ").trim();
      const place = row.scope === "project" && row.project ? ` (${row.project})` : "";
      const separator = lines ? 1 : 0;
      const available = 4096 - bytes - separator;
      if (available <= 0) break;
      const prefix = `- [${row.kind}] ${title}${title && content ? ": " : ""}`;
      const fixedBytes = memoryByteLength(prefix) + memoryByteLength(place);
      const line = fixedBytes >= available
        ? memoryUtf8Slice(`${prefix}${place}`, available)
        : `${prefix}${memoryUtf8Slice(content, available - fixedBytes)}${place}`;
      bytes += separator + memoryByteLength(line);
      lines += 1;
    }
    return bytes;
  };
  const memoryStatsFor = (personaId: string, allPersonas = false) => {
    const visible = allPersonas ? memoryRows : memoryRows.filter((row) => memoryVisible(row, personaId));
    const active = visible.filter(memoryActive);
    const pinnedRows = active.filter(memoryPinned);
    return {
      active: active.length,
      pinned: pinnedRows.length,
      archived: visible.length - active.length,
      pinnedBytes: allPersonas ? 0 : memoryPinnedBytes(pinnedRows),
      pinnedBudgetBytes: 4096,
    };
  };
  const pushMemoryChanged = (personaId: string, reason: string) => {
    memoryRevision += 1;
    daemonCallbacks?.onMemoryChanged?.({ personaId, revision: memoryRevision, reason });
  };
  const listFakeMemories = (input: MemoryListInput): MemoryListResult => {
    const allPersonas = input.allPersonas === true;
    const personaId = allPersonas ? "*" : normalizeMemoryPersona(input.personaId);
    const query = input.query?.trim().toLowerCase() ?? "";
    let rows = memoryRows.filter((row) => (allPersonas || memoryVisible(row, personaId)) && memoryActive(row));
    if (input.scope) rows = rows.filter((row) => row.scope === input.scope);
    if (input.pinnedOnly) rows = rows.filter(memoryPinned);
    if (query) rows = rows.filter((row) => `${row.title}\n${row.content}\n${row.tags ?? ""}`.toLowerCase().includes(query));
    rows = [...rows].sort((a, b) => Number(memoryPinned(b)) - Number(memoryPinned(a)) || b.updated_at - a.updated_at);
    const total = rows.length;
    const offset = Math.max(0, input.offset ?? 0);
    const limit = Math.max(1, input.limit ?? 100);
    return {
      memories: rows.slice(offset, offset + limit).map(cloneMemory),
      total,
      stats: memoryStatsFor(personaId, allPersonas),
      personaId,
    };
  };
  const rememberFakeMemory = (input: MemoryRememberInput): MemoryRememberResult => {
    const now = Date.now();
    let row: MemoryRecord;
    if (input.id) {
      const existing = memoryRows.find((candidate) => candidate.id === input.id);
      if (!existing) throw new Error(`No memory ${input.id}`);
      row = existing;
      const before = {
        title: row.title,
        content: row.content,
        kind: row.kind,
        scope: row.scope,
        project: row.project,
      };
      if (input.title !== undefined) row.title = input.title.trim() || row.title;
      if (input.content !== undefined) row.content = input.content.trim() || row.content;
      if (input.kind !== undefined) row.kind = input.kind;
      if (input.scope !== undefined) row.scope = input.scope;
      if (input.project !== undefined) row.project = input.project;
      if (input.pinned !== undefined) row.pinned = input.pinned ? 1 : 0;
      row.archived_at = null;
      const factChanged =
        row.title !== before.title ||
        row.content !== before.content ||
        row.kind !== before.kind ||
        row.scope !== before.scope ||
        row.project !== before.project;
      if (factChanged) row.updated_at = now;
    } else {
      const content = input.content?.trim() ?? "";
      if (!content) throw new Error("memory remember requires content");
      const scope = input.scope ?? "persona";
      row = {
        id: `mem_fake_${++memorySeq}`,
        persona_id: normalizeMemoryPersona(input.personaId ?? (scope === "global" ? "global" : "default")),
        scope,
        ...(input.project ? { project: input.project } : {}),
        kind: input.kind ?? "fact",
        title: input.title?.trim() || content.split("\n")[0].slice(0, 80),
        content,
        tags: "",
        pinned: input.pinned ? 1 : 0,
        created_at: now,
        updated_at: now,
        archived_at: null,
      };
      memoryRows.push(row);
    }
    const personaId = normalizeMemoryPersona(row.persona_id);
    pushMemoryChanged(personaId, "remember");
    return { memory: cloneMemory(row), personaId };
  };
  const forgetFakeMemory = (id: string, personaInput?: string): MemoryForgetResult => {
    const row = memoryRows.find((candidate) => candidate.id === id);
    const personaId = normalizeMemoryPersona(row?.persona_id ?? personaInput);
    if (!row || row.archived_at) return { id, hard: false, forgotten: false, personaId };
    const at = Date.now();
    row.archived_at = at;
    row.updated_at = at;
    pushMemoryChanged(personaId, "forget");
    return { id, hard: false, forgotten: true, archivedAt: at, personaId };
  };
  const memoryApi = {
    async memoryList(input: MemoryListInput) {
      return listFakeMemories(input);
    },
    async memoryRemember(input: MemoryRememberInput) {
      return rememberFakeMemory(input);
    },
    async memorySetPinned(id: string, personaId: string | undefined, pinned: boolean) {
      return rememberFakeMemory({ id, personaId, pinned });
    },
    async memoryForget(id: string, personaId: string | undefined) {
      return forgetFakeMemory(id, personaId);
    },
    async memoryRestore(id: string, personaId: string | undefined) {
      return rememberFakeMemory({ id, personaId });
    },
  };

  const daemonInfo = (s: FakeDaemonSession): DaemonSession => {
    const { inner: _inner, viewers: _viewers, custom: _custom, pendingQueue: _pendingQueue, promptPending: _promptPending, pendingDialogs: _pendingDialogs, liveReplay: _liveReplay, liveReplayActive: _liveReplayActive, viewing: _viewing, turnUnseenReply: _turnUnseenReply, unseenTurns: _unseenTurns, turnsCompleted: _turnsCompleted, turnCountingActive: _turnCountingActive, toolCallArgs: _toolCallArgs, unannounced: _unannounced, ...rest } = s;
    return { ...rest };
  };

  const pushDaemon = (s: FakeDaemonSession) => daemonCallbacks?.onSession(daemonInfo(s));
  fakeDaemonHarness.updateSession = (id, patch) => {
    const session = [...daemonSessions.values()].find((known) => known.id === id || known.personaId === id);
    if (!session) return false;
    Object.assign(session, patch);
    pushDaemon(session);
    return true;
  };

  // The daemon's group store in miniature: canonical records, targeted routing,
  // and a scripted settled reply from the member the route chose.
  let fakeGroupSeq = 0;
  let fakeGroupMessageSeq = 0;
  const cloneGroup = (group: GroupRecord): GroupRecord => JSON.parse(JSON.stringify(group)) as GroupRecord;
  const fakeGroups: GroupRecord[] = (options.groups ?? []).map((group) => cloneGroup(group));
  const fakeGroupById = (id: string) => fakeGroups.find((group) => group.id === id);
  // A pending member reply, keyed by the member's daemon session id — stopping
  // that session settles the group turn exactly like the real daemon does.
  const pendingGroupReplies = new Map<string, { groupId: string; timer: ReturnType<typeof setTimeout> }>();
  const pushGroupActivity = (group: GroupRecord) => daemonCallbacks?.onGroupActivity?.(cloneGroup(group));
  const pushGroupMessage = (group: GroupRecord, message: GroupMessage) => daemonCallbacks?.onGroupMessage?.(group.id, { ...message }, cloneGroup(group));
  const appendFakeGroupMessage = (group: GroupRecord, input: Omit<GroupMessage, "id" | "at"> & { at?: number }): GroupMessage => {
    const message: GroupMessage = { ...input, id: `gm_${++fakeGroupMessageSeq}`, at: input.at ?? Date.now() };
    group.messages = [...group.messages, message].slice(-200);
    group.updatedAt = Date.now();
    return message;
  };
  const fakePersonaOf = (personaId: string) => [...daemonSessions.values()].find((known) => known.persona && (known.personaId ?? "default") === personaId);
  const routeFakeGroup = (group: GroupRecord, mentions?: string[]) => {
    const members = new Set(group.memberPersonaIds);
    const mentioned = mentions?.find((id) => members.has(id));
    if (mentioned) return mentioned;
    if (group.lastActivePersonaId && members.has(group.lastActivePersonaId) && group.lastActiveAt && Date.now() - group.lastActiveAt <= 10 * 60_000) return group.lastActivePersonaId;
    return group.defaultPersonaId || group.memberPersonaIds[0];
  };
  const requireFakeGroup = (id: string) => {
    const group = fakeGroupById(id);
    if (!group) throw new Error("group not found");
    return group;
  };
  const cleanFakeMemberIds = (ids: string[]) => {
    if (!Array.isArray(ids)) throw new Error("a group needs at least 2 members");
    const clean = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
    if (clean.length < 2) throw new Error("a group needs at least 2 members");
    return clean;
  };
  const fakeSessionUnseen = (s: FakeDaemonSession) => !s.viewers || s.viewing === false;
  const bumpFakeUnread = (s: FakeDaemonSession, count = 1) => {
    s.unreadCount = Math.max(0, Math.floor(s.unreadCount ?? (s.unread ? 1 : 0))) + Math.max(1, Math.floor(count));
    s.unread = true;
  };
  const clearFakeUnread = (s: FakeDaemonSession) => {
    s.unread = false;
    s.unreadCount = 0;
  };
  const resetFakeTurnCounting = (s: FakeDaemonSession) => {
    s.turnUnseenReply = false;
    s.unseenTurns = 0;
    s.turnsCompleted = 0;
    s.turnCountingActive = false;
    s.toolCallArgs?.clear();
  };
  const noteFakeVisibleTurnOutput = (s: FakeDaemonSession) => {
    if (fakeSessionUnseen(s)) s.turnUnseenReply = true;
  };
  const fakeMediaBlock = (block: unknown) => {
    const rec = block as { type?: string; items?: unknown[] } | undefined;
    if (!rec) return false;
    if (rec.type === "image" || rec.type === "audio" || rec.type === "resource" || rec.type === "resource_link") return true;
    return rec.type === "presented_media" && Array.isArray(rec.items) && rec.items.length > 0;
  };
  const fakeVisibleToolMedia = (toolName: unknown, result: { content?: unknown; details?: unknown } | undefined, isError: boolean, args: Record<string, unknown> | undefined) => {
    if (isError) return false;
    const details = result?.details as { pipiMedia?: boolean; items?: unknown[]; files?: unknown[] } | undefined;
    if (details && Array.isArray(details.items ?? details.files) && (details.items ?? details.files)!.length > 0) return true;
    const content = result?.content;
    if (Array.isArray(content) && content.some(fakeMediaBlock)) return true;
    if (String(toolName || "") === "present_files") {
      const files = Array.isArray(args?.files) ? args.files : typeof args?.path === "string" ? [args.path] : [];
      return files.length > 0;
    }
    return false;
  };

  const removeFakeDaemon = (s: FakeDaemonSession) => {
    if (!daemonSessions.has(s.id)) return;
    s.inner?.kill();
    daemonSessions.delete(s.id);
    daemonCallbacks?.onSessionRemoved?.(s.id);
  };

  const reapEmptyFakeDraft = (s: FakeDaemonSession) => {
    if (s.viewers) return;
    if (s.parentId || s.worktree || s.titleLocked || s.initiator === "external") return;
    if (s.title && s.title !== "New session") return;
    if (s.status !== "idle" || s.unread || s.file) return;
    if (s.lineage?.length) return;
    if (daemonTree(s.id).length > 0) return;
    removeFakeDaemon(s);
  };

  /**
   * Watches a session's process records the way the real daemon does: run
   * starts and dialogs mark it `working`/`blocked`, a settle marks it `idle`
   * (and `unread` when nobody is attached), an exit `failed`/`interrupted`.
   * The daemon's own bookkeeping (`d_`-numbered commands) is swallowed; every
   * other line fans out to the attached viewers.
   */
  const wireDaemonSession = (s: FakeDaemonSession, inner: Transport) => {
    inner.onStdout((chunk) => {
      for (const line of chunk.split("\n")) {
        if (!line) continue;
        let record: { type?: string; id?: unknown; command?: string; success?: boolean; aborted?: boolean; data?: { sessionFile?: string } } | undefined;
        try {
          record = JSON.parse(line) as typeof record;
        } catch {
          record = undefined;
        }
        if (record?.type === "response" && String(record.id ?? "").startsWith("d_")) {
          if (record.command === "get_state" && record.success && record.data?.sessionFile && s.file !== record.data.sessionFile) {
            s.file = record.data.sessionFile;
            pushDaemon(s);
          }
          continue;
        }
        if (record?.type === "agent_start") {
          if (!s.turnCountingActive) {
            s.unseenTurns = 0;
            s.turnsCompleted = 0;
            s.toolCallArgs?.clear();
          }
          s.toolCallArgs ??= new Map();
          s.turnCountingActive = true;
          s.turnUnseenReply = false;
          s.promptPending = false;
          s.status = "working";
          s.activity = "thinking";
          s.lastActive = Date.now();
          // A run writes the session file as it starts: the daemon asks the process which one.
          if (!s.file) {
            try {
              inner.write(`${JSON.stringify({ id: `d_${++daemonCmdSeq}`, type: "get_state" })}\n`);
            } catch {}
          }
          pushDaemon(s);
        } else if (record?.type === "turn_start") {
          if (s.turnUnseenReply) s.unseenTurns = (s.unseenTurns ?? 0) + 1;
          s.turnUnseenReply = false;
          if (s.status === "working" && s.activity !== "thinking") {
            s.activity = "thinking";
            pushDaemon(s);
          }
        } else if (record?.type === "message_update") {
          const kind = (record as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent?.type;
          const next =
            kind === "text_start" || kind === "text_delta"
              ? "writing"
              : kind === "thinking_start" || kind === "thinking_delta"
                ? "thinking"
                : kind === "toolcall_start"
                  ? "tool"
                  : undefined;
          if (next && (s.status === "working" || s.status === "blocked") && s.activity !== next) {
            s.activity = next;
            pushDaemon(s);
          }
        } else if (record?.type === "turn_end") {
          s.turnsCompleted = (s.turnsCompleted ?? 0) + 1;
          if (s.turnUnseenReply) s.unseenTurns = (s.unseenTurns ?? 0) + 1;
          s.turnUnseenReply = false;
        } else if (record?.type === "tool_execution_start") {
          const tool = record as { toolCallId?: unknown; args?: unknown };
          if (typeof tool.toolCallId === "string") (s.toolCallArgs ??= new Map()).set(tool.toolCallId, tool.args && typeof tool.args === "object" ? tool.args as Record<string, unknown> : {});
          if ((s.status === "working" || s.status === "blocked") && s.activity !== "tool") {
            s.activity = "tool";
            pushDaemon(s);
          }
        } else if (record?.type === "tool_execution_end") {
          const tool = record as { toolCallId?: unknown; toolName?: unknown; result?: { content?: unknown; details?: unknown }; isError?: unknown };
          if (fakeVisibleToolMedia(tool.toolName, tool.result, tool.isError === true, s.toolCallArgs?.get(String(tool.toolCallId)))) noteFakeVisibleTurnOutput(s);
        } else if (record?.type === "message_end") {
          const msg = (record as { message?: { role?: string; content?: unknown; stopReason?: string; toolName?: string; toolCallId?: string; details?: unknown; isError?: boolean } }).message;
          // As the real daemon does: an unnamed session takes its title from its first user message.
          if (msg?.role === "assistant") {
            const text = Array.isArray(msg.content)
              ? msg.content.filter((b): b is { type: string; text: string } => (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string").map((b) => b.text).join("\n")
              : "";
            const visibleMedia = Array.isArray(msg.content) && msg.content.some(fakeMediaBlock);
            if ((text.trim() && !/^(?:\[edited\]|<no-reply\s*\/>)$/i.test(text.trim())) || visibleMedia) noteFakeVisibleTurnOutput(s);
          }
          if (msg?.role === "toolResult" && fakeVisibleToolMedia(msg.toolName, msg as never, msg.isError === true, s.toolCallArgs?.get(String(msg.toolCallId)))) {
            noteFakeVisibleTurnOutput(s);
          }
          if (msg?.role === "user" && (!s.title || s.title === "New session")) {
            const text = Array.isArray(msg.content)
              ? msg.content.filter((b): b is { type: string; text: string } => (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string").map((b) => b.text).join(" ")
              : "";
            const titled = titleWords(text).replace(/\s+/g, " ").trim().slice(0, 48);
            if (titled) {
              s.title = titled;
              pushDaemon(s);
            }
          }
        } else if (record?.type === "queue_update") {
          const qu = record as { steering?: unknown; followUp?: unknown };
          s.pendingQueue = {
            steering: Array.isArray(qu.steering) ? qu.steering.map(String) : [],
            followUp: Array.isArray(qu.followUp) ? qu.followUp.map(String) : [],
          };
        } else if (record?.type === "agent_settled") {
          s.status = "idle";
          s.activity = undefined;
          s.stopping = false;
          s.lastActive = Date.now();
          s.pendingQueue = { steering: [], followUp: [] };
          s.pendingDialogs?.clear();
          const unseenVisibleTurns = (s.unseenTurns ?? 0) + (s.turnUnseenReply === true ? 1 : 0);
          const turnsCompleted = Math.max(1, s.turnsCompleted ?? 0);
          resetFakeTurnCounting(s);
          // An aborted turn reports nothing: it stopped because it was told to.
          if (fakeSessionUnseen(s) && !record.aborted) {
            if (s.persona) {
              if (unseenVisibleTurns > 0) bumpFakeUnread(s, unseenVisibleTurns);
            } else {
              bumpFakeUnread(s, turnsCompleted);
            }
          }
          pushDaemon(s);
        } else if (record?.type === "extension_ui_request") {
          s.status = "blocked";
          s.lastActive = Date.now();
          if (typeof record.id === "string") {
            if (!s.pendingDialogs) s.pendingDialogs = new Map();
            s.pendingDialogs.set(record.id, record as Record<string, unknown>);
          }
          pushDaemon(s);
        }
        if (record?.type === "agent_start") {
          s.liveReplay = [];
          s.liveReplayActive = true;
        }
        if (record?.type === "agent_settled") {
          s.liveReplay = [];
          s.liveReplayActive = false;
        } else if (s.liveReplayActive && record?.type && record.type !== "response" && record.type !== "queue_update" && record.type !== "extension_ui_request") {
          s.liveReplay = [...(s.liveReplay ?? []), line];
        }
        for (const h of s.viewers?.out ?? []) h(`${line}\n`);
      }
    });
    inner.onStderr((chunk) => {
      for (const h of s.viewers?.err ?? []) h(chunk);
    });
    inner.onExit((e) => {
      s.inner = undefined;
      s.loaded = false;
      s.pendingQueue = { steering: [], followUp: [] };
      s.pendingDialogs?.clear();
      s.liveReplay = [];
      s.liveReplayActive = false;
      s.activity = undefined;
      if (s.status === "working" || s.status === "blocked") s.status = "failed";
      resetFakeTurnCounting(s);
      s.stopping = false;
      if (!s.viewers && s.status === "idle") reapEmptyFakeDraft(s);
      if (daemonSessions.has(s.id)) pushDaemon(s);
      for (const h of s.viewers?.exit ?? []) h({ code: e.code ?? null, signal: e.signal ?? undefined });
    });
  };

  let initialHistorySessionId: string | undefined;

  /** A session's process, as the daemon spawns it: `starts`/`dies`/`failStart`/`startDelay` all apply here. */
  const spawnDaemonProcess = async (s: FakeDaemonSession): Promise<Transport> => {
    if (options.failStart || startsLeft-- <= 0) throw new Error("spawn node ENOENT");
    await startup();
    activeCwd = s.cwd;
    activeAgent = s.agentId;
    if (!initialHistorySessionId && s.agentId === "pi" && !s.file && (options.history?.length ?? 0) > 0) {
      initialHistorySessionId = s.id;
    }
    const seedHistory = (s.id === initialHistorySessionId || s.persona) && s.agentId === "pi" ? (options.history ?? []) : [];
    const inner = transport(s.cwd, s.agentId, seedHistory, s.custom);
    wireDaemonSession(s, inner);
    return inner;
  };

  /** A session and every generation under it. */
  const daemonTree = (id: string): FakeDaemonSession[] =>
    [...daemonSessions.values()].filter((s) => s.parentId === id).flatMap((child) => [child, ...daemonTree(child.id)]);

  /** What the daemon sends one of its sessions (`d_` ids keep its responses off the app's screen). */
  const daemonWrite = (s: FakeDaemonSession, record: Record<string, unknown>) => {
    if (record.type === "prompt" || record.type === "steer" || record.type === "follow_up") s.stopRequested = false;
    try {
      s.inner?.write(`${JSON.stringify({ id: `d_${++daemonCmdSeq}`, ...record })}\n`);
    } catch {}
  };

  const api: Backend & { sent: Record<string, unknown>[] } = {
    sent,
    home: () => "/Users/pip",
    dataDir: () => dataDir,
    async probeAgents(probeOpts) {
      if (options.probeDelay) await new Promise<void>((resolve) => setTimeout(resolve, options.probeDelay));
      const defaults = defaultAgentStatuses(probeOpts?.customAgents, probeOpts?.overrides);
      const allowed = options.availableAgentIds;
      const mockUpdatePath = (id: string, fallback: string) =>
        options.agentCliUpdates?.find((u) => u.agentId === id)?.binaryPath ?? fallback;
      return defaults.map((a): AgentHarnessStatus => {
        if (allowed && !allowed.includes(a.id)) return { ...a, available: false, binaryPath: undefined, version: undefined, statusText: "Not installed" };
        const upgradedVer = upgradedVersions.get(a.id);
        if (a.id === "pi") {
          const ver = upgradedVer ? `Pi ${upgradedVer}` : "Pi 1.5.0";
          return {
            ...a,
            available: true,
            binaryPath: mockUpdatePath("pi", "/Users/pip/.nvm/versions/node/v24.13.0/bin/pi"),
            version: ver,
            statusText: `Signed in (~/.pi/agent/auth.json) · ${ver}`,
          };
        }
        if (a.id === "claude") {
          const ver = upgradedVer ? `${upgradedVer} (Claude Code)` : "2.1.302 (Claude Code)";
          return { ...a, available: true, binaryPath: mockUpdatePath("claude", "/Users/pip/.nvm/versions/node/v24.13.0/bin/claude"), version: ver, statusText: `CLI ready · ${ver}` };
        }
        if (a.id === "codex") {
          const ver = upgradedVer ? `codex-cli ${upgradedVer}` : "codex-cli 0.166.0";
          return { ...a, available: true, binaryPath: mockUpdatePath("codex", "/Users/pip/.nvm/versions/node/v24.13.0/bin/codex"), version: ver, statusText: `Signed in (~/.codex/auth.json) · ${ver}` };
        }
        if (allowed && allowed.includes(a.id)) return { ...a, available: true, binaryPath: mockUpdatePath(a.id, `/usr/local/bin/${a.id}`), statusText: "CLI ready" };
        if (a.isCustom) return { ...a, available: true, statusText: `${a.binaryPath ?? "acp"} · Custom ACP` };
        return { ...a, available: false, statusText: "Not installed" };
      });
    },
    async startPi(cwd) {
      if (options.failStart || startsLeft-- <= 0) throw new Error("spawn node ENOENT");
      await startup();
      activeCwd = cwd;
      activeAgent = "pi";
      defaultModel = options.noModels ? UNKNOWN : MODELS[0];
      defaultThinking = options.noModels ? "off" : "medium";
      return transport(cwd, "pi", options.history ?? []);
    },
    async startAgent(startOpts) {
      if (options.failStart || startsLeft-- <= 0) throw new Error("spawn node ENOENT");
      await startup();
      activeCwd = startOpts.cwd;
      activeAgent = startOpts.agentId;
      defaultModel = modelsForAgent(startOpts.agentId, startOpts.customAgent)[0] ?? UNKNOWN;
      defaultThinking = defaultModel.reasoning ? "medium" : "off";
      return transport(startOpts.cwd, startOpts.agentId, startOpts.agentId === "pi" ? (options.history ?? []) : [], startOpts.customAgent);
    },
    async usageStats() {
      return sampleUsage(Boolean(options.usageLegacy));
    },
    async worktreeStatus(cwd) {
      return {
        isGitRepo: true,
        root: cwd,
        branch: cwd.includes(".pipi-worktrees") ? "pipi/isolated" : "main",
        dirty: false,
        worktrees: fakeWorktrees,
      };
    },
    async createWorktree(cwd, label) {
      const idx = worktreeSeq++;
      const clean = label.replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
      const root = cwd.replace(/\/+$/, "");
      const repo = root.split("/").pop() || "repo";
      const beside = root.split("/").slice(0, -1).join("/") || "/";
      const wt: WorktreeInfo = {
        path: `${beside}/.pipi-worktrees/${repo}/${clean}-${idx}`,
        branch: `pipi/${clean}-${idx}`,
        baseCwd: cwd,
        headCommit: "abc1234",
      };
      fakeWorktrees.push(wt);
      return wt;
    },
    async removeWorktree(_cwd, wtPath) {
      const i = fakeWorktrees.findIndex((w) => w.path === wtPath);
      if (i >= 0) fakeWorktrees.splice(i, 1);
    },
    async connectDaemon(callbacks: DaemonCallbacks): Promise<DaemonClient> {
      daemonCallbacks = callbacks;
      const legacy = legacyPersonaDaemon;
      let fakeWechat = { status: "unlinked" as "unlinked" | "connected" | "expired", pairingCode: undefined as string | undefined, pairedCount: 0, boundPersonaId: undefined as string | undefined, accountId: undefined as string | undefined };
      const fakeWechatBindCalls: string[] = [];
      let fakeSlack: {
        status: "unlinked" | "connected" | "error";
        accountId?: string;
        boundPersonaId?: string;
        pairingCode?: string;
        pairedCount: number;
        error?: string;
        meta: {
          teamName?: string;
          botUserId?: string;
          botName?: string;
          allowedUserCount: number;
          allowedChannelCount: number;
          allowedUsers: string[];
          allowedChannels: string[];
          socketConnected: boolean;
        };
      } = {
        status: "unlinked",
        pairedCount: 0,
        meta: {
          allowedUserCount: 0,
          allowedChannelCount: 0,
          allowedUsers: [],
          allowedChannels: [],
          socketConnected: false,
        },
      };
      const fakeSlackBindCalls: string[] = [];
      const fakeSlackConfigureCalls: Array<{ appToken: string; botToken: string; personaId?: string }> = [];
      let fakeSlackDisconnectCalls = 0;
      let fakeWechatQrActive = false;
      let fakeWechatQrPolls = 0;
      let fakeWechatQrPollCount = 0;
      let fakeWechatQrScript: string[] | undefined;
      let fakeWechatPairAfterMs = 0;
      let fakeWechatPairTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const seeded = JSON.parse((await Storage.getItem("harness.wechat")) ?? "null") as Partial<typeof fakeWechat> | null;
        if (seeded && typeof seeded === "object") fakeWechat = { ...fakeWechat, ...seeded };
      } catch {}
      try {
        const seededSlack = JSON.parse((await Storage.getItem("harness.slack")) ?? "null") as Partial<typeof fakeSlack> | null;
        if (seededSlack && typeof seededSlack === "object") {
          fakeSlack = {
            ...fakeSlack,
            ...seededSlack,
            meta: {
              ...fakeSlack.meta,
              ...(seededSlack.meta && typeof seededSlack.meta === "object" ? seededSlack.meta : {}),
            },
          };
        }
      } catch {}
      try {
        const script = JSON.parse((await Storage.getItem("harness.wechatQrScript")) ?? "null") as unknown;
        if (Array.isArray(script)) fakeWechatQrScript = script.map(String);
      } catch {}
      try {
        const ms = Number(await Storage.getItem("harness.wechatPairAfterMs"));
        if (Number.isFinite(ms) && ms > 0) fakeWechatPairAfterMs = ms;
      } catch {}
      const mirrorWechatProbe = () => {
        void Storage.setItem(
          "harness.wechatProbe",
          JSON.stringify({ status: { ...fakeWechat }, bindCalls: [...fakeWechatBindCalls], pollCalls: fakeWechatQrPollCount }),
        );
      };
      const pushWechat = () => {
        mirrorWechatProbe();
        callbacks.onChannelStatus?.("wechat", { channelType: "wechat", ...fakeWechat });
        callbacks.onWechatStatus?.({ ...fakeWechat });
      };
      const mirrorSlackProbe = () => {
        void Storage.setItem(
          "harness.slackProbe",
          JSON.stringify({
            status: { ...fakeSlack, meta: { ...fakeSlack.meta } },
            bindCalls: [...fakeSlackBindCalls],
            configureCalls: [...fakeSlackConfigureCalls],
            disconnectCalls: fakeSlackDisconnectCalls,
          }),
        );
      };
      const pushSlack = () => {
        mirrorSlackProbe();
        callbacks.onChannelStatus?.("slack", { channelType: "slack", ...fakeSlack, meta: { ...fakeSlack.meta } });
      };
      const scheduleAutoPair = () => {
        if (!fakeWechatPairAfterMs) return;
        clearTimeout(fakeWechatPairTimer);
        fakeWechatPairTimer = setTimeout(() => {
          if (fakeWechat.status === "connected" && (fakeWechat.pairedCount ?? 0) === 0) {
            fakeWechat = { ...fakeWechat, pairedCount: 1 };
            pushWechat();
          }
        }, fakeWechatPairAfterMs);
      };
      if (fakeWechat.status === "connected" && (fakeWechat.pairedCount ?? 0) === 0) scheduleAutoPair();

      type FakeIMessageMeta = {
        platformSupported: boolean;
        fullDiskAccess: boolean;
        helperReady: boolean;
        senderMode: string;
        allowSelfChat: boolean;
        selfChatPrefix: string;
        allowedHandles: string[];
        allowedHandlesCount: number;
        lastError: string | null;
      };
      let fakeIMessage: {
        status: "unlinked" | "connected" | "error";
        accountId?: string;
        boundPersonaId?: string;
        pairingCode?: string;
        pairedCount: number;
        meta: FakeIMessageMeta;
      } = {
        status: "unlinked",
        pairedCount: 0,
        meta: {
          platformSupported: true,
          fullDiskAccess: true,
          helperReady: true,
          senderMode: "osascript",
          allowSelfChat: false,
          selfChatPrefix: "",
          allowedHandles: [],
          allowedHandlesCount: 0,
          lastError: null,
        },
      };
      let fakeIMessageProbeScript: Array<Partial<FakeIMessageMeta>> = [];
      const fakeIMessageActions: Array<{ action: string; params?: Record<string, unknown> }> = [];
      const fakeIMessageBindCalls: string[] = [];
      try {
        const seeded = JSON.parse((await Storage.getItem("harness.imessage")) ?? "null") as Partial<typeof fakeIMessage> | null;
        if (seeded && typeof seeded === "object") {
          fakeIMessage = {
            ...fakeIMessage,
            ...seeded,
            meta: { ...fakeIMessage.meta, ...(seeded.meta ?? {}) },
          };
          fakeIMessage.meta.allowedHandlesCount = fakeIMessage.meta.allowedHandles.length;
        }
      } catch {}
      try {
        const script = JSON.parse((await Storage.getItem("harness.imessageProbeScript")) ?? "null") as unknown;
        if (Array.isArray(script)) fakeIMessageProbeScript = script as Array<Partial<FakeIMessageMeta>>;
      } catch {}
      const mirrorIMessageProbe = () => {
        void Storage.setItem(
          "harness.imessageProbe",
          JSON.stringify({
            status: { ...fakeIMessage, meta: { ...fakeIMessage.meta } },
            actions: [...fakeIMessageActions],
            bindCalls: [...fakeIMessageBindCalls],
          }),
        );
      };
      const pushIMessage = () => {
        mirrorIMessageProbe();
        callbacks.onChannelStatus?.("imessage", { channelType: "imessage", ...fakeIMessage, meta: { ...fakeIMessage.meta } });
      };
      let remainingShutdownNowFails = options.shutdownNowFailCount ?? 0;
      const client = {
        session(id?: string) {
          const s = id ? daemonSessions.get(id) : undefined;
          return s ? daemonInfo(s) : undefined;
        },
        async list() {
          return [...daemonSessions.values()].map(daemonInfo);
        },
        needsUpgrade() {
          return legacy;
        },
        async restartIfIdle() {
          fakeDaemonHarness.lifecycle.shutdownIfIdleCalls++;
          void Storage.setItem("harness.daemonLifecycle", JSON.stringify(fakeDaemonHarness.lifecycle));
          if (!legacy) return false;
          if ([...daemonSessions.values()].some((s) => s.status === "working" || s.status === "blocked")) return false;
          legacyPersonaDaemon = false;
          return true;
        },
        async shutdownNow() {
          fakeDaemonHarness.lifecycle.shutdownNowCalls++;
          void Storage.setItem("harness.daemonLifecycle", JSON.stringify(fakeDaemonHarness.lifecycle));
          if (options.shutdownNowDelay && options.shutdownNowDelay > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, options.shutdownNowDelay));
          }
          if (remainingShutdownNowFails > 0) {
            remainingShutdownNowFails--;
            return false;
          }
          return true;
        },
        attachStart(tag?: string) {
          return tag ? attachStarts.get(tag) : undefined;
        },
        async attach(spec: DaemonAttachSpec) {
          let s = (spec.id ? daemonSessions.get(spec.id) : undefined) ?? (spec.file ? [...daemonSessions.values()].find((k) => k.file === spec.file) : undefined);
          if (!s) {
            const resolveFakeLineage = (): SessionLineageSegment[] => {
              if (spec.continueFrom) {
                const prev =
                  (spec.continueFrom.sessionId ? daemonSessions.get(spec.continueFrom.sessionId) : undefined) ??
                  (spec.continueFrom.file ? [...daemonSessions.values()].find((k) => k.file === spec.continueFrom!.file) : undefined);
                const prevFile = prev?.file ?? spec.continueFrom.file;
                const hasMsgs = Boolean(prevFile && ((sessionMessages.get(prevFile)?.length ?? 0) > 0 || historyOf(prevFile).length > 0));
                return extendSessionLineage({
                  previousLineage: prev?.lineage ?? spec.lineage,
                  previous: {
                    sessionId: prev?.id ?? spec.continueFrom.sessionId ?? "",
                    file: prevFile,
                    agentId: prev?.agentId ?? spec.continueFrom.agentId ?? "pi",
                    agentName: prev?.agentName ?? spec.continueFrom.agentName ?? prev?.agentId ?? spec.continueFrom.agentId ?? "Pi",
                  },
                  next: {
                    file: spec.file,
                    agentId: spec.agentId,
                    agentName: spec.agentName ?? agentNameOf(spec.agentId),
                  },
                  now: Date.now(),
                  hasMessages: hasMsgs,
                });
              }
              return sanitizeSessionLineage(spec.lineage, spec.file);
            };
            const initialLineage = resolveFakeLineage();
            s = {
              id: `s_fake_${++daemonSeq}`,
              title: spec.title || "New session",
              cwd: spec.cwd,
              file: spec.file,
              ...(initialLineage.length ? { lineage: initialLineage } : {}),
              agentId: spec.agentId,
              agentName: spec.agentName ?? agentNameOf(spec.agentId),
              driver: spec.driver ?? driverOf(spec.agentId),
              initiator: "user",
              runtimeMode: spec.runtimeMode ?? "full-access",
              worktree: fakeWorktrees.find((w) => spec.cwd === w.path),
              status: "idle",
              unread: false,
              unreadCount: 0,
              loaded: false,
              depth: 0,
              createdAt: Date.now(),
              lastActive: Date.now(),
              custom: spec.customAgent,
            };
            daemonSessions.set(s.id, s);
            pushDaemon(s);
          }
          if (spec.title && !s.persona) s.title = spec.title;
          if (spec.fresh) s.file = undefined;
          if (!s.inner && spec.agentId && s.agentId !== spec.agentId) {
            s.agentId = spec.agentId;
            s.agentName = spec.agentName ?? agentNameOf(spec.agentId);
            s.driver = spec.driver ?? driverOf(spec.agentId);
            s.custom = spec.customAgent;
          }
          const file = spec.file ?? s.file;
          if (spec.attachTag) attachStarts.set(spec.attachTag, daemonInfo(s));
          if (!s.inner) {
            const inner = await spawnDaemonProcess(s);
            s.inner = inner;
            if (file) {
              // As the real daemon does: the process is on the session's file before the attach answers.
              inner.write(`${JSON.stringify({ id: `d_${++daemonCmdSeq}`, type: "switch_session", sessionPath: file })}\n`);
              await new Promise<void>((r) => setTimeout(r, 1));
            }
          }
          if (file) s.file = file;
          s.loaded = true;
          if (spec.viewing !== undefined) s.viewing = spec.viewing !== false;
          else if (s.viewing === undefined) s.viewing = true;
          if (s.viewing) {
            s.turnUnseenReply = false;
            s.unseenTurns = 0;
            clearFakeUnread(s);
          }
          if (s.status === "failed" || s.status === "interrupted") s.status = "idle";
          pushDaemon(s);
          const viewers = { out: [] as Array<(chunk: string) => void>, err: [] as Array<(chunk: string) => void>, exit: [] as Array<(e: Exit) => void> };
          s.viewers = viewers;
          let ended = false;
          let replayed = false;
          const detach = () => {
            if (ended) return;
            ended = true;
            if (s.viewers === viewers) {
              s.viewers = undefined;
              s.viewing = undefined;
            }
            reapEmptyFakeDraft(s);
            for (const h of viewers.exit.splice(0)) h({ code: 0 });
          };
          const virtual = {
            sessionId: s.id,
            write(text: string) {
              if (ended) throw new Error("Session detached");
              if (!s.inner) throw new Error("Process has exited");
              // The daemon watches writes too: an answer un-blocks a session waiting on it.
              for (const line of text.split("\n")) {
                if (!line) continue;
                let record: { type?: string; id?: unknown; sessionPath?: unknown } | undefined;
                try {
                  record = JSON.parse(line) as typeof record;
                } catch {
                  record = undefined;
                }
                if (record?.type === "extension_ui_response") {
                  if (typeof record.id === "string") s.pendingDialogs?.delete(record.id);
                  if (s.status === "blocked" && (!s.pendingDialogs || s.pendingDialogs.size === 0)) {
                    s.status = "working";
                    pushDaemon(s);
                  }
                } else if (record?.type === "prompt" || record?.type === "steer" || record?.type === "follow_up") {
                  s.stopRequested = false;
                  s.promptPending = true;
                } else if (record?.type === "clear_queue") {
                  s.pendingQueue = { steering: [], followUp: [] };
                } else if (record?.type === "new_session") {
                  s.file = undefined;
                  s.lineage = undefined;
                  s.lastPreview = undefined;
                  s.resetSeq = (s.resetSeq ?? 0) + 1;
                  if (!s.persona) {
                    s.title = "New session";
                    s.titleLocked = false;
                  }
                  s.pendingQueue = { steering: [], followUp: [] };
                  s.pendingDialogs?.clear();
                  pushDaemon(s);
                } else if (record?.type === "switch_session" && typeof record.sessionPath === "string") {
                  s.file = record.sessionPath;
                  s.pendingQueue = { steering: [], followUp: [] };
                  s.pendingDialogs?.clear();
                  pushDaemon(s);
                }
              }
              s.inner.write(text);
            },
            onStdout: (h: (chunk: string) => void) => {
              viewers.out.push(h);
              if (!replayed) {
                replayed = true;
                const pq = s.pendingQueue;
                const dialogs = s.pendingDialogs ? [...s.pendingDialogs.values()] : [];
                const live = s.liveReplayActive ? [...(s.liveReplay ?? [])] : [];
                if (live.length || (pq && (pq.steering.length > 0 || pq.followUp.length > 0)) || dialogs.length > 0) {
                  queueMicrotask(() => {
                    if (ended) return;
                    for (const line of live) h(`${line}\n`);
                    if (pq && (pq.steering.length > 0 || pq.followUp.length > 0)) {
                      h(`${JSON.stringify({ type: "queue_update", steering: pq.steering, followUp: pq.followUp })}\n`);
                    }
                    for (const d of dialogs) {
                      h(`${JSON.stringify(d)}\n`);
                    }
                  });
                }
              }
            },
            onStderr: (h: (chunk: string) => void) => void viewers.err.push(h),
            onExit: (h: (e: Exit) => void) => void viewers.exit.push(h),
            end: detach,
            kill: detach,
          };
          if (spec.attachTag) attachStarts.delete(spec.attachTag);
          return { transport: virtual as unknown as Transport, session: daemonInfo(s) };
        },
        async killSession(sessionId: string) {
          const s = daemonSessions.get(sessionId);
          s?.inner?.kill();
        },
        async removeSession(sessionId: string) {
          const own = daemonSessions.get(sessionId);
          if (!own) return;
          const targets = [own, ...daemonTree(sessionId).filter((d) => !d.file)];
          for (const target of targets) removeFakeDaemon(target);
        },
        async stopTree(sessionId: string, opts?: { force?: boolean }) {
          const own = daemonSessions.get(sessionId);
          for (const s of [own, ...daemonTree(sessionId)]) {
            if (!s) continue;
            const pendingReply = pendingGroupReplies.get(s.id);
            if (pendingReply) {
              pendingGroupReplies.delete(s.id);
              clearTimeout(pendingReply.timer);
              const pendingGroup = fakeGroupById(pendingReply.groupId);
              if (pendingGroup) {
                pendingGroup.respondingPersonaId = undefined;
                pendingGroup.respondingState = undefined;
                pendingGroup.updatedAt = Date.now();
                pushGroupActivity(pendingGroup);
              }
            }
            s.pendingQueue = { steering: [], followUp: [] };
            s.pendingDialogs?.clear();
            s.stopRequested = true;
            if (opts?.force || s.stopping) {
              // Force is the daemon's answer, not the process's: the UI unlocks
              // before the process is gone, and its exit is an expected one.
              s.stopping = false;
              s.status = "idle";
              s.loaded = false;
              pushDaemon(s);
              s.inner?.kill();
              continue;
            }
            // An idle at-rest session has no run to enforce against: as the real
            // daemon does, its stop finishes at once while a working child may
            // still be wedged behind it.
            if (s.status !== "working" && s.status !== "blocked" && !s.starting && !s.promptPending) {
              s.stopping = false;
              s.status = "idle";
              pushDaemon(s);
              continue;
            }
            s.stopping = true;
            pushDaemon(s);
            daemonWrite(s, { type: "clear_queue" });
            daemonWrite(s, { type: "abort" });
          }
        },
        async stopAll() {
          fakeDaemonHarness.lifecycle.stopAllCalls++;
          void Storage.setItem("harness.daemonLifecycle", JSON.stringify(fakeDaemonHarness.lifecycle));
          for (const s of daemonSessions.values()) {
            s.pendingQueue = { steering: [], followUp: [] };
            daemonWrite(s, { type: "clear_queue" });
            daemonWrite(s, { type: "abort" });
          }
        },
        markRead(sessionId: string) {
          const s = daemonSessions.get(sessionId);
          if (s) {
            s.turnUnseenReply = false;
            s.unseenTurns = 0;
            if (s.unread || (s.unreadCount ?? 0) > 0) {
              clearFakeUnread(s);
              pushDaemon(s);
            }
          }
        },
        setSessionViewing(sessionId: string, viewing: boolean) {
          const s = daemonSessions.get(sessionId);
          if (!s) return;
          s.viewing = viewing;
          if (viewing) {
            s.turnUnseenReply = false;
            s.unseenTurns = 0;
            if (s.unread || (s.unreadCount ?? 0) > 0) {
              clearFakeUnread(s);
              pushDaemon(s);
            }
          }
        },
        setRuntimeMode(sessionId: string, mode: RuntimeMode) {
          const s = daemonSessions.get(sessionId);
          if (s) {
            s.runtimeMode = mode;
            pushDaemon(s);
          }
        },
        reportFile(sessionId: string, file?: string) {
          const s = daemonSessions.get(sessionId);
          const next = file || undefined;
          if (s && s.file !== next) {
            s.file = next;
            pushDaemon(s);
          }
        },
        async updatePersona(sessionId: string, update: { name?: string; avatar?: string | null; clearAvatar?: boolean; coat?: import("../mascot/geometry").CoatId | null; description?: string; persona?: string }) {
          const s = daemonSessions.get(sessionId);
          if (!s?.persona) throw new Error("no such Super Agent");
          if (update.name?.trim()) s.title = update.name.trim();
          if (update.clearAvatar === true || update.avatar === null || update.avatar === "") s.avatar = undefined;
          else if (update.avatar !== undefined) s.avatar = update.avatar;
          if (update.coat !== undefined) s.coat = update.coat || undefined;
          if (update.description !== undefined) s.description = update.description.trim() || undefined;
          pushDaemon(s);
          return daemonInfo(s);
        },
        async deletePersona(sessionId: string) {
          const s = daemonSessions.get(sessionId);
          if (!s?.persona) throw new Error("no such Super Agent");
          if ((s.personaId ?? "default") === "default") throw new Error("the default Super Agent cannot be deleted");
          removeFakeDaemon(s);
        },
        async discoverBots() {
          if (options.botScanDelay) await new Promise<void>((resolve) => setTimeout(resolve, options.botScanDelay));
          return options.discoveredBots ?? [];
        },
        async presetProbe(input: { presetId?: string; workspace?: string } = {}) {
          const base: PresetProbeResult = {
            ...(input.presetId ? { presetId: input.presetId } : {}),
            ...(input.workspace ? { workspace: input.workspace } : {}),
            git: {
              installed: true,
              ...(input.workspace ? { isRepository: true, root: input.workspace, remoteUrl: "git@github.com:blueberrycongee/pipi.git", repo: "blueberrycongee/pipi" } : {}),
            },
            gh: { installed: true, authenticated: true, account: "pip", host: "github.com" },
            agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, supportsTools: true }],
            wechat: { status: "unlinked" },
            flags: { groupBeta: false },
          };
          const override = options.presetProbe ?? {};
          const git = { ...base.git, ...(override.git ?? {}) };
          if (git.isRepository === false) {
            delete git.root;
            delete git.remoteUrl;
            delete git.repo;
          }
          return {
            ...base,
            ...override,
            git,
            gh: { ...base.gh, ...(override.gh ?? {}) },
            agents: override.agents ?? base.agents,
            wechat: override.wechat ?? base.wechat,
            channels: override.channels ?? { wechat: { channelType: "wechat", ...(override.wechat ?? base.wechat) } },
            flags: { groupBeta: false },
          } satisfies PresetProbeResult;
        },
        async adoptPersonaPreset(input: PersonaPresetAdoptInput) {
          if (!visiblePersonaPresets().some((preset) => preset.id === input.presetId)) throw new Error(`unknown or unavailable preset "${input.presetId}"`);
          if ((options.presetAdoptFailIds ?? []).includes(input.presetId)) throw new Error("preset adoption failed");
          options.onPresetAdopt?.(input);
          const root = input.presetId;
          const taken = new Set([...daemonSessions.values()].filter((known) => known.persona).map((known) => known.personaId ?? "default"));
          let personaId: string = root;
          for (let n = 2; taken.has(personaId); n++) personaId = `${root}-${n}`.slice(0, 48);
          const agentId = input.agentId || "pi";
          const runtimeMode: RuntimeMode = input.runtimeMode ?? (input.presetId === "tech-radar" ? "approval-required" : "auto-accept-edits");
          const s: FakeDaemonSession = {
            id: `s_fake_${++daemonSeq}`,
            title: input.name || input.presetId,
            titleLocked: true,
            persona: true,
            personaId,
            ...(input.coat ? { coat: input.coat as FakeDaemonSession["coat"] } : {}),
            ...(input.description ? { description: input.description } : {}),
            presetId: input.presetId,
            rosterCapability: "fake preset capability",
            cwd: fakePersonaDir(personaId),
            agentId,
            agentName: agentNameOf(agentId),
            driver: driverOf(agentId),
            initiator: "user",
            runtimeMode,
            status: "idle",
            unread: false,
            unreadCount: 0,
            loaded: false,
            depth: 0,
            createdAt: Date.now(),
            lastActive: Date.now(),
          };
          daemonSessions.set(s.id, s);
          pushDaemon(s);
          const workspace = input.config.workspace;
          const probe = await (this as { presetProbe: (input: { presetId?: string; workspace?: string }) => Promise<PresetProbeResult> }).presetProbe({ presetId: input.presetId, ...(workspace ? { workspace } : {}) });
          const ghReady = probe.gh.installed && probe.gh.authenticated;
          const repo = input.config.githubRepo ?? probe.git.repo ?? "owner/repo";
          const docsFolder = input.config.docsFolder ?? `${dataDir}/docs`;
          const selectedPacks = new Set(input.config.topicPacks ?? RADAR_TOPIC_PACKS.map((pack) => pack.id));
          const specs: Array<{ key: string; name: string; source: TriggerSource; prompt: string }> =
            input.presetId === "repo-auditor"
              ? [
                  {
                    key: "workspace-change-watch",
                    name: "Watch workspace changes",
                    source: probe.git.isRepository
                      ? { type: "command", command: "git rev-parse HEAD", cwd: workspace, intervalSeconds: 120, mode: "on-change" }
                      : { type: "fs", path: workspace ?? "/tmp/workspace", recursive: true, extensions: [...SOURCE_FILE_EXTENSIONS], events: ["add", "change"] },
                    prompt: "workspace changed",
                  },
                  { key: "weekly-deep-audit", name: "Weekly deep audit", source: { type: "schedule", cron: "0 10 * * 1" }, prompt: "weekly audit" },
                ]
              : input.presetId === "github-steward"
                ? [
                    {
                      key: "failed-ci-watch",
                      name: ghReady ? "Watch failed CI runs" : "Watch repository releases",
                      source: ghReady
                        ? { type: "command", command: `gh run list --repo ${repo} --status failure --limit 5 --json databaseId,headBranch,displayTitle,url`, intervalSeconds: 180, mode: "on-change" }
                        : { type: "http", url: `https://github.com/${repo}/releases.atom`, intervalSeconds: 300, extract: "rss", condition: "new-items" },
                      prompt: "ci changed",
                    },
                    ...(ghReady
                      ? [{
                          key: "review-requested-watch",
                          name: "Watch review requests",
                          source: { type: "command" as const, command: `gh search prs --repo ${repo} --review-requested=@me --state=open --json number,title,url`, intervalSeconds: 240, mode: "on-change" as const },
                          prompt: "reviews changed",
                        }]
                      : []),
                  ]
                : input.presetId === "tech-radar"
                  ? [
                      ...RADAR_TOPIC_PACKS.filter((pack) => selectedPacks.has(pack.id)).map((pack) => ({
                        key: `radar-${pack.id}-watch`,
                        name: pack.title(),
                        source: { type: "http" as const, url: pack.url, intervalSeconds: 900, extract: "rss" as const, condition: "new-items" as const },
                        prompt: "radar feed changed",
                      })),
                      ...(input.config.customRssUrl
                        ? [{
                            key: "radar-custom-feed-watch",
                            name: "Watch custom feed",
                            source: { type: "http" as const, url: input.config.customRssUrl, intervalSeconds: 900, extract: "rss" as const, condition: "new-items" as const },
                            prompt: "custom radar feed changed",
                          }]
                        : []),
                      { key: "radar-daily-digest", name: "Daily radar digest", source: { type: "schedule" as const, cron: "0 18 * * *" }, prompt: "daily radar digest" },
                    ]
                  : input.presetId === "docs-notes"
                    ? [
                        {
                          key: "docs-change-watch",
                          name: "Watch Markdown notes",
                          source: { type: "fs", path: docsFolder, recursive: true, extensions: ["md"], events: ["add", "change"] },
                          prompt: "docs changed",
                        },
                      ]
                    : [];
          const wanted = input.selectedTriggerKeys ? new Set(input.selectedTriggerKeys) : undefined;
          const triggers = specs.filter((spec) => !wanted || wanted.has(spec.key)).map((spec) =>
            createFakeTrigger({
              name: `${s.title}: ${input.triggerTitles?.[spec.key]?.trim() || spec.name}`,
              source: spec.source,
              prompt: spec.prompt,
              target: { type: "persona", personaId, agent: agentId, runtimeMode },
              enabled: true,
            }),
          );
          if (channelTypeForPreset(input.presetId) === "slack") {
            fakeSlack.boundPersonaId = personaId;
            pushSlack();
          }
          return {
            session: daemonInfo(s),
            triggers,
            kickoffPrompt: channelTypeForPreset(input.presetId) ? "" : `Preset kickoff for ${input.presetId}`,
            probe,
          };
        },
        async channelStatus(channelType: string) {
          if (channelType === "wechat") return { channelType: "wechat", ...fakeWechat };
          if (channelType === "slack") return { channelType: "slack", ...fakeSlack, meta: { ...fakeSlack.meta } };
          if (channelType === "imessage") return { channelType: "imessage", ...fakeIMessage, meta: { ...fakeIMessage.meta } };
          throw new Error(`unknown channel "${channelType}"`);
        },
        async channelsStatus() {
          return {
            wechat: { channelType: "wechat", ...fakeWechat },
            slack: { channelType: "slack", ...fakeSlack, meta: { ...fakeSlack.meta } },
            imessage: { channelType: "imessage", ...fakeIMessage, meta: { ...fakeIMessage.meta } },
          };
        },
        async channelAction<T = Record<string, unknown>>(channelType: string, action: string, params: Record<string, unknown> = {}) {
          if (channelType === "wechat") {
            if (action === "qr_start") return (await client.wechatQrStart()) as unknown as T;
            if (action === "qr_poll") return (await client.wechatQrPoll(String(params.qrToken ?? ""))) as unknown as T;
            if (action === "pair_reset") return (await client.wechatPairReset()) as unknown as T;
            throw new Error(`unsupported channel action "${action}"`);
          }
          if (channelType === "slack") {
            if (action === "manifest") {
              const manifest = {
                display_information: { name: "pipi" },
                settings: { socket_mode_enabled: true },
              };
              return { manifest, json: JSON.stringify(manifest, null, 2) } as unknown as T;
            }
            if (action === "configure") {
              const appToken = String(params.appToken ?? "").trim();
              const botToken = String(params.botToken ?? "").trim();
              if (!botToken.startsWith("xoxb-")) throw new Error("Bot Token must start with xoxb-");
              if (!appToken.startsWith("xapp-")) throw new Error("App-Level Token must start with xapp-");
              const personaId = typeof params.personaId === "string" && params.personaId ? params.personaId : undefined;
              fakeSlackConfigureCalls.push({ appToken, botToken, ...(personaId ? { personaId } : {}) });
              const allowedUsers = Array.isArray(params.allowedUsers) ? params.allowedUsers.map(String) : fakeSlack.meta.allowedUsers;
              const allowedChannels = Array.isArray(params.allowedChannels) ? params.allowedChannels.map(String) : fakeSlack.meta.allowedChannels;
              fakeSlack = {
                status: "connected",
                accountId: "T_ACME",
                boundPersonaId: personaId ?? fakeSlack.boundPersonaId,
                pairingCode: "741852",
                pairedCount: allowedUsers.length,
                meta: {
                  teamName: "Acme Workspace",
                  botUserId: "U_BOT",
                  botName: "pipi-bot",
                  allowedUserCount: allowedUsers.length,
                  allowedChannelCount: allowedChannels.length,
                  allowedUsers,
                  allowedChannels,
                  socketConnected: true,
                },
              };
              pushSlack();
              return {
                status: "connected",
                accountId: "T_ACME",
                teamName: "Acme Workspace",
                botUserId: "U_BOT",
                botName: "pipi-bot",
              } as unknown as T;
            }
            if (action === "update_allowlist") {
              const allowedUsers = Array.isArray(params.allowedUsers) ? params.allowedUsers.map(String).filter(Boolean) : fakeSlack.meta.allowedUsers;
              const allowedChannels = Array.isArray(params.allowedChannels) ? params.allowedChannels.map(String).filter(Boolean) : fakeSlack.meta.allowedChannels;
              fakeSlack = {
                ...fakeSlack,
                pairedCount: allowedUsers.length,
                meta: {
                  ...fakeSlack.meta,
                  allowedUsers,
                  allowedChannels,
                  allowedUserCount: allowedUsers.length,
                  allowedChannelCount: allowedChannels.length,
                },
              };
              pushSlack();
              return { allowedUsers, allowedChannels } as unknown as T;
            }
            if (action === "pair_reset") {
              fakeSlack = { ...fakeSlack, pairingCode: "963258" };
              pushSlack();
              return { pairingCode: fakeSlack.pairingCode, expiresAt: Date.now() + 600_000, rotation: 2 } as unknown as T;
            }
            throw new Error(`unsupported channel action "${action}"`);
          }
          if (channelType === "imessage") {
            fakeIMessageActions.push({ action, params });
            if (action === "check_permissions") {
              const nextPatch = fakeIMessageProbeScript.shift();
              if (nextPatch) fakeIMessage.meta = { ...fakeIMessage.meta, ...nextPatch };
              pushIMessage();
              return { channelType: "imessage", ...fakeIMessage, meta: { ...fakeIMessage.meta } } as unknown as T;
            }
            if (action === "open_fda_settings") {
              mirrorIMessageProbe();
              return {
                ok: fakeIMessage.meta.platformSupported,
                opened: fakeIMessage.meta.platformSupported,
                url: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
              } as unknown as T;
            }
            if (action === "update_config" || action === "set_allowlist") {
              if (Array.isArray(params.allowedHandles)) {
                fakeIMessage.meta.allowedHandles = params.allowedHandles.map(String).filter(Boolean);
                fakeIMessage.meta.allowedHandlesCount = fakeIMessage.meta.allowedHandles.length;
              }
              if (typeof params.allowSelfChat === "boolean") fakeIMessage.meta.allowSelfChat = params.allowSelfChat;
              if (typeof params.selfChatPrefix === "string") fakeIMessage.meta.selfChatPrefix = params.selfChatPrefix;
              pushIMessage();
              return { channelType: "imessage", ...fakeIMessage, meta: { ...fakeIMessage.meta } } as unknown as T;
            }
            if (action === "connect") {
              if (Array.isArray(params.allowedHandles)) {
                fakeIMessage.meta.allowedHandles = params.allowedHandles.map(String).filter(Boolean);
                fakeIMessage.meta.allowedHandlesCount = fakeIMessage.meta.allowedHandles.length;
              }
              if (!fakeIMessage.meta.platformSupported) {
                return { channelType: "imessage", ...fakeIMessage, ok: false, error: "iMessage is only supported on macOS." } as unknown as T;
              }
              if (!fakeIMessage.meta.fullDiskAccess) {
                fakeIMessage.meta.lastError = "Full Disk Access is required to read ~/Library/Messages/chat.db.";
                pushIMessage();
                return { channelType: "imessage", ...fakeIMessage, ok: false, error: fakeIMessage.meta.lastError } as unknown as T;
              }
              fakeIMessage.status = "connected";
              fakeIMessage.accountId = "local-imessage";
              fakeIMessage.pairingCode = fakeIMessage.pairingCode ?? "482910";
              fakeIMessage.meta.lastError = null;
              if (typeof params.personaId === "string" && params.personaId && !fakeIMessage.boundPersonaId) {
                fakeIMessage.boundPersonaId = params.personaId;
                fakeIMessageBindCalls.push(params.personaId);
              }
              pushIMessage();
              return { channelType: "imessage", ...fakeIMessage, meta: { ...fakeIMessage.meta }, ok: true } as unknown as T;
            }
            if (action === "pair_reset") {
              fakeIMessage.pairingCode = "773311";
              pushIMessage();
              return { pairingCode: fakeIMessage.pairingCode, expiresAt: Date.now() + 600_000, rotation: 2 } as unknown as T;
            }
            throw new Error(`unsupported channel action "${action}"`);
          }
          throw new Error(`unknown channel "${channelType}"`);
        },
        async channelDisconnect(channelType: string) {
          if (channelType === "wechat") {
            await client.wechatDisconnect();
            return { channelType, ok: true };
          }
          if (channelType === "slack") {
            fakeSlackDisconnectCalls += 1;
            fakeSlack = {
              status: "unlinked",
              pairedCount: 0,
              meta: {
                allowedUserCount: 0,
                allowedChannelCount: 0,
                allowedUsers: [],
                allowedChannels: [],
                socketConnected: false,
              },
            };
            pushSlack();
            return { channelType, ok: true };
          }
          if (channelType === "imessage") {
            fakeIMessage = {
              status: "unlinked",
              accountId: undefined,
              boundPersonaId: undefined,
              pairingCode: undefined,
              pairedCount: 0,
              meta: {
                ...fakeIMessage.meta,
                allowedHandles: [],
                allowedHandlesCount: 0,
                allowSelfChat: false,
                selfChatPrefix: "",
                lastError: null,
              },
            };
            pushIMessage();
            return { channelType, ok: true };
          }
          throw new Error(`unknown channel "${channelType}"`);
        },
        async channelBindPersona(channelType: string, personaId: string) {
          if (channelType === "wechat") {
            await client.wechatBindPersona(personaId);
            return { channelType, ok: true };
          }
          if (channelType === "slack") {
            fakeSlackBindCalls.push(personaId);
            fakeSlack = { ...fakeSlack, boundPersonaId: personaId };
            pushSlack();
            return { channelType, ok: true };
          }
          if (channelType === "imessage") {
            fakeIMessageBindCalls.push(personaId);
            fakeIMessage.boundPersonaId = personaId;
            pushIMessage();
            return { channelType, ok: true };
          }
          throw new Error(`unknown channel "${channelType}"`);
        },
        async wechatStatus() {
          return { ...fakeWechat };
        },
        async wechatQrStart() {
          fakeWechatQrActive = true;
          fakeWechatQrPolls = 0;
          return { qrUrl: "https://weixin.example.test/qr", qrToken: "fake-qr" };
        },
        async wechatQrPoll(qrToken: string) {
          if (!fakeWechatQrActive || qrToken !== "fake-qr") throw new Error("no active QR login session");
          fakeWechatQrPolls += 1;
          fakeWechatQrPollCount += 1;
          mirrorWechatProbe();
          if (fakeWechatQrScript) {
            const step = fakeWechatQrScript[Math.min(fakeWechatQrPolls - 1, fakeWechatQrScript.length - 1)] ?? "waiting";
            if (step === "waiting") return { status: "waiting" as const };
            if (step === "scanned") return { status: "waiting" as const, scanned: true };
            if (step === "expired") {
              fakeWechatQrActive = false;
              return { status: "expired" as const };
            }
            if (step === "error") {
              fakeWechatQrActive = false;
              throw new Error("iLink: no active QR login session");
            }
          } else if (fakeWechatQrPolls < 2) {
            return { status: "waiting" as const };
          }
          fakeWechatQrActive = false;
          fakeWechat = { ...fakeWechat, status: "connected", accountId: "fake-wechat-bot", pairingCode: "654321" };
          pushWechat();
          if ((fakeWechat.pairedCount ?? 0) === 0) scheduleAutoPair();
          return { status: "connected" as const, accountId: "fake-wechat-bot" };
        },
        async wechatDisconnect() {
          clearTimeout(fakeWechatPairTimer);
          fakeWechatQrActive = false;
          fakeWechat = { status: "unlinked", pairingCode: undefined, pairedCount: 0, boundPersonaId: undefined, accountId: undefined };
          pushWechat();
          return { ok: true };
        },
        async wechatPairReset() {
          fakeWechat.pairingCode = "123456";
          pushWechat();
          return { pairingCode: fakeWechat.pairingCode, expiresAt: Date.now() + 600_000, rotation: 2 };
        },
        async wechatBindPersona(personaId: string) {
          fakeWechatBindCalls.push(personaId);
          fakeWechat.boundPersonaId = personaId;
          pushWechat();
          return { ok: true };
        },
        async send() {
          if (options.presetKickoffFail) throw new Error("kickoff send failed");
          return { queued: true };
        },
        async importPersona(input: PersonaImportInput) {
          const key = `${input.source}:${input.sourceId}`;
          // The scripted failure: this one bot's write fails, the others still land.
          if ((options.botImportFailIds ?? []).includes(key)) throw new Error(`${input.name} could not be written`);
          const held = [...daemonSessions.values()].find(
            (known) => known.persona && known.importedFrom?.source === input.source && known.importedFrom?.sourceId === input.sourceId,
          );
          if (held) return { session: daemonInfo(held), created: false };
          const base = input.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 32) || "persona";
          const root = base === "pip" || base === "default" ? "persona" : base;
          const taken = new Set([...daemonSessions.values()].filter((known) => known.persona).map((known) => known.personaId ?? "default"));
          let personaId = root;
          for (let n = 2; taken.has(personaId); n++) personaId = `${root}-${n}`.slice(0, 48);
          const agentId = input.agentId || "pi";
          const s: FakeDaemonSession = {
            id: `s_fake_${++daemonSeq}`,
            title: input.name,
            titleLocked: true,
            persona: true,
            personaId,
            ...(input.coat ? { coat: input.coat as FakeDaemonSession["coat"] } : {}),
            ...(input.description ? { description: input.description } : {}),
            importedFrom: {
              source: input.source as NonNullable<DaemonSession["importedFrom"]>["source"],
              sourceId: input.sourceId,
              ...(input.sourceDisplayPath ? { sourceDisplayPath: input.sourceDisplayPath } : {}),
              importedAt: Date.now(),
            },
            cwd: fakePersonaDir(personaId),
            agentId,
            agentName: agentNameOf(agentId),
            driver: driverOf(agentId),
            initiator: "user",
            runtimeMode: "full-access",
            status: "idle",
            unread: false,
            unreadCount: 0,
            loaded: false,
            depth: 0,
            createdAt: Date.now(),
            lastActive: Date.now(),
          };
          daemonSessions.set(s.id, s);
          pushDaemon(s);
          return { session: daemonInfo(s), created: true };
        },
        async startSession(input: Parameters<DaemonClient["startSession"]>[0]) {
          const parent = input.parentId ? daemonSessions.get(input.parentId) : undefined;
          const personaId = input.persona ? (legacy ? "default" : input.personaId || "default") : undefined;
          const held = input.persona
            ? [...daemonSessions.values()].find((known) => known.persona && (legacy || (known.personaId ?? "default") === personaId))
            : undefined;
          if (held && input.replacePersona !== held.id) throw new Error(`${legacy ? "the" : "this"} Super Agent already runs as ${held.id}`);
          if (input.replacePersona && !held) throw new Error("the Super Agent changed; refresh before switching");
          const nextLineage = held
            ? extendSessionLineage({
                previousLineage: held.lineage,
                previous: { sessionId: held.id, file: held.file, agentId: held.agentId, agentName: held.agentName },
                next: { agentId: input.agentId, agentName: agentNameOf(input.agentId) },
                now: Date.now(),
                hasMessages: Boolean(held.file && ((sessionMessages.get(held.file)?.length ?? 0) > 0 || historyOf(held.file).length > 0)),
              })
            : input.continueFrom
              ? (() => {
                  const prev =
                    (input.continueFrom.sessionId ? daemonSessions.get(input.continueFrom.sessionId) : undefined) ??
                    (input.continueFrom.file ? [...daemonSessions.values()].find((k) => k.file === input.continueFrom!.file) : undefined);
                  const prevFile = prev?.file ?? input.continueFrom.file;
                  return extendSessionLineage({
                    previousLineage: prev?.lineage ?? input.lineage,
                    previous: {
                      sessionId: prev?.id ?? input.continueFrom.sessionId ?? "",
                      file: prevFile,
                      agentId: prev?.agentId ?? input.continueFrom.agentId ?? "pi",
                      agentName: prev?.agentName ?? input.continueFrom.agentName ?? prev?.agentId ?? input.continueFrom.agentId ?? "Pi",
                    },
                    next: { agentId: input.agentId, agentName: agentNameOf(input.agentId) },
                    now: Date.now(),
                    hasMessages: Boolean(prevFile && ((sessionMessages.get(prevFile)?.length ?? 0) > 0 || historyOf(prevFile).length > 0)),
                  });
                })()
              : sanitizeSessionLineage(input.lineage);
          if (held) removeFakeDaemon(held);
          const cwd = input.persona ? fakePersonaDir(personaId) : (input.cwd ?? "");
          const wt = input.worktree && api.createWorktree ? await api.createWorktree(cwd, input.agentId) : undefined;
          const s: FakeDaemonSession = {
            id: `s_fake_${++daemonSeq}`,
            title: input.title || (input.persona ? (legacy ? "Pip" : input.personaName || held?.title || "Pip") : "New session"),
            ...(input.title || input.persona ? { titleLocked: true } : {}),
            ...(input.persona ? { persona: true, ...(legacy ? {} : { personaId }), ...(input.personaCoat || held?.coat ? { coat: input.personaCoat ?? held?.coat } : {}), ...(input.personaDescription || held?.description ? { description: input.personaDescription ?? held?.description } : {}) } : {}),
            cwd: wt?.path ?? cwd,
            ...(nextLineage.length ? { lineage: nextLineage } : {}),
            agentId: input.agentId,
            agentName: agentNameOf(input.agentId),
            driver: driverOf(input.agentId),
            parentId: input.parentId,
            initiator: "user",
            runtimeMode: input.runtimeMode ?? "full-access",
            worktree: wt ?? fakeWorktrees.find((w) => cwd === w.path),
            status: input.message ? "working" : "idle",
            unread: false,
            unreadCount: 0,
            loaded: false,
            depth: parent ? parent.depth + 1 : 0,
            createdAt: Date.now(),
            lastActive: Date.now(),
          };
          daemonSessions.set(s.id, s);
          pushDaemon(s);
          try {
            s.inner = await spawnDaemonProcess(s);
          } catch (error) {
            s.status = "failed";
            pushDaemon(s);
            throw error;
          }
          s.loaded = true;
          pushDaemon(s);
          if (input.model) {
            const slash = input.model.indexOf("/");
            daemonWrite(s, { type: "set_model", provider: input.model.slice(0, slash), modelId: input.model.slice(slash + 1) });
          }
          for (const [configId, value] of Object.entries(input.modelConfigs ?? {})) {
            daemonWrite(s, { type: "set_model_config", configId, value });
          }
          if (input.thinking) daemonWrite(s, { type: "set_thinking_level", level: input.thinking });
          if (input.message) daemonWrite(s, { type: "prompt", message: input.message });
          return daemonInfo(s);
        },
        configure() {},
        prewarm(spec: DaemonAttachSpec) {
          const scripted = options.prewarmCatalogs?.[spec.agentId];
          if (!scripted) return;
          setTimeout(() => {
            liveCatalogs[spec.agentId] = scripted.catalog;
            daemonCallbacks?.onCatalog?.(spec.agentId, scripted.catalog);
          }, scripted.delayMs ?? 0);
        },
        clearCatalog() {},
        setWorkspaces() {},
        async workspaceHealth(workspaces: string[]) {
          const missing = new Set(options.workspaceHealth?.missingWorkspaces ?? []);
          const staleSessionIds = (options.workspaceHealth?.staleSessionIds ?? []).filter((id) => daemonSessions.has(id));
          return {
            missingWorkspaces: workspaces.filter((path) => missing.has(path)),
            ephemeralWorkspaces: [...(options.workspaceHealth?.ephemeralWorkspaces ?? [])],
            staleSessionCount: staleSessionIds.length,
            staleSessionIds,
          };
        },
        async pruneStale(prune: { sessionIds?: string[] } = {}) {
          const ids = prune.sessionIds ?? options.workspaceHealth?.staleSessionIds ?? [];
          let removedSessions = 0;
          for (const id of ids) {
            const session = daemonSessions.get(id);
            if (!session || session.persona) continue;
            removeFakeDaemon(session);
            removedSessions++;
          }
          return { removedSessions };
        },
        ...memoryApi,
        async listTriggers() {
          return triggersSnapshot();
        },
        async createTrigger(input: TriggerInput) {
          return createFakeTrigger(input);
        },
        async updateTrigger(triggerId: string, patch: TriggerInput) {
          return updateFakeTrigger(triggerId, patch);
        },
        async deleteTrigger(triggerId: string) {
          triggerOf(triggerId);
          triggerState.triggers = triggerState.triggers.filter((t) => t.id !== triggerId);
          pushTriggers();
        },
        async testTrigger(triggerId: string, mode: TriggerTestMode) {
          return testFakeTrigger(triggerId, mode);
        },
        async setTriggersPaused(paused: boolean) {
          triggerState.pausedAll = paused;
          pushTriggers();
          return paused;
        },
        async setWebhookPort(port: number | undefined) {
          triggerState.webhookPort = port;
          triggerState.triggers = triggerState.triggers.map(withAddress);
          pushTriggers();
          return port;
        },
        async recentEvents(limit = 50) {
          return triggerState.events.slice(-limit);
        },
        async externalMcp() {
          return { url: "http://127.0.0.1:49999/mcp", token: "fake" };
        },
        async installCli() {
          return "/Users/pip/.local/bin/pipix";
        },
        async listGroups() {
          return fakeGroups.map(cloneGroup);
        },
        async readGroup(id: string, limit = 50) {
          const group = requireFakeGroup(id);
          return { ...cloneGroup(group), messages: group.messages.slice(-Math.max(1, Math.min(limit, 200))).map((m) => ({ ...m })) };
        },
        async createGroup(input: { name: string; memberPersonaIds: string[]; defaultPersonaId?: string }) {
          const memberPersonaIds = cleanFakeMemberIds(input.memberPersonaIds);
          for (const personaId of memberPersonaIds) {
            if (!fakePersonaOf(personaId)) throw new Error(`no such Super Agent "${personaId}"`);
          }
          const now = Date.now();
          const group: GroupRecord = {
            id: `g_fake_${++fakeGroupSeq}`,
            name: input.name.replace(/\s+/g, " ").trim(),
            memberPersonaIds,
            defaultPersonaId: input.defaultPersonaId && memberPersonaIds.includes(input.defaultPersonaId) ? input.defaultPersonaId : memberPersonaIds[0],
            createdAt: now,
            updatedAt: now,
            unreadCount: 0,
            messages: [],
          };
          if (!group.name) throw new Error("group name is required");
          fakeGroups.push(group);
          daemonCallbacks?.onGroupUpdate?.(cloneGroup(group));
          return cloneGroup(group);
        },
        async updateGroup(id: string, patch: { name?: string; memberPersonaIds?: string[]; defaultPersonaId?: string }) {
          const group = requireFakeGroup(id);
          if (patch.name !== undefined) {
            const name = patch.name.replace(/\s+/g, " ").trim();
            if (!name) throw new Error("group name is required");
            group.name = name;
          }
          if (patch.memberPersonaIds !== undefined) {
            group.memberPersonaIds = cleanFakeMemberIds(patch.memberPersonaIds);
            for (const personaId of group.memberPersonaIds) {
              if (!fakePersonaOf(personaId)) throw new Error(`no such Super Agent "${personaId}"`);
            }
            if (!group.memberPersonaIds.includes(group.defaultPersonaId)) group.defaultPersonaId = group.memberPersonaIds[0];
          }
          if (patch.defaultPersonaId !== undefined) {
            if (!group.memberPersonaIds.includes(patch.defaultPersonaId)) throw new Error("defaultPersonaId must be a member");
            group.defaultPersonaId = patch.defaultPersonaId;
          }
          group.updatedAt = Date.now();
          daemonCallbacks?.onGroupUpdate?.(cloneGroup(group));
          return cloneGroup(group);
        },
        async deleteGroup(id: string) {
          const index = fakeGroups.findIndex((group) => group.id === id);
          if (index < 0) throw new Error("group not found");
          fakeGroups.splice(index, 1);
          daemonCallbacks?.onGroupDeleted?.(id);
        },
        async sendGroupMessage(id: string, text: string, opts?: { mentions?: string[]; attachments?: string[]; images?: Array<{ type: "image"; data: string; mimeType: string }> }) {
          const group = requireFakeGroup(id);
          const body = String(text || "");
          const rawAttachments = Array.isArray(opts?.attachments) ? opts.attachments.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
          const validImages = Array.isArray(opts?.images)
            ? opts.images.filter((img) => Boolean(img && img.type === "image" && typeof img.data === "string" && img.data.length > 0))
            : [];
          if (!body.trim() && rawAttachments.length === 0 && validImages.length === 0) throw new Error("message is empty");
          const targetPersonaId = routeFakeGroup(group, opts?.mentions);
          const target = fakePersonaOf(targetPersonaId);
          if (!target) throw new Error(`no such Super Agent "${targetPersonaId}"`);
          const combinedAttachments = [
            ...rawAttachments,
            ...validImages.map((img) => `data:${img.mimeType || "image/png"};base64,${img.data}`),
          ];
          const userMessage = appendFakeGroupMessage(group, {
            role: "user",
            text: body,
            mentions: opts?.mentions,
            ...(combinedAttachments.length ? { attachments: combinedAttachments } : {}),
          });
          pushGroupMessage(group, userMessage);
          group.respondingPersonaId = targetPersonaId;
          group.respondingState = "working";
          pushGroupActivity(group);
          const summary = body.trim()
            ? (body.length > 140 ? `${body.slice(0, 140)}…` : body)
            : `${validImages.length || combinedAttachments.length} attachment(s)`;
          const replyText = `${target.title} here — I received “${summary}”.`;
          const replyTimer = setTimeout(() => {
            pendingGroupReplies.delete(target.id);
            if (!fakeGroupById(group.id)) return;
            const reply = appendFakeGroupMessage(group, {
              role: "assistant",
              senderPersonaId: targetPersonaId,
              senderName: target.title,
              text: replyText,
            });
            group.lastActivePersonaId = targetPersonaId;
            group.lastActiveAt = Date.now();
            group.unreadCount += 1;
            group.updatedAt = Date.now();
            group.respondingPersonaId = undefined;
            group.respondingState = undefined;
            pushGroupMessage(group, reply);
            pushGroupActivity(group);
          }, options.runDelay || 20);
          pendingGroupReplies.set(target.id, { groupId: group.id, timer: replyTimer });
          return { targetPersonaId };
        },
        async markGroupRead(id: string) {
          const group = requireFakeGroup(id);
          group.unreadCount = 0;
          group.updatedAt = Date.now();
          pushGroupActivity(group);
        },
        close() {},
      };
      for (const s of daemonSessions.values()) {
        if (!s.unannounced) pushDaemon(s);
      }
      if (options.catalogs) {
        for (const [agentId, catalog] of Object.entries(options.catalogs)) {
          callbacks.onCatalog?.(agentId, catalog);
        }
      }
      pushTriggers();
      pushWechat();
      pushSlack();
      pushIMessage();
      return client as unknown as DaemonClient;
    },
    ...memoryApi,
    listSessions: async (cwd) => byWorkspace[cwd] ?? sessions,
    async listWorkspaceSessions(cwds) {
      return Object.fromEntries(cwds.map((cwd) => [cwd, byWorkspace[cwd] ?? sessions]));
    },
    // The session file's contents answer at once even while the agent is slow
    // to attach — what `switch_session`'s own `get_messages` will confirm.
    async readSessionSnapshot(path) {
      if (options.snapshotDelay) await new Promise<void>((resolve) => setTimeout(resolve, options.snapshotDelay));
      const messages = sessionMessages.get(path) ?? historyOf(path);
      if (!messages.length) return undefined;
      const summary = [...sessions, ...Object.values(byWorkspace).flat()].find((s) => s.path === path);
      return { kind: summary?.agentId && summary.agentId !== "pi" ? "external" : "pi", agentId: summary?.agentId, messages };
    },
    async deleteSession(path) {
      sessions = sessions.filter((s) => s.path !== path);
      for (const cwd of Object.keys(byWorkspace)) {
        byWorkspace[cwd] = byWorkspace[cwd].filter((s) => s.path !== path);
      }
    },
    storedCredentials: async () => stored,
    async saveApiKey(provider) {
      stored = { ...stored, [provider]: "api_key" };
      options.noModels = false;
      defaultModel = MODELS[0];
      defaultThinking = "medium";
    },
    async removeCredential(provider) {
      const { [provider]: _, ...rest } = stored;
      stored = rest;
    },
    pickFolder: async () => options.pickedFolder,
    pickImage: async () => options.pickedImage,
    startRemoteHost: async () => fakeRemoteHost(options, sent),
    pickFile: async () => options.pickedFile,
    pickSaveFile: async () => options.pickedSaveFile,
    revealPath: async () => undefined,
    async openPath(path) {
      opens.push({ editor: "system", path });
      options.onOpened?.(opens);
    },
    probeEditors: async () => options.editors ?? [],
    async discoverBots() {
      if (options.botScanDelay) await new Promise<void>((resolve) => setTimeout(resolve, options.botScanDelay));
      return options.discoveredBots ?? [];
    },
    async acpRegistry() {
      fakeAcpRegistryHarness.calls += 1;
      return options.acpRegistry ?? { ok: false, error: "the scripted ACP registry is offline" };
    },
    ...(options.agentCliUpdates === undefined
      ? {}
      : (() => {
          fakeAgentCliUpdatesHarness.checkCalls = 0;
          fakeAgentCliUpdatesHarness.upgradeCalls = 0;
          fakeAgentCliUpdatesHarness.skipped = {};
          fakeAgentCliUpdatesHarness.ignored = [];
          const failIds = new Set(options.agentCliUpgradeFailIds ?? []);
          return {
            async checkAgentCliUpdates(req: { force?: boolean; agents?: AgentHarnessStatus[]; ignoredAgents?: string[] } = {}) {
              fakeAgentCliUpdatesHarness.checkCalls += 1;
              const ignoredSet = new Set([
                ...fakeAgentCliUpdatesHarness.ignored,
                ...(Array.isArray(req.ignoredAgents) ? req.ignoredAgents : []),
              ]);
              const enabledIds = req.agents ? new Set(req.agents.map((a) => a.id)) : undefined;
              const updates = (options.agentCliUpdates ?? [])
                .filter((u) => !ignoredSet.has(u.agentId) && (!enabledIds || enabledIds.has(u.agentId)))
                .map((u) => {
                  const upgraded = upgradedVersions.get(u.agentId);
                  if (upgraded) {
                    return { ...u, currentVersion: upgraded, updateAvailable: false };
                  }
                  return {
                    ...u,
                    skipped: fakeAgentCliUpdatesHarness.skipped[u.agentId] === u.latestVersion,
                  };
                });
              return {
                ok: true as const,
                checkedAt: Date.now(),
                cached: !req.force,
                updates,
                skippedVersions: { ...fakeAgentCliUpdatesHarness.skipped },
                ignoredAgents: [...ignoredSet].sort(),
              };
            },
            async skipAgentCliUpdate(agentId: string, version: string) {
              fakeAgentCliUpdatesHarness.skipped[agentId] = version;
              return { ok: true, skippedVersions: { ...fakeAgentCliUpdatesHarness.skipped } };
            },
            async setAgentCliUpdateIgnored(agentId: string, ignored: boolean) {
              const next = new Set(fakeAgentCliUpdatesHarness.ignored);
              if (ignored) next.add(agentId);
              else next.delete(agentId);
              fakeAgentCliUpdatesHarness.ignored = [...next].sort();
              return { ok: true, ignoredAgents: [...fakeAgentCliUpdatesHarness.ignored] };
            },
            async upgradeAgentCli(input: { agentId: string; binaryPath: string; currentVersion?: string; latestVersion?: string }) {
              fakeAgentCliUpdatesHarness.upgradeCalls += 1;
              const item = (options.agentCliUpdates ?? []).find((u) => u.agentId === input.agentId);
              if (options.agentCliUpgradeDelay) {
                await new Promise<void>((resolve) => setTimeout(resolve, options.agentCliUpgradeDelay));
              }
              if (!item || !item.canAutoUpgrade || failIds.has(input.agentId)) {
                return {
                  ok: false,
                  agentId: input.agentId,
                  previousVersion: input.currentVersion ?? item?.currentVersion,
                  channel: item?.channel ?? "unknown",
                  channelLabel: item?.channelLabel ?? "Custom",
                  fallbackCommand: item?.upgradeCommand ?? "",
                  releaseUrl: item?.releaseUrl,
                  logs: ["Error: permission denied on global prefix"],
                  error: "permission denied on global prefix",
                };
              }
              const target = input.latestVersion ?? item.latestVersion;
              upgradedVersions.set(input.agentId, target);
              return {
                ok: true,
                agentId: input.agentId,
                previousVersion: input.currentVersion ?? item.currentVersion,
                newVersion: target,
                updated: true,
                channel: item.channel,
                channelLabel: item.channelLabel,
                fallbackCommand: item.upgradeCommand,
                releaseUrl: item.releaseUrl,
                logs: [`$ ${item.upgradeCommand}`, `Successfully upgraded ${item.agentName} to v${target}`],
              };
            },
          };
        })()),
    ...(options.musicPlaying === undefined
      ? {}
      : (() => {
          let playing = options.musicPlaying;
          fakeAudioHarness.probes = 0;
          fakeAudioHarness.setPlaying = (next) => {
            playing = next;
          };
          return {
            async probeSystemAudio() {
              fakeAudioHarness.probes++;
              return { playing: typeof playing === "function" ? playing() : Boolean(playing) };
            },
          };
        })()),
    async openInEditor(editor, path) {
      opens.push({ editor: editor.id, path });
      options.onOpened?.(opens);
    },
    async checkAppUpdate() {
      const u = options.update;
      if (!u) return null;
      fakeAppUpdateHarness.checkCalls++;
      return {
        version: u.version ?? "9.9.9",
        notes: u.notes ?? "A shinier coat, a steadier step, and everything a little quicker.",
        url: "https://github.com/blueberrycongee/pipi/releases",
        canInstall: u.canInstall ?? true,
        shell: u.shell ?? false,
      };
    },
    async downloadAppUpdate(onProgress, downloadOptions) {
      const u = options.update;
      if (!u) throw new Error("no update found");
      fakeAppUpdateHarness.downloadCalls++;
      const total = u.bytes ?? 24_000_000;
      const rate = u.rate ?? 60_000;
      const totalArg = u.unknownSize ? undefined : total;
      let received = 0;
      while (received < total) {
        if (downloadOptions?.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        if (downloadOptions?.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        received = Math.min(total, received + rate * 30);
        onProgress?.({ received, total: totalArg });
      }
    },
    // The real install never resolves: the app restarts first. So does the
    // fake — the "installing" card is what it leaves on screen.
    installAppUpdate: () => {
      fakeAppUpdateHarness.installCalls++;
      return new Promise<void>(() => {});
    },
    async installAppUpdateOnQuit() {
      const u = options.update;
      if (!u) throw new Error("no update downloaded");
      if (u.installOnQuitDelay) await new Promise<void>((resolve) => setTimeout(resolve, u.installOnQuitDelay));
      if (u.failInstallOnQuit) throw new Error("could not stage update on quit");
      fakeAppUpdateHarness.installOnQuitCalls++;
    },
    async checkAppPackage() {
      const u = options.update;
      if (!u?.package) return null;
      fakeAppUpdateHarness.checkCalls++;
      return {
        version: u.version ?? "9.9.9",
        build: u.build ?? 2,
        notes: u.notes ?? "A shinier coat, a steadier step, and everything a little quicker.",
        size: u.bytes ?? 480_000,
      };
    },
    downloadAppPackage(onProgress) {
      return api.downloadAppUpdate!(onProgress);
    },
    restartToPackage: () => {
      fakeAppUpdateHarness.installCalls++;
      return new Promise<void>(() => {});
    },
    isAppTranslocated: () => platform.os === "macos" && Boolean(options.update?.appTranslocated),
  };
  fakeAppUpdateHarness.checkCalls = 0;
  fakeAppUpdateHarness.downloadCalls = 0;
  fakeAppUpdateHarness.installCalls = 0;
  fakeAppUpdateHarness.installOnQuitCalls = 0;
  fakeDaemonHarness.lifecycle = { stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 0 };
  void Storage.setItem("harness.daemonLifecycle", JSON.stringify(fakeDaemonHarness.lifecycle));
  if (options.noDaemon) {
    delete api.connectDaemon;
  }
  return api;
}

/** The pairing code the scripted remote host offers, and the link its QR code holds. */
export const FAKE_PAIRING_CODE = "7K2Q9XM4TB1R";
export const FAKE_PAIRING_LINK = `pipi://pair?v=1&id=h_fake&n=Pip%27s%20Mac&a=192.168.1.23%3A47600&c=${FAKE_PAIRING_CODE}`;

/**
 * A scripted remote access daemon (`sidecar/remote-host.mjs`): reports itself
 * ready with one paired phone, offers a fixed pairing code when asked, and —
 * with `accessRequest` — a device of the account asks to be let in. The
 * commands the app writes are recorded in `sent`, as an agent's are.
 */
function fakeRemoteHost(options: FakeOptions, sent: Record<string, unknown>[]): Transport {
  let out: (chunk: string) => void = () => undefined;
  let exit: (exit: Exit) => void = () => undefined;
  const emit = (record: object) => setTimeout(() => out(`${JSON.stringify(record)}\n`), 0);
  const phone = { id: "d_phone", name: "iPhone", platform: "ios", createdAt: Date.now() - 3 * 86_400_000, lastSeenAt: Date.now() - 2 * 3_600_000, route: "lan", online: false };
  let devices = [phone];
  let mesh = [
    { id: "h_fake", name: "Pip's Mac", platform: "darwin", role: "desktop", online: true, route: "local", scope: "full-control", self: true, direction: "self", addresses: ["192.168.1.23:47600"] },
    { id: "h_linux", name: "Build Linux", platform: "linux", role: "headless", online: true, route: "lan", scope: "full-control", direction: "outbound", meshPeer: true, addresses: ["10.0.0.24:47600"], lastSeenAt: Date.now() - 45_000 },
  ];
  const hostStatus = () => ({
    type: "host_status",
    hostId: "h_fake",
    name: "Pip's Mac",
    pid: 4242,
    startedAt: Date.now() - 60_000,
    standalone: true,
    mode: "headless",
    role: "desktop",
    capabilities: ["remote", "mesh", "push", "headless"],
    listenPort: 47600,
    controlPort: 48123,
    cloud: { state: "online", url: "https://relay.example.com", healthy: true, latencyMs: 42, region: "sfo", version: "1" },
    trust: { autoMesh: true, enrolled: true, certified: true, meshGrantReady: true, meshDeviceId: "mesh_h_fake", lastSyncAt: Date.now() - 5_000 },
    at: Date.now(),
  });
  const emitMesh = () => emit({ type: "mesh_devices", devices: mesh, at: Date.now() });
  const action = (command: Record<string, unknown>, name: string, ok: boolean, extra: Record<string, unknown> = {}) =>
    emit({ type: "mesh_action", action: name, ok, ...(typeof command.requestId === "string" ? { requestId: command.requestId } : {}), ...extra });
  const sshLink = "pipi://pair?v=2&id=h_ssh&n=SSH%20Linux&a=10.0.0.44%3A47600&c=ABCD2345EFGH";
  return {
    write(text) {
      for (const line of text.split("\n").filter(Boolean)) {
        const command = JSON.parse(line) as Record<string, unknown>;
        sent.push(command);
        if (command.type === "pairing_start") emit({ type: "pairing", code: FAKE_PAIRING_CODE, link: FAKE_PAIRING_LINK, expiresAt: Date.now() + 600_000 });
        else if (command.type === "pairing_cancel") emit({ type: "pairing", code: null });
        else if (command.type === "revoke") {
          devices = devices.filter((device) => device.id !== command.deviceId);
          emit({ type: "devices", devices });
        } else if (command.type === "approve") {
          emit({ type: "approval_done", requestId: command.requestId });
          if (command.allow) {
            devices = [...devices, { id: "d_new", name: "Pip's iPhone", platform: "ios", createdAt: Date.now(), lastSeenAt: Date.now(), route: "relay", online: true }];
            emit({ type: "devices", devices });
          }
        } else if (command.type === "configure" && "cloud" in command) {
          emit({ type: "cloud", state: command.cloud ? "online" : "off" });
        } else if (command.type === "host_status") {
          emit(hostStatus());
        } else if (command.type === "mesh_refresh") {
          emitMesh();
        } else if (command.type === "mesh_test") {
          action(command, "test", true, { deviceId: command.deviceId, message: "Connected; 1 agents available" });
          emitMesh();
        } else if (command.type === "mesh_set_scope") {
          mesh = mesh.map((device) => (device.id === command.deviceId ? { ...device, scope: command.scope === "read-only" ? "read-only" : "full-control" } : device));
          action(command, "scope", true, { deviceId: command.deviceId, scope: command.scope });
          emitMesh();
        } else if (command.type === "mesh_remove") {
          mesh = mesh.filter((device) => device.id !== command.deviceId);
          action(command, "remove", true, { deviceId: command.deviceId });
          emitMesh();
        } else if (command.type === "mesh_pair") {
          const peer = { id: "h_manual", name: "Manual Linux", platform: "linux", role: "headless", online: true, route: "lan", scope: "full-control", direction: "outbound", meshPeer: true, addresses: ["10.0.0.30:47600"], lastSeenAt: Date.now() };
          mesh = [...mesh.filter((device) => device.id !== peer.id), peer];
          action(command, "pair", true, { device: { id: peer.id, name: peer.name, role: peer.role }, message: "Manual Linux joined the mesh" });
          emitMesh();
        } else if (command.type === "mesh_tool") {
          const requestId = typeof command.requestId === "string" ? { requestId: command.requestId } : {};
          const name = String(command.name ?? "");
          if (name === "workspaces_list") emit({ type: "mesh_tool_result", ...requestId, ok: true, name, device: command.device, result: { workspaces: [{ path: "/srv/build", name: "build" }, { path: "/srv/pipi", name: "pipi" }] } });
          else if (name === "agents_list") emit({ type: "mesh_tool_result", ...requestId, ok: true, name, device: command.device, result: { agents: [{ id: "pi", name: "Pi" }, { id: "claude", name: "Claude Code" }] } });
          else if (name === "session_start") emit({ type: "mesh_tool_result", ...requestId, ok: true, name, device: command.device, result: { id: "s_remote_1", sessionId: "s_remote_1", title: "Remote task", device: command.device, deviceName: "Build Linux", remote: true } });
          else emit({ type: "mesh_tool_result", ...requestId, ok: false, name, device: command.device, error: `unknown fake mesh tool ${name}` });
        } else if (command.type === "ssh_onboard") {
          const requestId = typeof command.requestId === "string" ? { requestId: command.requestId } : {};
          for (const step of [
            { id: "validate", label: "Validate SSH target", status: "done" },
            { id: "probe", label: "Probe remote environment", status: "done", message: "Linux x86_64" },
            { id: "serve", label: "Start pipi serve", status: "done", message: "SSH Linux" },
            { id: "pair", label: "Pair computer into mesh", status: "done", message: "SSH Linux" },
            { id: "ready", label: "Remote host ready", status: "done", message: "SSH Linux" },
          ]) emit({ type: "ssh_progress", ...requestId, operation: "onboard", step });
          const peer = { id: "h_ssh", name: "SSH Linux", platform: "linux", role: "headless", online: true, route: "lan", scope: "full-control", direction: "outbound", meshPeer: true, addresses: ["10.0.0.44:47600"], lastSeenAt: Date.now() };
          mesh = [...mesh.filter((device) => device.id !== peer.id), peer];
          emit({
            type: "ssh_result",
            ...requestId,
            operation: "onboard",
            ok: true,
            result: {
              hostId: "h_ssh",
              hostName: "SSH Linux",
              pairingLink: sshLink,
              systemdSnippet: "[Service]\nType=oneshot\nRemainAfterExit=yes\n",
              launchdSnippet: "<plist/>",
              steps: [],
              peer: { id: "h_ssh", name: "SSH Linux" },
            },
          });
          emitMesh();
        }
      }
    },
    onStdout(handler) {
      out = handler;
      emit({ type: "ready", hostId: "h_fake", name: "Pip's Mac", port: 47600, addresses: ["192.168.1.23:47600"], pid: 4242, standalone: true, mode: "headless", listenPort: 47600, controlPort: 48123 });
      emit(hostStatus());
      emit({ type: "devices", devices });
      emitMesh();
      if (options.accessRequest) emit({ type: "approval", requestId: "r_1", sas: "431564", account: "pip@example.com", device: { name: "Pip's iPhone", platform: "ios" } });
    },
    onStderr: () => undefined,
    onExit: (handler) => void (exit = handler),
    end: () => setTimeout(() => exit({ code: 0 }), 0),
    kill: () => exit({ code: null, signal: "SIGKILL" }),
  };
}
