import { cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import type { JSX } from "nsh";
import { AlertDialog, Button as BaseButton, Input, Popover } from "nsh/base";
import type { RuntimeMode } from "../agents/types";
import {
  baselineSummary,
  conditionNeedsValue,
  conditionsFor,
  conditionText,
  draftForPreset,
  draftOf,
  draftProblem,
  extractText,
  inputOf,
  outcomeText,
  PRESET_ORDER,
  presetText,
  routeSummary,
  sourceIcon,
  standing,
  statusLine,
  type TargetKind,
  type TriggerDraft,
  triggerSnippet,
  presetSourceType,
  type AutomationPreset,
  type ScheduleMode,
} from "../lib/automation";
import { relativeTime } from "../lib/format";
import { activeLanguage, runtimeModeText, tf, tr } from "../lib/i18n";
import type { CommandMode, HttpCondition, HttpExtract, SessionEventKind, Trigger, TriggerEvent, TriggerSourceType } from "../pi/triggers";
import { availableAgents, activeAgentId, copyText, daemonSessions, daemonSessionTitle, openDaemonSession, workspacePath } from "../store/app";
import { backend } from "../store/backend";
import {
  automationEvents,
  automations,
  automationsPaused,
  automationsReady,
  createAutomation,
  deleteAutomation,
  isTestingAutomation,
  setAutomationEnabled,
  setAutomationsPaused,
  setAutomationWebhookPort,
  testAutomation,
  updateAutomation,
  webhookPort,
  webhookPortError,
} from "../store/triggers";
import { Button, IconButton } from "../ui/Button";
import { Rule, Segmented, SettingGroup, SettingRow, Switch, TextField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { LayerActive, popupHiddenStyle, popupLeavingStyle, popupStyle, Presence, Reveal } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, POPUP, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiIconSize, uiMinHeight, uiType } from "../ui/typography";

/** How many of the daemon's recent events the page lists. */
const EVENTS_SHOWN = 12;
const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];

