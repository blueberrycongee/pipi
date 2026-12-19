import { computed, effect, lifecycle, platform, setColorScheme, setTheme, signal, Storage, untracked } from "nsh";
import type { Theme } from "nsh";
import { compactLayout, isTranscriptWidth, type TranscriptWidth } from "../lib/layout";
import type { AgentOverride, CustomAgentConfig, RuntimeMode } from "../agents/types";
import type { ThinkingLevel } from "../pi/protocol";
import { isCoat, type CoatId } from "../mascot/geometry";
import {
  buildWallpaperTintedTheme,
  clampAdjustment,
  DYNAMIC_WALLPAPER_ENABLED,
  isAvailableWallpaperEffect,
  isDynamicWallpaperConfig,
  isPausableWallpaper,
  isVideoWallpaperPath,
  isWallpaperEffect,
  isWallpaperPauseMode,
  isWallpaperVideoClickAction,
  rememberWallpaperHistory,
  resolveWallpaperPreset,
  WALLPAPER_PRESET_META,
  type WallpaperAdjustment,
  type WallpaperConfig,
  type WallpaperEffect,
  type WallpaperKind,
  type WallpaperPauseMode,
  type WallpaperVideoClickAction,
} from "../lib/wallpaper";
import { isPipiWorktreePath, projectListPath } from "../lib/worktree-path";
import { isEphemeralWorkspacePath } from "../lib/workspace-path";
import { isLanguage, type Language } from "../lib/language";
import {
  DEFAULT_APP_ICON,
  isAppIconId,
  type AppIconId,
} from "../lib/app-icon-id";
import {
  isAccentChoice,
  isThemePreset,
  resolveActiveTheme,
  type AccentChoice,
  type ThemePreset,
} from "../lib/theme-presets";

/** What pipi remembers between launches, kept in the app's own storage. */
export type Appearance = "system" | "light" | "dark";
export const FONT_SIZES = {
  ui: { min: 11, default: 13, max: 16 },
  reading: { min: 12, default: 14, max: 22 },
  code: { min: 10, default: 11, max: 20 },
} as const;
export type FontRole = keyof typeof FONT_SIZES;
function normalizeSize(role: FontRole, value: unknown): number {
  const limits = FONT_SIZES[role];
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(limits.min, Math.min(limits.max, Math.round(value))) : limits.default;
}
export type { Language } from "../lib/language";
export const AUTO_ARCHIVE_DAYS = [0, 7, 14, 30, 90] as const;
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_DAYS)[number];
export type AgentSendScope = "all" | "children";
/** What a send press does while a run is on: the message goes in at the next step (`steer`), or waits the run out (`queue`). */
export type SendMode = "steer" | "queue";
export const SEND_MODES: readonly SendMode[] = ["steer", "queue"];
export const SESSION_TREE_DEPTHS = [1, 2, 3] as const;
export type SessionTreeDepth = (typeof SESSION_TREE_DEPTHS)[number];
export const SESSION_TREE_MAX = [4, 8, 16] as const;
export type SessionTreeMax = (typeof SESSION_TREE_MAX)[number];

export interface ArchivedSessionMeta {
  /** Unix timestamp (ms) when the session was archived. */
  archivedAt: number;
  /** Working directory of the project that owns this session. */
  cwd?: string;
  /**
   * The file was deleted. A session the daemon started under another keeps its
   * record there, file and all, so the mark stays: its row never comes back.
   */
  gone?: true;
}

/** A surface the top tab strip held: a chat session, or a markdown document. */
export interface StoredOpenTab {
  kind: "chat" | "doc";
  /** chat: the conversation's session file ("daemon:<id>" while file-less, "" / "draft:<n>" for an unstarted draft); doc: the file's path. */
  ref: string;
  /** chat with a `"daemon:"` ref only: the `.jsonl` it resolved to once, for reopening after a daemon restart. */
  file?: string;
}

/** What the user last picked on one agent's pickers; every fresh session on that agent restores it. */
export interface AgentSessionChoice {
  /** Model as `{provider, id}` (the same key the model list uses). */
  model?: { provider: string; id: string };
  /** Thinking depth: pipi's levels, or an ACP harness's own advertised effort value. */
  thinkingLevel?: ThinkingLevel;
  modelConfigs?: Record<string, string | boolean>;
}

/** A personal agent's own engine and per-engine session picks, independent of the coding-session defaults. */
export interface PersonaSessionChoice extends AgentSessionChoice {
  agentId?: string;
  personaChoiceVersion?: string;
  /** Model/thinking picks by the persona's engine, so switching engines never overwrites another engine's picks. */
  agents?: Record<string, AgentSessionChoice>;
}

interface Prefs {
  /** Open project folders in the sidebar, in display order. */
  workspaces: string[];
  /** Project folders whose session lists are collapsed in the sidebar. */
  collapsedWorkspaces: string[];
  /**
   * Standings a drag gave rows in 最近, keyed by session path or `daemon:<id>`:
   * a number in the same timestamp domain as the list's natural standings,
   * which it overrides — a session with no rank keeps its own place.
   */
  recentRanks: Record<string, number>;
  /**
   * Standings a drag gave sessions inside one project folder: cwd → session
   * path → rank (same timestamp domain as `modified`, which it overrides).
   */
  sessionRanks: Record<string, Record<string, number>>;
  /** Standings a drag gave documents in 文档, keyed by file path (same timestamp domain as `modified`, which it overrides). */
  docRanks: Record<string, number>;
  /** Sidebar functional groups folded away: `"workspaces"`, `"recents"`, `"docs"`, `"archived"`. */
  collapsedGroups: string[];
  /** Custom folder for Markdown documents; when unset, `<dataDir>/docs` is used. */
  docsFolder?: string;
  /** What files open with outside the app: an editor's id, `"system"` or `"pipi"`; unset follows the file. */
  externalEditor?: string;
  /** Saved sessions tucked into Archived (never deleted on disk), keyed by session `.jsonl` path. */
  archivedSessions: Record<string, ArchivedSessionMeta>;
  /** Days without activity before an inactive conversation is archived automatically; `0` turns it off. */
  autoArchiveDays: AutoArchiveDays;
  /** The top tab strip's surfaces, left to right, restored on the next launch. */
  openTabs: StoredOpenTab[];
  /** The last active project folder. */
  activeWorkspace?: string;
  appearance: Appearance;
  /** Studio surface palette applied over the built-in theme. */
  themePreset: ThemePreset;
  /** Accent color choice; `"auto"` follows the active surface palette. */
  accentColor: AccentChoice;
  /** Selected app icon colorway applied to the Dock / taskbar and in-app surfaces. */
  appIcon: AppIconId;
  /** Column width for conversations (`"narrow"` | `"medium"` | `"wide"` | `"full"`). */
  transcriptWidth: TranscriptWidth;
  fontSizes: Record<FontRole, number>;
  /** Which coat Pip wears: the same mascot in a different coat (`mascot/geometry.ts` → `COATS`). */
  pipCoat: CoatId;
  /** macOS: whether idle Pip on a large stage puts on headphones while the Mac plays music. */
  pipListeningCompanion: boolean;
  /** Native desktop notifications for visible Super Agent replies and group messages. */
  desktopNotifications: boolean;
  language: Language;
  /** Whether the first-run welcome guide has been completed or dismissed. */
  onboardingCompleted: boolean;
  sidebarOpen: boolean;
  /** Whether the desktop sidebar is collapsed into its narrow icon rail. */
  sidebarRail: boolean;
  /** The sidebar's width in points, kept between launches. */
  sidebarWidth: number;
  /** Automatic retry, once the user chose: Pi reports no current value, so the app re-applies the choice at start. */
  autoRetry?: boolean;
  /** Default coding agent harness id (`"pi"`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, or custom ACP id). */
  defaultAgentId: string;
  personalAgentId?: string;
  /** Shared runtime permission ceiling (`"approval-required"`, `"auto-accept-edits"`, `"full-access"`). */
  runtimeMode: RuntimeMode;
  /** Whether parallel multi-agent orchestrations isolate each agent in its own Git worktree by default. */
  worktreeIsolationDefault: boolean;
  /** Whether agents inside pipi sessions may call the six session tools (start/read/send/list/stop). */
  agentSessionTools: boolean;
  /** Which sessions an agent may message: only sessions it started, or any session in reach. */
  agentSendScope: AgentSendScope;
  /** How many generations of agent-started sessions may nest under one session. */
  sessionTreeDepth: SessionTreeDepth;
  /** How many sessions one session tree may keep running at once. */
  sessionTreeMax: SessionTreeMax;
  /** Whether sessions keep running (the session daemon stays up) after the window closes. */
  runInBackground: boolean;
  /** The send button's behavior while a run is on (`"steer"` | `"queue"`), picked from its chevron menu. */
  sendMode: SendMode;
  /** Per-agent binary path / launch flag overrides. */
  agentOverrides: Record<string, AgentOverride>;
  /** Whether pipi automatically checks installed & enabled external agent CLIs for updates. */
  agentAutoUpdateCheck: boolean;
  /** Whether pipi automatically downloads new app versions in the background. */
  autoDownloadUpdates: boolean;
  /** Whether downloaded app updates are staged to install automatically when pipi quits. */
  installUpdatesOnQuit: boolean;
  /** Per-agent skipped target CLI versions (persisted until a newer version is released). */
  skippedAgentVersions: Record<string, string>;
  /** Built-in agent ids whose CLI update checks are persistently skipped. */
  ignoredAgentUpdates: string[];
  /** User-configured custom ACP / CLI coding agents. */
  customAgents: CustomAgentConfig[];
  /** Per-agent last model + thinking picks, restored onto each fresh session. */
  agentSessionChoices: Record<string, AgentSessionChoice>;
  /** Per-persona engine + model + thinking picks (`"default"` is the legacy Pip). */
  personaSessionChoices: Record<string, PersonaSessionChoice>;
  /** Personal agents in the sidebar's pinned order (`"default"` is Pip); ids not currently present are ignored. */
  personaOrder: string[];
  /** Personal agents pinned to the sidebar's tile grid, in tile order. `null` until the user pins or unpins one (nothing is pinned then); an empty list is the user's own. */
  pinnedPersonalAgentIds: string[] | null;
  /** The wallpaper laid under the whole window. */
  wallpaper: WallpaperConfig | null;
  /** Visual shader effect the wallpaper is drawn through. */
  wallpaperEffect: WallpaperEffect;
  /** Optional directory scanned when rotating random wallpapers (`⌘U`). */
  wallpaperFolder?: string;
  /** Original source file path of the active wallpaper inside `wallpaperFolder`. */
  wallpaperSource?: string;
  /** Recently picked wallpaper source paths so random rotation avoids immediate repeats. */
  wallpaperHistory: string[];
  /** Whether app theme surface and accent tokens are tinted from the wallpaper's dominant color. */
  wallpaperThemeColors: boolean;
  /** Whether mouse parallax and cursor-reactive ripples/shaders are active on the wallpaper. */
  wallpaperInteractive: boolean;
  /** Whether dynamic wallpapers modulate speed & energy with the coding agent's live activity state. */
  wallpaperAgentReactive: boolean;
  /** How interactive video wallpapers respond when clicked (`"burst"`, `"seek"`, `"pause"`). */
  wallpaperVideoClickAction: WallpaperVideoClickAction;
  /** Power-saving auto-pause policy (`"inactive"`, `"background"`, `"never"`). */
  wallpaperPauseMode: WallpaperPauseMode;
  /** Whether dynamic wallpaper playback is manually paused. */
  wallpaperPaused: boolean;
  /** Whether video wallpaper audio is muted (`true` by default). */
  wallpaperMuted: boolean;
}

