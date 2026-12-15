import type { RuntimeMode } from "../agents/types";
import type {
  CommandMode,
  TriggerFilter,
  HttpCondition,
  HttpExtract,
  SessionEventKind,
  Trigger,
  TriggerEvent,
  TriggerInput,
  TriggerSource,
  TriggerSourceType,
  TriggerTarget,
  TriggerTestResult,
} from "../pi/triggers";
import type { IconName } from "../ui/Icon";
import { compactPath, relativeTime, tildePath } from "./format";
import { activeLanguage, tf, tp, tr } from "./i18n";

/**
 * How an automation reads in a Super Agent's drawer and the automation layer: what it watches, where it
 * sends, how it is doing — and the form a person fills to make one. Everything
 * here is said from what the daemon lists (`pi/triggers.ts`); nothing is kept.
 */

export type ScheduleMode = "every" | "cron" | "at";

/** The order a new automation is offered in: the everyday sources first, the ones for wiring tools together after them. */
export const PRESET_ORDER: readonly TriggerSourceType[] = ["schedule", "http", "fs", "command", "webhook", "topic", "session"];
/** Where the everyday sources end in `PRESET_ORDER`: the form draws a rule there. */
export const EVERYDAY_PRESETS = 3;

export function sourceIcon(type: TriggerSourceType): IconName {
  switch (type) {
    case "http":
      return "globe";
    case "fs":
      return "folder";
    case "webhook":
      return "plug";
    case "topic":
      return "command";
    case "command":
      return "terminal";
    case "schedule":
      return "clock";
    default:
      return "message";
  }
}

/** A source as the console offers it: a name and one plain sentence — no syntax, no jargon. */
export function presetText(type: TriggerSourceType): { title: string; hint: string } {
  switch (type) {
    case "http":
      return {
        title: tr("Watch a page or feed", "盯网页 / 订阅"),
        hint: tr("Pages, APIs and RSS feeds. Wakes only when something changes.", "网页、接口、RSS，有变化才唤醒。"),
      };
    case "fs":
      return {
        title: tr("Watch a folder", "盯文件夹"),
        hint: tr("Fires once a new file has finished writing.", "新文件写入完成后触发。"),
      };
    case "webhook":
      return {
        title: tr("Webhook", "Webhook"),
        hint: tr("A signed local address other tools can post to.", "一个带密钥的本机地址，供其他工具推送。"),
      };
    case "topic":
      return {
        title: tr("Command-line event", "命令行事件"),
        hint: tr("Events your scripts send with pipi emit.", "脚本用 pipi emit 发来的事件。"),
      };
    case "command":
      return {
        title: tr("Script watcher", "脚本巡检"),
        hint: tr("Runs a command and fires when its output changes.", "按命令输出变化触发。"),
      };
    case "schedule":
      return {
        title: tr("Schedule or reminder", "定时 / 提醒"),
        hint: tr("A regular check-in, or a one-time reminder.", "周期巡检，或一次性提醒。"),
      };
    default:
      return {
        title: tr("Session link", "会话联动"),
        hint: tr("When another session finishes, fails or needs approval.", "其他会话完成、失败或等待审批时。"),
      };
  }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A URL as a person says it: the host and the start of its path. */
export function shortUrl(url: string, max = 44): string {
  try {
    const parsed = new URL(url);
    const rest = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}`;
    return clip(`${parsed.host}${rest}`, max);
  } catch {
    return clip(url, max);
  }
}

function sessionEventsText(events: readonly SessionEventKind[] | undefined): string {
  const names = (events?.length ? events : ["idle"]).map((kind) => (kind === "failed" ? tr("fails", "失败") : kind === "blocked" ? tr("needs approval", "等待审批") : tr("finishes", "完成")));
  return tf("A session {events}", "会话{events}", { events: names.join(tr(" / ", "／")) });
}

export function intervalText(minutes: number): string {
  if (minutes === 1440) return tr("Every day", "每天");
  if (minutes % 1440 === 0) return tp(minutes / 1440, "Every {count} day", "Every {count} days", "每 {count} 天");
  if (minutes === 60) return tr("Every hour", "每小时");
  if (minutes % 60 === 0) return tp(minutes / 60, "Every {count} hour", "Every {count} hours", "每 {count} 小时");
  if (minutes === 1) return tr("Every minute", "每分钟");
  return tp(minutes, "Every {count} minute", "Every {count} minutes", "每 {count} 分钟");
}

function clockTime(minute: string, hour: string): string {
  return `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
}

/** The common cron shapes as words; anything richer keeps its exact expression. */
export function cronText(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length === 5 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && parts[2] === "*" && parts[3] === "*") {
    const time = clockTime(parts[0], parts[1]);
    if (parts[4] === "*") return tf("Every day at {time}", "每天 {time}", { time });
    if (parts[4] === "1-5") return tf("Weekdays at {time}", "工作日 {time}", { time });
  }
  return tf("Cron {expression}", "Cron {expression}", { expression: cron });
}

