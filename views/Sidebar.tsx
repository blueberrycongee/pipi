import { Clipboard, cleanup, computed, createAnimatedValue, effect, keymap, List, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import type { ContextMenuEvent, JSX, MouseEvent, PressEvent, ScrollRef } from "nsh";
import { AlertDialog, Button as BaseButton, Collapsible } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { SHEET_INSET, titleBarArea } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import { basename } from "../lib/format";
import { undoableAction } from "../lib/undoable";
import { isEphemeralWorkspacePath } from "../lib/workspace-path";
import { tp, tr, tf } from "../lib/i18n";
import { compactLayout, hapticLight, hapticSelection, isMobile, isTouchLayout } from "../lib/layout";
import { Pip } from "../mascot/Pip";
import type { DaemonSession } from "../pi/daemon";
import type { SessionSummary } from "../pi/sessions";
import { AgentLogo } from "../ui/AgentLogo";
import {
  activeAgentId,
  activeProjectPath as openFolderPath,
  addWorkspace,
  archivedSessionItems,
  archiveDaemonSession,
  archiveSession,
  availableAgents,
  chatFolder,
  childTopologyOfOpen,
  chooseWorkspace,
  closeWorkspace,
  copyText,
  currentDaemonId,
  currentTitle,
  currentView,
  daemonRootEarnsRow,
  daemonRunningOf,
  daemonSessionNeedsAttention,
  daemonSessionTitle,
  daemonSessionTopology,
  daemonStatusOf,
  daemonTopologyByFile,
  daemonTopologyOfId,
  daemonTreePlace,
  daemonUnreadOf,
  daemonVolatileOf,
  sidebarSessionParent,
  sidebarSessionDepth,
  drivingPersonaOf,
  isChatFolder,
  isDaemonTaskSession,
  isDraftAhead,
  isPaletteOpen,
  isPersonaDrivenSession,
  isPersonaFolder,
  isRunning,
  isSessionRunning,
  isSessionUnread,
  leaveSettings,
  leaveStage,
  openWorkspace,
  pendingSession,
  personaCoatOf,
  personaOwnerOfSession,
  personalAgentIds,
  pinnedPersonalAgentIds,
  placeLabel,
  projectCwdOf,
  removeDaemonSession,
  removeSession,
  setDaemonDeletionPending,
  setPaletteOpen,
  setSessionDeletionPending,
  savedSessions,
  sessionDisplayTitle,
  sessionsReady,
  sessionState,
  showChat,
  underlyingView,
  showSettings,
  sidecarPhase,
  startRenaming,
  stopDaemonSession,
  unarchiveSession,
  workspaceSessions,
  markBoot,
  missingWorkspaces,
} from "../store/app";
import { chooseDocsFolder, type NoteSummary, notes, revealDoc, revealDocsFolder } from "../store/docs";
import { revealLabel } from "../store/editors";
import {
  addDocToNewSession,
  addDocToTab,
  deleteNote,
  docChatTargets,
  docTabTitle,
  newDocTab,
  openDaemonSessionTab,
  openDocTab,
  openNewChatTab,
  openNewSessionTab,
  openSessionTab,
  openTabs,
  pickDocTab,
  saveDocAs,
} from "../store/tabs";
import { openSplit, splitTarget, type SplitTarget } from "../store/split";
import { activeAutomationCount, openAutomations } from "../store/triggers";
import {
  archivedSessions,
  docRankOverrides,
  ensureWorkspaceListed,
  forgetWorkspace,
  isGroupCollapsed,
  isSessionArchived,
  isWorkspaceCollapsed,
  recentRankOverrides,
  recentWorkspaces,
  reorderWorkspaces,
  sessionRankOverrides,
  setActiveWorkspaceOnly,
  setDocRankOverrides,
  setGroupCollapsed,
  setRecentRankOverrides,
  setSessionRankOverrides,
  setSidebarOpen,
  setWorkspaceCollapsed,
  sidebarOpen,
  sidebarShown,
  toggleGroupCollapsed,
  toggleWorkspaceCollapsed,
} from "../store/prefs";
import { IconButton } from "../ui/Button";
import { DotMatrixSpinner } from "../ui/DotMatrixSpinner";
import { Icon, type IconName } from "../ui/Icon";
import { popupMenu } from "../ui/menu";
import { animateNextLayout, appForeground, delayedFade, EASING, Presence, Reveal } from "../ui/motion";
import { FOCUS_RING, HOVER_REVEAL, PRESS, WALLPAPER_FROST } from "../ui/styles";
import { uiHeight, uiIconSize, uiRowHeight, uiType } from "../ui/typography";
import { PersonaRunningAvatar } from "./PersonaAvatar";
import { PipRow } from "./PipRow";
import { nextSidebarWindowStart, sidebarWindowRowsFor } from "./sidebar-window";
import {
  armMouseDrag,
  cancelSidebarDrag,
  clearRowDragPress,
  configureSidebarDrag,
  disarmMouseDrag,
  DropRow,
  endMouseDrag,
  finishDrag,
  hoverGroup,
  pointerResting,
  registerDropList,
  registerSidebarDragScroll,
  rowDrag,
  sidebarDragMove,
  sidebarDragScrolled,
} from "./sidebar-drag";

export { notifySidebarPointerMove, notifySidebarPointerUp } from "./sidebar-drag";

/** A row inside an expanded workspace folder: a saved session. */
type FolderItem = { id: string; session?: SessionSummary; child?: DaemonSession };

type GroupId = "workspaces" | "recents" | "docs" | "archived";

/** A row in 最近: a saved session, or a daemon session of a tree with no saved row to hang under. */
export type RecentItem = { id: string; session?: SessionSummary; child?: DaemonSession; cwd?: string };

/** How many sessions 最近 lists before its footer offers to show the rest. */
const RECENT_LIMIT = 100;
/** How many documents 文档 lists before its footer offers to show the rest. */
const DOCS_LIMIT = 10;
/** Optimistically closes the mobile drawer on tap so remote session loads run behind its close animation. */
let onMobileSelect: (() => void) | undefined;
/** The phone's 工作区 page shows the folder tree alone: the people, the recent
 * conversations, the new-session row and Settings each have their own place there. */
const foldersOnly = signal(false);
/** What the list leaves free at its end for chrome that floats over it (the phone's tab bar). */
const footInset = signal(0);
function closeMobileDrawer() {
  if (!platform.desktop || compactLayout()) setSidebarOpen(false);
  onMobileSelect?.();
}
const ICON_SLOT = "size-5 shrink-0 items-center justify-center";
/** Trailing 24pt slot (`right-1` inside `px-2`) centered vertically on the row's dynamic height. */
const TRAILING_SLOT = "pointer-events-none absolute right-1 size-6 flex-row items-center justify-center";
const rowTrailingTop = () => Math.round((uiRowHeight(28) - 24) / 2);
const groupActionTop = () => Math.round((uiRowHeight(24) - 24) / 2);
/**
 * Window controls stand at the sidebar strip's left end (macOS's traffic
 * lights; a Linux layout can place them there too — `titleBar().left`).
 * `platform.os` covers them headless, where `titleBar()` reports zeros.
 */
const leftControls = () => platform.os === "macos" || titleBarArea().left > 0;
/** True when the platform's primary modifier (⌘ on macOS, Ctrl elsewhere) was held on a press. */
const isModPress = (e?: { modifiers?: { platform?: boolean; control?: boolean } }) =>
  Boolean(platform.os === "macos" ? e?.modifiers?.platform : e?.modifiers?.control);
function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

const sameEngine = (
  a: { id: string; name: string; available: boolean },
  b: { id: string; name: string; available: boolean },
) => a.id === b.id && a.name === b.name && a.available === b.available;

const sameLabel = (a: { name: string; parent?: string }, b: { name: string; parent?: string }) =>
  a.name === b.name && a.parent === b.parent;

/** The open project folder; Pip's folder of notes is no project, so with Pip open none is. */
const activeProjectPath = computed(() => {
  const cwd = openFolderPath();
  return isPersonaFolder(cwd) ? "" : cwd;
});
const currentViewName = computed(() => currentView().name);
const activeViewName = computed(() => (currentViewName() === "automations" ? "automations" : underlyingView().name));
const activeDocId = computed(() => {
  const v = underlyingView();
  return v.name === "doc" ? v.docId : undefined;
});
const ROW_PRESS = `${PRESS} ${FOCUS_RING} hover:bg-sidebar-accent group-hover:bg-sidebar-accent active:bg-sidebar-accent`;
/** A pressable's own hover background, dropped the same way. */
const calm = (classes: string) => (pointerResting() ? classes.replace(" hover:bg-sidebar-accent", "") : classes);
/** A row's hover action is inert under a resting pointer too: never shown, it cannot be pressed blind. */
const inert = (classes: string) => (pointerResting() ? `${classes} pointer-events-none` : classes);
/** The group each session was last clicked in (`ownsActiveSession`). */
const chosenGroups = signal<Record<string, GroupId>>({});
/** Which group (`workspaces` or `recents`) owns the open draft session's highlight. */
const draftGroup = signal<GroupId>("workspaces");
let explicitDraftGroup: GroupId | undefined;

/**
 * The open project folders — exactly what the person listed. Viewing a session
 * is not adopting its folder: an unlisted or scratch `cwd` never fabricates a
 * top-level row. Only a truly empty list (first run, before prefs are written)
 * falls back to the folder already on screen.
 */
const projects = computed(
  () => {
    const list = recentWorkspaces();
    if (list.length) return list;
    const active = activeProjectPath();
    if (!active || isChatFolder(active) || isPersonaFolder(active) || isEphemeralWorkspacePath(active)) return list;
    return [active];
  },
  { equals: sameItems },
);

const WORKSPACE_LIMIT = 6;
const workspacesExpanded = signal(false);
/** A workspace folder lists its sessions in batches: eight at first, eight more per 展开更多. */
const WORKSPACE_SESSION_BATCH = 8;
/** How many batches each folder has revealed — remembered across a fold, reset only with the app. */
const workspaceSessionBatches = signal<Record<string, number>>({});
const workspaceBatchCount = (cwd: string) => workspaceSessionBatches()[cwd] ?? 1;
const revealWorkspaceBatch = (cwd: string) =>
  workspaceSessionBatches.update((all) => ({ ...all, [cwd]: workspaceBatchCount(cwd) + 1 }));
const ensureWorkspaceBatches = (cwd: string, batches: number) => {
  if (batches > untracked(() => workspaceBatchCount(cwd))) workspaceSessionBatches.update((all) => ({ ...all, [cwd]: batches }));
};
const findUnitIndex = (units: readonly FolderItem[][], file: string | undefined, daemonId: string | undefined): number =>
  units.findIndex((unit) =>
    unit.some(
      (item) =>
        (item.session && item.session.path === file) ||
        (item.child && (item.child.id === daemonId || (item.child.file !== undefined && item.child.file === file))),
    ),
  );
const collapsedLimit = computed(() => {
  const all = projects();
  const active = activeProjectPath();
  const activeIndex = active && !isChatFolder(active) ? all.indexOf(active) : -1;
  return Math.max(WORKSPACE_LIMIT, activeIndex + 1);
});
const shownProjects = computed(
  () => {
    const all = projects();
    if (workspacesExpanded()) return all;
    return all.slice(0, collapsedLimit());
  },
  { equals: sameItems },
);

/** The folders 最近 gathers sessions from: every open project, and the chat folder. */
const recentFolders = computed(() => [...projects(), chatFolder()], { equals: sameItems });

const titleOf = (session: SessionSummary) => sessionDisplayTitle(session, tr("New session", "新会话"));

/** The daemon session open on screen (or where a session change is heading) — topology tier only. */
const openDaemon = computed(() => {
  const pending = pendingSession();
  if (pending) return pending.daemonId ? daemonTopologyOfId(pending.daemonId) : daemonTopologyByFile(pending.file);
  return daemonTopologyOfId(currentDaemonId());
});

/**
 * The open session has no row of its own yet: it is not in the saved list. Pi
 * assigns its sessionFile on startup while other engines get one with the first
 * message, and the list only catches up once a run settles, so the draft row
 * stays until the saved row takes its place, never leaving a gap between them.
 * While a session change is under way, its destination decides instead.
 */
const openDaemonId = computed(() => pendingSession()?.daemonId ?? currentDaemonId());

/** Every daemon session currently open on screen or in a tab: its attention is the person's. */
const openTabDaemonIds = computed<ReadonlySet<string>>(
  () => {
    const ids = new Set<string>();
    const current = openDaemonId();
    if (current) ids.add(current);
    // A session open in the split pane is as attended as one in a tab.
    const splitChat = splitTarget();
    if (splitChat?.kind === "chat" && splitChat.daemonId) ids.add(splitChat.daemonId);
    for (const tab of openTabs()) {
      if (tab.kind !== "chat" || !tab.ref) continue;
      if (tab.ref.startsWith("daemon:")) {
        ids.add(tab.ref.slice("daemon:".length));
        continue;
      }
      const ds = daemonTopologyByFile(tab.ref) ?? daemonTopologyByFile(tab.file);
      if (ds) ids.add(ds.id);
    }
    return ids;
  },
  { equals: sameStringSet },
);

/**
 * Whether a Super Agent's unlisted/ephemeral child earns a row in 最近 right
 * now. Live, waiting, unread, or open runs do. A settled child in a real folder
 * — its owner's persona folder included — stays reachable there; only a settled
 * scratch run recedes back to its parent.
 */
function unlistedPersonaChildEarnsRecentRow(ds: DaemonSession, openIds: ReadonlySet<string>): boolean {
  if (daemonSessionNeedsAttention(ds, openIds)) return true;
  return !isEphemeralWorkspacePath(ds.cwd) && personaOwnerOfSession(ds) !== undefined;
}

export const isDraftSession = computed(() => {
  const ds = openDaemon();
  if (isDaemonTaskSession(ds)) return false;
  const pending = pendingSession();
  if (pending) return !pending.file;
  const current = sessionState();
  if (!current) return false;
  return !current.sessionFile || !savedSessions().some((s) => s.path === current.sessionFile);
});

/** The session file the sidebar marks as open: where a change is heading, else the one on screen. */
const openFile = computed(() => {
  const pending = pendingSession();
  return pending ? pending.file : sessionState()?.sessionFile;
});

/** The active folder's list can be trusted: its agent is ready, or a session change knows where it lands. */
const listSteady = computed(() => sidecarPhase().name === "ready" || pendingSession() !== undefined);

/** True on a fresh single-folder install with nothing saved, archived, or written yet. */
const singleEmpty = computed(() => {
  const allProjects = projects();
  if (allProjects.length !== 1) return false;
  return (
    !isChatFolder(activeProjectPath()) &&
    savedSessions().length === 0 &&
    sessionsOf(allProjects[0]).length === 0 &&
    sessionsOf(chatFolder()).length === 0 &&
    notes().length === 0 &&
    archivedSessionItems().length === 0 &&
    !daemonSidebarIndex().all.some(
      (ds) => !(isDraftSession() && ds.id === openDaemonId()) && (Boolean(ds.parentId) || daemonRootEarnsRow(ds)),
    ) &&
    sessionsReady() &&
    listSteady()
  );
});

/** Whether 最近 surfaces the open unsaved draft session at its top. */
const hasRecentDraft = computed(() => Boolean(activeProjectPath()) && listSteady() && isDraftSession() && !singleEmpty());

/**
 * True when a draft slot closes because the draft session itself just entered
 * `savedSessions()` (rather than the user switching away): the saved `SessionRow`
 * takes its exact place in the same commit, so collapsing the draft slot would
 * briefly show the session twice.
 */
const draftGraduated = computed(() => {
  if (isDraftSession() || pendingSession()?.file) return false;
  const file = sessionState()?.sessionFile;
  return Boolean(file && savedSessions().some((s) => s.path === file));
});

/** Animates explicit sidebar list edits without ever touching layout animation during a run (`AGENTS.md`). */
function animateSidebarList() {
  // Animated or not (a run vetoes the motion but the rows still move), rows are
  // about to pass under the pointer: it is resting until it says otherwise.
  pointerResting.set(true);
  if (!isRunning()) animateNextLayout(220);
}

/** The row ids of `list` in display order — what a drop writes back. */
function orderedIds(list: string): string[] {
  if (list === "workspaces") return [...shownProjects()];
  if (list === "recents") {
    return recents()
      .filter((item) => !item.id.startsWith("recent-child:"))
      .map(recentKey);
  }
  if (list === "docs") return shownDocs().map((note) => note.path);
  const cwd = list.slice(3);
  return sortedFolderSessions(cwd).map((s) => s.path);
}

/** The folder's sessions in drop order: a drag rank stands where the row was
 * left (a session without one keeps its last-modified place). */
function sortedFolderSessions(cwd: string): SessionSummary[] {
  const ranks = sessionRankOverrides(cwd);
  return sessionsOf(cwd)
    .filter((session) => {
      const ds = daemonTopologyByFile(session.path);
      return !ds?.persona && !sidebarSessionParent(ds);
    })
    .sort(
      (a, b) =>
        (ranks[b.path] ?? b.modified) - (ranks[a.path] ?? a.modified) || b.modified - a.modified || a.path.localeCompare(b.path),
    );
}

/** The standing `id` sorts by in `list` right now: its drag rank when it has one, else the natural. */
function standingOfId(list: string, id: string): number {
  if (list === "recents") return recentRankOverrides()[id] ?? recentStanding.get(id) ?? 0;
  if (list === "docs") return docRankOverrides()[id] ?? docStanding.get(id) ?? 0;
  const cwd = list.slice(3);
  const ranks = sessionRankOverrides(cwd);
  return ranks[id] ?? sessionsOf(cwd).find((s) => s.path === id)?.modified ?? 0;
}

/** How far apart two dropped rows' ranks stand; interpolations halve the gap between drops. */
const RANK_STEP = 1000;

/** Where a dropped row lands between its new neighbors; `moved`'s rank is the only write unless stands collide. */
function nextRanks(ordered: string[], moved: string, list: string, ranks: Record<string, number>): Record<string, number> {
  const i = ordered.indexOf(moved);
  if (i < 0) return ranks;
  const stand = (id: string) => ranks[id] ?? standingOfId(list, id);
  const above = i > 0 ? stand(ordered[i - 1]) : undefined;
  const below = i < ordered.length - 1 ? stand(ordered[i + 1]) : undefined;
  let rank: number | null = null;
  if (above === undefined) rank = (below ?? Date.now()) + RANK_STEP;
  else if (below === undefined) rank = above - RANK_STEP;
  else {
    const mid = (above + below) / 2;
    if (mid < above && mid > below) rank = mid;
  }
  if (rank !== null) return { ...ranks, [moved]: rank };
  // Two neighbors share a stand: rewrite the shown order's ranks evenly from its top.
  const top = Math.max(Date.now(), ...ordered.map(stand)) + RANK_STEP;
  const next = { ...ranks };
  ordered.forEach((id, j) => {
    next[id] = top - j * RANK_STEP;
  });
  return next;
}

function writeOrder(list: string, moved: string, ordered: string[]) {
  if (list === "workspaces") {
    reorderWorkspaces(ordered);
  } else if (list === "recents") {
    setRecentRankOverrides(nextRanks(ordered, moved, list, recentRankOverrides()));
  } else if (list === "docs") {
    // The fold's hidden documents stand below the shown ones: a drop at the bottom lands above them.
    const hidden = allDocs()
      .map((note) => note.path)
      .filter((path) => !ordered.includes(path));
    setDocRankOverrides(nextRanks([...ordered, ...hidden], moved, list, docRankOverrides()));
  } else {
    const cwd = list.slice(3);
    setSessionRankOverrides(cwd, nextRanks(ordered, moved, list, sessionRankOverrides(cwd)));
  }
}


/**
 * Where each session stands in 最近: its last activity as of the first time
 * the list showed it, by session file. A row is found where it was left, so a
 * session that goes on working keeps its place instead of leaping to the top
 * with every message; a session that is new to the list lands by its own time
 * — a fresh one on top, a reopened folder's among the rest. The order is taken
 * anew, by last activity, when the app next starts.
 */
const recentStanding = new Map<string, number>();
const standingOf = (session: SessionSummary) => {
  const known = recentStanding.get(session.path);
  if (known !== undefined) return known;
  recentStanding.set(session.path, session.modified);
  return session.modified;
};
/** A daemon session's standing, keyed by id: first sight of its row, like `standingOf` for files. */
const daemonStandingOf = (session: DaemonSession) => {
  const key = `daemon:${session.id}`;
  const known = recentStanding.get(key);
  if (known !== undefined) return known;
  const lastActive = untracked(() => daemonVolatileOf(session.id)?.lastActive ?? session.lastActive);
  recentStanding.set(key, lastActive);
  return lastActive;
};
/** The sessions a project folder lists, active folder or parked one. */
const EMPTY_SESSIONS: SessionSummary[] = [];
const sessionsOf = (cwd: string) => {
  const byCwd = workspaceSessions();
  if (cwd in byCwd) return byCwd[cwd];
  return cwd === activeProjectPath() ? savedSessions() : EMPTY_SESSIONS;
};

/** One daemon pass per structural topology change: every sidebar group then reads direct indexes instead of rescanning sessions per project. */
const EMPTY_DAEMON_SESSIONS: DaemonSession[] = [];
const daemonSidebarIndex = computed(() => {
  const all = daemonSessionTopology();
  const byId = new Map<string, DaemonSession>();
  const byFile = new Map<string, DaemonSession>();
  const byParent = new Map<string, DaemonSession[]>();
  const byProject = new Map<string, DaemonSession[]>();
  const roots: DaemonSession[] = [];
  const rootIds = new Set<string>();
  for (const session of all) {
    byId.set(session.id, session);
    if (session.file && !byFile.has(session.file)) byFile.set(session.file, session);
  }
  for (const session of all) {
    if (session.parentId) {
      let group = byParent.get(session.parentId);
      if (!group) byParent.set(session.parentId, (group = []));
      group.push(session);
    }
    const project = projectCwdOf(session.cwd, session);
    let inProject = byProject.get(project);
    if (!inProject) byProject.set(project, (inProject = []));
    inProject.push(session);
    const parent = session.parentId ? byId.get(session.parentId) : undefined;
    const sidebarParent = parent?.persona ? undefined : session.parentId;
    if (!session.persona && !sidebarParent) {
      roots.push(session);
      rootIds.add(session.id);
    }
  }

  // Highest non-persona ancestor of every tree, memoized so chains cost O(D) once rather than depth² per scan.
  const topById = new Map<string, DaemonSession>();
  const treeTopOf = (start: DaemonSession): DaemonSession => {
    const known = topById.get(start.id);
    if (known) return known;
    const path: DaemonSession[] = [];
    const seen = new Set<string>();
    let cur = start;
    let top = start;
    for (;;) {
      const memoized = topById.get(cur.id);
      if (memoized) {
        top = memoized;
        break;
      }
      if (seen.has(cur.id)) {
        top = cur;
        break;
      }
      seen.add(cur.id);
      path.push(cur);
      const parentId = cur.parentId;
      const parent = parentId ? byId.get(parentId) : undefined;
      if (!parentId || !parent || parent.persona) {
        top = cur;
        break;
      }
      cur = parent;
    }
    for (const item of path) topById.set(item.id, top);
    return top;
  };
  const treeTops: DaemonSession[] = [];
  const topsSeen = new Set<string>();
  for (const session of all) {
    if (session.persona) continue;
    const top = treeTopOf(session);
    if (!topsSeen.has(top.id)) {
      topsSeen.add(top.id);
      treeTops.push(top);
    }
  }
  return { all, byId, byFile, byParent, byProject, roots, rootIds, treeTops };
});

const daemonSessionsForProject = (cwd: string) => daemonSidebarIndex().byProject.get(cwd) ?? EMPTY_DAEMON_SESSIONS;

function indexedChildSessionsOfDaemon(sessionId: string | undefined): DaemonSession[] {
  if (!sessionId) return [];
  const { byParent } = daemonSidebarIndex();
  const out: DaemonSession[] = [];
  const seen = new Set<string>([sessionId]);
  const visit = (parentId: string) => {
    for (const child of byParent.get(parentId) ?? EMPTY_DAEMON_SESSIONS) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (isSessionArchived(child.file)) continue;
      out.push(child);
      visit(child.id);
    }
  };
  visit(sessionId);
  return out;
}

