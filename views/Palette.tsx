import { cleanup, computed, effect, keymap, platform, signal, Text, View } from "nsh";
import { Command, type CommandItem } from "nsh/base";
import { runtimeModeRank } from "../agents/catalog";
import type { RuntimeMode } from "../agents/types";
import type { CoatId } from "../mascot/geometry";
import type { DaemonSession } from "../pi/daemon";
import { basename, tildePath } from "../lib/format";
import { DYNAMIC_WALLPAPER_ENABLED, isPausableWallpaper, WALLPAPER_PRESET_META, WALLPAPER_PRESETS } from "../lib/wallpaper";
import { wallpaperPresetLabel } from "./WallpaperPresetThumb";
import {
  activeAgent,
  activeAgentId,
  activePersonaId,
  activePersonaSession,
  activeProjectPath,
  archiveCurrentSession,
  archivedSessionItems,
  availableAgents,
  availableModels,
  canArchiveCurrentSession,
  changeRuntimeMode,
  chooseModel,
  chooseThinkingLevel,
  chooseWorkspace,
  compactNow,
  copyLastReply,
  createAndOpenWorktree,
  currentDaemonId,
  currentView,
  currentRuntimeCeiling,
  daemonSessionOfId,
  daemonRunningOf,
  daemonSessions,
  daemonStatusOf,
  daemonTopologyByFile,
  daemonUnreadCountOf,
  daemonUnreadOf,
  daemonSessionTitle,
  duplicateSession,
  ensurePersonalAgent,
  exportHtml,
  focusComposer,
  gitWorkspaceInfo,
  isCurrentSessionArchived,
  isPaletteOpen,
  isPersonaSession,
  isRunning,
  isSessionRunning,
  isSessionUnread,
  groupIdFromBoardId,
  openLocalFile,
  openAgentSpace,
  openWorkspace,
  pendingDialog,
  personalAgentIds,
  personalAgents,
  personaCoatOf,
  projectCwdOf,
  randomWallpaper,
  restartPi,
  runtimeMode,
  savedSessions,
  sessionDisplayTitle,
  sessionParentOf,
  sessionState,
  setDraft,
  setCompareOpen,
  setPaletteOpen,
  setWallpaperPreset,
  showSettings,
  startRenaming,
  switchAgentHarness,
  thinkingLevels,
  toggleWallpaperPaused,
  unarchiveCurrentSession,
  wallpaper,
  wallpaperEffect,
  wallpaperPaused,
  workspacePath,
  workspaceSessions,
} from "../store/app";
import { backend } from "../store/backend";
import { openOnboarding } from "../store/onboarding";
import { docAt, docTabTitle, flushDoc, notes, revealDoc, revealDocsFolder } from "../store/docs";
import { appearance, codeSize, PALETTE_VISIT_LIMIT, readingSize, recentWorkspaces, resetFontSizes, setAppearance, setFontSize, uiSize } from "../store/prefs";
import { openAutomations } from "../store/triggers";
import {
  addDocToTab,
  attachDocToCurrentComposer,
  docChatTargets,
  newDocTab,
  openDaemonSessionTab,
  openDocTab,
  openNewSessionTab,
  openSessionTab,
  pickDocTab,
  saveDocAs,
} from "../store/tabs";
import { focusPane, focusPaneSurface, isSplitOpen, openSplit, revealGroupChat, splitSide, toggleSplitView, type FocusedPane } from "../store/split";
import { groups } from "../store/groups";
import { AGENT_LOGO_IDS, AgentLogo } from "../ui/AgentLogo";
import { Icon, type IconName } from "../ui/Icon";
import { FLOATING_LAYER_TIMING, FloatingLayer } from "../ui/Reveal";
import { runtimeModeIcon, runtimeModeText, thinkingText, tr, tf } from "../lib/i18n";
import { GLASS_SURFACE_WASH, PRESS, surfaceForOs } from "../ui/styles";
import { uiHeight, uiIconSize, uiType } from "../ui/typography";
import { openCreate } from "./create-sheet";
import { GroupAvatar, type GroupMemberRef } from "./GroupAvatar";
import { groupDrawerOpen, toggleGroupDrawerHere } from "./GroupChat";
import { PersonaAvatar } from "./PersonaAvatar";

interface Action extends CommandItem {
  icon: IconName;
  run: () => void;
  /** Opens the surface this item names in the split pane (sessions, documents, Super Agents and groups). */
  split?: () => void;
  /** Context-pinned rows keep their explicit order; ordinary rows participate in the light MRU boost. */
  pinned?: boolean;
  personaMark?: {
    avatar?: string;
    coat: CoatId;
    working: boolean;
    unread: boolean;
  };
  groupMark?: {
    members: GroupMemberRef[];
    unread: boolean;
  };
  sessionMark?: {
    agentId?: string;
    status?: "blocked" | "working" | "unread";
  };
  meta?: string;
  statusPriority?: number;
}

const KNOWN_AGENT_LOGO_IDS = new Set<string>(AGENT_LOGO_IDS);
type SessionStatus = "blocked" | "working" | "unread";

function sessionStatusPriority(status: SessionStatus | undefined): number {
  if (status === "blocked") return 3;
  if (status === "working") return 2;
  if (status === "unread") return 1;
  return 0;
}

function sortCodingSessions(items: readonly Action[], ranks: Record<string, number>, limit?: number): Action[] {
  const sorted = items
    .map((item, index) => ({ item, index, rank: ranks[item.id] ?? 0 }))
    .sort((a, b) => (b.item.statusPriority ?? 0) - (a.item.statusPriority ?? 0) || b.rank - a.rank || a.index - b.index)
    .map(({ item }) => item);
  return limit === undefined ? sorted : sorted.slice(0, limit);
}