const KEY = "pipi.prefs.v1";
const PALETTE_VISITS_KEY = "pipi.paletteVisits.v1";
export const PALETTE_VISIT_LIMIT = 5;
let paletteVisits: number | undefined;

export function recordPaletteVisit() {
  if (paletteVisits === undefined || !prefsReady()) return 0;
  if (paletteVisits < PALETTE_VISIT_LIMIT) {
    paletteVisits++;
    void Storage.setItem(PALETTE_VISITS_KEY, String(paletteVisits)).catch(() => undefined);
  }
  return paletteVisits;
}

/**
 * The sidebar's usable minimum width in points: sized so macOS window traffic
 * lights (`titleBar().left`, ~78pt), a draggable header gap, and the
 * top-right hide-sidebar button never collide or overlap.
 */
export const SIDEBAR_MIN_WIDTH = 236;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_DEFAULT_WIDTH = 264;
/** The Super Agent drawer's own width floor, resting width and ceiling, in points. */
const DEFAULTS: Prefs = {
  workspaces: [],
  collapsedWorkspaces: [],
  recentRanks: {},
  sessionRanks: {},
  docRanks: {},
  collapsedGroups: ["archived"],
  archivedSessions: {},
  autoArchiveDays: 0,
  openTabs: [],
  appearance: "system",
  themePreset: "default",
  accentColor: "auto",
  appIcon: DEFAULT_APP_ICON,
  transcriptWidth: "medium",
  fontSizes: { ui: FONT_SIZES.ui.default, reading: FONT_SIZES.reading.default, code: FONT_SIZES.code.default },
  pipCoat: "ghost",
  pipListeningCompanion: true,
  desktopNotifications: false,
  language: "system",
  onboardingCompleted: false,
  sidebarOpen: true,
  sidebarRail: false,
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  defaultAgentId: "pi",
  runtimeMode: "full-access",
  worktreeIsolationDefault: true,
  agentSessionTools: true,
  agentSendScope: "all",
  sessionTreeDepth: 2,
  sessionTreeMax: 8,
  runInBackground: false,
  sendMode: "steer",
  agentOverrides: {},
  agentAutoUpdateCheck: true,
  autoDownloadUpdates: true,
  installUpdatesOnQuit: true,
  skippedAgentVersions: {},
  ignoredAgentUpdates: [],
  customAgents: [],
  agentSessionChoices: {},
  personaSessionChoices: {},
  personaOrder: [],
  pinnedPersonalAgentIds: null,
  wallpaper: null,
  wallpaperEffect: "none",
  wallpaperHistory: [],
  wallpaperThemeColors: false,
  wallpaperInteractive: false,
  wallpaperAgentReactive: false,
  wallpaperVideoClickAction: "burst",
  wallpaperPauseMode: "inactive",
  wallpaperPaused: false,
  wallpaperMuted: true,
};
const MAX_WORKSPACES = 20;

const clampSidebarWidth = (width: number) => Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));

/**
 * Clamps the drawer's width. Given the primary pane's width, the ceiling also
 * comes down so the drawer can never squeeze the conversation past 55% of the
 * pane (`Math.floor(primaryWidth * 0.55)`, never below the drawer's own floor).
 */

function normalizeArchivedSessions(raw: unknown): Record<string, ArchivedSessionMeta> {
  if (Array.isArray(raw)) {
    const out: Record<string, ArchivedSessionMeta> = {};
    for (const item of raw) {
      if (typeof item === "string" && item) out[item] = { archivedAt: 0 };
    }
    return out;
  }
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, ArchivedSessionMeta> = {};
  for (const [path, meta] of Object.entries(raw as Record<string, unknown>)) {
    if (!path) continue;
    if (typeof meta === "number") {
      out[path] = { archivedAt: meta };
    } else if (meta && typeof meta === "object") {
      const m = meta as Partial<ArchivedSessionMeta>;
      out[path] = {
        archivedAt: typeof m.archivedAt === "number" ? m.archivedAt : 0,
        ...(typeof m.cwd === "string" && m.cwd && projectListPath(m.cwd) ? { cwd: projectListPath(m.cwd)! } : {}),
        ...(m.gone === true ? { gone: true as const } : {}),
      };
    }
  }
  return out;
}

function normalizeWallpaperConfig(raw: unknown): WallpaperConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Partial<WallpaperConfig>;
  if (typeof w.path !== "string" || !w.path) return null;
  const width = typeof w.width === "number" && w.width > 0 ? w.width : 1920;
  const height = typeof w.height === "number" && w.height > 0 ? w.height : 1080;
  const preset = resolveWallpaperPreset(w.preset)
    ?? (w.path.startsWith("preset:") ? resolveWallpaperPreset(w.path.slice(7)) : undefined);
  const kind: WallpaperKind =
    w.kind === "video" || w.kind === "shader" || w.kind === "image"
      ? w.kind
      : preset
        ? "shader"
        : isVideoWallpaperPath(w.path)
          ? "video"
          : "image";
  const presetMeta = kind === "shader" && preset ? WALLPAPER_PRESET_META[preset] : undefined;
  const resolvedPath = presetMeta ? `preset:${preset}` : w.path;
  const resolvedName = presetMeta
    ? presetMeta.name
    : typeof w.name === "string" && w.name
      ? w.name
      : w.path.split("/").pop() ?? "wallpaper";
  const resolvedDominantColor = presetMeta
    ? presetMeta.dominantColor
    : typeof w.dominantColor === "string" && w.dominantColor
      ? w.dominantColor
      : undefined;
  const config: WallpaperConfig = {
    path: resolvedPath,
    name: resolvedName,
    width,
    height,
    adjustment: clampAdjustment(w.adjustment),
    ...(resolvedDominantColor ? { dominantColor: resolvedDominantColor } : {}),
    kind,
    ...(preset ? { preset } : {}),
  };
  return config;
}

function normalizeRanks(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

function normalizeSkippedAgentVersions(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key === "string" && key && typeof value === "string" && value.trim()) {
      out[key] = value.trim();
    }
  }
  return out;
}

function normalizeIgnoredAgentUpdates(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id) seen.add(id);
  }
  return [...seen].sort();
}

/** Open projects, with pipi's temporary task checkouts folded back onto the repository they branched from. */
function normalizeWorkspacePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item) continue;
    const path = projectListPath(item);
    if (path && !isEphemeralWorkspacePath(path) && !out.includes(path)) out.push(path);
  }
  return out.slice(-MAX_WORKSPACES);
}

function normalizeWorkspacePath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const path = projectListPath(raw);
  return path && !isEphemeralWorkspacePath(path) ? path : undefined;
}

