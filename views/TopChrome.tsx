import { cleanup, Clipboard, computed, effect, platform, safeArea, signal, Text, untracked, View, type ContextMenuEvent, type ViewRef, type ViewStyle } from "nsh";
import { Button as BaseButton, Popover } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { compactPath, tildePath } from "../lib/format";
import { tr, tf } from "../lib/i18n";
import {
  centeredBoxLeftInSafeSpan,
  compactLayout,
  paneTopInset,
  resetTopChromeSafeSpan,
  TITLE_BAR_HEIGHT,
  titleBarArea,
  titleBarRightPadding,
  topChromeSafeSpans,
  VEIL_HEIGHT_CODING,
} from "../lib/layout";
import { fileUriToPath } from "../lib/media";
import { glassDuringResize } from "../lib/resize";
import {
  activePersonaId,
  canArchiveCurrentSession,
  compactNow,
  currentView,
  leaveStage,
  personaInspector,
  currentParentSession,
  exportHtml,
  isCurrentSessionArchived,
  openDaemonSession,
  restartPi,
  sessionState,
  sidecarPhase,
  startRenaming,
  toggleArchiveCurrentSession,
  togglePersonaInspector,
  wallpaper,
} from "../store/app";
import { backend } from "../store/backend";
import { docTabTitle, ensureDoc, revealDoc } from "../store/docs";
import { revealLabel } from "../store/editors";
import { pipReplyTarget } from "../store/pip-interactions";
import { setSidebarOpen, setSidebarRail, sidebarOpen, sidebarRail } from "../store/prefs";
import {
  closeSplit,
  focusedPane,
  focusPane,
  isSplitOpen,
  openSplit,
  promoteSplitToPrimary,
  splitSide,
  swapSplitSide,
  toggleSplitView,
} from "../store/split";
import {
  activeTabId,
  addDocToNewSession,
  addDocToTab,
  closeTab,
  docChatTargets,
  isDraftRef,
  newDocTab,
  openDocTab,
  openNewSessionTab,
  openTabs,
  pickDocTab,
  saveDocAs,
  tabId,
} from "../store/tabs";
import { IconButton } from "../ui/Button";
import { GlassButton } from "../ui/Glass";
import { Icon, type IconName } from "../ui/Icon";
import { popupHiddenStyle, popupLeavingStyle, popupStyle, Presence } from "../ui/motion";
import { collapsedBirthPersonaIds, registerPersonaBirthSidebarToggle } from "../ui/persona-birth";
import {
  FOCUS_RING,
  GLASS_ISLAND_INTERACTIVE,
  GLASS_ISLAND_STYLE,
  GLASS_ISLAND_SURFACE,
  GLASS_REGULAR,
  isMacos26OrNewer,
  POPUP,
  PRESS,
  PRESS_SCALE,
  WALLPAPER_FROST,
} from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiType } from "../ui/typography";
import { RightInspectorFrameContext } from "./RightInspector";
import {
  OpenDocumentsSection,
  PopoverDocFooter,
  SessionPill,
  type SplitSessionPillMeta,
} from "./SessionPill";

export type TopChromeMode = "persona" | "coding" | "doc";
export type { SplitSessionPillMeta as SplitChromeMeta };

const CENTER_SAFE_GAP = 8;
const CENTER_MAX_WIDTH = 360;

/** The top chrome's floating island glass as last evaluated, exported for headless resize tests. */
export const topChromeGlassProbe = { glassEffect: "", backdropFilter: "" };

function probeTopChromeStyle(style: ViewStyle | undefined): ViewStyle | undefined {
  topChromeGlassProbe.glassEffect = style?.glassEffect ?? "";
  topChromeGlassProbe.backdropFilter = style?.backdropFilter ?? "";
  return style;
}

/** One 36pt circular floating Liquid Glass button on the top strip. */
function TopChromeCircleButton(props: {
  testID?: string;
  buttonRef?: (node: ViewRef | undefined) => void;
  icon: IconName;
  label: string;
  shortcut?: string;
  tipAlign?: "start" | "center" | "end";
  active?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <View desktop={{ windowDrag: false }} class="size-9 shrink-0">
      <BaseButton
        ref={props.buttonRef}
        testID={props.testID}
        accessibilityLabel={props.label}
        tooltip={tip(props.label, props.shortcut, "bottom", props.tipAlign)}
        disabled={props.disabled}
        onPress={props.onPress}
        class={`pointer-events-auto size-9 shrink-0 items-center justify-center rounded-full ${GLASS_ISLAND_SURFACE} ${GLASS_ISLAND_INTERACTIVE} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} disabled:opacity-40`}
        style={probeTopChromeStyle(glassDuringResize(GLASS_ISLAND_STYLE))}
      >
        <Icon name={props.icon} size={18} tone={props.active ? "brand-text" : "foreground"} />
      </BaseButton>
    </View>
  );
}

