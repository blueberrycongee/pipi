import { Animated, batch, cleanup, computed, createAnimatedValue, effect, Image, keymap, List, openUrl, Overlay, platform, reduceMotion, Scroll, signal, Text, untracked, View } from "nsh";
import type { AnimatedValue, InputRef, JSX, Signal, ViewRef, ViewStyle } from "nsh";
import { AlertDialog, Button as BaseButton, Input, Popover, Tab, Tabs } from "nsh/base";
import { BUILTIN_AGENTS } from "../agents/catalog";
import type { AcpDistribution, AcpRegistryEntry, AcpRegistryResult, AgentHarnessStatus, RuntimeMode } from "../agents/types";
import manifest from "../nsh.json";
import { APP_ICONS, appIconLabel } from "../lib/app-icons";
import { activeAppIconAsset, activeAppIconId, selectAppIcon } from "../store/app-icon";
import { editorPreferenceChoices, openLabel, type EditorChoice } from "../lib/editors";
import { basename, compactNumber, compactPath, formatInteger, money, relativeTime, tildePath } from "../lib/format";
import { undoableAction } from "../lib/undoable";
import { activeLanguage, formatAgentMeta, queueModeLabel, runtimeModeText, tr, tf, tp } from "../lib/i18n";
import { compactLayout, hapticLight, isTouchLayout, paneTopInset, titleBarArea, TRANSCRIPT_WIDTHS, type TranscriptWidth } from "../lib/layout";
import { effectiveTitleBarBottom, nonMacTitleBarHeight, nonMacTitleBarTopPadding } from "../lib/platform-chrome";
import {
  countBindingCaps,
  filterShortcutSections,
  isCompoundBinding,
  shortcutFilterOptions,
  type ResolvedShortcutEntry,
  type ShortcutFilterId,
} from "../lib/shortcuts";
import { glassDuringResize } from "../lib/resize";
import {
  AVAILABLE_WALLPAPER_EFFECTS,
  DYNAMIC_WALLPAPER_ENABLED,
  isDynamicWallpaperConfig,
  isPausableWallpaper,
  WALLPAPER_PAUSE_MODES,
  WALLPAPER_PRESETS,
  WALLPAPER_VIDEO_CLICK_ACTIONS,
  type WallpaperEffect,
  type WallpaperPauseMode,
  type WallpaperVideoClickAction,
} from "../lib/wallpaper";
import { COATS, coatsForStyle, coatStyleOf, type CoatStyle } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import { coatDisplayName, coatName as coatLabel, coatStyleName } from "./persona-coat";
import { LanguageSelect } from "../ui/LanguageSelect";
import { stageCanvasClass, stageCanvasStyle } from "../ui/StageSurface";
import { agentDir } from "../pi/credentials";
import type { QueueMode } from "../pi/protocol";
import { PROVIDERS, type ProviderInfo, providerName } from "../pi/providers";
import type { SessionSummary } from "../pi/sessions";
import type { UsageDay, UsageHour, UsageModelRow, UsageSlice, UsageTimeframe } from "../pi/usage";
import {
  activeAgent,
  activeAgentId,
  type ArchivedSessionItem,
  archivedSessionItems,
  availableAgents,
  availableAgentsById,
  availableModels,
  changeRuntimeMode,
  chooseWallpaperFolder,
  chooseWallpaperImage,
  clearWallpaperFolder,
  leaveSettings,
  copyText,
  currentView,
  deleteAllArchivedSessions,
  deleteCustomAgent,
  externalMcpConfig,
  fetchAcpRegistry,
  installPipiCli,
  isCompareOpen,
  isPaletteOpen,
  isRunning,
  isStageView,
  openSession,
  pendingDialog,
  randomWallpaper,
  refreshAgents,
  refreshUsageStats,
  removeAgentApiKey,
  removeProviderKey,
  removeSession,
  removeWallpaper,
  resetAgentOverride,
  restartPi,
  runtimeMode,
  saveAgentApiKey,
  saveCustomAgent,
  saveProviderKey,
  sessionDisplayTitle,
  sessionState,
  sessionsReady,
  setSessionDeletionPending,
  type SettingsSection,
  setAutoCompaction,
  setAutoRetry,
  setFollowUpMode,
  setGlobalPipCoat,
  setSteeringMode,
  setWallpaperAgentReactive,
  setWallpaperEffect,
  setWallpaperInteractive,
  setWallpaperPauseMode,
  setWallpaperPreset,
  setWallpaperThemeColors,
  setWallpaperVideoClickAction,
  showAgentSettings,
  showSettings,
  sidecarPhase,
  storedProviders,
  switchAgentHarness,
  toast,
  toggleWallpaperMuted,
  toggleWallpaperPaused,
  unarchiveSession,
  updateAgentOverride,
  updateAutoArchiveDays,
  pushDaemonConfig,
  updatePreferredRuntimeMode,
  usageReady,
  usageStats,
  type View as AppView,
  wallpaper,
  wallpaperAgentReactive,
  wallpaperEffect,
  wallpaperFolder,
  wallpaperInteractive,
  wallpaperMuted,
  wallpaperPaused,
  wallpaperPauseMode,
  wallpaperThemeColors,
  wallpaperVideoClickAction,
  cleanStaleWorkspacesAndSessions,
  missingWorkspaces,
  staleSessionCount,
} from "../store/app";
import { backend } from "../store/backend";
import { mobileBetaEnabled, mobileBetaSource, reloadMobileBeta, setMobileBetaEnabled, unlockMobileBeta } from "../store/mobile-beta";
import { chooseDocsFolder, notesDir, resetDocsFolder, revealDocsFolder } from "../store/docs";
import { focusedPane, focusPaneSurface, isSplitOpen } from "../store/split";
import { createSheetOpen } from "./create-sheet";
import { installedEditors, refreshEditors } from "../store/editors";
import { notificationPermission, toggleDesktopNotifications } from "../store/notifications";
import { appUpdate, beginAppUpdate, checkForAppUpdate, installAppUpdate, isAppUpdateTranslocated, openAppUpdateCard } from "../store/update";
import {
  allPendingCliUpdates,
  anyCliUpgrading,
  availableCliUpdates,
  checkAgentCliUpdates,
  cliUpdateFor,
  cliUpdatesChecking,
  cliUpdatesLastCheckedAt,
  cliUpgradeStateFor,
  ignoredAgentUpdateIds,
  isAgentCliUpdateIgnored,
  isAgentCliUpdateSupported,
  isCliVersionSkipped,
  setAgentCliUpdateIgnored,
  skipAgentCliUpdate,
  upgradeAgentCli,
  upgradeAllAgentClis,
} from "../store/agent-updates";
import { DevicesSettings } from "./Devices";
import {
  agentAutoUpdateCheck,
  agentSendScope,
  agentSessionTools,
  appearance,
  AUTO_ARCHIVE_DAYS,
  type AutoArchiveDays,
  autoArchiveDays,
  autoDownloadUpdates,
  autoRetryChoice,
  desktopNotifications,
  docsFolder,
  externalEditor,
  FONT_SIZES,
  type FontRole,
  installUpdatesOnQuit,
  uiSize,
  readingSize,
  codeSize,
  setFontSize,
  resetFontSizes,
  pipCoat,
  pipListeningCompanion,
  preferredRuntimeMode,
  runInBackground,
  SEND_MODES,
  sendMode,
  setAgentAutoUpdateCheck,
  setAgentSendScope,
  setAgentSessionTools,
  setAutoDownloadUpdates,
  setInstallUpdatesOnQuit,
  setPipListeningCompanion,
  setPreferredRuntimeMode,
  setRunInBackground,
  setSendMode,
  setTranscriptWidth,
  setWorktreeIsolationDefault,
  storedAgentOverrides,
  storedCustomAgents,
  themePreset,
  transcriptWidth,
  worktreeIsolationDefault,
  setExternalEditor,
} from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { Button, Chip, IconButton, KeyChord } from "../ui/Button";
import { Rule, Segmented, SettingGroup, SettingRow, Switch, TextField } from "../ui/Controls";
import { DotMatrixSpinner } from "../ui/DotMatrixSpinner";
import { EmptyMark } from "../ui/EmptyMark";
import { Icon } from "../ui/Icon";
import { InkTag } from "../ui/InkTag";
import { StudioMat } from "../ui/StudioMat";
import { SETTINGS_SECTIONS as SECTIONS } from "../lib/settings-sections";
import { animateNextLayout, appForeground, delayedFade, keepLast, LayerActive, popupHiddenStyle, popupLeavingStyle, popupStyle, Presence, Reveal, ViewDeck } from "../ui/motion";
import { FOCUS_RING, POPUP, PRESS, SETTING_CARD_SURFACE, settingCardSurface, WALLPAPER_FROST } from "../ui/styles";
import { tip } from "../ui/Tip";
import { readingType, codeType, uiHeight, uiIconSize, uiMinHeight, uiType } from "../ui/typography";
import { EditorGlyph } from "./EditorOpen";
import { AgentMemoryTab } from "./AgentMemoryTab";
import { appearanceLabel, presetLabel, ThemePicker } from "./ThemePicker";
import { CroppedWallpaperSurface, openWallpaperAdjust } from "./Wallpaper";
import { wallpaperPresetLabel, WallpaperPresetPreview } from "./WallpaperPresetThumb";

/**
 * The compact settings layout's own nav state: a phone shows the section list
 * or the section — never both squeezed — and every page's header leads back
 * to the list. Wide windows keep the two panes and ignore it.
 */
const settingsNavOpen = signal(true);

type SetupTarget = (() => ViewRef | undefined) | undefined;
type EngineSetup = { id: string; mode: "configure" | "update" | "guide" };
export const setupControls: {
  provider?: (id?: string) => SetupTarget;
  engine?: (id: string, mode: EngineSetup["mode"]) => SetupTarget;
  cli?: () => SetupTarget;
} = {};

/** Whether compact Settings is currently showing its section nav list instead of a page. */
export const isSettingsNavOpen = () => settingsNavOpen();

/** Shows or hides the compact Settings section nav list (used by global shortcuts like `mod+/`). */
export function setSettingsNavOpen(open: boolean) {
  settingsNavOpen.set(open);
}

const hasWallpaperFrost = () => Boolean(wallpaper()) && WALLPAPER_FROST;
const cardSurface = () => (hasWallpaperFrost() ? settingCardSurface(true) : SETTING_CARD_SURFACE);

/** A settings page. `back` names the page it was opened from: a page inside a section leads back to it. */
function Page(props: { title: string; lead?: string; action?: JSX.Element; back?: { label: string; onPress: () => void }; children?: JSX.Element }) {
  const backAction = () => props.back ?? (compactLayout() ? { label: tr("Settings", "设置"), onPress: () => settingsNavOpen.set(true) } : undefined);
  return (
    <Scroll class="flex-1" contentClass="items-center px-10 pb-16 pt-4">
      <View class="w-full max-w-[700px] gap-6">
        <View class="flex-row items-start justify-between gap-4">
          <View class="min-w-0 flex-1 gap-1">
            <If when={backAction()}>
              {(back) => (
                <BaseButton testID="settings-back" onPress={() => back().onPress()} class={`-ml-1.5 mb-1 ${uiHeight(24)} flex-row items-center gap-1 self-start rounded-md corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
                  <Icon name="arrowLeft" size={12} tone="muted-foreground" />
                  <Text class={`${uiType("sm")} text-muted-foreground`}>{back().label}</Text>
                </BaseButton>
              )}
            </If>
            <Text class={`${uiType("2xl")} font-semibold tracking-tight text-foreground`} role="header">
              {props.title}
            </Text>
            {props.lead ? <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>{props.lead}</Text> : null}
          </View>
          {props.action}
        </View>
        <View class="gap-6">
          {props.children}
        </View>
      </View>
    </Scroll>
  );
}

/** A value shown as data: monospaced, selectable, quiet. */
function Value(props: { text: string; fullText?: string; hint?: string }) {
  return (
    <View
      selectable
      class="min-w-0 max-w-72 shrink"
      tooltip={props.hint ? tip(props.hint) : props.fullText && props.fullText !== props.text ? tip(props.fullText) : undefined}
    >
      <Text class={`truncate font-mono ${uiType("xs")} text-muted-foreground`}>{props.text}</Text>
    </View>
  );
}

/** A file or folder path value: middle-shortened so both prefix and filename remain readable. */
function PathValue(props: { path: string }) {
  const full = () => tildePath(props.path, backend().home());
  return <Value text={compactPath(full(), 38)} fullText={full()} />;
}

// ── Providers ───────────────────────────────────────────────────────────────

/**
 * Whether pipi keeps this agent's model providers itself. Only Pi's RPC documents a credential store
 * (`auth.json`) and run knobs a client may set; every other harness brings its own sign-in and models.
 */
const managesProviders = (agent: AgentHarnessStatus) => agent.driver === "pi";

/** How a provider is connected: from the models the agent lists while it runs (`live`), else from what its credential store holds. */
function connection(id: string, live: boolean, modelsCount: number): { connected: boolean; via: string; removable: boolean } {
  const stored = storedProviders()[id];
  if (!live) {
    if (stored === "api_key") return { connected: true, via: tr("API key", "API 密钥"), removable: true };
    if (stored === "oauth") return { connected: true, via: tr("Signed in", "已登录"), removable: true };
    return { connected: false, via: "", removable: false };
  }
  if (stored === "api_key") return { connected: modelsCount > 0, via: modelsCount ? tr("API key", "API 密钥") : tr("API key saved, no models", "已保存密钥，暂无模型"), removable: true };
  if (stored === "oauth") return { connected: modelsCount > 0, via: tr("Signed in", "已登录"), removable: true };
  return { connected: modelsCount > 0, via: modelsCount ? tr("Environment or models.json", "环境变量或 models.json") : "", removable: false };
}

function ProviderRow(props: { provider: ProviderInfo; agentName: string; live: boolean; modelCount: () => number; editing: boolean; onEdit: (editing: boolean) => void }) {
  const key = signal("");
  const saving = signal(false);
  const count = props.modelCount;
  const link = computed(() => connection(props.provider.id, props.live, count()));
  const store = () => `${tildePath(agentDir(), backend().home())}/auth.json`;
  const save = async () => {
    if (!key().trim() || saving()) return;
    saving.set(true);
    const saved = await saveProviderKey(props.provider.id, key());
    saving.set(false);
    if (saved) {
      key.set("");
      props.onEdit(false);
    }
  };
  return (
    <View class="py-2.5">
      <View class="min-h-7 flex-row items-center gap-3">
        <View class={`size-2 shrink-0 rounded-full ${link().connected ? "bg-success" : "bg-input"}`} />
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`truncate ${uiType("base")} text-foreground`}>{props.provider.name}</Text>
          <Text class={`truncate ${uiType("xs")} text-subtle`}>
            {link().connected ? (props.live ? `${link().via} · ${tp(count(), "{count} model", "{count} models", "{count} 个模型")}` : link().via) : link().via || props.provider.env}
          </Text>
        </View>
        <Presence show={!props.editing} class="shrink-0 flex-row items-center gap-1.5">
          <If when={link().removable}>
            <Button label={tr("Remove", "移除")} variant="danger" size="sm" onPress={() => void removeProviderKey(props.provider.id)} />
          </If>
          <If when={props.provider.env}>
            <Button label={link().removable || link().connected ? tr("Replace Key", "更换密钥") : tr("Add Key", "添加密钥")} size="sm" onPress={() => props.onEdit(true)} />
          </If>
        </Presence>
      </View>
      <Reveal open={props.editing}>
        <View class="gap-2 pb-1 pl-5 pt-2.5">
          <View class="flex-row items-center gap-2">
            <TextField
              value={key()}
              onChange={(value) => key.set(value)}
              onSubmit={() => void save()}
              placeholder={tf("Paste your {name} API key", "粘贴你的 {name} API 密钥", {"name": props.provider.name})}
              label={tf("{name} API key", "{name} API 密钥", {"name": props.provider.name})}
              masked
              mono
              autoFocus
              class="min-w-0 flex-1"
            />
            <Button
              testID="provider-key-save"
              label={saving() ? tr("Saving…", "保存中…") : tr("Save", "保存")}
              stableLabels={[tr("Save", "保存"), tr("Saving…", "保存中…")]}
              variant="primary"
              size="lg"
              disabled={!key().trim() || saving()}
              onPress={() => void save()}
            />
            <Button label={tr("Cancel", "取消")} variant="ghost" size="lg" onPress={() => (key.set(""), props.onEdit(false))} />
          </View>
          <View class="flex-row items-center gap-3">
            <Text class={`min-w-0 flex-1 ${uiType("xs")} text-subtle`}>
              {props.live
                ? tf("Stored in {store}. {agentName} restarts to load the new key.", "保存在 {store}，保存后 {agentName} 将重启加载。", {"store": store(), "agentName": props.agentName})
                : tf("Stored in {store}. {agentName} loads it the next time it starts.", "保存在 {store}，{agentName} 下次启动时加载。", {"store": store(), "agentName": props.agentName})}
            </Text>
            <If when={props.provider.keysUrl}>
              {(url) => (
                <BaseButton onPress={() => void openUrl(url())} role="link" class={`${uiHeight(24)} shrink-0 flex-row items-center gap-1 rounded-md corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
                  <Text class={`${uiType("xs")} text-brand-text`}>{tr("Get a key", "获取密钥")}</Text>
                  <Icon name="external" size={12} tone="brand-text" />
                </BaseButton>
              )}
            </If>
          </View>
        </View>
      </Reveal>
    </View>
  );
}

/**
 * An agent's own page inside Agents, for one whose providers pipi manages: its key manager and the
 * session knobs its RPC honors. The keys are a file, there whichever agent runs; the knobs are set on
 * a running session, so they show while this agent is the active one.
 */
function AgentProvidersPage(props: { agent: AgentHarnessStatus }) {
  const name = () => props.agent.name;
  const live = () => activeAgentId() === props.agent.id;
  const editing = signal<string | undefined>(undefined);
  const active = LayerActive();
  const rows = new Map<string, ViewRef>();
  let oauth: ViewRef | undefined;
  setupControls.provider = (id) => {
    if (!active() || (editing() && editing() !== id)) return;
    editing.set(id);
    return () => active() && editing() === id ? (id ? rows.get(id) : oauth) : undefined;
  };
  cleanup(() => { delete setupControls.provider; });
  // Pi does not report whether retry is on: the switch shows the user's last choice, and Pi's default before one.
  const retry = () => autoRetryChoice() ?? true;
  const queueOptions = () => QUEUE_MODE_VALUES.map((value) => ({ value, label: queueModeLabel(value) }));
  // Providers Pi reports models for but the catalog does not name: custom endpoints from models.json, extensions.
  const known = new Set(PROVIDERS.map((provider) => provider.id));
  const modelCountByProvider = computed<Map<string, number>>(() => {
    const counts = new Map<string, number>();
    if (!live()) return counts;
    for (const model of availableModels()) {
      counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
    }
    return counts;
  });
  const others = computed(() => {
    if (!live()) return [];
    const extra: ProviderInfo[] = [];
    for (const id of modelCountByProvider().keys()) {
      if (!known.has(id)) extra.push({ id, name: providerName(id), env: "" });
    }
    return extra;
  });
  // Connected providers come first; the rest keep the catalog's order.
  const ordered = computed(() => {
    const all = [...others(), ...PROVIDERS];
    const counts = modelCountByProvider();
    const isLive = live();
    const stored = storedProviders();
    const linked = (id: string) => connection(id, isLive, counts.get(id) ?? 0).connected || !!stored[id];
    return [...all.filter((provider) => linked(provider.id)), ...all.filter((provider) => !linked(provider.id))];
  });
  return (
    <Page
      title={name()}
      lead={tf("The model providers {name} can call, and how its runs behave.", "{name} 可调用的模型服务商，以及它的运行方式。", {"name": name()})}
      back={{ label: tr("Agents", "智能体"), onPress: () => showSettings("agents") }}
    >
      <SettingGroup title={tr("Providers", "服务商")}>
        <Each of={ordered()} key={(provider) => provider.id}>
          {(provider, index) => (
            <View ref={(node) => { if (node) rows.set(provider().id, node); else rows.delete(provider().id); }}>
              <If when={index() > 0}>
                <Rule />
              </If>
              <ProviderRow
                provider={provider()}
                agentName={name()}
                live={live()}
                modelCount={() => modelCountByProvider().get(provider().id) ?? 0}
                editing={editing() === provider().id}
                onEdit={(on) => editing.set(on ? provider().id : undefined)}
              />
            </View>
          )}
        </Each>
      </SettingGroup>
      <SettingGroup title={tr("Other ways to connect", "其他连接方式")}>
        <View ref={(node) => { oauth = node; }}>
          <SettingRow
            title={tr("Subscriptions and OAuth", "订阅与 OAuth")}
            description={tr("Sign in to Claude or ChatGPT plans in a terminal: run pi, then /login. Restart afterwards.", "在终端运行 pi 并输入 /login 登录订阅账号，完成后在此重启。")}
          >
            <If when={live()}>
              <Button label={tf("Restart {name}", "重启 {name}", {"name": name()})} icon="refresh" onPress={() => void restartPi()} />
            </If>
          </SettingRow>
        </View>
        <Rule />
        <SettingRow
          title={tr("Compatible endpoints", "兼容端点")}
          description={tr("Declare Ollama, LM Studio, or other OpenAI-compatible servers in models.json.", "可在数据目录下的 models.json 中声明 Ollama、LM Studio 等兼容服务端。")}
        >
          <PathValue path={`${agentDir()}/models.json`} />
        </SettingRow>
      </SettingGroup>
      <If when={!live()}>
        <SettingGroup title={tr("While working", "运行期间")}>
          <SettingRow
            title={tr("Run behavior", "运行方式")}
            description={tf("Steering, follow-ups, compaction and retry are set on a running {name} session.", "引导、追问、自动压缩与重试需在 {name} 会话运行时设置。", {"name": name()})}
          >
            <If when={props.agent.available}>
              <Button label={tf("Switch to {name}", "切换到 {name}", {"name": name()})} onPress={() => void switchAgentHarness(props.agent.id)} />
            </If>
          </SettingRow>
        </SettingGroup>
      </If>
      <If when={live()}>
        <SettingGroup title={tr("While working", "运行期间")}>
          <SettingRow title={tr("Steering messages", "引导消息")} description={tr("Delivered after the current tool call.", "当前工具调用结束后立即发送。")}>
            <Segmented label={tr("Steering messages", "引导消息")} value={sessionState()?.steeringMode ?? "one-at-a-time"} options={queueOptions()} onChange={(mode) => void setSteeringMode(mode)} />
          </SettingRow>
          <Rule />
          <SettingRow title={tr("Follow-up messages", "追问消息")} description={tr("Queued until the run finishes.", "排队等待整轮回复结束后发送。")}>
            <Segmented label={tr("Follow-up messages", "追问消息")} value={sessionState()?.followUpMode ?? "one-at-a-time"} options={queueOptions()} onChange={(mode) => void setFollowUpMode(mode)} />
          </SettingRow>
        </SettingGroup>
        <SettingGroup title={tr("Long sessions", "长会话")}>
          <SettingRow title={tr("Compact automatically", "自动压缩")}>
            <Switch label={tr("Compact automatically", "自动压缩")} checked={sessionState()?.autoCompactionEnabled ?? true} onChange={(on) => void setAutoCompaction(on)} />
          </SettingRow>
          <Rule />
          <SettingRow title={tr("Retry automatically", "自动重试")}>
            <Switch label={tr("Retry automatically", "自动重试")} checked={retry()} onChange={(on) => void setAutoRetry(on)} />
          </SettingRow>
        </SettingGroup>
      </If>
    </Page>
  );
}

// ── External Coding Agents & Multi-Agent Orchestration ──────────────────────

const PERMISSION_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];
type AgentFilter = "all" | "ready" | "acp";
const ACP_DISTRIBUTIONS: readonly AcpDistribution[] = ["binary", "npx", "uvx"];

function cliChannelDisplay(channel: string, label: string): string {
  if (channel === "native") return tr("Native installer", "原生安装");
  if (channel === "unknown") return tr("Custom path", "自定义路径");
  return label;
}