/** What a schedule trigger does, in a few words. */
export function scheduleText(source: Extract<TriggerSource, { type: "schedule" }>): string {
  if (source.everyMinutes) return intervalText(source.everyMinutes);
  if (source.cron) return cronText(source.cron);
  if (source.at) return tf("Once · {when}", "一次性 · {when}", { when: new Date(source.at).toLocaleString() });
  return tr("Schedule", "定时");
}

/** What a trigger listens to, in a few words. */
export function sourceSummary(source: TriggerSource, home: string): string {
  switch (source.type) {
    case "http":
      return shortUrl(source.url);
    case "fs":
      return compactPath(tildePath(source.path, home), 40);
    case "webhook":
      return tr("Webhook", "Webhook");
    case "topic":
      return source.topic;
    case "command":
      return clip(source.command.replace(/\s+/g, " "), 44);
    case "schedule":
      return scheduleText(source);
    default:
      return sessionEventsText(source.events);
  }
}

/** Who a trigger wakes. `titleOf` names an open session; `personaName` the personal agent. */
export function targetSummary(target: TriggerTarget, home: string, names: { session?: (id: string) => string | undefined; persona?: (id: string | undefined) => string | undefined; agent?: (id: string) => string | undefined } = {}): string {
  switch (target.type) {
    case "persona":
      return names.persona?.(target.personaId) ?? "Pip";
    case "session":
      return names.session?.(target.sessionId) ?? target.sessionId;
    default:
      return tf("new {agent} session in {folder}", "在 {folder} 新开 {agent} 会话", {
        agent: names.agent?.(target.agent) ?? target.agent,
        folder: compactPath(tildePath(target.cwd, home), 28),
      });
  }
}

/** `~/Downloads/Receipts → Pip`. */
export function routeSummary(trigger: Trigger, home: string, names?: Parameters<typeof targetSummary>[2]): string {
  return `${sourceSummary(trigger.source, home)} → ${targetSummary(trigger.target, home, names)}`;
}

/** The Super Agent a trigger wakes, when it wakes one (`"default"` is Pip). */
export function triggerOwnerPersonaId(trigger: Pick<Trigger, "target">): string | undefined {
  return trigger.target.type === "persona" ? (trigger.target.personaId ?? "default") : undefined;
}

/** The triggers that belong to one Super Agent, in the daemon's order. */
export function triggersForPersona(list: readonly Trigger[], personaId: string): Trigger[] {
  const want = personaId || "default";
  return list.filter((trigger) => triggerOwnerPersonaId(trigger) === want);
}

const everySeconds = (seconds: number | undefined, fallback: number) => intervalText(Math.max(1, Math.round((seconds ?? fallback) / 60)));

