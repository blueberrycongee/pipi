import { batch, Clipboard, computed, effect, platform, signal, Storage, untracked } from "nsh";
import { Window } from "nsh/desktop";
import * as fs from "fs/promises";
import { defaultAgentStatuses, runtimeModeRank } from "../agents/catalog";
import { buildPortableHandoff, prependHandoffToPrompt } from "../agents/handoff";
import type {
  AcpRegistryResult,
  AgentHarnessStatus,
  AgentOverride,
  CustomAgentConfig,
  RuntimeMode,
  WorkspaceIsolation,
  WorktreeInfo,
} from "../agents/types";
import { BurstCoalescer, joinBurstTexts } from "../lib/burst-coalesce";
import { basename, tildePath } from "../lib/format";
import { activeLanguage, tr, tf, tp } from "../lib/i18n";
import { isMobile } from "../lib/layout";
import { configureUndoableActions } from "../lib/undoable";
import { humanizeMobileError, humanizeMobileToastText } from "../lib/mobile-error";
import { composeDocMessage, composeReplyMessage, titleWords, type ReplyPart } from "../lib/doc-wire";
import { classifyMediaKind, composeFileMessage, isMarkdownPath, mimeTypeForPath, type FileAttachment } from "../lib/media";
import { formAnswerText } from "../lib/form-answers";
import { resolvePersonaCoat, unusedPersonaCoat } from "../lib/persona-coat";
import { placePersona, type BoardTarget } from "../lib/persona-grid";
import type { SettingsSection } from "../lib/settings-sections";
import { answersTo, type ComposerCommand, parseSlashLine } from "../lib/slash";
import { SWITCH_PATIENCE_MS } from "../lib/session-switch";
import { lruSet } from "../lib/lru-map";
import { markPacersSeeded } from "../lib/stream-pacer";
import { hardBreakLines, roughUserLines, USER_FOLD_LINES, USER_PREFOLD_LINES } from "../lib/user-lines";
import { markVeilsSeeded, reseedVeils } from "../lib/veil";
import { isPipiWorktreePath, pipiWorktreeBaseCwd, projectListPath } from "../lib/worktree-path";
import { isEphemeralWorkspacePath } from "../lib/workspace-path";
import {
  chooseRandomWallpaperCandidate,
  DEFAULT_WALLPAPER_ADJUSTMENT,
  DYNAMIC_WALLPAPER_ENABLED,
  inspectImageBytes,
  inspectWallpaperBytes,
  isAvailableWallpaperEffect,
  isSupportedWallpaperPath,
  isVideoWallpaperPath,
  isWallpaperPreset,
  parseWallpaperEngineProject,
  WALLPAPER_PRESET_META,
  type WallpaperAdjustment,
  type WallpaperEffect,
  type WallpaperPauseMode,
  type WallpaperPreset,
  type WallpaperVideoClickAction,
} from "../lib/wallpaper";
import type { CoatId, Mood } from "../mascot/geometry";
import { type Exit, PiClient, PiError, type Transport } from "../pi/client";
import type { CredentialKind } from "../pi/credentials";
import { DaemonClient, DaemonError, daemonSessionHasLiveWork, type AppActions, type DaemonSession, type PersonaImportInput, type PersonaPresetAdoptInput, type PersonaPresetAdoptResult, type SessionLineageSegment } from "../pi/daemon";
import type { TriggerSourceType } from "../pi/triggers";
import type { CreateSheetView } from "../views/create-sheet";
import { groups, groupById, setGroupList, upsertGroup, removeGroup, clearGroupUnread, appendGroupMessage, updateGroupActivity } from "./groups";
import type { PresetId, PresetProbeResult } from "../lib/persona-presets";
import type {
  Commands,
  AgentMessage,
  CommandType,
  ExtensionUiAnswer,
  ExtensionUiDialog,
  ExtensionUiRequest,
  ImageContent,
  HistoryWatermark,
  Model,
  QueueMode,
  SessionEvent,
  SessionModelConfig,
  SessionState,
  SessionStats,
  SlashCommand,
  ThinkingLevel,
} from "../pi/protocol";
import { AttachReplay, readDisplayHistory } from "./attach-replay";
import { DEFAULT_TAIL_TURNS, isCanonicalTurnBoundary, tailMessagesByTurns } from "../sidecar/session-heal-core.mjs";
import {
  copyLineageCursor,
  countCanonicalTurns,
  engineSwitchDividerTitle,
  extractReusableLineagePrefix,
  getLineageCursor,
  lineageCursorHasMore,
  loadEarlierLineageBatch,
  loadLineageTailPrefix,
  makeLineageDividerRow,
  setLineageCursor,
  type LineageCursor,
  type LineageFileReader,
  type LoadedLineageTail,
} from "../lib/lineage-history";
import { messageAnchorKey, olderCutoff, copyTailHead, rememberTailHead, tailHeadOffset } from "../lib/tail-window";
import { applySessionEdits, parseSessionTailSnapshot, readSessionEdits, tailReadHeadEnd } from "../pi/session-file";
import { type SessionSnapshot, type SessionSummary, sessionTitle } from "../pi/sessions";
import { EMPTY_USAGE, type UsageStats } from "../pi/usage";
import { killAllSidecars, piTooOldError, SidecarError } from "../pi/sidecar";
import { type Row, pippiDeliveries, sameVisualRow, sameVisualRows, Transcript, withoutPreamble, withoutImageNotes } from "../pi/transcript";
import { displayRowIds } from "../pi/turns";
import type { IconName } from "../ui/Icon";
import { appForeground, enableLiveRowEntrance, markRowsSeen } from "../ui/motion";
import { currentSmsBubbleInnerWidth, launchSmsThrow } from "../ui/pip-throw";
import { clearCollapsedPersonaBirth, markPersonaBirthRowsSeen, reservePersonaBirth } from "../ui/persona-birth";
import { backend, NoPickerError } from "./backend";
import { mobileBetaEnabled, mobileBetaLoaded } from "./mobile-beta";
import { clearPipLongPressFocus, clearPipReply, loadPipInteractions, pipReplyTarget, replyWirePart } from "./pip-interactions";
import {
  estimateRowsFootprint,
  selectVisitedEvictions,
  VISITED_TRANSCRIPT_BYTES_BUDGET,
  VISITED_TRANSCRIPT_LIMIT,
  VISITED_TRANSCRIPT_OVERHEAD_BYTES,
  type VisitedCacheEntry,
} from "./visited-cache";
import { resetEditors, warmEditors } from "./editors";
import { startAppUpdateChecks, stopAppUpdateChecks } from "./update";
import {
  bindAgentCliUpdateHooks,
  receiveAgentUpdateProgress,
  startAgentCliUpdateChecks,
  stopAgentCliUpdateChecks,
  syncAgentCliUpdatesWithAgents,
} from "./agent-updates";
import { syncAppIconFromPrefs } from "./app-icon";
import { receiveMemoryChanged } from "./memory";
import { receiveTriggers } from "./triggers";
import {
  addCustomAgentPref,
  type AgentSessionChoice,
  agentSendScope,
  agentSessionTools,
  archivedSessions,
  archiveSessionsBatch,
  type AutoArchiveDays,
  autoArchiveDays,
  autoRetryChoice,
  clearArchivedSessionPref,
  markArchivedSessionGone,
  ensureWorkspaceListed,
  FONT_SIZES,
  forgetWorkspace,
  isSessionArchived,
  isWorkspaceCollapsed,
  lastActiveWorkspace,
  loadPrefs,
  onDaemonPrefsChange,
  onWorkspacesChange,
  preferredAgentId,
  preferredPersonalAgentId,
  setPreferredPersonalAgentId,
  preferredRuntimeMode,
  personaOrder,
  storedPinnedPersonalAgentIds,
  setPinnedPersonalAgentIds,
  pipCoat,
  setPipCoat,
  readingSize,
  recentWorkspaces,
  rememberAutoRetry,
  rememberPersonaAgentChoice,
  rememberPersonaChoice,
  rememberSessionChoice,
  rememberWorkspace as listWorkspace,
  removeCustomAgentPref,
  runInBackground,
  setAgentOverride,
  setAutoArchiveDays,
  setGroupCollapsed,
  setPreferredAgentId,
  setPreferredRuntimeMode,
  setPersonaOrder,
  sessionTreeDepth,
  sessionTreeMax,
  setSessionArchived,
  setActiveWorkspaceOnly,
  setWallpaperAdjustmentPref,
  setWallpaperAgentReactivePref,
  setWallpaperDimensionsPref,
  setWallpaperEffectPref,
  setWallpaperFolderPref,
  setWallpaperInteractivePref,
  setWallpaperMutedPref,
  setWallpaperPausedPref,
  setWallpaperPauseModePref,
  setWallpaperPref,
  setWallpaperThemeColorsPref,
  setWallpaperVideoClickActionPref,
  setWorkspaceCollapsed,
  seedPersonaChoice,
  storedAgentOverrides,
  storedCustomAgents,
  storedPersonaAgentChoice,
  storedPersonaChoice,
  storedSessionChoice,
  storedSessionChoices,
  syncPersonaChoice,
  wallpaper,
  wallpaperAgentReactive,
  wallpaperEffect,
  wallpaperFolder,
  wallpaperHistory,
  wallpaperInteractive,
  wallpaperMuted,
  wallpaperPaused,
  wallpaperPauseMode,
  wallpaperSource,
  wallpaperThemeColors,
  wallpaperVideoClickAction,
  worktreeIsolationDefault,
} from "./prefs";
import {
  closeDesktopNotification,
  closeDesktopNotificationForTarget,
  configureDesktopNotifications,
  forgetDaemonSessionNotification,
  forgetGroupNotification,
  ingestDaemonSessionsForNotifications,
  ingestGroupMessageForNotification,
  refreshNotificationPermission,
  resetDaemonNotificationBaselines,
  startDesktopNotifications,
  teardownDesktopNotifications,
  type DesktopNotificationTarget,
} from "./notifications";

/**
 * The app's state: the active coding agent harness (Pi, Claude Code, Codex,
 * OpenCode, Cursor, or custom ACP), its session, portable context handoff,
 * git worktree isolation, and the session daemon's registry of every session
 * it keeps alive — the app's own one included.
 *
 * The signals are private; screens read the accessors and call the actions below.
 */

// ── State ───────────────────────────────────────────────────────────────────

/** Where the active agent process is in its life. */
export type Phase = { name: "starting" } | { name: "ready" } | { name: "failed"; title: string; detail: string };

/** What a run is doing right now, for the activity line and Pip. */
export type Activity =
  | { kind: "idle" }
  | { kind: "thinking" }
  | { kind: "writing" }
  | { kind: "tool"; name: string }
  | { kind: "compacting" }
  | { kind: "retrying"; attempt: number; maxAttempts: number; reason: string };

export interface ToastAction {
  label: string;
  onPress: () => void;
}

export type ToastCloseReason = "expired" | "dismissed" | "evicted";

export interface Toast {
  id: number;
  tone: "info" | "warning" | "error" | "success";
  text: string;
  icon?: IconName;
  action?: ToastAction;
  onClose?: (reason: ToastCloseReason) => void;
}

export interface Attachment extends ImageContent {
  name: string;
}

export type AgentSpaceTab = "memory" | "automations" | "persona" | "settings";

/** The long-lived content surface under every workspace stage. */
export type BaseView = { name: "chat" } | { name: "doc"; docId: string } | { name: "group"; groupId: string };

/** The create flow's top-level step; kept in exact sync with `views/create-sheet.ts`. */
export type CreateStageView = CreateSheetView;

/** A workspace stage covering — without unmounting — the base view it was entered from. */
export type OverlayStageView =
  | {
      name: "agent-space";
      personaId: string;
      subview?: "persona";
    }
  | {
      name: "automations";
      triggerId?: string;
      editTriggerId?: string;
      createAutomation?: { preset?: TriggerSourceType; personaId?: string };
      filterPersonaId?: string;
    }
  | { name: "settings"; section: SettingsSection; agent?: string }
  | {
      name: "create";
      view?: CreateSheetView;
      presetId?: PresetId;
      nameDraft?: string;
      chips?: string[];
      intent?: "group";
    }
  | { name: "compare" };

/** Settings on `section`; `agent` names the agent whose configuration is open inside Agents. A `doc` names the open document's file. */
export type View = BaseView | OverlayStageView;
export type { SettingsSection };

export function isBaseView(v: View): v is BaseView {
  return v.name === "chat" || v.name === "doc" || v.name === "group";
}

export function isOverlayStageView(v: View): v is OverlayStageView {
  return !isBaseView(v);
}

const phase = signal<Phase>({ name: "starting" });
const workspace = signal("");
const state = signal<SessionState | undefined>(undefined);
const models = signal<Model[]>([]);
const levels = signal<ThinkingLevel[]>(["off"]);
const stats = signal<SessionStats | undefined>(undefined);
const usage = signal<UsageStats>(EMPTY_USAGE);
const usageLoaded = signal(false);
const commands = signal<SlashCommand[]>([]);
const sessions = signal<SessionSummary[]>([]);
const sessionsByWorkspace = signal<Record<string, SessionSummary[]>>({});
/** Session files hidden only for their undo window; nothing on disk or in the daemon is touched yet. */
const pendingSessionDeletions = signal<ReadonlySet<string>>(new Set());
/** File-less daemon rows hidden only for their undo window. */
const pendingDaemonDeletions = signal<ReadonlySet<string>>(new Set());

export function setSessionDeletionPending(path: string, pending: boolean) {
  pendingSessionDeletions.update((set) => {
    const next = new Set(set);
    if (pending) next.add(path);
    else next.delete(path);
    return next;
  });
}

export function setDaemonDeletionPending(id: string, pending: boolean) {
  pendingDaemonDeletions.update((set) => {
    const next = new Set(set);
    if (pending) next.add(id);
    else next.delete(id);
    return next;
  });
}

const deletionPending = (path: string | undefined) => Boolean(path && pendingSessionDeletions().has(path));
const daemonDeletionPending = (session: DaemonSession) => pendingDaemonDeletions().has(session.id) || deletionPending(session.file);

/**
 * Explicit project folders the daemon reports missing on disk. A missing drive
 * is never silently dropped from the person's list (it may come back), so the
 * sidebar shows a quiet cue and one click cleans it up.
 */
const missingWorkspacesSignal = signal<ReadonlySet<string>>(new Set());
// Intersected with the actual workspace list: the probe's answer can drift past
// a removal the person already made, and a folder no longer listed must never
// wear a missing badge or count toward cleanup.
const missingWorkspacesDerived = computed<ReadonlySet<string>>(() => {
  const missing = missingWorkspacesSignal();
  if (missing.size === 0) return missing;
  const listed = new Set(recentWorkspaces());
  const out = new Set<string>();
  for (const path of missing) if (listed.has(path)) out.add(path);
  return out;
});
export const missingWorkspaces = () => missingWorkspacesDerived();
/** Idle/failed daemon records still pointing at temp or deleted folders. */
const staleSessionCountSignal = signal(0);
export const staleSessionCount = () => staleSessionCountSignal();
const sessionsLoaded = signal(false);
const rows = signal<Row[]>([]);
/** Which conversation `rows` are: set with them, so nothing reads one conversation's rows as another's. */
const conversation = signal(0);
const running = signal(false);
/** Stream deltas push the same activity dozens of times a second; only a real change broadcasts. */
const sameActivity = (a: Activity, b: Activity): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "tool" && b.kind === "tool") return a.name === b.name;
  if (a.kind === "retrying" && b.kind === "retrying") return a.attempt === b.attempt && a.maxAttempts === b.maxAttempts && a.reason === b.reason;
  return true;
};
const activity = signal<Activity>({ kind: "idle" }, { equals: sameActivity });
const runStartedAt = signal(0);
const cheer = signal(false);
const queue = signal<{ steering: string[]; followUp: string[] }>({ steering: [], followUp: [] });
const bashRunning = signal(false);
const dialogs = signal<ExtensionUiDialog[]>([]);
const statuses = signal<Record<string, string>>({});
const widgets = signal<Record<string, { lines: string[]; below: boolean }>>({});
const toasts = signal<Toast[]>([]);
const credentials = signal<Record<string, CredentialKind>>({});
const view = signal<View>({ name: "chat" });
/** Unified state for the Super Agent right inspector across primary and split panes. */
export interface PersonaInspectorState {
  open: boolean;
  personaId: string;
  targetPane: "primary" | "split";
}
const personaInspectorState = signal<PersonaInspectorState>({
  open: false,
  personaId: "default",
  targetPane: "primary",
});
export const personaInspector = () => personaInspectorState();
export function openPersonaInspector(personaId?: string, targetPane: "primary" | "split" = "primary") {
  const id = personaId || activePersonaId() || "default";
  personaInspectorState.set({ open: true, personaId: id, targetPane });
}
export function closePersonaInspector() {
  const cur = untracked(personaInspectorState);
  if (!cur.open) return;
  personaInspectorState.set({ ...cur, open: false });
}
export function togglePersonaInspector(personaId?: string, targetPane: "primary" | "split" = "primary") {
  const cur = untracked(personaInspectorState);
  const id = personaId || activePersonaId() || "default";
  if (cur.open && cur.targetPane === targetPane && cur.personaId === id) {
    closePersonaInspector();
  } else {
    openPersonaInspector(id, targetPane);
  }
}
/** The one base surface a workspace stage was entered from; overlay-to-overlay jumps never overwrite it. */
const returnTarget = signal<BaseView | null>(null);
export function setViewChat() {
  batch(() => {
    returnTarget.set(null);
    if (view().name !== "chat") view.set({ name: "chat" });
  });
}
/** What stands under the window: the view itself, or — while a stage is over it — the base surface it covers. */
export const underlyingView = computed<BaseView>((): BaseView => {
  const v = view();
  return isBaseView(v) ? v : (returnTarget() ?? { name: "chat" });
});
export const isStageView = computed(() => isOverlayStageView(view()));
const draft = signal("");
const attachments = signal<Attachment[]>([]);
const fileAttachments = signal<FileAttachment[]>([]);
const docRefs = signal<DocRef[]>([]);

interface SavedComposerDraft {
  draft: string;
  attachments: Attachment[];
  files: FileAttachment[];
  docs: DocRef[];
}
const SAVED_DRAFT_LIMIT = 24;
const savedComposerDrafts = new Map<string, SavedComposerDraft>();
let activeComposerDraftKey = "draft";
let lastComposerDraftSwap: { from: string; to: string } | undefined;

function sessionIdentityKey(info: { personaId?: string; file?: string; daemonId?: string }): string {
  if (info.personaId) return `persona:${info.personaId}`;
  if (info.file) return `file:${info.file}`;
  if (info.daemonId) return `daemon:${info.daemonId}`;
  return "draft";
}

function saveComposerDraftUnder(key: string) {
  const text = untracked(draft);
  const imgs = untracked(attachments);
  const files = untracked(fileAttachments);
  const docs = untracked(docRefs);
  savedComposerDrafts.delete(key);
  if (!text && imgs.length === 0 && files.length === 0 && docs.length === 0) return;
  savedComposerDrafts.set(key, {
    draft: text,
    attachments: [...imgs],
    files: [...files],
    docs: [...docs],
  });
  while (savedComposerDrafts.size > SAVED_DRAFT_LIMIT) {
    const oldest = savedComposerDrafts.keys().next().value;
    if (oldest === undefined) break;
    savedComposerDrafts.delete(oldest);
  }
}

function loadComposerDraftFor(key: string, fallbackDaemonKey?: string) {
  let held = savedComposerDrafts.get(key);
  if (!held && fallbackDaemonKey && fallbackDaemonKey !== key) {
    held = savedComposerDrafts.get(fallbackDaemonKey);
    if (held) {
      savedComposerDrafts.delete(fallbackDaemonKey);
      savedComposerDrafts.set(key, held);
    }
  }
  draft.set(held?.draft ?? "");
  attachments.set(held ? [...held.attachments] : []);
  fileAttachments.set(held ? [...held.files] : []);
  docRefs.set(held ? [...held.docs] : []);
  noteBurstTyping();
}

function promoteActiveDraftKeyFromLiveSession() {
  if (activeComposerDraftKey !== "draft" || untracked(heading)) return;
  const ds = untracked(currentDaemonSession);
  if (ds?.persona) {
    activeComposerDraftKey = sessionIdentityKey({ personaId: ds.personaId ?? "default" });
    return;
  }
  if (!hasConversationContent()) return;
  const file = untracked(state)?.sessionFile ?? ds?.file;
  const did = untracked(openDaemonId);
  if (file || did) activeComposerDraftKey = sessionIdentityKey({ file, daemonId: did });
}

function swapComposerDraftForGoal(goal: Heading) {
  promoteActiveDraftKeyFromLiveSession();
  const targetDaemon = goal.daemonId ? daemonSessionOfId(goal.daemonId) : daemonSessionByFile(goal.file);
  const targetPersonaId = targetDaemon?.persona ? (targetDaemon.personaId ?? "default") : undefined;
  const targetFile = goal.file ?? targetDaemon?.file;
  const targetDaemonId = goal.daemonId ?? targetDaemon?.id;
  const toKey = sessionIdentityKey({ personaId: targetPersonaId, file: targetFile, daemonId: targetDaemonId });
  if (toKey === activeComposerDraftKey) {
    lastComposerDraftSwap = undefined;
    return;
  }
  const fromKey = activeComposerDraftKey;
  saveComposerDraftUnder(fromKey);
  const fallbackDaemonKey = !targetPersonaId && targetFile && targetDaemonId ? `daemon:${targetDaemonId}` : undefined;
  loadComposerDraftFor(toKey, fallbackDaemonKey);
  activeComposerDraftKey = toKey;
  lastComposerDraftSwap = { from: fromKey, to: toKey };
}

export interface ComposerDraftIdentity {
  personaId?: string;
  file?: string;
  daemonId?: string;
}

export interface ComposerDraftSnapshot {
  draft: string;
  attachments: Attachment[];
  files: FileAttachment[];
  docs: DocRef[];
}

function resolveComposerDraftKeys(identity: ComposerDraftIdentity): { key?: string; fallbackDaemonKey?: string } {
  const targetDaemon = identity.daemonId
    ? daemonSessionOfId(identity.daemonId)
    : identity.file
      ? daemonSessionByFile(identity.file)
      : undefined;
  const personaId = identity.personaId ?? (targetDaemon?.persona ? (targetDaemon.personaId ?? "default") : undefined);
  const file = identity.file ?? targetDaemon?.file;
  const daemonId = identity.daemonId ?? targetDaemon?.id;
  if (!personaId && !file && !daemonId) return {};
  const key = sessionIdentityKey({ personaId, file, daemonId });
  const fallbackDaemonKey = !personaId && file && daemonId ? `daemon:${daemonId}` : undefined;
  return { key, fallbackDaemonKey };
}

/** Stashes an unsent draft and attachments for a session identity (shared between primary and split panes). */
export function stashComposerDraftFor(identity: ComposerDraftIdentity, payload: ComposerDraftSnapshot) {
  promoteActiveDraftKeyFromLiveSession();
  const { key, fallbackDaemonKey } = resolveComposerDraftKeys(identity);
  if (!key) return;
  savedComposerDrafts.delete(key);
  if (fallbackDaemonKey) savedComposerDrafts.delete(fallbackDaemonKey);
  const hasContent = Boolean(payload.draft || payload.attachments.length || payload.files.length || payload.docs.length);
  if (hasContent) {
    savedComposerDrafts.set(key, {
      draft: payload.draft,
      attachments: [...payload.attachments],
      files: [...payload.files],
      docs: [...payload.docs],
    });
    while (savedComposerDrafts.size > SAVED_DRAFT_LIMIT) {
      const oldest = savedComposerDrafts.keys().next().value;
      if (oldest === undefined) break;
      savedComposerDrafts.delete(oldest);
    }
  }
  const matchesPrimary =
    activeComposerDraftKey === key ||
    (fallbackDaemonKey !== undefined && activeComposerDraftKey === fallbackDaemonKey);
  if (matchesPrimary && untracked(view).name !== "chat") {
    batch(() => {
      draft.set(payload.draft);
      attachments.set([...payload.attachments]);
      fileAttachments.set([...payload.files]);
      docRefs.set([...payload.docs]);
    });
  }
}

/** Takes any stashed (or live-primary) unsent draft and attachments for a session identity. */
export function takeComposerDraftFor(identity: ComposerDraftIdentity): ComposerDraftSnapshot | undefined {
  promoteActiveDraftKeyFromLiveSession();
  const { key, fallbackDaemonKey } = resolveComposerDraftKeys(identity);
  if (!key) return undefined;
  const matchesPrimary =
    !untracked(heading) &&
    (activeComposerDraftKey === key ||
      (fallbackDaemonKey !== undefined && activeComposerDraftKey === fallbackDaemonKey));
  if (matchesPrimary) {
    const text = untracked(draft);
    const imgs = untracked(attachments);
    const files = untracked(fileAttachments);
    const docs = untracked(docRefs);
    if (text || imgs.length > 0 || files.length > 0 || docs.length > 0) {
      savedComposerDrafts.delete(key);
      if (fallbackDaemonKey) savedComposerDrafts.delete(fallbackDaemonKey);
      batch(() => {
        draft.set("");
        attachments.set([]);
        fileAttachments.set([]);
        docRefs.set([]);
      });
      return { draft: text, attachments: [...imgs], files: [...files], docs: [...docs] };
    }
  }
  let held = savedComposerDrafts.get(key);
  if (held) {
    savedComposerDrafts.delete(key);
  } else if (fallbackDaemonKey && fallbackDaemonKey !== key) {
    held = savedComposerDrafts.get(fallbackDaemonKey);
    if (held) savedComposerDrafts.delete(fallbackDaemonKey);
  }
  if (!held) return undefined;
  return {
    draft: held.draft,
    attachments: [...held.attachments],
    files: [...held.files],
    docs: [...held.docs],
  };
}

function revertLastComposerDraftSwap() {
  const swap = lastComposerDraftSwap;
  lastComposerDraftSwap = undefined;
  if (!swap || activeComposerDraftKey !== swap.to) return;
  saveComposerDraftUnder(swap.to);
  loadComposerDraftFor(swap.from);
  activeComposerDraftKey = swap.from;
}

interface RememberedSessionModel {
  agentId: string;
  model?: Model;
  thinkingLevel?: ThinkingLevel;
}
const REMEMBERED_SESSION_MODEL_LIMIT = 64;
const rememberedSessionModels = new Map<string, RememberedSessionModel>();
const rememberedModelVersion = signal(0);

function currentLiveModelKey(): string | undefined {
  const persona = untracked(activePersonaSession);
  if (persona) return sessionIdentityKey({ personaId: persona.personaId ?? "default" });
  const target = untracked(heading);
  if (target) {
    const ds = target.daemonId ? daemonSessionOfId(target.daemonId) : daemonSessionByFile(target.file);
    if (ds?.persona) return sessionIdentityKey({ personaId: ds.personaId ?? "default" });
    const file = target.file ?? ds?.file;
    const did = target.daemonId ?? ds?.id;
    return file || did ? sessionIdentityKey({ file, daemonId: did }) : undefined;
  }
  const ds = untracked(currentDaemonSession);
  const file = untracked(state)?.sessionFile ?? ds?.file;
  const did = untracked(openDaemonId);
  return file || did ? sessionIdentityKey({ file, daemonId: did }) : undefined;
}

function rememberSessionModel(
  agentId: string,
  patch: { model?: Model; thinkingLevel?: ThinkingLevel },
  explicitKey?: string,
) {
  const key = explicitKey ?? currentLiveModelKey();
  if (!key || !agentId) return;
  const validModel = patch.model && patch.model.provider !== "unknown" ? patch.model : undefined;
  if (!validModel && !patch.thinkingLevel) return;
  const prev = rememberedSessionModels.get(key);
  const next: RememberedSessionModel = {
    agentId,
    model: validModel ?? (prev?.agentId === agentId ? prev.model : undefined),
    thinkingLevel: patch.thinkingLevel ?? (prev?.agentId === agentId ? prev.thinkingLevel : undefined),
  };
  rememberedSessionModels.delete(key);
  rememberedSessionModels.set(key, next);
  while (rememberedSessionModels.size > REMEMBERED_SESSION_MODEL_LIMIT) {
    const oldest = rememberedSessionModels.keys().next().value;
    if (oldest === undefined) break;
    rememberedSessionModels.delete(oldest);
  }
  rememberedModelVersion.update((n) => n + 1);
}
const composerFocus = signal(0, { equals: false });
/** Ticks when something outside the model chip (`/model`) asks for its list. */
const modelPickerAsk = signal(0, { equals: false });
const scrollToEnd = signal(0, { equals: false });
/** The staged row of any prompt send: the chat's cue to track bottom-follow or the reading horizon. */
const sendAnchor = signal<{ rowId: string; queued?: boolean } | undefined>(undefined, { equals: false });
const landed = signal(0);
const paletteOpen = signal(false);
const renaming = signal(false);
const busy = signal(false);
/** Where a session change under way is heading: a saved file, or no file for a fresh draft. */
const heading = signal<Heading | undefined>(undefined);
/**
 * The change under way has nothing of its destination to show yet: what was
 * on screen is on its way out, and the chat waits. Never on at a cold start
 * (there is nothing to leave), nor when the destination is already on screen.
 */
const leaving = signal(false);
/** A cold switch is inside its patience grace window (`SWITCH_PATIENCE_MS`) before dimming. */
const snapPending = signal(false);
let leavingGraceTimer: ReturnType<typeof setTimeout> | undefined;
function clearLeavingGrace() {
  if (leavingGraceTimer !== undefined) {
    clearTimeout(leavingGraceTimer);
    leavingGraceTimer = undefined;
  }
}
/** Ticks when a session change puts its destination on screen: with the click when it can, else as it lands. */
const arrived = signal(0);
/** Ticks whenever history/snapshot reconciliation or attach live-replay syncs rows without live arrivals. */
const reconcileTick = signal(0);
/** One display frame in which rows committed by hydration must anchor without an animated chase. */
const reconcileSilent = signal(false);
let reconcileSilentFrame: number | undefined;
function armReconcileSilent() {
  reconcileSilent.set(true);
  if (reconcileSilentFrame !== undefined) cancelAnimationFrame(reconcileSilentFrame);
  reconcileSilentFrame = requestAnimationFrame(() => {
    reconcileSilentFrame = undefined;
    reconcileSilent.set(false);
  });
}
let hydratingDepth = 0;
function withHydration<T>(fn: () => T): T {
  hydratingDepth++;
  armReconcileSilent();
  try {
    return fn();
  } finally {
    hydratingDepth--;
  }
}
/** Session files whose background run settled (or a new answer landed) since the user last opened them. */
const unreadSessions = signal<string[]>([]);
const unreadSessionsSet = computed<Set<string>>(() => new Set(unreadSessions()));

// External Agent Harnesses & Session Daemon state
const agents = signal<AgentHarnessStatus[]>(defaultAgentStatuses());
const currentAgentId = signal<string>("pi");
const currentRuntimeMode = signal<RuntimeMode>("full-access");
const pendingHandoff = signal<{ fromAgent: string; toAgent: string; context: string } | undefined>(undefined);
const gitInfo = signal<{ isGitRepo: boolean; root?: string; branch?: string; dirty?: boolean; worktrees?: WorktreeInfo[] }>({ isGitRepo: false });
/** Volatile per-session runtime state updated on every 150ms daemon push without disturbing structural topology. */
export interface DaemonVolatileState {
  status: DaemonSession["status"];
  activity?: DaemonSession["activity"];
  stopping?: boolean;
  stopRequested?: boolean;
  starting?: boolean;
  error?: string;
  unread: boolean;
  unreadCount?: number;
  visibleReplySeq?: number;
  visibleReplyKind?: DaemonSession["visibleReplyKind"];
  lastVisibleReplyPreview?: string;
  loaded: boolean;
  lastActive: number;
}

function extractDaemonVolatile(session: DaemonSession): DaemonVolatileState {
  return {
    status: session.status,
    ...(session.activity !== undefined ? { activity: session.activity } : {}),
    ...(session.stopping !== undefined ? { stopping: session.stopping } : {}),
    ...(session.stopRequested !== undefined ? { stopRequested: session.stopRequested } : {}),
    ...(session.starting !== undefined ? { starting: session.starting } : {}),
    ...(session.error !== undefined ? { error: session.error } : {}),
    unread: session.unread,
    ...(session.unreadCount !== undefined ? { unreadCount: session.unreadCount } : {}),
    ...(session.visibleReplySeq !== undefined ? { visibleReplySeq: session.visibleReplySeq } : {}),
    ...(session.visibleReplyKind !== undefined ? { visibleReplyKind: session.visibleReplyKind } : {}),
    ...(session.lastVisibleReplyPreview !== undefined ? { lastVisibleReplyPreview: session.lastVisibleReplyPreview } : {}),
    loaded: session.loaded,
    lastActive: session.lastActive,
  };
}

function sameDaemonVolatile(a: DaemonVolatileState, b: DaemonVolatileState): boolean {
  return (
    a.status === b.status &&
    a.activity === b.activity &&
    a.stopping === b.stopping &&
    a.stopRequested === b.stopRequested &&
    a.starting === b.starting &&
    a.error === b.error &&
    a.unread === b.unread &&
    a.unreadCount === b.unreadCount &&
    a.visibleReplySeq === b.visibleReplySeq &&
    a.visibleReplyKind === b.visibleReplyKind &&
    a.lastVisibleReplyPreview === b.lastVisibleReplyPreview &&
    a.loaded === b.loaded &&
    a.lastActive === b.lastActive
  );
}

function isDaemonSessionBusy(session: Pick<DaemonVolatileState, "status" | "starting" | "stopping">): boolean {
  return session.status === "working" || session.status === "blocked" || session.starting === true || session.stopping === true;
}

/** Whether a non-persona session's volatile state earns it a sidebar root row (`daemonRootEarnsRow`). */
function daemonVolatileEarnsRow(session: DaemonSession): boolean {
  return !session.persona && (session.status !== "idle" || session.unread === true);
}

/** Whether a non-persona session's volatile state keeps an unlisted/ephemeral run surfaced in Recent. */
function daemonVolatileNeedsAttention(session: DaemonSession): boolean {
  return (
    !session.persona &&
    (session.status === "working" ||
      session.status === "blocked" ||
      session.starting === true ||
      session.stopping === true ||
      session.unread === true ||
      ((session.status === "failed" || session.status === "interrupted") && !isEphemeralWorkspacePath(session.cwd)))
  );
}

/** Every session the daemon has told the app about, pushed whole on each registry change. */
const daemonSessionList = signal<DaemonSession[]>([]);
/** Incrementally maintained id → row index mirror of `daemonSessionList`: control-plane upserts never scan it. */
const daemonSessionPositions = new Map<string, number>();
/** Structural topology tier: changes ONLY on add/remove, structural field edits, or visibility-bit flips. */
const daemonTopologyList = signal<DaemonSession[]>([]);
/** Incrementally maintained id → row index mirror of `daemonTopologyList`. */
const daemonTopologyPositions = new Map<string, number>();
/** Per-ID volatile reactive cells (`O(1)` updates on 150ms daemon pushes; zero topology blast radius). */
const daemonVolatileCells = new Map<string, ReturnType<typeof signal<DaemonVolatileState | undefined>>>();
/** Per-ID full-record reactive cells so `daemonSessionOfId(id)` subscribes only to `id`. */
const daemonLiveCells = new Map<string, ReturnType<typeof signal<DaemonSession | undefined>>>();
/** Incremental count of busy daemon sessions (`status` working/blocked, `starting`, or `stopping`). */
const activeDaemonCount = signal(0);
/** The last daemon we were talking to exited: its registry is stale until a replacement publishes its own. */
let daemonExitedSinceHydration = false;

function setDaemonSessionList(next: DaemonSession[]) {
  daemonSessionPositions.clear();
  next.forEach((session, index) => daemonSessionPositions.set(session.id, index));
  daemonSessionList.set(next);
}
function daemonSessionPosition(list: readonly DaemonSession[], id: string): number {
  const indexed = daemonSessionPositions.get(id);
  if (indexed === undefined && daemonSessionPositions.size === list.length) return -1;
  if (indexed !== undefined && list[indexed]?.id === id) return indexed;
  const found = list.findIndex((session) => session.id === id);
  if (found >= 0) daemonSessionPositions.set(id, found);
  return found;
}
function setDaemonTopologyList(next: DaemonSession[]) {
  daemonTopologyPositions.clear();
  next.forEach((session, index) => daemonTopologyPositions.set(session.id, index));
  daemonTopologyList.set(next);
}
function daemonTopologyPosition(list: readonly DaemonSession[], id: string): number {
  const indexed = daemonTopologyPositions.get(id);
  if (indexed === undefined && daemonTopologyPositions.size === list.length) return -1;
  if (indexed !== undefined && list[indexed]?.id === id) return indexed;
  const found = list.findIndex((session) => session.id === id);
  if (found >= 0) daemonTopologyPositions.set(id, found);
  return found;
}
function setDaemonVolatileAndLive(session: DaemonSession, volatile?: DaemonVolatileState) {
  const nextVolatile = volatile ?? extractDaemonVolatile(session);
  const existingVol = daemonVolatileCells.get(session.id);
  if (existingVol) {
    existingVol.set(nextVolatile);
  } else {
    daemonVolatileCells.set(
      session.id,
      signal<DaemonVolatileState | undefined>(nextVolatile, {
        equals: (a, b) => (a === b ? true : a !== undefined && b !== undefined && sameDaemonVolatile(a, b)),
      }),
    );
  }
  const existingLive = daemonLiveCells.get(session.id);
  if (existingLive) {
    existingLive.set(session);
  } else {
    daemonLiveCells.set(session.id, signal<DaemonSession | undefined>(session));
  }
}
function deleteDaemonCells(sessionId: string) {
  const vol = daemonVolatileCells.get(sessionId);
  if (vol) {
    daemonVolatileCells.delete(sessionId);
    vol.set(undefined);
  }
  const live = daemonLiveCells.get(sessionId);
  if (live) {
    daemonLiveCells.delete(sessionId);
    live.set(undefined);
  }
}
/** The daemon session the open conversation is attached to. */
const openDaemonId = signal<string | undefined>(undefined);
let primaryPersonaId: string | undefined;
/** Sessions the user just asked to stop, before the daemon's own `stopping` push lands. */
const localStoppingIds = signal<string[]>([]);
/** The daemon session whose rows are still the visible surface while a switch is in flight. */
const visibleSurfaceDaemonId = signal<string | undefined>(undefined);
/** Every visible-surface read of a switch in flight agrees on the same hold window. */
const isHoldingSurface = computed(() => leaving() || snapPending());

export const sidecarPhase = () => phase();
export const workspacePath = () => workspace();

/**
 * Where a chat with no project runs: an empty folder of the app's own, under no
 * repository, so no project's `AGENTS.md` or `CLAUDE.md` rides along. Shown as
 * a special built-in workspace (闲聊) under 工作区 and in 最近, never persisted
 * into the user's project workspace list.
 */
export const chatFolder = () => `${backend().dataDir().replace(/\/$/, "")}/chat`;
export const isChatFolder = (cwd: string | undefined) => Boolean(cwd) && cwd === chatFolder();
/** A folder as the reader knows it: `~/code/app`, or 闲聊 for the chat folder. */
export const placeLabel = (cwd: string) => (isChatFolder(cwd) ? tr("Chat", "闲聊") : tildePath(cwd, backend().home()));

/** The project last worked in, else the first remembered one, else home — never a folder that is gone. */
export function lastProject() {
  const missing = missingWorkspaces();
  const list = recentWorkspaces().filter((path) => !missing.has(path) && !isEphemeralWorkspacePath(path));
  const last = lastActiveWorkspace();
  return (last && list.includes(last) ? last : list[0]) ?? backend().home();
}

function rememberProject(path: string) {
  if (!isChatFolder(path)) rememberWorkspace(path);
}

/**
 * What a launch does with its folder. Opening something the person already
 * listed only moves the active mark; picking a folder (or the first-run seed)
 * is the one thing that adds a new project. Nothing is ever inferred from a
 * session — a child run's scratch folder never becomes a workspace.
 */
function adoptProject(projectCwd: string, register: boolean) {
  if (!projectCwd || isChatFolder(projectCwd) || isPersonaFolder(projectCwd)) return;
  if (register) rememberProject(projectCwd);
  else setActiveWorkspaceOnly(projectCwd);
}

/** Makes sure the chat folder is there for an agent to start in; resolves with its path. */
export async function ensureChatFolder() {
  const dir = chatFolder();
  await fs.mkdir(dir, { recursive: true }).catch(() => undefined);
  return dir;
}
export const sessionState = () => state();
export const availableModels = () => models();
export const thinkingLevels = () => levels();
export const sessionStats = () => stats();
/** Token use and cost across every saved session on this machine (`sidecar/usage-stats.mjs`). */
export const usageStats = () => usage();
export const usageReady = () => usageLoaded();
export interface ArchivedSessionItem {
  id: string;
  session: SessionSummary;
  cwd: string;
  archivedAt: number;
}

function sameArrayRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameSessionSummary(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.path === b.path &&
    a.id === b.id &&
    a.name === b.name &&
    a.firstMessage === b.firstMessage &&
    a.messageCount === b.messageCount &&
    a.created === b.created &&
    a.modified === b.modified &&
    a.agentId === b.agentId
  );
}

/** Reuses unchanged `SessionSummary` object refs and returns `prev` itself when the whole list is structurally identical. */
function reconcileSessionList(prev: SessionSummary[] | undefined, next: SessionSummary[]): SessionSummary[] {
  if (!prev) return next;
  const byPath = new Map<string, SessionSummary>();
  for (const item of prev) byPath.set(item.path, item);
  let same = prev.length === next.length;
  const merged = next.map((item, idx) => {
    const existing = byPath.get(item.path);
    if (existing && sameSessionSummary(existing, item)) {
      if (same && prev[idx] !== existing) same = false;
      return existing;
    }
    same = false;
    return item;
  });
  return same ? prev : merged;
}

const activeSessionFile = computed(() => state()?.sessionFile);

export const savedSessions = computed<SessionSummary[]>(() => sessions().filter((s) => !isSessionArchived(s.path) && !deletionPending(s.path)), {
  equals: sameArrayRefs,
});
export const savedSessionPaths = computed<Set<string>>(() => new Set(savedSessions().map((s) => s.path)));
export const summaryByPath = computed<Map<string, SessionSummary>>(() => {
  const byPath = new Map<string, SessionSummary>();
  for (const list of Object.values(sessionsByWorkspace())) {
    for (const s of list) {
      if (!byPath.has(s.path)) byPath.set(s.path, s);
    }
  }
  for (const s of sessions()) byPath.set(s.path, s);
  return byPath;
});
let prevWorkspaceSessions: Record<string, SessionSummary[]> = {};
export const workspaceSessions = computed<Record<string, SessionSummary[]>>(() => {
  const raw = sessionsByWorkspace();
  const out: Record<string, SessionSummary[]> = {};
  let changed = Object.keys(raw).length !== Object.keys(prevWorkspaceSessions).length;
  for (const [cwd, list] of Object.entries(raw)) {
    const filtered = list.filter((s) => !isSessionArchived(s.path) && !deletionPending(s.path));
    const prevList = prevWorkspaceSessions[cwd];
    if (prevList && sameArrayRefs(prevList, filtered)) {
      out[cwd] = prevList;
    } else {
      out[cwd] = filtered;
      changed = true;
    }
  }
  if (!changed) return prevWorkspaceSessions;
  prevWorkspaceSessions = out;
  return out;
});
export const archivedSessionItems = computed<ArchivedSessionItem[]>(() => {
  const map = archivedSessions();
  const activeCwd = workspace();
  const byCwd = sessionsByWorkspace();
  const seen = new Set<string>();
  const out: ArchivedSessionItem[] = [];
  const collect = (cwd: string, list: readonly SessionSummary[]) => {
    for (const session of list) {
      const meta = map[session.path];
      if (!meta || meta.gone || deletionPending(session.path) || seen.has(session.path)) continue;
      seen.add(session.path);
      out.push({
        id: `archived:${session.path}`,
        session,
        cwd: meta.cwd || cwd,
        archivedAt: meta.archivedAt || session.modified,
      });
    }
  };
  if (activeCwd) collect(activeCwd, sessions());
  for (const [cwd, list] of Object.entries(byCwd)) {
    if (cwd === activeCwd) continue;
    collect(cwd, list);
  }
  // A session started under another may be listed under no open folder (a worktree's, a folder since closed):
  // the daemon's record of it stands in for the summary, so what was archived from the tree is in the archive.
  for (const held of daemonTopologyList()) {
    const meta = held.file ? map[held.file] : undefined;
    if (!held.file || !meta || meta.gone || deletionPending(held.file) || seen.has(held.file)) continue;
    seen.add(held.file);
    const named = held.title && held.title !== "New session" ? titleWords(held.title).replace(/\s+/g, " ").trim() : "";
    const lastActive = untracked(() => daemonVolatileOf(held.id)?.lastActive ?? held.lastActive);
    out.push({
      id: `archived:${held.file}`,
      session: {
        path: held.file,
        id: held.id,
        name: named || undefined,
        firstMessage: named,
        messageCount: 0,
        created: held.createdAt,
        modified: lastActive,
        agentId: held.agentId,
      },
      cwd: meta.cwd || projectCwdOf(held.cwd, held),
      archivedAt: meta.archivedAt || lastActive,
    });
  }
  out.sort((a, b) => b.archivedAt - a.archivedAt || b.session.modified - a.session.modified);
  return out;
});
export const isCurrentSessionArchived = computed(() => isSessionArchived(state()?.sessionFile));
export const canArchiveCurrentSession = computed(() => {
  const file = state()?.sessionFile;
  if (!file) return false;
  if (isSessionArchived(file)) return true;
  return (state()?.messageCount ?? 0) > 0 || savedSessionPaths().has(file);
});
export const sessionsReady = () => sessionsLoaded();
export const isRunning = () => running();
export const currentActivity = () => activity();
export const runStart = () => runStartedAt();
export const messageQueue = () => queue();
export const isBashRunning = () => bashRunning();
export const pendingDialog = () => dialogs()[0];
export const pendingDialogCount = () => dialogs().length;
export const extensionStatuses = () => statuses();
export const extensionWidgets = () => widgets();
export const activeToasts = () => toasts();
export const storedProviders = () => credentials();
export const currentView = () => view();
export const composerDraft = () => draft();
export const composerAttachments = () => attachments();
export const composerFiles = () => fileAttachments();
export const composerDocs = () => docRefs();
export const composerFocusTick = () => composerFocus();
export const modelPickerTick = () => modelPickerAsk();
export const scrollToEndTick = () => scrollToEnd();
/** The staged row of a send that began a fresh run: the chat's cue to track its prompt to the reading horizon. */
export const sendAnchorTick = () => sendAnchor();
export const isPaletteOpen = () => paletteOpen();
export const isCompareOpen = () => view().name === "compare";
export const isPersonaMemoryOpen = () => {
  const v = view();
  return v.name === "settings" && v.section === "memory";
};
export const personaMemoryPersonaId = () => {
  const v = view();
  return v.name === "agent-space" ? v.personaId : "default";
};
export const isRenaming = () => renaming();
/** A session change (new, switch, restart) is under way: the chat waits rather than showing a half-loaded session. */
export const isSwitching = () => busy() || heading() !== undefined;
/** Ticks each time a session's conversation is put on screen whole, so the chat can settle it in once. */
export const sessionLandedTick = () => landed();
/**
 * The session a change under way will land on, so the sidebar can show where it
 * is going instead of the half-started states in between (a fresh process
 * reports a new session before it switches to the requested one).
 */
export const pendingSession = () => heading();
/** The open conversation is on its way out and its successor has not landed: the chat dims it and waits. */
export const isLeavingSession = () => leaving();
/** A cold session switch is inside its brief grace window waiting on a local disk snapshot before dimming. */
export const isSnapshotPending = () => snapPending();
/** Ticks each time a session change shows its destination, so the chat settles it in once. */
export const sessionArrivedTick = () => arrived();
/** Ticks on history/snapshot/replay reconciliation so views never treat hydrated rows as live arrivals. */
export const transcriptReconcileTick = () => reconcileTick();
/** True while `landHistory`, `landSnapshot`, or `replayPendingAttachEvents` is synchronously syncing rows. */
export const isHydratingTranscript = () => hydratingDepth > 0;
/** True for the commit frame in which hydrated rows must anchor without an animated chase. */
export const transcriptReconcileSilent = () => reconcileSilent();

/**
 * Applies one remote replay backlog atomically. Everything the batch contains
 * lands inside one signals batch; every row it produced is then marked as if
 * it had always been on screen, so pacers, veils, entrances, and scroll
 * reconciliation treat the catch-up as hydration rather than hundreds of live
 * arrivals. The first paint after it is already the settled end state.
 */
export function runSilentCatchup(fn: () => void): void {
  withHydration(() => {
    batch(() => {
      fn();
      markTranscriptSeen(true);
      flush();
      reconcileTick.update((n) => n + 1);
    });
  });
}

/** The change under way is heading for a fresh session, whose empty chat is already on screen. */
export const isDraftAhead = () => heading()?.welcome === true;

type Heading = {
  cwd: string;
  file?: string;
  daemonId?: string;
  agentId?: string;
  keepTitle?: boolean;
  /** A fresh session's empty chat is shown ahead of the agent. */
  welcome?: boolean;
};

/** Cached models, thinking levels, and model configs per agent id so fresh/inline sessions know ahead what an engine offers. */
const modelsByAgent = new Map<string, Model[]>();
const levelsByAgent = new Map<string, ThinkingLevel[]>();
const modelConfigsByAgent = new Map<string, SessionModelConfig[]>();
const catalogCacheVersion = signal(0);

export function cachedModelsForAgent(agentId: string): Model[] {
  catalogCacheVersion();
  const cached = modelsByAgent.get(agentId);
  if (cached && cached.length > 0) return cached;
  if (agentId === currentAgentId()) {
    const live = models();
    if (live.length > 0) return live;
  }
  return agents().find((a) => a.id === agentId)?.models ?? [];
}

export function cacheAgentModels(agentId: string, list: Model[]) {
  if (!agentId) return;
  if (list.length) modelsByAgent.set(agentId, list);
  else modelsByAgent.delete(agentId);
  catalogCacheVersion.update((n) => n + 1);
}

export function cachedThinkingLevelsForAgent(agentId: string): ThinkingLevel[] {
  catalogCacheVersion();
  const cached = levelsByAgent.get(agentId);
  if (cached && cached.length > 0) return cached;
  if (agentId === currentAgentId()) return levels();
  return ["off"];
}

export function cacheAgentThinkingLevels(agentId: string, list: ThinkingLevel[]) {
  if (!agentId) return;
  if (list.length) levelsByAgent.set(agentId, list);
  else levelsByAgent.delete(agentId);
  catalogCacheVersion.update((n) => n + 1);
}

export function cachedModelConfigsForAgent(agentId: string): SessionModelConfig[] {
  catalogCacheVersion();
  const cached = modelConfigsByAgent.get(agentId);
  if (cached && cached.length > 0) return cached;
  if (agentId === currentAgentId()) {
    const live = state()?.modelConfigs;
    if (live && live.length > 0) return live;
  }
  return [];
}

export function cacheAgentModelConfigs(agentId: string, list: SessionModelConfig[]) {
  if (!agentId) return;
  if (list.length) modelConfigsByAgent.set(agentId, list);
  else modelConfigsByAgent.delete(agentId);
  catalogCacheVersion.update((n) => n + 1);
}

function agentHasModel(agentId: string): boolean {
  if (agentId === currentAgentId() && hasModel()) return true;
  const cached = modelsByAgent.get(agentId);
  if (cached && cached.length > 0) return true;
  const spec = agents().find((a) => a.id === agentId);
  return Boolean(spec && spec.available && spec.models.length > 0);
}

function daemonActivityOf(session: DaemonSession | undefined, list?: readonly Row[]): Activity {
  if (!session || (session.status !== "working" && session.status !== "blocked")) return { kind: "idle" };
  if (list) {
    for (let i = list.length - 1; i >= 0; i--) {
      const row = list[i];
      if (row.kind === "tool" && !row.background && (row.status === "call" || row.status === "queued" || row.status === "running")) {
        return { kind: "tool", name: row.name };
      }
      if (row.kind === "text" && row.streaming) return { kind: "writing" };
      if (row.kind === "thinking" && row.streaming) return { kind: "thinking" };
    }
  }
  if (session.activity === "writing") return { kind: "writing" };
  if (session.activity === "tool") return { kind: "tool", name: "" };
  return { kind: "thinking" };
}

function hasLiveRow(list: readonly Row[]): boolean {
  return list.some(
    (row) =>
      ((row.kind === "text" || row.kind === "thinking") && row.streaming) ||
      (row.kind === "tool" && !row.background && (row.status === "call" || row.status === "queued" || row.status === "running")) ||
      (row.kind === "bash" && row.running),
  );
}

const TAIL_SNAPSHOT_BYTES = 256 * 1024;

export function isPersonaSessionPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return /(?:^|\/)(?:pipi-)?external-sessions\/persona-[^/]+\/[^/]+\.pipi-agent\.jsonl$/.test(normalized);
}

export function isPersonaCwdPath(cwd: string | undefined): boolean {
  if (!cwd) return false;
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  return /\/persona$/.test(normalized) || /\/personas\/[^/]+$/.test(normalized);
}


/**
 * Saved-file read for the first frame of a switch. Large files come through
 * the daemon's fixed-position tail read so the multi-megabyte head never enters
 * the QuickJS heap. Both paths start on the same canonical turn boundary.
 */
function lineageFileReader(): LineageFileReader {
  const daemonTail = daemonClient && typeof daemonClient.readFileTail === "function" ? daemonClient : undefined;
  return {
    ...(daemonTail ? { readFileTail: daemonTail.readFileTail.bind(daemonTail) } : {}),
    readFallbackSnapshot: (path, persona) => backend().readSessionSnapshot(path, { keepBackgroundTools: false, persona }),
  };
}

/**
 * Resolves the lineage tail prefix (or deferred paging cursor) for a session whose
 * daemon record carries `lineage`. Returns `undefined` when the session has no
 * lineage or when `before` already holds a reusable hydrated lineage prefix.
 */
async function prepareLineageForHistory(
  held: DaemonSession | undefined,
  messages: readonly AgentMessage[],
  truncatedHead: boolean,
  before?: Transcript,
): Promise<LoadedLineageTail | undefined> {
  if (!held?.lineage?.length) return undefined;
  const lineage = held.lineage;
  if (truncatedHead) {
    return {
      rows: [],
      cursor: {
        lineage: lineage.map((seg) => ({ ...seg })),
        oldestSegmentIndex: lineage.length,
        segmentHeadOffset: 0,
        currentFileExhausted: false,
        oldestVisibleAgentId: held.agentId,
        oldestVisibleAgentName: held.agentName,
      },
      hasMore: true,
    };
  }
  if (before && extractReusableLineagePrefix(before, lineage)) return undefined;
  const currentTurns = countCanonicalTurns(messages);
  if (currentTurns >= DEFAULT_TAIL_TURNS) {
    return {
      rows: [],
      cursor: {
        lineage: lineage.map((seg) => ({ ...seg })),
        oldestSegmentIndex: lineage.length,
        segmentHeadOffset: 0,
        currentFileExhausted: true,
        oldestVisibleAgentId: held.agentId,
        oldestVisibleAgentName: held.agentName,
      },
      hasMore: true,
    };
  }
  return loadLineageTailPrefix({
    lineage,
    remainingTurns: DEFAULT_TAIL_TURNS - currentTurns,
    currentAgentId: held.agentId,
    currentAgentName: held.agentName,
    persona: Boolean(held.persona),
    lang: () => activeLanguage(),
    reader: lineageFileReader(),
  });
}

async function readSwitchSnapshot(
  path: string,
  keepBackgroundTools: boolean,
  persona: boolean | undefined = undefined,
): Promise<SessionSnapshot | undefined> {
  const daemonTail = daemonClient && typeof daemonClient.readFileTail === "function" ? daemonClient : undefined;
  if (daemonTail) {
    const requestPersonaEdits = persona ?? isPersonaSessionPath(path);
    const [tail, localEdits] = await Promise.all([
      daemonTail.readFileTail(path, TAIL_SNAPSHOT_BYTES, undefined, DEFAULT_TAIL_TURNS, { includeEdits: requestPersonaEdits }),
      requestPersonaEdits ? readSessionEdits(path) : Promise.resolve([]),
    ]);
    const snap = parseSessionTailSnapshot(tail, { keepBackgroundTools, minTurns: DEFAULT_TAIL_TURNS });
    const effectivePersona = persona ?? (isPersonaCwdPath(snap?.cwd) || isPersonaSessionPath(path));
    if (!snap || !effectivePersona) return snap;
    const overlaid = Array.isArray(tail.edits)
      ? tail.edits
      : requestPersonaEdits
        ? localEdits
        : await readSessionEdits(path);
    return { ...snap, messages: applySessionEdits(snap.messages, overlaid, true) };
  }
  const stat = await fs.stat(path).catch(() => undefined);
  if (stat && stat.size > TAIL_SNAPSHOT_BYTES) return undefined;
  const snap = await backend().readSessionSnapshot(path, { keepBackgroundTools, persona });
  if (!snap) return undefined;
  const { messages, truncatedHead } = tailMessagesByTurns(snap.messages, DEFAULT_TAIL_TURNS);
  return { ...snap, messages, truncatedHead };
}

/**
 * Marks a session change as heading for `target` until `work` ends.
 *
 * A change answers the click, not the agent: a conversation seen before goes
 * on screen at once from `visited` (the agent's own history confirms or
 * replaces it as it lands), and so does a fresh session's empty chat. A saved
 * file read gets a brief grace window before dimming so fast local snapshots
 * land directly at steady opacity 1 without a blink/fade-in; only a genuinely
 * slow switch (or one with no file to read) dims and waits (`leaving`).
 */
async function headFor<T>(goal: Heading, work: () => Promise<T>): Promise<T> {
  let target = goal;
  let shown = false;
  let run!: Promise<T>;
  clearLeavingGrace();
  if (!goal.keepTitle) {
    // The app is usable already: ready, a welcome shown ahead, content still
    // on screen (including during an in-flight cold switch on rapid A -> B -> C),
    // or a stashed transcript. Only a true cold boot is not warm.
    const warm =
      phase().name === "ready" ||
      isDraftAhead() ||
      ahead !== undefined ||
      transcript.rows().length > 0 ||
      rows().length > 0 ||
      snapPending() ||
      leaving();
    const seenFile = goal.file ?? (goal.daemonId ? daemonSessionOfId(goal.daemonId)?.file : undefined);
    const seenDaemonId = goal.daemonId ?? (goal.file ? daemonSessionByFile(goal.file)?.id : undefined);
    const seenDaemon = seenDaemonId ? daemonSessionOfId(seenDaemonId) : undefined;
    const emptyDaemon =
      Boolean(goal.daemonId) &&
      !seenFile &&
      seenDaemon !== undefined &&
      !(seenDaemon.lineage?.length) &&
      seenDaemon.status !== "working" &&
      seenDaemon.status !== "blocked";
    const welcome = !goal.file && (!goal.daemonId || emptyDaemon) && warm && agentHasModel(goal.agentId ?? currentAgentId());
    stashTranscript();
    const seenWorking = Boolean(seenDaemon && (seenDaemon.status === "working" || seenDaemon.status === "blocked"));
    const targetPersona = Boolean(seenDaemon?.persona);
    let seen = (seenFile ? visited.get(seenFile) : undefined) ?? (seenDaemonId ? visitedByDaemon.get(seenDaemonId) : undefined);
    if (seen && personaOf.get(seen) !== undefined && personaOf.get(seen) !== targetPersona) {
      seen = undefined;
    }
    const seenDirty = Boolean(
      seen &&
        ((seenFile && (dirtyVisitedFiles.has(seenFile) || isSessionUnread(seenFile))) ||
          (seenDaemonId && dirtyVisitedDaemons.has(seenDaemonId)) ||
          seenDaemon?.unread ||
          (!seenWorking && hasLiveRow(seen.rows()))),
    );
    // A dirty cached transcript that has since settled in the background must not show stale
    // rows on Frame 0, nor discard its warm baseline: leave it in `visited` so `landSnapshot` /
    // `landHistory` adopts its `conversationKey` and Keep-Alive `<List>` via `succeed`.
    // A still-working dirty session shows its warm baseline immediately while live replay catches up.
    if (seen && seenDirty && !seenWorking) {
      seen = undefined;
    }
    if (seen) {
      if (seenFile) {
        visited.delete(seenFile);
        dirtyVisitedFiles.delete(seenFile);
      }
      if (seenDaemonId) {
        visitedByDaemon.delete(seenDaemonId);
        dirtyVisitedDaemons.delete(seenDaemonId);
      }
      transcript = seen;
      ahead = { transcript: seen, file: seenFile, daemonId: seenDaemonId };
      shown = true;
    } else if (welcome) {
      if (transcript.rows().length) transcript.load([]);
      target = { ...goal, welcome: true };
      shown = true;
    }
    if (shown) {
      early = true;
      shownVersion = -1;
      markTranscriptSeen();
    }
    // Only dim out the old content when there is actual content to leave behind.
    // A welcome/empty screen has nothing to fade — and a cold switch holds steady
    // during `SWITCH_PATIENCE_MS` (250ms) so warm local switches land cleanly at opacity 1.
    const hadContent = rows().length > 0;
    const shouldDim = !shown && hadContent && (leaving() || warm);
    const snapFile = !shown ? (goal.file ?? (goal.daemonId ? daemonSessionOfId(goal.daemonId)?.file : undefined)) : undefined;
    const deferDim = shouldDim && !leaving();
    batch(() => {
      swapComposerDraftForGoal(target);
      heading.set(target);
      snapPending.set(deferDim);
      leaving.set(deferDim ? false : shouldDim);
      if (shown) {
        if (seenWorking && !running()) runStartedAt.set(Date.now());
        running.set(seenWorking);
        bashRunning.set(false);
        activity.set(seenWorking ? daemonActivityOf(seenDaemon, seen?.rows()) : { kind: "idle" });
        queue.set({ steering: [], followUp: [] });
        dialogs.set([]);
        statuses.set({});
        widgets.set({});
        flush();
        landed.update((n) => n + 1);
        if (!seen) scrollToEnd.set(0);
        arrived.update((n) => n + 1);
      }
      run = work();
    });
    const epoch = ++snapshotEpoch;
    if (deferDim) {
      leavingGraceTimer = setTimeout(() => {
        leavingGraceTimer = undefined;
        if (snapshotEpoch !== epoch || heading() !== target || ahead) return;
        batch(() => {
          snapPending.set(false);
          if (shouldDim) leaving.set(true);
        });
      }, SWITCH_PATIENCE_MS);
    }
    // Nothing cached or fresh to show — the saved file (or persisted lineage) still
    // can be: it reads in milliseconds while the agent attaches and confirms with its own.
    const snapHeld = !shown ? ((goal.daemonId ? daemonSessionOfId(goal.daemonId) : undefined) ?? (snapFile ? daemonSessionByFile(snapFile) : undefined)) : undefined;
    if (snapFile || snapHeld?.lineage?.length) {
      const prefetched = snapFile ? prefetchedSnapshots.get(snapFile) : undefined;
      if (snapFile && prefetched) prefetchedSnapshots.delete(snapFile);
      const snapPromise = snapFile
        ? prefetched
          ? Promise.resolve(prefetched)
          : readSwitchSnapshot(snapFile, Boolean(snapHeld?.loaded), snapHeld ? Boolean(snapHeld.persona) : undefined)
        : Promise.resolve(undefined);
      void snapPromise
        .then(async (snap) => {
          if (snapshotEpoch !== epoch || heading() !== target || ahead) return;
          const lineageTail = await prepareLineageForHistory(snapHeld, snap?.messages ?? [], snap?.truncatedHead === true);
          if (snapshotEpoch !== epoch || heading() !== target || ahead) return;
          if (!snap?.messages.length && !lineageTail?.rows.length) return;
          landSnapshot(
            snapFile,
            goal.daemonId,
            snap ?? { kind: "external", cwd: snapHeld?.cwd, agentId: snapHeld?.agentId, messages: [], truncatedHead: false },
            lineageTail,
          );
        })
        .catch(() => undefined);
    }
  } else {
    batch(() => {
      heading.set(target);
      snapPending.set(false);
      run = work();
    });
  }
  arrival = run.then(
    () => undefined,
    () => undefined,
  );
  try {
    return await run;
  } finally {
    if (heading() === target) {
      early = false;
      clearLeavingGrace();
      batch(() => {
        heading.set(undefined);
        snapPending.set(false);
        if (leaving()) {
          leaving.set(false);
          arrived.update((n) => n + 1);
        }
      });
    }
  }
}

/** Whether a session is working, on screen or in the background (the daemon says so, not the screen). */
export function isSessionRunning(path: string) {
  const known = daemonTopologyByFile(path);
  const daemonBusy = known ? daemonRunningOf(known.id) : false;
  if (path === activeSessionFile()) return hasActiveOrQueuedWork() || daemonBusy;
  return daemonBusy;
}

/** Whether a background run finished with something the user has not seen yet. */
export function isSessionUnread(path: string) {
  const known = daemonTopologyByFile(path);
  return (known ? daemonUnreadOf(known.id) : false) || unreadSessionsSet().has(path);
}

function markSessionUnread(path: string) {
  dirtyVisitedFiles.add(path);
  if (!unreadSessionsSet().has(path)) unreadSessions.set([...unreadSessions(), path]);
}

function markSessionRead(path: string | undefined) {
  if (!path) return;
  const inUnread = unreadSessionsSet().has(path);
  const known = daemonTopologyByFile(path);
  const wasUnread = inUnread || (known ? daemonUnreadOf(known.id) : false);
  if (wasUnread) dirtyVisitedFiles.add(path);
  if (inUnread) unreadSessions.set(unreadSessions().filter((p) => p !== path));
}

// ── Session daemon accessors ────────────────────────────────────────────────

/** Every session in the daemon's registry: the app's own, agent-started children, compare runs. */
export const daemonSessions = () => daemonSessionList();

/** Structural daemon topology: only updates on add/remove, structural field edits, or visibility-bit flips. */
export const daemonSessionTopology = () => daemonTopologyList().filter((session) => !daemonDeletionPending(session));

const daemonTopologyIndex = computed(() => {
  const byId = new Map<string, DaemonSession>();
  const byFile = new Map<string, DaemonSession>();
  const byParent = new Map<string, DaemonSession[]>();
  for (const s of daemonTopologyList().filter((session) => !daemonDeletionPending(session))) {
    byId.set(s.id, s);
    if (s.file && !byFile.has(s.file)) byFile.set(s.file, s);
    if (s.parentId) {
      let group = byParent.get(s.parentId);
      if (!group) byParent.set(s.parentId, (group = []));
      group.push(s);
    }
  }
  return { byId, byFile, byParent };
});

/** Structural record for `id` (subscribes only to topology, never to 150ms volatile pushes). */
export function daemonTopologyOfId(id: string | undefined): DaemonSession | undefined {
  return id ? daemonTopologyIndex().byId.get(id) : undefined;
}

/** Structural record for `path` (subscribes only to topology, never to 150ms volatile pushes). */
export function daemonTopologyByFile(path: string | undefined): DaemonSession | undefined {
  return path ? daemonTopologyIndex().byFile.get(path) : undefined;
}

/** Live per-ID volatile daemon state (`status`, `activity`, `unread`, `stopping`, `starting`, `lastActive`, etc.). */
export function daemonVolatileOf(id: string | undefined): DaemonVolatileState | undefined {
  if (!id) return undefined;
  const cell = daemonVolatileCells.get(id);
  if (cell) return cell();
  const topo = daemonTopologyIndex().byId.get(id);
  return topo ? extractDaemonVolatile(topo) : undefined;
}

/** Live daemon `status` for `id` (subscribes only to `id`'s volatile cell). */
export function daemonStatusOf(id: string | undefined): DaemonSession["status"] | undefined {
  return daemonVolatileOf(id)?.status;
}

/** Whether `id` is currently busy (`working`, `blocked`, `starting`, or `stopping`). */
export function daemonRunningOf(id: string | undefined): boolean {
  const vol = daemonVolatileOf(id);
  return vol !== undefined && isDaemonSessionBusy(vol);
}

/** Whether `id` has an unread notice. */
export function daemonUnreadOf(id: string | undefined): boolean {
  return daemonVolatileOf(id)?.unread === true;
}

/** Numeric unread count for `id`. */
export function daemonUnreadCountOf(id: string | undefined): number {
  const vol = daemonVolatileOf(id);
  if (!vol) return 0;
  const raw = vol.unreadCount;
  const count = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : vol.unread ? 1 : 0;
  return Math.max(0, count);
}

/** Whether `id` is currently stopping. */
export function daemonStoppingOf(id: string | undefined): boolean {
  return daemonVolatileOf(id)?.stopping === true;
}

/** Personal agents in their natural creation order, before the user's pinned order is laid over them. */
const naturalPersonalAgents = computed(
  () => daemonTopologyList().filter((s) => s.persona).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
  { equals: sameArrayRefs },
);

type PersonaOrderable = { personaId?: string; createdAt?: number; id?: string };

/**
 * Lays `personaOrder` over a persona list: every id the user placed leads in
 * that order, while a persona it does not know yet keeps its natural place
 * after them. Stale ids in the pref simply have no row to move.
 */
function orderPersonaEntries<T extends PersonaOrderable>(entries: readonly T[]): T[] {
  const rank = new Map(personaOrder().map((id, index) => [id, index]));
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const aId = a.entry.personaId ?? "default";
      const bId = b.entry.personaId ?? "default";
      const aRank = rank.get(aId);
      const bRank = rank.get(bId);
      if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
      if (aRank !== undefined) return -1;
      if (bRank !== undefined) return 1;
      const aCreated = typeof a.entry.createdAt === "number" ? a.entry.createdAt : Number.NEGATIVE_INFINITY;
      const bCreated = typeof b.entry.createdAt === "number" ? b.entry.createdAt : Number.NEGATIVE_INFINITY;
      if (aCreated !== bCreated) return aCreated - bCreated;
      const byId = (a.entry.id ?? aId).localeCompare(b.entry.id ?? bId);
      return byId || a.index - b.index;
    })
    .map(({ entry }) => entry);
}

/** Every personal agent the daemon keeps, in the order the pinned rows show them. */
export const personalAgents = computed(() => orderPersonaEntries(naturalPersonalAgents()), { equals: sameArrayRefs });

type PersonalAgentCleanup = (persona: { sessionId: string; personaId: string; file?: string }) => void;
const personalAgentCleanups = new Set<PersonalAgentCleanup>();

export function onPersonalAgentCleanup(listener: PersonalAgentCleanup): () => void {
  personalAgentCleanups.add(listener);
  return () => personalAgentCleanups.delete(listener);
}

type GroupCleanup = (groupId: string) => void;
const groupCleanups = new Set<GroupCleanup>();

export function onGroupCleanup(listener: GroupCleanup): () => void {
  groupCleanups.add(listener);
  return () => groupCleanups.delete(listener);
}

function handleGroupRemoved(groupId: string) {
  pendingDesktopNotificationTargets.delete(`group:${groupId}`);
  forgetGroupNotification(groupId);
  removeGroup(groupId);
  const boardId = groupBoardId(groupId);
  forgetRailEntry(boardId);
  if (personaOrder().includes(boardId)) setPersonaOrder(personaOrder().filter((id) => id !== boardId));
  if (storedPinnedPersonalAgentIds().includes(boardId)) {
    setPinnedPersonalAgentIds(storedPinnedPersonalAgentIds().filter((id) => id !== boardId));
  }
  for (const cleanup of groupCleanups) cleanup(groupId);
  const shown = view();
  if (shown.name === "group" && shown.groupId === groupId) showChat();
}

/** Canonical sidebar/rail board id for a group chat so it shares pinning and ordering with Super Agents. */
export const groupBoardId = (groupId: string) => `group:${groupId}`;
/** Extracts the group id from a board id (`undefined` for single Super Agents). */
export const groupIdFromBoardId = (id: string) => (id.startsWith("group:") ? id.slice("group:".length) : undefined);

/** The pinned rows' persona & group ids, including the zero-configuration Pip even before its daemon session exists. */
export const personalAgentIds = computed(
  () => {
    const entries: { personaId: string; createdAt?: number; id?: string }[] = naturalPersonalAgents().map((persona) => ({ personaId: persona.personaId ?? "default", createdAt: persona.createdAt, id: persona.id }));
    if (!entries.some((persona) => persona.personaId === "default")) entries.unshift({ personaId: "default" });
    for (const g of groups()) {
      entries.push({ personaId: groupBoardId(g.id), createdAt: g.createdAt, id: g.id });
    }
    return orderPersonaEntries(entries).map((persona) => persona.personaId);
  },
  { equals: sameArrayRefs },
);

/** A sidebar drop's persona order, pruned to rows that exist and extended with any row the drop did not know. */
export function reorderPersonalAgents(orderedPersonaIds: readonly string[]) {
  const current = personalAgentIds();
  const known = new Set(current);
  const next: string[] = [];
  for (const id of orderedPersonaIds) {
    if (known.has(id) && !next.includes(id)) next.push(id);
  }
  for (const id of current) if (!next.includes(id)) next.push(id);
  setPersonaOrder(next);
}

/** The Super Agents on the sidebar's tile grid, in tile order: the remembered pins that exist. */
export const pinnedPersonalAgentIds = computed(
  () => {
    const known = new Set(personalAgentIds());
    return storedPinnedPersonalAgentIds().filter((id) => known.has(id));
  },
  { equals: sameArrayRefs },
);

/** The Super Agents listed under the grid, in the order the user keeps them. */
export const listedPersonalAgentIds = computed(
  () => {
    const pinned = new Set(pinnedPersonalAgentIds());
    return personalAgentIds().filter((id) => !pinned.has(id));
  },
  { equals: sameArrayRefs },
);

const RAIL_ORDER_KEY = "pipi.rail-order.v1";
type RailOrder = { ids: string[]; newest: number };
const railOrder = signal<RailOrder | undefined>(undefined);
let railWrite = Promise.resolve();
let railWritable = false;
export const railBirths = signal(0);

async function loadRailOrder() {
  if (isMobile()) return;
  await railWrite;
  railWritable = false;
  const raw = await Storage.getItem(RAIL_ORDER_KEY);
  railWritable = true;
  const saved = JSON.parse(raw ?? "null") as RailOrder | null;
  if (saved && Array.isArray(saved.ids) && saved.ids.every((id) => typeof id === "string") && Number.isFinite(saved.newest)) railOrder.set(saved);
}

export const railPersonaIds = computed(() => {
  const saved = railOrder();
  if (!saved) return [...pinnedPersonalAgentIds(), ...listedPersonalAgentIds()];
  const remaining = new Set([
    "default",
    ...naturalPersonalAgents().map((s) => s.personaId ?? "default"),
    ...groups().map((g) => groupBoardId(g.id)),
  ]);
  return [...saved.ids.filter((id) => remaining.delete(id)), ...remaining];
}, { equals: sameArrayRefs });

function saveRailOrder(ids: string[], newest = untracked(railOrder)?.newest ?? 0) {
  const next = { ids, newest };
  railOrder.set(next);
  if (!railWritable) return;
  railWrite = railWrite.then(() => Storage.setItem(RAIL_ORDER_KEY, JSON.stringify(next))).catch((error) => void toast("warning", message(error)));
}

function forgetRailEntry(id: string) {
  const saved = untracked(railOrder);
  if (saved?.ids.includes(id)) saveRailOrder(saved.ids.filter((entry) => entry !== id));
}

function initialRailOrder() {
  return [...new Set([...untracked(storedPinnedPersonalAgentIds), ...untracked(personaOrder), ...untracked(personalAgentIds)])];
}

function railEntries(first: string[] = []) {
  const saved = untracked(railOrder);
  return saved ? [...new Set([...first, ...saved.ids, ...untracked(railPersonaIds)])] : initialRailOrder();
}

export function moveRailEntry(id: string, index: number) {
  const previous = index > 0 ? untracked(railPersonaIds).filter((entry) => entry !== id)[index - 1] : undefined;
  const order = railEntries().filter((entry) => entry !== id);
  order.splice(previous ? order.indexOf(previous) + 1 : 0, 0, id);
  saveRailOrder(order);
}

function addRailPersona(session: DaemonSession) {
  const id = session.personaId;
  if (!id || id === "default" || isMobile()) return;
  moveRailEntry(id, 0);
  railBirths.update((count) => count + 1);
}

function syncRailPersonas(source: "connect" | "live" | "restore") {
  if (isMobile()) return;
  const saved = untracked(railOrder);
  const known = new Set(saved?.ids);
  const added: string[] = [];
  let newest = saved?.newest ?? 0;
  for (const session of untracked(naturalPersonalAgents)) {
    const id = session.personaId ?? "default";
    newest = Math.max(newest, session.createdAt);
    if (known.has(id)) continue;
    known.add(id);
    if (saved && id !== "default" && session.createdAt >= saved.newest && (source === "connect" || (source === "live" && session.createdBy))) {
      added.push(id);
    }
  }
  if (saved && newest === saved.newest && known.size === saved.ids.length) return;
  saveRailOrder(railEntries(added.reverse()), newest);
  if (added.length && source === "live") railBirths.update((count) => count + 1);
  if (!saved) return untracked(railOrder);
}

/** Puts a Super Agent on the grid or in the list, at `target.index` among the others there. */
export function placePersonalAgent(personaId: string, target: BoardTarget) {
  if (!personalAgentIds().includes(personaId)) return;
  const pinned = pinnedPersonalAgentIds();
  const next = placePersona(pinned, listedPersonalAgentIds(), personaId, target);
  // A pin whose Super Agent the daemon has not listed yet is kept, behind the ones on screen.
  const unseen = storedPinnedPersonalAgentIds().filter((id) => id !== personaId && !next.pinned.includes(id) && !next.listed.includes(id));
  batch(() => {
    setPinnedPersonalAgentIds([...next.pinned, ...unseen]);
    reorderPersonalAgents([...next.pinned, ...next.listed]);
  });
}

/** Pins a Super Agent as the grid's last tile. */
export function pinPersonalAgent(personaId: string) {
  placePersonalAgent(personaId, { zone: "grid", index: pinnedPersonalAgentIds().length });
}

/** Takes a Super Agent off the grid, to the top of the list under it. */
export function unpinPersonalAgent(personaId: string) {
  if (pinnedPersonalAgentIds().includes(personaId)) placePersonalAgent(personaId, { zone: "list", index: 0 });
}

/** The legacy default personal agent (Pip), kept as the zero-configuration entry. */
export const personalAgent = computed(() => personalAgents().find((s) => (s.personaId ?? "default") === "default") ?? personalAgents()[0]);

/** Whether `cwd` is any personal agent's folder of notes, which is never a project. */
export function isPersonaFolder(cwd: string | undefined) {
  return Boolean(cwd && personalAgents().some((persona) => persona.cwd === cwd));
}

/** Lists a project folder as the active workspace; Pip's folder of notes is not one. */
function rememberWorkspace(path: string) {
  if (!isPersonaFolder(path)) listWorkspace(path);
}

/** A daemon session by its daemon id (subscribes only to that id's live cell). */
export function daemonSessionOfId(id: string | undefined): DaemonSession | undefined {
  if (!id) return undefined;
  const cell = daemonLiveCells.get(id);
  if (cell) return cell();
  return daemonTopologyIndex().byId.get(id);
}

/** A daemon session by the session file it holds (subscribes only to topology + that id's live cell). */
export function daemonSessionByFile(path: string | undefined): DaemonSession | undefined {
  if (!path) return undefined;
  const topo = daemonTopologyIndex().byFile.get(path);
  if (!topo) return undefined;
  return daemonLiveCells.get(topo.id)?.() ?? topo;
}

/**
 * The personal agent driving a session chain, when one does: the nearest persona
 * above it in the daemon's ownership tree, or one reached through the live/upstream
 * caller chain. The walk is cycle-safe across `parentId`, `initiator`, and
 * `upstreamInitiator`, so a persona's child and grandchild resolve to the same owner.
 */
export function drivingPersonaOf(session: DaemonSession | undefined): DaemonSession | undefined {
  if (!session) return undefined;
  const { byId } = daemonTopologyIndex();
  const seen = new Set<string>();
  const visit = (cur: DaemonSession | undefined): DaemonSession | undefined => {
    if (!cur || seen.has(cur.id)) return undefined;
    if (cur.persona) return cur;
    seen.add(cur.id);
    const parent = cur.parentId ? visit(byId.get(cur.parentId)) : undefined;
    if (parent) return parent;
    for (const id of [cur.initiator, cur.upstreamInitiator]) {
      if (!id || id === "user" || id === "external") continue;
      const found = visit(byId.get(id));
      if (found) return found;
    }
    return undefined;
  };
  return visit(session);
}

/**
 * Whether a session is persona-driven: started under a personal agent, or handed
 * to one upstream (`initiator` is the live turn's caller, `upstreamInitiator`
 * the chain the daemon keeps after the turn settles). User/external starts are not.
 */
export function isPersonaDrivenSession(session: DaemonSession | undefined): boolean {
  return drivingPersonaOf(session) !== undefined;
}

/** The personal agent that owns a session chain, when one does. */
export function personaOwnerOfSession(session: DaemonSession | undefined): DaemonSession | undefined {
  return drivingPersonaOf(session);
}

/** The coat one persona record wears everywhere; custom personas without a saved choice use a stable non-default fallback. */
export function personaCoatOf(persona: { personaId?: string; coat?: string } | undefined): CoatId {
  return resolvePersonaCoat(persona, pipCoat());
}

/** The coat belonging to the persona driving a session tree, when one does. */
export function personaCoatForDaemonSession(session: DaemonSession | undefined): CoatId | undefined {
  const owner = drivingPersonaOf(session);
  return owner ? personaCoatOf(owner) : undefined;
}

/** A coat not currently worn by any existing persona, for the creation panel's initial choice. */
export function nextUnusedPersonaCoat(preference = ""): CoatId {
  return unusedPersonaCoat(personalAgents(), pipCoat(), preference);
}

/** Structural descendant walk under `rootId` (subscribes only to topology, never to volatile cells). */
export function descendantTopologyOf(rootId: string | undefined, listed = false): DaemonSession[] {
  if (!rootId) return [];
  const { byParent } = daemonTopologyIndex();
  const out: DaemonSession[] = [];
  const seen = new Set<string>([rootId]);
  const visit = (pid: string) => {
    const children = byParent.get(pid);
    if (!children) return;
    for (const s of children) {
      if (!seen.has(s.id)) {
        seen.add(s.id);
        if (listed && isSessionArchived(s.file)) continue;
        out.push(s);
        visit(s.id);
      }
    }
  };
  visit(rootId);
  return out;
}

/**
 * Cycle-safe depth-first walk of every descendant session under `rootId`.
 * `listed` leaves out what the reader archived, with everything under it: the
 * tree as the sidebar shows it. Work is counted on the whole tree.
 */
export function descendantSessionsOf(rootId: string | undefined, listed = false): DaemonSession[] {
  const topo = descendantTopologyOf(rootId, listed);
  if (!topo.length) return topo;
  return topo.map((s) => daemonLiveCells.get(s.id)?.() ?? s);
}

/** Sessions started under `sessionId` (every nested generation in tree order). */
export function childSessionsOfDaemon(sessionId: string | undefined): DaemonSession[] {
  return descendantSessionsOf(sessionId, true);
}

/** True while a daemon session actively demands human attention or is open on screen. */
export function daemonSessionNeedsAttention(ds: DaemonSession, openIds: ReadonlySet<string>): boolean {
  return (
    ds.status === "working" ||
    ds.status === "blocked" ||
    ds.starting === true ||
    ds.stopping === true ||
    ds.unread === true ||
    openIds.has(ds.id)
  );
}

export function sidebarSessionParent(session: DaemonSession | undefined): string | undefined {
  const parentId = session?.parentId;
  return daemonTopologyOfId(parentId)?.persona ? undefined : parentId;
}

export function sidebarSessionDepth(session: DaemonSession): number {
  let depth = 0;
  let cur = session;
  const seen = new Set<string>([cur.id]);
  let parentId = sidebarSessionParent(cur);
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    depth++;
    const parent = daemonTopologyOfId(parentId);
    if (!parent) break;
    cur = parent;
    parentId = sidebarSessionParent(cur);
  }
  return depth;
}

/**
 * Where a daemon session's subtree hangs in a list of saved files: `claimed`
 * is the nearest ancestor whose file is in `files` (the row its tree nests
 * under); when no ancestor claims it, `top` is the unclaimed top of the chain —
 * the session itself when it stands alone.
 */
export function daemonTreePlace(session: DaemonSession, files: ReadonlySet<string>): { claimed?: DaemonSession; top: DaemonSession } {
  const { byId } = daemonTopologyIndex();
  const seen = new Set<string>([session.id]);
  let cur = session;
  while (cur.parentId && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    const up = byId.get(cur.parentId);
    if (!up || up.persona) break;
    if (up.file && files.has(up.file)) return { claimed: up, top: up };
    // A personal agent is a sidebar boundary, not a parent row: coding sessions
    // it starts stand beside the user's own sessions rather than nesting under Pip.
    if (up.persona) return { top: cur };
    cur = up;
  }
  return { top: cur };
}

/** Whether `session` is an explicit daemon task (child, external caller, or named job) rather than an untitled UI scratchpad. */
export function isDaemonTaskSession(session: DaemonSession | undefined): boolean {
  return Boolean(session && (session.parentId || session.initiator === "external" || session.titleLocked));
}

/** Whether a tree root earns a sidebar row of its own: work, a wait, an unread answer, a named job, or an outside caller. */
export function daemonRootEarnsRow(session: DaemonSession): boolean {
  return !session.persona && (
    Boolean(session.parentId && !sidebarSessionParent(session)) ||
    session.initiator === "external" || Boolean(session.titleLocked) || session.status !== "idle" || session.unread
  );
}

/** Sessions started under the session whose file is `path`, nested in the sidebar under it. */
export function childSessionsOf(path: string | undefined): DaemonSession[] {
  if (!path) return [];
  const own = daemonTopologyByFile(path);
  return descendantSessionsOf(own?.id, true);
}

/** Sessions started under the OPEN session while it is still a draft (not yet in `savedSessions`). */
export function childSessionsOfOpen(): DaemonSession[] {
  const id = openDaemonId();
  if (!id) return [];
  const file = openFile();
  if (file && savedSessionPaths().has(file)) return [];
  return descendantSessionsOf(id, true);
}

/** Structural children under the OPEN draft session (subscribes only to topology, not child volatile ticks). */
export function childTopologyOfOpen(): DaemonSession[] {
  const id = openDaemonId();
  if (!id) return [];
  const file = openFile();
  if (file && savedSessionPaths().has(file)) return [];
  return descendantTopologyOf(id, true);
}

/** Maps a child worktree directory back to its owning project folder so child worktrees don't clutter Workspaces. */
export function projectCwdOf(cwd: string, session?: DaemonSession): string {
  if (!cwd) return cwd;
  const worktreeBase = projectListPath(session?.worktree?.path);
  if (worktreeBase) return worktreeBase;
  const declaredBase = projectListPath(session?.worktree?.baseCwd);
  if (declaredBase) return declaredBase;
  const layoutBase = pipiWorktreeBaseCwd(cwd);
  if (layoutBase) return layoutBase;
  if (session?.parentId && isPipiWorktreePath(cwd)) {
    const { byId } = daemonTopologyIndex();
    const seen = new Set<string>([session.id]);
    let cur: DaemonSession | undefined = session;
    while (cur?.parentId && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      const up = byId.get(cur.parentId);
      if (!up || up.persona) break;
      const parentBase = projectListPath(up.worktree?.path) ?? projectListPath(up.worktree?.baseCwd);
      if (parentBase) return parentBase;
      if (!isPipiWorktreePath(up.cwd)) return up.cwd;
      cur = up;
    }
  }
  return cwd;
}

/** The session file open on screen — what the daemon lookups above key on. */
export const openFile = () => state()?.sessionFile;

/** The daemon id of the session on screen. */
export const currentDaemonId = () => openDaemonId();
export const currentSessionDaemonId = currentDaemonId;

/** The daemon's record of the session on screen. */
export const currentDaemonSession = computed(() => daemonSessionOfId(openDaemonId()));

/** The daemon's record of the destination while a session change is still heading there — earlier than the attach's own word. */
export const headingDaemonSession = computed(() => {
  const target = heading();
  if (!target) return undefined;
  return target.daemonId ? daemonSessionOfId(target.daemonId) : daemonSessionByFile(target.file);
});

let generation = 0;
const pendingAttachTags = new Map<number, { daemon: DaemonClient; tag: string }>();

function markLocalStopping(id: string) {
  if (!localStoppingIds().includes(id)) localStoppingIds.update((list) => [...list, id]);
}

function clearLocalStopping(id: string) {
  if (localStoppingIds().includes(id)) localStoppingIds.update((list) => list.filter((known) => known !== id));
}

function stopTargetDaemonId(): string | undefined {
  const target = heading();
  if (target) {
    const id = target.daemonId ?? daemonSessionByFile(target.file)?.id;
    if (id) return id;
  }
  if (openDaemonId()) return openDaemonId();
  const pending = pendingAttachTags.get(generation);
  return pending?.daemon.attachStart?.(pending.tag)?.id;
}

/** A stop the daemon has not finished yet — the next press is the force press. */
export const isStopping = computed(() => {
  const target = headingDaemonSession() ?? currentDaemonSession();
  const pending = pendingAttachTags.get(generation);
  const early = !target ? pending?.daemon.attachStart?.(pending.tag) : undefined;
  const id = target?.id ?? early?.id;
  if (!id) return false;
  const held = daemonSessionOfId(id);
  const descendants = held ? descendantSessionsOf(held.id) : [];
  return Boolean(
    localStoppingIds().includes(id) ||
      held?.stopping ||
      early?.stopping ||
      descendants.some((child) => child.stopping || localStoppingIds().includes(child.id)),
  );
});

function watchCancelledLifecycleAttach(mine: number) {
  const pending = pendingAttachTags.get(mine);
  if (!pending) return;
  void (async () => {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (!cancelledLifecycleGenerations.has(mine)) return;
      const started = pending.daemon.attachStart?.(pending.tag);
      if (started) {
        void pending.daemon.stopTree(started.id, { force: true }).catch(() => undefined);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
}

/** The personal-agent session currently shown (or immediately landing), if the conversation is one. */
export const activePersonaSession = computed(() => {
  const holdingSurface = isHoldingSurface();
  const visibleDaemonId = visibleSurfaceDaemonId();
  if (holdingSurface && visibleDaemonId) {
    const shown = daemonTopologyOfId(visibleDaemonId);
    return shown?.persona ? shown : undefined;
  }
  const target = !holdingSurface ? heading() : undefined;
  if (target) {
    const ds = target.daemonId ? daemonTopologyOfId(target.daemonId) : daemonTopologyByFile(target.file);
    if (ds?.persona) return ds;
    return undefined;
  }
  const current = daemonTopologyOfId(openDaemonId());
  return current?.persona ? current : undefined;
});

/** Whether the conversation currently shown (or immediately landing) is a personal agent. */
export const isPersonaSession = computed(() => Boolean(activePersonaSession()));

/** The shown persona's stable id (`"default"` is the legacy Pip). */
export const activePersonaId = computed(() => activePersonaSession()?.personaId ?? (activePersonaSession() ? "default" : undefined));

/** Display name of the active persona (its daemon title, defaulting to `"Pip"`). */
export const personaDisplayName = computed(() => {
  const persona = activePersonaSession() ?? personalAgent();
  return persona ? daemonSessionTitle(persona) : "Pip";
});

/** Custom avatar image of the active persona, copied inside its folder; undefined means the Pip mascot. */
export const personaAvatar = computed(() => activePersonaSession()?.avatar);

/** The active persona's mascot coat, used whenever no custom photograph takes priority. */
export const activePersonaCoat = computed(() => personaCoatOf(activePersonaSession()));

/** The concise role line the active persona was created with, when one was written. */
export const activePersonaDescription = computed(() => activePersonaSession()?.description);

function currentDescendantSessions(listed: boolean): DaemonSession[] {
  const holdingSurface = isHoldingSurface();
  const target = !holdingSurface ? heading() : undefined;
  // A draft heading carries no daemon reference of its own; while a switch is holding, the
  // still-visible surface does.
  const id = holdingSurface
    ? visibleSurfaceDaemonId()
    : ((target ? (target.daemonId ?? daemonSessionByFile(target.file)?.id) : undefined) ?? openDaemonId());
  return descendantSessionsOf(id, listed);
}

/** Descendant sessions under the currently open (or landing) session, in tree order as the sidebar lists them. */
export const currentChildSessions = computed<DaemonSession[]>(() => currentDescendantSessions(true));

/** Every descendant under the current session, including archived ones whose work still counts toward it. */
export const currentChildSessionsForStatus = computed<DaemonSession[]>(() => currentDescendantSessions(false));

/** The active project folder in the sidebar (maps open child worktree sessions back to their parent project). */
export const activeProjectPath = computed(() => {
  const target = heading();
  if (target) {
    const ds = target.daemonId ? daemonTopologyOfId(target.daemonId) : daemonTopologyByFile(target.file);
    return projectCwdOf(target.cwd, ds);
  }
  return projectCwdOf(workspace(), daemonTopologyOfId(openDaemonId()));
});

/** The session that started the session whose file is `path`, for the title bar's parent tag. */
export function sessionParentOf(path: string | undefined): { id: string; file?: string; cwd: string; title: string } | undefined {
  const { byId, byFile } = daemonTopologyIndex();
  const own = path ? byFile.get(path) : undefined;
  const parent = own?.parentId ? byId.get(own.parentId) : undefined;
  return parent ? { id: parent.id, file: parent.file, cwd: parent.cwd, title: daemonSessionTitle(parent) } : undefined;
}

/** The parent of whichever session is currently open on screen (works with or without a session file). */
export const currentParentSession = computed((): { id: string; file?: string; cwd: string; title: string } | undefined => {
  const { byId, byFile } = daemonTopologyIndex();
  const target = heading();
  const own = target
    ? (target.daemonId ? byId.get(target.daemonId) : target.file ? byFile.get(target.file) : undefined)
    : (daemonTopologyOfId(openDaemonId()) ?? (openFile() ? byFile.get(openFile()!) : undefined));
  const parent = own?.parentId ? byId.get(own.parentId) : undefined;
  return parent ? { id: parent.id, file: parent.file, cwd: parent.cwd, title: daemonSessionTitle(parent) } : undefined;
});

/**
 * Sessions working under the open one: the open session itself is at rest, so
 * this is the "waiting on N sessions" the activity line and the Stop affordance use.
 */
export const waitingCount = computed(() => {
  const holdingSurface = isHoldingSurface();
  const target = !holdingSurface ? heading() : undefined;
  // A draft heading carries no daemon reference of its own; while a switch is holding, the
  // still-visible surface does.
  const id = holdingSurface
    ? visibleSurfaceDaemonId()
    : ((target ? (target.daemonId ?? daemonTopologyByFile(target.file)?.id) : undefined) ?? openDaemonId());
  return descendantTopologyOf(id).filter((session) => {
    const live = daemonVolatileOf(session.id);
    return live !== undefined && daemonSessionHasLiveWork(live);
  }).length;
});

/** Count of all daemon sessions currently running or waiting on confirmation across the machine. */
export const activeDaemonSessionCount = () => activeDaemonCount();

/** The highest runtime permission mode the open session is allowed to hold (clamped by all ancestors). */
export const currentRuntimeCeiling = computed<RuntimeMode>(() => {
  const { byId } = daemonTopologyIndex();
  const seen = new Set<string>();
  let ceiling: RuntimeMode = "full-access";
  let cur = daemonTopologyOfId(openDaemonId());
  if (cur) seen.add(cur.id);
  while (cur?.parentId && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    const parent = byId.get(cur.parentId);
    if (!parent) break;
    if (runtimeModeRank(parent.runtimeMode) < runtimeModeRank(ceiling)) {
      ceiling = parent.runtimeMode;
    }
    cur = parent;
  }
  return ceiling;
});

// Multi-agent accessors
export const availableAgents = () => agents();
export const availableAgentsById = computed<Map<string, AgentHarnessStatus>>(() => {
  const map = new Map<string, AgentHarnessStatus>();
  for (const agent of agents()) map.set(agent.id, agent);
  return map;
});
export const activeAgentId = () => currentAgentId();
export const activeAgent = computed<AgentHarnessStatus>(() => {
  const id = currentAgentId();
  return availableAgentsById().get(id) ?? agents()[0] ?? defaultAgentStatuses()[0];
});
export const runtimeMode = () => currentRuntimeMode();
export const gitWorkspaceInfo = () => gitInfo();

/** Whether an installed harness is ready to launch (installed and not disabled by user override). */
function isAgentUsable(agent: AgentHarnessStatus): boolean {
  return agent.available === true && agent.enabled !== false;
}

/** Whether an installed harness already has sign-in credentials, saved API key, or config on this machine. */
export function isAgentAuthenticated(agent: AgentHarnessStatus): boolean {
  if (!agent.available) return false;
  const explicit = (agent as AgentHarnessStatus & { authenticated?: boolean }).authenticated;
  if (typeof explicit === "boolean") return explicit;
  if (agent.hasApiKey) return true;
  const status = (agent.statusText ?? "").trim();
  return /^(?:signed in|configured|api key\b|personal access token\b|[A-Z0-9_]+(?:_KEY|_TOKEN|_AUTH)\s+in\s+env)/i.test(status);
}

function fallbackPriorityTier(agent: AgentHarnessStatus): number {
  const authed = isAgentAuthenticated(agent);
  const featured = agent.category === "featured";
  if (authed && featured) return 0;
  if (authed) return 1;
  if (featured) return 2;
  return 3;
}

/**
 * Installed, enabled harnesses ordered by readiness:
 * 1. available && authenticated && featured
 * 2. available && authenticated
 * 3. available && featured
 * 4. any available
 */
export function rankAvailableAgents(agentsList: readonly AgentHarnessStatus[], excludeId?: string): AgentHarnessStatus[] {
  return agentsList
    .filter((agent) => isAgentUsable(agent) && agent.id !== excludeId)
    .sort((a, b) => fallbackPriorityTier(a) - fallbackPriorityTier(b));
}

/**
 * Resolves the agent harness to launch for a fresh session:
 * - keeps `preferredId` whenever it is installed and enabled;
 * - otherwise falls back to the highest-priority installed harness;
 * - retains `preferredId` only when no harness is installed (or probing has not finished yet).
 */
export function resolveFallbackAgent(agentsList: readonly AgentHarnessStatus[], preferredId: string): string {
  const preferred = agentsList.find((agent) => agent.id === preferredId);
  if (preferred && isAgentUsable(preferred)) return preferredId;
  const ranked = rankAvailableAgents(agentsList);
  return ranked[0]?.id ?? preferredId;
}

/**
 * Whether a startup failure was caused by the harness CLI not being installed on this machine
 * (as opposed to an installed harness failing at runtime).
 */
export function isAgentNotInstalledFailure(
  agent: Pick<AgentHarnessStatus, "available" | "statusText"> | undefined,
  detail?: string,
  probed?: boolean,
): boolean {
  const text = detail ?? "";
  if (/\b(?:not installed|not found on path|command not found)\b/i.test(text)) return true;
  const checking = Boolean(agent && !agent.available && /checking/i.test(agent.statusText ?? ""));
  if (agent && !agent.available && (probed === true || !checking)) return true;
  if (/\bENOENT\b/.test(text) && (!agent || !agent.available)) return true;
  return false;
}

function resolvedPreferredAgentId(baseId = preferredAgentId()): string {
  return resolveFallbackAgent(agents(), baseId);
}

/** Agent to use for a fresh coding session: keeps the current agent if usable, else resolves a ready fallback. */
function agentIdForNewSession(): string {
  const cur = currentAgentId();
  const list = agents();
  const curSpec = list.find((a) => a.id === cur);
  if (curSpec && isAgentUsable(curSpec)) return cur;
  const fallbackFromPref = resolveFallbackAgent(list, preferredAgentId());
  if (list.some((a) => a.id === fallbackFromPref && isAgentUsable(a))) return fallbackFromPref;
  return resolveFallbackAgent(list, cur);
}

/**
 * pipi's own slash commands: what the shell itself does from the composer, the
 * same names on every engine, so what the user learned on one agent holds on
 * the next. Each is an action the app already has elsewhere (the palette, the
 * chips), offered only where the engine driving the session can do it:
 * compaction and HTML export are Pi's RPC and the bridge has neither, so they
 * are listed on Pi alone (an engine that compacts reports its own `/compact`).
 *
 * The shell owns the session and the controls around it: it keeps the
 * transcript, names the session, and hands every turn its model. An engine's
 * own command for one of those would change the engine behind the shell's back
 * — Claude Code's `/clear` starts a new session of its own while pipi still
 * shows the old conversation — so the names engines use for them are `aliases`
 * here: `/clear` is `/new` and `/rename` is `/name`, on any engine.
 */
const appCommands = computed<ComposerCommand[]>(() => {
  const onPi = activeAgent().driver === "pi";
  const own = (name: string, description: string, keywords: string[], more: Partial<ComposerCommand> = {}): ComposerCommand => ({
    name,
    description,
    keywords,
    source: "app",
    ...more,
  });
  return [
    own("new", tr("Start a new session", "新建会话"), ["reset", "新建", "新会话", "清空"], { aliases: ["clear"] }),
    ...(onPi ? [own("compact", tr("Compact the context", "压缩上下文"), ["summarize", "压缩", "上下文"], { argumentHint: tr("[instructions]", "[要求]") })] : []),
    own("model", tr("Choose the model", "选择模型"), ["models", "模型", "切换模型"]),
    own("name", tr("Rename this session", "重命名会话"), ["title", "重命名", "命名", "标题"], { argumentHint: tr("[name]", "[名称]"), aliases: ["rename"] }),
    own("copy", tr("Copy the last reply", "复制最后一条回复"), ["复制", "拷贝"]),
    ...(onPi ? [own("export", tr("Export the session as HTML", "导出为 HTML"), ["html", "导出"])] : []),
    own("delegate", tr("Hand a task to another agent", "把任务委派给另一个智能体"), ["subagent", "委派", "子智能体"], {
      argumentHint: tr("<agent> <task>", "<智能体> <任务>"),
      options: agents()
        .filter((agent) => agent.available)
        .map((agent) => ({ value: agent.id, description: agent.name })),
    }),
    own("parallel", tr("Run several agents on one task", "多个智能体并行处理同一任务"), ["orchestrate", "pipeline", "并行", "编排", "流水线"], { argumentHint: tr("[task]", "[任务]") }),
    own("settings", tr("Open Settings", "打开设置"), ["preferences", "config", "设置", "偏好"]),
  ];
});

/** Plumbing an engine registers for its host, not for the user: pipi's own Pi extension (`pipi-runtime-mode`), an engine's private names. */
const INTERNAL_COMMAND = /^(pipi-|__)/;

/** The agent's own commands that are the user's to run: not its plumbing, and not under a name pipi owns. */
const agentCommands = computed<SlashCommand[]>(() => {
  const own = appCommands();
  return commands().filter((command) => !INTERNAL_COMMAND.test(command.name) && !own.some((mine) => answersTo(mine, command.name)));
});

/**
 * Every command the composer offers: pipi's own, then the agent's. A name
 * pipi owns (an alias included) is pipi's — as a TUI's built-ins come before
 * its templates — so what the menu lists is exactly what `send` runs.
 */
export const slashCommands = computed<ComposerCommand[]>(() => [...appCommands(), ...agentCommands()]);

/** Rows shown in the main chat. */
export const transcriptRows = computed<Row[]>(() => rows());

/**
 * The conversation those rows belong to. It changes with them, in the same
 * turn, and only when they become another conversation's: the same one loaded
 * again (a session opened again, its agent restarted) keeps its key, and its
 * rows their ids (`Transcript.adopt`). What the chat keeps per conversation —
 * the reader's folds — is kept under it.
 */
export const conversationKey = () => conversation();

/** Whether a model is selected that the active agent can call. */
export const hasModel = computed(() => {
  const model = state()?.model;
  return !!model && model.provider !== "unknown" && models().length > 0;
});

/** Optimistic model for a fresh draft session shown ahead of the agent (`isDraftAhead`). */
export const draftModel = computed<Model | undefined>(() => {
  if (!isDraftAhead()) return undefined;
  const id = currentAgentId();
  const cached = modelsByAgent.get(id);
  const list = cached && cached.length ? cached : (agents().find((a) => a.id === id)?.models ?? models());
  const wanted = currentSessionChoice()?.model ?? storedSessionChoice(id)?.model;
  if (wanted) {
    const picked = list.find((m) => m.id === wanted.id && m.provider === wanted.provider) ?? list.find((m) => m.id === wanted.id);
    if (picked) return picked;
  }
  return list[0];
});

/** Optimistic thinking depth for a fresh draft session shown ahead of the agent (`isDraftAhead`). */
export const draftThinkingLevel = computed<ThinkingLevel | undefined>(() => {
  if (!isDraftAhead()) return undefined;
  return currentSessionChoice()?.thinkingLevel;
});

/**
 * Best-known model for the target session while its attach/get_state RPC is still
 * in flight: prevents ModelPicker and PersonaWelcomeEngine from flashing "No model"
 * or displaying the previous engine's stale model across session/engine switches.
 */
export const optimisticSessionModel = computed<Model | undefined>(() => {
  const fromDraft = draftModel();
  if (fromDraft) return fromDraft;
  const live = state()?.model;
  if (live && live.provider !== "unknown") return live;
  if (phase().name !== "starting" && !isSwitching()) return undefined;
  rememberedModelVersion();
  const agentId = currentAgentId();
  const target = heading();
  const ds = target
    ? (target.daemonId ? daemonSessionOfId(target.daemonId) : daemonSessionByFile(target.file))
    : currentDaemonSession();
  const personaId = ds?.persona ? (ds.personaId ?? "default") : undefined;
  const key = sessionIdentityKey({
    personaId,
    file: target?.file ?? ds?.file ?? state()?.sessionFile,
    daemonId: target?.daemonId ?? ds?.id ?? openDaemonId(),
  });
  const remembered = rememberedSessionModels.get(key);
  if (remembered?.agentId === agentId && remembered.model) return remembered.model;
  const list = cachedModelsForAgent(agentId);
  if (!list.length) return undefined;
  const wanted = (personaId ? storedPersonaAgentChoice(personaId, agentId) : storedSessionChoice(agentId))?.model;
  if (wanted) {
    const picked = list.find((m) => m.id === wanted.id && m.provider === wanted.provider) ?? list.find((m) => m.id === wanted.id);
    if (picked) return picked;
  }
  return list[0];
});

/** Best-known thinking level while an attaching session's state RPC is in flight. */
export const optimisticThinkingLevel = computed<ThinkingLevel | undefined>(() => {
  const fromDraft = draftThinkingLevel();
  if (fromDraft) return fromDraft;
  const live = state()?.thinkingLevel;
  if (live) return live;
  if (phase().name !== "starting" && !isSwitching()) return undefined;
  rememberedModelVersion();
  const agentId = currentAgentId();
  const target = heading();
  const ds = target
    ? (target.daemonId ? daemonSessionOfId(target.daemonId) : daemonSessionByFile(target.file))
    : currentDaemonSession();
  const personaId = ds?.persona ? (ds.personaId ?? "default") : undefined;
  const key = sessionIdentityKey({
    personaId,
    file: target?.file ?? ds?.file ?? state()?.sessionFile,
    daemonId: target?.daemonId ?? ds?.id ?? openDaemonId(),
  });
  const remembered = rememberedSessionModels.get(key);
  if (remembered?.agentId === agentId && remembered.thinkingLevel) return remembered.thinkingLevel;
  return (personaId ? storedPersonaAgentChoice(personaId, agentId) : storedSessionChoice(agentId))?.thinkingLevel;
});

/**
 * Read-only peek of warm cached rows for a session (currently open or in `visited`)
 * so a secondary SplitPane can seed Frame 0 without mutating the primary store.
 */
export function peekWarmTranscriptRows(file?: string, daemonId?: string): Row[] | undefined {
  const activeFile = untracked(state)?.sessionFile ?? untracked(currentDaemonSession)?.file;
  const activeDid = untracked(openDaemonId);
  if (
    ((file && file === activeFile) || (daemonId && daemonId === activeDid)) &&
    transcript.rows().length > 0
  ) {
    return [...transcript.rows()];
  }
  const seen = (file ? visited.get(file) : undefined) ?? (daemonId ? visitedByDaemon.get(daemonId) : undefined);
  if (!seen || seen.rows().length === 0) return undefined;
  const dirty = Boolean(
    (file && (dirtyVisitedFiles.has(file) || isSessionUnread(file))) ||
      (daemonId && dirtyVisitedDaemons.has(daemonId)),
  );
  if (dirty) return undefined;
  return [...seen.rows()];
}

/** The session's title: its name, else the start of its first message. */
export const currentTitle = computed(() => {
  const target = heading();
  if (target && !target.keepTitle) {
    if (target.daemonId) {
      const ds = daemonSessionOfId(target.daemonId);
      if (ds) return daemonSessionTitle(ds);
    }
    if (!target.file) return tr("New session", "新会话");
    const list = target.cwd === workspace() ? sessions() : (sessionsByWorkspace()[target.cwd] ?? []);
    const found = list.find((s) => s.path === target.file) ?? sessions().find((s) => s.path === target.file);
    if (found) return sessionDisplayTitle(found, tr("New session", "新会话"));
  }
  const ds = currentDaemonSession();
  if (ds?.persona) return daemonSessionTitle(ds);
  const name = state()?.sessionName;
  if (name) return name;
  if (ds?.title && ds.title !== "New session") return daemonSessionTitle(ds);
  const first = untracked(rows).find((row) => row.kind === "user");
  if (first?.kind === "user" && first.text) {
    return sessionTitle({ firstMessage: first.text }, tr("New session", "新会话"));
  }
  if (isDaemonTaskSession(ds)) {
    return daemonSessionTitle(ds!);
  }
  return tr("New session", "新会话");
});

/** What Pip feels: the one place the app's state becomes the mascot's mood. */
export const pipMood = computed<Mood>(() => {
  const now = phase();
  if (now.name === "failed") return "error";
  if (now.name === "starting" || leaving() || (isSwitching() && !rows().length && !isDraftAhead())) return "sleep";
  if (cheer()) return "happy";
  const subRunning = waitingCount() > 0;
  if (!running() && !subRunning) return "idle";
  if (!running() && subRunning) return "work";
  const doing = activity();
  if (doing.kind === "writing") return "write";
  if (doing.kind === "tool") return "work";
  return "think";
});

// ── Processes & Transcripts ─────────────────────────────────────────────────

const STORE_TEARDOWN_KEY = "__pipiStoreTeardown";

let client: PiClient | undefined;
/** Startup/revival generations the user cancelled with Stop before their attach resolved. */
const cancelledLifecycleGenerations = new Set<number>();
let transcript = new Transcript(() => activeLanguage(), { persona: () => isPersonaSession() });
/** The key of the conversation each transcript holds (`conversationKey`). */
const conversationOf = new WeakMap<Transcript, number>();
/** Whether each transcript was built for a personal agent; a persona session never adopts a coding transcript's key. */
const personaOf = new WeakMap<Transcript, boolean>();
/** The conversation's own persona truth, stable after the reader switches away mid-send. */
function transcriptIsPersona(held: Transcript): boolean {
  return personaOf.get(held) ?? (held === transcript && isPersonaSession());
}
let conversationSeq = 0;
function keyOf(held: Transcript) {
  let key = conversationOf.get(held);
  if (key === undefined) conversationOf.set(held, (key = ++conversationSeq));
  return key;
}
/** `next` is `before`'s conversation, loaded again: it goes on under its key, its rows under their ids. */
function succeed(before: Transcript, next: Transcript, failureReason?: string) {
  before.carryStagedTo(next, Date.now(), { failureReason });
  conversationOf.set(next, keyOf(before));
  if (pendingAttach) pendingAttach.before ??= before;
}
/**
 * Conversations the reader left at rest, by session file: opening one again
 * shows it with the click instead of after the agent has loaded it.
 */
const visited = new Map<string, Transcript>();
const visitedByDaemon = new Map<string, Transcript>();
/** Cached conversations whose background state moved on: kept for `succeed` key/row reuse, refreshed before display when idle. */
const dirtyVisitedFiles = new Set<string>();
const dirtyVisitedDaemons = new Set<string>();
/** One-shot snapshot handoff from `openSessionFile` agent detection to `headFor` to avoid reading disk twice. */
const PREFETCHED_SNAPSHOT_LIMIT = 8;
const prefetchedSnapshots = new Map<string, SessionSnapshot>();
function rememberPrefetchedSnapshot(path: string, snapshot: SessionSnapshot) {
  lruSet(prefetchedSnapshots, path, snapshot, PREFETCHED_SNAPSHOT_LIMIT);
}
/** How many file messages a tail-first transcript currently represents, for forward hydration. */
const tailWindowMessageCounts = new WeakMap<Transcript, number>();
/** The first message a tail window shows, so upward hydration finds its exact boundary after the file grew. */
const tailWindowAnchors = new WeakMap<Transcript, string>();
/** Authoritative daemon-reported file/edit watermark for a landed transcript. */
const transcriptWatermarks = new WeakMap<Transcript, HistoryWatermark>();

function anchorTailWindow(transcript: Transcript, messages: readonly AgentMessage[]) {
  if (messages.length) tailWindowAnchors.set(transcript, messageAnchorKey(messages[0]));
}

/** Longest overlap where the incoming canonical tail continues the rows already on screen. */
function transcriptTailOverlap(beforeRows: readonly Row[], freshRows: readonly Row[]): { start: number; count: number } {
  let best = { start: -1, count: 0 };
  for (let start = beforeRows.length - 1; start >= 0; start--) {
    let count = 0;
    while (
      start + count < beforeRows.length &&
      count < freshRows.length &&
      sameVisualRow(beforeRows[start + count], freshRows[count])
    ) count++;
    if (count > best.count) best = { start, count };
    if (best.count >= freshRows.length && start === 0) break;
  }
  return best;
}

/**
 * Keeps rows a user already hydrated upward when a narrower canonical tail lands.
 * The overlap itself is rebuilt from the authoritative tail (so edits and new
 * suffix rows reconcile), while the older prefix keeps its objects and paging cursor.
 */
export function historyWindowState(target: Transcript): { represented: number | undefined; anchor: string | undefined } {
  return { represented: tailWindowMessageCounts.get(target), anchor: tailWindowAnchors.get(target) };
}

export function shouldKeepWorkingBaseline(
  before: Transcript,
  fresh: Transcript,
  overlap: { start: number; count: number; preserved: boolean },
  baseline: boolean,
  working: boolean,
): boolean {
  const freshTailLen = fresh.rows().length - (overlap.preserved ? overlap.start : 0);
  const beforeTailLen = before.rows().length - overlap.start;
  return baseline && working && overlap.count > 0 && overlap.count === freshTailLen && freshTailLen < beforeTailLen;
}

export function preserveHydratedHistory(before: Transcript, fresh: Transcript): { start: number; count: number; preserved: boolean } {
  const beforeRows = before.rows();
  const freshRows = fresh.rows();
  const overlap = transcriptTailOverlap(beforeRows, freshRows);
  const enough = overlap.count >= 2 || (overlap.count === 1 && freshRows.length === 1);
  if (!enough || overlap.start <= 0 || !fresh.earlierAvailable) return { ...overlap, preserved: false };
  fresh.prependRows(beforeRows.slice(0, overlap.start));
  fresh.earlierAvailable = before.earlierAvailable;
  const represented = tailWindowMessageCounts.get(before);
  if (represented !== undefined) tailWindowMessageCounts.set(fresh, represented);
  const anchor = tailWindowAnchors.get(before);
  if (anchor) tailWindowAnchors.set(fresh, anchor);
  copyTailHead(before, fresh);
  copyLineageCursor(before, fresh);
  fresh.adopt(beforeRows);
  return { ...overlap, preserved: true };
}

interface VisitedMeta {
  bytes: number;
  version: number;
  rowCount: number;
  firstRow?: Row;
  lastRow?: Row;
  prevLastRow?: Row;
  lastRowBytes: number;
  ordinal: number;
  personaId?: string;
}

const rowFootprintCache = new WeakMap<Row, number>();

function cachedRowBytes(row: Row): number {
  const known = rowFootprintCache.get(row);
  if (known !== undefined) return known;
  // estimateRowsFootprint([row]) includes 64 (array header) + 8 (slot) = 72 bytes of container overhead.
  const bytes = Math.max(0, estimateRowsFootprint([row]) - 72);
  rowFootprintCache.set(row, bytes);
  return bytes;
}

function computeVisitedMeta(held: Transcript, before: VisitedMeta | undefined, ordinal: number, personaId: string | undefined): VisitedMeta {
  const version = held.version;
  if (before && before.version === version) {
    return { ...before, ordinal, ...(personaId ? { personaId } : {}) };
  }
  const list = held.rows();
  const len = list.length;
  let bytes: number;
  if (
    before &&
    before.rowCount > 0 &&
    len >= before.rowCount &&
    list[0] === before.firstRow &&
    list[before.rowCount - 1] === before.lastRow
  ) {
    bytes = before.bytes + (len - before.rowCount) * 8;
    for (let i = before.rowCount; i < len; i++) bytes += cachedRowBytes(list[i]);
  } else if (
    before &&
    before.rowCount >= 2 &&
    len >= before.rowCount &&
    list[0] === before.firstRow &&
    list[before.rowCount - 2] === before.prevLastRow
  ) {
    bytes = before.bytes - before.lastRowBytes + (len - before.rowCount) * 8;
    for (let i = before.rowCount - 1; i < len; i++) bytes += cachedRowBytes(list[i]);
  } else {
    bytes = VISITED_TRANSCRIPT_OVERHEAD_BYTES + 64 + len * 8;
    for (let i = 0; i < len; i++) bytes += cachedRowBytes(list[i]);
  }
  const lastRow = len > 0 ? list[len - 1] : undefined;
  return {
    bytes,
    version,
    rowCount: len,
    firstRow: len > 0 ? list[0] : undefined,
    lastRow,
    prevLastRow: len > 1 ? list[len - 2] : undefined,
    lastRowBytes: lastRow ? cachedRowBytes(lastRow) : 0,
    ordinal,
    ...(personaId ? { personaId } : {}),
  };
}

let visitedMeta = new WeakMap<Transcript, VisitedMeta>();
let visitedOrdinal = 0;
/** Lightweight conversation-key continuity after the heavy transcript itself is evicted (keyed by session file). */
const rememberedConversationKeys = new Map<string, { key: number; persona: boolean }>();
const REMEMBERED_CONVERSATION_KEYS_LIMIT = 256;

function conversationKeySlots(file: string | undefined, daemonId: string | undefined): string[] {
  const slots: string[] = [];
  if (file) slots.push(`file:${file}`);
  if (daemonId) slots.push(`daemon:${daemonId}`);
  return slots;
}

function rememberConversationKey(file: string | undefined, daemonId: string | undefined, held: Transcript) {
  const slots = conversationKeySlots(file, daemonId);
  if (!slots.length) return;
  const key = keyOf(held);
  const persona = personaOf.get(held) ?? false;
  for (const slot of slots) {
    rememberedConversationKeys.delete(slot);
    rememberedConversationKeys.set(slot, { key, persona });
  }
  while (rememberedConversationKeys.size > REMEMBERED_CONVERSATION_KEYS_LIMIT) {
    const oldest = rememberedConversationKeys.keys().next().value;
    if (oldest === undefined) break;
    rememberedConversationKeys.delete(oldest);
  }
}

function adoptRememberedConversationKey(held: Transcript, file: string | undefined, daemonId: string | undefined) {
  if (conversationOf.get(held) !== undefined) return;
  const targetPersona = personaOf.get(held);
  for (const slot of conversationKeySlots(file, daemonId)) {
    const remembered = rememberedConversationKeys.get(slot);
    if (remembered !== undefined && remembered.persona === targetPersona) {
      conversationOf.set(held, remembered.key);
      return;
    }
  }
}

function personaIdForVisited(file: string | undefined, daemonId: string | undefined): string | undefined {
  const held = (daemonId ? daemonSessionOfId(daemonId) : undefined) ?? (file ? daemonSessionByFile(file) : undefined);
  return held?.persona ? (held.personaId ?? "default") : undefined;
}

function trackVisitedTranscript(held: Transcript, file: string | undefined, daemonId: string | undefined) {
  const before = visitedMeta.get(held);
  const personaId = personaIdForVisited(file, daemonId);
  visitedMeta.set(held, computeVisitedMeta(held, before, ++visitedOrdinal, personaId));
}

type VisitedEntry = VisitedCacheEntry<Transcript> & { store: Map<string, Transcript>; daemonKey: boolean; personaId?: string };

function visitedEntries(): VisitedEntry[] {
  const entries: VisitedEntry[] = [];
  const seen = new Set<Transcript>();
  const collect = (store: Map<string, Transcript>, daemonKey: boolean) => {
    for (const [key, held] of store) {
      if (seen.has(held)) continue;
      seen.add(held);
      const prev = visitedMeta.get(held);
      const meta =
        prev && prev.version === held.version
          ? prev
          : computeVisitedMeta(held, prev, prev?.ordinal ?? 0, prev?.personaId);
      if (meta !== prev) visitedMeta.set(held, meta);
      entries.push({ store, key, value: held, bytes: meta.bytes, ordinal: meta.ordinal, daemonKey, ...(meta.personaId ? { personaId: meta.personaId } : {}) });
    }
  };
  collect(visited, false);
  collect(visitedByDaemon, true);
  const pinned = new Set(pinnedPersonalAgentIds());
  const active = activePersonaId();
  for (const entry of entries) {
    entry.retain = entry.personaId && (entry.personaId === active || pinned.has(entry.personaId)) ? 1 : 0;
  }
  return entries;
}

function pruneVisited() {
  for (const eviction of selectVisitedEvictions(visitedEntries())) {
    const entry = eviction as VisitedEntry;
    entry.store.delete(entry.key);
    if (entry.daemonKey) dirtyVisitedDaemons.delete(entry.key);
    else dirtyVisitedFiles.delete(entry.key);
  }
}

/** A memory-budget snapshot of the parked transcript cache (tests and diagnostics). */
export function visitedTranscriptCacheStats() {
  const entries = visitedEntries();
  return {
    count: entries.length,
    bytes: entries.reduce((total, entry) => total + entry.bytes, 0),
    limit: VISITED_TRANSCRIPT_LIMIT,
    byteBudget: VISITED_TRANSCRIPT_BYTES_BUDGET,
    byFile: visited.size,
    byDaemon: visitedByDaemon.size,
  };
}

function cacheVisitedTranscript(file: string | undefined, daemonId: string | undefined, held: Transcript) {
  rememberConversationKey(file, daemonId, held);
  if (file) {
    visited.delete(file);
    trackVisitedTranscript(held, file, daemonId);
    visited.set(file, held);
    if (daemonId) visitedByDaemon.delete(daemonId);
  } else if (daemonId) {
    visitedByDaemon.delete(daemonId);
    trackVisitedTranscript(held, undefined, daemonId);
    visitedByDaemon.set(daemonId, held);
  } else {
    return;
  }
  pruneVisited();
}
/** The conversation shown from `visited`, until the agent's own history confirms or replaces it. */
let ahead: { transcript: Transcript; file?: string; daemonId?: string } | undefined;
/** The change under way showed its destination before the agent got there: a change that fails puts the agent's session back. */
let early = false;
/** The session-change generation a pending saved-file read belongs to: a change that reverts or is superseded voids it. */
let snapshotEpoch = 0;
/** Settles when the session change under way is over, however it ends. */
let arrival: Promise<void> | undefined;
/**
 * The change the app is running as its one session change (`switchInto`,
 * `changeSession`). A click that lands during one waits for it rather than
 * being thrown away, and the latch it holds (`busy`, the screen's "a change
 * is coming") is lifted by whoever holds it — see `waitForChange`.
 */
let changeUnderWay: Promise<void> | undefined;
/**
 * When the open agent last went away on its own. One that does is started
 * again under its session (`revive`); one that will not stay up is not
 * started for ever — past `REVIVE_LIMIT` in `REVIVE_WINDOW_MS` the screen says so.
 */
let lostAt: number[] = [];
const REVIVE_LIMIT = 3;
const REVIVE_WINDOW_MS = 60_000;
/** Settles once the agent being started again has its session open (or could not be started): commands wait on it. */
let reopening: Promise<void> | undefined;
/** Settles once that agent is as the reader left it, model and all: a message waits on it. */
let revival: Promise<void> | undefined;
/** Resolves when an in-place session reset (`/new` / `changeSession`) finishes settling. */
let resetting: Promise<void> | undefined;
const daemonResetListeners = new Set<(sessionId: string) => void>();

/** Subscribes secondary surfaces (such as split chat panes) to confirmed daemon session resets. */
export function onDaemonSessionReset(listener: (sessionId: string) => void): () => void {
  daemonResetListeners.add(listener);
  return () => daemonResetListeners.delete(listener);
}

const personaChoiceListeners = new Set<(session: DaemonSession) => void>();
export function onPersonaChoiceChange(listener: (session: DaemonSession) => void) {
  personaChoiceListeners.add(listener);
  return () => personaChoiceListeners.delete(listener);
}

/** Reactive mirror of `revival`, so Stop appears the moment an agent restart is in flight. */
const reviving = signal(false);
/**
 * One shared session daemon for the whole app: it owns every agent process —
 * the open session's included — so leaving a session only detaches the app's
 * view of it, never ends it. `clientDaemonId` ties each `PiClient` to the
 * daemon session it is attached to.
 */
let daemonClient: DaemonClient | undefined;
let desktopActions: AppActions | undefined;
let daemonStarting: Promise<DaemonClient | undefined> | undefined;
let daemonHydrated = false;
const clientDaemonId = new Map<PiClient, string>();
let flushFrame: number | undefined;
let shownVersion = -1;
let dropSweepTimer: ReturnType<typeof setTimeout> | undefined;
let dropSweepAt: number | undefined;
let toastId = 0;
const toastTimers = new Map<number, { timer: ReturnType<typeof setTimeout>; deadline: number }>();
/** What a hovered toast still had ahead of it when the pointer came to rest on it. */
const heldToasts = new Map<number, number>();
/** The reader asked the open run to stop. However it then ends is their doing: Pi settles a retry cancelled mid-wait as not aborted. */
let stopAsked = false;
let bashRequestId: string | undefined;
let pendingSendCount = 0;
let deferredSendTail: Promise<void> = Promise.resolve();
/**
 * What each waiting bubble went to the agent as, by row id: taking one message
 * out of the queue clears it whole (`clear_queue` is all Pi's RPC has, and it
 * answers with text alone), so the others go back in as they were first sent —
 * images, handoff and all.
 */
interface QueuedSend {
  /** The conversation its bubble stands in. */
  held: Transcript;
  wire: string;
  images: ImageContent[];
  mode: "steer" | "followUp";
  handoff?: { fromAgent: string; toAgent: string; context: string };
}
const queuedSends = new Map<string, QueuedSend>();

function dropQueuedSendsFor(held: Transcript) {
  for (const [id, sent] of queuedSends) if (sent.held === held) queuedSends.delete(id);
}

/** One visible bubble of a personal-agent burst, already staged but not yet the model's. */
interface BurstItem {
  held: Transcript;
  rowId: string;
  burstKey: string;
  text: string;
  images: ImageContent[];
  mode: "steer" | "followUp";
}

let burstSeq = 0;
let burstComposing = false;
/** The batch key every bubble of one waiting burst shares, so dispatch never has to rewrite their rows. */
const activeBurstKeys = new Map<string, string>();

/** The daemon session owns the buffer key: personas can never share or cross a batch. */
function burstSessionKey(): string {
  return openDaemonId() ?? state()?.sessionFile ?? state()?.sessionId ?? `persona:${activePersonaId() ?? "default"}`;
}

/** Whether the composer's typing state currently holds the open persona batch. */
function noteBurstTyping() {
  if (!isPersonaSession()) return;
  burstCoalescer.noteTyping(burstSessionKey(), burstComposing || draft().length > 0);
}

/** IME marked text is typing even while it has not become draft text yet. */
export function noteComposerComposition(composing: boolean) {
  burstComposing = composing;
  noteBurstTyping();
}

/** Puts every buffered bubble of the open persona session on the wire now. */
export function flushBufferedPersonaSends() {
  if (isPersonaSession()) burstCoalescer.flushSession(burstSessionKey());
  else burstCoalescer.flushAll();
}

function flushBurstBatch(session: string, items: BurstItem[]) {
  activeBurstKeys.delete(session);
  // A batch is flushed before leaving its session; if a stale timer outlived that
  // guard, it is never allowed to speak into another persona or a coding session.
  // The transcript itself is proof too: a persona not fully attached yet can see
  // its daemon/file key arrive during the hold without becoming another session.
  const sameConversation = items[0]?.held === transcript;
  if (!items.length || !isPersonaSession() || (!sameConversation && session !== burstSessionKey())) return;
  const text = joinBurstTexts(items.map((item) => item.text));
  const images = items.flatMap((item) => item.images);
  const mode = items.some((item) => item.mode === "followUp") ? "followUp" : "steer";
  const first = items[0];
  rememberBurstMemory(session, items);
  void dispatchPrompt(text, images, mode, false, [], {
    transcript: first.held,
    id: first.rowId,
    ids: items.map((item) => item.rowId),
    burstKey: first.burstKey,
  });
}

const burstCoalescer = new BurstCoalescer<BurstItem>({
  flush: (session, items) => {
    flushBurstBatch(session, items);
    noteBurstChange();
  },
});
/** Bumped whenever a batch is added, flushed, cancelled or cleared: the coalescer itself is not reactive. */
const burstTick = signal(0);
const noteBurstChange = () => burstTick.update((n) => n + 1);
/** Whether the open persona session has bubbles shown but still waiting for the burst window to put them on the wire. */
export const hasPendingPersonaBurst = () => {
  burstTick();
  return isPersonaSession() && burstCoalescer.has(burstSessionKey());
};

interface BurstMemory {
  key: string;
  file?: string;
  parts: { text: string; images: number; imageBlocks?: ImageContent[]; reply?: ReplyPart }[];
}

/** Warm in-memory knowledge of which joined wire message stood for which bubbles, by conversation. */
const burstMemories = new Map<string, BurstMemory[]>();
const BURST_MEMORY_SESSIONS_LIMIT = 24;

/** Burst restore keeps structure and counts, never a duplicate base64 payload; path-backed images keep only their paths. */
function burstMemoryImageBlocks(row: Extract<Row, { kind: "user" }>): ImageContent[] | undefined {
  const blocks = row.imageBlocks
    ?.map((img) => {
      if (!img.data) return img;
      if (!(img.cachePath || img.path)) return undefined;
      const { data: _data, ...stored } = img;
      return stored as ImageContent;
    })
    .filter((img): img is ImageContent => img !== undefined);
  return blocks?.length ? blocks : undefined;
}

function rememberBurstMemory(session: string, items: BurstItem[]) {
  const held = items[0]?.held;
  if (!held) return;
  const rows = held.rows();
  const parts = items
    .map((item) => rows.find((row) => row.kind === "user" && row.id === item.rowId))
    .filter((row): row is Extract<Row, { kind: "user" }> => row?.kind === "user")
    .map((row) => {
      const imageBlocks = burstMemoryImageBlocks(row);
      return { text: row.text, images: row.images, ...(imageBlocks?.length ? { imageBlocks } : {}), ...(row.reply ? { reply: row.reply } : {}) };
    });
  if (parts.length !== items.length || parts.length < 2) return;
  const file = state()?.sessionFile ?? currentDaemonSession()?.file;
  const memory: BurstMemory = { key: items[0].burstKey, ...(file ? { file } : {}), parts };
  for (const key of new Set([session, openDaemonId(), file].filter((key): key is string => Boolean(key)))) {
    const list = [...(burstMemories.get(key) ?? []), memory].slice(-12);
    burstMemories.delete(key);
    burstMemories.set(key, list);
    while (burstMemories.size > BURST_MEMORY_SESSIONS_LIMIT) {
      const oldest = burstMemories.keys().next().value;
      if (oldest === undefined) break;
      burstMemories.delete(oldest);
    }
  }
}

/** Test hook for the same bounded burst-memory write path used by persona sends. */
export function _rememberBurstMemoryForTest(session: string, items: BurstItem[]) {
  rememberBurstMemory(session, items);
}

/** Diagnostic bound used by long-session memory tests. */
export function burstMemoryStats(): { keys: number; entries: number; inlineImages: number } {
  let entries = 0;
  let inlineImages = 0;
  for (const memories of burstMemories.values()) {
    entries += memories.length;
    for (const memory of memories) {
      for (const part of memory.parts) {
        inlineImages += (part.imageBlocks ?? []).filter((img) => Boolean(img.data)).length;
      }
    }
  }
  return { keys: burstMemories.size, entries, inlineImages };
}

function restoreBurstMemories(target: Transcript, file: string | undefined, daemonId: string | undefined) {
  const found = new Map<string, BurstMemory>();
  for (const key of [file, daemonId].filter((key): key is string => Boolean(key))) {
    for (const memory of burstMemories.get(key) ?? []) {
      if (!memory.file || memory.file === file) found.set(memory.key, memory);
    }
  }
  if (found.size) target.restoreBursts([...found.values()]);
}

/** One queue edit at a time: each clears the queue and puts the rest back. */
let queueEditTail: Promise<void> = Promise.resolve();
let queueEditing = false;

/** Forgets the sends whose bubbles no longer wait: delivered, taken back, or left with their conversation. */
function pruneQueuedSends() {
  if (!queuedSends.size) return;
  const waitingByHeld = new Map<Transcript, Set<string>>();
  for (const sent of queuedSends.values()) {
    if (waitingByHeld.has(sent.held)) continue;
    const waiting = new Set<string>();
    for (const row of sent.held.rows()) if (row.kind === "user" && row.queued) waiting.add(row.id);
    waitingByHeld.set(sent.held, waiting);
  }
  for (const [id, sent] of queuedSends) if (!waitingByHeld.get(sent.held)?.has(id)) queuedSends.delete(id);
}
/** Holds a detached client's pipe open briefly when an in-flight `send()` is finishing attachment reads before writing its prompt. */
const clientSendHolds = new Map<PiClient, Set<Promise<void>>>();

function hasQueuedMessages(): boolean {
  const q = queue();
  return q.steering.length > 0 || q.followUp.length > 0 || (state()?.pendingMessageCount ?? 0) > 0;
}

function hasActiveOrQueuedWork(): boolean {
  return running() || bashRunning() || Boolean(state()?.isCompacting) || hasQueuedMessages() || pendingSendCount > 0;
}

/** Publishes the transcript to the screen: synchronized to display VSync, at most once a frame.
 * A window nobody is looking at schedules nothing — the transcript keeps every delta,
 * and returning to the foreground publishes it in one flush. */
function flushSoon() {
  if (flushFrame !== undefined) return;
  if (!appForeground()) return;
  flushFrame = requestAnimationFrame(flush);
}

/* The streaming rail answers to the window: leaving the foreground drops a frame
 * already scheduled (its flush would paint nothing anyone can see), and coming
 * back publishes what the transcript took in meanwhile in one synchronous flush —
 * no catch-up parade of invisible frames. */
let flushSuspended = false;
effect(() => {
  const foreground = appForeground();
  untracked(() => {
    if (foreground) {
      if (!flushSuspended) return;
      flushSuspended = false;
      if (transcript.version !== shownVersion) runSilentCatchup(() => {});
      else flush();
      return;
    }
    flushSuspended = true;
    if (flushFrame !== undefined) {
      cancelAnimationFrame(flushFrame);
      flushFrame = undefined;
    }
  });
});

/**
 * Wakes a flush for the soonest staged bubble the queue reconcile marked for
 * withdrawal: its echo either lands inside the grace or it never does.
 */
function armDropSweep() {
  const at = transcript.dropDeadline();
  if (at === dropSweepAt) return;
  if (dropSweepTimer !== undefined) clearTimeout(dropSweepTimer);
  dropSweepTimer = undefined;
  dropSweepAt = at;
  if (at === undefined) return;
  dropSweepTimer = setTimeout(() => {
    dropSweepTimer = undefined;
    dropSweepAt = undefined;
    if (transcript.sweepDrops()) flushSoon();
  }, Math.max(0, at - Date.now()) + 25);
}

function flush() {
  if (flushFrame !== undefined) cancelAnimationFrame(flushFrame);
  flushFrame = undefined;
  armDropSweep();
  if (transcript.version === shownVersion) return;
  shownVersion = transcript.version;
  batch(() => {
    conversation.set(keyOf(transcript));
    rows.set(transcript.snapshotRows());
  });
}

/**
 * Sets the open conversation aside for `visited` as a session change leaves
 * it, a new transcript taking its place. Its rows stay on screen until the
 * next flush: the chat dims them while the destination loads. Running sessions
 * are stashed too — the daemon keeps the process, and when the user switches
 * back the stashed rows (including any in-progress thinking) are shown at once
 * while the re-attached event stream catches up.
 */
function stashTranscript() {
  flushBufferedPersonaSends();
  const shownAhead = ahead?.transcript === transcript ? ahead : undefined;
  ahead = undefined;
  const file = shownAhead
    ? shownAhead.file
    : phase().name === "ready"
      ? (state()?.sessionFile ?? currentDaemonSession()?.file)
      : undefined;
  const did = shownAhead ? shownAhead.daemonId : phase().name === "ready" ? openDaemonId() : undefined;
  // Always give the next session a fresh transcript; keep the previous one for
  // immediate restore. bashRunning is not stashed — a shell task has no rows
  // of its own to preserve. An empty transcript is not worth caching.
  const previous = transcript;
  dropQueuedSendsFor(previous);
  const previousPersona = Boolean(did ? daemonSessionOfId(did)?.persona : file ? daemonSessionByFile(file)?.persona : isPersonaSession());
  if (personaOf.get(previous) === undefined) personaOf.set(previous, previousPersona);
  transcript = new Transcript(() => activeLanguage(), { persona: () => isPersonaSession() });
  shownVersion = -1;
  // On rapid multi-click (A -> B cold -> C cold) the previous transcript is already
  // empty while A's rows are still being held on screen; keep `visibleSurfaceDaemonId`
  // pointing at A so chrome & stop state never lose A's identity mid-race.
  const preserveVisible = !previous.rows().length && (leaving() || snapPending()) && rows().length > 0;
  if (!preserveVisible) visibleSurfaceDaemonId.set(previous.rows().length ? did : undefined);
  if (bashRunning() || !previous.rows().length) return;
  cacheVisitedTranscript(file, did, previous);
}

/**
 * Puts the open session's messages on screen. A conversation shown ahead from
 * `visited` or `landSnapshot` that the agent's history matches stays as it is
 * — the same rows, nothing for the list to do; one that moved on since is
 * replaced while keeping `===` row references on unchanged turns (`succeed`).
 *
 * When switching back to a still-working session (including external harnesses
 * where the daemon reports `working`/`blocked` even while `isStreaming` is not
 * set), the session history may omit in-progress rows that the stash already
 * holds. Keep the stash when history is a visual prefix — the re-attached event
 * stream will fill in what happens next without a visible gap.
 */
/** Live events received from a newly attached client before its authoritative `landHistory` commits. */
let pendingAttach: { client: PiClient; replay: AttachReplay; before?: Transcript } | undefined;

function clearPendingAttach() {
  pendingAttach = undefined;
}

function trackPendingAttachHistoryRequest(source: PiClient) {
  if (pendingAttach?.client === source) pendingAttach.replay.track(source.peekId());
}

function replayPendingAttachEvents(messages: readonly AgentMessage[] | undefined) {
  const attach = pendingAttach;
  clearPendingAttach();
  if (!attach || attach.client !== client) return;
  withHydration(() => {
    batch(() => {
      attach.replay.replay(messages, (event, preCut) => onEvent(event, attach.client, preCut ? attach.before : undefined));
      markTranscriptSeen(true);
      flush();
      reconcileTick.update((n) => n + 1);
    });
  });
}

function sameHistoryWatermark(a: HistoryWatermark | undefined, b: HistoryWatermark | undefined): boolean {
  return Boolean(
    a && b &&
      a.file === b.file &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      a.messageCount === b.messageCount &&
      a.editCount === b.editCount &&
      a.editsSize === b.editsSize &&
      a.editsMtimeMs === b.editsMtimeMs,
  );
}

/** Upward history paging of the transcript on screen. `error` is sticky until an explicit retry so passive scrolling never turns a transient disk failure into a request loop. */
export type EarlierHistoryState = "idle" | "loading" | "error";
const earlierHistoryStates = new WeakMap<Transcript, EarlierHistoryState>();
const earlierHistoryRevision = signal(0);

function noteEarlierHistoryChanged(target: Transcript) {
  if (target === transcript) earlierHistoryRevision.update((n) => n + 1);
}

function setEarlierHistoryState(target: Transcript, state: EarlierHistoryState) {
  const before = earlierHistoryStates.get(target) ?? "idle";
  if (before === state) return;
  if (state === "idle") earlierHistoryStates.delete(target);
  else earlierHistoryStates.set(target, state);
  noteEarlierHistoryChanged(target);
}

/** Reactive paging state of the active transcript; a different conversation never inherits its predecessor's loading/error face. */
export function earlierHistoryState(): EarlierHistoryState {
  conversation();
  earlierHistoryRevision();
  if (!transcript.earlierAvailable) return "idle";
  return earlierHistoryStates.get(transcript) ?? "idle";
}

/** Whether the transcript on screen is a tail window with older file history still unread. */
export function activeTranscriptHasEarlier(): boolean {
  conversation();
  earlierHistoryRevision();
  return transcript.earlierAvailable;
}

export function setHistoryWindow(target: Transcript, messages: AgentMessage[], truncated?: boolean) {
  target.earlierAvailable = truncated === true;
  noteEarlierHistoryChanged(target);
  if (truncated) {
    tailWindowMessageCounts.set(target, messages.length);
    anchorTailWindow(target, messages);
  }
}

function rememberSnapshotHead(target: Transcript, snap: SessionSnapshot) {
  if (snap.totalBytes !== undefined) rememberTailHead(target, snap.headOffsetBytes, { size: snap.totalBytes, mtimeMs: snap.mtimeMs });
}

let hydratingEarlier = false;

/**
 * Reads the next older batch into a tail-first transcript. Batches are bounded
 * by user-turn boundaries and prepended without rebuilding the tail window;
 * the list's content-position maintenance keeps the viewport on the same row.
 */
export async function hydrateEarlierRows(turnBatch = 20, options?: { manual?: boolean }): Promise<boolean> {
  if (hydratingEarlier || !transcript.earlierAvailable) return false;
  const target = transcript;
  if (!options?.manual && (earlierHistoryStates.get(target) ?? "idle") === "error") return false;
  const epoch = snapshotEpoch;
  const cursor = getLineageCursor(target);
  const represented = tailWindowMessageCounts.get(target);
  // A tail shown ahead owns the paging cursor; the previous daemon can still
  // be attached while the new transcript is already interactive.
  const file = ahead?.transcript === target ? ahead.file : state()?.sessionFile ?? currentDaemonSession()?.file;
  const canPageLineage = Boolean(
    cursor &&
      cursor.lineage.length > 0 &&
      (cursor.oldestSegmentIndex < cursor.lineage.length || cursor.currentFileExhausted || !file || represented === undefined),
  );
  if (!canPageLineage && (represented === undefined || !file || !daemonClient)) return false;
  hydratingEarlier = true;
  setEarlierHistoryState(target, "loading");
  let outcome: EarlierHistoryState = "idle";
  /** Publishes whatever was prepended; `grew` says whether rows were added. */
  const publish = (grew: boolean) => {
    noteEarlierHistoryChanged(target);
    shownVersion = -1;
    markTranscriptSeen(true);
    batch(() => {
      flush();
      reconcileTick.update((n) => n + 1);
    });
    return grew;
  };
  const pageLineageNow = async (persona: boolean): Promise<boolean> => {
    if (!cursor || !cursor.lineage.length) {
      target.earlierAvailable = false;
      return publish(false);
    }
    cursor.currentFileExhausted = true;
    const existingIds = new Set(target.rows().map((r) => r.id));
    const batchResult = await loadEarlierLineageBatch({
      cursor,
      turnBatch,
      persona,
      lang: () => activeLanguage(),
      reader: lineageFileReader(),
      existingIds,
    });
    if (target !== transcript || epoch !== snapshotEpoch) return false;
    if (batchResult.rows.length) {
      target.prependRows(batchResult.rows);
      target.earlierAvailable = batchResult.hasMore;
      return publish(true);
    }
    target.earlierAvailable = false;
    return publish(false);
  };
  /** Nothing older in the current file: cross into persisted lineage if present, else retire the button. */
  const exhausted = async (persona: boolean) => {
    if (cursor && cursor.lineage.length > 0 && cursor.oldestSegmentIndex > 0) {
      return pageLineageNow(persona);
    }
    target.earlierAvailable = false;
    return publish(false);
  };
  const windows = [512 * 1024, 1024 * 1024, 2 * 1024 * 1024, 4 * 1024 * 1024];
  try {
    const persona = personaOf.get(target) ?? isPersonaSession();
    if (canPageLineage) {
      return await pageLineageNow(persona);
    }
    if (!file || !daemonClient || represented === undefined) return false;
    const localEdits = persona ? await readSessionEdits(file) : [];
    // A transcript loaded from a file tail knows where its window begins. Read
    // the window ending exactly there: no overlap with what is on screen, no
    // 4MB ceiling (each batch moves the head back), and whole turns throughout.
    const headOffset = tailHeadOffset(target);
    if (headOffset !== undefined && headOffset > 0) {
      let snap: SessionSnapshot | undefined;
      let readEditsList = localEdits;
      for (const bytes of windows) {
        const read = await daemonClient.readFileTail(file, bytes, headOffset, undefined, { includeEdits: persona });
        if (Array.isArray(read.edits)) readEditsList = read.edits;
        if (tailHeadOffset(target, { size: read.totalBytes, mtimeMs: read.mtimeMs }) === undefined) break;
        snap = parseSessionTailSnapshot(read, { keepBackgroundTools: true, minTurns: turnBatch });
        if (snap && snap.messages.length) break;
        // The window reached the file's own first message line: nothing older is
        // left, so a bigger window would read the same bytes again.
        if (read.tailOffsetBytes <= tailReadHeadEnd(read)) break;
      }
      if (target !== transcript || epoch !== snapshotEpoch) return false;
      if (snap?.messages.length) {
        const pageMessages = persona ? applySessionEdits(snap.messages, readEditsList, true) : snap.messages;
        const moreInCurrentFile = snap.truncatedHead === true;
        if (!moreInCurrentFile && cursor) cursor.currentFileExhausted = true;
        const moreOverall = moreInCurrentFile || Boolean(cursor && cursor.lineage.length > 0 && cursor.oldestSegmentIndex > 0);
        target.prependHistory(pageMessages, moreOverall);
        tailWindowMessageCounts.set(target, represented + pageMessages.length);
        anchorTailWindow(target, pageMessages);
        rememberSnapshotHead(target, snap);
        return publish(true);
      }
    }
    // No known window start (a tail that came from the agent rather than a file
    // read). Scan a tail window large enough to cover the shown messages and
    // stop at their first message by identity, so messages sent since the load
    // are never prepended twice.
    let snap: SessionSnapshot | undefined;
    let wideMessages: AgentMessage[] = [];
    let cutoff = 0;
    const anchor = tailWindowAnchors.get(target);
    let end: number | undefined;
    let precedingAnchor = false;
    let revision: Pick<SessionSnapshot, "totalBytes" | "mtimeMs"> | undefined;
    let readEditsList = localEdits;
    for (;;) {
      for (const bytes of windows) {
        const read = await daemonClient.readFileTail(file, bytes, end, undefined, { includeEdits: persona });
        if (Array.isArray(read.edits)) readEditsList = read.edits;
        snap = parseSessionTailSnapshot(read, { keepBackgroundTools: true, minTurns: Infinity });
        if (snap || read.tailOffsetBytes <= tailReadHeadEnd(read)) break;
      }
      if (!snap || target !== transcript || epoch !== snapshotEpoch) return false;
      if (revision && (revision.totalBytes !== snap.totalBytes || revision.mtimeMs !== snap.mtimeMs)) return false;
      revision = snap;
      wideMessages = persona ? applySessionEdits(snap.messages, readEditsList, true) : snap.messages;
      if (precedingAnchor) {
        cutoff = wideMessages.length;
        break;
      }
      cutoff = olderCutoff(wideMessages, represented, anchor);
      if (cutoff < wideMessages.length && messageAnchorKey(wideMessages[cutoff]) === anchor) {
        if (cutoff > 0) break;
        // The anchor starts this window. The preceding window can be prepended whole.
        if (!snap.truncatedHead) return await exhausted(persona);
        precedingAnchor = true;
      }
      end = snap.headOffsetBytes;
      if (!end) return await exhausted(persona);
    }
    let start = 0;
    let turns = 0;
    for (let at = cutoff - 1; at >= 0; at--) {
      if (!isCanonicalTurnBoundary(wideMessages, at)) continue;
      turns++;
      if (turns >= turnBatch) {
        start = at;
        break;
      }
    }
    const batchMessages = wideMessages.slice(start, cutoff);
    if (!batchMessages.length) return await exhausted(persona);
    // Older history may still sit beyond this window: `truncatedHead` is the
    // whole file's answer, not whether this batch reached index 0.
    const moreInCurrentFile = start > 0 || snap.truncatedHead === true;
    if (!moreInCurrentFile && cursor) cursor.currentFileExhausted = true;
    const moreOverall = moreInCurrentFile || Boolean(cursor && cursor.lineage.length > 0 && cursor.oldestSegmentIndex > 0);
    target.prependHistory(batchMessages, moreOverall);
    tailWindowMessageCounts.set(target, represented + batchMessages.length);
    anchorTailWindow(target, batchMessages);
    if (start === 0) rememberSnapshotHead(target, snap);
    return publish(true);
  } catch {
    outcome = "error";
    return false;
  } finally {
    hydratingEarlier = false;
    setEarlierHistoryState(target, outcome);
  }
}

/** The error row's explicit retry: the one path allowed to re-enter after a failed read. */
export function retryEarlierRows(): Promise<boolean> {
  return hydrateEarlierRows(20, { manual: true });
}

/**
 * A warm switch that hit the history watermark has nothing to land: the rows
 * on screen are already the agent's history. It still has to finish the change
 * the way `landHistory` does — clearing `ahead` (or every live event after it
 * is dropped as a destination still attaching), reconciling the queue, and
 * settling the dim-out — so the conversation goes on receiving its stream.
 */
function confirmWarmHistory(watermark?: HistoryWatermark) {
  withHydration(() => {
    snapshotEpoch++;
    clearLeavingGrace();
    ahead = undefined;
    early = false;
    const file = state()?.sessionFile ?? currentDaemonSession()?.file;
    const did = openDaemonId();
    if (file) dirtyVisitedFiles.delete(file);
    if (did) dirtyVisitedDaemons.delete(did);
    if (watermark) transcriptWatermarks.set(transcript, watermark);
    const waiting = queue();
    if (waiting.steering.length || waiting.followUp.length) transcript.reconcileQueue(waiting.steering, waiting.followUp);
    shownVersion = -1;
    markTranscriptSeen();
    batch(() => {
      flush();
      reconcileTick.update((n) => n + 1);
      if (snapPending()) snapPending.set(false);
      if (leaving()) {
        leaving.set(false);
        arrived.update((n) => n + 1);
      }
      landed.update((n) => n + 1);
    });
  });
}

let lastLandedOverlapPreserved = false;

function landHistory(
  messages: AgentMessage[],
  tailWindowOrBaseline: boolean | Transcript = false,
  watermark?: HistoryWatermark,
  explicitBaseline?: Transcript,
  lineageTail?: LoadedLineageTail,
) {
  const tailWindow = tailWindowOrBaseline === true;
  const baseline = tailWindowOrBaseline instanceof Transcript ? tailWindowOrBaseline : explicitBaseline;
  withHydration(() => {
    snapshotEpoch++;
    clearLeavingGrace();
    const known = state();
    const heldSession = currentDaemonSession();
    const file = known?.sessionFile ?? heldSession?.file;
    const did = openDaemonId();
    const held = heldSession ?? (did ? daemonSessionOfId(did) : undefined) ?? (file ? daemonSessionByFile(file) : undefined);
    const working = Boolean(known?.isStreaming) || held?.status === "working" || held?.status === "blocked";
    const shown = ahead?.transcript === transcript;
    ahead = undefined;
    early = false;
    const targetPersona = held ? Boolean(held.persona) : isPersonaSession();
    const fresh = new Transcript(() => activeLanguage(), { persona: () => (held ? Boolean(held.persona) : targetPersona) });
    personaOf.set(fresh, targetPersona);
    adoptRememberedConversationKey(fresh, file, did);
    // A session the daemon kept working is still on its last turn: nothing in it has stopped.
    fresh.load(messages, working);
    setHistoryWindow(fresh, messages, tailWindow);
    if (watermark) transcriptWatermarks.set(fresh, watermark);
    restoreBurstMemories(fresh, file, did);
    // The conversation as it last stood on screen, when it is still held: shown ahead, or set aside under its file / daemon id.
    const stashed = shown ? transcript : (file ? visited.get(file) : undefined) ?? (did ? visitedByDaemon.get(did) : undefined);
    let before = baseline ?? stashed;
    if (before && personaOf.get(before) !== undefined && personaOf.get(before) !== targetPersona) {
      before = undefined;
    }
    if (!baseline && before && !shown) {
      if (file) visited.delete(file);
      if (did) visitedByDaemon.delete(did);
    }
    if (file) dirtyVisitedFiles.delete(file);
    if (did) dirtyVisitedDaemons.delete(did);
    const reusableLineage = !tailWindow && before ? extractReusableLineagePrefix(before, held?.lineage) : undefined;
    let overlap: { start: number; count: number; preserved: boolean };
    if (reusableLineage) {
      fresh.prependRows(reusableLineage.prefixRows);
      setLineageCursor(fresh, reusableLineage.cursor);
      fresh.earlierAvailable = lineageCursorHasMore(reusableLineage.cursor);
      noteEarlierHistoryChanged(fresh);
      if (before) fresh.adopt(before.rows());
      overlap = { start: reusableLineage.prefixRows.length, count: Math.max(0, fresh.rows().length - reusableLineage.prefixRows.length), preserved: true };
    } else {
      overlap = before ? preserveHydratedHistory(before, fresh) : { start: -1, count: 0, preserved: false };
      if (!overlap.preserved && lineageTail) {
        if (lineageTail.rows.length) {
          fresh.prependRows(lineageTail.rows);
          if (before) fresh.adopt(before.rows());
        }
        setLineageCursor(fresh, lineageTail.cursor);
        if (lineageTail.hasMore || tailWindow) {
          fresh.earlierAvailable = true;
          noteEarlierHistoryChanged(fresh);
        }
      } else if (held?.lineage?.length && !getLineageCursor(fresh)) {
        setLineageCursor(fresh, {
          lineage: held.lineage.map((seg) => ({ ...seg })),
          oldestSegmentIndex: held.lineage.length,
          segmentHeadOffset: 0,
          currentFileExhausted: !tailWindow,
          oldestVisibleAgentId: held.agentId,
          oldestVisibleAgentName: held.agentName,
        });
        fresh.earlierAvailable = true;
        noteEarlierHistoryChanged(fresh);
      }
    }
    lastLandedOverlapPreserved = overlap.preserved;
    if (
      messages.length === 0 &&
      fresh.rows().length === 0 &&
      transcript.rows().length === 0 &&
      rows().length === 0 &&
      shownVersion === transcript.version &&
      !leaving() &&
      !snapPending() &&
      !before &&
      !queue().steering.length &&
      !queue().followUp.length
    ) {
      return;
    }
    if (
      before && !before.hasUnconfirmedUser() && (!working || baseline) &&
      before.earlierAvailable === fresh.earlierAvailable &&
      (!before.earlierAvailable || Boolean(watermark) || Boolean(baseline)) &&
      (sameVisualRows(fresh.rows(), before.rows()) || shouldKeepWorkingBaseline(before, fresh, overlap, baseline !== undefined, working))
    ) {
      tailHeadOffset(before, watermark);
      if (tailWindow && !overlap.preserved) setHistoryWindow(before, messages, true);
      if (shown) {
        // The stash is already the visible transcript, so there is nothing to
        // replace or flush — but the switch still lands here. Finish the leaving
        // transition and publish the landing counters while preserving the
        // snap-pending grace window the outgoing surface is using.
        if (watermark) transcriptWatermarks.set(transcript, watermark);
        batch(() => {
          reconcileTick.update((n) => n + 1);
          if (leaving()) {
            leaving.set(false);
            arrived.update((n) => n + 1);
          }
          landed.update((n) => n + 1);
        });
        return;
      }
      transcript = before;
    } else {
      if (before) {
        succeed(before, fresh);
      }
      transcript = fresh;
    }
    if (watermark) transcriptWatermarks.set(transcript, watermark);
    // The queue is shown in the conversation alone: one that landed before its history stands in it all the same.
    const waiting = queue();
    if (waiting.steering.length || waiting.followUp.length) transcript.reconcileQueue(waiting.steering, waiting.followUp);
    shownVersion = -1;
    markTranscriptSeen(true);
    batch(() => {
      flush();
      reconcileTick.update((n) => n + 1);
      if (snapPending()) snapPending.set(false);
      if (leaving()) {
        leaving.set(false);
        arrived.update((n) => n + 1);
      }
      landed.update((n) => n + 1);
      if (!shown && !before) scrollToEnd.set(0);
    });
  });
}

/** Marks every row the transcript can put on screen as already seen: a landing never replays row entrances, pacers, or streaming veils. */
function markTranscriptSeen(reseed = false) {
  const ids = displayRowIds(transcript.rows());
  markRowsSeen(ids);
  markPersonaBirthRowsSeen(transcript.rows());
  markPacersSeeded(ids);
  if (reseed) reseedVeils(ids);
  else markVeilsSeeded(ids);
}

/**
 * A saved session's file is its conversation's last settled state, read
 * straight from disk while the agent is still attaching — the switch answers
 * the click with it, and the agent's own history confirms or replaces it as it
 * lands (`landHistory`). The daemon's registry still says whether a run is
 * going on there: the file may lag it, so its turn stays open.
 */
function landSnapshot(file: string | undefined, daemonId: string | undefined, snap: SessionSnapshot, lineageTail?: LoadedLineageTail) {
  withHydration(() => {
    snapshotEpoch++;
    clearLeavingGrace();
    const held = (file ? daemonSessionByFile(file) : undefined) ?? (daemonId ? daemonSessionOfId(daemonId) : undefined);
    const targetPersona = held ? Boolean(held.persona) : isPersonaCwdPath(snap.cwd);
    const fresh = new Transcript(() => activeLanguage(), { persona: () => targetPersona });
    personaOf.set(fresh, targetPersona);
    adoptRememberedConversationKey(fresh, file, daemonId);
    const working = held?.status === "working" || held?.status === "blocked";
    fresh.load(snap.messages, working);
    setHistoryWindow(fresh, snap.messages, snap.truncatedHead);
    rememberSnapshotHead(fresh, snap);
    if (lineageTail) {
      if (lineageTail.rows.length) fresh.prependRows(lineageTail.rows);
      setLineageCursor(fresh, lineageTail.cursor);
      if (lineageTail.hasMore || snap.truncatedHead) {
        fresh.earlierAvailable = true;
        noteEarlierHistoryChanged(fresh);
      }
    }
    restoreBurstMemories(fresh, file, daemonId);
    let prior = (file ? visited.get(file) : undefined) ?? (daemonId ? visitedByDaemon.get(daemonId) : undefined);
    if (prior && personaOf.get(prior) !== undefined && personaOf.get(prior) !== targetPersona) {
      prior = undefined;
    }
    if (prior) {
      if (file) visited.delete(file);
      if (daemonId) visitedByDaemon.delete(daemonId);
      succeed(prior, fresh);
    }
    if (file) dirtyVisitedFiles.delete(file);
    if (daemonId) dirtyVisitedDaemons.delete(daemonId);
    transcript = fresh;
    ahead = { transcript: fresh, file, daemonId };
    early = true;
    shownVersion = -1;
    markTranscriptSeen(true);
    batch(() => {
      if (working && !running()) runStartedAt.set(Date.now());
      running.set(working);
      bashRunning.set(false);
      activity.set(working ? daemonActivityOf(held, fresh.rows()) : { kind: "idle" });
      queue.set({ steering: [], followUp: [] });
      // `dialogs` is deliberately left alone: a dialog waiting on the destination
      // is the session's own, replayed by its attach, and this file read may land
      // after that replay (the two are in flight together). The prompts of the
      // session being left were let go of when the change started (`launch`).
      statuses.set({});
      widgets.set({});
      flush();
      reconcileTick.update((n) => n + 1);
      landed.update((n) => n + 1);
      if (!prior) scrollToEnd.set(0);
      // The destination is on screen: the grace wait or leaving dim is over.
      if (snapPending()) snapPending.set(false);
      if (leaving()) leaving.set(false);
      arrived.update((n) => n + 1);
    });
  });
}

/**
 * Re-reads the open session's settled file as a silent reconciliation after an
 * oversized remote backlog. `landHistory` keeps any newer in-progress rows the
 * replay already supplied when the file is still catching up, so this can only
 * settle the view onto the newest durable state — never re-run its stream.
 */
export async function reconcileOpenSessionSnapshot(): Promise<boolean> {
  const file = state()?.sessionFile ?? currentDaemonSession()?.file;
  const daemonId = openDaemonId();
  if (!file || heading()) return false;
  const epoch = snapshotEpoch;
  const snap = await readSwitchSnapshot(file, true, currentDaemonSession() ? Boolean(currentDaemonSession()?.persona) : undefined).catch(() => undefined);
  if (!snap?.messages.length) return false;
  if (snapshotEpoch !== epoch || heading() || openDaemonId() !== daemonId) return false;
  if ((state()?.sessionFile ?? currentDaemonSession()?.file) !== file) return false;
  const lineageTail = await prepareLineageForHistory(currentDaemonSession(), snap.messages, snap.truncatedHead === true, transcript);
  if (snapshotEpoch !== epoch || heading() || openDaemonId() !== daemonId) return false;
  // `landHistory` only preserves newer in-progress rows when it can compare against the
  // warm transcript. The rows on screen are not in `visited` merely by being open, so
  // pass them as the baseline for this one reconciliation without changing sessions.
  landHistory(snap.messages, snap.truncatedHead === true, undefined, transcript, lineageTail);
  if (!lastLandedOverlapPreserved && tailHeadOffset(transcript) === undefined) rememberSnapshotHead(transcript, snap);
  return true;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Harness/perf probe: one ordered event per boot/launch boundary. */
export const bootEvents: Array<{ name: string; at: number }> = [];
let bootProbeEnabled = false;
export function setBootProbeEnabled(enabled: boolean) {
  bootProbeEnabled = enabled;
  if (!enabled) bootEvents.length = 0;
}
export function markBoot(name: string) {
  if (!bootProbeEnabled) return;
  if (bootEvents.length >= 300) bootEvents.splice(0, bootEvents.length - 299);
  bootEvents.push({ name, at: performance.now() });
}

const STARTUP_RPC_TIMEOUT_MS = 20_000;

function withStartupTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(tf("Timed out waiting for {label}", "等待 {label} 响应超时", {"label": label})));
    }, STARTUP_RPC_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Sends a command to the running agent; rejects when there is none. */
function request<C extends CommandType>(
  type: C,
  ...args: {} extends Commands[C]["args"] ? [args?: Commands[C]["args"]] : [args: Commands[C]["args"]]
): Promise<Commands[C]["data"]> {
  // An agent on its way back answers once its session is open again, not before and not never.
  if (reopening) return reopening.then(() => request(type, ...args));
  if (!client) return Promise.reject(new PiError(type, tr("Agent is not running", "智能体未运行")));
  return client.request(type, ...args);
}

// ── Session Daemon Wiring ───────────────────────────────────────────────────

/** Daemon sessions the store itself ended — their pushes are expected, not news. */
const quietSessions = new Set<string>();
/** Fileless daemon sessions the user archived/dismissed (kept so an older un-restarted daemon cannot push them back). */
const dismissedDaemonIds = new Set<string>();
/** Untitled fileless daemon sessions that were opened from a failed/interrupted state (retired if left untouched). */
const recoveredZombieIds = new Set<string>();

/** What a daemon session is called on screen: localized when untitled, synced with its saved file when renamed. */
export function daemonSessionTitle(session: DaemonSession, fallback = tr("New session", "新会话"), knownSummary?: SessionSummary): string {
  const summary = knownSummary ?? (session.file ? findKnownSessionSummary(session.file) : undefined);
  // Defense in depth for a registry written before titles were cleaned: the
  // transport envelope is never the words a row is titled by.
  const registryTitle = session.title && session.title !== "New session" ? titleWords(session.title).replace(/\s+/g, " ").trim() : "";
  if (session.titleLocked && registryTitle) {
    return registryTitle;
  }
  if (summary?.name) return sessionTitle(summary, fallback);
  if (registryTitle) return registryTitle;
  if (summary) return sessionTitle(summary, fallback);
  return fallback;
}

/**
 * What a saved session file is called wherever it is listed. A file the daemon
 * holds is titled by the daemon registry first (a locked delegation title is
 * the task's real name); otherwise its indexed first message is the fallback.
 */
export function sessionDisplayTitle(session: SessionSummary, fallback = tr("New session", "新会话")): string {
  const held = daemonTopologyByFile(session.path);
  return held ? daemonSessionTitle(held, fallback, session) : sessionTitle(session, fallback);
}

function removeDaemonSessionLocal(sessionId: string) {
  forgetDaemonSessionNotification(sessionId);
  pendingDesktopNotificationTargets.delete(`persona:${sessionId}`);
  const list = untracked(daemonSessionList);
  const at = daemonSessionPosition(list, sessionId);
  const removed = at >= 0 ? list[at] : undefined;
  const topoList = untracked(daemonTopologyList);
  const topoAt = daemonTopologyPosition(topoList, sessionId);
  batch(() => {
    if (removed && isDaemonSessionBusy(removed)) {
      activeDaemonCount.update((n) => Math.max(0, n - 1));
    }
    deleteDaemonCells(sessionId);
    if (topoAt >= 0) setDaemonTopologyList(topoList.filter((s) => s.id !== sessionId));
    if (at >= 0) setDaemonSessionList(list.filter((s) => s.id !== sessionId));
  });
  visitedByDaemon.delete(sessionId);
  recoveredZombieIds.delete(sessionId);
  clearLocalStopping(sessionId);
  if (removed?.persona && openDaemonId() === sessionId && !heading()) {
    generation++;
    closeActive();
  }
}

function retireDaemonSession(sessionId: string) {
  dismissedDaemonIds.add(sessionId);
  quietSessions.add(sessionId);
  removeDaemonSessionLocal(sessionId);
  if (daemonClient) {
    void daemonClient.removeSession(sessionId).catch(() => daemonClient?.killSession(sessionId).catch(() => undefined));
  }
}

/**
 * A daemon that exited can never report a settle, a stop or a removal for what
 * it owned: the replacement's full registry is the only truth left. The busy
 * counter is reset at once (nothing a dead daemon ran is still running), and the
 * first full registry after the exit retires whatever the replacement no longer
 * lists — so a session it forgot can never leave a badge that never clears.
 */
export function reconcileDaemonRegistryAfterExit() {
  daemonExitedSinceHydration = true;
  if (untracked(activeDaemonCount) !== 0) activeDaemonCount.set(0);
}

/** Retires every tracked session a full registry does not list (a replacement daemon that came back without them). */
function retireDaemonSessionsMissing(present: ReadonlySet<string>) {
  const list = untracked(daemonSessionList);
  const topoList = untracked(daemonTopologyList);
  const gone = list.filter((session) => !present.has(session.id));
  if (gone.length === 0) {
    const busy = list.filter((session) => isDaemonSessionBusy(session)).length;
    if (untracked(activeDaemonCount) !== busy) activeDaemonCount.set(busy);
    return;
  }
  const goneIds = new Set(gone.map((session) => session.id));
  const kept = list.filter((session) => !goneIds.has(session.id));
  batch(() => {
    for (const session of gone) {
      forgetDaemonSessionNotification(session.id);
      pendingDesktopNotificationTargets.delete(`persona:${session.id}`);
      deleteDaemonCells(session.id);
      visitedByDaemon.delete(session.id);
      recoveredZombieIds.delete(session.id);
      clearLocalStopping(session.id);
    }
    const keptTopo = topoList.filter((session) => !goneIds.has(session.id));
    if (keptTopo.length !== topoList.length) setDaemonTopologyList(keptTopo);
    setDaemonSessionList(kept);
    activeDaemonCount.set(kept.filter((session) => isDaemonSessionBusy(session)).length);
  });
}

/**
 * The daemon's registry replaces its entry for `session.id`, in place. A push is also how a run off
 * screen reports: a settle, a stop or a question is said once, and its sidebar rows re-read their
 * workspace list (a file first appearing is how a fresh session gets a row at all).
 */
/** Registry pushes already in flight when the user opens a session must not repaint the badge they just cleared. */
const pendingDaemonReadClears = new Map<string, { lastActive?: number; unreadCount: number }>();

/** Structural equality for the small JSON-shaped values in a daemon registry record (`undefined` keys mean absent). */
function sameSemanticValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, at) => sameSemanticValue(item, right[at]));
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
  const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
  return aKeys.length === bKeys.length && aKeys.every((key) => sameSemanticValue(a[key], b[key]));
}

function sameDaemonStructure(a: DaemonSession, b: DaemonSession): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.titleLocked === b.titleLocked &&
    a.cwd === b.cwd &&
    a.file === b.file &&
    a.agentId === b.agentId &&
    a.agentName === b.agentName &&
    a.driver === b.driver &&
    a.parentId === b.parentId &&
    a.initiator === b.initiator &&
    a.upstreamInitiator === b.upstreamInitiator &&
    a.persona === b.persona &&
    a.personaId === b.personaId &&
    a.personaChoiceVersion === b.personaChoiceVersion &&
    a.avatar === b.avatar &&
    a.coat === b.coat &&
    a.description === b.description &&
    a.createdBy === b.createdBy &&
    a.triggerId === b.triggerId &&
    a.originGroupId === b.originGroupId &&
    a.runtimeMode === b.runtimeMode &&
    a.depth === b.depth &&
    a.createdAt === b.createdAt &&
    daemonVolatileEarnsRow(a) === daemonVolatileEarnsRow(b) &&
    daemonVolatileNeedsAttention(a) === daemonVolatileNeedsAttention(b) &&
    sameSemanticValue(a.choice, b.choice) &&
    sameSemanticValue(a.importedFrom, b.importedFrom) &&
    sameSemanticValue(a.worktree, b.worktree) &&
    sameSemanticValue(a.lineage, b.lineage) &&
    (a.resetSeq ?? 0) === (b.resetSeq ?? 0)
  );
}

const DAEMON_SESSION_REFRESH_TRAILING_MS = 1500;
const daemonSessionRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Background daemon metadata settles into one trailing workspace scan per cwd instead of one helper process per push. */
function scheduleDaemonSessionRefresh(cwd: string | undefined) {
  if (!cwd) return;
  const existing = daemonSessionRefreshTimers.get(cwd);
  if (existing) clearTimeout(existing);
  daemonSessionRefreshTimers.set(
    cwd,
    setTimeout(() => {
      daemonSessionRefreshTimers.delete(cwd);
      void refreshSessions(cwd);
    }, DAEMON_SESSION_REFRESH_TRAILING_MS),
  );
}

function syncDaemonPersona(session: DaemonSession) {
  const { personaId = "default", agentId, choice, personaChoiceVersion } = session;
  if (typeof personaChoiceVersion !== "string" || !personaChoiceVersion) {
    if (!storedPersonaChoice(personaId)) {
      rememberPersonaChoice(personaId, { agentId, ...choice, ...(choice ? { agents: { [agentId]: choice } } : {}) });
    }
    return;
  }
  if (!syncPersonaChoice(personaId, agentId, personaChoiceVersion, choice)) return;
  for (const listener of personaChoiceListeners) listener(session);
  if (primaryPersonaId !== personaId) return;
  if (client && clientDaemonId.get(client) === session.id) {
    void refreshState().catch(() => undefined);
  } else if (heading()?.daemonId !== session.id) {
    pendingHandoff.set(undefined);
    void start(session.cwd, session.file, agentId, undefined, session.id);
  }
}

export function upsertDaemonSessions(incoming: readonly DaemonSession[], options?: { hydrate?: boolean }) {
  const fromHydration = options?.hydrate === true;
  ingestDaemonSessionsForNotifications(incoming.filter((session) => !dismissedDaemonIds.has(session.id)), { hydrate: fromHydration });
  if (!incoming.length) {
    // An empty full registry is the whole truth: a replacement daemon holding no
    // sessions retires every row the one before it left behind.
    if (fromHydration && daemonExitedSinceHydration) {
      daemonExitedSinceHydration = false;
      retireDaemonSessionsMissing(new Set());
    }
    return;
  }
  const list = untracked(daemonSessionList);
  const topoList = untracked(daemonTopologyList);
  let next: DaemonSession[] | undefined;
  let dirtyList = false;
  let nextTopo: DaemonSession[] | undefined;
  let dirtyTopo = false;
  let newPersona = false;
  let activeCountDelta = 0;

  const stoppingIds = untracked(localStoppingIds);
  let stoppingSet: Set<string> | undefined;
  let stoppingChanged = false;

  const accepted: Array<{ session: DaemonSession; prev: DaemonSession | undefined }> = [];
  const cellUpdates: Array<{ session: DaemonSession; volatile: DaemonVolatileState }> = [];

  for (let i = 0; i < incoming.length; i++) {
    let session = incoming[i];
    const pendingReadClear = pendingDaemonReadClears.get(session.id);
    if (pendingReadClear) {
      const unreadNow = session.unread || (session.unreadCount ?? 0) > 0;
      const newerActivity = typeof session.lastActive === "number" && typeof pendingReadClear.lastActive === "number" && session.lastActive > pendingReadClear.lastActive;
      if (unreadNow && newerActivity) {
        // A reply that arrived after the user had already left is new work, not the
        // stale pre-clear registry push racing behind `mark_read`.
        pendingDaemonReadClears.delete(session.id);
      } else if (unreadNow) {
        session = { ...session, unread: false, unreadCount: 0 };
      } else {
        pendingDaemonReadClears.delete(session.id);
      }
    }
    if (dismissedDaemonIds.has(session.id)) continue;

    if (session.stopping) {
      if (!stoppingSet) stoppingSet = new Set(stoppingIds);
      if (!stoppingSet.has(session.id)) {
        stoppingSet.add(session.id);
        stoppingChanged = true;
      }
    } else if (stoppingIds.length > 0 || (stoppingSet !== undefined && stoppingSet.size > 0)) {
      if (!stoppingSet) stoppingSet = new Set(stoppingIds);
      if (stoppingSet.delete(session.id)) stoppingChanged = true;
    }

    if (session.file || (session.title && session.title !== "New session")) recoveredZombieIds.delete(session.id);

    const activeList = next ?? list;
    const at = daemonSessionPosition(activeList, session.id);
    const prev = at >= 0 ? activeList[at] : undefined;
    const structureSame = prev !== undefined && sameDaemonStructure(prev, session);
    const volatileSame = prev !== undefined && sameDaemonVolatile(prev, session);
    const unchanged = structureSame && volatileSame;
    if (unchanged && prev) session = prev;

    if (!prev && session.persona && daemonHydrated) {
      newPersona = true;
      if (!fromHydration && session.createdBy) reservePersonaBirth(session);
    }
    if (!unchanged) {
      const wasBusy = prev !== undefined && isDaemonSessionBusy(prev);
      const isBusy = isDaemonSessionBusy(session);
      if (wasBusy !== isBusy) activeCountDelta += isBusy ? 1 : -1;

      if (!next) next = list.slice();
      if (at < 0) {
        daemonSessionPositions.set(session.id, next.length);
        next.push(session);
      } else {
        next[at] = session;
      }
      dirtyList = true;
      cellUpdates.push({ session, volatile: extractDaemonVolatile(session) });

      if (!structureSame) {
        const activeTopo = nextTopo ?? topoList;
        const topoAt = daemonTopologyPosition(activeTopo, session.id);
        if (!nextTopo) nextTopo = topoList.slice();
        if (topoAt < 0) {
          daemonTopologyPositions.set(session.id, nextTopo.length);
          nextTopo.push(session);
        } else {
          nextTopo[topoAt] = session;
        }
        dirtyTopo = true;
      }
    }
    accepted.push({ session, prev });
  }

  if (stoppingChanged || dirtyList || dirtyTopo || activeCountDelta !== 0 || cellUpdates.length > 0) {
    batch(() => {
      if (stoppingChanged && stoppingSet) {
        localStoppingIds.set([...stoppingSet]);
      }
      if (activeCountDelta !== 0) {
        activeDaemonCount.update((n) => Math.max(0, n + activeCountDelta));
      }
      for (let i = 0; i < cellUpdates.length; i++) {
        setDaemonVolatileAndLive(cellUpdates[i].session, cellUpdates[i].volatile);
      }
      if (dirtyTopo && nextTopo) {
        daemonTopologyList.set(nextTopo);
      }
      if (dirtyList && next) {
        daemonSessionList.set(next);
      }
    });
  }

  // The first full registry after a daemon exit decides what that daemon left
  // behind: whatever it does not list came back as nothing, so it is retired here
  // rather than kept forever by a `session_removed` that can never arrive.
  if (fromHydration && daemonExitedSinceHydration) {
    daemonExitedSinceHydration = false;
    retireDaemonSessionsMissing(new Set(incoming.map((session) => session.id)));
  }
  if (!accepted.length) return;
  if (newPersona) syncRailPersonas(fromHydration ? "restore" : "live");
  const openClientId = client !== undefined ? clientDaemonId.get(client) : undefined;
  const chatDir = chatFolder();
  const activeProj = activeProjectPath();
  const recentWs = recentWorkspaces();
  const recentWsSet = recentWs.length > 4 ? new Set(recentWs) : undefined;

  for (let i = 0; i < accepted.length; i++) {
    const { session, prev } = accepted[i];
    if (session.persona && session.agentId) syncDaemonPersona(session);
    const wasReset = prev !== undefined && (session.resetSeq ?? 0) > (prev.resetSeq ?? 0);
    if (wasReset) {
      if (prev.file) {
        visited.delete(prev.file);
        dirtyVisitedFiles.delete(prev.file);
      }
      visitedByDaemon.delete(session.id);
      dirtyVisitedDaemons.delete(session.id);
    }
    if (session.file && visitedByDaemon.has(session.id)) {
      const stashed = visitedByDaemon.get(session.id)!;
      visitedByDaemon.delete(session.id);
      if (dirtyVisitedDaemons.delete(session.id)) dirtyVisitedFiles.add(session.file);
      if (!visited.has(session.file)) cacheVisitedTranscript(session.file, undefined, stashed);
    }
    // The open session's rows refresh through its own stream (a settle re-lists, as before); every
    // other session re-reads its workspace list only when its file first materializes or a live run settles.
    const open = openClientId !== undefined && session.id === openClientId;
    if (wasReset) {
      if (open && !resetting) {
        batch(() => {
          pendingHandoff.set(undefined);
          if (session.persona) clearPipReply();
          const known = state();
          if (known) state.set({ ...known, sessionFile: undefined, messageCount: 0 });
        });
        if (!untracked(running)) landHistory([]);
      }
      for (const listener of [...daemonResetListeners]) {
        try {
          listener(session.id);
        } catch {}
      }
    }
    if (open && session.stopRequested === true && session.status === "idle" && session.stopping !== true) {
      batch(() => {
        running.set(false);
        bashRunning.set(false);
        activity.set({ kind: "idle" });
        const known = state();
        if (known) state.set({ ...known, isStreaming: false, isCompacting: false });
      });
    }
    // Mark a background session whose status moved on or became unread as dirty rather than
    // deleting its warm `visited` baseline, so return reconciles onto the same `conversationKey`.
    if (!open && prev && (session.status !== prev.status || session.unread)) {
      if (session.file) dirtyVisitedFiles.add(session.file);
      dirtyVisitedDaemons.add(session.id);
    }
    const wasLiveForRefresh = prev?.status === "working" || prev?.status === "blocked";
    const isLiveForRefresh = session.status === "working" || session.status === "blocked";
    const fileAppeared = Boolean(session.file) && session.file !== prev?.file;
    const settledForRefresh = wasLiveForRefresh === true && !isLiveForRefresh;
    // A run in a folder the person does not keep — a child's `/tmp` scratch, a
    // folder no longer listed — has no session list to refresh; scanning it is
    // how dead session folders used to re-enter the sidebar.
    if (!open && (fileAppeared || settledForRefresh)) {
      const refreshCwd = projectCwdOf(session.cwd, session);
      const refreshListed =
        refreshCwd === chatDir ||
        refreshCwd === activeProj ||
        (recentWsSet ? recentWsSet.has(refreshCwd) : recentWs.includes(refreshCwd));
      if (refreshListed) {
        scheduleDaemonSessionRefresh(refreshCwd);
      }
    }
    // The open session speaks through its own stream — but only while a client is attached to it:
    // one let go of (in the gap before the next attach) reports off screen like any other.
    const inlineFront = inlineDaemonWatchers.get(session.id)?.() === true;
    if (!prev || open || inlineFront) continue;
    const wasLive = prev.status === "working" || prev.status === "blocked";
    if (quietSessions.delete(session.id)) continue;
    const title = daemonSessionTitle(session);
    // A phone already has exactly one attention surface for these events (its
    // approval/failure pill, with unread marks for ordinary replies). The desktop
    // keeps its long-standing toast; on mobile the same event must not interrupt twice.
    if (!isMobile()) {
      if (session.status === "idle" && wasLive && session.unread) {
        toast("success", tf("{title} finished in the background.", "{title} 已在后台完成。", {"title": title}));
      } else if (session.status === "failed" && wasLive) {
        toast("warning", tf("{title} stopped in the background.", "{title} 已在后台停止。", {"title": title}));
      } else if (session.status === "blocked" && prev.status !== "blocked") {
        toast("info", tf("{title} is waiting for you.", "{title} 正在等待你的确认。", {"title": title}));
      }
    }
  }
  schedulePendingDesktopNotificationFlush();
}

export function upsertDaemonSession(session: DaemonSession) {
  upsertDaemonSessions([session]);
}

/** Inline surfaces (such as a document's floating AI assistant) watching a daemon session live. */
const inlineDaemonWatchers = new Map<string, () => boolean>();
const inlineDaemonWatcherVersion = signal(0);
const daemonVisibilitySent = new WeakMap<DaemonClient, Map<string, boolean>>();
const teardownListeners = new Set<() => void>();

/** Clears a daemon session's unread notice in the local registry snapshot before the daemon's own push lands. */
function clearDaemonUnreadLocal(sessionId: string) {
  const list = untracked(daemonSessionList);
  const at = daemonSessionPosition(list, sessionId);
  if (at < 0) return;
  const held = list[at];
  if (!held.unread && (held.unreadCount ?? 0) <= 0) return;
  pendingDaemonReadClears.set(sessionId, { lastActive: held.lastActive, unreadCount: held.unreadCount ?? (held.unread ? 1 : 0) });
  const cleared: DaemonSession = { ...held, unread: false, unreadCount: 0 };
  const next = list.slice();
  next[at] = cleared;
  const structureChanged = !sameDaemonStructure(held, cleared);
  batch(() => {
    setDaemonVolatileAndLive(cleared);
    if (structureChanged) {
      const topoList = untracked(daemonTopologyList);
      const topoAt = daemonTopologyPosition(topoList, sessionId);
      if (topoAt >= 0) {
        const nextTopo = topoList.slice();
        nextTopo[topoAt] = cleared;
        daemonTopologyList.set(nextTopo);
      }
    }
    daemonSessionList.set(next);
  });
}

/**
 * Visibility is narrower than attachment: a chat can stay attached behind a
 * document/settings surface, and a split pane can make a non-primary session
 * visible. The daemon counts background replies only when no attached client
 * is actively looking at that session.
 */
effect(() => {
  inlineDaemonWatcherVersion();
  const inFlight = heading();
  const attachedPrimaryId = openDaemonId();
  const inFlightId = inFlight?.daemonId ?? (inFlight?.file ? daemonSessionByFile(inFlight.file)?.id : undefined);
  const primaryId = view().name === "chat" ? (inFlight ? inFlightId : attachedPrimaryId) : undefined;
  const inlineVisible = new Set<string>();
  for (const [id, isFront] of inlineDaemonWatchers) {
    if (isFront() === true) inlineVisible.add(id);
  }
  const client = daemonClient;
  if (!client) return;
  let sent = daemonVisibilitySent.get(client);
  if (!sent) {
    sent = new Map();
    daemonVisibilitySent.set(client, sent);
  }
  const ids = new Set<string>([...sent.keys(), ...inlineDaemonWatchers.keys(), ...inlineVisible]);
  if (attachedPrimaryId) ids.add(attachedPrimaryId);
  if (inFlightId) ids.add(inFlightId);
  if (primaryId) ids.add(primaryId);
  for (const id of ids) {
    const viewing = id === primaryId || inlineVisible.has(id);
    if (sent.get(id) === viewing) continue;
    sent.set(id, viewing);
    client.setSessionViewing(id, viewing);
    if (viewing) clearDaemonUnreadLocal(id);
  }
});

export function registerInlineDaemon(id: string, isFront: () => boolean) {
  inlineDaemonWatchers.set(id, isFront);
  inlineDaemonWatcherVersion.update((version) => version + 1);
}

export function unregisterInlineDaemon(id: string) {
  inlineDaemonWatchers.delete(id);
  inlineDaemonWatcherVersion.update((version) => version + 1);
}

/** The split pane's current target in the shape the app shell needs for notification visibility. */
export interface SplitVisibilitySnapshot {
  chatDaemonId?: string;
  chatPersonaId?: string;
  groupId?: string;
}

type SplitVisibilityReader = () => SplitVisibilitySnapshot | undefined;
let splitVisibilityReader: SplitVisibilityReader | undefined;

/** `store/split.ts` registers its reader here; importing that module directly would complete a store cycle. */
export function registerSplitVisibilityReader(reader: SplitVisibilityReader): () => void {
  splitVisibilityReader = reader;
  return () => {
    if (splitVisibilityReader === reader) splitVisibilityReader = undefined;
  };
}

function splitVisibility(): SplitVisibilitySnapshot | undefined {
  try {
    return splitVisibilityReader?.();
  } catch {
    return undefined;
  }
}

/** True when the persona conversation is visible in the primary pane, either split pane chat, or a frontmost inline watcher. */
export function isPersonaSessionVisible(session: DaemonSession): boolean {
  if (isStageView()) return false;
  if (view().name === "chat") {
    const inFlight = heading();
    const inFlightId = inFlight?.daemonId ?? (inFlight?.file ? daemonSessionByFile(inFlight.file)?.id : undefined);
    const primaryId = inFlight ? inFlightId : openDaemonId();
    if (primaryId === session.id) return true;
  }
  const split = splitVisibility();
  if (split?.chatDaemonId === session.id) return true;
  if (session.persona === true && split?.chatPersonaId && split.chatPersonaId === (session.personaId ?? "default")) return true;
  return inlineDaemonWatchers.get(session.id)?.() === true;
}

/** True when the group timeline is visible in the primary pane or in a split pane. */
export function isGroupVisible(groupId: string): boolean {
  if (isStageView()) return false;
  const shown = view();
  if (shown.name === "group" && shown.groupId === groupId) return true;
  return splitVisibility()?.groupId === groupId;
}

// Once a notification's conversation is the thing in front — including when the
// person returns from Settings or brings an already-open chat back to the
// foreground — its system banner has done its job and leaves quietly.
let visiblePrimaryDesktopNotificationKey: string | undefined;
effect(() => {
  const foreground = appForeground();
  const shown = view();
  const inFlight = heading();
  let key: string | undefined;
  if (foreground && shown.name === "group") {
    key = `group:${shown.groupId}`;
  } else if (foreground && shown.name === "chat" && !inFlight) {
    const id = openDaemonId();
    const session = id ? untracked(() => daemonSessionOfId(id)) : undefined;
    if (id && session?.persona === true) key = `persona:${id}`;
  }
  if (key && key !== visiblePrimaryDesktopNotificationKey) closeDesktopNotification(key);
  visiblePrimaryDesktopNotificationKey = key;
});

const pendingDesktopNotificationTargets = new Map<string, DesktopNotificationTarget>();
const PENDING_DESKTOP_NOTIFICATION_TARGETS = 8;
let pendingDesktopNotificationFlush: Promise<void> | undefined;

function holdDesktopNotificationTarget(target: DesktopNotificationTarget) {
  const key = target.kind === "persona" ? `persona:${target.sessionId}` : `group:${target.groupId}`;
  if (pendingDesktopNotificationTargets.has(key)) return;
  if (pendingDesktopNotificationTargets.size >= PENDING_DESKTOP_NOTIFICATION_TARGETS) {
    const oldest = pendingDesktopNotificationTargets.keys().next().value;
    if (oldest) pendingDesktopNotificationTargets.delete(oldest);
  }
  pendingDesktopNotificationTargets.set(key, target);
}

function openDesktopNotificationTarget(target: DesktopNotificationTarget): boolean {
  if (target.kind === "persona") {
    const session = daemonSessionOfId(target.sessionId);
    if (!session) {
      holdDesktopNotificationTarget(target);
      return false;
    }
    if (session.persona !== true) return true;
    openDaemonSession(target.sessionId);
    return true;
  }
  if (!groupById(target.groupId)) {
    holdDesktopNotificationTarget(target);
    return false;
  }
  openGroupChat(target.groupId);
  return true;
}

function flushPendingDesktopNotificationTargets() {
  for (const [key, target] of [...pendingDesktopNotificationTargets]) {
    const ready = target.kind === "persona" ? daemonSessionOfId(target.sessionId)?.persona === true : groupById(target.groupId) !== undefined;
    if (!ready) continue;
    pendingDesktopNotificationTargets.delete(key);
    openDesktopNotificationTarget(target);
    closeDesktopNotification(key);
  }
}

function schedulePendingDesktopNotificationFlush() {
  if (pendingDesktopNotificationTargets.size === 0 || pendingDesktopNotificationFlush) return;
  pendingDesktopNotificationFlush = Promise.resolve().then(() => {
    pendingDesktopNotificationFlush = undefined;
    flushPendingDesktopNotificationTargets();
  });
}

export function onStoreTeardown(listener: () => void): () => void {
  teardownListeners.add(listener);
  return () => teardownListeners.delete(listener);
}

export function setInlineDaemonRuntimeMode(id: string, mode: RuntimeMode) {
  daemonClient?.setRuntimeMode(id, mode);
}

/**
 * Attaches an independent daemon session using the active agent, workspace,
 * and runtime configuration (for inline surfaces like the document floating AI).
 * Also returns the user's preferred model/thinking choice for that agent.
 */
export async function attachInlineSession(options: {
  id?: string;
  file?: string;
  cwd?: string;
  agentId?: string;
  title?: string;
  runtimeMode?: RuntimeMode;
  viewing?: boolean;
  continueFrom?: { sessionId?: string; file?: string; agentId?: string; agentName?: string };
  lineage?: SessionLineageSegment[];
}): Promise<{
  transport: Transport;
  session: DaemonSession;
  daemon: DaemonClient;
  liveReplayOverflowed?: boolean;
  agentId: string;
  agentName: string;
  preferredModel?: { provider: string; id: string };
  preferredThinking?: ThinkingLevel;
}> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not running", "会话守护进程未运行"));
  const agentId = options.agentId ?? currentAgentId();
  const spec = agents().find((a) => a.id === agentId);
  const effectiveId = spec ? spec.id : "pi";
  const driver = spec?.driver ?? (effectiveId === "pi" ? "pi" : "acp");
  const customCfg = storedCustomAgents().find((c) => c.id === effectiveId);
  const override = storedAgentOverrides()[effectiveId];
  const cwd = options.cwd || activeProjectPath() || workspace();
  const { transport, session, liveReplayOverflowed } = await daemon.attach({
    id: options.id,
    file: options.file,
    title: options.title,
    cwd,
    agentId: effectiveId,
    agentName: spec?.name ?? effectiveId,
    driver,
    runtimeMode: options.runtimeMode ?? currentRuntimeMode(),
    binaryPath: override?.binaryPath,
    extraArgs: override?.extraArgs,
    customAgent: customCfg,
    viewing: options.viewing,
    ...(options.continueFrom ? { continueFrom: options.continueFrom } : {}),
    ...(options.lineage?.length ? { lineage: options.lineage } : {}),
  });
  const choice = storedSessionChoice(effectiveId);
  return {
    transport,
    session,
    liveReplayOverflowed,
    daemon,
    agentId: effectiveId,
    agentName: spec?.name ?? effectiveId,
    preferredModel: choice?.model,
    preferredThinking: choice?.thinkingLevel,
  };
}

/** Ends a daemon session the store asked to end, so its last push does not read as a death. */
function quietKill(sessionId: string) {
  quietSessions.add(sessionId);
  void daemonClient?.killSession(sessionId).catch(() => undefined);
}

let pendingCompactHydrateClient: DaemonClient | undefined;
let compactHydrateTimer: ReturnType<typeof setTimeout> | undefined;

function clearCompactHydration() {
  pendingCompactHydrateClient = undefined;
  if (compactHydrateTimer !== undefined) {
    clearTimeout(compactHydrateTimer);
    compactHydrateTimer = undefined;
  }
}

function triggerCompactHydration(target?: DaemonClient) {
  const active = target ?? pendingCompactHydrateClient;
  if (!active || active !== daemonClient) return;
  clearCompactHydration();
  setTimeout(() => {
    if (daemonClient === active) void active.hydrateCompactHello?.();
  }, 0);
}

function scheduleCompactHydration(started: DaemonClient) {
  clearCompactHydration();
  pendingCompactHydrateClient = started;
  if (untracked(phase).name === "ready") {
    triggerCompactHydration(started);
    return;
  }
  compactHydrateTimer = setTimeout(() => {
    triggerCompactHydration(started);
  }, 1500);
}

effect(() => {
  if (phase().name === "ready" && pendingCompactHydrateClient) {
    untracked(() => triggerCompactHydration());
  }
});

/**
 * The one connection to the session daemon, made on first attach. A lost link
 * clears `daemonClient` so the next connect makes a new one; the sessions
 * themselves were never the app's, so nothing is recovered for them.
 */
async function ensureDaemon(): Promise<DaemonClient | undefined> {
  if (daemonClient) return daemonClient;
  const owningBackend = backend();
  const connect = owningBackend.connectDaemon;
  if (!connect) return undefined;
  if (!daemonStarting) {
    let starting!: Promise<DaemonClient | undefined>;
    let settled = false;
    starting = (async () => {
      try {
        daemonHydrated = false;
        resetDaemonNotificationBaselines();
        const current = () => backend() === owningBackend;
        const started = await connect({
          onSession: (session) => {
            if (current()) upsertDaemonSession(session);
          },
          onSessions: (sessions, options) => {
            if (current()) upsertDaemonSessions(sessions, options);
          },
          deferCompactHydrate: true,
          onSessionRemoved: (sessionId, deletedPersonaId) => {
            if (!current()) return;
            if (deletedPersonaId) cleanupDeletedPersona(sessionId, deletedPersonaId, daemonSessionOfId(sessionId)?.file);
            removeDaemonSessionLocal(sessionId);
          },
          onCatalog: (agentId, catalog) => {
            if (!current()) return;
            if (catalog.models?.length) cacheAgentModels(agentId, catalog.models);
            if (catalog.thinkingLevels?.length) cacheAgentThinkingLevels(agentId, catalog.thinkingLevels);
            if (Array.isArray(catalog.modelConfigs)) cacheAgentModelConfigs(agentId, catalog.modelConfigs);
            if (agentId === currentAgentId() && phase().name === "starting") {
              batch(() => {
                if (catalog.models?.length && models().length === 0) models.set(catalog.models);
                if (catalog.thinkingLevels?.length && levels().length <= 1) levels.set(catalog.thinkingLevels);
                if (catalog.commands?.length && commands().length === 0) commands.set(catalog.commands);
              });
            }
          },
          onTriggers: (triggers) => {
            if (current()) receiveTriggers(triggers);
          },
          onGroupUpdate: (group) => {
            if (current()) upsertGroup(group);
          },
          onGroupMessage: (groupId, message, group) => {
            if (!current()) return;
            ingestGroupMessageForNotification(groupId, message, group);
            appendGroupMessage(groupId, message);
            if (group) updateGroupActivity(group);
            // Foreground only: a group that arrived while the window is unfocused stays unread.
            if (isGroupVisible(groupId) && appForeground()) void started.markGroupRead(groupId).catch(() => {});
          },
          onGroupDeleted: (groupId) => {
            if (current()) handleGroupRemoved(groupId);
          },
          onGroupActivity: (group) => {
            if (current()) updateGroupActivity(group);
          },
          onChannelStatus: (channelType, status) => {
            if (current()) receiveChannelStatus(channelType, status);
          },
          onChannelsSnapshot: (channels) => {
            if (current()) receiveAllChannelStatuses(channels);
          },
          onWechatStatus: (status) => {
            if (current()) receiveWechatStatus(status);
          },
          onMemoryChanged: (event) => {
            if (current()) receiveMemoryChanged(event);
          },
          onAgentUpdateProgress: (event) => {
            if (current()) receiveAgentUpdateProgress(event);
          },
          onExit: () => {
            if (!current()) return;
            if (daemonClient === started) {
              daemonClient = undefined;
              clearCompactHydration();
              reconcileDaemonRegistryAfterExit();
            }
            pendingDaemonReadClears.clear();
            inlineDaemonWatcherVersion.update((version) => version + 1);
            // A dead daemon cannot report the end of a stop it was enforcing; its
            // replacement republishes live stopping state if any truly remains.
            localStoppingIds.set([]);
          },
        });
        if (backend() !== owningBackend) {
          started.close();
          return undefined;
        }
        daemonClient = started;
        if (desktopActions) started.enableAppActions(desktopActions);
        daemonHydrated = true;
        const initialRail = syncRailPersonas("connect");
        scheduleCompactHydration(started);
        inlineDaemonWatcherVersion.update((version) => version + 1);
        pushDaemonConfig();
        pushWorkspaces();
        void refreshWorkspaceHealth();
        void started.listGroups().then((groups) => {
          setGroupList(groups);
          if (initialRail && initialRail === untracked(railOrder) && groups.length) {
            const ids = initialRailOrder();
            const known = new Set(initialRail.ids);
            if (ids.length > known.size && sameArrayRefs(initialRail.ids, ids.filter((id) => known.has(id)))) saveRailOrder(ids);
          }
          schedulePendingDesktopNotificationFlush();
        }).catch(() => {});
        return started;
      } catch (error) {
        if (backend() === owningBackend) {
          toast(
            "warning",
            isMobile()
              ? humanizeMobileError(error, tr("The session daemon could not start", "会话守护进程启动失败"))
              : `${tr("The session daemon could not start", "会话守护进程启动失败")}: ${message(error)}`,
          );
        }
        return undefined;
      } finally {
        settled = true;
        if (daemonStarting === starting) daemonStarting = undefined;
      }
    })();
    if (!settled) daemonStarting = starting;
  }
  return daemonStarting;
}

const personalAgentStarts = new Map<string, Promise<string | undefined>>();

async function restartDaemonForUpgrade(daemon: DaemonClient): Promise<{ accepted: boolean; daemon?: DaemonClient }> {
  if (!(await daemon.restartIfIdle())) return { accepted: false };
  if (daemonClient === daemon) daemonClient = undefined;
  return { accepted: true, daemon: await ensureDaemon() };
}

/** The model/thinking/modelConfigs subset of persona start options, cleaned for storage. */
function explicitPersonaChoice(options?: {
  model?: { provider: string; id: string };
  thinkingLevel?: ThinkingLevel;
  modelConfigs?: Record<string, string | boolean>;
}): AgentSessionChoice | undefined {
  if (!options || (options.model === undefined && options.thinkingLevel === undefined && options.modelConfigs === undefined)) return undefined;
  const cleanConfigs = Object.fromEntries(
    Object.entries(options.modelConfigs ?? {}).filter(([, v]) => typeof v === "string" || typeof v === "boolean"),
  );
  return {
    ...(options.model ? { model: options.model } : {}),
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
    ...(Object.keys(cleanConfigs).length ? { modelConfigs: cleanConfigs } : {}),
  };
}

/** A persona's session id, starting it on its own preferred engine the first time it is asked for. */
export async function ensurePersonalAgent(
  personaId = "default",
  options?: {
    name?: string;
    description?: string;
    coat?: CoatId;
    agentId?: string;
    model?: { provider: string; id: string };
    thinkingLevel?: ThinkingLevel;
    modelConfigs?: Record<string, string | boolean>;
  },
): Promise<string | undefined> {
  const heldNow = personalAgents().find((persona) => (persona.personaId ?? "default") === personaId);
  if (heldNow) {
    if (personaId === "default" && heldNow.agentId && storedPersonaChoice("default")?.agentId !== heldNow.agentId) {
      rememberPersonaChoice("default", { agentId: heldNow.agentId });
    }
    return heldNow.id;
  }
  const alreadyStarting = personalAgentStarts.get(personaId);
  if (alreadyStarting) return alreadyStarting;
  const work = (async () => {
    const daemon = await ensureDaemon();
    if (!daemon) return undefined;
    // Boot connects the daemon asynchronously: its registry can arrive while this
    // first click was waiting. Re-read it rather than racing a duplicate persona.
    const held = personalAgents().find((persona) => (persona.personaId ?? "default") === personaId);
    if (held) return held.id;
    const rawAgentId = options?.agentId ?? storedPersonaChoice(personaId)?.agentId ?? preferredAgentId();
    const agentId = options?.agentId ? rawAgentId : resolveFallbackAgent(agents(), rawAgentId);
    // An explicit run pick is remembered per-persona — the same shape the
    // creation dialog writes — so this start and every later one restore it;
    // a bare agentId still seeds from the coding-session defaults.
    const explicit = explicitPersonaChoice(options);
    if (explicit) {
      rememberPersonaChoice(personaId, {
        agentId,
        ...explicit,
        agents: { [agentId]: explicit },
      });
    } else {
      seedPersonaChoice(personaId, agentId);
      if (options?.agentId) rememberPersonaChoice(personaId, { agentId });
    }
    const choice = storedPersonaAgentChoice(personaId, agentId);
    let startDaemon = daemon;
    if (personaId !== "default" && startDaemon.needsUpgrade()) {
      const upgraded = await restartDaemonForUpgrade(startDaemon);
      if (!upgraded.accepted) {
        toast(
          "warning",
          isMobile()
            ? tr("The computer is finishing an update. Try again later.", "电脑正在完成更新，请稍后重试。")
            : tr(
                "pipi is finishing an update. Retry when running sessions finish, or restart pipi.",
                "pipi 正在完成更新，请等运行中的会话结束后重试，或重启 pipi。",
              ),
        );
        return undefined;
      }
      if (!upgraded.daemon) return undefined;
      startDaemon = upgraded.daemon;
    }
    try {
      const session = await startDaemon.startSession({
        persona: true,
        personaId,
        personaName: options?.name,
        personaDescription: options?.description,
        personaCoat: options?.coat,
        agentId,
        model: choice?.model && `${choice.model.provider}/${choice.model.id}`,
        thinking: choice?.thinkingLevel,
        modelConfigs: choice?.modelConfigs,
        runtimeMode: preferredRuntimeMode(),
      });
      upsertDaemonSession(session);
      if (options?.name && session.personaId === personaId) addRailPersona(session);
      return session.id;
    } catch (error) {
      // The daemon's registry is the truth: a persona it still holds is this one's,
      // whatever the local mirror missed (a retired id an older daemon pushes back,
      // a push filtered or lost before it landed). Adopt it rather than report a failure.
      const heldRemotely = await startDaemon
        .list()
        .then((all) => all.find((s) => s.persona && (s.personaId ?? "default") === personaId))
        .catch(() => undefined);
      if (heldRemotely) {
        dismissedDaemonIds.delete(heldRemotely.id);
        upsertDaemonSession(heldRemotely);
        return heldRemotely.id;
      }
      const label = options?.name?.trim() || (personaId === "default" ? "Pip" : tr("the Super Agent", "Super Agent"));
      toast(
        "warning",
        isMobile()
          ? humanizeMobileError(error, tf("{label} could not start", "{label} 启动失败", {"label": label}))
          : `${tf("{label} could not start", "{label} 启动失败", {"label": label})}: ${message(error)}`,
      );
      return undefined;
    }
  })();
  personalAgentStarts.set(personaId, work);
  try {
    return await work;
  } finally {
    if (personalAgentStarts.get(personaId) === work) personalAgentStarts.delete(personaId);
  }
}

/** Creates a custom persona in its own daemon folder, then answers with its new session id. */
export async function createPersonalAgent(
  name: string,
  description?: string,
  options?: {
    coat?: CoatId;
    agentId?: string;
    model?: { provider: string; id: string };
    thinkingLevel?: ThinkingLevel;
    modelConfigs?: Record<string, string | boolean>;
  },
): Promise<string | undefined> {
  const display = name.replace(/\s+/g, " ").trim();
  if (!display) return undefined;
  const base = display.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 32) || "persona";
  const taken = new Set(personalAgents().map((persona) => persona.personaId ?? "default"));
  const root = base === "pip" || base === "default" ? "persona" : base;
  let personaId = root;
  for (let n = 2; taken.has(personaId); n++) personaId = `${root}-${n}`.slice(0, 48);
  return ensurePersonalAgent(personaId, {
    name: display,
    description,
    coat: options?.coat,
    agentId: options?.agentId ?? agentIdForNewSession(),
    model: options?.model,
    thinkingLevel: options?.thinkingLevel,
    modelConfigs: options?.modelConfigs,
  });
}

/**
 * Imports one external bot as a new Super Agent. The daemon writes the notes and
 * the registry record (lazily: nothing is spawned); the record it answers with
 * is the one the sidebar's Super Agents section lists. Rejects only when the
 * daemon could not do it — the caller reports that one bot, never the batch.
 */
export async function importPersonalAgent(input: PersonaImportInput): Promise<DaemonSession | undefined> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not available", "会话守护进程不可用"));
  const { session, created } = await daemon.importPersona(input);
  dismissedDaemonIds.delete(session.id);
  upsertDaemonSession(session);
  if (created) addRailPersona(session);
  return session;
}

/** Read-only dependency facts behind one preset card's gentle downgrade guidance. */
export async function probePersonalAgentPreset(input: { presetId?: PersonaPresetAdoptInput["presetId"]; workspace?: string }): Promise<PresetProbeResult> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not available", "会话守护进程不可用"));
  return daemon.presetProbe(input);
}

/**
 * Adopts one built-in preset through the daemon's atomic RPC. The daemon owns
 * the ASCII persona id, notes, registry record and starter automation targets;
 * the store only mirrors the session it truthfully reports back.
 */
export async function adoptPersonalAgentPreset(input: PersonaPresetAdoptInput): Promise<PersonaPresetAdoptResult> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not available", "会话守护进程不可用"));
  const result = await daemon.adoptPersonaPreset(input);
  dismissedDaemonIds.delete(result.session.id);
  upsertDaemonSession(result.session);
  addRailPersona(result.session);
  return result;
}

/**
 * Starts the adopted persona's first turn as a clearly-labelled preset kickoff,
 * never as an unattributed user-typed bubble.
 */
export async function sendPersonalAgentPresetKickoff(sessionId: string, kickoffPrompt: string): Promise<void> {
  if (!kickoffPrompt.trim()) return;
  const daemon = await ensureDaemon();
  if (!daemon) return;
  await daemon.send(sessionId, kickoffPrompt, { fromLabel: tr("Preset setup", "预设初始化") });
}

type ChannelType = import("../lib/channels").ChannelType;
type ChannelStatus = import("../lib/channels").ChannelStatus;
type WechatStatus = import("../lib/persona-presets").WechatStatus;
type ChannelStatusObserver = (prev: ChannelStatus, next: ChannelStatus) => void;
type WechatStatusObserver = (prev: WechatStatus, next: WechatStatus) => void;

const DEFAULT_WECHAT_STATUS: WechatStatus = { channelType: "wechat", status: "unlinked" };
const channelsStatusSignal = signal<Record<string, ChannelStatus>>({ wechat: DEFAULT_WECHAT_STATUS });
const channelStatusObservers = new Map<string, Set<ChannelStatusObserver>>();

function defaultChannelStatus(channelType: ChannelType): ChannelStatus {
  return { channelType, status: "unlinked" };
}

function sameChannelStatus(a: ChannelStatus | undefined, b: ChannelStatus | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.channelType === b.channelType &&
    a.status === b.status &&
    a.accountId === b.accountId &&
    a.boundPersonaId === b.boundPersonaId &&
    a.pairingCode === b.pairingCode &&
    a.pairingExpiresAt === b.pairingExpiresAt &&
    a.pairingRotation === b.pairingRotation &&
    a.pairedCount === b.pairedCount &&
    a.error === b.error &&
    JSON.stringify(a.meta ?? null) === JSON.stringify(b.meta ?? null)
  );
}

/** Subscribes to status transitions (prev → next) for a specific external channel. */
export function onChannelStatusChange(channelType: ChannelType, observer: ChannelStatusObserver): () => void {
  let set = channelStatusObservers.get(channelType);
  if (!set) {
    set = new Set();
    channelStatusObservers.set(channelType, set);
  }
  set.add(observer);
  return () => {
    set?.delete(observer);
  };
}

/** Applies a daemon status update for one channel, suppressing duplicate identical frames. */
export function receiveChannelStatus(channelType: ChannelType, status: ChannelStatus) {
  const normalized: ChannelStatus = { channelType, ...status };
  const map = untracked(channelsStatusSignal);
  const prev = map[channelType] ?? defaultChannelStatus(channelType);
  if (sameChannelStatus(prev, normalized)) return;
  batch(() => {
    channelsStatusSignal.set({ ...map, [channelType]: normalized });
    const observers = channelStatusObservers.get(channelType);
    if (observers) {
      for (const observer of observers) observer(prev, normalized);
    }
  });
}

/** Applies a full channel snapshot from `hello` or `channels_status`. */
export function receiveAllChannelStatuses(channels: Record<string, ChannelStatus>) {
  batch(() => {
    for (const [channelType, status] of Object.entries(channels)) {
      receiveChannelStatus(channelType, status);
    }
  });
}

/** Redacted status for a specific external channel. */
export function channelStatus(channelType: ChannelType): ChannelStatus {
  return channelsStatusSignal()[channelType] ?? defaultChannelStatus(channelType);
}

/** Redacted status map across all known external channels. */
export function allChannelStatuses(): Record<string, ChannelStatus> {
  return channelsStatusSignal();
}

/** Invokes a channel-specific daemon control action. */
export async function invokeChannelAction<T = Record<string, unknown>>(
  channelType: ChannelType,
  action: string,
  params?: Record<string, unknown>,
): Promise<T> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not available", "会话守护进程不可用"));
  return daemon.channelAction<T>(channelType, action, params);
}

/** Disconnects an external channel and resets its local status cache. */
export async function disconnectChannel(channelType: ChannelType): Promise<void> {
  const daemon = await ensureDaemon();
  if (!daemon) return;
  await daemon.channelDisconnect(channelType);
  receiveChannelStatus(channelType, defaultChannelStatus(channelType));
}

/** Binds an external channel to a persona. */
export async function bindChannelPersona(channelType: ChannelType, personaId: string): Promise<void> {
  const daemon = await ensureDaemon();
  if (!daemon) return;
  await daemon.channelBindPersona(channelType, personaId);
  receiveChannelStatus(channelType, { ...untracked(() => channelStatus(channelType)), boundPersonaId: personaId });
}

/** Subscribes to daemon WeChat status transitions (prev → next). */
export function onWechatStatusChange(observer: WechatStatusObserver): () => void {
  return onChannelStatusChange("wechat", (prev, next) => observer(prev as WechatStatus, next as WechatStatus));
}

/** The daemon's push: the current WeChat channel status. */
export function receiveWechatStatus(status: WechatStatus) {
  receiveChannelStatus("wechat", status);
}

/** Redacted WeChat channel status for the UI. */
export function wechatStatus(): WechatStatus {
  return channelStatus("wechat") as WechatStatus;
}

/** Starts a new WeChat QR login flow. */
export async function startWechatQr(): Promise<{ qrUrl: string; qrToken: string }> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not available", "会话守护进程不可用"));
  return daemon.wechatQrStart();
}

/** Polls the WeChat QR scan status. */
export async function pollWechatQr(qrToken: string): Promise<{ status: "waiting" | "connected" | "expired"; accountId?: string; scanned?: boolean }> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not available", "会话守护进程不可用"));
  return daemon.wechatQrPoll(qrToken);
}

/** Disconnects the WeChat channel. */
export async function disconnectWechat(): Promise<void> {
  const daemon = await ensureDaemon();
  if (!daemon) return;
  await daemon.wechatDisconnect();
  receiveWechatStatus({ status: "unlinked" });
}

/** Resets the WeChat pairing code. */
export async function resetWechatPairing(): Promise<{ pairingCode: string }> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not available", "会话守护进程不可用"));
  const result = await daemon.wechatPairReset();
  receiveWechatStatus({ ...wechatStatus(), pairingCode: result.pairingCode, pairingExpiresAt: result.expiresAt, pairingRotation: result.rotation });
  return result;
}

/** Binds the connected WeChat channel to a persona. */
export async function bindWechatPersona(personaId: string): Promise<void> {
  const daemon = await ensureDaemon();
  if (!daemon) return;
  await daemon.wechatBindPersona(personaId);
  receiveWechatStatus({ ...wechatStatus(), boundPersonaId: personaId });
}

/** Renames a persona: the daemon owns the session title and the `PERSONA.md` heading together. */
export async function renamePersonalAgent(sessionId: string, name: string): Promise<boolean> {
  const display = name.replace(/\s+/g, " ").trim();
  if (!display) return false;
  const before = daemonSessionOfId(sessionId);
  if (!before || before.title === display) return false;
  const daemon = await ensureDaemon();
  if (!daemon) return false;
  upsertDaemonSession({ ...before, title: display, titleLocked: true });
  if (openDaemonId() === sessionId) state.update((s) => s && { ...s, sessionName: display });
  const updated = await attempt(tr("Could not rename the Super Agent", "无法重命名 Super Agent"), () => daemon.updatePersona(sessionId, { name: display }));
  if (!updated) {
    upsertDaemonSession(before);
    if (openDaemonId() === sessionId) state.update((s) => s && { ...s, sessionName: before.title });
    return false;
  }
  upsertDaemonSession(updated);
  if (openDaemonId() === sessionId) state.update((s) => s && { ...s, sessionName: updated.title });
  return true;
}

/** Copies a picked avatar image into the persona's own folder and puts it on every avatar surface. */
export async function setPersonalAgentAvatar(sessionId: string, sourcePath: string): Promise<boolean> {
  const daemon = await ensureDaemon();
  if (!daemon) return false;
  const updated = await attempt(tr("Could not change the avatar", "无法更换头像"), () => daemon.updatePersona(sessionId, { avatar: sourcePath }));
  if (!updated) return false;
  upsertDaemonSession(updated);
  return true;
}

/** Saves the persona's mascot coat. A custom photograph still takes visual priority until reset. */
export async function setPersonalAgentCoat(sessionId: string, coat: CoatId): Promise<boolean> {
  let daemon = await ensureDaemon();
  if (!daemon) return false;
  if (daemon.needsUpgrade()) {
    const upgraded = await restartDaemonForUpgrade(daemon);
    if (!upgraded.accepted) {
      toast(
        "warning",
        isMobile()
          ? tr("The computer is finishing an update. Try again later.", "电脑正在完成更新，请稍后重试。")
          : tr("pipi is finishing an update. Retry when running sessions finish, or restart pipi.", "pipi 正在完成更新，请等运行中的会话结束后重试，或重启 pipi。"),
      );
      return false;
    }
    daemon = upgraded.daemon;
    if (!daemon) return false;
  }
  const updated = await attempt(tr("Could not change the avatar", "无法更换头像"), () => daemon!.updatePersona(sessionId, { coat }));
  if (!updated) return false;
  upsertDaemonSession(updated);
  if ((updated.personaId ?? "default") === "default") setPipCoat(coat);
  return true;
}

/** Updates Pip's global coat and keeps the default Super Agent's saved coat in sync. */
export function setGlobalPipCoat(coat: CoatId): void {
  setPipCoat(coat);
  const defaultAgent = personalAgents().find((p) => (p.personaId ?? "default") === "default");
  if (defaultAgent && defaultAgent.coat && defaultAgent.coat !== coat) {
    void setPersonalAgentCoat(defaultAgent.id, coat);
  }
}

/** Removes the persona's custom avatar, returning every avatar surface to the Pip mascot. */
export async function resetPersonalAgentAvatar(sessionId: string): Promise<boolean> {
  const daemon = await ensureDaemon();
  if (!daemon) return false;
  const updated = await attempt(tr("Could not reset the avatar", "无法恢复默认头像"), () => daemon.updatePersona(sessionId, { avatar: null }));
  if (!updated) return false;
  upsertDaemonSession(updated);
  return true;
}

/** Deletes a custom persona after the caller's confirmation; default and last persona are protected here too. */
export async function deletePersonalAgent(sessionId: string): Promise<boolean> {
  const persona = daemonSessionOfId(sessionId);
  if (!persona?.persona) return false;
  const personaId = persona.personaId ?? "default";
  if (personaId === "default") {
    toast("warning", tr("The default Super Agent cannot be deleted.", "默认 Super Agent 不能删除。"));
    return false;
  }
  const personaCount = personalAgents().length + (personalAgents().some((s) => (s.personaId ?? "default") === "default") ? 0 : 1);
  if (personaCount <= 1) {
    toast("warning", tr("The last Super Agent cannot be deleted.", "最后一个 Super Agent 不能删除。"));
    return false;
  }
  const daemon = await ensureDaemon();
  if (!daemon) return false;
  if (openDaemonId() === sessionId) {
    const left = await switchInto(lastProject(), undefined, resolvedPreferredAgentId());
    if (!left) return false;
  }
  const gone = await attempt(tr("Could not delete the Super Agent", "无法删除 Super Agent"), async () => {
    await daemon.deletePersona(sessionId);
    return true;
  });
  if (!gone) return false;
  cleanupDeletedPersona(sessionId, personaId, persona.file);
  removeDaemonSessionLocal(sessionId);
  toast("success", tf("“{persona}” deleted.", "「{persona}」已删除。", {"persona": daemonSessionTitle(persona)}));
  return true;
}

function cleanupDeletedPersona(sessionId: string, personaId: string, file?: string) {
  for (const cleanup of personalAgentCleanups) cleanup({ sessionId, personaId, ...(file ? { file } : {}) });
  forgetRailEntry(personaId);
  if (personaOrder().includes(personaId)) setPersonaOrder(personaOrder().filter((id) => id !== personaId));
  if (storedPinnedPersonalAgentIds().includes(personaId)) setPinnedPersonalAgentIds(storedPinnedPersonalAgentIds().filter((id) => id !== personaId));
}

/** Tells the daemon which project folders are open, for agents asking `workspaces_list`. */
function pushWorkspaces() {
  daemonClient?.setWorkspaces(recentWorkspaces());
}
/** Re-attaches the session daemon link after a remote session reset (`resumed: false`) even when no active session tab is open. */
export function reconnectDaemon(): void {
  if (daemonClient || daemonStarting) return;
  void ensureDaemon();
}

/** Set once `refreshAgents` has returned real probed statuses: before that `availableAgents()` holds unprobed placeholders (`available: false`) that must never overwrite the daemon's known roster. */
let agentsProbed = false;
const agentsProbedSignal = signal(false);
let inFlightAgentProbe: Promise<void> | undefined;
let lastLaunchWasReopen = false;
export const hasProbedAgents = () => agentsProbedSignal();

/**
 * Asks the daemon what is missing or stale right now. A read-only probe, run
 * once after connecting, when the window returns to the foreground, and after
 * a cleanup — never on a timer.
 */
export async function refreshWorkspaceHealth(): Promise<void> {
  const daemon = daemonClient;
  if (!daemon) return;
  try {
    const health = await daemon.workspaceHealth(recentWorkspaces());
    missingWorkspacesSignal.set(new Set(health.missingWorkspaces));
    staleSessionCountSignal.set(health.staleSessionCount);
  } catch {
    // A daemon that predates the probe has no health to report; the sidebar
    // simply keeps its curated list as it is.
  }
}

// Returning to the window is a cheap moment to re-read the folder facts; no
// timer ever polls them while it is idle in the background.
effect(() => {
  if (!appForeground()) return;
  untracked(() => void refreshWorkspaceHealth());
});

/** Explicitly adds a folder to 工作区 — the one path an unlisted session's folder may take there. */
export function addWorkspace(cwd: string) {
  const path = projectListPath(cwd);
  if (!path || isEphemeralWorkspacePath(path)) return;
  ensureWorkspaceListed(path);
  setGroupCollapsed("workspaces", false);
  void refreshSessions(path);
}

/**
 * One click: drop missing folders the person no longer has, forget their
 * stale lists, and let the daemon prune its own settled temp/missing records
 * (never a live run, never a Super Agent, never a transcript on disk).
 */
export async function cleanStaleWorkspacesAndSessions(): Promise<void> {
  const missing = [...missingWorkspacesDerived()];
  for (const path of missing) forgetWorkspace(path);
  if (missing.length) {
    sessionsByWorkspace.update((all) => {
      const next = { ...all };
      for (const path of missing) delete next[path];
      return next;
    });
  }
  let removed = 0;
  const daemon = daemonClient;
  if (daemon) {
    try {
      removed = (await daemon.pruneStale({})).removedSessions;
    } catch {
      removed = 0;
    }
  }
  pushWorkspaces();
  await refreshWorkspaceHealth();
  if (missing.length || removed) {
    toast("success", tf("Cleaned up {folders} missing folders and {runs} stale runs", "已清理 {folders} 个不存在的文件夹和 {runs} 条临时记录", {"folders": String(missing.length), "runs": String(removed)}));
  } else {
    toast("info", tr("Nothing to clean up.", "没有需要清理的内容。"));
  }
}
/** Pushes the agent roster and the session-tree rules the daemon enforces. */
export function pushDaemonConfig() {
  daemonClient?.configure({
    ...(agentsProbed ? { agents: availableAgents() } : {}),
    overrides: storedAgentOverrides(),
    customAgents: storedCustomAgents(),
    allowAgentTools: agentSessionTools(),
    sendScope: agentSendScope(),
    maxDepth: sessionTreeDepth(),
    maxRunning: sessionTreeMax(),
    worktreeDefault: worktreeIsolationDefault(),
    ...(mobileBetaLoaded() ? { mobileBeta: mobileBetaEnabled() } : {}),
    linger: runInBackground(),
    sessionChoices: storedSessionChoices(),
    autoRetry: autoRetryChoice(),
  });
}

/** Asks the daemon to warm a standby for `(cwd, agentId)` now that the active launch settled. */
function requestPrewarm(cwd: string, agentId: string) {
  if (!cwd || !daemonClient) return;
  const spec = availableAgentsById().get(agentId);
  const effectiveId = spec ? spec.id : "pi";
  const driver = spec?.driver ?? (effectiveId === "pi" ? "pi" : "acp");
  const customCfg = storedCustomAgents().find((c) => c.id === effectiveId);
  const override = storedAgentOverrides()[effectiveId];
  daemonClient.prewarm({
    cwd,
    agentId: effectiveId,
    agentName: spec?.name ?? effectiveId,
    driver,
    runtimeMode: preferredRuntimeMode(),
    binaryPath: override?.binaryPath,
    extraArgs: override?.extraArgs,
    customAgent: customCfg,
    initialChoice: storedSessionChoice(effectiveId),
  });
}

/** Quietly triggers a daemon standby prewarm so cold-cached local engines populate their model catalog. */
export async function prewarmAgentCatalog(agentId: string): Promise<void> {
  if (!agentId) return;
  const daemon = await ensureDaemon();
  if (!daemon) return;
  const cwd = workspace() || lastProject() || chatFolder();
  requestPrewarm(cwd, agentId);
}

/** Tells the daemon which session file the open process is on, and that the user is looking at it. */
function reportSessionFile() {
  const did = openDaemonId();
  if (!did) return;
  const file = state()?.sessionFile;
  if (file) {
    const daemonKey = `daemon:${did}`;
    const fileKey = `file:${file}`;
    if (activeComposerDraftKey === daemonKey) activeComposerDraftKey = fileKey;
    const saved = savedComposerDrafts.get(daemonKey);
    if (saved && !savedComposerDrafts.has(fileKey)) {
      savedComposerDrafts.delete(daemonKey);
      savedComposerDrafts.set(fileKey, saved);
    }
  }
  daemonClient?.reportFile(did, file);
  // File reports can arrive while the attached conversation is sitting behind
  // a document; only an actually visible primary chat is read just by reporting.
  if (view().name === "chat" && openDaemonId() === did) daemonClient?.markRead(did);
}

/** The MCP snippet an agent pipi did not start can use to join this machine's session daemon (`Settings → Sessions`). */
export async function externalMcpConfig(): Promise<string> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not running", "会话守护进程未运行"));
  const { url, token } = await daemon.externalMcp();
  return JSON.stringify({ mcpServers: { pipi: { type: "http", url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}

/** The daemon, for the automations it runs (`store/triggers.ts`): connected on demand, as a session's attach would. */
export async function automationDaemon(): Promise<DaemonClient> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not running", "会话守护进程未运行"));
  return daemon;
}

/** Installs the `pipi` command line tool (sessions from a terminal or script), resolving to where it landed. */
export async function installPipiCli(): Promise<string> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not running", "会话守护进程未运行"));
  return daemon.installCli();
}

let unlistenDaemonPrefs: (() => void) | undefined;
let unlistenWorkspaces: (() => void) | undefined;

/** Lets go of everything this store evaluation holds (invoked before a hot-reload re-boot). The daemon's sessions are not its to stop. */
function teardownStore() {
  generation++;
  teardownDesktopNotifications();
  pendingDesktopNotificationTargets.clear();
  visiblePrimaryDesktopNotificationKey = undefined;
  unlistenDaemonPrefs?.();
  unlistenDaemonPrefs = undefined;
  unlistenWorkspaces?.();
  unlistenWorkspaces = undefined;
  agentsProbed = false;
  if (warmEditorsTimer !== undefined) clearTimeout(warmEditorsTimer);
  warmEditorsTimer = undefined;
  if (flushFrame !== undefined) cancelAnimationFrame(flushFrame);
  flushFrame = undefined;
  clearLeavingGrace();
  clearPendingAttach();
  burstCoalescer.clear();
  activeBurstKeys.clear();
  noteBurstChange();
  burstMemories.clear();
  queuedSends.clear();
  prevWorkspaceSessions = {};
  const active = client;
  client = undefined;
  primaryPersonaId = undefined;
  personaChoiceListeners.clear();
  for (const listener of [...teardownListeners]) {
    try {
      listener();
    } catch {}
  }
  channelsStatusSignal.set({ wechat: DEFAULT_WECHAT_STATUS });
  inlineDaemonWatchers.clear();
  for (const started of clientDaemonId.keys()) started.close(0);
  clientDaemonId.clear();
  clientSendHolds.clear();
  dismissedDaemonIds.clear();
  recoveredZombieIds.clear();
  visited.clear();
  visitedByDaemon.clear();
  visitedMeta = new WeakMap();
  rememberedConversationKeys.clear();
  dirtyVisitedFiles.clear();
  dirtyVisitedDaemons.clear();
  prefetchedSnapshots.clear();
  hydratingDepth = 0;
  reconcileTick.set(0);
  active?.close(0);
  clearCompactHydration();
  daemonClient?.close();
  daemonClient = undefined;
  daemonStarting = undefined;
  modelsByAgent.clear();
  levelsByAgent.clear();
  rememberedSessionModels.clear();
  savedComposerDrafts.clear();
  activeComposerDraftKey = "draft";
  lastComposerDraftSwap = undefined;
  agentsProbed = false;
  agentsProbedSignal.set(false);
  inFlightAgentProbe = undefined;
  lastLaunchWasReopen = false;
  returnTarget.set(null);
  stopAppUpdateChecks();
  stopAgentCliUpdateChecks();
  resetEditors();
}

/**
 * Ends every process this store runs, quietly: for a device leaving the
 * computer it drives (`remote/store.ts`), whose agents end with the connection
 * and are not failures to report.
 */
export function shutdownStore() {
  teardownStore();
  batch(() => {
    running.set(false);
    activity.set({ kind: "idle" });
    dialogs.set([]);
    toasts.set([]);
    view.set({ name: "chat" });
    // The agent went with the store: nothing is ready, and no session is open, until
    // the next boot says so — a press in between would land on a client that is gone.
    phase.set({ name: "starting" });
    state.set(undefined);
    // What was listed belongs to the computer being left: the next one may hold the
    // same folder path, and would otherwise wear these sessions as its own.
    setDaemonSessionList([]);
    setDaemonTopologyList([]);
    for (const id of daemonLiveCells.keys()) deleteDaemonCells(id);
    activeDaemonCount.set(0);
    daemonExitedSinceHydration = false;
    sessions.set([]);
    sessionsByWorkspace.set({});
    sessionsLoaded.set(false);
    unreadSessions.set([]);
  });
}

// ── Boot & Harness Lifecycle ────────────────────────────────────────────────

let warmEditorsTimer: ReturnType<typeof setTimeout> | undefined;

/** Starts pipi, probes installed coding agents, and launches the preferred agent harness. */
export async function boot(actions?: AppActions) {
  markBoot("boot:start");
  const g = globalThis as Record<string, unknown>;
  const prevTeardown = g[STORE_TEARDOWN_KEY] as (() => void) | undefined;
  prevTeardown?.();
  desktopActions = platform.desktop ? actions : undefined;
  killAllSidecars();
  g[STORE_TEARDOWN_KEY] = teardownStore;
  configureDesktopNotifications({
    isViewingPersona: isPersonaSessionVisible,
    isViewingGroup: isGroupVisible,
    openTarget: openDesktopNotificationTarget,
  });
  startDesktopNotifications();
  unlistenDaemonPrefs = onDaemonPrefsChange(() => pushDaemonConfig());
  unlistenWorkspaces = onWorkspacesChange(pushWorkspaces);

  await Promise.all([
    loadPrefs().then(() => {
      markBoot("boot:prefs");
      void syncAppIconFromPrefs();
    }),
    loadPipInteractions().then(() => markBoot("boot:pipInteractions")),
    loadRailOrder().catch((error) => void toast("warning", message(error))),
  ]);
  batch(() => {
    currentAgentId.set(preferredAgentId());
    currentRuntimeMode.set(preferredRuntimeMode());
    agents.set(defaultAgentStatuses(storedCustomAgents(), storedAgentOverrides()));
    usageLoaded.set(false);
  });
  void refreshAgents();
  // A first run with no projects yet makes the fallback folder (home) the seed
  // workspace; every later boot only reopens what the person listed.
  await start(lastProject(), undefined, resolvedPreferredAgentId(), undefined, undefined, false, recentWorkspaces().length === 0);
  // Editor discovery is useful for file cards, not for first paint: let the
  // conversation land, then probe during boot idle.
  const owningBackend = backend();
  if (warmEditorsTimer !== undefined) clearTimeout(warmEditorsTimer);
  warmEditorsTimer = setTimeout(() => {
    warmEditorsTimer = undefined;
    if (backend() === owningBackend) void warmEditors();
  }, 3000);
  startAppUpdateChecks();
  bindAgentCliUpdateHooks({
    agents: availableAgents,
    refreshAgents: async () => { await refreshAgents(); },
    adoptAgent: (updated) => {
      agents.update((list) => list.map((item) => (item.id === updated.id ? updated : item)));
      syncAgentCliUpdatesWithAgents([updated]);
    },
    toast,
  });
  startAgentCliUpdateChecks();
}

/**
 * After `probeAgents` reports what is actually installed on this machine:
 * 1. Heals a persisted `preferredAgentId` that points at an uninstalled harness;
 * 2. Seamlessly switches an untouched 0-message starting/failed coding session
 *    onto the best installed harness so cold boot never dead-ends on a missing CLI.
 */
function healUnavailableAgentAfterProbe(found: readonly AgentHarnessStatus[]) {
  const pref = preferredAgentId();
  const resolvedPref = resolveFallbackAgent(found, pref);
  if (resolvedPref !== pref) {
    setPreferredAgentId(resolvedPref);
  }

  const curId = currentAgentId();
  const curSpec = found.find((a) => a.id === curId);
  if (curSpec && isAgentUsable(curSpec)) return;

  const fallbackId = resolveFallbackAgent(found, preferredAgentId());
  const fallbackSpec = found.find((a) => a.id === fallbackId);
  if (!fallbackSpec || !isAgentUsable(fallbackSpec) || fallbackId === curId) return;

  const curPhase = phase().name;
  if (curPhase !== "failed" && curPhase !== "starting") return;
  if (lastLaunchWasReopen) return;
  if (isPersonaSession()) return;
  if (running() || bashRunning()) return;
  if (rows().length > 0 || (state()?.messageCount ?? 0) > 0) return;
  if (heading()?.file || state()?.sessionFile) return;

  const held = currentDaemonSession();
  if (held && (held.file || held.parentId || held.persona || held.initiator === "external")) return;

  const staleDaemonId = openDaemonId();
  if (staleDaemonId && held && !held.file && (held.status === "failed" || held.status === "interrupted")) {
    quietKill(staleDaemonId);
  }
  const targetCwd = workspace() || lastProject();
  void start(targetCwd, undefined, fallbackId, undefined, undefined, false, recentWorkspaces().length === 0);
}

let agentProbeGen = 0;

export async function refreshAgents(options?: { force?: boolean; forSetup?: () => boolean }) {
  const owningBackend = backend();
  const probe = owningBackend.probeAgents;
  if (!probe) return false;
  if (options?.forSetup && inFlightAgentProbe) return;
  const gen = ++agentProbeGen;
  const current = () => backend() === owningBackend && gen === agentProbeGen && options?.forSetup?.() !== false;
  let refreshed = false;
  const run = (async () => {
    try {
      if (owningBackend.connectDaemon && !options?.forSetup) await ensureDaemon();
      if (!current()) return;
      const found = await probe({
        overrides: storedAgentOverrides(),
        customAgents: storedCustomAgents(),
        ...(options?.force ? { force: true } : {}),
      });
      if (!current()) return;
      if (found.length) {
        agentsProbed = true;
        agentsProbedSignal.set(true);
        agents.set(found);
        syncAgentCliUpdatesWithAgents(found);
        pushDaemonConfig();
        if (!options?.forSetup) healUnavailableAgentAfterProbe(found);
        refreshed = true;
      }
    } catch (error) {
      if (current() && phase().name !== "failed" && !isMobile()) {
        toast("warning", `${tr("Could not scan coding agents", "无法扫描已安装的编码智能体")}: ${message(error)}`);
      }
    }
  })();
  inFlightAgentProbe = run;
  try {
    await run;
    return refreshed;
  } finally {
    if (inFlightAgentProbe === run) inFlightAgentProbe = undefined;
  }
}

export async function refreshGitWorkspace(cwd = workspace()) {
  const fn = backend().worktreeStatus;
  if (!fn || !cwd) return;
  try {
    const info = await fn(cwd);
    if (cwd === workspace()) gitInfo.set(info);
  } catch {
    if (cwd === workspace()) gitInfo.set({ isGitRepo: false });
  }
}

/**
 * (Re)starts the chosen agent harness (`agentId`) in `cwd`.
 * When `preserveRows` is supplied (Portable Context Handoff when switching agents
 * mid-session), existing visible rows remain on screen with a handoff divider!
 */
interface PreserveRowsSpec {
  previousRows: Row[];
  handoffTitle: string;
  handoffDetail: string;
  previousTranscript?: Transcript;
  previousAgentId?: string;
  previousAgentName?: string;
  nextAgentId?: string;
  nextAgentName?: string;
  continueFrom?: { sessionId?: string; file?: string; agentId?: string; agentName?: string };
  lineage?: SessionLineageSegment[];
}

function isEngineSwitchDividerRow(row: Row | undefined): row is Extract<Row, { kind: "summary" }> {
  return Boolean(row && row.kind === "summary" && row.text === "" && (row.id.startsWith("lin-div:") || row.id.startsWith("handoff")));
}

function start(
  cwd: string,
  reopen?: string,
  targetAgentId = currentAgentId(),
  preserveRows?: PreserveRowsSpec,
  daemonId?: string,
  freshDaemonRecord = false,
  registerWorkspace = false,
) {
  return headFor({ cwd, file: reopen, daemonId, agentId: targetAgentId, keepTitle: Boolean(preserveRows) }, () =>
    launch(cwd, reopen, targetAgentId, preserveRows, daemonId, freshDaemonRecord, registerWorkspace),
  );
}

async function launch(
  cwd: string,
  reopen: string | undefined,
  targetAgentId: string,
  preserveRows?: PreserveRowsSpec,
  daemonId?: string,
  freshDaemonRecord = false,
  registerWorkspace = false,
) {
  markBoot("launch:start");
  const mine = ++generation;
  lastLaunchWasReopen = Boolean(reopen || daemonId);
  closeActive();
  if (flushFrame !== undefined) cancelAnimationFrame(flushFrame);
  flushFrame = undefined;

  const spec = availableAgentsById().get(targetAgentId);
  const effectiveAgentId = spec?.id ?? (reopen ? targetAgentId : "pi");

  const keepAheadRun = Boolean(ahead && running());
  const switchingAgent = effectiveAgentId !== currentAgentId();
  const targetSession = daemonId ? daemonSessionOfId(daemonId) : daemonSessionByFile(reopen);
  primaryPersonaId = targetSession?.persona ? (targetSession.personaId ?? "default") : undefined;
  batch(() => {
    phase.set({ name: "starting" });
    workspace.set(cwd);
    // Another agent's commands and pickers are not this one's: seed from daemon
    // catalog cache when available so fresh pickers are populated immediately.
    if (switchingAgent) {
      commands.set([]);
      const cachedModels = modelsByAgent.get(effectiveAgentId);
      const cachedLevels = levelsByAgent.get(effectiveAgentId);
      models.set(cachedModels?.length ? cachedModels : []);
      levels.set(cachedLevels?.length ? cachedLevels : ["off"]);
    }
    currentAgentId.set(effectiveAgentId);
    if (!reopen && !daemonId) currentRuntimeMode.set(preferredRuntimeMode());
    state.set(undefined);
    if (!keepAheadRun) {
      running.set(false);
      activity.set({ kind: "idle" });
    }
    queue.set({ steering: [], followUp: [] });
    // The session being left lets go of its prompts here, before its successor
    // attaches: whatever the destination is waiting on arrives in its own attach's
    // replay, and a landing (`landSnapshot`) that comes after must keep it.
    dialogs.set([]);
    statuses.set({});
    widgets.set({});
    if (!preserveRows) {
      const rootCwd = projectCwdOf(cwd, targetSession);
      const cached = sessionsByWorkspace()[rootCwd] ?? sessionsByWorkspace()[cwd];
      const nextSessions = cached ?? [];
      const reconciled = reconcileSessionList(sessions(), nextSessions);
      if (reconciled !== sessions()) sessions.set(reconciled);
      // A folder listed before (even as empty) stays listed while its agent starts again.
      sessionsLoaded.set(cached !== undefined);
    }
    bashRunning.set(false);
  });

  let preservedDividerId: string | undefined;
  if (preserveRows) {
    const prevRows = preserveRows.previousRows;
    const trailingDivider = isEngineSwitchDividerRow(prevRows.at(-1));
    const baseRows = trailingDivider ? prevRows.slice(0, -1) : prevRows;
    const lastSeg = preserveRows.lineage?.at(-1);
    const segIdx = preserveRows.lineage?.length ? preserveRows.lineage.length - 1 : 0;
    const fromId = (trailingDivider ? lastSeg?.agentId : undefined) ?? preserveRows.previousAgentId ?? "pi";
    const fromName = (trailingDivider ? lastSeg?.agentName : undefined) ?? preserveRows.previousAgentName ?? fromId;
    const toId = preserveRows.nextAgentId ?? effectiveAgentId;
    const toName = preserveRows.nextAgentName ?? spec?.name ?? toId;
    const dividerRow: Extract<Row, { kind: "summary" }> = trailingDivider
      ? makeLineageDividerRow(segIdx, fromId, fromName, toId, toName)
      : {
          kind: "summary",
          id: `lin-div:${segIdx}:${fromId}->${toId}`,
          title: preserveRows.handoffTitle || engineSwitchDividerTitle(fromName, toName),
          text: preserveRows.handoffDetail,
        };
    preservedDividerId = dividerRow.id;
    transcript.seedRows([...baseRows, dividerRow]);
    flush();
    markTranscriptSeen();
  } else if (!ahead && !leaving() && !snapPending() && !isDraftAhead()) {
    // Nothing of the destination to show and nothing on its way out (a cold start, a restart).
    transcript.load([]);
    flush();
    markTranscriptSeen();
  }

  try {
    const agentLabel = spec?.name ?? "Pi";
    markBoot("launch:beforeConnect");
    const started = await connect(
      cwd,
      effectiveAgentId,
      mine,
      reopen,
      daemonId,
      freshDaemonRecord,
      preserveRows ? { continueFrom: preserveRows.continueFrom, lineage: preserveRows.lineage } : undefined,
    );
    markBoot("launch:afterConnect");
    if (!started) return;
    if (preserveRows) {
      const nextSession = currentDaemonSession();
      const nextLineage = nextSession?.lineage;
      if (nextLineage?.length) {
        const prevTr = preserveRows.previousTranscript;
        const prevCursor = prevTr ? getLineageCursor(prevTr) : undefined;
        let cursor: LineageCursor;
        if (prevCursor && prevCursor.oldestSegmentIndex < prevCursor.lineage.length) {
          cursor = {
            ...prevCursor,
            lineage: nextLineage.map((seg) => ({ ...seg })),
            currentFileExhausted: true,
            ...(preservedDividerId ? { boundaryDividerId: preservedDividerId } : {}),
          };
        } else {
          const lastIdx = nextLineage.length - 1;
          const prevOffset = prevTr ? tailHeadOffset(prevTr) : undefined;
          const prevHasEarlier = Boolean(prevTr?.earlierAvailable);
          const hasByteOffset = prevHasEarlier && prevOffset !== undefined && prevOffset > 0;
          cursor = {
            lineage: nextLineage.map((seg) => ({ ...seg })),
            oldestSegmentIndex: lastIdx,
            segmentHeadOffset: hasByteOffset ? prevOffset : 0,
            ...(!hasByteOffset && prevHasEarlier && prevTr
              ? {
                  segmentAnchor: tailWindowAnchors.get(prevTr),
                  segmentRepresented: tailWindowMessageCounts.get(prevTr),
                }
              : {}),
            currentFileExhausted: true,
            oldestVisibleAgentId: nextLineage[lastIdx]!.agentId,
            oldestVisibleAgentName: nextLineage[lastIdx]!.agentName,
            ...(preservedDividerId ? { boundaryDividerId: preservedDividerId } : {}),
          };
        }
        setLineageCursor(transcript, cursor);
        transcript.earlierAvailable = lineageCursorHasMore(cursor);
        noteEarlierHistoryChanged(transcript);
      }
    }
    if ((reopen || daemonId) && !preserveRows) {
      trackPendingAttachHistoryRequest(started);
      let first = await withStartupTimeout(started.request("get_state"), agentLabel);
      if (mine !== generation) return;
      if (reopen && first.sessionFile !== reopen && !first.isStreaming) {
        // Re-attaching to a warm daemon process whose previous `switch_session` had not
        // yet taken effect (or that was still on another/empty session) must align the
        // engine onto `reopen` before reading history, or `displayHistory` returns `[]`
        // and flashes Welcome over the destination.
        const switched = await withStartupTimeout(started.request("switch_session", { sessionPath: reopen }), agentLabel);
        if (mine !== generation) return;
        if (!switched.cancelled) {
          trackPendingAttachHistoryRequest(started);
          first = await withStartupTimeout(started.request("get_state"), agentLabel);
          if (mine !== generation) return;
        }
      }
      adoptProject(projectCwdOf(cwd, currentDaemonSession()), registerWorkspace);
      const retry = autoRetryChoice();
      if (retry !== undefined) request("set_auto_retry", { enabled: retry }).catch(() => undefined);
      // The daemon already put the process on `reopen`'s session file before answering the attach.
      const preliminarilyHeld = currentDaemonSession()?.status;
      const preliminarilyActive = Boolean(first.isStreaming) || preliminarilyHeld === "working" || preliminarilyHeld === "blocked";
      const warmTranscript = ahead?.transcript;
      const watermarkHit =
        !preliminarilyActive &&
        warmTranscript !== undefined &&
        !warmTranscript.hasUnconfirmedUser() &&
        sameHistoryWatermark(transcriptWatermarks.get(warmTranscript), first.historyWatermark);
      const [, history] = await Promise.all([
        refreshState(),
        watermarkHit
          ? Promise.resolve(undefined)
          : withStartupTimeout(displayHistory(started, effectiveAgentId), agentLabel),
      ]);
      if (mine !== generation) return;
      const current = state() ?? first;
      const heldSession = currentDaemonSession();
      const heldStatus = heldSession?.status;
      const activeRun = Boolean(current.isStreaming) || heldStatus === "working" || heldStatus === "blocked";
      if (!watermarkHit && history && history.messages.length === 0 && !heldSession?.lineage?.length && !activeRun && !ahead) {
        // An empty at-rest session lands on Welcome rather than a transcript: resolve
        // models and user choices before publishing `"ready"`, as `finishFreshLaunch` does.
        await Promise.all([refreshModels(effectiveAgentId), refreshLevels()]);
        if (mine !== generation) return;
        const base = state() ?? first;
        const chosen = await applySessionChoices(base, false);
        if (mine !== generation) return;
        const resolved = await applyThinkingChoice(chosen, false);
        if (mine !== generation) return;
        withHydration(() => {
          batch(() => {
            state.set(resolved ?? base);
            running.set(false);
            activity.set({ kind: "idle" });
            phase.set({ name: "ready" });
            landHistory(history.messages, history.truncatedHead === true, history.historyWatermark);
            replayPendingAttachEvents(history.messages);
          });
        });
        if ((resolved ?? base)?.sessionFile) reportSessionFile();
        const listCwd = projectCwdOf(cwd, currentDaemonSession());
        void Promise.all([refreshCommands(), refreshAllWorkspaceSessions([listCwd]), refreshCredentials(), refreshGitWorkspace(cwd), refreshStats()]).catch(failLaunch);
        return;
      }
      const beforeForLineage =
        ahead?.transcript === transcript
          ? transcript
          : ((current.sessionFile ?? heldSession?.file) ? visited.get((current.sessionFile ?? heldSession?.file)!) : undefined) ??
            (openDaemonId() ? visitedByDaemon.get(openDaemonId()!) : undefined);
      const lineageTail =
        !watermarkHit && history
          ? await prepareLineageForHistory(heldSession, history.messages, history.truncatedHead === true, beforeForLineage)
          : undefined;
      if (mine !== generation) return;
      withHydration(() => {
        batch(() => {
          if (!state()) state.set(first);
          if (activeRun) {
            if (!running()) runStartedAt.set(Date.now());
            running.set(true);
            if (activity().kind === "idle") activity.set(daemonActivityOf(currentDaemonSession()));
          } else if (running()) {
            running.set(false);
            activity.set({ kind: "idle" });
          }
          phase.set({ name: "ready" });
          if (history) landHistory(history.messages, history.truncatedHead === true, history.historyWatermark, undefined, lineageTail);
          else if (watermarkHit) confirmWarmHistory(first.historyWatermark);
          replayPendingAttachEvents(history?.messages);
        });
      });
      if ((state() ?? first).sessionFile) reportSessionFile();
      // The conversation is on screen: the session change is over, its pickers fill in behind it.
      const catalog = refreshModels(effectiveAgentId);
      void finishLaunch(catalog).catch(failLaunch);
      if (!models().length) await catalog;
      return;
    }
    // Fresh launch: issue `get_state`, models, and thinking levels in parallel to eliminate the serial waterfall.
    markBoot("launch:beforeFreshRpc");
    const [first] = await Promise.all([
      withStartupTimeout(started.request("get_state"), agentLabel),
      refreshModels(effectiveAgentId),
      refreshLevels(effectiveAgentId),
    ]);
    markBoot("launch:afterFreshRpc");
    if (mine !== generation) return;
    adoptProject(projectCwdOf(cwd, currentDaemonSession()), registerWorkspace);
    const retry = autoRetryChoice();
    if (retry !== undefined) request("set_auto_retry", { enabled: retry }).catch(() => undefined);
    markBoot("launch:beforeFinishFresh");
    await finishFreshLaunch(started, first, agentLabel);
    markBoot("launch:afterFinishFresh");
  } catch (error) {
    await failLaunch(error);
  }

  /**
   * Resolves models, levels and user session choices before publishing `"ready"` so fresh
   * sessions never flash default models or levels. The lists around the session — its own
   * commands, the saved sessions, credentials, git — are the sidebar's and the pickers',
   * not the conversation's: they fill in behind the screen instead of holding it.
   */
  async function finishFreshLaunch(started: PiClient, first: SessionState, agentLabel: string) {
    const listCwd = projectCwdOf(cwd, currentDaemonSession());
    void Promise.all([refreshCommands(), refreshAllWorkspaceSessions([listCwd]), refreshCredentials(), refreshGitWorkspace(cwd)]);
    // A brand-new empty session (`messageCount === 0`) has no history to fetch; skip the round trip.
    const history =
      preserveRows
        ? undefined
        : (first.messageCount ?? 0) > 0
          ? await withStartupTimeout(displayHistory(started, effectiveAgentId), agentLabel)
          : { messages: [] };
    if (mine !== generation) return;
    const chosen = await applySessionChoices(first, false);
    if (mine !== generation) return;
    const resolved = await applyThinkingChoice(chosen, false);
    if (mine !== generation) return;
    const freshLineageTail =
      !preserveRows && history
        ? await prepareLineageForHistory(currentDaemonSession(), history.messages, history.truncatedHead === true)
        : undefined;
    if (mine !== generation) return;
    markBoot("launch:beforeReadyBatch");
    withHydration(() => {
      batch(() => {
        state.set(resolved);
        if (resolved) rememberSessionModel(effectiveAgentId, { model: resolved.model, thinkingLevel: resolved.thinkingLevel });
        phase.set({ name: "ready" });
        if (preserveRows) {
          scrollToEnd.set(0);
        } else if (history) {
          landHistory(history.messages, history.truncatedHead === true, history.historyWatermark, undefined, freshLineageTail);
          replayPendingAttachEvents(history.messages);
        }
      });
    });
    if (!history) clearPendingAttach();
    markBoot("launch:readyPublished");
    reportSessionFile();
    const untouchedEmptyDraft = !preserveRows && (first.messageCount ?? 0) === 0 && (history?.messages.length ?? 0) === 0;
    if (!untouchedEmptyDraft) requestPrewarm(cwd, effectiveAgentId);
    void refreshStats();
  }

  /** What the open session supports: models, commands, levels, the lists around it. */
  async function finishLaunch(catalog: Promise<void>) {
    const listCwd = projectCwdOf(cwd, currentDaemonSession());
    await Promise.all([
      catalog,
      refreshCommands(),
      refreshAllWorkspaceSessions([listCwd]),
      refreshCredentials(),
      refreshGitWorkspace(cwd),
    ]);
    if (mine !== generation) return;
    await Promise.all([refreshState(), refreshLevels(), refreshStats()]);
  }

  async function failLaunch(failure: unknown) {
    if (mine !== generation) return;
    closeActive();
    // A process that ended while starting has said why already (`routeExit`): once is enough.
    if (phase().name === "failed") return;
    const error = failure instanceof DaemonError && failure.detail?.code === "pi_too_old" ? piTooOldError(failure.detail) : failure;
    const agentTitle = spec?.name ?? "Pi";
    const detail = error instanceof SidecarError ? error.hint : message(error);
    // On cold boot, `refreshAgents()` probes installed harnesses alongside the first launch.
    // Wait for that probe before surfacing a missing-CLI error so an untouched fresh session
    // can auto-heal onto an installed agent without flashing a false failure screen.
    if (!agentsProbed && inFlightAgentProbe && !reopen && !daemonId && isAgentNotInstalledFailure(spec, detail, false)) {
      await inFlightAgentProbe;
      if (mine !== generation) return;
    }
    const currentSpec = availableAgentsById().get(effectiveAgentId) ?? spec;
    const notInstalled = isAgentNotInstalledFailure(currentSpec, detail, agentsProbed);
    const title =
      error instanceof SidecarError
        ? error.message
        : notInstalled
          ? effectiveAgentId === "pi"
            ? tr("Pi CLI isn't installed", "Pi CLI 未安装")
            : tf("{name} isn't installed", "{name} 未安装", { name: agentTitle })
          : tf("{agentTitle} could not start", "{agentTitle} 无法启动", { agentTitle });
    phase.set({ name: "failed", title, detail });
    toast("error", isMobile() ? humanizeMobileError(error, title) : detail ? `${title} — ${detail}` : title);
  }
}

/**
 * Attaches to a daemon session for `agentId` in `cwd` — the daemon spawns its
 * process on first attach (and switches it to `reopen`'s session file before
 * answering) — and makes it the open agent, not yet asked anything.
 * `undefined` when another start overtook this one (`mine`).
 */
async function connect(
  cwd: string,
  agentId: string,
  mine: number,
  reopen?: string,
  daemonId?: string,
  freshDaemonRecord = false,
  lineageOptions?: {
    continueFrom?: { sessionId?: string; file?: string; agentId?: string; agentName?: string };
    lineage?: SessionLineageSegment[];
  },
): Promise<PiClient | undefined> {
  markBoot("connect:start");
  const spec = agents().find((a) => a.id === agentId);
  const driver = spec?.driver ?? (agentId === "pi" ? "pi" : "acp");
  const agentLabel = spec?.name ?? "Pi";
  const daemon = await ensureDaemon();
  markBoot("connect:daemon");
  if (mine !== generation) return undefined;
  if (!daemon) throw new Error(tr("The session daemon is not running", "会话守护进程未运行"));
  const customCfg = storedCustomAgents().find((c) => c.id === agentId);
  const override = storedAgentOverrides()[agentId];
  // A session the daemon already holds is found again by its registry id; its file matches too.
  const rootCwd = projectCwdOf(cwd, daemonId ? daemonSessionOfId(daemonId) : daemonSessionByFile(reopen));
  const known = reopen
    ? (sessions().find((s) => s.path === reopen) ??
       (sessionsByWorkspace()[rootCwd] ?? []).find((s) => s.path === reopen) ??
       (sessionsByWorkspace()[cwd] ?? []).find((s) => s.path === reopen))
    : undefined;
  const targetId = daemonId ?? daemonSessionByFile(reopen)?.id;
  const priorHeld = targetId ? daemonSessionOfId(targetId) : undefined;
  const wasFailedUntitledZombie = Boolean(
    priorHeld &&
      !priorHeld.file &&
      !isDaemonTaskSession(priorHeld) &&
      (!priorHeld.title || priorHeld.title === "New session") &&
      (priorHeld.status === "failed" || priorHeld.status === "interrupted"),
  );
  const attachTag = `ui-${mine}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  pendingAttachTags.set(mine, { daemon, tag: attachTag });
  if (cancelledLifecycleGenerations.has(mine)) watchCancelledLifecycleAttach(mine);
  let attached: Awaited<ReturnType<DaemonClient["attach"]>>;
  try {
    attached = await daemon.attach({
      id: targetId,
      file: reopen,
      fresh: freshDaemonRecord,
      attachTag,
      title: known ? sessionDisplayTitle(known, "") : undefined,
      cwd,
      agentId,
      agentName: spec?.name ?? agentId,
      driver,
      runtimeMode: currentRuntimeMode(),
      binaryPath: override?.binaryPath,
      extraArgs: override?.extraArgs,
      customAgent: customCfg,
      initialChoice: !reopen && !targetId ? storedSessionChoice(agentId) : undefined,
      ...(lineageOptions?.continueFrom ? { continueFrom: lineageOptions.continueFrom } : {}),
      ...(lineageOptions?.lineage?.length ? { lineage: lineageOptions.lineage } : {}),
    });
  } finally {
    pendingAttachTags.delete(mine);
  }
  markBoot("connect:attached");
  const { transport, session } = attached;

  if (mine !== generation) {
    transport.kill();
    if (cancelledLifecycleGenerations.delete(mine)) {
      void daemon.stopTree(session.id, { force: true }).catch(() => undefined);
    }
    return undefined;
  }
  if (wasFailedUntitledZombie) recoveredZombieIds.add(session.id);
  const settledSession =
    session.status === "failed" || session.status === "interrupted"
      ? { ...session, status: "idle" as const, error: undefined }
      : session;
  let started: PiClient | undefined;
  const replay = new AttachReplay(attached.liveReplayOverflowed);
  started = new PiClient(transport, {
    onEvent: (event) => routeEvent(started, event),
    onResponse: (record) => {
      if (pendingAttach && started === pendingAttach.client) pendingAttach.replay.response(record);
    },
    onUiRequest: (ui) => routeUiRequest(started, ui),
    onExit: (exit, stderr) => routeExit(started, exit, stderr, agentLabel),
  });
  client = started;
  pendingAttach = { client: started, replay };
  clientDaemonId.set(started, settledSession.id);
  primaryPersonaId = settledSession.persona ? (settledSession.personaId ?? "default") : undefined;
  batch(() => {
    if (settledSession !== session || !daemonSessionOfId(settledSession.id) || settledSession.lineage?.length) {
      upsertDaemonSession(settledSession);
    }
    openDaemonId.set(settledSession.id);
    currentRuntimeMode.set(settledSession.runtimeMode);
    if (settledSession.agentId && settledSession.agentId !== currentAgentId()) currentAgentId.set(settledSession.agentId);
  });
  return started;
}

/**
 * Starts the open agent again under its session after its process went away
 * on its own (`routeExit`), on any engine. Nothing on screen changes for it:
 * the conversation, the draft and the pickers stay, commands sent meanwhile
 * wait (`request`), and the session's file is opened again in the new
 * process. Only a run that was cut short is said — it cannot be resumed — and
 * the conversation is then what the session has on file.
 */
function revive(agentLabel: string, cutShort: boolean, lost: Extract<Phase, { name: "failed" }>) {
  const mine = ++generation;
  const cwd = workspace();
  const agentId = currentAgentId();
  const known = state();
  const file = known?.sessionFile && ((known.messageCount ?? 0) > 0 || transcript.rows().length > 0) ? known.sessionFile : undefined;
  // What the process took with it: its run, its queue, the prompts and lines its extensions had up.
  batch(() => {
    running.set(false);
    bashRunning.set(false);
    activity.set({ kind: "idle" });
    queue.set({ steering: [], followUp: [] });
    dialogs.set([]);
    statuses.set({});
    widgets.set({});
    if (known) state.set({ ...known, isStreaming: false, isCompacting: false });
  });
  bashRequestId = undefined;
  stopAsked = false;

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  reopening = gate;
  const open = () => {
    if (reopening === gate) reopening = undefined;
    release();
  };

  const work = (async () => {
    let started: PiClient | undefined;
    try {
      started = await connect(cwd, agentId, mine, file, openDaemonId());
      if (!started) return;
      await withStartupTimeout(started.request("get_state"), agentLabel);
      if (mine !== generation) return;
      const retry = autoRetryChoice();
      if (retry !== undefined) started.request("set_auto_retry", { enabled: retry }).catch(() => undefined);
      const [next, history] = await Promise.all([
        withStartupTimeout(started.request("get_state"), agentLabel),
        withStartupTimeout(displayHistory(started, agentId), agentLabel),
      ]);
      if (mine !== generation) return;
      state.set(next);
      const heldStatus = currentDaemonSession()?.status;
      const sessionWorking = Boolean(next.isStreaming) || heldStatus === "working" || heldStatus === "blocked";
      if (sessionWorking && !running()) {
        runStartedAt.set(Date.now());
        running.set(true);
        if (activity().kind === "idle") activity.set(daemonActivityOf(currentDaemonSession()));
      }
      const reviveLineageTail = !ahead
        ? await prepareLineageForHistory(currentDaemonSession(), history.messages, history.truncatedHead === true, transcript)
        : undefined;
      if (mine !== generation) return;
      withHydration(() => {
        batch(() => {
          if (!ahead) {
            const held = currentDaemonSession();
            const targetPersona = held ? Boolean(held.persona) : isPersonaSession();
            const fresh = new Transcript(() => activeLanguage(), { persona: () => (held ? Boolean(held.persona) : targetPersona) });
            fresh.load(history.messages, sessionWorking);
            setHistoryWindow(fresh, history.messages, history.truncatedHead);
            const reusableLineage = !history.truncatedHead ? extractReusableLineagePrefix(transcript, held?.lineage) : undefined;
            if (reusableLineage) {
              fresh.prependRows(reusableLineage.prefixRows);
              setLineageCursor(fresh, reusableLineage.cursor);
              fresh.earlierAvailable = lineageCursorHasMore(reusableLineage.cursor);
              noteEarlierHistoryChanged(fresh);
              fresh.adopt(transcript.rows());
            } else {
              const overlap = preserveHydratedHistory(transcript, fresh);
              if (!overlap.preserved && reviveLineageTail) {
                if (reviveLineageTail.rows.length) {
                  fresh.prependRows(reviveLineageTail.rows);
                  fresh.adopt(transcript.rows());
                }
                setLineageCursor(fresh, reviveLineageTail.cursor);
                if (reviveLineageTail.hasMore || history.truncatedHead) {
                  fresh.earlierAvailable = true;
                  noteEarlierHistoryChanged(fresh);
                }
              }
            }
            tailHeadOffset(transcript, history.historyWatermark);
            if (sessionWorking || next.sessionFile !== file || transcript.hasUnconfirmedUser() || fresh.earlierAvailable !== transcript.earlierAvailable || !sameVisualRows(fresh.rows(), transcript.rows())) {
              // The session opened again is the conversation on screen: the reader's folds stay on it.
              if (next.sessionFile === file) {
                succeed(transcript, fresh, tr("Process restarted before delivery.", "进程重启，消息未送达。"));
              }
              transcript = fresh;
              shownVersion = -1;
              markTranscriptSeen(true);
              flush();
              reconcileTick.update((n) => n + 1);
              landed.update((n) => n + 1);
              scrollToEnd.set(0);
            }
            if (history.historyWatermark) transcriptWatermarks.set(transcript, history.historyWatermark);
          }
          replayPendingAttachEvents(history.messages);
        });
      });
      open();
      if (cutShort) {
        toast(
          "warning",
          isMobile()
            ? tf("{agentLabel} stopped and was restarted.", "{agentLabel} 已中断，并自动重启。", {"agentLabel": agentLabel})
            : tf("{agentLabel} stopped mid-run and was restarted. The run was cut short.", "{agentLabel} 在运行中途退出，已自动重启。本次运行被中断。", {"agentLabel": agentLabel}),
        );
      }
      await Promise.all([refreshModels(), refreshCommands(), refreshLevels(), refreshStats()]);
      if (mine !== generation) return;
      // A session with nothing in it yet is a fresh one in the new process: the reader's picks go back on it.
      if (!file) await applySessionChoices();
      refreshSessions(cwd);
      void refreshGitWorkspace(cwd);
    } catch (error) {
      if (mine !== generation) return;
      // The new process going away in its turn is `routeExit`'s to answer: it tries once more, or says so.
      if (started?.closed) return;
      // It could not be started, or does not answer: nothing is coming back, and the screen says so.
      closeActive();
      const title = error instanceof SidecarError ? error.message : lost.title;
      const detail = error instanceof SidecarError ? error.hint : message(error);
      phase.set({ name: "failed", title, detail });
      toast("error", isMobile() ? humanizeMobileError(error, title) : detail ? `${title} — ${detail}` : title);
    } finally {
      open();
    }
  })();
  const whole = work.finally(() => {
    if (revival === whole) {
      revival = undefined;
      reviving.set(false);
    }
  });
  revival = whole;
  reviving.set(true);
  return whole;
}

/**
 * Replaces one daemon-owned personal-agent session with a fresh session on
 * another engine. Explicit choices are remembered before launch and ride on
 * the replacement request, so engine + model + thinking + modelConfigs are
 * applied as one atomic restart. Returns the replacement and the Portable
 * Handoff context the caller should prepend to its next outgoing prompt.
 */
export async function replacePersonalAgentSession(options: {
  pip: DaemonSession;
  nextAgentId: string;
  explicitChoice?: { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel; modelConfigs?: Record<string, string | boolean> };
  previousRows: Row[];
  fromAgentName: string;
  toAgentName: string;
}): Promise<{ session: DaemonSession; handoff?: { fromAgent: string; toAgent: string; context: string } } | undefined> {
  const daemon = await ensureDaemon();
  if (!daemon) return undefined;
  const { pip, nextAgentId, explicitChoice, previousRows, fromAgentName, toAgentName } = options;
  const personaId = pip.personaId ?? "default";
  if (explicitChoice) rememberPersonaAgentChoice(personaId, nextAgentId, explicitChoice);
  const choice = storedPersonaAgentChoice(personaId, nextAgentId);
  const handoff = buildPortableHandoff({ rows: previousRows, fromAgentName, toAgentName });
  const session = await attempt(tr("Could not switch Pip's engine", "无法切换 Pip 引擎"), () => daemon.startSession({
    persona: true,
    replacePersona: pip.id,
    personaId,
    personaCoat: pip.coat,
    agentId: nextAgentId,
    model: choice?.model && `${choice.model.provider}/${choice.model.id}`,
    thinking: choice?.thinkingLevel,
    modelConfigs: choice?.modelConfigs,
    runtimeMode: pip.runtimeMode,
  }));
  if (!session) return undefined;
  rememberPersonaChoice(personaId, { agentId: nextAgentId });
  upsertDaemonSession(session);
  return {
    session,
    handoff: handoff.formattedContext ? { fromAgent: fromAgentName, toAgent: toAgentName, context: handoff.formattedContext } : undefined,
  };
}

/**
 * Switches the active coding agent harness (e.g. `Pi` → `Claude Code` or `Codex`).
 * When the current conversation already has messages, builds a token-budgeted
 * Portable Context Handoff (`agents/handoff.ts`) so the new agent seamlessly
 * continues the conversation with intact context!
 */
export async function switchAgentHarness(nextAgentId: string, explicitChoice?: { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel; modelConfigs?: Record<string, string | boolean> }) {
  if (nextAgentId === currentAgentId() && phase().name === "ready") return;
  const target = agents().find((a) => a.id === nextAgentId);
  if (!target) return;
  if (!target.available) {
    toast("warning", tf("{name} is not installed yet. Configure it in Settings → Agents.", "{name} 尚未安装，请在「设置 → 智能体」中查看配置。", {"name": target.name}));
    showSettings("agents");
    return;
  }

  const pip = currentDaemonSession();
  if (pip?.persona) {
    const prefSpec = availableAgentsById().get(preferredAgentId());
    if (!prefSpec || !isAgentUsable(prefSpec)) {
      setPreferredAgentId(nextAgentId);
    }
    // A switch already under way goes first: the pick is the change after it, not one thrown away.
    if (busy()) await waitForChange();
    const previousRows = rows();
    const previousTranscript = transcript;
    const previousName = activeAgent().name;
    const previousAgentId = pip.agentId;
    busy.set(true);
    try {
      closeActive();
      const replacement = await replacePersonalAgentSession({
        pip,
        nextAgentId,
        explicitChoice,
        previousRows,
        fromAgentName: previousName,
        toAgentName: target.name,
      });
      if (!replacement) {
        await start(pip.cwd, pip.file, pip.agentId, undefined, pip.id);
        return;
      }
      const session = replacement.session;
      pendingHandoff.set(replacement.handoff);
      await start(session.cwd, undefined, nextAgentId, previousRows.length ? {
        previousRows,
        previousTranscript,
        previousAgentId,
        previousAgentName: previousName,
        nextAgentId,
        nextAgentName: target.name,
        lineage: session.lineage,
        handoffTitle: tf("Switched agent from {previousName} to {name}", "已从 {previousName} 切换至 {name}", {"previousName": previousName, "name": target.name}),
        handoffDetail: "",
      } : undefined, session.id);
      focusComposer();
    } finally {
      busy.set(false);
    }
    return;
  }

  // A coding-session switch honors the picker's explicit engine + model +
  // thinking + config picks the same way a Super Agent replacement does: they
  // are remembered before launch so the fresh session boots on them, not on
  // the engine's defaults.
  if (explicitChoice) rememberSessionChoice(nextAgentId, explicitChoice);
  const prevDaemon = currentDaemonSession();
  const prevFile = state()?.sessionFile ?? prevDaemon?.file;
  const prevAgentId = currentAgentId();
  const prevName = activeAgent().name;
  const prevTranscript = transcript;
  const currentRows = rows();
  const hasConversation = currentRows.some((r) => r.kind === "user" || r.kind === "text") || Boolean(prevDaemon?.lineage?.length);
  let preserve: PreserveRowsSpec | undefined;
  if (hasConversation) {
    const handoff = buildPortableHandoff({ rows: currentRows, fromAgentName: prevName, toAgentName: target.name });
    pendingHandoff.set(handoff.formattedContext ? { fromAgent: prevName, toAgent: target.name, context: handoff.formattedContext } : undefined);
    preserve = {
      previousRows: currentRows,
      previousTranscript: prevTranscript,
      previousAgentId: prevAgentId,
      previousAgentName: prevName,
      nextAgentId,
      nextAgentName: target.name,
      continueFrom: {
        sessionId: prevDaemon?.id,
        file: prevFile,
        agentId: prevAgentId,
        agentName: prevName,
      },
      lineage: prevDaemon?.lineage,
      handoffTitle: tf("Switched agent from {prevName} to {name}", "已从 {prevName} 切换至 {name}", {"prevName": prevName, "name": target.name}),
      handoffDetail: "",
    };
  } else {
    pendingHandoff.set(undefined);
  }
  setPreferredAgentId(nextAgentId);
  await start(workspace() || lastProject(), undefined, nextAgentId, preserve);
  focusComposer();
}

/** Updates the default runtime permission mode for newly created sessions (`Settings → Sessions`). */
export function updatePreferredRuntimeMode(mode: RuntimeMode) {
  setPreferredRuntimeMode(mode);
  const ds = currentDaemonSession();
  const isUntouchedTopDraft =
    !ds?.parentId &&
    ds?.initiator !== "external" &&
    !rows().length &&
    !(state()?.messageCount) &&
    !running() &&
    !bashRunning();
  if (isUntouchedTopDraft) {
    void changeRuntimeMode(mode);
  }
}

/** Changes the active session's runtime permission mode (`Supervised` / `Auto-edit` / `Full access`), clamped to its ancestor ceiling. */
export async function changeRuntimeMode(mode: RuntimeMode) {
  const ceiling = currentRuntimeCeiling();
  const effective: RuntimeMode = runtimeModeRank(mode) > runtimeModeRank(ceiling) ? ceiling : mode;
  const previous = currentRuntimeMode();
  currentRuntimeMode.set(effective);
  const did = openDaemonId();
  // The daemon's record first: it is the ceiling children and raw writes are clamped to.
  if (did) daemonClient?.setRuntimeMode(did, effective);
  if (phase().name === "ready" && client) {
    try {
      if (currentAgentId() === "pi") {
        // Update Pi's injected extension runtime mode live via slash command
        await request("prompt", { message: `/pipi-runtime-mode ${effective}` });
      } else {
        await (client as unknown as { request(t: string, a: Record<string, unknown>): Promise<unknown> }).request("set_runtime_mode", { mode: effective });
      }
    } catch (error) {
      // The pick was optimistic: a session that refused it is put back as it was.
      currentRuntimeMode.set(previous);
      toast(
        "error",
        isMobile()
          ? humanizeMobileError(error, tr("Could not change the permission mode", "无法更改权限模式"))
          : `${tr("Could not change the permission mode", "无法更改权限模式")}: ${message(error)}`,
      );
    }
  }
}

/** Starts the current agent again in the same folder, returning to the session that was open. */
export function restartPi() {
  const file = state()?.sessionFile;
  const keep = file && (state()?.messageCount ?? 0) > 0 ? file : heading()?.file;
  busy.set(false);
  pendingHandoff.set(undefined);
  // The reader's own restart is a new start: what went wrong before does not count against it.
  lostAt = [];
  // A restart ends the process — a mere attach would adopt the live one. Let go of it before the kill,
  // so the exit that lands back is a detach the store asked for, not a death to revive.
  const did = openDaemonId();
  closeActive();
  if (did) quietSessions.add(did);
  const gone = did ? daemonClient?.killSession(did).catch(() => undefined) : undefined;
  if (gone) return gone.then(() => start(workspace(), keep, currentAgentId()));
  return start(workspace(), keep, currentAgentId());
}

/** Moves the app to another folder (or an isolated Git worktree), optionally opening `sessionPath` right away. */
export async function openWorkspace(path: string, sessionPath?: string, sessionAgentId?: string, registerWorkspace = false) {
  const held = daemonSessionByFile(sessionPath);
  const projectCwd = projectCwdOf(path, held);
  if (!sessionPath && isWorkspaceCollapsed(projectCwd)) {
    setGroupCollapsed("recents", false);
  }
  markSessionRead(sessionPath);
  if (path === workspace() && phase().name === "ready" && !isSwitching()) {
    adoptProject(projectCwd, registerWorkspace);
    if (sessionPath) {
      await openSession(sessionPath, undefined, sessionAgentId);
    } else {
      setViewChat();
      focusComposer();
    }
    return;
  }
  pendingHandoff.set(undefined);
  setViewChat();
  const resolvedAgentId =
    sessionAgentId ??
    held?.agentId ??
    findKnownSessionSummary(sessionPath)?.agentId ??
    (sessionPath?.endsWith(".pipi-agent.jsonl") ? await savedExternalAgent(sessionPath) : sessionPath ? "pi" : agentIdForNewSession());
  if (registerWorkspace) adoptProject(projectCwd, true);
  if (mustDetachOnSwitch()) return switchInto(path, sessionPath, resolvedAgentId, held?.id);
  await start(path, sessionPath, resolvedAgentId, undefined, held?.id, false, registerWorkspace);
}

/** Starts a fresh session in `cwd`, switching to that project first when needed. */
export async function newSessionInWorkspace(cwd: string, agentId?: string) {
  if (isWorkspaceCollapsed(cwd)) {
    setGroupCollapsed("recents", false);
  }
  const targetAgentId = agentId ?? agentIdForNewSession();
  if (cwd === workspace() && phase().name === "ready" && targetAgentId === currentAgentId()) {
    return newSession(agentId);
  }
  pendingHandoff.set(undefined);
  setViewChat();
  if (mustDetachOnSwitch()) return switchInto(cwd, undefined, targetAgentId);
  await start(cwd, undefined, targetAgentId);
  focusComposer();
}

/** Removes a project folder from the sidebar; switches to another project if it was active. */
export async function closeWorkspace(cwd: string) {
  const remaining = recentWorkspaces().filter((p) => p !== cwd);
  forgetWorkspace(cwd);
  backend().notifyWorkspace?.(cwd, false);
  if (cwd === workspace()) {
    pendingHandoff.set(undefined);
    const next = remaining[0] ?? backend().home();
    const targetAgentId = agentIdForNewSession();
    if (mustDetachOnSwitch()) await switchInto(next, undefined, targetAgentId);
    else await start(next, undefined, targetAgentId);
  }
  // Closing a project stops whatever it left running off screen, and drops its list.
  for (const known of daemonSessionList()) {
    if (known.cwd !== cwd || !known.loaded) continue;
    quietKill(known.id);
  }
  if (!Object.values(archivedSessions()).some((m) => m.cwd === cwd)) {
    sessionsByWorkspace.update((all) => {
      const next = { ...all };
      delete next[cwd];
      return next;
    });
  }
}

/** Creates a fresh Git worktree branch and switches the workspace into it. */
export async function createAndOpenWorktree(label = "session") {
  const createFn = backend().createWorktree;
  if (!createFn) {
    return void toast(
      "warning",
      isMobile() ? tr("Independent workspaces are not available here.", "当前环境不支持独立工作区。") : tr("Worktrees are not available here.", "当前环境不支持 Git 工作树。"),
    );
  }
  const wt = await attempt(tr("Could not create worktree", "无法创建 Git 工作树"), () => createFn(workspace(), label));
  if (!wt) return;
  toast(
    "success",
    isMobile()
      ? tr("Switched to an independent workspace.", "已切换到独立工作区。")
      : tf("Switched to isolated worktree {branch}", "已切换至独立工作树分支 {branch}", {"branch": wt.branch}),
  );
  await openWorkspace(wt.path);
}

/**
 * Runs a desktop pick; resolves `undefined` on cancel, and toasts the one
 * failure worth naming — a Linux box with neither zenity nor kdialog, where
 * the panel silently cannot appear.
 */
async function pickOrToast(pick: Promise<string | undefined>): Promise<string | undefined> {
  try {
    return await pick;
  } catch (error) {
    if (error instanceof NoPickerError) {
      toast(
        "warning",
        tr("No file picker found — install zenity or kdialog to choose files.", "找不到文件选择器——请安装 zenity 或 kdialog。"),
      );
      return undefined;
    }
    throw error;
  }
}

/** Asks for a folder with the system's panel, and opens it. */
export async function chooseWorkspace() {
  const path = await pickOrToast(backend().pickFolder(tr("Choose a folder to work in", "选择工作文件夹")));
  if (path) {
    setWorkspaceCollapsed(path, false);
    const isNew = !recentWorkspaces().includes(path);
    await openWorkspace(path, undefined, undefined, true);
    if (isNew) backend().notifyWorkspace?.(path, true);
  }
}

// ── Comparing Agents (the user sends one task to several harnesses) ─────────

export function setCompareOpen(open: boolean) {
  if (open) openCompareStage();
  else if (view().name === "compare") leaveStage();
}

/** Opens global Settings → Memory (compatibility entry point for per-persona memory links). */
export function openPersonaMemory(_personaId = "default") {
  showSettings("memory");
}

export function closePersonaMemory() {
  const v = view();
  if (v.name === "settings" && v.section === "memory") leaveStage();
}

/** Compatibility entry point for the old identity panel: opens the single-page Super Agent details view. */
export function openPersonaPanel(personaId?: string) {
  openAgentSpace(personaId ?? activePersonaId() ?? "default");
}

/**
 * Sends one task to several agent harnesses at once: each gets a daemon
 * session of its own (in an isolated Git worktree when asked and possible),
 * nested under the session on screen. The daemon runs them; their answers
 * mark the sidebar rows unread — the app's streams stay unattached.
 */
export async function launchCompareSessions(options: {
  prompt: string;
  agentIds: string[];
  isolation?: WorkspaceIsolation;
}) {
  const promptText = options.prompt.trim();
  if (!promptText || options.agentIds.length === 0) return;
  const daemon = await ensureDaemon();
  if (!daemon) {
    toast(
      "error",
      isMobile() ? tr("The computer's background service is unavailable. Try again later.", "电脑上的后台服务暂不可用，请稍后重试。") : tr("The session daemon is unavailable.", "会话守护进程不可用。"),
    );
    return;
  }
  const isolation: WorkspaceIsolation =
    options.isolation ?? (worktreeIsolationDefault() && gitInfo().isGitRepo ? "worktree" : "shared");

  const ceiling = currentRuntimeCeiling();
  const effectiveMode: RuntimeMode =
    runtimeModeRank(currentRuntimeMode()) > runtimeModeRank(ceiling) ? ceiling : currentRuntimeMode();
  // Pip's notes hold no project: from Pip, the runs go to the latest project, on their own rows.
  const fromPip = Boolean(currentDaemonSession()?.persona);

  await Promise.all(
    options.agentIds.map((agentId) =>
      attempt(tf("Failed on {agentId}", "{agentId} 启动失败", {"agentId": agentId}), async () => {
        const spec = agents().find((a) => a.id === agentId);
        await daemon.startSession({
          title: `${spec?.name ?? agentId} · ${promptText.slice(0, 40)}`,
          agentId,
          cwd: fromPip ? workCwd() : workspace(),
          message: promptText,
          parentId: fromPip ? undefined : openDaemonId(),
          runtimeMode: effectiveMode,
          worktree: isolation === "worktree" && gitInfo().isGitRepo,
        });
      }),
    ),
  );
}

// ── Custom ACP Agents & Overrides Management ────────────────────────────────

/**
 * The official ACP registry, read lazily the first time the person opens its
 * browser in Settings. The daemon (or its one-shot helper) does the fetch: the
 * UI renderer has no network by design. `refresh` skips the daemon's TTL.
 */
export async function fetchAcpRegistry(options: { refresh?: boolean } = {}): Promise<AcpRegistryResult> {
  const read = backend().acpRegistry;
  if (!read) return { ok: false, error: tr("The ACP registry is unavailable.", "ACP 注册表不可用。") };
  try {
    return await read(options);
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

export async function saveCustomAgent(config: CustomAgentConfig) {
  addCustomAgentPref(config);
  await refreshAgents();
  toast("success", tf("Added custom agent \"{name}\".", "已添加自定义智能体「{name}」。", {"name": config.name}));
}

export async function deleteCustomAgent(agentId: string) {
  removeCustomAgentPref(agentId);
  await refreshAgents();
  if (currentAgentId() === agentId) {
    await switchAgentHarness(resolveFallbackAgent(availableAgents(), preferredAgentId()));
  }
}

export async function updateAgentOverride(agentId: string, override: AgentOverride) {
  const prev = storedAgentOverrides()[agentId];
  setAgentOverride(agentId, { ...prev, ...override });
  await refreshAgents();
  if (currentAgentId() === agentId && override.enabled === false) {
    await switchAgentHarness(resolveFallbackAgent(availableAgents(), preferredAgentId()));
    return;
  }
  if (currentAgentId() === agentId && phase().name === "ready" && (override.binaryPath !== prev?.binaryPath || JSON.stringify(override.extraArgs) !== JSON.stringify(prev?.extraArgs))) {
    await restartPi();
  }
}

export async function resetAgentOverride(agentId: string) {
  const prev = storedAgentOverrides()[agentId];
  setAgentOverride(agentId, prev?.enabled === false ? { enabled: false } : {});
  await refreshAgents();
  if (currentAgentId() === agentId && phase().name === "ready") {
    await restartPi();
  }
}

export async function saveAgentApiKey(agentId: string, key: string) {
  const saved = await attempt(tr("Could not save API key", "无法保存 API 密钥"), async () => {
    await backend().saveApiKey(`agent:${agentId}`, key);
    return true;
  });
  if (!saved) return false;
  await Promise.all([refreshCredentials(), refreshAgents()]);
  if (currentAgentId() === agentId && phase().name === "ready") {
    await restartPi();
  }
  const label = agents().find((a) => a.id === agentId)?.name ?? agentId;
  toast("success", tf("Saved API key for {label}.", "已保存 {label} 的 API 密钥。", {"label": label}));
  return true;
}

export async function removeAgentApiKey(agentId: string) {
  const removed = await attempt(tr("Could not remove API key", "无法移除 API 密钥"), async () => {
    await backend().removeCredential(`agent:${agentId}`);
    return true;
  });
  if (!removed) return;
  modelsByAgent.delete(agentId);
  levelsByAgent.delete(agentId);
  daemonClient?.clearCatalog(agentId);
  await Promise.all([refreshCredentials(), refreshAgents()]);
  if (currentAgentId() === agentId && phase().name === "ready") {
    await restartPi();
  }
}

// ── Reading Active Agent's State ────────────────────────────────────────────

async function refreshState() {
  const source = client;
  const mine = generation;
  const next = await request("get_state");
  if (source !== client || mine !== generation) return undefined;
  state.set(next);
  rememberSessionModel(currentAgentId(), { model: next.model, thinkingLevel: next.thinkingLevel });
  if (Array.isArray(next.modelConfigs) && next.modelConfigs.length > 0) {
    cacheAgentModelConfigs(currentAgentId(), next.modelConfigs);
  }
  if (next.sessionFile) reportSessionFile();
  // A session the daemon kept working — reopened or revived — says so through its state, not an `agent_start` the attach missed.
  const heldStatus = currentDaemonSession()?.status;
  if ((next.isStreaming || heldStatus === "working" || heldStatus === "blocked") && !running()) {
    runStartedAt.set(Date.now());
    running.set(true);
    if (activity().kind === "idle") activity.set({ kind: "thinking" });
  }
  if (next.historyWatermark && !ahead && pendingAttach?.client !== source) {
    transcriptWatermarks.set(transcript, next.historyWatermark);
  }
  return next;
}

async function refreshModels(agentId = currentAgentId()) {
  const source = client;
  const mine = generation;
  try {
    const list = (await request("get_available_models")).models;
    if (source !== client || mine !== generation) return;
    models.set(list);
    cacheAgentModels(agentId, list);
  } catch {
    if (source === client && mine === generation) models.set([]);
  }
}

async function refreshLevels(agentId = currentAgentId()) {
  try {
    const next = (await request("get_available_thinking_levels")).levels;
    levels.set(next);
    cacheAgentThinkingLevels(agentId, next);
  } catch {
    levels.set(["off"]);
  }
}

async function refreshStats() {
  try {
    stats.set(await request("get_session_stats"));
  } catch {
    stats.set(undefined);
  }
}

/** Re-scans every saved session for the Usage settings page. */
export async function refreshUsageStats() {
  try {
    usage.set((await backend().usageStats?.()) ?? EMPTY_USAGE);
  } catch (error) {
    if (!isMobile()) toast("warning", `${tr("Could not read usage statistics", "无法读取用量统计")}: ${message(error)}`);
  } finally {
    usageLoaded.set(true);
  }
}

/** The agent's own commands (`get_commands`); pipi's are `appCommands`, there whatever the agent answers. */
async function refreshCommands() {
  try {
    commands.set((await request("get_commands")).commands ?? []);
  } catch {
    commands.set([]);
  }
}

const DAY_MS = 86_400_000;

/**
 * Archives inactive conversations older than `autoArchiveDays` (the rule:
 * running and currently open conversations are never auto-archived).
 */
export function applyAutoArchive(now = Date.now()) {
  const days = autoArchiveDays();
  if (days <= 0) return;
  const cutoff = now - days * DAY_MS;
  const openFile = state()?.sessionFile;
  const candidates: { path: string; cwd: string }[] = [];
  const scan = (cwd: string, list: readonly SessionSummary[]) => {
    for (const s of list) {
      if (!s.path || isSessionArchived(s.path)) continue;
      if (s.path === openFile || isSessionRunning(s.path)) continue;
      if (s.modified > 0 && s.modified < cutoff) {
        candidates.push({ path: s.path, cwd });
      }
    }
  };
  const activeCwd = workspace();
  if (activeCwd) scan(activeCwd, sessions());
  for (const [cwd, list] of Object.entries(sessionsByWorkspace())) {
    if (cwd === activeCwd) continue;
    scan(cwd, list);
  }
  if (candidates.length > 0) {
    archiveSessionsBatch(candidates);
  }
}

export function updateAutoArchiveDays(days: AutoArchiveDays) {
  setAutoArchiveDays(days);
  if (days > 0) applyAutoArchive();
}

/** Marks a parked `visited` transcript dirty when a fresh workspace scan shows newer file metadata than its watermark, preserving its warm `conversationKey` baseline. */
function invalidateChangedVisited(item: SessionSummary, old: SessionSummary | undefined, openPath: string | undefined) {
  if (item.path === openPath || !old) return;
  if (old.modified === item.modified && old.messageCount === item.messageCount) return;
  const held = visited.get(item.path);
  if (!held) return;
  const wm = transcriptWatermarks.get(held);
  if (wm && wm.mtimeMs >= item.modified && wm.messageCount >= item.messageCount) return;
  dirtyVisitedFiles.add(item.path);
}

/** Reads the saved sessions of `cwd` once; `refreshSessions` owns coalescing callers above this. */
async function readSessions(cwd: string) {
  try {
    const found = await backend().listSessions(cwd);
    const prev = sessionsByWorkspace()[cwd];
    const reconciled = reconcileSessionList(prev, found);
    if (prev && reconciled !== prev) {
      const openPath = activeSessionFile();
      const prevByPath = new Map(prev.map((s) => [s.path, s]));
      for (const item of reconciled) {
        invalidateChangedVisited(item, prevByPath.get(item.path), openPath);
      }
    }
    if (reconciled !== prev) {
      batch(() => {
        sessionsByWorkspace.update((all) => ({ ...all, [cwd]: reconciled }));
        if (cwd === workspace() || cwd === activeProjectPath()) {
          const activeReconciled = reconcileSessionList(sessions(), reconciled);
          if (activeReconciled !== sessions()) sessions.set(activeReconciled);
        }
      });
    }
    if (reconciled !== prev || !prev) applyAutoArchive();
  } catch (error) {
    if (phase().name !== "failed" && !isMobile()) {
      toast("warning", `${tr("Could not list saved sessions", "无法读取历史会话列表")}: ${message(error)}`);
    }
  } finally {
    if (cwd === workspace() || cwd === activeProjectPath()) sessionsLoaded.set(true);
  }
}

const SESSION_REFRESH_TRAILING_MS = 150;

type SessionRefreshTrailing = {
  promise: Promise<void>;
  resolve: () => void;
  timer?: ReturnType<typeof setTimeout>;
  ready: boolean;
};

type SessionRefreshLane = {
  running?: Promise<void>;
  trailing?: SessionRefreshTrailing;
};

/** One scan lane per workspace: concurrent calls never spawn concurrent helpers, and calls that land during a scan get one trailing scan. */
const sessionRefreshLanes = new Map<string, SessionRefreshLane>();

function startSessionRefreshRun(cwd: string, lane: SessionRefreshLane): Promise<void> {
  const run = readSessions(cwd).then(
    () => undefined,
    () => undefined,
  );
  lane.running = run;
  void run.then(() => {
    if (lane.running === run) lane.running = undefined;
    const trailing = lane.trailing;
    if (trailing?.ready) startTrailingSessionRefresh(cwd, lane, trailing);
    if (!lane.running && !lane.trailing) sessionRefreshLanes.delete(cwd);
  });
  return run;
}

function startTrailingSessionRefresh(cwd: string, lane: SessionRefreshLane, trailing: SessionRefreshTrailing) {
  if (trailing.timer) {
    clearTimeout(trailing.timer);
    trailing.timer = undefined;
  }
  if (lane.trailing === trailing) lane.trailing = undefined;
  const run = startSessionRefreshRun(cwd, lane);
  void run.then(() => trailing.resolve());
}

function enqueueTrailingSessionRefresh(cwd: string, lane: SessionRefreshLane): Promise<void> {
  if (lane.trailing) return lane.trailing.promise;
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  const trailing: SessionRefreshTrailing = { promise, resolve, ready: false };
  lane.trailing = trailing;
  trailing.timer = setTimeout(() => {
    trailing.timer = undefined;
    trailing.ready = true;
    if (!lane.running) startTrailingSessionRefresh(cwd, lane, trailing);
  }, SESSION_REFRESH_TRAILING_MS);
  return promise;
}

/** Reads the saved sessions of `cwd` (defaults to the active workspace), coalesced per workspace. */
export function refreshSessions(cwd = activeProjectPath()): Promise<void> {
  if (!cwd) return Promise.resolve();
  let lane = sessionRefreshLanes.get(cwd);
  if (!lane) {
    lane = {};
    sessionRefreshLanes.set(cwd, lane);
  }
  if (lane.running) return enqueueTrailingSessionRefresh(cwd, lane);
  if (lane.trailing) return lane.trailing.promise;
  return enqueueTrailingSessionRefresh(cwd, lane);
}

/** Reads saved sessions across all open sidebar project folders (plus folders with archived sessions). */
export async function refreshAllWorkspaceSessions(extraCwds: string[] = []) {
  markBoot("sessions:refreshAllStart");
  const candidates = new Set([workspace(), activeProjectPath(), ...recentWorkspaces(), chatFolder()]);
  for (const { cwd } of Object.values(archivedSessions())) if (cwd) candidates.add(cwd);
  for (const cwd of extraCwds) candidates.add(cwd);
  const missing = missingWorkspacesSignal();
  // A vanished or scratch folder has no list worth scanning: its dead session
  // transcript folders must never re-enter `sessionsByWorkspace`.
  const cwds = [...candidates].filter((cwd) => cwd && !missing.has(cwd) && !isEphemeralWorkspacePath(cwd));
  if (!cwds.length) return;
  try {
    const b = backend();
    if (b.listWorkspaceSessions) {
      const batchMap = await b.listWorkspaceSessions(cwds);
      const prevMap = sessionsByWorkspace();
      const openPath = activeSessionFile();
      let mapChanged = false;
      const updates: Record<string, SessionSummary[]> = {};
      for (const [cwd, found] of Object.entries(batchMap)) {
        const prev = prevMap[cwd];
        const reconciled = reconcileSessionList(prev, found);
        if (prev && reconciled !== prev) {
          const prevByPath = new Map(prev.map((s) => [s.path, s]));
          for (const item of reconciled) {
            invalidateChangedVisited(item, prevByPath.get(item.path), openPath);
          }
        }
        if (reconciled !== prev) {
          updates[cwd] = reconciled;
          mapChanged = true;
        }
      }
      if (mapChanged) {
        batch(() => {
          sessionsByWorkspace.update((all) => ({ ...all, ...updates }));
          const active = workspace();
          if (active && batchMap[active]) {
            const activeNext = updates[active] ?? prevMap[active] ?? batchMap[active];
            const activeReconciled = reconcileSessionList(sessions(), activeNext);
            if (activeReconciled !== sessions()) sessions.set(activeReconciled);
          }
          sessionsLoaded.set(true);
        });
      }
      if (mapChanged) applyAutoArchive();
      markBoot("sessions:refreshAllEnd");
      return;
    }
    await Promise.all(cwds.map((cwd) => refreshSessions(cwd)));
    markBoot("sessions:refreshAllEnd");
  } catch (error) {
    if (phase().name !== "failed" && !isMobile()) {
      toast("warning", `${tr("Could not list workspace sessions", "无法读取各项目的会话列表")}: ${message(error)}`);
    }
  }
}

export async function refreshCredentials() {
  try {
    credentials.set(await backend().storedCredentials());
  } catch (error) {
    if (!isMobile()) toast("warning", `${tr("Could not read saved credentials", "无法读取已保存的凭据")}: ${message(error)}`);
  }
}

/** External bridges already return the full display stream, including their pending turn.
 * Native Pi's get_messages is model context; get_entries is the unabridged session tree. */
async function displayHistory(from: PiClient, agentId: string): Promise<{ messages: AgentMessage[]; truncatedHead?: boolean; historyWatermark?: HistoryWatermark }> {
  return readDisplayHistory(from, agentId, pendingAttach?.client === from ? pendingAttach.replay : undefined, DEFAULT_TAIL_TURNS);
}

/**
 * Loads the session the active agent has open: its state and messages land at
 * once; what its model supports follows in the background — an external engine
 * only knows it once its own session is negotiated, which a switch must not wait on.
 */
async function syncSession() {
  const source = client;
  if (!source) throw new PiError("history", tr("Agent is not running", "智能体未运行"));
  const attach = pendingAttach = { client: source, replay: new AttachReplay() };
  try {
    const [, history] = await Promise.all([refreshState(), displayHistory(source, currentAgentId())]);
    if (attach !== pendingAttach) return;
    const syncLineageTail = await prepareLineageForHistory(currentDaemonSession(), history.messages, history.truncatedHead === true, transcript);
    if (attach !== pendingAttach) return;
    landHistory(history.messages, history.truncatedHead === true, history.historyWatermark, undefined, syncLineageTail);
    replayPendingAttachEvents(history.messages);
  } finally {
    if (pendingAttach === attach) clearPendingAttach();
  }
  reportSessionFile();
  void refreshLevels();
  void refreshStats();
}

/** Model/thinking picks in the active session's preference scope: a persona's own when it is one, else the engine-wide pick. */
function currentSessionChoice() {
  const persona = activePersonaSession();
  if (persona) return storedPersonaAgentChoice(persona.personaId ?? "default", currentAgentId());
  return storedSessionChoice(currentAgentId());
}

/** Remembers a picker choice in the same scope `currentSessionChoice` reads. */
function rememberCurrentSessionChoice(patch: { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel; modelConfigs?: Record<string, string | boolean> }) {
  const persona = activePersonaSession();
  if (persona) rememberPersonaAgentChoice(persona.personaId ?? "default", currentAgentId(), patch);
  else rememberSessionChoice(currentAgentId(), patch);
}

/**
 * Re-applies the model and thinking depth the user last picked for the active
 * agent. A fresh session opens on the harness's own configured default (Pi on
 * `defaultModel`, external engines on whatever they advertise), so the user's
 * pick is put back the way `autoRetry` is — never on a reopened session, which
 * keeps the model its own history recorded.
 */
async function applySessionChoices(initialState?: SessionState, commit = true): Promise<SessionState | undefined> {
  const source = client;
  if (!source) return undefined;
  const choice = currentSessionChoice();
  // Compare against the fresh session's own state without flashing intermediate defaults on screen.
  let known = initialState ?? (await source.request("get_state").catch(() => undefined));
  if (client !== source) return undefined;
  const wantedModel = choice?.model;
  if (wantedModel) {
    const found =
      models().find((m) => m.id === wantedModel.id && m.provider === wantedModel.provider) ?? models().find((m) => m.id === wantedModel.id);
    if (found && (known?.model?.id !== found.id || known?.model?.provider !== found.provider)) {
      const chosen = await source.request("set_model", { provider: found.provider, modelId: found.id }).catch(() => undefined);
      if (client !== source) return undefined;
      if (chosen) {
        // ACP model changes can also alter advertised `modelConfigs` or clamped effort;
        // other drivers return the full chosen model directly without needing another `get_state`.
        known =
          activeAgent().driver === "acp"
            ? await source.request("get_state").catch(() => (known ? { ...known, model: chosen } : undefined))
            : known
              ? { ...known, model: chosen }
              : undefined;
      }
    }
  }
  // Engine-advertised model configs (ACP `model_config` knobs) apply the same
  // on a coding session as on a Super Agent: only ids the session itself
  // reports, and only when the current value differs.
  for (const [configId, value] of Object.entries(choice?.modelConfigs ?? {})) {
    if (!known?.modelConfigs?.some((cfg) => cfg.id === configId && cfg.currentValue !== value)) continue;
    if (client !== source) return undefined;
    await source.request("set_model_config", { configId, value });
    known = await source.request("get_state");
  }
  if (!commit) return known;
  await refreshLevels();
  if (client !== source) return undefined;
  const resolved = await applyThinkingChoice(known, false);
  if (resolved && client === source) state.set(resolved);
  return resolved;
}

async function applyThinkingChoice(known: SessionState | undefined, commit = true): Promise<SessionState | undefined> {
  const source = client;
  const wantedLevel = currentSessionChoice()?.thinkingLevel;
  if (!source || !wantedLevel || !known) return known;
  // `levels()` can predate a model pick applied moments ago: a non-reasoning
  // default advertises only ["off"] until the new model's levels are read.
  if (!isPersonaSession() && !levels().includes(wantedLevel)) {
    const fresh = await source.request("get_available_thinking_levels").catch(() => undefined) as { levels?: ThinkingLevel[] } | undefined;
    if (client !== source) return undefined;
    if (fresh?.levels?.length) levels.set(fresh.levels);
  }
  if ((!isPersonaSession() && !levels().includes(wantedLevel)) || wantedLevel === known.thinkingLevel) return known;
  await source.request("set_thinking_level", { level: wantedLevel }).catch(() => undefined);
  if (client !== source) return undefined;
  const next = isPersonaSession() ? await source.request("get_state") : { ...known, thinkingLevel: wantedLevel };
  if (client !== source) return undefined;
  if (commit && state()?.sessionId === known.sessionId) state.update((s) => s && { ...s, thinkingLevel: next.thinkingLevel });
  return next;
}

// ── Events from Active Agent ────────────────────────────────────────────────

function onEvent(event: SessionEvent, source?: PiClient, replayFrom?: Transcript) {
  // The session daemon replays a dialog's answer to the other attached screens: the copy this
  // screen still shows closes too, and a late answer of its own goes nowhere.
  const record = event as { type?: string; id?: string };
  if (record.type === "extension_ui_response" && typeof record.id === "string") {
    dialogs.update((list) => list.filter((dialog) => dialog.id !== record.id));
    return;
  }
  if (event.type === "commands_changed") {
    // The bridge learned the agent's own commands (ACP `available_commands_update`, Claude's `initialize`).
    void refreshCommands();
    return;
  }
  if (event.type === "models_changed") {
    // The bridge adopted the agent's real catalog (ACP session negotiation).
    void (async () => {
      await Promise.all([refreshModels(), refreshLevels(), refreshState().catch(() => undefined)]);
      if (!running() && !rows().length && !(state()?.messageCount)) {
        await applySessionChoices();
      }
    })();
    return;
  }
  // While a destination is still attaching (`pendingAttach`), buffer its live
  // events so `landHistory` can commit first and replay any post-history deltas
  // without dropping words; events from an outgoing same-process session while `ahead`
  // is set are still discarded so they never leak into the destination.
  if (pendingAttach && client === pendingAttach.client) {
    pendingAttach.replay.push(event);
    return;
  }
  if (ahead) return;

  if (event.type === "agent_settled") {
    // An idle-wake catch-up (`acpWakeBeforePrompt`) settles its own turn right before
    // the staged user prompt's `agent_start` arrives: settle the wake rows, keep the run live.
    if (!event.aborted && !stopAsked && transcript.hasPendingUser()) {
      transcript.apply(event);
      flush();
      return;
    }
    const wasRunning = running();
    // A settle with the queue still holding messages means the run ended by error or
    // abort before delivering them: the agent keeps them stranded — Pi never drains
    // its queue on a dead run, and they would surface at the end of some later,
    // unrelated run. Hand the words back to the composer instead of vanishing the
    // bubbles, and pull the messages out of the agent so they cannot echo later.
    // A stop the person asked for already did this on its way out (`stop` recalls
    // the queue itself) — the queue signal still lists the messages here, but their
    // words are the composer's already.
    const strandedWire = stopAsked ? [] : [...queue().steering, ...queue().followUp];
    batch(() => {
      transcript.commitStagedUsers();
      transcript.apply(event);
      running.set(false);
      activity.set({ kind: "idle" });
      queue.set({ steering: [], followUp: [] });
      // A settle empties the queue too: whatever it still held never echoes.
      transcript.reconcileQueue([], []);
      if (strandedWire.length) {
        if (transcriptIsPersona(transcript)) {
          transcript.failQueuedMatching(strandedWire, tr("Disconnected before entering context.", "连接中断，消息未进入上下文。"));
        } else {
          transcript.dropQueuedMatching(strandedWire);
          const said = (wire: string) => withoutPreamble(withoutImageNotes(wire));
          const waiting = strandedWire.map(said).filter(Boolean).join("\n\n");
          if (waiting) draft.set(draft() ? `${draft()}\n\n${waiting}` : waiting);
        }
      }
      flush();
    });
    pruneQueuedSends();
    if (strandedWire.length) {
      if (source && !source.closed) void source.request("clear_queue").catch(() => undefined);
      if (!transcriptIsPersona(transcript)) {
        toast("warning", tr("The run ended before the queued messages were sent; they are back in the composer.", "运行结束前排队消息未能发出，已放回输入框。"));
      }
    }
    if (wasRunning && !event.aborted && !stopAsked) celebrate();
    if (openDaemonId()) clearLocalStopping(openDaemonId()!);
    stopAsked = false;
    refreshState().catch(() => undefined);
    refreshStats();
    refreshSessions();
    void refreshGitWorkspace();
    const current = view();
    if (current.name === "settings" && current.section === "usage") void refreshUsageStats();
    return;
  }

  // Advance the transcript before updating `running` or `activity`, and flush synchronously
  // whenever a user message lands or the activity phase changes so a reply state ("Writing" /
  // "Thinking") never commits on a frame ahead of the user's bubble or the turn's row.
  if (event.type === "bash_execution_update") {
    if (!event.id || event.id === bashRequestId) transcript.bashOutput(event.delta);
    flushSoon();
    return;
  }
  transcript.apply(event, replayFrom);
  // A tail window's represented count follows what its own stream commits, so a
  // later upward scroll still knows where the shown window ends in the file.
  if (event.type === "message_end" && transcript.earlierAvailable) {
    const count = tailWindowMessageCounts.get(transcript);
    if (count !== undefined) tailWindowMessageCounts.set(transcript, count + 1);
  }

  const publishActivity = (next: Activity) => {
    if (sameActivity(activity(), next)) return false;
    batch(() => {
      flush();
      activity.set(next);
    });
    return true;
  };

  switch (event.type) {
    case "agent_start":
      stopAsked = false;
      batch(() => {
        flush();
        if (!running()) runStartedAt.set(Date.now());
        running.set(true);
        // A retry is a run starting over: the line goes on saying which attempt it is until that attempt
        // shows life (or the retries end), rather than flapping to "Thinking" and back between attempts.
        if (activity().kind !== "retrying") activity.set({ kind: "thinking" });
      });
      return;
    case "message_start":
      if (event.message.role === "user") {
        flush();
        return;
      }
      break;
    case "message_update": {
      const kind = event.assistantMessageEvent.type;
      const next: Activity | undefined =
        kind === "text_start" || kind === "text_delta"
          ? { kind: "writing" }
          : kind === "thinking_start" || kind === "thinking_delta"
            ? { kind: "thinking" }
            : kind === "toolcall_start"
              ? { kind: "tool", name: event.assistantMessageEvent.toolName }
              : undefined;
      if (next && publishActivity(next)) return;
      break;
    }
    case "tool_execution_start":
      if (publishActivity({ kind: "tool", name: event.toolName })) return;
      break;
    case "message_end":
      // A fresh session gets its file as its first run starts (the bridge writes it then): knowing it is
      // how the session is found again, should its agent go away under the run.
      if (event.message.role === "user" && !state()?.sessionFile) void refreshState().catch(() => undefined);
      break;
    // A turn starting is the model taking up the work again. A turn ending says nothing of what is
    // next — the run may be over: "Thinking" there would be said of a reply just finished, on its way out.
    case "turn_start":
      if (running() && activity().kind !== "retrying" && publishActivity({ kind: "thinking" })) return;
      break;
    case "queue_update":
      queue.set({ steering: event.steering ?? [], followUp: event.followUp ?? [] });
      transcript.reconcileQueue(event.steering ?? [], event.followUp ?? []);
      if (!event.steering?.length && !event.followUp?.length && !queueEditing) pruneQueuedSends();
      break;
    case "session_info_changed":
      state.update((s) => s && { ...s, sessionName: event.name });
      refreshSessions();
      break;
    case "thinking_level_changed":
      state.update((s) => s && { ...s, thinkingLevel: event.level });
      break;
    case "compaction_start":
      batch(() => {
        flush();
        activity.set({ kind: "compacting" });
        state.update((s) => s && { ...s, isCompacting: true });
      });
      return;
    case "compaction_end":
      batch(() => {
        flush();
        state.update((s) => s && { ...s, isCompacting: false });
        activity.set(running() ? { kind: "thinking" } : { kind: "idle" });
      });
      refreshStats();
      return;
    case "auto_retry_start":
      if (publishActivity({ kind: "retrying", attempt: event.attempt, maxAttempts: event.maxAttempts, reason: event.errorMessage })) return;
      break;
    case "auto_retry_end":
      if (running() && publishActivity({ kind: "thinking" })) return;
      break;
  }
  flushSoon();
}

/** Whether a conversation's last word is an error: the run that left it there did not end well. */
function endedInError(rows: Row[]) {
  const last = rows.at(-1);
  return last?.kind === "notice" && last.tone === "error";
}

/** Pip jumps once when a run ends well. */
function celebrate() {
  if (endedInError(transcript.rows())) return;
  cheer.set(true);
  setTimeout(() => cheer.set(false), 900);
}

function onUiRequest(ui: ExtensionUiRequest) {
  switch (ui.method) {
    case "select":
    case "confirm":
    case "input":
    case "editor":
    case "form":
      dialogs.update((list) => list.some((dialog) => dialog.id === ui.id) ? list : [...list, ui]);
      break;
    case "dismiss":
      dialogs.update((list) => list.filter((dialog) => dialog.id !== ui.id));
      break;
    case "notify":
      toast(ui.notifyType ?? "info", ui.message);
      break;
    case "setStatus":
      statuses.update((all) => {
        const next = { ...all };
        if (ui.statusText) next[ui.statusKey] = ui.statusText;
        else delete next[ui.statusKey];
        return next;
      });
      break;
    case "setWidget":
      widgets.update((all) => {
        const next = { ...all };
        if (ui.widgetLines?.length) next[ui.widgetKey] = { lines: ui.widgetLines, below: ui.widgetPlacement === "belowEditor" };
        else delete next[ui.widgetKey];
        return next;
      });
      break;
    case "setTitle":
      Window.get("main")?.set({ title: ui.title });
      break;
    case "set_editor_text":
      setDraft(ui.text);
      break;
  }
}

// ── Events from the open agent ──────────────────────────────────────────────

/** Routes a record to the open session's client; a detached client's stream no longer arrives. */
function routeEvent(source: PiClient | undefined, event: SessionEvent) {
  if (!source) return;
  if (source === client) return onEvent(event, source);
}

function routeUiRequest(source: PiClient | undefined, ui: ExtensionUiRequest) {
  if (!source) return;
  if (source === client) return onUiRequest(ui);
}

function routeExit(source: PiClient | undefined, exit: Exit, stderr: string, agentLabel: string) {
  if (!source) return;
  const sourceDaemonId = clientDaemonId.get(source);
  const sourceDaemon = sourceDaemonId ? daemonSessionOfId(sourceDaemonId) : undefined;
  const intentional = exit.expected || Boolean(sourceDaemon?.stopRequested && sourceDaemon.loaded === false);
  clientDaemonId.delete(source);
  // Only the open session's process ending is news: a detached one is a detach the store asked for.
  if (source !== client) return;
  client = undefined;
  if (intentional) {
    // The daemon asked for this exit — a stop that had to kill, an idle unload, a
    // shutdown. It is not a death to put back: the screen stays as it is and the
    // next send re-attaches, instead of reviving what was stopped.
    batch(() => {
      running.set(false);
      bashRunning.set(false);
      activity.set({ kind: "idle" });
      queue.set({ steering: [], followUp: [] });
      dialogs.set([]);
      statuses.set({});
      widgets.set({});
      const known = state();
      if (known) state.set({ ...known, isStreaming: false, isCompacting: false });
    });
    bashRequestId = undefined;
    stopAsked = false;
    return;
  }
  const how = exit.signal
    ? tf("signal {signal}", "信号 {signal}", {"signal": exit.signal})
    : tf("code {unknown}", "退出码 {unknown}", {"unknown": exit.code ?? "unknown"});
  const starting = phase().name === "starting";
  const exitDetail = stderr || exit.error || tf("The process exited with {how}.", "进程已退出（{how}）。", {"how": how});
  const notInstalled = starting && isAgentNotInstalledFailure(activeAgent(), exitDetail, agentsProbed);
  const title = starting
    ? notInstalled
      ? currentAgentId() === "pi"
        ? tr("Pi CLI isn't installed", "Pi CLI 未安装")
        : tf("{name} isn't installed", "{name} 未安装", { name: agentLabel })
      : tf("{agentLabel} could not start", "{agentLabel} 无法启动", {"agentLabel": agentLabel})
    : tf("{agentLabel} stopped unexpectedly", "{agentLabel} 意外退出", {"agentLabel": agentLabel});
  const lost = {
    name: "failed" as const,
    title,
    detail: exitDetail,
  };
  if (exit.linkLost && phase().name === "ready") {
    // The remote transport reset (`resumed: false`) — the desktop daemon never stopped the agent,
    // so quietly re-attach and resync without firing a false "stopped mid-run" toast.
    void revive(agentLabel, false, lost);
    return;
  }
  const now = Date.now();
  lostAt = [...lostAt.filter((at) => now - at < REVIVE_WINDOW_MS), now];
  // A session that was open keeps its screen and gets its agent back. One still starting has nothing
  // to come back to, and one that keeps going away is not started for ever: those say so.
  if (phase().name === "ready" && lostAt.length <= REVIVE_LIMIT) {
    void revive(agentLabel, running() || bashRunning() || Boolean(state()?.isCompacting), lost);
    return;
  }
  batch(() => {
    running.set(false);
    bashRunning.set(false);
    activity.set({ kind: "idle" });
    phase.set(lost);
  });
  toast("error", isMobile() ? humanizeMobileError(stderr || exit.error || title, title) : stderr && starting ? `${title} — ${stderr.split("\n").pop()}` : title);
}

/** Answers the dialog an extension is waiting on. */
export function answerDialog(id: string, answer: ExtensionUiAnswer) {
  const dialog = dialogs().find((entry) => entry.id === id);
  if (!dialog) return;
  // A form's picks ride the elicitation response, not the wire — but the
  // person still answered, so their bubble keeps the record in the chat.
  if (dialog.method === "form" && "answers" in answer) {
    transcript.recordAnswer(formAnswerText(dialog.fields, answer.answers));
    flush();
  }
  client?.respond(id, answer);
  dialogs.update((list) => list.filter((entry) => entry.id !== id));
}

/** Dismisses or declines whichever dialog is currently waiting at the head of the queue. */
export function cancelPendingDialog() {
  const dialog = dialogs()[0];
  if (!dialog) return;
  answerDialog(
    dialog.id,
    dialog.method === "confirm" ? { confirmed: false } : dialog.method === "form" ? { declined: true } : { cancelled: true },
  );
}

// ── Toasts ──────────────────────────────────────────────────────────────────

/** A toast says its piece on one line — however long the title or the error it carries. */
const TOAST_MAX_CHARS = 120;

/** How long a toast stays: longer for an error or one that offers an action, and for one that takes longer to read. */
function toastLifetime(tone: Toast["tone"], text: string, hasAction: boolean) {
  const base = tone === "error" || hasAction ? 6000 : 4000;
  // A CJK character reads about as long as two Latin ones.
  let length = 0;
  for (const ch of text) length += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
  return Math.min(12_000, base + Math.max(0, length - 60) * 40);
}

/** The beat a toast still gets once the pointer leaves it — long enough to come back to, short enough to move on. */
const TOAST_LINGER_MS = 1600;

/** (Re)starts the time a toast has left. A held one only learns its new clock. */
function expireToast(id: number, ttl: number) {
  const entry = toastTimers.get(id);
  if (entry) clearTimeout(entry.timer);
  toastTimers.delete(id);
  if (heldToasts.has(id)) {
    heldToasts.set(id, ttl);
    return;
  }
  toastTimers.set(id, { timer: setTimeout(() => closeToast(id, "expired"), ttl), deadline: Date.now() + ttl });
}

/** Holds a toast's clock while the pointer rests on it, so what it offers cannot vanish mid-reach. */
export function pauseToast(id: number) {
  const entry = toastTimers.get(id);
  if (!entry || heldToasts.has(id)) return;
  clearTimeout(entry.timer);
  toastTimers.delete(id);
  heldToasts.set(id, Math.max(0, entry.deadline - Date.now()));
}

/** Starts a held toast's clock again, with a beat left even if the pointer only just caught it. */
export function resumeToast(id: number) {
  const left = heldToasts.get(id);
  if (left === undefined) return;
  heldToasts.delete(id);
  expireToast(id, Math.max(left, TOAST_LINGER_MS));
}

/**
 * pipi's single error/notice channel — every user-visible error surfaces here
 * (`views/Toasts.tsx`, top-right). The same message again is the same toast:
 * it stays where it is and its time starts over, so one whose cause just
 * happened again is not left to run out a moment later, nor taken away and
 * put back.
 */
export function toast(
  tone: Toast["tone"],
  text: string,
  options?: { icon?: IconName; action?: ToastAction; durationMs?: number; dedupe?: boolean; onClose?: (reason: ToastCloseReason) => void },
): number {
  const oneLine = text.replace(/\s+/g, " ").trim();
  const safeLine = isMobile() ? humanizeMobileToastText(oneLine) : oneLine;
  const shown = safeLine.length > TOAST_MAX_CHARS ? `${safeLine.slice(0, TOAST_MAX_CHARS - 1)}…` : safeLine;
  let ttl = options?.durationMs ?? toastLifetime(tone, shown, !!options?.action);
  // Phone success notes are lightweight confirmations, not alert cards.
  if (isMobile() && tone === "success") ttl = Math.min(ttl, 1800);
  const same = options?.dedupe === false ? undefined : toasts().find((item) => item.tone === tone && item.text === shown);
  if (same) {
    if (options?.icon || options?.action || options?.onClose) {
      toasts.update((list) =>
        list.map((item) =>
          item.id === same.id ? { ...item, icon: options.icon ?? item.icon, action: options.action ?? item.action, onClose: options.onClose ?? item.onClose } : item,
        ),
      );
    }
    expireToast(same.id, ttl);
    return same.id;
  }
  const id = ++toastId;
  // Three at most: the oldest makes room.
  const evicted = toasts().slice(0, -2);
  for (const gone of evicted) closeToast(gone.id, "evicted");
  toasts.update((list) => [...list, { id, tone, text: shown, icon: options?.icon, action: options?.action, onClose: options?.onClose }]);
  expireToast(id, ttl);
  return id;
}

function closeToast(id: number, reason: ToastCloseReason) {
  const item = toasts().find((toast) => toast.id === id);
  const entry = toastTimers.get(id);
  if (entry) clearTimeout(entry.timer);
  toastTimers.delete(id);
  heldToasts.delete(id);
  if (!item) return;
  toasts.update((list) => list.filter((toast) => toast.id !== id));
  item.onClose?.(reason);
}

export function dismissToast(id: number) {
  closeToast(id, "dismissed");
}

configureUndoableActions({
  show: ({ text, actionLabel, durationMs, onAction, onClose }) =>
    toast("info", text, {
      durationMs,
      dedupe: false,
      action: { label: actionLabel, onPress: onAction },
      onClose,
    }),
  dismiss: dismissToast,
  error: (text) => void toast("error", text),
});

async function attempt<T>(what: string, action: () => Promise<T>): Promise<T | undefined> {
  try {
    return await action();
  } catch (error) {
    toast("error", isMobile() ? humanizeMobileError(error, what) : `${what}: ${message(error)}`);
    return undefined;
  }
}

// ── The composer ────────────────────────────────────────────────────────────

export function setDraft(text: string) {
  draft.set(text);
  noteBurstTyping();
}

export function focusComposer() {
  composerFocus.set(0);
}

export function addAttachment(image: Attachment) {
  attachments.update((list) => [...list, image]);
}

export function removeAttachment(index: number) {
  attachments.update((list) => list.filter((_, i) => i !== index));
}

export function addFileAttachment(file: FileAttachment) {
  fileAttachments.update((list) => (list.some((held) => held.path === file.path) ? list.map((held) => (held.path === file.path ? file : held)) : [...list, file]));
}

export function removeFileAttachment(path: string) {
  if (fileAttachments().some((held) => held.path === path)) {
    fileAttachments.update((list) => list.filter((held) => held.path !== path));
  }
}

const IMAGE_WIRE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_WIRE_IMAGE_BYTES = 20 * 1024 * 1024;

/** Hook set by `store/tabs` so opening a `.md` link/card opens it inside pipi's document editor when available. */
export const docOpener: { open?: (path: string) => Promise<boolean> | boolean; openMobileDoc?: (path: string) => Promise<boolean> | boolean } = {};

export async function openLocalFile(filePath: string) {
  if (!filePath) return;
  if (docOpener.openMobileDoc) {
    const handled = await Promise.resolve(docOpener.openMobileDoc(filePath)).catch(() => false);
    if (handled) return;
  }
  if (isMarkdownPath(filePath) && docOpener.open) {
    const handled = await Promise.resolve(docOpener.open(filePath)).catch(() => false);
    if (handled) return;
  }
  await attempt(tr("Could not open the file", "无法打开文件"), async () => {
    await backend().openPath?.(filePath);
  });
}

export async function revealLocalFile(filePath: string) {
  if (!filePath) return;
  await attempt(tr("Could not show the file in the file manager", "无法在文件管理器中显示文件"), async () => {
    await backend().revealPath?.(filePath);
  });
}

export async function attachLocalPath(filePath: string): Promise<boolean> {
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
  const vision = Boolean(state()?.model?.input?.includes("image"));
  if (kind === "image" && mimeType && IMAGE_WIRE_MIMES.has(mimeType) && vision && st.size <= MAX_WIRE_IMAGE_BYTES) {
    try {
      const bytes = await fs.readFile(filePath);
      addAttachment({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType, name });
      return true;
    } catch {
      // Fall through to attaching by path when raw byte read is unavailable.
    }
  }
  addFileAttachment({ path: filePath, name, kind, ...(mimeType ? { mimeType } : {}), size: st.size });
  return true;
}

export async function pickComposerFile() {
  const pick = backend().pickFile;
  if (!pick) return;
  try {
    const picked = await pick(tr("Attach file", "添加文件"));
    if (picked) await attachLocalPath(picked);
  } catch (error) {
    if (error instanceof NoPickerError) {
      toast("warning", tr("No file picker found — install zenity or kdialog to choose files.", "找不到文件选择器——请安装 zenity 或 kdialog。"));
    } else {
      toast(
        "error",
        isMobile() ? humanizeMobileError(error, tr("Could not attach file", "无法添加文件")) : `${tr("Could not attach file", "无法添加文件")}: ${message(error)}`,
      );
    }
  }
}

/**
 * A document riding on the message being written: all of it, or a passage
 * selected in it. It is attached, not pasted — the words stay in the
 * document, where they are written — and it goes wherever the composer's
 * next message goes, whichever session that is by then.
 */
export interface DocRef {
  /** The document's file. */
  path: string;
  /** Its name when it was attached. */
  title: string;
  /** The text as attached. The whole document goes as it reads when sent (`docRefText`), a passage as it was selected. */
  text: string;
  /** A passage selected in the document rather than all of it. */
  excerpt?: boolean;
}

/** What an attached document says now; `store/tabs` answers with the open document's text, so words written after attaching are sent too. */
export const docRefText: { read: (ref: DocRef) => string } = { read: (ref) => ref.text };

/** Attaches a document to the composer's message; attached again it is the same card, as it reads now. */
export function attachDoc(ref: DocRef) {
  docRefs.update((list) => (list.some((held) => held.path === ref.path) ? list.map((held) => (held.path === ref.path ? ref : held)) : [...list, ref]));
}

export function detachDoc(path: string) {
  if (docRefs().some((held) => held.path === path)) docRefs.update((list) => list.filter((held) => held.path !== path));
}

/** The attached document's editor is going (its tab closed): the card keeps the text it had then. */
export function settleDocRef(path: string, text: string) {
  if (!docRefs().some((held) => held.path === path && !held.excerpt && held.text !== text)) return;
  docRefs.update((list) => list.map((held) => (held.path === path && !held.excerpt ? { ...held, text } : held)));
}

/**
 * Makes the draft the message it will be sent as: the words typed, then the
 * attached documents (`lib/doc-wire.ts`) — or a lone document's own text when
 * nothing was typed. A line that is a command of the app's or the shell's is
 * not a message about them: the documents wait for the one after it.
 */
function takeDocsIntoDraft(): { message: string; said: string; refs: DocRef[]; files: FileAttachment[] } | undefined {
  const refs = docRefs();
  const files = fileAttachments();
  if (!refs.length && !files.length) return undefined;
  const said = draft().trim();
  const line = said ? parseSlashLine(said) : undefined;
  if (said.startsWith("!") || (line && appCommands().some((own) => answersTo(own, line.name)))) return undefined;
  const parts = refs.map((ref) => ({ path: ref.path, text: ref.excerpt ? ref.text : docRefText.read(ref), ...(ref.excerpt ? { excerpt: true } : {}) }));
  let message: string;
  if (!parts.length) {
    message = composeFileMessage(said, files);
  } else if (files.length > 0 && !said && parts.length === 1) {
    const docTag = parts[0].excerpt ? "selection" : "document";
    const escapedPath = parts[0].path.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    message = composeFileMessage(`<${docTag} path="${escapedPath}">\n${parts[0].text.trim()}\n</${docTag}>`, files);
  } else {
    message = composeFileMessage(composeDocMessage(said, parts), files);
  }
  batch(() => {
    draft.set(message);
    docRefs.set([]);
    fileAttachments.set([]);
  });
  return { message, said, refs, files };
}

/** A paste's file reads land on promises; `send` waits for them so a fast paste-and-send keeps its attachments. */
const attachmentReads = new Set<Promise<unknown>>();
export function trackAttachmentRead(read: Promise<unknown>) {
  attachmentReads.add(read);
  void read.then(
    () => attachmentReads.delete(read),
    () => attachmentReads.delete(read),
  );
}

/**
 * Runs the line when it is one of pipi's own commands (`appCommands`); `false`
 * hands it on to the agent. What a command does not take stays in the
 * composer, so words typed after it are never lost.
 */
async function runAppCommand(text: string): Promise<boolean> {
  const line = parseSlashLine(text);
  const command = line && appCommands().find((own) => answersTo(own, line.name));
  if (!line || !command) return false;
  const rest = line.args;
  switch (command.name) {
    case "new":
      draft.set(rest);
      if (isPersonaSession()) await changeSession(tr("Could not start a new conversation", "无法新建对话"), requestNewSession);
      else await newSession();
      break;
    case "compact":
      // A run in progress refuses (and says so): the instructions stay to be sent again.
      if (!running()) draft.set("");
      await compactNow(rest || undefined);
      break;
    case "model":
      draft.set(rest);
      openModelPicker();
      break;
    case "name":
      draft.set("");
      if (rest) await renameSession(rest);
      else startRenaming();
      break;
    case "copy":
      draft.set(rest);
      await copyLastReply();
      break;
    case "export":
      draft.set(rest);
      await exportHtml();
      break;
    case "delegate": {
      // `/delegate <agent> <task>`: delegating is comparing now — the sheet asks for the agents, the task stays in the composer.
      const [, token = "", task = ""] = /^@?(\S+)\s*([\s\S]*)$/.exec(rest) ?? [];
      const agent = agents().find((a) => a.id.toLowerCase() === token.toLowerCase() || a.name.toLowerCase() === token.toLowerCase());
      draft.set(agent ? task : rest);
      openCompareStage();
      break;
    }
    case "parallel":
      draft.set(rest);
      openCompareStage();
      break;
    case "settings":
      draft.set(rest);
      showSettings();
      break;
  }
  return true;
}

/**
 * Sends what the composer holds:
 * - `/name …` that is one of pipi's own commands runs in the app (`runAppCommand`),
 *   whatever the session is doing; any other `/name` is the agent's and goes to it.
 * - `!cmd` / `!!cmd` runs a shell command.
 * - If a Portable Context Handoff is pending (from switching agents mid-conversation),
 *   prepends the budgeted handoff context to the wire prompt while keeping the
 *   user's clean message in the visible chat bubble!
 */
export async function send(mode: "steer" | "followUp" = "steer") {
  // pipi's own commands need no agent or attachments: run them before counting an outgoing prompt send,
  // so `/new` or `/clear` on an idle session reuses the open process instead of detaching.
  const immediateText = draft().trim();
  const immediateLine = immediateText ? parseSlashLine(immediateText) : undefined;
  if (immediateLine && appCommands().some((own) => answersTo(own, immediateLine.name))) {
    if (heading() || revival || resetting) {
      for (let wait = arrival; heading() && wait; wait = arrival === wait ? undefined : arrival) await wait;
      while (revival) await revival;
      while (resetting) await resetting;
    }
    await runAppCommand(immediateText);
    return;
  }

  const preSwitch = Boolean(heading() || revival || resetting);
  const pinnedClient = !preSwitch && phase().name === "ready" ? client : undefined;
  const pinnedWasQueued = running() || Boolean(state()?.isStreaming);
  const pinnedHandoff = pinnedClient ? pendingHandoff() : undefined;
  const preAttachments = pinnedClient ? attachments() : [];
  let releaseHold: (() => void) | undefined;
  if (pinnedClient && attachmentReads.size > 0) {
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let set = clientSendHolds.get(pinnedClient);
    if (!set) {
      set = new Set();
      clientSendHolds.set(pinnedClient, set);
    }
    set.add(hold);
    void hold.finally(() => {
      set?.delete(hold);
      if (set && set.size === 0) clientSendHolds.delete(pinnedClient);
    });
  }

  pendingSendCount++;
  let countedSend = true;
  const finishSendCount = () => {
    if (!countedSend) return;
    countedSend = false;
    pendingSendCount = Math.max(0, pendingSendCount - 1);
  };
  try {
    if (attachmentReads.size) await Promise.allSettled([...attachmentReads]);
    // From here to the send nothing waits: the draft becomes the whole message and is cleared in the same turn,
    // so the field never shows a document's text.
    const withDocs = takeDocsIntoDraft();
    const replySeed = isPersonaSession() && !resetting ? pipReplyTarget() : undefined;
    let replyUsed = false;
    const encodeReply = (raw: string) => {
      if (!replySeed || raw.startsWith("!") || parseSlashLine(raw)) return raw;
      replyUsed = true;
      return composeReplyMessage(replyWirePart(replySeed), raw);
    };
    const clearUsedReply = () => {
      if (replyUsed) clearPipReply();
    };

    // If `send` was triggered on an open session and the user switched away while `attachmentReads` finished,
    // deliver the message to the original session's held pipe rather than misrouting it to the new session.
    if (pinnedClient && client !== pinnedClient) {
      const text = draft().trim();
      const merged = [...preAttachments];
      for (const item of attachments()) {
        if (!merged.some((k) => k.data === item.data && k.mimeType === item.mimeType)) merged.push(item);
      }
      const images = merged.map(({ type, data, mimeType }) => ({ type, data, mimeType }));
      if (!text && !images.length) return;
      const line = parseSlashLine(text);
      if (line && appCommands().some((own) => answersTo(own, line.name))) {
        releaseHold?.();
        releaseHold = undefined;
        finishSendCount();
        await runAppCommand(text);
        return;
      }
      const outgoing = encodeReply(text);
      const wirePrompt = pinnedHandoff ? prependHandoffToPrompt(pinnedHandoff.context, outgoing) : outgoing;
      batch(() => {
        draft.set("");
        attachments.set([]);
      });
      clearUsedReply();
      if (!pinnedClient.closed) {
        void pinnedClient
          .request("prompt", {
            message: wirePrompt,
            ...(images.length ? { images } : {}),
            ...(pinnedWasQueued ? { streamingBehavior: mode } : {}),
          })
          .catch((error) => {
            // The bubble never left the held conversation, so the words go back to the composer.
            batch(() => {
              draft.set(draft() ? `${draft()}\n\n${text}` : text);
              if (merged.length) attachments.update((list) => [...list, ...merged]);
            });
            toast(
              "error",
              isMobile()
                ? humanizeMobileError(error, tr("The message was not sent", "消息未能发送"))
                : `${tr("The message was not sent", "消息未能发送")}: ${message(error)}`,
            );
          });
      }
      return;
    }
    releaseHold?.();
    releaseHold = undefined;

    // A message written while a session change, revival, or in-place reset is under way is for where it lands.
    // Snapshot and clear the composer immediately so multiple queued messages submitted during
    // a slow switch or `/new` are preserved in FIFO order instead of overwriting `draft()` or leaking stale handoffs.
    if (heading() || revival || resetting) {
      const text = draft().trim();
      const images = attachments().map(({ type, data, mimeType }) => ({ type, data, mimeType }));
      const pendingAttachments = attachments();
      if (!text && !images.length) return;
      const line = parseSlashLine(text);
      if (line && appCommands().some((own) => answersTo(own, line.name))) {
        finishSendCount();
        for (let wait = arrival; heading() && wait; wait = arrival === wait ? undefined : arrival) await wait;
        while (revival) await revival;
        while (resetting) await resetting;
        await runAppCommand(text);
        return;
      }
      // A destination already on screen — shown ahead of its attach, or kept
      // through its revival — takes the bubble now: the send reads as waiting
      // there rather than as nothing, and the landing carries it across.
      const outgoing = encodeReply(text);
      const throwText = !withDocs && !images.length && !text.startsWith("!") && !parseSlashLine(text) ? text : undefined;
      const stageIn = ahead?.transcript === transcript || (revival && !heading() && !resetting) ? transcript : undefined;
      const preStagedId = stageIn?.stageUser(outgoing, images);
      batch(() => {
        draft.set("");
        attachments.set([]);
        if (preStagedId) {
          enableLiveRowEntrance();
          if (isPersonaSession() && throwText && stageIn === transcript) {
            const scale = readingSize() / FONT_SIZES.reading.default;
            const folded = hardBreakLines(throwText) > USER_FOLD_LINES || roughUserLines(throwText, currentSmsBubbleInnerWidth(), scale) >= USER_PREFOLD_LINES;
            launchSmsThrow(preStagedId, throwText, { folded });
          }
          flush();
          sendAnchor.set({ rowId: preStagedId, queued: true });
        }
      });
      const runDeferred = deferredSendTail.then(async () => {
        for (let wait = arrival; heading() && wait; wait = arrival === wait ? undefined : arrival) await wait;
        while (revival) await revival;
        while (resetting) await resetting;
        clearUsedReply();
        const burstable =
          isPersonaSession() &&
          !text.startsWith("!") &&
          !line &&
          !pippiDeliveries(text) &&
          phase().name === "ready" &&
          hasModel() &&
          Boolean(client);
        if (burstable) {
          const sessionKey = burstSessionKey();
          let burstKey = burstCoalescer.has(sessionKey) ? activeBurstKeys.get(sessionKey) : undefined;
          if (!burstKey) {
            burstKey = `burst-${++burstSeq}`;
            activeBurstKeys.set(sessionKey, burstKey);
          }
          enableLiveRowEntrance();
          const stagedId =
            stageIn === transcript && preStagedId
              ? preStagedId
              : transcript.stageUser(outgoing, images, false, burstKey);
          if (stagedId && stagedId !== preStagedId) {
            batch(() => {
              if (throwText) {
                const scale = readingSize() / FONT_SIZES.reading.default;
                const folded = hardBreakLines(throwText) > USER_FOLD_LINES || roughUserLines(throwText, currentSmsBubbleInnerWidth(), scale) >= USER_PREFOLD_LINES;
                launchSmsThrow(stagedId, throwText, { folded });
              }
              flush();
              sendAnchor.set({ rowId: stagedId, queued: false });
            });
          }
          if (stagedId) {
            burstCoalescer.add(sessionKey, { held: transcript, rowId: stagedId, burstKey, text: outgoing, images, mode });
            noteBurstTyping();
            noteBurstChange();
            return;
          }
        }
        await dispatchPrompt(
          outgoing,
          images,
          mode,
          false,
          pendingAttachments,
          stageIn && preStagedId ? { transcript: stageIn, id: preStagedId } : undefined,
        );
      });
      deferredSendTail = runDeferred.catch(() => undefined);
      await runDeferred;
      return;
    }

    const text = draft().trim();
    const images = attachments().map(({ type, data, mimeType }) => ({ type, data, mimeType }));
    if (!text && !images.length) return;
    // pipi's own commands need no agent: they run whatever the session is doing.
    const line = parseSlashLine(text);
    if (line && appCommands().some((own) => answersTo(own, line.name))) {
      finishSendCount();
      if (isPersonaSession()) flushBufferedPersonaSends();
      await runAppCommand(text);
      return;
    }
    const outgoing = encodeReply(text);
    const throwText = !withDocs && !images.length && !text.startsWith("!") && !parseSlashLine(text) ? text : undefined;
    // A personal-agent bubble is visible the moment Enter lands; only the model
    // dispatch waits for the burst heuristic. Slash and bash lines bypass it entirely.
    const burstable =
      isPersonaSession() &&
      !text.startsWith("!") &&
      !line &&
      !pippiDeliveries(text) &&
      phase().name === "ready" &&
      hasModel() &&
      Boolean(client);
    if (burstable) {
      const sessionKey = burstSessionKey();
      let burstKey = burstCoalescer.has(sessionKey) ? activeBurstKeys.get(sessionKey) : undefined;
      if (!burstKey) {
        burstKey = `burst-${++burstSeq}`;
        activeBurstKeys.set(sessionKey, burstKey);
      }
      enableLiveRowEntrance();
      const preStagedId = transcript.stageUser(outgoing, images, false, burstKey);
      batch(() => {
        draft.set("");
        attachments.set([]);
        if (preStagedId && throwText) {
          const scale = readingSize() / FONT_SIZES.reading.default;
          const folded = hardBreakLines(throwText) > USER_FOLD_LINES || roughUserLines(throwText, currentSmsBubbleInnerWidth(), scale) >= USER_PREFOLD_LINES;
          launchSmsThrow(preStagedId, throwText, { folded });
        }
        flush();
        if (preStagedId) sendAnchor.set({ rowId: preStagedId, queued: false });
      });
      clearUsedReply();
      if (preStagedId) {
        burstCoalescer.add(sessionKey, { held: transcript, rowId: preStagedId, burstKey, text: outgoing, images, mode });
        noteBurstTyping();
        noteBurstChange();
      }
      return;
    }
    clearUsedReply();
    // A slash command never joins prose, but prose already visible must keep its
    // order before the command's immediate dispatch.
    if (line && isPersonaSession()) flushBufferedPersonaSends();
    await dispatchPrompt(outgoing, images, mode, true, [], undefined, throwText);
    // Not sent (no agent ready, no model): the words and the documents are on the composer as they were.
    if (withDocs && draft() === withDocs.message) {
      batch(() => {
        draft.set(withDocs.said);
        docRefs.set(withDocs.refs);
        fileAttachments.set(withDocs.files);
      });
    }
  } finally {
    releaseHold?.();
    finishSendCount();
  }
}

/**
 * Rebuilds a Portable Context Handoff from the session's persisted `lineage`
 * when the in-memory `pendingHandoff` was lost — a session switch cleared it,
 * or the app restarted — and the new engine has not exchanged a turn yet.
 * `exclude` holds staged row ids of the send in flight so they never double as
 * historical handoff items.
 */
function handoffFromPersistedLineage(exclude: ReadonlySet<string>): { fromAgent: string; toAgent: string; context: string } | undefined {
  const lineage = currentDaemonSession()?.lineage;
  if (!lineage?.length) return undefined;
  // The new engine already spoke (or is mid-turn): nothing left to hand off.
  if ((state()?.messageCount ?? 0) > 0 || running() || state()?.isStreaming) return undefined;
  const source = rows().filter((row) => !exclude.has(row.id));
  const lastSeg = lineage[lineage.length - 1]!;
  const fromName = lastSeg.agentName || lastSeg.agentId;
  const toName = activeAgent().name;
  const built = buildPortableHandoff({ rows: source, fromAgentName: fromName, toAgentName: toName });
  return built.formattedContext ? { fromAgent: fromName, toAgent: toName, context: built.formattedContext } : undefined;
}

async function dispatchPrompt(
  text: string,
  images: ImageContent[],
  mode: "steer" | "followUp",
  clearComposer: boolean,
  unsentAttachments: Attachment[] = [],
  preStaged?: { transcript: Transcript; id: string; ids?: string[]; burstKey?: string },
  throwText?: string,
) {
  const restoreUnsent = () => {
    if (clearComposer) return;
    if (text) draft.set(draft() ? `${draft()}\n\n${text}` : text);
    if (unsentAttachments.length) {
      const merged = [...attachments()];
      for (const item of unsentAttachments) {
        if (!merged.some((k) => k.data === item.data && k.mimeType === item.mimeType)) merged.push(item);
      }
      attachments.set(merged);
    }
  };

  if (phase().name !== "ready") {
    restoreUnsent();
    return;
  }

  if (text.startsWith("!") && !running() && !state()?.isStreaming) {
    const exclude = text.startsWith("!!");
    const command = text.slice(exclude ? 2 : 1).trim();
    if (!command) return;
    if (clearComposer) draft.set("");
    return runBash(command, exclude);
  }

  if (!hasModel()) {
    restoreUnsent();
    toast(
      "warning",
      isMobile() ? tr("No model is available. Configure one in pipi on the computer.", "当前没有可用模型。请在电脑上的 pipi 设置中配置。") : tr("Connect a model provider before sending.", "请先连接模型服务商再发送。"),
    );
    showAgentSettings();
    return;
  }

  let activeClient = client;
  if (!activeClient && openDaemonId() && phase().name === "ready" && !revival) {
    // The session's process was let go — a stop that had to kill it, the daemon's
    // unload. Sending is what puts the agent back under its conversation.
    const label = activeAgent().name;
    await revive(label, false, {
      name: "failed",
      title: tf("{label} could not start", "{label} 无法启动", {"label": label}),
      detail: tr("The agent process is not running.", "智能体进程未在运行。"),
    });
    activeClient = client;
  }
  if (!activeClient) {
    restoreUnsent();
    return;
  }

  const activeFile = state()?.sessionFile;
  if (activeFile && isSessionArchived(activeFile)) {
    setSessionArchived(activeFile, false);
  }

  // An agent's own command is a line the agent must see as written: `/name` first, or it is no command to it.
  // The handoff waits for the next message instead of going in front of it.
  const line = parseSlashLine(text);
  const agentCommand = Boolean(line && agentCommands().some((command) => command.name === line.name));
  const stagedIds = preStaged?.ids ?? (preStaged ? [preStaged.id] : []);
  const handoff = agentCommand ? undefined : (pendingHandoff() ?? handoffFromPersistedLineage(new Set(stagedIds)));
  const wirePrompt = handoff ? prependHandoffToPrompt(handoff.context, text) : text;

  const runTranscript = transcript;
  const queued = running() || Boolean(state()?.isStreaming);
  if (preStaged?.burstKey && stagedIds.length) {
    const burst = runTranscript.coalesceStaged(stagedIds, text, images, preStaged.burstKey);
    if (burst) runTranscript.markBurstDispatched(burst);
  }
  const sentAttachments = clearComposer ? [...untracked(attachments)] : unsentAttachments;
  enableLiveRowEntrance();
  let stagedId: string | undefined;
  batch(() => {
    if (clearComposer) {
      draft.set("");
      attachments.set([]);
    }
    if (handoff) pendingHandoff.set(undefined);
    if (!queued) cheer.set(false);
    // The bubble shows at once even when the agent queues the message behind its
    // run: it lands after the turn's rows, where it belongs in the order sent.
    // One staged ahead of the send's wait for its session keeps its row — it
    // either rode the landing into this transcript under the same id, or sits in
    // a transcript the landing left behind and is dropped there instead.
    if (preStaged && runTranscript.hasStagedId(preStaged.id)) {
      stagedId = preStaged.id;
      runTranscript.keepStaged(stagedId);
    } else {
      if (preStaged) preStaged.transcript.dropStagedUser(preStaged.id);
      stagedId = runTranscript.stageUser(text, images, queued);
    }
    if (stagedId) queuedSends.set(stagedId, { held: runTranscript, wire: wirePrompt, images, mode, ...(handoff ? { handoff } : {}) });
    if (personaOf.get(runTranscript) === undefined) personaOf.set(runTranscript, isPersonaSession());
    const deliveryIds = stagedIds.length ? stagedIds : stagedId ? [stagedId] : [];
    for (const id of deliveryIds) {
      runTranscript.setDeliveryPayload(id, { text, wire: wirePrompt, images, mode, ids: deliveryIds, ...(preStaged?.burstKey ? { burstKey: preStaged.burstKey } : {}) });
    }
    if (stagedId && isPersonaSession() && runTranscript === transcript && throwText && !preStaged) {
      const scale = readingSize() / FONT_SIZES.reading.default;
      const folded = hardBreakLines(throwText) > USER_FOLD_LINES || roughUserLines(throwText, currentSmsBubbleInnerWidth(), scale) >= USER_PREFOLD_LINES;
      launchSmsThrow(stagedId, throwText, { folded });
    }
    if (runTranscript === transcript) flush();
    if (!queued) {
      running.set(true);
      runStartedAt.set(Date.now());
      activity.set({ kind: "thinking" });
    }
    // A flushed burst's bubble was anchored the moment Enter staged it; cueing it
    // again only re-issues the end glide under a bubble that has already landed.
    const anchoredAtSend = Boolean(preStaged?.burstKey) && stagedId === preStaged?.id;
    if (!stagedId) scrollToEnd.set(0);
    else if (!anchoredAtSend) sendAnchor.set({ rowId: stagedId, queued });
  });
  try {
    const { disposition } = await activeClient.request("prompt", {
      message: wirePrompt,
      ...(images.length ? { images } : {}),
      ...(queued ? { streamingBehavior: mode } : {}),
    });
    if (stagedId && disposition !== "queued") queuedSends.delete(stagedId);
    const sentIds = stagedIds.length ? stagedIds : stagedId ? [stagedId] : [];
    const slashCommand = text.trim().startsWith("/");
    const settleHandled = () => {
      for (const id of sentIds) {
        if (slashCommand) runTranscript.dropStagedUser(id);
        else if (transcriptIsPersona(runTranscript)) {
          runTranscript.failDelivery(id, tr("The agent handled this message without adding it to the conversation.", "代理处理了这条消息，但它没有进入对话。"));
        } else runTranscript.dropStagedUser(id);
      }
      if (!slashCommand && !transcriptIsPersona(runTranscript) && !isMobile()) {
        toast("warning", tr("The agent handled this message without adding it to the conversation.", "代理处理了这条消息，但它没有进入对话。"));
      }
    };
    // The user may have switched sessions while the agent was answering: that run is the daemon's now, not this screen's.
    if (client !== activeClient) {
      if (disposition === "queued") for (const id of sentIds) runTranscript.markStagedQueued(id);
      else if (disposition === "handled") settleHandled();
      else if (queued && disposition === "started") for (const id of sentIds) runTranscript.markStagedStarted(id);
      return;
    }
    if (disposition === "handled" || disposition === "queued" || (queued && disposition === "started")) {
      batch(() => {
        if (disposition === "queued") for (const id of sentIds) runTranscript.markStagedQueued(id);
        else if (disposition === "handled") settleHandled();
        else for (const id of sentIds) runTranscript.markStagedStarted(id);
        if (runTranscript === transcript) flush();
        if (!queued && disposition === "handled") {
          running.set(false);
          activity.set({ kind: "idle" });
        } else if (queued && disposition === "started" && !running()) {
          running.set(true);
          runStartedAt.set(Date.now());
          activity.set({ kind: "thinking" });
        }
      });
    }
  } catch (error) {
    if (stagedId) queuedSends.delete(stagedId);
    // Detaching closes the virtual transport (`activeClient.closed`), rejecting local response waiters
    // after the `in` frame already went out to the daemon.
    if (client !== activeClient && activeClient.closed) return;
    const failedIds = stagedIds.length ? stagedIds : stagedId ? [stagedId] : [];
    if (client !== activeClient) {
      if (transcriptIsPersona(runTranscript)) for (const id of failedIds) runTranscript.failDelivery(id, message(error));
      else for (const id of failedIds) runTranscript.dropStagedUser(id);
      return;
    }
    if (transcriptIsPersona(runTranscript)) {
      batch(() => {
        for (const id of failedIds) runTranscript.failDelivery(id, message(error));
        if (runTranscript === transcript) flush();
        if (!queued) {
          running.set(false);
          activity.set({ kind: "idle" });
        }
      });
      return;
    }
    batch(() => {
      for (const id of failedIds) runTranscript.dropStagedUser(id);
      if (runTranscript === transcript) flush();
      if (!queued) {
        running.set(false);
        activity.set({ kind: "idle" });
      }
      if (text) draft.set(draft() ? `${draft()}\n\n${text}` : text);
      if (sentAttachments.length) {
        const merged = [...attachments()];
        for (const item of sentAttachments) {
          if (!merged.some((k) => k.data === item.data && k.mimeType === item.mimeType)) merged.push(item);
        }
        attachments.set(merged);
      }
      if (handoff) pendingHandoff.set(handoff);
    });
    // Said once, as every app error is: a toast. The message is back in the composer, and the conversation
    // keeps no note of it — one no history has, there until the session was next opened and then gone.
    toast(
      "error",
      isMobile()
        ? humanizeMobileError(error, tr("The message was not sent", "消息未能发送"))
        : `${tr("The message was not sent", "消息未能发送")}: ${message(error)}`,
    );
  }
}

/**
 * Resends the exact payload of a failed optimistic bubble, in its own place.
 * The row never leaves the transcript: it only moves failed → retrying → confirmed,
 * or back to failed with its count incremented.
 */
export async function retryFailedMessage(messageId: string) {
  const held = transcript;
  const payload = held.deliveryPayload(messageId);
  const row = held.rows().find((item) => item.kind === "user" && item.id === messageId);
  if (!payload || row?.kind !== "user" || row.deliveryState !== "failed") return;
  const ids = payload.ids?.length ? payload.ids : [messageId];
  batch(() => {
    for (const id of ids) held.beginDeliveryRetry(id);
    flush();
  });
  const activeClient = client;
  if (!activeClient || activeClient.closed) {
    batch(() => {
      for (const id of ids) held.failDelivery(id, tr("The agent is not connected.", "代理尚未连接。"));
      flush();
    });
    return;
  }
  try {
    const queued = running() || Boolean(state()?.isStreaming);
    const { disposition } = await activeClient.request("prompt", {
      message: payload.wire,
      ...(payload.images.length ? { images: payload.images } : {}),
      ...(queued ? { streamingBehavior: payload.mode } : {}),
    });
    if (disposition === "queued") {
      batch(() => {
        for (const id of ids) held.markStagedQueued(id);
        flush();
      });
    } else if (disposition === "handled" && !payload.text.trim().startsWith("/")) {
      batch(() => {
        for (const id of ids) held.failDelivery(id, tr("The agent handled this message without adding it to the conversation.", "代理处理了这条消息，但它没有进入对话。"));
        flush();
      });
    } else if (disposition === "handled") {
      batch(() => {
        for (const id of ids) held.dropStagedUser(id);
        flush();
      });
    }
  } catch (error) {
    batch(() => {
      for (const id of ids) held.failDelivery(id, message(error));
      flush();
    });
  }
}

async function runBash(command: string, excludeFromContext: boolean) {
  const activeClient = client;
  if (!activeClient) return;
  const runTranscript = transcript;
  enableLiveRowEntrance();
  runTranscript.bashStart(command);
  if (runTranscript === transcript) flush();
  scrollToEnd.set(0);
  bashRunning.set(true);
  bashRequestId = activeClient.peekId();
  try {
    runTranscript.bashEnd(await activeClient.request("bash", { command, ...(excludeFromContext ? { excludeFromContext } : {}) }));
  } catch (error) {
    runTranscript.bashEnd({ error: message(error) });
  } finally {
    if (client === activeClient) {
      bashRequestId = undefined;
      bashRunning.set(false);
      const did = openDaemonId();
      if (did) clearLocalStopping(did);
    }
    if (runTranscript === transcript) flush();
  }
}

/** Whether stop owns the current surface: a run, a shell command, child work, startup, or a stop in progress. */
export const canStop = computed(() => {
  if (snapPending()) {
    const shownId = visibleSurfaceDaemonId();
    const shown = shownId ? daemonSessionOfId(shownId) : undefined;
    return Boolean(
      isBashRunning() ||
        waitingCount() > 0 ||
        isStopping() ||
        shown?.starting ||
        shown?.status === "working" ||
        shown?.status === "blocked" ||
        (!shown && isRunning()) ||
        reviving(),
    );
  }
  const target = headingDaemonSession() ?? currentDaemonSession();
  const warmIdleAttach =
    !leaving() &&
    Boolean(target?.loaded) &&
    target?.starting !== true &&
    target?.status !== "working" &&
    target?.status !== "blocked";
  return Boolean(
    isRunning() ||
      isBashRunning() ||
      waitingCount() > 0 ||
      isStopping() ||
      target?.starting ||
      (phase().name === "starting" && !warmIdleAttach) ||
      reviving(),
  );
});


/** Stops the open run, and every session still working under it (the daemon aborts the tree). */
export async function stop() {
  const did = stopTargetDaemonId();
  const alreadyStopping = isStopping() || Boolean(did && daemonSessionOfId(did)?.stopping);
  const force = alreadyStopping;
  const lifecycleGeneration = generation;
  const startupInFlight = phase().name === "starting" || Boolean(revival);
  if (did) markLocalStopping(did);

  // A buffered burst was never the run's: Stop takes it back rather than letting
  // a steer fire after Stop. It never went through `clear_queue`, so restoring it
  // here cannot duplicate the wire queue recovery below.
  const sessionKey = burstSessionKey();
  const cancelledBurst = burstCoalescer.cancel(sessionKey);
  activeBurstKeys.delete(sessionKey);
  if (cancelledBurst.length) {
    noteBurstChange();
    const held = cancelledBurst[0].held;
    for (const item of cancelledBurst) held.dropStagedUser(item.rowId);
    const waiting = joinBurstTexts(cancelledBurst.map((item) => item.text));
    if (waiting) draft.set(draft() ? `${draft()}\n\n${waiting}` : waiting);
    if (held === transcript) flushSoon();
  }

  const activeClient = client;
  const queuedWire = [...queue().steering, ...queue().followUp];
  const agentWork = running() || state()?.isCompacting || state()?.isStreaming || queuedWire.length > 0 || waitingCount() > 0;
  const bashOnly = bashRunning() && !agentWork;
  if (bashRunning()) {
    void activeClient
      ?.request("abort_bash")
      .catch(() => undefined)
      .finally(() => {
        if (did && !bashRunning()) clearLocalStopping(did);
      });
  }
  if (running() || state()?.isCompacting || state()?.isStreaming || queuedWire.length) {
    stopAsked = true;
    if (activity().kind === "retrying") void activeClient?.request("abort_retry").catch(() => undefined);
    // Queued words are the user's drafts, not hostages of a possibly hung RPC.
    // `clear_queue` is normally instantaneous and names exactly what was still
    // unsent; give it a brief beat so an item already taken by the run is not
    // duplicated into the composer. Past that beat the local queue snapshot is
    // the best truth there is, and abort/force never waits on the RPC.
    if (queuedWire.length) {
      const restore = (wires: readonly string[]) => {
        const said = (wire: string) => withoutPreamble(withoutImageNotes(wire));
        const waiting = wires.map(said).filter(Boolean).join("\n\n");
        batch(() => {
          transcript.dropQueuedMatching(wires);
          queue.set({ steering: [], followUp: [] });
          transcript.reconcileQueue([], []);
          if (waiting) draft.set(draft() ? `${draft()}\n\n${waiting}` : waiting);
          flush();
        });
      };
      if (activeClient && !activeClient.closed) {
        const clearing = activeClient.request("clear_queue").catch(() => undefined);
        void Promise.race([clearing, new Promise<undefined>((resolve) => setTimeout(resolve, 250))]).then((cleared) => {
          restore(cleared ? [...cleared.steering, ...cleared.followUp] : queuedWire);
        });
      } else {
        restore(queuedWire);
      }
    }
    if (activeClient && !activeClient.closed) {
      void activeClient.request("abort").catch(() => undefined);
    }
  }

  if (startupInFlight) {
    cancelledLifecycleGenerations.add(lifecycleGeneration);
    generation++;
    closeActive();
    watchCancelledLifecycleAttach(lifecycleGeneration);
    // Cancelling startup/revival is itself the landing: the surface unlocks now,
    // while the daemon finishing the kill is its own affair. The next send
    // re-attaches the same daemon session (`openDaemonId` is intentionally kept).
    batch(() => {
      running.set(false);
      bashRunning.set(false);
      activity.set({ kind: "idle" });
      queue.set({ steering: [], followUp: [] });
      dialogs.set([]);
      statuses.set({});
      widgets.set({});
      const known = state();
      if (known) state.set({ ...known, isStreaming: false, isCompacting: false });
      if (phase().name === "starting") phase.set({ name: "ready" });
    });
  }

  // A shell command is not the agent's run: the first press is `abort_bash`
  // alone, so an idle loaded session is not put through a stop that would end
  // the escalation before force can mean anything. Its second press is the kill.
  if (did && daemonClient && (!bashOnly || force)) {
    void daemonClient.stopTree(did, { force }).catch((error) => {
      clearLocalStopping(did);
      toast(
        "error",
        isMobile() ? humanizeMobileError(error, tr("Could not stop", "无法停止")) : `${tr("Could not stop", "无法停止")}: ${message(error)}`,
      );
    });
  }
}

/** Stops a nested daemon session (and its children) from the sidebar's child row. */
export async function stopDaemonSession(sessionId: string, options?: { groupId?: string }) {
  const force = daemonSessionOfId(sessionId)?.stopping === true || localStoppingIds().includes(sessionId);
  markLocalStopping(sessionId);
  try {
    await (daemonClient?.stopTree(sessionId, { force, ...(options?.groupId ? { groupId: options.groupId } : {}) }) ?? Promise.resolve());
  } catch (error) {
    clearLocalStopping(sessionId);
    toast(
      "error",
      isMobile() ? humanizeMobileError(error, tr("Could not stop", "无法停止")) : `${tr("Could not stop", "无法停止")}: ${message(error)}`,
    );
  }
}

/** Stops every working or blocked daemon session across all trees (e.g. "Stop All & Quit"). */
export async function stopAllDaemonSessions() {
  if (running() || bashRunning() || state()?.isCompacting) {
    await stop();
  }
  await attempt(tr("Could not stop", "无法停止"), () => daemonClient?.stopAll() ?? Promise.resolve());
}

/**
 * Best-effort graceful daemon shutdown on explicit Quit when "Keep running in
 * the background" is off. Defers automatically when another window/device, an
 * active run, or an enabled automation still needs the daemon, and stays
 * strictly bounded so quitting never hangs.
 */
export async function shutdownDaemonIfIdleOnQuit(timeoutMs = 800): Promise<void> {
  if (runInBackground() || !daemonClient) return;
  try {
    await Promise.race([
      daemonClient.restartIfIdle({ respectTriggers: true, timeoutMs }),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } catch {}
}

export type DaemonShutdownOutcome = "stopped" | "no_daemon" | "failed";

/** Whether the app currently holds or is establishing a daemon connection that a complete quit would stop. */
export function hasLiveDaemonForQuit(): boolean {
  return Boolean(daemonClient || daemonStarting);
}

/**
 * Unconditional bounded daemon shutdown for explicit "Quit pipi Completely"
 * (⌥⌘Q / Ctrl+Shift+Q). Ignores `runInBackground` and active triggers so the
 * daemon, its sessions, channels, and external bridges exit cleanly, while
 * remaining strictly bounded so quitting never hangs if the daemon is unreachable.
 *
 * Never spawns a fresh daemon: if one is currently connecting (`daemonStarting`),
 * shares the same bounded timeout budget to wait for it before sending `shutdown_now`.
 */
export async function shutdownDaemonNowOnQuit(timeoutMs = 800): Promise<DaemonShutdownOutcome> {
  const deadline = Date.now() + timeoutMs;
  let client = daemonClient;
  if (!client) {
    const pending = daemonStarting;
    if (!pending) return "no_daemon";
    const remaining = deadline - Date.now();
    if (remaining <= 0) return "failed";
    const settled = await Promise.race<DaemonClient | undefined | "timeout">([
      pending.catch(() => undefined),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), remaining)),
    ]);
    if (settled === "timeout") return "failed";
    client = daemonClient ?? settled;
    if (!client) return "failed";
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return "failed";
  try {
    const stopped = await Promise.race<boolean>([
      client.shutdownNow({ timeoutMs: remaining }),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), remaining)),
    ]);
    return stopped ? "stopped" : "failed";
  } catch {
    return "failed";
  }
}

/** Opens a daemon session — by its saved transcript file when present, else by attaching its daemon id directly. */
export function openDaemonSession(sessionId: string) {
  const session = daemonSessionOfId(sessionId);
  if (!session) return;
  if (session.persona) closeDesktopNotificationForTarget({ kind: "persona", sessionId });
  if (session.persona) clearCollapsedPersonaBirth(session.personaId ?? "default");
  const wasUnread = Boolean(session.unread || (session.file && unreadSessionsSet().has(session.file)));
  clearDaemonUnreadLocal(session.id);
  daemonClient?.markRead(session.id);
  if (
    (session.id === openDaemonId() && phase().name === "ready" && !isSwitching()) ||
    heading()?.daemonId === session.id ||
    (!heading()?.daemonId && session.file && heading()?.file === session.file)
  ) {
    clearPipReply();
    clearPipLongPressFocus();
    setViewChat();
    focusComposer();
    return;
  }
  if (wasUnread) {
    if (session.file) dirtyVisitedFiles.add(session.file);
    dirtyVisitedDaemons.add(session.id);
  }
  if (session.file) markSessionRead(session.file);
  void switchInto(session.cwd, session.file, session.agentId, session.id);
}

/**
 * Takes one waiting message out of the queue, from its bubble: back into the
 * composer to be written again (`edit`), or gone. Pi's RPC takes the queue back
 * only whole (`clear_queue`), so the rest goes in again, in the order and the
 * way each was sent. A message the run took meanwhile is the run's: it stays.
 */
export function takeQueued(id: string, edit: boolean) {
  const next = queueEditTail.then(() => takeQueuedNow(id, edit));
  queueEditTail = next.catch(() => undefined);
  return next;
}

async function takeQueuedNow(id: string, edit: boolean) {
  const held = transcript;
  const activeClient = client;
  const row = held.rows().find((item) => item.kind === "user" && item.id === id);
  if (!activeClient || !row || row.kind !== "user" || !row.queued) return;
  const sent = queuedSends.get(id);
  const said = (wire: string) => withoutPreamble(withoutImageNotes(wire));
  const mine = (wire: string) => (sent ? wire === sent.wire : said(wire) === row.text);
  queueEditing = true;
  try {
    const cleared = await attempt(tr("Could not change the queue", "无法修改队列"), () => activeClient.request("clear_queue"));
    if (!cleared) return;
    const rest = [
      ...cleared.steering.map((wire) => ({ wire, mode: "steer" as const })),
      ...cleared.followUp.map((wire) => ({ wire, mode: "followUp" as const })),
    ];
    const order = sent?.mode === "followUp" ? [...rest].reverse() : rest;
    const taken = order.find((item) => mine(item.wire)) ?? order.find((item) => said(item.wire) === row.text);
    if (taken) {
      rest.splice(rest.indexOf(taken), 1);
      batch(() => {
        held.dropStagedUser(id);
        queuedSends.delete(id);
        if (held === transcript) flush();
        if (edit && client === activeClient) {
          if (row.text) draft.set(draft() ? `${draft()}\n\n${row.text}` : row.text);
          if (sent?.images.length) {
            attachments.update((list) => [...list, ...sent.images.map((image, at) => ({ ...image, name: `image-${list.length + at + 1}` }))]);
          }
          if (sent?.handoff && !pendingHandoff()) pendingHandoff.set(sent.handoff);
        }
      });
    }
    // The others go back as they were sent. Their bubbles never left: the queue's next word covers them again.
    const spare = [...queuedSends.values()];
    const lost: string[] = [];
    for (const item of rest) {
      const at = spare.findIndex((known) => known.wire === item.wire && known.mode === item.mode);
      const images = at >= 0 ? spare.splice(at, 1)[0].images : [];
      try {
        await activeClient.request("prompt", {
          message: item.wire,
          ...(images.length ? { images } : {}),
          streamingBehavior: item.mode,
        });
      } catch {
        lost.push(said(item.wire));
      }
    }
    if (lost.length) {
      // What could not go back is not lost: it is in the composer, and said once.
      // The composer is the reader's wherever the switch landed — a detach does
      // not make the texts die with the parked session.
      held.dropQueuedMatching(lost);
      if (held === transcript) flushSoon();
      const text = lost.join("\n\n");
      draft.set(draft() ? `${draft()}\n\n${text}` : text);
      toast("warning", tr("Some queued messages could not be queued again; they are back in the composer.", "部分排队消息未能重新排队，已放回输入框。"));
    }
    if (edit && taken && client === activeClient) focusComposer();
  } finally {
    queueEditing = false;
    pruneQueuedSends();
  }
}

// ── Sessions ────────────────────────────────────────────────────────────────

export function findKnownSessionSummary(path: string | undefined): SessionSummary | undefined {
  if (!path) return undefined;
  return summaryByPath().get(path);
}

function hasConversationContent(): boolean {
  if (rows().length > 0 || (state()?.messageCount ?? 0) > 0 || Boolean(state()?.sessionName)) return true;
  const held = currentDaemonSession();
  if (isDaemonTaskSession(held)) return true;
  const file = state()?.sessionFile ?? held?.file;
  return Boolean(file && findKnownSessionSummary(file));
}

/**
 * Whether the open daemon session is tied to an active run, a session tree, an
 * existing conversation, or an external caller — if so, leaving it detaches
 * and opens a separate daemon session rather than switching files inside its process.
 */
function mustDetachOnSwitch(): boolean {
  if (hasActiveOrQueuedWork()) return true;
  if (hasConversationContent()) return true;
  const held = currentDaemonSession();
  if (held?.status === "working" || held?.status === "blocked" || held?.starting === true || held?.stopping === true) return true;
  if (held?.parentId || held?.persona || held?.initiator === "external") return true;
  if (held?.lineage?.length) return true;
  if (held && descendantSessionsOf(held.id).length > 0) return true;
  return false;
}

/**
 * Lets go of the open agent's view: the daemon keeps its process — a run in
 * progress keeps going off screen. The store lets go of it first — an exit
 * (a detach) the store asked for is not one to recover from (`routeExit`).
 */
function closeActive() {
  flushBufferedPersonaSends();
  const current = client;
  const hadWork = hasActiveOrQueuedWork();
  const leavingSession = currentDaemonSession();
  const leavingCwd = projectCwdOf(workspace(), leavingSession);
  client = undefined;
  clearPendingAttach();
  let heldSend = false;
  if (current) {
    const holds = clientSendHolds.get(current);
    if (holds && holds.size > 0) {
      heldSend = true;
      void Promise.allSettled([...holds]).then(() => {
        clientSendHolds.delete(current);
        clientDaemonId.delete(current);
        current.close();
      });
    } else {
      clientDaemonId.delete(current);
      current.close();
    }
  }
  if (
    leavingSession &&
    recoveredZombieIds.has(leavingSession.id) &&
    !hadWork &&
    !heldSend &&
    !leavingSession.file &&
    !rows().length &&
    !(state()?.messageCount) &&
    descendantSessionsOf(leavingSession.id).length === 0
  ) {
    retireDaemonSession(leavingSession.id);
  }
  // A run let go of keeps working off screen: re-list so its sidebar rows exist for the mark.
  if (hadWork) void refreshSessions(leavingCwd);
}

/**
 * Waits out the session change already under way, then lets this click be the
 * next one.
 *
 * A click is never thrown away because a change is in flight — the app is one
 * change at a time, and the newer click is the one that goes. The wait is
 * bounded: a change whose attach never answers is not one a click can wait for
 * for ever, and the click that gives up on it takes over (the older change
 * bails on its `generation` of its own accord).
 *
 * The latch is the last thing to trust: `busy` set with no change, no heading
 * and no revival behind it is a change that lost its owner (an agent restart
 * under it, `routeExit`'s) — nothing is coming, and clearing it is what makes
 * the click work instead of dying on the belief that a switch is on its way.
 */
export async function waitForChange(): Promise<void> {
  for (let rounds = 0; rounds < 8; rounds++) {
    const held = changeUnderWay;
    if (held) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bounded = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STARTUP_RPC_TIMEOUT_MS);
      });
      try {
        await Promise.race([held, bounded]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      continue;
    }
    if (heading()) {
      // A destination with no change behind it (a start, a revival) is followed the way the composer follows one.
      for (let wait = arrival; heading() && wait; wait = arrival === wait ? undefined : arrival) await wait;
      continue;
    }
    if (revival) {
      await revival;
      continue;
    }
    break;
  }
  // Nothing is in flight: a latch still set is a change that lost its owner — nothing is coming.
  if (!changeUnderWay && !heading() && !revival && busy()) busy.set(false);
}

/**
 * Runs `work` as the app's one session change. A change that is superseded —
 * by another click, or by an agent restarted under it — is over like any
 * other: whoever still holds the latch lifts it, so nothing is ever left
 * saying a switch is coming when none is.
 */
async function asChange<T>(work: () => Promise<T>): Promise<T> {
  let run!: Promise<T>;
  batch(() => {
    busy.set(true);
    run = work();
  });
  const done = run.then(
    () => undefined,
    () => undefined,
  );
  changeUnderWay = done;
  try {
    return await run;
  } finally {
    if (changeUnderWay === done) {
      changeUnderWay = undefined;
      busy.set(false);
    }
  }
}

/**
 * Switches to another session or folder under a new attach: the open session
 * is only detached — the daemon keeps its process, run and all, and its row
 * in the sidebar keeps its working mark. A rapid newer click preempts an
 * in-flight attach directly via `generation` instead of flashing the old target.
 */
async function switchInto(cwd: string, sessionPath: string | undefined, agentId = currentAgentId(), daemonId?: string): Promise<boolean> {
  return asChange(async () => {
    closeActive();
    let started!: Promise<void>;
    let mine = generation;
    batch(() => {
      setViewChat();
      pendingHandoff.set(undefined);
      renaming.set(false);
      started = start(cwd, sessionPath, agentId, undefined, daemonId);
      mine = generation;
      if (platform.desktop) focusComposer();
    });
    await started;
    if (mine === generation) focusComposer();
    return true;
  });
}

/** A change that showed its destination ahead and then did not happen: the agent's own session goes back on screen. */
async function stayPut() {
  // Nothing the destination's saved file read still in flight may show lands after a reverted change.
  snapshotEpoch++;
  clearLeavingGrace();
  clearPendingAttach();
  if (snapPending()) snapPending.set(false);
  revertLastComposerDraftSwap();
  if (!early) return;
  early = false;
  // The destination shown ahead goes back where it was kept; the session that stays comes back from there too (`landHistory`).
  if (ahead?.transcript === transcript) {
    cacheVisitedTranscript(ahead.file, ahead.daemonId, ahead.transcript);
    transcript = new Transcript(() => activeLanguage(), { persona: () => isPersonaSession() });
    shownVersion = -1;
  }
  ahead = undefined;
  await syncSession().catch(() => undefined);
}

async function settle() {
  if (running() || bashRunning()) await stop();
}

async function changeSession(what: string, action: () => Promise<{ cancelled: boolean }>, target?: { file?: string }, clearAttachments = false): Promise<boolean> {
  // The inner call is the change itself; a change heading for a file is not one to wait behind.
  if (target) return headFor({ cwd: workspace(), file: target.file }, () => changeSession(what, action, undefined, false));
  if (busy()) await waitForChange();
  const mine = generation;
  let releaseReset: (() => void) | undefined;
  const myReset = new Promise<void>((resolve) => {
    releaseReset = resolve;
  });
  resetting = myReset;
  return asChange(async () => {
    try {
      const oldFile = state()?.sessionFile ?? currentDaemonSession()?.file;
      const oldDid = openDaemonId();
      flushBufferedPersonaSends();
      await settle();
      if (mine !== generation) return false;
      const { cancelled } = await action();
      if (mine !== generation) return false;
      if (cancelled) {
        toast("info", tr("An extension cancelled the change.", "扩展已取消该操作。"));
        await stayPut();
        return false;
      }
      if (oldFile) {
        visited.delete(oldFile);
        dirtyVisitedFiles.delete(oldFile);
      }
      if (oldDid) {
        visitedByDaemon.delete(oldDid);
        dirtyVisitedDaemons.delete(oldDid);
      }
      batch(() => {
        setViewChat();
        pendingHandoff.set(undefined);
        if (isPersonaSession()) clearPipReply();
        renaming.set(false);
        if (clearAttachments) attachments.set([]);
        running.set(false);
        bashRunning.set(false);
        activity.set({ kind: "idle" });
        queue.set({ steering: [], followUp: [] });
        dialogs.set([]);
        statuses.set({});
        widgets.set({});
      });
      bashRequestId = undefined;
      await syncSession();
      if (mine !== generation) return false;
      refreshSessions();
      focusComposer();
      return true;
    } catch (error) {
      if (mine !== generation) return false;
      toast("error", isMobile() ? humanizeMobileError(error, what) : `${what}: ${message(error)}`);
      await stayPut();
      return false;
    } finally {
      if (resetting === myReset) resetting = undefined;
      releaseReset?.();
    }
  });
}

/** Starts a fresh session, then puts back the model, thinking, and initial permission mode for this agent. */
async function requestNewSession() {
  const result = await request("new_session");
  if (!result.cancelled) {
    currentRuntimeMode.set(preferredRuntimeMode());
    if (openDaemonId()) daemonClient?.setRuntimeMode(openDaemonId()!, preferredRuntimeMode());
    await applySessionChoices();
  }
  return result;
}

/** Where work started from the screen runs: its project, or — from Pip's notes — the latest project. */
function workCwd() {
  const cwd = activeProjectPath() || workspace();
  return isPersonaFolder(cwd) ? (recentWorkspaces()[0] ?? cwd) : cwd;
}

export function newSession(agentId?: string) {
  pendingHandoff.set(undefined);
  const rootCwd = workCwd();
  const targetAgentId = agentId ?? agentIdForNewSession();
  if (isDraftAhead() && heading()?.cwd === rootCwd && (!heading()?.agentId || heading()?.agentId === targetAgentId)) {
    setViewChat();
    return focusComposer();
  }
  if (phase().name !== "ready") {
    busy.set(false);
    setViewChat();
    return start(rootCwd, undefined, targetAgentId);
  }
  if (isSwitching()) {
    if (!heading()?.file && !heading()?.daemonId && !busy() && (!heading()?.agentId || heading()?.agentId === targetAgentId)) return focusComposer();
    busy.set(false);
    setViewChat();
    return start(rootCwd, undefined, targetAgentId);
  }
  if (!rows().length && !(state()?.messageCount) && !mustDetachOnSwitch() && targetAgentId === currentAgentId()) {
    setViewChat();
    return focusComposer();
  }
  if (mustDetachOnSwitch() || rootCwd !== workspace() || targetAgentId !== currentAgentId()) {
    return switchInto(rootCwd, undefined, targetAgentId);
  }
  return changeSession(tr("Could not start a session", "无法新建会话"), requestNewSession, {});
}

async function savedExternalAgent(path: string) {
  const snap = await readSwitchSnapshot(path, false, isPersonaSessionPath(path)).catch(() => undefined);
  if (snap) rememberPrefetchedSnapshot(path, snap);
  return snap?.agentId || "claude";
}

async function openSessionFile(path: string, ownerAgentId?: string) {
  const held = daemonSessionByFile(path);
  const targetCwd = held?.cwd ?? activeProjectPath() ?? workspace();
  const neededAgent = held?.agentId || ownerAgentId || (path.endsWith(".pipi-agent.jsonl") ? await savedExternalAgent(path) : "pi");
  const own = held !== undefined && held.id === openDaemonId();
  if (neededAgent !== currentAgentId() || phase().name !== "ready" || isSwitching() || (held !== undefined && !own) || mustDetachOnSwitch() || targetCwd !== workspace()) {
    if (phase().name === "ready" && !isSwitching()) {
      return switchInto(targetCwd, path, neededAgent, held?.id);
    }
    let started!: Promise<void>;
    batch(() => {
      busy.set(false);
      setViewChat();
      pendingHandoff.set(undefined);
      renaming.set(false);
      started = start(targetCwd, path, neededAgent, undefined, held?.id);
      if (platform.desktop) focusComposer();
    });
    await started;
    return true;
  }
  return changeSession(tr("Could not open the session", "无法打开会话"), () => request("switch_session", { sessionPath: path }), { file: path });
}

export function openSession(path: string, cwd?: string, ownerAgentId?: string) {
  markSessionRead(path);
  const held = daemonSessionByFile(path);
  const effectiveCwd = cwd ?? (held ? projectCwdOf(held.cwd, held) : undefined);
  if (effectiveCwd && effectiveCwd !== activeProjectPath()) {
    const summary = (sessionsByWorkspace()[effectiveCwd] ?? []).find((s) => s.path === path) ?? findKnownSessionSummary(path);
    return openWorkspace(held?.cwd ?? effectiveCwd, path, ownerAgentId ?? held?.agentId ?? summary?.agentId);
  }
  if ((path === state()?.sessionFile && phase().name === "ready" && !isSwitching()) || heading()?.file === path) {
    setViewChat();
    focusComposer();
    return;
  }
  const summary = findKnownSessionSummary(path);
  return openSessionFile(path, ownerAgentId ?? summary?.agentId);
}

export function duplicateSession() {
  if (running() || bashRunning()) {
    toast("info", tr("Wait for the run to finish before duplicating.", "请等待当前运行结束后再复制会话。"));
    return Promise.resolve(false);
  }
  return changeSession(tr("Could not duplicate the session", "无法复制会话"), () => request("clone"), undefined, true);
}

export async function forkFrom(targetOrIndex: number | { index: number; entryId?: string }) {
  if (running() || bashRunning()) {
    toast("info", tr("Wait for the run to finish before forking.", "请等待当前运行结束后再创建分支。"));
    return;
  }
  const index = typeof targetOrIndex === "number" ? targetOrIndex : targetOrIndex.index;
  const entryId = typeof targetOrIndex === "number" ? undefined : targetOrIndex.entryId;
  // When only a tail window is loaded, a local screen ordinal is shifted relative
  // to Pi's full `get_fork_messages` list — require a stable `entryId` instead.
  if (!entryId && activeTranscriptHasEarlier()) {
    toast("warning", tr("This message cannot be forked from.", "无法从这条消息创建分支。"));
    return;
  }
  const candidates = await attempt(tr("Could not fork", "无法创建分支"), () => request("get_fork_messages"));
  const target = entryId
    ? candidates?.messages.find((m) => m.entryId === entryId)
    : candidates?.messages[index];
  if (!target) return void toast("warning", tr("This message cannot be forked from.", "无法从这条消息创建分支。"));
  let text = "";
  const ok = await changeSession(tr("Could not fork", "无法创建分支"), async () => {
    const result = await request("fork", { entryId: target.entryId });
    // Pi hands the message back as the model got it: the draft is what the person wrote.
    text = withoutPreamble(withoutImageNotes(result.text ?? ""));
    return result;
  }, undefined, true);
  if (ok && text) draft.set(text);
}

export function startRenaming() {
  setViewChat();
  renaming.set(true);
}

export function cancelRenaming() {
  renaming.set(false);
}

export async function renameSession(name: string) {
  renaming.set(false);
  const next = name.trim();
  const before = state()?.sessionName;
  if (!next || next === before) return;
  state.update((s) => s && { ...s, sessionName: next });
  refreshSessions();
  let renamed = false;
  await attempt(tr("Could not rename", "无法重命名"), async () => {
    await request("set_session_name", { name: next });
    renamed = true;
  });
  if (!renamed) {
    state.update((s) => s && { ...s, sessionName: before });
    refreshSessions();
  }
}

/**
 * Archives a session without touching its `.jsonl` file on disk: moves it out
 * of active workspace and recent lists into Archive, where it can be read or
 * restored anytime. Running conversations ask for confirmation
 * before interrupting the run.
 */
export async function archiveSession(path: string, cwd = workspace(), options?: { force?: boolean }) {
  if (!path || isSessionArchived(path)) return;
  const force = options?.force === true;
  if (!force && isSessionRunning(path)) {
    toast("warning", tr("This conversation is still running. Archive it after it finishes.", "对话仍在运行，结束后再归档。"), {
      durationMs: 7000,
      action: {
        label: tr("Archive anyway", "仍然归档"),
        onPress: () => void archiveSession(path, cwd, { force: true }),
      },
    });
    return;
  }
  const summary =
    sessions().find((s) => s.path === path) ??
    (sessionsByWorkspace()[cwd] ?? []).find((s) => s.path === path);
  const title =
    path === state()?.sessionFile
      ? currentTitle()
      : summary
        ? sessionDisplayTitle(summary, tr("Conversation", "对话"))
        : (daemonSessionByFile(path) ? daemonSessionTitle(daemonSessionByFile(path)!, tr("Conversation", "对话")) : tr("Conversation", "对话"));
  const held = daemonSessionByFile(path);
  const open = path === state()?.sessionFile;
  // A background session holding this file ends with it; the open one detaches onto a fresh draft.
  if (held?.loaded && held.id !== openDaemonId()) quietKill(held.id);
  // The list moves at once; leaving the open session follows, and puts the row back if it cannot.
  setSessionArchived(path, true, cwd);
  backend().notifyArchive?.(path, true, cwd);
  if (open) {
    const openId = openDaemonId();
    const left = await switchInto(activeProjectPath() || workspace(), undefined, currentAgentId());
    if (!left) {
      setSessionArchived(path, false);
      backend().notifyArchive?.(path, false);
      return;
    }
    if (openId) quietKill(openId);
  }
  toast("info", tf("“{title}” archived.", "「{title}」已归档。", {"title": title}), {
    icon: "archive",
    action: {
      label: tr("View archive", "查看归档"),
      onPress: () => showSettings("archive"),
    },
  });
}

/**
 * A deleted file's archive mark goes with it — unless the daemon still holds a
 * record of the session (one started under another, which its tree would list
 * again, file or no file): there the mark stays, as `gone`.
 */
function forgetDeletedSession(path: string) {
  if (daemonSessionByFile(path)) markArchivedSessionGone(path);
  else clearArchivedSessionPref(path);
}

/**
 * Archives a daemon session from its row in the sidebar: when it has a saved
 * transcript file on disk, tucks that file into Archive; when it never wrote a
 * transcript file (e.g. a start or run that failed before any message landed),
 * retires the dead daemon session cleanly so the user is never stuck with an
 * un-archivable row.
 */
export async function archiveDaemonSession(sessionId: string, options?: { force?: boolean }) {
  const session = daemonSessionOfId(sessionId);
  if (!session) return;
  const force = options?.force === true;
  const working = session.status === "working" || session.status === "blocked" || session.starting === true || session.stopping === true || (session.id === openDaemonId() && isRunning());
  if (!force && working) {
    toast("warning", tr("This conversation is still running. Archive it after it finishes.", "对话仍在运行，结束后再归档。"), {
      durationMs: 7000,
      action: {
        label: tr("Archive anyway", "仍然归档"),
        onPress: () => void archiveDaemonSession(sessionId, { force: true }),
      },
    });
    return;
  }
  const cwd = projectCwdOf(session.cwd, session);
  const snapshot = session.file ? await backend().readSessionSnapshot(session.file).catch(() => undefined) : undefined;
  const hasSaved = Boolean(
    session.file &&
      (sessions().some((s) => s.path === session.file) ||
        (sessionsByWorkspace()[cwd] ?? []).some((s) => s.path === session.file) ||
        (snapshot && snapshot.messages.length > 0)),
  );
  if (session.file && hasSaved) {
    await archiveSession(session.file, cwd, { force });
    return;
  }
  const title = daemonSessionTitle(session, tr("New session", "新会话"));
  const wasOpen = session.id === openDaemonId();
  if (wasOpen) {
    closeActive();
    openDaemonId.set(undefined);
  }
  retireDaemonSession(session.id);
  if (wasOpen) {
    await start(cwd, undefined, currentAgentId());
  }
  toast("info", tf("“{title}” archived.", "「{title}」已归档。", {"title": title}), { icon: "archive" });
}

/** Permanently deletes a daemon session (and its transcript file when present). */
export async function removeDaemonSession(sessionId: string) {
  const session = daemonSessionOfId(sessionId);
  if (!session) return;
  const cwd = projectCwdOf(session.cwd, session);
  const file = session.file;
  const wasOpen = session.id === openDaemonId();
  if (wasOpen) {
    closeActive();
    openDaemonId.set(undefined);
  }
  retireDaemonSession(session.id);
  if (file) {
    visited.delete(file);
    await backend().deleteSession(file).catch(() => undefined);
    clearArchivedSessionPref(file);
    sessionsByWorkspace.update((all) => {
      const list = all[cwd];
      return list ? { ...all, [cwd]: list.filter((s) => s.path !== file) } : all;
    });
    if (cwd === workspace()) sessions.update((list) => list.filter((s) => s.path !== file));
    void refreshSessions(cwd);
  }
  if (wasOpen) {
    await start(cwd, undefined, currentAgentId());
  }
}

/** Restores an archived session back into its workspace's active list. */
export function unarchiveSession(path: string) {
  if (!path || !isSessionArchived(path)) return;
  const targetCwd = archivedSessions()[path]?.cwd;
  setSessionArchived(path, false);
  backend().notifyArchive?.(path, false);
  if (
    targetCwd &&
    targetCwd !== workspace() &&
    !recentWorkspaces().includes(targetCwd) &&
    !isEphemeralWorkspacePath(targetCwd) &&
    !missingWorkspacesSignal().has(targetCwd)
  ) {
    ensureWorkspaceListed(targetCwd);
    setWorkspaceCollapsed(targetCwd, false);
  }
  toast("info", tr("Restored from Archive.", "已从归档恢复。"));
}

/**
 * Permanently deletes all currently archived session files across workspaces,
 * keeping any session that was restored before deletion ran.
 */
export async function deleteAllArchivedSessions() {
  const targets = archivedSessionItems();
  if (targets.length === 0) return;
  const openFile = state()?.sessionFile;
  if (openFile && targets.some((t) => t.session.path === openFile)) {
    const left = await switchInto(activeProjectPath() || workspace(), undefined, currentAgentId());
    if (!left) return;
  }
  let deleted = 0;
  let failed = 0;
  const affectedCwds = new Set<string>();
  for (const { session, cwd } of targets) {
    if (!isSessionArchived(session.path)) continue;
    const held = daemonSessionByFile(session.path);
    if (held?.loaded && held.id !== openDaemonId()) quietKill(held.id);
    try {
      await backend().deleteSession(session.path);
      if (held) retireDaemonSession(held.id);
      forgetDeletedSession(session.path);
      affectedCwds.add(cwd);
      deleted++;
    } catch {
      failed++;
    }
  }
  for (const cwd of affectedCwds) void refreshSessions(cwd);
  void refreshUsageStats();
  if (failed > 0) {
    toast("warning", tf("Deleted {deleted} archived sessions; {failed} could not be deleted.", "已删除 {deleted} 个归档会话，{failed} 个未能删除。", {"deleted": deleted, "failed": failed}));
  } else if (deleted > 0) {
    toast("info", tp(deleted, "Deleted {count} archived session.", "Deleted {count} archived sessions.", "已删除 {count} 个归档会话。"));
  }
}

export async function archiveCurrentSession() {
  const file = state()?.sessionFile;
  if (!file) return;
  await archiveSession(file, workspace());
}

export function unarchiveCurrentSession() {
  const file = state()?.sessionFile;
  if (!file) return;
  unarchiveSession(file);
}

export async function toggleArchiveCurrentSession() {
  const file = state()?.sessionFile;
  if (!file) return;
  if (isSessionArchived(file)) unarchiveSession(file);
  else await archiveSession(file, workspace());
}

export async function removeSession(path: string, cwd = workspace(), options?: { throwOnError?: boolean }) {
  if (path === state()?.sessionFile) {
    const left = await switchInto(activeProjectPath() || cwd, undefined, currentAgentId());
    if (!left) return;
  }
  // Deleting a run that is still going off screen stops it first: its file is going away.
  const held = daemonSessionByFile(path);
  if (held?.loaded && held.id !== openDaemonId()) quietKill(held.id);
  visited.delete(path);
  if (options?.throwOnError) await backend().deleteSession(path);
  else await attempt(tr("Could not delete the session", "无法删除会话"), () => backend().deleteSession(path));
  if (held) retireDaemonSession(held.id);
  forgetDeletedSession(path);
  sessionsByWorkspace.update((all) => {
    const list = all[cwd];
    return list ? { ...all, [cwd]: list.filter((session) => session.path !== path) } : all;
  });
  if (cwd === workspace()) sessions.update((list) => list.filter((session) => session.path !== path));
  refreshSessions(cwd);
}

/** Compacts the context now; `instructions` say what the summary should keep (`/compact <instructions>`). */
export async function compactNow(instructions?: string) {
  if (running()) return void toast("info", tr("Wait for the run to finish before compacting.", "请等待当前运行结束后再压缩。"));
  await attempt(tr("Compaction failed", "压缩失败"), () => request("compact", instructions ? { customInstructions: instructions } : {}));
  refreshStats();
}

export async function exportHtml() {
  const result = await attempt(tr("Export failed", "导出失败"), () => request("export_html"));
  if (result) toast("success", tf("Exported to {path}", "已导出至 {path}", {"path": result.path}));
}

export async function copyLastReply() {
  const result = await attempt(tr("Could not copy", "无法复制"), () => request("get_last_assistant_text"));
  if (!result?.text) return void toast("info", tr("There is no reply to copy yet.", "暂无可复制的回复。"));
  await copyText(result.text);
}

export async function copyText(text: string) {
  await attempt(tr("Could not copy", "无法复制"), () => Clipboard.writeText(text));
  toast("success", tr("Copied", "已复制"));
}

/** Copies a message from its own button: the button says it was copied, so only a failure toasts. */
export async function copyMessage(text: string): Promise<boolean> {
  return (await attempt(tr("Could not copy", "无法复制"), async () => (await Clipboard.writeText(text), true))) ?? false;
}

// ── Model and behavior ──────────────────────────────────────────────────────

export async function chooseModel(model: Model) {
  const mine = generation;
  const persona = isPersonaSession();
  // During an optimistic new session or switch, remember the pick immediately so the
  // chip updates with zero wait and `finishFreshLaunch` applies it as soon as connected.
  if (phase().name === "starting" || isSwitching() || !client) {
    rememberCurrentSessionChoice({ model: { provider: model.provider, id: model.id }, ...(persona ? { modelConfigs: {} } : {}) });
    rememberSessionModel(currentAgentId(), { model });
    return;
  }
  const chosen = await attempt(tr("Could not switch model", "无法切换模型"), () => request("set_model", { provider: model.provider, modelId: model.id }));
  if (!chosen) return;
  rememberCurrentSessionChoice({ model: { provider: chosen.provider, id: chosen.id }, ...(persona ? { modelConfigs: {} } : {}) });
  rememberSessionModel(currentAgentId(), { model: chosen });
  if (mine !== generation) return;
  state.update((s) => s && { ...s, model: chosen });
  await Promise.all([refreshLevels(), refreshState().catch(() => undefined), refreshStats()]);
}

export async function chooseThinkingLevel(level: ThinkingLevel) {
  if (phase().name === "starting" || isSwitching() || !client) {
    rememberCurrentSessionChoice({ thinkingLevel: level });
    rememberSessionModel(currentAgentId(), { thinkingLevel: level });
    return;
  }
  const applied = await attempt(tr("Could not change thinking", "无法更改思考深度"), async () => {
    await request("set_thinking_level", { level });
    return true;
  });
  if (!applied) return;
  // The preference is the user's abstract pick; the session state is the engine's truth
  // (an ACP model may clamp max to the highest rung it actually offers).
  rememberCurrentSessionChoice({ thinkingLevel: level });
  rememberSessionModel(currentAgentId(), { thinkingLevel: level });
  const actual = await refreshState().catch(() => undefined);
  if (!actual) state.update((s) => s && { ...s, thinkingLevel: level });
}

/** Changes an engine-reported model-adjacent selector (ACP `model_config`, typically Devin's speed). */
export async function chooseModelConfig(configId: string, value: string | boolean) {
  const remember = () => {
    if (isPersonaSession()) rememberCurrentSessionChoice({ modelConfigs: { ...currentSessionChoice()?.modelConfigs, [configId]: value } });
  };
  if (phase().name === "starting" || isSwitching() || !client) {
    remember();
    return;
  }
  const applied = await attempt(tr("Could not change model setting", "无法更改模型设置"), async () => {
    await request("set_model_config", { configId, value });
    return true;
  });
  if (!applied) return;
  remember();
  await refreshState().catch(() => undefined);
}

export async function setSteeringMode(mode: QueueMode) {
  await attempt(tr("Could not change steering", "无法更改引导模式"), () => request("set_steering_mode", { mode }));
  state.update((s) => s && { ...s, steeringMode: mode });
}

export async function setFollowUpMode(mode: QueueMode) {
  await attempt(tr("Could not change follow-ups", "无法更改追问模式"), () => request("set_follow_up_mode", { mode }));
  state.update((s) => s && { ...s, followUpMode: mode });
}

export async function setAutoCompaction(enabled: boolean) {
  await attempt(tr("Could not change compaction", "无法更改自动压缩"), () => request("set_auto_compaction", { enabled }));
  state.update((s) => s && { ...s, autoCompactionEnabled: enabled });
}

export async function setAutoRetry(enabled: boolean) {
  rememberAutoRetry(enabled);
  await attempt(tr("Could not change retry", "无法更改自动重试"), () => request("set_auto_retry", { enabled }));
}

// ── Credentials ─────────────────────────────────────────────────────────────

export async function saveProviderKey(provider: string, key: string) {
  const saved = await attempt(tr("Could not save the key", "无法保存密钥"), async () => {
    await backend().saveApiKey(provider, key);
    return true;
  });
  if (!saved) return false;
  modelsByAgent.delete("pi");
  levelsByAgent.delete("pi");
  daemonClient?.clearCatalog("pi");
  // Only a running Pi has a key to load: a session on another agent is left alone.
  if (activeAgent().driver !== "pi") {
    await refreshCredentials();
    toast("success", tr("Key saved. Pi loads it the next time it starts.", "密钥已保存，Pi 下次启动时加载。"));
    return true;
  }
  await restartPi();
  const connected = models().some((model) => model.provider === provider);
  toast(
    connected ? "success" : "warning",
    connected
      ? tr("Key saved. The provider's models are ready.", "密钥已保存，该服务商的模型已就绪。")
      : tf("Key saved, but {name} lists no models for this provider yet.", "密钥已保存，但 {name} 尚未列出该服务商的模型。", {"name": activeAgent().name}),
  );
  return true;
}

export async function removeProviderKey(provider: string) {
  const removed = await attempt(tr("Could not remove the credential", "无法移除凭据"), async () => {
    await backend().removeCredential(provider);
    return true;
  });
  if (!removed) return;
  if (activeAgent().driver === "pi") {
    modelsByAgent.delete("pi");
    levelsByAgent.delete("pi");
    daemonClient?.clearCatalog("pi");
    await restartPi();
  }
  else await refreshCredentials();
}

// ── Navigation ──────────────────────────────────────────────────────────────

export function showChat() {
  setViewChat();
  focusComposer();
}

/** Opens the document tab's editor on `docId` (the document's file path); the chat session stays attached. */
export function showDoc(docId: string) {
  const cur = view();
  batch(() => {
    returnTarget.set(null);
    if (personaInspectorState().open && personaInspectorState().targetPane === "primary") closePersonaInspector();
    if (cur.name !== "doc" || cur.docId !== docId) view.set({ name: "doc", docId });
  });
}

export function openGroupChat(groupId: string) {
  closeDesktopNotificationForTarget({ kind: "group", groupId });
  const cur = view();
  batch(() => {
    returnTarget.set(null);
    if (personaInspectorState().open && personaInspectorState().targetPane === "primary") closePersonaInspector();
    if (cur.name !== "group" || cur.groupId !== groupId) view.set({ name: "group", groupId });
  });
  clearGroupUnread(groupId);
  void daemonClient?.markGroupRead(groupId).catch(() => {});
}

export async function createGroupAction(name: string, memberPersonaIds: string[], defaultPersonaId?: string): Promise<string | undefined> {
  const daemon = await ensureDaemon();
  if (!daemon) return undefined;
  const group = await daemon.createGroup({ name, memberPersonaIds, defaultPersonaId });
  upsertGroup(group);
  return group.id;
}

export async function updateGroupAction(groupId: string, patch: { name?: string; memberPersonaIds?: string[]; defaultPersonaId?: string }): Promise<boolean> {
  const daemon = await ensureDaemon();
  if (!daemon) return false;
  const group = await daemon.updateGroup(groupId, patch);
  upsertGroup(group);
  return true;
}

export async function deleteGroupAction(groupId: string): Promise<boolean> {
  const daemon = await ensureDaemon();
  if (!daemon) return false;
  await daemon.deleteGroup(groupId);
  handleGroupRemoved(groupId);
  return true;
}

export async function sendGroupMessageAction(
  groupId: string,
  message: string,
  mentions?: string[],
  attachments?: string[],
  images?: ImageContent[],
): Promise<void> {
  const daemon = await ensureDaemon();
  if (!daemon) throw new Error(tr("The session daemon is not available", "会话守护进程不可用"));
  await daemon.sendGroupMessage(groupId, message, {
    ...(mentions?.length ? { mentions } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(images?.length ? { images } : {}),
  });
}

export async function markGroupReadAction(groupId: string): Promise<void> {
  clearGroupUnread(groupId);
  const daemon = await ensureDaemon();
  if (!daemon) return;
  await daemon.markGroupRead(groupId);
}

type AgentSpaceView = Extract<OverlayStageView, { name: "agent-space" }>;
type AutomationsStageView = Extract<OverlayStageView, { name: "automations" }>;

/**
 * Enters a workspace stage. Only a jump from a base surface records the return
 * target: moving between stages keeps the original way back intact.
 */
export function enterOverlayStage(next: OverlayStageView) {
  const cur = view();
  batch(() => {
    if (isBaseView(cur)) returnTarget.set(cur);
    view.set(next);
  });
}

/**
 * Compatibility router for Super Agent details:
 * - No `tab` (or `"settings"`) opens the native `RightInspector` beside the conversation.
 * - `"persona"` enters the slim `PersonaRulesStage` (`PERSONA.md` editor).
 * - `"memory"` routes to Settings → Memory; `"automations"` routes to the global Automations stage.
 */
export function openAgentSpace(
  personaId?: string,
  tab?: AgentSpaceTab,
  options: { triggerId?: string; editTriggerId?: string; createAutomation?: { preset?: TriggerSourceType }; automationScope?: "persona" | "all" } = {},
) {
  const id = personaId || activePersonaId() || "default";
  if (tab === "memory") {
    closePersonaInspector();
    showSettings("memory");
    return;
  }
  if (tab === "automations") {
    closePersonaInspector();
    openAutomationsStage({
      ...(options.triggerId !== undefined ? { triggerId: options.triggerId } : {}),
      ...(options.editTriggerId !== undefined ? { editTriggerId: options.editTriggerId } : {}),
      ...(options.createAutomation ? { createAutomation: { ...options.createAutomation, personaId: id } } : {}),
      ...(options.automationScope === "persona" ? { filterPersonaId: id } : {}),
    });
    return;
  }
  if (tab === "persona") {
    const next: AgentSpaceView = {
      name: "agent-space",
      personaId: id,
      subview: "persona",
    };
    enterOverlayStage(next);
    return;
  }
  if (view().name === "agent-space") leaveStage();
  openPersonaInspector(id, "primary");
}

/** Switches between the `PERSONA.md` stage and the live chat + inspector without losing the return target. */
export function setAgentSpaceSubview(subview: "persona" | undefined) {
  const cur = view();
  if (subview === "persona") {
    const personaId = cur.name === "agent-space" ? cur.personaId : personaInspectorState().personaId || activePersonaId() || "default";
    enterOverlayStage({ name: "agent-space", personaId, subview: "persona" });
    return;
  }
  if (cur.name === "agent-space") {
    const id = cur.personaId;
    leaveStage();
    openPersonaInspector(id, "primary");
  }
}

/** Opens the global live Automations watchboard stage across all Super Agents. */
export function openAutomationsStage(options: Omit<AutomationsStageView, "name"> = {}) {
  closePersonaInspector();
  const next: AutomationsStageView = {
    name: "automations",
    ...(options.triggerId !== undefined ? { triggerId: options.triggerId } : {}),
    ...(options.editTriggerId !== undefined ? { editTriggerId: options.editTriggerId } : {}),
    ...(options.createAutomation !== undefined ? { createAutomation: options.createAutomation } : {}),
    ...(options.filterPersonaId !== undefined ? { filterPersonaId: options.filterPersonaId } : {}),
  };
  enterOverlayStage(next);
}

/** Patches the open Automations watchboard route (e.g. clearing one-shot create/edit hints) without touching the return target. */
export function updateAutomationsStageView(patch: Partial<Omit<AutomationsStageView, "name">>) {
  const cur = view();
  if (cur.name !== "automations") return;
  const next: AutomationsStageView = { ...cur };
  if (Object.prototype.hasOwnProperty.call(patch, "triggerId")) {
    if (patch.triggerId === undefined) delete next.triggerId;
    else next.triggerId = patch.triggerId;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "editTriggerId")) {
    if (patch.editTriggerId === undefined) delete next.editTriggerId;
    else next.editTriggerId = patch.editTriggerId;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "createAutomation")) {
    if (patch.createAutomation === undefined) delete next.createAutomation;
    else next.createAutomation = patch.createAutomation;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "filterPersonaId")) {
    if (patch.filterPersonaId === undefined) delete next.filterPersonaId;
    else next.filterPersonaId = patch.filterPersonaId;
  }
  enterOverlayStage(next);
}

export function openCreateStage(options: { view?: CreateStageView; presetId?: PresetId; nameDraft?: string; chips?: string[]; intent?: "group" } = {}) {
  closePersonaInspector();
  enterOverlayStage({
    name: "create",
    ...(options.view !== undefined ? { view: options.view } : {}),
    ...(options.presetId !== undefined ? { presetId: options.presetId } : {}),
    ...(options.nameDraft !== undefined ? { nameDraft: options.nameDraft } : {}),
    ...(options.chips !== undefined ? { chips: [...options.chips] } : {}),
    ...(options.intent !== undefined ? { intent: options.intent } : {}),
  });
}

export function openCompareStage() {
  closePersonaInspector();
  enterOverlayStage({ name: "compare" });
}

/** Leaves whichever workspace stage is open for the base surface it covers. */
export function leaveStage() {
  const cur = view();
  if (!isOverlayStageView(cur)) return;
  const back = untracked(returnTarget) ?? { name: "chat" as const };
  batch(() => {
    returnTarget.set(null);
    view.set(back);
  });
}

export function showSettings(section: SettingsSection = "general") {
  void refreshNotificationPermission();
  closePersonaInspector();
  const cur = view();
  if (cur.name !== "settings" || cur.section !== section || cur.agent !== undefined) {
    enterOverlayStage({ name: "settings", section });
  }
  if (section === "usage") void refreshUsageStats();
}

/** Opens Settings on one agent's configuration (the active agent's by default): every agent is set up under Agents. */
export function showAgentSettings(agentId: string = currentAgentId()) {
  closePersonaInspector();
  const cur = view();
  if (cur.name !== "settings" || cur.section !== "agents" || cur.agent !== agentId) {
    enterOverlayStage({ name: "settings", section: "agents", agent: agentId });
  }
}

/** Leaves Settings for the surface it covered, defaulting to the chat when it came from nowhere else. */
export function leaveSettings() {
  // Escape and the layer's own close can both answer one key press: the second finds Settings already gone.
  if (view().name !== "settings") return;
  leaveStage();
}

export function setPaletteOpen(open: boolean) {
  paletteOpen.set(open);
}

/** Opens the composer's model list, as a press on its chip does. */
export function openModelPicker() {
  setViewChat();
  modelPickerAsk.set(0);
}

// ── Wallpaper ────────────────────────────────────────────────────────────────

export {
  wallpaper,
  wallpaperAgentReactive,
  wallpaperEffect,
  wallpaperFolder,
  wallpaperHistory,
  wallpaperInteractive,
  wallpaperMuted,
  wallpaperPaused,
  wallpaperPauseMode,
  wallpaperSource,
  wallpaperThemeColors,
  wallpaperVideoClickAction,
};

const MAX_WALLPAPER_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_WALLPAPER_VIDEO_INSPECT_BYTES = 32 * 1024 * 1024;
const MAX_WALLPAPER_VIDEO_COPY_BYTES = 8 * 1024 * 1024;

function wallpapersDir(): string {
  return `${backend().dataDir().replace(/\/$/, "")}/new-thread-backgrounds`;
}

function isPathInsideFolder(filePath: string, folderPath?: string): boolean {
  if (!folderPath) return false;
  const cleanFolder = folderPath.replace(/\/$/, "");
  return filePath === cleanFolder || filePath.startsWith(`${cleanFolder}/`);
}

async function resolveWallpaperSource(
  sourcePath: string,
): Promise<{ mediaPath: string; title?: string; dominantColor?: string }> {
  if (!DYNAMIC_WALLPAPER_ENABLED) {
    return { mediaPath: sourcePath };
  }
  let cleanPath = sourcePath.replace(/\/$/, "");
  try {
    const st = await fs.stat(cleanPath);
    if (st.isDirectory()) {
      cleanPath = `${cleanPath}/project.json`;
    }
  } catch {
    // Proceed with sourcePath directly
  }

  if (cleanPath.toLowerCase().endsWith("/project.json") || cleanPath.toLowerCase() === "project.json") {
    const jsonText = await fs.readFile(cleanPath, "utf8");
    const project = parseWallpaperEngineProject(jsonText);
    if (!project) {
      throw new Error(
        tr("Invalid Wallpaper Engine project.json file.", "无效的 Wallpaper Engine project.json 文件。"),
      );
    }
    const slash = cleanPath.lastIndexOf("/");
    const dir = slash >= 0 ? cleanPath.slice(0, slash) : ".";
    const candidatePath = `${dir}/${project.file}`;
    if (isSupportedWallpaperPath(candidatePath)) {
      return {
        mediaPath: candidatePath,
        title: project.title,
        dominantColor: project.dominantColor,
      };
    }
    // If project.file is a scene/web entry, check if the folder contains a direct video/image asset
    try {
      const entries = await fs.readdir(dir);
      const fallback =
        entries.find((e) => !e.startsWith(".") && isVideoWallpaperPath(e)) ??
        entries.find((e) => !e.startsWith(".") && isSupportedWallpaperPath(e));
      if (fallback) {
        return {
          mediaPath: `${dir}/${fallback}`,
          title: project.title,
          dominantColor: project.dominantColor,
        };
      }
    } catch {
      // Ignore directory fallback error
    }
    throw new Error(
      tr(
        "This Wallpaper Engine project does not contain a supported video or image file.",
        "该 Wallpaper Engine 壁纸不包含受支持的视频或图片文件。",
      ),
    );
  }

  return { mediaPath: sourcePath };
}

async function applyWallpaperFile(sourcePath: string, recordInHistory = true): Promise<boolean> {
  const resolved = await resolveWallpaperSource(sourcePath);
  const mediaPath = resolved.mediaPath;
  const isVideo = isVideoWallpaperPath(mediaPath);
  const dir = wallpapersDir();

  const applyImageMedia = async (bytes: Uint8Array): Promise<boolean> => {
    const info = inspectImageBytes(bytes);
    if (!info) {
      throw new Error(tr("Unsupported or corrupted image file.", "不支持或已损坏的图片文件。"));
    }
    const fileName = resolved.title || mediaPath.split("/").pop() || `wallpaper.${info.format}`;
    const dot = mediaPath.lastIndexOf(".");
    const ext = dot >= 0 ? mediaPath.slice(dot + 1).toLowerCase() : info.format;
    let targetPath = mediaPath;

    try {
      await fs.mkdir(dir, { recursive: true });
      // The copy is named by what the bytes are, not what the pick was called —
      // a renamed file must never produce a `background-*.mp4` that holds an image.
      targetPath = `${dir}/background-${Date.now()}.${isVideoWallpaperPath(mediaPath) ? info.format : ext}`;
      await fs.writeFile(targetPath, bytes);
    } catch {
      // In headless tests or read-only sandboxes, fall back to referencing mediaPath directly.
      targetPath = mediaPath;
    }

    const prevPath = wallpaper()?.path;
    if (prevPath && prevPath !== targetPath && prevPath.startsWith(`${dir}/`)) {
      await fs.unlink(prevPath).catch(() => undefined);
    }

    const trackSource =
      recordInHistory || isPathInsideFolder(sourcePath, wallpaperFolder()) ? sourcePath : undefined;
    const dominantColor = resolved.dominantColor ?? info.dominantColor;

    setWallpaperPref(
      {
        path: targetPath,
        name: fileName,
        width: info.width,
        height: info.height,
        adjustment: { ...DEFAULT_WALLPAPER_ADJUSTMENT },
        ...(dominantColor ? { dominantColor } : {}),
        kind: "image",
      },
      trackSource,
    );
    return true;
  };

  if (!DYNAMIC_WALLPAPER_ENABLED && isVideo) {
    throw new Error(tr("Unsupported or corrupted image file.", "不支持或已损坏的图片文件。"));
  }

  if (DYNAMIC_WALLPAPER_ENABLED && isVideo) {
    let fileSize = 0;
    try {
      const st = await fs.stat(mediaPath);
      fileSize = st.size;
    } catch {
      // Continue and let readFile report if unreadable
    }

    let width = 1920;
    let height = 1080;
    let format = mediaPath.split(".").pop()?.toLowerCase() || "mp4";
    let dominantColor = resolved.dominantColor;
    let targetPath = mediaPath;

    if (fileSize <= MAX_WALLPAPER_VIDEO_INSPECT_BYTES) {
      const bytes = await fs.readFile(mediaPath);
      const info = inspectWallpaperBytes(bytes, mediaPath);
      if (!info) {
        throw new Error(tr("Unsupported or corrupted video file.", "不支持或已损坏的视频壁纸文件。"));
      }
      // Content wins over the extension: a renamed image goes down the image path
      // instead of becoming a `kind:"video"` wallpaper nothing can play.
      if (info.kind === "image") {
        return applyImageMedia(bytes);
      }
      width = info.width;
      height = info.height;
      format = info.format;
      if (!dominantColor && info.dominantColor) dominantColor = info.dominantColor;

      if (bytes.byteLength <= MAX_WALLPAPER_VIDEO_COPY_BYTES) {
        try {
          await fs.mkdir(dir, { recursive: true });
          targetPath = `${dir}/background-${Date.now()}.${format}`;
          await fs.writeFile(targetPath, bytes);
        } catch {
          targetPath = mediaPath;
        }
      }
    }

    const prevPath = wallpaper()?.path;
    if (prevPath && prevPath !== targetPath && prevPath.startsWith(`${dir}/`)) {
      await fs.unlink(prevPath).catch(() => undefined);
    }

    const fileName = resolved.title || mediaPath.split("/").pop() || `wallpaper.${format}`;
    const trackSource =
      recordInHistory || isPathInsideFolder(sourcePath, wallpaperFolder()) ? sourcePath : undefined;

    setWallpaperPref(
      {
        path: targetPath,
        name: fileName,
        width,
        height,
        adjustment: { ...DEFAULT_WALLPAPER_ADJUSTMENT },
        ...(dominantColor ? { dominantColor } : {}),
        kind: "video",
      },
      trackSource,
    );
    return true;
  }

  const bytes = await fs.readFile(mediaPath);
  if (bytes.byteLength > MAX_WALLPAPER_IMAGE_BYTES) {
    throw new Error(tr("Image must be 25 MB or smaller.", "图片大小不能超过 25 MB。"));
  }
  return applyImageMedia(bytes);
}

export async function chooseWallpaperImage(): Promise<boolean> {
  const picker = backend().pickImage;
  if (!picker) return false;
  const picked = await pickOrToast(
    picker(
      DYNAMIC_WALLPAPER_ENABLED
        ? tr("Choose wallpaper", "选择壁纸（图片 / 视频 / project.json）")
        : tr("Choose wallpaper", "选择壁纸图片"),
    ),
  );
  if (!picked) return false;
  const ok = await attempt(
    DYNAMIC_WALLPAPER_ENABLED
      ? tr("Could not set wallpaper", "无法设置壁纸")
      : tr("Could not set background image", "无法设置背景图片"),
    () => applyWallpaperFile(picked, isPathInsideFolder(picked, wallpaperFolder())),
  );
  return Boolean(ok);
}

export async function setWallpaperFromPath(sourcePath: string): Promise<boolean> {
  const ok = await attempt(
    DYNAMIC_WALLPAPER_ENABLED
      ? tr("Could not set wallpaper", "无法设置壁纸")
      : tr("Could not set background image", "无法设置背景图片"),
    () => applyWallpaperFile(sourcePath, true),
  );
  return Boolean(ok);
}

export async function setWallpaperPreset(preset: WallpaperPreset) {
  if (!DYNAMIC_WALLPAPER_ENABLED || !isWallpaperPreset(preset)) return;
  const current = wallpaper();
  const dir = wallpapersDir();
  if (current?.path.startsWith(`${dir}/`)) {
    await fs.unlink(current.path).catch(() => undefined);
  }
  const meta = WALLPAPER_PRESET_META[preset];
  setWallpaperPref(
    {
      path: `preset:${preset}`,
      name: meta.name,
      width: 1920,
      height: 1080,
      adjustment: { ...DEFAULT_WALLPAPER_ADJUSTMENT },
      ...(meta.dominantColor ? { dominantColor: meta.dominantColor } : {}),
      kind: "shader",
      preset,
    },
    undefined,
  );
}

export async function removeWallpaper() {
  const current = wallpaper();
  if (!current) return;
  const dir = wallpapersDir();
  if (current.path.startsWith(`${dir}/`)) {
    await fs.unlink(current.path).catch(() => undefined);
  }
  setWallpaperPref(null, undefined);
}

export function updateWallpaperAdjustment(adjustment: WallpaperAdjustment) {
  setWallpaperAdjustmentPref(adjustment);
}

export function updateWallpaperDimensions(path: string, width: number, height: number) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperDimensionsPref(path, width, height);
}

export function setWallpaperEffect(effect: WallpaperEffect) {
  if (!isAvailableWallpaperEffect(effect)) return;
  setWallpaperEffectPref(effect);
}

export function setWallpaperThemeColors(enabled: boolean) {
  setWallpaperThemeColorsPref(enabled);
}

export function setWallpaperInteractive(enabled: boolean) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperInteractivePref(enabled);
}

export function setWallpaperAgentReactive(enabled: boolean) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperAgentReactivePref(enabled);
}

export function setWallpaperVideoClickAction(action: WallpaperVideoClickAction) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperVideoClickActionPref(action);
}

export function setWallpaperPauseMode(mode: WallpaperPauseMode) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperPauseModePref(mode);
}

export function setWallpaperPaused(paused: boolean) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperPausedPref(paused);
}

export function toggleWallpaperPaused() {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperPausedPref(!wallpaperPaused());
}

export function setWallpaperMuted(muted: boolean) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperMutedPref(muted);
}

export function toggleWallpaperMuted() {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  setWallpaperMutedPref(!wallpaperMuted());
}

export async function chooseWallpaperFolder() {
  const picked = await pickOrToast(backend().pickFolder(tr("Choose wallpaper folder", "选择壁纸文件夹")));
  if (!picked) return;
  setWallpaperFolderPref(picked);
  // Picking a folder configures ⌘U rotation; it must not silently replace the
  // wallpaper the user already chose — shuffle now only when there is none.
  if (!wallpaper()) await randomWallpaper(picked);
}

export function clearWallpaperFolder() {
  setWallpaperFolderPref(undefined);
}

export async function randomWallpaper(folderOverride?: string): Promise<boolean> {
  const folder = (folderOverride ?? wallpaperFolder())?.trim();
  if (!folder) {
    toast(
      "info",
      tr(
        "Set a wallpaper folder in Settings → General first.",
        "请先在「设置 → 通用」中设置壁纸文件夹。",
      ),
    );
    return false;
  }

  const chosen = await attempt(tr("Could not switch wallpaper", "无法切换随机壁纸"), async () => {
    const cleanFolder = folder.replace(/\/$/, "");
    const names = await fs.readdir(cleanFolder);
    const sorted = names.filter((name) => !name.startsWith(".")).sort((a, b) => a.localeCompare(b));
    const candidates: string[] = [];

    for (const name of sorted) {
      const fullPath = `${cleanFolder}/${name}`;
      if (isSupportedWallpaperPath(name)) {
        candidates.push(fullPath);
        continue;
      }
      // Check if subdirectory is a Wallpaper Engine item with `project.json`
      if (DYNAMIC_WALLPAPER_ENABLED && !name.includes(".")) {
        try {
          const pj = `${fullPath}/project.json`;
          const st = await fs.stat(pj);
          if (st.isFile()) {
            candidates.push(pj);
          }
        } catch {
          // Not a Wallpaper Engine project directory
        }
      }
    }

    if (candidates.length === 0) {
      toast(
        "warning",
        DYNAMIC_WALLPAPER_ENABLED
          ? tr(
              "No supported wallpapers found in wallpaper folder.",
              "壁纸文件夹中未找到受支持的壁纸文件。",
            )
          : tr("No supported images found in wallpaper folder.", "壁纸文件夹中未找到受支持的图片。"),
      );
      return false;
    }

    const candidate = chooseRandomWallpaperCandidate(candidates, wallpaperSource(), wallpaperHistory());
    if (!candidate) return false;
    await applyWallpaperFile(candidate, true);
    return true;
  });

  return Boolean(chosen);
}
