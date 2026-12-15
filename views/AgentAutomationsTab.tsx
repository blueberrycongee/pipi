import { cleanup, effect, platform, Scroll, signal, Text, untracked, View } from "nsh";
import type { ContextMenuEvent, JSX } from "nsh";
import { AlertDialog, Button as BaseButton, Collapsible, Input, Popover } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import type { RuntimeMode } from "../agents/types";
import {
  ago,
  baselineSummary,
  cadenceLabel,
  conditionNeedsValue,
  conditionsFor,
  conditionText,
  detailRunsSummary,
  draftForPreset,
  draftOf,
  draftProblem,
  EVERYDAY_PRESETS,
  extractText,
  inputOf,
  outcomeText,
  PRESET_ORDER,
  presetText,
  runsSummary,
  sourceIcon,
  standing,
  type ScheduleMode,
  type TargetKind,
  type TriggerDraft,
  triggerOwnerPersonaId,
  triggerSnippet,
} from "../lib/automation";
import { tildePath } from "../lib/format";
import { runtimeModeText, tf, tr } from "../lib/i18n";
import type { CommandMode, HttpCondition, HttpExtract, SessionEventKind, Trigger, TriggerSource, TriggerSourceType } from "../pi/triggers";
import {
  activeAgentId,
  availableAgents,
  copyText,
  daemonSessions,
  daemonSessionTitle,
  ensurePersonalAgent,
  groupIdFromBoardId,
  personalAgentIds,
  updateAutomationsStageView,
  workspacePath,
} from "../store/app";
import { backend } from "../store/backend";
import {
  automationEvents,
  automationOf,
  automations,
  automationsPaused,
  automationsReady,
  createAutomation,
  isTestingAutomation,
  loadAutomations,
  setAutomationEnabled,
  setAutomationsPaused,
  setAutomationWebhookPort,
  testAutomation,
  updateAutomation,
  webhookPort,
  webhookPortError,
} from "../store/triggers";
import { openDaemonSessionTab } from "../store/tabs";
import { Button, IconButton } from "../ui/Button";
import { Segmented, Switch, TextField } from "../ui/Controls";
import { EmptyMark } from "../ui/EmptyMark";
import { Icon, type IconName } from "../ui/Icon";
import { popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, POPUP, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiIconSize, uiMinHeight, uiType } from "../ui/typography";
import { confirmDeleteAutomation, copyLabel, draftForPersona, OwnerAvatar, OwnerMark, ownerName, personaOf, pollsSource, runNowMode, standingText } from "./persona-meta";

/**
 * The Super Agent space's automation tab: the same trigger detail and editor the
 * window layer has, given room as a master-detail surface. The daemon remains
 * the only owner of trigger state; this file keeps only which row, draft and
 * narrow-screen pane the person is looking at.
 */

const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];
/** What a hidden key reads as. */
const MASK = "•".repeat(36);

async function confirmRotate(trigger: Trigger) {
  const { action } = await AlertDialog.show({
    title: tr("Rotate this webhook's key?", "轮换此 Webhook 的密钥？"),
    description: tr("Senders using the old key will be refused until they use the new one.", "仍在使用旧密钥的发送方会被拒绝，直到换用新密钥。"),
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Rotate Key", "轮换密钥"), role: "destructive", id: "rotate" },
    ],
  });
  if (action === "rotate") await updateAutomation(trigger.id, { source: { type: "webhook", rotateSecret: true } });
}

const toggleLabel = (trigger: Trigger) => (trigger.enabled ? tr("Pause", "暂停") : tr("Resume", "恢复"));

function sourceKindLabel(type: TriggerSourceType): string {
  switch (type) {
    case "schedule":
      return tr("Schedule", "定时");
    case "webhook":
      return tr("Webhook", "Webhook");
    case "fs":
      return tr("Folder", "文件夹");
    case "http":
      return tr("Web", "网页");
    case "command":
      return tr("Command", "命令");
    case "topic":
      return tr("Event", "事件");
    default:
      return tr("Session", "会话");
  }
}

const draftDefaults = () => ({ cwd: workspacePath() || backend().home(), agent: activeAgentId() });

/** A small grey heading over a part of the layer. */
function Label(props: { children: string }) {
  return <Text class={`mb-1 ${uiType("xs")} text-subtle`}>{props.children}</Text>;
}

/**
 * One value to copy, in a quiet rounded box: an address, a key, a header. A
 * secret stays masked until the eye shows it, and its copy button copies the
 * real value either way.
 */
function CopyField(props: { testID: string; label: string; value: string; copyValue?: string; secret?: boolean }) {
  const revealed = signal(false);
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  const copy = async () => {
    await copyText(props.copyValue ?? props.value);
    copied.set(true);
    clearTimeout(timer);
    timer = setTimeout(() => copied.set(false), 1500);
  };
  const shown = () => (props.secret && !revealed() ? MASK : props.value);
  return (
    <View testID={props.testID} class="gap-1">
      <Text class={`${uiType("xs")} text-muted-foreground`}>{props.label}</Text>
      <View class={`${uiMinHeight(36)} flex-row items-center gap-1 rounded-xl corner-squircle border-[0.5px] border-hairline bg-input/55 py-1 pl-3 pr-1.5`}>
        <View selectable={!props.secret || revealed()} class="min-w-0 flex-1">
          <Text testID={`${props.testID}-value`} class={`truncate font-mono ${uiType("sm")} text-foreground`}>
            {shown()}
          </Text>
        </View>
        <If when={props.secret}>
          <IconButton
            testID={`${props.testID}-reveal`}
            icon={revealed() ? "eyeOff" : "eye"}
            size="sm"
            label={revealed() ? tf("Hide {what}", "隐藏{what}", { what: props.label }) : tf("Show {what}", "显示{what}", { what: props.label })}
            onPress={() => revealed.update((on) => !on)}
          />
        </If>
        <IconButton testID={`${props.testID}-copy`} icon={copied() ? "check" : "copy"} size="sm" label={tf("Copy {what}", "复制{what}", { what: props.label })} onPress={() => void copy()} />
      </View>
    </View>
  );
}