function normalizeRankMap(raw: unknown): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [rawCwd, ranks] of Object.entries(raw as Record<string, unknown>)) {
    const cwd = projectListPath(rawCwd);
    const inner = normalizeRanks(ranks);
    if (cwd && !isEphemeralWorkspacePath(cwd) && Object.keys(inner).length) out[cwd] = { ...(out[cwd] ?? {}), ...inner };
  }
  return out;
}

function normalizeOpenTabs(raw: unknown): StoredOpenTab[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredOpenTab[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const t = item as Partial<StoredOpenTab>;
    // A kind no longer on the strip (the retired Automations tab) is dropped.
    if (t.kind !== "chat" && t.kind !== "doc") continue;
    if (typeof t.ref !== "string") continue;
    if (t.kind === "doc" && !t.ref) continue;
    out.push({
      kind: t.kind,
      ref: t.ref,
      ...(typeof t.file === "string" && t.file ? { file: t.file } : {}),
    });
  }
  return out;
}

function normalizePersonaOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item || out.includes(item)) continue;
    out.push(item);
  }
  return out;
}

function normalizePersonaSessionChoices(raw: unknown): Record<string, PersonaSessionChoice> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, PersonaSessionChoice> = {};
  const legacy = normalizeSessionChoices(raw);
  for (const [personaId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!personaId || !value || typeof value !== "object") continue;
    const choice = value as Partial<PersonaSessionChoice>;
    const agentId = typeof choice.agentId === "string" && choice.agentId ? choice.agentId : undefined;
    const agents = normalizeSessionChoices(choice.agents);
    if (agentId || legacy[personaId] || Object.keys(agents).length) {
      out[personaId] = {
        ...(agentId ? { agentId } : {}),
        ...(typeof choice.personaChoiceVersion === "string" && choice.personaChoiceVersion ? { personaChoiceVersion: choice.personaChoiceVersion } : {}),
        ...legacy[personaId],
        ...(Object.keys(agents).length ? { agents } : {}),
      };
    }
  }
  return out;
}

function normalizeSessionChoices(raw: unknown): Record<string, AgentSessionChoice> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, AgentSessionChoice> = {};
  for (const [agentId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!agentId || !value || typeof value !== "object") continue;
    const choice = value as Partial<AgentSessionChoice>;
    const model =
      choice.model && typeof choice.model === "object" && typeof choice.model.provider === "string" && typeof choice.model.id === "string" && choice.model.id
        ? { provider: choice.model.provider, id: choice.model.id }
        : undefined;
    // ACP harnesses may advertise effort values outside pipi's level union; keep any non-empty string.
    const thinkingLevel = typeof choice.thinkingLevel === "string" && choice.thinkingLevel ? (choice.thinkingLevel as ThinkingLevel) : undefined;
    const modelConfigs = Object.fromEntries(Object.entries(choice.modelConfigs ?? {}).filter(([, v]) => typeof v === "string" || typeof v === "boolean"));
    if (model || thinkingLevel || Object.keys(modelConfigs).length) {
      out[agentId] = { ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}), ...(Object.keys(modelConfigs).length ? { modelConfigs } : {}) };
    }
  }
  return out;
}

const prefs = signal<Prefs>(DEFAULTS);
/** `loadPrefs` finished: late readers (the tab strip's restore) wait on it, since views mount before it resolves. */
const loaded = signal(false);
export const prefsReady = () => loaded();

const PERSIST_DEBOUNCE_MS = 160;
let persistDebounceMs = PERSIST_DEBOUNCE_MS;
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let persistDirty = false;
let persistTail: Promise<void> = Promise.resolve();
let persistInFlight = false;

function writePrefsSnapshot(): Promise<void> {
  if (!persistDirty) return persistTail;
  persistDirty = false;
  const serialized = JSON.stringify(untracked(prefs));
  const run = () => Storage.setItem(KEY, serialized).catch(() => undefined);
  // `persistInFlight` clears only when the write it guards is still the chain's
  // tail: an idle write finishing while a chained write runs must not reopen
  // the gate, or a third flush would start beside the chain and writes could
  // reach storage out of order (a quit/blur flush overtaking a pref change).
  const settle = (tail: Promise<void>) => {
    if (persistTail !== tail) return;
    persistInFlight = false;
    if (persistDirty && persistTimer === undefined) void writePrefsSnapshot();
  };
  if (!persistInFlight) {
    persistInFlight = true;
    const tail = run().finally(() => settle(tail));
    persistTail = tail;
    return tail;
  }
  const tail = persistTail
    .then(() => {
      if (persistDirty) {
        persistDirty = false;
        return Storage.setItem(KEY, JSON.stringify(untracked(prefs))).catch(() => undefined);
      }
      return Storage.setItem(KEY, serialized).catch(() => undefined);
    })
    .finally(() => settle(tail));
  persistTail = tail;
  return tail;
}

function schedulePersist() {
  persistDirty = true;
  if (persistDebounceMs <= 0) {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    void writePrefsSnapshot();
    return;
  }
  if (persistTimer !== undefined) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    void writePrefsSnapshot();
  }, persistDebounceMs);
}

/**
 * Flushes any pending debounced preference write immediately. Called on window
 * close, blur, quit, lifecycle deactivation, and tests so no change is ever lost.
 */
export function flushPrefsNow(): Promise<void> {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  return writePrefsSnapshot();
}

/** Tests: override the trailing persistence debounce window (`0` flushes synchronously). */
export function setPrefsPersistDebounceForTest(ms: number) {
  persistDebounceMs = Math.max(0, ms);
}

effect(() => {
  if (lifecycle() !== "active") {
    untracked(() => {
      void flushPrefsNow();
    });
  }
});

if (typeof (globalThis as { addEventListener?: unknown }).addEventListener === "function") {
  const onUnload = () => {
    void flushPrefsNow();
  };
  (globalThis as unknown as { addEventListener(event: string, fn: () => void): void }).addEventListener("beforeunload", onUnload);
  (globalThis as unknown as { addEventListener(event: string, fn: () => void): void }).addEventListener("pagehide", onUnload);
}

