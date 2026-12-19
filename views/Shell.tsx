import { cleanup, computed, effect, keymap, platform, signal, untracked, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { Application, currentWindow, isAvailable, Menu, Window, type WindowRef } from "nsh/desktop";
import { activeLanguage, tr, tf } from "../lib/i18n";
import { bindWindow, compactLayout, nativeTitleBarHeight, SHEET_INSET, trafficLightsOffset } from "../lib/layout";
import { observeWindowResizeBursts } from "../lib/resize";
import { DYNAMIC_WALLPAPER_ENABLED } from "../lib/wallpaper";
import {
  activeDaemonSessionCount,
  activePersonaId,
  closePersonaInspector,
  flushBufferedPersonaSends,
  canArchiveCurrentSession,
  cancelPendingDialog,
  cancelRenaming,
  chooseWorkspace,
  compactNow,
  currentView,
  exportHtml,
  focusComposer,
  hasLiveDaemonForQuit,
  isCurrentSessionArchived,
  isCompareOpen,
  isPaletteOpen,
  isPersonaSession,
  isStageView,
  isBashRunning,
  isRunning,
  isRenaming,
  canStop,
  isStopping,
  leaveSettings,
  openAgentSpace,
  openPersonaInspector,
  pendingDialog,
  personaInspector,
  randomWallpaper,
  restartPi,
  setCompareOpen,
  setPaletteOpen,
  showChat,
  showSettings,
  shutdownDaemonIfIdleOnQuit,
  shutdownDaemonNowOnQuit,
  stop,
  stopAllDaemonSessions,
  toggleArchiveCurrentSession,
} from "../store/app";
import { isOnboardingOpen } from "../store/onboarding";
import { appUpdateVisible } from "../store/update";
import { pipLongPressTarget, pipMessageMenu, pipReplyTarget } from "../store/pip-interactions";
import {
  cycleSidebar,
  recordPaletteVisit,
  runInBackground,
  flushPrefsNow,
  sidebarOpen,
  sidebarRail,
  toggleSidebarHidden,
} from "../store/prefs";
import { flushDocs, refreshNotes, revealDoc, syncDocs } from "../store/docs";
import {
  cancelSplitDrag,
  endSplitDrag,
  focusedPane,
  focusPane,
  focusPaneSurface,
  isSplitOpen,
  moveSplitDrag,
  splitDrag,
  splitSide,
  splitTarget,
  toggleSplitView,
  type FocusedPane,
} from "../store/split";
import {
  activeTabId,
  closeTab,
  closedTabStack,
  cycleTab,
  draftToDoc,
  newDocTab,
  openNewSessionTab,
  openTabs,
  pickDocTab,
  reopenClosedTab,
  saveDocAs,
  selectTabAtIndex,
} from "../store/tabs";
import { appForeground, LazyMount } from "../ui/motion";
import { isZoomOpen, ZoomLayer } from "../ui/Zoom";
import { CompareDialog } from "./AgentPicker";
import { AgentSettingsTab, isAgentInspectorEditing } from "./AgentSettingsTab";
import { AgentSpace, toggleAgentSpaceHere } from "./AgentSpace";
import { AutomationsStage } from "./AutomationsStage";
import { Onboarding } from "./Onboarding";
import { Chat } from "./Chat";
import { isRightInspectorOverlayOpen, RightInspector, RightInspectorOverlayHost } from "./RightInspector";
import { mobileBetaEnabled } from "../store/mobile-beta";
import { pendingAccessRequest } from "../store/remote-access";
import { AccessRequestDialog } from "./Devices";
import { DocDeck, notifyDocPointerUp } from "./DocEditor";
import { closeFind, openFind, setFindEscapeBlocked, type FindTarget } from "./FindBar";
import { GroupDeck } from "./GroupDeck";
import { ExtensionDialog, hasFormTakeover, hasInlinePrompt, hasStreamForm } from "./ExtensionDialog";
import { PersonaBirthLayer } from "./PersonaBirthLayer";
import { CreateSheet } from "./CreateSheet";
import { createSheetOpen } from "./create-sheet";
import { Palette } from "./Palette";
import { closeAnyEditHistory, setEditHistoryEscapeBlocker } from "./pip-edit-history";
import { isSettingsNavOpen, setSettingsNavOpen, Settings } from "./Settings";
import { notifySidebarPointerMove, notifySidebarPointerUp } from "./Sidebar";
import { SidebarSplit, sidebarGlassProbe } from "./SidebarSplit";
import {
  canStopSplit,
  isSplitSashDragging,
  isSplitStopping,
  notifySplitSashMove,
  notifySplitSashUp,
  SplitDropOverlay,
  SplitPane,
  SplitResizeSash,
  stopSplit,
} from "./SplitPane";
import { notifySessionPillPointerMove, notifySessionPillPointerUp } from "./SessionPill";
import { CompactMobileChrome } from "./TopChrome";
import { Toasts } from "./Toasts";
import { AgentUpdateCard } from "./AgentUpdateCard";
import { UpdateCard } from "./UpdateCard";
import {
  isWallpaperAdjustOpen,
  notifyWallpaperClick,
  notifyWallpaperPointerLeave,
  notifyWallpaperPointerMove,
  WallpaperAdjustDialog,
} from "./Wallpaper";

export { sidebarGlassProbe };

const toggleSettings = () => (currentView().name === "settings" ? leaveSettings() : showSettings());

const coversPalette = () => appUpdateVisible() || isOnboardingOpen() || isZoomOpen() || isWallpaperAdjustOpen();
let paletteVisit = 0;
function togglePalette() {
  if (isPaletteOpen()) return setPaletteOpen(false);
  const win = activeMainWindow()?.state();
  const visible = appForeground() && win?.visible !== false && !win?.minimized && win?.focused !== false;
  const modal = pendingDialog() && !hasInlinePrompt() && !hasFormTakeover() && !hasStreamForm();
  const covered = coversPalette() || modal || (mobileBetaEnabled() && pendingAccessRequest());
  paletteVisit = visible && !covered ? recordPaletteVisit() : 0;
  setPaletteOpen(true);
}

/** Opens or toggles Settings directly on the Keyboard Shortcuts page (also closes Palette if open). */
function toggleShortcuts() {
  const view = currentView();
  if (view.name === "settings" && view.section === "shortcuts" && (!compactLayout() || !isSettingsNavOpen())) {
    leaveSettings();
    return;
  }
  setPaletteOpen(false);
  showSettings("shortcuts");
  if (compactLayout()) setSettingsNavOpen(false);
}

const splitStopFocused = computed(() => isSplitOpen() && focusedPane() === "split");
const canStopFocused = computed(() => {
  if (isStageView()) return false;
  if (splitStopFocused()) return canStopSplit();
  return currentView().name === "chat" && canStop();
});
const isStoppingFocused = computed(() => {
  if (isStageView()) return false;
  if (splitStopFocused()) return isSplitStopping();
  return currentView().name === "chat" && isStopping();
});
function stopFocused() {
  if (isStageView()) return;
  if (splitStopFocused()) {
    if (canStopSplit()) void stopSplit();
    return;
  }
  if (currentView().name === "chat" && canStop()) void stop();
}

/** True when a Markdown document or `PERSONA.md` editor owns `⌘B` for Bold rather than toggling the sidebar. */
const editorOwnsModB = computed(() => {
  const view = currentView().name;
  if (view === "agent-space") return true;
  if (isStageView()) return false;
  if (isSplitOpen() && focusedPane() === "split") {
    return splitTarget()?.kind === "doc";
  }
  return view === "doc";
});

/** True when an upper modal, overlay, or full-stage view blocks starting Find-in-Conversation. */
const findBlockedByOverlay = computed(() =>
  Boolean(
    coversPalette() ||
    isPaletteOpen() ||
    isCompareOpen() ||
    createSheetOpen() ||
    pendingDialog() ||
    isStageView() ||
    splitDrag() ||
    isRightInspectorOverlayOpen(),
  ),
);

/** Active conversation surface eligible for `⌘F` Find-in-Conversation (never `doc`, leaving `RichEditor` untouched). */
const focusedFindTarget = computed<FindTarget | undefined>(() => {
  if (findBlockedByOverlay()) return undefined;
  if (isSplitOpen() && focusedPane() === "split") {
    const kind = splitTarget()?.kind;
    if (kind === "chat") return "split-chat";
    if (kind === "group") return "split-group";
    return undefined;
  }
  const view = currentView().name;
  if (view === "chat") return "primary-chat";
  if (view === "group") return "primary-group";
  return undefined;
});

const canFindInConversation = computed(() => focusedFindTarget() !== undefined);

function openFocusedFindBar() {
  const target = untracked(focusedFindTarget);
  if (!target) return;
  openFind(target);
}

function closeFocusedFindBar(): boolean {
  const target = untracked(focusedFindTarget);
  return target ? closeFind(target) : false;
}

setEditHistoryEscapeBlocker(() => Boolean(
  splitDrag() || appUpdateVisible() || isOnboardingOpen() || isPaletteOpen() || isCompareOpen() || createSheetOpen() || isZoomOpen() || isWallpaperAdjustOpen() || pendingDialog() || isRenaming() || isStageView() || pipMessageMenu() || pipReplyTarget() || pipLongPressTarget(),
));

setFindEscapeBlocked(() => Boolean(
  splitDrag() || appUpdateVisible() || isOnboardingOpen() || isPaletteOpen() || isCompareOpen() || createSheetOpen() || isZoomOpen() || isWallpaperAdjustOpen() || pendingDialog() || isRenaming() || isStageView() || pipMessageMenu() || pipReplyTarget() || pipLongPressTarget() || personaInspector().open || isRightInspectorOverlayOpen(),
));

/** Escape leaves what is on top: a dialog or inline prompt closes itself; then settings or sub-agent inspection; then find; then the run stops. */
function escape() {
  if (appUpdateVisible() || isOnboardingOpen()) return;
  if (splitDrag()) return cancelSplitDrag();
  if (isPaletteOpen() || isCompareOpen() || createSheetOpen() || isZoomOpen() || isWallpaperAdjustOpen()) return;
  if (pendingDialog()) {
    if (hasInlinePrompt()) cancelPendingDialog();
    return;
  }
  if (isRenaming()) return cancelRenaming();
  if (
    currentView().name === "settings" ||
    currentView().name === "agent-space" ||
    currentView().name === "automations" ||
    currentView().name === "create" ||
    currentView().name === "compare"
  ) {
    return;
  }
  if (pipMessageMenu() || pipReplyTarget() || pipLongPressTarget()) return;
  if (personaInspector().open) return;
  if (closeAnyEditHistory()) return;
  if (closeFocusedFindBar()) return;
  if (splitStopFocused()) {
    if (canStopSplit()) void stopSplit();
    return;
  }
  if (currentView().name === "chat" && canStop()) {
    void stop();
    return;
  }
}

let mainWindow: WindowRef | null = null;
let exitPrompting = false;

const activeMainWindow = () => mainWindow ?? (isAvailable ? Window.get("main") : null);

function showMainWindow() {
  const win = activeMainWindow();
  if (!win) return;
  win.show();
  win.focus();
}

function ensureMainWindowVisible() {
  const win = activeMainWindow();
  if (win && win.state()?.visible === false) {
    win.show();
    win.focus();
  }
}

async function flushDocsSafely() {
  await Promise.all([flushDocs().catch(() => undefined), flushPrefsNow().catch(() => undefined)]);
}

/**
 * Closing the main window:
 * - On macOS, a single-window app hides its window instead of tearing down its
 *   content tree, so Dock/Finder `reopen` restores the live UI state instantly
 *   while active sessions continue uninterrupted.
 * - On Windows and Linux, closing the last window exits the app, so we run the
 *   same running-session confirmation as Quit before closing.
 */
async function handleWindowClose() {
  flushBufferedPersonaSends();
  if (platform.os === "macos") {
    if (exitPrompting) return;
    await flushDocsSafely();
    if (exitPrompting) return;
    activeMainWindow()?.hide();
    return;
  }
  await confirmExit("close");
}

function runningSessionCount(): number {
  const daemonCount = activeDaemonSessionCount();
  return daemonCount > 0 ? daemonCount : isRunning() || isBashRunning() ? 1 : 0;
}

async function stopAllDaemonSessionsBounded() {
  await Promise.race([
    stopAllDaemonSessions(),
    new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

const completeQuitShortcut = () => (platform.os === "macos" ? "mod+alt+q" : "mod+shift+q");

async function confirmExit(how: "quit" | "close") {
  flushBufferedPersonaSends();
  if (exitPrompting) {
    showMainWindow();
    return;
  }
  const count = runningSessionCount();
  if (runInBackground() || count === 0) {
    exitPrompting = true;
    try {
      await flushDocsSafely();
      if (!runInBackground()) await shutdownDaemonIfIdleOnQuit();
      if (how === "quit") Application.quit();
      else activeMainWindow()?.close();
    } finally {
      exitPrompting = false;
    }
    return;
  }
  exitPrompting = true;
  let approved = false;
  try {
    // Ensure the confirmation dialog is visible if Quit was triggered from the
    // Dock or menu bar while the main window was hidden or minimized.
    ensureMainWindowVisible();
    const { action } = await AlertDialog.show({
      title:
        count === 1
          ? tr("1 session is still running.", "仍有 1 个会话正在运行。")
          : tf("{count} sessions are still running.", "仍有 {count} 个会话正在运行。", {"count": count}),
      description: tr(
        "Keep them running in the background this time so you can come back later, or stop them now.",
        "本次让它们在后台继续运行以便稍后回来查看，或立即全部停止。",
      ),
      actions: [
        { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
        { label: tr("Stop All & Quit", "停止并退出"), role: "destructive", id: "stop" },
        { label: tr("Keep Running This Time", "本次保留后台"), id: "background" },
      ],
    });
    if (action === "stop") {
      await stopAllDaemonSessionsBounded();
    } else if (action !== "background") {
      return;
    }
    approved = true;
    await flushDocsSafely();
    if (action === "stop" && !runInBackground()) await shutdownDaemonIfIdleOnQuit();
    if (how === "quit") Application.quit();
    else activeMainWindow()?.close();
  } finally {
    exitPrompting = false;
    if (how === "quit" && !approved) Application.cancelQuitRequest();
  }
}

async function confirmCompleteQuit() {
  flushBufferedPersonaSends();
  if (exitPrompting) {
    showMainWindow();
    return;
  }
  exitPrompting = true;
  try {
    const promptCompleteQuit = async (count: number): Promise<boolean> => {
      ensureMainWindowVisible();
      const { action } = await AlertDialog.show({
        title:
          count > 0
            ? count === 1
              ? tr("Stop 1 running session and quit pipi completely?", "停止正在运行的 1 个会话并完全退出 pipi？")
              : tf("Stop {count} running sessions and quit pipi completely?", "停止正在运行的 {count} 个会话并完全退出 pipi？", {"count": count})
            : tr("Quit pipi completely?", "完全退出 pipi？"),
        description:
          count > 0
            ? tr(
                "The background service, running sessions, and active automations will all stop.",
                "后台服务、运行中的会话及自动化监控将一并关闭。",
              )
            : tr(
                "This stops the background service along with any background tasks and automations.",
                "将关闭后台服务，并停止所有后台任务与自动化监控。",
              ),
        actions: [
          { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
          { label: tr("Quit Completely", "完全退出"), role: "destructive", id: "quit" },
        ],
      });
      if (action !== "quit") return false;
      if (count > 0) await stopAllDaemonSessionsBounded();
      return true;
    };

    const initialCount = runningSessionCount();
    let confirmed = false;
    if (initialCount > 0 || hasLiveDaemonForQuit()) {
      if (!(await promptCompleteQuit(initialCount))) return;
      confirmed = true;
    }
    await flushDocsSafely();
    if (!confirmed) {
      const afterFlushCount = runningSessionCount();
      if (afterFlushCount === 0 && !hasLiveDaemonForQuit()) {
        Application.quit();
        return;
      }
      if (!(await promptCompleteQuit(afterFlushCount))) return;
    }
    for (;;) {
      const outcome = await shutdownDaemonNowOnQuit();
      if (outcome === "stopped" || outcome === "no_daemon") {
        Application.quit();
        return;
      }
      ensureMainWindowVisible();
      const { action } = await AlertDialog.show({
        title: tr("The background service did not stop in time.", "后台服务未能及时关闭。"),
        description: tr(
          "Retry stopping the background service, or quit only the window while leaving it running.",
          "可以重试关闭后台服务，或仅退出当前界面并让后台服务继续运行。",
        ),
        actions: [
          { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
          { label: tr("Quit Window Only", "仅退出界面"), role: "destructive", id: "window-only" },
          { label: tr("Retry", "重试"), id: "retry" },
        ],
      });
      if (action === "retry") continue;
      if (action === "window-only") Application.quit();
      return;
    }
  } finally {
    exitPrompting = false;
  }
}

/** ⌘W's target: the front tab while there are several, the window when the strip holds only one. */
function closeTabOrWindow() {
  const win = activeMainWindow();
  if (win && win.state()?.visible === false) return;
  const id = activeTabId();
  if (openTabs().length > 1) {
    if (id) void closeTab(id);
    else showChat();
    return;
  }
  void handleWindowClose();
}

/** ⌘L: jump back to chat and focus the composer; if the strip only holds documents, open a chat tab beside them instead of replacing the doc. */
function focusMessage() {
  if (currentView().name === "doc" && !openTabs().some((t) => t.kind === "chat")) {
    void openNewSessionTab({ newTab: true });
  } else {
    showChat();
  }
  focusComposer();
}

/** ⌘⌥← / ⌘⌥→: move focus to the physical left or right pane while split view is open. */
function focusSplitDirection(dir: "left" | "right") {
  if (!isSplitOpen() || isStageView() || isPaletteOpen() || isCompareOpen() || createSheetOpen() || pendingDialog()) return;
  const targetPane: FocusedPane = splitSide() === dir ? "split" : "primary";
  focusPane(targetPane);
  focusPaneSurface(targetPane);
}

/** The application menu: every command has a place in it, and its shortcut lives here. */
let applicationMenuInstallCount = 0;
/** Test/perf probe: how many times this process handed a newly built menu to the platform. */
export const applicationMenuInstalls = () => applicationMenuInstallCount;
/** Test/perf probe: structural signatures handed to the platform, in order. */
export const applicationMenuInstallLog: string[] = [];

function applicationMenu() {
  applicationMenuInstallCount++;
  const severalTabs = openTabs().length > 1;
  const bindModB = !editorOwnsModB();
  const canFind = canFindInConversation();
  Menu.setApplicationMenu([
    {
      label: "pipi",
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: tr("Settings…", "设置…"),
          shortcut: "mod+,",
          onSelect: () => {
            ensureMainWindowVisible();
            toggleSettings();
          },
        },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "showAll" },
        { type: "separator" },
        { role: "quit" },
        {
          label: tr("Quit pipi Completely", "完全退出 pipi"),
          shortcut: completeQuitShortcut(),
          onSelect: () => void confirmCompleteQuit(),
        },
      ],
    },
    {
      label: tr("File", "文件"),
      submenu: [
        {
          label: tr("New Tab", "新建标签页"),
          shortcut: "mod+t",
          onSelect: () => {
            ensureMainWindowVisible();
            void openNewSessionTab({ newTab: true });
          },
        },
        {
          label: tr("New Session", "新建会话"),
          shortcut: "mod+n",
          onSelect: () => {
            ensureMainWindowVisible();
            void openNewSessionTab({ newTab: false });
          },
        },
        {
          label: tr("New Document", "新建文档"),
          shortcut: "mod+shift+n",
          onSelect: () => {
            ensureMainWindowVisible();
            void newDocTab();
          },
        },
        {
          label: tr("Continue Draft in a Document", "在文档中继续写"),
          shortcut: "mod+e",
          disabled: currentView().name !== "chat",
          onSelect: () => {
            ensureMainWindowVisible();
            void draftToDoc();
          },
        },
        {
          label: tr("Open Markdown File…", "打开 Markdown 文件…"),
          onSelect: () => {
            ensureMainWindowVisible();
            void pickDocTab();
          },
        },
        {
          label: tr("Save Document As…", "文档另存为…"),
          disabled: currentView().name !== "doc",
          onSelect: () => {
            const v = currentView();
            if (v.name === "doc") void saveDocAs(v.docId);
          },
        },
        {
          label: platform.os === "macos" ? tr("Show Document in Finder", "在访达中显示文档") : tr("Show Document in File Manager", "在文件管理器中显示文档"),
          disabled: currentView().name !== "doc",
          onSelect: () => {
            const v = currentView();
            if (v.name === "doc") void revealDoc(v.docId);
          },
        },
        {
          label: tr("Add Project Folder…", "添加项目文件夹…"),
          shortcut: "mod+o",
          onSelect: () => {
            ensureMainWindowVisible();
            void chooseWorkspace();
          },
        },
        {
          label: tr("Reopen Closed Tab", "重新打开关闭的标签页"),
          shortcut: "mod+shift+t",
          disabled: closedTabStack().length === 0,
          onSelect: () => {
            ensureMainWindowVisible();
            reopenClosedTab();
          },
        },
        { type: "separator" },
        { label: tr("Export as HTML", "导出为 HTML"), onSelect: () => void exportHtml() },
        { type: "separator" },
        severalTabs
          ? { label: tr("Close Tab", "关闭标签页"), shortcut: "mod+w", onSelect: () => void closeTabOrWindow() }
          : { role: "close" },
      ],
    },
    {
      label: tr("Edit", "编辑"),
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
        { type: "separator" },
        {
          label: tr("Find in Conversation…", "在对话中查找…"),
          ...(canFind ? { shortcut: "mod+f" } : {}),
          disabled: !canFind,
          onSelect: () => {
            ensureMainWindowVisible();
            if (canFindInConversation()) openFocusedFindBar();
          },
        },
      ],
    },
    {
      label: tr("View", "视图"),
      submenu: [
        {
          label: tr("Command Palette…", "命令面板…"),
          shortcut: "mod+k",
          onSelect: () => {
            ensureMainWindowVisible();
            togglePalette();
          },
        },
        {
          label: tr("Keyboard Shortcuts", "快捷键速查"),
          shortcut: "mod+/",
          onSelect: () => {
            ensureMainWindowVisible();
            toggleShortcuts();
          },
        },
        {
          label: !sidebarOpen()
            ? tr("Show Sidebar", "显示侧边栏")
            : sidebarRail()
              ? tr("Expand Sidebar", "展开侧边栏")
              : tr("Compact Sidebar", "收窄侧边栏"),
          ...(bindModB ? { shortcut: "mod+b" } : {}),
          onSelect: bindModB ? () => { if (!editorOwnsModB()) cycleSidebar(); } : cycleSidebar,
        },
        {
          label: sidebarOpen() ? tr("Hide Sidebar", "隐藏侧边栏") : tr("Restore Sidebar", "恢复侧边栏"),
          shortcut: "mod+shift+b",
          onSelect: toggleSidebarHidden,
        },
        {
          label: isSplitOpen() ? tr("Close Split View", "关闭分屏") : tr("Split View", "分屏对话"),
          shortcut: "mod+\\",
          onSelect: () => toggleSplitView("right"),
        },
        {
          label: tr("Focus Left Pane", "聚焦左侧分屏"),
          shortcut: "mod+alt+left",
          disabled: !isSplitOpen(),
          onSelect: () => {
            ensureMainWindowVisible();
            focusSplitDirection("left");
          },
        },
        {
          label: tr("Focus Right Pane", "聚焦右侧分屏"),
          shortcut: "mod+alt+right",
          disabled: !isSplitOpen(),
          onSelect: () => {
            ensureMainWindowVisible();
            focusSplitDirection("right");
          },
        },
        { label: tr("Super Agent Details", "Super Agent 详情"), shortcut: "mod+shift+i", onSelect: toggleAgentSpaceHere },
        { label: tr("Random Wallpaper", "随机壁纸"), shortcut: "mod+u", onSelect: () => void randomWallpaper() },
        { type: "separator" },
        { label: tr("Next Tab", "下一个标签页"), shortcut: "mod+shift+]", disabled: openTabs().length < 2, onSelect: () => cycleTab(1) },
        { label: tr("Previous Tab", "上一个标签页"), shortcut: "mod+shift+[", disabled: openTabs().length < 2, onSelect: () => cycleTab(-1) },
        { type: "separator" },
        { role: "toggleFullScreen" },
      ],
    },
    {
      label: tr("Session", "会话"),
      submenu: [
        {
          label: tr("Focus Message", "聚焦输入框"),
          shortcut: "mod+l",
          onSelect: () => {
            ensureMainWindowVisible();
            focusMessage();
          },
        },
        {
          label: tr("Compare Agents…", "智能体并行对比…"),
          shortcut: "mod+shift+o",
          onSelect: () => {
            ensureMainWindowVisible();
            setCompareOpen(!isCompareOpen());
          },
        },
        { label: isStoppingFocused() ? tr("Force stop", "强制终止") : tr("Stop", "停止"), shortcut: "mod+.", disabled: !canStopFocused(), onSelect: stopFocused },
        { type: "separator" },
        {
          label: isCurrentSessionArchived() ? tr("Unarchive Session", "取消归档会话") : tr("Archive Session", "归档会话"),
          disabled: !canArchiveCurrentSession(),
          onSelect: () => void toggleArchiveCurrentSession(),
        },
        { label: tr("Compact Context", "压缩上下文"), onSelect: () => void compactNow() },
        { label: tr("Restart Agent", "重启智能体"), onSelect: () => void restartPi() },
      ],
    },
    {
      label: tr("Window", "窗口"),
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(platform.os === "macos"
          ? [{ type: "separator" as const }, { label: "pipi", onSelect: showMainWindow }]
          : []),
      ],
    },
  ]);
}

/**
 * The structural inputs that can change a menu label, shortcut target, or
 * disabled state. High-frequency session/tab object churn does not rebuild the
 * system menu: only these visible semantics do.
 */
const applicationMenuSignature = computed(() =>
  JSON.stringify([
    activeLanguage(),
    openTabs().length > 1,
    openTabs().length >= 2,
    closedTabStack().length > 0,
    currentView().name,
    sidebarOpen(),
    sidebarRail(),
    isSplitOpen(),
    isStoppingFocused(),
    canStopFocused(),
    editorOwnsModB(),
    canFindInConversation(),
    isCurrentSessionArchived(),
    canArchiveCurrentSession(),
  ]),
);

/** The window: sidebar, title bar, and the pane the view names; overlays above them all. */
export function Shell() {
  observeWindowResizeBursts();
  if (isAvailable) {
    const win = currentWindow();
    mainWindow = win;
    const unbindWindow = bindWindow(win);
    // The system menu is expensive to hand to the window server. Rebuild it
    // only when one of its structural inputs changes; the construction itself
    // is untracked so the labels' incidental signal reads cannot subscribe it
    // to every session or tab update.
    let installedMenuSignature: string | undefined;
    let installedEditorModB = untracked(editorOwnsModB);
    let installedCanFind = untracked(canFindInConversation);
    let menuInstallTimer: ReturnType<typeof setTimeout> | undefined;
    const installMenu = (signature: string) => {
      installedMenuSignature = signature;
      installedEditorModB = untracked(editorOwnsModB);
      installedCanFind = untracked(canFindInConversation);
      applicationMenuInstallLog.push(signature);
      untracked(applicationMenu);
    };
    effect(() => {
      const signature = applicationMenuSignature();
      const editorModB = editorOwnsModB();
      const canFind = canFindInConversation();
      if (signature === installedMenuSignature) return;
      clearTimeout(menuInstallTimer);
      // Release/reclaim ⌘B and ⌘F immediately when entering or leaving a Markdown editor
      // after boot so an immediate Bold or RichEditor Find press is never swallowed by the menu.
      if (installedMenuSignature !== undefined && (editorModB !== installedEditorModB || canFind !== installedCanFind)) {
        installMenu(signature);
        return;
      }
      // Boot and session switches often pass through sub-100ms structural
      // states (notably starting → ready) before their destination settles.
      // Coalesce those flickers; a state that really holds for one beat still
      // installs exactly once, so slow starts keep Stop enabled while they run.
      menuInstallTimer = setTimeout(() => {
        const settled = applicationMenuSignature();
        if (settled !== installedMenuSignature) installMenu(settled);
      }, 100);
    });
    cleanup(() => clearTimeout(menuInstallTimer));
    // The window controls always ride on the constant `stripLine(SHEET_INSET)`
    // (Linux's through the bar's height) across both default and wallpaper
    // full-bleed canvases, so switching skins never shifts them vertically.
    // Only macOS applies the traffic-light offset; Windows/Linux explicitly
    // clear it to override `nsh.json`'s macOS default.
    win.set({
      titleBar: {
        style: "hidden",
        height: nativeTitleBarHeight(platform.os, SHEET_INSET),
        controlsOffset: platform.os === "macos" ? trafficLightsOffset(SHEET_INSET) : { x: 0, y: 0 },
      },
    });
    // The close button always routes through `handleWindowClose` — on macOS it
    // flushes documents and hides the window so Dock reopen brings the same
    // session state straight back; elsewhere it confirms active runs before closing.
    win.set({ closeOnPress: false });
    win.on("closePress", () => void handleWindowClose());
    // Back from another app: a document open here may have been written there, and the notes folder too.
    win.on("focusChange", ({ focused }) => {
      if (!focused) {
        void flushPrefsNow();
        return;
      }
      void syncDocs();
      void refreshNotes();
    });
    const offReopen = Application.on("reopen", showMainWindow);
    const offQuitRequest = Application.on("quitRequest", () => void confirmExit("quit"));
    const offQuit = Application.on("quit", () => {
      flushBufferedPersonaSends();
      void flushPrefsNow();
      void flushDocsSafely();
    });
    cleanup(() => {
      offReopen();
      offQuitRequest();
      offQuit();
      unbindWindow();
      if (mainWindow === win) mainWindow = null;
    });
  } else {
    keymap.bind({
      "mod+t": () => void openNewSessionTab({ newTab: true }),
      "mod+n": () => void openNewSessionTab({ newTab: false }),
      "mod+shift+n": () => void newDocTab(),
      "mod+e": () => {
        if (currentView().name === "chat") void draftToDoc();
      },
      "mod+w": () => void closeTabOrWindow(),
      "mod+shift+t": () => void reopenClosedTab(),
      "mod+shift+]": () => cycleTab(1),
      "mod+shift+[": () => cycleTab(-1),
      "mod+o": () => void chooseWorkspace(),
      "mod+,": toggleSettings,
      "mod+/": toggleShortcuts,
      "mod+k": togglePalette,
      "mod+shift+o": () => setCompareOpen(!isCompareOpen()),
      "mod+shift+i": toggleAgentSpaceHere,
      "mod+b": () => {
        if (!editorOwnsModB()) cycleSidebar();
      },
      "mod+shift+b": toggleSidebarHidden,
      "mod+\\": () => toggleSplitView("right"),
      "mod+u": () => void randomWallpaper(),
    });
    keymap.bind("mod+.", stopFocused, { when: "always" });
  }
  // Focus Message is an app command even from inside the document editor, whose
  // own keymap otherwise takes ⌘L as a text-editing key. Unlike the other
  // menued commands it must win before the focused editor on every platform.
  keymap.bind("mod+l", focusMessage, { when: "always", overFocused: true });
  // Physical split pane switching uses the same unconditional overFocused pattern
  // so focused Inputs and RichEditors never swallow ⌘⌥← / ⌘⌥→.
  keymap.bind(
    {
      "mod+alt+left": () => focusSplitDirection("left"),
      "mod+alt+right": () => focusSplitDirection("right"),
    },
    { when: "always", overFocused: true },
  );
  effect(() => {
    if (!canFindInConversation()) return;
    cleanup(keymap.bind("mod+f", openFocusedFindBar, { when: "always", overFocused: true }));
  });
  // Browser/editor-style direct tab positions. Desktop menu shortcuts cover
  // the app's menued commands; numbered tabs deliberately stay keymap-owned so
  // ⌘9 can mean “last tab” without nine visible menu items.
  keymap.bind({
    "mod+1": () => selectTabAtIndex(0),
    "mod+2": () => selectTabAtIndex(1),
    "mod+3": () => selectTabAtIndex(2),
    "mod+4": () => selectTabAtIndex(3),
    "mod+5": () => selectTabAtIndex(4),
    "mod+6": () => selectTabAtIndex(5),
    "mod+7": () => selectTabAtIndex(6),
    "mod+8": () => selectTabAtIndex(7),
    "mod+9": () => selectTabAtIndex(8),
  });
  keymap.bind("escape", escape, { when: "always" });
  effect(() => {
    if (!splitDrag()) return;
    cleanup(keymap.bind("escape", () => cancelSplitDrag(), { when: "always" }));
  });

  const primaryPaneWidth = signal(0);

  // Keep the Super Agent right inspector synchronized with active conversation changes:
  // - Switching to another Super Agent keeps it open and refreshes its target in place.
  // - Switching to a coding session, document, or group chat closes it automatically.
  // - Closing split view closes a split-targeted inspector.
  let prevPrimaryPersonaId = untracked(activePersonaId);
  effect(() => {
    const view = currentView();
    const isPersona = isPersonaSession();
    const pid = activePersonaId();
    const splitOpen = isSplitOpen();
    const insp = personaInspector();
    untracked(() => {
      if (insp.open && insp.targetPane === "split" && !splitOpen) {
        closePersonaInspector();
      } else if (insp.open && insp.targetPane === "primary") {
        if (view.name === "doc" || view.name === "group") {
          closePersonaInspector();
        } else if (view.name === "chat") {
          if (!isPersona) {
            closePersonaInspector();
          } else if (pid && pid !== prevPrimaryPersonaId && insp.personaId !== pid) {
            openPersonaInspector(pid, "primary");
          }
        }
      }
      prevPrimaryPersonaId = pid;
    });
  });

  const primaryInspectorOpen = computed(
    () =>
      personaInspector().open &&
      personaInspector().targetPane === "primary" &&
      (isStageView() || (currentView().name === "chat" && isPersonaSession())),
  );
  const primaryInspectorEscapeBlocked = computed(() =>
    Boolean(
      appUpdateVisible() ||
      isOnboardingOpen() ||
      splitDrag() ||
      isPaletteOpen() ||
      isCompareOpen() ||
      createSheetOpen() ||
      isZoomOpen() ||
      isWallpaperAdjustOpen() ||
      pendingDialog() ||
      isRenaming() ||
      isAgentInspectorEditing() ||
      isStageView() ||
      pipMessageMenu() ||
      pipReplyTarget() ||
      pipLongPressTarget(),
    ),
  );

  return (
    <View
      class="flex-1 flex-row bg-background"
      onMouseMove={(e) => {
        const pressed = e.pressedButton === "left";
        if (isSplitSashDragging()) {
          notifySplitSashMove(e.pagePosition.x, pressed);
          return;
        }
        if (splitDrag()) {
          if (e.pressedButton === null) endSplitDrag(true);
          else moveSplitDrag(e.pagePosition.x, e.pagePosition.y);
          return;
        }
        notifySidebarPointerMove(e.pagePosition.x, e.pagePosition.y, pressed);
        notifySessionPillPointerMove(e.pagePosition.x, e.pagePosition.y, pressed);
        if (DYNAMIC_WALLPAPER_ENABLED) {
          if (e.pressedButton !== null && currentView().name === "doc") return;
          notifyWallpaperPointerMove(e.pagePosition.x, e.pagePosition.y);
        }
      }}
      onMouseLeave={
        DYNAMIC_WALLPAPER_ENABLED
          ? () => {
              notifyWallpaperPointerLeave();
            }
          : undefined
      }
      onMouseUp={(e) => {
        notifyDocPointerUp();
        if (isSplitSashDragging()) {
          notifySplitSashUp(e.pagePosition.x);
          return;
        }
        if (splitDrag()) {
          endSplitDrag(true);
          return;
        }
        notifySidebarPointerUp();
        notifySessionPillPointerUp();
        if (
          DYNAMIC_WALLPAPER_ENABLED &&
          currentView().name === "chat" &&
          !isPaletteOpen() &&
          !isCompareOpen() &&
          !pendingDialog() &&
          !isWallpaperAdjustOpen() &&
          !isStageView() &&
          !isOnboardingOpen()
        ) {
          notifyWallpaperClick(e.pagePosition.x, e.pagePosition.y);
        }
      }}
    >
      <SidebarSplit>
        <If when={isSplitOpen() && splitSide() === "left"}>
          <SplitPane />
          <SplitResizeSash />
        </If>
        <View
          class="relative min-w-0 flex-1 flex-row"
          onLayout={(e) => {
            const w = Math.round(e.bounds.size.width);
            if (w > 0 && w !== untracked(primaryPaneWidth)) primaryPaneWidth.set(w);
          }}
          onPressDown={() => {
            if (isSplitOpen()) focusPane("primary");
          }}
        >
          <RightInspector
            open={primaryInspectorOpen}
            onClose={closePersonaInspector}
            paneWidth={primaryPaneWidth}
            forceOverlay={isSplitOpen}
            allowOverlay={() => currentView().name === "chat" || currentView().name === "group"}
            closeOnEscape
            escapeBlocked={primaryInspectorEscapeBlocked}
            accessibilityLabel={tr("Super Agent Details", "Super Agent 详情")}
            onRestoreFocus={() => {
              if (isStageView() || isPaletteOpen() || isCompareOpen() || createSheetOpen() || pendingDialog()) return;
              focusPaneSurface("primary");
            }}
            dockedTestID="persona-inspector-docked"
            overlayTestID="persona-inspector-overlay"
            backdropTestID="persona-inspector-backdrop"
            mobileTitle={() => tr("Super Agent Details", "Super Agent 详情")}
            inspector={() => (
              <AgentSettingsTab
                personaId={() => personaInspector().personaId}
                active={() => primaryInspectorOpen() && currentView().name === "chat"}
                onClose={closePersonaInspector}
                onOpenPersonaRules={() => openAgentSpace(personaInspector().personaId, "persona")}
                onDeleted={closePersonaInspector}
              />
            )}
          >
            <Chat />
            <DocDeck />
            <GroupDeck />
          </RightInspector>
        </View>
        <If when={isSplitOpen() && splitSide() === "right"}>
          <SplitResizeSash />
          <SplitPane />
        </If>
        <LazyMount when={currentView().name === "agent-space"}>
          <AgentSpace />
        </LazyMount>
        <LazyMount when={currentView().name === "automations"}>
          <AutomationsStage />
        </LazyMount>
        <LazyMount when={isCompareOpen()}>
          <CompareDialog />
        </LazyMount>
        <CompactMobileChrome />
        <SplitDropOverlay />
      </SidebarSplit>
      <RightInspectorOverlayHost />
      <PersonaBirthLayer />
      <LazyMount when={createSheetOpen() || currentView().name === "create"}>
        <CreateSheet />
      </LazyMount>
      <LazyMount when={isPaletteOpen()}>
        <Palette visit={() => paletteVisit} />
      </LazyMount>
      <LazyMount when={currentView().name === "settings"}>
        <Settings />
      </LazyMount>
      <LazyMount when={isWallpaperAdjustOpen()}>
        <WallpaperAdjustDialog />
      </LazyMount>
      <ZoomLayer />
      <ExtensionDialog />
      <UpdateCard />
      <AgentUpdateCard />
      <If when={mobileBetaEnabled()}>
        <AccessRequestDialog />
      </If>
      <Onboarding />
      <Toasts />
    </View>
  );
}
