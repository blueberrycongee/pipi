import { computed, platform, Text, View } from "nsh";
import { Command, type CommandItem } from "nsh/base";
import { runtimeModeRank } from "../agents/catalog";
import type { RuntimeMode } from "../agents/types";
import { basename, tildePath } from "../lib/format";
import { DYNAMIC_WALLPAPER_ENABLED, isPausableWallpaper, WALLPAPER_PRESET_META, WALLPAPER_PRESETS } from "../lib/wallpaper";
import {
  activeAgent,
  activeAgentId,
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
  daemonSessions,
  daemonSessionTitle,
  duplicateSession,
  exportHtml,
  gitWorkspaceInfo,
  isCurrentSessionArchived,
  isPaletteOpen,
  isPersonaSession,
  openWorkspace,
  projectCwdOf,
  randomWallpaper,
  restartPi,
  runtimeMode,
  savedSessions,
  sessionDisplayTitle,
  sessionParentOf,
  sessionState,
  setCompareOpen,
  setPaletteOpen,
  setWallpaperPreset,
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
import { docAt, docTabTitle, notes, revealDocsFolder } from "../store/docs";
import { recentWorkspaces } from "../store/prefs";
import { personaDrawerOpen } from "../store/triggers";
import { newDocTab, openDaemonSessionTab, openDocTab, openNewSessionTab, openSessionTab, pickDocTab, saveDocAs } from "../store/tabs";
import { Icon, type IconName } from "../ui/Icon";
import { FloatingLayer } from "../ui/motion";
import { runtimeModeIcon, runtimeModeText, thinkingText, tr, tf } from "../lib/i18n";
import { GLASS_SURFACE_WASH, PRESS, surfaceForOs } from "../ui/styles";
import { uiHeight, uiIconSize, uiType } from "../ui/typography";
import { togglePersonaDrawerHere } from "./PersonaInfoDrawer";
import { openPersonaImport } from "./PersonaCreateDialog";

interface Action extends CommandItem {
  icon: IconName;
  run: () => void;
}

/** The command palette: every action, session, model and thinking level, one search away. */
export function Palette() {
  const actions = computed<Action[]>(() => {
    const model = sessionState()?.model;
    const current = model ? `${model.provider}/${model.id}` : "";
    const sessionGroup = tr("Session", "会话");
    const agentsGroup = tr("Agents & Orchestration", "多智能体与编排");
    const workspaceGroup = tr("Workspace", "工作区");
    const permissionModes: RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];
    const sessionActions: Action[] = [];
    const seenWorkspaces = new Set<string>();
    const recentWs = recentWorkspaces();
    const multiWorkspace = recentWs.length > 1;
    const activeProj = activeProjectPath();
    const saved = savedSessions();
    const byWs = workspaceSessions();
    const activeFile = sessionState()?.sessionFile;
    outer: for (const cwd of recentWs) {
      if (!cwd || seenWorkspaces.has(cwd)) continue;
      seenWorkspaces.add(cwd);
      const list = cwd === activeProj ? saved : (byWs[cwd] ?? []);
      const folder = basename(cwd);
      for (const session of list) {
        const rawTitle = sessionDisplayTitle(session, tr("New session", "新会话"));
        const parent = sessionParentOf(session.path);
        const title = parent ? `${parent.title} › ${rawTitle}` : rawTitle;
        sessionActions.push({
          id: `session:${cwd}:${session.path}`,
          label: multiWorkspace && folder ? `${folder} / ${title}` : title,
          group: tr("Sessions", "历史会话"),
          keywords: [folder, title, rawTitle, "session"],
          icon: "message",
          checked: cwd === activeProj && session.path === activeFile,
          run: () => void openSessionTab(session.path, cwd),
        });
        if (sessionActions.length >= 20) break outer;
      }
    }
    return [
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
          openPersonaImport();
        },
      },
      ...(isPersonaSession() && currentView().name === "chat"
        ? [
            {
              id: "persona-drawer",
              label: tr("Super Agent Panel", "Super Agent 面板"),
              group: agentsGroup,
              keywords: ["super agent", "panel", "drawer", "automations", "persona", "面板", "自动化", "智能体"],
              shortcut: "mod+shift+i",
              icon: "bolt" as const,
              checked: personaDrawerOpen(),
              run: togglePersonaDrawerHere,
            },
          ]
        : []),
      ...(DYNAMIC_WALLPAPER_ENABLED
        ? WALLPAPER_PRESETS.map(
            (preset): Action => ({
              id: `wallpaper-preset:${preset}`,
              label: tf("Live Wallpaper: {name}", "动态壁纸：{name}", {"name": WALLPAPER_PRESET_META[preset].name}),
              group: workspaceGroup,
              keywords: ["wallpaper", "live", "dynamic", "shader", preset, WALLPAPER_PRESET_META[preset].name, "动态壁纸"],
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
      ...thinkingLevels().map(
        (level): Action => ({
          id: `thinking:${level}`,
          label: tf("Thinking: {label}", "思考深度：{label}", {"label": thinkingText(level).label}),
          group: tr("Thinking", "思考深度"),
          keywords: ["thinking", level],
          icon: "bolt",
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
      ...sessionActions,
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
        };
      }),
      ...daemonSessions()
        .filter((ds) => !ds.file && (ds.parentId || ds.initiator === "external"))
        .slice(0, 30)
        .map((ds): Action => {
          const cwd = projectCwdOf(ds.cwd, ds);
          const folder = basename(cwd);
          const multi = recentWorkspaces().length > 1;
          const parent = ds.parentId ? daemonSessionOfId(ds.parentId) : undefined;
          const ownTitle = daemonSessionTitle(ds);
          const title = parent ? `${daemonSessionTitle(parent)} › ${ownTitle}` : ownTitle;
          return {
            id: `daemon-session:${ds.id}`,
            label: multi && folder ? `${folder} / ${title}` : title,
            group: tr("Sessions", "历史会话"),
            keywords: [folder, title, ownTitle, "session"],
            icon: "message",
            checked: ds.id === currentDaemonId(),
            run: () => openDaemonSessionTab(ds.id),
          };
        }),
      ...archivedSessionItems()
        .slice(0, 15)
        .map(({ cwd, session }): Action => {
          const folder = basename(cwd);
          const multi = recentWorkspaces().length > 1;
          const title = sessionDisplayTitle(session, tr("New session", "新会话"));
          return {
            id: `archived-session:${cwd}:${session.path}`,
            label: multi && folder ? `${folder} / ${title}` : title,
            group: tr("Archived Sessions", "已归档会话"),
            keywords: [folder, title, "archived", "session", "已归档", "归档"],
            icon: "archive",
            checked: cwd === workspacePath() && session.path === sessionState()?.sessionFile,
            run: () => void openSessionTab(session.path, cwd),
          };
        }),
    ];
  });
  const byId = computed(() => new Map(actions().map((action) => [action.id, action])));
  const close = () => setPaletteOpen(false);
  return (
    <FloatingLayer
      open={isPaletteOpen()}
      onClose={close}
      closeLabel={tr("Close command palette", "关闭命令面板")}
      frameClass="items-center px-4 pb-6 pt-28"
      panelClass={`w-full max-w-150 rounded-2xl ${surfaceForOs(GLASS_SURFACE_WASH.panel)}`}
    >
      <Command
        items={actions()}
        placeholder={tr("Search actions, sessions, documents and models", "搜索操作、会话、文档和模型")}
        accessibilityLabel={tr("Commands", "命令面板")}
        autoFocus
        onCancel={close}
        onSelect={({ id }) => {
          close();
          byId().get(id)?.run();
        }}
        class="overflow-hidden"
        searchBarClass={`${uiHeight(48)} flex-row items-center gap-2.5 border-b-[0.5px] border-hairline px-4`}
        searchPrefix={<Icon name="search" tone="muted-foreground" />}
        searchClass={`flex-1 ${uiType("md")} text-foreground caret-brand placeholder:text-muted-foreground/80`}
        listClass="max-h-96 p-1.5"
        groupClass={`px-2.5 pb-1 pt-2.5 ${uiType("xs")} font-medium text-muted-foreground`}
        separatorClass="mx-1 my-1 h-px bg-hairline"
        itemClass={`group ${uiHeight(36)} flex-row items-center rounded-lg corner-squircle px-2.5 ${PRESS} focus:bg-accent`}
        empty={<Text class={`py-10 text-center ${uiType("sm")} text-muted-foreground`}>{tr("Nothing matches.", "无匹配结果。")}</Text>}
        renderItem={(entry) => (
          <View class="flex-1 flex-row items-center gap-2.5">
            <Icon name={(entry as Partial<Action>).icon ?? byId().get(entry.id)?.icon ?? "dot"} size={uiIconSize(16)} tone="muted-foreground" />
            <Text class={`flex-1 truncate ${uiType("base")} text-foreground`}>{entry.label}</Text>
            {entry.checked ? <Icon name="check" size={14} tone="brand-text" /> : null}
            {entry.shortcutLabel ? <Text class={`${uiType("xs")} text-subtle`}>{entry.shortcutLabel}</Text> : null}
          </View>
        )}
      />
    </FloatingLayer>
  );
}