/** Reads the stored preferences; call once, before the first screen. */
export async function loadPrefs() {
  paletteVisits = undefined;
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  persistDirty = false;
  try {
    const stored = await Storage.getItem(KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as Partial<Prefs> & { archivedSessions?: unknown };
      const rawGroups = Array.isArray(parsed.collapsedGroups) ? parsed.collapsedGroups : DEFAULTS.collapsedGroups;
      const collapsedGroups = parsed.archivedSessions === undefined && !rawGroups.includes("archived") ? [...rawGroups, "archived"] : rawGroups;
      const normalizedWallpaper = normalizeWallpaperConfig(parsed.wallpaper);
      const effectiveWallpaperEffect: WallpaperEffect = isAvailableWallpaperEffect(parsed.wallpaperEffect)
        ? parsed.wallpaperEffect
        : "none";
      const agentChoices = normalizeSessionChoices(parsed.agentSessionChoices);
      const personaChoices = normalizePersonaSessionChoices(parsed.personaSessionChoices);
      // Before personas had their own preference scope, Pip simply used the
      // global default agent and that agent's picks. Carry those exact picks
      // onto the legacy persona once; afterwards it drifts independently.
      if (parsed.personaSessionChoices === undefined) {
        const agentId = typeof parsed.personalAgentId === "string" && parsed.personalAgentId ? parsed.personalAgentId : typeof parsed.defaultAgentId === "string" && parsed.defaultAgentId ? parsed.defaultAgentId : DEFAULTS.defaultAgentId;
        const legacyChoice = agentChoices[`persona:${agentId}`] ?? agentChoices[agentId];
        personaChoices.default = { agentId, ...(legacyChoice ?? {}), ...(legacyChoice ? { agents: { [agentId]: legacyChoice } } : {}) };
      }
      const archivedRaw = parsed.archivedSessions && typeof parsed.archivedSessions === "object" && !Array.isArray(parsed.archivedSessions)
        ? Object.values(parsed.archivedSessions as Record<string, unknown>)
        : [];
      // A fork of a task checkout or a temp/scratch folder under any of these
      // keys is pollution: it never belonged in the person's project list.
      const pollutedPath = (path: unknown): boolean =>
        typeof path === "string" && (isPipiWorktreePath(path) || isEphemeralWorkspacePath(path));
      const workspacePollution =
        (Array.isArray(parsed.workspaces) && parsed.workspaces.some(pollutedPath)) ||
        (Array.isArray(parsed.collapsedWorkspaces) && parsed.collapsedWorkspaces.some(pollutedPath)) ||
        pollutedPath(parsed.activeWorkspace) ||
        (parsed.sessionRanks && typeof parsed.sessionRanks === "object" && !Array.isArray(parsed.sessionRanks) &&
          Object.keys(parsed.sessionRanks as Record<string, unknown>).some(pollutedPath)) ||
        archivedRaw.some((meta) => Boolean(meta && typeof meta === "object" && isPipiWorktreePath((meta as { cwd?: unknown }).cwd as string | undefined)));
      const normalizedWorkspaces = normalizeWorkspacePaths(parsed.workspaces);
      prefs.set({
        ...DEFAULTS,
        ...parsed,
        fontSizes: {
          ui: normalizeSize("ui", parsed.fontSizes?.ui),
          reading: normalizeSize("reading", parsed.fontSizes?.reading),
          code: normalizeSize("code", parsed.fontSizes?.code),
        },
        agentOverrides: parsed.agentOverrides ?? {},
        agentAutoUpdateCheck: typeof parsed.agentAutoUpdateCheck === "boolean" ? parsed.agentAutoUpdateCheck : true,
        autoDownloadUpdates: typeof parsed.autoDownloadUpdates === "boolean" ? parsed.autoDownloadUpdates : true,
        installUpdatesOnQuit: typeof parsed.installUpdatesOnQuit === "boolean" ? parsed.installUpdatesOnQuit : true,
        skippedAgentVersions: normalizeSkippedAgentVersions(parsed.skippedAgentVersions),
        ignoredAgentUpdates: normalizeIgnoredAgentUpdates(parsed.ignoredAgentUpdates),
        customAgents: Array.isArray(parsed.customAgents) ? parsed.customAgents : [],
        workspaces: normalizedWorkspaces,
        // A polluted active folder falls back to the first real one, as removing it would.
        activeWorkspace: normalizeWorkspacePath(parsed.activeWorkspace) ?? normalizedWorkspaces[0],
        agentSessionChoices: agentChoices,
        personaSessionChoices: personaChoices,
        personaOrder: normalizePersonaOrder(parsed.personaOrder),
        pinnedPersonalAgentIds: Array.isArray(parsed.pinnedPersonalAgentIds) ? normalizePersonaOrder(parsed.pinnedPersonalAgentIds) : null,
        collapsedWorkspaces: normalizeWorkspacePaths(parsed.collapsedWorkspaces),
        recentRanks: normalizeRanks(parsed.recentRanks),
        sessionRanks: normalizeRankMap(parsed.sessionRanks),
        docRanks: normalizeRanks(parsed.docRanks),
        collapsedGroups,
        docsFolder: typeof parsed.docsFolder === "string" && parsed.docsFolder.trim() ? parsed.docsFolder.trim().replace(/\/+$/, "") : undefined,
        externalEditor: normalizeExternalEditor(parsed.externalEditor),
        archivedSessions: normalizeArchivedSessions(parsed.archivedSessions),
        openTabs: normalizeOpenTabs(parsed.openTabs),
        language: isLanguage(parsed.language) ? parsed.language : "system",
        themePreset: isThemePreset(parsed.themePreset) ? parsed.themePreset : "default",
        accentColor: isAccentChoice(parsed.accentColor) ? parsed.accentColor : "auto",
        appIcon: isAppIconId(parsed.appIcon) ? parsed.appIcon : DEFAULT_APP_ICON,
        transcriptWidth: isTranscriptWidth(parsed.transcriptWidth) ? parsed.transcriptWidth : "medium",
        pipListeningCompanion: typeof parsed.pipListeningCompanion === "boolean" ? parsed.pipListeningCompanion : true,
        desktopNotifications: typeof parsed.desktopNotifications === "boolean" ? parsed.desktopNotifications : false,
        // Existing installs predate the guide: absence in a stored prefs object
        // means "already at home", while a truly fresh install has no object at all.
        onboardingCompleted: typeof parsed.onboardingCompleted === "boolean" ? parsed.onboardingCompleted : true,
        autoArchiveDays: AUTO_ARCHIVE_DAYS.includes(parsed.autoArchiveDays as AutoArchiveDays)
          ? (parsed.autoArchiveDays as AutoArchiveDays)
          : 0,
        sidebarRail: typeof parsed.sidebarRail === "boolean" ? parsed.sidebarRail : false,
        sidebarWidth: typeof parsed.sidebarWidth === "number" ? clampSidebarWidth(parsed.sidebarWidth) : SIDEBAR_DEFAULT_WIDTH,
        sendMode: SEND_MODES.includes(parsed.sendMode as SendMode) ? (parsed.sendMode as SendMode) : "steer",
        wallpaper: normalizedWallpaper,
        // Stored choices the feature gate does not currently offer stay stored —
        // hiding a feature must not delete what the user picked; the accessors
        // mask anything unavailable so every reader sees a consistent state.
        wallpaperEffect: isWallpaperEffect(parsed.wallpaperEffect) ? parsed.wallpaperEffect : "none",
        wallpaperFolder: typeof parsed.wallpaperFolder === "string" && parsed.wallpaperFolder ? parsed.wallpaperFolder : undefined,
        wallpaperSource:
          normalizedWallpaper && typeof parsed.wallpaperSource === "string" && parsed.wallpaperSource
            ? parsed.wallpaperSource
            : undefined,
        wallpaperHistory: Array.isArray(parsed.wallpaperHistory)
          ? parsed.wallpaperHistory.filter((p): p is string => typeof p === "string" && p.length > 0)
          : [],
        wallpaperThemeColors: Boolean(parsed.wallpaperThemeColors),
        wallpaperInteractive:
          parsed.wallpaperInteractive !== undefined ? Boolean(parsed.wallpaperInteractive) : false,
        wallpaperAgentReactive:
          parsed.wallpaperAgentReactive !== undefined ? Boolean(parsed.wallpaperAgentReactive) : false,
        wallpaperVideoClickAction: isWallpaperVideoClickAction(parsed.wallpaperVideoClickAction)
          ? parsed.wallpaperVideoClickAction
          : "burst",
        wallpaperPauseMode: isWallpaperPauseMode(parsed.wallpaperPauseMode)
          ? parsed.wallpaperPauseMode
          : "inactive",
        // A pause belongs to the wallpaper it was set on: one stored for a
        // still image under a static effect can never be expressed, and would
        // only freeze interactive behaviour until a dynamic wallpaper applied.
        // (While the feature gate is closed the raw value stays stored — the
        // accessor masks it — so reopening the feature keeps the choice.)
        wallpaperPaused:
          Boolean(parsed.wallpaperPaused) &&
          (!DYNAMIC_WALLPAPER_ENABLED || isPausableWallpaper(normalizedWallpaper, effectiveWallpaperEffect)),
        wallpaperMuted: parsed.wallpaperMuted !== undefined ? Boolean(parsed.wallpaperMuted) : true,
      });
      // Migration, not just masking: a polluted worktree path is written out of
      // storage once, so old ghost folders never come back on the next boot.
      if (workspacePollution) await Storage.setItem(KEY, JSON.stringify(prefs())).catch(() => undefined);
    }
    if (platform.desktop) {
      void Storage.getItem(PALETTE_VISITS_KEY).then((raw) => {
        paletteVisits = raw && /^\d+$/.test(raw) ? Math.min(PALETTE_VISIT_LIMIT, Number(raw)) : 0;
      }).catch(() => undefined);
    }
  } catch {
    // Unreadable preferences are replaced by the defaults at the next change.
  }
  applyAppearance(prefs().appearance);
  applyActiveTheme();
  loaded.set(true);
}

function change(patch: Partial<Prefs>) {
  const before = prefs().workspaces;
  prefs.set({ ...prefs(), ...patch });
  schedulePersist();
  if (prefs().workspaces !== before) for (const listener of workspacesListeners) listener();
}

const workspacesListeners = new Set<() => void>();

/** Subscribes to changes of the open projects list. */
export function onWorkspacesChange(listener: () => void): () => void {
  workspacesListeners.add(listener);
  return () => workspacesListeners.delete(listener);
}

function applyAppearance(appearance: Appearance) {
  setColorScheme(appearance);
}

export const themeApplyMetrics = { setThemeCalls: 0, skippedDefaultResets: 0 };
let lastAppliedTheme: Theme | null | undefined;

/**
 * Applies the one active theme source: wallpaper tinting while it is enabled
 * and has a dominant color, otherwise the user's studio palette plus accent.
 * The built-in `default`/`auto` pair resolves to `undefined`, which becomes
 * `null` here — nsh's explicit "restore the theme the app was built with".
 */
export function applyActiveTheme() {
  const wp = wallpaper();
  const tinted = prefs().wallpaperThemeColors && wp?.dominantColor ? buildWallpaperTintedTheme(wp.dominantColor) : null;
  const next = resolveActiveTheme(prefs().themePreset, prefs().accentColor, tinted) ?? null;
  if (next === null && lastAppliedTheme === null) {
    themeApplyMetrics.skippedDefaultResets++;
    return;
  }
  setTheme(next);
  lastAppliedTheme = next;
  themeApplyMetrics.setThemeCalls++;
}

export const recentWorkspaces = computed(() => prefs().workspaces);
export const lastActiveWorkspace = computed(() => prefs().activeWorkspace);
export const collapsedWorkspaces = computed(() => prefs().collapsedWorkspaces);
const collapsedGroups = computed(() => prefs().collapsedGroups);
export const recentRankOverrides = computed(() => prefs().recentRanks);
const sessionRanksMap = computed(() => prefs().sessionRanks);
const NO_RANKS: Record<string, number> = {};
export const sessionRankOverrides = (cwd: string) => sessionRanksMap()[cwd] ?? NO_RANKS;
export const docRankOverrides = computed(() => prefs().docRanks);
export const isWorkspaceCollapsed = (path: string) => collapsedWorkspaces().includes(path);
export const isGroupCollapsed = (id: string) => collapsedGroups().includes(id);
export const archivedSessions = computed(() => prefs().archivedSessions);
export const isSessionArchived = (path: string | undefined) =>
  !!path && Object.prototype.hasOwnProperty.call(archivedSessions(), path);
