import { Clipboard, computed, effect, Overlay, Scroll, signal, Text, untracked, View, type ContextMenuEvent, type GestureResponderEvent, type InputRef, type ViewStyle } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { basename, compactPath, tildePath } from "../lib/format";
import { tr, tf } from "../lib/i18n";
import { glassDuringResize } from "../lib/resize";
import { Pip } from "../mascot/Pip";
import type { DaemonSession } from "../pi/daemon";
import type { SessionSummary } from "../pi/sessions";
import {
  activeAgentId,
  activeProjectPath,
  cancelRenaming,
  currentDaemonSession,
  currentTitle,
  currentView,
  drivingPersonaOf,
  isChatFolder,
  isCurrentSessionArchived,
  isRenaming,
  isSwitching,
  openWorkspace,
  personaCoatOf,
  renameSession,
  savedSessions,
  sessionDisplayTitle,
  sessionState,
  sidecarPhase,
  startRenaming,
  unarchiveCurrentSession,
  workspacePath,
  workspaceSessions,
} from "../store/app";
import { backend } from "../store/backend";
import { docTabTitle, revealDoc } from "../store/docs";
import { revealLabel } from "../store/editors";
import { isSessionArchived, recentWorkspaces } from "../store/prefs";
import {
  closeSplit,
  endSplitDrag,
  focusedPane,
  focusPane,
  isPointInWorkspace,
  isSplitOpen,
  isTabInSplit,
  moveSplitDrag,
  openSplit,
  promoteSplitToPrimary,
  splitDrag,
  splitTargetFromTab,
  startSplitDrag,
  swapSplitSide,
  type SplitTarget,
} from "../store/split";
import {
  activeTabId,
  addDocToNewSession,
  addDocToTab,
  chatTabSession,
  chatTabTitle,
  closeTab,
  docChatTargets,
  isDraftRef,
  newDocTab,
  openNewSessionTab,
  openSessionTab,
  openTabs,
  saveDocAs,
  selectTab,
  tabId,
  type OpenTab,
} from "../store/tabs";
import { AgentLogo } from "../ui/AgentLogo";
import { Icon } from "../ui/Icon";
import { popupHiddenStyle, popupLeavingStyle, popupStyle, Presence } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, GLASS_ISLAND_INTERACTIVE, GLASS_ISLAND_STYLE, GLASS_ISLAND_SURFACE, POPUP, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiIconSize, uiType } from "../ui/typography";
import { PersonaRunningAvatar } from "./PersonaAvatar";

/** Metadata passed into `SessionPill` when rendering inside the secondary split pane. */
export interface SplitSessionPillMeta {
  title: string;
  cwd: string;
  agentId?: string;
  branch?: string;
  session?: DaemonSession;
  liveRef?: {
    file?: string;
    daemonId?: string;
    cwd?: string;
    agentId?: string;
  };
}

// ── Shared pointer handoff for drag-to-split from SessionPill & Open tab rows ──

interface ArmedPillSplitDrag {
  startX: number;
  startY: number;
  /** Downward-only threshold for the top pill vs radial threshold for popover rows. */
  downwardOnly: boolean;
  target: SplitTarget;
  title: string;
  agentId?: string;
  onStart?: () => void;
}

let armedSplitDrag: ArmedPillSplitDrag | null = null;
let didStartSplitDrag = false;

function armPillSplitDrag(arm: ArmedPillSplitDrag) {
  armedSplitDrag = arm;
  didStartSplitDrag = false;
}

function disarmPillSplitDrag() {
  armedSplitDrag = null;
}

/** Called from `Shell`'s window-level pointer move so pulling the pill or an Open tab row hands off into split view. */
export function notifySessionPillPointerMove(x: number, y: number, pressed: boolean) {
  if (splitDrag()) return;
  if (!pressed) {
    disarmPillSplitDrag();
    return;
  }
  const arm = armedSplitDrag;
  if (!arm) return;
  const dx = x - arm.startX;
  const dy = y - arm.startY;
  const triggered = arm.downwardOnly ? dy > 16 : Math.hypot(dx, dy) > 14;
  if (!triggered || !isPointInWorkspace(x, y)) return;
  armedSplitDrag = null;
  didStartSplitDrag = true;
  arm.onStart?.();
  startSplitDrag({
    source: "tab",
    target: arm.target,
    title: arm.title,
    agentId: arm.agentId,
    x,
    y,
  });
}

/** Called from `Shell`'s window-level pointer up so a pending drag arm never lingers. */
export function notifySessionPillPointerUp() {
  disarmPillSplitDrag();
}

// ── Shared tab helpers ───────────────────────────────────────────────────────