/** How often a trigger checks or runs, in a few words; `undefined` for push/event sources without a cadence. */
export function cadenceLabel(source: TriggerSource): string | undefined {
  switch (source.type) {
    case "command":
      return everySeconds(source.intervalSeconds, 60);
    case "http":
      return everySeconds(source.intervalSeconds, 300);
    case "schedule":
      if (source.at && !source.everyMinutes && !source.cron) return tr("One time", "一次性");
      return scheduleText(source);
    default:
      return undefined;
  }
}

/** When a command automation fires, in a few words (without repeating the command itself). */
export function commandModeSummary(mode: CommandMode | undefined): string {
  switch (mode) {
    case "on-non-empty":
      return tr("Fires on any output", "有输出时触发");
    case "on-exit-nonzero":
      return tr("Fires on error exit", "以错误退出时触发");
    default:
      return tr("Fires when output changes", "输出有变化时触发");
  }
}

/**
 * When a trigger runs, in one plain sentence: what a person reads under its
 * name — no syntax, no route, no target.
 */
export function runsSummary(trigger: Pick<Trigger, "source">, home: string): string {
  const source = trigger.source;
  switch (source.type) {
    case "webhook":
      return tr("When a webhook fires", "收到 Webhook 请求时");
    case "schedule":
      return scheduleText(source);
    case "http": {
      const every = everySeconds(source.intervalSeconds, 300);
      const what = shortUrl(source.url, 36);
      const condition = source.condition ?? "changed";
      if (condition === "changed") return tf("{every}, checks {what} for changes", "{every}检查 {what} 是否变化", { every, what });
      if (condition === "new-items") return tf("{every}, checks {what} for new items", "{every}检查 {what} 是否有新条目", { every, what });
      return tf("{every}, checks {what}: {condition} {value}", "{every}检查 {what}：{condition} {value}", { every, what, condition: conditionText(condition), value: String(source.value ?? "") });
    }
    case "fs": {
      const path = compactPath(tildePath(source.path, home), 36);
      const base = tf("When files change in {path}", "{path} 有新文件或变更时", { path });
      return source.extensions?.length ? `${base} · ${tf("only {types}", "仅 {types}", { types: source.extensions.map((ext) => `.${ext.replace(/^\./, "")}`).join(", ") })}` : base;
    }
    case "command":
      return tf("{every}, runs {command}", "{every}运行 {command}", { every: everySeconds(source.intervalSeconds, 60), command: clip(source.command.replace(/\s+/g, " "), 36) });
    case "topic":
      return tf("When topic {topic} arrives", "收到主题 {topic} 时", { topic: source.topic });
    default: {
      const events = (source.events?.length ? source.events : ["idle"]).map((kind) => (kind === "failed" ? tr("fails", "失败") : kind === "blocked" ? tr("needs approval", "等待审批") : tr("finishes", "完成")));
      return tf("When another session {events}", "其他会话{events}时", { events: events.join(tr(" / ", "／")) });
    }
  }
}

/** Detail-view "Runs" summary: command automations show cadence + trigger mode, keeping the full command in SourceBlock. */
export function detailRunsSummary(trigger: Pick<Trigger, "source">, home: string): string {
  if (trigger.source.type === "command") {
    return `${everySeconds(trigger.source.intervalSeconds, 60)} · ${commandModeSummary(trigger.source.mode)}`;
  }
  return runsSummary(trigger, home);
}

export type TriggerStanding = "watching" | "paused" | "completed" | "stopped" | "error";

/** Where a trigger stands: at work, switched off, finished its one job, tripped, or failing to read its source. */
export function standing(trigger: Trigger, pausedAll: boolean): TriggerStanding {
  if (trigger.completedAt && !trigger.enabled) return "completed";
  if (trigger.disabledReason && !trigger.enabled) return "stopped";
  if (!trigger.enabled || pausedAll) return "paused";
  if (trigger.sourceError) return "error";
  return "watching";
}

