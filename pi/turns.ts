import { basename, isSameLocalDay, validTimestamp } from "../lib/format";
import { tfFor, tpFor, trFor, type Lang } from "../lib/i18n";
import {
  extractMarkdownMediaPaths,
  extractPresentedMedia,
  extractToolResultMedia,
  isPresentFilesTool,
  normalizeMcpToolName,
  type MediaItem,
} from "../lib/media";
import { extractCreatedPersona, isPersonaCreateTool, type CreatedPersonaCard } from "../lib/persona-card";
import { automationReceiptKeys, extractAutomationReceipt, isAutomationTool, type AutomationReceipt } from "../lib/automation-receipt";
import { stripInvisibleNoise } from "../sidecar/message-edits-core.mjs";
import type { IconName } from "../ui/Icon";
import { rowsMutationHint, sameVisualRow, type Row, type ToolRow } from "./transcript";

/**
 * How a turn is laid out.
 *
 * A turn is a header, its process, and its answer. The process is everything
 * the agent did on the way, in the order it happened: the commentary prose it
 * wrote between steps, and runs of non-prose steps (reasoning and tool calls)
 * folded into a single collapsed activity row ("Explored 4 files, ran 2
 * commands") between commentary boundaries. The answer is the prose of the
 * message that called no tools.
 *
 * While the turn works its process is open, so commentary streams where it
 * will stay, while intermediate reasoning/tool groups stay compact by default
 * until clicked. The turn's process folds under the header once, when the
 * turn is over: its answer is known, or it was cut short — stopped, failed, or
 * a message sent into the run took its place at the end. So a turn that is
 * over is folded however it ended and however the reader came to it; nothing
 * else folds or unfolds on its own, and a reader's own toggle holds from then on.
 */

export type ToolCategory = "read" | "edit" | "create" | "search" | "list" | "command" | "agent" | "web" | "todo" | "present" | "ask" | "other";

export interface DiffStats {
  added: number;
  removed: number;
}

export interface ToolPresentation {
  category: ToolCategory;
  icon: IconName;
  /** Localized action verb ("Read" / "读取", "Updated" / "更新", "Ran" / "运行", ...). */
  verb: string;
  /** Primary target (filename, command, pattern, URL, subtask title). */
  target: string;
  /** Secondary context ("in views/", line range ":1–80", etc.). */
  meta: string;
  /** Whether `target` should render in monospace (commands, paths, patterns). */
  monoTarget: boolean;
  /** Unified diff line counts when editing/creating files. */
  diffStats?: DiffStats;
}

export type ProcessStep = Extract<Row, { kind: "thinking" }> | ToolRow;

/** A contiguous run of non-commentary process steps (reasoning and tool calls):
 * shown as the step itself when alone, else one collapsed summary row unfolding to each step. */
export interface ActivityRow {
  kind: "activity";
  id: string;
  steps: ProcessStep[];
  tools: ToolRow[];
  running: boolean;
  /** The newest row still working: it alone loops its breathing cue, the rest stand still. */
  live?: boolean;
  /** Trailing activity group of a running turn: more steps may still join it before prose or turn end seals it. */
  mayGrow?: boolean;
  hasError: boolean;
  /** Sum of the steps' recorded durations when any has one. */
  durationMs?: number;
  diffStats?: DiffStats;
}

/** A quiet centered timestamp dividing turns across time gaps or calendar days. */
export interface TimeDividerRow {
  kind: "time";
  id: string;
  at: number;
  sameDayOmitDay: boolean;
}

/** The line above a turn's work: what it is doing or how long it took, and the fold of its process. */
export interface TurnHeaderRow {
  kind: "turn";
  id: string;
  /** The turn is still working towards its answer. */
  running: boolean;
  /** The newest row still working: it alone loops its breathing cue, the rest stand still. */
  live?: boolean;
  /** When the turn started, for the live timer. */
  startedAt?: number;
  /** How long the turn took, once it is over and that is known. */
  durationMs?: number;
  /** The process rows are shown under the header. */
  open: boolean;
  /** There are process rows to show or hide. */
  hasDetails: boolean;
  /** The step the turn is on, for the header of a folded running turn. */
  activeStep?: Extract<Row, { kind: "thinking" }> | ToolRow;
  /** A background task still running after the turn settled, shown on a folded settled header. */
  backgroundStep?: ToolRow;
  /** Tools run in a settled, folded turn that ended without a prose answer, so its header says what was done. */
  summaryTools?: readonly ToolRow[];
  /** Immediately follows a centered time divider row (tightens top gap). */
  afterTime?: boolean;
}

export interface PipTurnMeta {
  turnId: string;
  durationMs?: number;
  /** Settled reply timestamp (or turn start fallback), shown on demand in Pip's status card. */
  at?: number;
  /** There is a process behind the message the avatar's status card can unfold into the stream. */
  hasDetails: boolean;
  summary?: string;
}

export interface PipRowSlot {
  /** First visible row of a settled Pip SMS turn (starts a new turn's top spacing). */
  lead?: boolean;
  /** Final bubble/media row of a settled Pip SMS turn: carries Pip's bottom-left avatar + tail. */
  tail?: boolean;
  /** Aligned to Pip's SMS bubble column (past the avatar gutter). */
  indent?: boolean;
  /** Immediately follows a centered time divider row (tightens top gap). */
  afterTime?: boolean;
  /** Full text of the turn's reply, for "Copy full reply" from any bubble in the cluster. */
  fullText?: string;
  /** Concise metadata for this turn, shown when the message's Pip avatar is clicked at rest. */
  meta?: PipTurnMeta;
}

export interface UserSmsSlot {
  /** First user bubble in a consecutive user cluster. */
  first: boolean;
  /** Last user bubble in a consecutive user cluster (carries the outgoing curved tail). */
  last: boolean;
  /** Quiet iMessage-style delivery/read receipt under the trailing user message before Pip replies. */
  receipt?: "delivered" | "read" | "failed";
}

export type DisplayUserRow = Extract<Row, { kind: "user" }> & { sms?: UserSmsSlot; afterTime?: boolean };

export interface MediaDisplayRow {
  kind: "media";
  id: string;
  title?: string;
  items: MediaItem[];
  t0?: number;
  at?: number;
  pip?: PipRowSlot;
  afterTime?: boolean;
}

export interface PersonaCardDisplayRow {
  kind: "persona-card";
  id: string;
  card: CreatedPersonaCard;
  t0?: number;
  at?: number;
  pip?: PipRowSlot;
  afterTime?: boolean;
}

/** A created or updated automation: one quiet line, never folded away with the tool call that made it. */
export interface AutomationReceiptDisplayRow {
  kind: "automation-receipt";
  id: string;
  receipt: AutomationReceipt;
  t0?: number;
  at?: number;
  pip?: PipRowSlot;
  afterTime?: boolean;
}

/** A run of directly adjacent delivered answers on the same local day, folded into one quiet capsule. */
export interface DeliveryGroupRow {
  kind: "delivery-group";
  id: string;
  items: Extract<Row, { kind: "delivery" }>[];
  afterTime?: boolean;
}

/** A run of directly adjacent trigger events on the same local day, folded into one quiet capsule. */
export interface EventGroupRow {
  kind: "event-group";
  id: string;
  items: Extract<Row, { kind: "event" }>[];
  afterTime?: boolean;
}

export type DisplayDeliveryRow = Extract<Row, { kind: "delivery" }> & { afterTime?: boolean };
export type DisplayEventRow = Extract<Row, { kind: "event" }> & { afterTime?: boolean };
export type DisplayTextRow = Extract<Row, { kind: "text" }> & { pip?: PipRowSlot; afterTime?: boolean };

export type DisplayRow =
  | Exclude<Row, ToolRow | { kind: "media" | "text" | "user" | "persona-card" | "automation-receipt" | "delivery" | "event" }>
  | DisplayUserRow
  | DisplayTextRow
  | DisplayDeliveryRow
  | DisplayEventRow
  | ActivityRow
  | TurnHeaderRow
  | MediaDisplayRow
  | PersonaCardDisplayRow
  | AutomationReceiptDisplayRow
  | DeliveryGroupRow
  | EventGroupRow
  | TimeDividerRow;

// ── Tool Classification & Copywriting ────────────────────────────────────────

const isToolActive = (status: ToolRow["status"]) => status === "call" || status === "queued" || status === "running";

const TITLE_KEYS: Partial<Record<ToolCategory, readonly string[]>> = {
  read: ["path", "Path", "file_path", "filePath", "file", "target_file", "notebook_path"],
  edit: ["path", "Path", "file_path", "filePath", "file", "target_file", "notebook_path"],
  create: ["path", "Path", "file_path", "filePath", "file", "target_file", "notebook_path"],
  list: ["path", "Path", "DirectoryPath", "dir", "directory"],
  search: ["pattern", "Pattern", "query", "Query", "search", "regex", "glob", "q", "url", "Url"],
  web: ["query", "Query", "url", "Url", "q", "prompt"],
  command: ["command", "cmd", "CommandLine", "script"],
  agent: ["title", "description", "Role", "name", "task", "message", "agent", "agentId", "subagent_type", "session", "sessionId", "id"],
};

/**
 * A call the model has only begun to write: its name is known, nothing of what
 * it is for (or its primary target string is still mid-token without a closing
 * quote). Said now, its line would be a placeholder ("Reading file") or a
 * half-typed fragment ("Reading Ro") that the next delta rewrites — a line
 * that changes its mind a frame after it appears. It is not said until it can
 * be said whole: the row before it stands meanwhile.
 */
const isUnnamedCall = (step: ProcessStep) => {
  if (step.kind !== "tool" || step.status !== "call") return false;
  const args = step.args ?? {};
  if (Object.keys(args).length === 0) return true;
  const pending = step.incompleteArg;
  if (!pending) return false;
  const keys = TITLE_KEYS[classifyTool(step.name).category];
  if (!keys?.includes(pending)) return false;
  if (keys.some((k) => k !== pending && typeof args[k] === "string" && (args[k] as string).trim().length > 0)) return false;
  const raw = typeof args[pending] === "string" ? (args[pending] as string) : "";
  if (raw.includes("\n") || raw.length >= 90) return false;
  return true;
};

/** Normalizes tool names across Pi, Claude Code, Codex, Devin, OpenCode, Cursor, Gemini & ACP servers. */
export function classifyTool(rawName: string): { category: ToolCategory; subkind?: "find" | "fetch"; icon: IconName } {
  const lower = normalizeMcpToolName(rawName);
  if (isPersonaCreateTool(rawName)) {
    return { category: "present", icon: "sparkle" };
  }
  if (isPresentFilesTool(rawName)) {
    return { category: "present", icon: "image" };
  }
  if (lower === "read" || lower === "read_file" || lower === "read_files" || lower === "view_file" || lower === "cat" || lower === "open_file") {
    return { category: "read", icon: "file" };
  }
  if (
    lower === "edit" ||
    lower === "edit_file" ||
    lower === "multi_edit" ||
    lower === "multiedit" ||
    lower === "replace" ||
    lower === "str_replace" ||
    lower === "str_replace_editor" ||
    lower === "apply_patch" ||
    lower === "patch"
  ) {
    return { category: "edit", icon: "fileEdit" };
  }
  if (lower === "write" || lower === "write_file" || lower === "create_file" || lower === "save_file") {
    return { category: "create", icon: "filePlus" };
  }
  if (lower === "grep" || lower === "ripgrep" || lower === "search" || lower === "search_content" || lower === "codebase_search" || lower === "grep_search") {
    return { category: "search", icon: "search" };
  }
  if (lower === "find" || lower === "glob" || lower === "find_by_name" || lower === "file_search" || lower === "find_files") {
    return { category: "search", subkind: "find", icon: "search" };
  }
  if (lower === "ls" || lower === "list_dir" || lower === "list_directory" || lower === "list_files" || lower === "dir") {
    return { category: "list", icon: "folder" };
  }
  if (
    lower === "bash" ||
    lower === "run_command" ||
    lower === "shell" ||
    lower === "shell_command" ||
    lower === "run_shell_command" ||
    lower === "run_terminal_command" ||
    lower === "exec" ||
    lower === "terminal" ||
    lower === "terminal_command" ||
    lower === "command" ||
    lower === "execute_command"
  ) {
    return { category: "command", icon: "terminal" };
  }
  if (
    lower === "delegate_task" ||
    lower === "task" ||
    lower === "agent" ||
    lower === "subagent" ||
    lower === "invoke_subagent" ||
    lower === "session_start" ||
    lower === "session_stop" ||
    lower === "session_send" ||
    lower === "session_read" ||
    lower === "sessions_list" ||
    lower === "workspaces_list" ||
    lower === "agents_list" ||
    lower === "automations" ||
    lower === "event_emit" ||
    lower === "triggers_list" ||
    lower === "events_recent" ||
    lower === "trigger_create" ||
    lower === "trigger_update" ||
    lower === "trigger_delete" ||
    lower === "trigger_test"
  ) {
    return {
      category: "agent",
      icon:
        lower === "session_stop"
          ? "stop"
          : lower === "workspaces_list"
            ? "folder"
            : lower === "automations" || lower.startsWith("trigger_") || lower === "triggers_list" || lower === "events_recent" || lower === "event_emit"
              ? "eye"
              : lower === "session_read" || lower === "sessions_list" || lower === "agents_list"
                ? "clock"
                : "agents",
    };
  }
  if (lower === "web_search" || lower === "websearch" || lower === "search_web" || lower === "google_search") {
    return { category: "web", icon: "globe" };
  }
  if (lower === "webfetch" || lower === "web_fetch" || lower === "fetch" || lower === "read_url" || lower === "read_url_content" || lower === "curl") {
    return { category: "web", subkind: "fetch", icon: "globe" };
  }
  if (lower === "todo_write" || lower === "todowrite" || lower === "update_plan" || lower === "plan" || lower === "todo") {
    return { category: "todo", icon: "check" };
  }
  if (lower === "present_files") {
    return { category: "present", icon: "image" };
  }
  const bareAsk = lower.replace(/^(?:running|run|use|call)_/, "").replace(/\?+$/, "");
  if (
    bareAsk === "ask_question" ||
    bareAsk === "ask_user" ||
    bareAsk === "ask_user_question" ||
    bareAsk === "askuserquestion" ||
    // Devin titles the call in past-tense English with the question inside
    // ("Asked user Which color?"): rows persisted before the real tool name
    // rode the wire still classify by that prefix.
    lower.startsWith("asked_user") ||
    lower.startsWith("asking_user")
  ) {
    return { category: "ask", icon: "message" };
  }
  return { category: "other", icon: "wrench" };
}