function indexedChildSessionsOf(path: string | undefined): DaemonSession[] {
  if (!path) return [];
  return indexedChildSessionsOfDaemon(daemonSidebarIndex().byFile.get(path)?.id);
}
/** What a root row of 最近 is ranked and dragged by: a session's file, or a daemon tree's id. */
const recentKey = (item: RecentItem) => item.session?.path ?? `daemon:${item.child!.id}`;
const standOf = (item: RecentItem) =>
  recentRankOverrides()[recentKey(item)] ??
  (item.session ? standingOf(item.session) : daemonStandingOf(item.child!));
const createdOf = (item: RecentItem) => item.session?.created ?? item.child?.createdAt ?? 0;

let prevRecentsById = new Map<string, RecentItem>();
function reuseRecentItem(id: string, session?: SessionSummary, child?: DaemonSession, cwd?: string): RecentItem {
  const prev = prevRecentsById.get(id);
  if (prev && prev.session === session && prev.child === child && prev.cwd === cwd) return prev;
  return { id, ...(session ? { session } : {}), ...(child ? { child } : {}), ...(cwd !== undefined ? { cwd } : {}) };
}

/**
 * What was worked on lately — sessions across every open folder in one list:
 * the forest's roots in the place each first took (`recentStanding`), every
 * root's daemon descendants nested under it in tree order — the tree a session
 * started shows here as it does in 工作区.
 * Roots are saved sessions and the daemon trees no saved row claims (external or
 * detached runs, starts still without a file); a child whose own tree hides keeps
 * a flat row rather than going missing.
 */
/** Test/perf probe for the flat sidebar's data, its moving window and native-cell footprint. */
export const sidebarMetrics = {
  flatRows: 0,
  listRows: 0,
  mountedCells: 0,
  createdCells: 0,
  viewableRows: 0,
  firstRowsAt: 0,
  firstCellAt: 0,
  /** Where the window starts in the flat stream, and how many real rows it holds. */
  windowStart: 0,
  windowRows: 0,
  /** The list's own viewport height as it last laid out, and the spacers' heights. */
  viewport: 0,
  topSpacer: 0,
  bottomSpacer: 0,
  /** Recompute counters for structural sidebar tiers (used by steady-state regression tests). */
  recentsRecomputes: 0,
  folderUnitsRecomputes: 0,
  flatRowsRecomputes: 0,
  /** Count of `SidebarFlatRowView` body mounts (must not climb on in-place `topPad`/`first`/metadata updates). */
  rowBodyMounts: 0,
};

export const allRecents = computed<RecentItem[]>(
  () => {
    sidebarMetrics.recentsRecomputes++;
    const folders = recentFolders();
    const open = new Set(folders);
    const seen = new Set<string>();
    const summaries: { session: SessionSummary; cwd: string }[] = [];
    for (const cwd of folders) {
      const list = sessionsOf(cwd);
      for (const session of list) {
        if (seen.has(session.path) || daemonTopologyByFile(session.path)?.persona) continue;
        seen.add(session.path);
        summaries.push({ session, cwd });
      }
    }
    const listed = new Set(summaries.map((entry) => entry.session.path));

    // Daemon trees no saved row claims: each is led by its unclaimed top, and earns
    // the row when it or anything under it has something to say — or holds a file
    // the list would otherwise drop. The open draft leads no row: the draft's does.
    const tops = new Map<string, DaemonSession>();
    for (const ds of daemonSidebarIndex().treeTops) {
      if (ds.file && listed.has(ds.file)) continue;
      // Archived from its tree: it is in 已归档, and leads no row here.
      if (isSessionArchived(ds.file)) continue;
      const projectCwd = projectCwdOf(ds.cwd, ds);
      const inOpenProject = open.has(projectCwd) && !isEphemeralWorkspacePath(projectCwd);
      if (!inOpenProject) {
        if (personaOwnerOfSession(ds) === undefined) continue;
        // An idle unlisted parent still leads a row while anything beneath it —
        // at any depth — is live, waiting, unread, or open: skipping on the
        // top's own state alone would vanish a working depth-2+ grandchild.
        const openIds = openTabDaemonIds();
        if (!unlistedPersonaChildEarnsRecentRow(ds, openIds) && !indexedChildSessionsOfDaemon(ds.id).some((d) => unlistedPersonaChildEarnsRecentRow(d, openIds))) continue;
      }
      const earns =
        daemonRootEarnsRow(ds) ||
        indexedChildSessionsOfDaemon(ds.id).some((d) => daemonRootEarnsRow(d) || (d.file !== undefined && listed.has(d.file)));
      if (!earns) continue;
      if (isDraftSession() && ds.id === openDaemonId()) continue;
      tops.set(ds.id, ds);
    }

    const roots: RecentItem[] = [];
    const draftChildren = hasRecentDraft() ? new Set(childTopologyOfOpen().map((c) => c.id)) : new Set<string>();
    for (const { session, cwd } of summaries) {
      const ds = daemonTopologyByFile(session.path);
      if (ds && sidebarSessionParent(ds)) {
        const { claimed, top } = daemonTreePlace(ds, listed);
        // A daemon child belongs under its tree's row, not in the flat list — unless nothing above it takes a row here.
        if (claimed || tops.has(top.id) || draftChildren.has(ds.id)) continue;
      }
      roots.push(reuseRecentItem(`recent:${session.path}`, session, undefined, cwd));
    }
    for (const ds of tops.values()) roots.push(reuseRecentItem(`recent-daemon:${ds.id}`, undefined, ds, undefined));
    roots.sort((a, b) => standOf(b) - standOf(a) || createdOf(b) - createdOf(a) || a.id.localeCompare(b.id));

    const out: RecentItem[] = [];
    for (const root of roots) {
      out.push(root);
      const children = root.session ? indexedChildSessionsOf(root.session.path) : indexedChildSessionsOfDaemon(root.child!.id);
      for (const child of children) out.push(reuseRecentItem(`recent-child:${child.id}`, undefined, child, undefined));
    }
    const nextById = new Map<string, RecentItem>();
    for (const item of out) nextById.set(item.id, item);
    prevRecentsById = nextById;
    return out;
  },
  { equals: sameItems },
);

/** What 最近 shows: its newest slice until the footer expands it, then everything. */
const recentsExpanded = signal(false);
const recents = computed<RecentItem[]>(() => (recentsExpanded() ? allRecents() : allRecents().slice(0, RECENT_LIMIT)), {
  equals: sameItems,
});

/**
 * Where each document stands in 文档: its last write as of the first time the
 * list showed it, as `recentStanding` keeps 最近's sessions. A document being
 * written, by the person or an agent, keeps its place instead of leaping to the
 * top with every save; a new one lands on top, by its own time; a drag's rank
 * stands over both. The order is taken anew, by last write, when the app next
 * starts.
 */
const docStanding = new Map<string, number>();
const docStandOf = (note: NoteSummary) => {
  const ranked = docRankOverrides()[note.path];
  if (ranked !== undefined) return ranked;
  const known = docStanding.get(note.path);
  if (known !== undefined) return known;
  docStanding.set(note.path, note.modified);
  return note.modified;
};
const allDocs = computed<NoteSummary[]>(
  () => {
    const listed = notes();
    // A path gone from the list stands anew when a note takes it again (`newDocPath` reuses a deleted note's name).
    const paths = new Set(listed.map((note) => note.path));
    for (const path of docStanding.keys()) if (!paths.has(path)) docStanding.delete(path);
    return [...listed].sort((a, b) => docStandOf(b) - docStandOf(a) || a.path.localeCompare(b.path));
  },
  { equals: sameItems },
);
/** What 文档 shows: its first slice until the footer expands it, then everything. */
const docsExpanded = signal(false);
const shownDocs = computed<NoteSummary[]>(() => (docsExpanded() ? allDocs() : allDocs().slice(0, DOCS_LIMIT)), {
  equals: sameItems,
});


type SidebarFlatRow = {
  id: string;
  kind:
    | "group"
    | "project"
    | "chat-workspace"
    | "draft"
    | "session"
    | "daemon"
    | "doc"
    | "workspaces-more"
    | "workspace-sessions-more"
    | "recents-more"
    | "docs-more"
    | "spacer";
  topPad: number;
  scope?: "sidebar-workspaces" | "sidebar-recents" | "sidebar-docs" | "sidebar-archived";
  group?: GroupId;
  cwd?: string;
  first?: boolean;
  indent?: boolean;
  nested?: boolean;
  session?: SessionSummary;
  child?: DaemonSession;
  note?: NoteSummary;
  dragList?: string;
  dragId?: string;
  spacerHeight?: number;
};

const groupRowIsTouch = isMobile;
const sidebarRowHeight = (kind: SidebarFlatRow["kind"]) => {
  if (kind === "group") return groupRowIsTouch() ? 44 : uiRowHeight(24);
  if (kind === "workspaces-more" || kind === "workspace-sessions-more") return uiRowHeight(26);
  return uiRowHeight(28);
};

type FolderUnitsMemo = {
  sessions: readonly SessionSummary[];
  ranks: Record<string, number>;
  daemonIndex: ReturnType<typeof daemonSidebarIndex>;
  archived: Record<string, unknown>;
  draftOpenId: string | undefined;
  units: FolderItem[][];
  byId: Map<string, FolderItem>;
};
const folderUnitsMemo = new Map<string, FolderUnitsMemo>();