/** How long ago, as a status line says it: `just now`, `2m ago`, or the date once it is a week back. */
export function ago(at: number, now: number): string {
  const lang = activeLanguage();
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return tr("just now", "刚刚");
  if (minutes >= 7 * 24 * 60) return relativeTime(at, now, lang);
  return tf("{time} ago", "{time}前", { time: relativeTime(at, now, lang) });
}

/** The trigger's status line: `Watching · checked 2m ago`, `Completed (one-time)`, `Paused`. */
export function statusLine(trigger: Trigger, pausedAll: boolean, now = Date.now()): string {
  switch (standing(trigger, pausedAll)) {
    case "completed":
      return trigger.once ? tr("Completed (one-time)", "已完成（一次性）") : tr("Completed", "已完成");
    case "stopped":
      return tf("Stopped · {reason}", "已停止 · {reason}", { reason: clip(trigger.disabledReason ?? "", 80) });
    case "paused":
      return tr("Paused", "已暂停");
    case "error":
      return tf("Cannot read its source · {reason}", "读取来源失败 · {reason}", { reason: clip(trigger.sourceError ?? "", 80) });
  }
  const polls = trigger.source.type === "http" || trigger.source.type === "command";
  const parts: string[] = [];
  if (polls) {
    parts.push(tr("Watching", "盯守中"));
    parts.push(trigger.watch?.checkedAt ? tf("checked {when}", "{when}检查", { when: ago(trigger.watch.checkedAt, now) }) : tr("first check pending", "等待首次检查"));
  } else if (trigger.source.type === "schedule") {
    parts.push(trigger.nextAt ? tf("Next run {when}", "下次运行 {when}", { when: new Date(trigger.nextAt).toLocaleString() }) : tr("Scheduled", "已排程"));
  } else {
    parts.push(tr("Listening", "监听中"));
  }
  if (trigger.backoffUntil && trigger.backoffUntil > now) parts.push(tf("backing off until {when}", "限流退避至 {when}", { when: new Date(trigger.backoffUntil).toLocaleString() }));
  // A skipped or quiet last wake is part of how the trigger is doing; ordinary fires are already said by their time below.
  if (trigger.lastEvent && (trigger.lastEvent.outcome !== "fired" || trigger.lastEvent.noop)) parts.push(outcomeText(trigger.lastEvent));
  parts.push(trigger.lastFiredAt ? tf("fired {when}", "{when}触发", { when: ago(trigger.lastFiredAt, now) }) : tr("never fired", "尚未触发"));
  return parts.join(" · ");
}

/** What a polling watch last read: the baseline a change is measured against. */
export function baselineSummary(trigger: Trigger): string | undefined {
  const value = trigger.watch?.value;
  if (value === undefined || value === "") return undefined;
  return tf("Baseline: {value}", "当前基线：{value}", { value: clip(value, 90) });
}

export function outcomeText(event: Pick<TriggerEvent, "outcome" | "noop">): string {
  switch (event.outcome) {
    case "fired":
      return event.noop ? tr("Fired · nothing to report", "已触发 · 无需打扰") : tr("Fired", "已触发");
    case "filtered":
      return tr("Filtered out", "已过滤");
    case "deduped":
      return tr("Duplicate", "重复事件");
    case "rate_limited":
      return tr("Rate limited", "已限流");
    case "skipped_busy":
      return tr("Skipped · target busy", "已跳过 · 目标忙碌");
    case "skipped_missed":
      return tr("Missed while asleep", "休眠错过");
    case "expired":
      return tr("Expired", "已过期");
    case "paused":
      return tr("Paused", "已暂停");
    default:
      return tr("Could not deliver", "投递失败");
  }
}