function pickStr(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function pickNum(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return undefined;
}

/** Shortens a file path to `parent/file` or `file` for scannable tool rows, preserving trailing directories. */
function shortFileTarget(rawPath: string): string {
  const clean = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!clean) return "";
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return clean;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/** Extracts `+added / -removed` line counts from a tool's unified diff or old/new text arguments. */
function computeDiffStats(row: ToolRow): DiffStats | undefined {
  const details = row.details as { diff?: unknown; added?: unknown; removed?: unknown } | undefined;
  if (typeof details?.added === "number" && typeof details?.removed === "number") {
    if (details.added > 0 || details.removed > 0) return { added: details.added, removed: details.removed };
  }
  const diff = typeof details?.diff === "string" ? details.diff : "";
  if (diff) {
    let added = 0;
    let removed = 0;
    for (const line of diff.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) added++;
      else if (line.startsWith("-") && !line.startsWith("---")) removed++;
    }
    if (added > 0 || removed > 0) return { added, removed };
  }
  const oldStr = pickStr(row.args, "oldText", "old_string", "old_str", "Target");
  const newStr = pickStr(row.args, "newText", "new_string", "new_str", "content", "Replacement", "Content");
  if (oldStr || newStr) {
    const oldLines = oldStr ? oldStr.split("\n").length : 0;
    const newLines = newStr ? newStr.split("\n").length : 0;
    if (oldLines > 0 || newLines > 0) return { added: newLines, removed: oldLines };
  }
  return undefined;
}

const diffStatsCache = new WeakMap<ToolRow, DiffStats | undefined>();

/** Extracts `+added / -removed` line counts from a tool's unified diff or old/new text arguments. */
export function extractDiffStats(row: ToolRow): DiffStats | undefined {
  if (diffStatsCache.has(row)) return diffStatsCache.get(row);
  const value = computeDiffStats(row);
  diffStatsCache.set(row, value);
  return value;
}

function sumDiffStats(tools: readonly ToolRow[]): DiffStats | undefined {
  let added = 0;
  let removed = 0;
  for (const tool of tools) {
    const stats = extractDiffStats(tool);
    if (stats) {
      added += stats.added;
      removed += stats.removed;
    }
  }
  return added > 0 || removed > 0 ? { added, removed } : undefined;
}

function humanizeToolName(name: string): string {
  const trimmed = name
    .trim()
    .replace(/^(?:(?:running|run|calling|call|using|use)\s+)?mcp__[^_]+__/i, "")
    .replace(/^(?:(?:running|run|calling|call|using|use)\s+)?mcp_(?:pipi|t3[-_]code)_/i, "")
    .trim();
  if (/\s/.test(trimmed)) return trimmed.replace(/\s*\n\s*/g, " ; ").replace(/\s+/g, " ");
  return trimmed
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim();
}

function oneLineCommand(cmd: string): string {
  return cmd.replace(/\s*\n\s*/g, " ; ").replace(/\s+/g, " ").trim();
}

function compactCommand(cmd: string): string {
  const oneLine = oneLineCommand(cmd);
  return oneLine.length > 88 ? `${oneLine.slice(0, 85)}…` : oneLine;
}

/** A run's automation work said as what it did: "Set up automation Deploys", never "Used automations". */
function describeAutomationCall(row: ToolRow, lang: Lang): ToolPresentation {
  const active = isToolActive(row.status);
  const failed = row.status === "error";
  const args = row.args ?? {};
  const named = normalizeMcpToolName(row.name);
  const action = typeof args.action === "string" ? args.action : named.replace(/^trigger_/, "").replace(/s$/, "");
  const receipt = extractAutomationReceipt(row);
  const name =
    receipt?.name ||
    pickStr(args, "name") ||
    pickStr(args, "trigger", "id") ||
    "";
  const verb =
    action === "create"
      ? active
        ? trFor(lang, "Setting up automation", "正在创建自动化")
        : failed
          ? trFor(lang, "Could not set up automation", "创建自动化失败")
          : trFor(lang, "Set up automation", "已创建自动化")
      : action === "update"
        ? active
          ? trFor(lang, "Updating automation", "正在更新自动化")
          : failed
            ? trFor(lang, "Could not update automation", "更新自动化失败")
            : trFor(lang, "Updated automation", "已更新自动化")
        : action === "delete"
          ? active
            ? trFor(lang, "Removing automation", "正在删除自动化")
            : failed
              ? trFor(lang, "Could not remove automation", "删除自动化失败")
              : trFor(lang, "Removed automation", "已删除自动化")
          : action === "test"
            ? active
              ? trFor(lang, "Testing automation", "正在测试自动化")
              : failed
                ? trFor(lang, "Automation test failed", "自动化测试失败")
                : trFor(lang, "Tested automation", "已测试自动化")
            : action === "events" || action === "event"
              ? active
                ? trFor(lang, "Reading automation events", "正在读取自动化事件")
                : trFor(lang, "Read automation events", "读取自动化事件")
              : action === "help"
                ? trFor(lang, "Reading automation help", "正在读取自动化帮助")
                : active
                  ? trFor(lang, "Reading automations", "正在读取自动化")
                  : trFor(lang, "Read automations", "读取自动化");
  return { category: "agent", icon: "eye", verb, target: name ? compactCommand(name) : "", meta: "", monoTarget: false };
}

/** Rich localized description of a single tool call: always includes an explicit action verb + target. */
export function describeToolCall(row: ToolRow, lang: Lang): ToolPresentation {
  const zh = lang === "zh";
  const active = isToolActive(row.status);
  const failed = row.status === "error";
  const { category, subkind, icon } = classifyTool(row.name);
  const args = row.args ?? {};

  if (isAutomationTool(row.name)) return describeAutomationCall(row, lang);

  switch (category) {
    case "read": {
      const rawPath = pickStr(args, "path", "Path", "file_path", "filePath", "file", "target_file");
      const offset = pickNum(args, "offset", "start_line", "startLine", "StartLine");
      const limit = pickNum(args, "limit", "end_line", "endLine", "EndLine");
      let range = "";
      if (offset !== undefined && limit !== undefined) {
        const end = rawPath && ("end_line" in args || "endLine" in args || "EndLine" in args) ? limit : offset + limit - 1;
        range = `L${offset}–${Math.max(offset, end)}`;
      } else if (offset !== undefined) {
        range = `L${offset}+`;
      }
      const verb = active ? (trFor(lang, "Reading", "正在读取")) : failed ? (trFor(lang, "Failed to read", "读取失败")) : trFor(lang, "Read", "读取");
      return {
        category,
        icon,
        verb,
        target: shortFileTarget(rawPath) || (trFor(lang, "file", "文件")),
        meta: range,
        monoTarget: Boolean(rawPath),
      };
    }

    case "edit": {
      const rawPath = pickStr(args, "path", "Path", "file_path", "filePath", "file", "target_file");
      const verb = active ? (trFor(lang, "Updating", "正在更新")) : failed ? (trFor(lang, "Failed to update", "更新失败")) : trFor(lang, "Updated", "更新");
      return {
        category,
        icon,
        verb,
        target: shortFileTarget(rawPath) || (trFor(lang, "file", "文件")),
        meta: "",
        monoTarget: Boolean(rawPath),
        diffStats: extractDiffStats(row),
      };
    }

    case "create": {
      const rawPath = pickStr(args, "path", "Path", "file_path", "filePath", "file", "target_file");
      const verb = active ? (trFor(lang, "Writing", "正在写入")) : failed ? (trFor(lang, "Failed to write", "写入失败")) : trFor(lang, "Wrote", "写入");
      return {
        category,
        icon,
        verb,
        target: shortFileTarget(rawPath) || (trFor(lang, "file", "新文件")),
        meta: "",
        monoTarget: Boolean(rawPath),
        diffStats: extractDiffStats(row),
      };
    }

    case "search": {
      const pattern = pickStr(args, "pattern", "Pattern", "query", "Query", "search", "regex", "glob");
      const scope = shortFileTarget(pickStr(args, "path", "Path", "SearchPath", "SearchDirectory", "dir", "directory", "include", "glob"));
      const isFind = subkind === "find";
      const verb = isFind
        ? active
          ? trFor(lang, "Finding files", "正在查找文件")
          : trFor(lang, "Found files", "查找文件")
        : active
          ? trFor(lang, "Searching", "正在搜索")
          : trFor(lang, "Searched", "搜索");
      return {
        category,
        icon,
        verb,
        target: pattern || (isFind ? (trFor(lang, "files", "文件")) : trFor(lang, "code", "内容")),
        meta: scope && scope !== pattern ? (tfFor(lang, "in {scope}", "于 {scope}", {"scope": scope})) : "",
        monoTarget: Boolean(pattern),
      };
    }

    case "list": {
      const dir = shortFileTarget(pickStr(args, "path", "Path", "DirectoryPath", "dir", "directory"));
      const verb = active ? (trFor(lang, "Listing", "正在查看目录")) : trFor(lang, "Listed", "查看目录");
      return {
        category,
        icon,
        verb,
        target: dir || (trFor(lang, "workspace", "当前目录")),
        meta: "",
        monoTarget: Boolean(dir),
      };
    }

    case "command": {
      const cmd = compactCommand(pickStr(args, "command", "cmd", "CommandLine", "script"));
      const desc = pickStr(args, "description", "toolSummary");
      const verb = active ? (trFor(lang, "Running", "正在运行")) : failed ? (trFor(lang, "Command failed", "命令失败")) : trFor(lang, "Ran", "运行");
      return {
        category,
        icon,
        verb,
        target: cmd || desc || (trFor(lang, "command", "终端命令")),
        meta: cmd && desc ? desc : "",
        monoTarget: Boolean(cmd),
      };
    }

    case "agent": {
      const lower = row.name.replace(/^mcp__[^_]+__/i, "").toLowerCase();
      if (lower === "agents_list" || lower === "sessions_list" || lower === "session_read") {
        return {
          category,
          icon,
          verb: active ? (trFor(lang, "Reading sessions", "正在查看会话")) : trFor(lang, "Read sessions", "已查看会话"),
          target: lower === "agents_list" ? (trFor(lang, "available agents", "可用智能体与模型")) : pickStr(args, "session", "sessionId", "id") || (trFor(lang, "the session tree", "会话树")),
          meta: "",
          monoTarget: false,
        };
      }
      if (lower === "session_send") {
        return {
          category,
          icon,
          verb: active ? (trFor(lang, "Messaging session", "正在发送消息")) : failed ? (trFor(lang, "Message failed", "发送失败")) : trFor(lang, "Messaged session", "已发送至会话"),
          target: pickStr(args, "session", "sessionId", "id") || (trFor(lang, "session", "会话")),
          meta: "",
          monoTarget: true,
        };
      }
      if (lower === "session_stop") {
        return {
          category,
          icon,
          verb: active ? (trFor(lang, "Stopping session", "正在停止会话")) : failed ? (trFor(lang, "Stop failed", "停止失败")) : trFor(lang, "Stopped session", "已停止会话"),
          target: pickStr(args, "session", "sessionId", "id") || (trFor(lang, "session", "会话")),
          meta: "",
          monoTarget: true,
        };
      }
      const agent = pickStr(args, "agent", "agentId", "subagent_type", "TypeName");
      const title = pickStr(args, "title", "description", "Role", "task", "prompt", "message");
      const isStart = lower === "session_start";
      const verb = isStart
        ? active
          ? trFor(lang, "Starting session", "正在启动子会话")
          : failed
            ? trFor(lang, "Session failed", "子会话启动失败")
            : trFor(lang, "Started session", "已启动子会话")
        : active
          ? trFor(lang, "Running subtask", "正在委派子任务")
          : failed
            ? trFor(lang, "Subtask failed", "子任务失败")
            : trFor(lang, "Subtask", "完成子任务");
      return {
        category,
        icon,
        verb,
        target: title || agent || (trFor(lang, "sub-agent", "协同智能体")),
        meta: title && agent ? agent : "",
        monoTarget: false,
      };
    }

    case "web": {
      const query = pickStr(args, "query", "Query", "url", "Url", "q", "prompt");
      const isFetch = subkind === "fetch";
      const verb = isFetch
        ? active
          ? trFor(lang, "Reading page", "正在读取网页")
          : trFor(lang, "Read page", "读取网页")
        : active
          ? trFor(lang, "Searching web", "正在搜索网页")
          : trFor(lang, "Searched web", "搜索网页");
      return {
        category,
        icon,
        verb,
        target: query || (trFor(lang, "web", "网页内容")),
        meta: "",
        monoTarget: isFetch && query.startsWith("http"),
      };
    }

    case "todo": {
      const verb = active ? (trFor(lang, "Updating plan", "正在更新计划")) : trFor(lang, "Updated plan", "更新计划");
      return {
        category,
        icon,
        verb,
        target: pickStr(args, "title", "summary") || "TODO",
        meta: "",
        monoTarget: false,
      };
    }

    case "present": {
      const files = Array.isArray(args.files) ? args.files : [];
      const firstEntry = files[0];
      const firstPath =
        typeof firstEntry === "string"
          ? firstEntry
          : firstEntry && typeof firstEntry === "object"
            ? pickStr(firstEntry as Record<string, unknown>, "title", "path")
            : pickStr(args, "title", "path");
      const count = files.length;
      const target =
        count > 1
          ? tfFor(lang, "{count} files", "{count} 个文件", {"count": count})
          : firstPath
            ? shortFileTarget(firstPath)
            : trFor(lang, "files", "文件");
      const verb = active ? (trFor(lang, "Presenting", "正在展示")) : failed ? (trFor(lang, "Present failed", "展示失败")) : trFor(lang, "Presented", "已展示");
      return {
        category,
        icon,
        verb,
        target,
        meta: count > 1 && firstPath ? shortFileTarget(firstPath) : "",
        monoTarget: count <= 1 && Boolean(firstPath) && firstPath.includes("/"),
      };
    }

    case "ask": {
      const questions = Array.isArray(args.questions) ? args.questions : [];
      const firstQ = questions[0] && typeof questions[0] === "object" ? pickStr(questions[0] as Record<string, unknown>, "question", "title", "prompt") : "";
      // A title-named row ("Asked user Which color?") carries the question in
      // its name when the arguments do not.
      const titled = /^(?:asked|asking)\s+user\s+/i.exec(row.name.trim());
      const target = firstQ || pickStr(args, "question", "prompt", "message", "title") || (titled ? row.name.trim().slice(titled[0].length).trim() : "");
      const verb = active ? (trFor(lang, "Asking", "正在提问")) : failed ? (trFor(lang, "Skipped question", "提问已跳过")) : trFor(lang, "Asked", "已提问");
      return {
        category,
        icon,
        verb,
        target: target ? compactCommand(target) : "",
        meta: questions.length > 1 ? (tfFor(lang, "{questions} questions", "{questions} 个问题", {"questions": questions.length})) : "",
        monoTarget: false,
      };
    }

    default: {
      const label = humanizeToolName(row.name) || (trFor(lang, "tool", "工具"));
      const target = pickStr(args, "path", "file_path", "command", "query", "pattern", "url", "title", "name", "description");
      const shown = target ? (target.includes("/") ? shortFileTarget(target) : compactCommand(target)) : "";
      // An ACP harness names a call by its title ("Search for 'veil|fold'"): the
      // title is what the row reads, and truncates as a target does.
      if (/\s/.test(row.name.trim())) {
        return {
          category,
          icon,
          verb: active ? (trFor(lang, "Calling", "正在调用")) : failed ? (trFor(lang, "Failed", "调用失败")) : trFor(lang, "Used", "调用"),
          target: row.name.trim(),
          meta: shown && shown !== "." && !row.name.includes(target) ? shown : "",
          monoTarget: false,
        };
      }
      const verb = active ? (tfFor(lang, "Calling {label}", "正在调用 {label}", {"label": label})) : failed ? (tfFor(lang, "{label} failed", "{label} 失败", {"label": label})) : tfFor(lang, "Used {label}", "调用 {label}", {"label": label});
      return {
        category,
        icon,
        verb,
        target: shown,
        meta: "",
        monoTarget: Boolean(target && (target.includes("/") || target.includes("--"))),
      };
    }
  }
}