/** One choice among several, said in a menu: the conditions, the sessions, the agents. */
function Select<T extends string>(props: { value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void; label: string; placeholder?: string; testID?: string; class?: string }) {
  const open = signal(false);
  const current = () => props.options.find((option) => option.value === props.value)?.label ?? props.placeholder ?? "";
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => open.set(event.open)}
      placement="bottom"
      align="start"
      offset={6}
      margin={12}
      popupClass={`w-64 p-1 ${POPUP}`}
      popupStyle={popupStyle("bottom", "start")}
      popupStartingStyle={popupHiddenStyle("bottom", "start")}
      popupEndingStyle={popupLeavingStyle("bottom", "start")}
      trigger={
        <BaseButton
          testID={props.testID}
          accessibilityLabel={props.label}
          class={`${uiHeight(32)} min-w-0 flex-row items-center justify-between gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-input px-2.5 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover ${props.class ?? ""}`}
        >
          <Text class={`shrink truncate ${uiType("sm")} ${props.options.some((option) => option.value === props.value) ? "text-foreground" : "text-subtle"}`}>{current()}</Text>
          <Icon name="chevronDown" size={12} tone="muted-foreground" />
        </BaseButton>
      }
    >
      <Scroll class="max-h-72">
        <Each of={props.options} key={(option) => option.value}>
          {(option) => {
            const selected = () => props.value === option().value;
            return (
              <BaseButton
                testID={props.testID ? `${props.testID}-${option().value}` : undefined}
                role="radio"
                selected={selected()}
                onPress={() => {
                  props.onChange(option().value);
                  open.set(false);
                }}
                class={`${uiMinHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} hover:bg-accent focus:bg-accent active:bg-accent`}
              >
                <Text class={`min-w-0 flex-1 truncate ${uiType("base")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{option().label}</Text>
                <View class="w-4 shrink-0 items-center">{selected() ? <Icon name="check" size={14} tone="brand-text" /> : null}</View>
              </BaseButton>
            );
          }}
        </Each>
      </Scroll>
    </Popover>
  );
}

function Field(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="gap-1">
      <Text class={`${uiType("xs")} font-medium text-subtle`}>{props.label}</Text>
      {props.children}
    </View>
  );
}

/** A switch with its words beside it, inside the form. */
function Toggle(props: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <View class="flex-row items-center gap-2">
      <Switch checked={props.checked} onChange={props.onChange} label={props.label} />
      <Text class={`shrink ${uiType("sm")} text-muted-foreground`}>{props.label}</Text>
    </View>
  );
}

/** The instruction sent with each event: a few lines, so a field that grows. */
function PromptField(props: { value: string; onChange: (value: string) => void }) {
  const composing = signal(false);
  return (
    <View class="relative">
      <Input
        multiline
        scrollbar={false}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onCompositionChange={({ composing: now }) => composing.set(now)}
        accessibilityLabel={tr("Instruction for the agent", "给智能体的指令")}
        class={`min-h-16 rounded-lg corner-squircle px-2.5 py-2 ${uiType("base")} text-foreground caret-brand ${FIELD_SURFACE}`}
      />
      <If when={props.value.length === 0 && !composing()}>
        <View class="pointer-events-none absolute left-2.5 right-2.5 top-2">
          <Text class={`${uiType("base")} text-subtle`}>{tr("What should the agent do when this fires? (optional)", "触发时让智能体做什么？（可选）")}</Text>
        </View>
      </If>
    </View>
  );
}

const personaName = (personaId: string | undefined) => {
  const persona = daemonSessions().find((session) => session.persona && (session.personaId ?? "default") === (personaId ?? "default"));
  return persona ? daemonSessionTitle(persona, "Pip") : "Pip";
};
const sessionName = (sessionId: string) => {
  const session = daemonSessions().find((item) => item.id === sessionId);
  return session ? daemonSessionTitle(session) : undefined;
};
const agentName = (agentId: string) => availableAgents().find((agent) => agent.id === agentId)?.name;
const names = { persona: personaName, session: sessionName, agent: agentName };

const draftDefaults = () => ({ cwd: workspacePath() || backend().home(), agent: activeAgentId() });

/** The form a trigger is made or changed in: what to listen to, who to wake, what to say. */
function TriggerForm(props: { draft: TriggerDraft; saving: boolean; onChange: (draft: TriggerDraft) => void; onSave: () => void; onCancel: () => void }) {
  const d = () => props.draft;
  const set = <K extends keyof TriggerDraft>(key: K, value: TriggerDraft[K]) => props.onChange({ ...props.draft, [key]: value });
  const problem = () => draftProblem(d());
  const sessions = () =>
    daemonSessions()
      .filter((session) => !session.persona)
      .map((session) => ({ value: session.id, label: daemonSessionTitle(session) }));
  const agents = () =>
    availableAgents()
      .filter((agent) => agent.available || agent.id === d().agent)
      .map((agent) => ({ value: agent.id, label: agent.name }));
  const chooseFolder = async (key: "path" | "cwd") => {
    const picked = await backend().pickFolder(tr("Choose a folder", "选择文件夹"));
    if (picked) set(key, picked);
  };
  const setExtract = (extract: HttpExtract) => {
    const allowed = conditionsFor(extract);
    props.onChange({ ...props.draft, extract, condition: allowed.includes(props.draft.condition) ? props.draft.condition : allowed[0] });
  };

  return (
    <View testID="automation-form" class="gap-3 py-3">
      <View class="flex-row items-center gap-2">
        <Icon name={sourceIcon(d().type)} size={uiIconSize(16)} tone="foreground" />
        <Text class={`${uiType("base")} font-medium text-foreground`}>{presetText(d().type === "schedule" && d().scheduleMode === "at" ? "schedule-reminder" : d().type).title}</Text>
      </View>

      <If when={d().type === "http"}>
        <View class="gap-3">
          <Field label={tr("Address", "地址")}>
            <TextField value={d().url} onChange={(value) => set("url", value)} placeholder="https://example.com/pricing" label={tr("Address to watch", "要盯的地址")} mono autoFocus />
          </Field>
          <Field label={tr("Read", "读取")}>
            <Segmented
              label={tr("What to read from the response", "从响应中读取什么")}
              fullWidth
              value={d().extract}
              options={(["text", "json", "rss", "regex"] as const).map((value) => ({ value, label: extractText(value) }))}
              onChange={setExtract}
            />
          </Field>
          <If when={d().extract === "json"}>
            <TextField value={d().jsonPath} onChange={(value) => set("jsonPath", value)} placeholder={tr("JSON path (e.g. data.price)", "JSON 路径（如 data.price）")} label={tr("JSON path", "JSON 路径")} mono />
          </If>
          <If when={d().extract === "regex"}>
            <TextField value={d().pattern} onChange={(value) => set("pattern", value)} placeholder={tr("Pattern to extract (e.g. Price: ([0-9.]+))", "提取用的正则（如 Price: ([0-9.]+)）")} label={tr("Extraction pattern", "提取正则")} mono />
          </If>
          <Field label={tr("Fire when it", "触发条件")}>
            <View class="flex-row gap-2">
              <Select<HttpCondition>
                testID="automation-condition"
                label={tr("Condition", "条件")}
                class="w-44"
                value={d().condition}
                options={conditionsFor(d().extract).map((value) => ({ value, label: conditionText(value) }))}
                onChange={(value) => set("condition", value)}
              />
              <If when={conditionNeedsValue(d().condition)}>
                <TextField value={d().value} onChange={(value) => set("value", value)} placeholder={tr("Value", "值")} label={tr("Comparison value", "比较值")} mono class="min-w-0 flex-1" />
              </If>
            </View>
          </Field>
          <Field label={tr("Check every (seconds)", "检查间隔（秒）")}>
            <TextField value={d().intervalSeconds} onChange={(value) => set("intervalSeconds", value.replace(/[^0-9]/g, ""))} placeholder="300" label={tr("Seconds between checks", "检查间隔秒数")} mono class="w-28" />
          </Field>
        </View>
      </If>

      <If when={d().type === "fs"}>
        <View class="gap-3">
          <Field label={tr("Folder", "文件夹")}>
            <View class="flex-row gap-2">
              <TextField value={d().path} onChange={(value) => set("path", value)} placeholder="~/Downloads/Receipts" label={tr("Folder to watch", "要盯的文件夹")} mono autoFocus class="min-w-0 flex-1" />
              <Button label={tr("Choose…", "选择…")} size="lg" onPress={() => void chooseFolder("path")} />
            </View>
          </Field>
          <TextField value={d().extensions} onChange={(value) => set("extensions", value)} placeholder={tr("File types (optional, e.g. pdf, png)", "文件类型（可选，如 pdf, png）")} label={tr("File types", "文件类型")} mono />
          <View class="flex-row flex-wrap gap-x-5 gap-y-2">
            <Toggle label={tr("Include subfolders", "包含子文件夹")} checked={d().recursive} onChange={(value) => set("recursive", value)} />
            <Toggle label={tr("Attach the files", "附带文件")} checked={d().attachFiles} onChange={(value) => set("attachFiles", value)} />
          </View>
        </View>
      </If>

      <If when={d().type === "webhook"}>
        <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
          {tr("Saving gives this trigger a local address (127.0.0.1) and a secret. Its row copies a ready-made curl.", "保存后会为它生成一个本机地址（127.0.0.1）和密钥，在它的行上可一键复制 curl。")}
        </Text>
      </If>

      <If when={d().type === "topic"}>
        <Field label={tr("Topic", "主题")}>
          <TextField value={d().topic} onChange={(value) => set("topic", value)} placeholder={tr("mail.new, or mail.* for a family", "mail.new，或用 mail.* 匹配一组")} label={tr("Topic to listen for", "要监听的主题")} mono autoFocus />
        </Field>
      </If>

      <If when={d().type === "command"}>
        <View class="gap-3">
          <Field label={tr("Command", "命令")}>
            <TextField value={d().command} onChange={(value) => set("command", value)} placeholder="gh run list --limit 1 --json conclusion" label={tr("Command to run", "要运行的命令")} mono autoFocus />
          </Field>
          <Field label={tr("Fire when it", "触发条件")}>
            <Segmented<CommandMode>
              label={tr("When the command fires", "命令何时触发")}
              fullWidth
              value={d().commandMode}
              options={[
                { value: "on-change", label: tr("Prints something new", "输出有变化") },
                { value: "on-non-empty", label: tr("Prints anything", "有输出") },
                { value: "on-exit-nonzero", label: tr("Exits with an error", "以错误退出") },
              ]}
              onChange={(value) => set("commandMode", value)}
            />
          </Field>
          <Field label={tr("Check every (seconds)", "检查间隔（秒）")}>
            <TextField value={d().intervalSeconds} onChange={(value) => set("intervalSeconds", value.replace(/[^0-9]/g, ""))} placeholder="60" label={tr("Seconds between checks", "检查间隔秒数")} mono class="w-28" />
          </Field>
        </View>
      </If>

      <If when={d().type === "schedule"}>
        <View class="gap-3">
          <Field label={tr("Schedule type", "调度方式")}>
            <Segmented<ScheduleMode>
              label={tr("How this automation is scheduled", "这个自动化如何调度")}
              fullWidth
              value={d().scheduleMode}
              options={[
                { value: "every", label: tr("Interval", "固定间隔") },
                { value: "cron", label: tr("Cron", "Cron") },
                { value: "at", label: tr("One time", "一次性") },
              ]}
              onChange={(value) => {
                const next: TriggerDraft = { ...d(), scheduleMode: value };
                if (value === "at") {
                  next.once = true;
                  next.missedPolicy = "fire-once";
                  next.skipIfBusy = false;
                } else {
                  // Recurring wakes start from their safe defaults; the controls below can still opt out.
                  next.missedPolicy = "skip";
                  next.skipIfBusy = true;
                }
                props.onChange(next);
              }}
            />
          </Field>
          <If when={d().scheduleMode === "every"}>
            <View class="flex-row items-end gap-2">
              <Field label={tr("Repeat every", "重复间隔")}>
                <Select
                  testID="automation-every"
                  label={tr("Repeat interval", "重复间隔")}
                  class="w-44"
                  value={["15", "30", "60", "120", "360"].includes(d().everyMinutes) ? d().everyMinutes : "custom"}
                  options={[
                    { value: "15", label: tr("15 minutes", "15 分钟") },
                    { value: "30", label: tr("30 minutes", "30 分钟") },
                    { value: "60", label: tr("1 hour", "1 小时") },
                    { value: "120", label: tr("2 hours", "2 小时") },
                    { value: "360", label: tr("6 hours", "6 小时") },
                    { value: "custom", label: tr("Custom minutes", "自定义分钟") },
                  ]}
                  onChange={(value) => set("everyMinutes", value === "custom" ? (["15", "30", "60", "120", "360"].includes(d().everyMinutes) ? "" : d().everyMinutes) : value)}
                />
              </Field>
              <If when={!["15", "30", "60", "120", "360"].includes(d().everyMinutes)}>
                <TextField value={d().everyMinutes} onChange={(value) => set("everyMinutes", value.replace(/[^0-9]/g, "").slice(0, 5))} placeholder={tr("Minutes", "分钟")} label={tr("Custom interval in minutes", "自定义间隔分钟数")} mono class="w-28" />
              </If>
            </View>
          </If>
          <If when={d().scheduleMode === "cron"}>
            <Field label={tr("Cron expression", "Cron 表达式")}>
              <TextField value={d().cron} onChange={(value) => set("cron", value)} placeholder="0 9 * * 1-5" label={tr("Five-field cron expression in local time", "本地时间五段 cron 表达式")} mono autoFocus />
            </Field>
          </If>
          <If when={d().scheduleMode === "at"}>
            <Field label={tr("Date and time", "日期和时间")}>
              <TextField value={d().at} onChange={(value) => set("at", value)} placeholder="2027-01-01T09:00" label={tr("Reminder date and time", "提醒日期和时间")} mono autoFocus />
            </Field>
          </If>
          <View class="flex-row flex-wrap items-center gap-x-5 gap-y-2">
            <Toggle label={tr("Skip while target is busy", "目标忙碌时跳过")} checked={d().skipIfBusy} onChange={(value) => set("skipIfBusy", value)} />
            <View class="flex-row items-center gap-2">
              <Text class={`shrink ${uiType("sm")} text-muted-foreground`}>{tr("After sleep", "休眠错过")}</Text>
              <Select
                testID="automation-missed"
                label={tr("What to do after missed sleep or restart", "休眠或重启错过后如何处理")}
                class="w-40"
                value={d().missedPolicy}
                options={[
                  { value: "skip", label: tr("Skip them", "直接跳过") },
                  { value: "fire-once", label: tr("Catch up once", "只补发一次") },
                ]}
                onChange={(value) => set("missedPolicy", value)}
              />
            </View>
          </View>
          <Text class={`${uiType("xs")} leading-relaxed text-subtle`}>
            {tr("Recurring wakes never pile up after sleep. A one-shot reminder can catch up once within 24 hours; older ones expire.", "周期唤醒在休眠后绝不堆积。一次性提醒可在 24 小时内补发一次，更久以前则自动过期。")}
          </Text>
        </View>
      </If>

      <If when={d().type === "session"}>
        <Field label={tr("When a session", "当会话")}>
          <Segmented<SessionEventKind>
            label={tr("Session event", "会话事件")}
            fullWidth
            value={d().sessionEvent}
            options={[
              { value: "idle", label: tr("Finishes", "完成") },
              { value: "failed", label: tr("Fails", "失败") },
              { value: "blocked", label: tr("Needs approval", "等待审批") },
            ]}
            onChange={(value) => set("sessionEvent", value)}
          />
        </Field>
      </If>

      <Field label={tr("Wake", "唤醒")}>
        <Segmented<TargetKind>
          label={tr("Who the event wakes", "事件唤醒谁")}
          fullWidth
          value={d().target}
          options={[
            { value: "persona", label: personaName(d().personaId) },
            { value: "session", label: tr("An open session", "已有会话") },
            { value: "spawn", label: tr("A new session", "新开会话") },
          ]}
          onChange={(value) => set("target", value)}
        />
      </Field>
      <If when={d().target === "session"}>
        <Select testID="automation-session" label={tr("Session to wake", "要唤醒的会话")} placeholder={tr("Choose a session", "选择会话")} value={d().sessionId} options={sessions()} onChange={(value) => set("sessionId", value)} />
      </If>
      <If when={d().target === "spawn"}>
        <View class="gap-2">
          <View class="flex-row gap-2">
            <Select testID="automation-agent" label={tr("Agent for the new session", "新会话的智能体")} placeholder={tr("Choose an agent", "选择智能体")} class="w-44" value={d().agent} options={agents()} onChange={(value) => set("agent", value)} />
            <TextField value={d().cwd} onChange={(value) => set("cwd", value)} placeholder={tr("Folder to work in", "工作文件夹")} label={tr("Folder for the new session", "新会话的文件夹")} mono class="min-w-0 flex-1" />
            <Button label={tr("Choose…", "选择…")} size="lg" onPress={() => void chooseFolder("cwd")} />
          </View>
          <Segmented<RuntimeMode>
            label={tr("Permissions for the new session", "新会话的权限")}
            fullWidth
            value={d().runtimeMode}
            options={RUNTIME_MODES.map((mode) => ({ value: mode, label: runtimeModeText(mode).label }))}
            onChange={(value) => set("runtimeMode", value)}
          />
        </View>
      </If>

      <PromptField value={d().prompt} onChange={(value) => set("prompt", value)} />

      <View class="flex-row items-center gap-3">
        <TextField value={d().name} onChange={(value) => set("name", value)} onSubmit={() => (problem() ? undefined : props.onSave())} placeholder={tr("Name (optional)", "名称（可选）")} label={tr("Automation name", "自动化名称")} class="min-w-0 flex-1" />
        <Toggle label={tr("Stop after it fires once", "触发一次后停止")} checked={d().once} onChange={(value) => set("once", value)} />
      </View>

      <View class="flex-row items-center justify-end gap-2 pt-1">
        <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-subtle`}>{problem() ?? ""}</Text>
        <Button label={tr("Cancel", "取消")} variant="ghost" size="lg" onPress={props.onCancel} />
        <Button
          testID="automation-save"
          label={d().id ? tr("Save", "保存") : tr("Create Automation", "创建自动化")}
          variant="primary"
          size="lg"
          disabled={Boolean(problem()) || props.saving}
          onPress={props.onSave}
        />
      </View>
    </View>
  );
}

function standingClass(trigger: Trigger, pausedAll: boolean): string {
  const state = standing(trigger, pausedAll);
  return state === "error" || state === "stopped" ? "text-destructive" : state === "watching" ? "text-muted-foreground" : "text-subtle";
}

/** One trigger: what it is, where it sends, how it is doing — and everything done to it. */
function TriggerRow(props: { trigger: Trigger; now: number; editing: boolean; onEdit: () => void }) {
  const t = () => props.trigger;
  const home = () => backend().home();
  const polls = () => t().source.type === "http" || t().source.type === "command";
  const snippet = () => triggerSnippet(t());
  const copyLabel = () => (t().source.type === "webhook" ? tr("Copy curl", "复制 curl") : t().source.type === "topic" ? tr("Copy pipi emit", "复制 pipi emit") : tr("Copy test command", "复制测试命令"));
  const baselineTip = () => {
    const value = t().watch?.value ?? "";
    return value.length > 90 || value.includes("\n") ? tip(value) : undefined;
  };
  const confirmDelete = async () => {
    const { action } = await AlertDialog.show({
      title: tr("Delete this automation?", "删除此自动化？"),
      description: tf("“{name}” will stop listening. Sessions it started are kept.", "「{name}」将停止监听，它开启过的会话会保留。", { name: t().name }),
      actions: [
        { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
        { label: tr("Delete", "删除"), role: "destructive", id: "delete" },
      ],
    });
    if (action === "delete") await deleteAutomation(t().id);
  };
  return (
    <View testID={`automation-row-${t().id}`} class="gap-1 py-2.5">
      <View class="min-h-8 flex-row items-center gap-3">
        <Icon name={sourceIcon(t().source.type)} size={uiIconSize(18)} tone={t().enabled ? "foreground" : "muted-foreground"} />
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`truncate ${uiType("base")} font-medium text-foreground`}>{t().name}</Text>
          <Text class={`truncate ${uiType("xs")} text-subtle`}>{routeSummary(t(), home(), names)}</Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <If when={polls()}>
            <IconButton icon="refresh" size="sm" label={tr("Check now", "立即检查")} disabled={isTestingAutomation(t().id)} onPress={() => void testAutomation(t().id, "baseline")} />
          </If>
          <IconButton icon="play" size="sm" testID={`automation-test-${t().id}`} label={tr("Test fire", "测试触发")} disabled={isTestingAutomation(t().id)} onPress={() => void testAutomation(t().id, "fire")} />
          <IconButton icon="copy" size="sm" testID={`automation-copy-${t().id}`} label={copyLabel()} onPress={() => void copyText(snippet())} />
          <IconButton icon="pencil" size="sm" testID={`automation-edit-${t().id}`} label={tr("Edit", "编辑")} selected={props.editing} onPress={props.onEdit} />
          <IconButton icon="trash" size="sm" testID={`automation-delete-${t().id}`} label={tr("Delete", "删除")} onPress={() => void confirmDelete()} />
        </View>
        <Switch checked={t().enabled} onChange={(checked) => void setAutomationEnabled(t().id, checked)} label={tf("Enable {name}", "启用 {name}", { name: t().name })} />
      </View>
      <View class="min-w-0 gap-0.5 pl-[30px]">
        <Text testID={`automation-status-${t().id}`} class={`${uiType("xs")} ${standingClass(t(), automationsPaused())}`}>
          {statusLine(t(), automationsPaused(), props.now)}
        </Text>
        <If when={baselineSummary(t())}>
          {(baseline) => (
            <View selectable class="min-w-0" tooltip={baselineTip()}>
              <Text class={`truncate ${uiType("xs")} text-subtle`}>{baseline()}</Text>
            </View>
          )}
        </If>
      </View>
    </View>
  );
}

/** One line of the ledger: what came in, what became of it, and the session it woke — a press away. */
function EventLine(props: { event: TriggerEvent; now: number }) {
  const e = () => props.event;
  const reachable = () => Boolean(e().targetSessionId && daemonSessions().some((session) => session.id === e().targetSessionId));
  const quiet = () => e().outcome !== "fired" || e().noop === true;
  const detail = () => e().summary || e().reason || "";
  return (
    <BaseButton
      testID={`automation-event-${e().id}`}
      disabled={!reachable()}
      onPress={() => {
        const id = e().targetSessionId;
        if (id) openDaemonSession(id);
      }}
      class={`-mx-2 ${uiMinHeight(36)} flex-row items-center gap-3 rounded-md corner-squircle px-2 py-1.5 ${FOCUS_RING} ${reachable() ? `${PRESS} hover:bg-accent active:bg-accent` : ""}`}
    >
      <Icon name={sourceIcon(e().source)} size={uiIconSize(14)} tone={quiet() ? "muted-foreground" : "foreground"} />
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="min-w-0 flex-row items-center gap-1.5">
          <Text class={`shrink truncate ${uiType("sm")} ${quiet() ? "text-muted-foreground" : "text-foreground"}`}>{e().triggerName}</Text>
          <Text class={`shrink-0 ${uiType("xs")} ${e().outcome === "error" ? "text-destructive" : "text-subtle"}`}>{`· ${outcomeText(e())}`}</Text>
        </View>
        <If when={detail()}>
          <Text class={`truncate ${uiType("xs")} text-subtle`}>{detail()}</Text>
        </If>
      </View>
      <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>{relativeTime(e().at, props.now, activeLanguage())}</Text>
      <If when={reachable()}>
        <Icon name="chevronRight" size={12} tone="muted-foreground" />
      </If>
    </BaseButton>
  );
}

/** Settings → Automations: the kill switch, the triggers the daemon runs, and what came in lately. */
export function Automations() {
  const layerActive = LayerActive();
  /** The form in hand: a new trigger's (`id` absent) or the one being changed. */
  const draft = signal<TriggerDraft | undefined>(undefined);
  /** The presets are out: the first press on "New Trigger". */
  const choosing = signal(false);
  const saving = signal(false);
  const portText = signal<string | undefined>(undefined);
  const now = signal(Date.now());

  // The lines count time ("checked 2m ago"): they turn over while the page is the one shown.
  let timer: ReturnType<typeof setInterval> | undefined;
  effect(() => {
    clearInterval(timer);
    timer = undefined;
    if (!layerActive()) return;
    untracked(() => now.set(Date.now()));
    timer = setInterval(() => now.set(Date.now()), 30_000);
  });
  cleanup(() => clearInterval(timer));

  const newDraft = () => (draft() && !draft()!.id ? draft() : undefined);
  const shownPort = () => portText() ?? (webhookPort() ? String(webhookPort()) : "");
  const portChanged = () => portText() !== undefined && portText() !== (webhookPort() ? String(webhookPort()) : "");

  const pick = (preset: AutomationPreset) => {
    choosing.set(false);
    const form = draftForPreset(presetSourceType(preset), draftDefaults());
    if (preset === "schedule-reminder") {
      form.scheduleMode = "at";
      form.once = true;
      form.missedPolicy = "fire-once";
      form.skipIfBusy = false;
    }
    draft.set(form);
  };
  const save = async () => {
    const form = draft();
    if (!form || saving() || draftProblem(form)) return;
    saving.set(true);
    try {
      const input = inputOf(form, backend().home());
      const saved = form.id ? await updateAutomation(form.id, input) : await createAutomation(input);
      if (saved) draft.set(undefined);
    } finally {
      saving.set(false);
    }
  };
  const savePort = async () => {
    const text = (portText() ?? "").trim();
    const port = text ? Number(text) : undefined;
    if (await setAutomationWebhookPort(port)) portText.set(undefined);
  };

  const events = () => automationEvents().slice(0, EVENTS_SHOWN);
  const empty = () => automationsReady() && automations().length === 0 && !draft() && !choosing();

  return (
    <>
      <SettingGroup>
        <SettingRow
          title={tr("Run automations", "运行自动化")}
          description={
            automationsPaused()
              ? tr("Paused: events are still recorded, and nothing wakes an agent.", "已全部暂停：事件仍会记录，但不会唤醒任何智能体。")
              : tr("Filtering, deduplication and rate limits run on this computer, before any model is asked.", "过滤、去重和限流都在本机完成，不消耗任何模型用量。")
          }
        >
          <Switch checked={!automationsPaused()} onChange={(checked) => void setAutomationsPaused(!checked)} label={tr("Run automations", "运行自动化")} />
        </SettingRow>
        <Rule />
        <SettingRow
          title={tr("Webhook port", "Webhook 端口")}
          description={webhookPortError() ?? tr("Optional. A fixed local port keeps webhook addresses the same across restarts.", "可选。固定一个本机端口后，Webhook 地址在重启后保持不变。")}
        >
          <View class="shrink-0 flex-row items-center gap-2">
            <TextField
              value={shownPort()}
              onChange={(value) => portText.set(value.replace(/[^0-9]/g, "").slice(0, 5))}
              onSubmit={() => void savePort()}
              placeholder={tr("Automatic", "自动")}
              label={tr("Webhook port", "Webhook 端口")}
              mono
              class="w-28"
            />
            <Presence show={portChanged()}>
              <Button label={tr("Save", "保存")} size="lg" onPress={() => void savePort()} />
            </Presence>
          </View>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={tr("Triggers", "触发器")}>
        <SettingRow
          title={tr("New automation", "新建自动化")}
          description={tr("Or ask in a chat: “keep an eye on this page and tell me when the price drops”.", "也可以直接在对话里说：「帮我盯着这个页面，降价了告诉我」。")}
        >
          <Presence show={!choosing() && !newDraft()}>
            <Button testID="automation-new" label={tr("New Trigger", "新建触发器")} icon="plus" onPress={() => choosing.set(true)} />
          </Presence>
        </SettingRow>
        <Reveal open={choosing()}>
          <View>
            <Rule />
            <View class="gap-0.5 py-2">
              <Each of={PRESET_ORDER}>
                {(type) => (
                  <BaseButton
                    testID={`automation-preset-${type()}`}
                    onPress={() => pick(type())}
                    class={`-mx-2 ${uiMinHeight(44)} flex-row items-center gap-3 rounded-lg corner-squircle px-2 py-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
                  >
                    <Icon name={sourceIcon(type())} size={uiIconSize(18)} tone="foreground" />
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class={`${uiType("base")} text-foreground`}>{presetText(type()).title}</Text>
                      <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>{presetText(type()).hint}</Text>
                    </View>
                  </BaseButton>
                )}
              </Each>
              <View class="flex-row justify-end pt-1">
                <Button label={tr("Cancel", "取消")} variant="ghost" onPress={() => choosing.set(false)} />
              </View>
            </View>
          </View>
        </Reveal>
        <If when={newDraft()}>
          {(form) => (
            <View>
              <Rule />
              <TriggerForm draft={form()} saving={saving()} onChange={(next) => draft.set(next)} onSave={() => void save()} onCancel={() => draft.set(undefined)} />
            </View>
          )}
        </If>
        <Each of={automations()} key={(trigger) => trigger.id}>
          {(trigger) => {
            const editing = () => draft()?.id === trigger().id;
            return (
              <View>
                <Rule />
                <TriggerRow
                  trigger={trigger()}
                  now={now()}
                  editing={editing()}
                  onEdit={() => {
                    choosing.set(false);
                    draft.set(editing() ? undefined : draftOf(trigger(), draftDefaults()));
                  }}
                />
                <If when={editing() ? draft() : undefined}>
                  {(form) => <TriggerForm draft={form()} saving={saving()} onChange={(next) => draft.set(next)} onSave={() => void save()} onCancel={() => draft.set(undefined)} />}
                </If>
              </View>
            );
          }}
        </Each>
        <If when={empty()}>
          <View>
            <Rule />
            <View class="items-center py-6">
              <Text testID="automation-empty" class={`${uiType("sm")} text-subtle`}>{tr("No automations yet.", "还没有自动化。")}</Text>
            </View>
          </View>
        </If>
      </SettingGroup>

      <If when={events().length > 0}>
        <SettingGroup title={tr("Recent events", "最近事件")}>
          <View class="py-1.5">
            <Each of={events()} key={(event) => event.id}>
              {(event) => <EventLine event={event()} now={now()} />}
            </Each>
          </View>
        </SettingGroup>
      </If>
    </>
  );
}