/** Every root row with its nested children as one unit: a batch never splits a family. Memoized per workspace. */
function folderUnits(cwd: string): FolderItem[][] {
  const sessions = sessionsOf(cwd);
  const ranks = sessionRankOverrides(cwd);
  const daemonIndex = daemonSidebarIndex();
  const archived = archivedSessions();
  const projectDaemons = daemonIndex.byProject.get(cwd) ?? EMPTY_DAEMON_SESSIONS;
  const draftOpenId = projectDaemons.length > 0 && isDraftSession() ? openDaemonId() : undefined;
  const cached = folderUnitsMemo.get(cwd);
  if (
    cached &&
    cached.sessions === sessions &&
    cached.ranks === ranks &&
    cached.daemonIndex === daemonIndex &&
    cached.archived === archived &&
    cached.draftOpenId === draftOpenId
  ) {
    return cached.units;
  }

  sidebarMetrics.folderUnitsRecomputes++;
  const prevById = cached?.byId;
  const nextById = new Map<string, FolderItem>();
  const reuse = (id: string, session?: SessionSummary, child?: DaemonSession): FolderItem => {
    const prev = prevById?.get(id);
    const item = prev && prev.session === session && prev.child === child ? prev : { id, ...(session ? { session } : {}), ...(child ? { child } : {}) };
    nextById.set(id, item);
    return item;
  };

  const out: FolderItem[][] = [];
  const listed = new Set(sessions.map((s) => s.path));
  const daemonRoots: DaemonSession[] = [];
  for (const ds of projectDaemons) {
    if (ds.persona || !daemonIndex.rootIds.has(ds.id) || (ds.file && listed.has(ds.file))) continue;
    if (isSessionArchived(ds.file)) continue;
    if (!daemonRootEarnsRow(ds)) continue;
    if (draftOpenId !== undefined && ds.id === draftOpenId) continue;
    daemonRoots.push(ds);
  }
  daemonRoots.sort((a, b) => {
    const bActive = untracked(() => daemonVolatileOf(b.id)?.lastActive ?? b.lastActive);
    const aActive = untracked(() => daemonVolatileOf(a.id)?.lastActive ?? a.lastActive);
    return bActive - aActive || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
  });
  for (const ds of daemonRoots) {
    out.push([reuse(`child:${ds.id}`, undefined, ds), ...indexedChildSessionsOfDaemon(ds.id).map((child) => reuse(`child:${child.id}`, undefined, child))]);
  }
  for (const session of sortedFolderSessions(cwd)) {
    out.push([reuse(`session:${session.path}`, session, undefined), ...indexedChildSessionsOf(session.path).map((child) => reuse(`child:${child.id}`, undefined, child))]);
  }
  const units =
    cached && cached.units.length === out.length && cached.units.every((unit, i) => sameItems(unit, out[i]))
      ? cached.units
      : out;
  if (folderUnitsMemo.size > 64) {
    const keep = new Set(untracked(recentFolders));
    for (const key of folderUnitsMemo.keys()) if (!keep.has(key)) folderUnitsMemo.delete(key);
  }
  folderUnitsMemo.set(cwd, { sessions, ranks, daemonIndex, archived, draftOpenId, units, byId: nextById });
  return units;
}

function projectHasDraft(cwd: string, allProjects: readonly string[]): boolean {
  return (
    cwd === activeProjectPath() &&
    listSteady() &&
    isDraftSession() &&
    (isChatFolder(cwd) || sessionsOf(cwd).length > 0 || allProjects.length > 1 || childTopologyOfOpen().length > 0)
  );
}

function pushFlatRow(rows: SidebarFlatRow[], row: Omit<SidebarFlatRow, "id"> & { id: string }) {
  rows.push(row);
}

function pushWorkspaceContent(rows: SidebarFlatRow[], cwd: string, chat: boolean, allProjects: readonly string[]) {
  if (isWorkspaceCollapsed(cwd)) return;
  const scope = "sidebar-workspaces" as const;
  if (projectHasDraft(cwd, allProjects)) {
    pushFlatRow(rows, { id: `draft:${cwd}`, kind: "draft", topPad: 0, scope, cwd, indent: true });
    for (const child of childTopologyOfOpen()) {
      pushFlatRow(rows, { id: `draft-child:${cwd}:${child.id}`, kind: "daemon", topPad: 0, scope, child });
    }
  }
  const units = folderUnits(cwd);
  const shown = units.slice(0, workspaceBatchCount(cwd) * WORKSPACE_SESSION_BATCH).flat();
  for (const item of shown) {
    if (item.child) {
      pushFlatRow(rows, { id: `workspace-child:${cwd}:${item.child.id}`, kind: "daemon", topPad: 0, scope, child: item.child });
    } else if (item.session) {
      pushFlatRow(rows, {
        id: `workspace-session:${cwd}:${item.session.path}`,
        kind: "session",
        topPad: 0,
        scope,
        session: item.session,
        cwd,
        indent: true,
        dragList: `ws:${cwd}`,
        dragId: item.session.path,
      });
    }
  }
  if (units.length - workspaceBatchCount(cwd) * WORKSPACE_SESSION_BATCH > 0) {
    pushFlatRow(rows, { id: `workspace-sessions-more:${cwd}`, kind: "workspace-sessions-more", topPad: 0, scope, cwd });
  }
}

let prevFlatRows: SidebarFlatRow[] = [];
const sameFlatRow = (a: SidebarFlatRow, b: SidebarFlatRow) =>
  a.id === b.id &&
  a.kind === b.kind &&
  a.topPad === b.topPad &&
  a.scope === b.scope &&
  a.group === b.group &&
  a.cwd === b.cwd &&
  a.first === b.first &&
  a.indent === b.indent &&
  a.nested === b.nested &&
  a.session === b.session &&
  a.child === b.child &&
  a.note === b.note &&
  a.dragList === b.dragList &&
  a.dragId === b.dragId &&
  a.spacerHeight === b.spacerHeight;

/** The sidebar as one addressable stream. Rows keep stable identities across data pushes so the native list can recycle only their surfaces. */
const sidebarFlatRows = computed<SidebarFlatRow[]>(
  () => {
    sidebarMetrics.flatRowsRecomputes++;
    const rows: SidebarFlatRow[] = [];
    const previous = new Map(prevFlatRows.map((row) => [row.id, row]));
    const add = (row: Omit<SidebarFlatRow, "id"> & { id: string }) => {
      const old = previous.get(row.id);
      rows.push(old && sameFlatRow(old, row) ? old : row);
    };
    const onlyFolders = foldersOnly();
    const allProjects = projects();
    const shown = shownProjects();
    const workspaceCount = allProjects.length + 1;
    if (!onlyFolders) add({ id: "group:workspaces", kind: "group", topPad: 4, group: "workspaces" });
    if ((onlyFolders || !isGroupCollapsed("workspaces")) && workspaceCount > 0) {
      let firstContent = true;
      for (const [index, cwd] of shown.entries()) {
        add({
          id: `project:${cwd}`,
          kind: "project",
          topPad: firstContent ? (onlyFolders ? 4 : 6) : 4,
          scope: "sidebar-workspaces",
          cwd,
          first: index === 0,
          dragList: "workspaces",
          dragId: cwd,
        });
        firstContent = false;
        const before = rows.length;
        const content: SidebarFlatRow[] = [];
        pushWorkspaceContent(content, cwd, false, allProjects);
        for (const row of content) add(row);
        void before;
      }
      if (allProjects.length > collapsedLimit()) {
        add({ id: "workspaces-more", kind: "workspaces-more", topPad: firstContent ? 6 : 0, scope: "sidebar-workspaces" });
        firstContent = false;
      }
      add({
        id: `chat-workspace:${chatFolder()}`,
        kind: "chat-workspace",
        topPad: firstContent ? 6 : 4,
        scope: "sidebar-workspaces",
        first: shown.length === 0,
      });
      const content: SidebarFlatRow[] = [];
      pushWorkspaceContent(content, chatFolder(), true, allProjects);
      for (const row of content) add(row);
    }

    if (onlyFolders) {
      prevFlatRows = rows;
      return rows;
    }

    const recentCount = allRecents().length + (hasRecentDraft() ? 1 + childTopologyOfOpen().length : 0);
    if (recentCount > 0) {
      add({ id: "group:recents", kind: "group", topPad: 24, group: "recents" });
      if (!isGroupCollapsed("recents")) {
        let firstContent = true;
        const pad = () => {
          const out = firstContent ? 6 : 0;
          firstContent = false;
          return out;
        };
        if (hasRecentDraft()) {
          add({ id: "draft:recents", kind: "draft", topPad: pad(), scope: "sidebar-recents", cwd: activeProjectPath() });
          for (const child of childTopologyOfOpen()) {
            add({ id: `recent-draft-child:${child.id}`, kind: "daemon", topPad: 0, scope: "sidebar-recents", child });
          }
        }
        for (const item of recents()) {
          if (item.child) {
            const nested = item.id.startsWith("recent-child:");
            add({
              id: `recent-item:${item.id}`,
              kind: "daemon",
              topPad: pad(),
              scope: "sidebar-recents",
              child: item.child,
              nested,
              dragList: nested ? undefined : "recents",
              dragId: nested ? undefined : `daemon:${item.child.id}`,
            });
          } else if (item.session) {
            add({
              id: `recent-item:${item.id}`,
              kind: "session",
              topPad: pad(),
              scope: "sidebar-recents",
              session: item.session,
              cwd: item.cwd,
              dragList: "recents",
              dragId: item.session.path,
            });
          }
        }
        if (allRecents().length > RECENT_LIMIT) add({ id: "recents-more", kind: "recents-more", topPad: pad(), scope: "sidebar-recents" });
      }
    }

    add({ id: "group:docs", kind: "group", topPad: 24, group: "docs" });
    if (!isGroupCollapsed("docs") && notes().length > 0) {
      let firstContent = true;
      for (const note of shownDocs()) {
        add({
          id: `doc:${note.path}`,
          kind: "doc",
          topPad: firstContent ? 6 : 0,
          scope: "sidebar-docs",
          note,
          dragList: "docs",
          dragId: note.path,
        });
        firstContent = false;
      }
      if (allDocs().length > DOCS_LIMIT) add({ id: "docs-more", kind: "docs-more", topPad: firstContent ? 6 : 0, scope: "sidebar-docs" });
    }

    if (archivedSessionItems().length > 0) {
      add({ id: "group:archived", kind: "group", topPad: 24, group: "archived" });
      if (!isGroupCollapsed("archived")) {
        archivedSessionItems().forEach((item, index) => {
          add({
            id: `archived:${item.id}`,
            kind: "session",
            topPad: index === 0 ? 6 : 0,
            scope: "sidebar-archived",
            session: item.session,
            cwd: item.cwd,
          });
        });
      }
    }

    prevFlatRows = rows;
    return rows;
  },
  { equals: sameItems },
);

/** A flat row's frame in the content: `outerTop`/`outerHeight` include the row's own `topPad`. */
type SidebarFlatPlacement = { row: SidebarFlatRow; top: number; height: number; outerTop: number; outerHeight: number };

function sameFlatLayout(a: readonly SidebarFlatPlacement[], b: readonly SidebarFlatPlacement[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x.row !== y.row || x.top !== y.top || x.height !== y.height || x.outerTop !== y.outerTop || x.outerHeight !== y.outerHeight) {
      return false;
    }
  }
  return true;
}

function sameFlatRows(a: readonly SidebarFlatRow[], b: readonly SidebarFlatRow[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (!sameFlatRow(a[i], b[i])) return false;
  }
  return true;
}

/** Content-coordinate layout of the flat stream. These are the same coordinates a mounted native row would measure to after subtracting the viewport and adding scroll. */
const sidebarFlatLayout = computed<SidebarFlatPlacement[]>(
  () => {
    let y = 0;
    return sidebarFlatRows().map((row) => {
      const height = sidebarRowHeight(row.kind);
      const outerTop = y;
      const outerHeight = row.topPad + height;
      const placed = { row, top: y + row.topPad, height, outerTop, outerHeight };
      y += outerHeight;
      return placed;
    });
  },
  { equals: sameFlatLayout },
);

function sidebarFlatFramesForList(list: string) {
  return sidebarFlatLayout()
    .filter(({ row }) => row.dragList === list && row.dragId !== undefined)
    .map(({ row, top, height }) => ({ id: row.dragId!, top, height }));
}


/**
 * Rows materialized in the native list at once. nsh recycles inside its own
 * overscan, but that overscan is several viewports; the sidebar's rows are
 * fixed-height and exactly positioned, so the app hands it a much smaller
 * moving window. Two spacer cells preserve the full content geometry while
 * `sidebarWindowRows` real rows (plus at most those two spacers) own native
 * cells.
 *
 * The window is as tall as the list is: a count that fills the viewport in the
 * sidebar's shortest rows fills it in any mix of them. One extra row covers a
 * viewport straddling a row boundary, and the moving window's slack covers both
 * its dead zone and the largest reverse bounce it is built to absorb. The floor
 * keeps a standard window's cell budget (`Perf`'s 40 mounted cells at 720–900pt)
 * and covers the first frame, before the list has reported its own height; the
 * cap keeps even a 6K window's list finite.
 */
const SIDEBAR_WINDOW_MIN_ROWS = 34;
const SIDEBAR_WINDOW_MAX_ROWS = 140;
/**
 * Minimum rendered height for `spacer:top` so `<List>`'s `find_row(0)` never
 * skips index 0 and unmounts it at `windowStart === 0`. Added uniformly to
 * `spacer:top` so every `topHeight` transition delta stays exact (`(h2+1)-(h1+1) === h2-h1`).
 */
const SIDEBAR_TOP_SPACER_FLOOR = 1;
/** The list's own viewport height, as it last laid itself out. */
const sidebarViewportHeight = signal(0);

const sidebarShortestRowHeight = () =>
  Math.min(sidebarRowHeight("group"), sidebarRowHeight("workspaces-more"), sidebarRowHeight("session"));
const sidebarWindowRows = computed(() =>
  sidebarWindowRowsFor(sidebarViewportHeight(), sidebarShortestRowHeight(), SIDEBAR_WINDOW_MIN_ROWS, SIDEBAR_WINDOW_MAX_ROWS),
);

/** Where the moving window starts, as an index into `sidebarFlatRows`. */
const sidebarWindowStart = signal(0);

let cachedTopSpacer: SidebarFlatRow | undefined;
let cachedBottomSpacer: SidebarFlatRow | undefined;

const sidebarListRows = computed<SidebarFlatRow[]>(
  () => {
    const rows = sidebarFlatRows();
    const layout = sidebarFlatLayout();
    const windowRows = sidebarWindowRows();
    if (rows.length <= windowRows) return rows;
    const maxStart = Math.max(0, rows.length - windowRows);
    let start = Math.max(0, Math.min(sidebarWindowStart(), maxStart));
    let end = Math.min(rows.length, start + windowRows);
    const activeDrag = rowDrag();
    if (activeDrag) {
      const draggedIndex = rows.findIndex((row) => row.dragList === activeDrag.list && row.dragId === activeDrag.id);
      if (draggedIndex >= 0) {
        // Edge scrolling may carry the pointer several windows away before the
        // drop commits the row's new index. Until then the lifted component is
        // still keyed at its old index; keep that index inside the contiguous
        // slice even when the drag temporarily widens it.
        start = Math.min(start, draggedIndex);
        end = Math.max(end, draggedIndex + 1);
      }
    }
    const out: SidebarFlatRow[] = [];
    const topHeight = layout[start]?.outerTop ?? 0;
    // Keep `spacer:top` mounted at index 0 even when `topHeight === 0`: inserting it
    // only on the first window shift (`0 -> N`) makes `<List>` estimate the brand-new
    // row at `estimatedItemSize` (28pt) instead of its real height, pulling the scroll
    // offset back by `topHeight - estimatedItemSize` on the first downward crossing.
    if (!cachedTopSpacer || cachedTopSpacer.spacerHeight !== topHeight) {
      cachedTopSpacer = { id: "spacer:top", kind: "spacer", topPad: 0, spacerHeight: topHeight };
    }
    out.push(cachedTopSpacer);
    out.push(...rows.slice(start, end));
    const totalHeight = layout.length ? layout[layout.length - 1].outerTop + layout[layout.length - 1].outerHeight : 0;
    const shownBottom = end > 0 ? layout[end - 1].outerTop + layout[end - 1].outerHeight : 0;
    const bottomHeight = Math.max(0, totalHeight - shownBottom);
    if (bottomHeight > 0) {
      if (!cachedBottomSpacer || cachedBottomSpacer.spacerHeight !== bottomHeight) {
        cachedBottomSpacer = { id: "spacer:bottom", kind: "spacer", topPad: 0, spacerHeight: bottomHeight };
      }
      out.push(cachedBottomSpacer);
    }
    return out;
  },
  { equals: sameFlatRows },
);

/** The last content offset the list reported: the place a window is built for. */
let sidebarScrollOffset = 0;
/**
 * Actual native height last reported by `spacer:top`'s `onLayout`.
 * When `sidebarWindowStart` moves, `<List>` removes/inserts the rows above the
 * viewport in the splice commit (shifting `scrollOffset.y` by `-Δ`) before
 * `spacer:top` lays out to its new height (`+Δ`). Adding the unmeasured gap
 * `(targetTopSpacer - measuredTopSpacer)` keeps `updateSidebarWindow` reading
 * the true flat-layout offset instead of oscillating on the transient splice dip.
 */
let measuredTopSpacer = 0;

/**
 * Where the window must start to cover `offsetY`. The pure window step keeps a
 * dead zone around both edges, so a one-row crossing — or the small reverse
 * bounce a native list applies while rows materialize above it — does not flip
 * the window back and forth. Past the end, the last row is what they see; a
 * list that fits the window keeps no start at all.
 */
function sidebarWindowStartFor(layout: readonly SidebarFlatPlacement[], offsetY: number): number {
  return nextSidebarWindowStart(
    layout,
    offsetY,
    untracked(sidebarWindowStart),
    untracked(sidebarWindowRows),
    untracked(sidebarViewportHeight),
  );
}

/** The furthest the list can scroll, by the height it last laid itself out at. */
function sidebarFarthestOffset(layout: readonly SidebarFlatPlacement[]): number {
  const viewport = untracked(sidebarViewportHeight);
  const last = layout[layout.length - 1];
  if (viewport <= 0 || !last) return Number.POSITIVE_INFINITY;
  return Math.max(0, last.outerTop + last.outerHeight - viewport);
}

function setSidebarWindow(start: number) {
  if (start !== untracked(sidebarWindowStart)) sidebarWindowStart.set(start);
}