export const autoArchiveDays = computed(() => prefs().autoArchiveDays);
export const storedOpenTabs = computed(() => prefs().openTabs);
export const docsFolder = computed(() => prefs().docsFolder);

export function setDocsFolderPref(folder: string | undefined) {
  const trimmed = folder?.trim().replace(/\/+$/, "") || undefined;
  if (prefs().docsFolder === trimmed) return;
  change({ docsFolder: trimmed });
}

/** A stored editor preference as it stands: an id, or nothing. */
export function normalizeExternalEditor(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/.test(value) ? value : undefined;
}

export const externalEditor = computed(() => prefs().externalEditor);

export function setExternalEditor(id: string | undefined) {
  const next = normalizeExternalEditor(id);
  if (prefs().externalEditor === next) return;
  change({ externalEditor: next });
}

function sameOpenTabs(a: readonly StoredOpenTab[], b: readonly StoredOpenTab[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].kind !== b[i].kind || a[i].ref !== b[i].ref || a[i].file !== b[i].file) return false;
  }
  return true;
}

/** Remembers the tab strip's surfaces between launches; the order is the strip's. */
export function setOpenTabs(tabs: StoredOpenTab[]) {
  if (sameOpenTabs(prefs().openTabs, tabs)) return;
  change({ openTabs: tabs });
}

export const uiSize = computed(() => prefs().fontSizes.ui);
export const readingSize = computed(() => prefs().fontSizes.reading);
export const codeSize = computed(() => prefs().fontSizes.code);
export function setFontSize(role: FontRole, value: number) {
  const next = normalizeSize(role, value);
  if (prefs().fontSizes[role] === next) return;
  change({ fontSizes: { ...prefs().fontSizes, [role]: next } });
}

export function resetFontSizes() {
  const cur = prefs().fontSizes;
  if (cur.ui === DEFAULTS.fontSizes.ui && cur.reading === DEFAULTS.fontSizes.reading && cur.code === DEFAULTS.fontSizes.code) return;
  change({ fontSizes: DEFAULTS.fontSizes });
}

export const appearance = computed(() => prefs().appearance);
export const themePreset = computed(() => prefs().themePreset);
export const accentColor = computed(() => prefs().accentColor);
export const transcriptWidth = computed(() => prefs().transcriptWidth);
export const pipCoat = computed<CoatId>(() => (isCoat(prefs().pipCoat) ? prefs().pipCoat : "ghost"));
export const pipListeningCompanion = computed(() => prefs().pipListeningCompanion);
export const desktopNotifications = computed(() => prefs().desktopNotifications);
export const language = computed(() => prefs().language);
export const onboardingCompleted = computed(() => prefs().onboardingCompleted);
export type SidebarMode = "hidden" | "rail" | "full";
export const sidebarOpen = computed(() => prefs().sidebarOpen);
export const sidebarRail = computed(() => prefs().sidebarRail);
export const sidebarMode = computed<SidebarMode>(() =>
  !prefs().sidebarOpen ? "hidden" : prefs().sidebarRail ? "rail" : "full",
);
export const sidebarWidth = computed(() => prefs().sidebarWidth);
/**
 * Where the layout is phone-narrow the sidebar floats over the pane as a
 * drawer (`compactLayout`); its open state is the app's, not a pref, and it
 * always starts closed.
 */
const sidebarDrawer = signal(false);
export const sidebarDrawerOpen = () => sidebarDrawer();
export const setSidebarDrawerOpen = (open: boolean) => sidebarDrawer.set(open);
/** Whether the sidebar shows, however it shows: the split's slice on a wide window, the drawer's overlay on a narrow one. */
export const sidebarShown = () => (compactLayout() ? sidebarDrawer() : prefs().sidebarOpen);
export const autoRetryChoice = computed(() => prefs().autoRetry);
export const preferredAgentId = computed(() => prefs().defaultAgentId);
export const preferredRuntimeMode = computed(() => prefs().runtimeMode);
export const worktreeIsolationDefault = computed(() => prefs().worktreeIsolationDefault);
export const agentSessionTools = computed(() => prefs().agentSessionTools);
export const agentSendScope = computed(() => prefs().agentSendScope);
export const sessionTreeDepth = computed(() => prefs().sessionTreeDepth);
export const sessionTreeMax = computed(() => prefs().sessionTreeMax);
export const runInBackground = computed(() => prefs().runInBackground);
export const sendMode = computed(() => prefs().sendMode);
export const storedAgentOverrides = computed(() => prefs().agentOverrides);
export const agentAutoUpdateCheck = computed(() => prefs().agentAutoUpdateCheck);
export const autoDownloadUpdates = computed(() => prefs().autoDownloadUpdates);
export const installUpdatesOnQuit = computed(() => prefs().installUpdatesOnQuit);
export const skippedAgentVersions = computed(() => prefs().skippedAgentVersions);
export const ignoredAgentUpdates = computed(() => prefs().ignoredAgentUpdates);
export const storedCustomAgents = computed(() => prefs().customAgents);
const storedSessionChoicesMap = computed(() => prefs().agentSessionChoices);
export const storedSessionChoice = (agentId: string): AgentSessionChoice | undefined => storedSessionChoicesMap()[agentId];
export const storedSessionChoices = (): Record<string, AgentSessionChoice> => storedSessionChoicesMap();
export const preferredPersonalAgentId = computed(() => prefs().personalAgentId ?? preferredAgentId());
export function setPreferredPersonalAgentId(agentId: string) {
  if (prefs().personalAgentId === agentId) return;
  change({ personalAgentId: agentId });
}
const storedPersonaChoicesMap = computed(() => prefs().personaSessionChoices);
export const storedPersonaChoice = (personaId: string): PersonaSessionChoice | undefined => storedPersonaChoicesMap()[personaId || "default"];
export const personaOrder = computed(() => prefs().personaOrder);

/** Remembers the pinned personal-agent order; identical writes are no-ops so unrelated pref slices never re-render. */
export function setPersonaOrder(order: readonly string[]) {
  const next: string[] = [];
  for (const id of order) if (id && !next.includes(id)) next.push(id);
  const current = prefs().personaOrder;
  if (next.length === current.length && next.every((id, i) => id === current[i])) return;
  change({ personaOrder: next });
}

/** Nothing is pinned until the user says otherwise. */
const DEFAULT_PINNED_PERSONAL_AGENTS: readonly string[] = [];
/** The personal agents pinned to the sidebar's tile grid, in tile order, as remembered: ids no longer present are the reader's to drop. */
export const storedPinnedPersonalAgentIds = computed<readonly string[]>(() => prefs().pinnedPersonalAgentIds ?? DEFAULT_PINNED_PERSONAL_AGENTS);

/** Remembers the pinned tiles — an empty list too, as the user's explicit choice rather than the never-set state; identical writes are no-ops. */
export function setPinnedPersonalAgentIds(ids: readonly string[]) {
  const next: string[] = [];
  for (const id of ids) if (id && !next.includes(id)) next.push(id);
  const current = prefs().pinnedPersonalAgentIds;
  if (current && next.length === current.length && next.every((id, i) => id === current[i])) return;
  change({ pinnedPersonalAgentIds: next });
}

/** The persona-scoped model/thinking pick for one engine: top-level legacy fields first, per-engine picks winning. */
export function storedPersonaAgentChoice(personaId: string, agentId: string): AgentSessionChoice | undefined {
  const choice = storedPersonaChoice(personaId);
  if (!choice) return undefined;
  const legacy: AgentSessionChoice = { ...(choice.model ? { model: choice.model } : {}), ...(choice.thinkingLevel ? { thinkingLevel: choice.thinkingLevel } : {}), ...(choice.modelConfigs ? { modelConfigs: choice.modelConfigs } : {}) };
  const legacyCompatible = (personaId || "default") === "default" ? storedSessionChoice(`persona:${agentId}`) : undefined;
  const specific = { ...(legacyCompatible ?? {}), ...(choice.agents?.[agentId] ?? {}) };
  const merged = { ...legacy, ...specific, modelConfigs: { ...(legacy.modelConfigs ?? {}), ...(specific.modelConfigs ?? {}) } };
  return merged.model || merged.thinkingLevel || Object.keys(merged.modelConfigs ?? {}).length ? merged : undefined;
}
// The stored wallpaper/effect may name a dynamic kind the feature gate hides;
// readers must agree with the render gate (`EffectSurface.canRender`), so the
// accessors report such a config/effect as absent rather than let the shell
// dress an empty underlay in glass.
export const wallpaper = computed<WallpaperConfig | null>(() => {
  const w = prefs().wallpaper;
  return DYNAMIC_WALLPAPER_ENABLED || !isDynamicWallpaperConfig(w) ? w : null;
});
// An effect is a shader pass over a still image: while a video or a live
// shader holds the slot it would only lay a second animation over the first,
// so the stored choice is masked — kept, for when an image takes the slot
// again — rather than applied where it cannot belong.
export const wallpaperEffect = computed<WallpaperEffect>(() => {
  const eff = prefs().wallpaperEffect;
  const w = wallpaper();
  return w && !isDynamicWallpaperConfig(w) && isAvailableWallpaperEffect(eff) ? eff : "none";
});
export const wallpaperFolder = computed(() => prefs().wallpaperFolder);
export const wallpaperSource = computed(() => prefs().wallpaperSource);
export const wallpaperHistory = computed(() => prefs().wallpaperHistory);
export const wallpaperThemeColors = computed(() => prefs().wallpaperThemeColors);
export const wallpaperInteractive = computed(() => DYNAMIC_WALLPAPER_ENABLED && prefs().wallpaperInteractive);
export const wallpaperAgentReactive = computed(() => DYNAMIC_WALLPAPER_ENABLED && prefs().wallpaperAgentReactive);
export const wallpaperVideoClickAction = computed<WallpaperVideoClickAction>(() =>
  DYNAMIC_WALLPAPER_ENABLED ? prefs().wallpaperVideoClickAction : "burst",
);
export const wallpaperPauseMode = computed<WallpaperPauseMode>(() =>
  DYNAMIC_WALLPAPER_ENABLED ? prefs().wallpaperPauseMode : "never",
);
export const wallpaperPaused = computed(() => DYNAMIC_WALLPAPER_ENABLED && prefs().wallpaperPaused);
export const wallpaperMuted = computed(() => (DYNAMIC_WALLPAPER_ENABLED ? prefs().wallpaperMuted : true));