/** One line for a test's answer, as a toast says it. */
export function testResultText(result: TriggerTestResult): string {
  if (result.error) return result.error;
  if (result.mode === "baseline") {
    if (result.currentValue !== undefined && result.currentValue !== "") return tf("Baseline: {value}", "当前基线：{value}", { value: clip(result.currentValue.replace(/\s+/g, " "), 80) });
    if (typeof result.items === "number") return tf("Baseline: {count} items", "当前基线：{count} 条", { count: result.items });
    if (typeof result.matchingFilesNow === "number") return tf("{count} matching files now", "当前有 {count} 个匹配文件", { count: result.matchingFilesNow });
    return tr("Source checked", "已检查来源");
  }
  if (result.dryRun) return result.wouldFire === false ? tf("Would not fire · {reason}", "不会触发 · {reason}", { reason: result.reason ?? "" }) : tr("Would fire", "将会触发");
  if (result.outcome && result.outcome !== "fired" && result.outcome !== "pending") return `${outcomeText({ outcome: result.outcome })}${result.reason ? ` · ${result.reason}` : ""}`;
  return tr("Test event sent", "已发送测试事件");
}

const shellQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** What to paste into a terminal to set this trigger off: a webhook's `curl`, a topic's `pipi emit`, else its test. */
export function triggerSnippet(trigger: Trigger): string {
  if (trigger.source.type === "webhook") {
    const url = trigger.webhook?.url ?? `http://127.0.0.1:<port>/hooks/${trigger.id}`;
    const secret = trigger.source.secret ?? "<secret>";
    return `curl -X POST ${shellQuote(url)} -H ${shellQuote(`Authorization: Bearer ${secret}`)} -H 'Content-Type: application/json' -d '{"summary":"hello"}'`;
  }
  if (trigger.source.type === "topic") {
    const topic = trigger.source.topic === "*" ? "example" : trigger.source.topic.replace(/\.\*$/, ".example");
    return `pipi emit ${topic} --text "hello"`;
  }
  return `pipi triggers test ${trigger.id}`;
}

// ── The form ─────────────────────────────────────────────────────────────────

export type TargetKind = TriggerTarget["type"];

/** A trigger as the form holds it: every field a string or a switch, whichever source is chosen. */
export interface TriggerDraft {
  /** The trigger being edited; absent for a new one. */
  id?: string;
  type: TriggerSourceType;
  name: string;
  url: string;
  extract: HttpExtract;
  jsonPath: string;
  pattern: string;
  condition: HttpCondition;
  value: string;
  intervalSeconds: string;
  path: string;
  extensions: string;
  recursive: boolean;
  attachFiles: boolean;
  topic: string;
  command: string;
  commandMode: CommandMode;
  scheduleMode: ScheduleMode;
  everyMinutes: string;
  cron: string;
  at: string;
  missedPolicy: "skip" | "fire-once";
  skipIfBusy: boolean;
  sessionEvent: SessionEventKind;
  target: TargetKind;
  personaId?: string;
  sessionId: string;
  agent: string;
  cwd: string;
  runtimeMode: RuntimeMode;
  prompt: string;
  once: boolean;
  /** Words an event must carry to wake anyone, comma-separated (`filter.contains`). */
  filterContains: string;
  /** Quiet minutes after a wake (`guard.cooldownMs`); empty for none. */
  cooldownMinutes: string;
  /** The trigger's filter as the daemon holds it: the form edits only `contains` and keeps the rest. */
  filter?: TriggerFilter;
}

export interface DraftDefaults {
  /** The folder a spawned session starts in unless the form says otherwise. */
  cwd: string;
  /** The agent a spawned session runs unless the form says otherwise. */
  agent: string;
}

/** A new trigger's form, on the preset's defaults. */
export function draftForPreset(type: TriggerSourceType, defaults: DraftDefaults): TriggerDraft {
  return {
    type,
    name: "",
    url: "",
    extract: "text",
    jsonPath: "",
    pattern: "",
    condition: "changed",
    value: "",
    intervalSeconds: type === "command" ? "60" : "300",
    path: "",
    extensions: "",
    recursive: false,
    attachFiles: true,
    topic: "",
    command: "",
    commandMode: "on-change",
    scheduleMode: "every",
    everyMinutes: "30",
    cron: "0 9 * * *",
    at: "",
    missedPolicy: "skip",
    skipIfBusy: true,
    sessionEvent: "failed",
    target: "persona",
    sessionId: "",
    agent: defaults.agent,
    cwd: defaults.cwd,
    runtimeMode: "auto-accept-edits",
    prompt: "",
    once: false,
    filterContains: "",
    cooldownMinutes: "",
  };
}