/** A newly mounted native list starts at y = 0; no virtual window state may survive from the tree it replaced. */
function resetSidebarWindowState() {
  sidebarScrollOffset = 0;
  measuredTopSpacer = 0;
  cachedTopSpacer = undefined;
  cachedBottomSpacer = undefined;
  setSidebarWindow(0);
}

function updateSidebarWindow(offsetY: number) {
  const layout = sidebarFlatLayout();
  const start = untracked(sidebarWindowStart);
  const windowed = layout.length > untracked(sidebarWindowRows);
  const targetTopSpacer = windowed ? (layout[start]?.outerTop ?? 0) : 0;
  const pendingDelta = windowed ? targetTopSpacer - measuredTopSpacer : 0;
  // Only compensate in the direction of the transient splice shift (Phase A dip):
  // if Phase B's `onScroll` ever arrives before `spacer:top`'s `onLayout`, never
  // overshoot past the real scroll offset.
  let logicalOffset = offsetY;
  if (pendingDelta > 0 && offsetY < sidebarScrollOffset) {
    logicalOffset = Math.min(sidebarScrollOffset, offsetY + pendingDelta);
  } else if (pendingDelta < 0 && offsetY > sidebarScrollOffset) {
    logicalOffset = Math.max(sidebarScrollOffset, offsetY + pendingDelta);
  }
  sidebarScrollOffset = logicalOffset;
  setSidebarWindow(sidebarWindowStartFor(layout, logicalOffset));
}

configureSidebarDrag({ orderedIds, writeOrder, framesForList: sidebarFlatFramesForList });

function docsGroupMenuItems(e: ContextMenuEvent) {
  return Menu.popup(
    [
      { label: tr("New Document", "新建文档"), shortcut: "mod+shift+n", onSelect: () => void newDocTab() },
      { label: tr("Open Markdown File…", "打开 Markdown 文件…"), onSelect: () => void pickDocTab() },
      { type: "separator" },
      {
        label: platform.os === "macos" ? tr("Show Folder in Finder", "在访达中显示文件夹") : tr("Open Documents Folder", "打开文档文件夹"),
        onSelect: () => void revealDocsFolder(),
      },
      { label: tr("Change Documents Folder…", "更改文档文件夹…"), onSelect: () => void chooseDocsFolder() },
    ],
    e.pagePosition,
  );
}

/** 工作区's own menu: only the cleanup a missing folder needs, never standing chrome. */
function workspacesGroupMenuItems(e: ContextMenuEvent) {
  const missing = [...missingWorkspaces()];
  if (!missing.length) return;
  Menu.popup(
    [
      {
        label: tr("Remove Missing Folders", "移除不存在的文件夹"),
        onSelect: () => {
          animateSidebarList();
          // `closeWorkspace` (not a bare `forgetWorkspace`): live processes die
          // and daemon records go with the listing, so nothing revives on reconnect.
          for (const path of missing) void closeWorkspace(path);
        },
      },
    ],
    e.pagePosition,
  );
}

function SidebarGroupRow(props: { group: GroupId }) {
  const group = () => props.group;
  const count = computed(() => {
    if (group() === "workspaces") return projects().length + 1;
    if (group() === "recents") return allRecents().length + (hasRecentDraft() ? 1 + childTopologyOfOpen().length : 0);
    if (group() === "docs") return notes().length;
    return archivedSessionItems().length;
  });
  const action = computed(() => {
    if (group() === "workspaces") {
      return {
        icon: "plus" as const,
        label: tr("Add project folder", "添加项目文件夹"),
        shortcut: "mod+o",
        onPress: () => {
          setGroupCollapsed("workspaces", false);
          void chooseWorkspace();
        },
      };
    }
    if (group() === "recents") return { icon: "pencil" as const, label: tr("New session", "新会话"), shortcut: "mod+n", onPress: startNewSessionFromRecents };
    if (group() === "docs") {
      return {
        icon: "plus" as const,
        label: tr("New document", "新建文档"),
        shortcut: "mod+shift+n",
        onPress: () => {
          setGroupCollapsed("docs", false);
          void newDocTab();
        },
      };
    }
    return { icon: "sliders" as const, label: tr("Manage archive", "管理归档"), onPress: () => showSettings("archive") };
  });
  return (
    <GroupHeading
      id={group()}
      label={group() === "workspaces" ? tr("Workspaces", "工作区") : group() === "recents" ? tr("Recent", "最近") : group() === "docs" ? tr("Documents", "文档") : tr("Archived", "已归档")}
      count={count()}
      action={action()}
      alwaysShowAction={group() === "docs" && notes().length === 0}
      onContextMenu={group() === "docs" ? docsGroupMenuItems : group() === "workspaces" ? workspacesGroupMenuItems : undefined}
    />
  );
}

function SidebarFlatRowView(props: { row: SidebarFlatRow }) {
  if (!sidebarMetrics.firstCellAt) {
    sidebarMetrics.firstCellAt = performance.now();
    markBoot("sidebar:firstCell");
  }
  sidebarMetrics.mountedCells++;
  sidebarMetrics.createdCells++;
  cleanup(() => sidebarMetrics.mountedCells--);
  const row = () => props.row;
  // Remount only when the cell switches to a different logical row or drag scope —
  // never when topPad, first, or session/child/note metadata updates in place.
  const mountKeyOf = (r: SidebarFlatRow) => `${r.kind}\0${r.id}\0${r.scope ?? ""}\0${r.cwd ?? ""}\0${r.nested ? 1 : 0}`;
  const mountKey = computed(() => mountKeyOf(row()));
  const body = (): JSX.Element => {
    const key = mountKey();
    sidebarMetrics.rowBodyMounts++;
    let last = untracked(row);
    // Guard against `<List>` recycling this cell to a different kind/id: keep returning
    // the last matching row snapshot until `body()` tears down the outgoing subtree.
    const own = () => {
      const next = row();
      if (mountKeyOf(next) === key) last = next;
      return last;
    };
    switch (last.kind) {
      case "spacer": {
        if (last.id === "spacer:top") {
          cleanup(() => {
            measuredTopSpacer = 0;
          });
          return (
            <View
              style={{ height: (own().spacerHeight ?? 0) + SIDEBAR_TOP_SPACER_FLOOR }}
              onLayout={(e) => {
                measuredTopSpacer = Math.max(0, Math.round(e.bounds.size.height) - SIDEBAR_TOP_SPACER_FLOOR);
              }}
            />
          );
        }
        return <View style={{ height: own().spacerHeight ?? 0 }} />;
      }
      case "group":
        return <SidebarGroupRow group={own().group!} />;
      case "project":
        return <ProjectRow cwd={own().cwd!} first={own().first ?? false} allProjects={projects()} />;
      case "chat-workspace":
        return <ChatWorkspaceRow first={own().first ?? false} />;
      case "draft":
        return <DraftSessionRow cwd={own().cwd!} group={own().scope === "sidebar-recents" ? "recents" : "workspaces"} indent={own().indent} />;
      case "daemon":
        return <DaemonSessionRow session={own().child!} group={own().scope === "sidebar-recents" ? "recents" : "workspaces"} nested={own().nested} />;
      case "session":
        return <SessionRow session={own().session!} cwd={own().cwd!} group={own().scope === "sidebar-recents" ? "recents" : own().scope === "sidebar-archived" ? "archived" : "workspaces"} indent={own().indent} />;
      case "doc":
        return <NoteRow note={own().note!} />;
      case "workspaces-more":
        return (
          <BaseButton
            testID="sidebar-workspaces-more"
            onPress={() => {
              animateSidebarList();
              workspacesExpanded.update((on) => !on);
            }}
            accessibilityLabel={workspacesExpanded() ? tr("Show less", "收起") : tr("Show more", "展开更多…")}
            class={`${uiHeight(26)} w-full min-w-0 flex-row items-center rounded-md corner-squircle pl-8 pr-2.5 ${ROW_PRESS}`}
          >
            <Text class={`truncate ${uiType("xs")} text-subtle/80`}>{workspacesExpanded() ? tr("Show less", "收起") : tr("Show more…", "展开更多…")}</Text>
          </BaseButton>
        );
      case "workspace-sessions-more":
        return (
          <BaseButton
            testID="sidebar-workspace-sessions-more"
            onPress={() => {
              animateSidebarList();
              revealWorkspaceBatch(own().cwd!);
            }}
            accessibilityLabel={tr("Show more", "展开更多")}
            class={`${uiHeight(26)} w-full min-w-0 flex-row items-center rounded-md corner-squircle pl-8 pr-2.5 ${ROW_PRESS}`}
          >
            <Text class={`truncate ${uiType("xs")} text-subtle/80`}>{tr("Show more", "展开更多")}</Text>
          </BaseButton>
        );
      case "recents-more":
        return (
          <BaseButton
            testID="sidebar-recents-more"
            onPress={() => {
              animateSidebarList();
              recentsExpanded.update((on) => !on);
            }}
            accessibilityLabel={recentsExpanded() ? tr("Show less", "收起") : tr("Show more", "展开更多")}
            class={`${uiHeight(28)} w-full min-w-0 flex-row items-center rounded-md corner-squircle pl-8 pr-2.5 ${ROW_PRESS}`}
          >
            <Text class={`truncate ${uiType("sm")} text-subtle`}>{recentsExpanded() ? tr("Show less", "收起") : tr("Show more", "展开更多")}</Text>
          </BaseButton>
        );
      case "docs-more":
        return (
          <BaseButton
            testID="sidebar-docs-more"
            onPress={() => {
              animateSidebarList();
              docsExpanded.update((on) => !on);
            }}
            accessibilityLabel={docsExpanded() ? tr("Show less", "收起") : tr("Show more", "展开更多")}
            class={`${uiHeight(28)} w-full min-w-0 flex-row items-center rounded-md corner-squircle pl-8 pr-2.5 ${ROW_PRESS}`}
          >
            <Text class={`truncate ${uiType("sm")} text-subtle`}>{docsExpanded() ? tr("Show less", "收起") : tr("Show more", "展开更多")}</Text>
          </BaseButton>
        );
    }
  };
  return (
    <View testID={row().scope ?? "sidebar-flat-row"} style={row().kind === "spacer" ? { height: (row().spacerHeight ?? 0) + (row().id === "spacer:top" ? SIDEBAR_TOP_SPACER_FLOOR : 0) } : { paddingTop: row().topPad, height: row().topPad + sidebarRowHeight(row().kind) }}>
      {body()}
    </View>
  );
}

/** Daemon sessions with a row in 最近 right now: nested under its roots, or under the draft's row. */
const recentDaemonRows = computed(
  () => {
    const ids = new Set<string>();
    for (const item of recents()) if (item.child) ids.add(item.child.id);
    if (hasRecentDraft()) for (const child of childTopologyOfOpen()) ids.add(child.id);
    return ids;
  },
  { equals: sameStringSet },
);

const recentSessionPaths = computed(
  () => {
    const paths = new Set<string>();
    for (const item of recents()) {
      if (item.session?.path) paths.add(item.session.path);
      if (item.child?.file) paths.add(item.child.file);
    }
    return paths;
  },
  { equals: sameStringSet },
);

/** Whether a daemon session's mark is already on show in 最近 (a folded folder needn't repeat it). */
const daemonShownInRecents = (ds: DaemonSession) => !isGroupCollapsed("recents") && recentDaemonRows().has(ds.id);

/**
 * Which group highlights the open session when both 工作区 and 最近 list it:
 * the group the user clicked it in, falling back to whichever group is
 * currently unfolded. The choice is remembered per session, so clicking a row
 * in 最近 does not move the current session's highlight before the clicked one
 * opens. Only the highlight is owned — a working session marks every row it has.
 */
function ownsActiveSession(group: GroupId, sessionPath: string, cwd: string): boolean {
  if (isSessionArchived(sessionPath)) return group === "archived";
  const inWorkspaces = !isGroupCollapsed("workspaces") && !isWorkspaceCollapsed(cwd);
  const inRecents = !isGroupCollapsed("recents") && recentSessionPaths().has(sessionPath);
  const owner: GroupId =
    chosenGroups()[sessionPath] === "recents" && inRecents ? "recents" : inWorkspaces ? "workspaces" : inRecents ? "recents" : "workspaces";
  return group === owner;
}

/** All saved session paths currently listed inside expanded workspace folders (shared across daemon rows). */
const expandedWorkspaceFiles = computed<ReadonlySet<string>>(
  () => {
    const files = new Set<string>();
    if (isGroupCollapsed("workspaces")) return files;
    for (const cwd of recentFolders()) {
      if (isWorkspaceCollapsed(cwd)) continue;
      for (const s of sessionsOf(cwd)) files.add(s.path);
    }
    return files;
  },
  { equals: sameStringSet },
);

/** Whether a daemon session's row is nested somewhere under 工作区 right now. */
function daemonRowInWorkspaces(ds: DaemonSession): boolean {
  if (isGroupCollapsed("workspaces")) return false;
  const files = expandedWorkspaceFiles();
  const { claimed, top } = daemonTreePlace(ds, files);
  if (claimed) return true;
  if (top.id === openDaemonId() && isDraftSession()) return true;
  return (
    daemonRootEarnsRow(top) &&
    (!top.file || !files.has(top.file)) &&
    !isSessionArchived(top.file) &&
    recentFolders().some((cwd) => !isWorkspaceCollapsed(cwd) && projectCwdOf(top.cwd, top) === cwd)
  );
}

/** Which group highlights the open daemon session's row — the one it was clicked in, else whichever shows it. */
function ownsDaemonRow(group: GroupId, ds: DaemonSession): boolean {
  const inWorkspaces = daemonRowInWorkspaces(ds);
  const inRecents = daemonShownInRecents(ds);
  const owner: GroupId =
    chosenGroups()[`daemon:${ds.id}`] === "recents" && inRecents ? "recents" : inWorkspaces ? "workspaces" : inRecents ? "recents" : "workspaces";
  return group === owner;
}

/** Which group highlights the open draft session when both 工作区 and 最近 list it (the mark follows `active`, not the owner). */
function ownsDraftSession(group: GroupId, cwd: string): boolean {
  const inWorkspaces = !isGroupCollapsed("workspaces") && !isWorkspaceCollapsed(cwd);
  const inRecents = !isGroupCollapsed("recents") && hasRecentDraft();
  const owner: GroupId =
    draftGroup() === "recents" && inRecents ? "recents" : inWorkspaces ? "workspaces" : inRecents ? "recents" : "workspaces";
  return group === owner;
}

/**
 * The engine a saved session ran on: its mark and the name the picker shows.
 * A session whose engine is gone (a custom agent deleted, a CLI uninstalled)
 * still names itself, so the row never lies about where the transcript came from.
 */
function engineOf(id: string | undefined) {
  const key = id ?? "pi";
  const agent = availableAgents().find((a) => a.id === key);
  const name = agent?.name ?? (key === "pi" ? "Pi" : key);
  const available = agent ? agent.available && agent.enabled !== false : key === "pi";
  return { id: key, name, available };
}

/**
 * A folded project is one aggregate mark. Pip is reserved for the unambiguous
 * case — every hidden run inside is persona-driven; any user-started run makes
 * the aggregate neutral rather than borrowing a persona's identity. One driving
 * persona owns the mark as itself; two or more fall back to the generic Pip.
 */
function projectRunningMark(
  cwd: string,
  rows: readonly SessionSummary[],
  hiddenSession: (path: string | undefined) => boolean,
  hiddenDaemon: (session: DaemonSession) => boolean,
  activeHidden: boolean,
): { personaDriven: boolean; persona?: DaemonSession } {
  let user = false;
  const owners: DaemonSession[] = [];
  const mark = (session: DaemonSession | undefined) => {
    const owner = drivingPersonaOf(session);
    if (!owner) {
      user = true;
      return;
    }
    const key = owner.personaId ?? owner.id;
    if (!owners.some((known) => (known.personaId ?? known.id) === key)) owners.push(owner);
  };
  for (const row of rows) {
    if (isSessionRunning(row.path) && hiddenSession(row.path)) mark(daemonTopologyByFile(row.path));
  }
  for (const ds of daemonSessionsForProject(cwd)) {
    const status = daemonStatusOf(ds.id) ?? ds.status;
    if ((status !== "working" && status !== "blocked") || !hiddenDaemon(ds)) continue;
    mark(ds);
  }
  if (activeHidden && isRunning()) mark(daemonTopologyOfId(currentDaemonId()));
  return { personaDriven: owners.length > 0 && !user, persona: owners.length === 1 && !user ? owners[0] : undefined };
}

function confirmDelete(session: SessionSummary, cwd: string) {
  animateSidebarList();
  const path = session.path;
  const pending = (hidden: boolean) => setSessionDeletionPending(path, hidden);
  undoableAction({
    label: tr("Deleted session", "已删除会话"),
    applyOptimistic: () => pending(true),
    undo: () => pending(false),
    commit: async () => {
      pending(false);
      await removeSession(path, cwd, { throwOnError: true });
    },
    onCommitError: (error) => `${tr("Could not delete the session", "无法删除会话")}: ${error instanceof Error ? error.message : String(error)}`,
  });
}

async function confirmDeleteDaemon(session: DaemonSession) {
  const name = daemonSessionTitle(session);
  const { action } = await AlertDialog.show({
    title: tr("Delete this session?", "删除此会话？"),
    description: tf("“{name}” will be removed from this device. This cannot be undone.", "“{name}”将从此设备移除，该操作无法撤销。", {"name": name}),
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Delete", "删除"), role: "destructive", id: "delete" },
    ],
  });
  if (action === "delete") {
    animateSidebarList();
    await removeDaemonSession(session.id);
  }
}

