import { platform } from "nsh";
import { tr } from "./i18n";
import {
  bindingSearchText,
  countBindingCaps,
  currentKeystrokeOs,
  isCompoundBinding,
  splitKeystrokeTokens,
  type KeystrokeOs,
  type ShortcutBinding,
} from "../ui/kbd";

export {
  bindingSearchText,
  countBindingCaps,
  currentKeystrokeOs,
  isCompoundBinding,
  splitKeystrokeTokens,
  type KeystrokeOs,
  type ShortcutBinding,
};

export type ShortcutSendMode = "steer" | "queue";
export type ShortcutGroupId = "navigation" | "sessions" | "input" | "docs";
export type ShortcutFilterId = "all" | ShortcutGroupId;

export interface ShortcutGroupMeta {
  readonly id: ShortcutGroupId;
  readonly shortLabel: () => string;
  readonly title: () => string;
}

export interface ShortcutCatalogContext {
  readonly os: KeystrokeOs;
  readonly desktop: boolean;
  readonly sendMode: ShortcutSendMode;
}

export interface ShortcutEntry {
  readonly id: string;
  readonly group: ShortcutGroupId;
  readonly title: () => string;
  readonly description?: (ctx: ShortcutCatalogContext) => string | undefined;
  readonly binding: ShortcutBinding | ((ctx: ShortcutCatalogContext) => ShortcutBinding);
  readonly keywords: string;
  readonly desktopOnly?: boolean;
}

export interface ResolvedShortcutEntry {
  readonly id: string;
  readonly group: ShortcutGroupId;
  readonly title: string;
  readonly description?: string;
  readonly binding: ShortcutBinding;
  readonly keywords: string;
}

export interface ShortcutSection {
  readonly group: ShortcutGroupMeta;
  readonly items: readonly ResolvedShortcutEntry[];
}

/** The 4 canonical shortcut groups, in display order. */
export const SHORTCUT_GROUPS: readonly ShortcutGroupMeta[] = [
  {
    id: "navigation",
    shortLabel: () => tr("Navigation", "导航"),
    title: () => tr("Navigation & Window", "导航与窗口"),
  },
  {
    id: "sessions",
    shortLabel: () => tr("Sessions", "会话"),
    title: () => tr("Sessions & Tasks", "会话与任务"),
  },
  {
    id: "input",
    shortLabel: () => tr("Input", "输入"),
    title: () => tr("Input & Commands", "输入与指令"),
  },
  {
    id: "docs",
    shortLabel: () => tr("Documents", "文档"),
    title: () => tr("Documents & Preview", "文档与预览"),
  },
];

/** The 5-way filter options for the Shortcuts page (`All` + 4 groups). */
export function shortcutFilterOptions(): readonly { value: ShortcutFilterId; label: string }[] {
  return [
    { value: "all", label: tr("All", "全部") },
    ...SHORTCUT_GROUPS.map((group) => ({ value: group.id as ShortcutFilterId, label: group.shortLabel() })),
  ];
}