/** Live title of an open tab: follows `currentTitle()` once landed so switches never blink. */
export function tabDisplayTitle(tab: OpenTab): string {
  if (tab.kind === "doc") return docTabTitle(tab.ref);
  if (!isSwitching() && activeTabId() === tabId(tab) && currentView().name === "chat") return currentTitle();
  return chatTabTitle(tab);
}

/** True when a session is actively working, blocked, or finished unread in the background. */
export function isTabBusyOrUnread(tab: OpenTab): boolean {
  if (tab.kind !== "chat") return false;
  const s = chatTabSession(tab);
  if (!s) return false;
  return s.status === "working" || s.status === "blocked" || s.starting === true || s.stopping === true || s.unread === true;
}

/** The live chat status mark of a session (working Pip/Super Agent avatar, blocked, failed, or unread dot). */
export function StatusMark(props: { session: () => DaemonSession | undefined }) {
  const status = () => props.session()?.status;
  const unread = () => props.session()?.unread === true;
  const working = () =>
    status() === "working" || status() === "blocked" || props.session()?.starting === true || props.session()?.stopping === true;
  const blocked = () => status() === "blocked";
  const failed = () => status() === "failed" || status() === "interrupted";
  const hasAny = () => working() || failed() || unread();
  const persona = () => drivingPersonaOf(props.session());
  return (
    <If when={hasAny()}>
      <View class="relative size-3.5 shrink-0 items-center justify-center">
        <Presence show={working() && !blocked()} accessibilityLabel={tr("Running in the background", "后台运行中")}>
          <If when={persona()} else={<Pip size={14} mood="work" />}>
            {(owner) => (
              <PersonaRunningAvatar
                avatar={() => owner().avatar}
                coat={() => personaCoatOf(owner())}
                size={14}
                testID={`tab-running-persona-${owner().personaId ?? "default"}`}
              />
            )}
          </If>
        </Presence>
        <Presence
          show={blocked()}
          accessibilityLabel={tr("Waiting for confirmation", "等待确认")}
          class="absolute inset-0 items-center justify-center"
        >
          <Icon name="clock" size={12} tone="warning" />
        </Presence>
        <Presence
          show={failed()}
          accessibilityLabel={status() === "interrupted" ? tr("Interrupted", "已中断") : tr("Failed", "已失败")}
          class="absolute inset-0 items-center justify-center"
        >
          <Icon name="alert" size={12} tone="destructive" />
        </Presence>
        <Presence
          show={!working() && !failed() && unread()}
          accessibilityLabel={tr("Finished in the background", "后台已完成")}
          class="absolute inset-0 items-center justify-center"
        >
          <View class="size-[5px] rounded-full bg-brand" />
        </Presence>
      </View>
    </If>
  );
}

/** Context menu for any open tab row (shared between SessionPill and DocPill popovers). */
export function openTabContextMenuItems(tab: OpenTab): MenuItem[] {
  const id = tabId(tab);
  const items: MenuItem[] = [];
  if (tab.kind === "chat" && activeTabId() === id && !isDraftRef(tab.ref)) {
    items.push({
      label: tr("Rename…", "重命名…"),
      disabled: sidecarPhase().name !== "ready",
      onSelect: () => startRenaming(),
    });
  }
  items.push({ label: tr("Split Right", "向右分屏"), onSelect: () => openSplit(splitTargetFromTab(tab), "right") });
  items.push({ label: tr("Split Left", "向左分屏"), onSelect: () => openSplit(splitTargetFromTab(tab), "left") });
  items.push({ type: "separator" });
  items.push({ label: tr("Close Tab", "关闭标签页"), onSelect: () => closeTab(id) });
  if (openTabs().length > 1) {
    items.push({
      label: tr("Close Other Tabs", "关闭其他标签页"),
      onSelect: () => {
        for (const t of openTabs()) if (tabId(t) !== id) closeTab(tabId(t));
      },
    });
  }
  if (tab.kind === "doc") {
    const targets = docChatTargets();
    items.push({ type: "separator" });
    items.push({
      label: targets.hasActiveDraft ? tr("Add to Current Draft", "添加到当前草稿") : tr("New Session with Document", "用新会话讨论"),
      onSelect: () =>
        targets.hasActiveDraft && targets.draftTab
          ? void addDocToTab(tab.ref, targets.draftTab, { selection: false })
          : void addDocToNewSession(tab.ref, { selection: false }),
    });
    for (const s of targets.sessions) {
      items.push({
        label: tf("Add to “{title}”", "添加到「{title}」", { title: s.title }),
        onSelect: () => void addDocToTab(tab.ref, s.tab, { selection: false }),
      });
    }
    items.push({ type: "separator" });
    items.push({
      label: revealLabel(),
      onSelect: () => void revealDoc(tab.ref),
    });
    items.push({
      label: tr("Save As…", "另存为…"),
      onSelect: () => void saveDocAs(tab.ref),
    });
    items.push({
      label: tr("Copy Path", "复制路径"),
      onSelect: () => void Clipboard.writeText(tab.ref),
    });
  }
  return items;
}