/** Removes a workspace from the curated list at once, while the processes and the active session stay untouched until the undo window closes. */
function removeWorkspaceUndoable(cwd: string) {
  const before = recentWorkspaces();
  const index = before.indexOf(cwd);
  if (index < 0) return;
  const wasActive = openFolderPath() === cwd;
  const wasCollapsed = isWorkspaceCollapsed(cwd);
  undoableAction({
    label: tr("Removed workspace", "已移除工作区"),
    applyOptimistic: () => forgetWorkspace(cwd),
    undo: () => {
      ensureWorkspaceListed(cwd);
      const current = recentWorkspaces().filter((path) => path !== cwd);
      current.splice(Math.min(index, current.length), 0, cwd);
      reorderWorkspaces(current);
      setWorkspaceCollapsed(cwd, wasCollapsed);
      if (wasActive) setActiveWorkspaceOnly(cwd);
    },
    commit: () => closeWorkspace(cwd),
    onCommitError: (error) => `${tr("Could not remove the workspace", "无法移除工作区")}: ${error instanceof Error ? error.message : String(error)}`,
  });
}

async function renameFrom(session: SessionSummary, cwd: string) {
  await openSessionTab(session.path, cwd);
  startRenaming();
}

/** Disambiguates duplicate folder basenames with their parent folder name (`parent/name`). */
function projectLabel(cwd: string, all: readonly string[]): { name: string; parent?: string } {
  const name = basename(cwd) || tr("Folder", "文件夹");
  const clashes = all.filter((other) => other !== cwd && basename(other) === name);
  if (!clashes.length) return { name };
  const trimmed = cwd.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  const parent = slash > 0 ? basename(trimmed.slice(0, slash)) : "";
  return parent ? { name, parent } : { name };
}

/** What every session row shows on a right click, in a workspace, 最近, or 已归档. */
function sessionSplitTarget(session: SessionSummary, cwd: string): SplitTarget {
  return {
    kind: "chat",
    ref: session.path,
    file: session.path,
    cwd,
    agentId: session.agentId,
    title: titleOf(session),
  };
}

function daemonSplitTarget(session: DaemonSession): SplitTarget {
  return {
    kind: "chat",
    ref: session.file ?? `daemon:${session.id}`,
    file: session.file,
    daemonId: session.id,
    ...(session.persona ? { personaId: session.personaId ?? "default" } : {}),
    cwd: session.cwd,
    agentId: session.agentId,
    title: daemonSessionTitle(session),
  };
}

/**
 * The one quiet promotion a session row offers: its real, unlisted folder may
 * join 工作区 when the person says so. Scratch folders, Pip's notes, the chat
 * folder, and a folder already listed get nothing.
 */
function addFolderToWorkspacesItems(projectCwd: string | undefined): MenuItem[] {
  if (!projectCwd) return [];
  if (isChatFolder(projectCwd) || isPersonaFolder(projectCwd) || isEphemeralWorkspacePath(projectCwd)) return [];
  if (recentWorkspaces().includes(projectCwd) || missingWorkspaces().has(projectCwd)) return [];
  return [{ label: tr("Add Folder to Workspaces", "添加到工作区"), onSelect: () => addWorkspace(projectCwd) }];
}

function sessionMenuItems(session: SessionSummary, cwd: string): MenuItem[] {
  const splitTarget = sessionSplitTarget(session, cwd);
  if (isSessionArchived(session.path)) {
    return [
      { label: tr("Open", "打开"), onSelect: () => void openSessionTab(session.path, cwd) },
      { label: tr("Open in New Tab", "在新标签页中打开"), onSelect: () => void openSessionTab(session.path, cwd, { newTab: true }) },
      { label: tr("Split Right", "向右分屏"), onSelect: () => openSplit(splitTarget, "right") },
      { label: tr("Split Left", "向左分屏"), onSelect: () => openSplit(splitTarget, "left") },
      { type: "separator" },
      {
        label: tr("Unarchive", "取消归档"),
        onSelect: () => {
          animateSidebarList();
          unarchiveSession(session.path);
        },
      },
      ...addFolderToWorkspacesItems(projectCwdOf(cwd, daemonTopologyByFile(session.path))),
      { type: "separator" },
      { label: tr("Delete…", "删除…"), onSelect: () => void confirmDelete(session, cwd) },
    ];
  }
  return [
    { label: tr("Open", "打开"), onSelect: () => void openSessionTab(session.path, cwd) },
    { label: tr("Open in New Tab", "在新标签页中打开"), onSelect: () => void openSessionTab(session.path, cwd, { newTab: true }) },
    { label: tr("Split Right", "向右分屏"), onSelect: () => openSplit(splitTarget, "right") },
    { label: tr("Split Left", "向左分屏"), onSelect: () => openSplit(splitTarget, "left") },
    { type: "separator" },
    { label: tr("Rename…", "重命名…"), onSelect: () => void renameFrom(session, cwd) },
    {
      label: tr("Archive", "归档"),
      onSelect: () => {
        animateSidebarList();
        void archiveSession(session.path, cwd);
      },
    },
    ...addFolderToWorkspacesItems(projectCwdOf(cwd, daemonTopologyByFile(session.path))),
    { type: "separator" },
    { label: tr("Delete…", "删除…"), onSelect: () => void confirmDelete(session, cwd) },
  ];
}

function startNewSession(newTab = false) {
  closeMobileDrawer();
  void openNewSessionTab({ newTab });
}

function startNewSessionFromRecents(newTab = false) {
  closeMobileDrawer();
  setGroupCollapsed("recents", false);
  explicitDraftGroup = "recents";
  draftGroup.set("recents");
  void openNewSessionTab({ newTab });
}

function startNewChat(newTab = false) {
  closeMobileDrawer();
  const cwd = chatFolder();
  if (isWorkspaceCollapsed(cwd)) {
    setGroupCollapsed("recents", false);
    explicitDraftGroup = "recents";
    draftGroup.set("recents");
  } else {
    setGroupCollapsed("workspaces", false);
    explicitDraftGroup = "workspaces";
    draftGroup.set("workspaces");
  }
  void openNewChatTab({ newTab });
}

function startNewSessionIn(cwd: string, newTab = false) {
  closeMobileDrawer();
  if (isWorkspaceCollapsed(cwd)) {
    setGroupCollapsed("recents", false);
    explicitDraftGroup = "recents";
    draftGroup.set("recents");
  } else {
    explicitDraftGroup = "workspaces";
    draftGroup.set("workspaces");
  }
  void openNewSessionTab({ newTab, cwd });
}

/**
 * A functional group's heading (工作区 / 最近 / 文档 / 已归档): the quiet label, the fold cue
 * that only an open group hides until hovered, and the group's own action.
 * The label sits on the same left axis as every row's text.
 */
function GroupHeading(props: {
  id: GroupId;
  label: string;
  count: number;
  action?: { icon: IconName; label: string; shortcut?: string; onPress: () => void };
  alwaysShowAction?: boolean;
  onContextMenu?: (e: ContextMenuEvent) => void;
}) {
  const collapsed = computed(() => isGroupCollapsed(props.id));
  const touch = groupRowIsTouch;
  const actionReveal = () =>
    props.alwaysShowAction
      ? "opacity-55 hover:opacity-100 group-hover:opacity-100 focus-within:opacity-100"
      : inert(HOVER_REVEAL);
  return (
    <View class={hoverGroup()} onContextMenu={props.onContextMenu}>
      <BaseButton
        testID={`sidebar-${props.id}-heading`}
        onPress={() => {
          if (props.count > 0) toggleGroupCollapsed(props.id);
          else props.action?.onPress();
        }}
        accessibilityLabel={
          props.count === 0
            ? (props.action?.label ?? props.label)
            : collapsed()
              ? tf("Expand {label}", "展开 {label}", {"label": props.label})
              : tf("Collapse {label}", "收起 {label}", {"label": props.label})
        }
        hitSlop={{ bottom: 6 }}
        class={`${touch() ? "h-11 rounded-xl pl-3" : `${uiHeight(24)} rounded-md pl-2.5`} w-full min-w-0 flex-row items-center gap-1.5 corner-squircle ${
          props.action ? (touch() ? "pr-12" : "pr-9") : touch() ? "pr-3" : "pr-2.5"
        } ${calm(ROW_PRESS)}`}
      >
        <View class="min-w-0 shrink flex-row items-baseline gap-1">
          <Text testID={`sidebar-${props.id}-heading-label`} class={`shrink-0 truncate ${touch() ? "text-xs font-medium" : uiType("sm")} text-subtle`}>{props.label}</Text>
          <If when={collapsed() && props.count > 0}>
            <Text testID={`sidebar-${props.id}-count`} class={`${uiType("xs")} tabular-nums text-subtle`}>{String(props.count)}</Text>
          </If>
        </View>
        <If when={props.count > 0}>
          <View
            class={`shrink-0 transition-all duration-200 ease-out-quint motion-reduce:transition-none ${
              collapsed() ? "opacity-55" : touch() ? "rotate-90 opacity-55" : "rotate-90 opacity-0 group-hover:opacity-100"
            }`}
          >
            <Icon name="chevronRight" size={12} tone="subtle" />
          </View>
        </If>
      </BaseButton>
      <If when={props.action}>
        {(action) => (
          <IconButton
            testID={`sidebar-${props.id}-action`}
            icon={action().icon}
            size={touch() ? "md" : "sm"}
            label={action().label}
            shortcut={action().shortcut}
            tipPlacement="right"
            hitSlop={touch() ? 4 : undefined}
            onPress={() => action().onPress()}
            class={`absolute right-1 ${touch() ? "top-1" : `size-6 rounded-md corner-squircle transition-opacity ${actionReveal()}`}`}
            style={touch() ? undefined : { top: groupActionTop() }}
          />
        )}
      </If>
    </View>
  );
}

/** One collapsible section of the tree: heading plus the body it reveals. */
function FunctionalGroup(props: {
  id: GroupId;
  label: string;
  count: number;
  action?: { icon: IconName; label: string; shortcut?: string; onPress: () => void };
  alwaysShowAction?: boolean;
  onContextMenu?: (e: ContextMenuEvent) => void;
  first?: boolean;
  children?: JSX.Element;
}) {
  const collapsed = computed(() => isGroupCollapsed(props.id));
  // The phone's 工作区 page is this group and nothing else: the page says its name and holds its action.
  const bare = () => foldersOnly() && props.id === "workspaces";
  return (
    <View class={props.first ? "pt-1" : "pt-6"}>
      <Collapsible open={bare() || (!collapsed() && props.count > 0)} reveal content={<View class={bare() ? "" : "pt-1.5"}>{props.children}</View>}>
        <If when={!bare()}>
          <GroupHeading
            id={props.id}
            label={props.label}
            count={props.count}
            action={props.action}
            alwaysShowAction={props.alwaysShowAction}
            onContextMenu={props.onContextMenu}
          />
        </If>
      </Collapsible>
    </View>
  );
}

function ProjectRow(props: { cwd: string; first: boolean; allProjects: readonly string[] }) {
  const active = computed(() => props.cwd === activeProjectPath());
  const collapsed = computed(() => isWorkspaceCollapsed(props.cwd));
  const label = computed(() => projectLabel(props.cwd, props.allProjects), { equals: sameLabel });
  const sessions = computed(() => sessionsOf(props.cwd));
  const shownInRecents = (path: string | undefined) => !isGroupCollapsed("recents") && Boolean(path && recentSessionPaths().has(path));
  const activeShownInRecents = () =>
    !isGroupCollapsed("recents") && (isDraftSession() ? hasRecentDraft() : shownInRecents(openFile()));
  /** A folded folder still says so when a run inside it keeps working off screen — active or parked, any project. */
  const hiddenRunningInside = () =>
    sessions().some((s) => isSessionRunning(s.path) && !shownInRecents(s.path)) ||
    daemonSessionsForProject(props.cwd).some((ds) => daemonRunningOf(ds.id) && !daemonShownInRecents(ds));
  const collapsedRunning = computed(
    () => collapsed() && (hiddenRunningInside() || (active() && isRunning() && !activeShownInRecents())),
  );
  const collapsedRunningMark = computed(() =>
    collapsedRunning()
      ? projectRunningMark(
          props.cwd,
          sessions(),
          (path) => !shownInRecents(path),
          (ds) => !daemonShownInRecents(ds),
          active() && isRunning() && !activeShownInRecents(),
        )
      : { personaDriven: false },
  );
  /** A folded folder surfaces an answer that finished out of sight the same way. */
  const collapsedUnread = computed(
    () =>
      collapsed() &&
      !collapsedRunning() &&
      (sessions().some((s) => isSessionUnread(s.path) && !shownInRecents(s.path)) ||
        daemonSessionsForProject(props.cwd).some((ds) => daemonUnreadOf(ds.id) && !daemonShownInRecents(ds))),
  );
  const startingHere = computed(
    () =>
      active() &&
      sidecarPhase().name === "starting" &&
      !isDraftAhead() &&
      !pendingSession()?.file &&
      !pendingSession()?.daemonId &&
      !collapsedRunning() &&
      !collapsedUnread(),
  );
  /** A folder the daemon reports gone (an unplugged drive, a renamed project): kept, never silently dropped. */
  const missing = computed(() => missingWorkspaces().has(props.cwd));
  // A missing folder is always removable, even as the last one: leaving it
  // listed would strand the person on a path they cannot open.
  const canRemove = computed(() => missing() || props.allProjects.length > 1);

  return (
    <View
      onContextMenu={(e) =>
        Menu.popup(
          [
            { label: tr("Open Workspace", "打开此工作区"), disabled: missing(), onSelect: () => void openWorkspace(props.cwd) },
            { label: tr("New Session Here", "在此新建会话"), disabled: missing(), onSelect: () => startNewSessionIn(props.cwd) },
            {
              label: collapsed() ? tr("Expand Sessions", "展开会话") : tr("Collapse Sessions", "收起会话"),
              onSelect: () => toggleProject(props.cwd),
            },
            { label: tr("Copy Path", "复制路径"), onSelect: () => void copyText(props.cwd) },
            { type: "separator" },
            {
              label: tr("Remove from Sidebar", "从侧边栏移除"),
              disabled: !canRemove(),
              onSelect: () => {
                animateSidebarList();
                removeWorkspaceUndoable(props.cwd);
              },
            },
          ],
          e.pagePosition,
        )
      }
    >
      <DropRow list="workspaces" id={props.cwd}>
        <View
          role="button"
          onPress={() => toggleProject(props.cwd)}
          onPressDown={(e: PressEvent) => armMouseDrag({ list: "workspaces", id: props.cwd }, e.pagePosition.y, e.pagePosition.x)}
          onPressUp={endMouseDrag}
          accessibilityLabel={collapsed() ? tf("Expand {name}", "展开 {name}", {"name": label().name}) : tf("Collapse {name}", "收起 {name}", {"name": label().name})}
          hitSlop={props.first ? undefined : { top: 4 }}
          class={`${uiHeight(28)} w-full min-w-0 flex-row items-center gap-1.5 rounded-md corner-squircle pl-2.5 pr-8 ${calm(ROW_PRESS)}`}
        >
          <View class={ICON_SLOT}>
            <Icon
              name={collapsed() ? "folder" : "folderOpen"}
              size={uiIconSize(14)}
              tone={missing() ? "subtle" : active() ? "foreground" : "muted-foreground"}
            />
          </View>
          <Text
            class={`shrink truncate ${uiType("base")} ${
              active() ? "font-semibold text-sidebar-foreground" : "font-medium text-muted-foreground group-hover:text-sidebar-foreground"
            }`}
          >
            {label().name}
          </Text>
          <If when={label().parent}>
            {(p) => <Text class={`shrink truncate ${uiType("xs")} text-subtle`}>{p()}</Text>}
          </If>
          <If when={missing()}>
            <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>{tr("Missing", "不存在")}</Text>
          </If>
          <View
            class={`shrink-0 transition-all duration-200 ease-out-quint motion-reduce:transition-none ${
              collapsed() ? "" : "rotate-90"
            } opacity-0 group-hover:opacity-100`}
          >
            <Icon name="chevronRight" size={12} tone="subtle" />
          </View>
        </View>
        <View class={`${TRAILING_SLOT} transition-opacity group-hover:opacity-0`} style={{ top: rowTrailingTop() }}>
          <If when={startingHere()}>
            <View class="absolute inset-0 items-center justify-center">
              <FadeIn>
                <View class={`size-2.5 rounded-full border-[1.5px] border-input border-t-brand ${appForeground() ? "animate-spin" : ""}`} />
              </FadeIn>
            </View>
          </If>
          <Presence
            show={collapsedRunning()}
            testID="sidebar-project-running"
            accessibilityLabel={tr("Running in the background", "后台运行中")}
            class="absolute inset-0 items-center justify-center"
          >
            <RunningCue personaDriven={collapsedRunningMark().personaDriven} persona={() => collapsedRunningMark().persona} />
          </Presence>
          <Presence
            show={collapsedUnread()}
            testID="sidebar-project-unread"
            accessibilityLabel={tr("Finished in the background", "后台已完成")}
            class="absolute inset-0 items-center justify-center"
          >
            <View class="size-1.5 rounded-full bg-brand" />
          </Presence>
        </View>
        <IconButton
          icon="plus"
          size="sm"
          label={tf("New session in {name}", "在 {name} 中新建会话", {"name": label().name})}
          tipPlacement="right"
          hitSlop={{ top: 2, bottom: 2 }}
          disabled={missing()}
          onPress={() => startNewSessionIn(props.cwd)}
          class={`absolute right-1 ${isMobile() ? "" : "size-6 rounded-md corner-squircle "}transition-opacity ${inert(HOVER_REVEAL)}`}
          style={{ top: rowTrailingTop() }}
        />
      </DropRow>
    </View>
  );
}