// ── Activity & Turn Header Copywriting ───────────────────────────────────────
//
// Process rows: a run of
// steps reads as one quiet line of plain words. While it works the line names
// the one step under way ("Running git status"); once it settled, what was done
// by kind in the order it first happened ("Ran git, Read 3 files"). No icons,
// target lists, timings or counters that tick along with every call.

type SegmentKey = "read" | "list" | "search" | "edit" | "command" | "agent" | "todo" | "present" | "ask" | "other";

const segmentKey = (category: ToolCategory): SegmentKey => (category === "create" ? "edit" : category === "web" ? "search" : category);

const VERBS: Partial<Record<SegmentKey, { running: [string, string]; done: [string, string] }>> = {
  read: { running: ["Reading", "正在读取"], done: ["Read", "已读取"] },
  list: { running: ["Listing", "正在查看"], done: ["Listed", "已查看"] },
  search: { running: ["Searching", "正在搜索"], done: ["Searched", "已搜索"] },
  edit: { running: ["Updating", "正在更新"], done: ["Updated", "已更新"] },
  command: { running: ["Running", "正在运行"], done: ["Ran", "已运行"] },
};

const verbOf = (key: SegmentKey, running: boolean, lang: Lang) => {
  const verbs = VERBS[key];
  if (!verbs) return "";
  const [en, zh] = running ? verbs.running : verbs.done;
  return trFor(lang, en, zh);
};

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const toolPath = (tool: ToolRow) => pickStr(tool.args ?? {}, "path", "Path", "file_path", "filePath", "file", "target_file", "notebook_path");

