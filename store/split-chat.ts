import { AttachReplay, readDisplayHistory } from "./attach-replay";
import * as fs from "fs/promises";
import { batch, computed, effect, signal, untracked, type Signal } from "nsh";
import { runtimeModeRank } from "../agents/catalog";
import type { AgentHarnessStatus, RuntimeMode } from "../agents/types";
import { composeDocMessage, plainMarkdown } from "../lib/doc-wire";
import { basename } from "../lib/format";
import { activeLanguage, tr, tf } from "../lib/i18n";
import { classifyMediaKind, composeFileMessage, mimeTypeForPath, type FileAttachment } from "../lib/media";
import { parseSlashLine, type ComposerCommand } from "../lib/slash";
import { evictPacerRows, markPacersSeeded } from "../lib/stream-pacer";
import { markVeilsSeeded } from "../lib/veil";
import { derivePipLiveStatus, samePipLiveStatus, type PipLiveStatus } from "../lib/pip-status";
import type { Mood } from "../mascot/geometry";
import { PiClient } from "../pi/client";
import type {
  ExtensionUiAnswer,
  ExtensionUiDialog,
  ImageContent,
  Model,
  SessionEvent,
  SessionModelConfig,
  SessionState,
  SessionStats,
  SlashCommand,
  ThinkingLevel,
} from "../pi/protocol";
import { sessionTitle } from "../pi/sessions";
import { Transcript, withoutImageNotes, withoutPreamble, type Row } from "../pi/transcript";
import { displayRowIds } from "../pi/turns";
import { buildPortableHandoff, prependHandoffToPrompt } from "../agents/handoff";
import {
  engineSwitchDividerTitle,
  loadLineageTailPrefix,
  makeLineageDividerRow,
  setLineageCursor,
  type LoadedLineageTail,
} from "../lib/lineage-history";
import type { DaemonSession, SessionLineageSegment } from "../pi/daemon";
import { hardBreakLines, roughUserLines, USER_FOLD_LINES, USER_PREFOLD_LINES } from "../lib/user-lines";
import { appForeground, enableLiveRowEntrance, markRowsSeen } from "../ui/motion";
import { currentSmsBubbleInnerWidth, launchSmsThrow, type SmsThrowSurface } from "../ui/pip-throw";
import {
  activeAgent,
  activeAgentId,
  activeProjectPath,
  attachInlineSession,
  availableAgents,
  availableModels as appAvailableModels,
  cacheAgentModels,
  cacheAgentModelConfigs,
  cacheAgentThinkingLevels,
  cachedModelConfigsForAgent,
  cachedModelsForAgent,
  childSessionsOfDaemon,
  cachedThinkingLevelsForAgent,
  currentRuntimeCeiling,
  currentView,
  daemonSessionByFile,
  daemonSessionOfId,
  daemonSessionTitle,
  docRefText,
  draftModel,
  draftThinkingLevel,
  ensurePersonalAgent,
  findKnownSessionSummary,
  onDaemonSessionReset,
  onPersonaChoiceChange,
  onStoreTeardown,
  peekWarmTranscriptRows,
  personaCoatOf,
  personalAgents,
  registerInlineDaemon,
  replacePersonalAgentSession,
  runtimeMode as appRuntimeMode,
  sessionState,
  setInlineDaemonRuntimeMode,
  stashComposerDraftFor,
  stopDaemonSession,
  takeComposerDraftFor,
  thinkingLevels as appThinkingLevels,
  toast,
  unregisterInlineDaemon,
  workspacePath,
  type Attachment,
  type ComposerDraftIdentity,
  type DocRef,
} from "./app";
import { backend, NoPickerError } from "./backend";
import { docAt, docTabTitle, docText, flushDoc } from "./docs";
import { FONT_SIZES, readingSize, rememberPersonaAgentChoice, rememberSessionChoice, sendMode, storedPersonaAgentChoice, storedSessionChoice, type AgentSessionChoice } from "./prefs";
import { isSplitOpen, type SplitTarget } from "./split";

const IMAGE_WIRE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_WIRE_IMAGE_BYTES = 20 * 1024 * 1024;
/** Per-segment read ceiling for the split pane's whole-chain lineage stitch. */
const SPLIT_LINEAGE_SEGMENT_MAX_BYTES = 4 * 1024 * 1024;

export type SplitChatActivity =
  | { kind: "idle" }
  | { kind: "thinking" }
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "writing" }
  | { kind: "compacting" }
  | { kind: "retrying"; attempt: number; maxAttempts: number; reason: string };

export interface SplitChatController {
  key: string;
  title: () => string;
  cwd: () => string;
  rows: () => Row[];
  loading: () => boolean;
  running: () => boolean;
  /** A graceful stop is in flight; the next press is force. */
  stopping: () => boolean;
  runStartedAt: () => number;
  activity: () => SplitChatActivity;
  mood: () => Mood;
  draft: () => string;
  setDraft: (value: string) => void;
  attachments: () => Attachment[];
  addAttachment: (att: Attachment) => void;
  removeAttachment: (index: number) => void;
  files: () => FileAttachment[];
  attachLocalPath: (path: string) => Promise<boolean>;
  removeFileAttachment: (path: string) => void;
  pickFile: () => Promise<void>;
  docs: () => DocRef[];
  attachDocPath: (path: string) => Promise<void>;
  detachDoc: (path: string) => void;
  focusTick: () => number;
  requestFocus: () => void;
  slashCommands: () => ComposerCommand[];
  sessionStats: () => SessionStats | undefined;
  agent: () => AgentHarnessStatus;
  agentId: () => string;
  agentName: () => string;
  availableModels: () => Model[];
  currentModel: () => Model | undefined;
  thinkingLevels: () => ThinkingLevel[];
  thinkingLevel: () => ThinkingLevel;
  modelConfigs: () => SessionModelConfig[];
  runtimeMode: () => RuntimeMode;
  daemonId: () => string | undefined;
  sessionFile: () => string | undefined;
  /** Whether this pane's own session is a personal-agent conversation. */
  isPersona: () => boolean;
  personaId: () => string | undefined;
  personaName: () => string;
  personaAvatar: () => string | undefined;
  personaCoat: () => ReturnType<typeof personaCoatOf>;
  personaDescription: () => string | undefined;
  /** Live persona status derived from this pane's own transcript and run state. */
  liveStatus: () => PipLiveStatus;
  /** The user row staged by the latest send from this surface, as soon as it appears. */
  stagedUser: () => { id: string } | undefined;
  pendingDialog: () => ExtensionUiDialog | undefined;
  error: () => string | undefined;
  send: (modeOrText?: "steer" | "followUp", textOverride?: string) => Promise<void>;
  stop: () => Promise<void>;
  chooseAgent: (agentId: string, explicitChoice?: AgentSessionChoice) => Promise<void>;
  chooseModel: (model: Model) => Promise<void>;
  chooseThinkingLevel: (level: ThinkingLevel) => Promise<void>;
  chooseModelConfig: (configId: string, value: string | boolean) => Promise<void>;
  chooseRuntimeMode: (mode: RuntimeMode) => Promise<void>;
  answerDialog: (id: string, answer: ExtensionUiAnswer) => void;
  dispose: () => void;
}