/**
 * The special workspace for repo-free chats (`<dataDir>/chat`): sits inside
 * 工作区 alongside project folders, with its own message mark, hover `+` to
 * start a chat, and expand/collapse once it holds sessions (a click when empty
 * opens a chat straight away). Never persisted into the user's project list.
 */
function ChatWorkspaceRow(props: { first: boolean }) {
  const cwd = computed(() => chatFolder());
  const active = computed(() => cwd() === activeProjectPath());
  const collapsed = computed(() => isWorkspaceCollapsed(cwd()));
  const sessions = computed(() => sessionsOf(cwd()));
  const hasDaemonInside = computed(() =>
    daemonSessionsForProject(cwd()).some(
      (ds) => !isSessionArchived(ds.file) && daemonRootEarnsRow(ds) && !(isDraftSession() && ds.id === openDaemonId()),
    ),
  );
  const hasChildren = computed(() => sessions().length > 0 || (active() && isDraftSession()) || hasDaemonInside());
  const shownInRecents = (path: string | undefined) => !isGroupCollapsed("recents") && Boolean(path && recentSessionPaths().has(path));
  const activeShownInRecents = () =>
    !isGroupCollapsed("recents") && (isDraftSession() ? hasRecentDraft() : shownInRecents(openFile()));
  const hiddenRunningInside = () =>
    sessions().some((s) => isSessionRunning(s.path) && !shownInRecents(s.path)) ||
    daemonSessionsForProject(cwd()).some((ds) => daemonRunningOf(ds.id) && !daemonShownInRecents(ds));
  const collapsedRunning = computed(
    () => collapsed() && (hiddenRunningInside() || (active() && isRunning() && !activeShownInRecents())),
  );
  const collapsedRunningMark = computed(() =>
    collapsedRunning()
      ? projectRunningMark(
          cwd(),
          sessions(),
          (path) => !shownInRecents(path),
          (ds) => !daemonShownInRecents(ds),
          active() && isRunning() && !activeShownInRecents(),
        )
      : { personaDriven: false },
  );
  const collapsedUnread = computed(
    () =>
      collapsed() &&
      !collapsedRunning() &&
      (sessions().some((s) => isSessionUnread(s.path) && !shownInRecents(s.path)) ||
        daemonSessionsForProject(cwd()).some((ds) => daemonUnreadOf(ds.id) && !daemonShownInRecents(ds))),
  );
  const startingHere = computed(
    () =>
      active() &&
      sidecarPhase().name === "starting" &&
      !isDraftAhead() &&
      !pendingSession()?.file &&
      !pendingSession()?.daemonId &&
      !collapsedRunning() &&
      !collapsedUnread(),
  );

  const openChat = (newTab = false) => {
    if (collapsed()) setWorkspaceCollapsed(cwd(), false);
    startNewChat(newTab);
  };

  return (
    <View
      onContextMenu={(e) =>
        Menu.popup(
          [
            { label: tr("New Session Here", "在此新建会话"), onSelect: () => startNewChat() },
            ...(hasChildren()
              ? [
                  {
                    label: collapsed() ? tr("Expand Sessions", "展开会话") : tr("Collapse Sessions", "收起会话"),
                    onSelect: () => toggleProject(cwd()),
                  },
                ]
              : []),
          ],
          e.pagePosition,
        )
      }
    >
      <View class={hoverGroup()}>
        <View
          role="button"
          testID="sidebar-chat-workspace"
          onPress={(e: PressEvent) => {
            if (isModPress(e)) {
              openChat(true);
              return;
            }
            if (hasChildren()) toggleProject(cwd());
            else openChat(false);
          }}
          onMouseUp={(e: MouseEvent) => {
            if (e.button === "middle") openChat(true);
          }}
          accessibilityLabel={
            hasChildren()
              ? collapsed()
                ? tr("Expand Chat", "展开闲聊")
                : tr("Collapse Chat", "收起闲聊")
              : tr("New chat", "新建闲聊")
          }
          hitSlop={props.first ? undefined : { top: 4 }}
          class={`${uiHeight(28)} w-full min-w-0 flex-row items-center gap-1.5 rounded-md corner-squircle pl-2.5 pr-8 ${calm(ROW_PRESS)}`}
        >
          <View class={ICON_SLOT}>
            <Icon name="message" size={uiIconSize(14)} tone={active() ? "foreground" : "muted-foreground"} />
          </View>
          <Text
            class={`shrink truncate ${uiType("base")} ${
              active() ? "font-semibold text-sidebar-foreground" : "font-medium text-muted-foreground group-hover:text-sidebar-foreground"
            }`}
          >
            {tr("Chat", "闲聊")}
          </Text>
          <If when={hasChildren()}>
            <View
              class={`shrink-0 transition-all duration-200 ease-out-quint motion-reduce:transition-none ${
                collapsed() ? "" : "rotate-90"
              } opacity-0 group-hover:opacity-100`}
            >
              <Icon name="chevronRight" size={12} tone="subtle" />
            </View>
          </If>
        </View>
        <View class={`${TRAILING_SLOT} transition-opacity group-hover:opacity-0`} style={{ top: rowTrailingTop() }}>
          <If when={startingHere()}>
            <View class="absolute inset-0 items-center justify-center">
              <FadeIn>
                <View class={`size-2.5 rounded-full border-[1.5px] border-input border-t-brand ${appForeground() ? "animate-spin" : ""}`} />
              </FadeIn>
            </View>
          </If>
          <Presence
            show={collapsedRunning()}
            testID="sidebar-project-running"
            accessibilityLabel={tr("Running in the background", "后台运行中")}
            class="absolute inset-0 items-center justify-center"
          >
            <RunningCue personaDriven={collapsedRunningMark().personaDriven} persona={() => collapsedRunningMark().persona} />
          </Presence>
          <Presence
            show={collapsedUnread()}
            testID="sidebar-project-unread"
            accessibilityLabel={tr("Finished in the background", "后台已完成")}
            class="absolute inset-0 items-center justify-center"
          >
            <View class="size-1.5 rounded-full bg-brand" />
          </Presence>
        </View>
        <IconButton
          testID="sidebar-chat-new"
          icon="plus"
          size="sm"
          label={tr("New session in Chat", "在闲聊中新建会话")}
          tipPlacement="right"
          hitSlop={{ top: 2, bottom: 2 }}
          onPress={() => startNewChat()}
          class={`absolute right-1 ${isMobile() ? "" : "size-6 rounded-md corner-squircle "}transition-opacity ${inert(HOVER_REVEAL)}`}
          style={{ top: rowTrailingTop() }}
        />
      </View>
    </View>
  );
}

/** A session row anywhere in the sidebar: the engine's mark, the title, and the running cue or archive action. */
const sessionRowClass = (
  indent: boolean,
  reserveTrailing: boolean,
  reserveHoverAction: boolean,
  depth = 0,
  keepTrailingOnHover = false,
) =>
  `${uiHeight(28)} w-full min-w-0 flex-row items-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-transparent ${
    depth >= 3 ? "pl-16" : depth === 2 ? "pl-14" : depth === 1 ? "pl-12" : indent ? "pl-8" : "pl-2.5"
  } ${
    reserveTrailing && reserveHoverAction && keepTrailingOnHover
      ? "pr-8 group-hover:pr-14"
      : reserveTrailing
        ? "pr-8"
        : reserveHoverAction
          ? "pr-2.5 group-hover:pr-8"
          : "pr-2.5"
  } ${PRESS} active:scale-[0.99] motion-reduce:active:scale-100 ${FOCUS_RING} hover:bg-sidebar-accent group-hover:bg-sidebar-accent active:bg-sidebar-accent selected:border-hairline selected:bg-card selected:shadow-sidebar-row dark:selected:shadow-sidebar-row-dark`;

const sessionTitleClass = (selected: boolean) =>
  // `transition-colors` only: font-weight is a discrete/variable-font property that cannot
  // animate gracefully with a generic `transition`, which makes the text width drift during
  // the 150ms window and shifts the truncation point — the visible "shake". Colour still
  // fades smoothly while the weight snaps at the moment of the click instead.
  `min-w-0 flex-1 truncate ${uiType("base")} transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${selected ? "font-medium text-sidebar-foreground" : "text-muted-foreground group-hover:text-sidebar-foreground"}`;

/** Fades its content in after the shared patience delay, so a state that ends sooner (a quick restart) never shows at all. */
function FadeIn(props: { children: JSX.Element }) {
  return <View style={{ opacity: delayedFade() }}>{props.children}</View>;
}

/** The running mark: the driving persona where one owns the work, the neutral dot-matrix loader where the user started it. */
function RunningCue(props: { personaDriven: boolean; persona?: () => DaemonSession | undefined; size?: number }) {
  const size = props.size ?? 16;
  const persona = () => props.persona?.();
  return props.personaDriven ? (
    <View testID="sidebar-running-pip" class="items-center justify-center">
      <If when={persona()} else={<Pip size={size} mood="work" still />}>
        {(owner) => (
          <PersonaRunningAvatar
            avatar={() => owner().avatar}
            coat={() => personaCoatOf(owner())}
            size={size}
            testID={`sidebar-running-persona-${owner().personaId ?? "default"}`}
          />
        )}
      </If>
    </View>
  ) : (
    <View testID="sidebar-running-spinner" class="items-center justify-center">
      <DotMatrixSpinner size={size === 16 ? 14 : size} />
    </View>
  );
}

/** A row's engine mark; switching the engine settles the new mark in rather than swapping it in one frame. */
function EngineMark(props: { id: string; available: boolean; selected?: boolean }) {
  // Resting rows carry no native animation nodes. The pair is allocated only
  // for the short settle after an engine actually changes.
  const animated = signal<{ opacity: ReturnType<typeof createAnimatedValue>; scale: ReturnType<typeof createAnimatedValue> } | null>(null);
  let shown = untracked(() => props.id);
  effect(() => {
    const id = props.id;
    if (id === shown) return;
    shown = id;
    if (untracked(reduceMotion)) return;
    const prior = untracked(animated);
    if (prior) {
      void prior.opacity.stop();
      void prior.scale.stop();
    }
    const opacity = createAnimatedValue(1);
    const scale = createAnimatedValue(1);
    animated.set({ opacity, scale });
    opacity.keyframes([0, 1], { duration: 220, easing: EASING.entrance });
    scale.keyframes([0.6, 1], { duration: 260, easing: EASING.signature });
  });
  cleanup(() => {
    const current = untracked(animated);
    if (current) {
      void current.opacity.stop();
      void current.scale.stop();
    }
  });
  const motionStyle = () => {
    const current = animated();
    return current ? { opacity: current.opacity, transform: [{ scale: current.scale }] } : undefined;
  };
  return (
    <View class={`${ICON_SLOT} transition-opacity duration-150 ${props.selected ? "opacity-100" : "opacity-65 group-hover:opacity-100"}`}>
      <View style={motionStyle()}>
        <AgentLogo id={props.id} size={uiIconSize(13)} tone={props.selected ? "foreground" : "muted-foreground"} status={props.available ? "ready" : "off"} />
      </View>
    </View>
  );
}

function DraftSessionRow(props: { cwd: string; group: GroupId; indent?: boolean }) {
  const resolvedCwd = computed(() => props.cwd || activeProjectPath());
  const active = computed(() => Boolean(resolvedCwd()) && resolvedCwd() === activeProjectPath() && isDraftSession());
  const primary = computed(() => active() && ownsDraftSession(props.group, resolvedCwd()));
  const running = computed(() => active() && (isRunning() || daemonRunningOf(openDaemon()?.id)));
  const selected = computed(() => primary() && activeViewName() === "chat" && platform.desktop);
  const shownTitle = signal(untracked(() => (isDraftSession() ? currentTitle() : tr("New session", "新会话"))));
  const shownAgentId = signal(untracked(activeAgentId));
  const shownCwd = signal(untracked(resolvedCwd));
  effect(() => {
    if (!active()) return;
    shownTitle.set(currentTitle());
    shownAgentId.set(activeAgentId());
    shownCwd.set(resolvedCwd());
  });
  const engine = computed(() => engineOf(shownAgentId()), { equals: sameEngine });
  return (
    <View class={hoverGroup()}>
      <View
        role="button"
        accessibilityState={{ selected: selected() }}
        onPress={(e: PressEvent) => {
          closeMobileDrawer();
          const target = shownCwd();
          draftGroup.set(props.group);
          if (isModPress(e)) {
            void openNewSessionTab({ newTab: true, cwd: target && target !== activeProjectPath() ? target : undefined });
            return;
          }
          showChat();
          if (target && target !== activeProjectPath()) void openWorkspace(target);
        }}
        onMouseUp={(e: MouseEvent) => {
          if (e.button !== "middle") return;
          const target = shownCwd();
          draftGroup.set(props.group);
          void openNewSessionTab({ newTab: true, cwd: target && target !== activeProjectPath() ? target : undefined });
        }}
        class={calm(sessionRowClass(Boolean(props.indent), running(), false))}
      >
        <EngineMark id={engine().id} available={engine().available} selected={selected()} />
        <Text class={sessionTitleClass(selected())}>{shownTitle()}</Text>
      </View>
      <View class={TRAILING_SLOT} style={{ top: rowTrailingTop() }}>
        <Presence show={running()} testID="sidebar-draft-running" class="items-center justify-center">
          <RunningCue personaDriven={false} />
        </Presence>
      </View>
    </View>
  );
}

function SessionRow(props: { session: SessionSummary; cwd: string; group: GroupId; indent?: boolean }) {
  const path = computed(() => props.session.path);
  /** The daemon session behind this file — structural record; live status subscribes only to its own volatile cell. */
  const daemon = computed(() => daemonTopologyByFile(path()));
  const active = computed(
    () =>
      currentViewName() === "chat" &&
      !isDraftSession() &&
      path() === openFile() &&
      projectCwdOf(props.cwd, daemon()) === activeProjectPath(),
  );
  const owns = computed(() => ownsActiveSession(props.group, path(), props.cwd));
  const primary = computed(() => active() && owns());
  const runningChildren = computed(() => indexedChildSessionsOf(path()).filter((c) => daemonRunningOf(c.id)));
  const waitingHere = computed(() => runningChildren().length > 0);
  const daemonRunning = computed(() => isSessionRunning(path()) || waitingHere());
  /** The mark follows the work the row represents: the session's own driving persona first, then one agreed upon by its running children. */
  const persona = computed(() => {
    const own = drivingPersonaOf(daemon());
    if (own) return own;
    const owners: DaemonSession[] = [];
    for (const child of runningChildren()) {
      const owner = drivingPersonaOf(child);
      if (owner && !owners.some((known) => (known.personaId ?? known.id) === (owner.personaId ?? owner.id))) owners.push(owner);
    }
    return owners.length === 1 ? owners[0] : undefined;
  });
  const personaDriven = computed(() => isPersonaDrivenSession(daemon()) || runningChildren().some((child) => isPersonaDrivenSession(child)));
  /** A run kept going off screen marks every row the session has — whichever group the reader is looking at. */
  const backgroundRunning = computed(() => !active() && daemonRunning());
  /** The on-screen run marks all of the session's rows too; `owns` picks where the highlight sits, not the mark. */
  const running = computed(() => (active() && isRunning()) || daemonRunning());
  /** A session waiting on a person (an approval) shows the waiting mark, not the working one. */
  const blocked = computed(
    () => !active() && (daemonStatusOf(daemon()?.id) === "blocked" || indexedChildSessionsOf(path()).some((c) => daemonStatusOf(c.id) === "blocked")),
  );
  /** A run that died off screen keeps its mark until the session is opened again. */
  const failed = computed(() => !active() && !running() && daemonStatusOf(daemon()?.id) === "failed");
  /** A run that finished off screen leaves a dot until the session is opened again. */
  const unread = computed(() => !active() && !backgroundRunning() && !failed() && isSessionUnread(path()));
  const archived = computed(() => isSessionArchived(path()));
  const engine = computed(() => engineOf(props.session.agentId), { equals: sameEngine });
  const selected = computed(() => primary() && activeViewName() === "chat" && platform.desktop);
  const keepCue = computed(() => running() || blocked());
  const reserveTrailing = computed(() => running() || unread() || blocked() || failed());
  const title = computed(() => titleOf(props.session));
  /** The list a drag of this row belongs to; 已归档's rows do not move. */
  const dropList = () =>
    props.group === "workspaces" ? `ws:${props.cwd}` : props.group === "recents" ? "recents" : undefined;
  const openRow = (newTab: boolean) => {
    clearRowDragPress();
    const p = path();
    if (chosenGroups()[p] !== props.group) chosenGroups.update((all) => ({ ...all, [p]: props.group }));
    closeMobileDrawer();
    void openSessionTab(p, props.cwd, { newTab });
  };
  const content = (
    <>
      <View
        role="button"
        accessibilityState={{ selected: selected() }}
        onPress={(e: PressEvent) => openRow(isModPress(e))}
        onPressDown={(e: PressEvent) => {
          if (!isModPress(e)) {
            armMouseDrag(
              {
                list: dropList() ?? "__split__",
                id: path(),
                split: {
                  target: sessionSplitTarget(props.session, props.cwd),
                  title: title(),
                  agentId: props.session.agentId,
                },
              },
              e.pagePosition.y,
              e.pagePosition.x,
            );
          }
        }}
        onPressUp={endMouseDrag}
        onMouseUp={(e: MouseEvent) => {
          if (e.button === "middle") openRow(true);
        }}
        class={calm(sessionRowClass(Boolean(props.indent), reserveTrailing(), true, 0, keepCue()))}
      >
        <EngineMark id={engine().id} available={engine().available} selected={selected()} />
        <Text class={sessionTitleClass(selected())}>{title()}</Text>
      </View>
      <View class={keepCue() ? TRAILING_SLOT : `${TRAILING_SLOT} transition-opacity group-hover:opacity-0`} style={{ top: rowTrailingTop() }}>
        <Presence
          show={running() && !blocked()}
          testID="sidebar-session-running"
          accessibilityLabel={backgroundRunning() ? tr("Running in the background", "后台运行中") : undefined}
          class="items-center justify-center"
        >
          <RunningCue personaDriven={personaDriven()} persona={persona} />
        </Presence>
        <Presence
          show={blocked()}
          testID="sidebar-session-blocked"
          accessibilityLabel={tr("Waiting for confirmation", "等待确认")}
          class="absolute inset-0 items-center justify-center"
        >
          <Icon name="clock" size={14} tone="warning" />
        </Presence>
        <Presence
          show={failed()}
          testID="sidebar-session-failed"
          accessibilityLabel={tr("Failed in the background", "后台运行失败")}
          class="absolute inset-0 items-center justify-center"
        >
          <Icon name="alert" size={14} tone="destructive" />
        </Presence>
        <Presence
          show={unread()}
          testID="sidebar-session-unread"
          accessibilityLabel={tr("Finished in the background", "后台已完成")}
          class="absolute inset-0 items-center justify-center"
        >
          <View class="size-1.5 rounded-full bg-brand" />
        </Presence>
      </View>
      <IconButton
        icon={archived() ? "unarchive" : "archive"}
        size="sm"
        label={archived() ? tr("Unarchive", "取消归档") : tr("Archive", "归档")}
        tipPlacement="right"
        hitSlop={{ top: 2, bottom: 2 }}
        onPress={() => {
          animateSidebarList();
          if (archived()) unarchiveSession(path());
          else void archiveSession(path(), props.cwd);
        }}
        class={`absolute ${keepCue() ? "right-7" : "right-1"} ${isMobile() ? "" : "size-6 rounded-md corner-squircle "}transition-opacity ${inert(HOVER_REVEAL)}`}
        style={{ top: rowTrailingTop() }}
      />
    </>
  );
  const list = dropList();
  if (!list) {
    return (
      <View class={hoverGroup()} onContextMenu={(e) => Menu.popup(sessionMenuItems(props.session, props.cwd), e.pagePosition)}>
        {content}
      </View>
    );
  }
  return (
    <DropRow
      list={list}
      id={path()}
      split={() => ({
        target: sessionSplitTarget(props.session, props.cwd),
        title: title(),
        agentId: props.session.agentId,
      })}
      onContextMenu={(e) => Menu.popup(sessionMenuItems(props.session, props.cwd), e.pagePosition)}
    >
      {content}
    </DropRow>
  );
}