function AgentHarnessRow(props: { agent: AgentHarnessStatus; editing: boolean; onEdit: (on: boolean) => void; setup: Signal<EngineSetup | undefined> }) {
  const override = () => storedAgentOverrides()[props.agent.id];
  const enabled = () => props.agent.enabled !== false;
  const hasOverride = () => !!(override()?.binaryPath || override()?.extraArgs?.length);
  const storedKeySaved = () => !!storedProviders()[`agent:${props.agent.id}`];
  const binPath = signal(override()?.binaryPath ?? "");
  const extraFlags = signal((override()?.extraArgs ?? []).join(" "));
  const apiKeyInput = signal("");
  const savingKey = signal(false);
  const manualUpdateOpen = signal(false);
  const copiedUpgrade = signal(false);
  const meta = () => formatAgentMeta(props.agent, backend().home());
  const supportsCliUpdates = () => !props.agent.isCustom && isAgentCliUpdateSupported(props.agent.id);
  const isBuiltinReady = () => Boolean(props.agent.available && enabled() && supportsCliUpdates());
  const ignored = () => supportsCliUpdates() && isAgentCliUpdateIgnored(props.agent.id);
  const cliUpdate = () => (isBuiltinReady() && !ignored() ? cliUpdateFor(props.agent.id) : undefined);
  const hasUpdate = () => Boolean(cliUpdate()?.updateAvailable);
  const skippedUpdate = () => Boolean(hasUpdate() && cliUpdate() && isCliVersionSkipped(props.agent.id, cliUpdate()!.latestVersion));
  const upgradeState = () => cliUpgradeStateFor(props.agent.id);
  const upgrading = () => upgradeState()?.phase === "running";
  const upgradeFailed = () => upgradeState()?.phase === "failed";
  const upgradeSucceeded = () => upgradeState()?.phase === "succeeded";
  const showUpdatePanel = () => Boolean(upgrading() || upgradeFailed() || upgradeSucceeded() || (hasUpdate() && manualUpdateOpen()));
  const configure = () => {
    binPath.set(override()?.binaryPath ?? "");
    extraFlags.set((override()?.extraArgs ?? []).join(" "));
    apiKeyInput.set("");
    props.onEdit(true);
  };

  effect(() => {
    const request = props.setup();
    if (!request || request.id !== props.agent.id) return;
    props.setup.set(undefined);
    if (request.mode === "configure" && !props.editing) configure();
    if (request.mode === "guide" && hasUpdate() && !cliUpdate()?.canAutoUpgrade) manualUpdateOpen.set(true);
  });

  const copyUpgradeCommand = (cmd: string) => {
    if (!cmd) return;
    void copyText(cmd);
    copiedUpgrade.set(true);
    setTimeout(() => copiedUpgrade.set(false), 1600);
  };

  const saveOverride = async () => {
    const extraArgs = extraFlags()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    await updateAgentOverride(props.agent.id, {
      binaryPath: binPath().trim() || undefined,
      extraArgs: extraArgs.length ? extraArgs : undefined,
    });
    props.onEdit(false);
  };

  const clearOverride = async () => {
    binPath.set("");
    extraFlags.set("");
    await resetAgentOverride(props.agent.id);
    props.onEdit(false);
  };

  const submitKey = async () => {
    if (!apiKeyInput().trim() || savingKey()) return;
    savingKey.set(true);
    const ok = await saveAgentApiKey(props.agent.id, apiKeyInput());
    savingKey.set(false);
    if (ok) apiKeyInput.set("");
  };

  return (
    <View class={`py-2.5 ${!enabled() ? "opacity-65" : ""}`}>
      <View class="min-h-8 flex-row items-center gap-3">
        <AgentLogo id={props.agent.id} size={18} tone={props.agent.available ? "foreground" : "muted-foreground"} status={props.agent.available ? "ready" : "off"} />
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="min-w-0 flex-row items-center gap-1.5">
            <Text class={`shrink truncate ${uiType("base")} font-medium text-foreground`}>{props.agent.name}</Text>
            <If when={meta().versionBadge}>
              {(v) => <Text class={`shrink-0 font-mono ${uiType("2xs")} text-subtle`}>{v()}</Text>}
            </If>
            <If when={hasUpdate() ? cliUpdate() : undefined}>
              {(u) => (
                <Text
                  testID={`agent-update-badge-${props.agent.id}`}
                  class={`shrink-0 rounded-sm corner-squircle px-1.5 py-0.5 font-mono ${uiType("2xs")} ${
                    skippedUpdate() ? "bg-muted text-muted-foreground" : "bg-brand-soft text-brand-text"
                  }`}
                >
                  {`→ v${u().latestVersion}`}
                </Text>
              )}
            </If>
          </View>
          <View class="min-w-0 flex-row items-center gap-1.5">
            <Text class={`shrink-0 ${uiType("xs")} ${props.agent.available ? "text-subtle" : "text-muted-foreground"}`}>{meta().statusLabel}</Text>
            <If when={props.agent.hasApiKey || storedKeySaved()}>
              <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>{`· ${tr("Key", "已配密钥")}`}</Text>
            </If>
            <If when={hasOverride()}>
              <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>{`· ${tr("Custom", "已定制")}`}</Text>
            </If>
            <If when={isBuiltinReady() && ignored()}>
              <Text
                testID={`agent-update-ignored-badge-${props.agent.id}`}
                class={`shrink-0 ${uiType("xs")} text-subtle`}
              >
                {`· ${tr("Updates skipped", "已跳过更新")}`}
              </Text>
            </If>
            <If when={meta().displayPath}>
              {(shortPath) => (
                <View
                  class="min-w-0 flex-1 flex-row items-center gap-1.5"
                  tooltip={meta().fullPath && meta().fullPath !== shortPath() ? tip(meta().fullPath!) : undefined}
                >
                  <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>·</Text>
                  <Text class={`shrink truncate font-mono ${uiType("xs")} text-subtle`}>{shortPath()}</Text>
                </View>
              )}
            </If>
          </View>
        </View>
        <Presence show={!props.editing} class="shrink-0 flex-row items-center gap-1.5">
          <If when={upgrading()}>
            <Button
              testID={`agent-update-btn-${props.agent.id}`}
              label={tr("Updating…", "更新中…")}
              size="sm"
              variant="secondary"
              disabled
              onPress={() => {}}
            />
          </If>
          <If when={!upgrading() && hasUpdate() && cliUpdate()?.canAutoUpgrade}>
            <Button
              testID={`agent-update-btn-${props.agent.id}`}
              label={tr("Update", "更新")}
              size="sm"
              variant="primary"
              icon="download"
              onPress={() => void upgradeAgentCli(props.agent.id)}
            />
          </If>
          <If when={!upgrading() && hasUpdate() && !cliUpdate()?.canAutoUpgrade}>
            <Button
              testID={`agent-update-manual-${props.agent.id}`}
              label={manualUpdateOpen() ? tr("Hide", "隐藏") : tr("How to update", "更新指引")}
              stableLabels={[tr("How to update", "更新指引"), tr("Hide", "隐藏")]}
              size="sm"
              variant="secondary"
              onPress={() => manualUpdateOpen.set(!manualUpdateOpen())}
            />
          </If>
          <If when={!upgrading() && hasUpdate() && !ignored()}>
            <Button
              testID={`agent-update-skip-engine-${props.agent.id}`}
              label={tr("Skip", "跳过")}
              tooltip={tf("Skip updates for {name}", "跳过 {name} 的更新检查", { name: props.agent.name })}
              size="sm"
              variant="ghost"
              onPress={() => setAgentCliUpdateIgnored(props.agent.id, true)}
            />
          </If>
          <If when={!upgrading() && isBuiltinReady() && ignored()}>
            <Button
              testID={`agent-update-resume-${props.agent.id}`}
              label={tr("Resume updates", "恢复检查")}
              tooltip={tf("Resume update checks for {name}", "恢复检查 {name} 的更新", { name: props.agent.name })}
              size="sm"
              variant="ghost"
              onPress={() => setAgentCliUpdateIgnored(props.agent.id, false)}
            />
          </If>
          <If when={managesProviders(props.agent)}>
            <Button label={tr("Providers", "服务商")} size="sm" icon="plug" onPress={() => showAgentSettings(props.agent.id)} />
          </If>
          <IconButton
            testID={`agent-configure-${props.agent.id}`}
            icon="sliders"
            label={tf("Configure {name}", "配置 {name}", {"name": props.agent.name})}
            onPress={configure}
          />
          <If when={props.agent.id !== "pi" && !props.agent.isCustom}>
            <Switch
              label={tf("Show {name} in picker", "在选择器中启用 {name}", {"name": props.agent.name})}
              checked={enabled()}
              onChange={(on) => void updateAgentOverride(props.agent.id, { enabled: on })}
            />
          </If>
          <If when={props.agent.isCustom}>
            <Button label={tr("Remove", "移除")} variant="danger" size="sm" onPress={() => void deleteCustomAgent(props.agent.id)} />
          </If>
        </Presence>
      </View>
      <Reveal open={showUpdatePanel()}>
        <View testID={`agent-update-panel-${props.agent.id}`} class="pb-1 pl-6 pt-2">
          <View class="gap-2 rounded-lg corner-squircle border border-border bg-sunken px-3 py-2.5">
            <View class="flex-row items-center justify-between gap-2">
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <If when={upgrading()}>
                  <DotMatrixSpinner size={12} />
                </If>
                <If when={upgradeSucceeded()}>
                  <Icon name="check" size={13} tone="success" />
                </If>
                <If when={upgradeFailed()}>
                  <Icon name="alert" size={13} tone="warning" />
                </If>
                <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} font-medium text-foreground`}>
                  {upgrading()
                    ? tf("Updating {name} via {channel}…", "正在通过 {channel} 更新 {name}…", {
                        name: props.agent.name,
                        channel: cliChannelDisplay(
                          upgradeState()?.channel ?? cliUpdate()?.channel ?? "unknown",
                          upgradeState()?.channelLabel ?? cliUpdate()?.channelLabel ?? "Custom",
                        ),
                      })
                    : upgradeSucceeded()
                      ? tf("Updated to v{version}", "已更新至 v{version}", {
                          version: upgradeState()?.newVersion ?? cliUpdate()?.latestVersion ?? "",
                        })
                      : upgradeFailed()
                        ? tr("Automatic update did not finish", "自动更新未完成，可改为手动执行下方命令")
                        : tf("v{current} → v{latest} · {channel}", "v{current} → v{latest} · {channel}", {
                            current: cliUpdate()?.currentVersion ?? "",
                            latest: cliUpdate()?.latestVersion ?? "",
                            channel: cliChannelDisplay(cliUpdate()?.channel ?? "unknown", cliUpdate()?.channelLabel ?? "Custom"),
                          })}
                </Text>
              </View>
              <If when={!upgrading() && hasUpdate() && !skippedUpdate() && cliUpdate()}>
                <Button
                  testID={`agent-update-skip-${props.agent.id}`}
                  label={tr("Skip version", "跳过此版本")}
                  variant="ghost"
                  size="sm"
                  onPress={() => skipAgentCliUpdate(props.agent.id)}
                />
              </If>
              <If when={upgradeFailed() && cliUpdate()?.canAutoUpgrade}>
                <Button
                  testID={`agent-update-retry-${props.agent.id}`}
                  label={tr("Retry", "重试")}
                  variant="secondary"
                  size="sm"
                  onPress={() => void upgradeAgentCli(props.agent.id)}
                />
              </If>
            </View>

            <If when={upgradeFailed() ? upgradeState()?.error : undefined}>
              {(err) => <Text class={`${uiType("xs")} leading-normal text-muted-foreground`}>{err()}</Text>}
            </If>

            <If when={upgrading() && (upgradeState()?.logs.length ?? 0) > 0}>
              <View class="gap-0.5 rounded-md corner-squircle bg-background/70 px-2.5 py-1.5">
                <Each of={(upgradeState()?.logs ?? []).slice(-4)} key={(line, i) => `${i}-${line}`}>
                  {(line) => <Text class={`truncate font-mono ${uiType("2xs")} text-muted-foreground`}>{line()}</Text>}
                </Each>
              </View>
            </If>

            <If when={!upgrading() && !upgradeSucceeded() ? (upgradeState()?.fallbackCommand || cliUpdate()?.upgradeCommand) : undefined}>
              {(cmd) => (
                <View class="flex-row items-center gap-2">
                  <Text class={`min-w-0 flex-1 truncate rounded-md corner-squircle bg-background/70 px-2 py-1 font-mono ${uiType("xs")} text-foreground`}>
                    {cmd()}
                  </Text>
                  <Button
                    testID={`agent-update-copy-cmd-${props.agent.id}`}
                    label={copiedUpgrade() ? tr("Copied", "已复制") : tr("Copy", "拷贝")}
                    stableLabels={[tr("Copy", "拷贝"), tr("Copied", "已复制")]}
                    size="sm"
                    icon={copiedUpgrade() ? "check" : "copy"}
                    onPress={() => copyUpgradeCommand(cmd())}
                  />
                  <If when={upgradeState()?.releaseUrl || cliUpdate()?.releaseUrl}>
                    {(url) => (
                      <BaseButton
                        role="link"
                        onPress={() => void openUrl(url())}
                        class={`${uiHeight(24)} shrink-0 flex-row items-center gap-1 rounded-md corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                      >
                        <Text class={`${uiType("xs")} text-brand-text`}>{tr("Releases", "发布页")}</Text>
                        <Icon name="external" size={11} tone="brand-text" />
                      </BaseButton>
                    )}
                  </If>
                </View>
              )}
            </If>
          </View>
        </View>
      </Reveal>
      <Reveal open={props.editing}>
        <View class="gap-2.5 pb-1 pl-6 pt-3">
          <If when={!props.agent.available ? props.agent.installCommand : undefined}>
            {(cmd) => (
              <View class="flex-row items-center gap-2 rounded-lg corner-squircle border border-border bg-sunken px-3 py-2">
                <Icon name="terminal" size={14} tone="subtle" />
                <Text class={`min-w-0 flex-1 truncate font-mono ${uiType("xs")} text-foreground`}>{cmd()}</Text>
                <Button label={tr("Copy Install", "复制安装命令")} size="sm" icon="copy" onPress={() => void copyText(cmd())} />
              </View>
            )}
          </If>
          <If when={props.agent.envVar}>
            {(envName) => (
              <View class="gap-1.5">
                <View class="flex-row items-center gap-2">
                  <TextField
                    value={apiKeyInput()}
                    onChange={(v) => apiKeyInput.set(v)}
                    onSubmit={() => void submitKey()}
                    placeholder={
                      storedKeySaved()
                        ? tf("Replace saved {envName} key", "替换已保存的 {envName} 密钥", {"envName": envName()})
                        : tf("Paste {envName} to save it in pipi", "粘贴 {envName}，保存到 pipi", {"envName": envName()})
                    }
                    label={`${props.agent.name} API key (${envName()})`}
                    masked
                    mono
                    class="min-w-0 flex-1"
                  />
                  <Button
                    testID="agent-api-key-save"
                    label={savingKey() ? tr("Saving…", "保存中…") : tr("Save Key", "保存密钥")}
                    stableLabels={[tr("Save Key", "保存密钥"), tr("Saving…", "保存中…")]}
                    size="lg"
                    variant={apiKeyInput().trim() ? "primary" : "secondary"}
                    disabled={!apiKeyInput().trim() || savingKey()}
                    onPress={() => void submitKey()}
                  />
                  <If when={storedKeySaved()}>
                    <Button label={tr("Clear Key", "清除密钥")} size="lg" variant="danger" onPress={() => void removeAgentApiKey(props.agent.id)} />
                  </If>
                </View>
              </View>
            )}
          </If>
          <If when={supportsCliUpdates()}>
            <View class="flex-row items-center justify-between gap-3 py-0.5">
              <Text class={`${uiType("sm")} text-foreground`}>{tr("Check for updates", "检查此引擎更新")}</Text>
              <Switch
                testID={`agent-update-check-switch-${props.agent.id}`}
                label={tf("Check for updates for {name}", "检查 {name} 的更新", { name: props.agent.name })}
                checked={!ignored()}
                onChange={(on) => setAgentCliUpdateIgnored(props.agent.id, !on)}
              />
            </View>
          </If>
          <If when={!props.agent.isCustom}>
            <TextField
              value={binPath()}
              onChange={(v) => binPath.set(v)}
              placeholder={tr("Custom binary path (empty for auto-detect)", "自定义可执行路径（留空则自动探测）")}
              label={tf("{name} binary path", "{name} 可执行路径", {"name": props.agent.name})}
              mono
            />
          </If>
          <View class="flex-row items-center gap-2">
            <TextField
              value={extraFlags()}
              onChange={(v) => extraFlags.set(v)}
              onSubmit={() => void saveOverride()}
              placeholder={tr("Extra launch flags (optional)", "附加启动参数（可选）")}
              label={tr("Extra CLI launch flags", "附加启动参数")}
              mono
              class="min-w-0 flex-1"
            />
            <If when={props.agent.docsUrl}>
              {(url) => (
                <BaseButton onPress={() => void openUrl(url())} role="link" class={`${uiHeight(32)} shrink-0 flex-row items-center gap-1 rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
                  <Text class={`${uiType("xs")} text-brand-text`}>{tr("Docs", "文档")}</Text>
                  <Icon name="external" size={12} tone="brand-text" />
                </BaseButton>
              )}
            </If>
            <If when={hasOverride()}>
              <Button label={tr("Reset", "恢复默认")} variant="ghost" size="lg" onPress={() => void clearOverride()} />
            </If>
            <Button label={tr("Cancel", "取消")} variant="ghost" size="lg" onPress={() => props.onEdit(false)} />
            <Button label={tr("Save", "保存")} variant="primary" size="lg" onPress={() => void saveOverride()} />
          </View>
        </View>
      </Reveal>
    </View>
  );
}

const GENERIC_AGENT_KEYS = new Set(["", "npx", "uvx", "node", "python", "python3", "bun", "deno", "cli", "code", "agent", "acp", "mcp", "ai"]);

/** Comparable keys for an agent name, id, binary, scoped npm/uvx package, or path. */
function agentKey(value: string | undefined): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/@[^/@]*$/, "")
    .replace(/(?:==|>=|<=|~=|!=|=|<|>|~).*$/, "")
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(?:exe|cmd|bat|ps1|sh)$/, "")
    .replace(/[^a-z0-9]+/g, "")
    .replace(/acp/g, "")
    .replace(/cli$/, "");
}

function agentKeys(value: string | undefined): string[] {
  const out: string[] = [];
  const primary = agentKey(value);
  if (!GENERIC_AGENT_KEYS.has(primary)) out.push(primary);
  // Scoped packages like `@kilocode/cli` have a generic tail; fall back to the scope name.
  const trimmed = (value ?? "").trim().toLowerCase();
  if (trimmed.startsWith("@") && trimmed.includes("/")) {
    const scope = agentKey(trimmed.slice(1, trimmed.indexOf("/")));
    if (!GENERIC_AGENT_KEYS.has(scope) && !out.includes(scope)) out.push(scope);
  }
  return out;
}

/** The package spec without its version: a registry bump is still the same agent. */
function packageKey(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/@[^/@]*$/, "").replace(/(?:==|>=|<=|~=|!=|=|<|>|~).*$/, "");
}

/** Whether pipi already ships this registry agent as a built-in harness (never offer it twice). */
function registryEntryBuiltin(entry: AcpRegistryEntry): boolean {
  const keys = new Set<string>([
    ...agentKeys(entry.id),
    ...agentKeys(entry.name),
    ...agentKeys(entry.command),
    ...agentKeys(entry.packageName),
  ]);
  if (keys.size === 0) return false;
  if (
    BUILTIN_AGENTS.some((spec) =>
      [spec.id, spec.name, spec.binary, ...(spec.fallbackBinaries ?? [])].some((value) =>
        agentKeys(value).some((key) => keys.has(key)),
      ),
    )
  ) {
    return true;
  }
  return availableAgents().some(
    (agent) =>
      !agent.isCustom &&
      [agent.id, agent.name, agent.binaryPath].some((value) => agentKeys(value).some((key) => keys.has(key))),
  );
}

/** Whether this machine already has the registry entry as a custom ACP agent. */
function registryEntryAdded(entry: AcpRegistryEntry): boolean {
  const entryPackage = packageKey(entry.packageName);
  return storedCustomAgents().some((agent) => {
    if (agent.id === `acp-reg-${entry.id}` || agent.id === entry.id) return true;
    if (entryPackage && packageKey(agent.packageName) === entryPackage) return true;
    if (
      entry.distributionKind === "binary" &&
      agentKey(agent.command) === agentKey(entry.command) &&
      JSON.stringify(agent.args ?? []) === JSON.stringify(entry.args)
    ) {
      return true;
    }
    return false;
  });
}

/**
 * The official ACP Registry browser inside Settings → Agents. Collapsed until
 * asked for, and lazy: nothing is fetched on app startup or by opening
 * Settings. Entries pipi already ships are marked built-in; npx/uvx entries add
 * in one click and binary-only entries pre-fill the custom form for a CLI the
 * person installed themselves. The daemon does the network read.
 */
function AcpRegistryPanel(props: { open: boolean; onConfigure: (entry: AcpRegistryEntry) => void }) {
  const result = signal<AcpRegistryResult | undefined>(undefined);
  const loading = signal(false);
  const query = signal("");
  const addingId = signal<string | undefined>(undefined);

  const load = async (refresh: boolean) => {
    if (loading()) return;
    loading.set(true);
    try {
      result.set(await fetchAcpRegistry({ refresh }));
    } finally {
      loading.set(false);
    }
  };

  // Lazy, first-open only: the effect starts asleep because the panel is shut.
  effect(() => {
    if (props.open && result() === undefined && !loading()) void load(false);
  });

  const entries = () => {
    const current = result();
    if (!current?.ok) return [];
    const q = query().trim().toLowerCase();
    if (!q) return current.agents;
    return current.agents.filter((entry) =>
      [entry.name, entry.id, entry.description, entry.version, entry.packageName, entry.command, entry.distributionKind].some((value) =>
        value.toLowerCase().includes(q),
      ),
    );
  };
  const total = () => {
    const current = result();
    return current?.ok ? current.agents.length : 0;
  };
  const errorText = () => {
    const current = result();
    return current && !current.ok ? current.error : "";
  };
  const stale = () => {
    const current = result();
    return Boolean(current?.ok && current.stale);
  };

  const add = async (entry: AcpRegistryEntry) => {
    if (addingId()) return;
    addingId.set(entry.id);
    try {
      await saveCustomAgent({
        id: `acp-reg-${entry.id}`,
        name: entry.name,
        driver: "acp",
        distribution: entry.distributionKind,
        command: entry.distributionKind === "binary" ? entry.command : entry.distributionKind,
        packageName: entry.distributionKind === "binary" ? undefined : entry.packageName,
        args: entry.args,
      });
    } finally {
      addingId.set(undefined);
    }
  };

  return (
    <Reveal open={props.open}>
      <View testID="acp-registry-panel">
        <Rule />
        <View class="gap-2.5 py-2.5">
          <View class="flex-row items-center gap-2">
            <TextField
              value={query()}
              onChange={(value) => query.set(value)}
              placeholder={tr("Search the registry (Cline, Mistral, Auggie…)", "搜索注册表（如 Cline、Mistral、Auggie…）")}
              label={tr("Search the ACP registry", "搜索 ACP 注册表")}
              class="min-w-0 flex-1"
            />
            <IconButton
              icon="refresh"
              label={tr("Refresh the ACP registry", "刷新 ACP 注册表")}
              disabled={loading()}
              onPress={() => void load(true)}
              testID="acp-registry-refresh"
            />
          </View>
          <View class="flex-row items-center gap-1.5">
            <Text class={`min-w-0 shrink truncate ${uiType("xs")} text-subtle`}>
              {total() > 0
                ? tf("{count} compatible agents", "{count} 个兼容智能体", { count: total() })
                : tr("Official Agent Client Protocol registry", "官方 Agent Client Protocol 注册表")}
            </Text>
            <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>·</Text>
            <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>agentclientprotocol.com</Text>
            <If when={stale()}>
              <Text class={`shrink truncate ${uiType("xs")} text-subtle`}>{tr("· cached copy", "· 已显示缓存")}</Text>
            </If>
          </View>

          <If when={loading() && result() === undefined}>
            <View class="items-center py-5">
              <Text class={`${uiType("sm")} text-subtle`}>{tr("Loading the ACP registry…", "正在加载 ACP 注册表…")}</Text>
            </View>
          </If>

          <If when={errorText()}>
            {(message) => (
              <View class="gap-2 rounded-lg corner-squircle border border-border bg-sunken px-3 py-2.5">
                <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>{message()}</Text>
                <View class="flex-row justify-end">
                  <Button label={tr("Retry", "重试")} size="sm" onPress={() => void load(true)} testID="acp-registry-retry" />
                </View>
              </View>
            )}
          </If>

          <Each of={entries()} key={(entry) => entry.id}>
            {(entry, index) => (
              <View>
                <If when={index() > 0}>
                  <Rule />
                </If>
                <View testID={`acp-registry-row-${entry().id}`} class="min-h-9 flex-row items-center gap-2.5 py-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="min-w-0 flex-row items-center gap-1.5">
                      <Text class={`shrink truncate ${uiType("base")} font-medium text-foreground`}>{entry().name}</Text>
                      <If when={entry().version}>
                        {(version) => <Text class={`shrink-0 font-mono ${uiType("2xs")} text-subtle`}>{`v${version()}`}</Text>}
                      </If>
                      <Text class={`shrink-0 rounded-sm corner-squircle bg-muted px-1.5 py-0.5 ${uiType("2xs")} text-muted-foreground`}>
                        {entry().distributionKind}
                      </Text>
                      <If when={entry().distributionKind === "binary" && !entry().platformSupported}>
                        <Text class={`shrink-0 ${uiType("2xs")} text-subtle`}>{tr("no build for this platform", "此平台暂无构建")}</Text>
                      </If>
                    </View>
                    <If when={entry().description}>
                      {(description) => <Text class={`truncate ${uiType("xs")} text-subtle`}>{description()}</Text>}
                    </If>
                  </View>
                  <If when={entry().repository?.startsWith("https://") ? entry().repository : undefined}>
                    {(url) => (
                      <IconButton
                        icon="external"
                        size="sm"
                        label={tf("Open {name} repository", "打开 {name} 仓库", { name: entry().name })}
                        onPress={() => void openUrl(url()!)}
                      />
                    )}
                  </If>
                  <If when={registryEntryBuiltin(entry())}>
                    <Text testID={`acp-registry-builtin-${entry().id}`} class={`shrink-0 rounded-md corner-squircle bg-muted px-2 py-1 ${uiType("2xs")} text-subtle`}>
                      {tr("Built-in", "已内置")}
                    </Text>
                  </If>
                  <If when={!registryEntryBuiltin(entry()) && registryEntryAdded(entry())}>
                    <Text testID={`acp-registry-added-${entry().id}`} class={`shrink-0 rounded-md corner-squircle bg-muted px-2 py-1 ${uiType("2xs")} text-subtle`}>
                      {tr("Added", "已添加")}
                    </Text>
                  </If>
                  <If when={!registryEntryBuiltin(entry()) && !registryEntryAdded(entry()) && entry().distributionKind !== "binary"}>
                    <Button
                      label={tr("Add", "添加")}
                      size="sm"
                      icon="plus"
                      disabled={addingId() === entry().id}
                      onPress={() => void add(entry())}
                      testID={`acp-registry-add-${entry().id}`}
                    />
                  </If>
                  <If when={!registryEntryBuiltin(entry()) && !registryEntryAdded(entry()) && entry().distributionKind === "binary"}>
                    <Button
                      label={tr("Configure", "配置")}
                      size="sm"
                      onPress={() => props.onConfigure(entry())}
                      testID={`acp-registry-configure-${entry().id}`}
                    />
                  </If>
                </View>
              </View>
            )}
          </Each>

          <If when={!loading() && result()?.ok === true && entries().length === 0}>
            <View class="items-center py-5">
              <Text class={`${uiType("sm")} text-subtle`}>{tr("No registry agents match your search.", "没有匹配的注册表智能体。")}</Text>
            </View>
          </If>
        </View>
      </View>
    </Reveal>
  );
}

/** The agents list. `focus` is an agent opened from outside (the Connect screen, the palette): it arrives with its configuration unfolded. */
function AgentsPage(props: { focus?: string }) {
  const editing = signal<string | undefined>(untracked(() => props.focus));
  effect(() => {
    const id = props.focus;
    if (id) editing.set(id);
  });
  const filter = signal<AgentFilter>("all");
  const query = signal("");
  const showingAllEngines = signal(false);
  const addingCustom = signal(false);
  const browsingRegistry = signal(false);
  const customId = signal<string | undefined>(undefined);
  const customDist = signal<AcpDistribution>("binary");
  const customName = signal("");
  const customCommand = signal("");
  const customArgs = signal("");
  const customEnvVar = signal("");
  const customModel = signal("");
  const refreshing = signal(false);

  const filteredAgents = computed(() => {
    const q = query().trim().toLowerCase();
    const f = filter();
    // Sort ready & active harnesses first, preserving catalog order within each group.
    const all = availableAgents();
    const sorted = [
      ...all.filter((a) => a.id === "pi" || a.available || a.isCustom),
      ...all.filter((a) => a.id !== "pi" && !a.available && !a.isCustom),
    ];
    const matched = sorted.filter((a) => {
      if (f === "ready" && !a.available) return false;
      if (f === "acp" && a.protocol !== "acp" && a.driver !== "acp") return false;
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        (a.envVar ?? "").toLowerCase().includes(q)
      );
    });
    if (q || f !== "all" || showingAllEngines()) return matched;
    return matched.filter((a) => a.id === "pi" || a.available || a.isCustom);
  });
  const hiddenEngineCount = computed(() => {
    if (query().trim() || filter() !== "all" || showingAllEngines()) return 0;
    return availableAgents().filter((a) => a.id !== "pi" && !a.available && !a.isCustom).length;
  });

  const active = LayerActive();
  const rows = new Map<string, ViewRef>();
  const setup = signal<EngineSetup>();
  setupControls.engine = (id, mode) => {
    const edit = mode === "configure" ? id : undefined;
    if (!active() || refreshing() || addingCustom() || browsingRegistry() || (editing() && editing() !== edit)) return;
    batch(() => {
      if (!rows.has(id)) {
        filter.set("all");
        query.set(id);
      }
      if (mode !== "update") setup.set({ id, mode });
    });
    return () => active() && editing() === edit && !setup() ? rows.get(id) : undefined;
  };
  cleanup(() => { delete setupControls.engine; });

  const readyCount = computed(() => availableAgents().filter((a) => a.available).length);
  const autoUpgradableCount = computed(() => allPendingCliUpdates().filter((u) => u.canAutoUpgrade).length);
  const ignoredReadyBuiltinCount = computed(() => {
    const ignoredSet = new Set(ignoredAgentUpdateIds());
    if (ignoredSet.size === 0) return 0;
    return availableAgents().filter(
      (a) => a.available && a.enabled !== false && !a.isCustom && isAgentCliUpdateSupported(a.id) && ignoredSet.has(a.id),
    ).length;
  });
  const cliUpdatesStatusText = computed(() => {
    const checked = cliUpdatesLastCheckedAt();
    const pending = allPendingCliUpdates().length;
    const skippedCount = ignoredReadyBuiltinCount();
    const skippedSuffix =
      skippedCount > 0
        ? ` · ${tp(skippedCount, "{count} engine skipped", "{count} engines skipped", "已跳过 {count} 个引擎")}`
        : "";
    if (cliUpdatesChecking()) return tr("Checking installed and enabled engines for updates…", "正在检查已安装且启用的引擎更新…");
    if (pending > 0) {
      const base =
        pending === 1
          ? tr("1 installed engine has a newer version", "1 个已安装的引擎有新版本可用")
          : tf("{count} installed engines have newer versions", "{count} 个已安装的引擎有新版本可用", { count: pending });
      const checkedPart = checked
        ? ` · ${tf("Checked {time}", "上次检查：{time}", { time: relativeTime(checked, Date.now(), activeLanguage()) })}`
        : "";
      return `${base}${checkedPart}${skippedSuffix}`;
    }
    if (checked) {
      return `${tf("Checks installed and enabled engines in the background · Checked {time}", "后台静默检查已安装且启用的引擎 · 上次检查：{time}", {
        time: relativeTime(checked, Date.now(), activeLanguage()),
      })}${skippedSuffix}`;
    }
    return `${tr(
      "Quietly checks installed and enabled engines in the background. Uninstalled or disabled engines are never queried.",
      "在后台静默检查已安装且启用的引擎更新；未安装或已禁用的引擎不会联网检查。",
    )}${skippedSuffix}`;
  });

  const probe = async () => {
    refreshing.set(true);
    await refreshAgents({ force: true });
    refreshing.set(false);
  };

  const createCustom = async () => {
    const name = customName().trim();
    const rawTarget = customCommand().trim();
    if (!name || !rawTarget) return;
    const dist = customDist();
    const args = customArgs()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    await saveCustomAgent({
      id: customId() ?? `acp-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now().toString(36).slice(-4)}`,
      name,
      driver: "acp",
      distribution: dist,
      command: dist === "npx" ? "npx" : dist === "uvx" ? "uvx" : rawTarget,
      packageName: dist === "binary" ? undefined : rawTarget,
      args,
      envVar: customEnvVar().trim() || undefined,
      defaultModel: customModel().trim() || undefined,
    });
    customId.set(undefined);
    customName.set("");
    customCommand.set("");
    customArgs.set("");
    customEnvVar.set("");
    customModel.set("");
    customDist.set("binary");
    addingCustom.set(false);
  };

  const openCustomForm = () => {
    customId.set(undefined);
    customName.set("");
    customCommand.set("");
    customArgs.set("");
    customEnvVar.set("");
    customModel.set("");
    customDist.set("binary");
    addingCustom.set(true);
  };

  /** A binary-only registry row fills the custom form; the person confirms the CLI they installed. */
  const configureRegistryAgent = (entry: AcpRegistryEntry) => {
    customId.set(`acp-reg-${entry.id}`);
    customDist.set(entry.distributionKind);
    customName.set(entry.name);
    customCommand.set(entry.distributionKind === "binary" ? entry.command : entry.packageName);
    customArgs.set(entry.args.join(" "));
    customEnvVar.set("");
    customModel.set("");
    addingCustom.set(true);
    browsingRegistry.set(false);
  };

  return (
    <Page
      title={tr("Agents", "智能体")}
      lead={tr("Configure the coding engines and custom ACP agents available on this computer.", "配置这台电脑上的编码引擎与自定义 ACP 智能体。")}
    >
      <SettingGroup
        title={tr("Coding Agent Harnesses", "编码智能体引擎")}
        headerAccessory={
          <View class="flex-row items-center gap-1.5">
            <If when={autoUpgradableCount() >= 2}>
              <Button
                testID="agents-update-all"
                label={anyCliUpgrading() ? tr("Updating…", "更新中…") : tf("Update all ({count})", "全部更新 ({count})", { count: autoUpgradableCount() })}
                variant="primary"
                size="sm"
                icon={anyCliUpgrading() ? undefined : "download"}
                disabled={anyCliUpgrading()}
                onPress={() => void upgradeAllAgentClis()}
              />
            </If>
            <Button
              testID="agents-check-updates"
              label={cliUpdatesChecking() ? tr("Checking…", "检测中…") : tr("Check updates", "检查更新")}
              stableLabels={[tr("Check updates", "检查更新"), tr("Checking…", "检测中…")]}
              variant="ghost"
              size="sm"
              icon="refresh"
              disabled={cliUpdatesChecking()}
              onPress={() => void checkAgentCliUpdates({ manual: true })}
            />
          </View>
        }
      >
        <View class="flex-row items-center gap-2 py-2.5">
          <TextField
            value={query()}
            onChange={(v) => query.set(v)}
            placeholder={tr("Filter engines (Devin, Gemini, Grok…)", "搜索引擎（如 Devin、Gemini、Grok…）")}
            label={tr("Search coding agents", "搜索编码智能体")}
            class="min-w-0 flex-1"
          />
          <Segmented
            label={tr("Filter agents", "筛选智能体")}
            value={filter()}
            options={[
              { value: "all" as const, label: tf("All ({availableAgents})", "全部 ({availableAgents})", {"availableAgents": availableAgents().length}) },
              { value: "ready" as const, label: tf("Ready ({readyCount})", "已就绪 ({readyCount})", {"readyCount": readyCount()}) },
              { value: "acp" as const, label: "ACP" },
            ]}
            onChange={(v) => filter.set(v)}
          />
          <IconButton icon="refresh" label={tr("Re-scan for coding agents", "重新扫描已安装的智能体")} disabled={refreshing()} onPress={() => void probe()} />
        </View>
        <Rule />
        <Each of={filteredAgents()} key={(a) => a.id}>
          {(agent, index) => (
            <View ref={(node) => { if (node) rows.set(agent().id, node); else rows.delete(agent().id); }}>
              <If when={index() > 0}>
                <Rule />
              </If>
              <AgentHarnessRow agent={agent()} editing={editing() === agent().id} onEdit={(on) => editing.set(on ? agent().id : undefined)} setup={setup} />
            </View>
          )}
        </Each>
        <If when={hiddenEngineCount() > 0}>
          <Rule />
          <BaseButton
            testID="agents-show-supported"
            onPress={() => showingAllEngines.set(true)}
            class={`${uiMinHeight(38)} flex-row items-center justify-between gap-3 py-2 ${PRESS} ${FOCUS_RING}`}
          >
            <Text class={`${uiType("sm")} text-muted-foreground`}>
              {tf("View {count} other supported engines", "查看其他 {count} 个支持引擎", { count: hiddenEngineCount() })}
            </Text>
            <Icon name="chevronRight" size={12} tone="subtle" />
          </BaseButton>
        </If>
        <If when={filteredAgents().length === 0}>
          <View class="items-center py-6">
            <Text class={`${uiType("sm")} text-subtle`}>{tr("No matching agent harnesses.", "没有匹配的智能体引擎。")}</Text>
          </View>
        </If>
      </SettingGroup>

      <SettingGroup title={tr("CLI Updates", "CLI 更新")}>
        <SettingRow
          title={tr("Check for CLI updates automatically", "自动检查引擎 CLI 更新")}
          description={cliUpdatesStatusText()}
        >
          <View class="shrink-0 flex-row items-center gap-2.5">
            <Button
              testID="agents-check-updates-now"
              label={cliUpdatesChecking() ? tr("Checking…", "检测中…") : tr("Check now", "立即检查")}
              stableLabels={[tr("Check now", "立即检查"), tr("Checking…", "检测中…")]}
              size="sm"
              variant="secondary"
              disabled={cliUpdatesChecking()}
              onPress={() => void checkAgentCliUpdates({ manual: true })}
            />
            <Switch
              testID="agents-auto-update-switch"
              label={tr("Check for CLI updates automatically", "自动检查引擎 CLI 更新")}
              checked={agentAutoUpdateCheck()}
              onChange={(on) => setAgentAutoUpdateCheck(on)}
            />
          </View>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={tr("Custom ACP Agents", "自定义 ACP 智能体")}>
        <SettingRow
          title={tr("Custom stdio / npx / uvx agent", "接入任意 ACP 智能体")}
          description={tr(
            "Connect any binary, npx package, or uvx tool speaking Agent Client Protocol (ACP) over stdio.",
            "通过可执行文件、npx 包或 uvx 工具接入任意支持 Agent Client Protocol (ACP) 的外部智能体。",
          )}
        >
          <View class="shrink-0 flex-row items-center gap-2">
            <Button
              label={tr("Browse ACP Registry", "浏览官方 ACP 注册表")}
              icon="globe"
              onPress={() => browsingRegistry.set(!browsingRegistry())}
              testID="acp-registry-toggle"
            />
            <Presence show={!addingCustom()}>
              <Button label={tr("Add ACP Agent", "添加智能体")} icon="plus" onPress={openCustomForm} />
            </Presence>
          </View>
        </SettingRow>
        <Reveal open={addingCustom()}>
          <View>
            <Rule />
            <View class="gap-2.5 py-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class={`${uiType("xs")} font-medium text-subtle`}>{tr("Launch distribution", "运行方式")}</Text>
                <Segmented
                  label={tr("ACP distribution", "ACP 运行方式")}
                  value={customDist()}
                  options={ACP_DISTRIBUTIONS.map((d) => ({
                    value: d,
                    label: d === "binary" ? tr("Binary", "可执行文件") : d,
                  }))}
                  onChange={(d) => customDist.set(d)}
                />
              </View>
              <View class="flex-row gap-2">
                <TextField value={customName()} onChange={(v) => customName.set(v)} placeholder={tr("Display name (e.g. OpenHands)", "显示名称（如 OpenHands）")} label={tr("Agent name", "智能体名称")} autoFocus class="min-w-0 flex-1" />
                <TextField value={customModel()} onChange={(v) => customModel.set(v)} placeholder={tr("Default model (optional)", "默认模型（可选）")} label={tr("Default model", "默认模型")} mono class="min-w-0 flex-1" />
              </View>
              <View class="flex-row gap-2">
                <TextField
                  value={customCommand()}
                  onChange={(v) => customCommand.set(v)}
                  placeholder={
                    customDist() === "npx"
                      ? tr("NPM package (e.g. @zed-industries/claude-agent-acp)", "NPM 包名（如 @zed-industries/claude-agent-acp）")
                      : customDist() === "uvx"
                        ? tr("Python tool package (e.g. openhands)", "Python 工具包（如 openhands）")
                        : tr("Command or path (e.g. my-agent)", "命令或路径（如 my-agent）")
                  }
                  label={tr("Executable command", "可执行命令")}
                  mono
                  class="min-w-0 flex-1"
                />
                <TextField value={customArgs()} onChange={(v) => customArgs.set(v)} onSubmit={() => void createCustom()} placeholder={tr("Arguments (e.g. acp --stdio)", "参数（如 acp --stdio）")} label={tr("Command arguments", "命令参数")} mono class="min-w-0 flex-1" />
              </View>
              <TextField
                value={customEnvVar()}
                onChange={(v) => customEnvVar.set(v)}
                placeholder={tr("API key environment variable (optional, e.g. OPENHANDS_API_KEY)", "API 密钥环境变量名（可选，如 OPENHANDS_API_KEY）")}
                label={tr("API key environment variable", "API 密钥环境变量")}
                mono
              />
              <View class="flex-row justify-end gap-2 pt-1">
                <Button
                  label={tr("Cancel", "取消")}
                  variant="ghost"
                  size="lg"
                  onPress={() => {
                    customId.set(undefined);
                    addingCustom.set(false);
                  }}
                />
                <Button label={tr("Save ACP Agent", "保存智能体")} variant="primary" size="lg" disabled={!customName().trim() || !customCommand().trim()} onPress={() => void createCustom()} />
              </View>
            </View>
          </View>
        </Reveal>
        <AcpRegistryPanel open={browsingRegistry()} onConfigure={configureRegistryAgent} />
      </SettingGroup>

    </Page>
  );
}

// ── Sessions ────────────────────────────────────────────────────────────

/** How sessions run and how agents collaborate inside them — every row maps to a rule the session daemon enforces. */
function SessionsPage() {
  const cliInstalled = signal<string | undefined>(undefined);
  const cliInstalling = signal(false);
  const mcpCopied = signal(false);
  const developerOpen = signal(false);
  const active = LayerActive();
  let developer: ViewRef | undefined;
  setupControls.cli = () => {
    if (!active() || cliInstalling() || cliInstalled()) return;
    developerOpen.set(true);
    return () => active() && developerOpen() && !cliInstalling() && !cliInstalled() ? developer : undefined;
  };
  cleanup(() => { delete setupControls.cli; });

  const installCli = async () => {
    cliInstalling.set(true);
    try {
      const path = await installPipiCli();
      cliInstalled.set(path);
      toast("success", tf("pipi installed to {path}", "pipi 已安装到 {path}", {"path": path}));
    } catch {
      toast("error", tr("Could not install the pipi command", "pipi 命令安装失败"));
    } finally {
      cliInstalling.set(false);
    }
  };

  const copyMcp = () => {
    void externalMcpConfig()
      .then((snippet) => {
        copyText(snippet);
        mcpCopied.set(true);
        setTimeout(() => mcpCopied.set(false), 1800);
      })
      .catch(() => toast("error", tr("Could not read the MCP config", "无法读取 MCP 配置")));
  };

  return (
    <Page
      title={tr("Sessions", "会话")}
      lead={tr(
        "How sessions run — and whether agents inside them may start, message, and stop sessions of their own.",
        "会话如何运行，以及会话里的智能体能否开会话、发消息、停止会话。",
      )}
    >
      <SettingGroup title={tr("New session defaults", "新会话默认值")}>
        <SettingRow
          title={tr("Permission mode", "运行权限")}
          description={tr(
            "The default for sessions you open. A session's own children never exceed its mode.",
            "新开会话的默认权限。会话的子会话不会超出它自己的权限。",
          )}
        >
          <Segmented
            label={tr("Permission mode", "运行权限")}
            value={preferredRuntimeMode()}
            options={PERMISSION_MODES.map((m) => ({ value: m, label: runtimeModeText(m).short }))}
            onChange={(m) => updatePreferredRuntimeMode(m)}
          />
        </SettingRow>
        <Rule />
        <SettingRow
          title={tr("Git worktree isolation", "Git 工作树隔离")}
          description={tr(
            "Agent-started and comparison sessions each get their own pipi/* branch worktree.",
            "智能体开出的会话和并行对比的会话各自使用独立的 pipi/* 分支工作树。",
          )}
        >
          <Switch label={tr("Git worktree isolation", "Git 工作树隔离")} checked={worktreeIsolationDefault()} onChange={setWorktreeIsolationDefault} />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={tr("Agent collaboration", "智能体协作")}>
        <SettingRow
          title={tr("Let agents drive sessions", "允许智能体操作会话")}
          description={tr(
            "Agents get session tools to list, read, message, start and stop sessions. Off: the daemon refuses them at once.",
            "为智能体提供会话工具：列出、读取、发消息、开会话、停止。关闭后守护进程立即拒绝调用。",
          )}
        >
          <Switch label={tr("Let agents drive sessions", "允许智能体操作会话")} checked={agentSessionTools()} onChange={setAgentSessionTools} />
        </SettingRow>
        <Rule />
        <View class={agentSessionTools() ? "" : "pointer-events-none opacity-45"}>
          <SettingRow
            title={tr("Can message", "可以发消息给")}
            description={tr("Which sessions an agent may send to.", "智能体可以发消息给哪些会话。")}
          >
            <Segmented
              label={tr("Can message", "可以发消息给")}
              value={agentSendScope()}
              options={[
                { value: "children" as const, label: tr("Its own sessions", "自己开的会话") },
                { value: "all" as const, label: tr("All sessions", "所有会话") },
              ]}
              onChange={setAgentSendScope}
            />
          </SettingRow>
        </View>

      </SettingGroup>

      <SettingGroup title={tr("Background", "后台")}>
        <SettingRow
          title={
            platform.os === "macos"
              ? tr("Keep running after quitting", "退出应用后继续运行")
              : tr("Keep running after the window closes", "关闭窗口后继续运行")
          }
          description={
            platform.os === "macos"
              ? runInBackground()
                ? tr(
                    "⌘Q closes the app window while the background service keeps sessions and automations running. Use Quit pipi Completely (⌥⌘Q) to stop everything.",
                    "⌘Q 仅退出界面，后台服务继续运行会话与自动化；如需彻底关闭，请使用「完全退出 pipi」（⌥⌘Q）。",
                  )
                : tr(
                    "⌘Q quits the app and shuts down the idle background service. Turn on to keep sessions and automations running after quitting.",
                    "⌘Q 退出界面并同步关闭空闲的后台服务。开启后，退出界面时仍会保持会话与自动化在后台运行。",
                  )
              : runInBackground()
                ? tr(
                    "Closing pipi leaves the background service running for sessions and automations. Use Quit pipi Completely (Ctrl+Shift+Q) to stop everything.",
                    "关闭窗口后后台服务会继续运行会话与自动化；如需彻底关闭，请使用「完全退出 pipi」（Ctrl+Shift+Q）。",
                  )
                : tr(
                    "Closing pipi also shuts down the idle background service. Turn on to keep sessions and automations running in the background.",
                    "关闭窗口时同步关闭空闲的后台服务。开启后，关闭窗口时仍会保持会话与自动化在后台运行。",
                  )
          }
        >
          <Switch
            testID="settings-run-in-background"
            label={tr("Keep running in the background", "后台继续运行")}
            checked={runInBackground()}
            onChange={setRunInBackground}
          />
        </SettingRow>
        <If when={missingWorkspaces().size > 0 || staleSessionCount() > 0}>
          <Rule />
          <SettingRow
            title={tr("Stale workspaces & background runs", "失效工作区与临时后台记录")}
            description={tf(
              "{folders} missing folders · {runs} finished temp runs",
              "{folders} 个不存在的文件夹 · {runs} 条已结束临时记录",
              {"folders": String(missingWorkspaces().size), "runs": String(staleSessionCount())},
            )}
          >
            <Button
              testID="clean-stale-workspaces"
              label={tr("Clean up", "一键清理")}
              variant="secondary"
              size="sm"
              onPress={() => void cleanStaleWorkspacesAndSessions()}
            />
          </SettingRow>
        </If>
        <Rule />
        <SettingRow
          title={tr("Developer options", "开发者选项")}
          description={tr("Command-line and MCP integration for scripts and external agents.", "面向脚本与外部智能体的命令行和 MCP 集成。")}
        >
          <Button
            testID="sessions-developer-toggle"
            label={developerOpen() ? tr("Collapse", "收起") : tr("Show", "查看")}
            stableLabels={[tr("Show", "查看"), tr("Collapse", "收起")]}
            variant="secondary"
            size="sm"
            onPress={() => developerOpen.set(!developerOpen())}
          />
        </SettingRow>
        <Reveal open={developerOpen()}>
          <View ref={(node) => { developer = node; }}>
            <Rule />
            <SettingRow
              title={tr("Command line tool", "命令行工具")}
              description={
                cliInstalled()
                  ? tf("Installed at {cliInstalled}", "已安装到 {cliInstalled}", {"cliInstalled": cliInstalled() ?? ""})
                  : tr("Install the `pipi` command — drive sessions from scripts and other agents.", "安装 `pipi` 命令——从脚本和其他智能体驱动会话。")
              }
            >
              <Button
                testID="cli-install"
                label={cliInstalling() ? tr("Installing…", "安装中…") : cliInstalled() ? tr("Installed", "已安装") : tr("Install", "安装")}
                stableLabels={[tr("Install", "安装"), tr("Installing…", "安装中…"), tr("Installed", "已安装")]}
                variant="secondary"
                size="sm"
                disabled={cliInstalling() || !!cliInstalled()}
                onPress={() => void installCli()}
              />
            </SettingRow>
            <Rule />
            <SettingRow
              title={tr("Use in other apps", "在其他应用里使用")}
              description={tr("Copy the MCP config for agents not started by pipi.", "复制一段 MCP 配置，给不是 pipi 启动的智能体用。")}
            >
              <Button
                testID="mcp-copy-config"
                label={mcpCopied() ? tr("Copied", "已复制") : tr("Copy config", "复制配置")}
                stableLabels={[tr("Copy config", "复制配置"), tr("Copied", "已复制")]}
                variant="secondary"
                size="sm"
                icon="copy"
                onPress={copyMcp}
              />
            </SettingRow>
          </View>
        </Reveal>
      </SettingGroup>
    </Page>
  );
}

// ── General ─────────────────────────────────────────────────────────────

const QUEUE_MODE_VALUES: readonly QueueMode[] = ["one-at-a-time", "all"];

function transcriptWidthLabel(value: TranscriptWidth): string {
  switch (value) {
    case "narrow":
      return tr("Narrow", "紧凑");
    case "medium":
      return tr("Medium", "标准");
    case "wide":
      return tr("Wide", "宽松");
    case "full":
      return tr("Fill", "全宽");
  }
}

/** Where files open outside the app: follow the file, or one editor for all of them. */
function ExternalEditorSelect() {
  const open = signal(false);
  const choices = () => editorPreferenceChoices(installedEditors());
  // A stored editor that is gone reads as automatic, which is how it behaves.
  const current = () => choices().find((choice) => choice.id === externalEditor());
  const label = (choice: EditorChoice) => (choice.builtin === "pipi" ? openLabel(choice) : choice.name);
  const row = (id: string | undefined, text: () => string, glyph: () => JSX.Element, detail?: () => string) => {
    const selected = () => current()?.id === id;
    return (
      <BaseButton
        testID={`settings-editor-${id ?? "auto"}`}
        role="radio"
        selected={selected()}
        onPress={() => {
          setExternalEditor(id);
          open.set(false);
        }}
        class={`${uiMinHeight(34)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
      >
        {glyph()}
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <Text class={`shrink truncate ${uiType("base")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{text()}</Text>
          {detail ? <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-subtle`}>{detail()}</Text> : null}
        </View>
        <View class="w-4 shrink-0 items-center">{selected() ? <Icon name="check" size={14} tone="brand-text" /> : null}</View>
      </BaseButton>
    );
  };
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => {
        if (event.open) void refreshEditors();
        open.set(event.open);
      }}
      placement="bottom"
      align="end"
      offset={6}
      margin={12}
      popupClass={`w-64 p-1 ${POPUP}`}
      popupStyle={popupStyle("bottom", "end")}
      popupStartingStyle={popupHiddenStyle("bottom", "end")}
      popupEndingStyle={popupLeavingStyle("bottom", "end")}
      trigger={
        <BaseButton
          testID="settings-editor-trigger"
          class={`${uiHeight(30)} max-w-64 flex-row items-center gap-1.5 rounded-md corner-squircle border-[0.5px] border-hairline bg-background/80 px-2.5 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover dark:bg-sunken/65`}
        >
          <View class="min-w-0 max-w-full flex-row items-center gap-1.5">
            <If when={current()}>{(choice) => <EditorGlyph choice={choice()} />}</If>
            <Text class={`shrink truncate ${uiType("sm")} text-foreground`}>{current() ? label(current()!) : tr("Automatic", "自动")}</Text>
            <Icon name="chevronDown" size={12} tone="muted-foreground" />
          </View>
        </BaseButton>
      }
    >
      <Scroll class="max-h-80" testID="settings-editor-menu">
        {row(
          undefined,
          () => tr("Automatic", "自动"),
          () => <View class="size-4 shrink-0 items-center justify-center"><Icon name="sparkle" size={14} tone="muted-foreground" /></View>,
          () => tr("Best editor for each file", "按文件类型选择"),
        )}
        <Each of={choices()} key={(choice) => choice.id}>
          {(choice) => row(choice().id, () => label(choice()), () => <EditorGlyph choice={choice()} />)}
        </Each>
      </Scroll>
    </Popover>
  );
}