const PERMISSION_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];

/** In-memory MRU ranks: deterministic monotonically increasing sequence, intentionally not synchronized state. */
const paletteMru = signal<Record<string, number>>({});
let paletteMruSeq = 0;

function notePaletteAction(id: string) {
  paletteMruSeq += 1;
  paletteMru.update((all) => ({ ...all, [id]: paletteMruSeq }));
}

/** Stable recency boost inside each contiguous section; pinned context rows never move. */
function applyPaletteMru(items: readonly Action[]): Action[] {
  const ranks = paletteMru();
  const out: Action[] = [];
  let at = 0;
  while (at < items.length) {
    let end = at + 1;
    while (end < items.length && items[end].group === items[at].group) end++;
    const slice = items.slice(at, end);
    if (slice.some((item) => item.pinned)) out.push(...slice);
    else {
      out.push(
        ...slice
          .map((item, index) => ({ item, index, rank: ranks[item.id] ?? 0 }))
          .sort((a, b) => (b.item.statusPriority ?? 0) - (a.item.statusPriority ?? 0) || b.rank - a.rank || a.index - b.index)
          .map(({ item }) => item),
      );
    }
    at = end;
  }
  return out;
}

function cyclePermissionMode() {
  const allowed = PERMISSION_MODES.filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(currentRuntimeCeiling()));
  if (!allowed.length) return;
  const at = allowed.indexOf(runtimeMode());
  void changeRuntimeMode(allowed[(Math.max(0, at) + 1) % allowed.length]);
}

function adjustFontSizes(delta: number) {
  setFontSize("ui", uiSize() + delta);
  setFontSize("reading", readingSize() + delta);
  setFontSize("code", codeSize() + delta);
}

function openSuperAgent(personaId: string) {
  void ensurePersonalAgent(personaId).then((id) => {
    if (id) openDaemonSessionTab(id);
  });
}

function openSuperAgentSplit(personaId: string, persona: DaemonSession | undefined, title: string) {
  openSplit(
    {
      kind: "chat",
      ref: persona?.file ?? (persona?.id ? `daemon:${persona.id}` : `persona:${personaId}`),
      ...(persona?.file ? { file: persona.file } : {}),
      ...(persona?.id ? { daemonId: persona.id } : {}),
      personaId,
      ...(persona?.cwd ? { cwd: persona.cwd } : {}),
      ...(persona?.agentId ? { agentId: persona.agentId } : {}),
      title,
    },
    "right",
  );
}

/** Sends the whole document into the live chat underneath it when one exists, otherwise drafts it to Pip. */
async function sendDocToPipOrCurrentSession(path: string) {
  const current = docChatTargets().sessions.find((target) => target.current);
  if (current) {
    await addDocToTab(path, current.tab, { selection: false });
    return;
  }
  const id = await ensurePersonalAgent("default");
  if (!id) return;
  openDaemonSessionTab(id);
  if (await attachDocToCurrentComposer(path)) focusComposer();
}

function openAutomationsHere() {
  openAutomations({ personaId: activePersonaId() ?? "default", scope: "all" });
}

function askPip(text: string) {
  void ensurePersonalAgent("default").then((id) => {
    if (!id) return;
    openDaemonSessionTab(id);
    setDraft(text);
    focusComposer();
  });
}

const query = signal("");

export function searchPalette(text: string) {
  query.set(text);
  setPaletteOpen(true);
}

