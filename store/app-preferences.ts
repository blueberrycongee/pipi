import { platform } from "nsh";
import { runtimeModeRank } from "../agents/catalog";
import type { RuntimeMode } from "../agents/types";
import { APP_ICON_IDS } from "../lib/app-icon-id";
import { editorPreferenceChoices } from "../lib/editors";
import { SUPPORTED_LANGUAGES } from "../lib/language";
import { compactLayout, TRANSCRIPT_WIDTHS } from "../lib/layout";
import { ACCENT_COLORS, THEME_PRESETS } from "../lib/theme-presets";
import {
  AVAILABLE_WALLPAPER_EFFECTS, DYNAMIC_WALLPAPER_ENABLED, isDynamicWallpaperConfig, isPausableWallpaper,
  MAX_WALLPAPER_ZOOM, MIN_WALLPAPER_ZOOM, WALLPAPER_PAUSE_MODES, WALLPAPER_PRESETS, WALLPAPER_VIDEO_CLICK_ACTIONS,
} from "../lib/wallpaper";
import { COAT_IDS } from "../mascot/geometry";
import * as app from "./app";
import { selectAppIcon } from "./app-icon";
import { installedEditors, refreshEditors } from "./editors";
import { refreshNotificationPermission, toggleDesktopNotifications } from "./notifications";
import * as prefs from "./prefs";

type Value = string | number | boolean;
type Preference = {
  get(): Value | undefined;
  set(value: Value): unknown;
  available: boolean;
} & ({ choices: readonly Value[] } | { range: { min: number; max: number; integer: boolean } });

function option<T extends Value>(get: () => T | undefined, set: (value: T) => unknown, choices: readonly T[], available = true) {
  return { get, set, choices, available };
}

function range(get: () => number | undefined, set: (value: number) => void, min: number, max: number, integer = true, available = true) {
  return { get, set, range: { min, max, integer }, available };
}

function font(role: prefs.FontRole, get: () => number) {
  const { min, max } = prefs.FONT_SIZES[role];
  return range(get, (v) => prefs.setFontSize(role, v), min, max);
}

function setDefaultMode(mode: RuntimeMode) {
  if (mode === prefs.preferredRuntimeMode()) return;
  if (!app.isSwitching() && !app.isSnapshotPending() && runtimeModeRank(mode) < runtimeModeRank(app.runtimeMode())) app.updatePreferredRuntimeMode(mode);
  else prefs.setPreferredRuntimeMode(mode);
}