/** Single authoritative catalog of real, verified keyboard shortcuts in pipi. */
export const SHORTCUT_CATALOG: readonly ShortcutEntry[] = [
  // ── Navigation & Window ─────────────────────────────────────────────────
  {
    id: "command-palette",
    group: "navigation",
    title: () => tr("Command palette", "命令面板"),
    binding: { kind: "chord", keys: "mod+k" },
    keywords: "command palette search quick open switcher 命令面板 快速跳转 搜索",
  },
  {
    id: "keyboard-shortcuts",
    group: "navigation",
    title: () => tr("Keyboard shortcuts", "快捷键速查"),
    binding: { kind: "chord", keys: "mod+/" },
    keywords: "keyboard shortcuts cheat sheet hotkeys keymap help 快捷键 速查 帮助 键盘",
  },
  {
    id: "settings",
    group: "navigation",
    title: () => tr("Settings", "设置"),
    binding: { kind: "chord", keys: "mod+," },
    keywords: "settings preferences options config 设置 偏好 配置",
  },
  {
    id: "toggle-sidebar-width",
    group: "navigation",
    title: () => tr("Toggle sidebar width", "切换侧边栏（宽 / 窄）"),
    description: () =>
      tr(
        "Switches between the full sidebar and compact rail; bolds text inside documents.",
        "在宽栏与窄轨间切换；文档内为加粗。",
      ),
    binding: { kind: "chord", keys: "mod+b" },
    keywords: "sidebar width rail compact expand collapse 侧边栏 宽栏 窄轨 展开 收起",
  },
  {
    id: "hide-show-sidebar",
    group: "navigation",
    title: () => tr("Hide or show sidebar", "隐藏或显示侧边栏"),
    binding: { kind: "chord", keys: "mod+shift+b" },
    keywords: "sidebar hide show restore toggle 侧边栏 隐藏 恢复 显示",
  },
  {
    id: "toggle-split-view",
    group: "navigation",
    title: () => tr("Toggle split view", "切换分屏"),
    binding: { kind: "chord", keys: "mod+\\" },
    keywords: "split view pane dual side by side 分屏 切换 双栏 并排",
  },
  {
    id: "focus-left-right-pane",
    group: "navigation",
    title: () => tr("Focus left or right pane", "切换焦点到左 / 右分屏"),
    binding: {
      kind: "or",
      items: [
        { kind: "chord", keys: "mod+alt+left" },
        { kind: "chord", keys: "mod+alt+right" },
      ],
    },
    keywords: "focus left right pane split navigate 焦点 左右 分屏 切换",
  },
  {
    id: "super-agent-details",
    group: "navigation",
    title: () => tr("Super Agent Details", "Super Agent 详情"),
    description: () => tr("Opens the Super Agent or group chat inspector.", "打开 Super Agent 或群聊详情栏。"),
    binding: { kind: "chord", keys: "mod+shift+i" },
    keywords: "super agent details inspector persona group chat 详情 侧栏 群聊 智能体",
  },
  {
    id: "new-tab",
    group: "navigation",
    title: () => tr("New tab", "新标签页"),
    binding: { kind: "chord", keys: "mod+t" },
    keywords: "new tab open session 标签页 新建 新标签",
  },
  {
    id: "previous-tab",
    group: "navigation",
    title: () => tr("Previous tab", "上一个标签页"),
    binding: { kind: "chord", keys: "mod+shift+[" },
    keywords: "previous tab left back switch 上一个 标签页 切换",
  },
  {
    id: "next-tab",
    group: "navigation",
    title: () => tr("Next tab", "下一个标签页"),
    binding: { kind: "chord", keys: "mod+shift+]" },
    keywords: "next tab right forward switch 下一个 标签页 切换",
  },
  {
    id: "switch-tab-number",
    group: "navigation",
    title: () => tr("Switch to tab 1–9", "切换到第 1–9 个标签页"),
    description: () => tr("1–8 jump to that tab; 9 jumps to the last tab.", "1–8 切到对应标签页，9 跳至最后一个。"),
    binding: { kind: "range", from: "mod+1", to: "mod+9" },
    keywords: "switch tab number jump index last 切换 标签页 数字 最后一个",
  },
  {
    id: "reopen-closed-tab",
    group: "navigation",
    title: () => tr("Reopen closed tab", "重新打开关闭的标签页"),
    binding: { kind: "chord", keys: "mod+shift+t" },
    keywords: "reopen closed tab undo restore 重新打开 恢复 关闭 标签页",
  },
  {
    id: "close-tab",
    group: "navigation",
    title: () => tr("Close tab", "关闭标签页"),
    description: () => tr("The window, when only one tab is open.", "只剩一个标签页时关闭窗口。"),
    binding: { kind: "chord", keys: "mod+w" },
    keywords: "close tab window dismiss 关闭 标签页 窗口",
  },
  {
    id: "random-wallpaper",
    group: "navigation",
    title: () => tr("Random wallpaper", "随机切换壁纸"),
    description: () => tr("When a local wallpaper folder is configured.", "已配置本地壁纸文件夹时。"),
    binding: { kind: "chord", keys: "mod+u" },
    keywords: "random wallpaper background shuffle theme 壁纸 背景 随机",
  },
  {
    id: "escape",
    group: "navigation",
    title: () => tr("Escape", "退出当前层"),
    description: () =>
      tr(
        "Closes dialogs, search, or inspectors in order, then stops the active run.",
        "依次关闭弹窗、搜索或侧栏，没有可关闭的层时停止运行。",
      ),
    binding: { kind: "chord", keys: "escape" },
    keywords: "escape esc close cancel dismiss stop 退出 关闭 取消 停止",
  },
  {
    id: "quit-pipi",
    group: "navigation",
    title: () => tr("Quit pipi", "退出 pipi"),
    binding: (ctx) => ({ kind: "chord", keys: ctx.os === "windows" ? "alt+f4" : "mod+q" }),
    keywords: "quit exit close app 退出 应用 关闭",
    desktopOnly: true,
  },
  {
    id: "quit-pipi-completely",
    group: "navigation",
    title: () => tr("Quit pipi completely", "完全退出 pipi"),
    description: () =>
      tr(
        "Exits pipi and stops the background service, sessions, and automations.",
        "退出界面并一并关闭后台服务、运行中的会话与自动化监控。",
      ),
    binding: (ctx) => ({ kind: "chord", keys: ctx.os === "macos" ? "mod+alt+q" : "mod+shift+q" }),
    keywords: "quit completely exit daemon background stop all 退出 完全退出 彻底退出 后台 守护进程 关闭",
    desktopOnly: true,
  },

  // ── Sessions & Tasks ────────────────────────────────────────────────────
  {
    id: "new-session",
    group: "sessions",
    title: () => tr("New session", "新会话"),
    binding: { kind: "chord", keys: "mod+n" },
    keywords: "new session chat conversation start 新会话 新建会话 对话",
  },
  {
    id: "add-project-folder",
    group: "sessions",
    title: () => tr("Add project folder", "添加项目文件夹"),
    binding: { kind: "chord", keys: "mod+o" },
    keywords: "add project folder workspace open repo 项目 文件夹 工作区 打开",
  },
  {
    id: "focus-message",
    group: "sessions",
    title: () => tr("Focus message", "聚焦输入框"),
    binding: { kind: "chord", keys: "mod+l" },
    keywords: "focus message composer input chat 聚焦 输入框 消息",
  },
  {
    id: "stop-run",
    group: "sessions",
    title: () => tr("Stop", "停止"),
    description: () => tr("Stops the run, a shell command, or queued sends.", "停止当前运行、shell 命令或排队发送。"),
    binding: { kind: "chord", keys: "mod+." },
    keywords: "stop abort cancel interrupt run 停止 中止 打断 运行",
  },
  {
    id: "compare-agents",
    group: "sessions",
    title: () => tr("Compare agents", "智能体并行对比"),
    binding: { kind: "chord", keys: "mod+shift+o" },
    keywords: "compare agents parallel side by side models 智能体 并行 对比",
  },
  {
    id: "open-in-split-view",
    group: "sessions",
    title: () => tr("Open in split view", "在分屏中打开"),
    description: () =>
      tr("When a session or document is highlighted in the command palette.", "在命令面板选中会话或文档时。"),
    binding: { kind: "chord", keys: "mod+enter" },
    keywords: "open split view palette session document 分屏 打开 命令面板",
  },

  // ── Input & Commands ────────────────────────────────────────────────────
  {
    id: "send-message",
    group: "input",
    title: () => tr("Send", "发送"),
    description: (ctx) =>
      ctx.sendMode === "queue"
        ? tr("While running, messages queue for the next turn by default.", "运行中默认排队，本轮结束后发送。")
        : tr("While running, messages steer the agent at the next step by default.", "运行中默认在下一步插话引导智能体。"),
    binding: { kind: "chord", keys: "enter" },
    keywords: "send submit message enter steer queue 发送 提交 回车 排队 引导",
  },
  {
    id: "insert-newline",
    group: "input",
    title: () => tr("Insert a new line", "插入换行"),
    binding: { kind: "chord", keys: "shift+enter" },
    keywords: "insert newline line break multiline 换行 新行 多行",
  },
  {
    id: "queue-followup",
    group: "input",
    title: () => tr("Queue a follow-up", "排队追问"),
    description: () => tr("Sends once the run finishes.", "本轮结束后发送。"),
    binding: { kind: "chord", keys: "mod+enter" },
    keywords: "queue follow-up followup next turn 排队 追问 队列",
  },
  {
    id: "continue-draft-in-doc",
    group: "input",
    title: () => tr("Continue a draft in a document", "在文档中继续写"),
    description: () => tr("Moves what the composer holds into a document.", "把输入框里写到一半的内容搬进文档。"),
    binding: { kind: "chord", keys: "mod+e" },
    keywords: "continue draft document composer move 草稿 文档 输入框 继续写",
  },
  {
    id: "slash-commands",
    group: "input",
    title: () => tr("Slash commands", "斜杠命令"),
    description: () => tr("At the start of a message: the agent's own commands.", "在消息开头输入：智能体自带的命令。"),
    binding: { kind: "literal", text: "/" },
    keywords: "slash commands menu / 斜杠 命令",
  },
  {
    id: "mention-doc-or-member",
    group: "input",
    title: () => tr("Reference a document or member", "引用文档或群成员"),
    description: () =>
      tr("Type @ to mention an open document or a group chat member.", "输入 @ 引用文档或在群聊中提及成员。"),
    binding: { kind: "literal", text: "@" },
    keywords: "attach reference mention document group member @ 引用 文档 群成员 提及",
  },
  {
    id: "complete-highlighted",
    group: "input",
    title: () => tr("Complete the highlighted command", "补全高亮命令"),
    binding: { kind: "or", items: [{ kind: "chord", keys: "enter" }, { kind: "chord", keys: "tab" }] },
    keywords: "complete accept autocomplete highlighted command tab enter 补全 高亮 自动补全",
  },
  {
    id: "move-through-menu",
    group: "input",
    title: () => tr("Move through the menu", "在菜单中移动"),
    binding: { kind: "or", items: [{ kind: "chord", keys: "up" }, { kind: "chord", keys: "down" }] },
    keywords: "move navigate menu up down arrow 移动 菜单 方向键",
  },
  {
    id: "run-shell-command",
    group: "input",
    title: () => tr("Run a shell command", "运行 shell 命令"),
    description: () =>
      tr("! runs it and adds the output to the conversation; !! leaves it out.", "! 运行并把输出带入对话；!! 运行但不带入。"),
    binding: { kind: "or", items: [{ kind: "literal", text: "!" }, { kind: "literal", text: "!!" }] },
    keywords: "run shell bash terminal command ! !! 终端 命令行",
  },

  // ── Documents & Preview ─────────────────────────────────────────────────
  {
    id: "new-document",
    group: "docs",
    title: () => tr("New document", "新建文档"),
    binding: { kind: "chord", keys: "mod+shift+n" },
    keywords: "new document markdown note 新建 文档 笔记",
  },
  {
    id: "ask-pip",
    group: "docs",
    title: () => tr("Ask Pip", "问问 Pip"),
    description: () => tr("Opens the document assistant inside the editor.", "在文档编辑器中呼出文档助手。"),
    binding: { kind: "chord", keys: "mod+j" },
    keywords: "ask pip assistant ai document editor 问问 助手 文档",
  },
  {
    id: "doc-bold",
    group: "docs",
    title: () => tr("Bold", "加粗"),
    description: () => tr("Inside a document or PERSONA.md editor.", "在文档或 PERSONA.md 编辑器中。"),
    binding: { kind: "chord", keys: "mod+b" },
    keywords: "bold format markdown text 加粗 粗体 格式",
  },
  {
    id: "doc-italic",
    group: "docs",
    title: () => tr("Italic", "斜体"),
    binding: { kind: "chord", keys: "mod+i" },
    keywords: "italic format markdown text 斜体 格式",
  },
  {
    id: "doc-strikethrough",
    group: "docs",
    title: () => tr("Strikethrough", "删除线"),
    binding: { kind: "chord", keys: "mod+shift+s" },
    keywords: "strikethrough strike format markdown 删除线 格式",
  },
  {
    id: "doc-inline-code",
    group: "docs",
    title: () => tr("Inline code", "行内代码"),
    description: () => tr("Inside the document editor.", "在文档编辑器中。"),
    binding: { kind: "chord", keys: "mod+e" },
    keywords: "inline code monospace format markdown 行内代码 代码 格式",
  },
  {
    id: "doc-blocks",
    group: "docs",
    title: () => tr("Insert a document block", "插入文档块"),
    description: () => tr("In a document: headings, lists, quotes, code, tables.", "在文档中：标题、列表、引用、代码、表格。"),
    binding: { kind: "literal", text: "/" },
    keywords: "insert document block heading list quote code table slash / 插入 文档块 标题 列表 代码块 表格",
  },
  {
    id: "lightbox-switch-image",
    group: "docs",
    title: () => tr("Switch image", "灯箱切换图片"),
    description: () =>
      tr("In fit view, or hold Cmd/Ctrl; [ and ] always switch.", "适配态或按住 ⌘/Ctrl 切图；[ / ] 随时可切。"),
    binding: { kind: "or", items: [{ kind: "chord", keys: "left" }, { kind: "chord", keys: "right" }] },
    keywords: "lightbox preview switch image gallery next previous arrow left right 灯箱 图片 切换 预览",
  },
  {
    id: "lightbox-zoom",
    group: "docs",
    title: () => tr("Zoom and reset image", "灯箱缩放与重置"),
    description: () =>
      tr("Zoom in, zoom out, or reset to fit in the image lightbox.", "在图片灯箱中放大、缩小或重置适配。"),
    binding: {
      kind: "or",
      items: [
        { kind: "literal", text: "+" },
        { kind: "literal", text: "−" },
        { kind: "literal", text: "0" },
      ],
    },
    keywords: "lightbox preview zoom in out reset fit + - 0 灯箱 缩放 放大 缩小 重置",
  },
];