/** Builds native document actions shared by the DocPill menu and the right `⋯` button. */
function documentActionMenuItems(path: string, isSplit: boolean): MenuItem[] {
  const targets = docChatTargets();
  const items: MenuItem[] = [
    {
      label: targets.hasActiveDraft ? tr("Add to Current Draft", "添加到当前草稿") : tr("New Session with Document", "用新会话讨论"),
      onSelect: () =>
        targets.hasActiveDraft && targets.draftTab
          ? void addDocToTab(path, targets.draftTab, { selection: false })
          : void addDocToNewSession(path, { selection: false }),
    },
    ...targets.sessions.map((s) => ({
      label: tf("Add to “{title}”", "添加到「{title}」", { title: s.title }),
      onSelect: () => void addDocToTab(path, s.tab, { selection: false }),
    })),
    { type: "separator" },
    { label: revealLabel(), onSelect: () => void revealDoc(path) },
    { label: tr("Save As…", "另存为…"), onSelect: () => void saveDocAs(path) },
    { label: tr("Copy Path", "复制路径"), onSelect: () => void Clipboard.writeText(path) },
    { label: tr("Export as HTML", "导出为 HTML"), onSelect: () => void exportHtml() },
  ];
  if (!isSplit) {
    items.push(
      { type: "separator" },
      { label: tr("Split Right", "向右分屏"), onSelect: () => openSplit({ kind: "doc", path }, "right") },
      { label: tr("Split Left", "向左分屏"), onSelect: () => openSplit({ kind: "doc", path }, "left") },
    );
    const curId = `doc:${path}`;
    if (openTabs().some((t) => tabId(t) === curId)) {
      items.push({ type: "separator" }, { label: tr("Close Tab", "关闭标签页"), onSelect: () => closeTab(curId) });
    }
  }
  return items;
}

/** Builds native coding session actions for the right `⋯` circle button. */
function codingSessionActionMenuItems(): MenuItem[] {
  const active = activeTabId();
  const activeTab = openTabs().find((t) => tabId(t) === active);
  const draft = Boolean(!activeTab || (activeTab.kind === "chat" && isDraftRef(activeTab.ref) && !sessionState()?.sessionFile));
  const items: MenuItem[] = [];
  if (!draft) {
    items.push({
      label: tr("Rename…", "重命名…"),
      disabled: sidecarPhase().name !== "ready",
      onSelect: startRenaming,
    });
  }
  items.push(
    { label: tr("New Session", "新建会话"), shortcut: "mod+n", onSelect: () => void openNewSessionTab({ newTab: false }) },
    { label: tr("New Document", "新建文档"), shortcut: "mod+shift+n", onSelect: () => void newDocTab() },
    { label: tr("Open Markdown File…", "打开 Markdown 文件…"), onSelect: () => void pickDocTab() },
    { type: "separator" },
    {
      label: isCurrentSessionArchived() ? tr("Unarchive Session", "取消归档会话") : tr("Archive Session", "归档会话"),
      disabled: !canArchiveCurrentSession(),
      onSelect: () => void toggleArchiveCurrentSession(),
    },
    { label: tr("Compact Context", "压缩上下文"), onSelect: () => void compactNow() },
    { label: tr("Export as HTML", "导出为 HTML"), onSelect: () => void exportHtml() },
    { label: tr("Restart Agent", "重启智能体"), onSelect: () => void restartPi() },
  );
  if (active && openTabs().length > 1) {
    items.push({ type: "separator" }, { label: tr("Close Tab", "关闭标签页"), shortcut: "mod+w", onSelect: () => closeTab(active) });
  }
  return items;
}