/** An existing trigger, back in the form. */
export function draftOf(trigger: Trigger, defaults: DraftDefaults): TriggerDraft {
  const draft = draftForPreset(trigger.source.type, defaults);
  draft.id = trigger.id;
  draft.name = trigger.name;
  draft.prompt = trigger.prompt;
  draft.once = trigger.once === true;
  draft.filter = trigger.filter;
  draft.filterContains = (trigger.filter?.contains ?? []).join(", ");
  draft.cooldownMinutes = trigger.guard?.cooldownMs ? String(Math.round(trigger.guard.cooldownMs / 60_000)) : "";
  if (trigger.missedPolicy) draft.missedPolicy = trigger.missedPolicy;
  if (trigger.skipIfBusy !== undefined) draft.skipIfBusy = trigger.skipIfBusy;
  const source = trigger.source;
  switch (source.type) {
    case "http":
      draft.url = source.url;
      draft.extract = source.extract ?? "text";
      draft.jsonPath = source.jsonPath ?? "";
      draft.pattern = source.pattern ?? "";
      draft.condition = source.condition ?? "changed";
      draft.value = source.value === undefined ? "" : String(source.value);
      draft.intervalSeconds = String(source.intervalSeconds ?? 300);
      break;
    case "fs":
      draft.path = source.path;
      draft.extensions = (source.extensions ?? []).join(", ");
      draft.recursive = source.recursive === true;
      draft.attachFiles = source.attachFiles === true;
      break;
    case "topic":
      draft.topic = source.topic;
      break;
    case "command":
      draft.command = source.command;
      draft.commandMode = source.mode ?? "on-change";
      draft.intervalSeconds = String(source.intervalSeconds ?? 60);
      break;
    case "schedule":
      draft.scheduleMode = source.everyMinutes ? "every" : source.cron ? "cron" : "at";
      draft.everyMinutes = source.everyMinutes ? String(source.everyMinutes) : "30";
      draft.cron = source.cron ?? "0 9 * * *";
      draft.at = source.at ?? "";
      draft.missedPolicy = trigger.missedPolicy ?? (draft.scheduleMode === "at" ? "fire-once" : "skip");
      draft.skipIfBusy = trigger.skipIfBusy ?? draft.scheduleMode !== "at";
      break;
    case "session":
      draft.sessionEvent = source.events?.[0] ?? "idle";
      break;
  }
  const target = trigger.target;
  draft.target = target.type;
  if (target.type === "persona") draft.personaId = target.personaId;
  if (target.type === "session") draft.sessionId = target.sessionId;
  if (target.type === "spawn") {
    draft.agent = target.agent;
    draft.cwd = target.cwd;
    draft.runtimeMode = target.runtimeMode ?? "auto-accept-edits";
  }
  return draft;
}

/** The conditions an extraction can be judged by: a feed counts new items, everything else compares a value. */
export function conditionsFor(extract: HttpExtract): readonly HttpCondition[] {
  return extract === "rss" ? ["new-items", "changed"] : ["changed", "contains", "regex", "lt", "lte", "gt", "gte", "eq"];
}

export function conditionText(condition: HttpCondition): string {
  switch (condition) {
    case "changed":
      return tr("Changes", "发生变化");
    case "new-items":
      return tr("Has new items", "出现新条目");
    case "contains":
      return tr("Contains", "包含");
    case "regex":
      return tr("Matches pattern", "匹配正则");
    case "lt":
      return tr("Drops below", "低于");
    case "lte":
      return tr("Is at most", "不高于");
    case "gt":
      return tr("Rises above", "高于");
    case "gte":
      return tr("Is at least", "不低于");
    default:
      return tr("Equals", "等于");
  }
}