function resolveContext(ctx?: Partial<ShortcutCatalogContext>): ShortcutCatalogContext {
  return {
    os: ctx?.os ?? currentKeystrokeOs(),
    desktop: ctx?.desktop ?? platform.desktop,
    sendMode: ctx?.sendMode ?? "steer",
  };
}

/** Resolves all visible shortcuts for the active platform and send mode. */
export function resolveShortcuts(ctx?: Partial<ShortcutCatalogContext>): ResolvedShortcutEntry[] {
  const full = resolveContext(ctx);
  const out: ResolvedShortcutEntry[] = [];
  for (const entry of SHORTCUT_CATALOG) {
    if (entry.desktopOnly && !full.desktop) continue;
    const binding = typeof entry.binding === "function" ? entry.binding(full) : entry.binding;
    out.push({
      id: entry.id,
      group: entry.group,
      title: entry.title(),
      description: entry.description?.(full),
      binding,
      keywords: entry.keywords,
    });
  }
  return out;
}

/** Groups and filters the shortcut catalog by query terms and group filter. */
export function filterShortcutSections(options: {
  query?: string;
  group?: ShortcutFilterId;
  ctx?: Partial<ShortcutCatalogContext>;
}): ShortcutSection[] {
  const full = resolveContext(options.ctx);
  const groupFilter = options.group ?? "all";
  const terms = (options.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const entries = resolveShortcuts(full);
  const sections: ShortcutSection[] = [];

  for (const group of SHORTCUT_GROUPS) {
    if (groupFilter !== "all" && group.id !== groupFilter) continue;
    const groupText = `${group.shortLabel()} ${group.title()}`.toLowerCase();
    const matched = entries.filter((entry) => {
      if (entry.group !== group.id) return false;
      if (terms.length === 0) return true;
      const haystack = `${entry.title} ${entry.description ?? ""} ${entry.keywords} ${groupText} ${bindingSearchText(entry.binding, full.os)}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
    if (matched.length > 0) {
      sections.push({ group, items: matched });
    }
  }

  return sections;
}