/** The program a command line runs, for a settled row: `cd x && git status | head` reads as `git`. */
function commandProgram(command: string): string {
  const parts = command
    .split(/&&|\|\||;|\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  const part = parts.find((p) => !/^cd(\s|$)/.test(p)) ?? parts[0] ?? "";
  const tokens = part.split(/\s+/).filter((token) => token && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
  let program = tokens[0] ?? "";
  if (["sudo", "env", "npx", "bunx", "time", "exec"].includes(program) && tokens[1]) program = tokens[1];
  return program ? basename(program.replace(/^["']|["']$/g, "")) : "";
}

function searchTarget(tool: ToolRow): string {
  const pattern = pickStr(tool.args ?? {}, "pattern", "Pattern", "query", "Query", "search", "regex", "glob", "q", "url", "Url").replace(/^\*\*\//, "");
  return pattern ? truncate(pattern, 48) : "";
}

/** One tool call in a line: the verb and what it touched. */
function toolLine(tool: ToolRow, running: boolean, lang: Lang): string {
  const zh = lang === "zh";
  const { category } = classifyTool(tool.name);
  const key = segmentKey(category);
  const verb = verbOf(key, running, lang);
  const args = tool.args ?? {};
  switch (key) {
    case "read":
    case "edit": {
      const path = toolPath(tool);
      return `${verb} ${path ? basename(path) : trFor(lang, "file", "文件")}`;
    }
    case "list": {
      const dir = pickStr(args, "path", "Path", "DirectoryPath", "dir", "directory");
      return `${verb} ${dir && dir !== "." ? basename(dir) : trFor(lang, "current directory", "当前目录")}`;
    }
    case "search": {
      const target = searchTarget(tool);
      return target ? `${verb} ${target}` : verb;
    }
    case "command": {
      const command = pickStr(args, "command", "cmd", "CommandLine", "script");
      if (!command) return running ? trFor(lang, "Running a command", "正在运行命令") : trFor(lang, "Ran a command", "已运行命令");
      return `${verb} ${running ? compactCommand(command) : commandProgram(command) || compactCommand(command)}`;
    }
    case "agent": {
      const lower = tool.name.replace(/^mcp__[^_]+__/i, "").toLowerCase();
      if (lower === "agents_list" || lower === "sessions_list" || lower === "session_read") {
        return running ? (trFor(lang, "Reading sessions", "正在查看会话")) : trFor(lang, "Read sessions", "已查看会话");
      }
      if (lower === "session_send") {
        const target = pickStr(args, "session", "sessionId", "id");
        return running
          ? tfFor(lang, "Messaging {session}", "正在向 {session} 发送消息", {"session": target || trFor(lang, "session", "会话")})
          : tfFor(lang, "Messaged {session}", "已向 {session} 发送消息", {"session": target || trFor(lang, "session", "会话")});
      }
      if (lower === "session_stop") {
        const target = pickStr(args, "session", "sessionId", "id");
        return running
          ? tfFor(lang, "Stopping {session}", "正在停止 {session}", {"session": target || trFor(lang, "session", "会话")})
          : tfFor(lang, "Stopped {session}", "已停止 {session}", {"session": target || trFor(lang, "session", "会话")});
      }
      const title = pickStr(args, "title", "description", "Role", "name", "task", "message", "agent", "agentId", "subagent_type");
      if (lower === "session_start") {
        const suffix = title ? ` ${truncate(title, 48)}` : "";
        return running ? (tfFor(lang, "Starting session{suffix}", "正在启动子会话{suffix}", {"suffix": suffix})) : tfFor(lang, "Started session{suffix}", "已启动子会话{suffix}", {"suffix": suffix});
      }
      return title ? (tfFor(lang, "Subtask {title}", "子任务 {title}", {"title": truncate(title, 48)})) : trFor(lang, "Subtask", "子任务");
    }
    case "todo":
      return running ? trFor(lang, "Updating plan", "正在更新计划") : trFor(lang, "Updated plan", "已更新计划");
    case "present": {
      const files = Array.isArray(args.files) ? args.files : [];
      const firstEntry = files[0];
      const firstPath =
        typeof firstEntry === "string"
          ? firstEntry
          : firstEntry && typeof firstEntry === "object"
            ? pickStr(firstEntry as Record<string, unknown>, "title", "path")
            : pickStr(args, "title", "path");
      const verb = running ? (trFor(lang, "Presenting", "正在展示")) : trFor(lang, "Presented", "已展示");
      if (files.length > 1) return tfFor(lang, "{verb} {files} files", "{verb} {files} 个文件", {"verb": verb, "files": files.length});
      return firstPath ? `${verb} ${basename(firstPath)}` : tfFor(lang, "{verb} files", "{verb}文件", {"verb": verb});
    }
    case "ask":
      return running ? trFor(lang, "Asking a question", "正在提问") : trFor(lang, "Asked a question", "已提问");

    default: {
      const name = humanizeToolName(tool.name) || (trFor(lang, "tool", "工具"));
      const label = /\s/.test(tool.name.trim()) ? name : name[0].toUpperCase() + name.slice(1);
      return running ? (tfFor(lang, "Running {label}", "正在运行 {label}", {"label": label})) : label;
    }
  }
}

/** A kind of step the run took, settled: the call itself when there was one, else how many. */
function segmentLine(key: SegmentKey, tools: ToolRow[], lang: Lang): string {
  const zh = lang === "zh";
  const verb = verbOf(key, false, lang);
  const unique = (values: string[]) => [...new Set(values.filter(Boolean))];
  switch (key) {
    case "read":
    case "edit": {
      const paths = unique(tools.map(toolPath));
      const count = paths.length || tools.length;
      if (count === 1) return toolLine(tools[0], false, lang);
      return tfFor(lang, "{verb} {count} files", "{verb} {count} 个文件", {"verb": verb, "count": count});
    }
    case "list": {
      if (tools.length === 1) return toolLine(tools[0], false, lang);
      return tfFor(lang, "{verb} {tools} directories", "{verb} {tools} 个目录", {"verb": verb, "tools": tools.length});
    }
    case "search":
      if (tools.length === 1) return toolLine(tools[0], false, lang);
      return tfFor(lang, "{verb} {tools} times", "{verb} {tools} 次", {"verb": verb, "tools": tools.length});
    case "command": {
      if (tools.length === 1) return toolLine(tools[0], false, lang);
      return tfFor(lang, "{verb} {tools} commands", "{verb} {tools} 条命令", {"verb": verb, "tools": tools.length});
    }
    case "agent":
      if (tools.length === 1) return toolLine(tools[0], false, lang);
      return tfFor(lang, "Ran {tools} subtasks", "已完成 {tools} 个子任务", {"tools": tools.length});
    case "todo":
      return toolLine(tools[0], false, lang);
    case "present": {
      if (tools.length === 1) return toolLine(tools[0], false, lang);
      return tfFor(lang, "Presented {tools} sets", "已展示 {tools} 组文件", {"tools": tools.length});
    }
    case "ask":
      return toolLine(tools[0], false, lang);

    default: {
      const names = unique(tools.map((tool) => humanizeToolName(tool.name)));
      if (names.length <= 1) return toolLine(tools[0], false, lang);
      return tfFor(lang, "Used {names} tools", "已调用 {names} 项工具", {"names": names.length});
    }
  }
}

/** Picks the steady step representing a running group: oldest active foreground tool
 * (so parallel bursts stay monotonic forward instead of reversing as calls finish),
 * else active reasoning, else a background tool, else the last step. */
export function selectActiveStep(all: readonly ProcessStep[]): ProcessStep | undefined {
  // A call not named yet says nothing: the line stays on the step before it.
  const steps = all.filter((step) => !isUnnamedCall(step));
  for (const step of steps) {
    if (step.kind === "tool" && !step.background && isToolActive(step.status)) return step;
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.kind === "thinking" && step.streaming) return step;
  }
  for (const step of steps) {
    if (step.kind === "tool" && step.background && isToolActive(step.status)) return step;
  }
  return steps[steps.length - 1];
}

/** The step a running group is on: the active foreground call, reasoning under way, or the last call. */
function currentLine(all: readonly ProcessStep[], lang: Lang): string {
  const zh = lang === "zh";
  const step = selectActiveStep(all);
  if (!step || step.kind === "thinking") return trFor(lang, "Thinking", "正在思考");
  return toolLine(step, isToolActive(step.status), lang);
}

/** Compact summary of settled tool calls by kind, in first-seen order ("Ran git, Read 3 files"). */
export function describeToolsSummary(tools: readonly ToolRow[], lang: Lang): string {
  if (tools.length === 0) return "";
  const zh = lang === "zh";
  const groups = new Map<SegmentKey, ToolRow[]>();
  for (const tool of tools) {
    const key = segmentKey(classifyTool(tool.name).category);
    groups.set(key, [...(groups.get(key) ?? []), tool]);
  }
  return [...groups].map(([key, list]) => segmentLine(key, list, lang)).join(trFor(lang, ", ", "，"));
}

/** The line of a grouped process run: the step under way while it works, what it did by kind once settled. */
export function describeActivity(row: ActivityRow, lang: Lang): string {
  const zh = lang === "zh";
  if (row.running) return currentLine(row.steps, lang);
  if (row.tools.length === 0) return trFor(lang, "View reasoning", "查看思考过程");
  return describeToolsSummary(row.tools, lang);
}

/** Single-line snippet from reasoning text for collapsed previews. */
export function reasoningPreview(text: string, maxLen = 76): string {
  const line = text
    .split("\n")
    .map((s) => s.replace(/^[#>*\-\s`]+/, "").trim())
    .find((s) => s.length > 0);
  if (!line) return "";
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

/** Label for an individual Thinking row: never empty! */
export function thinkingLabel(row: Extract<Row, { kind: "thinking" }>, lang: Lang): string {
  const zh = lang === "zh";
  if (row.streaming) return trFor(lang, "Thinking", "正在思考");
  if (row.redacted && !row.text.trim()) return trFor(lang, "Redacted reasoning", "加密思考过程");
  return trFor(lang, "View reasoning", "查看思考过程");
}

/** What a turn's header says: that it works, or how long it took. */
export function describeTurn(row: TurnHeaderRow, lang: Lang): string {
  if (row.running) return trFor(lang, "Working", "正在处理");
  if (row.durationMs === undefined) return trFor(lang, "Activity log", "过程记录");
  if (row.durationMs < 1000) return trFor(lang, "Finished in under 1 second", "用时不到 1 秒");
  return tfFor(lang, "Finished in {duration}", "用时 {duration}", { duration: spokenDuration(row.durationMs, lang) });
}

/**
 * A turn's length in words, as the header says it: "48 seconds", "1 minute 57 seconds", "1 小时 3 分".
 * Whole seconds gone, as the live timer counts them (`elapsedSeconds`): a turn
 * that read "Working 13s" ends "Finished in 13 seconds", never a second more.
 */
export function spokenDuration(ms: number, lang: Lang | boolean): string {
  const code: Lang = typeof lang === "boolean" ? (lang ? "zh" : "en") : lang;
  const total = Math.max(1, elapsedSeconds(ms));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const unit = (n: number, one: string, other: string, zh: string) => tpFor(code, n, one, other, zh);
  const parts = hours > 0
    ? [unit(hours, "{count} hour", "{count} hours", "{count} 小时"), minutes > 0 ? unit(minutes, "{count} minute", "{count} minutes", "{count} 分") : ""]
    : [minutes > 0 ? unit(minutes, "{count} minute", "{count} minutes", "{count} 分") : "", seconds > 0 || minutes === 0 ? unit(seconds, "{count} second", "{count} seconds", "{count} 秒") : ""];
  return parts.filter(Boolean).join(" ");
}

/** How many whole seconds `ms` is: what the live timer shows, and what the turn's final figure is counted in. */
export const elapsedSeconds = (ms: number) => Math.floor(Math.max(0, ms) / 1000);

/** The step a folded running turn is on, in a line. */
export function describeActiveStep(step: NonNullable<TurnHeaderRow["activeStep"]>, lang: Lang): string {
  if (step.kind === "thinking") return thinkingLabel(step, lang);
  return toolLine(step, isToolActive(step.status), lang);
}

/** The step Pip names in its compact status card: long shell scripts reduce to the program being run. */
export function describePipActiveStep(step: NonNullable<TurnHeaderRow["activeStep"]>, lang: Lang): string {
  if (step.kind === "tool" && isToolActive(step.status) && classifyTool(step.name).category === "command") {
    const command = pickStr(step.args ?? {}, "command", "cmd", "CommandLine", "script");
    if (command) {
      const zh = lang === "zh";
      const oneLine = oneLineCommand(command);
      const verb = verbOf("command", true, lang);
      if (oneLine.length <= 40) return `${verb} ${oneLine}`;
      const program = commandProgram(command);
      if (program) return `${verb} ${program}`;
    }
  }
  return describeActiveStep(step, lang);
}

// ── Projection ───────────────────────────────────────────────────────────────

type TurnRow = Extract<Row, { kind: "thinking" | "text" | "media" | "persona-card" | "automation-receipt" }> | ToolRow;

const isTurnRow = (row: Row): row is TurnRow =>
  row.kind === "thinking" ||
  row.kind === "tool" ||
  row.kind === "text" ||
  row.kind === "media" ||
  row.kind === "persona-card" ||
  row.kind === "automation-receipt";

const noopReplyText = (text: string) => /^`*\s*<pipi-noop\s*\/?>\s*`*$/i.test(stripInvisibleNoise(text).trim());
const emptyDeliveryShell = (row: Row) => row.kind === "delivery" && !row.text.trim() && !(row.attachments?.length);

function hasVisibleReplyAfter(rows: readonly Row[], index: number): boolean {
  for (let at = index + 1; at < rows.length; at++) {
    const row = rows[at];
    if (!isTurnRow(row)) break;
    if (row.kind === "text" && row.text.trim() && !noopReplyText(row.text)) return true;
    if (row.kind === "media" && row.items.length > 0) return true;
    if (row.kind === "persona-card" || row.kind === "automation-receipt") return true;
  }
  return false;
}

const hideEmptyDeliveryShell = (rows: readonly Row[], index: number) => emptyDeliveryShell(rows[index]) && !hasVisibleReplyAfter(rows, index);

function emptyDeliveryWakeBefore(rows: readonly Row[], index: number): boolean {
  let at = index - 1;
  while (at >= 0 && isTurnRow(rows[at])) at--;
  return at >= 0 && emptyDeliveryShell(rows[at]);
}

type MediaSurfaceSource = "direct" | "tool" | "auto";
type PersonaCardSurfaceSource = "direct" | "tool";
type AutomationReceiptSurfaceSource = "direct" | "tool";

interface MediaSurfaceCandidate {
  row: MediaDisplayRow;
  source: MediaSurfaceSource;
}

interface PersonaCardSurfaceCandidate {
  row: PersonaCardDisplayRow;
  source: PersonaCardSurfaceSource;
}

interface AutomationReceiptSurfaceCandidate {
  row: AutomationReceiptDisplayRow;
  source: AutomationReceiptSurfaceSource;
}

type PersonaTimelineItem =
  | { kind: "text"; row: DisplayTextRow }
  | { kind: "media"; candidate: MediaSurfaceCandidate }
  | { kind: "persona-card"; candidate: PersonaCardSurfaceCandidate }
  | { kind: "automation-receipt"; candidate: AutomationReceiptSurfaceCandidate };

function activityOf(steps: ProcessStep[]): ActivityRow {
  const tools = steps.filter((step): step is ToolRow => step.kind === "tool");
  let durationMs: number | undefined;
  for (const step of steps) if (step.durationMs !== undefined) durationMs = (durationMs ?? 0) + step.durationMs;
  return {
    kind: "activity",
    // Named by its first step whether it holds one or several, so the row is not replaced when steps join it.
    id: `act:${steps[0].id}`,
    steps,
    tools,
    running: steps.some((step) => (step.kind === "tool" ? isToolActive(step.status) : step.streaming)),
    hasError: tools.some((tool) => tool.status === "error"),
    durationMs,
    diffStats: sumDiffStats(tools),
  };
}

/** Who says whether a turn's process shows. None given, the defaults stand: open while it works, folded once over. */
export interface TurnFolds {
  /** The reader's own say on a turn, once they pressed its header: it holds from then on. */
  chosen?: (id: string) => boolean | undefined;
  /** Their say on the work, by the turn they pressed while the run was on it: whether the work shows as it goes on. */
  said?: (id: string) => boolean | undefined;
  /** A turn the reader said nothing on: shown while the run is still `working` on it, folded once it is over. */
  byDefault?: (id: string, working: boolean, hasDetails: boolean) => boolean;
  /** Keeps a closing turn's process rows in the projection until its collapse animation settles. */
  keepMounted?: (id: string) => boolean;
}

interface MediaCacheEntry<T> {
  cwd?: string;
  home?: string;
  value: T;
}

/**
 * Media extraction is pure for an immutable transcript row, but the projection
 * asks it of every settled row on every streaming delta. Keying it by the row
 * object keeps repeated projections O(changed rows) without risking stale data:
 * a row whose content changes is a different object, and workspace context is
 * part of the cache entry.
 */
const presentedMediaCache = new WeakMap<ToolRow, MediaCacheEntry<ReturnType<typeof extractPresentedMedia>>>();
const toolResultMediaCache = new WeakMap<ToolRow, MediaCacheEntry<MediaItem[]>>();
const markdownMediaCache = new WeakMap<DisplayTextRow, MediaCacheEntry<Set<string>>>();

function cachedPresentedMedia(row: ToolRow, cwd?: string, home?: string) {
  const hit = presentedMediaCache.get(row);
  if (hit && hit.cwd === cwd && hit.home === home) return hit.value;
  const value = extractPresentedMedia(row, cwd, home);
  presentedMediaCache.set(row, { cwd, home, value });
  return value;
}

function cachedAutoToolMedia(row: ToolRow, cwd?: string, home?: string) {
  const hit = toolResultMediaCache.get(row);
  if (hit && hit.cwd === cwd && hit.home === home) return hit.value;
  const value = extractToolResultMedia(row, cwd, home).filter(({ kind }) => kind === "image" || kind === "video" || kind === "audio");
  toolResultMediaCache.set(row, { cwd, home, value });
  return value;
}

function cachedMarkdownMediaPaths(row: DisplayTextRow, cwd?: string, home?: string) {
  const hit = markdownMediaCache.get(row);
  if (hit && hit.cwd === cwd && hit.home === home) return hit.value;
  const value = extractMarkdownMediaPaths(row.text, cwd, home);
  markdownMediaCache.set(row, { cwd, home, value });
  return value;
}

function mediaItemKey(item: MediaItem): string | undefined {
  if (item.path) return `path:${item.path}`;
  if (item.remoteUrl) return `url:${item.remoteUrl}`;
  if (item.data) return `data:${item.mimeType ?? ""}:${item.data.slice(0, 64)}:${item.data.length}`;
  return undefined;
}

/**
 * Folds runs of directly adjacent deliveries or trigger events on the same local
 * calendar day into quiet aggregate rows. A lone row keeps its original row
 * untouched; two or more share one stable row with the first item's own id, so
 * subsequent quiet wakes grow the row in place without bridging across days.
 */
function aggregateQuietWakeRows(rows: readonly DisplayRow[]): DisplayRow[] {
  const out: DisplayRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (row.kind !== "delivery" && row.kind !== "event") {
      out.push(row);
      i++;
      continue;
    }
    const kind = row.kind;
    let lastValidAt: number | undefined;
    const start = i;
    while (i < rows.length && rows[i].kind === kind) {
      const cur = rows[i] as Extract<Row, { kind: "delivery" | "event" }>;
      const curAt = validTimestamp(cur.at);
      if (curAt !== undefined && lastValidAt !== undefined && !isSameLocalDay(lastValidAt, curAt)) {
        break;
      }
      if (curAt !== undefined) lastValidAt = curAt;
      i++;
    }
    if (i - start === 1) {
      out.push(rows[start]);
    } else if (kind === "delivery") {
      const items = rows.slice(start, i) as Extract<Row, { kind: "delivery" }>[];
      out.push({ kind: "delivery-group", id: items[0].id, items });
    } else {
      const items = rows.slice(start, i) as Extract<Row, { kind: "event" }>[];
      out.push({ kind: "event-group", id: items[0].id, items });
    }
  }
  return out;
}


/** True for the machine envelope that carries a group message into a member session. */
export function isGroupTurnPrompt(text: string | undefined): boolean {
  const body = String(text ?? "").trimStart();
  return body.startsWith("<pipi-group ") || body.startsWith("<pipi-group>") || /^\[Group: [^\n]+ \(id: g_[^)]+\) \| Members: /.test(body);
}

/**
 * Group turns are orchestration input to a member, not 1:1 conversation. In a
 * Super Agent's own timeline they vanish whole: the prompt bubble and every
 * reply/step it caused until the member's next non-group user message.
 */
export function filterGroupTurnRows(rows: readonly Row[], persona = false): readonly Row[] {
  if (!persona) return rows;
  let hiding = false;
  let changed = false;
  const out: Row[] = [];
  for (const row of rows) {
    if (row.kind === "user") {
      hiding = isGroupTurnPrompt(row.text);
      if (hiding) {
        changed = true;
        continue;
      }
      out.push(row);
      continue;
    }
    if (hiding) {
      changed = true;
      continue;
    }
    out.push(row);
  }
  return changed ? out : rows;
}

/**
 * Projects the transcript's flat rows into the rows the chat shows.
 *
 * A turn's process shows as the reader left it (`folds.chosen`), else by
 * default: open while the run is on it, folded once it is over.
 */
export function buildDisplayRows(
  rows: readonly Row[],
  sessionRunning = false,
  folds: TurnFolds = {},
  /** Filled with the turn each shown process row belongs to, by row id, when given. */
  processOf?: Map<string, string>,
  context?: { cwd?: string; home?: string; persona?: boolean; lang?: Lang },
  projection?: { initialHushed?: boolean; skipPostprocess?: boolean; protocolWake?: boolean },
): DisplayRow[] {
  const persona = context?.persona === true;
  if (persona) rows = filterGroupTurnRows(rows, true);
  const lang: Lang = context?.lang ?? "en";
  const out: DisplayRow[] = [];
  /**
   * Whether every row from an index to the end is a queued user bubble. The
   * running-turn test asks this suffix question once per turn; building the
   * suffix answer once keeps a long conversation O(rows) instead of slicing
   * the rest of the transcript for every turn on every streaming delta.
   */
  let onlyQueuedUsersFrom: boolean[] | undefined;
  if (sessionRunning) {
    onlyQueuedUsersFrom = new Array<boolean>(rows.length + 1);
    let onlyQueuedUsers = true;
    onlyQueuedUsersFrom[rows.length] = true;
    for (let at = rows.length - 1; at >= 0; at--) {
      const rest = rows[at];
      onlyQueuedUsers = onlyQueuedUsers && rest.kind === "user" && Boolean(rest.queued);
      onlyQueuedUsersFrom[at] = onlyQueuedUsers;
    }
  }
  /** The reader folded the work the next turn carries on. */
  let hushed = projection?.initialHushed === true;
  let deliveryWake = projection?.protocolWake === true;
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (!isTurnRow(row)) {
      if (!hideEmptyDeliveryShell(rows, i)) out.push(row);
      deliveryWake = row.kind === "delivery" || row.kind === "event";
      i++;
      continue;
    }

    const protocolWake = deliveryWake;
    const first = row;
    const process: DisplayRow[] = [];
    const answer: DisplayTextRow[] = [];
    const mediaCandidates: MediaSurfaceCandidate[] = [];
    const personaCardCandidates: PersonaCardSurfaceCandidate[] = [];
    const automationReceiptCandidates: AutomationReceiptSurfaceCandidate[] = [];
    const personaTimeline: PersonaTimelineItem[] = [];
    const turnTools: ToolRow[] = [];
    const turnSteps: ProcessStep[] = [];
    let steps: ProcessStep[] = [];
    let backgroundStep: ToolRow | undefined;
    let hiddenNoopRows = 0;
    let hiddenNoopFinal = false;
    let totalTurnMs = first.turnMs;
    let tailClosed = first.turnMs !== undefined;
    let endTs = validTimestamp(first.at);
    const flushSteps = () => {
      // A run of steps that is only a call not named yet has nothing to say: its row waits for the name.
      if (steps.length && !steps.every(isUnnamedCall)) process.push(activityOf(steps));
      steps = [];
    };
    for (; i < rows.length; i++) {
      const cur = rows[i];
      if (!isTurnRow(cur)) break;
      const curAt = validTimestamp(cur.at);
      if (curAt !== undefined) endTs = curAt;
      // A promptless wake (`turnStart`) opens its own visual turn once the preceding
      // turn has answered; consecutive unanswered slices belong to one continuous wake.
      if (cur !== first && cur.turnStart) {
        if (answer.length > 0 || hiddenNoopFinal) break;
        if (cur.turnMs !== undefined) {
          totalTurnMs = (totalTurnMs ?? 0) + cur.turnMs;
          tailClosed = true;
        } else {
          tailClosed = false;
        }
      }
      if (cur.kind === "media") {
        if (cur.items.length > 0) {
          const mediaRow: MediaDisplayRow = {
            kind: "media",
            id: cur.id,
            ...(cur.title ? { title: cur.title } : {}),
            items: cur.items,
            ...(cur.t0 !== undefined ? { t0: cur.t0 } : {}),
            ...(cur.at !== undefined ? { at: cur.at } : {}),
          };
          const candidate: MediaSurfaceCandidate = { row: mediaRow, source: "direct" };
          mediaCandidates.push(candidate);
          personaTimeline.push({ kind: "media", candidate });
        }
        continue;
      }
      if (cur.kind === "persona-card") {
        const cardRow: PersonaCardDisplayRow = {
          kind: "persona-card",
          id: cur.id,
          card: cur.card,
          ...(cur.t0 !== undefined ? { t0: cur.t0 } : {}),
          ...(cur.at !== undefined ? { at: cur.at } : {}),
        };
        const candidate: PersonaCardSurfaceCandidate = { row: cardRow, source: "direct" };
        personaCardCandidates.push(candidate);
        personaTimeline.push({ kind: "persona-card", candidate });
        continue;
      }
      if (cur.kind === "automation-receipt") {
        const receiptRow: AutomationReceiptDisplayRow = {
          kind: "automation-receipt",
          id: cur.id,
          receipt: cur.receipt,
          ...(cur.t0 !== undefined ? { t0: cur.t0 } : {}),
          ...(cur.at !== undefined ? { at: cur.at } : {}),
        };
        const candidate: AutomationReceiptSurfaceCandidate = { row: receiptRow, source: "direct" };
        automationReceiptCandidates.push(candidate);
        personaTimeline.push({ kind: "automation-receipt", candidate });
        continue;
      }
      if (cur.kind === "tool" || cur.kind === "thinking") {
        steps.push(cur);
        turnSteps.push(cur);
        if (cur.kind === "tool") {
          turnTools.push(cur);
          if (cur.background && isToolActive(cur.status)) backgroundStep = cur;
          if (cur.status === "done") {
            const personaCard = extractCreatedPersona(cur);
            if (personaCard) {
              const cardRow: PersonaCardDisplayRow = { kind: "persona-card", id: `persona:${cur.id}`, card: personaCard };
              const candidate: PersonaCardSurfaceCandidate = { row: cardRow, source: "tool" };
              personaCardCandidates.push(candidate);
              personaTimeline.push({ kind: "persona-card", candidate });
            }
            // The same receipt the daemon already pushed as a block; a conversation recorded
            // before receipts existed has only this echo, and gets one all the same.
            const automationReceipt = extractAutomationReceipt(cur);
            if (automationReceipt) {
              const receiptRow: AutomationReceiptDisplayRow = { kind: "automation-receipt", id: `automation:${cur.id}`, receipt: automationReceipt };
              const candidate: AutomationReceiptSurfaceCandidate = { row: receiptRow, source: "tool" };
              automationReceiptCandidates.push(candidate);
              personaTimeline.push({ kind: "automation-receipt", candidate });
            }
            const presented = cachedPresentedMedia(cur, context?.cwd, context?.home);
            if (presented && presented.items.length > 0) {
              const mediaRow: MediaDisplayRow = {
                kind: "media",
                id: `media:${cur.id}`,
                ...(presented.title ? { title: presented.title } : {}),
                items: presented.items,
              };
              const candidate: MediaSurfaceCandidate = { row: mediaRow, source: "tool" };
              mediaCandidates.push(candidate);
              personaTimeline.push({ kind: "media", candidate });
            } else if (classifyTool(cur.name).category !== "read" && (cur.imageBlocks?.length || cur.resources?.length)) {
              const items = cachedAutoToolMedia(cur, context?.cwd, context?.home);
              if (items.length > 0) {
                const mediaRow: MediaDisplayRow = { kind: "media", id: `media:${cur.id}`, items };
                const candidate: MediaSurfaceCandidate = { row: mediaRow, source: "auto" };
                mediaCandidates.push(candidate);
                personaTimeline.push({ kind: "media", candidate });
              }
            }
          }
        }
        continue;
      }
      // Prose with nothing to read yet (a provider's placeholder) takes no row and breaks no run of steps.
      if (!cur.text.trim()) continue;
      flushSteps();
      if (protocolWake && noopReplyText(cur.text)) {
        hiddenNoopRows++;
        if (cur.final) hiddenNoopFinal = true;
        continue;
      }
      if (!cur.streaming) personaTimeline.push({ kind: "text", row: cur });
      if (cur.final) answer.push(cur);
      else process.push(cur);
    }
    flushSteps();

    const answerPaths = new Set<string>();
    for (const ans of answer) {
      if (ans.kind !== "text") continue;
      for (const p of cachedMarkdownMediaPaths(ans, context?.cwd, context?.home)) answerPaths.add(p);
    }
    const seenKeys = new Set<string>();
    const surfacedMedia: { candidate: MediaSurfaceCandidate; row: MediaDisplayRow }[] = [];
    const surfacedMediaByCandidate = new Map<MediaSurfaceCandidate, MediaDisplayRow>();
    // First-class daemon side-channel `media` rows take priority over tool-echo fallbacks so rich
    // metadata (dimensions/size/exists) wins and duplicate engine echoes are cleanly deduplicated.
    const prioritizedMedia = [
      ...mediaCandidates.filter((candidate) => candidate.source === "direct"),
      ...mediaCandidates.filter((candidate) => candidate.source === "tool"),
      ...mediaCandidates.filter((candidate) => candidate.source === "auto"),
    ];
    for (const candidate of prioritizedMedia) {
      const items = candidate.row.items.filter((item) => {
        if (candidate.source === "auto" && item.path && answerPaths.has(item.path)) return false;
        const key = mediaItemKey(item);
        if (!key) return true;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });
      if (items.length === 0) continue;
      const row: MediaDisplayRow = { ...candidate.row, items };
      surfacedMedia.push({ candidate, row });
      surfacedMediaByCandidate.set(candidate, row);
    }
    const surfacedPersonaCards: { candidate: PersonaCardSurfaceCandidate; row: PersonaCardDisplayRow }[] = [];
    const surfacedPersonaCardsByCandidate = new Map<PersonaCardSurfaceCandidate, PersonaCardDisplayRow>();
    const seenPersonaEvents = new Set<string>();
    const prioritizedPersonaCards = [
      ...personaCardCandidates.filter((candidate) => candidate.source === "direct"),
      ...personaCardCandidates.filter((candidate) => candidate.source === "tool"),
    ];
    for (const candidate of prioritizedPersonaCards) {
      const key = candidate.row.card.eventId || candidate.row.card.sessionId;
      if (seenPersonaEvents.has(key)) continue;
      seenPersonaEvents.add(key);
      surfacedPersonaCards.push({ candidate, row: candidate.row });
      surfacedPersonaCardsByCandidate.set(candidate, candidate.row);
    }
    const surfacedAutomationReceipts: { candidate: AutomationReceiptSurfaceCandidate; row: AutomationReceiptDisplayRow }[] = [];
    const surfacedAutomationReceiptsByCandidate = new Map<AutomationReceiptSurfaceCandidate, AutomationReceiptDisplayRow>();
    const seenReceiptEvents = new Set<string>();
    const seenDirectChanges = new Set<string>();
    const prioritizedAutomationReceipts = [
      ...automationReceiptCandidates.filter((candidate) => candidate.source === "direct"),
      ...automationReceiptCandidates.filter((candidate) => candidate.source === "tool"),
    ];
    for (const candidate of prioritizedAutomationReceipts) {
      const [eventKey, changeKey] = automationReceiptKeys(candidate.row.receipt);
      // The side-channel block and the tool echo are the same chip; so is a tool echo of a
      // change the block already showed. Two real updates keep their own two chips.
      if (seenReceiptEvents.has(eventKey)) continue;
      if (candidate.source === "tool" && seenDirectChanges.has(changeKey)) continue;
      seenReceiptEvents.add(eventKey);
      if (candidate.source === "direct") seenDirectChanges.add(changeKey);
      surfacedAutomationReceipts.push({ candidate, row: candidate.row });
      surfacedAutomationReceiptsByCandidate.set(candidate, candidate.row);
    }

    const answered = answer.length > 0 || hiddenNoopFinal;
    const startTs = validTimestamp(first.t0);
    // The turn the run is on: the last one, with no answer yet, and not closed. A run that
    // stopped or failed closed its turn (`turnMs`): the next run is not that turn going on,
    // though for a moment — the message sent, its row not here yet — it is still the last.
    // Bubbles the queue still holds trail the end but were not sent into the run: they
    // cut nothing short — the turn goes on until their echo lands them among the rows.
    const running = sessionRunning && onlyQueuedUsersFrom![i] && !answered && !tailClosed;
    let durationMs = tailClosed ? totalTurnMs : undefined;
    if (!running && durationMs === undefined && startTs !== undefined && endTs !== undefined && endTs >= startTs) {
      durationMs = endTs - startTs;
    }

    if (hiddenNoopRows > 0 && answer.length === 0 && process.length === 0 && surfacedMedia.length === 0 && surfacedPersonaCards.length === 0 && surfacedAutomationReceipts.length === 0) continue;
    if (persona) {
      // Pip (personal agent) uses non-streaming IM delivery: thinking, tool calls
      // and half-written prose stay off the main stream and surface through the
      // bottom active Pip avatar + click-open status card, while each prose block lands
      // as an SMS bubble once the block itself is complete — never held back until
      // the whole turn ends.
      const id = `turn:${first.id}`;
      const visibleTimeline: (DisplayTextRow | MediaDisplayRow | PersonaCardDisplayRow | AutomationReceiptDisplayRow)[] = [];
      for (const item of personaTimeline) {
        if (item.kind === "text") visibleTimeline.push(item.row);
        else if (item.kind === "automation-receipt") {
          // A receipt is a quiet status line between the bubbles, not a bubble: it takes
          // neither Pip's avatar gutter nor the turn's tail.
          const surfaced = surfacedAutomationReceiptsByCandidate.get(item.candidate);
          if (surfaced) visibleTimeline.push(surfaced);
        } else if (item.kind === "media") {
          const surfaced = surfacedMediaByCandidate.get(item.candidate);
          if (surfaced) visibleTimeline.push(surfaced);
        } else {
          const surfaced = surfacedPersonaCardsByCandidate.get(item.candidate);
          if (surfaced) visibleTimeline.push(surfaced);
        }
      }
      const messages = visibleTimeline.filter((item): item is DisplayTextRow => item.kind === "text");
      const spoken = process.filter((item): item is DisplayTextRow => item.kind === "text" && !item.streaming && item.text.trim().length > 0);
      const spokenIds = new Set(spoken.map((row) => row.id));
      const remainingProcess = process.filter((item) => !spokenIds.has(item.id));

      const hasDetails = remainingProcess.length > 0;
      // A turn with nothing to say takes no row: a run cut short before a word
      // was written leaves no hollow seat behind.
      if (visibleTimeline.length === 0) continue;

      const summary = turnTools.length > 0 ? describeToolsSummary(turnTools, lang) : undefined;
      const replyAt = endTs ?? startTs;
      const turnMeta: PipTurnMeta = {
        turnId: id,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(replyAt !== undefined ? { at: replyAt } : {}),
        hasDetails,
        ...(summary ? { summary } : {}),
      };
      // The process stays out of the stream unless the reader unfolds it from the avatar's status card.
      const open = folds.chosen?.(id) ?? false;
      const copyText = messages.map((m) => m.text).join("\n\n");
      const contentStart = out.length;
      let leadPlaced = false;
      const claimSlot = (): PipRowSlot => {
        const lead = !leadPlaced;
        leadPlaced = true;
        return { lead, tail: false, indent: true, ...(copyText ? { fullText: copyText } : {}), meta: turnMeta };
      };

      for (const item of visibleTimeline) {
        if (item.kind === "text") out.push({ ...item, streaming: false, final: true, pip: claimSlot() });
        else if (item.kind === "automation-receipt") out.push(item);
        else out.push({ ...item, pip: claimSlot() });
      }
      // Anchor Pip's bottom-left avatar + bubble tail on the last text/media bubble of this turn.
      for (let k = out.length - 1; k >= contentStart; k--) {
        const item = out[k];
        if (item.kind === "text" || item.kind === "media" || item.kind === "persona-card") {
          item.pip = { ...item.pip, tail: true };
          break;
        }
      }

      if (hasDetails && (open || folds.keepMounted?.(id))) {
        out.push(...remainingProcess);
        if (processOf) for (const proc of remainingProcess) processOf.set(proc.id, id);
      }
      continue;
    }

    const tail = process[process.length - 1];
    if (running && tail?.kind === "activity") tail.mayGrow = true;
    const activeStep = selectActiveStep(turnSteps);
    const hasDetails = process.length > 0;
    const id = `turn:${first.id}`;
    const chosen = folds.chosen?.(id);
    const working = running && !hushed;
    const open = chosen ?? (folds.byDefault ? folds.byDefault(id, working, hasDetails) : working);
    // A turn cut short is carried on by the one after it (a message sent into the run, a notice in
    // its middle). A reader who folded it while it worked has folded the work: it stays folded as
    // it goes on, until they unfold the turn it is on by then, or it is answered.
    const said = folds.said?.(id);
    hushed = !answered && (said === undefined ? hushed : !said);
    if (hasDetails || running || (durationMs !== undefined && durationMs >= 2000)) {
      out.push({
        kind: "turn",
        id,
        running,
        startedAt: first.t0,
        durationMs,
        open,
        hasDetails,
        // Only a folded running turn shows its step; left out otherwise, the header does not change with every delta.
        activeStep: running && !open ? activeStep : undefined,
        backgroundStep: !running && !open ? backgroundStep : undefined,
        summaryTools: !running && !open && !answered && !backgroundStep && turnTools.length > 0 ? turnTools : undefined,
      });
    }
    if (open || (hasDetails && folds.keepMounted?.(id))) {
      out.push(...process);
      if (processOf) for (const row of process) processOf.set(row.id, id);
    }
    // Hold turn-level deliverables (`present_files` media cards, created persona cards,
    // and automation receipts) until the turn's answer settles or the run ends: while a
    // coding turn is still running (`running === true`, so `answer` is still empty and
    // streaming prose lives in `process`), mounting them after `process` renders finished
    // cards underneath half-streamed text and shoves them downward on every token.
    if (!running) {
      // An automation's line heads the answer that reports it: its tool result always lands
      // before the answer is written, so the answer never moves when it appears.
      out.push(
        ...surfacedAutomationReceipts.map((entry) => entry.row),
        ...answer,
        ...surfacedMedia.map((entry) => entry.row),
        ...surfacedPersonaCards.map((entry) => entry.row),
      );
    }
  }
  if (projection?.skipPostprocess) return out;
  return finishDisplayRows(out, persona, sessionRunning);
}


const TIME_DIVIDER_GAP_MS = 900_000;

function turnRowBoundaryInfo(row: DisplayRow): { id: string; at?: number } | undefined {
  if (row.kind === "turn") return { id: `time:${row.id}`, at: validTimestamp(row.startedAt) };
  if ("pip" in row && row.pip?.lead) {
    const turnId = row.pip.meta?.turnId ?? row.id;
    return {
      id: `time:${turnId}`,
      at: validTimestamp("t0" in row ? row.t0 : undefined) ?? validTimestamp("at" in row ? row.at : undefined) ?? validTimestamp(row.pip.meta?.at),
    };
  }
  if (row.kind === "text" || row.kind === "media" || row.kind === "persona-card" || row.kind === "automation-receipt" || row.kind === "activity" || row.kind === "thinking") {
    return {
      id: `time:turn:${row.id}`,
      at: validTimestamp("t0" in row ? row.t0 : undefined) ?? validTimestamp("at" in row ? row.at : undefined),
    };
  }
  return undefined;
}

function withAfterTime(row: DisplayRow): DisplayRow {
  if ("pip" in row && row.pip) {
    return { ...row, pip: { ...row.pip, afterTime: true } };
  }
  if (
    row.kind === "user" ||
    row.kind === "turn" ||
    row.kind === "text" ||
    row.kind === "media" ||
    row.kind === "persona-card" ||
    row.kind === "automation-receipt" ||
    row.kind === "delivery" ||
    row.kind === "delivery-group" ||
    row.kind === "event" ||
    row.kind === "event-group"
  ) {
    return { ...row, afterTime: true };
  }
  return row;
}

/**
 * Inserts Apple Messages centered time dividers strictly at turn boundaries:
 * before the first timestamped turn, across calendar day boundaries, or >= 15 min
 * after the previous timestamped turn. Never splits a turn's header from its
 * reply or consecutive Pip bubbles within the same turn.
 */
function insertTimeDividers(display: DisplayRow[]): DisplayRow[] {
  const result: DisplayRow[] = [];
  let prevTurnTs: number | undefined;
  let sawPromptInTurn = false;
  let inAssistantTurn = false;
  let curTurnHadHeader = false;

  const maybeEmitDivider = (targetRow: DisplayRow, id: string, at: number | undefined): DisplayRow => {
    if (at === undefined) return targetRow;
    const sameDay = prevTurnTs !== undefined && isSameLocalDay(at, prevTurnTs);
    const shouldInsert = prevTurnTs === undefined || !sameDay || at - prevTurnTs >= TIME_DIVIDER_GAP_MS;
    prevTurnTs = at;
    if (!shouldInsert) return targetRow;
    result.push({ kind: "time", id, at, sameDayOmitDay: sameDay });
    return withAfterTime(targetRow);
  };

  for (const row of display) {
    if (row.kind === "user") {
      sawPromptInTurn = true;
      inAssistantTurn = false;
      curTurnHadHeader = false;
      result.push(maybeEmitDivider(row, `time:${row.id}`, validTimestamp(row.at)));
      continue;
    }
    if (row.kind === "delivery" || row.kind === "event") {
      sawPromptInTurn = true;
      inAssistantTurn = false;
      curTurnHadHeader = false;
      result.push(maybeEmitDivider(row, `time:${row.id}`, validTimestamp(row.at)));
      continue;
    }
    if (row.kind === "delivery-group" || row.kind === "event-group") {
      sawPromptInTurn = true;
      inAssistantTurn = false;
      curTurnHadHeader = false;
      let firstValidAt: number | undefined;
      let lastValidAt: number | undefined;
      for (const item of row.items) {
        const ts = validTimestamp(item.at);
        if (ts !== undefined) {
          if (firstValidAt === undefined) firstValidAt = ts;
          lastValidAt = ts;
        }
      }
      result.push(maybeEmitDivider(row, `time:${row.id}`, firstValidAt));
      if (firstValidAt !== undefined && lastValidAt !== undefined) {
        prevTurnTs = lastValidAt;
      }
      continue;
    }
    if (row.kind === "bash" || row.kind === "notice" || row.kind === "summary") {
      inAssistantTurn = false;
      curTurnHadHeader = false;
      result.push(row);
      continue;
    }
    const isPipRow = "pip" in row && Boolean(row.pip);
    const isNewLeader =
      row.kind === "turn" ||
      Boolean("pip" in row && row.pip?.lead) ||
      (!curTurnHadHeader && "turnStart" in row && Boolean(row.turnStart));
    if (!inAssistantTurn || isNewLeader) {
      inAssistantTurn = true;
      if (row.kind === "turn" || isPipRow) curTurnHadHeader = true;
      if (sawPromptInTurn) {
        sawPromptInTurn = false;
        result.push(row);
      } else {
        const info = turnRowBoundaryInfo(row);
        result.push(info ? maybeEmitDivider(row, info.id, info.at) : row);
      }
    } else {
      if (isPipRow) curTurnHadHeader = true;
      result.push(row);
    }
  }
  return result;
}

function finishDisplayRows(out: DisplayRow[], persona: boolean, sessionRunning: boolean): DisplayRow[] {
  const display = insertTimeDividers(aggregateQuietWakeRows(out));
  // In Pip SMS mode, tag consecutive user bubbles with cluster boundaries and
  // show a quiet delivery/read receipt under the trailing user message before Pip replies.
  // Pip shows no queue: a message the engine holds is as sent as any, so the
  // receipt is the last bubble's whatever the queue does, and moves only when
  // a new bubble arrives under it — in the commit its room opens in.
  if (persona) {
    const lastUserIdx = display.length > 0 && display[display.length - 1].kind === "user" ? display.length - 1 : -1;
    for (let k = 0; k < display.length; k++) {
      const r = display[k];
      if (r.kind !== "user") continue;
      const prevIsUser = k > 0 && display[k - 1].kind === "user";
      const nextIsUser = k + 1 < display.length && display[k + 1].kind === "user";
      const receipt: UserSmsSlot["receipt"] =
        r.deliveryState === "failed" ? "failed" : k === lastUserIdx ? (sessionRunning ? "read" : "delivered") : undefined;
      display[k] = {
        ...r,
        sms: {
          first: !prevIsUser,
          last: !nextIsUser,
          ...(receipt ? { receipt } : {}),
        },
      };
    }
  }
  // One looping status cue at a time: the newest row still working breathes,
  // every one still working behind it stands still.
  for (let i = display.length - 1; i >= 0; i--) {
    const row = display[i];
    if ((row.kind === "turn" || row.kind === "activity") && row.running) {
      display[i] = { ...row, live: true };
      break;
    }
  }
  return display;
}

type ProjectionUnit =
  | { kind: "raw"; row: Row; start: number; end: number }
  | { kind: "turn"; rows: TurnRow[]; start: number; end: number; protocolWake: boolean };

const isAnswerTextRow = (row: TurnRow) => row.kind === "text" && row.final === true && row.text.trim().length > 0;

function projectionUnits(rows: readonly Row[]): ProjectionUnit[] {
  const units: ProjectionUnit[] = [];
  let deliveryWake = false;
  let i = 0;
  while (i < rows.length) {
    if (!isTurnRow(rows[i])) {
      units.push({ kind: "raw", row: rows[i], start: i, end: i + 1 });
      deliveryWake = rows[i].kind === "delivery" || rows[i].kind === "event";
      i++;
      continue;
    }
    const start = i;
    let answered = false;
    const slice: TurnRow[] = [];
    while (i < rows.length && isTurnRow(rows[i])) {
      const cur = rows[i] as TurnRow;
      if (slice.length > 0 && cur.turnStart && answered) break;
      slice.push(cur);
      if (isAnswerTextRow(cur)) answered = true;
      i++;
    }
    units.push({ kind: "turn", rows: slice, start, end: i, protocolWake: deliveryWake });
  }
  return units;
}

function turnTailClosed(rows: readonly TurnRow[]): boolean {
  let closed = rows[0]?.turnMs !== undefined;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.turnStart) closed = row.turnMs !== undefined;
  }
  return closed;
}

function turnHasDetails(rows: readonly TurnRow[], persona: boolean, protocolWake = false): boolean {
  for (const row of rows) {
    if (row.kind === "tool" || row.kind === "thinking") {
      if (!isUnnamedCall(row)) return true;
      continue;
    }
    if (row.kind === "text" && row.text.trim() && !row.final && (!persona || row.streaming) && !(protocolWake && noopReplyText(row.text))) return true;
  }
  return false;
}

const boolKey = (value: boolean | undefined) => (value === true ? "1" : value === false ? "0" : "-");
const contextKey = (context?: { cwd?: string; home?: string; persona?: boolean; lang?: Lang }) =>
  `${context?.cwd ?? ""}\u0000${context?.home ?? ""}\u0000${context?.persona === true ? "1" : "0"}\u0000${context?.lang ?? ""}`;

interface ProjectedTurn {
  rows: DisplayRow[];
  processEntries: [string, string][];
}

type CachedProjectionUnit =
  | { kind: "raw"; start: number; end: number }
  | {
      kind: "turn";
      start: number;
      end: number;
      turnId: string;
      shapes: string[];
      answered: boolean;
      tailClosed: boolean;
      runningInput: boolean;
      hushedIn: boolean;
      working: boolean;
      hasDetails: boolean;
      chosen: boolean | undefined;
      said: boolean | undefined;
      keepMounted: boolean | undefined;
      defaultOpen: boolean | undefined;
      open: boolean;
      protocolWake: boolean;
      processEntries: [string, string][];
      firstOutputId?: string;
    };

interface TailProjectionCache {
  rowRefs: readonly Row[];
  units: CachedProjectionUnit[];
  contextPart: string;
  sessionRunning: boolean;
  finalRows: DisplayRow[];
  tailOutputStart: number;
  foldsToken?: unknown;
  mutationVersion?: number;
}

/**
 * The row-shape facts that decide turn grouping, `hasDetails`, answered state,
 * and close state. Text and tool payloads deliberately stay out: those rebuild
 * the tail unit they changed, while a shape change safely falls back to a full
 * projection.
 */
function projectionRowShape(row: Row): string {
  let base = row.kind;
  if (!isTurnRow(row)) {
    if (row.kind === "user") base += `${row.queued ? ":q" : ""}:${validTimestamp(row.at) === undefined ? 0 : 1}`;
    return base;
  }
  base += `:${row.turnStart ? 1 : 0}:${row.turnMs === undefined ? 0 : 1}:${validTimestamp(row.t0) === undefined && validTimestamp(row.at) === undefined ? 0 : 1}`;
  if (row.kind === "text") return `${base}:t${row.streaming ? 1 : 0}:${row.final === true ? 1 : 0}:${row.text.trim() ? 1 : 0}`;
  if (row.kind === "thinking") return `${base}:h${row.streaming ? 1 : 0}:${row.text.trim() ? 1 : 0}`;
  if (row.kind === "tool") return `${base}:x${row.status}:${row.name}:${isUnnamedCall(row) ? 1 : 0}`;
  return base;
}

export interface ProjectionHint {
  /** Earliest transcript row index mutated since the previously projected frame. */
  dirtyIndex?: number;
  /** The published snapshot `dirtyIndex` was measured against: only a consumer whose last read was exactly it may trust the index (a skipped frame rests on an older base). */
  prevRows?: readonly Row[];
  /** Opaque fold-state token; the tail fast path may skip re-evaluating every fold while it is unchanged. */
  foldsToken?: unknown;
  /** Internal zero-copy pipeline: tail arrays may be rewritten in place because downstream stabilizers understand their change hints. */
  reuseArrays?: boolean;
  /** Transcript mutation version used to recognize an unchanged republished row array without scanning it. */
  version?: number;
}

export class DisplayProjector {
  #rowIds = new WeakMap<Row, number>();
  #nextRowId = 1;
  #turns = new Map<string, ProjectedTurn>();
  #tailCache: TailProjectionCache | undefined;
  #processTarget: Map<string, string> | undefined;

  #rowKey(row: Row): number {
    let id = this.#rowIds.get(row);
    if (id === undefined) {
      id = this.#nextRowId++;
      this.#rowIds.set(row, id);
    }
    return id;
  }

  /**
   * Reuses a fully post-processed prefix when only the trailing turn's row
   * objects changed in place. Fold callbacks are still evaluated once for
   * every turn on every projection — their results are the cache key, so a
   * reader's toggle or any stateful default immediately falls back to the
   * exact full path rather than risking a stale row.
   */
  #projectTailHit(
    rows: readonly Row[],
    sessionRunning: boolean,
    folds: TurnFolds,
    processOf: Map<string, string> | undefined,
    context: { cwd?: string; home?: string; persona?: boolean; lang?: Lang } | undefined,
    contextPart: string,
    hint: ProjectionHint | undefined,
  ): DisplayRow[] | undefined {
    const cache = this.#tailCache;
    if (!cache || cache.sessionRunning !== sessionRunning || cache.contextPart !== contextPart) return undefined;
    if (rows.length < cache.rowRefs.length || rows.length === 0) return undefined;
    const tail = cache.units.at(-1);
    if (!tail) return undefined;
    // Rows appended to the trailing turn (its next call, thought, or text block)
    // re-project that turn alone, like an in-place change does.
    const grown = rows.length > cache.rowRefs.length;

    let firstDiff = rows.length;
    if (rows === cache.rowRefs && hint?.version !== undefined && cache.mutationVersion === hint.version) {
      // Versions are local to a Transcript. A disk snapshot and the agent's
      // authoritative replacement can have the same length and version.
      firstDiff = rows.length;
    } else if (hint?.dirtyIndex !== undefined && hint.prevRows === cache.rowRefs && hint.dirtyIndex >= tail.start) {
      // A transcript-published dirty index is authoritative for the settled
      // prefix only when this cache last read the exact snapshot the index was
      // measured against: a frame skipped between the two rests on an older
      // base, and the index would drop the mutations that frame carried.
      // Anything else pays the O(history) reference scan instead.
      firstDiff = tail.start;
    } else {
      if (grown) firstDiff = cache.rowRefs.length;
      for (let i = 0; i < cache.rowRefs.length; i++) {
        if (rows[i] !== cache.rowRefs[i]) {
          firstDiff = i;
          break;
        }
      }
      if (firstDiff < tail.start) return undefined;
    }
    const foldTokenSame = hint?.foldsToken !== undefined && Object.is(cache.foldsToken, hint.foldsToken);
    if (firstDiff === rows.length && foldTokenSame && processOf === this.#processTarget) {
      cache.rowRefs = rows;
      cache.mutationVersion = hint?.version;
      clearDisplayRowsChange(cache.finalRows);
      return cache.finalRows;
    }
    if (tail.kind !== "turn" || cache.tailOutputStart < 0 || emptyDeliveryWakeBefore(rows, tail.start)) return undefined;
    const persona = context?.persona === true;
    const prompted = !persona && rows[tail.start - 1]?.kind === "user";
    if (!grown && tail.end !== rows.length) return undefined;
    const reshaped = !grown && firstDiff < rows.length && tail.shapes.some((shape, i) => shape !== projectionRowShape(rows[tail.start + i]));
    if (reshaped && !prompted) return undefined;
    let grownTail: { rows: TurnRow[]; shapes: string[]; answered: boolean; tailClosed: boolean; hasDetails: boolean } | undefined;
    if (grown || reshaped) {
      const units = projectionUnits(rows.slice(tail.start));
      const unit = units[0];
      if (units.length !== 1 || unit.kind !== "turn" || `turn:${unit.rows[0].id}` !== tail.turnId) return undefined;
      if (!prompted && projectionRowShape(unit.rows[0]) !== tail.shapes[0]) return undefined;
      grownTail = {
        rows: unit.rows,
        shapes: unit.rows.map(projectionRowShape),
        answered: unit.rows.some(isAnswerTextRow),
        tailClosed: turnTailClosed(unit.rows),
        hasDetails: turnHasDetails(unit.rows, persona, tail.protocolWake),
      };
    }

    interface EvaluatedTurnState {
      unit: Extract<CachedProjectionUnit, { kind: "turn" }>;
      hushedIn: boolean;
      runningInput: boolean;
      chosen: boolean | undefined;
      said: boolean | undefined;
      keepMounted: boolean | undefined;
      defaultOpen: boolean | undefined;
    }
    const states: EvaluatedTurnState[] = [];
    const statelessFolds = !folds.chosen && !folds.said && !folds.byDefault && !folds.keepMounted;
    /** The grown trailing turn's fold state, evaluated exactly as `project` evaluates a turn. */
    const grownState = (facts: NonNullable<typeof grownTail>, hushed: boolean): EvaluatedTurnState & { working: boolean; open: boolean } => {
      const runningInput = sessionRunning;
      const running = runningInput && !facts.answered && !facts.tailClosed;
      const working = running && !hushed;
      const chosen = folds.chosen?.(tail.turnId);
      const defaultOpen = persona || chosen !== undefined ? undefined : folds.byDefault ? folds.byDefault(tail.turnId, working, facts.hasDetails) : working;
      const open = persona ? (chosen ?? false) : (chosen ?? defaultOpen ?? working);
      const keepMounted = facts.hasDetails && !open ? folds.keepMounted?.(tail.turnId) : undefined;
      const said = persona ? undefined : folds.said?.(tail.turnId);
      return { unit: tail, hushedIn: hushed, runningInput, chosen, said, keepMounted, defaultOpen, working, open };
    };
    if (grownTail && (statelessFolds || foldTokenSame)) {
      states.push(grownState(grownTail, tail.hushedIn));
    } else if (statelessFolds || foldTokenSame) {
      // Fold callbacks are pure while their token holds (and the benchmark's
      // empty fold set is pure by construction). The settled prefix's cached
      // turn states are therefore already the states this frame would compute.
      states.push({
        unit: tail,
        hushedIn: tail.hushedIn,
        runningInput: tail.runningInput,
        chosen: tail.chosen,
        said: tail.said,
        keepMounted: tail.keepMounted,
        defaultOpen: tail.defaultOpen,
      });
    } else {
      let hushed = false;
      for (const unit of cache.units) {
        if (unit.kind !== "turn") continue;
        if (grownTail && unit === tail) {
          states.push(grownState(grownTail, hushed));
          continue;
        }
        const running = unit.runningInput && !unit.answered && !unit.tailClosed;
        const working = running && !hushed;
        const chosen = folds.chosen?.(unit.turnId);
        const defaultOpen = persona || chosen !== undefined ? undefined : folds.byDefault ? folds.byDefault(unit.turnId, working, unit.hasDetails) : working;
        const open = persona ? (chosen ?? false) : (chosen ?? defaultOpen ?? working);
        const keepMounted = unit.hasDetails && !open ? folds.keepMounted?.(unit.turnId) : undefined;
        const said = persona ? undefined : folds.said?.(unit.turnId);
        if (
          unit.hushedIn !== hushed ||
          unit.chosen !== chosen ||
          unit.said !== said ||
          unit.keepMounted !== keepMounted ||
          unit.defaultOpen !== defaultOpen ||
          unit.open !== open ||
          unit.working !== working
        ) {
          return undefined;
        }
        states.push({ unit, hushedIn: hushed, runningInput: unit.runningInput, chosen, said, keepMounted, defaultOpen });
        if (!persona) hushed = !unit.answered && (said === undefined ? hushed : !said);
      }
    }

    const processCurrent = processOf !== undefined && this.#processTarget === processOf;
    if (processOf && !processCurrent) {
      for (const unit of cache.units) {
        if (unit.kind !== "turn" || unit === tail) continue;
        for (const [rowId, owner] of unit.processEntries) processOf.set(rowId, owner);
      }
    }

    if (firstDiff === rows.length) {
      if (processOf && !processCurrent) for (const [rowId, owner] of tail.processEntries) processOf.set(rowId, owner);
      if (processOf) this.#processTarget = processOf;
      // Nothing changed: the reused array must not keep advertising last
      // frame's rewrite, or every downstream stabilizer rescans its tail.
      clearDisplayRowsChange(cache.finalRows);
      return cache.finalRows;
    }

    const state = states.at(-1);
    if (!state || state.unit !== tail) return undefined;
    const localProcessOf = new Map<string, string>();
    const replayFolds: TurnFolds = {
      chosen: () => state.chosen,
      said: () => state.said,
      byDefault: () => state.defaultOpen ?? false,
      keepMounted: () => state.keepMounted ?? false,
    };
    const rebuiltTail = buildDisplayRows(grownTail ? grownTail.rows : rows.slice(tail.start, tail.end), state.runningInput, replayFolds, localProcessOf, context, {
      initialHushed: state.hushedIn,
      skipPostprocess: true,
      protocolWake: tail.protocolWake,
    });
    if (rebuiltTail.length === 0) return undefined;
    if (cache.tailOutputStart > 0 && cache.finalRows[cache.tailOutputStart - 1]?.kind === "time") {
      rebuiltTail[0] = withAfterTime(rebuiltTail[0]);
    }
    if (state.runningInput) {
      for (let i = rebuiltTail.length - 1; i >= 0; i--) {
        const row = rebuiltTail[i];
        if ((row.kind === "turn" || row.kind === "activity") && row.running) {
          rebuiltTail[i] = { ...row, live: true };
          break;
        }
      }
    }
    tail.firstOutputId = rebuiltTail[0]?.id;
    if (grownTail) {
      const { working, open } = state as ReturnType<typeof grownState>;
      Object.assign(tail, {
        end: rows.length,
        shapes: grownTail.shapes,
        answered: grownTail.answered,
        tailClosed: grownTail.tailClosed,
        hasDetails: grownTail.hasDetails,
        runningInput: state.runningInput,
        hushedIn: state.hushedIn,
        working,
        chosen: state.chosen,
        said: state.said,
        keepMounted: state.keepMounted,
        defaultOpen: state.defaultOpen,
        open,
      });
    }
    if (processOf) {
      // The persistent process map keeps its settled prefix. Only the tail's
      // ownership entries leave and re-enter on a streaming frame.
      if (processCurrent) for (const [rowId] of tail.processEntries) processOf.delete(rowId);
      for (const [rowId, owner] of localProcessOf.entries()) processOf.set(rowId, owner);
      this.#processTarget = processOf;
    }

    let next: DisplayRow[];
    if (hint?.reuseArrays) {
      next = cache.finalRows;
      next.length = cache.tailOutputStart;
      for (const row of rebuiltTail) next.push(row);
    } else {
      next = cache.finalRows.slice(0, cache.tailOutputStart);
      for (const row of rebuiltTail) next.push(row);
    }
    // Advance the tail cache with this frame: the next streaming delta compares
    // against these row objects and reuses the same settled prefix again.
    tail.processEntries = Array.from(localProcessOf.entries());
    markDisplayRowsChange(next, cache.tailOutputStart, hint?.reuseArrays === true);
    this.#tailCache = { ...cache, rowRefs: rows, finalRows: next, foldsToken: hint?.foldsToken, mutationVersion: hint?.version };
    return next;
  }

  project(
    rows: readonly Row[],
    sessionRunning = false,
    folds: TurnFolds = {},
    processOf?: Map<string, string>,
    context?: { cwd?: string; home?: string; persona?: boolean; lang?: Lang },
    hint?: ProjectionHint,
  ): DisplayRow[] {
    const persona = context?.persona === true;
    if (persona) rows = filterGroupTurnRows(rows, true);
    const contextPart = contextKey(context);
    const rowHint = rowsMutationHint(rows);
    const projectionHint: ProjectionHint | undefined = hint || rowHint
      ? {
          dirtyIndex: hint?.dirtyIndex ?? rowHint?.dirtyIndex,
          ...(hint?.prevRows ?? rowHint?.prevRows) !== undefined ? { prevRows: hint?.prevRows ?? rowHint?.prevRows } : {},
          ...(hint?.foldsToken !== undefined ? { foldsToken: hint.foldsToken } : {}),
          ...(hint?.reuseArrays === true ? { reuseArrays: true } : {}),
          ...(hint?.version ?? rowHint?.version) !== undefined ? { version: hint?.version ?? rowHint?.version } : {},
        }
      : undefined;
    const fast = this.#projectTailHit(rows, sessionRunning, folds, processOf, context, contextPart, projectionHint);
    if (fast) return fast;
    if (processOf) processOf.clear();

    const units = projectionUnits(rows);
    let onlyQueuedUsersFrom: boolean[] | undefined;
    if (sessionRunning) {
      onlyQueuedUsersFrom = new Array<boolean>(rows.length + 1);
      let onlyQueuedUsers = true;
      onlyQueuedUsersFrom[rows.length] = true;
      for (let at = rows.length - 1; at >= 0; at--) {
        const rest = rows[at];
        onlyQueuedUsers = onlyQueuedUsers && rest.kind === "user" && Boolean(rest.queued);
        onlyQueuedUsersFrom[at] = onlyQueuedUsers;
      }
    }

    const out: DisplayRow[] = [];
    const active = new Set<string>();
    const cachedUnits: CachedProjectionUnit[] = [];
    let hushed = false;
    for (const unit of units) {
      if (unit.kind === "raw") {
        cachedUnits.push({ kind: "raw", start: unit.start, end: unit.end });
        if (!hideEmptyDeliveryShell(rows, unit.start)) out.push(unit.row as DisplayRow);
        continue;
      }

      const first = unit.rows[0];
      const turnId = `turn:${first.id}`;
      const answered = unit.rows.some(isAnswerTextRow);
      const tailClosed = turnTailClosed(unit.rows);
      const runningInput = sessionRunning && onlyQueuedUsersFrom![unit.end];
      const running = runningInput && !answered && !tailClosed;
      const working = running && !hushed;
      const hasDetails = turnHasDetails(unit.rows, persona, unit.protocolWake);
      const chosen = folds.chosen?.(turnId);
      const defaultOpen = persona || chosen !== undefined ? undefined : folds.byDefault ? folds.byDefault(turnId, working, hasDetails) : working;
      const open = persona ? (chosen ?? false) : (chosen ?? defaultOpen ?? working);
      const keepMounted = hasDetails && !open ? folds.keepMounted?.(turnId) : undefined;
      const said = persona ? undefined : folds.said?.(turnId);
      const rowPart = unit.rows.map((row) => this.#rowKey(row)).join(",");
      const key = [
        contextPart,
        rowPart,
        boolKey(runningInput),
        boolKey(hushed),
        boolKey(chosen),
        boolKey(said),
        boolKey(keepMounted),
        boolKey(defaultOpen),
        boolKey(unit.protocolWake),
      ].join("\u0001");
      active.add(key);

      let projected = this.#turns.get(key);
      if (!projected) {
        const localProcessOf = new Map<string, string>();
        const replayFolds: TurnFolds = {
          chosen: () => chosen,
          said: () => said,
          byDefault: () => defaultOpen ?? false,
          keepMounted: () => keepMounted ?? false,
        };
        const built = buildDisplayRows(unit.rows, runningInput, replayFolds, localProcessOf, context, {
          initialHushed: hushed,
          skipPostprocess: true,
          protocolWake: unit.protocolWake,
        });
        projected = { rows: built, processEntries: Array.from(localProcessOf.entries()) };
        this.#turns.set(key, projected);
      }
      cachedUnits.push({
        kind: "turn",
        start: unit.start,
        end: unit.end,
        turnId,
        shapes: unit.rows.map(projectionRowShape),
        answered,
        tailClosed,
        runningInput,
        hushedIn: hushed,
        working,
        hasDetails,
        chosen,
        said,
        keepMounted,
        defaultOpen,
        open,
        protocolWake: unit.protocolWake,
        processEntries: projected.processEntries,
        firstOutputId: projected.rows[0]?.id,
      });
      out.push(...projected.rows);
      if (processOf) for (const [rowId, owner] of projected.processEntries) processOf.set(rowId, owner);

      if (!persona) hushed = !answered && (said === undefined ? hushed : !said);
    }

    for (const key of this.#turns.keys()) if (!active.has(key)) this.#turns.delete(key);
    const finished = finishDisplayRows(out, persona, sessionRunning);
    const tail = cachedUnits.at(-1);
    const tailOutputStart = tail?.kind === "turn" && tail.firstOutputId ? finished.findIndex((row) => row.id === tail.firstOutputId) : -1;
    this.#tailCache = {
      rowRefs: rows,
      units: cachedUnits,
      contextPart,
      sessionRunning,
      finalRows: finished,
      tailOutputStart,
      foldsToken: projectionHint?.foldsToken,
      mutationVersion: projectionHint?.version,
    };
    markDisplayRowsChange(finished, 0);
    this.#processTarget = processOf;
    return finished;
  }
}

const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((item, at) => item === b[at]);

function sameMediaItem(a: MediaItem, b: MediaItem): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.kind === b.kind &&
      a.title === b.title &&
      a.caption === b.caption &&
      a.path === b.path &&
      a.src === b.src &&
      a.remoteUrl === b.remoteUrl &&
      a.mimeType === b.mimeType &&
      a.data === b.data &&
      a.size === b.size &&
      a.width === b.width &&
      a.height === b.height &&
      a.missing === b.missing)
  );
}

function samePipSlot(a?: PipRowSlot, b?: PipRowSlot): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.lead === b.lead &&
    a.tail === b.tail &&
    a.indent === b.indent &&
    a.afterTime === b.afterTime &&
    a.fullText === b.fullText &&
    a.meta?.turnId === b.meta?.turnId &&
    a.meta?.durationMs === b.meta?.durationMs &&
    a.meta?.at === b.meta?.at &&
    a.meta?.hasDetails === b.meta?.hasDetails &&
    a.meta?.summary === b.meta?.summary
  );
}