/** Shared Open Tabs list rendered inside both SessionPill and DocPill popovers. */
export function OpenTabsSection(props: { onClosePopover: () => void }) {
  return (
    <View testID="session-pill-open-tabs" class="gap-0.5 py-1.5">
      <View class="flex-row items-center justify-between px-3 pb-1">
        <Text class={`${uiType("2xs")} font-medium text-subtle`}>{tr("Open", "已打开")}</Text>
        <Text class={`${uiType("2xs")} tabular-nums text-subtle`}>{openTabs().length}</Text>
      </View>
      <Each of={openTabs()} key={(tab) => tabId(tab)}>
        {(tab, index) => {
          const id = () => tabId(tab());
          const active = () => activeTabId() === id();
          const label = computed(() => tabDisplayTitle(tab()));
          const session = () => chatTabSession(tab());
          let touchX0 = 0;
          let touchY0 = 0;
          let touchSplitStarted = false;
          return (
            <View
              testID={`session-pill-tab-${index()}`}
              role="tab"
              accessibilityLabel={label()}
              accessibilityState={{ selected: active() }}
              class={`group mx-1.5 ${uiHeight(30)} flex-row items-center gap-2 rounded-lg corner-squircle px-2 transition-colors duration-120 ease-out-quint motion-reduce:transition-none ${
                active() ? "bg-accent" : "hover:bg-accent/70"
              }`}
              onPressDown={(e) => {
                armPillSplitDrag({
                  startX: e.pagePosition.x,
                  startY: e.pagePosition.y,
                  downwardOnly: false,
                  target: splitTargetFromTab(tab()),
                  title: label(),
                  agentId: session()?.agentId,
                  onStart: props.onClosePopover,
                });
              }}
              onPress={() => {
                if (didStartSplitDrag) {
                  didStartSplitDrag = false;
                  return;
                }
                if (!openTabs().some((t) => tabId(t) === id())) return;
                selectTab(tab());
                props.onClosePopover();
              }}
              onPressUp={disarmPillSplitDrag}
              onMouseUp={(e) => {
                if (e.button === "middle") closeTab(id());
              }}
              onTouchStart={(e: GestureResponderEvent) => {
                touchX0 = e.pageX;
                touchY0 = e.pageY;
                touchSplitStarted = false;
              }}
              onTouchMove={(e: GestureResponderEvent) => {
                if (splitDrag()) {
                  moveSplitDrag(e.pageX, e.pageY);
                  return;
                }
                if (!touchSplitStarted && Math.hypot(e.pageX - touchX0, e.pageY - touchY0) > 14 && isPointInWorkspace(e.pageX, e.pageY)) {
                  touchSplitStarted = true;
                  didStartSplitDrag = true;
                  disarmPillSplitDrag();
                  startSplitDrag({
                    source: "tab",
                    target: splitTargetFromTab(tab()),
                    title: label(),
                    agentId: session()?.agentId,
                    x: e.pageX,
                    y: e.pageY,
                  });
                }
              }}
              onTouchEnd={() => {
                if (splitDrag()) {
                  endSplitDrag(true);
                  props.onClosePopover();
                }
                touchSplitStarted = false;
                disarmPillSplitDrag();
              }}
              onTouchCancel={() => {
                if (splitDrag()) {
                  endSplitDrag(false);
                  props.onClosePopover();
                }
                touchSplitStarted = false;
                disarmPillSplitDrag();
              }}
              onContextMenu={(e: ContextMenuEvent) => Menu.popup(openTabContextMenuItems(tab()), e.pagePosition)}
            >
              {tab().kind === "chat" ? (
                session()?.agentId ? (
                  <AgentLogo id={session()!.agentId} size={uiIconSize(13)} tone={active() ? "foreground" : "muted-foreground"} />
                ) : (
                  <Icon
                    name={isDraftRef(tab().ref) ? "pencil" : "terminal"}
                    size={uiIconSize(13)}
                    tone={active() ? "foreground" : "subtle"}
                    class="shrink-0"
                  />
                )
              ) : (
                <Icon name="file" size={uiIconSize(13)} tone={active() ? "foreground" : "subtle"} class="shrink-0" />
              )}
              <Text
                class={`min-w-0 flex-1 truncate ${uiType("sm")} ${
                  active() ? "font-medium text-foreground" : "text-muted-foreground group-hover:text-foreground"
                }`}
              >
                {label()}
              </Text>
              <If when={isTabInSplit(tab())}>
                <Icon name="split" size={11} tone="brand-text" class="shrink-0" />
              </If>
              {tab().kind === "chat" ? <StatusMark session={session} /> : null}
              <BaseButton
                testID={`session-pill-tab-close-${index()}`}
                accessibilityLabel={tr("Close tab", "关闭标签页")}
                onPress={() => closeTab(id())}
                class={`size-5 shrink-0 items-center justify-center rounded transition-opacity ${PRESS} ${
                  active() ? "opacity-65 hover:opacity-100" : "opacity-0 group-hover:opacity-100"
                }`}
              >
                <Icon name="x" size={11} tone="muted-foreground" />
              </BaseButton>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

/** Shared popover footer: New Tab & New Document. */
export function PopoverTabFooter(props: { onClosePopover: () => void }) {
  return (
    <View testID="session-pill-footer" class="flex-row items-center gap-1 border-t border-border/70 p-1.5">
      <BaseButton
        testID="session-pill-new-tab"
        accessibilityLabel={tr("New Tab", "新建标签页")}
        onPress={() => {
          props.onClosePopover();
          void openNewSessionTab({ newTab: true });
        }}
        class={`${uiHeight(28)} flex-1 flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
      >
        <Icon name="plus" size={13} tone="muted-foreground" />
        <Text class={`${uiType("xs")} font-medium text-foreground`}>{tr("New Tab", "新建标签页")}</Text>
      </BaseButton>
      <View class="h-4 w-px bg-border/70" />
      <BaseButton
        testID="session-pill-new-doc"
        accessibilityLabel={tr("New Document", "新建文档")}
        onPress={() => {
          props.onClosePopover();
          void newDocTab();
        }}
        class={`${uiHeight(28)} flex-1 flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
      >
        <Icon name="filePlus" size={13} tone="muted-foreground" />
        <Text class={`${uiType("xs")} font-medium text-foreground`}>{tr("New Document", "新建文档")}</Text>
      </BaseButton>
    </View>
  );
}

/** Inline rename field shown directly inside the primary SessionPill when renaming via double-click or menu. */
function InlinePillRenameField() {
  const name = signal(sessionState()?.sessionName ?? currentTitle());
  const anchor = signal<InputRef | undefined>(undefined);
  const commit = () => {
    if (isRenaming()) void renameSession(name());
  };
  return (
    <>
      <Input
        ref={(ref) => {
          if (ref) anchor.set(ref);
        }}
        value={name()}
        onChange={({ value }) => name.set(value)}
        onSubmit={commit}
        onBlur={commit}
        autoFocus
        scrollbar={false}
        accessibilityLabel={tr("Session name", "会话名称")}
        placeholder={tr("Name this session", "为会话命名")}
        class={`${uiHeight(24, { max: 26 })} w-44 min-w-0 rounded-full px-2 ${uiType("sm")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
      />
      <If when={anchor()}>
        {(field) => <Overlay anchor={field()} onPressOutside={commit} onCancel={cancelRenaming} />}
      </If>
    </>
  );
}

interface RecentSessionEntry {
  cwd: string;
  session: SessionSummary;
  title: string;
}

const RECENT_LIMIT = 5;

/** Collects up to 5 recent non-archived sessions across workspaces, skipping ones already open in tabs. */
function recentSessionsForPopover(): RecentSessionEntry[] {
  const openPaths = new Set<string>();
  for (const tab of openTabs()) {
    if (tab.kind !== "chat") continue;
    if (tab.ref) openPaths.add(tab.ref);
    if (tab.file) openPaths.add(tab.file);
    const ds = chatTabSession(tab);
    if (ds?.file) openPaths.add(ds.file);
  }
  const activeFile = sessionState()?.sessionFile;
  if (activeFile) openPaths.add(activeFile);

  const activeProj = activeProjectPath();
  const saved = savedSessions();
  const byWs = workspaceSessions();
  const seenWorkspaces = new Set<string>();
  const seenFiles = new Set<string>();
  const candidates: RecentSessionEntry[] = [];

  for (const cwd of recentWorkspaces()) {
    if (!cwd || seenWorkspaces.has(cwd)) continue;
    seenWorkspaces.add(cwd);
    const list = cwd === activeProj ? saved : (byWs[cwd] ?? []);
    for (const session of list) {
      if (!session.path || seenFiles.has(session.path) || openPaths.has(session.path)) continue;
      if (isSessionArchived(session.path)) continue;
      seenFiles.add(session.path);
      candidates.push({
        cwd,
        session,
        title: sessionDisplayTitle(session, tr("New session", "新会话")),
      });
    }
  }
  candidates.sort((a, b) => (b.session.modified ?? 0) - (a.session.modified ?? 0));
  return candidates.slice(0, RECENT_LIMIT);
}

/**
 * The centered floating Liquid Glass pill for a Coding Session pane.
 *
 * - Primary pane: shows engine logo, title, workspace, worktree branch, live
 *   status mark, quiet tab count (plus brand dot if another tab is busy/unread),
 *   and chevron. Click opens a 320pt popover with inline rename, workspace &
 *   worktree actions, open tabs switcher (with close & drag-to-split), recent
 *   sessions, and New Tab / New Document footer. Double-click renames in place;
 *   dragging downward starts a split.
 * - Split pane: shows the split chat's engine logo, title, workspace, branch,
 *   live status, and focused brand dot.
 */
export function SessionPill(props: {
  pane: "primary" | "split";
  splitMeta?: () => SplitSessionPillMeta | undefined;
  probeStyle?: (style: ViewStyle | undefined) => ViewStyle | undefined;
  onWidth?: (width: number) => void;
}) {
  const isSplit = props.pane === "split";
  const open = signal(false);
  const renameDraft = signal("");

  const activeTab = computed(() => {
    const id = activeTabId();
    return openTabs().find((t) => tabId(t) === id) ?? openTabs()[0];
  });

  const primarySession = computed(() => {
    const cur = currentDaemonSession();
    if (cur) return cur;
    const tab = activeTab();
    return tab ? chatTabSession(tab) : undefined;
  });

  const title = computed(() => {
    if (isSplit) return props.splitMeta?.()?.title || tr("New session", "新会话");
    return currentTitle();
  });

  const cwd = computed(() => {
    if (isSplit) return props.splitMeta?.()?.cwd ?? "";
    return activeProjectPath() || workspacePath() || primarySession()?.cwd || "";
  });

  const place = computed(() => {
    const dir = cwd();
    if (!dir || isChatFolder(dir)) return "";
    const name = basename(dir);
    return name && name !== title() ? name : "";
  });

  const worktree = computed(() => {
    if (isSplit) {
      const branch = props.splitMeta?.()?.branch;
      return branch ? { branch, path: props.splitMeta?.()?.cwd ?? "" } : undefined;
    }
    return currentDaemonSession()?.worktree;
  });

  const agentId = computed(() => {
    if (isSplit) return props.splitMeta?.()?.agentId;
    return primarySession()?.agentId ?? activeAgentId();
  });

  const isDraft = computed(() => {
    if (isSplit) return false;
    const tab = activeTab();
    return Boolean(!tab || (tab.kind === "chat" && isDraftRef(tab.ref) && !sessionState()?.sessionFile));
  });

  const canRename = computed(() => !isSplit && !isDraft() && sidecarPhase().name === "ready");
  const isFocused = computed(() => isSplitOpen() && focusedPane() === props.pane);
  const tabCount = computed(() => openTabs().length);
  const otherTabWorking = computed(() => {
    if (isSplit || tabCount() <= 1) return false;
    const active = activeTabId();
    return openTabs().some((t) => tabId(t) !== active && isTabBusyOrUnread(t));
  });

  const recents = computed(() => (open() && !isSplit ? recentSessionsForPopover() : []));

  // Sync the popover's inline rename draft when opening.
  let wasOpen = false;
  effect(() => {
    const isOpen = open();
    if (isOpen && !wasOpen) {
      renameDraft.set(untracked(() => sessionState()?.sessionName ?? currentTitle()));
    }
    wasOpen = isOpen;
  });

  const commitPopoverRename = () => {
    if (!canRename()) return;
    const next = renameDraft().trim();
    const cur = (sessionState()?.sessionName ?? currentTitle()).trim();
    if (next && next !== cur) void renameSession(next);
  };

  const pillGlass = () => {
    const base = glassDuringResize(GLASS_ISLAND_STYLE);
    return props.probeStyle ? props.probeStyle(base) : base;
  };

  const startInPlaceRename = () => {
    if (!canRename()) return;
    open.set(false);
    startRenaming();
  };

  let pillTouchY0 = 0;
  let pillTouchSplitStarted = false;

  const pillTrigger = () => {
    const renaming = !isSplit && isRenaming();
    const session = () => (isSplit ? props.splitMeta?.()?.session : primarySession());
    return (
      <View
        testID={isSplit ? "split-session-pill" : "session-pill"}
        desktop={{ windowDrag: false }}
        role="button"
        accessibilityLabel={title()}
        onLayout={(e) => props.onWidth?.(e.bounds.size.width)}
        class={`pointer-events-auto h-9 min-w-0 max-w-full flex-row items-center gap-1.5 rounded-full pl-3 pr-2.5 transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${GLASS_ISLAND_SURFACE} ${GLASS_ISLAND_INTERACTIVE} ${FOCUS_RING}`}
        style={pillGlass()}
        onPressDown={(e) => {
          if (isSplit) {
            focusPane("split");
            return;
          }
          if (renaming) return;
          if (e.clickCount >= 2 && canRename()) {
            disarmPillSplitDrag();
            startInPlaceRename();
            return;
          }
          const tab = activeTab();
          if (tab) {
            armPillSplitDrag({
              startX: e.pagePosition.x,
              startY: e.pagePosition.y,
              downwardOnly: true,
              target: splitTargetFromTab(tab),
              title: title(),
              agentId: agentId(),
              onStart: () => open.set(false),
            });
          }
        }}
        onPressUp={disarmPillSplitDrag}
        onTouchStart={(e: GestureResponderEvent) => {
          if (isSplit || renaming) return;
          pillTouchY0 = e.pageY;
          pillTouchSplitStarted = false;
        }}
        onTouchMove={(e: GestureResponderEvent) => {
          if (isSplit || renaming) return;
          if (splitDrag()) {
            moveSplitDrag(e.pageX, e.pageY);
            return;
          }
          if (!pillTouchSplitStarted && e.pageY - pillTouchY0 > 16 && isPointInWorkspace(e.pageX, e.pageY)) {
            const tab = activeTab();
            if (!tab) return;
            pillTouchSplitStarted = true;
            didStartSplitDrag = true;
            disarmPillSplitDrag();
            open.set(false);
            startSplitDrag({
              source: "tab",
              target: splitTargetFromTab(tab),
              title: title(),
              agentId: agentId(),
              x: e.pageX,
              y: e.pageY,
            });
          }
        }}
        onTouchEnd={() => {
          if (splitDrag()) endSplitDrag(true);
          pillTouchSplitStarted = false;
          disarmPillSplitDrag();
        }}
        onTouchCancel={() => {
          if (splitDrag()) endSplitDrag(false);
          pillTouchSplitStarted = false;
          disarmPillSplitDrag();
        }}
        onContextMenu={(e: ContextMenuEvent) => {
          if (isSplit) {
            Menu.popup(
              [
                { label: tr("Swap split sides", "交换左右分屏"), onSelect: swapSplitSide },
                { label: tr("Open in main pane", "在主视图中打开"), onSelect: () => promoteSplitToPrimary(props.splitMeta?.()?.liveRef) },
                { type: "separator" },
                { label: tr("Close split", "关闭分屏"), onSelect: closeSplit },
              ],
              e.pagePosition,
            );
            return;
          }
          const tab = activeTab();
          if (tab) Menu.popup(openTabContextMenuItems(tab), e.pagePosition);
        }}
      >
        <If when={isFocused()}>
          <View testID={isSplit ? "split-pane-focus-dot" : "primary-pane-focus-dot"} class="size-1.5 shrink-0 rounded-full bg-brand" />
        </If>
        <If
          when={Boolean(agentId())}
          else={<Icon name={isDraft() ? "pencil" : "terminal"} size={14} tone="foreground" class="shrink-0" />}
        >
          <AgentLogo id={agentId()!} size={14} tone="foreground" />
        </If>
        <If
          when={renaming}
          else={
            <Text
              testID={isSplit ? "split-pane-title" : "session-pill-title"}
              class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}
            >
              {title()}
            </Text>
          }
        >
          <InlinePillRenameField />
        </If>
        <If when={!renaming && Boolean(place())}>
          <Text testID="session-pill-workspace" class={`max-w-24 shrink-0 truncate ${uiType("2xs")} text-subtle`}>
            {place()}
          </Text>
        </If>
        <If when={!renaming && Boolean(worktree()?.branch)}>
          <View class="max-w-24 shrink-0 flex-row items-center gap-0.5">
            <Icon name="fork" size={10} tone="subtle" class="shrink-0" />
            <Text testID="session-pill-branch" class={`min-w-0 shrink truncate font-mono ${uiType("2xs")} text-subtle`}>
              {worktree()!.branch}
            </Text>
          </View>
        </If>
        <If when={!renaming}>
          <StatusMark session={session} />
        </If>
        <If when={!isSplit && !renaming && tabCount() > 1}>
          <View
            testID="session-pill-tab-count"
            class="shrink-0 flex-row items-center gap-1 rounded-full bg-muted/75 px-1.5 py-0.5"
          >
            <Text class={`${uiType("2xs")} font-medium tabular-nums text-muted-foreground`}>{tabCount()}</Text>
            <If when={otherTabWorking()}>
              <View testID="session-pill-other-working" class="size-1.5 rounded-full bg-brand" />
            </If>
          </View>
        </If>
        <If when={!renaming}>
          <Icon name="chevronDown" size={11} tone="subtle" class="shrink-0" />
        </If>
      </View>
    );
  };

  if (isSplit) {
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
        trigger={pillTrigger()}
      >
        <View testID="split-session-popover" class="w-64 py-1.5">
          <If when={Boolean(cwd() && !isChatFolder(cwd()))}>
            <View class="flex-row items-center gap-2 border-b border-border/70 px-3 pb-2 pt-1">
              <Icon name="folder" size={13} tone="subtle" class="shrink-0" />
              <View class="min-w-0 flex-1">
                <Text class={`truncate ${uiType("xs")} font-medium text-foreground`}>{basename(cwd())}</Text>
                <Text class={`truncate ${uiType("2xs")} text-subtle`}>{compactPath(tildePath(cwd(), backend().home()), 34)}</Text>
              </View>
              <BaseButton
                accessibilityLabel={revealLabel()}
                tooltip={tip(revealLabel())}
                onPress={() => {
                  open.set(false);
                  void openWorkspace(cwd());
                }}
                class={`size-7 items-center justify-center rounded-md corner-squircle ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Icon name="folderOpen" size={13} tone="muted-foreground" />
              </BaseButton>
            </View>
          </If>
          <View class="gap-0.5 p-1.5">
            <BaseButton
              onPress={() => {
                open.set(false);
                promoteSplitToPrimary(props.splitMeta?.()?.liveRef);
              }}
              class={`${uiHeight(30)} flex-row items-center gap-2 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="expand" size={13} tone="muted-foreground" />
              <Text class={`${uiType("sm")} text-foreground`}>{tr("Open in main pane", "在主视图中打开")}</Text>
            </BaseButton>
            <BaseButton
              onPress={() => {
                open.set(false);
                swapSplitSide();
              }}
              class={`${uiHeight(30)} flex-row items-center gap-2 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="swap" size={13} tone="muted-foreground" />
              <Text class={`${uiType("sm")} text-foreground`}>{tr("Swap split sides", "交换左右分屏")}</Text>
            </BaseButton>
            <BaseButton
              onPress={() => {
                open.set(false);
                closeSplit();
              }}
              class={`${uiHeight(30)} flex-row items-center gap-2 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="x" size={13} tone="muted-foreground" />
              <Text class={`${uiType("sm")} text-foreground`}>{tr("Close split", "关闭分屏")}</Text>
            </BaseButton>
          </View>
        </View>
      </Popover>
    );
  }

  return (
    <Popover
      open={open()}
      onOpenChange={(e) => {
        if (e.open) {
          if (didStartSplitDrag) {
            didStartSplitDrag = false;
            return;
          }
          if (isRenaming()) return;
        } else if (open()) {
          commitPopoverRename();
        }
        open.set(e.open);
      }}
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
      trigger={pillTrigger()}
    >
      <View
        testID="session-pill-popover"
        class={`w-80 ${splitDrag() ? "pointer-events-none opacity-0" : ""}`}
      >
        {/* 1. Inline rename field */}
        <If when={canRename()}>
          <View class="border-b border-border/70 p-2.5">
            <Input
              testID="session-pill-rename-input"
              value={renameDraft()}
              onChange={({ value }) => renameDraft.set(value)}
              onSubmit={() => {
                commitPopoverRename();
                open.set(false);
              }}
              onBlur={commitPopoverRename}
              accessibilityLabel={tr("Session name", "会话名称")}
              placeholder={tr("Name this session", "为会话命名")}
              class={`${uiHeight(30)} w-full rounded-lg corner-squircle px-2.5 ${uiType("sm")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
            />
          </View>
        </If>

        {/* 2. Workspace row, worktree row, unarchive if archived */}
        <If when={Boolean((cwd() && !isChatFolder(cwd())) || worktree() || isCurrentSessionArchived())}>
          <View class="gap-1 border-b border-border/70 px-2.5 py-2">
            <If when={Boolean(cwd() && !isChatFolder(cwd()))}>
              <View testID="session-pill-workspace-row" class="flex-row items-center gap-2">
                <Icon name="folder" size={13} tone="subtle" class="shrink-0" />
                <View class="min-w-0 flex-1">
                  <Text class={`truncate ${uiType("xs")} font-medium text-foreground`}>{basename(cwd())}</Text>
                  <Text class={`truncate ${uiType("2xs")} text-subtle`}>
                    {compactPath(tildePath(cwd(), backend().home()), 38)}
                  </Text>
                </View>
                <BaseButton
                  testID="session-pill-reveal-workspace"
                  accessibilityLabel={revealLabel()}
                  tooltip={tip(revealLabel())}
                  onPress={() => {
                    open.set(false);
                    void openWorkspace(cwd());
                  }}
                  class={`size-7 items-center justify-center rounded-md corner-squircle ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="folderOpen" size={13} tone="muted-foreground" />
                </BaseButton>
                <BaseButton
                  testID="session-pill-new-in-workspace"
                  accessibilityLabel={tr("New session", "新建会话")}
                  tooltip={tip(tr("New session", "新建会话"))}
                  onPress={() => {
                    open.set(false);
                    void openNewSessionTab({ newTab: false, cwd: cwd() });
                  }}
                  class={`size-7 items-center justify-center rounded-md corner-squircle ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="plus" size={13} tone="muted-foreground" />
                </BaseButton>
              </View>
            </If>
            <If when={worktree()}>
              {(wt) => (
                <BaseButton
                  testID="session-pill-worktree-row"
                  onPress={() => {
                    open.set(false);
                    void openWorkspace(wt().path);
                  }}
                  tooltip={tip(tf("Open worktree {path}", "打开工作树目录 {path}", { path: tildePath(wt().path, backend().home()) }))}
                  class={`${uiHeight(28)} flex-row items-center gap-2 rounded-lg corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="fork" size={12} tone="subtle" class="shrink-0" />
                  <Text class={`min-w-0 flex-1 truncate font-mono ${uiType("xs")} text-muted-foreground`}>{wt().branch}</Text>
                  <Icon name="external" size={11} tone="subtle" class="shrink-0" />
                </BaseButton>
              )}
            </If>
            <If when={isCurrentSessionArchived()}>
              <BaseButton
                testID="titlebar-archived-chip"
                onPress={() => {
                  void unarchiveCurrentSession();
                  open.set(false);
                }}
                class={`${uiHeight(28)} flex-row items-center gap-2 rounded-lg corner-squircle bg-muted/65 px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Icon name="unarchive" size={12} tone="muted-foreground" class="shrink-0" />
                <Text class={`min-w-0 flex-1 ${uiType("xs")} text-muted-foreground`}>{tr("Archived", "已归档")}</Text>
                <Text class={`${uiType("2xs")} font-medium text-brand-text`}>{tr("Unarchive", "取消归档")}</Text>
              </BaseButton>
            </If>
          </View>
        </If>

        <Scroll class="max-h-80">
          {/* 3. Open tabs list */}
          <OpenTabsSection onClosePopover={() => open.set(false)} />

          {/* 4. Recent 5 sessions */}
          <If when={recents().length > 0}>
            <View testID="session-pill-recent" class="gap-0.5 border-t border-border/70 py-1.5">
              <Text class={`px-3 pb-1 ${uiType("2xs")} font-medium text-subtle`}>{tr("Recent", "最近")}</Text>
              <Each of={recents()} key={(item) => `${item.cwd}:${item.session.path}`}>
                {(item, index) => (
                  <BaseButton
                    testID={`session-pill-recent-${index()}`}
                    onPress={() => {
                      open.set(false);
                      void openSessionTab(item().session.path, item().cwd, { agentId: item().session.agentId });
                    }}
                    class={`mx-1.5 ${uiHeight(30)} flex-row items-center gap-2 rounded-lg corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <If
                      when={Boolean(item().session.agentId)}
                      else={<Icon name="terminal" size={13} tone="subtle" class="shrink-0" />}
                    >
                      <AgentLogo id={item().session.agentId!} size={13} tone="muted-foreground" />
                    </If>
                    <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-foreground`}>{item().title}</Text>
                    <If when={!isChatFolder(item().cwd)}>
                      <Text class={`max-w-20 shrink-0 truncate ${uiType("2xs")} text-subtle`}>{basename(item().cwd)}</Text>
                    </If>
                  </BaseButton>
                )}
              </Each>
            </View>
          </If>
        </Scroll>

        {/* 5. Footer: New Tab, New Document */}
        <PopoverTabFooter onClosePopover={() => open.set(false)} />
      </View>
    </Popover>
  );
}