export function extractText(extract: HttpExtract): string {
  switch (extract) {
    case "json":
      return tr("JSON value", "JSON 字段");
    case "rss":
      return tr("RSS / Atom", "RSS / Atom");
    case "regex":
      return tr("Pattern", "正则提取");
    default:
      return tr("Page text", "页面文本");
  }
}

export const conditionNeedsValue = (condition: HttpCondition) => condition !== "changed" && condition !== "new-items";

/** What the form still lacks, in the person's words; `undefined` once it can be saved. */
export function draftProblem(draft: TriggerDraft): string | undefined {
  switch (draft.type) {
    case "http":
      if (!/^https?:\/\/\S+$/i.test(draft.url.trim())) return tr("Enter the http(s) address to watch", "请填写要盯的 http(s) 地址");
      if (draft.extract === "regex" && !draft.pattern.trim()) return tr("Enter the pattern to extract", "请填写提取用的正则");
      if (conditionNeedsValue(draft.condition) && !draft.value.trim()) return tr("Enter the value to compare with", "请填写用于比较的值");
      if (["lt", "lte", "gt", "gte"].includes(draft.condition) && !Number.isFinite(Number(draft.value))) return tr("The threshold must be a number", "阈值必须是数字");
      break;
    case "fs":
      if (!draft.path.trim()) return tr("Enter the folder to watch", "请填写要盯的文件夹");
      break;
    case "topic":
      if (!/^(?:\*|[A-Za-z0-9][A-Za-z0-9._:-]*(?:\.\*)?)$/.test(draft.topic.trim())) return tr("Enter a topic like mail.new or mail.*", "请填写主题，如 mail.new 或 mail.*");
      break;
    case "command":
      if (!draft.command.trim()) return tr("Enter the command to run", "请填写要运行的命令");
      break;
    case "schedule":
      if (draft.scheduleMode === "every") {
        const minutes = Number(draft.everyMinutes);
        if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080) return tr("Enter a whole interval from 5 to 10080 minutes", "请填写 5 到 10080 分钟之间的整数间隔");
      } else if (draft.scheduleMode === "cron") {
        if (draft.cron.trim().split(/\s+/).length !== 5) return tr("Enter a five-field cron expression", "请填写五段 cron 表达式");
      } else if (!Number.isFinite(Date.parse(draft.at.trim()))) {
        return tr("Enter the reminder date and time", "请填写提醒的具体时间");
      }
      break;
  }
  if (draft.cooldownMinutes.trim() && !(Number(draft.cooldownMinutes) >= 0)) return tr("The quiet period must be a number of minutes", "冷却时间必须是分钟数");
  if (draft.target === "session" && !draft.sessionId) return tr("Choose the session to wake", "请选择要唤醒的会话");
  if (draft.target === "spawn" && (!draft.agent || !draft.cwd.trim())) return tr("Choose the agent and folder for the new session", "请选择新会话的智能体和文件夹");
  return undefined;
}

/** A name for a trigger left unnamed: what it watches. */
export function defaultName(draft: TriggerDraft, home: string): string {
  switch (draft.type) {
    case "http":
      return tf("Watch {what}", "盯 {what}", { what: shortUrl(draft.url.trim(), 40) });
    case "fs":
      return tf("Watch {what}", "盯 {what}", { what: compactPath(tildePath(draft.path.trim(), home), 40) });
    case "webhook":
      return tr("Webhook", "Webhook");
    case "topic":
      return draft.topic.trim();
    case "command":
      return clip(draft.command.trim().replace(/\s+/g, " "), 40);
    case "schedule":
      if (draft.scheduleMode === "every") return intervalText(Number(draft.everyMinutes) || 30);
      if (draft.scheduleMode === "cron") return cronText(draft.cron.trim());
      return tf("Reminder {when}", "提醒 {when}", { when: draft.at.trim() });
    default:
      return sessionEventsText([draft.sessionEvent]);
  }
}