export function setAppearance(next: Appearance) {
  if (prefs().appearance === next) return;
  change({ appearance: next });
  applyAppearance(next);
  applyActiveTheme();
}

/** Picks a studio surface palette; picking one manually always wins over wallpaper tinting. */
export function setThemePreset(next: ThemePreset) {
  if (!isThemePreset(next)) return;
  const disableWallpaperColors = prefs().wallpaperThemeColors;
  if (prefs().themePreset === next && !disableWallpaperColors) return;
  change({
    themePreset: next,
    ...(disableWallpaperColors ? { wallpaperThemeColors: false } : {}),
  });
  applyActiveTheme();
}

/** Picks an accent color (`"auto"` follows the palette); picking one manually always wins over wallpaper tinting. */
export function setAccentColor(next: AccentChoice) {
  if (!isAccentChoice(next)) return;
  const disableWallpaperColors = prefs().wallpaperThemeColors;
  if (prefs().accentColor === next && !disableWallpaperColors) return;
  change({
    accentColor: next,
    ...(disableWallpaperColors ? { wallpaperThemeColors: false } : {}),
  });
  applyActiveTheme();
}

export const appIcon = computed<AppIconId>(() => prefs().appIcon);

export function setAppIconChoice(next: AppIconId) {
  if (!isAppIconId(next) || prefs().appIcon === next) return;
  change({ appIcon: next });
}

export function setTranscriptWidth(next: TranscriptWidth) {
  if (!isTranscriptWidth(next) || prefs().transcriptWidth === next) return;
  change({ transcriptWidth: next });
}

export function setPipCoat(next: CoatId) {
  if (prefs().pipCoat === next) return;
  change({ pipCoat: next });
}

export function setPipListeningCompanion(enabled: boolean) {
  if (prefs().pipListeningCompanion === enabled) return;
  change({ pipListeningCompanion: enabled });
}

export function setDesktopNotifications(enabled: boolean) {
  if (prefs().desktopNotifications === enabled) return;
  change({ desktopNotifications: Boolean(enabled) });
}

export function setLanguage(next: Language) {
  if (prefs().language === next) return;
  change({ language: next });
}

export function setOnboardingCompleted(completed: boolean) {
  if (prefs().onboardingCompleted === completed) return;
  change({ onboardingCompleted: completed });
}

export function setSidebarOpen(open: boolean) {
  if (compactLayout()) {
    sidebarDrawer.set(open);
    return;
  }
  if (prefs().sidebarOpen === open) return;
  change({ sidebarOpen: open });
}

export function setSidebarRail(rail: boolean) {
  const next = Boolean(rail);
  if (prefs().sidebarRail === next) return;
  change({ sidebarRail: next });
}

/** Sets the desktop sidebar directly to hidden, 92pt rail, or full tree; hiding preserves the last open mode (`sidebarRail`). */
export function setSidebarMode(mode: SidebarMode) {
  if (compactLayout()) {
    sidebarDrawer.set(mode !== "hidden");
    return;
  }
  const cur = prefs();
  if (mode === "hidden") {
    if (!cur.sidebarOpen) return;
    change({ sidebarOpen: false });
    return;
  }
  const rail = mode === "rail";
  if (cur.sidebarOpen && cur.sidebarRail === rail) return;
  change({ sidebarOpen: true, sidebarRail: rail });
}

/** Hides the desktop sidebar or restores its last open mode (full or rail); in compact layout, toggles the drawer. */
export function toggleSidebarHidden() {
  if (compactLayout()) {
    sidebarDrawer.set(!sidebarDrawer());
    return;
  }
  change({ sidebarOpen: !prefs().sidebarOpen });
}

/** Toggles the desktop sidebar between full and rail (opening from closed into full); in compact layout, toggles the drawer. */
export function cycleSidebar() {
  if (compactLayout()) {
    sidebarDrawer.set(!sidebarDrawer());
    return;
  }
  const cur = prefs();
  if (!cur.sidebarOpen) {
    change({ sidebarOpen: true, sidebarRail: false });
    return;
  }
  change({ sidebarRail: !cur.sidebarRail });
}

export function setSidebarWidth(width: number) {
  const next = clampSidebarWidth(width);
  if (prefs().sidebarWidth === next) return;
  change({ sidebarWidth: next });
}


export function rememberAutoRetry(enabled: boolean) {
  if (prefs().autoRetry === enabled) return;
  change({ autoRetry: enabled });
  notifyDaemonPrefs();
}

export function setPreferredAgentId(agentId: string) {
  if (prefs().defaultAgentId === agentId) return;
  change({ defaultAgentId: agentId });
}

const daemonPrefsListeners = new Set<() => void>();

/** Subscribes to preference changes that must be pushed live to the session daemon. */
export function onDaemonPrefsChange(listener: () => void): () => void {
  daemonPrefsListeners.add(listener);
  return () => daemonPrefsListeners.delete(listener);
}

function notifyDaemonPrefs() {
  for (const listener of daemonPrefsListeners) listener();
}

export function setPreferredRuntimeMode(mode: RuntimeMode) {
  if (prefs().runtimeMode === mode) return;
  change({ runtimeMode: mode });
}

export function setSendMode(mode: SendMode) {
  if (prefs().sendMode === mode) return;
  change({ sendMode: mode });
}

export function setWorktreeIsolationDefault(enabled: boolean) {
  if (prefs().worktreeIsolationDefault === enabled) return;
  change({ worktreeIsolationDefault: enabled });
  notifyDaemonPrefs();
}

export function setAgentSessionTools(enabled: boolean) {
  if (prefs().agentSessionTools === enabled) return;
  change({ agentSessionTools: enabled });
  notifyDaemonPrefs();
}

export function setAgentSendScope(scope: AgentSendScope) {
  if (prefs().agentSendScope === scope) return;
  change({ agentSendScope: scope });
  notifyDaemonPrefs();
}

export function setSessionTreeDepth(depth: SessionTreeDepth) {
  if (!SESSION_TREE_DEPTHS.includes(depth) || prefs().sessionTreeDepth === depth) return;
  change({ sessionTreeDepth: depth });
  notifyDaemonPrefs();
}

export function setSessionTreeMax(max: SessionTreeMax) {
  if (!SESSION_TREE_MAX.includes(max) || prefs().sessionTreeMax === max) return;
  change({ sessionTreeMax: max });
  notifyDaemonPrefs();
}

export function setRunInBackground(enabled: boolean) {
  if (prefs().runInBackground === enabled) return;
  change({ runInBackground: enabled });
  notifyDaemonPrefs();
}

export function setAgentAutoUpdateCheck(enabled: boolean) {
  const next = Boolean(enabled);
  if (prefs().agentAutoUpdateCheck === next) return;
  change({ agentAutoUpdateCheck: next });
}

export function setAutoDownloadUpdates(enabled: boolean) {
  const next = Boolean(enabled);
  if (prefs().autoDownloadUpdates === next) return;
  change({ autoDownloadUpdates: next });
}

export function setInstallUpdatesOnQuit(enabled: boolean) {
  const next = Boolean(enabled);
  if (prefs().installUpdatesOnQuit === next) return;
  change({ installUpdatesOnQuit: next });
}

export function skipAgentVersionPref(agentId: string, version: string) {
  const id = agentId.trim();
  const ver = version.trim();
  if (!id || !ver) return;
  if (prefs().skippedAgentVersions[id] === ver) return;
  change({ skippedAgentVersions: { ...prefs().skippedAgentVersions, [id]: ver } });
}

export function clearSkippedAgentVersionPref(agentId: string) {
  if (!agentId || !(agentId in prefs().skippedAgentVersions)) return;
  const next = { ...prefs().skippedAgentVersions };
  delete next[agentId];
  change({ skippedAgentVersions: next });
}

export function isAgentUpdateIgnoredPref(agentId: string): boolean {
  const id = agentId.trim();
  return Boolean(id && prefs().ignoredAgentUpdates.includes(id));
}