function sameUserSmsSlot(a?: UserSmsSlot, b?: UserSmsSlot): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.first === b.first && a.last === b.last && a.receipt === b.receipt;
}

function sameDeliveryAttachments(a: Extract<Row, { kind: "delivery" }>["attachments"], b: Extract<Row, { kind: "delivery" }>["attachments"]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((file, index) => {
    const other = b[index];
    return file.path === other.path && file.name === other.name && file.kind === other.kind && file.mimeType === other.mimeType && file.size === other.size;
  });
}

function sameDelivery(a: Extract<Row, { kind: "delivery" }>, b: Extract<Row, { kind: "delivery" }>): boolean {
  return (
    a === b ||
    (a.from === b.from &&
      a.fromTitle === b.fromTitle &&
      a.agent === b.agent &&
      a.status === b.status &&
      a.text === b.text &&
      a.at === b.at &&
      sameDeliveryAttachments(a.attachments, b.attachments))
  );
}

function sameEvent(a: Extract<Row, { kind: "event" }>, b: Extract<Row, { kind: "event" }>): boolean {
  return (
    a === b ||
    (a.eventId === b.eventId &&
      a.trigger === b.trigger &&
      a.name === b.name &&
      a.source === b.source &&
      a.topic === b.topic &&
      a.summary === b.summary &&
      a.count === b.count &&
      a.text === b.text &&
      a.test === b.test &&
      a.at === b.at &&
      sameDeliveryAttachments(a.attachments, b.attachments))
  );
}