/** Centered 36pt Liquid Glass pill for a Document pane (file icon, title, unsaved dot, popover with doc actions & open documents). */
function DocPill(props: { pane: "primary" | "split"; path: () => string | undefined; onWidth?: (width: number) => void }) {
  const isSplit = props.pane === "split";
  const open = signal(false);
  const doc = computed(() => {
    const p = props.path();
    return p ? ensureDoc(p) : undefined;
  });
  const title = computed(() => {
    const p = props.path();
    return p ? docTabTitle(p) : tr("Document", "文档");
  });
  const dirty = computed(() => Boolean(doc()?.dirty()));
  const isFocused = computed(() => isSplitOpen() && focusedPane() === props.pane);
  const hasOpenDocs = computed(() => openTabs().some((t) => t.kind === "doc"));

  const trigger = () => (
    <View
      testID={isSplit ? "split-doc-pill" : "doc-pill"}
      desktop={{ windowDrag: false }}
      role="button"
      accessibilityLabel={title()}
      onPress={isSplit ? () => focusPane("split") : undefined}
      onLayout={(e) => props.onWidth?.(e.bounds.size.width)}
      onContextMenu={(e: ContextMenuEvent) => {
        const p = props.path();
        if (p) Menu.popup(documentActionMenuItems(p, isSplit), e.pagePosition);
      }}
      class={`pointer-events-auto h-9 min-w-0 max-w-full flex-row items-center gap-1.5 rounded-full pl-3 pr-2.5 transition duration-150 ease-out-quint motion-reduce:transition-none ${GLASS_ISLAND_SURFACE} ${GLASS_ISLAND_INTERACTIVE} ${FOCUS_RING} ${isSplitOpen() && !isFocused() ? "opacity-65" : "opacity-100"}`}
      style={probeTopChromeStyle(glassDuringResize(GLASS_ISLAND_STYLE))}
    >
      <If when={isFocused()}>
        <View testID={isSplit ? "split-pane-focus-dot" : "primary-pane-focus-dot"} class="size-1.5 shrink-0 rounded-full bg-brand" />
      </If>
      <Icon name="file" size={14} tone="foreground" class="shrink-0" />
      <Text
        testID={isSplit ? "split-pane-title" : "doc-pill-title"}
        class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}
      >
        {title()}
      </Text>
      <If when={dirty()}>
        <View testID="doc-pill-dirty" accessibilityLabel={tr("Unsaved changes", "未保存的更改")} class="size-1.5 shrink-0 rounded-full bg-brand" />
      </If>
      <Icon name="chevronDown" size={11} tone="subtle" class="shrink-0" />
    </View>
  );

  return (
    <Popover
      open={open()}
      onOpenChange={(e) => open.set(e.open)}
      placement="bottom"
      align="center"
      offset={8}
      margin={12}
      closeOnEscape
      closeOnPressOutside
      popupClass={`pointer-events-auto overflow-hidden ${POPUP}`}
      popupStyle={popupStyle("bottom", "center")}
      popupStartingStyle={popupHiddenStyle("bottom", "center")}
      popupEndingStyle={popupLeavingStyle("bottom", "center")}
      trigger={trigger()}
    >
      <View testID="doc-pill-popover" class="w-80">
        <If when={props.path()}>
          {(path) => {
            const targets = () => docChatTargets();
            return (
              <View class="gap-1 px-2.5 py-2">
                <View class="flex-row items-center gap-2">
                  <Icon name="file" size={13} tone="subtle" class="shrink-0" />
                  <View class="min-w-0 flex-1">
                    <Text class={`truncate ${uiType("xs")} font-medium text-foreground`}>{title()}</Text>
                    <Text class={`truncate ${uiType("2xs")} text-subtle`}>
                      {compactPath(tildePath(path(), backend().home()), 38)}
                    </Text>
                  </View>
                </View>
                <View class="mt-1 gap-0.5">
                  <BaseButton
                    onPress={() => {
                      const t = targets();
                      open.set(false);
                      if (t.hasActiveDraft && t.draftTab) void addDocToTab(path(), t.draftTab, { selection: false });
                      else void addDocToNewSession(path(), { selection: false });
                    }}
                    class={`${uiHeight(28)} flex-row items-center gap-2 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <Icon name="message" size={13} tone="muted-foreground" />
                    <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-foreground`}>
                      {targets().hasActiveDraft ? tr("Add to Current Draft", "添加到当前草稿") : tr("New Session with Document", "用新会话讨论")}
                    </Text>
                  </BaseButton>
                  <BaseButton
                    onPress={() => {
                      open.set(false);
                      void revealDoc(path());
                    }}
                    class={`${uiHeight(28)} flex-row items-center gap-2 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <Icon name="folderOpen" size={13} tone="muted-foreground" />
                    <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-foreground`}>{revealLabel()}</Text>
                  </BaseButton>
                  <BaseButton
                    onPress={() => {
                      open.set(false);
                      void saveDocAs(path());
                    }}
                    class={`${uiHeight(28)} flex-row items-center gap-2 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <Icon name="download" size={13} tone="muted-foreground" />
                    <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-foreground`}>{tr("Save As…", "另存为…")}</Text>
                  </BaseButton>
                </View>
              </View>
            );
          }}
        </If>
        <If when={!isSplit}>
          <OpenDocumentsSection onClosePopover={() => open.set(false)} borderedTop={Boolean(props.path())} />
          <PopoverDocFooter onClosePopover={() => open.set(false)} bordered={Boolean(props.path()) || hasOpenDocs()} />
        </If>
      </View>
    </Popover>
  );
}