function wallpaperEffectLabel(effect: WallpaperEffect) {
  switch (effect) {
    case "none":
      return tr("None", "无");
    case "dither":
      return tr("Dither", "抖动");
    case "ascii":
      return "ASCII";
    case "halftone":
      return tr("Halftone", "半调网点");
    case "scanlines":
      return tr("Scanlines", "扫描线");
    case "ripple":
      return tr("Ripple", "水波");
    case "rain":
      return tr("Rain", "雨滴");
  }
}

function wallpaperEffectDescription(effect: WallpaperEffect) {
  switch (effect) {
    case "none":
      return tr("Render the original image without a shader pass.", "直接显示原图，不叠加着色器滤镜。");
    case "dither":
      return tr("Ordered Bayer matrix dithering with crisp ink contrast.", "使用有序 Bayer 矩阵抖动，呈现复古墨点质感。");
    case "ascii":
      return tr("5×7 bitmap glyph matrix mapped by local luminance.", "按局部亮度映射为 5×7 位图字符矩阵。");
    case "halftone":
      return tr("Print-style halftone dots sized by tone.", "按明暗阶调缩放的印刷半调圆点。");
    case "scanlines":
      return tr("Subtle horizontal CRT scanline modulation.", "细腻的水平 CRT 扫描线纹理。");
    case "ripple":
      return tr("Interactive water refraction and cursor-driven caustic waves.", "实时水波折射与跟随鼠标的焦散波纹。");
    case "rain":
      return tr("Animated raindrops with cursor-clearing refraction.", "动态滑落雨滴与鼠标周围的清澈折射区。");
  }
}