function sameRow(a: DisplayRow, b: DisplayRow): boolean {
  if (a === b) return true;
  if (a.kind === "time" && b.kind === "time") {
    return a.at === b.at && a.sameDayOmitDay === b.sameDayOmitDay;
  }
  if (a.kind === "user" && b.kind === "user") {
    return (
      sameVisualRow(a, b) &&
      a.at === b.at &&
      a.queued === b.queued &&
      a.afterTime === b.afterTime &&
      a.imageBlocks === b.imageBlocks &&
      sameUserSmsSlot(a.sms, b.sms)
    );
  }
  if (a.kind === "text" && b.kind === "text") {
    return (
      a.text === b.text &&
      a.streaming === b.streaming &&
      a.editing === b.editing &&
      a.final === b.final &&
      a.at === b.at &&
      a.afterTime === b.afterTime &&
      a.versions === b.versions &&
      samePipSlot(a.pip, b.pip)
    );
  }
  if (a.kind === "media" && b.kind === "media") {
    return (
      a.title === b.title &&
      a.afterTime === b.afterTime &&
      samePipSlot(a.pip, b.pip) &&
      a.items.length === b.items.length &&
      a.items.every((item, at) => sameMediaItem(item, b.items[at]))
    );
  }
  if (a.kind === "persona-card" && b.kind === "persona-card") return a.card === b.card && a.afterTime === b.afterTime && samePipSlot(a.pip, b.pip);
  if (a.kind === "automation-receipt" && b.kind === "automation-receipt") return a.receipt.eventId === b.receipt.eventId && a.afterTime === b.afterTime && samePipSlot(a.pip, b.pip);
  if (a.kind === "delivery" && b.kind === "delivery") return a.afterTime === b.afterTime && sameDelivery(a, b);
  if (a.kind === "event" && b.kind === "event") return a.afterTime === b.afterTime && sameEvent(a, b);
  if (a.kind === "delivery-group" && b.kind === "delivery-group") {
    return a.afterTime === b.afterTime && a.items.length === b.items.length && a.items.every((item, at) => sameDelivery(item, b.items[at]));
  }
  if (a.kind === "event-group" && b.kind === "event-group") {
    return a.afterTime === b.afterTime && a.items.length === b.items.length && a.items.every((item, at) => sameEvent(item, b.items[at]));
  }
  if (a.kind === "activity" && b.kind === "activity") return a.live === b.live && a.mayGrow === b.mayGrow && sameList(a.steps, b.steps);
  if (a.kind === "turn" && b.kind === "turn") {
    return (
      a.running === b.running &&
      a.live === b.live &&
      a.startedAt === b.startedAt &&
      a.durationMs === b.durationMs &&
      a.afterTime === b.afterTime &&
      a.open === b.open &&
      a.hasDetails === b.hasDetails &&
      a.activeStep === b.activeStep &&
      a.backgroundStep === b.backgroundStep &&
      sameList(a.summaryTools ?? [], b.summaryTools ?? [])
    );
  }
  return false;
}