export function setAgentUpdateIgnoredPref(agentId: string, ignored: boolean) {
  const id = agentId.trim();
  if (!id) return;
  const current = prefs().ignoredAgentUpdates;
  const exists = current.includes(id);
  if (ignored === exists) return;
  const next = ignored ? [...current, id].sort() : current.filter((entry) => entry !== id);
  change({ ignoredAgentUpdates: next });
}

export function setAgentOverride(agentId: string, override: AgentOverride) {
  const next = { ...prefs().agentOverrides };
  const binaryPath = override.binaryPath?.trim() || undefined;
  const extraArgs = override.extraArgs?.filter(Boolean);
  const defaultModel = override.defaultModel?.trim() || undefined;
  const enabled = override.enabled === false ? false : undefined;
  if (!binaryPath && (!extraArgs || extraArgs.length === 0) && !defaultModel && enabled === undefined) {
    delete next[agentId];
  } else {
    next[agentId] = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(binaryPath ? { binaryPath } : {}),
      ...(extraArgs?.length ? { extraArgs } : {}),
      ...(defaultModel ? { defaultModel } : {}),
    };
  }
  change({ agentOverrides: next });
}

/** Merges the user's latest model/thinking pick into what is remembered for `agentId`. */
export function rememberSessionChoice(agentId: string, patch: Partial<AgentSessionChoice>) {
  if (!agentId) return;
  const current = prefs().agentSessionChoices[agentId] ?? {};
  change({ agentSessionChoices: { ...prefs().agentSessionChoices, [agentId]: { ...current, ...patch } } });
  notifyDaemonPrefs();
}

/** Merges a personal agent's own engine/model/thinking picks, keyed by persona id rather than agent id. */
export function rememberPersonaChoice(personaId: string, patch: Partial<PersonaSessionChoice>) {
  const id = personaId || "default";
  const current = prefs().personaSessionChoices[id] ?? {};
  // The original single-Pip preference shape remains the compatibility mirror
  // for the default persona; custom personas live only in personaSessionChoices.
  const personalAgentPatch =
    id === "default" && typeof patch.agentId === "string" && patch.agentId ? { personalAgentId: patch.agentId } : {};
  change({
    personaSessionChoices: { ...prefs().personaSessionChoices, [id]: { ...current, ...patch } },
    ...personalAgentPatch,
  });
}

export function syncPersonaChoice(id: string, agentId: string, version: string, choice: AgentSessionChoice = {}) {
  const current = storedPersonaChoice(id);
  if (current?.personaChoiceVersion === version) return false;
  const agents = { ...current?.agents };
  if (current?.agentId && current.agentId !== agentId) {
    const previous = storedPersonaAgentChoice(id, current.agentId);
    if (previous) agents[current.agentId] = previous;
  }
  agents[agentId] = choice;
  change({
    personaSessionChoices: { ...prefs().personaSessionChoices, [id]: { agentId, personaChoiceVersion: version, agents } },
    ...(id === "default" ? { personalAgentId: agentId, agentSessionChoices: { ...prefs().agentSessionChoices, [`persona:${agentId}`]: choice } } : {}),
  });
  return true;
}

/** A new persona starts from the user's current default harness and that harness's picks, then drifts independently. */
export function seedPersonaChoice(personaId: string, agentId = personaId === "default" ? (prefs().personalAgentId ?? prefs().defaultAgentId) : prefs().defaultAgentId) {
  const id = personaId || "default";
  if (prefs().personaSessionChoices[id]) return;
  const base = prefs().agentSessionChoices[agentId];
  rememberPersonaChoice(id, { agentId, ...(base ?? {}), ...(base ? { agents: { [agentId]: base } } : {}) });
}

/** Merges model/thinking picks for one engine within one persona's independent preference scope. */
export function rememberPersonaAgentChoice(personaId: string, agentId: string, patch: Partial<AgentSessionChoice>) {
  const id = personaId || "default";
  if (!agentId) return;
  const current = prefs().personaSessionChoices[id] ?? {};
  const agents = { ...(current.agents ?? {}) };
  agents[agentId] = { ...(agents[agentId] ?? {}), ...patch };
  const nextPersonaChoices = { ...prefs().personaSessionChoices, [id]: { ...current, agents } };
  if (id === "default") {
    const legacyKey = `persona:${agentId}`;
    const legacy = prefs().agentSessionChoices[legacyKey] ?? {};
    change({
      personaSessionChoices: nextPersonaChoices,
      agentSessionChoices: { ...prefs().agentSessionChoices, [legacyKey]: { ...legacy, ...patch } },
    });
    notifyDaemonPrefs();
  } else {
    change({ personaSessionChoices: nextPersonaChoices });
  }
}

export function addCustomAgentPref(agent: CustomAgentConfig) {
  change({ customAgents: [...prefs().customAgents.filter((c) => c.id !== agent.id), agent] });
}

export function removeCustomAgentPref(agentId: string) {
  change({
    customAgents: prefs().customAgents.filter((c) => c.id !== agentId),
    ...(prefs().defaultAgentId === agentId ? { defaultAgentId: "pi" } : {}),
  });
}

/**
 * Ensures a folder is in the open projects list (preserving existing order) and
 * marks it active. A temp/scratch folder is never remembered: it is a run's
 * working memory, not a project the person curated.
 */
export function rememberWorkspace(rawPath: string) {
  const path = projectListPath(rawPath);
  if (!path || isEphemeralWorkspacePath(path)) return;
  const current = prefs().workspaces;
  const alreadyListed = current.includes(path);
  if (alreadyListed && prefs().activeWorkspace === path) return;
  const workspaces = alreadyListed ? current : [...current, path].slice(-MAX_WORKSPACES);
  change({ workspaces, activeWorkspace: path });
}

/**
 * On a device that drives a computer (`remote/`), the projects, the agents'
 * settings, which sessions are archived and the rules of the session daemon
 * are that computer's: its own stand in for this device's while it is
 * connected, and again each time the computer changes one. The session daemon
 * is one for both, so a device that kept rules of its own would overrule the
 * computer's with every connection.
 */
export function adoptHostPrefs(host: {
  workspaces: string[];
  activeWorkspace?: string;
  agentOverrides: Record<string, AgentOverride>;
  customAgents: CustomAgentConfig[];
  defaultAgentId: string;
  runtimeMode: RuntimeMode;
  archivedSessions?: Record<string, ArchivedSessionMeta>;
  agentSessionTools?: boolean;
  agentSendScope?: AgentSendScope;
  sessionTreeDepth?: SessionTreeDepth;
  sessionTreeMax?: SessionTreeMax;
  worktreeIsolationDefault?: boolean;
  runInBackground?: boolean;
}) {
  const workspaces = [...new Set(host.workspaces.filter(Boolean))].slice(-MAX_WORKSPACES);
  const mine = prefs().activeWorkspace;
  const before = prefs();
  change({
    workspaces,
    collapsedWorkspaces: prefs().collapsedWorkspaces.filter((path) => workspaces.includes(path)),
    activeWorkspace: mine && workspaces.includes(mine) ? mine : host.activeWorkspace && workspaces.includes(host.activeWorkspace) ? host.activeWorkspace : workspaces[0],
    agentOverrides: host.agentOverrides ?? {},
    customAgents: Array.isArray(host.customAgents) ? host.customAgents : [],
    defaultAgentId: host.defaultAgentId || "pi",
    runtimeMode: host.runtimeMode || "full-access",
    archivedSessions: normalizeArchivedSessions(host.archivedSessions),
    agentSessionTools: host.agentSessionTools ?? DEFAULTS.agentSessionTools,
    agentSendScope: host.agentSendScope === "children" ? "children" : "all",
    sessionTreeDepth: SESSION_TREE_DEPTHS.includes(host.sessionTreeDepth as SessionTreeDepth) ? (host.sessionTreeDepth as SessionTreeDepth) : DEFAULTS.sessionTreeDepth,
    sessionTreeMax: SESSION_TREE_MAX.includes(host.sessionTreeMax as SessionTreeMax) ? (host.sessionTreeMax as SessionTreeMax) : DEFAULTS.sessionTreeMax,
    worktreeIsolationDefault: host.worktreeIsolationDefault ?? DEFAULTS.worktreeIsolationDefault,
    runInBackground: host.runInBackground ?? DEFAULTS.runInBackground,
  });
  const now = prefs();
  const rules = (p: Prefs) => [p.agentSessionTools, p.agentSendScope, p.sessionTreeDepth, p.sessionTreeMax, p.worktreeIsolationDefault, p.runInBackground].join();
  if (rules(before) !== rules(now)) notifyDaemonPrefs();
}

/** Ensures a folder is in the open projects list without changing which workspace is active. */
export function ensureWorkspaceListed(rawPath: string) {
  const path = projectListPath(rawPath);
  if (!path || isEphemeralWorkspacePath(path)) return;
  const current = prefs().workspaces;
  if (current.includes(path)) return;
  change({ workspaces: [...current, path].slice(-MAX_WORKSPACES) });
}

/**
 * Marks an already-listed folder active, and never appends one. Opening a
 * session is not adopting its folder: viewing a run's scratch folder updates
 * nothing, and viewing an unlisted real folder leaves the list as it was.
 */