/** Phone/tablet fallback floating controls for `Shell` when rendered under non-desktop test harnesses (never mounted by `mobile/Session.tsx`). */
export function CompactMobileChrome() {
  if (platform.desktop) return null;
  return (
    <View
      class="pointer-events-none absolute inset-x-0 top-0 z-20 flex-row items-center justify-between gap-2 px-3"
      style={{
        height: 44 + safeArea().top + 8,
        paddingTop: safeArea().top + 8,
      }}
    >
      <View class="pointer-events-auto shrink-0">
        <GlassButton icon="sidebar" size="sm" label={tr("Show sidebar", "显示侧边栏")} onPress={() => setSidebarOpen(true)} />
      </View>
      <View class="pointer-events-auto shrink-0">
        <GlassButton
          icon="pencil"
          size="sm"
          label={tr("New session", "新建会话")}
          disabled={sidecarPhase().name !== "ready"}
          onPress={() => void openNewSessionTab({ newTab: false })}
        />
      </View>
    </View>
  );
}

/**
 * Per-pane floating Liquid Glass top chrome (`Chat`, `DocEditor`, `SplitPane`).
 *
 * - Transparent window-drag strip (`TITLE_BAR_HEIGHT + paneTopInset()`) that
 *   also accepts `.md` file drops.
 * - Controls sit centered on the constant `stripLine` (`24pt` from window top),
 *   with 36pt `GLASS_ISLAND` circles, 8pt gaps, and 12pt edge insets.
 * - Center slot is mathematically centered on the pane, never shifted by
 *   asymmetric left/right controls.
 * - Hover top bar effect: completely borderless and transparent at rest; on
 *   pointer hover over the top chrome zone (or centered `PersonaHeader`),
 *   reveals a delicate translucent wash with a crisp 0.5px bottom hairline.
 */