interface SplitChatInternal {
  key: string;
  transcript: Transcript;
  rows: Signal<Row[]>;
  loading: Signal<boolean>;
  running: Signal<boolean>;
  runStartedAt: Signal<number>;
  activity: Signal<SplitChatActivity>;
  cheer: Signal<boolean>;
  failedFlash: Signal<boolean>;
  draft: Signal<string>;
  attachments: Signal<Attachment[]>;
  files: Signal<FileAttachment[]>;
  docs: Signal<DocRef[]>;
  focusTick: Signal<number>;
  commands: Signal<SlashCommand[]>;
  stats: Signal<SessionStats | undefined>;
  title: Signal<string>;
  cwd: Signal<string>;
  selectedAgentId: Signal<string>;
  attachedAgentName: Signal<string | undefined>;
  models: Signal<Model[] | undefined>;
  model: Signal<Model | undefined>;
  thinkingLevels: Signal<ThinkingLevel[] | undefined>;
  thinkingLevel: Signal<ThinkingLevel | undefined>;
  modelConfigs: Signal<SessionModelConfig[] | undefined>;
  pendingHandoff: Signal<{ fromAgent: string; toAgent: string; context: string } | undefined>;
  runtimeMode: Signal<RuntimeMode | undefined>;
  daemonId: Signal<string | undefined>;
  sessionFile: Signal<string | undefined>;
  stagedUser: Signal<{ id: string } | undefined>;
  queue: Signal<{ steering: string[]; followUp: string[] }>;
  dialogs: Signal<ExtensionUiDialog[]>;
  error: Signal<string | undefined>;
  client: PiClient | undefined;
  connectingPromise: Promise<PiClient | undefined> | undefined;
  flushFrame: number | undefined;
  cheerTimer: ReturnType<typeof setTimeout> | undefined;
  errorTimer: ReturnType<typeof setTimeout> | undefined;
  gen: number;
  /** Incremented whenever the backing daemon session confirms a `/new` reset so in-flight loads/sends discard stale state. */
  resetGen: number;
  disposed: boolean;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function resolveAgent(id: string): AgentHarnessStatus {
  return availableAgents().find((a) => a.id === id) ?? activeAgent();
}

function clampModeForAgent(mode: RuntimeMode, agent: AgentHarnessStatus): RuntimeMode {
  const ceiling = currentRuntimeCeiling();
  let effective = runtimeModeRank(mode) > runtimeModeRank(ceiling) ? ceiling : mode;
  const supported = agent.supportedRuntimeModes;
  if (supported.length > 0 && !supported.includes(effective)) {
    const allowed = supported.filter((m) => runtimeModeRank(m) <= runtimeModeRank(ceiling));
    effective = allowed.at(-1) ?? supported[0] ?? effective;
  }
  return effective;
}

function isPlaceholderCatalog(list: readonly Model[]): boolean {
  return list.length === 0 || (list.length === 1 && list[0]!.id === "default" && !list[0]!.reasoning);
}

function endedInError(rows: readonly Row[]) {
  const last = rows.at(-1);
  return last?.kind === "notice" && last.tone === "error";
}

function stopTimers(s: SplitChatInternal) {
  if (s.flushFrame !== undefined) {
    cancelAnimationFrame(s.flushFrame);
    s.flushFrame = undefined;
  }
  if (s.cheerTimer !== undefined) {
    clearTimeout(s.cheerTimer);
    s.cheerTimer = undefined;
  }
  if (s.errorTimer !== undefined) {
    clearTimeout(s.errorTimer);
    s.errorTimer = undefined;
  }
}

function flushNow(s: SplitChatInternal) {
  if (s.flushFrame !== undefined) {
    cancelAnimationFrame(s.flushFrame);
    s.flushFrame = undefined;
  }
  const next = s.transcript.snapshotRows();
  if (next !== untracked(s.rows)) s.rows.set(next);
}

function flushSoon(s: SplitChatInternal) {
  if (s.flushFrame !== undefined) return;
  if (!appForeground()) return;
  s.flushFrame = requestAnimationFrame(() => {
    s.flushFrame = undefined;
    if (!appForeground()) return;
    const next = s.transcript.snapshotRows();
    if (next !== untracked(s.rows)) s.rows.set(next);
  });
}


function triggerCheer(s: SplitChatInternal) {
  if (s.cheerTimer !== undefined) clearTimeout(s.cheerTimer);
  s.cheer.set(true);
  s.cheerTimer = setTimeout(() => {
    s.cheerTimer = undefined;
    s.cheer.set(false);
  }, 1100);
}

function triggerErrorFlash(s: SplitChatInternal) {
  if (s.errorTimer !== undefined) clearTimeout(s.errorTimer);
  s.failedFlash.set(true);
  s.errorTimer = setTimeout(() => {
    s.errorTimer = undefined;
    s.failedFlash.set(false);
  }, 1400);
}

function detachClient(s: SplitChatInternal) {
  const prevId = untracked(s.daemonId);
  if (prevId) unregisterInlineDaemon(prevId);
  const c = s.client;
  s.client = undefined;
  s.connectingPromise = undefined;
  if (c) c.close(0);
}

async function syncCatalogFromClient(
  s: SplitChatInternal,
  client: PiClient,
  agentId: string,
  mine: number,
  options: { applyPreferences: boolean; preferredModel?: { provider: string; id: string }; preferredThinking?: ThinkingLevel; preferredConfigs?: Record<string, string | boolean> },
) {
  const [st, modelsRes, levelsRes, commandsRes, statsRes] = await Promise.all([
    client.request("get_state").catch(() => undefined) as Promise<SessionState | undefined>,
    client.request("get_available_models").catch(() => undefined),
    client.request("get_available_thinking_levels").catch(() => undefined),
    client.request("get_commands").catch(() => undefined),
    client.request("get_session_stats").catch(() => undefined),
  ]);
  if (s.disposed || s.gen !== mine || client !== s.client) return;

  const list = modelsRes?.models ?? [];
  let levels: ThinkingLevel[] = levelsRes?.levels?.length ? levelsRes.levels : ["off"];
  if (list.length > 0) cacheAgentModels(agentId, list);
  cacheAgentThinkingLevels(agentId, levels);
  if (st?.modelConfigs?.length) cacheAgentModelConfigs(agentId, st.modelConfigs);
  if (commandsRes?.commands) s.commands.set(commandsRes.commands);
  if (statsRes) s.stats.set(statsRes);

  let currentModel = st?.model;
  let currentThinking: ThinkingLevel | undefined = st?.thinkingLevel;

  if (options.applyPreferences) {
    if (options.preferredModel) {
      const found =
        list.find((m) => m.id === options.preferredModel!.id && m.provider === options.preferredModel!.provider) ??
        list.find((m) => m.id === options.preferredModel!.id);
      if (found && (currentModel?.id !== found.id || currentModel?.provider !== found.provider)) {
        const chosen = await client
          .request("set_model", { provider: found.provider, modelId: found.id })
          .catch(() => undefined);
        if (s.disposed || s.gen !== mine || client !== s.client) return;
        if (chosen) {
          currentModel = chosen;
          const [refreshedLevels, refreshedState] = await Promise.all([
            client.request("get_available_thinking_levels").catch(() => undefined),
            client.request("get_state").catch(() => undefined),
          ]);
          if (s.disposed || s.gen !== mine || client !== s.client) return;
          if (refreshedLevels?.levels?.length) {
            levels = refreshedLevels.levels;
            cacheAgentThinkingLevels(agentId, levels);
          }
          if (refreshedState?.thinkingLevel) currentThinking = refreshedState.thinkingLevel;
        }
      }
    }
    for (const [configId, value] of Object.entries(options.preferredConfigs ?? {})) {
      const needs = st?.modelConfigs?.some((cfg) => cfg.id === configId && cfg.currentValue !== value);
      if (!needs) continue;
      await client.request("set_model_config", { configId, value }).catch(() => undefined);
      if (s.disposed || s.gen !== mine || client !== s.client) return;
    }
    if (options.preferredThinking && levels.includes(options.preferredThinking) && currentThinking !== options.preferredThinking) {
      const ok = await client
        .request("set_thinking_level", { level: options.preferredThinking })
        .then(() => true)
        .catch(() => false);
      if (s.disposed || s.gen !== mine || client !== s.client) return;
      if (ok) currentThinking = options.preferredThinking;
    }
  }

  batch(() => {
    if (st?.sessionFile) s.sessionFile.set(st.sessionFile);
    if (st?.sessionName) s.title.set(st.sessionName);
    if (st?.isStreaming) {
      s.running.set(true);
      if (!untracked(s.runStartedAt)) s.runStartedAt.set(Date.now());
      if (untracked(s.activity).kind === "idle") s.activity.set({ kind: "thinking" });
    }
    s.models.set(list);
    s.thinkingLevels.set(levels);
    if (st?.modelConfigs) s.modelConfigs.set(st.modelConfigs);
    if (currentModel && currentModel.provider !== "unknown") s.model.set(currentModel);
    else if (list.length === 0) s.model.set(undefined);
    if (currentThinking) s.thinkingLevel.set(currentThinking);
    else if (!currentModel?.reasoning) s.thinkingLevel.set("off");
  });
}

function handleEvent(s: SplitChatInternal, source: PiClient, event: SessionEvent, replayFrom?: Transcript) {
  if (s.disposed || source !== s.client) return;
  if (event.type === "models_changed") {
    const mine = s.gen;
    const agentId = untracked(s.selectedAgentId);
    const idleEmpty = !untracked(s.running) && untracked(s.rows).length === 0;
    const attached = daemonSessionOfId(untracked(s.daemonId));
    const choice = attached?.persona ? storedPersonaAgentChoice(attached.personaId ?? "default", agentId) : storedSessionChoice(agentId);
    void syncCatalogFromClient(s, source, agentId, mine, {
      applyPreferences: idleEmpty,
      preferredModel: choice?.model,
      preferredThinking: choice?.thinkingLevel,
    });
    return;
  }
  if (event.type === "thinking_level_changed") {
    s.thinkingLevel.set(event.level);
    return;
  }

  s.transcript.apply(event, replayFrom);

  if (event.type === "queue_update") {
    s.queue.set({ steering: event.steering ?? [], followUp: event.followUp ?? [] });
  }

  switch (event.type) {
    case "agent_start":
      batch(() => {
        s.loading.set(false);
        if (!untracked(s.running)) s.runStartedAt.set(Date.now());
        s.running.set(true);
        s.activity.set({ kind: "thinking" });
      });
      flushNow(s);
      return;
    case "message_start":
      flushNow(s);
      return;
    case "message_update": {
      const kind = event.assistantMessageEvent?.type;
      if (kind === "text_delta" || kind === "text_start") {
        if (untracked(s.activity).kind !== "writing") s.activity.set({ kind: "writing" });
      } else if (kind === "thinking_delta" || kind === "thinking_start") {
        if (untracked(s.activity).kind !== "thinking") s.activity.set({ kind: "thinking" });
      }
      flushSoon(s);
      return;
    }
    case "tool_execution_start":
      s.activity.set({ kind: "tool", name: event.toolName, args: event.args ?? {} });
      flushNow(s);
      return;
    case "tool_execution_end":
      if (untracked(s.running)) s.activity.set({ kind: "thinking" });
      flushNow(s);
      return;
    case "auto_retry_start":
      s.activity.set({ kind: "retrying", attempt: event.attempt, maxAttempts: event.maxAttempts, reason: event.errorMessage });
      flushNow(s);
      return;
    case "auto_retry_end":
      if (untracked(s.running)) s.activity.set({ kind: "thinking" });
      flushNow(s);
      return;
    case "compaction_start":
      s.activity.set({ kind: "compacting" });
      flushNow(s);
      return;
    case "compaction_end":
      s.activity.set(untracked(s.running) ? { kind: "thinking" } : { kind: "idle" });
      flushNow(s);
      return;
    case "message_end":
    case "turn_end":
      flushNow(s);
      return;
    case "agent_settled": {
      flushNow(s);
      const hadError = endedInError(untracked(s.rows));
      batch(() => {
        s.loading.set(false);
        s.running.set(false);
        s.activity.set({ kind: "idle" });
        s.dialogs.set([]);
      });
      if (!event.aborted) {
        if (hadError) triggerErrorFlash(s);
        else triggerCheer(s);
      }
      void source
        .request("get_session_stats")
        .then((res) => {
          if (!s.disposed && source === s.client && res) s.stats.set(res);
        })
        .catch(() => undefined);
      return;
    }
  }
  flushSoon(s);
}

const activeControllers = new Set<SplitChatInternal>();
onDaemonSessionReset((sessionId) => {
  for (const s of activeControllers) {
    if (s.disposed || untracked(s.daemonId) !== sessionId) continue;
    const held = daemonSessionOfId(sessionId);
    s.resetGen++;
    s.transcript = new Transcript(() => activeLanguage(), { persona: () => held?.persona === true });
    batch(() => {
      s.loading.set(false);
      s.sessionFile.set(undefined);
      s.pendingHandoff.set(undefined);
      s.queue.set({ steering: [], followUp: [] });
      s.running.set(false);
      s.activity.set({ kind: "idle" });
    });
    flushNow(s);
  }
});
/* As the main chat's rail: a backgrounded split pane streams nothing it cannot
 * show, and the foreground's return publishes every controller's transcript in
 * one synchronous flush. */
let splitFlushSuspended = false;
effect(() => {
  const foreground = appForeground();
  untracked(() => {
    if (foreground) {
      if (!splitFlushSuspended) return;
      splitFlushSuspended = false;
      for (const s of activeControllers) flushNow(s);
      return;
    }
    splitFlushSuspended = true;
    for (const s of activeControllers) {
      if (s.flushFrame !== undefined) {
        cancelAnimationFrame(s.flushFrame);
        s.flushFrame = undefined;
      }
    }
  });
});


/**
 * Creates a live, independent chat controller for a chat `SplitTarget`.
 * Attaches immediately to the daemon session (reusing any live session matching
 * `daemonId` or `file`, or starting a fresh session when neither is set) and
 * loads existing history into its own `Transcript`.
 */
export function createSplitChatController(target: Extract<SplitTarget, { kind: "chat" }>, options: { throwSurface?: SmsThrowSurface } = {}): SplitChatController {
  const heldById = target.daemonId ? daemonSessionOfId(target.daemonId) : undefined;
  const heldByFile = target.file ? daemonSessionByFile(target.file) : undefined;
  const personaById = (id?: string) => id ? personalAgents().find((persona) => (persona.personaId ?? "default") === id) : undefined;
  const held = heldById ?? heldByFile ?? personaById(target.personaId);
  let attachedPersonaId = target.personaId ?? (held?.persona ? (held.personaId ?? "default") : undefined);
  const initialFile = held?.persona ? held.file : held?.file ?? target.file;
  const summary = initialFile ? findKnownSessionSummary(initialFile) : undefined;
  const initialAgentId =
    held?.agentId ?? target.agentId ?? summary?.agentId ?? untracked(activeAgentId);
  const initialCwd =
    held?.cwd ?? target.cwd ?? (untracked(activeProjectPath) || untracked(workspacePath));
  const initialTitle =
    target.title ||
    (held ? daemonSessionTitle(held, "") : "") ||
    (summary ? sessionTitle(summary, "") : "") ||
    "";

  const daemonIdSignal = signal<string | undefined>(held?.id ?? target.daemonId);
  const sessionFileSignal = signal<string | undefined>(initialFile);
  const personaForPane = () => {
    const attached = daemonSessionOfId(daemonIdSignal());
    return attached?.persona ? attached : personaById(attachedPersonaId);
  };
  const panePersonaId = () => {
    const persona = personaForPane();
    return persona ? (persona.personaId ?? "default") : attachedPersonaId;
  };
  const personaPane = () => panePersonaId() !== undefined;
  const newTranscript = () => new Transcript(() => activeLanguage(), { persona: personaPane });
  const draftIdentity = (): ComposerDraftIdentity => {
    const file = untracked(sessionFileSignal) ?? target.file;
    const daemonId = untracked(daemonIdSignal) ?? target.daemonId;
    return { personaId: panePersonaId(), file, daemonId };
  };
  const restoredDraft = takeComposerDraftFor(draftIdentity());

  const warmRows = peekWarmTranscriptRows(initialFile, held?.id ?? target.daemonId);
  const initialTranscript = newTranscript();
  if (warmRows?.length) {
    initialTranscript.seedRows(warmRows);
    const ids = displayRowIds(warmRows);
    markRowsSeen(ids);
    markVeilsSeeded(ids);
    markPacersSeeded(ids);
  }

  const initiallyRunning = held?.status === "working" || held?.status === "blocked";
  const s: SplitChatInternal = {
    key: target.file || target.ref,
    transcript: initialTranscript,
    rows: signal<Row[]>(warmRows ?? []),
    loading: signal(Boolean(held || target.file || target.daemonId) && !(warmRows && warmRows.length > 0)),
    running: signal(initiallyRunning),
    runStartedAt: signal(initiallyRunning ? Date.now() : 0),
    activity: signal<SplitChatActivity>({ kind: "idle" }),
    cheer: signal(false),
    failedFlash: signal(false),
    draft: signal(restoredDraft?.draft ?? ""),
    attachments: signal<Attachment[]>(restoredDraft?.attachments ?? []),
    files: signal<FileAttachment[]>(restoredDraft?.files ?? []),
    docs: signal<DocRef[]>(restoredDraft?.docs ?? []),
    focusTick: signal(0, { equals: false }),
    commands: signal<SlashCommand[]>([]),
    stats: signal<SessionStats | undefined>(undefined),
    title: signal(initialTitle),
    cwd: signal(initialCwd),
    selectedAgentId: signal(initialAgentId),
    attachedAgentName: signal<string | undefined>(held?.agentName),
    models: signal<Model[] | undefined>(undefined),
    model: signal<Model | undefined>(undefined),
    thinkingLevels: signal<ThinkingLevel[] | undefined>(undefined),
    thinkingLevel: signal<ThinkingLevel | undefined>(undefined),
    modelConfigs: signal<SessionModelConfig[] | undefined>(undefined),
    pendingHandoff: signal<{ fromAgent: string; toAgent: string; context: string } | undefined>(undefined),
    runtimeMode: signal<RuntimeMode | undefined>(held?.runtimeMode),
    daemonId: daemonIdSignal,
    sessionFile: sessionFileSignal,
    stagedUser: signal<{ id: string } | undefined>(undefined, { equals: false }),
    queue: signal({ steering: [], followUp: [] }),
    dialogs: signal<ExtensionUiDialog[]>([]),
    error: signal<string | undefined>(undefined),
    client: undefined,
    connectingPromise: undefined,
    flushFrame: undefined,
    cheerTimer: undefined,
    errorTimer: undefined,
    gen: 0,
    resetGen: 0,
    disposed: false,
  };
  activeControllers.add(s);

  const effectiveRuntimeMode = () => {
    const ag = resolveAgent(s.selectedAgentId());
    return clampModeForAgent(s.runtimeMode() ?? appRuntimeMode(), ag);
  };

  /** An engine picker's explicit model/thinking/config picks, consumed by the very next attach. */
  let pendingExplicitChoice: AgentSessionChoice | undefined;

  const choiceFor = (agentId: string) => {
    const id = panePersonaId();
    return id ? storedPersonaAgentChoice(id, agentId) : storedSessionChoice(agentId);
  };
  const rememberChoice = (patch: AgentSessionChoice) => {
    const agentId = untracked(s.selectedAgentId);
    const id = panePersonaId();
    if (id) rememberPersonaAgentChoice(id, agentId, patch);
    else rememberSessionChoice(agentId, patch);
  };

  async function ensureClient(
    loadHistory: boolean,
    lineageOptions?: {
      continueFrom?: { sessionId?: string; file?: string; agentId?: string; agentName?: string };
      lineage?: SessionLineageSegment[];
    },
  ): Promise<PiClient | undefined> {
    if (s.client && !s.client.closed) return s.client;
    if (s.connectingPromise) return s.connectingPromise;
    const mine = s.gen;
    const resetMine = s.resetGen;
    const work = (async (): Promise<PiClient | undefined> => {
      let file = untracked(s.sessionFile);
      let id = untracked(s.daemonId);
      if (id) {
        const known = daemonSessionOfId(id);
        if (known && (known.resetSeq ?? 0) > 0 && !known.file) {
          file = undefined;
          s.sessionFile.set(undefined);
        }
      }
      if (!id && !file && target.personaId) {
        id = await ensurePersonalAgent(target.personaId).catch(() => undefined);
        if (s.disposed || s.gen !== mine) return undefined;
        if (id) {
          const started = daemonSessionOfId(id);
          s.daemonId.set(id);
          if (started?.file) {
            file = started.file;
            s.sessionFile.set(started.file);
          }
          if (started?.cwd) s.cwd.set(started.cwd);
          if (started?.agentId) s.selectedAgentId.set(started.agentId);
        }
      }
      const attached = await attachInlineSession({
        id,
        file,
        cwd: untracked(s.cwd),
        agentId: untracked(s.selectedAgentId),
        title: untracked(s.title) || undefined,
        runtimeMode: untracked(effectiveRuntimeMode),
        viewing: isSplitOpen() && currentView().name !== "settings",
        ...(lineageOptions?.continueFrom ? { continueFrom: lineageOptions.continueFrom } : {}),
        ...(lineageOptions?.lineage?.length ? { lineage: lineageOptions.lineage } : {}),
      });
      if (s.disposed || s.gen !== mine) {
        attached.transport.end();
        return undefined;
      }
      let started: PiClient | undefined;
      let replay = loadHistory ? new AttachReplay(attached.liveReplayOverflowed) : undefined;
      const routeEvent = (event: SessionEvent) => {
        if (!started) return;
        if (replay) {
          replay.push(event);
          return;
        }
        handleEvent(s, started, event);
      };
      started = new PiClient(attached.transport, {
        onEvent: routeEvent,
        onResponse: (record) => replay?.response(record),
        onUiRequest: (ui) => {
          if (s.disposed || started !== s.client) return;
          if (ui.method === "confirm" || ui.method === "select" || ui.method === "input" || ui.method === "form") {
            s.dialogs.update((list) => (list.some((d) => d.id === ui.id) ? list : [...list, ui]));
          } else if (ui.method === "dismiss") {
            s.dialogs.update((list) => list.filter((d) => d.id !== ui.id));
          } else if (ui.method === "notify") {
            toast(ui.notifyType ?? "info", ui.message);
          }
        },
        onExit: (exit, stderr) => {
          if (started !== s.client) return;
          s.client = undefined;
          const wasRunning = untracked(s.running);
          batch(() => {
            s.loading.set(false);
            s.running.set(false);
            s.activity.set({ kind: "idle" });
            s.dialogs.set([]);
          });
          if (!exit.expected && wasRunning) {
            const detail = stderr || exit.error || tr("The agent exited mid-run.", "智能体在运行中途退出。");
            s.transcript.note("error", tr("Agent stopped", "智能体已停止"), detail);
            flushNow(s);
            triggerErrorFlash(s);
            toast("warning", detail);
          }
        },
      });
      s.client = started;
      if (attached.session.persona) attachedPersonaId = attached.session.personaId ?? "default";
      batch(() => {
        s.daemonId.set(attached.session.id);
        if (s.resetGen === resetMine && attached.session.file) s.sessionFile.set(attached.session.file);
        s.selectedAgentId.set(attached.agentId);
        s.attachedAgentName.set(attached.agentName);
        s.error.set(undefined);
      });
      registerInlineDaemon(attached.session.id, () => isSplitOpen() && currentView().name !== "settings");

      const hasExisting = Boolean(file || id);
      const explicitPrefs = pendingExplicitChoice;
      pendingExplicitChoice = undefined;
      const personaChoice = personaPane() ? choiceFor(attached.agentId) : undefined;
      const sameAsMain = attached.agentId === activeAgentId();
      const mainModel = explicitPrefs?.model ?? personaChoice?.model ?? (sameAsMain ? (untracked(draftModel) ?? untracked(sessionState)?.model) : undefined);
      const mainThinking = explicitPrefs?.thinkingLevel ?? personaChoice?.thinkingLevel ?? (sameAsMain ? (untracked(draftThinkingLevel) ?? untracked(sessionState)?.thinkingLevel) : undefined);

      let historyPromise: Promise<void> = Promise.resolve();
      if (replay) {
        // No "load earlier" UI bounds this pane: a tail cap would hide earlier messages.
        historyPromise = readDisplayHistory(started, attached.agentId, replay)
          .then(async ({ messages }) => {
            if (s.disposed || s.gen !== mine || s.resetGen !== resetMine || started !== s.client) return;
            const lineage = attached.session.lineage;
            let lineageRows: Row[] = [];
            let lineageTail: LoadedLineageTail | undefined;
            if (lineage?.length) {
              // The whole predecessor chain is stitched at once: with no pager
              // in this pane, a turn cap would strand pre-switch history behind
              // a boundary it can never cross.
              lineageTail = await loadLineageTailPrefix({
                lineage,
                remainingTurns: Number.POSITIVE_INFINITY,
                maxSegments: lineage.length,
                maxBytesPerSegment: SPLIT_LINEAGE_SEGMENT_MAX_BYTES,
                currentAgentId: attached.agentId,
                currentAgentName: attached.agentName,
                persona: personaPane(),
                lang: () => activeLanguage(),
                reader: {
                  ...(typeof attached.daemon.readFileTail === "function"
                    ? { readFileTail: attached.daemon.readFileTail.bind(attached.daemon) }
                    : {}),
                  readFallbackSnapshot: (path, persona) => backend().readSessionSnapshot(path, { keepBackgroundTools: false, persona }),
                },
              });
              if (s.disposed || s.gen !== mine || s.resetGen !== resetMine || started !== s.client) return;
              lineageRows = lineageTail.rows;
            }
            batch(() => {
              const working =
                attached.session.status === "working" ||
                attached.session.status === "blocked" ||
                messages.some((message) => message.role === "assistant" && message.stopReason === "pending");
              const next = newTranscript();
              next.load(messages, working);
              const before = s.transcript;
              before.carryStagedTo(next);
              if (lineageRows.length) next.prependRows(lineageRows);
              if (lineageTail) {
                setLineageCursor(next, lineageTail.cursor);
                next.earlierAvailable = lineageTail.hasMore;
              }
              s.transcript = next;
              if (working) {
                s.running.set(true);
                if (!untracked(s.runStartedAt)) s.runStartedAt.set(Date.now());
              } else {
                s.running.set(false);
              }
              const loaded = s.transcript.rows();
              const ids = displayRowIds(loaded);
              markRowsSeen(ids);
              markVeilsSeeded(ids);
              markPacersSeeded(ids);
              flushNow(s);
              replay!.replay(messages, (event, preCut) => handleEvent(s, started!, event, preCut ? before : undefined));
              replay = undefined;
            });
          })
          .catch((error) => {
            if (s.client === started) detachClient(s);
            throw error;
          });
      }

      await Promise.all([
        syncCatalogFromClient(s, started, attached.agentId, mine, {
          applyPreferences: !hasExisting,
          preferredModel:
            mainModel && mainModel.provider !== "unknown"
              ? { provider: mainModel.provider, id: mainModel.id }
              : attached.preferredModel,
          preferredThinking: mainThinking ?? attached.preferredThinking,
          preferredConfigs: explicitPrefs?.modelConfigs ?? (personaPane() ? personaChoice?.modelConfigs : storedSessionChoice(attached.agentId)?.modelConfigs),
        }),
        historyPromise,
      ]);
      if (s.disposed || s.gen !== mine || started !== s.client) return undefined;
      s.loading.set(false);
      return started;
    })()
      .catch((error) => {
        if (!s.disposed && s.gen === mine) {
          s.loading.set(false);
          s.error.set(errorMessage(error));
        }
        return undefined;
      })
      .finally(() => {
        if (s.connectingPromise === work) s.connectingPromise = undefined;
      });
    s.connectingPromise = work;
    return work;
  }

  function adoptPersonaSession(session: DaemonSession, handoff?: { fromAgent: string; toAgent: string; context: string }) {
    batch(() => {
      s.selectedAgentId.set(session.agentId);
      s.attachedAgentName.set(session.agentName);
      s.daemonId.set(session.id);
      s.sessionFile.set(session.file);
      s.cwd.set(session.cwd);
      s.stats.set(undefined);
      s.commands.set([]);
      s.models.set(undefined);
      s.model.set(undefined);
      s.thinkingLevels.set(undefined);
      s.thinkingLevel.set(undefined);
      s.modelConfigs.set(undefined);
      s.running.set(false);
      s.activity.set({ kind: "idle" });
      s.dialogs.set([]);
      s.loading.set(true);
      s.pendingHandoff.set(handoff);
    });
  }

  const stopChoiceSync = onPersonaChoiceChange((session) => {
    const id = untracked(s.daemonId);
    if (!id || attachedPersonaId !== (session.personaId ?? "default")) return;
    if (id === session.id) {
      if (s.client) void syncCatalogFromClient(s, s.client, session.agentId, s.gen, { applyPreferences: false });
      else void ensureClient(true);
      return;
    }
    s.gen++;
    detachClient(s);
    adoptPersonaSession(session);
    void ensureClient(true);
  });

  // Eagerly attach so history, models, and live stream appear immediately.
  void ensureClient(true);

  const agent = computed(() => resolveAgent(s.selectedAgentId()));
  const agentName = computed(() => s.attachedAgentName() ?? agent().name);
  const modelsList = computed<Model[]>(() => {
    const own = s.models();
    if (own !== undefined) return own;
    const id = s.selectedAgentId();
    const cached = cachedModelsForAgent(id);
    if (cached.length > 0 && !isPlaceholderCatalog(cached)) return cached;
    if (id === activeAgentId()) {
      const main = appAvailableModels();
      if (main.length > 0) return main;
    }
    return cached;
  });
  const currentModel = computed<Model | undefined>(() => {
    const own = s.model();
    if (own && own.provider !== "unknown") return own;
    const list = modelsList();
    const choice = choiceFor(s.selectedAgentId())?.model;
    if (choice) {
      const found = list.find((m) => m.id === choice.id && m.provider === choice.provider) ?? list.find((m) => m.id === choice.id);
      if (found) return found;
    }
    return list[0];
  });
  const levelsList = computed<ThinkingLevel[]>(() => {
    const own = s.thinkingLevels();
    if (own?.length) return own;
    const id = s.selectedAgentId();
    const cached = cachedThinkingLevelsForAgent(id);
    if (cached.length > 1) return cached;
    if (id === activeAgentId()) {
      const main = appThinkingLevels();
      if (main.length > 0) return main;
    }
    return cached;
  });
  const currentThinking = computed<ThinkingLevel>(() => {
    const own = s.thinkingLevel();
    if (own) return own;
    const levels = levelsList();
    const choice = choiceFor(s.selectedAgentId())?.thinkingLevel;
    if (choice && levels.includes(choice)) return choice;
    return currentModel()?.reasoning ? (levels.includes("medium") ? "medium" : levels[0] ?? "off") : "off";
  });
  const mood = computed<Mood>(() => {
    if (s.failedFlash()) return "error";
    if (s.cheer()) return "happy";
    if (s.loading()) return "sleep";
    if (!s.running()) return "idle";
    const act = s.activity();
    if (act.kind === "tool") return "work";
    if (act.kind === "writing") return "write";
    return "think";
  });

  const slashCommandsList = computed<ComposerCommand[]>((): ComposerCommand[] =>
    s.commands().map((cmd) => ({
      name: cmd.name,
      description: cmd.description,
      source: cmd.source === "prompt" || cmd.source === "skill" || cmd.source === "extension" ? cmd.source : "agent",
    })),
  );

  function addAttachment(att: Attachment) {
    s.attachments.update((list) => [...list, att]);
  }

  function removeAttachment(index: number) {
    s.attachments.update((list) => list.filter((_, i) => i !== index));
  }

  function removeFileAttachment(path: string) {
    s.files.update((list) => list.filter((f) => f.path !== path));
  }

  async function attachLocalPath(filePath: string): Promise<boolean> {
    if (!filePath) return false;
    const st = await fs.stat(filePath).catch(() => undefined);
    if (!st) {
      toast("warning", tr("That file could not be read.", "无法读取该文件。"));
      return false;
    }
    if (st.isDirectory()) {
      toast("warning", tr("Folders cannot be attached directly.", "无法直接将文件夹作为附件。"));
      return false;
    }
    const kind = classifyMediaKind(filePath);
    const name = basename(filePath);
    const mimeType = mimeTypeForPath(filePath);
    const vision = Boolean(untracked(currentModel)?.input?.includes("image"));
    if (kind === "image" && mimeType && IMAGE_WIRE_MIMES.has(mimeType) && vision && st.size <= MAX_WIRE_IMAGE_BYTES) {
      try {
        const bytes = await fs.readFile(filePath);
        addAttachment({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType, name });
        return true;
      } catch {}
    }
    s.files.update((list) =>
      list.some((f) => f.path === filePath)
        ? list
        : [...list, { path: filePath, name, kind, ...(mimeType ? { mimeType } : {}), size: st.size }],
    );
    return true;
  }

  async function pickFile() {
    const pick = backend().pickFile;
    if (!pick) return;
    try {
      const picked = await pick(tr("Attach file", "添加文件"));
      if (picked) await attachLocalPath(picked);
    } catch (error) {
      if (error instanceof NoPickerError) {
        toast("warning", tr("No file picker found — install zenity or kdialog to choose files.", "找不到文件选择器——请安装 zenity 或 kdialog。"));
      } else {
        toast("error", `${tr("Could not attach file", "无法添加文件")}: ${errorMessage(error)}`);
      }
    }
  }

  async function attachDocPath(path: string) {
    if (!path) return;
    const title = docTabTitle(path);
    let text = docText(path);
    if (text === undefined) {
      try {
        text = await fs.readFile(path, "utf8");
      } catch {
        toast("warning", tr("Could not read that document.", "无法读取该文档。"));
        return;
      }
    }
    const ref: DocRef = { path, title, text };
    s.docs.update((list) => (list.some((held) => held.path === path) ? list.map((held) => (held.path === path ? ref : held)) : [...list, ref]));
  }

  function detachDoc(path: string) {
    s.docs.update((list) => list.filter((held) => held.path !== path));
  }

  /**
   * Rebuilds a Portable Context Handoff from the session's persisted `lineage`
   * when the in-memory `pendingHandoff` was lost — a pane was closed and
   * reopened, or the app restarted — and the new engine has not exchanged a
   * turn yet. `stagedRowId` is the bubble of the send in flight so it never
   * doubles as a historical handoff item.
   */
  function rebuildHandoffFromPersistedLineage(stagedRowId?: string): { fromAgent: string; toAgent: string; context: string } | undefined {
    const lineage = daemonSessionOfId(untracked(s.daemonId))?.lineage;
    if (!lineage?.length) return undefined;
    // The new engine already spoke (or is mid-turn): nothing left to hand off.
    if (untracked(s.running) || (untracked(s.stats)?.totalMessages ?? 0) > 0) return undefined;
    const source = untracked(s.rows).filter((row) => row.id !== stagedRowId);
    if (source.some((row) => (row.kind === "user" || row.kind === "text") && !row.id.startsWith("lin:"))) return undefined;
    const lastSeg = lineage[lineage.length - 1]!;
    const fromName = lastSeg.agentName || lastSeg.agentId;
    const toName = untracked(agentName);
    const built = buildPortableHandoff({ rows: source, fromAgentName: fromName, toAgentName: toName });
    return built.formattedContext ? { fromAgent: fromName, toAgent: toName, context: built.formattedContext } : undefined;
  }

  async function send(modeOverride?: "steer" | "followUp", textOverride?: string) {
    if (s.disposed) return;
    const raw = (textOverride ?? untracked(s.draft)).trim();
    const heldDocs = untracked(s.docs);
    const heldFiles = untracked(s.files);
    const heldImages = untracked(s.attachments);
    if (!raw && heldDocs.length === 0 && heldFiles.length === 0 && heldImages.length === 0) return;

    const mine = s.gen;
    const resetMine = s.resetGen;
    const clearOnStage = textOverride === undefined && heldDocs.length === 0;
    if (textOverride === undefined && !clearOnStage) {
      batch(() => {
        s.draft.set("");
        s.docs.set([]);
        s.files.set([]);
        s.attachments.set([]);
      });
    }

    // Flush open attached documents before handing them to the agent.
    for (const ref of heldDocs) {
      if (docAt(ref.path)) await flushDoc(ref.path).catch(() => undefined);
    }
    if (s.disposed || s.gen !== mine || s.resetGen !== resetMine) return;
    const docParts = heldDocs.map((ref) => ({
      path: ref.path,
      title: ref.title,
      text: plainMarkdown(docRefText.read(ref)),
      excerpt: ref.excerpt,
    }));
    const withDocs = docParts.length > 0 ? composeDocMessage(raw, docParts) : raw;
    const visibleWire = heldFiles.length > 0 ? composeFileMessage(withDocs, heldFiles) : withDocs;
    const handoff = untracked(s.pendingHandoff);
    const images: ImageContent[] = heldImages.map(({ type, data, mimeType }) => ({ type, data, mimeType }));

    if (!untracked(s.title)) {
      const label = raw || heldDocs[0]?.title || heldFiles[0]?.name || tr("Image", "图片");
      s.title.set(label.replace(/\s+/g, " ").slice(0, 60));
    }

    const throwText =
      personaPane() && heldDocs.length === 0 && heldFiles.length === 0 && heldImages.length === 0 && raw && !raw.startsWith("!") && !parseSlashLine(raw)
        ? raw
        : undefined;
    let stagedId: string | undefined;
    batch(() => {
      enableLiveRowEntrance();
      if (clearOnStage) {
        s.draft.set("");
        s.docs.set([]);
        s.files.set([]);
        s.attachments.set([]);
      }
      stagedId = s.transcript.stageUser(visibleWire, images, untracked(s.running));
      if (stagedId) {
        s.stagedUser.set({ id: stagedId });
        if (throwText && options.throwSurface) {
          const scale = readingSize() / FONT_SIZES.reading.default;
          const folded = hardBreakLines(throwText) > USER_FOLD_LINES || roughUserLines(throwText, currentSmsBubbleInnerWidth(options.throwSurface), scale) >= USER_PREFOLD_LINES;
          launchSmsThrow(stagedId, throwText, { folded, surface: options.throwSurface });
        }
      }
      flushNow(s);
    });

    const client = await ensureClient(false);
    if (!client || s.disposed || s.gen !== mine || s.resetGen !== resetMine) {
      if (stagedId && s.resetGen === resetMine) {
        s.transcript.dropStagedUser(stagedId);
        flushNow(s);
      }
      if (textOverride === undefined) {
        batch(() => {
          s.draft.set(raw);
          s.docs.set(heldDocs);
          s.files.set(heldFiles);
          s.attachments.set(heldImages);
        });
      }
      return;
    }
    // Session switches and restarts drop the in-memory `pendingHandoff` signal,
    // but the daemon still holds this session's persisted `lineage`: while the
    // new engine has exchanged no turn of its own, the first send rebuilds the
    // context it would otherwise arrive without.
    const effectiveHandoff = s.resetGen === resetMine ? (handoff ?? rebuildHandoffFromPersistedLineage(stagedId)) : undefined;
    const wire = effectiveHandoff ? prependHandoffToPrompt(effectiveHandoff.context, visibleWire) : visibleWire;
    const wasRunning = untracked(s.running);
    try {
      if (wasRunning) {
        const mode = modeOverride ?? (untracked(sendMode) === "queue" ? "followUp" : "steer");
        if (mode === "steer") await client.request("steer", { message: wire, ...(images.length ? { images } : {}) });
        else await client.request("follow_up", { message: wire, ...(images.length ? { images } : {}) });
      } else {
        batch(() => {
          s.runStartedAt.set(Date.now());
          s.running.set(true);
          s.activity.set({ kind: "thinking" });
        });
        await client.request("prompt", { message: wire, ...(images.length ? { images } : {}) });
      }
      if (effectiveHandoff && s.resetGen === resetMine) s.pendingHandoff.set(undefined);
    } catch (error) {
      if (s.disposed || s.gen !== mine || s.resetGen !== resetMine) return;
      const detail = errorMessage(error);
      // Roll the send back exactly: the staged bubble leaves, whatever the
      // composer held goes back, and a session that was not running before
      // this send reads as stopped again.
      if (stagedId) s.transcript.dropStagedUser(stagedId);
      else s.transcript.note("error", tr("Could not send message", "无法发送消息"), detail);
      flushNow(s);
      batch(() => {
        s.stagedUser.set(undefined);
        if (!wasRunning) {
          s.running.set(false);
          s.activity.set({ kind: "idle" });
        }
        if (textOverride === undefined) {
          if (raw) s.draft.set(untracked(s.draft) ? `${untracked(s.draft)}\n\n${raw}` : raw);
          if (heldDocs.length) {
            s.docs.update((list) => [...list, ...heldDocs.filter((ref) => !list.some((held) => held.path === ref.path))]);
          }
          if (heldFiles.length) {
            s.files.update((list) => [...list, ...heldFiles.filter((f) => !list.some((held) => held.path === f.path))]);
          }
          if (heldImages.length) {
            s.attachments.update((list) => [
              ...list,
              ...heldImages.filter((att) => !list.some((held) => held.data === att.data && held.mimeType === att.mimeType)),
            ]);
          }
        }
      });
      triggerErrorFlash(s);
      toast("error", detail);
    }
  }

  async function stop() {
    if (s.disposed) return;
    const client = s.client;
    const queuedWire = [...untracked(s.queue).steering, ...untracked(s.queue).followUp];
    if (queuedWire.length) {
      const restore = (wires: readonly string[]) => {
        const waiting = wires.map((wire) => withoutPreamble(withoutImageNotes(wire))).filter(Boolean).join("\n\n");
        batch(() => {
          s.transcript.dropQueuedMatching(wires);
          s.queue.set({ steering: [], followUp: [] });
          s.transcript.reconcileQueue([], []);
          if (waiting) s.draft.set(untracked(s.draft) ? `${untracked(s.draft)}\n\n${waiting}` : waiting);
        });
        flushNow(s);
      };
      if (client && !client.closed) {
        const clearing = client.request("clear_queue").catch(() => undefined);
        void Promise.race([clearing, new Promise<undefined>((resolve) => setTimeout(resolve, 250))]).then((cleared) => {
          restore(cleared ? [...cleared.steering, ...cleared.followUp] : queuedWire);
        });
      } else {
        restore(queuedWire);
      }
    }
    if (client && !client.closed) {
      void client.request("abort").catch(() => undefined);
    }
    const id = untracked(s.daemonId);
    if (id) await stopDaemonSession(id);
  }

  async function chooseAgent(agentId: string, explicitChoice?: AgentSessionChoice) {
    if (s.disposed || agentId === untracked(s.selectedAgentId)) return;
    const targetAgent = resolveAgent(agentId);
    if (personaPane()) {
      const pip = daemonSessionOfId(untracked(s.daemonId));
      const personaRecord = personaForPane();
      const shell = pip ?? (personaRecord?.id ? daemonSessionOfId(personaRecord.id) : undefined);
      if (!shell) return;
      const previousRows = untracked(s.rows);
      const previousName = untracked(agentName);
      s.gen++;
      detachClient(s);
      const replacement = await replacePersonalAgentSession({
        pip: shell,
        nextAgentId: agentId,
        explicitChoice,
        previousRows,
        fromAgentName: previousName,
        toAgentName: targetAgent.name,
      });
      if (!replacement || s.disposed) {
        if (!s.disposed) await ensureClient(false);
        return;
      }
      adoptPersonaSession(replacement.session, replacement.handoff);
      if (previousRows.length) {
        const lastRow = previousRows.at(-1);
        const trailingDivider = Boolean(
          lastRow && lastRow.kind === "summary" && lastRow.text === "" && (lastRow.id.startsWith("lin-div:") || lastRow.id.startsWith("handoff")),
        );
        const baseRows = trailingDivider ? previousRows.slice(0, -1) : previousRows;
        const lastSeg = replacement.session.lineage?.at(-1);
        const segIdx = replacement.session.lineage?.length ? replacement.session.lineage.length - 1 : 0;
        const fromId = (trailingDivider ? lastSeg?.agentId : undefined) ?? shell.agentId;
        const fromName = (trailingDivider ? lastSeg?.agentName : undefined) ?? previousName;
        const dividerRow = makeLineageDividerRow(segIdx, fromId, fromName, agentId, targetAgent.name);
        s.transcript.seedRows([...baseRows, dividerRow]);
        flushNow(s);
      }
      await ensureClient(false);
      return;
    }
    // The picker's explicit engine + model + thinking + config picks ride the
    // remembered session choice, so the fresh session boots on them rather
    // than on the engine's defaults.
    pendingExplicitChoice = explicitChoice;
    if (explicitChoice) rememberSessionChoice(agentId, explicitChoice);
    const prevDaemon = daemonSessionOfId(untracked(s.daemonId));
    const prevFile = untracked(s.sessionFile) ?? prevDaemon?.file;
    const prevAgentId = untracked(s.selectedAgentId);
    const prevName = untracked(agentName);
    const previousRows = untracked(s.rows);
    const hasConversation = previousRows.some((r) => r.kind === "user" || r.kind === "text") || Boolean(prevDaemon?.lineage?.length);
    const handoff = hasConversation ? buildPortableHandoff({ rows: previousRows, fromAgentName: prevName, toAgentName: targetAgent.name }) : undefined;
    s.gen++;
    detachClient(s);
    batch(() => {
      s.selectedAgentId.set(agentId);
      s.attachedAgentName.set(targetAgent.name);
      s.daemonId.set(undefined);
      s.sessionFile.set(undefined);
      s.models.set(undefined);
      s.model.set(undefined);
      s.thinkingLevels.set(undefined);
      s.thinkingLevel.set(undefined);
      s.modelConfigs.set(undefined);
      s.running.set(false);
      s.activity.set({ kind: "idle" });
      s.dialogs.set([]);
      s.loading.set(false);
      s.pendingHandoff.set(handoff?.formattedContext ? { fromAgent: prevName, toAgent: targetAgent.name, context: handoff.formattedContext } : undefined);
    });
    if (hasConversation && previousRows.length) {
      const lastRow = previousRows.at(-1);
      const trailingDivider = Boolean(
        lastRow && lastRow.kind === "summary" && lastRow.text === "" && (lastRow.id.startsWith("lin-div:") || lastRow.id.startsWith("handoff")),
      );
      const baseRows = trailingDivider ? previousRows.slice(0, -1) : previousRows;
      const lastSeg = prevDaemon?.lineage?.at(-1);
      const segIdx = prevDaemon?.lineage?.length ? (trailingDivider ? prevDaemon.lineage.length - 1 : prevDaemon.lineage.length) : 0;
      const fromId = (trailingDivider ? lastSeg?.agentId : undefined) ?? prevAgentId;
      const fromName = (trailingDivider ? lastSeg?.agentName : undefined) ?? prevName;
      const dividerRow: Extract<Row, { kind: "summary" }> = {
        kind: "summary",
        id: `lin-div:${segIdx}:${fromId}->${agentId}`,
        title: engineSwitchDividerTitle(fromName, targetAgent.name),
        text: "",
      };
      s.transcript.seedRows([...baseRows, dividerRow]);
      flushNow(s);
    }
    await ensureClient(
      false,
      hasConversation
        ? {
            continueFrom: { sessionId: prevDaemon?.id, file: prevFile, agentId: prevAgentId, agentName: prevName },
            lineage: prevDaemon?.lineage,
          }
        : undefined,
    );
  }

  async function chooseModel(model: Model) {
    if (s.disposed) return;
    s.model.set(model);
    rememberChoice({ model: { provider: model.provider, id: model.id } });
    const client = await ensureClient(false);
    if (!client || s.disposed) return;
    try {
      const chosen = await client.request("set_model", { provider: model.provider, modelId: model.id });
      if (chosen) s.model.set(chosen);
      const levelsRes = await client.request("get_available_thinking_levels").catch(() => undefined);
      if (levelsRes?.levels?.length) s.thinkingLevels.set(levelsRes.levels);
    } catch (error) {
      toast("warning", errorMessage(error));
    }
  }

  async function chooseThinkingLevel(level: ThinkingLevel) {
    if (s.disposed) return;
    s.thinkingLevel.set(level);
    rememberChoice({ thinkingLevel: level });
    const client = await ensureClient(false);
    if (!client || s.disposed) return;
    try {
      await client.request("set_thinking_level", { level });
    } catch (error) {
      toast("warning", errorMessage(error));
    }
  }

  async function chooseModelConfig(configId: string, value: string | boolean) {
    if (s.disposed) return;
    rememberChoice({ modelConfigs: { ...choiceFor(untracked(s.selectedAgentId))?.modelConfigs, [configId]: value } });
    s.modelConfigs.update((list) => list?.map((cfg) => (cfg.id === configId ? { ...cfg, currentValue: value } : cfg)));
    const client = await ensureClient(false);
    if (!client || s.disposed) return;
    try {
      await client.request("set_model_config", { configId, value });
      const refreshed = await client.request("get_state").catch(() => undefined);
      if (refreshed?.modelConfigs) s.modelConfigs.set(refreshed.modelConfigs);
    } catch (error) {
      toast("warning", errorMessage(error));
    }
  }

  async function chooseRuntimeMode(mode: RuntimeMode) {
    if (s.disposed) return;
    const clamped = clampModeForAgent(mode, untracked(agent));
    s.runtimeMode.set(clamped);
    const id = untracked(s.daemonId);
    if (id) setInlineDaemonRuntimeMode(id, clamped);
  }

  function answerDialog(id: string, answer: ExtensionUiAnswer) {
    if (s.disposed) return;
    s.dialogs.update((list) => list.filter((d) => d.id !== id));
    s.client?.respond(id, answer);
  }

  function dispose() {
    if (s.disposed) return;
    s.disposed = true;
    stopChoiceSync();
    stashComposerDraftFor(draftIdentity(), {
      draft: untracked(s.draft),
      attachments: untracked(s.attachments),
      files: untracked(s.files),
      docs: untracked(s.docs),
    });
    s.gen++;
    stopTimers(s);
    detachClient(s);
    // The pane's pacer/veil state dies with it; its row ids never stream again.
    evictPacerRows(displayRowIds(untracked(s.rows)));
    activeControllers.delete(s);
  }

  return {
    key: s.key,
    title: () => s.title() || tr("New session", "新会话"),
    cwd: () => s.cwd(),
    rows: () => s.rows(),
    loading: () => s.loading(),
    running: () => s.running(),
    stopping: () => Boolean(s.daemonId() && daemonSessionOfId(s.daemonId()!)?.stopping),
    runStartedAt: () => s.runStartedAt(),
    activity: () => s.activity(),
    mood: () => mood(),
    draft: () => s.draft(),
    setDraft: (value) => s.draft.set(value),
    attachments: () => s.attachments(),
    addAttachment,
    removeAttachment,
    files: () => s.files(),
    attachLocalPath,
    removeFileAttachment,
    pickFile,
    docs: () => s.docs(),
    attachDocPath,
    detachDoc,
    focusTick: () => s.focusTick(),
    requestFocus: () => s.focusTick.update((n) => n + 1),
    slashCommands: () => slashCommandsList(),
    sessionStats: () => s.stats(),
    agent: () => agent(),
    agentId: () => s.selectedAgentId(),
    agentName: () => agentName(),
    availableModels: () => modelsList(),
    currentModel: () => currentModel(),
    thinkingLevels: () => levelsList(),
    thinkingLevel: () => currentThinking(),
    modelConfigs: () => s.modelConfigs() ?? cachedModelConfigsForAgent(s.selectedAgentId()),
    runtimeMode: () => effectiveRuntimeMode(),
    daemonId: () => s.daemonId(),
    sessionFile: () => s.sessionFile(),
    isPersona: () => personaPane(),
    personaId: panePersonaId,
    personaName: () => personaForPane()?.title || s.title() || "Pip",
    personaAvatar: () => personaForPane()?.avatar,
    personaCoat: () => personaCoatOf(personaForPane()),
    personaDescription: () => personaForPane()?.description,
    liveStatus: computed(() =>
      derivePipLiveStatus({
        name: personaForPane()?.title || s.title() || "Pip",
        lang: activeLanguage(),
        rows: s.rows(),
        running: s.running(),
        stopping: Boolean(s.daemonId() && daemonSessionOfId(s.daemonId()!)?.stopping),
        activity: s.activity(),
        runStartedAt: s.runStartedAt(),
        daemonSession: daemonSessionOfId(s.daemonId() ?? ""),
        childSessions: childSessionsOfDaemon(s.daemonId()),
        sidecarFailed: false,
        engineLabel: [s.attachedAgentName() ?? resolveAgent(s.selectedAgentId()).name, s.model()?.name || s.model()?.id || ""].filter(Boolean).join(" · "),
      }), { equals: samePipLiveStatus }),
    stagedUser: () => s.stagedUser(),
    pendingDialog: () => s.dialogs()[0],
    error: () => s.error(),
    send,
    stop,
    chooseAgent,
    chooseModel,
    chooseThinkingLevel,
    chooseModelConfig,
    chooseRuntimeMode,
    answerDialog,
    dispose,
  };
}

onStoreTeardown(() => {
  for (const s of [...activeControllers]) {
    s.disposed = true;
    s.gen++;
    stopTimers(s);
    detachClient(s);
  }
  activeControllers.clear();
});