/** A session the daemon started under another one (or externally without a file yet) — nested in the sidebar. */
function DaemonSessionRow(props: { session: DaemonSession; group: GroupId; nested?: boolean }) {
  const session = () => props.session;
  const daemonId = () => session().id;
  const file = computed(() => session().file);
  const active = computed(
    () =>
      currentViewName() === "chat" &&
      (daemonId() === openDaemonId() || (file() !== undefined && file() === openFile() && !isDraftSession())),
  );
  const engine = computed(() => engineOf(session().agentId), { equals: sameEngine });
  const liveStatus = computed(() => daemonStatusOf(daemonId()) ?? session().status);
  const working = computed(() => (active() && isRunning()) || daemonRunningOf(daemonId()));
  const blocked = computed(() => !active() && liveStatus() === "blocked");
  const failed = computed(() => !active() && (liveStatus() === "failed" || liveStatus() === "interrupted"));
  const unread = computed(() => daemonUnreadOf(daemonId()) && !active() && !failed() && !working());
  /** A row the open session has in both groups takes the highlight in one only (`ownsDaemonRow`). */
  const primary = computed(() => active() && ownsDaemonRow(props.group, session()));
  const selected = computed(() => primary() && activeViewName() === "chat" && platform.desktop);
  /** Whether the row hangs under its parent's — a tree top whose own tree hides takes a flat row of its own. */
  const nested = computed(() => props.nested ?? Boolean(sidebarSessionParent(session())));
  /** A child steps one notch in from its parent's row: 最近's roots sit at the folder's level, 工作区's a rung deeper. */
  const rowDepth = computed(() => {
    if (!nested()) return 0;
    const depth = sidebarSessionDepth(session());
    return props.group === "recents" ? Math.max(0, depth - 1) : Math.max(1, depth);
  });
  /** Any settled/failed/interrupted daemon row (or one with a transcript file) can be archived out of the list. */
  const archivable = computed(() => file() !== undefined || !working());
  const keepCue = computed(() => working() || blocked());
  const reserveTrailing = computed(() => working() || unread() || blocked() || failed());
  const title = computed(() => daemonSessionTitle(session()));
  /** Only 最近's root rows drag: a nested row's place is its tree's, a 工作区 row's is the daemon's order. */
  const dropList = () => (props.group === "recents" && !nested() ? "recents" : undefined);
  const openDaemonRow = (newTab: boolean) => {
    clearRowDragPress();
    const s = session();
    const key = `daemon:${s.id}`;
    if (chosenGroups()[key] !== props.group) chosenGroups.update((all) => ({ ...all, [key]: props.group }));
    if (!isDaemonTaskSession(s) && !s.file) {
      explicitDraftGroup = props.group;
      draftGroup.set(props.group);
    }
    closeMobileDrawer();
    openDaemonSessionTab(s.id, { newTab });
  };
  const content = (
    <>
      <View
        role="button"
        accessibilityState={{ selected: selected() }}
        onPress={(e: PressEvent) => openDaemonRow(isModPress(e))}
        onPressDown={(e: PressEvent) => {
          if (!isModPress(e)) {
            const s = session();
            armMouseDrag(
              {
                list: dropList() ?? "__split__",
                id: `daemon:${s.id}`,
                split: {
                  target: daemonSplitTarget(s),
                  title: daemonSessionTitle(s),
                  agentId: s.agentId,
                },
              },
              e.pagePosition.y,
              e.pagePosition.x,
            );
          }
        }}
        onPressUp={endMouseDrag}
        onMouseUp={(e: MouseEvent) => {
          if (e.button === "middle") openDaemonRow(true);
        }}
        class={calm(
          sessionRowClass(
            props.group === "workspaces" || nested(),
            reserveTrailing(),
            archivable(),
            rowDepth(),
            keepCue(),
          ),
        )}
      >
        <EngineMark id={engine().id} available={engine().available} selected={selected()} />
        <Text class={sessionTitleClass(selected())}>{title()}</Text>
      </View>
      <View class={keepCue() || !archivable() ? TRAILING_SLOT : `${TRAILING_SLOT} transition-opacity group-hover:opacity-0`} style={{ top: rowTrailingTop() }}>
        <Presence
          show={working() && !blocked()}
          testID="sidebar-child-running"
          accessibilityLabel={tr("Running in the background", "后台运行中")}
          class="items-center justify-center"
        >
          <RunningCue personaDriven={isPersonaDrivenSession(session())} persona={() => drivingPersonaOf(session())} />
        </Presence>
        <Presence
          show={blocked()}
          testID="sidebar-child-blocked"
          accessibilityLabel={tr("Waiting for confirmation", "等待确认")}
          class="absolute inset-0 items-center justify-center"
        >
          <Icon name="clock" size={14} tone="warning" />
        </Presence>
        <Presence
          show={failed()}
          testID="sidebar-child-failed"
          accessibilityLabel={liveStatus() === "interrupted" ? tr("Interrupted", "已中断") : tr("Failed", "已失败")}
          class="absolute inset-0 items-center justify-center"
        >
          <Icon name="alert" size={14} tone="destructive" />
        </Presence>
        <Presence
          show={unread()}
          testID="sidebar-child-unread"
          accessibilityLabel={tr("Finished in the background", "后台已完成")}
          class="absolute inset-0 items-center justify-center"
        >
          <View class="size-1.5 rounded-full bg-brand" />
        </Presence>
      </View>
      <If when={platform.desktop && archivable()}>
        <IconButton
          icon="archive"
          size="sm"
          label={tr("Archive", "归档")}
          tipPlacement="right"
          hitSlop={{ top: 2, bottom: 2 }}
          onPress={() => {
            animateSidebarList();
            void archiveDaemonSession(session().id);
          }}
          class={`absolute ${working() ? "right-7" : "right-1"} ${isMobile() ? "" : "size-6 rounded-md corner-squircle "}transition-opacity ${inert(HOVER_REVEAL)}`}
          style={{ top: rowTrailingTop() }}
        />
      </If>
    </>
  );
  const list = dropList();
  if (!list) {
    return (
      <View
        class={hoverGroup()}
        onContextMenu={(e) => popupMenu(childMenuItems(session()), e.pagePosition)}
        onLongPress={(e) => popupMenu(childMenuItems(session()), e.pagePosition)}
      >
        {content}
      </View>
    );
  }
  return (
    <DropRow
      list={list}
      id={`daemon:${session().id}`}
      split={() => {
        const s = session();
        return {
          target: daemonSplitTarget(s),
          title: daemonSessionTitle(s),
          agentId: s.agentId,
        };
      }}
      onContextMenu={(e) => Menu.popup(childMenuItems(session()), e.pagePosition)}
    >
      {content}
    </DropRow>
  );
}

/** The status words a child row carries when it has no transcript to open. */
function statusLabel(status: DaemonSession["status"], stopping = false, starting = false) {
  if (stopping) return tr("stopping", "正在停止");
  if (starting) return tr("starting", "正在启动");
  switch (status) {
    case "working":
      return tr("running", "运行中");
    case "blocked":
      return tr("waiting", "等待确认");
    case "failed":
      return tr("failed", "已失败");
    case "interrupted":
      return tr("interrupted", "已中断");
    default:
      return tr("idle", "空闲");
  }
}

/** A daemon session's right-click: open it, stop it outright, archive it, or delete it. */
function childMenuItems(session: DaemonSession): MenuItem[] {
  const live = untracked(() => daemonVolatileOf(session.id));
  const status = live?.status ?? session.status;
  const stopping = live?.stopping ?? session.stopping;
  const starting = live?.starting ?? session.starting;
  const working = status === "working" || status === "blocked" || stopping === true || starting === true;
  const splitTarget = daemonSplitTarget(session);
  return [
    { label: tr("Open", "打开"), onSelect: () => openDaemonSessionTab(session.id) },
    { label: tr("Open in New Tab", "在新标签页中打开"), onSelect: () => openDaemonSessionTab(session.id, { newTab: true }) },
    { label: tr("Split Right", "向右分屏"), onSelect: () => openSplit(splitTarget, "right") },
    { label: tr("Split Left", "向左分屏"), onSelect: () => openSplit(splitTarget, "left") },
    { type: "separator" },
    {
      label: stopping ? tr("Force stop session", "强制终止会话") : tr("Stop session", "停止会话"),
      disabled: !working,
      onSelect: () => void stopDaemonSession(session.id),
    },
    {
      label: tr("Archive", "归档"),
      disabled: !session.file && working,
      onSelect: () => {
        animateSidebarList();
        void archiveDaemonSession(session.id);
      },
    },
    ...addFolderToWorkspacesItems(projectCwdOf(session.cwd, session)),
    { type: "separator" },
    {
      label: tr("Delete…", "删除…"),
      disabled: working,
      onSelect: () => void confirmDeleteDaemon(session),
    },
  ];
}

function ProjectSessions(props: { cwd: string; allProjects: readonly string[]; collapsed: () => boolean }) {
  const isCurrent = computed(() => props.cwd === activeProjectPath());
  const folderSessions = computed(() => sessionsOf(props.cwd));
  const hasDraft = computed(
    () =>
      isCurrent() &&
      listSteady() &&
      isDraftSession() &&
      (isChatFolder(props.cwd) || folderSessions().length > 0 || props.allProjects.length > 1 || childTopologyOfOpen().length > 0),
  );

  let lastItems: FolderItem[] = [];
  const units = computed<FolderItem[][]>(() => folderUnits(props.cwd), {
    equals: (a, b) => a.length === b.length && a.every((unit, i) => sameItems(unit, b[i] ?? [])),
  });
  /** Opening a session past the visible batches reveals through the batch holding it — and keeps it there. */
  effect(() => {
    const file = openFile();
    const daemonId = openDaemonId();
    if (!file && !daemonId) return;
    const index = findUnitIndex(units(), file, daemonId);
    if (index >= 0) ensureWorkspaceBatches(props.cwd, Math.ceil((index + 1) / WORKSPACE_SESSION_BATCH));
  });
  const hiddenUnits = computed(() => Math.max(0, units().length - workspaceBatchCount(props.cwd) * WORKSPACE_SESSION_BATCH));
  const items = computed<FolderItem[]>(
    () => {
      if (props.collapsed()) return lastItems;
      const rows = units()
        .slice(0, workspaceBatchCount(props.cwd) * WORKSPACE_SESSION_BATCH)
        .flat();
      lastItems = rows;
      return rows;
    },
    { equals: sameItems },
  );

  const draftChildren = computed(() => (hasDraft() ? childTopologyOfOpen() : []), { equals: sameItems });
  return (
    <View ref={(ref) => registerDropList(`ws:${props.cwd}`, ref)}>
      <Reveal open={hasDraft()} instant={props.collapsed() || draftGraduated()}>
        <View>
          <DraftSessionRow cwd={props.cwd} group="workspaces" indent />
          <Each of={draftChildren()} key={(c) => `child:${c.id}`}>
            {(child) => <DaemonSessionRow session={child()} group="workspaces" />}
          </Each>
        </View>
      </Reveal>
      <Each of={items()} key={(item) => item.id}>
        {(item) =>
          item().child ? (
            <DaemonSessionRow session={item().child!} group="workspaces" />
          ) : (
            <SessionRow session={item().session!} cwd={props.cwd} group="workspaces" indent />
          )
        }
      </Each>
      <If when={hiddenUnits() > 0}>
        <BaseButton
          testID="sidebar-workspace-sessions-more"
          onPress={() => {
            animateSidebarList();
            revealWorkspaceBatch(props.cwd);
          }}
          accessibilityLabel={tr("Show more", "展开更多")}
          class={`${uiHeight(26)} w-full min-w-0 flex-row items-center rounded-md corner-squircle pl-8 pr-2.5 ${ROW_PRESS}`}
        >
          <Text class={`truncate ${uiType("xs")} text-subtle/80`}>{tr("Show more", "展开更多")}</Text>
        </BaseButton>
      </If>
    </View>
  );
}

function ProjectSection(props: { cwd: string; first: boolean; allProjects: readonly string[]; chat?: boolean }) {
  const collapsed = computed(() => isWorkspaceCollapsed(props.cwd));
  const mounted = signal(!untracked(collapsed));
  let unmountTimer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const closed = collapsed();
    clearTimeout(unmountTimer);
    unmountTimer = undefined;
    if (!closed) {
      if (!untracked(mounted)) mounted.set(true);
      return;
    }
    if (!untracked(mounted)) return;
    if (untracked(reduceMotion)) {
      mounted.set(false);
      return;
    }
    unmountTimer = setTimeout(() => {
      unmountTimer = undefined;
      if (untracked(collapsed)) mounted.set(false);
    }, 320);
  });
  cleanup(() => clearTimeout(unmountTimer));
  return (
    <Collapsible
      open={!collapsed()}
      reveal
      content={
        <If when={mounted()}>
          <ProjectSessions cwd={props.cwd} allProjects={props.allProjects} collapsed={collapsed} />
        </If>
      }
    >
      {props.chat ? <ChatWorkspaceRow first={props.first} /> : <ProjectRow cwd={props.cwd} first={props.first} allProjects={props.allProjects} />}
    </Collapsible>
  );
}

function toggleProject(cwd: string) {
  toggleWorkspaceCollapsed(cwd);
}

async function confirmDeleteNote(note: NoteSummary) {
  const name = docTabTitle(note.path);
  const { action } = await AlertDialog.show({
    title: tr("Delete this document?", "删除这篇文档？"),
    description: tf("“{name}” will be removed from this device. This cannot be undone.", "“{name}”将从此设备移除，该操作无法撤销。", {"name": name}),
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Delete", "删除"), role: "destructive", id: "delete" },
    ],
  });
  if (action === "delete") {
    animateSidebarList();
    await deleteNote(note.path);
  }
}

/**
 * A document in the sidebar's quiet 文档 group: a click opens it in the current
 * tab, ⌘-click or middle-click opens a new tab, and hovering shows where the file lives.
 */