const seconds = (text: string, fallback: number) => {
  const n = Math.round(Number(text));
  return Number.isFinite(n) && n > 0 ? Math.max(15, n) : fallback;
};

function sourceOf(draft: TriggerDraft): TriggerSource {
  switch (draft.type) {
    case "http": {
      const condition = conditionsFor(draft.extract).includes(draft.condition) ? draft.condition : conditionsFor(draft.extract)[0];
      return {
        type: "http",
        url: draft.url.trim(),
        intervalSeconds: seconds(draft.intervalSeconds, 300),
        extract: draft.extract,
        ...(draft.extract === "json" && draft.jsonPath.trim() ? { jsonPath: draft.jsonPath.trim() } : {}),
        ...(draft.extract === "regex" ? { pattern: draft.pattern.trim() } : {}),
        condition,
        ...(conditionNeedsValue(condition) ? { value: draft.value.trim() } : {}),
      };
    }
    case "fs": {
      const extensions = draft.extensions
        .split(/[,\s]+/)
        .map((ext) => ext.trim())
        .filter(Boolean);
      return { type: "fs", path: draft.path.trim(), recursive: draft.recursive, attachFiles: draft.attachFiles, ...(extensions.length ? { extensions } : {}) };
    }
    case "webhook":
      return { type: "webhook" };
    case "topic":
      return { type: "topic", topic: draft.topic.trim() };
    case "command":
      return { type: "command", command: draft.command.trim(), intervalSeconds: seconds(draft.intervalSeconds, 60), mode: draft.commandMode };
    case "schedule":
      if (draft.scheduleMode === "every") return { type: "schedule", everyMinutes: Math.round(Number(draft.everyMinutes)) };
      if (draft.scheduleMode === "cron") return { type: "schedule", cron: draft.cron.trim().split(/\s+/).join(" ") };
      return { type: "schedule", at: new Date(Date.parse(draft.at.trim())).toISOString() };
    default:
      return { type: "session", events: [draft.sessionEvent] };
  }
}

function targetOf(draft: TriggerDraft): TriggerTarget {
  if (draft.target === "session") return { type: "session", sessionId: draft.sessionId };
  if (draft.target === "spawn") return { type: "spawn", agent: draft.agent, cwd: draft.cwd.trim(), runtimeMode: draft.runtimeMode };
  return { type: "persona", ...(draft.personaId ? { personaId: draft.personaId } : {}) };
}

/** The filter to hand over: the form's words in `contains`, whatever else the trigger filters on kept; `null` clears an emptied one. */
function filterOf(draft: TriggerDraft): TriggerFilter | null | undefined {
  const contains = draft.filterContains
    .split(",")
    .map((word) => word.trim())
    .filter(Boolean);
  const { contains: _old, ...rest } = draft.filter ?? {};
  const next: TriggerFilter = { ...rest, ...(contains.length ? { contains } : {}) };
  if (Object.keys(next).length) return next;
  return draft.filter ? null : undefined;
}

/** What the daemon is handed for this form: a whole trigger when new, the same fields as a patch when editing. */
export function inputOf(draft: TriggerDraft, home: string): TriggerInput {
  const filter = filterOf(draft);
  const cooldown = Math.max(0, Math.round(Number(draft.cooldownMinutes) || 0));
  return {
    name: draft.name.trim() || defaultName(draft, home),
    source: sourceOf(draft),
    target: targetOf(draft),
    prompt: draft.prompt.trim(),
    once: draft.once,
    ...(draft.type === "schedule" ? { missedPolicy: draft.missedPolicy, skipIfBusy: draft.skipIfBusy } : {}),
    ...(filter !== undefined ? { filter } : {}),
    ...(cooldown > 0 || draft.id ? { guard: { cooldownMs: cooldown * 60_000 } } : {}),
  };
}