/** The fixed local port, inline under a webhook's fields: a quiet line that opens into a field. */
function PortLine(props: { ephemeral: boolean }) {
  const editing = signal(false);
  const text = signal("");
  const save = async () => {
    const value = text().trim();
    if (await setAutomationWebhookPort(value ? Number(value) : undefined)) editing.set(false);
  };
  return (
    <View testID="automation-port-line" class="gap-1.5">
      <If
        when={editing()}
        else={
          <View class="flex-row flex-wrap items-center gap-1">
            <Text class={`${uiType("xs")} ${webhookPortError() ? "text-destructive" : "text-subtle"}`}>
              {webhookPortError() ?? (webhookPort() ? tf("Fixed local port :{port}", "已固定本机端口 :{port}", { port: webhookPort()! }) : props.ephemeral ? tr("This local address changes when the app restarts", "本机端口重启后会变化") : "")}
            </Text>
            <Text class={`${uiType("xs")} text-subtle`}>·</Text>
            <BaseButton
              testID="automation-port-edit"
              onPress={() => {
                text.set(webhookPort() ? String(webhookPort()) : "");
                editing.set(true);
              }}
              class={`rounded-sm px-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{webhookPort() ? tr("Change", "修改") : tr("Fix the port", "固定端口")}</Text>
            </BaseButton>
          </View>
        }
      >
        <View class="flex-row items-center gap-1.5">
          <TextField
            value={text()}
            onChange={(value) => text.set(value.replace(/[^0-9]/g, "").slice(0, 5))}
            onSubmit={() => void save()}
            placeholder={tr("Automatic", "自动")}
            label={tr("Webhook port", "Webhook 端口")}
            mono
            autoFocus
            class="w-28"
          />
          <Button testID="automation-port-save" label={tr("Save", "保存")} size="sm" variant="primary" onPress={() => void save()} />
          <Button label={tr("Cancel", "取消")} size="sm" variant="ghost" onPress={() => editing.set(false)} />
        </View>
      </If>
    </View>
  );
}

/** A trigger's instruction: a line or two, a press to read it whole. */
function Instructions(props: { prompt: string }) {
  const open = signal(false);
  return (
    <View>
      <Label>{tr("Instructions", "指令")}</Label>
      <If when={props.prompt.trim()} else={<Text class={`${uiType("sm")} text-subtle`}>{tr("No custom instructions", "无附加指令")}</Text>}>
        <BaseButton
          testID="automation-instructions"
          accessibilityLabel={tr("Instructions", "指令")}
          accessibilityState={{ expanded: open() }}
          onPress={() => open.update((on) => !on)}
          class={`-mx-2 flex-row items-start gap-1.5 rounded-lg corner-squircle px-2 py-1 ${PRESS} ${FOCUS_RING} hover:bg-accent/60`}
        >
          <View selectable={open()} class="min-w-0 flex-1">
            <Text testID="automation-instructions-text" class={`${uiType("base")} leading-relaxed text-foreground ${open() ? "" : "line-clamp-2"}`}>
              {props.prompt.trim()}
            </Text>
          </View>
          <View class={`mt-1 shrink-0 transition-transform duration-200 ease-out-quint motion-reduce:transition-none ${open() ? "rotate-180" : ""}`}>
            <Icon name="chevronDown" size={12} tone="subtle" />
          </View>
        </BaseButton>
      </If>
    </View>
  );
}

/** What it last did: recent trigger events, each woken session one click away — pure typography, zero indicator dots. */
function RecentRuns(props: { trigger: Trigger }) {
  const events = () => automationEvents().filter((event) => event.triggerId === props.trigger.id).slice(0, 8);
  return (
    <View testID="automation-recent-runs" class="gap-1.5">
      <Label>{tr("Recent events", "最近触发记录")}</Label>
      <If
        when={events().length > 0}
        else={
          <Text testID="automation-recent-runs-empty" class={`${uiType("sm")} text-subtle`}>
            {tr("No events recorded yet.", "暂无触发记录。")}
          </Text>
        }
      >
        <View class="gap-0.5">
          <Each of={events()} key={(event) => event.id}>
            {(event) => {
              const target = () => event().targetSessionId;
              const reachable = () => Boolean(target() && daemonSessions().some((session) => session.id === target()));
              return (
                <BaseButton
                  testID={`automation-run-${event().id}`}
                  disabled={!reachable()}
                  onPress={() => {
                    const id = target();
                    if (!id) return;
                    openDaemonSessionTab(id, { newTab: true });
                  }}
                  class={`-mx-2 ${uiMinHeight(30)} flex-row items-center gap-1.5 rounded-md corner-squircle px-2 ${FOCUS_RING} ${reachable() ? `${PRESS} hover:bg-accent` : ""}`}
                >
                  <Text class={`shrink-0 tabular-nums ${uiType("xs")} text-subtle`}>{ago(event().at, Date.now())}</Text>
                  <Text class={`${uiType("xs")} text-subtle`}>·</Text>
                  <Text
                    class={`min-w-0 flex-1 truncate ${uiType("xs")} ${
                      event().outcome === "error"
                        ? "text-destructive"
                        : event().noop
                          ? "text-subtle"
                          : "text-muted-foreground"
                    }`}
                  >
                    {[outcomeText(event()), event().summary || event().reason].filter(Boolean).join(" · ")}
                  </Text>
                  <If when={reachable()}>
                    <Icon name="external" size={11} tone="subtle" />
                  </If>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

type AutomationDiagnosticKind = "stopped" | "expired" | "error";

interface AutomationDiagnostic {
  kind: AutomationDiagnosticKind;
  message: string;
  icon: IconName;
  title: string;
  at?: number;
}

/** Single source of truth for abnormal automation states, aligned with `standing()` priority. */
function diagnosticOf(trigger: Trigger, pausedAll: boolean): AutomationDiagnostic | undefined {
  const state = standing(trigger, pausedAll);
  if (state === "stopped") {
    return {
      kind: "stopped",
      message: trigger.disabledReason || trigger.sourceError || "",
      icon: "pause",
      title: tr("Paused automatically", "已自动暂停"),
      at: trigger.lastEvent?.at ?? trigger.watch?.checkedAt ?? trigger.lastFiredAt,
    };
  }
  if (state === "completed" && trigger.disabledReason) {
    return {
      kind: "expired",
      message: trigger.disabledReason,
      icon: "alert",
      title: tr("Reminder expired", "提醒已过期"),
      at: trigger.expiredAt ?? trigger.completedAt ?? trigger.lastEvent?.at,
    };
  }
  if ((state === "error" || state === "paused") && trigger.sourceError) {
    return {
      kind: "error",
      message: trigger.sourceError,
      icon: "alert",
      title: tr("Last check didn't succeed", "上次检查未成功"),
      at: trigger.watch?.checkedAt ?? trigger.lastEvent?.at ?? trigger.lastFiredAt,
    };
  }
  return undefined;
}

function hideSourceLastChecked(trigger: Trigger, diag: AutomationDiagnostic | undefined): boolean {
  if (!diag || !pollsSource(trigger)) return false;
  if (diag.kind === "error") return true;
  return !trigger.watch?.checkedAt || diag.at === trigger.watch.checkedAt;
}

/** Calm monochrome diagnostic and recovery strip: human-first by default, technical details folded behind a disclosure. */
function AutomationDiagnosticCard(props: { trigger: Trigger; diagnostic: AutomationDiagnostic; onEdit: () => void }) {
  const detailsOpen = signal(false);
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));

  let lastTriggerId = untracked(() => props.trigger.id);
  effect(() => {
    const id = props.trigger.id;
    if (id !== lastTriggerId) {
      lastTriggerId = id;
      detailsOpen.set(false);
      copied.set(false);
      clearTimeout(timer);
    }
  });

  const t = () => props.trigger;
  const diag = () => props.diagnostic;
  const busy = () => isTestingAutomation(t().id);
  const canRetry = () => diag().kind === "error" && (pollsSource(t()) || t().source.type === "fs");
  const commandText = () => (t().source.type === "command" ? (t().source as Extract<TriggerSource, { type: "command" }>).command : undefined);
  const hasDetails = () => Boolean(diag().message.trim());
  const copy = async () => {
    const cmd = commandText();
    await copyText(cmd ? `${diag().message}\n${cmd}` : diag().message);
    copied.set(true);
    clearTimeout(timer);
    timer = setTimeout(() => copied.set(false), 1500);
  };

  return (
    <View
      testID="agent-automation-diagnostic"
      class="rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/90 px-3.5 py-2.5 dark:bg-secondary/70"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <View class="min-w-[180px] flex-1 flex-row items-center gap-2">
          <View class="shrink-0">
            <Icon name={diag().icon} size={14} tone="muted-foreground" />
          </View>
          <View class="min-w-0 flex-1 flex-row flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <Text testID="agent-automation-diagnostic-title" class={`${uiType("sm")} font-medium text-foreground`}>
              {diag().title}
            </Text>
            <If when={diag().at}>
              {(at) => (
                <Text class={`${uiType("xs")} tabular-nums text-subtle`}>{`· ${ago(at(), Date.now())}`}</Text>
              )}
            </If>
          </View>
        </View>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={canRetry()}>
            <Button
              testID="agent-automation-problem-retry"
              size="sm"
              variant="secondary"
              label={busy() ? tr("Checking…", "检测中…") : tr("Retry", "重试")}
              stableLabels={[tr("Retry", "重试"), tr("Checking…", "检测中…")]}
              disabled={busy()}
              onPress={() => void testAutomation(t().id, "baseline")}
            />
          </If>
          <If when={diag().kind === "stopped"}>
            <Button
              testID="agent-automation-problem-resume"
              size="sm"
              variant="secondary"
              label={tr("Resume", "恢复")}
              onPress={() => void setAutomationEnabled(t().id, true)}
            />
          </If>
          <Button
            testID="agent-automation-problem-edit"
            size="sm"
            variant="ghost"
            label={tr("Edit", "编辑")}
            onPress={props.onEdit}
          />
        </View>
      </View>

      <If when={hasDetails()}>
        <View>
          <BaseButton
            testID="agent-automation-problem-toggle"
            accessibilityLabel={tr("Technical details", "技术详情")}
            accessibilityState={{ expanded: detailsOpen() }}
            onPress={() => detailsOpen.update((open) => !open)}
            class={`-mx-1 mt-1.5 flex-row items-center gap-1 self-start rounded-sm px-1 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <View class={`transition-transform duration-150 ease-out-quint motion-reduce:transition-none ${detailsOpen() ? "rotate-90" : ""}`}>
              <Icon name="chevronRight" size={11} tone="subtle" />
            </View>
            <Text class={`${uiType("xs")} text-subtle`}>{tr("Technical details", "技术详情")}</Text>
          </BaseButton>
          <Collapsible
            open={detailsOpen()}
            reveal
            content={
              <View class="mt-2 flex-row items-start gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-sunken/70 py-2 pl-2.5 pr-1.5">
                <View selectable class="min-w-0 flex-1 gap-1.5">
                  <Text testID="automation-problem" class={`font-mono ${uiType("xs")} leading-relaxed text-muted-foreground`}>
                    {diag().message}
                  </Text>
                  <If when={commandText()}>
                    {(cmd) => (
                      <Text testID="automation-problem-command" class={`font-mono ${uiType("2xs")} leading-relaxed text-subtle`}>
                        {cmd()}
                      </Text>
                    )}
                  </If>
                </View>
                <IconButton
                  testID="agent-automation-problem-copy"
                  icon={copied() ? "check" : "copy"}
                  tone={copied() ? "success" : "subtle"}
                  size="sm"
                  label={copied() ? tr("Copied", "已复制") : tr("Copy details", "复制详情")}
                  onPress={() => void copy()}
                />
              </View>
            }
          />
        </View>
      </If>
    </View>
  );
}

/** What only this kind of source has to say: a webhook's address and key, a watch's baseline, a folder's path. */
function SourceBlock(props: { trigger: Trigger; hideLastChecked?: boolean }) {
  const t = () => props.trigger;
  const secret = () => (t().source.type === "webhook" ? (t().source as { secret?: string }).secret : undefined);
  const hint = () => (t().source.type === "webhook" ? (t().source as { secretHint?: string }).secretHint : undefined);
  const url = () => t().webhook?.url ?? `http://127.0.0.1:<port>/hooks/${t().id}`;
  return (
    <View class="gap-3">
      <If when={t().source.type === "webhook"}>
        <View testID="automation-webhook" class="gap-2.5">
          <Text class={`${uiType("xs")} text-subtle`}>{tr("Webhook", "Webhook")}</Text>
          <CopyField testID="automation-webhook-url" label={tr("POST URL", "POST URL")} value={url()} />
          <If
            when={secret()}
            else={
              <View class="gap-1">
                <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Key", "Key")}</Text>
                <Text class={`font-mono ${uiType("sm")} text-subtle`}>{hint() ?? "•••"}</Text>
              </View>
            }
          >
            {(key) => (
              <>
                <CopyField testID="automation-webhook-key" label={tr("Key", "Key")} value={key()} secret />
                <CopyField testID="automation-webhook-header" label={tr("Header", "Header")} value={`Authorization: Bearer ${key()}`} secret />
              </>
            )}
          </If>
          <Text class={`${uiType("xs")} leading-relaxed text-subtle`}>
            {tr('Senders authenticate with this key: include an "Authorization: Bearer <key>" header in the webhook request.', '发送方使用此密钥鉴权：在请求头中加入 "Authorization: Bearer <key>"（也支持 Standard Webhooks 签名）。')}
          </Text>
          <PortLine ephemeral={t().webhook?.ephemeral === true} />
        </View>
      </If>

      <If when={t().source.type === "topic"}>
        <CopyField testID="automation-topic-emit" label={tr("Send a test event", "发送测试事件")} value={triggerSnippet(t())} />
      </If>

      <If when={pollsSource(t()) && (!props.hideLastChecked || Boolean(baselineSummary(t())))}>
        <View class="gap-1.5">
          <If when={!props.hideLastChecked}>
            <Text class={`${uiType("xs")} text-subtle`}>
              {t().watch?.checkedAt ? tf("Last checked {when}", "上次检查：{when}", { when: ago(t().watch!.checkedAt!, Date.now()) }) : tr("Not checked yet", "尚未检查")}
            </Text>
          </If>
          <If when={baselineSummary(t())}>
            {(baseline) => (
              <View selectable class="self-start rounded-md corner-squircle bg-sunken px-2 py-1">
                <Text testID="automation-baseline" class={`font-mono ${uiType("xs")} text-muted-foreground`}>
                  {baseline()}
                </Text>
              </View>
            )}
          </If>
        </View>
      </If>

      <If when={t().source.type === "fs" ? (t().source as { path: string; extensions?: string[] }) : undefined}>
        {(fs) => (
          <View class="gap-1">
            <Text class={`${uiType("xs")} text-subtle`}>{tr("Folder", "文件夹")}</Text>
            <View selectable>
              <Text class={`font-mono ${uiType("sm")} text-foreground`}>{tildePath(fs().path, backend().home())}</Text>
            </View>
          </View>
        )}
      </If>

    </View>
  );
}


// ── The editor ────────────────────────────────────────────────────────────────

/** One choice among several, said in a menu; a rule after `divideAfter` options. */
function Select<T extends string>(props: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
  placeholder?: string;
  testID?: string;
  class?: string;
  divideAfter?: number;
}) {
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
          {(option, index) => {
            const selected = () => props.value === option().value;
            return (
              <View>
                <If when={props.divideAfter !== undefined && index() === props.divideAfter}>
                  <View class="mx-2 my-1 h-px bg-border" />
                </If>
                <BaseButton
                  testID={props.testID ? `${props.testID}-${option().value}` : undefined}
                  role="radio"
                  selected={selected()}
                  onPress={() => {
                    props.onChange(option().value);
                    open.set(false);
                  }}
                  class={`${uiMinHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
                >
                  <Text class={`min-w-0 flex-1 truncate ${uiType("base")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{option().label}</Text>
                  <View class="w-4 shrink-0 items-center">{selected() ? <Icon name="check" size={14} tone="brand-text" /> : null}</View>
                </BaseButton>
              </View>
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

/** A switch with its words beside it. */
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

/** One part of the editor: a quiet heading and what it asks. */
function Section(props: { title: string; children?: JSX.Element }) {
  return (
    <View class="gap-2.5">
      <Text class={`${uiType("sm")} font-semibold text-foreground`}>{props.title}</Text>
      {props.children}
    </View>
  );
}

function IntervalField(props: { value: string; placeholder: string; onChange: (value: string) => void }) {
  return (
    <Field label={tr("Check every (seconds)", "检查间隔（秒）")}>
      <TextField value={props.value} onChange={(value) => props.onChange(value.replace(/[^0-9]/g, ""))} placeholder={props.placeholder} label={tr("Seconds between checks", "检查间隔秒数")} mono class="w-28" />
    </Field>
  );
}

/** The Super Agents as round chips: the owner a new or changed automation wakes. */
function OwnerPicker(props: { value: string; onChange: (personaId: string) => void }) {
  return (
    <View testID="automation-owner" class="flex-row flex-wrap gap-1.5">
      <Each of={personalAgentIds().filter((id) => !groupIdFromBoardId(id))} key={(id) => id}>
        {(id) => {
          const selected = () => props.value === id();
          return (
            <BaseButton
              testID={`automation-owner-${id()}`}
              role="radio"
              selected={selected()}
              accessibilityLabel={personaOf(id()).name}
              onPress={() => props.onChange(id())}
              class={`${uiHeight(28)} flex-row items-center gap-1.5 rounded-full border-[0.5px] pl-1 pr-2.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
                selected() ? "border-hairline-hover bg-card shadow-field dark:shadow-field-dark" : "border-hairline hover:bg-accent"
              }`}
            >
              <OwnerAvatar personaId={id()} size={20} />
              <Text class={`max-w-32 truncate ${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{personaOf(id()).name}</Text>
            </BaseButton>
          );
        }}
      </Each>
    </View>
  );
}

/**
 * Making or changing a trigger in place, in four parts — who it wakes, its
 * name, when it runs, what it says — with everything else folded under
 * "Advanced options". A Super Agent is the first choice of owner; an open
 * session or a new one waits behind "More targets".
 */
function Editor(props: { draft: TriggerDraft; saving: boolean; onChange: (draft: TriggerDraft) => void; onSave: () => void; onCancel: () => void }) {
  const advanced = signal(false);
  const moreTargets = signal(untracked(() => props.draft.target !== "persona"));
  const d = () => props.draft;
  const editing = () => Boolean(d().id);
  const set = <K extends keyof TriggerDraft>(key: K, value: TriggerDraft[K]) => props.onChange({ ...props.draft, [key]: value });
  const problem = () => draftProblem(d());
  const ownerId = () => d().personaId ?? "default";
  const owner = () => personaOf(ownerId());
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
  /** Another source keeps everything the editor said about who to wake and what to say. */
  const setSource = (type: TriggerSourceType) => {
    if (type === d().type) return;
    const now = d();
    props.onChange({
      ...draftForPreset(type, draftDefaults()),
      id: now.id,
      name: now.name,
      target: now.target,
      personaId: now.personaId,
      sessionId: now.sessionId,
      agent: now.agent,
      cwd: now.cwd,
      runtimeMode: now.runtimeMode,
      prompt: now.prompt,
      once: now.once,
      filter: now.filter,
      filterContains: now.filterContains,
      cooldownMinutes: now.cooldownMinutes,
    });
  };
  const setScheduleMode = (value: ScheduleMode) => {
    const next: TriggerDraft = { ...d(), scheduleMode: value };
    if (value === "at") {
      next.once = true;
      next.missedPolicy = "fire-once";
      next.skipIfBusy = false;
    } else {
      next.missedPolicy = "skip";
      next.skipIfBusy = true;
    }
    props.onChange(next);
  };
  const toChat = () => {
    const name = d().name.trim();
    void draftForPersona(
      ownerId(),
      editing() ? tf("Help me adjust the automation “{name}”: ", "帮我调整自动化「{name}」：", { name }) : tr("Set up an automation for me: ", "帮我建一个自动化："),
    );
  };

  return (
    <View testID="automation-form" class="min-h-0 flex-1">
      <View class="gap-2 pb-2 pt-1">
        <BaseButton
          testID="agent-automation-cancel-top"
          accessibilityLabel={tr("Cancel", "取消")}
          onPress={props.onCancel}
          class={`-mx-2 ${uiHeight(24)} flex-row items-center gap-0.5 self-start rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
        >
          <Icon name="chevronLeft" size={12} tone="muted-foreground" />
          <Text class={`${uiType("sm")} font-medium text-muted-foreground`}>{tr("Cancel", "取消")}</Text>
        </BaseButton>
        <Text class={`${uiType("2xl")} font-semibold text-foreground`} role="header">
          {editing() ? tr("Edit automation", "编辑自动化") : tr("New automation", "新建自动化")}
        </Text>
      </View>

      <Scroll class="min-h-0 shrink" contentClass="gap-6 pb-4 pt-2">
        <If when={d().target === "persona"}>
          <View class="flex-row items-center gap-2 rounded-xl corner-squircle bg-muted/50 py-1.5 pl-3 pr-1.5">
            <Text class={`min-w-0 flex-1 ${uiType("xs")} text-muted-foreground`}>
              {editing() ? tf("Rather not by hand? Ask {name} to change it", "不想手动调？直接让 {name} 帮你改", { name: owner().name }) : tf("Easier: tell {name} in a sentence", "也可以直接和 {name} 对话创建", { name: owner().name })}
            </Text>
            <BaseButton testID="automation-to-chat" onPress={toChat} class={`${uiHeight(24)} shrink-0 flex-row items-center gap-1 rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
              <Text class={`${uiType("xs")} font-medium text-foreground`}>{tr("Go to Chat", "去对话")}</Text>
              <Icon name="arrowRight" size={11} tone="muted-foreground" />
            </BaseButton>
          </View>
        </If>

        <Section title={tr("Wakes", "唤醒谁")}>
          <If when={d().target === "persona"}>
            <OwnerPicker value={ownerId()} onChange={(id) => set("personaId", id === "default" ? undefined : id)} />
          </If>
          <If
            when={moreTargets()}
            else={
              <BaseButton
                testID="automation-more-targets"
                onPress={() => moreTargets.set(true)}
                class={`-mx-2 ${uiHeight(24)} flex-row items-center gap-1 self-start rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Text class={`${uiType("xs")} text-subtle`}>{tr("More targets…", "更多目标…")}</Text>
              </BaseButton>
            }
          >
            <Segmented<TargetKind>
              label={tr("Who the event wakes", "事件唤醒谁")}
              fullWidth
              value={d().target}
              options={[
                { value: "persona", label: tr("Super Agent", "Super Agent") },
                { value: "session", label: tr("An open session", "已有会话") },
                { value: "spawn", label: tr("A new session", "新开会话") },
              ]}
              onChange={(value) => set("target", value)}
            />
            <If when={d().target === "session"}>
              <Select testID="automation-session" label={tr("Session to wake", "要唤醒的会话")} placeholder={tr("Choose a session", "选择会话")} value={d().sessionId} options={sessions()} onChange={(value) => set("sessionId", value)} />
            </If>
            <If when={d().target === "spawn"}>
              <View class="gap-2">
                <View class="flex-row gap-2">
                  <Select testID="automation-agent" label={tr("Agent for the new session", "新会话的智能体")} placeholder={tr("Choose an agent", "选择智能体")} class="w-36" value={d().agent} options={agents()} onChange={(value) => set("agent", value)} />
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
          </If>
        </Section>

        <Section title={tr("Name", "名称")}>
          <TextField value={d().name} onChange={(value) => set("name", value)} onSubmit={() => (problem() ? undefined : props.onSave())} placeholder={tr("Named after what it watches", "默认以监听对象命名")} label={tr("Automation name", "自动化名称")} />
        </Section>

        <Section title={tr("Runs", "触发条件")}>
          <If
            when={!editing()}
            else={
              <View class="flex-row items-center gap-2">
                <Icon name={sourceIcon(d().type)} size={uiIconSize(14)} tone="muted-foreground" />
                <Text class={`${uiType("sm")} text-muted-foreground`}>{presetText(d().type).title}</Text>
              </View>
            }
          >
            <Select<TriggerSourceType>
              testID="automation-source"
              label={tr("What to listen to", "监听什么")}
              value={d().type}
              divideAfter={EVERYDAY_PRESETS}
              options={PRESET_ORDER.map((type, index) => ({ value: type, label: index < EVERYDAY_PRESETS ? presetText(type).title : tf("{source} · best set up in chat", "{source} · 推荐对话创建", { source: presetText(type).title }) }))}
              onChange={setSource}
            />
          </If>

          <If when={d().type === "http"}>
            <View class="gap-3">
              <TextField value={d().url} onChange={(value) => set("url", value)} placeholder="https://example.com/pricing" label={tr("Address to watch", "要盯的地址")} mono autoFocus={!editing()} />
              <Segmented
                label={tr("What to read from the response", "从响应中读取什么")}
                fullWidth
                value={d().extract}
                options={(["text", "json", "rss", "regex"] as const).map((value) => ({ value, label: extractText(value) }))}
                onChange={setExtract}
              />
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
            </View>
          </If>

          <If when={d().type === "fs"}>
            <View class="flex-row gap-2">
              <TextField value={d().path} onChange={(value) => set("path", value)} placeholder="~/Downloads" label={tr("Folder to watch", "要盯的文件夹")} mono autoFocus={!editing()} class="min-w-0 flex-1" />
              <Button label={tr("Choose…", "选择…")} size="lg" onPress={() => void chooseFolder("path")} />
            </View>
          </If>

          <If when={d().type === "webhook"}>
            <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
              {editing()
                ? tr("Its address and key stay as they are; rotate the key from the automation's ⋯.", "地址和密钥保持不变；如需轮换密钥，请在自动化的 ⋯ 菜单中操作。")
                : tr("Creating it gives it a local address and a key, shown right after.", "创建后会生成本机地址与密钥，并立即显示。")}
            </Text>
          </If>

          <If when={d().type === "topic"}>
            <TextField value={d().topic} onChange={(value) => set("topic", value)} placeholder={tr("mail.new, or mail.* for a family", "mail.new，或用 mail.* 匹配一组")} label={tr("Topic to listen for", "要监听的主题")} mono autoFocus={!editing()} />
          </If>

          <If when={d().type === "command"}>
            <View class="gap-3">
              <TextField value={d().command} onChange={(value) => set("command", value)} placeholder="gh run list --limit 1 --json conclusion" label={tr("Command to run", "要运行的命令")} mono autoFocus={!editing()} />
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
            </View>
          </If>

          <If when={d().type === "schedule"}>
            <View class="gap-3">
              <Segmented<ScheduleMode>
                label={tr("How this automation is scheduled", "这个自动化如何调度")}
                fullWidth
                value={d().scheduleMode}
                options={[
                  { value: "every", label: tr("Interval", "固定间隔") },
                  { value: "cron", label: tr("Cron", "Cron") },
                  { value: "at", label: tr("One time", "一次性") },
                ]}
                onChange={setScheduleMode}
              />
              <If when={d().scheduleMode === "every"}>
                <View class="flex-row items-end gap-2">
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
                  <If when={!["15", "30", "60", "120", "360"].includes(d().everyMinutes)}>
                    <TextField value={d().everyMinutes} onChange={(value) => set("everyMinutes", value.replace(/[^0-9]/g, "").slice(0, 5))} placeholder={tr("Minutes", "分钟")} label={tr("Custom interval in minutes", "自定义间隔分钟数")} mono class="w-28" />
                  </If>
                </View>
              </If>
              <If when={d().scheduleMode === "cron"}>
                <TextField value={d().cron} onChange={(value) => set("cron", value)} placeholder="0 9 * * 1-5" label={tr("Five-field cron expression in local time", "本地时间五段 cron 表达式")} mono />
              </If>
              <If when={d().scheduleMode === "at"}>
                <TextField value={d().at} onChange={(value) => set("at", value)} placeholder="2027-01-01T09:00" label={tr("Reminder date and time", "提醒日期和时间")} mono />
              </If>
            </View>
          </If>

          <If when={d().type === "session"}>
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
          </If>
        </Section>

        <Section title={tr("Instructions", "指令")}>
          <PromptField value={d().prompt} onChange={(value) => set("prompt", value)} />
        </Section>

        <View class="gap-3">
          <BaseButton
            testID="automation-advanced"
            role="button"
            selected={advanced()}
            accessibilityLabel={tr("Advanced options", "高级选项")}
            onPress={() => advanced.update((open) => !open)}
            class={`-mx-2 ${uiHeight(28)} flex-row items-center gap-1 self-start rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Advanced options", "高级选项")}</Text>
            <Icon name={advanced() ? "chevronDown" : "chevronRight"} size={12} tone="muted-foreground" />
          </BaseButton>
          <If when={advanced()}>
            <View testID="automation-advanced-options" class="gap-3">
              <If when={d().type === "http"}>
                <IntervalField value={d().intervalSeconds} placeholder="300" onChange={(value) => set("intervalSeconds", value)} />
              </If>
              <If when={d().type === "command"}>
                <IntervalField value={d().intervalSeconds} placeholder="60" onChange={(value) => set("intervalSeconds", value)} />
              </If>
              <If when={d().type === "fs"}>
                <View class="gap-3">
                  <TextField value={d().extensions} onChange={(value) => set("extensions", value)} placeholder={tr("File types (optional, e.g. pdf, png)", "文件类型（可选，如 pdf, png）")} label={tr("File types", "文件类型")} mono />
                  <View class="flex-row flex-wrap gap-x-5 gap-y-2">
                    <Toggle label={tr("Include subfolders", "包含子文件夹")} checked={d().recursive} onChange={(value) => set("recursive", value)} />
                    <Toggle label={tr("Attach the files", "附带文件")} checked={d().attachFiles} onChange={(value) => set("attachFiles", value)} />
                  </View>
                </View>
              </If>
              <If when={d().type === "schedule"}>
                <View class="gap-2">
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
              <If when={d().type !== "schedule"}>
                <Field label={tr("Only when it mentions", "仅当内容包含")}>
                  <TextField value={d().filterContains} onChange={(value) => set("filterContains", value)} placeholder={tr("Words, separated by commas (optional)", "关键词，用逗号分隔（可选）")} label={tr("Words the event must contain", "事件必须包含的关键词")} />
                </Field>
              </If>
              <Field label={tr("Quiet period after a wake (minutes)", "唤醒后冷却（分钟）")}>
                <TextField value={d().cooldownMinutes} onChange={(value) => set("cooldownMinutes", value.replace(/[^0-9]/g, "").slice(0, 5))} placeholder="0" label={tr("Quiet minutes after a wake", "唤醒后的冷却分钟数")} mono class="w-28" />
              </Field>
              <Toggle label={tr("Stop after it fires once", "触发一次后停止")} checked={d().once} onChange={(value) => set("once", value)} />
            </View>
          </If>
        </View>
      </Scroll>

      <View class="flex-row items-center justify-end gap-2 border-t-[0.5px] border-hairline pb-1 pt-3">
        <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-subtle`}>{problem() ?? ""}</Text>
        <Button label={tr("Cancel", "取消")} variant="ghost" size="lg" onPress={props.onCancel} />
        <Button
          testID="automation-save"
          label={editing() ? tr("Save", "保存") : tr("Create", "创建")}
          variant="primary"
          size="lg"
          disabled={Boolean(problem()) || props.saving}
          onPress={props.onSave}
        />
      </View>
    </View>
  );
}



// ── Master/detail surface ─────────────────────────────────────────────────────

export interface AgentAutomationsHandle {
  startCreate: (preset?: TriggerSourceType, personaId?: string) => void;
  handleBack: () => boolean;
}

type PaneMode = "detail" | "edit" | "create";
type OwnerFilter = "all" | "other" | `persona:${string}`;

function DetailSection(props: { title: string; children?: JSX.Element }) {
  return (
    <View class="gap-2">
      <Text class={`${uiType("xs")} font-medium text-subtle`}>{props.title}</Text>
      {props.children}
    </View>
  );
}

/** A quiet menu row inside the Detail `⋯` popover. */
function DetailMenuItem(props: { testID?: string; label: string; destructive?: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <BaseButton
      testID={props.testID}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`${uiMinHeight(30)} flex-row items-center rounded-md corner-squircle px-2.5 py-1 ${PRESS} ${FOCUS_RING} ${
        props.destructive ? "hover:bg-destructive/10" : "hover:bg-accent"
      } disabled:opacity-45`}
    >
      <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} ${props.destructive ? "text-destructive" : "text-foreground"}`}>
        {props.label}
      </Text>
    </BaseButton>
  );
}

/** The selected trigger read whole: quiet header (title + Switch + `⋯`), what it watches, and recent events. */
function Detail(props: { trigger: Trigger; narrow: boolean; onBack: () => void; onEdit: () => void }) {
  const menuOpen = signal(false);
  const t = () => props.trigger;
  const state = () => standing(t(), automationsPaused());
  const stateCopy = () => standingText(t(), automationsPaused());
  const diag = () => diagnosticOf(t(), automationsPaused());
  const hideLastChecked = () => hideSourceLastChecked(t(), diag());
  const off = () => state() === "paused" || state() === "completed";
  const hasSourceDetails = () => {
    const type = t().source.type;
    if (type === "webhook" || type === "topic" || type === "fs") return true;
    if (pollsSource(t())) return Boolean(baselineSummary(t())) || !hideLastChecked();
    return false;
  };
  const goToOwner = () => {
    const target = t().target;
    if (target.type === "persona") {
      void ensurePersonalAgent(target.personaId ?? "default").then((id) => id && openDaemonSessionTab(id));
    } else if (target.type === "session") openDaemonSessionTab(target.sessionId);
  };
  const closeAnd = (fn: () => void) => {
    menuOpen.set(false);
    fn();
  };
  return (
    <View testID={`agent-automation-detail-${t().id}`} class="min-h-0 flex-1">
      <If when={props.narrow}>
        <BaseButton
          testID="agent-automations-back"
          accessibilityLabel={tr("All automations", "全部自动化")}
          onPress={props.onBack}
          class={`-mx-2 mb-2 ${uiHeight(24)} flex-row items-center gap-0.5 self-start rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
        >
          <Icon name="chevronLeft" size={12} tone="muted-foreground" />
          <Text class={`${uiType("sm")} font-medium text-muted-foreground`}>{tr("All automations", "全部自动化")}</Text>
        </BaseButton>
      </If>
      <View class="flex-row items-start gap-3">
        <View class="min-w-0 flex-1 gap-1.5">
          <Text
            testID="agent-automation-detail-name"
            class={`line-clamp-2 ${uiType("2xl")} font-semibold ${off() ? "text-muted-foreground" : "text-foreground"}`}
            role="header"
          >
            {t().name}
          </Text>
          <View class="min-w-0 flex-row items-center gap-1.5">
            <BaseButton
              testID="agent-automation-detail-owner"
              accessibilityLabel={tf("Open {name}", "打开 {name}", { name: ownerName(t()) })}
              disabled={t().target.type === "spawn"}
              onPress={goToOwner}
              class={`-mx-1 min-w-0 shrink rounded-full px-1 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <OwnerMark trigger={t()} size={15} />
            </BaseButton>
            <Text class={`${uiType("xs")} text-subtle`}>·</Text>
            <Text testID="agent-automation-detail-kind" class={`shrink-0 ${uiType("xs")} text-subtle`}>
              {sourceKindLabel(t().source.type)}
            </Text>
            <If when={state() !== "watching" && !diag()}>
              <>
                <Text class={`${uiType("xs")} text-subtle`}>·</Text>
                <Text testID="agent-automation-detail-standing" class={`shrink-0 ${uiType("xs")} ${stateCopy().tone}`}>
                  {stateCopy().text}
                </Text>
              </>
            </If>
          </View>
        </View>
        <View class="shrink-0 flex-row items-center gap-2 pt-1">
          <Switch
            testID="agent-automation-detail-switch"
            checked={t().enabled}
            onChange={(on) => void setAutomationEnabled(t().id, on)}
            label={tf("Enable {name}", "启用 {name}", { name: t().name })}
          />
          <Popover
            open={menuOpen()}
            onOpenChange={(event) => menuOpen.set(event.open)}
            placement="bottom"
            align="end"
            offset={6}
            margin={12}
            closeOnEscape
            closeOnPressOutside
            popupClass={`w-48 p-1 ${POPUP}`}
            popupStyle={popupStyle("bottom", "end")}
            popupStartingStyle={popupHiddenStyle("bottom", "end")}
            popupEndingStyle={popupLeavingStyle("bottom", "end")}
            trigger={
              <IconButton
                testID="agent-automation-more"
                icon="more"
                size="sm"
                label={tr("More", "更多")}
              />
            }
          >
            <View testID="agent-automation-more-menu" class="gap-0.5">
              <DetailMenuItem
                testID="agent-automation-run-now"
                label={tr("Run now", "立即运行")}
                disabled={isTestingAutomation(t().id)}
                onPress={() => closeAnd(() => void testAutomation(t().id, runNowMode(t())))}
              />
              <DetailMenuItem testID="agent-automation-edit" label={tr("Edit", "编辑")} onPress={() => closeAnd(props.onEdit)} />
              <If when={copyLabel(t())}>
                {(label) => (
                  <DetailMenuItem
                    testID="agent-automation-copy"
                    label={label()}
                    onPress={() => closeAnd(() => void copyText(triggerSnippet(t())))}
                  />
                )}
              </If>
              <If when={t().source.type === "webhook"}>
                <DetailMenuItem
                  testID="agent-automation-rotate"
                  label={tr("Rotate Key…", "轮换密钥…")}
                  onPress={() => closeAnd(() => void confirmRotate(t()))}
                />
              </If>
              <View class="mx-1.5 my-1 h-px bg-border" />
              <DetailMenuItem
                testID="agent-automation-delete"
                label={tr("Delete…", "删除…")}
                destructive
                onPress={() => closeAnd(() => void confirmDeleteAutomation(t()))}
              />
            </View>
          </Popover>
        </View>
      </View>

      <Scroll class="min-h-0 flex-1 pt-6" contentClass="gap-6 pb-8">
        <If when={diag()}>
          {(diagnostic) => <AutomationDiagnosticCard trigger={t()} diagnostic={diagnostic()} onEdit={props.onEdit} />}
        </If>
        <DetailSection title={tr("Runs", "触发条件")}>
          <View class="gap-1">
            <Text testID="agent-automation-detail-runs" class={`${uiType("base")} leading-relaxed text-foreground`}>
              {detailRunsSummary(t(), backend().home())}
            </Text>
            <If when={t().source.type === "schedule" && t().nextAt}>
              <Text class={`${uiType("xs")} text-subtle`}>{tf("Next run: {when}", "下次运行：{when}", { when: new Date(t().nextAt!).toLocaleString() })}</Text>
            </If>
          </View>
        </DetailSection>
        <If when={t().prompt.trim()}>
          <Instructions prompt={t().prompt} />
        </If>
        <If when={hasSourceDetails()}>
          <DetailSection title={tr("What to listen to", "监听什么")}>
            <SourceBlock trigger={t()} hideLastChecked={hideLastChecked()} />
          </DetailSection>
        </If>
        <RecentRuns trigger={t()} />
      </Scroll>
    </View>
  );
}

/** Conversation-first quiet start: chat creation is primary, manual creation stays secondary. */
function EmptyState(props: { filtered?: boolean; onResetFilter?: () => void; onCreate: (preset: TriggerSourceType) => void }) {
  return (
    <View testID="agent-automations-empty" class="min-h-0 flex-1 items-center justify-center gap-2 px-8 py-16">
      <EmptyMark kind="automation" testID="agent-automations-empty-mark" />
      <Text class={`mt-1 ${uiType("md")} font-medium text-foreground`}>
        {props.filtered ? tr("No matching automations", "没有匹配的自动化任务") : tr("No automations watching yet", "当前没有值守中的自动化")}
      </Text>
      <Text class={`max-w-96 text-center ${uiType("sm")} leading-relaxed text-muted-foreground`}>
        {props.filtered
          ? tr("Try showing all Super Agents, or ask one in chat to watch something for you.", "可以切换查看全部助手，或在对话里让它帮你盯着点什么。")
          : tr(
              "Say “watch … for me” in any Super Agent chat to set one up automatically.",
              "在任意助手对话里直接说「帮我盯着……」，即可自动创建值守任务。",
            )}
      </Text>
      <View class="mt-2 flex-row items-center gap-2">
        <If when={props.filtered && props.onResetFilter}>
          <Button testID="agent-automations-reset-filter" size="sm" variant="secondary" label={tr("Show all", "查看全部")} onPress={() => props.onResetFilter?.()} />
        </If>
        <Button
          testID="agent-automations-empty-create"
          size="sm"
          variant="ghost"
          icon="plus"
          label={tr("Create manually", "手动新建")}
          onPress={() => props.onCreate("schedule")}
        />
      </View>
    </View>
  );
}

/**
 * The global read-first live Automations watchboard covering all Super Agents.
 * Every row shows the executing agent's 18px avatar, trigger name, concise
 * schedule/condition summary, live status dot, last fired time, and one-tap Switch.
 */
export function AgentAutomationsTab(props: {
  personaId?: () => string;
  initialTriggerId?: () => string | undefined;
  initialFilterPersonaId?: () => string | undefined;
  initialCreatePreset?: () => TriggerSourceType | undefined;
  initialCreatePersonaId?: () => string | undefined;
  initialEditTriggerId?: () => string | undefined;
  handleRef?: (h: AgentAutomationsHandle | undefined) => void;
}) {
  const width = signal(1024);
  const mode = signal<PaneMode>("detail");
  const selectedId = signal<string | undefined>(undefined);
  const ownerFilter = signal<OwnerFilter>(
    props.initialFilterPersonaId?.() ? `persona:${props.initialFilterPersonaId()!}` : "all",
  );
  const filterMenuOpen = signal(false);
  const narrowPane = signal<"list" | "content">("list");
  const draft = signal<TriggerDraft | undefined>(undefined);
  const saving = signal(false);

  if (!automationsReady()) void loadAutomations();

  const ownerKeyOf = (trigger: Trigger): OwnerFilter => {
    const pid = triggerOwnerPersonaId(trigger);
    return pid ? `persona:${pid}` : "other";
  };

  const ownerGroups = () => {
    const counts = new Map<OwnerFilter, number>();
    for (const trigger of automations()) {
      const key = ownerKeyOf(trigger);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };

  const ownerOptions = () => {
    const counts = ownerGroups();
    const out: { value: OwnerFilter; personaId?: string; label: string; count: number }[] = [];
    for (const [key, count] of counts.entries()) {
      if (key === "other") {
        out.push({ value: "other", label: tr("Other sessions", "其他会话"), count });
      } else if (key.startsWith("persona:")) {
        const pid = key.slice("persona:".length);
        out.push({ value: key, personaId: pid, label: personaOf(pid).name, count });
      }
    }
    return out.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  };

  const rows = () => {
    const filter = ownerFilter();
    const paused = automationsPaused();
    const list = filter === "all" ? automations() : automations().filter((trigger) => ownerKeyOf(trigger) === filter);
    const rank = (trigger: Trigger) => {
      const s = standing(trigger, paused);
      if (s === "watching") return 0;
      if (s === "error" || s === "stopped") return 1;
      if (s === "paused") return 2;
      return 3;
    };
    return [...list].sort((a, b) => rank(a) - rank(b) || (b.lastFiredAt ?? b.updatedAt) - (a.lastFiredAt ?? a.updatedAt));
  };

  const narrow = () => width() < 760;
  const selectedTrigger = () => automationOf(selectedId());

  const selectDetail = (id: string) => {
    selectedId.set(id);
    draft.set(undefined);
    mode.set("detail");
    narrowPane.set("content");
  };
  const startEdit = (id: string) => {
    const trigger = automationOf(id);
    if (!trigger) return;
    selectedId.set(id);
    draft.set(draftOf(trigger, draftDefaults()));
    mode.set("edit");
    narrowPane.set("content");
  };
  const startCreate = (preset: TriggerSourceType = "schedule", ownerOverride?: string) => {
    const next = draftForPreset(preset, draftDefaults());
    const filter = ownerFilter();
    const owner =
      ownerOverride ??
      (filter.startsWith("persona:") ? filter.slice("persona:".length) : undefined) ??
      props.personaId?.();
    if (owner && owner !== "default") next.personaId = owner;
    draft.set(next);
    mode.set("create");
    narrowPane.set("content");
  };
  const finishEditor = () => {
    const wasEditing = mode() === "edit";
    draft.set(undefined);
    mode.set("detail");
    narrowPane.set(wasEditing || !narrow() ? "content" : "list");
  };

  const rowMenu = (trigger: Trigger): MenuItem[] => {
    const id = trigger.id;
    const busy = isTestingAutomation(id);
    const copy = copyLabel(trigger);
    return [
      { label: tr("View Details", "查看详情"), onSelect: () => selectDetail(id) },
      { label: tr("Edit…", "编辑…"), onSelect: () => startEdit(id) },
      { label: toggleLabel(trigger), onSelect: () => void setAutomationEnabled(id, !trigger.enabled) },
      { type: "separator" },
      { label: tr("Run now", "立即运行"), disabled: busy, onSelect: () => void testAutomation(id, runNowMode(trigger)) },
      ...(copy ? [{ label: copy, onSelect: () => void copyText(triggerSnippet(trigger)) }] : []),
      { type: "separator" },
      { label: tr("Delete…", "删除…"), onSelect: () => void confirmDeleteAutomation(trigger) },
    ];
  };

  const save = async () => {
    const form = draft();
    if (!form || saving() || draftProblem(form)) return;
    saving.set(true);
    try {
      const input = inputOf(form, backend().home());
      const saved = form.id ? await updateAutomation(form.id, input) : await createAutomation(input);
      if (saved) {
        selectedId.set(saved.id);
        draft.set(undefined);
        mode.set("detail");
        narrowPane.set("content");
      }
    } finally {
      saving.set(false);
    }
  };

  const handle: AgentAutomationsHandle = {
    startCreate,
    handleBack: () => {
      if (mode() === "edit" || mode() === "create") {
        finishEditor();
        return true;
      }
      if (narrow() && narrowPane() === "content" && selectedId()) {
        narrowPane.set("list");
        return true;
      }
      return false;
    },
  };
  props.handleRef?.(handle);
  cleanup(() => props.handleRef?.(undefined));

  let lastInitialTrigger: string | undefined;
  effect(() => {
    const id = props.initialTriggerId?.();
    if (!id) {
      lastInitialTrigger = undefined;
      return;
    }
    if (id !== lastInitialTrigger) {
      lastInitialTrigger = id;
      ownerFilter.set("all");
      selectDetail(id);
    }
  });
  let lastFilterPersona: string | undefined;
  effect(() => {
    const pid = props.initialFilterPersonaId?.();
    if (!pid) {
      lastFilterPersona = undefined;
      return;
    }
    if (pid !== lastFilterPersona) {
      lastFilterPersona = pid;
      ownerFilter.set(`persona:${pid}`);
    }
  });
  let lastCreatePreset: TriggerSourceType | undefined;
  effect(() => {
    const preset = props.initialCreatePreset?.();
    if (!preset) {
      lastCreatePreset = undefined;
      return;
    }
    if (preset !== lastCreatePreset) {
      lastCreatePreset = preset;
      startCreate(preset, props.initialCreatePersonaId?.());
      updateAutomationsStageView({ createAutomation: undefined });
    }
  });

  let lastInitialEditTrigger: string | undefined;
  effect(() => {
    const id = props.initialEditTriggerId?.();
    if (!id) {
      lastInitialEditTrigger = undefined;
      return;
    }
    if (id !== lastInitialEditTrigger) {
      lastInitialEditTrigger = id;
      ownerFilter.set("all");
      startEdit(id);
      updateAutomationsStageView({ editTriggerId: undefined });
    }
  });

  effect(() => {
    if (!automationsReady()) return;
    const visible = rows();
    const selected = selectedId();
    if (selected && !automationOf(selected)) {
      selectedId.set(visible[0]?.id);
      if (mode() === "edit") {
        draft.set(undefined);
        mode.set("detail");
      }
      return;
    }
    if (mode() === "detail" && visible.length > 0 && (!selected || !visible.some((item) => item.id === selected))) {
      selectedId.set(visible[0]!.id);
    }
  });

  function Row(props: { trigger: Trigger }) {
    const t = () => props.trigger;
    const ownerId = () => triggerOwnerPersonaId(t());
    const state = () => standing(t(), automationsPaused());
    const diag = () => diagnosticOf(t(), automationsPaused());
    const abnormal = () => state() === "error" || state() === "stopped";
    const cadence = () => cadenceLabel(t().source);
    const off = () => state() === "paused" || state() === "completed";
    const selected = () => mode() !== "create" && selectedId() === t().id;
    const lastFiredText = () => {
      const firedAt = t().lastFiredAt;
      return firedAt ? ago(firedAt, Date.now()) : undefined;
    };
    const line = () => {
      if (state() === "paused") return { text: t().enabled ? tr("Paused (all)", "已暂停（全局）") : tr("Paused", "已暂停"), tone: "text-subtle" };
      if (state() === "completed") return { text: tr("Completed", "已完成"), tone: "text-subtle" };
      return { text: runsSummary(t(), backend().home()), tone: "text-muted-foreground" };
    };
    return (
      <View testID={`agent-automation-row-${t().id}`} class="relative">
        <BaseButton
          accessibilityLabel={t().name}
          selected={selected()}
          onPress={() => selectDetail(t().id)}
          onContextMenu={(e: ContextMenuEvent) => void Menu.popup(rowMenu(t()), e.pagePosition)}
          class={`${uiMinHeight(54)} w-full flex-row items-center gap-2.5 rounded-lg corner-squircle px-2.5 py-2.5 pr-14 ${PRESS} ${FOCUS_RING} ${selected() ? "bg-accent" : "hover:bg-accent/60 active:bg-accent"}`}
        >
          <View class="shrink-0" tooltip={tip(ownerName(t()), undefined, "top")}>
            <If
              when={ownerId()}
              else={
                <View class="size-[18px] items-center justify-center rounded-full bg-muted">
                  <Icon name={t().target.type === "spawn" ? "agents" : "message"} size={11} tone="subtle" />
                </View>
              }
            >
              {(pid) => <OwnerAvatar personaId={pid()} size={18} />}
            </If>
          </View>
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class={`truncate ${uiType("base")} font-medium ${off() ? "text-muted-foreground" : "text-foreground"}`}>
              {t().name}
            </Text>
            <If
              when={abnormal()}
              else={
                <View class="min-w-0 flex-row items-center gap-1">
                  <Text class={`min-w-0 shrink truncate ${uiType("xs")} ${line().tone}`}>{line().text}</Text>
                  <If when={lastFiredText()}>
                    {(when) => (
                      <>
                        <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>·</Text>
                        <Text testID={`agent-automation-fired-${t().id}`} class={`shrink-0 tabular-nums ${uiType("xs")} text-subtle`}>
                          {when()}
                        </Text>
                      </>
                    )}
                  </If>
                </View>
              }
            >
              <View
                class="min-w-0 flex-row items-center gap-1"
                tooltip={platform.desktop && diag()?.message ? tip(diag()!.message, undefined, "top") : undefined}
              >
                <View testID={`agent-automation-status-icon-${t().id}`} class="shrink-0">
                  <Icon
                    name={state() === "error" ? "alert" : "pause"}
                    size={11}
                    tone={state() === "error" ? "muted-foreground" : "subtle"}
                  />
                </View>
                <Text
                  testID={`agent-automation-status-${t().id}`}
                  class={`shrink-0 ${uiType("xs")} text-muted-foreground`}
                >
                  {state() === "error" ? tr("Didn't succeed", "检查未成功") : tr("Stopped", "已停止")}
                </Text>
                <If when={cadence()}>
                  {(label) => (
                    <Text testID={`agent-automation-cadence-${t().id}`} class={`min-w-0 shrink truncate ${uiType("xs")} text-subtle`}>
                      {`· ${label()}`}
                    </Text>
                  )}
                </If>
                <If when={diag()?.at}>
                  {(at) => (
                    <Text testID={`agent-automation-problem-at-${t().id}`} class={`shrink-0 tabular-nums ${uiType("xs")} text-subtle`}>
                      {`· ${ago(at(), Date.now())}`}
                    </Text>
                  )}
                </If>
              </View>
            </If>
          </View>
        </BaseButton>
        <View class="absolute inset-y-0 right-2.5 justify-center">
          <Switch
            testID={`agent-automation-switch-${t().id}`}
            checked={t().enabled}
            onChange={(on) => void setAutomationEnabled(t().id, on)}
            label={tf("Enable {name}", "启用 {name}", { name: t().name })}
          />
        </View>
      </View>
    );
  }

  const activeFilterPersonaId = () => {
    const f = ownerFilter();
    return f.startsWith("persona:") ? f.slice("persona:".length) : undefined;
  };
  const filterTriggerLabel = () => {
    const f = ownerFilter();
    if (f === "all") return tf("All ({count})", "全部 ({count})", { count: automations().length });
    if (f === "other") return tr("Other sessions", "其他会话");
    return personaOf(f.slice("persona:".length)).name;
  };

  const listColumn = (fullWidth: boolean): JSX.Element => (
    <View testID="agent-automations-list" class={`${fullWidth ? "w-full flex-1" : "w-[316px] shrink-0 border-r-[0.5px]"} border-hairline flex-col`}>
      <If when={automationsPaused()}>
        <BaseButton
          testID="agent-automations-resume"
          accessibilityLabel={tr("Resume All", "全部恢复")}
          onPress={() => void setAutomationsPaused(false)}
          class={`m-2 mb-1 ${uiHeight(28)} flex-row items-center gap-1.5 rounded-lg corner-squircle bg-muted/50 px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/60`}
        >
          <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-muted-foreground`}>{tr("All automations are paused", "全部自动化已暂停")}</Text>
          <Text class={`shrink-0 ${uiType("xs")} font-medium text-foreground`}>{tr("Resume All", "全部恢复")}</Text>
        </BaseButton>
      </If>
      <If when={ownerOptions().length > 1 || ownerFilter() !== "all"}>
        <View testID="agent-automations-scope" class="mx-2 mb-0.5 mt-2 flex-row items-center justify-between gap-2">
          <Popover
            open={filterMenuOpen()}
            onOpenChange={(event) => filterMenuOpen.set(event.open)}
            placement="bottom"
            align="start"
            offset={6}
            margin={12}
            closeOnEscape
            closeOnPressOutside
            popupClass={`w-56 p-1 ${POPUP}`}
            popupStyle={popupStyle("bottom", "start")}
            popupStartingStyle={popupHiddenStyle("bottom", "start")}
            popupEndingStyle={popupLeavingStyle("bottom", "start")}
            trigger={
              <BaseButton
                testID="agent-automations-owner-filter"
                accessibilityLabel={filterTriggerLabel()}
                class={`${uiHeight(26)} max-w-full flex-row items-center gap-1.5 rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <If when={activeFilterPersonaId()}>
                  {(pid) => <OwnerAvatar personaId={pid()} size={15} />}
                </If>
                <Text class={`min-w-0 shrink truncate ${uiType("xs")} font-medium text-muted-foreground`}>{filterTriggerLabel()}</Text>
                <Icon name="chevronDown" size={11} tone="subtle" />
              </BaseButton>
            }
          >
            <Scroll class="max-h-72">
              <BaseButton
                testID="agent-automations-filter-all"
                role="radio"
                selected={ownerFilter() === "all"}
                onPress={() => {
                  ownerFilter.set("all");
                  filterMenuOpen.set(false);
                }}
                class={`${uiMinHeight(30)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} hover:bg-accent`}
              >
                <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} ${ownerFilter() === "all" ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                  {tr("All", "全部")}
                </Text>
                <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>{automations().length}</Text>
                <View class="w-4 shrink-0 items-center">{ownerFilter() === "all" ? <Icon name="check" size={13} tone="brand-text" /> : null}</View>
              </BaseButton>
              <Each of={ownerOptions()} key={(option) => option.value}>
                {(option) => {
                  const selected = () => ownerFilter() === option().value;
                  return (
                    <BaseButton
                      testID={`agent-automations-filter-${option().value}`}
                      role="radio"
                      selected={selected()}
                      onPress={() => {
                        ownerFilter.set(option().value);
                        filterMenuOpen.set(false);
                      }}
                      class={`${uiMinHeight(30)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} hover:bg-accent`}
                    >
                      <If
                        when={option().personaId}
                        else={<Icon name="message" size={13} tone="subtle" />}
                      >
                        {(pid) => <OwnerAvatar personaId={pid()} size={16} />}
                      </If>
                      <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                        {option().label}
                      </Text>
                      <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>{option().count}</Text>
                      <View class="w-4 shrink-0 items-center">{selected() ? <Icon name="check" size={13} tone="brand-text" /> : null}</View>
                    </BaseButton>
                  );
                }}
              </Each>
            </Scroll>
          </Popover>
        </View>
      </If>
      <Scroll class="min-h-0 flex-1" contentClass="px-2 py-2 gap-0.5">
        <Each of={rows()} key={(trigger) => trigger.id}>
          {(trigger) => <Row trigger={trigger()} />}
        </Each>
      </Scroll>
    </View>
  );

  const content = (): JSX.Element => {
    const form = draft();
    if ((mode() === "edit" || mode() === "create") && form) {
      return (
        <View class="min-h-0 flex-1">
          <View class="mx-auto flex min-h-0 w-full max-w-[640px] flex-1 px-8 py-5">
            <Editor draft={form} saving={saving()} onChange={(next) => draft.set(next)} onSave={() => void save()} onCancel={finishEditor} />
          </View>
        </View>
      );
    }
    if (!automationsReady()) return <View class="min-h-0 flex-1" />;
    const trigger = selectedTrigger();
    if (mode() === "detail" && trigger && rows().some((item) => item.id === trigger.id)) {
      return (
        <View class="min-h-0 flex-1">
          <View class="mx-auto min-h-0 w-full max-w-[640px] flex-1 px-8 py-6">
            <Detail trigger={trigger} narrow={narrow()} onBack={() => narrowPane.set("list")} onEdit={() => startEdit(trigger.id)} />
          </View>
        </View>
      );
    }
    return (
      <EmptyState
        filtered={ownerFilter() !== "all" && automations().length > 0}
        onResetFilter={() => ownerFilter.set("all")}
        onCreate={startCreate}
      />
    );
  };

  return (
    <View
      testID="agent-automations-tab"
      class="flex-1 min-h-0"
      onLayout={(e) => {
        const next = e.bounds.size.width;
        if (next > 0 && Math.abs(next - width()) > 0.5) width.set(next);
      }}
    >
      <If when={!narrow()}>
        <If when={rows().length > 0 || mode() !== "detail" || ownerFilter() !== "all"} else={content()}>
          <View class="flex-row flex-1 min-h-0">
            {listColumn(false)}
            <View class="flex-1 min-w-0">{content()}</View>
          </View>
        </If>
      </If>
      <If when={narrow() && narrowPane() === "list" && mode() === "detail" && rows().length > 0}>{listColumn(true)}</If>
      <If when={narrow() && !(narrowPane() === "list" && mode() === "detail" && rows().length > 0)}>
        <View class="flex-1 min-h-0">{content()}</View>
      </If>
    </View>
  );
}