function NoteRow(props: { note: NoteSummary }) {
  const selected = computed(() => activeDocId() === props.note.path);
  const title = computed(() => docTabTitle(props.note.path));
  const menu = (e: ContextMenuEvent) => {
    const targets = docChatTargets();
    const sessionItems: MenuItem[] = targets.sessions.map((s) => ({
      label: tf("Add to “{title}”", "添加到「{title}」", {"title": s.title}),
      onSelect: () => void addDocToTab(props.note.path, s.tab, { selection: false }),
    }));
    return Menu.popup(
      [
        { label: tr("Open", "打开"), onSelect: () => openDocTab(props.note.path) },
        { label: tr("Open in New Tab", "在新标签页中打开"), onSelect: () => openDocTab(props.note.path, { newTab: true }) },
        { label: tr("Split Right", "向右分屏"), onSelect: () => openSplit({ kind: "doc", path: props.note.path }, "right") },
        { label: tr("Split Left", "向左分屏"), onSelect: () => openSplit({ kind: "doc", path: props.note.path }, "left") },
        { type: "separator" },
        {
          label: targets.hasActiveDraft ? tr("Add to Current Draft", "添加到当前草稿") : tr("New Session with Document", "用新会话讨论"),
          onSelect: () =>
            targets.hasActiveDraft && targets.draftTab
              ? void addDocToTab(props.note.path, targets.draftTab, { selection: false })
              : void addDocToNewSession(props.note.path, { selection: false }),
        },
        ...sessionItems,
        { type: "separator" },
        { label: revealLabel(), onSelect: () => void revealDoc(props.note.path) },
        { label: tr("Save As…", "另存为…"), onSelect: () => void saveDocAs(props.note.path) },
        { label: tr("Copy Path", "复制路径"), onSelect: () => void Clipboard.writeText(props.note.path) },
        { type: "separator" },
        { label: tr("Delete…", "删除…"), onSelect: () => void confirmDeleteNote(props.note) },
      ],
      e.pagePosition,
    );
  };
  const openRow = (newTab: boolean) => {
    clearRowDragPress();
    closeMobileDrawer();
    openDocTab(props.note.path, { newTab });
  };
  return (
    <DropRow
      list="docs"
      id={props.note.path}
      split={() => ({
        target: { kind: "doc", path: props.note.path },
        title: docTabTitle(props.note.path),
      })}
      onContextMenu={menu}
    >
      <View
        role="button"
        accessibilityState={{ selected: selected() }}
        onPress={(e: PressEvent) => openRow(isModPress(e))}
        onPressDown={(e: PressEvent) => {
          if (!isModPress(e)) {
            armMouseDrag(
              {
                list: "docs",
                id: props.note.path,
                split: {
                  target: { kind: "doc", path: props.note.path },
                  title: docTabTitle(props.note.path),
                },
              },
              e.pagePosition.y,
              e.pagePosition.x,
            );
          }
        }}
        onPressUp={endMouseDrag}
        onMouseUp={(e: MouseEvent) => {
          if (e.button === "middle") openRow(true);
        }}
        class={calm(sessionRowClass(false, false, false))}
      >
        <View class={ICON_SLOT}>
          <Icon name="file" size={uiIconSize(14)} tone={selected() ? "foreground" : "muted-foreground"} />
        </View>
        <Text class={sessionTitleClass(selected())}>{title()}</Text>
      </View>
    </DropRow>
  );
}

/** The scrollable tree: 工作区's project folders, 最近's sessions, 文档's Markdown notes, and 已归档's tucked-away sessions. */
function SidebarTree() {
  resetSidebarWindowState();
  cleanup(() => resetSidebarWindowState());

  // Opening a session past a workspace's visible batches reveals through the batch holding it — and keeps it there.
  // Tracks topology-tier `folderUnits(...)` (never 150ms volatile daemon cells), so async workspace loads and newly
  // inserted sessions pushing the active session past batch 1 expand batches automatically at zero steady-state cost.
  effect(() => {
    const file = openFile();
    const daemonId = openDaemonId();
    if (!file && !daemonId) return;
    const targetDaemon = daemonId ? daemonTopologyOfId(daemonId) : daemonTopologyByFile(file);
    if (targetDaemon?.persona) return;
    const pending = pendingSession();
    const targetCwd =
      (targetDaemon ? projectCwdOf(targetDaemon.cwd, targetDaemon) : undefined) ??
      (pending?.cwd ? projectCwdOf(pending.cwd) : undefined) ??
      activeProjectPath();
    const revealIn = (cwd: string): boolean => {
      const index = findUnitIndex(folderUnits(cwd), file, daemonId);
      if (index >= 0) {
        ensureWorkspaceBatches(cwd, Math.ceil((index + 1) / WORKSPACE_SESSION_BATCH));
        return true;
      }
      return false;
    };
    if (targetCwd && revealIn(targetCwd)) return;
    if (isDraftSession()) return;
    for (const cwd of recentFolders()) {
      if (cwd !== targetCwd && revealIn(cwd)) return;
    }
  });

  // The rows under the pointer are about to move: any relist is a move under a
  // resting pointer. The shape is the flat row id list itself — compared as
  // items rather than concatenating every session path into a fresh string on
  // each daemon push.
  const rowShape = computed(() => sidebarFlatRows().map((row) => row.id), { equals: sameItems });
  let lastRows = untracked(rowShape);
  effect(() => {
    const shape = rowShape();
    if (shape === lastRows) return;
    lastRows = shape;
    pointerResting.set(true);
    if (rowDrag()) finishDrag(false);
  });
  effect(() => {
    const layout = sidebarFlatLayout();
    const list = sidebarListRows();
    sidebarMetrics.flatRows = layout.length;
    sidebarMetrics.listRows = list.length;
    sidebarMetrics.windowStart = sidebarWindowStart();
    sidebarMetrics.windowRows = sidebarWindowRows();
    sidebarMetrics.viewport = sidebarViewportHeight();
    sidebarMetrics.topSpacer = list[0]?.kind === "spacer" ? (list[0].spacerHeight ?? 0) : 0;
    sidebarMetrics.bottomSpacer = list[list.length - 1]?.kind === "spacer" ? (list[list.length - 1].spacerHeight ?? 0) : 0;
    if (!sidebarMetrics.firstRowsAt && layout.length > 0) {
      sidebarMetrics.firstRowsAt = performance.now();
      markBoot("sidebar:firstRows");
    }
  });

  // Content moves the window too, with no scroll of the reader's: a collapse
  // that leaves fewer rows than the window, or an expand that brings a parked
  // start back under a shorter list. Re-aimed at the last place they scrolled
  // to, clamped to what the list can still scroll (the list clamps itself, and
  // what it can no longer reach is no longer where they are) — the whole list
  // winning over the window keeps no start at all, so a re-expand shows its
  // real top rows instead of a `spacer:top` taller than the view.
  effect(() => {
    const layout = sidebarFlatLayout();
    sidebarWindowRows();
    // A drag owns the slice while it crosses windows; it re-aims on release.
    if (rowDrag()) return;
    const offset = Math.min(sidebarScrollOffset, sidebarFarthestOffset(layout));
    sidebarScrollOffset = offset;
    setSidebarWindow(sidebarWindowStartFor(layout, offset));
  });

  // Escape is the drag's while one is in flight: it hands the rows back
  // (newest binding wins, so it does not also stop a run).
  effect(() => {
    if (!rowDrag()) return;
    cleanup(keymap.bind("escape", () => finishDrag(false), { when: "always" }));
  });

  return (
    <View
      class="min-h-0 flex-1"
      onMouseMove={(e) => {
        // A drag keeps the rows quiet as they pass under the pointer.
        if (pointerResting() && !rowDrag()) pointerResting.set(false);
        sidebarDragMove(e);
      }}
      onMouseUp={endMouseDrag}
    >
      <If when={!foldersOnly()}>
        <PipRow />
      </If>
      <View class="relative min-h-0 flex-1">
        <List
          ref={(ref) => registerSidebarDragScroll(ref as unknown as ScrollRef)}
          class="min-h-0 flex-1"
          contentStyle={{ paddingHorizontal: 8, paddingBottom: footInset() || 8 }}
          accessibilityLabel={tr("Workspaces and sessions", "工作区与会话")}
          each={sidebarListRows()}
          estimatedItemSize={uiRowHeight(28)}
          keyExtractor={(row) => row.id}
          onLayout={(e) => {
            // The window is sized by what the list can show, not by a constant
            // (a tall window's list covers its own screen): one measurement a
            // layout, read by `sidebarWindowRows`.
            const height = Math.round(e.bounds.size.height);
            if (height !== untracked(sidebarViewportHeight)) sidebarViewportHeight.set(height);
          }}
          onScroll={(e) => {
            updateSidebarWindow(e.offset.y);
            // The list moved under the drag's logical row slots: the pointer's
            // place in the content changed with it, so the follow and target do too.
            sidebarDragScrolled(e.offset.y);
          }}
          onViewableItemsChange={(info) => {
            sidebarMetrics.viewableRows = info.viewableItems.length;
          }}
        >
          {(row) => <SidebarFlatRowView row={row()} />}
        </List>
        <Presence show={singleEmpty()} class="pointer-events-none absolute inset-0 items-center justify-center gap-3 px-6">
          <Pip size={40} mood="sleep" still />
          <Text class={`text-center ${uiType("sm")} text-subtle`}>
            {tr("No sessions here yet.", "此文件夹暂无会话。")}
          </Text>
        </Presence>
      </View>
    </View>
  );
}

/** The left column: 新会话, the open project workspaces, 最近, and the way to settings. */
export function Sidebar(props?: { inDrawer?: boolean; folders?: boolean; bottomInset?: number; onSelect?: () => void }) {
  const inDrawer = () => Boolean(props?.inDrawer);
  const folders = () => Boolean(props?.folders);
  effect(() => {
    if (!folders()) return;
    foldersOnly.set(true);
    cleanup(() => foldersOnly.set(false));
  });
  effect(() => {
    const inset = props?.bottomInset ?? 0;
    if (!inset) return;
    footInset.set(inset);
    cleanup(() => footInset.set(0));
  });
  const touch = () => inDrawer() || isTouchLayout();
  const settingsOpen = computed(() => currentView().name === "settings");
  const automationsOpen = computed(() => currentView().name === "automations");
  effect(() => {
    if (!sidebarShown()) cancelSidebarDrag();
  });
  cleanup(() => cancelSidebarDrag());
  effect(() => {
    const fn = props?.onSelect;
    onMobileSelect = fn;
    cleanup(() => {
      if (onMobileSelect === fn) onMobileSelect = undefined;
    });
  });
  let prevDraft = untracked(isDraftSession);
  let lastSavedOwner: GroupId = "workspaces";
  let lastDraftOwner: GroupId | undefined = prevDraft ? untracked(draftGroup) : undefined;
  effect(() => {
    const draft = isDraftSession();
    const cwd = activeProjectPath();
    const file = openFile();
    if (!draft) {
      if (prevDraft) {
        if (lastDraftOwner && file && !pendingSession()?.file && untracked(chosenGroups)[file] === undefined) {
          const inherited = lastDraftOwner;
          chosenGroups.update((all) => ({ ...all, [file]: inherited }));
        }
        lastDraftOwner = undefined;
        explicitDraftGroup = undefined;
      }
      if (file && cwd) {
        lastSavedOwner = ownsActiveSession("recents", file, cwd) ? "recents" : "workspaces";
      }
      prevDraft = false;
      return;
    }
    if (!prevDraft) {
      const next = explicitDraftGroup ?? lastSavedOwner;
      explicitDraftGroup = undefined;
      if (untracked(draftGroup) !== next) draftGroup.set(next);
    }
    const owner: GroupId = cwd && ownsDraftSession("recents", cwd) ? "recents" : "workspaces";
    lastDraftOwner = owner;
    if (file && untracked(chosenGroups)[file] !== owner) {
      chosenGroups.update((all) => ({ ...all, [file]: owner }));
    }
    prevDraft = true;
  });
  return (
    <View class={`size-full ${WALLPAPER_FROST || folders() ? "" : "bg-sidebar"}`}>
      {/* A title bar's height where window controls stand at the strip's left
         end — it carries the hide button; elsewhere a slim drag margin, and
         the hide button rides on 新会话's row instead. Both with and without a
         wallpaper the strip stays on the constant `stripLine(SHEET_INSET)` so
         the hide button aligns with the traffic lights and tab pills, and the
         rows below never jump when skins switch. */}
      <If when={!inDrawer()}>
        <View
          desktop={{ windowDrag: true }}
          class="shrink-0 flex-row items-center justify-end pr-2.5"
          style={{
            height: leftControls() ? effectiveTitleBarBottom() : 12,
            paddingLeft: (titleBarArea().left || 0) + 14,
            paddingTop: leftControls() ? SHEET_INSET : 0,
          }}
        >
          <If when={leftControls()}>
            <IconButton icon="sidebar" label={tr("Hide sidebar", "隐藏侧边栏")} shortcut="mod+b" onPress={() => setSidebarOpen(false)} />
          </If>
        </View>
      </If>
      <If when={!folders()}>
        <View class={`shrink-0 gap-0.5 ${inDrawer() ? "px-3 pb-2 pt-3" : `pb-2 pl-2 ${leftControls() ? "pr-2" : "pr-2.5"}`}`}>
          <View class="flex-row items-center gap-1">
            <View
              role="button"
              testID="sidebar-new-session"
              onPress={(e: PressEvent) => {
                hapticLight();
                startNewSession(isModPress(e));
              }}
              onMouseUp={(e: MouseEvent) => {
                if (e.button === "middle") startNewSession(true);
              }}
              accessibilityLabel={tr("New session", "新会话")}
              class={`${
                touch()
                  ? "h-11 gap-2.5 rounded-xl bg-sidebar-accent/70 px-3.5 active:scale-[0.98] motion-reduce:active:scale-100"
                  : `${uiHeight(32)} gap-1.5 rounded-md px-2.5`
              } min-w-0 flex-1 flex-row items-center corner-squircle ${ROW_PRESS}`}
            >
              <View class={ICON_SLOT}>
                <Icon name="pencil" size={touch() ? 17 : uiIconSize(14)} tone={touch() ? "foreground" : "muted-foreground"} />
              </View>
              <Text class={`${touch() ? "text-md font-medium" : uiType("base")} text-sidebar-foreground`}>{tr("New session", "新会话")}</Text>
            </View>
            <If when={!inDrawer() && !leftControls()}>
              <IconButton icon="sidebar" label={tr("Hide sidebar", "隐藏侧边栏")} shortcut="mod+b" onPress={() => setSidebarOpen(false)} />
            </If>
          </View>
          <BaseButton
            testID="sidebar-automations"
            selected={automationsOpen()}
            accessibilityLabel={tr("Automations", "自动化")}
            onPress={() => {
              hapticLight();
              closeMobileDrawer();
              if (automationsOpen()) leaveStage();
              else openAutomations({ scope: "all" });
            }}
            class={`${
              touch()
                ? "h-10 gap-2.5 rounded-xl px-3.5"
                : `${uiHeight(30)} gap-1.5 rounded-md px-2.5`
            } w-full flex-row items-center corner-squircle ${ROW_PRESS} ${automationsOpen() ? "bg-sidebar-accent" : ""}`}
          >
            <View class={ICON_SLOT}>
              <Icon name="bolt" size={touch() ? 17 : uiIconSize(14)} tone={automationsOpen() ? "foreground" : "muted-foreground"} />
            </View>
            <Text class={`min-w-0 flex-1 truncate ${touch() ? "text-md" : uiType("base")} ${automationsOpen() ? "text-foreground" : "text-sidebar-foreground"}`}>
              {tr("Automations", "自动化")}
            </Text>
            <If when={activeAutomationCount() > 0}>
              <Text testID="sidebar-automations-badge" class={`shrink-0 pr-0.5 ${uiType("xs")} tabular-nums text-subtle`}>
                {activeAutomationCount()}
              </Text>
            </If>
          </BaseButton>
        </View>
      </If>
      <SidebarTree />
      <If when={!folders()}>
        <View class={`border-t border-sidebar-border ${touch() ? "p-2" : "px-2 py-1.5"}`}>
          <If
            when={touch()}
            else={
              <View class="flex-row items-center justify-between pl-1.5 pr-0.5">
                <IconButton
                  icon="gear"
                  selected={settingsOpen()}
                  onPress={() => (settingsOpen() ? leaveSettings() : showSettings())}
                  label={tr("Settings", "设置")}
                  shortcut="mod+,"
                  tone={settingsOpen() ? "foreground" : "muted-foreground"}
                  tipPlacement="top"
                  class="hover:bg-sidebar-accent active:bg-sidebar-accent selected:bg-sidebar-accent"
                />
                <IconButton
                  icon="search"
                  onPress={() => setPaletteOpen(!isPaletteOpen())}
                  label={tr("Command palette", "命令面板")}
                  shortcut="mod+k"
                  tipPlacement="top"
                  class="hover:bg-sidebar-accent active:bg-sidebar-accent"
                />
              </View>
            }
          >
            <BaseButton
              selected={settingsOpen()}
              accessibilityLabel={tr("Settings", "设置")}
              onPress={() => {
                hapticLight();
                settingsOpen() ? leaveSettings() : showSettings();
              }}
              class={`h-12 w-full flex-row items-center gap-3 rounded-xl corner-squircle px-3 ${ROW_PRESS}`}
            >
              <Icon name="gear" size={19} tone={settingsOpen() ? "foreground" : "muted-foreground"} />
              <Text class="min-w-0 flex-1 text-md font-medium text-sidebar-foreground">{tr("Settings", "设置")}</Text>
              <Icon name="chevronRight" size={14} tone="subtle" />
            </BaseButton>
          </If>
        </View>
      </If>
    </View>
  );
}