/**
 * Every row id the chat's list can project from `rows`: the transcript rows
 * themselves, the synthesized `turn:` and `act:` rows (named by their first
 * row or step), each reply's `#actions` row (minted in `views/Rows.tsx`),
 * and any `time:` divider rows preceding turns.
 * A session landing marks them all seen so loaded history never replays the
 * live-row entrance.
 */
export function displayRowIds(rows: readonly Row[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    ids.push(row.id);
    if (row.kind === "user" || row.kind === "delivery" || row.kind === "event") {
      ids.push(`time:${row.id}`);
    }
    if (!isTurnRow(row)) continue;
    ids.push(`turn:${row.id}`);
    ids.push(`time:turn:${row.id}`);
    if (row.kind === "text") ids.push(`${row.id}#actions`);
    else if (row.kind === "tool") {
      ids.push(`act:${row.id}`);
      ids.push(`media:${row.id}`);
      ids.push(`persona:${row.id}`);
      ids.push(`automation:${row.id}`);
    } else ids.push(`act:${row.id}`);
  }
  return ids;
}

/** First display-row index a projection array rewrote, carried across the projection pipeline. */
const displayArrayChangeIndexes = new WeakMap<readonly DisplayRow[], { index: number; reusable: boolean }>();

/** The first row index this display array rewrote, when its producer knew it without a prefix scan. */
export function displayRowsChangeIndex(rows: readonly DisplayRow[]): number | undefined {
  return displayArrayChangeIndexes.get(rows)?.index;
}