export function setActiveWorkspaceOnly(rawPath: string): boolean {
  const path = projectListPath(rawPath);
  if (!path || isEphemeralWorkspacePath(path)) return false;
  if (!prefs().workspaces.includes(path) || prefs().activeWorkspace === path) return false;
  change({ activeWorkspace: path });
  return true;
}

export function setSessionArchived(path: string, archived: boolean, cwd?: string) {
  if (!path) return;
  const current = prefs().archivedSessions;
  if (!archived && !(path in current)) return;
  const next = { ...current };
  if (archived) {
    const prevCwd = current[path]?.cwd;
    const effectiveCwd = (cwd && projectListPath(cwd)) || prevCwd;
    next[path] = {
      archivedAt: Date.now(),
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    };
  } else {
    delete next[path];
  }
  change({ archivedSessions: next });
}

export function archiveSessionsBatch(entries: readonly { path: string; cwd?: string }[], archivedAt = Date.now()) {
  if (entries.length === 0) return;
  const current = prefs().archivedSessions;
  let changed = false;
  const next = { ...current };
  for (const { path, cwd } of entries) {
    if (!path || path in next) continue;
    const listedCwd = cwd ? projectListPath(cwd) : undefined;
    next[path] = { archivedAt, ...(listedCwd ? { cwd: listedCwd } : {}) };
    changed = true;
  }
  if (changed) change({ archivedSessions: next });
}

export function clearArchivedSessionPref(path: string) {
  setSessionArchived(path, false);
}

/** Keeps a deleted session out of every list for good (`ArchivedSessionMeta.gone`). */
export function markArchivedSessionGone(path: string) {
  if (!path) return;
  const current = prefs().archivedSessions;
  change({ archivedSessions: { ...current, [path]: { archivedAt: current[path]?.archivedAt ?? Date.now(), gone: true } } });
}

export function setAutoArchiveDays(days: AutoArchiveDays) {
  if (!AUTO_ARCHIVE_DAYS.includes(days) || prefs().autoArchiveDays === days) return;
  change({ autoArchiveDays: days });
}

/** A sidebar drag's result: the workspaces in the order they were dropped into. Folders not in `order` keep theirs at the end. */
export function reorderWorkspaces(order: string[]) {
  const current = prefs().workspaces;
  const next = order.filter((path) => current.includes(path));
  for (const path of current) if (!next.includes(path)) next.push(path);
  if (next.every((path, i) => path === current[i])) return;
  change({ workspaces: next });
}

export function setRecentRankOverrides(next: Record<string, number>) {
  change({ recentRanks: next });
}

export function setSessionRankOverrides(cwd: string, next: Record<string, number>) {
  change({ sessionRanks: { ...prefs().sessionRanks, [cwd]: next } });
}

export function setDocRankOverrides(next: Record<string, number>) {
  change({ docRanks: next });
}

/** Drops a deleted document's drag rank, so a new note given its path does not inherit the place. */
export function forgetDocRank(path: string) {
  if (!(path in prefs().docRanks)) return;
  const docRanks = { ...prefs().docRanks };
  delete docRanks[path];
  change({ docRanks });
}

export function forgetWorkspace(rawPath: string) {
  const path = projectListPath(rawPath) ?? rawPath;
  const workspaces = prefs().workspaces.filter((p) => p !== path);
  const sessionRanks = { ...prefs().sessionRanks };
  delete sessionRanks[path];
  change({
    workspaces,
    collapsedWorkspaces: prefs().collapsedWorkspaces.filter((p) => p !== path),
    sessionRanks,
    ...(prefs().activeWorkspace === path ? { activeWorkspace: workspaces[0] } : {}),
  });
}

export function setWorkspaceCollapsed(rawPath: string, collapsed: boolean) {
  const path = projectListPath(rawPath);
  if (!path) return;
  if (prefs().collapsedWorkspaces.includes(path) === collapsed) return;
  const list = prefs().collapsedWorkspaces.filter((p) => p !== path);
  change({ collapsedWorkspaces: collapsed ? [...list, path] : list });
}

export function toggleWorkspaceCollapsed(path: string) {
  setWorkspaceCollapsed(path, !isWorkspaceCollapsed(path));
}

export function setGroupCollapsed(id: string, collapsed: boolean) {
  if (prefs().collapsedGroups.includes(id) === collapsed) return;
  const list = prefs().collapsedGroups.filter((g) => g !== id);
  change({ collapsedGroups: collapsed ? [...list, id] : list });
}

export function toggleGroupCollapsed(id: string) {
  setGroupCollapsed(id, !isGroupCollapsed(id));
}

export function setWallpaperPref(
  next: WallpaperConfig | null,
  sourcePath?: string,
) {
  const normalized = next ? normalizeWallpaperConfig(next) : null;
  if (next && !normalized) return;
  const history = sourcePath
    ? rememberWallpaperHistory(prefs().wallpaperHistory, sourcePath)
    : prefs().wallpaperHistory;
  change({
    wallpaper: normalized,
    wallpaperSource: normalized ? sourcePath : undefined,
    wallpaperHistory: history,
    // A wallpaper that was just applied always starts playing: pausing is a
    // state of the wallpaper it was set on, and letting it leak onto the next
    // one reads as "the switch did nothing" (a frozen live wallpaper).
    wallpaperPaused: false,
  });
  applyActiveTheme();
}

export function setWallpaperAdjustmentPref(adjustment: WallpaperAdjustment) {
  const current = prefs().wallpaper;
  if (!current) return;
  const clamped = clampAdjustment(adjustment);
  const prev = current.adjustment;
  if (prev && prev.zoom === clamped.zoom && prev.focalX === clamped.focalX && prev.focalY === clamped.focalY) return;
  change({
    wallpaper: {
      ...current,
      adjustment: clamped,
    },
  });
}

export function setWallpaperEffectPref(effect: WallpaperEffect) {
  if (!isAvailableWallpaperEffect(effect)) return;
  const nextPaused = prefs().wallpaperPaused && isPausableWallpaper(prefs().wallpaper, effect);
  if (prefs().wallpaperEffect === effect && prefs().wallpaperPaused === nextPaused) return;
  change({
    wallpaperEffect: effect,
    // Dropping the one animated thing (rain → a static overlay on a still)
    // leaves nothing for a pause to hold — a pause kept with no control left
    // to undo it would only freeze the wallpaper's interactivity invisibly.
    wallpaperPaused: nextPaused,
  });
}

export function setWallpaperFolderPref(folder: string | undefined) {
  const trimmed = folder?.trim() || undefined;
  if (prefs().wallpaperFolder === trimmed) return;
  change({ wallpaperFolder: trimmed });
}

export function setWallpaperThemeColorsPref(enabled: boolean) {
  if (prefs().wallpaperThemeColors === enabled) return;
  change({ wallpaperThemeColors: enabled });
  applyActiveTheme();
}

export function setWallpaperDimensionsPref(path: string, width: number, height: number) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  const current = prefs().wallpaper;
  // A video reports its true size asynchronously; by then the user may already
  // have switched wallpapers, so only accept the report while the media that
  // sent it is still the current one.
  if (!current || current.path !== path || width <= 0 || height <= 0) return;
  const nextW = Math.round(width);
  const nextH = Math.round(height);
  if (current.width === nextW && current.height === nextH) return;
  change({
    wallpaper: {
      ...current,
      width: nextW,
      height: nextH,
    },
  });
}

export function setWallpaperInteractivePref(enabled: boolean) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  const next = Boolean(enabled);
  if (prefs().wallpaperInteractive === next) return;
  change({ wallpaperInteractive: next });
}

export function setWallpaperAgentReactivePref(enabled: boolean) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  const next = Boolean(enabled);
  if (prefs().wallpaperAgentReactive === next) return;
  change({ wallpaperAgentReactive: next });
}

export function setWallpaperVideoClickActionPref(action: WallpaperVideoClickAction) {
  if (!DYNAMIC_WALLPAPER_ENABLED || !isWallpaperVideoClickAction(action)) return;
  if (prefs().wallpaperVideoClickAction === action) return;
  change({ wallpaperVideoClickAction: action });
}

export function setWallpaperPauseModePref(mode: WallpaperPauseMode) {
  if (!DYNAMIC_WALLPAPER_ENABLED || !isWallpaperPauseMode(mode)) return;
  if (prefs().wallpaperPauseMode === mode) return;
  change({ wallpaperPauseMode: mode });
}

export function setWallpaperPausedPref(paused: boolean) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  // Pausing only exists where something animates (a video, a live shader, or an
  // animated overlay effect); latching it onto a still image just freezes the
  // next dynamic wallpaper the user applies. Resuming is always allowed.
  if (paused && !isPausableWallpaper(prefs().wallpaper, prefs().wallpaperEffect)) return;
  const next = Boolean(paused);
  if (prefs().wallpaperPaused === next) return;
  change({ wallpaperPaused: next });
}

export function setWallpaperMutedPref(muted: boolean) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  const next = Boolean(muted);
  if (prefs().wallpaperMuted === next) return;
  change({ wallpaperMuted: next });
}

/** Tests: resets in-memory preferences to `DEFAULTS` and cancels any pending persist timer. */
export function _resetPrefsForTests() {
  paletteVisits = undefined;
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  persistDirty = false;
  prefs.set(DEFAULTS);
}