export function TopChrome(props: {
  pane: "primary" | "split";
  mode: () => TopChromeMode;
  /** True when Super Agent `PersonaHeader` is currently mounted (extends the hover bar hairline to 58pt so the name plate straddles it). */
  personaReading?: () => boolean;
  /** Active document path when `mode() === "doc"`. */
  docPath?: () => string | undefined;
  /** Split chat metadata & live ref when `pane === "split"`. */
  splitMeta?: () => SplitSessionPillMeta | undefined;
  /** External hover signal (e.g. from `PersonaHeader`) that keeps the hover top bar revealed. */
  extraHover?: () => boolean;
  /** True when the wallpaper HeaderBand already frames this transcript's top edge on Windows/Linux. */
  headerBandVisible?: () => boolean;
  /** True while the stage holds outgoing surface A so SessionPill commits atomically with the transcript. */
  holdSessionMeta?: () => boolean;
}) {
  if (!platform.desktop) return null;
  const isSplit = props.pane === "split";
  const stripHovered = signal(false);
  const toggleAgentSpace = () => {
    if (currentView().name === "agent-space") {
      leaveStage();
      return;
    }
    togglePersonaInspector(activePersonaId() ?? "default", "primary");
  };

  const isLeftmost = computed(() => {
    if (!isSplitOpen()) return !isSplit;
    return splitSide() === "left" ? isSplit : !isSplit;
  });
  const isRightmost = computed(() => {
    if (!isSplitOpen()) return !isSplit;
    return splitSide() === "right" ? isSplit : !isSplit;
  });

  // Left buttons appear only when the sidebar is NOT in full mode (hidden, 84pt rail, or compact drawer) on the leftmost pane.
  const showSidebarActions = computed(() => isLeftmost() && (!sidebarOpen() || sidebarRail() || compactLayout()));
  // Traffic lights only occupy the leftmost pane's top-left when the sidebar itself is hidden (or compact drawer).
  // In full or 84pt rail mode, the sidebar owns the traffic-light column.
  const leftInset = computed(() => {
    if (!isLeftmost()) return 12;
    if (!sidebarOpen() || compactLayout()) {
      const lights = titleBarArea().left;
      return lights ? lights + 12 : 12;
    }
    return 12;
  });
  const inspectorFrame = RightInspectorFrameContext();
  const rightInset = computed(() =>
    isRightmost() ? titleBarRightPadding(titleBarArea().right, 12, inspectorFrame.dockedRightInset()) : 12,
  );

  const stripWidth = signal(0);
  const leftClusterWidth = signal(0);
  const rightClusterWidth = signal(0);
  const centerContentWidth = signal(0);
  const safeLeft = computed(() => {
    const width = stripWidth();
    if (!width) return 0;
    return Math.min(width, leftClusterWidth() + CENTER_SAFE_GAP);
  });
  const safeRight = computed(() => {
    const width = stripWidth();
    if (!width) return 0;
    return Math.max(safeLeft(), width - rightClusterWidth() - CENTER_SAFE_GAP);
  });
  const safeWidth = computed(() => Math.max(0, safeRight() - safeLeft()));
  const centerMaxWidth = computed(() => Math.min(CENTER_MAX_WIDTH, safeWidth()));
  const centerWidth = computed(() => {
    const max = centerMaxWidth();
    if (max <= 0) return 0;
    const measured = centerContentWidth();
    return Math.min(measured > 0 ? measured : max, max);
  });
  const centerLeft = computed(() => centeredBoxLeftInSafeSpan(stripWidth(), centerWidth(), safeLeft(), safeRight()));
  const centerPositionerLeft = computed(() => centerLeft() + centerWidth() / 2 - centerMaxWidth() / 2);

  effect(() => {
    const width = stripWidth();
    const left = safeLeft();
    const right = safeRight();
    untracked(() => topChromeSafeSpans[isSplit ? "split" : "primary"].set({ width, left, right }));
  });
  cleanup(() => resetTopChromeSafeSpan(isSplit ? "split" : "primary"));

  const replyFocusBlockingStrip = computed(() => !isSplit && props.mode() === "persona" && Boolean(pipReplyTarget()));
  effect(() => {
    if (replyFocusBlockingStrip()) stripHovered.set(false);
  });

  const barRevealed = computed(() => stripHovered() || Boolean(props.extraHover?.()));
  // Keep the full-width hover bar's native glass unmounted while hidden at opacity 0
  // so window resizes do not churn an invisible full-span NSGlassEffectView.
  const hoverBarGlassActive = signal(false);
  let hoverBarGlassTimer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const revealed = barRevealed();
    untracked(() => {
      clearTimeout(hoverBarGlassTimer);
      hoverBarGlassTimer = undefined;
      if (revealed) {
        hoverBarGlassActive.set(true);
      } else if (hoverBarGlassActive()) {
        hoverBarGlassTimer = setTimeout(() => {
          hoverBarGlassTimer = undefined;
          hoverBarGlassActive.set(false);
        }, 200);
      }
    });
  });
  cleanup(() => {
    clearTimeout(hoverBarGlassTimer);
    hoverBarGlassTimer = undefined;
  });
  const framedByHeaderBand = computed(
    () => (platform.os === "windows" || platform.os === "linux") && Boolean(wallpaper()) && Boolean(props.headerBandVisible?.()),
  );
  const hoverBarHeight = computed(() =>
    (props.mode() === "persona" && props.personaReading?.() ? VEIL_HEIGHT_CODING : TITLE_BAR_HEIGHT) + paneTopInset(),
  );
  const hoverBarSurface = computed(() => {
    if (!wallpaper()) return "bg-background/72 dark:bg-background/68";
    return WALLPAPER_FROST ? "bg-background/52 dark:bg-background/46" : "bg-background";
  });

  const parent = () => (isSplit || props.mode() !== "coding" ? undefined : currentParentSession());

  const expandSidebar = () => {
    if (compactLayout()) {
      setSidebarOpen(true);
      return;
    }
    setSidebarOpen(true);
    setSidebarRail(false);
  };

  return (
    <View
      testID={isSplit ? "split-top-chrome" : "top-chrome"}
      class="pointer-events-none absolute inset-x-0 top-0 z-20"
    >
      {/* Hover top bar: transparent & borderless at rest, delicate wash + crisp 0.5px bottom hairline on hover. */}
      <If when={!framedByHeaderBand()}>
        <View
          testID={
            isSplit
              ? barRevealed()
                ? "split-top-chrome-hover-bar-active"
                : "split-top-chrome-hover-bar"
              : barRevealed()
                ? "top-chrome-hover-bar-active"
                : "top-chrome-hover-bar"
          }
          class={`pointer-events-none absolute inset-x-0 top-0 border-b-[0.5px] border-hairline transition-opacity duration-180 ease-out-quint motion-reduce:transition-none ${hoverBarSurface()}`}
          style={{
            height: hoverBarHeight(),
            opacity: barRevealed() ? 1 : 0,
            ...(hoverBarGlassActive() && wallpaper() && WALLPAPER_FROST ? glassDuringResize(GLASS_REGULAR) : undefined),
          }}
        />
      </If>

      {/* Window-drag & .md drop strip centered on stripLine (TITLE_BAR_HEIGHT + paneTopInset()). */}
      <View
        testID={isSplit ? "split-top-chrome-strip" : "top-chrome-strip"}
        desktop={{ windowDrag: true }}
        class={`${replyFocusBlockingStrip() ? "pointer-events-none" : "pointer-events-auto"} relative inset-x-0 top-0`}
        style={{ height: TITLE_BAR_HEIGHT + paneTopInset() }}
        onLayout={(e) => stripWidth.set(e.bounds.size.width)}
        onMouseEnter={() => stripHovered.set(true)}
        onMouseLeave={() => stripHovered.set(false)}
        onFileDrop={(e) => {
          for (const uri of e.uris) {
            const path = fileUriToPath(uri) ?? (/^file:/i.test(uri) ? undefined : uri);
            if (path && /\.(md|markdown|mdown|txt)$/i.test(path)) openDocTab(path, { newTab: true });
          }
        }}
      >
        {/* Left cluster: sidebar expand + compose (only when sidebar is not full) & back-to-parent pill */}
        <View
          class="pointer-events-none absolute bottom-0 left-0 top-0 z-10 flex-row items-center gap-2"
          style={{ paddingTop: paneTopInset(), paddingLeft: leftInset() }}
          onLayout={(e) => leftClusterWidth.set(e.bounds.size.width)}
        >
          <Presence show={showSidebarActions()} scaleFrom={0.92} class="pointer-events-auto shrink-0 flex-row items-center gap-2">
            <View
              ref={(node: ViewRef | undefined) => {
                if (!isSplit) registerPersonaBirthSidebarToggle(node);
              }}
              testID={isSplit ? undefined : "sidebar-toggle-birth-target"}
              class="relative"
            >
              <TopChromeCircleButton
                testID={isSplit ? "split-top-chrome-sidebar" : "top-chrome-sidebar"}
                icon="sidebar"
                label={tr("Show sidebar", "显示侧边栏")}
                shortcut="mod+b"
                onPress={expandSidebar}
              />
              <If when={!isSplit && collapsedBirthPersonaIds().size > 0}>
                <View testID="sidebar-toggle-birth-dot" class="pointer-events-none absolute -right-0.5 -top-0.5 size-[5.5px] rounded-full bg-brand" />
              </If>
            </View>
            <TopChromeCircleButton
              testID={isSplit ? "split-top-chrome-new-session" : "top-chrome-new-session"}
              icon="compose"
              label={tr("New session", "新建会话")}
              shortcut="mod+n"
              disabled={sidecarPhase().name !== "ready"}
              onPress={() => void openNewSessionTab({ newTab: false })}
            />
          </Presence>
          <Presence show={Boolean(parent())} class="pointer-events-auto shrink-0">
            <If when={parent()}>
              {(up) => (
                <View desktop={{ windowDrag: false }} class="max-w-44 shrink-0">
                  <BaseButton
                    testID="top-chrome-back-parent"
                    onPress={() => openDaemonSession(up().id)}
                    tooltip={tip(tf("Back to {title}", "回到 {title}", { title: up().title }), undefined, "bottom")}
                    class={`h-9 max-w-44 shrink-0 flex-row items-center gap-1 rounded-full px-3 ${GLASS_ISLAND_SURFACE} ${GLASS_ISLAND_INTERACTIVE} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
                    style={probeTopChromeStyle(glassDuringResize(GLASS_ISLAND_STYLE))}
                  >
                    <Icon name="arrowLeft" size={12} tone="subtle" />
                    <Text class={`shrink truncate ${uiType("2xs")} font-medium text-muted-foreground`}>{up().title}</Text>
                  </BaseButton>
                </View>
              )}
            </If>
          </Presence>
        </View>

        {/* Center slot: mathematically centered when it fits, clamped into the measured clear span when narrow. */}
        <View
          class="pointer-events-none absolute bottom-0 z-20 items-center justify-center"
          style={{ top: paneTopInset(), left: centerPositionerLeft(), width: centerMaxWidth() }}
        >
          <If when={props.mode() === "coding"}>
            <SessionPill
              pane={props.pane}
              splitMeta={props.splitMeta}
              holdMeta={props.holdSessionMeta}
              probeStyle={probeTopChromeStyle}
              onWidth={(width) => centerContentWidth.set(width)}
            />
          </If>
          <If when={props.mode() === "doc"}>
            <DocPill pane={props.pane} path={() => props.docPath?.()} onWidth={(width) => centerContentWidth.set(width)} />
          </If>
        </View>

        {/* Right cluster: primary pane circles (Split + Panel/More), or split pane single capsule (Swap/Promote/Close) */}
        <View
          class="pointer-events-none absolute bottom-0 right-0 top-0 z-10 flex-row items-center gap-2"
          style={{ paddingTop: paneTopInset(), paddingRight: rightInset() }}
          onLayout={(e) => rightClusterWidth.set(e.bounds.size.width)}
        >
          <If
            when={isSplit}
            else={
              <View class="pointer-events-auto flex-row items-center gap-2">
                <TopChromeCircleButton
                  testID="top-chrome-split"
                  icon="split"
                  label={isSplitOpen() ? tr("Close Split View", "关闭分屏") : tr("Split View", "分屏对话")}
                  shortcut={"mod+\\"}
                  active={isSplitOpen()}
                  onPress={() => toggleSplitView("right")}
                />
                <If
                  when={props.mode() === "persona"}
                  else={
                    <TopChromeCircleButton
                      testID="top-chrome-more"
                      icon="more"
                      label={tr("More actions", "更多操作")}
                      tipAlign="end"
                      onPress={() => {
                        const doc = props.mode() === "doc" ? props.docPath?.() : undefined;
                        void Menu.popup(doc ? documentActionMenuItems(doc, false) : codingSessionActionMenuItems());
                      }}
                    />
                  }
                >
                  <TopChromeCircleButton
                    testID="top-chrome-persona-panel"
                    icon="info"
                    label={tr("Super Agent Details", "Super Agent 详情")}
                    shortcut="mod+shift+i"
                    tipAlign="end"
                    active={personaInspector().open && personaInspector().targetPane === "primary"}
                    onPress={toggleAgentSpace}
                  />
                </If>
              </View>
            }
          >
            <View
              testID="split-chrome-controls"
              desktop={{ windowDrag: false }}
              class={`pointer-events-auto h-9 shrink-0 flex-row items-center gap-0.5 rounded-full ${isMacos26OrNewer() ? "px-1.5" : "px-[5.5px]"} ${GLASS_ISLAND_SURFACE}`}
              style={probeTopChromeStyle(glassDuringResize(GLASS_ISLAND_STYLE))}
            >
              <IconButton
                testID="split-swap"
                icon="swap"
                size="sm"
                label={tr("Swap split sides", "交换左右分屏")}
                style={{ width: 24, height: 24 }}
                onPress={swapSplitSide}
              />
              <IconButton
                testID="split-promote"
                icon="expand"
                size="sm"
                label={tr("Open in main pane", "在主视图中打开")}
                style={{ width: 24, height: 24 }}
                onPress={() => promoteSplitToPrimary(props.splitMeta?.()?.liveRef)}
              />
              <IconButton
                testID="split-close"
                icon="x"
                size="sm"
                label={tr("Close split", "关闭分屏")}
                style={{ width: 24, height: 24 }}
                onPress={closeSplit}
              />
            </View>
          </If>
        </View>
      </View>
    </View>
  );
}