/** Whether this array's producer intentionally rewrites it in place under a zero-copy pipeline. */
export function displayRowsReusable(rows: readonly DisplayRow[]): boolean {
  return displayArrayChangeIndexes.get(rows)?.reusable === true;
}

/** Clears a consumed change hint, important for arrays reused across frames. */
export function clearDisplayRowsChange(rows: readonly DisplayRow[]) {
  displayArrayChangeIndexes.delete(rows);
}

function markDisplayRowsChange(rows: readonly DisplayRow[], index: number, reusable = false) {
  displayArrayChangeIndexes.set(rows, { index, reusable });
}

/**
 * Keeps the rows that did not change the same objects from one projection to
 * the next, and the list the same array when none did: the chat's list lays
 * out again what it is handed anew, and most events change one row or none.
 */
export function stableDisplayRows(): (next: DisplayRow[]) => DisplayRow[] {
  let last: DisplayRow[] = [];
  let lastInput: DisplayRow[] | undefined;
  // A zero-copy producer rewrites the array it published last frame, so `last`
  // no longer holds last frame's rows. Keep the length and the tail ids it had
  // then, which are what deletion detection and the id index need.
  let lastLength = 0;
  let lastTailStart = 0;
  let lastTailIds: string[] = [];
  let byId = new Map<string, DisplayRow>();
  return (next) => {
    // Projections are immutable value arrays. A same-array hit needs no scan at
    // all; the common streaming frame shares its settled prefix positionally,
    // so expensive structural comparison starts at the first changed row.
    const inputChange = displayRowsChangeIndex(next);
    if (next === lastInput && inputChange === undefined) {
      clearDisplayRowsChange(last);
      return last;
    }
    const reusableInput = displayRowsReusable(next);
    const rows = reusableInput ? (next as DisplayRow[]) : next.slice();
    let at = 0;
    const shared = Math.min(next.length, lastLength);
    // Length is compared against the previous frame's own length: a reused
    // array was already resized in place before it reached us.
    const resized = next.length !== lastLength;
    // A projector's tail hint describes its own prior frame. On a warm
    // return that is not necessarily the frame this consumer last rendered.
    if (next === lastInput && inputChange !== undefined && inputChange <= shared) at = inputChange;
    else while (at < shared && next[at] === lastInput![at]) at++;
    const firstDiff = at;
    let changedAt = resized ? firstDiff : undefined;
    for (; at < next.length; at++) {
      const row = next[at];
      const before = byId.get(row.id);
      const unchanged = before !== undefined && sameRow(before, row);
      rows[at] = unchanged ? before : row;
      if (changedAt === undefined) {
        const previousId = rows === last ? lastTailIds[at - lastTailStart] : last[at]?.id;
        if (previousId !== row.id || before?.kind !== row.kind) changedAt = firstDiff;
        else if (!unchanged) changedAt = at;
      }
    }
    if (changedAt === undefined) {
      lastInput = next;
      clearDisplayRowsChange(last);
      return last;
    }
    // Keep the id index incremental too. The first differing display row is in
    // the streaming tail on hot frames, so only that slice leaves or re-enters;
    // rebuilding a several-thousand-entry Map here reintroduces the O(N) frame
    // cost the projector just avoided. A rewrite that starts before the saved
    // tail overlaps an older prefix we no longer have ids for: rebuild the map
    // from what is on screen (the one O(N) case, rare and correctness-first).
    const nextTailIds = new Set<string>();
    const nextTailIdsInOrder: string[] = [];
    for (let i = firstDiff; i < rows.length; i++) {
      nextTailIds.add(rows[i].id);
      nextTailIdsInOrder.push(rows[i].id);
    }
    if (firstDiff < lastTailStart) {
      byId = new Map<string, DisplayRow>();
      for (const row of rows) byId.set(row.id, row);
    } else {
      const from = Math.max(0, firstDiff - lastTailStart);
      for (let i = from; i < lastTailIds.length; i++) {
        const id = lastTailIds[i];
        if (!nextTailIds.has(id)) byId.delete(id);
      }
      for (let i = firstDiff; i < rows.length; i++) byId.set(rows[i].id, rows[i]);
    }
    markDisplayRowsChange(rows, changedAt, reusableInput);
    last = rows;
    lastInput = next;
    lastLength = rows.length;
    lastTailStart = firstDiff;
    lastTailIds = nextTailIdsInOrder;
    return rows;
  };
}