/** The command palette: every action, session, model and thinking level, one search away. */
export function Palette(props: { visit: () => number }) {
  const stepMs = FLOATING_LAYER_TIMING.openMs / (PALETTE_VISIT_LIMIT - 1);
  const openMs = () => {
    const visit = props.visit();
    return visit ? Math.round((PALETTE_VISIT_LIMIT - visit) * stepMs) : 0;
  };
  const highlighted = signal<string | null>(null);
  const actions = computed<Action[]>((): Action[] => {
    const model = sessionState()?.model;
    const current = model ? `${model.provider}/${model.id}` : "";
    const sessionGroup = tr("Session", "会话");
    const agentsGroup = tr("Agents & Orchestration", "多智能体与编排");
    const workspaceGroup = tr("Workspace", "工作区");
    const appearanceGroup = tr("Appearance", "外观");
    const permissionModes: RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];
    const text = query().trim();
    const mruRanks = paletteMru();
    const sessionActions: Action[] = [];
    const seenWorkspaces = new Set<string>();
    const recentWs = recentWorkspaces();
    const multiWorkspace = recentWs.length > 1;
    const activeProj = activeProjectPath();
    const saved = savedSessions();
    const byWs = workspaceSessions();
    const activeFile = sessionState()?.sessionFile;
    const hasPendingDialog = Boolean(pendingDialog());
    const sessionsGroup = tr("Sessions", "历史会话");
    for (const cwd of recentWs) {
      if (!cwd || seenWorkspaces.has(cwd)) continue;
      seenWorkspaces.add(cwd);
      const list = cwd === activeProj ? saved : (byWs[cwd] ?? []);
      const folder = basename(cwd);
      for (const session of list) {
        const rawTitle = sessionDisplayTitle(session, tr("New session", "新会话"));
        const parent = sessionParentOf(session.path);
        const title = parent ? `${parent.title} › ${rawTitle}` : rawTitle;
        const isActive = cwd === activeProj && session.path === activeFile;
        const daemon = daemonTopologyByFile(session.path);
        const blocked = daemonStatusOf(daemon?.id) === "blocked" || (isActive && hasPendingDialog);
        const working = !blocked && isSessionRunning(session.path);
        const unread = !blocked && !working && !isActive && isSessionUnread(session.path);
        const status: SessionStatus | undefined = blocked ? "blocked" : working ? "working" : unread ? "unread" : undefined;
        sessionActions.push({
          id: `session:${cwd}:${session.path}`,
          label: title,
          meta: multiWorkspace && folder ? folder : undefined,
          group: sessionsGroup,
          keywords: [folder, title, rawTitle, "session"],
          icon: "message",
          checked: isActive,
          sessionMark: { agentId: session.agentId ?? daemon?.agentId, status },
          statusPriority: sessionStatusPriority(status),
          run: () => void openSessionTab(session.path, cwd),
          split: () => openSplit({ kind: "chat", ref: session.path, file: session.path, cwd, agentId: session.agentId, title }, "right"),
        });
      }
    }
    const visibleSessionActions = sortCodingSessions(sessionActions, mruRanks, text ? undefined : 20);
    const daemonSessionActions: Action[] = daemonSessions()
      .filter((ds) => !ds.file && (ds.parentId || ds.initiator === "external"))
      .map((ds): Action => {
        const cwd = projectCwdOf(ds.cwd, ds);
        const folder = basename(cwd);
        const parent = ds.parentId ? daemonSessionOfId(ds.parentId) : undefined;
        const ownTitle = daemonSessionTitle(ds);
        const title = parent ? `${daemonSessionTitle(parent)} › ${ownTitle}` : ownTitle;
        const isActive = ds.id === currentDaemonId();
        const liveStatus = daemonStatusOf(ds.id) ?? ds.status;
        const blocked = liveStatus === "blocked" || (isActive && hasPendingDialog);
        const working = !blocked && (daemonRunningOf(ds.id) || (isActive && isRunning()));
        const unread = !blocked && !working && !isActive && (daemonUnreadOf(ds.id) || ds.unread === true);
        const status: SessionStatus | undefined = blocked ? "blocked" : working ? "working" : unread ? "unread" : undefined;
        return {
          id: `daemon-session:${ds.id}`,
          label: title,
          meta: multiWorkspace && folder ? folder : undefined,
          group: sessionsGroup,
          keywords: [folder, title, ownTitle, "session"],
          icon: "message",
          checked: isActive,
          sessionMark: { agentId: ds.agentId, status },
          statusPriority: sessionStatusPriority(status),
          run: () => openDaemonSessionTab(ds.id),
          split: () =>
            openSplit(
              {
                kind: "chat",
                ref: ds.file ?? `daemon:${ds.id}`,
                ...(ds.file ? { file: ds.file } : {}),
                daemonId: ds.id,
                ...(ds.persona ? { personaId: ds.personaId ?? "default" } : {}),
                cwd,
                agentId: ds.agentId,
                title,
              },
              "right",
            ),
        };
      });
    const visibleDaemonSessionActions = sortCodingSessions(daemonSessionActions, mruRanks, text ? undefined : 30);
    const contextGroup = tr("Current context", "当前上下文");
    const contextActions: Action[] = [];
    const pin = (action: Action) => {
      contextActions.push({ ...action, pinned: true });
    };
    const view = currentView();
    if (view.name === "doc") {
      const path = view.docId;
      const hasCurrentChat = docChatTargets().sessions.some((target) => target.current);
      pin({
        id: "save-doc",
        label: tr("Save Document", "保存文档"),
        group: contextGroup,
        keywords: ["save", "document", "保存", "文档"],
        icon: "check",
        run: () => void flushDoc(path),
      });
      pin({
        id: "save-doc-as",
        label: tr("Save Document As…", "文档另存为…"),
        group: contextGroup,
        keywords: ["save as", "export", "markdown", "另存为", "保存文档"],
        icon: "download",
        run: () => void saveDocAs(path),
      });
      pin({
        id: "send-doc-current",
        label: hasCurrentChat ? tr("Send to Current Session", "发送到当前会话") : tr("Send to Pip", "发送给 Pip"),
        group: contextGroup,
        keywords: ["send", "document", "pip", "session", "attach", "发送", "文档", "会话"],
        icon: "enter",
        run: () => void sendDocToPipOrCurrentSession(path),
      });
      pin({
        id: "reveal-doc",
        label: platform.os === "macos" ? tr("Reveal in Finder", "在访达中显示") : tr("Reveal in File Manager", "在文件管理器中显示"),
        group: contextGroup,
        keywords: ["reveal", "finder", "file", "document", "显示", "访达", "文档"],
        icon: "folderOpen",
        run: () => void revealDoc(path),
      });
      pin({
        id: "open-doc-split",
        label: tr("Open in Split", "在分屏中打开"),
        group: contextGroup,
        keywords: ["open", "split", "document", "分屏", "打开"],
        shortcut: "mod+enter",
        icon: "splitRight",
        run: () => openSplit({ kind: "doc", path }, "right"),
      });
    } else if (view.name === "chat" && isPersonaSession()) {
      const personaId = activePersonaId() ?? "default";
      pin({
        id: "persona-memory",
        label: tr("Memory", "记忆"),
        group: contextGroup,
        keywords: ["memory", "memories", "remember", "pin", "settings", "记忆", "置顶", "设置"],
        icon: "sparkle",
        run: () => showSettings("memory"),
      });
      pin({
        id: "persona-automations",
        label: tr("Automations", "自动化"),
        group: contextGroup,
        keywords: ["automation", "automations", "trigger", "persona", "watch", "自动化", "值守"],
        icon: "bolt",
        run: () => openAutomations({ scope: "all" }),
      });
      pin({
        id: "persona-open-persona-md",
        label: tr("Persona & rules", "人设与规则"),
        group: contextGroup,
        keywords: ["persona", "identity", "super agent", "md", "PERSONA.md", "rules", "人设", "规则"],
        icon: "file",
        run: () => openAgentSpace(personaId, "persona"),
      });
      pin({
        id: "persona-switch-agent-model",
        label: tr("Settings / Switch Agent & Model", "配置 / 切换智能体与模型"),
        group: contextGroup,
        keywords: ["settings", "switch", "agent", "model", "persona", "engine", "配置", "切换", "智能体", "模型"],
        icon: "chip",
        run: () => openAgentSpace(personaId),
      });
    } else if (view.name === "group") {
      const groupId = view.groupId;
      const group = groups().find((candidate) => candidate.id === groupId);
      if (group) {
        pin({
          id: "group-drawer",
          label: tr("Group Info", "群聊信息"),
          group: contextGroup,
          keywords: ["group", "info", "panel", "drawer", "members", "群聊", "信息", "成员"],
          shortcut: "mod+shift+i",
          icon: "info",
          checked: groupDrawerOpen(),
          run: toggleGroupDrawerHere,
        });
        pin({
          id: "group-open-split",
          label: tr("Open in Split", "在分屏中打开"),
          group: contextGroup,
          keywords: ["open", "split", "group", "打开", "分屏", "群聊"],
          shortcut: "mod+enter",
          icon: "splitRight",
          run: () => openSplit({ kind: "group", groupId, title: group.name }, "right"),
        });
      }
    } else if (view.name === "chat" && !isPersonaSession() && gitWorkspaceInfo().isGitRepo) {
      pin({
        id: "worktree-new",
        label: tr("New Isolated Git Worktree", "新建独立 Git 工作树"),
        group: contextGroup,
        keywords: ["worktree", "git", "branch", "isolate", "工作树", "分支"],
        icon: "fork",
        run: () => void createAndOpenWorktree("session"),
      });
      pin({
        id: "compact",
        label: tr("Compact Context", "压缩上下文"),
        group: contextGroup,
        keywords: ["compact context", "压缩", "上下文"],
        icon: "compact",
        run: () => void compactNow(),
      });
      pin({
        id: "orchestrate",
        label: tr("Compare Agents", "智能体并行对比"),
        group: contextGroup,
        keywords: ["orchestrate", "parallel", "compare", "subagent", "swarm", "编排", "并行", "对比"],
        shortcut: "mod+shift+o",
        icon: "fork",
        run: () => setCompareOpen(true),
      });
      pin({
        id: "permission-cycle",
        label: tr("Switch Permission Mode", "切换权限模式"),
        group: contextGroup,
        keywords: ["permission", "approval", "sandbox", "mode", "switch", "权限", "切换"],
        icon: runtimeModeIcon(runtimeMode()),
        run: cyclePermissionMode,
      });
    }
    const contextIds = new Set(contextActions.map((action) => action.id));

    const groupByIdMap = new Map(groups().map((g) => [g.id, g] as const));
    const personaByIdMap = new Map(personalAgents().map((held) => [held.personaId ?? "default", held] as const));
    const superAgentActions: Action[] = personalAgentIds().flatMap((boardId): Action[] => {
      const gid = groupIdFromBoardId(boardId);
      if (gid) {
        const group = groupByIdMap.get(gid);
        if (!group) return [];
        const members: GroupMemberRef[] = group.memberPersonaIds.map((pid) => {
          const held = personaByIdMap.get(pid);
          return { personaId: pid, avatar: held?.avatar, coat: held?.coat };
        });
        return [
          {
            id: `group:${group.id}`,
            label: group.name,
            group: tr("Super Agents", "Super Agent"),
            keywords: [group.id, group.name, "group", "super agent", "群聊", "群组"],
            icon: "agents",
            checked: view.name === "group" && view.groupId === group.id,
            groupMark: { members, unread: group.unreadCount > 0 },
            run: () => revealGroupChat(group.id),
            split: () => openSplit({ kind: "group", groupId: group.id, title: group.name }, "right"),
          },
        ];
      }
      const persona = personaByIdMap.get(boardId);
      const title = persona ? daemonSessionTitle(persona) : "Pip";
      const working = daemonRunningOf(persona?.id);
      const unread = daemonUnreadCountOf(persona?.id) > 0;
      return [
        {
          id: `super-agent:${boardId}`,
          label: title,
          group: tr("Super Agents", "Super Agent"),
          keywords: [boardId, title, persona?.description ?? "", "super agent", "persona", "智能体"],
          icon: "agents",
          checked: boardId === activePersonaId(),
          personaMark: { avatar: persona?.avatar, coat: personaCoatOf(persona), working, unread },
          run: () => openSuperAgent(boardId),
          split: () => openSuperAgentSplit(boardId, persona, title),
        },
      ];
    });

    const lowerActions: Action[] = [
      { id: "new-tab", label: tr("New Tab", "新建标签页"), group: sessionGroup, keywords: ["new tab", "标签页"], shortcut: "mod+t", icon: "plus", run: () => void openNewSessionTab({ newTab: true }) },
      { id: "new", label: tr("New Session", "新建会话"), group: sessionGroup, keywords: ["new session"], shortcut: "mod+n", icon: "pencil", run: () => void openNewSessionTab({ newTab: false }) },
      { id: "new-doc", label: tr("New Document", "新建文档"), group: sessionGroup, keywords: ["new document", "note", "write", "文档", "笔记"], shortcut: "mod+shift+n", icon: "filePlus", run: () => void newDocTab() },
      {
        id: "welcome-guide",
        label: tr("Replay welcome guide", "重新查看首次引导"),
        group: sessionGroup,
        keywords: ["welcome", "onboarding", "guide", "setup", "首次引导", "欢迎"],
        icon: "sparkle",
        run: () => {
          setPaletteOpen(false);
          openOnboarding();
        },
      },
      { id: "rename", label: tr("Rename Session…", "重命名会话…"), group: sessionGroup, keywords: ["rename session"], icon: "pencil", run: startRenaming },
      { id: "duplicate", label: tr("Duplicate Session", "复制会话"), group: sessionGroup, keywords: ["duplicate session"], icon: "copy", run: () => void duplicateSession() },
      ...(canArchiveCurrentSession()
        ? [
            isCurrentSessionArchived()
              ? {
                  id: "unarchive",
                  label: tr("Unarchive Session", "取消归档会话"),
                  group: sessionGroup,
                  keywords: ["unarchive", "restore", "archive", "取消归档", "恢复会话", "归档"],
                  icon: "unarchive" as const,
                  run: unarchiveCurrentSession,
                }
              : {
                  id: "archive",
                  label: tr("Archive Session", "归档会话"),
                  group: sessionGroup,
                  keywords: ["archive", "hide", "归档", "归档会话"],
                  icon: "archive" as const,
                  run: () => void archiveCurrentSession(),
                },
          ]
        : []),
      { id: "compact", label: tr("Compact Context", "压缩上下文"), group: sessionGroup, keywords: ["compact context"], icon: "compact", run: () => void compactNow() },
      { id: "copy", label: tr("Copy Last Reply", "复制最后一条回复"), group: sessionGroup, keywords: ["copy last reply"], icon: "copy", run: () => void copyLastReply() },
      { id: "export", label: tr("Export as HTML", "导出为 HTML"), group: sessionGroup, keywords: ["export html"], icon: "download", run: () => void exportHtml() },
      {
        id: "new-super-agent",
        label: tr("New Super Agent", "新建 Super Agent"),
        group: agentsGroup,
        keywords: ["new", "create", "super agent", "persona", "新建", "智能体"],
        icon: "plus",
        run: () => {
          setPaletteOpen(false);
          openCreate({ view: "agent" });
        },
      },
      {
        id: "new-group-chat",
        label: tr("New Group Chat", "新建群聊"),
        group: agentsGroup,
        keywords: ["new", "create", "group", "chat", "群聊", "群组", "新建"],
        icon: "agents",
        run: () => {
          setPaletteOpen(false);
          openCreate({ view: "group" });
        },
      },
      {
        id: "open-automations",
        label: tr("Open Automations", "打开自动化"),
        group: agentsGroup,
        keywords: ["automation", "automations", "triggers", "自动化"],
        icon: "bolt",
        run: openAutomationsHere,
      },
      { id: "orchestrate", label: tr("Compare Agents…", "智能体并行对比…"), group: agentsGroup, keywords: ["orchestrate", "parallel", "compare", "subagent", "swarm", "编排", "并行", "对比", "子智能体"], shortcut: "mod+shift+o", icon: "fork", run: () => setCompareOpen(true) },
      ...availableAgents()
        .filter((a) => a.available)
        .map(
          (a): Action => ({
            id: `agent:${a.id}`,
            label: tf("Agent: {name}", "智能体：{name}", {"name": a.name}),
            group: agentsGroup,
            keywords: [a.id, a.name, "agent", "harness", "switch", "切换智能体"],
            icon: "agents",
            checked: a.id === activeAgentId(),
            run: () => void switchAgentHarness(a.id),
          }),
        ),
      ...permissionModes
        .filter((m) => runtimeModeRank(m) <= runtimeModeRank(currentRuntimeCeiling()))
        .map(
          (m): Action => ({
            id: `permission:${m}`,
            label: tf("Permissions: {label}", "权限：{label}", {"label": runtimeModeText(m).label}),
            group: agentsGroup,
            keywords: ["permission", "approval", "sandbox", "mode", m, "权限"],
            icon: runtimeModeIcon(m),
            checked: runtimeMode() === m,
            run: () => void changeRuntimeMode(m),
          }),
        ),
      { id: "folder", label: tr("Add Project Folder…", "添加项目文件夹…"), group: workspaceGroup, keywords: ["open folder", "add project", "workspace", "项目", "工作区"], shortcut: "mod+o", icon: "folderPlus", run: () => void chooseWorkspace() },
      {
        id: "toggle-split",
        label: tr("Toggle Split View", "切换分屏"),
        group: workspaceGroup,
        keywords: ["split", "pane", "toggle", "分屏"],
        shortcut: "mod+\\",
        icon: "split",
        run: () => toggleSplitView("right"),
      },
      ...(isSplitOpen()
        ? [
            {
              id: "focus-left-pane",
              label: tr("Focus Left Pane", "聚焦左侧分屏"),
              group: workspaceGroup,
              keywords: ["split", "pane", "focus", "left", "分屏", "聚焦", "左"],
              shortcut: "mod+alt+left",
              icon: "arrowLeft" as const,
              run: () => {
                const target: FocusedPane = splitSide() === "left" ? "split" : "primary";
                focusPane(target);
                focusPaneSurface(target);
              },
            },
            {
              id: "focus-right-pane",
              label: tr("Focus Right Pane", "聚焦右侧分屏"),
              group: workspaceGroup,
              keywords: ["split", "pane", "focus", "right", "分屏", "聚焦", "右"],
              shortcut: "mod+alt+right",
              icon: "arrowRight" as const,
              run: () => {
                const target: FocusedPane = splitSide() === "right" ? "split" : "primary";
                focusPane(target);
                focusPaneSurface(target);
              },
            },
          ]
        : []),
      ...(gitWorkspaceInfo().isGitRepo
        ? [
            {
              id: "worktree-new",
              label: tr("New Isolated Git Worktree Session", "新建独立 Git 工作树会话"),
              group: workspaceGroup,
              keywords: ["worktree", "git", "branch", "isolate", "工作树", "分支"],
              icon: "fork" as const,
              run: () => void createAndOpenWorktree("session"),
            },
          ]
        : []),
      { id: "wallpaper-random", label: tr("Random Wallpaper", "随机切换壁纸"), group: workspaceGroup, keywords: ["wallpaper", "random", "shuffle", "壁纸", "随机"], shortcut: "mod+u", icon: "shuffle", run: () => void randomWallpaper() },
      ...(DYNAMIC_WALLPAPER_ENABLED && isPausableWallpaper(wallpaper(), wallpaperEffect())
        ? [
            {
              id: "wallpaper-toggle-pause",
              label: wallpaperPaused()
                ? tr("Resume Dynamic Wallpaper", "继续播放动态壁纸")
                : tr("Pause Dynamic Wallpaper", "暂停动态壁纸"),
              group: workspaceGroup,
              keywords: ["wallpaper", "pause", "resume", "video", "dynamic", "壁纸", "暂停", "动态壁纸"],
              icon: "image" as const,
              run: toggleWallpaperPaused,
            },
          ]
        : []),
      { id: "restart", label: tf("Restart {name}", "重启 {name}", {"name": activeAgent().name}), group: workspaceGroup, keywords: ["restart", "pi", "agent"], icon: "refresh", run: () => void restartPi() },
      {
        id: "persona-import",
        label:
          platform.os === "macos"
            ? tr("Import Super Agents from this Mac", "从本机导入 Super Agent")
            : tr("Import Super Agents from this computer", "从本机导入 Super Agent"),
        group: agentsGroup,
        keywords: ["import", "bot", "openclaw", "hermes", "claude code", "opencode", "cursor", "codex", "persona", "导入", "智能体", "迁移"],
        icon: "sparkle",
        run: () => {
          setPaletteOpen(false);
          openCreate({ view: "import" });
        },
      },
      ...(isPersonaSession() && currentView().name === "chat"
        ? [
            {
              id: "persona-space",
              label: tr("Super Agent Details", "Super Agent 详情"),
              group: agentsGroup,
              keywords: ["super agent", "details", "profile", "persona", "settings", "详情", "配置", "智能体"],
              shortcut: "mod+shift+i",
              icon: "info" as const,
              checked: currentView().name === "agent-space",
              run: () => openAgentSpace(activePersonaId() ?? "default"),
            },
          ]
        : []),
      ...(DYNAMIC_WALLPAPER_ENABLED
        ? WALLPAPER_PRESETS.map(
            (preset): Action => ({
              id: `wallpaper-preset:${preset}`,
              label: tf("Live Wallpaper: {name}", "动态壁纸：{name}", { name: wallpaperPresetLabel(preset) }),
              group: workspaceGroup,
              keywords: [
                "wallpaper",
                "live",
                "dynamic",
                "shader",
                preset,
                WALLPAPER_PRESET_META[preset].name,
                WALLPAPER_PRESET_META[preset].en,
                WALLPAPER_PRESET_META[preset].zh,
                "动态壁纸",
              ],
              icon: "image",
              checked: wallpaper()?.kind === "shader" && wallpaper()?.preset === preset,
              run: () => void setWallpaperPreset(preset),
            }),
          )
        : []),
      ...[...new Set(recentWorkspaces().filter(Boolean))].map((cwd): Action => {
        const name = basename(cwd) || cwd;
        const short = tildePath(cwd, backend().home());
        return {
          id: `workspace:${cwd}`,
          label: `${name} (${short})`,
          group: workspaceGroup,
          keywords: [name, short, "project", "workspace", "项目"],
          icon: "folder",
          checked: cwd === workspacePath(),
          run: () => void openWorkspace(cwd),
        };
      }),
      { id: "theme-light", label: tr("Theme: Light", "主题：浅色"), group: appearanceGroup, keywords: ["theme", "light", "appearance", "主题", "浅色"], icon: "sliders", checked: appearance() === "light", run: () => setAppearance("light") },
      { id: "theme-dark", label: tr("Theme: Dark", "主题：深色"), group: appearanceGroup, keywords: ["theme", "dark", "appearance", "主题", "深色"], icon: "sliders", checked: appearance() === "dark", run: () => setAppearance("dark") },
      { id: "theme-system", label: tr("Theme: System", "主题：跟随系统"), group: appearanceGroup, keywords: ["theme", "system", "appearance", "主题", "系统"], icon: "sliders", checked: appearance() === "system", run: () => setAppearance("system") },
      { id: "font-increase", label: tr("Font Size: Increase", "字号：增大"), group: appearanceGroup, keywords: ["font", "size", "increase", "larger", "字号", "增大"], icon: "plus", run: () => adjustFontSizes(1) },
      { id: "font-decrease", label: tr("Font Size: Decrease", "字号：减小"), group: appearanceGroup, keywords: ["font", "size", "decrease", "smaller", "字号", "减小"], icon: "minus", run: () => adjustFontSizes(-1) },
      { id: "font-reset", label: tr("Font Size: Reset", "字号：重置"), group: appearanceGroup, keywords: ["font", "size", "reset", "default", "字号", "重置"], icon: "refresh", run: resetFontSizes },
      ...thinkingLevels().map(
        (level): Action => ({
          id: `thinking:${level}`,
          label: tf("Thinking: {label}", "思考深度：{label}", {"label": thinkingText(level).label}),
          group: tr("Thinking", "思考深度"),
          keywords: ["thinking", level],
          icon: "thinking",
          checked: level === sessionState()?.thinkingLevel,
          run: () => void chooseThinkingLevel(level),
        }),
      ),
      ...availableModels().map(
        (item): Action => ({
          id: `model:${item.provider}/${item.id}`,
          label: item.name || item.id,
          group: tr("Models", "模型"),
          keywords: [item.id, item.provider, "model", "模型"],
          icon: "chip",
          checked: `${item.provider}/${item.id}` === current,
          run: () => void chooseModel(item),
        }),
      ),
      ...visibleSessionActions,
      ...visibleDaemonSessionActions,
      // Document actions and every saved document in the configured documents folder.
      {
        id: "open-doc",
        label: tr("Open Markdown File…", "打开 Markdown 文件…"),
        group: tr("Documents", "文档"),
        keywords: ["open document", "markdown", "file", "打开文档"],
        icon: "folderOpen",
        run: () => void pickDocTab(),
      },
      ...(currentView().name === "doc"
        ? [
            {
              id: "save-doc-as",
              label: tr("Save Document As…", "文档另存为…"),
              group: tr("Documents", "文档"),
              keywords: ["save as", "export", "markdown", "另存为", "保存文档"],
              icon: "download" as const,
              run: () => {
                const v = currentView();
                if (v.name === "doc") void saveDocAs(v.docId);
              },
            },
          ]
        : []),
      {
        id: "reveal-docs-folder",
        label: platform.os === "macos" ? tr("Show Documents Folder in Finder", "在访达中显示文档文件夹") : tr("Open Documents Folder", "打开文档文件夹"),
        group: tr("Documents", "文档"),
        keywords: ["documents", "notes", "folder", "finder", "文档", "文件夹"],
        icon: "folder",
        run: () => void revealDocsFolder(),
      },
      ...notes().map((note): Action => {
        const title = docAt(note.path)?.title() ?? (note.title || docTabTitle(note.path));
        return {
          id: `doc:${note.path}`,
          label: title,
          group: tr("Documents", "文档"),
          keywords: [title, "document", "note", "文档", "笔记"],
          icon: "file",
          checked: currentView().name === "doc" && (currentView() as { docId?: string }).docId === note.path,
          run: () => openDocTab(note.path),
          split: () => openSplit({ kind: "doc", path: note.path }, "right"),
        };
      }),
      ...archivedSessionItems()
        .slice(0, 15)
        .map(({ cwd, session }): Action => {
          const folder = basename(cwd);
          const title = sessionDisplayTitle(session, tr("New session", "新会话"));
          return {
            id: `archived-session:${cwd}:${session.path}`,
            label: title,
            meta: multiWorkspace && folder ? folder : undefined,
            group: tr("Archived Sessions", "已归档会话"),
            keywords: [folder, title, "archived", "session", "已归档", "归档"],
            icon: "archive",
            checked: cwd === workspacePath() && session.path === sessionState()?.sessionFile,
            run: () => void openSessionTab(session.path, cwd),
            split: () => openSplit({ kind: "chat", ref: session.path, file: session.path, cwd, agentId: session.agentId, title }, "right"),
          };
        }),
    ];
    const lower = lowerActions.filter((action) => !contextIds.has(action.id));
    const merged = applyPaletteMru([...contextActions, ...superAgentActions, ...lower]);
    if (!text) return merged;
    return [
      ...merged,
      {
        id: "intent-ask-pip",
        label: tf("Ask Pip: \"{query}\"", "问问 Pip：\"{query}\"", { query: text }),
        group: tr("Intent", "意图"),
        keywords: [text, "ask", "pip", "intent", "问问"],
        icon: "message",
        run: () => askPip(text),
      },
      {
        id: "intent-new-session",
        label: activeProjectPath()
          ? tf("New session in current workspace: \"{query}\"", "在当前工作区新建会话：\"{query}\"", { query: text })
          : tf("New session: \"{query}\"", "新建会话：\"{query}\"", { query: text }),
        group: tr("Intent", "意图"),
        keywords: [text, "new", "session", "workspace", "intent", "新建", "会话"],
        icon: "pencil",
        run: () => void openNewSessionTab({ newTab: false, draft: text }),
      },
    ];
  });
  const byId = computed(() => new Map(actions().map((action) => [action.id, action])));
  const close = () => {
    setPaletteOpen(false);
    query.set("");
    highlighted.set(null);
  };
  const execute = (action: Action | undefined, inSplit = false) => {
    if (!action || action.disabled) return;
    close();
    notePaletteAction(action.id);
    if (inSplit && action.split) action.split();
    else action.run();
  };
  const splitShortcut = () => (platform.os === "macos" ? "⌘↵" : keymap.label("mod+enter"));
  const openHighlightedInSplit = () => {
    const id = highlighted() ?? actions().find((action) => !action.disabled)?.id;
    execute(id ? byId().get(id) : undefined, true);
  };
  effect(() => {
    if (!isPaletteOpen()) return;
    cleanup(keymap.bind("mod+enter", openHighlightedInSplit, { when: "always" }));
  });
  effect(() => {
    if (isPaletteOpen()) return;
    query.set("");
    highlighted.set(null);
  });

  return (
    <FloatingLayer
      open={isPaletteOpen()}
      openMs={openMs()}
      onClose={close}
      closeLabel={tr("Close command palette", "关闭命令面板")}
      frameClass="items-center px-4 pb-6 pt-28"
      panelClass={`w-full max-w-150 rounded-2xl ${surfaceForOs(GLASS_SURFACE_WASH.panel)}`}
    >
      <Command
        items={actions()}
        query={query()}
        placeholder={tr("Search actions, sessions, documents and models", "搜索操作、会话、文档和模型")}
        accessibilityLabel={tr("Commands", "命令面板")}
        autoFocus
        onCancel={close}
        onQueryChange={({ query: next }) => query.set(next)}
        onHighlightChange={({ highlighted: id }) => highlighted.set(id)}
        onSelect={({ id }) => execute(byId().get(id))}
        class="overflow-hidden"
        searchBarClass={`${uiHeight(48)} flex-row items-center gap-2.5 border-b-[0.5px] border-hairline px-4`}
        searchPrefix={<Icon name="search" tone="muted-foreground" />}
        searchClass={`flex-1 ${uiType("md")} text-foreground caret-brand placeholder:text-muted-foreground/80`}
        listClass="max-h-96 p-1.5"
        groupClass={`px-2.5 pb-1 pt-2.5 ${uiType("xs")} font-medium text-muted-foreground`}
        separatorClass="mx-1 my-1 h-px bg-hairline"
        itemClass={`group ${uiHeight(36)} flex-row items-center rounded-lg corner-squircle px-2.5 ${PRESS} focus:bg-accent`}
        empty={<Text class={`py-10 text-center ${uiType("sm")} text-muted-foreground`}>{tr("Nothing matches.", "无匹配结果。")}</Text>}
        footer={
          <View class="border-t-[0.5px] border-hairline px-4 py-2">
            <Text class={`${uiType("2xs")} text-subtle`}>
              {tr("↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close", "↑↓ 移动 · ↵ 打开 · ⌘↵ 分屏 · Esc 关闭").replace("⌘↵", splitShortcut())}
            </Text>
          </View>
        }
        renderItem={(entry) => {
          const action = byId().get(entry.id);
          const mark = action?.personaMark;
          const groupMark = action?.groupMark;
          const sessionMark = action?.sessionMark;
          const resolvedAgentId = sessionMark ? sessionMark.agentId || "pi" : "";
          return (
            <View testID={`palette-row-${entry.id.replace(/[^A-Za-z0-9_-]/g, "-")}`} class="flex-1 flex-row items-center gap-2.5">
              {mark ? (
                <View class="relative size-5 shrink-0 items-center justify-center">
                  <View class="size-5 items-center justify-center overflow-hidden rounded-full">
                    <PersonaAvatar avatar={mark.avatar} coat={mark.coat} size={18} mood={mark.working ? "work" : "idle"} still />
                  </View>
                  {mark.working || mark.unread ? (
                    <View class={`absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full ${mark.working ? "bg-success" : "bg-brand"}`} />
                  ) : null}
                </View>
              ) : groupMark ? (
                <View class="relative size-5 shrink-0 items-center justify-center">
                  <View class="size-5 items-center justify-center overflow-hidden rounded-[5px]">
                    <GroupAvatar members={groupMark.members} size={20} />
                  </View>
                  {groupMark.unread ? (
                    <View class="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full bg-brand" />
                  ) : null}
                </View>
              ) : sessionMark ? (
                <View class="relative size-5 shrink-0 items-center justify-center">
                  {KNOWN_AGENT_LOGO_IDS.has(resolvedAgentId) ? (
                    <AgentLogo id={resolvedAgentId} size={16} />
                  ) : (
                    <Icon name="terminal" size={16} tone="muted-foreground" />
                  )}
                  {sessionMark.status ? (
                    <View
                      testID={`palette-session-status-${sessionMark.status}`}
                      class={`absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full ${
                        sessionMark.status === "blocked" ? "bg-warning" : sessionMark.status === "working" ? "bg-success" : "bg-brand"
                      }`}
                    />
                  ) : null}
                </View>
              ) : (
                <Icon name={action?.icon ?? "dot"} size={uiIconSize(16)} tone="muted-foreground" />
              )}
              <Text class={`min-w-0 flex-1 truncate ${uiType("base")} text-foreground`}>{entry.label}</Text>
              {action?.meta ? (
                <Text class={`max-w-[110px] shrink-0 truncate ${uiType("2xs")} text-subtle`}>{action.meta}</Text>
              ) : null}
              {entry.checked ? <Icon name="check" size={14} tone="brand-text" /> : null}
              {action?.split && highlighted() === entry.id ? <Text class={`${uiType("xs")} text-subtle`}>{splitShortcut()}</Text> : entry.shortcutLabel ? <Text class={`${uiType("xs")} text-subtle`}>{entry.shortcutLabel}</Text> : null}
            </View>
          );
        }}
      />
    </FloatingLayer>
  );
}