function wallpaperVideoClickLabel(action: WallpaperVideoClickAction) {
  switch (action) {
    case "burst":
      return tr("Speed surge", "加速脉冲");
    case "seek":
      return tr("Next scene", "切换片段");
    case "pause":
      return tr("Play / Pause", "播放/暂停");
  }
}

function wallpaperPauseModeLabel(mode: WallpaperPauseMode) {
  switch (mode) {
    case "inactive":
      return tr("Unfocused", "失焦时");
    case "background":
      return tr("Minimized", "后台时");
    case "never":
      return tr("Never", "从不");
  }
}

function FontSizeRow(props: { role: FontRole; title: string; description: string }) {
  const size = props.role === "ui" ? uiSize : props.role === "reading" ? readingSize : codeSize;
  const limits = FONT_SIZES[props.role];
  return (
    <SettingRow title={props.title} description={props.description}>
      <View class="flex-row items-center rounded-lg corner-squircle border-[0.5px] border-hairline bg-sunken/75 p-0.5 dark:bg-sunken/85">
        <IconButton icon="minus" size="sm" label={tf("Decrease {toLowerCase} size", "减小{toLowerCase}字号", {"toLowerCase": props.title.toLowerCase()})}
          disabled={size() <= limits.min} onPress={() => setFontSize(props.role, size() - 1)} />
        <Text class={`min-w-12 text-center ${uiType("sm")} tabular-nums text-foreground`}>{`${size()} pt`}</Text>
        <IconButton icon="plus" size="sm" label={tf("Increase {toLowerCase} size", "增大{toLowerCase}字号", {"toLowerCase": props.title.toLowerCase()})}
          disabled={size() >= limits.max} onPress={() => setFontSize(props.role, size() + 1)} />
      </View>
    </SettingRow>
  );
}

const fmtUpdateBytes = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;

/**
 * Inline app update status banner for Settings → General: shows the app icon
 * with a lightweight spinning corner badge while checking/downloading, a thin
 * determinate or indeterminate progress bar, and contextual primary actions.
 */
function AppUpdateStatusBanner() {
  const layerActive = LayerActive();
  const spinPhase = createAnimatedValue(0);
  const spinDeg = spinPhase.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  const blobPhase = createAnimatedValue(0);
  const trackWidth = signal(260);
  const blobWidth = () => Math.max(44, Math.round(trackWidth() * 0.32));
  const blobX = computed(() => blobPhase.mul(Math.max(0, trackWidth() - blobWidth())));

  const busy = () => {
    const s = appUpdate();
    return s.phase === "checking" || s.phase === "downloading" || s.phase === "installing" || (s.phase === "ready" && Boolean(s.stagingOnQuit));
  };
  const indeterminate = () => {
    const s = appUpdate();
    return s.phase === "downloading" && !(s.total && s.total > 0);
  };
  const downloadPercent = () => {
    const s = appUpdate();
    if (s.phase !== "downloading" || !s.total || s.total <= 0) return undefined;
    return Math.min(100, Math.round((s.received / s.total) * 100));
  };

  const motionLive = () => !reduceMotion() && appForeground() && layerActive();

  effect(() => {
    if (!busy() || !motionLive()) {
      void spinPhase.stop();
      spinPhase.set(0);
      return;
    }
    spinPhase.set(0);
    const anim = Animated.keyframes(spinPhase, {
      keyframes: [0, 1],
      duration: 1100,
      easing: "linear",
      iterations: "infinite",
      frameRate: 24,
    });
    void anim.start();
    cleanup(() => anim.stop());
  });
  cleanup(() => void spinPhase.stop());

  effect(() => {
    if (!indeterminate()) {
      void blobPhase.stop();
      blobPhase.set(0);
      return;
    }
    if (!motionLive()) {
      void blobPhase.stop();
      blobPhase.set(0.5);
      return;
    }
    blobPhase.set(0);
    const anim = Animated.keyframes(blobPhase, {
      keyframes: [0, 1, 0],
      duration: 1800,
      easing: "easeInOut",
      iterations: "infinite",
      frameRate: 24,
    });
    void anim.start();
    cleanup(() => anim.stop());
  });
  cleanup(() => void blobPhase.stop());

  const title = () => {
    const s = appUpdate();
    switch (s.phase) {
      case "checking":
        return tr("Checking for updates…", "正在检查更新…");
      case "available":
        return tf("pipi {v} is available", "pipi {v} 已发布", { v: s.update.version });
      case "downloading":
        return tf("Downloading pipi {v}…", "正在下载 pipi {v}…", { v: s.update.version });
      case "ready":
        return tf("pipi {v} is ready", "pipi {v} 已就绪", { v: s.update.version });
      case "installing":
        return tf("Restarting pipi {v}…", "正在重启 pipi {v}…", { v: s.update.version });
      default:
        return tf("pipi {version}", "pipi {version}", { version: manifest.version });
    }
  };

  const subtitle = () => {
    const s = appUpdate();
    switch (s.phase) {
      case "checking":
        return tf("Current version {version}", "当前版本 {version}", { version: manifest.version });
      case "available":
        if (s.update.kind === "app" && s.update.canInstall === false) {
          if (isAppUpdateTranslocated(s)) {
            return tr(
              "Move pipi.app to Applications and reopen for in-app updates.",
              "将 pipi.app 移入「应用程序」文件夹并重新打开，即可恢复应用内自动更新。",
            );
          }
          return tr("Download the new version from the release page.", "请前往发布页手动下载新版本。");
        }
        return s.update.size
          ? tf("Ready to download · {size}", "可立即下载 · {size}", { size: fmtUpdateBytes(s.update.size) })
          : tr("A new version is ready to download.", "新版本已准备好下载。");
      case "downloading": {
        const pct = downloadPercent();
        if (pct !== undefined) return `${pct}%`;
        return s.received > 0 ? fmtUpdateBytes(s.received) : tr("Downloading…", "下载中…");
      }
      case "ready":
        if (s.stagingOnQuit) return tr("Preparing to install when pipi quits…", "正在准备退出时自动安装…");
        if (s.stagedOnQuit) return tr("Will install automatically when pipi quits.", "将在退出 pipi 时自动安装。");
        return tr("Restart pipi to finish updating.", "重启 pipi 即可完成更新。");
      case "installing":
        return tr("See you in a moment", "稍后见");
      default:
        return tr("Checked automatically while pipi runs", "pipi 运行时会自动检查");
    }
  };

  const phase = () => appUpdate().phase;
  const currentUpdate = () => {
    const s = appUpdate();
    return "update" in s ? s.update : undefined;
  };
  const canInstallAvailable = () => {
    const u = currentUpdate();
    return Boolean(u && (u.kind === "package" || u.canInstall !== false));
  };

  return (
    <View testID="settings-update-banner" class="flex-row items-center gap-3 py-3">
      <View class="relative size-9 shrink-0">
        <Image src={activeAppIconAsset()} class="size-9 rounded-[9px] corner-squircle" fadeDuration={0} accessibilityElementsHidden />
        <If when={busy()}>
          <View
            testID="settings-update-icon-badge"
            accessibilityElementsHidden
            class="absolute -bottom-1 -right-1 size-4 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card shadow-sm dark:shadow-none"
          >
            <View style={motionLive() ? { transform: [{ rotate: spinDeg }] } : undefined}>
              <Icon name="refresh" size={10} tone="brand-text" />
            </View>
          </View>
        </If>
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text testID="settings-update-title" class={`truncate ${uiType("base")} font-medium text-foreground`}>
          {title()}
        </Text>
        <Text
          testID="settings-update-subtitle"
          class={`${isAppUpdateTranslocated() ? "leading-relaxed" : "truncate"} ${uiType("xs")} ${phase() === "downloading" ? "tabular-nums text-muted-foreground" : "text-muted-foreground"}`}
        >
          {subtitle()}
        </Text>
        <If when={phase() === "downloading"}>
          <View
            testID="settings-update-progress"
            class="mt-1 h-1 w-full overflow-hidden rounded-full bg-input"
            onLayout={({ bounds }) => {
              if (bounds.size.width > 0) trackWidth.set(bounds.size.width);
            }}
          >
            <If
              when={indeterminate()}
              else={
                <View
                  testID="settings-update-progress-fill"
                  class="h-1 rounded-full bg-primary"
                  style={{ width: `${downloadPercent() ?? 0}%` }}
                />
              }
            >
              <View
                testID="settings-update-progress-indeterminate"
                class="h-1 rounded-full bg-primary"
                style={{ width: blobWidth(), transform: [{ translateX: blobX() }] }}
              />
            </If>
          </View>
        </If>
      </View>
      <View class="shrink-0 flex-row items-center gap-1.5">
        <If when={phase() === "idle" || phase() === "checking"}>
          <Button
            testID="settings-update-check"
            label={phase() === "checking" ? tr("Checking…", "检查中…") : tr("Check", "检查")}
            stableLabels={[tr("Check", "检查"), tr("Checking…", "检查中…")]}
            size="sm"
            variant="secondary"
            disabled={phase() === "checking"}
            onPress={() => void checkForAppUpdate(true)}
          />
        </If>
        <If when={phase() !== "idle" && phase() !== "checking"}>
          <Button
            testID="settings-update-notes"
            label={tr("Notes", "更新说明")}
            size="sm"
            variant="ghost"
            onPress={openAppUpdateCard}
          />
        </If>
        <If when={phase() === "available" && canInstallAvailable()}>
          <Button
            testID="settings-update-action"
            label={tr("Update", "更新")}
            size="sm"
            variant="primary"
            icon="download"
            onPress={() => void beginAppUpdate()}
          />
        </If>
        <If when={phase() === "available" && !canInstallAvailable()}>
          <Button
            testID="settings-update-action"
            label={tr("Download", "下载")}
            size="sm"
            variant="primary"
            icon="external"
            onPress={() => void openUrl(currentUpdate()?.url ?? "")}
          />
        </If>
        <If when={phase() === "ready"}>
          <Button
            testID="settings-update-restart"
            label={tr("Restart now", "立即重启")}
            size="sm"
            variant="primary"
            icon="refresh"
            onPress={() => void installAppUpdate()}
          />
        </If>
      </View>
    </View>
  );
}

/** Inline update status and automatic-update preferences at the top of Settings → General. */
function AppUpdatesSection() {
  return (
    <SettingGroup testID="settings-app-updates">
      <AppUpdateStatusBanner />
      <Rule />
      <SettingRow
        title={tr("Download updates automatically", "自动下载更新")}
        description={tr("Downloads new versions in the background.", "在后台自动下载新版本。")}
      >
        <Switch
          testID="settings-auto-download-updates"
          label={tr("Download updates automatically", "自动下载更新")}
          checked={autoDownloadUpdates()}
          onChange={setAutoDownloadUpdates}
        />
      </SettingRow>
      <Rule />
      <SettingRow
        title={tr("Install updates when pipi quits", "退出 pipi 时自动安装更新")}
        description={tr("Your sessions keep running in the background.", "退出应用时自动完成安装，后台会话不受影响。")}
      >
        <Switch
          testID="settings-install-updates-on-quit"
          label={tr("Install updates when pipi quits", "退出 pipi 时自动安装更新")}
          checked={installUpdatesOnQuit()}
          onChange={setInstallUpdatesOnQuit}
        />
      </SettingRow>
    </SettingGroup>
  );
}