function desktopPreferences(): Record<string, Preference> {
  const toggle = (get: () => boolean, set: (value: boolean) => unknown, available = true) => option(get, set, [true, false], available);
  const editors = editorPreferenceChoices(installedEditors()).map((entry) => entry.id);
  const agents = app.availableAgents().filter((a) => a.available && a.enabled !== false).map((a) => a.id);
  const pi = app.activeAgent().driver === "pi" && app.sidecarPhase().name === "ready" && !app.isSwitching();
  const queue = ["one-at-a-time", "all"] as const;
  const wp = prefs.wallpaper();
  const dynamic = DYNAMIC_WALLPAPER_ENABLED;
  const video = dynamic && wp?.kind === "video";
  const adjustment = (field: "focalX" | "focalY" | "zoom", min = 0, max = 1) =>
    range(() => prefs.wallpaper()?.adjustment[field], (value) => {
      if (wp) app.updateWallpaperAdjustment({ ...wp.adjustment, [field]: value });
    }, min, max, false, !!wp);
  return {
    appearance: option(prefs.appearance, prefs.setAppearance, ["system", "light", "dark"]),
    themePreset: option(prefs.themePreset, prefs.setThemePreset, THEME_PRESETS),
    accentColor: option(prefs.accentColor, prefs.setAccentColor, ["auto", ...ACCENT_COLORS]),
    language: option(prefs.language, prefs.setLanguage, ["system", ...SUPPORTED_LANGUAGES.map((item) => item.id)]),
    appIcon: option(prefs.appIcon, selectAppIcon, APP_ICON_IDS),
    pipCoat: option(prefs.pipCoat, app.setGlobalPipCoat, COAT_IDS),
    pipListeningCompanion: toggle(prefs.pipListeningCompanion, prefs.setPipListeningCompanion, platform.os === "macos"),
    transcriptWidth: option(prefs.transcriptWidth, prefs.setTranscriptWidth, TRANSCRIPT_WIDTHS),
    uiSize: font("ui", prefs.uiSize),
    readingSize: font("reading", prefs.readingSize),
    codeSize: font("code", prefs.codeSize),
    sidebarMode: option(prefs.sidebarMode, prefs.setSidebarMode, ["hidden", "rail", "full"], !compactLayout()),
    sidebarWidth: range(prefs.sidebarWidth, prefs.setSidebarWidth, prefs.SIDEBAR_MIN_WIDTH, prefs.SIDEBAR_MAX_WIDTH),
    externalEditor: option(() => prefs.externalEditor() ?? "auto", (v) => prefs.setExternalEditor(v === "auto" ? undefined : v), ["auto", ...editors]),
    desktopNotifications: toggle(prefs.desktopNotifications, toggleDesktopNotifications),
    sendMode: option(prefs.sendMode, prefs.setSendMode, prefs.SEND_MODES),
    defaultAgentId: option(prefs.preferredAgentId, prefs.setPreferredAgentId, agents),
    personalAgentId: option(prefs.preferredPersonalAgentId, prefs.setPreferredPersonalAgentId, agents),
    runtimeMode: option(prefs.preferredRuntimeMode, setDefaultMode, ["approval-required", "auto-accept-edits", "full-access"]),
    worktreeIsolationDefault: toggle(prefs.worktreeIsolationDefault, prefs.setWorktreeIsolationDefault),
    agentSessionTools: toggle(prefs.agentSessionTools, prefs.setAgentSessionTools),
    agentSendScope: option(prefs.agentSendScope, prefs.setAgentSendScope, ["children", "all"]),
    sessionTreeDepth: option(prefs.sessionTreeDepth, prefs.setSessionTreeDepth, prefs.SESSION_TREE_DEPTHS),
    sessionTreeMax: option(prefs.sessionTreeMax, prefs.setSessionTreeMax, prefs.SESSION_TREE_MAX),
    autoArchiveDays: option(prefs.autoArchiveDays, app.updateAutoArchiveDays, prefs.AUTO_ARCHIVE_DAYS),
    runInBackground: toggle(prefs.runInBackground, prefs.setRunInBackground),
    agentAutoUpdateCheck: toggle(prefs.agentAutoUpdateCheck, prefs.setAgentAutoUpdateCheck),
    autoDownloadUpdates: toggle(prefs.autoDownloadUpdates, prefs.setAutoDownloadUpdates),
    installUpdatesOnQuit: toggle(prefs.installUpdatesOnQuit, prefs.setInstallUpdatesOnQuit),
    autoRetry: toggle(() => prefs.autoRetryChoice() ?? true, app.setAutoRetry, pi),
    steeringMode: option(() => app.sessionState()?.steeringMode, app.setSteeringMode, queue, pi),
    followUpMode: option(() => app.sessionState()?.followUpMode, app.setFollowUpMode, queue, pi),
    autoCompactionEnabled: toggle(() => app.sessionState()?.autoCompactionEnabled ?? true, app.setAutoCompaction, pi),
    wallpaperPreset: option(() => prefs.wallpaper()?.preset, app.setWallpaperPreset, WALLPAPER_PRESETS, dynamic),
    wallpaperEffect: option(prefs.wallpaperEffect, app.setWallpaperEffect, AVAILABLE_WALLPAPER_EFFECTS, !!wp && !isDynamicWallpaperConfig(wp)),
    wallpaperInteractive: toggle(prefs.wallpaperInteractive, app.setWallpaperInteractive, dynamic),
    wallpaperAgentReactive: toggle(prefs.wallpaperAgentReactive, app.setWallpaperAgentReactive, dynamic),
    wallpaperVideoClickAction: option(prefs.wallpaperVideoClickAction, app.setWallpaperVideoClickAction, WALLPAPER_VIDEO_CLICK_ACTIONS, video),
    wallpaperPauseMode: option(prefs.wallpaperPauseMode, app.setWallpaperPauseMode, WALLPAPER_PAUSE_MODES, dynamic),
    wallpaperPaused: toggle(prefs.wallpaperPaused, app.setWallpaperPaused, dynamic && isPausableWallpaper(wp, prefs.wallpaperEffect())),
    wallpaperMuted: toggle(prefs.wallpaperMuted, app.setWallpaperMuted, video),
    wallpaperThemeColors: toggle(prefs.wallpaperThemeColors, app.setWallpaperThemeColors, !!wp?.dominantColor),
    wallpaperFocalX: adjustment("focalX"),
    wallpaperFocalY: adjustment("focalY"),
    wallpaperZoom: adjustment("zoom", MIN_WALLPAPER_ZOOM, MAX_WALLPAPER_ZOOM),
  };
}

function describe(key: string, entry: Preference) {
  const rule = "range" in entry ? { range: entry.range } : { choices: [...entry.choices] };
  return { key, value: entry.get() ?? null, available: entry.available, ...rule };
}

function accepts(entry: Preference, value: unknown): value is Value {
  if ("choices" in entry) return entry.choices.some((choice) => choice === value);
  const { min, max, integer } = entry.range;
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));
}

export async function runPreferenceAction(action: string, key: unknown, value: unknown) {
  if (action === "prefs.list" || key === "externalEditor") await refreshEditors();
  const entries = desktopPreferences();
  if (action === "prefs.list") return Object.entries(entries).map(([key, entry]) => describe(key, entry));
  if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(entries, key)) throw new Error("Unknown preference. See prefs.list");
  const entry = entries[key];
  if (action === "prefs.get") return describe(key, entry);
  if (action !== "prefs.set" || !entry.available) throw new Error("Preference unavailable in the current desktop context");
  if (!accepts(entry, value)) throw new Error("Invalid preference value. See prefs.list");
  const current = entry.get() ?? null;
  const escalation = current !== value && (
    (key === "runtimeMode" && runtimeModeRank(value as RuntimeMode) > runtimeModeRank(prefs.preferredRuntimeMode())) ||
    (key === "agentSessionTools" && value === true) || (key === "agentSendScope" && value === "all")
  );
  const enableUpdates = (key === "autoDownloadUpdates" || key === "installUpdatesOnQuit") && value === true && current !== value;
  if (escalation || enableUpdates || (key === "desktopNotifications" && value === true && await refreshNotificationPermission() !== "granted")) {
    const section = escalation ? "sessions" : "general";
    app.showSettings(section);
    return { key, value: current, applied: false, opened: "settings", section, waitingForLocal: true };
  }
  const result = await entry.set(value);
  if (["steeringMode", "followUpMode", "autoCompactionEnabled", "autoRetry"].includes(key)) return { key, requested: value };
  if (entry.get() !== value) throw new Error("Desktop did not apply the preference");
  return { key, value, applied: true, ...(key === "appIcon" ? { nativeApplied: result === true } : {}) };
}