/** App-wide preferences only: the model, thinking and run knobs belong to a session and its harness. */
function General() {
  const coatsOpen = signal(false);
  const coatStyle = signal<CoatStyle>(coatStyleOf(untracked(pipCoat)));
  let lastPipCoat = untracked(pipCoat);
  effect(() => {
    const current = pipCoat();
    if (current !== lastPipCoat) {
      lastPipCoat = current;
      coatStyle.set(coatStyleOf(current));
    }
  });
  const wallpaperAdvancedOpen = signal(false);
  const fontSizesAtDefault = () =>
    uiSize() === FONT_SIZES.ui.default && readingSize() === FONT_SIZES.reading.default && codeSize() === FONT_SIZES.code.default;
  const generalLead = () => {
    const palette = presetLabel(themePreset());
    if (appearance() === "system") {
      return themePreset() === "default"
        ? tr("pipi matches your system appearance.", "pipi 跟随当前系统外观。")
        : tf("pipi matches your system appearance · {palette}", "pipi 跟随当前系统外观 · {palette}", { palette });
    }
    return tf("{mode} appearance · {palette}", "{mode}外观 · {palette}", {
      mode: appearanceLabel(appearance()),
      palette,
    });
  };
  return (
    <Page title={tr("General", "常规")} lead={generalLead()}>
      <If when={platform.desktop}>
        <AppUpdatesSection />
      </If>
      <View class="gap-1.5">
        <SettingGroup
          testID="settings-app-icon-group"
          title={tr("App Icon", "应用图标")}
          headerAccessory={
            <Text testID="settings-app-icon-active-label" class={`${uiType("xs")} text-subtle`}>
              {appIconLabel(activeAppIconId())}
            </Text>
          }
        >
          <View testID="settings-app-icon-grid" class="items-center gap-3 py-4">
            {[APP_ICONS.slice(0, 5), APP_ICONS.slice(5, 10)].map((row) => (
              <View class={`flex-row items-center justify-center ${compactLayout() ? "flex-wrap gap-2" : "gap-3.5"}`}>
                {row.map((option) => {
                  const selected = () => activeAppIconId() === option.id;
                  return (
                    <BaseButton
                      testID={`settings-app-icon-${option.id}`}
                      role="radio"
                      selected={selected()}
                      accessibilityLabel={option.label()}
                      tooltip={tip(option.label())}
                      onPress={() => {
                        hapticLight();
                        void selectAppIcon(option.id);
                      }}
                      class={`items-center justify-center rounded-[18px] corner-squircle border-2 p-1.5 transition-colors duration-150 ${PRESS} ${FOCUS_RING} ${
                        selected() ? "border-primary bg-primary/10" : "border-transparent hover:bg-accent/70"
                      }`}
                    >
                      <Image
                        src={option.uiSrc}
                        class="size-[52px] rounded-[13px] corner-squircle"
                        fadeDuration={0}
                        accessibilityElementsHidden
                      />
                    </BaseButton>
                  );
                })}
              </View>
            ))}
          </View>
        </SettingGroup>
        <Text testID="settings-app-icon-caption" class={`${uiType("xs")} px-1.5 text-subtle`}>
          {tr("The icon in the taskbar, the Dock and here.", "将同步应用于程序坞、任务栏与此处。")}
        </Text>
      </View>
      <SettingGroup title={tr("Appearance", "外观")}>
        <ThemePicker />
        <Rule />
        <SettingRow
          title={tr("Transcript width", "对话栏宽")}
          description={tr("Maximum width for conversations and the message box.", "所有对话内容与输入框的最大宽度。")}
        >
          <Segmented
            testID="settings-transcript-width"
            optionTestID={(value) => `settings-transcript-width-${value}`}
            label={tr("Transcript width", "对话栏宽")}
            value={transcriptWidth()}
            options={TRANSCRIPT_WIDTHS.map((value) => ({
              value,
              label: transcriptWidthLabel(value),
            }))}
            onChange={setTranscriptWidth}
          />
        </SettingRow>
        <Rule />
        <SettingRow title={tr("Language", "语言")}>
          <LanguageSelect />
        </SettingRow>
      </SettingGroup>
      <SettingGroup
        title={tr("Font size", "字号")}
        headerAccessory={
          <Button
            testID="settings-font-reset"
            size="sm"
            variant="ghost"
            label={tr("Reset sizes", "恢复默认")}
            disabled={fontSizesAtDefault()}
            onPress={resetFontSizes}
          />
        }
      >
        <FontSizeRow role="ui" title={tr("Interface", "界面")} description={tr("Sidebar, tabs, menus and controls", "侧边栏、标签栏、菜单与控件")} />
        <Rule />
        <FontSizeRow role="reading" title={tr("Body text", "正文")} description={tr("Messages, drafts and documents", "消息、输入框与文档")} />
        <Rule />
        <FontSizeRow role="code" title={tr("Code", "代码")} description={tr("Code blocks and tool output", "代码块与工具输出")} />
        <Rule />
        <View class="flex-row items-center gap-2.5 py-2.5">
          <Text class={`shrink truncate ${uiType("base")} text-muted-foreground`}>{tr("Sidebar & tab label", "侧边栏与标签标题")}</Text>
          <Text class="shrink-0 text-xs text-subtle">·</Text>
          <Text class={`shrink truncate ${readingType()} text-foreground`}>{tr("A preview of your text.", "这是一行正文预览。")}</Text>
          <Text class="shrink-0 text-xs text-subtle">·</Text>
          <Text class={`shrink-0 ${codeType()} font-mono text-muted-foreground`}>git diff --stat</Text>
        </View>
      </SettingGroup>
      <SettingGroup title={tr("Background wallpaper", "背景壁纸")}>
        <SettingRow
          title={tr("Wallpaper", "壁纸")}
          description={
            wallpaper()
              ? `${wallpaper()!.name} · ${wallpaper()!.width}×${wallpaper()!.height}${
                  DYNAMIC_WALLPAPER_ENABLED && wallpaper()!.kind === "video"
                    ? ` · ${tr("Video", "视频")}`
                    : DYNAMIC_WALLPAPER_ENABLED && wallpaper()!.kind === "shader"
                      ? ` · ${tr("Live Shader", "实时着色器")}`
                      : ""
                }`
              : DYNAMIC_WALLPAPER_ENABLED
                ? tr(
                    "An image, video (.mp4 / .mov / .webm), or Wallpaper Engine project.json behind the window.",
                    "支持静态图片、动态视频（.mp4 / .mov / .webm）或 Wallpaper Engine project.json。",
                  )
                : tr("A picture behind the whole window.", "铺在整个窗口之下的图片。")
          }
        >
          <View class="flex-row items-center gap-2">
            <If
              when={wallpaper()}
              else={
                <Button
                  label={DYNAMIC_WALLPAPER_ENABLED ? tr("Choose wallpaper", "选择壁纸") : tr("Choose image", "选择图片")}
                  icon="image"
                  size="sm"
                  onPress={() => void chooseWallpaperImage()}
                />
              }
            >
              {(wp) => (
                <>
                  <BaseButton
                    onPress={openWallpaperAdjust}
                    accessibilityLabel={tr("Preview and adjust wallpaper", "预览并调整壁纸")}
                    class={`relative h-9 w-15 overflow-hidden rounded-md corner-squircle border border-border bg-sunken ${PRESS} ${FOCUS_RING}`}
                  >
                    <CroppedWallpaperSurface
                      config={wp()}
                      effect={wallpaperEffect()}
                      paused
                      renderScale={0.25}
                    />
                  </BaseButton>
                  <Button
                    label={tr("Adjust", "调整")}
                    size="sm"
                    onPress={openWallpaperAdjust}
                  />
                  <Button
                    label={DYNAMIC_WALLPAPER_ENABLED ? tr("Replace", "更换") : tr("Replace image", "更换图片")}
                    size="sm"
                    onPress={() => void chooseWallpaperImage()}
                  />
                  <Button
                    label={tr("Remove", "移除")}
                    variant="danger"
                    size="sm"
                    onPress={() => void removeWallpaper()}
                  />
                </>
              )}
            </If>
          </View>
        </SettingRow>
        <If when={DYNAMIC_WALLPAPER_ENABLED}>
          <View>
            <Rule />
            <View class="gap-3 py-3">
              <View class="gap-0.5">
                <Text class={`${uiType("base")} text-foreground`}>{tr("Live wallpaper presets", "内置动态壁纸")}</Text>
                <Text class={`${uiType("sm")} leading-normal text-subtle`}>
                  {tr(
                    "Lightweight procedural backgrounds tinted to your theme, responding to pointer and agent activity.",
                    "随当前配色实时生成的轻量动态背景，支持指针与智能体状态律动。",
                  )}
                </Text>
              </View>
              <View class={`flex-row ${compactLayout() ? "flex-wrap gap-2" : "gap-2"}`}>
                {WALLPAPER_PRESETS.map((preset) => {
                  const selected = () => wallpaper()?.kind === "shader" && wallpaper()?.preset === preset;
                  const label = () => wallpaperPresetLabel(preset);
                  return (
                    <BaseButton
                      testID={`wallpaper-preset-${preset}`}
                      role="radio"
                      selected={selected()}
                      accessibilityLabel={label()}
                      onPress={() => {
                        hapticLight();
                        void setWallpaperPreset(preset);
                      }}
                      class={`${compactLayout() ? "w-[48%]" : "min-w-0 flex-1"} items-center rounded-xl corner-squircle ${PRESS} ${FOCUS_RING}`}
                    >
                      <View
                        class={`h-[56px] w-full overflow-hidden rounded-xl corner-squircle border-[0.5px] border-hairline ${
                          selected() ? "ring-2 ring-brand ring-offset-2 ring-offset-card" : ""
                        }`}
                      >
                        <WallpaperPresetPreview preset={preset} />
                      </View>
                      <Text
                        class={`mt-1.5 max-w-full truncate text-center ${uiType("xs")} ${
                          selected() ? "font-medium text-foreground" : "text-muted-foreground"
                        }`}
                      >
                        {label()}
                      </Text>
                    </BaseButton>
                  );
                })}
              </View>
            </View>
          </View>
        </If>
        <Rule />
        <SettingRow
          title={tr("Wallpaper folder", "壁纸文件夹")}
          description={
            wallpaperFolder()
              ? `${tildePath(wallpaperFolder()!, backend().home())} · ${
                  DYNAMIC_WALLPAPER_ENABLED
                    ? tf("{u} rotates images, videos & Wallpaper Engine folders.", "按 {u} 随机切换图片、视频或 Wallpaper Engine 文件夹。", {"u": keymap.label("mod+u")})
                    : tf("{u} picks a random image from this folder.", "按 {u} 从此文件夹随机切换壁纸。", {"u": keymap.label("mod+u")})
                }`
              : DYNAMIC_WALLPAPER_ENABLED
                ? tf("Choose a folder (or Wallpaper Engine Workshop folder) so {u} can rotate wallpapers.", "选择壁纸或 Wallpaper Engine 创意工坊目录，随时按 {u} 随机切换。", {"u": keymap.label("mod+u")})
                : tf("Choose a folder so {u} can rotate random wallpapers.", "选择一个壁纸文件夹，随时按 {u} 随机切换背景。", {"u": keymap.label("mod+u")})
          }
        >
          <View class="flex-row items-center gap-2">
            <If when={wallpaperFolder()}>
              <Button
                label={tr("Shuffle", "随机一张")}
                icon="shuffle"
                size="sm"
                onPress={() => void randomWallpaper()}
              />
            </If>
            <Button
              label={wallpaperFolder() ? tr("Change folder", "更换文件夹") : tr("Choose folder", "选择文件夹")}
              icon="folder"
              size="sm"
              onPress={() => void chooseWallpaperFolder()}
            />
            <If when={wallpaperFolder()}>
              <Button
                label={tr("Clear", "清除")}
                variant="ghost"
                size="sm"
                onPress={clearWallpaperFolder}
              />
            </If>
          </View>
        </SettingRow>
        <If when={Boolean(wallpaper())}>
          <View>
            <Rule />
            <SettingRow
              title={tr("Advanced wallpaper tuning", "壁纸高级调优")}
              description={tr("Playback, shader effects, interaction and power saving.", "播放、着色器效果、交互与省电选项。")}
            >
              <Button
                testID="wallpaper-advanced-toggle"
                label={wallpaperAdvancedOpen() ? tr("Collapse", "收起") : tr("Show", "查看")}
                stableLabels={[tr("Show", "查看"), tr("Collapse", "收起")]}
                variant="secondary"
                size="sm"
                onPress={() => wallpaperAdvancedOpen.set(!wallpaperAdvancedOpen())}
              />
            </SettingRow>
          </View>
        </If>
        <Reveal open={Boolean(wallpaper()) && wallpaperAdvancedOpen()}>
          <View>
            <If when={DYNAMIC_WALLPAPER_ENABLED && wallpaper() && isPausableWallpaper(wallpaper()!, wallpaperEffect())}>
              <View>
                <Rule />
                <SettingRow
                  title={tr("Wallpaper playback", "壁纸播放")}
                  description={tr("Pause motion and sound without changing the wallpaper.", "暂停动态与声音，不更换当前壁纸。")}
                >
                  <View class="flex-row items-center gap-2">
                    <Button
                      testID="wallpaper-pause-toggle"
                      label={wallpaperPaused() ? tr("Resume", "继续") : tr("Pause", "暂停")}
                      stableLabels={[tr("Pause", "暂停"), tr("Resume", "继续")]}
                      size="sm"
                      onPress={toggleWallpaperPaused}
                    />
                    <If when={wallpaper()?.kind === "video"}>
                      <Button
                        testID="wallpaper-mute-toggle"
                        label={wallpaperMuted() ? tr("Unmute", "开启声音") : tr("Mute", "静音")}
                        stableLabels={[tr("Mute", "静音"), tr("Unmute", "开启声音")]}
                        size="sm"
                        onPress={toggleWallpaperMuted}
                      />
                    </If>
                  </View>
                </SettingRow>
              </View>
            </If>
            {/* An effect is a shader pass over a still image: a video or live
                shader already animates by itself, so the picker is theirs. */}
            <If when={Boolean(wallpaper()) && !isDynamicWallpaperConfig(wallpaper())}>
              <View>
                <Rule />
                <SettingRow
                  title={tr("Wallpaper effect", "壁纸效果")}
                  description={wallpaperEffectDescription(wallpaperEffect())}
                >
                  <Segmented
                    label={tr("Wallpaper effect", "壁纸效果")}
                    value={wallpaperEffect()}
                    options={AVAILABLE_WALLPAPER_EFFECTS.map((eff) => ({
                      value: eff,
                      label: wallpaperEffectLabel(eff),
                    }))}
                    onChange={setWallpaperEffect}
                  />
                </SettingRow>
              </View>
            </If>
            <If when={DYNAMIC_WALLPAPER_ENABLED}>
              <View>
                <Rule />
                <SettingRow
                  title={tr("Interactive wallpaper", "鼠标视差与点击交互")}
                  description={tr(
                    "3D depth parallax, cursor water ripples, and interactive click responses.",
                    "跟随鼠标产生 3D 景深视差、水波光影与点击交互响应。",
                  )}
                >
                  <Switch
                    label={tr("Interactive wallpaper", "鼠标视差与点击交互")}
                    checked={wallpaperInteractive()}
                    onChange={setWallpaperInteractive}
                  />
                </SettingRow>
                <Rule />
                <SettingRow
                  title={tr("React to agent activity", "随智能体状态律动")}
                  description={tr(
                    "Boost shader flow and video playback speed while an agent is thinking or coding.",
                    "当智能体思考、调用工具或编码时，自动加快动态壁纸流速与能量。",
                  )}
                >
                  <Switch
                    label={tr("React to agent activity", "随智能体状态律动")}
                    checked={wallpaperAgentReactive()}
                    onChange={setWallpaperAgentReactive}
                  />
                </SettingRow>
                <If when={wallpaper()?.kind === "video"}>
                  <View>
                    <Rule />
                    <SettingRow
                      title={tr("Video click action", "视频点击交互")}
                      description={tr(
                        "How video wallpapers react when you click inside the workspace.",
                        "在主界面点击时交互式视频壁纸的反馈方式。",
                      )}
                    >
                      <Segmented
                        label={tr("Video click action", "视频点击交互")}
                        value={wallpaperVideoClickAction()}
                        options={WALLPAPER_VIDEO_CLICK_ACTIONS.map((act) => ({
                          value: act,
                          label: wallpaperVideoClickLabel(act),
                        }))}
                        onChange={setWallpaperVideoClickAction}
                      />
                    </SettingRow>
                  </View>
                </If>
                <Rule />
                <SettingRow
                  title={tr("Auto-pause", "智能省电暂停")}
                  description={tr(
                    "Pause dynamic shaders and video decoding to save GPU/battery when the window is inactive.",
                    "在窗口失焦或最小化时自动暂停动态渲染与视频解码，降低 GPU 与电量消耗。",
                  )}
                >
                  <Segmented
                    label={tr("Auto-pause", "智能省电暂停")}
                    value={wallpaperPauseMode()}
                    options={WALLPAPER_PAUSE_MODES.map((m) => ({
                      value: m,
                      label: wallpaperPauseModeLabel(m),
                    }))}
                    onChange={setWallpaperPauseMode}
                  />
                </SettingRow>
              </View>
            </If>
            <If when={Boolean(wallpaper()?.dominantColor)}>
              <View>
                <Rule />
                <SettingRow
                  title={tr("Match wallpaper colors", "匹配壁纸配色")}
                  description={
                    tr(
                      "Tint window surfaces and brand accents using the wallpaper's dominant color.",
                      "根据当前壁纸的主色调微调界面背景与强调色。",
                    )
                  }
                >
                  <Switch
                    label={tr("Match wallpaper colors", "匹配壁纸配色")}
                    checked={wallpaperThemeColors()}
                    onChange={setWallpaperThemeColors}
                  />
                </SettingRow>
              </View>
            </If>
          </View>
        </Reveal>
      </SettingGroup>
      <SettingGroup title={tr("Interaction & documents", "交互与文档")}>
        <SettingRow
          title={tr("Sending while running", "运行中发送方式")}
          description={
            sendMode() === "queue"
              ? tf("Enter queues messages until the run finishes. {keys} always queues.", "按 Enter 排队等待本轮结束；{keys} 始终排队发送。", { keys: keymap.label("mod+enter") })
              : tf("Enter interrupts at the next step. {keys} queues until the run finishes.", "按 Enter 在下一步打断并发送；{keys} 排队等待本轮结束。", { keys: keymap.label("mod+enter") })
          }
        >
          <Segmented
            testID="settings-send-mode"
            optionTestID={(value) => `settings-send-mode-${value}`}
            label={tr("Sending while running", "运行中发送方式")}
            value={sendMode()}
            options={SEND_MODES.map((value) => ({
              value,
              label: value === "queue" ? tr("Queue", "排队发送") : tr("Interrupt & send", "打断发送"),
            }))}
            onChange={setSendMode}
          />
        </SettingRow>
        <If when={platform.desktop}>
          <Rule />
          <SettingRow
            title={tr("Desktop notifications", "桌面通知")}
            description={
              notificationPermission() === "denied"
                ? tr("Notifications are turned off for pipi in System Settings.", "系统设置中已关闭 pipi 的通知。")
                : notificationPermission() === "unavailable"
                  ? tr("System notifications are unavailable in this build.", "此构建不支持系统通知。")
                  : tr("Notify when a Super Agent or group replies while you are away.", "未查看或切到后台时，Super Agent 或群聊发来新回复即通知。")
            }
          >
            <Switch
              testID="settings-desktop-notifications"
              label={tr("Desktop notifications", "桌面通知")}
              checked={desktopNotifications() && notificationPermission() === "granted"}
              disabled={notificationPermission() === "unavailable"}
              onChange={(enabled) => void toggleDesktopNotifications(enabled)}
            />
          </SettingRow>
        </If>
        <Rule />
        <SettingRow
          title={tr("Pip appearance", "Pip 形象")}
          description={coatDisplayName(pipCoat())}
        >
          <View class="flex-row items-center gap-2">
            <Pip size={32} coat={pipCoat()} mood="happy" still={coatsOpen()} />
            <Button
              testID="pip-coat-toggle"
              label={coatsOpen() ? tr("Done", "完成") : tr("Change", "更换")}
              stableLabels={[tr("Change", "更换"), tr("Done", "完成")]}
              size="sm"
              onPress={() => {
                const next = !coatsOpen();
                if (next) coatStyle.set(coatStyleOf(untracked(pipCoat)));
                coatsOpen.set(next);
              }}
            />
          </View>
        </SettingRow>
        <Reveal open={coatsOpen()}>
          <View class="gap-3 px-3 py-3">
            <View class="flex-row items-center justify-between px-1">
              <Segmented
                compact
                label={tr("Mascot style", "形象风格")}
                value={coatStyle()}
                options={[
                  { value: "modern", label: coatStyleName("modern") },
                  { value: "classic", label: coatStyleName("classic") },
                ]}
                onChange={(next) => coatStyle.set(next)}
                testID="settings-coat-style"
                optionTestID={(value) => `settings-coat-style-${value}`}
              />
            </View>
            {(["cat", "dog"] as const).map((species) => (
              <View class="gap-1">
                <Text class={`px-1 ${uiType("2xs")} text-subtle`}>{species === "cat" ? tr("Cats", "猫") : tr("Dogs", "狗")}</Text>
                <View class={`flex-row flex-wrap ${platform.os === "linux" ? "gap-x-1.5 gap-y-2" : "gap-2"}`}>
                  <Each of={coatsForStyle(coatStyle()).filter((id) => COATS[id].species === species)} key={(id) => id}>
                    {(id) => {
                      const name = () => coatLabel(id());
                      const chosen = () => pipCoat() === id();
                      return (
                        <BaseButton
                          testID={`settings-coat-${id()}`}
                          onPress={() => setGlobalPipCoat(id())}
                          role="radio"
                          selected={chosen()}
                          accessibilityLabel={name()}
                          class={`${platform.os === "linux" ? "w-18" : "w-19"} items-center gap-1.5 rounded-lg corner-squircle border py-2.5 ${PRESS} ${FOCUS_RING} ${chosen() ? "border-hairline-hover bg-accent" : "border-transparent hover:bg-accent"}`}
                        >
                          <Pip size={40} coat={id()} mood={chosen() ? "happy" : "idle"} still={!chosen()} />
                          <Text class={`${uiType("xs")} ${chosen() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{name()}</Text>
                        </BaseButton>
                      );
                    }}
                  </Each>
                </View>
              </View>
            ))}
          </View>
        </Reveal>
        <If when={platform.os === "macos"}>
          <Rule />
          <SettingRow
            title={tr("Listen along with music", "音乐陪听")}
            description={tr("Pip puts on headphones and nods gently when your Mac plays music.", "当 Mac 正在播放音乐时，空闲的 Pip 会戴上耳机轻轻律动。")}
          >
            <Switch
              testID="settings-pip-listening"
              label={tr("Listen along with music", "音乐陪听")}
              checked={pipListeningCompanion()}
              onChange={setPipListeningCompanion}
            />
          </SettingRow>
        </If>
        <Rule />
        <SettingRow
          title={tr("Documents folder", "文档文件夹")}
          description={`${tildePath(notesDir(), backend().home())} · ${
            docsFolder()
              ? tr("Custom folder — Markdown files here appear in the sidebar.", "自定义目录 — 此目录中的 Markdown 文件会显示在侧边栏。")
              : tr("New documents are saved here as Markdown files.", "新建文档会作为 Markdown 文件保存在此目录。")
          }`}
        >
          <View class="flex-row items-center gap-2">
            <Button
              testID="settings-docs-folder-reveal"
              label={platform.os === "macos" ? tr("Show in Finder", "在访达中显示") : tr("Open folder", "打开文件夹")}
              icon="folderOpen"
              size="sm"
              onPress={() => void revealDocsFolder()}
            />
            <Button
              testID="settings-docs-folder-pick"
              label={tr("Change folder", "更换文件夹")}
              icon="folder"
              size="sm"
              onPress={() => void chooseDocsFolder()}
            />
            <If when={docsFolder()}>
              <Button
                testID="settings-docs-folder-reset"
                label={tr("Reset", "恢复默认")}
                variant="ghost"
                size="sm"
                onPress={() => void resetDocsFolder()}
              />
            </If>
          </View>
        </SettingRow>
        <Rule />
        <SettingRow
          title={tr("External editor", "外部编辑器")}
          description={tr("Where files and documents open from their cards.", "文件与文档卡片上的打开按钮使用的应用。")}
        >
          <ExternalEditorSelect />
        </SettingRow>
      </SettingGroup>
    </Page>
  );
}

// ── Archive ─────────────────────────────────────────────────────────────────

function autoArchiveLabel(days: AutoArchiveDays) {
  return days === 0 ? tr("Off", "关闭") : tf("After {days} days", "{days} 天后", {"days": days});
}

function archiveProjectLabel(cwd: string, allCwds: readonly string[]) {
  if (!cwd) return tr("No workspace", "未归属工作区");
  const name = basename(cwd) || cwd;
  const clashes = allCwds.filter((other) => other !== cwd && basename(other) === name);
  if (!clashes.length) return name;
  return tildePath(cwd, backend().home());
}

type ArchiveListRow =
  | { kind: "group"; key: string; projectName: string; count: number; firstGroup: boolean }
  | { kind: "item"; key: string; entry: ArchivedSessionItem; isFirst: boolean; isLast: boolean };

function ArchiveListRowView(props: {
  row: () => ArchiveListRow;
  deletingAll: () => boolean;
  onDelete: (session: SessionSummary, cwd: string) => void;
}) {
  const groupRow = () => {
    const r = props.row();
    return r.kind === "group" ? r : undefined;
  };
  const itemRow = () => {
    const r = props.row();
    return r.kind === "item" ? r : undefined;
  };
  const itemTitle = computed(() => {
    const r = itemRow();
    return r ? sessionDisplayTitle(r.entry.session, tr("New session", "新会话")) : "";
  });
  const rowSurfaceClass = () => {
    const r = itemRow();
    if (!r) return "";
    if (r.isFirst && r.isLast) return cardSurface();
    const bg = hasWallpaperFrost() ? "bg-card/92 dark:bg-card/88" : "bg-card";
    if (r.isFirst) return `${bg} rounded-t-2xl border-x-[0.5px] border-t-[0.5px] border-hairline`;
    if (r.isLast) return `${bg} rounded-b-2xl border-x-[0.5px] border-b-[0.5px] border-hairline shadow-sidebar-row dark:shadow-none`;
    return `${bg} border-x-[0.5px] border-hairline`;
  };
  return (
    <View class="w-full max-w-[700px] self-center">
      <If when={groupRow()}>
        {(group) => (
          <View class={`${group().firstGroup ? "pt-1" : "pt-5"} pb-1.5`}>
            <View class="flex-row items-center justify-between px-1.5">
              <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                <Icon name="folder" size={uiIconSize(14)} tone="muted-foreground" />
                <Text class={`truncate ${uiType("sm")} font-medium text-muted-foreground`}>{group().projectName}</Text>
              </View>
              <Text class={`${uiType("xs")} tabular-nums text-subtle`}>{String(group().count)}</Text>
            </View>
          </View>
        )}
      </If>
      <If when={itemRow()}>
        {(item) => (
          <View class={`overflow-hidden px-4 ${rowSurfaceClass()}`}>
            <If when={!item().isFirst}>
              <Rule />
            </If>
            <View class={`${uiMinHeight(44)} flex-row items-center justify-between gap-3 py-2`}>
              <BaseButton
                onPress={() => void openSession(item().entry.session.path, item().entry.cwd)}
                accessibilityLabel={itemTitle()}
                class={`min-w-0 flex-1 flex-row items-center gap-2.5 rounded-lg corner-squircle px-1.5 py-1 -ml-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <AgentLogo id={item().entry.session.agentId ?? "pi"} size={uiIconSize(15)} tone="muted-foreground" />
                <Text class={`min-w-0 flex-1 truncate ${uiType("base")} text-foreground`}>{itemTitle()}</Text>
                <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>
                  {relativeTime(item().entry.session.modified, Date.now(), activeLanguage())}
                </Text>
              </BaseButton>
              <View class="shrink-0 flex-row items-center gap-1">
                <Button
                  label={tr("Restore", "恢复")}
                  icon="unarchive"
                  size="sm"
                  variant="ghost"
                  disabled={props.deletingAll()}
                  onPress={() => {
                    if (!isRunning()) animateNextLayout(180);
                    unarchiveSession(item().entry.session.path);
                  }}
                />
                <IconButton
                  icon="trash"
                  size="sm"
                  label={tf("Delete {title}", "删除 {title}", {"title": itemTitle()})}
                  disabled={props.deletingAll()}
                  onPress={() => props.onDelete(item().entry.session, item().entry.cwd)}
                />
              </View>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

function ArchivePage() {
  const layerActive = LayerActive();
  const query = signal("");
  const workspaceFilter = signal("all");
  const daysMenuOpen = signal(false);
  const wsMenuOpen = signal(false);
  const deletingAll = signal(false);

  // The close fade and a tab switch flip `layerActive` before the page
  // unmounts: keep the last computed lists so neither flashes the empty state
  // nor wipes the list's scroll position on the way out.
  let allItemsCache: ArchivedSessionItem[] = [];
  const allItems = computed(() => {
    if (!layerActive()) return allItemsCache;
    allItemsCache = archivedSessionItems();
    return allItemsCache;
  });
  const allCwds = computed(() => [...new Set(allItems().map((item) => item.cwd))]);
  const workspaceOptions = computed(() => [
    { value: "all", label: tr("All workspaces", "所有工作区") },
    ...allCwds().map((cwd) => ({ value: cwd, label: archiveProjectLabel(cwd, allCwds()) })),
  ]);
  const selectedWorkspaceLabel = () => {
    const active = workspaceFilter();
    return workspaceOptions().find((opt) => opt.value === active)?.label ?? tr("All workspaces", "所有工作区");
  };

  let groupsCache: { cwd: string; projectName: string; items: ArchivedSessionItem[] }[] = [];
  const groups = computed(() => {
    if (!layerActive()) return groupsCache;
    const q = query().trim().toLowerCase();
    const filterCwd = workspaceFilter();
    const cwds = allCwds();
    const validFilter = filterCwd === "all" || cwds.includes(filterCwd) ? filterCwd : "all";
    const grouped = new Map<string, { cwd: string; projectName: string; items: ArchivedSessionItem[] }>();
    for (const item of allItems()) {
      const title = sessionDisplayTitle(item.session, tr("New session", "新会话"));
      if (validFilter !== "all" && item.cwd !== validFilter) continue;
      if (q && !title.toLowerCase().includes(q) && !basename(item.cwd).toLowerCase().includes(q)) continue;
      const key = item.cwd || "no-workspace";
      let group = grouped.get(key);
      if (!group) {
        group = { cwd: item.cwd, projectName: archiveProjectLabel(item.cwd, cwds), items: [] };
        grouped.set(key, group);
      }
      group.items.push(item);
    }
    groupsCache = [...grouped.values()];
    return groupsCache;
  });

  const flatRows = computed<ArchiveListRow[]>(() => {
    const list = groups();
    const out: ArchiveListRow[] = [];
    for (let g = 0; g < list.length; g++) {
      const group = list[g];
      out.push({
        kind: "group",
        key: `group:${group.cwd || "no-workspace"}`,
        projectName: group.projectName,
        count: group.items.length,
        firstGroup: g === 0,
      });
      for (let i = 0; i < group.items.length; i++) {
        const entry = group.items[i];
        out.push({
          kind: "item",
          key: entry.id,
          entry,
          isFirst: i === 0,
          isLast: i === group.items.length - 1,
        });
      }
    }
    return out;
  });

  const noMatches = () => allItems().length > 0 && groups().length === 0;

  const confirmDeleteOne = (session: SessionSummary, cwd: string) => {
    const path = session.path;
    const pending = (hidden: boolean) => setSessionDeletionPending(path, hidden);
    undoableAction({
      label: tr("Deleted archived session", "已删除归档会话"),
      applyOptimistic: () => pending(true),
      undo: () => pending(false),
      commit: async () => {
        pending(false);
        await removeSession(path, cwd, { throwOnError: true });
      },
      onCommitError: (error) => `${tr("Could not delete the session", "无法删除会话")}: ${error instanceof Error ? error.message : String(error)}`,
    });
  };

  const confirmDeleteAll = async () => {
    const count = allItems().length;
    if (count === 0 || deletingAll()) return;
    const { action } = await AlertDialog.show({
      title: tp(count, "Delete {count} archived conversation?", "Delete {count} archived conversations?", "删除 {count} 个归档会话？"),
      description: tr(
        "This permanently deletes these conversations and their history across all workspaces, including items hidden by filters. This cannot be undone. Unarchived conversations are kept.",
        "这将永久删除所有工作区中的这些会话及其历史记录，包括被筛选条件隐藏的内容。此操作无法撤销，未归档的会话将被保留。",
      ),
      actions: [
        { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
        {
          label: tp(count, "Delete {count} Conversation", "Delete {count} Conversations", "删除 {count} 个会话"),
          role: "destructive",
          id: "delete",
        },
      ],
    });
    if (action !== "delete") return;
    deletingAll.set(true);
    try {
      await deleteAllArchivedSessions();
    } finally {
      deletingAll.set(false);
    }
  };

  return (
    <View class="min-h-0 flex-1">
      <View class="shrink-0 items-center px-10 pb-4 pt-4">
        <View class="w-full max-w-[700px] gap-6">
          <View class="flex-row items-start justify-between gap-4">
            <View class="min-w-0 flex-1 gap-1">
              <If when={compactLayout()}>
                <BaseButton
                  testID="settings-back"
                  onPress={() => settingsNavOpen.set(true)}
                  class={`-ml-1.5 mb-1 ${uiHeight(24)} flex-row items-center gap-1 self-start rounded-md corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="arrowLeft" size={12} tone="muted-foreground" />
                  <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Settings", "设置")}</Text>
                </BaseButton>
              </If>
              <Text class={`${uiType("2xl")} font-semibold tracking-tight text-foreground`} role="header">
                {tr("Archive", "归档")}
              </Text>
              <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
                {tr(
                  "Conversations hidden from the sidebar stay on disk and can be opened or restored here anytime.",
                  "从侧边栏收起的对话仍保留在本地，随时可以在这里打开阅读或恢复。",
                )}
              </Text>
            </View>
            <If when={allItems().length > 0 || deletingAll()}>
              <Button
                testID="archive-delete-all"
                label={deletingAll() ? tr("Deleting…", "正在删除…") : tr("Delete All Archived", "删除全部归档")}
                stableLabels={[tr("Delete All Archived", "删除全部归档"), tr("Deleting…", "正在删除…")]}
                icon="trash"
                variant="danger"
                disabled={deletingAll()}
                onPress={() => void confirmDeleteAll()}
              />
            </If>
          </View>
          <SettingGroup>
        <SettingRow
          title={tr("Archive inactive conversations", "自动归档无活动的对话")}
          description={tr(
            "Running and open conversations are never archived.",
            "运行中和正在打开的对话不会被归档。",
          )}
        >
          <Popover
            open={daysMenuOpen()}
            onOpenChange={(e) => daysMenuOpen.set(e.open)}
            placement="bottom"
            align="end"
            offset={6}
            margin={12}
            popupClass={`w-44 overflow-hidden p-1.5 ${POPUP}`}
            popupStyle={popupStyle("bottom", "end")}
            popupStartingStyle={popupHiddenStyle("bottom", "end")}
            popupEndingStyle={popupLeavingStyle("bottom", "end")}
            trigger={
              <Chip
                testID="settings-auto-archive"
                label={autoArchiveLabel(autoArchiveDays())}
                class="bg-secondary text-secondary-foreground"
                trailing={<Icon name="chevronDown" size={12} tone="subtle" />}
              />
            }
          >
            <Each of={AUTO_ARCHIVE_DAYS}>
              {(days) => (
                <BaseButton
                  selected={autoArchiveDays() === days()}
                  onPress={() => {
                    updateAutoArchiveDays(days());
                    daysMenuOpen.set(false);
                  }}
                  class={`${uiHeight(32)} flex-row items-center justify-between rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent selected:bg-accent`}
                >
                  <Text class={`${uiType("base")} text-foreground`}>{autoArchiveLabel(days())}</Text>
                  <If when={autoArchiveDays() === days()}>
                    <Icon name="check" size={14} tone="brand-text" />
                  </If>
                </BaseButton>
              )}
            </Each>
          </Popover>
        </SettingRow>
      </SettingGroup>

      <If when={allItems().length > 0}>
        <View class="flex-row items-center gap-2">
          <View class="relative min-w-0 flex-1 justify-center">
            <TextField
              value={query()}
              onChange={(v) => query.set(v)}
              placeholder={tr("Search archived items", "搜索归档内容")}
              label={tr("Search archived items", "搜索归档内容")}
              class="w-full"
              inputClass="pl-8"
              hintClass="left-8"
            />
            <View class="pointer-events-none absolute inset-y-0 left-2.5 justify-center">
              <Icon name="search" size={14} tone="subtle" />
            </View>
          </View>
          <If when={workspaceOptions().length > 2}>
            <Popover
              open={wsMenuOpen()}
              onOpenChange={(e) => wsMenuOpen.set(e.open)}
              placement="bottom"
              align="end"
              offset={6}
              margin={12}
              popupClass={`w-56 overflow-hidden p-1.5 ${POPUP}`}
              popupStyle={popupStyle("bottom", "end")}
              popupStartingStyle={popupHiddenStyle("bottom", "end")}
              popupEndingStyle={popupLeavingStyle("bottom", "end")}
              trigger={
                <Chip
                  label={selectedWorkspaceLabel()}
                  icon="folder"
                  class={`${uiHeight(32)} bg-secondary px-2.5 text-secondary-foreground`}
                  trailing={<Icon name="chevronDown" size={12} tone="subtle" />}
                />
              }
            >
              <Each of={workspaceOptions()} key={(opt) => opt.value}>
                {(opt) => (
                  <BaseButton
                    selected={workspaceFilter() === opt().value}
                    onPress={() => {
                      workspaceFilter.set(opt().value);
                      wsMenuOpen.set(false);
                    }}
                    class={`${uiHeight(32)} flex-row items-center justify-between gap-2 rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent selected:bg-accent`}
                  >
                    <Text class={`min-w-0 flex-1 truncate ${uiType("base")} text-foreground`}>{opt().label}</Text>
                    <If when={workspaceFilter() === opt().value}>
                      <Icon name="check" size={14} tone="brand-text" />
                    </If>
                  </BaseButton>
                )}
              </Each>
            </Popover>
          </If>
        </View>
      </If>
        </View>
      </View>

      <If
        when={allItems().length > 0 && !noMatches()}
        else={
          <If when={sessionsReady()}>
            <View class="items-center px-10 pb-10">
              <View class="w-full max-w-[700px]">
                <SettingGroup>
                  <View class="items-center gap-1 py-10">
                    <If
                      when={noMatches()}
                      else={<EmptyMark testID="settings-archive-empty-mark" kind="archive" class="mb-2" />}
                    >
                      <View class="mb-2 size-11 items-center justify-center rounded-full bg-accent">
                        <Icon name="search" size={20} tone="muted-foreground" />
                      </View>
                    </If>
                    <Text class={`${uiType("base")} font-medium text-foreground`}>
                      {noMatches() ? tr("No matching archived items", "没有匹配的归档内容") : tr("No archived conversations", "暂无已归档的对话")}
                    </Text>
                    <If when={!noMatches()}>
                      <Text class={`text-center ${uiType("sm")} text-muted-foreground`}>
                        {tr("Conversations hidden from the sidebar can also be restored here.", "从侧边栏隐藏的对话也可在这里恢复。")}
                      </Text>
                    </If>
                  </View>
                </SettingGroup>
              </View>
            </View>
          </If>
        }
      >
        <List
          testID="settings-archive-list"
          class="mb-2.5 min-h-0 flex-1"
          contentStyle={{ paddingHorizontal: 40, paddingBottom: 40 }}
          each={flatRows()}
          estimatedItemSize={48}
          keyExtractor={(row) => row.key}
        >
          {(row) => <ArchiveListRowView row={row} deletingAll={deletingAll} onDelete={(s, cwd) => confirmDeleteOne(s, cwd)} />}
        </List>
      </If>
    </View>
  );
}

// ── Usage ───────────────────────────────────────────────────────────────────

/** One headline figure of Usage: what it counts, the number large, and how it breaks down. */
function Stat(props: { label: string; value: string; detail?: string; tooltip?: string; testID?: string }) {
  return (
    <View
      testID={props.testID}
      class={`min-w-0 flex-1 gap-1 ${cardSurface()} px-4 pb-3.5 pt-3`}
      tooltip={props.tooltip ? tip(props.tooltip, undefined, "top") : undefined}
    >
      <Text class={`${uiType("sm")} text-muted-foreground`}>{props.label}</Text>
      <View selectable>
        <Text class={`truncate ${uiType("2xl")} font-semibold tracking-tight tabular-nums text-foreground`}>
          {props.value}
        </Text>
      </View>
      {props.detail ? <Text class={`truncate ${uiType("xs")} text-muted-foreground`}>{props.detail}</Text> : null}
    </View>
  );
}

const formatUsd = (dollars: number) => (dollars === 0 ? "$0.00" : money(dollars));
const pad2 = (n: number) => String(n).padStart(2, "0");
const formatDailyAvg = (avg: number) => (avg < 10 ? avg.toFixed(1).replace(/\.0$/, "") : formatInteger(Math.round(avg)));

function Usage() {
  const data = () => usageStats();
  const timeframe = signal<UsageTimeframe>("all");
  const metric = signal<"sessions" | "tokens" | "cost">("sessions");

  const hasRhythm = () => Boolean(data().rhythm);
  const effectiveMetric = (): "sessions" | "tokens" | "cost" =>
    hasRhythm() ? metric() : metric() === "sessions" ? "tokens" : metric();
  const modelMetric = (): "tokens" | "cost" => (effectiveMetric() === "cost" ? "cost" : "tokens");

  const slice = computed<UsageSlice>(() => {
    const d = data();
    const ranged = d.ranges?.[timeframe()];
    if (ranged) return ranged;
    if (timeframe() === "all") {
      return { totals: d.totals, agents: d.agents, models: d.models, daily: d.daily };
    }
    const dayAt = (back: number) => {
      const at = new Date(Date.now() - back * 86_400_000);
      return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`;
    };
    const cutoff = timeframe() === "today" ? dayAt(0) : timeframe() === "d7" ? dayAt(6) : dayAt(29);
    const days = d.daily.filter((entry) => entry.day >= cutoff);
    const tokens = days.reduce((sum, entry) => sum + entry.tokens, 0);
    const cost = days.reduce((sum, entry) => sum + entry.cost, 0);
    const reportedCost = days.reduce((sum, entry) => sum + (entry.reportedCost ?? entry.cost), 0);
    const estimatedCost = days.reduce((sum, entry) => sum + (entry.estimatedCost ?? 0), 0);
    return {
      totals: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: tokens,
        reportedCost,
        estimatedCost,
        cost,
        unpriced: 0,
        cacheSavings: 0,
        sessions: 0,
        userMessages: 0,
        assistantMessages: 0,
        toolCalls: 0,
      },
      agents: [],
      models: [],
      daily: days,
    };
  });

  const totals = () => slice().totals;

  const showHourlyChart = () => timeframe() === "today" && hasRhythm() && (slice().hourly?.length ?? 0) === 24;

  const chartDays = computed(() => {
    if (timeframe() === "today") return [];
    const byDay = new Map(slice().daily.map((day) => [day.day, day]));
    const now = Date.now();
    let span = timeframe() === "d7" ? 7 : 30;
    if (timeframe() === "all" && slice().daily.length > 0) {
      const firstMs = Date.parse(`${slice().daily[0].day}T00:00:00`);
      if (Number.isFinite(firstMs)) {
        const daysSinceFirst = Math.floor((now - firstMs) / 86_400_000) + 1;
        span = Math.max(30, Math.min(60, daysSinceFirst));
      }
    }
    const out: UsageDay[] = [];
    for (let back = span - 1; back >= 0; back--) {
      const at = new Date(now - back * 86_400_000);
      const key = `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`;
      out.push(byDay.get(key) ?? { day: key, tokens: 0, reportedCost: 0, estimatedCost: 0, cost: 0, sessions: 0 });
    }
    return out;
  });

  const hasChart = () => showHourlyChart() || chartDays().length > 0;

  const dayValue = (day: UsageDay) =>
    effectiveMetric() === "sessions" ? (day.sessions ?? 0) : effectiveMetric() === "cost" ? day.cost : day.tokens;
  const maxDay = computed(() => {
    const vals = chartDays().map(dayValue);
    return Math.max(effectiveMetric() === "cost" ? 0.0001 : 1, ...vals);
  });

  const hourValue = (hour: UsageHour) =>
    effectiveMetric() === "sessions" ? hour.sessions : effectiveMetric() === "cost" ? hour.cost : hour.tokens;
  const maxHour = computed(() => {
    const nowHour = data().rhythm?.nowHour ?? 23;
    const vals = (slice().hourly ?? []).filter((h) => h.hour <= nowHour).map(hourValue);
    return Math.max(effectiveMetric() === "cost" ? 0.0001 : 1, ...vals);
  });

  const todayPeak = computed(() => {
    const r = data().rhythm;
    const hourly = slice().hourly;
    if (timeframe() !== "today" || !r || !hourly) return undefined;
    let bestHour = -1;
    let bestCount = 0;
    for (const bucket of hourly) {
      if (bucket.hour > r.nowHour) continue;
      if (bucket.sessions >= bestCount && bucket.sessions > 0) {
        bestCount = bucket.sessions;
        bestHour = bucket.hour;
      }
    }
    return bestCount >= 2 ? { hour: bestHour, count: bestCount } : undefined;
  });

  const agentById = availableAgentsById;
  const agentName = (id: string) => agentById().get(id)?.name ?? id;
  const sourceName = (id: string) => {
    if (id !== "pi") {
      const agent = agentById().get(id);
      if (agent) return agent.name;
    }
    return providerName(id);
  };

  const rowMetric = (row: { tokens: { total: number }; cost: number }, basis: "tokens" | "cost") =>
    basis === "cost" ? row.cost : row.tokens.total;
  const sortRows = <T extends { tokens: { total: number }; cost: number }>(rows: T[], basis: "tokens" | "cost"): T[] =>
    [...rows].sort((a, b) =>
      basis === "cost" ? b.cost - a.cost || b.tokens.total - a.tokens.total : b.tokens.total - a.tokens.total || b.cost - a.cost,
    );

  const share = (row: { tokens: { total: number }; cost: number }, basis: "tokens" | "cost") => {
    const denom = basis === "cost" ? totals().cost : totals().total;
    if (!denom) return 0;
    return Math.round((rowMetric(row, basis) / denom) * 100);
  };

  const figures = (row: { tokens: { total: number }; cost: number; estimatedCost?: number }) => {
    if (row.cost > 0) {
      const prefix = (row.estimatedCost ?? 0) > 0 ? "≈" : "";
      return `${compactNumber(row.tokens.total)} · ${prefix}${money(row.cost)}`;
    }
    return compactNumber(row.tokens.total);
  };

  const displayedAgents = computed(() => {
    if (effectiveMetric() === "sessions") {
      return [...slice().agents]
        .filter((agent) => agent.sessions > 0)
        .sort(
          (a, b) =>
            b.sessions - a.sessions ||
            b.tokens.total - a.tokens.total ||
            b.cost - a.cost ||
            a.agentId.localeCompare(b.agentId),
        );
    }
    return sortRows(
      slice().agents.filter((agent) => agent.tokens.total > 0 || agent.cost > 0),
      modelMetric(),
    );
  });
  const silent = computed(() => slice().agents.filter((agent) => agent.tokens.total === 0 && agent.cost === 0 && agent.sessions > 0));
  const sortedModels = computed(() => sortRows(slice().models, modelMetric()));
  const silentNames = () => silent().map((agent) => agentName(agent.agentId)).join(tr(", ", "、"));
  const silentSessions = () => silent().reduce((sum, agent) => sum + agent.sessions, 0);

  const agentShare = (agent: { sessions: number; tokens: { total: number }; cost: number }) => {
    if (effectiveMetric() === "sessions") {
      const denom = totals().sessions;
      return denom > 0 ? Math.round((agent.sessions / denom) * 100) : 0;
    }
    return share(agent, modelMetric());
  };

  const allEmpty = () => data().totals.total === 0 && data().totals.cost === 0 && data().totals.sessions === 0;
  const empty = () => totals().total === 0 && totals().cost === 0 && totals().sessions === 0;

  const msgsTools = () =>
    tf("{messages} msgs · {tools} tools", "{messages} 消息 · {tools} 工具", {
      messages: compactNumber(totals().userMessages + totals().assistantMessages),
      tools: compactNumber(totals().toolCalls),
    });

  const sessionsDetail = () => {
    const r = data().rhythm;
    if (!r || timeframe() === "all") return msgsTools();
    if (timeframe() === "today") {
      const peak = todayPeak();
      if (!peak) return msgsTools();
      return tf("Peak {hour} · {count}", "峰值 {hour} · {count}", {
        hour: `${pad2(peak.hour)}:00`,
        count: formatInteger(peak.count),
      });
    }
    if (timeframe() === "d7") {
      return tf("This week {count}", "本周 {count}", { count: formatInteger(r.weekSessions) });
    }
    return tf("This month {count}", "本月 {count}", { count: formatInteger(r.monthSessions) });
  };

  const sessionsTooltip = () => {
    const r = data().rhythm;
    if (!r || timeframe() === "all") return undefined;
    if (timeframe() === "today") {
      const peak = todayPeak();
      if (!peak) return undefined;
      const range = `${pad2(peak.hour)}:00–${pad2(peak.hour + 1)}:00`;
      return `${tf("Busiest hour {range}", "最忙时段 {range}", { range })} · ${msgsTools()}`;
    }
    if (timeframe() === "d7") {
      const dailyTotal = chartDays().reduce((sum, day) => sum + (day.sessions ?? 0), 0);
      return [
        tf("This week (since {date}): {count}", "本周（{date} 起）：{count}", {
          date: r.weekStart,
          count: formatInteger(r.weekSessions),
        }),
        tf("Daily average {avg}", "日均 {avg}", { avg: formatDailyAvg(dailyTotal / 7) }),
        msgsTools(),
      ].join(" · ");
    }
    const dailyTotal = chartDays().reduce((sum, day) => sum + (day.sessions ?? 0), 0);
    return [
      tf("This month (since {date}): {count}", "本月（{date} 起）：{count}", {
        date: r.monthStart,
        count: formatInteger(r.monthSessions),
      }),
      tf("Daily average {avg}", "日均 {avg}", { avg: formatDailyAvg(dailyTotal / 30) }),
      msgsTools(),
    ].join(" · ");
  };

  const cacheDenom = () => totals().input + totals().cacheRead + totals().cacheWrite;
  const cacheHitPct = () => (cacheDenom() > 0 ? Math.round((totals().cacheRead / cacheDenom()) * 100) : 0);
  const tokensDetail = () => {
    const inp = compactNumber(totals().input);
    const out = compactNumber(totals().output);
    if (cacheDenom() > 0 && totals().cacheRead > 0) {
      return tf("{input} in · {output} out · {hit}% cached", "{input} 入 · {output} 出 · {hit}% 缓存", {
        input: inp,
        output: out,
        hit: cacheHitPct(),
      });
    }
    return tf("{input} in · {output} out", "{input} 入 · {output} 出", { input: inp, output: out });
  };
  const tokensTooltip = () =>
    tf("In {input} · Out {output} · Cache read {cacheRead} · Cache write {cacheWrite}", "输入 {input} · 输出 {output} · 缓存读 {cacheRead} · 缓存写 {cacheWrite}", {
      input: formatInteger(totals().input),
      output: formatInteger(totals().output),
      cacheRead: formatInteger(totals().cacheRead),
      cacheWrite: formatInteger(totals().cacheWrite),
    });

  const reportedCost = () => totals().reportedCost ?? totals().cost ?? 0;
  const estimatedCost = () => totals().estimatedCost ?? 0;
  const cacheSavings = () => totals().cacheSavings ?? 0;
  const costValue = () => `${estimatedCost() > 0 ? "≈" : ""}${formatUsd(totals().cost)}`;
  const costDetail = () => {
    const rep = reportedCost();
    const est = estimatedCost();
    const saved = cacheSavings();
    if (rep > 0 && est > 0) {
      return tf("Reported {reported} · Est. {estimated}", "上报 {reported} · 估算 {estimated}", {
        reported: formatUsd(rep),
        estimated: formatUsd(est),
      });
    }
    if (est > 0) return tr("API-equivalent estimate", "按公开 API 价估算");
    if (rep > 0 && saved > 0) return tf("~{saved} saved by cache", "缓存约省 {saved}", { saved: formatUsd(saved) });
    if (totals().unpriced > 0 && totals().cost === 0) {
      return tf("{unpriced} unpriced", "{unpriced} 无公开定价", { unpriced: compactNumber(totals().unpriced) });
    }
    return undefined;
  };
  const costTooltip = () => {
    const parts: string[] = [];
    if (reportedCost() > 0) parts.push(tf("Reported {reported}", "上报 {reported}", { reported: formatUsd(reportedCost()) }));
    if (estimatedCost() > 0) parts.push(tf("Est. {estimated}", "估算 {estimated}", { estimated: formatUsd(estimatedCost()) }));
    if (cacheSavings() > 0) parts.push(tf("Cache saved ~{saved}", "缓存约省 {saved}", { saved: formatUsd(cacheSavings()) }));
    if (totals().unpriced > 0) parts.push(tf("{unpriced} unpriced", "{unpriced} 无公开定价", { unpriced: compactNumber(totals().unpriced) }));
    const snapshot = data().pricingSnapshot;
    if (estimatedCost() > 0 && snapshot) {
      parts.push(
        tf(
          "Estimated at public API list prices as of {date}; subscription plans may cost less.",
          "按 {date} 的公开 API 标价估算，订阅套餐的实际支出可能更低。",
          { date: snapshot },
        ),
      );
    }
    return parts.length > 0 ? parts.join(" · ") : undefined;
  };

  /** Why a model row's tokens carry no price, shown after its call count. */
  const unpricedReason = (row: UsageModelRow) => {
    if (row.unpriced <= 0) return undefined;
    const status = row.pricing?.status;
    if (status === "no-public-price" || status === "unmatched") return tr("No public price", "无公开定价");
    if (status === "routing") return tr("Routing model", "路由模型");
    if (status === "composite") return tr("Mixed models", "混合模型");
    if (status === "local") return tr("Local model", "本地模型");
    return undefined;
  };
  const modelSubtitle = (row: UsageModelRow) => {
    const base = `${sourceName(row.provider)} · ${tf("{calls} calls", "{calls} 次调用", { calls: compactNumber(row.messages) })}`;
    const reason = unpricedReason(row);
    return reason ? `${base} · ${reason}` : base;
  };
  const pricedAs = (row: UsageModelRow) =>
    row.pricing?.via === "alias" && row.pricing.key ? tf("Priced as {model}", "按 {model} 计价", { model: row.pricing.key }) : undefined;

  const hourTooltip = (hour: UsageHour) => {
    const parts = [
      `${pad2(hour.hour)}:00–${pad2(hour.hour + 1)}:00`,
      tp(hour.sessions, "{count} session", "{count} sessions", "{count} 个会话"),
      tf("{tokens} tokens", "{tokens} tokens", { tokens: compactNumber(hour.tokens) }),
    ];
    if (hour.cost > 0) parts.push(`${hour.estimatedCost > 0 ? "≈" : ""}${money(hour.cost)}`);
    return parts.join(" · ");
  };

  const dayTooltip = (day: UsageDay) => {
    const parts = [day.day];
    if (hasRhythm()) parts.push(tp(day.sessions ?? 0, "{count} session", "{count} sessions", "{count} 个会话"));
    parts.push(tf("{tokens} tokens", "{tokens} tokens", { tokens: compactNumber(day.tokens) }));
    if (day.cost > 0) parts.push(`${(day.estimatedCost ?? 0) > 0 ? "≈" : ""}${money(day.cost)}`);
    return parts.join(" · ");
  };

  const chartTitle = () =>
    timeframe() === "today"
      ? tr("Today by hour", "今日分时")
      : timeframe() === "d7"
        ? tr("Last 7 days", "近 7 天")
        : timeframe() === "d30"
          ? tr("Last 30 days", "近 30 天")
          : tr("Daily activity", "每日趋势");

  const metricToggle = () => (
    <Segmented
      testID="usage-metric"
      optionTestID={(v) => `usage-metric-${v}`}
      compact={compactLayout()}
      value={effectiveMetric()}
      onChange={(v) => metric.set(v)}
      label={tr("Metric", "指标")}
      options={
        hasRhythm()
          ? [
              { value: "sessions" as const, label: tr("Sessions", "会话") },
              { value: "tokens" as const, label: tr("Tokens", "Tokens") },
              { value: "cost" as const, label: tr("Cost", "费用") },
            ]
          : [
              { value: "tokens" as const, label: tr("Tokens", "Tokens") },
              { value: "cost" as const, label: tr("Cost", "费用") },
            ]
      }
    />
  );

  return (
    <Page
      title={tr("Usage", "用量")}
      lead={tr("Session rhythm, tokens and cost across your saved sessions.", "已保存会话的活跃节奏、Token 与费用统计。")}
      action={
        <View class="flex-row items-center gap-2">
          <Segmented
            compact={compactLayout()}
            value={timeframe()}
            onChange={(v) => timeframe.set(v)}
            label={tr("Timeframe", "时间范围")}
            options={[
              { value: "today", label: tr("Today", "今日") },
              { value: "d7", label: tr("7d", "7 天") },
              { value: "d30", label: tr("30d", "30 天") },
              { value: "all", label: tr("All", "全部") },
            ]}
          />
          <IconButton icon="refresh" size="sm" label={tr("Re-scan saved sessions", "重新扫描已保存会话")} onPress={() => void refreshUsageStats()} />
        </View>
      }
    >
      <If when={!usageReady() && allEmpty()}>
        <View class="py-2" style={{ opacity: delayedFade() }}>
          <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Reading saved sessions…", "正在读取已保存会话的用量…")}</Text>
        </View>
      </If>
      <If when={usageReady() && empty()}>
        <View class="items-center py-2">
          <View class="w-full max-w-160">
            <SettingGroup>
              <View class="items-center gap-1 py-10">
                <View class="mb-2 size-11 items-center justify-center rounded-full bg-accent">
                  <Icon name="clock" size={20} tone="muted-foreground" />
                </View>
                <Text class={`${uiType("base")} font-medium text-foreground`}>
                  {timeframe() === "all" ? tr("No usage reported yet", "还没有上报的用量") : tr("No activity in this period", "该时段暂无用量记录")}
                </Text>
                <Text class={`text-center ${uiType("sm")} text-muted-foreground`}>
                  {tr("Run a session, then scan saved history to build the usage picture.", "运行会话后，重新扫描本地历史即可生成用量统计。")}
                </Text>
                <Button class="mt-3" label={tr("Re-scan", "重新扫描")} icon="refresh" size="sm" onPress={() => void refreshUsageStats()} />
              </View>
            </SettingGroup>
          </View>
        </View>
      </If>
      <If when={!empty()}>
        <View class="gap-6">
          <View class="flex-row gap-3">
            <Stat
              testID="usage-stat-sessions"
              label={tr("Sessions", "会话")}
              value={formatInteger(totals().sessions)}
              detail={sessionsDetail()}
              tooltip={sessionsTooltip()}
            />
            <Stat
              testID="usage-stat-tokens"
              label={tr("Tokens", "Tokens")}
              value={compactNumber(totals().total)}
              detail={tokensDetail()}
              tooltip={tokensTooltip()}
            />
            <Stat
              testID="usage-stat-cost"
              label={tr("Cost", "费用")}
              value={costValue()}
              detail={costDetail()}
              tooltip={costTooltip()}
            />
          </View>
          <If when={hasChart()}>
            <View testID="usage-chart" class="gap-1.5">
              <View class="flex-row items-center justify-between gap-2 px-1.5">
                <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} font-medium text-muted-foreground`} role="header">
                  {chartTitle()}
                </Text>
                {metricToggle()}
              </View>
              <View class={`${cardSurface()} px-4`}>
                <View class="gap-2 py-3">
                  <If
                    when={showHourlyChart()}
                    else={
                      <View class="gap-2">
                        <View class="h-20 flex-row items-end gap-1">
                          <Each of={chartDays()} key={(day) => day.day}>
                            {(day) => (
                              <View
                                class={`min-w-0 flex-1 rounded-sm corner-squircle ${dayValue(day()) > 0 ? "bg-primary" : "bg-input"}`}
                                style={{ height: dayValue(day()) > 0 ? `${Math.max(4, Math.round((dayValue(day()) / maxDay()) * 100))}%` : 3 }}
                                tooltip={tip(dayTooltip(day()), undefined, "top")}
                              />
                            )}
                          </Each>
                        </View>
                        <View class="flex-row items-center justify-between">
                          <Text class={`${uiType("2xs")} text-subtle`}>{chartDays()[0]?.day ?? ""}</Text>
                          <Text class={`${uiType("2xs")} text-subtle`}>{tr("today", "今天")}</Text>
                        </View>
                      </View>
                    }
                  >
                    <View class="gap-2">
                      <View class="h-20 flex-row items-end gap-1">
                        <Each of={slice().hourly ?? []} key={(hour) => String(hour.hour)}>
                          {(hour) => {
                            const future = () => hour().hour > (data().rhythm?.nowHour ?? 23);
                            const value = () => hourValue(hour());
                            return (
                              <View
                                testID={`usage-hour-${hour().hour}`}
                                class={`min-w-0 flex-1 rounded-sm corner-squircle ${future() ? "" : value() > 0 ? "bg-primary" : "bg-input"}`}
                                style={{
                                  height: future()
                                    ? 3
                                    : value() > 0
                                      ? `${Math.max(4, Math.round((value() / maxHour()) * 100))}%`
                                      : 3,
                                }}
                                tooltip={future() ? undefined : tip(hourTooltip(hour()), undefined, "top")}
                              />
                            );
                          }}
                        </Each>
                      </View>
                      <View class="flex-row">
                        {[0, 6, 12, 18].map((h) => (
                          <View class="min-w-0 flex-1">
                            <Text class={`${uiType("2xs")} tabular-nums text-subtle`}>{`${pad2(h)}:00`}</Text>
                          </View>
                        ))}
                      </View>
                    </View>
                  </If>
                </View>
              </View>
            </View>
          </If>
        </View>
      </If>
      <If when={displayedAgents().length > 0}>
        <View class="gap-1.5">
          <View class="flex-row items-center justify-between gap-2 px-1.5">
            <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} font-medium text-muted-foreground`} role="header">
              {tr("By agent", "按智能体")}
            </Text>
            <If when={!hasChart()}>{metricToggle()}</If>
          </View>
          <View class={`${cardSurface()} px-4`}>
            <Each of={displayedAgents()} key={(agent) => agent.agentId}>
              {(agent, index) => (
                <View>
                  <If when={index() > 0}>
                    <Rule />
                  </If>
                  <View class="gap-1.5 py-2.5">
                    <View class="flex-row items-center justify-between gap-4">
                      <View class="min-w-0 flex-1 flex-row items-center gap-2">
                        <AgentLogo id={agent().agentId} size={16} tone="muted-foreground" />
                        <Text class={`${uiType("base")} text-foreground`}>{agentName(agent().agentId)}</Text>
                        <Text class={`shrink truncate ${uiType("sm")} text-muted-foreground`}>
                          {effectiveMetric() === "sessions"
                            ? tf("{messages} msgs", "{messages} 消息", {
                                messages: compactNumber(agent().messages),
                              })
                            : tf("{sessions} sessions · {messages} msgs", "{sessions} 会话 · {messages} 消息", {
                                sessions: compactNumber(agent().sessions),
                                messages: compactNumber(agent().messages),
                              })}
                        </Text>
                      </View>
                      <Value text={effectiveMetric() === "sessions" ? formatInteger(agent().sessions) : figures(agent())} />
                    </View>
                    <View class="h-1 overflow-hidden rounded-full bg-input">
                      <View class="h-1 rounded-full bg-primary" style={{ width: `${agentShare(agent())}%` }} />
                    </View>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>
      <If when={effectiveMetric() !== "sessions" && silent().length > 0}>
        <Text class={`${uiType("sm")} text-subtle`}>
          {tf("No usage reported: {silentNames} ({silentSessions} sessions)", "未计入：{silentNames}（{silentSessions} 个会话）", {
            silentSessions: silentSessions(),
            silentNames: silentNames(),
          })}
        </Text>
      </If>
      <If when={sortedModels().length > 0}>
        <SettingGroup
          title={tr("By model", "按模型")}
          headerAccessory={
            <If when={effectiveMetric() === "sessions"}>
              <Text testID="usage-model-basis" class={`${uiType("xs")} text-subtle`}>
                {tr("Tokens", "Tokens")}
              </Text>
            </If>
          }
        >
          <Each of={sortedModels()} key={(m) => `${m.provider}·${m.model}`}>
            {(model, index) => (
              <View>
                <If when={index() > 0}>
                  <Rule />
                </If>
                <View class="gap-1.5 py-2.5">
                  <View class="flex-row items-center justify-between gap-4">
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class={`truncate ${uiType("base")} text-foreground`}>
                        {model().model === "default" ? tr("Default model", "默认模型") : model().model || tr("Unattributed", "未归属")}
                      </Text>
                      {model().provider ? (
                        <Text class={`truncate ${uiType("xs")} text-muted-foreground`}>{modelSubtitle(model())}</Text>
                      ) : null}
                    </View>
                    <Value text={figures(model())} hint={pricedAs(model())} />
                  </View>
                  <View class="h-1 overflow-hidden rounded-full bg-input">
                    <View class="h-1 rounded-full bg-primary" style={{ width: `${share(model(), modelMetric())}%` }} />
                  </View>
                </View>
              </View>
            )}
          </Each>
        </SettingGroup>
      </If>
    </Page>
  );
}

// ── Shortcuts ───────────────────────────────────────────────────────────────

/** One row of the cheat sheet: action on the left, physical keycaps on the right (stacks cleanly on narrow windows). */
function ShortcutRow(props: { entry: ResolvedShortcutEntry; isLast: boolean }) {
  const stacked = () =>
    compactLayout() && (isCompoundBinding(props.entry.binding) || countBindingCaps(props.entry.binding) > 3);
  const borderClass = () => (props.isLast ? "" : "border-b-[0.5px] border-hairline");
  return (
    <If
      when={stacked()}
      else={
        <View
          testID={`shortcut-row-${props.entry.id}`}
          class={`${uiMinHeight(38)} flex-row items-center justify-between gap-4 px-4 py-2 transition-colors duration-150 hover:bg-accent/45 ${borderClass()}`}
        >
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class={`${uiType("sm")} font-medium text-foreground`}>{props.entry.title}</Text>
            {props.entry.description ? (
              <Text class={`${uiType("2xs")} leading-snug text-muted-foreground`}>{props.entry.description}</Text>
            ) : null}
          </View>
          <KeyChord spec={props.entry.binding} class="shrink-0" />
        </View>
      }
    >
      <View
        testID={`shortcut-row-${props.entry.id}`}
        class={`${uiMinHeight(38)} gap-1.5 px-4 py-2.5 transition-colors duration-150 hover:bg-accent/45 ${borderClass()}`}
      >
        <View class="min-w-0 gap-0.5">
          <Text class={`${uiType("sm")} font-medium text-foreground`}>{props.entry.title}</Text>
          {props.entry.description ? (
            <Text class={`${uiType("2xs")} leading-snug text-muted-foreground`}>{props.entry.description}</Text>
          ) : null}
        </View>
        <KeyChord spec={props.entry.binding} align="start" />
      </View>
    </If>
  );
}

/** The keyboard's map of the app: searchable, grouped, platform-accurate physical keycaps. */
function ShortcutsPage(props: {
  searchQuery: () => string;
  setSearchQuery: (value: string) => void;
  group: () => ShortcutFilterId;
  setGroup: (value: ShortcutFilterId) => void;
}) {
  const isSearching = () => props.searchQuery().trim().length > 0;
  const sections = computed(() => {
    activeLanguage();
    return filterShortcutSections({
      query: props.searchQuery(),
      group: props.group(),
      ctx: { sendMode: sendMode() },
    });
  });
  const totalMatches = computed(() => sections().reduce((sum, sec) => sum + sec.items.length, 0));

  const onSearchChange = (value: string) => {
    const wasEmpty = props.searchQuery().trim().length === 0;
    props.setSearchQuery(value);
    if (wasEmpty && value.trim().length > 0 && props.group() !== "all") {
      props.setGroup("all");
    }
  };

  const clearAll = () => {
    props.setSearchQuery("");
    props.setGroup("all");
  };

  return (
    <Page title={tr("Shortcuts", "快捷键")} lead={tr("The keyboard's way around pipi.", "用键盘操作 pipi 的全部方式。")}>
      <View class="gap-2.5">
        <View class="relative w-full">
          <TextField
            testID="shortcuts-search"
            value={props.searchQuery()}
            onChange={onSearchChange}
            placeholder={tr("Search shortcuts or keys...", "搜索快捷键或按键…")}
            label={tr("Search shortcuts or keys...", "搜索快捷键或按键…")}
            class="w-full"
            inputClass={props.searchQuery().length > 0 ? "pl-8 pr-8" : "pl-8"}
            hintClass="left-8"
          />
          <View class="pointer-events-none absolute inset-y-0 left-2.5 justify-center">
            <Icon name="search" size={13} tone="subtle" />
          </View>
          <If when={props.searchQuery().length > 0}>
            <View class="absolute inset-y-0 right-2 justify-center">
              <BaseButton
                testID="shortcuts-search-clear"
                onPress={() => props.setSearchQuery("")}
                accessibilityLabel={tr("Clear search", "清空搜索")}
                class={`size-5 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Icon name="x" size={11} tone="muted-foreground" />
              </BaseButton>
            </View>
          </If>
        </View>
        <Scroll horizontal scrollbar={false} class="w-full" contentClass="flex-row items-center">
          <Segmented
            testID="shortcuts-group-filter"
            value={props.group()}
            options={shortcutFilterOptions()}
            onChange={(value) => props.setGroup(value)}
            label={tr("Shortcut groups", "快捷键分组")}
            optionTestID={(value) => `shortcuts-group-${value}`}
          />
        </Scroll>
      </View>

      <If when={isSearching() && totalMatches() > 0}>
        <Text testID="shortcuts-match-count" class={`-mt-3 px-1.5 ${uiType("2xs")} tabular-nums text-subtle`}>
          {tp(totalMatches(), "{count} matching shortcut", "{count} matching shortcuts", "找到 {count} 项匹配快捷键")}
        </Text>
      </If>

      <If
        when={sections().length > 0}
        else={
          <View testID="shortcuts-empty" class={`${cardSurface()} items-center gap-3 px-6 py-10`}>
            <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("No matching shortcuts", "没有匹配的快捷键")}</Text>
            <Button testID="shortcuts-clear-filter" label={tr("Clear filter", "清空筛选")} size="sm" onPress={clearAll} />
          </View>
        }
      >
        <View class="gap-5">
          <Each of={sections()} key={(sec) => sec.group.id}>
            {(sec) => (
              <View testID={`shortcuts-section-${sec().group.id}`} class="gap-1.5">
                <View class="flex-row items-center justify-between gap-2 px-1.5">
                  <Text class={`${uiType("sm")} font-medium text-muted-foreground`} role="header">
                    {sec().group.title()}
                  </Text>
                  <Text class={`${uiType("2xs")} tabular-nums text-subtle`}>{String(sec().items.length)}</Text>
                </View>
                <View class={`${cardSurface()} overflow-hidden`}>
                  <Each of={sec().items} key={(item) => item.id}>
                    {(item, index) => (
                      <ShortcutRow entry={item()} isLast={index() === sec().items.length - 1} />
                    )}
                  </Each>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
    </Page>
  );
}

/** What the Updates row in About says about the update checker right now. */
function updateStatus() {
  const s = appUpdate();
  switch (s.phase) {
    case "checking":
      return tr("Checking…", "检查中…");
    case "available":
      return tf("Version {version} is available", "发现新版本 {version}", {"version": s.update.version});
    case "downloading": {
      if (s.total && s.total > 0) {
        const percent = Math.min(100, Math.round((s.received / s.total) * 100));
        return tf("Downloading {version}… {percent}%", "正在下载 {version}… {percent}%", {"version": s.update.version, "percent": percent});
      }
      return tf("Downloading {version}…", "正在下载 {version}…", {"version": s.update.version});
    }
    case "ready":
      if (s.stagingOnQuit) {
        return tf("Preparing {version} to install when pipi quits…", "正在准备退出时安装 {version}…", { version: s.update.version });
      }
      if (s.stagedOnQuit) {
        return tf("Version {version} will install when pipi quits", "版本 {version} 将在退出 pipi 时安装", { version: s.update.version });
      }
      return tf("Version {version} is ready to install", "版本 {version} 已就绪", {"version": s.update.version});
    case "installing":
      return tf("Restarting pipi {v}", "正在重启 pipi {v}", {"v": s.update.version});
    default:
      return tr("Checked automatically while pipi runs", "pipi 运行时会自动检查");
  }
}

function MobileBetaPanel() {
  const code = signal("");
  const error = signal("");
  const busy = signal(false);
  const unlock = async () => {
    if (busy()) return;
    busy.set(true);
    const ok = await unlockMobileBeta(code());
    busy.set(false);
    if (!ok) {
      error.set(tr("That beta passcode is not correct.", "内测口令不正确。"));
      return;
    }
    error.set("");
    code.set("");
    pushDaemonConfig();
    toast("success", tr("Mobile Beta unlocked", "Mobile Beta 内测已解锁"));
  };
  return (
    <SettingGroup title={tr("Mobile Beta", "Mobile Beta 内测")}>
      <View class="gap-3 py-3" testID="mobile-beta-panel">
        <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
          {mobileBetaEnabled()
            ? tr("Mobile Beta is unlocked on this desktop. Devices, pairing and mesh controls are visible.", "此桌面已解锁 Mobile Beta，设备、配对与多端控制可见。")
            : tr("Enter the beta passcode to reveal Devices, pairing and mesh controls on this desktop.", "输入内测口令后，此桌面才会显示设备、配对与多端控制。")}
        </Text>
        <If
          when={mobileBetaEnabled()}
          else={
            <View class="gap-2.5">
              <TextField
                value={code()}
                onChange={(value) => {
                  code.set(value);
                  error.set("");
                }}
                onSubmit={() => void unlock()}
                label={tr("Mobile Beta passcode", "Mobile Beta 内测口令")}
                placeholder={tr("Beta passcode", "内测口令")}
                masked
              />
              <View class="flex-row items-center justify-end gap-2">
                <If when={error()}>
                  {(message) => <Text testID="mobile-beta-error" class={`mr-auto ${uiType("xs")} text-destructive`}>{message()}</Text>}
                </If>
                <Button testID="mobile-beta-unlock" label={busy() ? tr("Unlocking…", "解锁中…") : tr("Unlock", "解锁")} variant="primary" size="sm" disabled={!code().trim() || busy()} onPress={() => void unlock()} />
              </View>
            </View>
          }
        >
          <SettingRow
            title={tr("Mobile Beta", "Mobile Beta 内测")}
            description={mobileBetaSource() === "env" ? tr("Controlled by the PIPI_MOBILE_BETA environment variable.", "由 PIPI_MOBILE_BETA 环境变量控制。") : tr("Turning this off immediately stops remote access and hides every mesh control.", "关闭后会立即停止远程访问，并隐藏所有多端控制。")}
          >
            <Switch
              checked={mobileBetaEnabled()}
              disabled={mobileBetaSource() === "env"}
              label={tr("Mobile Beta", "Mobile Beta 内测")}
              onChange={(on) => {
                if (!on) void setMobileBetaEnabled(false).then(() => pushDaemonConfig());
              }}
            />
          </SettingRow>
        </If>
      </View>
    </SettingGroup>
  );
}

const ABOUT_STAR_CYCLE_MS = 3600;
const ABOUT_STAR_INPUT = [0, 0.12, 0.22, 0.32, 0.42, 0.55, 0.76, 1];

/** Test-only: hands the About star's phase value to Settings tests so reduced-motion, layer gating, and unmount cleanup are directly verifiable. */
let aboutStarProbe: ((phase: AnimatedValue) => void) | null = null;
export function _setAboutStarProbe(probe: ((phase: AnimatedValue) => void) | null) {
  aboutStarProbe = probe;
}

/** A playful, restrained compositor-driven twinkle beside the About GitHub row copy. */
export function AboutGitHubStar() {
  const layerActive = LayerActive();
  const phase = createAnimatedValue(0);
  aboutStarProbe?.(phase);
  const scale = phase.interpolate({
    inputRange: ABOUT_STAR_INPUT,
    outputRange: [1, 1, 1.12, 0.94, 1.06, 1, 1.02, 1],
  });
  const rotate = phase.interpolate({
    inputRange: ABOUT_STAR_INPUT,
    outputRange: ["0deg", "0deg", "-8deg", "6deg", "-3deg", "0deg", "0deg", "0deg"],
  });
  const opacity = phase.interpolate({
    inputRange: ABOUT_STAR_INPUT,
    outputRange: [1, 0.96, 1, 0.74, 1, 0.96, 0.9, 1],
  });
  const animated = () => !reduceMotion() && appForeground() && layerActive();

  effect(() => {
    if (!animated()) {
      void phase.stop();
      phase.set(0);
      return;
    }
    phase.set(0);
    const animation = Animated.keyframes(phase, {
      keyframes: [0, 1],
      duration: ABOUT_STAR_CYCLE_MS,
      easing: "linear",
      iterations: "infinite",
      frameRate: 24,
    });
    void animation.start();
    cleanup(() => animation.stop());
  });
  cleanup(() => void phase.stop());

  const size = () => uiIconSize(15);
  return (
    <View
      testID="about-github-star"
      accessibilityElementsHidden
      class="shrink-0 items-center justify-center"
      style={animated() ? { width: size(), height: size(), opacity, transform: [{ scale }, { rotate }] } : { width: size(), height: size() }}
    >
      <Icon name="star" size={size()} tone="warning" />
    </View>
  );
}

function About() {
  const versionTaps = signal(0);
  const betaPanelOpen = signal(false);
  const tapVersion = () => {
    const next = versionTaps() + 1;
    versionTaps.set(next >= 5 ? 0 : next);
    if (next >= 5) betaPanelOpen.set(true);
  };
  const processStatus = () => {
    const name = sidecarPhase().name;
    if (name === "ready") return tr("Running", "运行中");
    if (name === "starting") return tr("Starting", "启动中");
    return tr("Stopped", "已停止");
  };
  const updatePhase = () => appUpdate().phase;
  const updateInFlight = () => updatePhase() === "downloading" || updatePhase() === "ready" || updatePhase() === "installing";
  return (
    <Page
      title={tr("About", "关于")}
      lead={tr("Version, updates, and local engine status.", "版本信息、应用更新与本地引擎状态。")}
    >
      <View class={`relative items-center overflow-hidden ${cardSurface()} px-8 pb-8 pt-9`}>
        <StudioMat testID="about-studio-mat" pattern="dots" />
        <Image testID="about-app-icon" src={activeAppIconAsset()} class="size-[88px] rounded-[22px] corner-squircle" fadeDuration={0} accessibilityElementsHidden />
        <View class="mt-4 flex-row items-center gap-2">
          <Text class={`${uiType("2xl")} font-semibold tracking-tight text-foreground`}>pipi</Text>
          <View class="items-center justify-center">
            <InkTag testID="about-version" onPress={tapVersion} label={`v${manifest.version}`} />
          </View>
        </View>
        <Text class={`mt-1.5 text-center ${uiType("base")} text-foreground`}>
          {tr("A native control surface for the coding agents already on your machine.", "为你机器上已有的编码智能体打造的原生桌面控制台。")}
        </Text>
      </View>
      <SettingGroup>
        <SettingRow title={tr("Updates", "更新")} description={updateStatus()}>
          <View class="shrink-0 flex-row items-center gap-2">
            <If when={updateInFlight()}>
              <Button testID="about-update-view" label={tr("View", "查看")} size="sm" variant="ghost" onPress={openAppUpdateCard} />
            </If>
            <If when={updatePhase() === "ready"}>
              <Button testID="about-update-restart" label={tr("Restart", "重启")} size="sm" variant="primary" icon="refresh" onPress={() => void installAppUpdate()} />
            </If>
            <If when={!updateInFlight()}>
              <Button
                testID="about-update-check"
                label={tr("Check", "检查")}
                size="sm"
                disabled={updatePhase() === "checking"}
                onPress={() => void checkForAppUpdate(true)}
              />
            </If>
          </View>
        </SettingRow>
        <Rule />
        <SettingRow title={tr("Active engine", "当前引擎")}>
          <Value text={`${activeAgent().name} · ${processStatus()}`} />
        </SettingRow>
        <Rule />
        <SettingRow title={tr("Data directory", "数据目录")}>
          <PathValue path={backend().dataDir()} />
        </SettingRow>
        <Rule />
        <SettingRow title={tr("Support our open-source project", "支持我们的开源项目")} titleAccessory={<AboutGitHubStar />}>
          <Button
            testID="about-github"
            icon="github"
            label={tr("Explore on GitHub", "去 GitHub 看看")}
            size="sm"
            variant="secondary"
            onPress={() => void openUrl("https://github.com/blueberrycongee/pipi")}
          />
        </SettingRow>
      </SettingGroup>
      <If when={betaPanelOpen()}>
        <MobileBetaPanel />
      </If>
    </Page>
  );
}

/** The Linear-style way out of the full-canvas settings stage. */
function SettingsBackButton(props: { testID?: string }) {
  return (
    <BaseButton
      testID={props.testID ?? "settings-back"}
      onPress={leaveSettings}
      accessibilityLabel={tr("Back to pipi", "返回 pipi")}
      class={`mx-2.5 mb-2 h-8 flex-row items-center justify-between rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
    >
      <View class="flex-row items-center gap-1.5">
        <Icon name="arrowLeft" size={14} tone="foreground" />
        <Text class="text-[13px] font-medium text-foreground">{tr("Back", "返回")}</Text>
      </View>
      <Text class="text-[11px] text-subtle">Esc</Text>
    </BaseButton>
  );
}

interface SettingsSearchEntry {
  id: string;
  section: SettingsSection;
  label: () => string;
  keywords: string;
  visible?: () => boolean;
}

const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  {
    id: "app-updates",
    section: "general",
    label: () => tr("Automatic updates", "自动更新"),
    keywords: "update updates automatic download install quit version release 更新 自动更新 后台下载 退出安装 版本",
    visible: () => platform.desktop,
  },
  { id: "app-icon", section: "general", label: () => tr("App Icon", "应用图标"), keywords: "app icon dock taskbar logo classic obsidian cobalt emerald violet terracotta crimson amber matcha silver 应用图标 图标 程序坞 任务栏" },
  { id: "theme", section: "general", label: () => tr("Theme & appearance", "主题与外观"), keywords: "theme appearance light dark system 主题 外观 浅色 深色 跟随系统" },
  { id: "palette", section: "general", label: () => tr("Palette", "配色"), keywords: "palette color warm paper graphite nord tokyo night catppuccin 配色 暖纸 石墨 北欧 夜靛 柔雾" },
  { id: "accent", section: "general", label: () => tr("Accent color", "主题色"), keywords: "accent color cobalt frost violet rose terracotta emerald ink 强调色 主题色" },
  { id: "transcript-width", section: "general", label: () => tr("Transcript width", "对话栏宽"), keywords: "transcript width column narrow medium wide fill full 对话栏宽 栏宽 紧凑 标准 宽松 全宽" },
  { id: "language", section: "general", label: () => tr("Language", "语言"), keywords: "language locale english chinese japanese korean french german spanish 语言 中文 英文" },
  { id: "font-size", section: "general", label: () => tr("Font size", "字号"), keywords: "font size text interface body code reset 字号 字体 界面 正文 代码 恢复默认" },
  { id: "wallpaper", section: "general", label: () => tr("Background wallpaper", "背景壁纸"), keywords: "wallpaper background shader video folder shuffle 壁纸 背景 动态壁纸" },
  { id: "send-mode", section: "general", label: () => tr("Sending while running", "运行中发送方式"), keywords: "send enter steer queue interrupt composer 发送 打断 排队 输入框" },
  { id: "pip-coat", section: "general", label: () => tr("Pip appearance", "Pip 形象"), keywords: "pip coat mascot cat dog avatar 毛色 形象 吉祥物 猫 狗" },
  { id: "music", section: "general", label: () => tr("Listen along with music", "音乐陪听"), keywords: "music headphones listen companion 音乐 陪听 耳机", visible: () => platform.os === "macos" },
  { id: "docs-folder", section: "general", label: () => tr("Documents folder", "文档文件夹"), keywords: "documents notes markdown folder 文档 文件夹 笔记" },
  { id: "external-editor", section: "general", label: () => tr("External editor", "外部编辑器"), keywords: "external editor vscode cursor typora open 外部编辑器 编辑器" },
  { id: "agents", section: "agents", label: () => tr("Coding Agent Harnesses", "编码智能体引擎"), keywords: "agent engine harness pi claude codex gemini devin opencode cursor 智能体 引擎" },
  { id: "providers", section: "agents", label: () => tr("Providers & API keys", "服务商与 API 密钥"), keywords: "provider api key oauth anthropic openai models.json 服务商 密钥 登录" },
  { id: "acp-registry", section: "agents", label: () => tr("Custom ACP Agents", "自定义 ACP 智能体"), keywords: "acp registry custom stdio npx uvx 注册表 自定义" },
  { id: "permission-mode", section: "sessions", label: () => tr("Permission mode", "运行权限"), keywords: "permission approval auto full access runtime mode 权限 审批" },
  { id: "worktree", section: "sessions", label: () => tr("Git worktree isolation", "Git 工作树隔离"), keywords: "git worktree branch isolation 工作树 分支 隔离" },
  { id: "agent-collab", section: "sessions", label: () => tr("Let agents drive sessions", "允许智能体操作会话"), keywords: "agent session tools collaboration message scope 智能体协作 操作会话 发消息" },
  { id: "background", section: "sessions", label: () => tr("Keep running in the background", "后台继续运行"), keywords: "background daemon quit completely keep running 后台 守护进程 退出 完全退出" },
  { id: "developer-cli-mcp", section: "sessions", label: () => tr("CLI & MCP integration", "命令行与 MCP 集成"), keywords: "developer cli mcp command line install 开发者 命令行" },
  { id: "memory", section: "memory", label: () => tr("Memory", "记忆"), keywords: "memory super agent remember preference 记忆 偏好 跨对话" },
  { id: "devices", section: "devices", label: () => tr("Devices", "设备"), keywords: "devices phone mobile beta pair mesh remote 设备 手机 配对 远程", visible: () => mobileBetaEnabled() },
  { id: "archive", section: "archive", label: () => tr("Archive", "归档"), keywords: "archive auto inactive restore delete 归档 自动归档 恢复" },
  { id: "usage", section: "usage", label: () => tr("Usage", "用量"), keywords: "usage tokens cost daily model agent stats sessions hourly rhythm peak week month 用量 费用 统计 模型 会话 时段 节奏 本周 本月" },
  { id: "shortcuts", section: "shortcuts", label: () => tr("Shortcuts", "快捷键"), keywords: "shortcuts keyboard hotkey keymap mod cmd ctrl shift 快捷键 键盘 热键 速查" },
  { id: "about", section: "about", label: () => tr("About & updates", "关于与更新"), keywords: "about version update github data directory 关于 版本 更新 数据目录" },
];

const NAV_GROUPS: readonly { id: string; title?: () => string; sections: readonly SettingsSection[] }[] = [
  { id: "top", sections: ["general"] },
  { id: "work", title: () => tr("How pipi works", "工作方式"), sections: ["agents", "sessions", "memory"] },
  { id: "records", title: () => tr("Records & App", "记录与应用"), sections: ["devices", "archive", "usage", "shortcuts", "about"] },
];

/** The section nav inside the settings panel: semantic visual groups with instant bilingual search. */
function SettingsNav(props: {
  section: SettingsSection;
  backTestID?: string;
  searchQuery: () => string;
  setSearchQuery: (value: string) => void;
  focusSearchTick: () => number;
}) {
  const layerActive = LayerActive();
  const composing = signal(false);
  const searchHighlight = signal(0);
  const searchFocused = signal(false);
  let searchRef: InputRef | undefined;
  effect(() => {
    if (!layerActive()) {
      searchRef?.blur();
      searchFocused.set(false);
    }
  });
  let lastFocusTick = untracked(props.focusSearchTick);
  effect(() => {
    const tick = props.focusSearchTick();
    if (tick === lastFocusTick) return;
    lastFocusTick = tick;
    if (untracked(layerActive)) searchRef?.focus();
  });

  const sectionMap = computed(() => {
    const map = new Map<SettingsSection, { id: SettingsSection; label: () => string; icon: (typeof SECTIONS)[number]["icon"] }>();
    for (const s of SECTIONS) map.set(s.id, s);
    if (mobileBetaEnabled()) map.set("devices", { id: "devices", label: () => tr("Devices", "设备"), icon: "phone" });
    return map;
  });

  const agentsNeedsSetup = computed(() => {
    if (sidecarPhase().name === "failed") return true;
    const list = availableAgents();
    return list.length > 0 && !list.some((agent) => agent.available);
  });

  const hasAppUpdate = computed(() => {
    const phase = appUpdate().phase;
    return phase === "available" || phase === "ready";
  });

  const searchHits = computed(() => {
    const raw = props.searchQuery().trim().toLowerCase();
    if (!raw) return [];
    const terms = raw.split(/\s+/).filter(Boolean);
    const map = sectionMap();
    return SETTINGS_SEARCH_INDEX.filter((entry) => {
      if (entry.visible && !entry.visible()) return false;
      const sec = map.get(entry.section);
      if (!sec) return false;
      const haystack = `${entry.label()} ${sec.label()} ${entry.keywords}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  });

  const navigateTo = (target: SettingsSection) => {
    showSettings(target);
    props.setSearchQuery("");
    if (compactLayout()) settingsNavOpen.set(false);
  };

  const navBg = () => (hasWallpaperFrost() ? "bg-sidebar/75 dark:bg-sidebar/65" : "bg-sidebar");
  const isSearching = () => props.searchQuery().trim().length > 0;
  const navTopInset = () => {
    if (!platform.desktop) return Math.max(44, paneTopInset() + 36);
    if (platform.os === "macos") return 44;
    if (titleBarArea().left > 0) return effectiveTitleBarBottom();
    if (compactLayout()) return nonMacTitleBarTopPadding(12);
    return 12;
  };

  effect(() => {
    props.searchQuery();
    untracked(() => searchHighlight.set(0));
  });

  effect(() => {
    if (!isSearching() || !layerActive() || !searchFocused()) return;
    const move = (delta: number) => {
      const count = untracked(searchHits).length;
      if (!count) return;
      searchHighlight.update((index) => (index + delta + count) % count);
    };
    cleanup(keymap.bind({ up: () => move(-1), down: () => move(1) }, { when: "always", repeat: true }));
  });

  return (
    <View
      testID="settings-nav"
      class={
        compactLayout()
          ? `min-w-0 flex-1 ${navBg()}`
          : `w-[232px] shrink-0 border-r-[0.5px] border-hairline ${navBg()}`
      }
    >
      <View testID="settings-nav-titlebar" desktop={{ windowDrag: true }} class="shrink-0" style={{ paddingTop: navTopInset() }} />
      <SettingsBackButton testID={props.backTestID} />
      <View class="mx-2.5 mb-2.5 h-8 flex-row items-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-accent px-2.5 dark:bg-sunken/85">
        <Icon name="search" size={13} tone="subtle" />
        <View class="relative min-w-0 flex-1 justify-center">
          <Input
            ref={(el) => {
              searchRef = el ?? undefined;
            }}
            testID="settings-nav-search"
            value={props.searchQuery()}
            onChange={({ value }) => props.setSearchQuery(value)}
            onFocus={() => searchFocused.set(true)}
            onBlur={() => searchFocused.set(false)}
            onSubmit={() => {
              const hits = searchHits();
              const target = hits[searchHighlight()] ?? hits[0];
              if (target) navigateTo(target.section);
            }}
            onCompositionChange={({ composing: now }) => composing.set(now)}
            scrollbar={false}
            autoCorrect={false}
            autoCapitalize="none"
            accessibilityLabel={tr("Search settings", "搜索设置")}
            class={`h-7 w-full ${uiType("sm")} text-foreground caret-brand`}
          />
          <If when={props.searchQuery().length === 0 && !composing()}>
            <View class="pointer-events-none absolute inset-y-0 left-0 right-0 justify-center">
              <Text class={`truncate ${uiType("sm")} text-subtle`}>{tr("Search", "搜索")}</Text>
            </View>
          </If>
        </View>
        <If when={props.searchQuery().length > 0}>
          <BaseButton
            testID="settings-nav-search-clear"
            onPress={() => props.setSearchQuery("")}
            accessibilityLabel={tr("Clear search", "清空搜索")}
            class={`size-4 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <Icon name="x" size={10} tone="muted-foreground" />
          </BaseButton>
        </If>
      </View>

      <Scroll class="min-h-0 flex-1" contentClass="px-2 pb-4">
        <If
          when={isSearching()}
          else={
            <Tabs
              orientation="vertical"
              accessibilityLabel={tr("Settings sections", "设置分区")}
              class="gap-0.5"
            >
              {NAV_GROUPS.map((group) => {
                const items = () =>
                  group.sections
                    .map((id) => sectionMap().get(id))
                    .filter((item): item is NonNullable<typeof item> => Boolean(item));
                return (
                  <View class="gap-0.5">
                    {group.title ? (
                      <Text class="px-2.5 pb-1 pt-3 text-[11px] font-medium text-subtle" role="header">
                        {group.title()}
                      </Text>
                    ) : null}
                    <Each of={items()} key={(item) => item.id}>
                      {(item) => {
                        const active = () => props.section === item().id;
                        const warn = () => item().id === "agents" && agentsNeedsSetup();
                        const updateReady = () =>
                          (item().id === "about" && hasAppUpdate()) ||
                          (item().id === "agents" && availableCliUpdates().length > 0);
                        const subtitle = () =>
                          warn()
                            ? tr("Needs setup", "需要配置")
                            : updateReady()
                              ? tr("Update available", "有可用更新")
                              : undefined;
                        return (
                          <Tab
                            testID={`settings-nav-${item().id}`}
                            selected={active()}
                            onPress={() => {
                              showSettings(item().id);
                              if (compactLayout()) settingsNavOpen.set(false);
                            }}
                            class={`${uiMinHeight(32)} flex-row items-center gap-2 rounded-lg corner-squircle px-2.5 py-1 transition-colors duration-150 ${FOCUS_RING} selected:bg-accent hover:bg-accent/60`}
                          >
                            <Icon name={item().icon} size={uiIconSize(16)} tone={active() ? "foreground" : "muted-foreground"} />
                            <View class="min-w-0 flex-1">
                              <Text class={`truncate ${uiType("base")} transition-colors duration-150 ${active() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                                {item().label()}
                              </Text>
                              <If when={subtitle()}>
                                {(text) => (
                                  <Text class={`truncate text-[11px] ${warn() ? "text-warning" : "text-brand-text"}`}>
                                    {text()}
                                  </Text>
                                )}
                              </If>
                            </View>
                            <If when={warn()}>
                              <View class="size-4 shrink-0 items-center justify-center rounded-full bg-warning/15">
                                <Text class="text-[10px] font-semibold text-warning">!</Text>
                              </View>
                            </If>
                            <If when={updateReady()}>
                              <View class="size-2 shrink-0 rounded-full bg-brand" />
                            </If>
                          </Tab>
                        );
                      }}
                    </Each>
                  </View>
                );
              })}
            </Tabs>
          }
        >
          <View testID="settings-nav-search-results" class="gap-0.5">
            <If
              when={searchHits().length > 0}
              else={
                <View class="items-center px-3 py-8">
                  <Text class={`${uiType("sm")} text-subtle`}>{tr("No matching settings", "没有匹配的设置项")}</Text>
                </View>
              }
            >
              <Each of={searchHits()} key={(hit) => hit.id}>
                {(hit, index) => {
                  const sec = () => sectionMap().get(hit().section);
                  const highlighted = () => index() === searchHighlight();
                  return (
                    <BaseButton
                      testID={`settings-search-hit-${hit().id}`}
                      selected={highlighted()}
                      onPress={() => navigateTo(hit().section)}
                      class={`${uiMinHeight(36)} flex-row items-center gap-2 rounded-lg corner-squircle px-2.5 py-1.5 transition-colors duration-150 ${FOCUS_RING} selected:bg-accent hover:bg-accent`}
                    >
                      <If when={sec()}>
                        {(s) => <Icon name={s().icon} size={uiIconSize(14)} tone="muted-foreground" />}
                      </If>
                      <View class="min-w-0 flex-1">
                        <Text class={`truncate ${uiType("sm")} text-foreground`}>{hit().label()}</Text>
                        <If when={sec()}>
                          {(s) => <Text class="truncate text-[11px] text-subtle">{s().label()}</Text>}
                        </If>
                      </View>
                    </BaseButton>
                  );
                }}
              </Each>
            </If>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

type SettingsPaneId = SettingsSection | "providers";

const SETTINGS_FADE_MS = 150;
const EASE_OUT_QUINT: [number, number, number, number] = [0.22, 1, 0.36, 1];

/**
 * Settings takes over the whole window as a Linear-style two-column stage.
 * Visited sections stay alive in `ViewDeck`; once closed the stage itself is
 * hidden with `display: "none"` rather than unmounted, so a later open returns
 * without cold-remounting canvas-heavy panes.
 */
export function Settings() {
  const open = () => currentView().name === "settings";
  const parentActive = LayerActive();
  const layerActive = () => parentActive() && open();
  const navSearchQuery = signal("");
  const shortcutsSearchQuery = signal("");
  const shortcutsGroup = signal<ShortcutFilterId>("all");
  const searchFocusTick = signal(0);
  const shown = keepLast<Extract<AppView, { name: "settings" }>>(() => {
    const view = currentView();
    return view.name === "settings" ? view : undefined;
  });
  const section = (): SettingsSection => shown()?.section ?? "general";
  const focusedAgent = () => (section() === "agents" ? shown()?.agent : undefined);
  /** The agent whose own page is open inside Agents; one without a page unfolds in the list instead. */
  const pagedAgent = () => {
    const id = focusedAgent();
    const agent = id ? availableAgents().find((a) => a.id === id) : undefined;
    return agent && managesProviders(agent) ? agent : undefined;
  };
  const inlineAgent = () => (pagedAgent() ? undefined : focusedAgent());
  const heldAgent = keepLast(pagedAgent);
  const activePane = (): SettingsPaneId => (pagedAgent() ? "providers" : section() === "devices" && !mobileBetaEnabled() ? "general" : section());

  const panes: readonly { id: SettingsPaneId; render: () => JSX.Element }[] = [
    { id: "general", render: () => <General /> },
    { id: "agents", render: () => <AgentsPage focus={inlineAgent()} /> },
    {
      id: "providers",
      render: () => <If when={heldAgent()}>{(agent) => <AgentProvidersPage agent={agent()} />}</If>,
    },
    { id: "sessions", render: () => <SessionsPage /> },
    {
      id: "memory",
      render: () => (
        <Page
          title={tr("Memory", "记忆")}
          lead={tr("Things your Super Agents remember across conversations.", "Super Agent 在对话中为你记住的偏好与背景。")}
        >
          <AgentMemoryTab embedded active={() => open() && section() === "memory"} />
        </Page>
      ),
    },
    {
      id: "devices",
      render: () => (
        <If when={mobileBetaEnabled()}>
          <Page title={tr("Devices", "设备")} lead={tr("Drive this computer's agents from your phone.", "用手机操控这台电脑上的智能体。")}>
            <DevicesSettings />
          </Page>
        </If>
      ),
    },
    { id: "archive", render: () => <ArchivePage /> },
    { id: "usage", render: () => <Usage /> },
    {
      id: "shortcuts",
      render: () => (
        <ShortcutsPage
          searchQuery={shortcutsSearchQuery}
          setSearchQuery={(value) => shortcutsSearchQuery.set(value)}
          group={shortcutsGroup}
          setGroup={(value) => shortcutsGroup.set(value)}
        />
      ),
    },
    { id: "about", render: () => <About /> },
  ];

  const initiallyOpen = untracked(open);
  const entersOnMount = initiallyOpen && !untracked(reduceMotion);
  const awake = signal(initiallyOpen);
  const opacity = createAnimatedValue(initiallyOpen && !entersOnMount ? 1 : 0);
  let wasOpen = initiallyOpen;
  let enterOnMount = entersOnMount;
  let seq = 0;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    const isOpen = open();
    const entersNow = enterOnMount;
    enterOnMount = false;
    if (isOpen === wasOpen && !entersNow) return;
    wasOpen = isOpen;
    const mySeq = ++seq;
    const reduced = untracked(reduceMotion);
    untracked(() => {
      clearTimeout(exitTimer);
      exitTimer = undefined;
      void opacity.stop();
      if (isOpen) {
        if (reduced) {
          batch(() => {
            opacity.set(1);
            if (!awake()) awake.set(true);
          });
          return;
        }
        if (!awake()) {
          batch(() => {
            opacity.set(0);
            awake.set(true);
          });
        }
        void opacity.timing(1, { duration: SETTINGS_FADE_MS, easing: EASE_OUT_QUINT });
      } else {
        navSearchQuery.set("");
        shortcutsSearchQuery.set("");
        shortcutsGroup.set("all");
        if (reduced) {
          batch(() => {
            opacity.set(0);
            if (awake()) awake.set(false);
          });
          return;
        }
        void opacity.timing(0, { duration: SETTINGS_FADE_MS, easing: EASE_OUT_QUINT });
        exitTimer = setTimeout(() => {
          if (seq === mySeq) awake.set(false);
        }, SETTINGS_FADE_MS + 16);
      }
    });
  });

  cleanup(() => {
    clearTimeout(exitTimer);
    void opacity.stop();
  });

  // Opening the stage refreshes any CLI-written Mobile Beta flag (and on a phone opens the section list for General, or lands straight on deep-linked sections like Shortcuts).
  effect(() => {
    if (!open()) return;
    if (compactLayout()) untracked(() => settingsNavOpen.set(section() === "general"));
    void reloadMobileBeta().then((changed) => {
      if (changed) pushDaemonConfig();
    });
  });

  // Focus loop: entering Settings focuses the nav search field (except when landing on an agent subpage,
  // Shortcuts, or touch/compact nav-hidden layouts); leaving Settings returns focus to the active pane.
  let wasOpenForFocus = false;
  let openFocusTimer: ReturnType<typeof setTimeout> | undefined;
  let closeFocusScheduled = false;
  effect(() => {
    const isOpen = open();
    if (isOpen === wasOpenForFocus) return;
    wasOpenForFocus = isOpen;
    untracked(() => {
      clearTimeout(openFocusTimer);
      openFocusTimer = undefined;
      if (isOpen) {
        closeFocusScheduled = false;
        if (!isTouchLayout() && (!compactLayout() || settingsNavOpen()) && !pagedAgent() && section() !== "shortcuts") {
          openFocusTimer = setTimeout(() => {
            openFocusTimer = undefined;
            if (
              untracked(open) &&
              !untracked(isTouchLayout) &&
              (!untracked(compactLayout) || untracked(settingsNavOpen)) &&
              !untracked(pagedAgent) &&
              untracked(section) !== "shortcuts"
            ) {
              searchFocusTick.update((n) => n + 1);
            }
          }, 0);
        }
      } else {
        closeFocusScheduled = true;
        queueMicrotask(() => {
          if (!closeFocusScheduled) return;
          closeFocusScheduled = false;
          if (
            untracked(isStageView) ||
            untracked(isPaletteOpen) ||
            untracked(isCompareOpen) ||
            untracked(createSheetOpen) ||
            untracked(pendingDialog)
          ) {
            return;
          }
          focusPaneSurface(untracked(isSplitOpen) ? untracked(focusedPane) : "primary");
        });
      }
    });
  });
  cleanup(() => {
    clearTimeout(openFocusTimer);
    closeFocusScheduled = false;
  });

  const escapeSettings = () => {
    if (section() === "shortcuts" && shortcutsSearchQuery().length > 0) {
      shortcutsSearchQuery.set("");
      return;
    }
    if (navSearchQuery().length > 0) {
      navSearchQuery.set("");
      return;
    }
    if (pagedAgent()) showSettings("agents");
    else leaveSettings();
  };

  const contentSurface = () =>
    hasWallpaperFrost() ? "bg-sunken/30 dark:bg-transparent" : "bg-sunken dark:bg-background";

  return (
    <View
      testID="settings-modal"
      class={`absolute inset-0 z-[25] flex-row ${stageCanvasClass()}${open() ? "" : " pointer-events-none"}`}
      style={{ ...stageCanvasStyle(), opacity, ...(awake() ? {} : { display: "none" as const }) }}
    >
      <If when={open()}>
        <Overlay onCancel={escapeSettings} class="pointer-events-none" />
      </If>
      <View
        testID="settings-modal-panel"
        role="dialog"
        accessibilityLabel={tr("Settings", "设置")}
        class="min-h-0 min-w-0 flex-1 flex-row"
      >
        <LayerActive.Provider value={layerActive}>
          <If when={!compactLayout() || settingsNavOpen()}>
            <SettingsNav
              section={section()}
              searchQuery={navSearchQuery}
              setSearchQuery={(value) => navSearchQuery.set(value)}
              focusSearchTick={searchFocusTick}
              // Providers owns the legacy `settings-back`; duplicate pressable ids are ambiguous to tests.
              backTestID={!compactLayout() && pagedAgent() ? "settings-home-back" : "settings-back"}
            />
          </If>
          <View
            class={`min-h-0 min-w-0 flex-1 flex-col ${contentSurface()}`}
            style={compactLayout() && settingsNavOpen() ? { display: "none" } : undefined}
          >
            <View
              testID="settings-content-titlebar"
              desktop={{ windowDrag: true }}
              class="shrink-0"
              style={{ height: Math.max(40, nonMacTitleBarHeight()) }}
            />
            <ViewDeck active={activePane()} panes={panes} />
          </View>
        </LayerActive.Provider>
      </View>
    </View>
  );
}
