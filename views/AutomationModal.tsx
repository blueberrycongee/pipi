import { cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import type { JSX } from "nsh";
import { AlertDialog, Button as BaseButton, Input, Popover } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import type { RuntimeMode } from "../agents/types";
import {
  ago,
  baselineSummary,
  conditionNeedsValue,
  conditionsFor,
  conditionText,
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
  type TargetKind,
  type TriggerDraft,
  triggerOwnerPersonaId,
  triggerSnippet,
  type ScheduleMode,
} from "../lib/automation";
import { relativeTime, tildePath } from "../lib/format";
import { activeLanguage, runtimeModeText, tf, tr } from "../lib/i18n";
import type { CommandMode, HttpCondition, HttpExtract, SessionEventKind, Trigger, TriggerSourceType } from "../pi/triggers";
import {
  activeAgentId,
  availableAgents,
  copyText,
  daemonSessions,
  daemonSessionTitle,
  ensurePersonalAgent,
  focusComposer,
  personalAgentIds,
  personalAgents,
  personaCoatOf,
  send,
  setDraft,
  workspacePath,
} from "../store/app";
import { backend } from "../store/backend";
import {
  automationEvents,
  automationModal,
  automationOf,
  automationsPaused,
  automationsReady,
  closeAutomationModal,
  createAutomation,
  deleteAutomation,
  isTestingAutomation,
  openAutomationDetail,
  openAutomationEdit,
  setAutomationEnabled,
  setAutomationWebhookPort,
  testAutomation,
  updateAutomation,
  webhookPort,
  webhookPortError,
  type AutomationModalState,
} from "../store/triggers";
import { openDaemonSessionTab } from "../store/tabs";
import { Button, IconButton } from "../ui/Button";
import { Segmented, Switch, TextField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { FloatingLayer, popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, POPUP, PRESS, PRESS_SCALE } from "../ui/styles";
import { uiHeight, uiIconSize, uiMinHeight, uiType } from "../ui/typography";
import { PersonaAvatar } from "./PersonaAvatar";

/**
 * The window's one automation layer, mounted at the top of `Shell` so its scrim
 * covers the whole window — sidebar and strip included. It reads a trigger
 * whole (where it listens, what it says, a webhook's address and key), turns
 * it off and on, deletes it, and changes or makes one in place. Every way in
 * opens this: the chat's receipt line, a `pipi://automation/<id>` link in a
 * reply, a Super Agent's drawer.
 */

const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];
/** What a hidden key reads as. */
const MASK = "•".repeat(36);

// ── Super Agents, as the automation surfaces name them ─────────────────────────

/** A Super Agent by its persona id: its name, avatar and coat — Pip before its session exists. */
export function personaOf(personaId: string | undefined) {
  const id = personaId || "default";
  const entry = personalAgents().find((persona) => (persona.personaId ?? "default") === id);
  return {
    id,
    name: entry ? daemonSessionTitle(entry, "Pip") : id === "default" ? "Pip" : id,
    avatar: entry?.avatar,
    coat: personaCoatOf(entry ?? { personaId: id }),
    sessionId: entry?.id,
    presetId: entry?.presetId,
  };
}

/** A Super Agent's avatar in a circle of `size`. */
export function OwnerAvatar(props: { personaId: string | undefined; size: number }) {
  const persona = () => personaOf(props.personaId);
  return (
    <View class="shrink-0 overflow-hidden rounded-full" style={{ width: props.size, height: props.size }}>
      <PersonaAvatar avatar={() => persona().avatar} coat={() => persona().coat} size={persona().avatar ? props.size : Math.round(props.size * 0.82)} accessibilityLabel={persona().name} />
    </View>
  );
}

const sessionName = (sessionId: string) => {
  const session = daemonSessions().find((item) => item.id === sessionId);
  return session ? daemonSessionTitle(session) : undefined;
};
const agentName = (agentId: string) => availableAgents().find((agent) => agent.id === agentId)?.name ?? agentId;

/** Who a trigger belongs to, in a few words: a Super Agent's name, an open session's title, or the new session it starts. */
export function ownerName(trigger: Trigger): string {
  const target = trigger.target;
  if (target.type === "persona") return personaOf(target.personaId).name;
  if (target.type === "session") return sessionName(target.sessionId) ?? tr("A session", "一个会话");
  return tf("New {agent} session", "新开 {agent} 会话", { agent: agentName(target.agent) });
}

/** The owner as a mark: the Super Agent's avatar, or an icon for a session. */
export function OwnerMark(props: { trigger: Trigger; size?: number; quiet?: boolean }) {
  const size = () => props.size ?? 14;
  return (
    <View class="shrink-0 flex-row items-center gap-1">
      <If when={triggerOwnerPersonaId(props.trigger)} else={<Icon name={props.trigger.target.type === "spawn" ? "agents" : "message"} size={size() - 2} tone="subtle" />}>
        {(id) => <OwnerAvatar personaId={id()} size={size()} />}
      </If>
      <Text class={`max-w-36 truncate ${uiType("xs")} ${props.quiet ? "text-subtle" : "text-muted-foreground"}`}>{ownerName(props.trigger)}</Text>
    </View>
  );
}

/** A Super Agent's conversation, with words waiting in its composer for the person to finish and send. */
export async function draftForPersona(personaId: string, text: string) {
  const id = await ensurePersonalAgent(personaId);
  if (!id) return;
  openDaemonSessionTab(id);
  setDraft(text);
  focusComposer();
}

// ── What is done to a trigger ─────────────────────────────────────────────────

export async function confirmDeleteAutomation(trigger: Trigger): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: tr("Delete this automation?", "删除此自动化？"),
    description: tf("“{name}” will stop listening. Sessions it started are kept.", "「{name}」将停止监听，它开启过的会话会保留。", { name: trigger.name }),
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Delete", "删除"), role: "destructive", id: "delete" },
    ],
  });
  if (action !== "delete") return false;
  await deleteAutomation(trigger.id);
  return true;
}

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

export const pollsSource = (trigger: Trigger) => trigger.source.type === "http" || trigger.source.type === "command";
const toggleLabel = (trigger: Trigger) => (trigger.enabled ? tr("Pause", "暂停") : tr("Resume", "恢复"));
const copyLabel = (trigger: Trigger) =>
  trigger.source.type === "webhook" ? tr("Copy curl", "复制 curl") : trigger.source.type === "topic" ? tr("Copy pipi emit", "复制 pipi emit") : tr("Copy test command", "复制测试命令");

/** Everything done to one trigger from a list, as a row's ⋯ and its right-click both offer it. */
export function triggerMenu(trigger: Trigger): MenuItem[] {
  const id = trigger.id;
  const busy = isTestingAutomation(id);
  return [
    { label: tr("View Details", "查看详情"), onSelect: () => openAutomationDetail(id) },
    { label: tr("Edit…", "编辑…"), onSelect: () => openAutomationEdit(id) },
    { label: toggleLabel(trigger), onSelect: () => void setAutomationEnabled(id, !trigger.enabled) },
    { type: "separator" },
    ...(pollsSource(trigger) ? [{ label: tr("Check now", "立即检查"), disabled: busy, onSelect: () => void testAutomation(id, "baseline") }] : []),
    { label: tr("Test fire", "测试触发"), disabled: busy, onSelect: () => void testAutomation(id, "fire") },
    { label: copyLabel(trigger), onSelect: () => void copyText(triggerSnippet(trigger)) },
    { type: "separator" },
    { label: tr("Delete…", "删除…"), onSelect: () => void confirmDeleteAutomation(trigger) },
  ];
}

/** How a trigger stands, in a word or two, and the tone it is said in. */
export function standingText(trigger: Trigger, pausedAll: boolean): { text: string; tone: string } {
  switch (standing(trigger, pausedAll)) {
    case "watching":
      return { text: tr("Active", "运行中"), tone: "text-muted-foreground" };
    case "paused":
      return trigger.enabled ? { text: tr("Paused (all)", "已暂停（全局）"), tone: "text-warning" } : { text: tr("Paused", "已暂停"), tone: "text-subtle" };
    case "completed":
      return { text: tr("Completed", "已完成"), tone: "text-subtle" };
    case "stopped":
      return { text: tr("Stopped", "已停止"), tone: "text-destructive" };
    default:
      return { text: tr("Error", "出错"), tone: "text-destructive" };
  }
}

// ── Pieces ────────────────────────────────────────────────────────────────────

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

/** What it last did: up to three of its own events, the session each woke a press away. */
function RecentRuns(props: { trigger: Trigger }) {
  const events = () => automationEvents().filter((event) => event.triggerId === props.trigger.id).slice(0, 3);
  return (
    <If when={events().length > 0}>
      <View>
        <Label>{tr("Recent runs", "最近运行")}</Label>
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
                  closeAutomationModal();
                  openDaemonSessionTab(id, { newTab: true });
                }}
                class={`-mx-2 ${uiMinHeight(28)} flex-row items-center gap-1.5 rounded-md corner-squircle px-2 ${FOCUS_RING} ${reachable() ? `${PRESS} hover:bg-accent` : ""}`}
              >
                <Text class={`shrink-0 tabular-nums ${uiType("xs")} text-subtle`}>{relativeTime(event().at, Date.now(), activeLanguage())}</Text>
                <Text class={`${uiType("xs")} text-subtle`}>·</Text>
                <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} ${event().outcome === "error" ? "text-destructive" : "text-muted-foreground"}`}>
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
  );
}

/** What only this kind of source has to say: a webhook's address and key, a watch's baseline, a folder's path. */
function SourceBlock(props: { trigger: Trigger }) {
  const t = () => props.trigger;
  const secret = () => (t().source.type === "webhook" ? (t().source as { secret?: string }).secret : undefined);
  const hint = () => (t().source.type === "webhook" ? (t().source as { secretHint?: string }).secretHint : undefined);
  const url = () => t().webhook?.url ?? `http://127.0.0.1:<port>/hooks/${t().id}`;
  const problem = () => t().sourceError || t().disabledReason;
  return (
    <View class="gap-3">
      <If when={problem()}>
        {(text) => (
          <View class="rounded-xl corner-squircle bg-destructive/8 px-3 py-2">
            <Text testID="automation-problem" class={`${uiType("xs")} leading-relaxed text-destructive`}>
              {text()}
            </Text>
          </View>
        )}
      </If>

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

      <If when={pollsSource(t())}>
        <View class="gap-1.5">
          <View class="flex-row items-center gap-2">
            <Text class={`min-w-0 flex-1 ${uiType("xs")} text-subtle`}>
              {t().watch?.checkedAt ? tf("Last checked {when}", "上次检查：{when}", { when: ago(t().watch!.checkedAt!, Date.now()) }) : tr("Not checked yet", "尚未检查")}
            </Text>
            <Button testID="automation-check" icon="refresh" size="sm" variant="ghost" label={tr("Check now", "立即检查")} disabled={isTestingAutomation(t().id)} onPress={() => void testAutomation(t().id, "baseline")} />
          </View>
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

      <RecentRuns trigger={t()} />
    </View>
  );
}

/** The layer's default: one trigger read whole, its few actions at the foot. */
function Detail(props: { trigger: Trigger }) {
  const t = () => props.trigger;
  const owner = () => triggerOwnerPersonaId(t());
  const state = () => standingText(t(), automationsPaused());
  const goToOwner = () => {
    const target = t().target;
    closeAutomationModal();
    if (target.type === "persona") {
      void ensurePersonalAgent(target.personaId ?? "default").then((id) => id && openDaemonSessionTab(id));
    } else if (target.type === "session") openDaemonSessionTab(target.sessionId);
  };
  const more = () => {
    const trigger = t();
    const id = trigger.id;
    const personaId = owner();
    const busy = isTestingAutomation(id);
    void Menu.popup([
      ...(personaId
        ? [
            {
              label: tf("Ask {name} to Adjust…", "让 {name} 调整…", { name: personaOf(personaId).name }),
              onSelect: () => {
                closeAutomationModal();
                void draftForPersona(personaId, tf("Help me adjust the automation “{name}”: ", "帮我调整自动化「{name}」：", { name: trigger.name }));
              },
            },
            { type: "separator" as const },
          ]
        : []),
      ...(pollsSource(trigger) ? [{ label: tr("Check now", "立即检查"), disabled: busy, onSelect: () => void testAutomation(id, "baseline") }] : []),
      { label: tr("Test fire", "测试触发"), disabled: busy, onSelect: () => void testAutomation(id, "fire") },
      ...(trigger.source.type === "webhook" || trigger.source.type === "topic" ? [{ label: copyLabel(trigger), onSelect: () => void copyText(triggerSnippet(trigger)) }] : []),
      ...(trigger.source.type === "webhook" && trigger.source.secret ? [{ type: "separator" as const }, { label: tr("Rotate Key…", "轮换密钥…"), onSelect: () => void confirmRotate(trigger) }] : []),
    ]);
  };
  return (
    <View testID={`automation-detail-${t().id}`} class="min-h-0 shrink">
      <View class="flex-row items-start gap-2 px-6 pb-3 pt-5">
        <View class="min-w-0 flex-1">
          <Text testID="automation-detail-name" class={`line-clamp-2 ${uiType("lg")} font-semibold text-foreground`} role="header">
            {t().name}
          </Text>
          <View class="mt-1 min-w-0 flex-row items-center gap-1.5">
            <Text testID="automation-detail-standing" class={`shrink-0 ${uiType("xs")} ${state().tone}`}>
              {state().text}
            </Text>
            <Text class={`${uiType("xs")} text-subtle`}>·</Text>
            <BaseButton
              testID="automation-detail-owner"
              accessibilityLabel={tf("Open {name}", "打开 {name}", { name: ownerName(t()) })}
              disabled={t().target.type === "spawn"}
              onPress={goToOwner}
              class={`-mx-1 min-w-0 shrink rounded-md corner-squircle px-1 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <OwnerMark trigger={t()} />
            </BaseButton>
          </View>
        </View>
        <IconButton testID="automation-detail-more" icon="more" size="sm" label={tr("More", "更多")} onPress={more} />
        <IconButton testID="automation-detail-close" icon="x" size="sm" label={tr("Close", "关闭")} tooltip={false} onPress={closeAutomationModal} />
      </View>

      <Scroll class="min-h-0 shrink" contentClass="gap-5 px-6 pb-4">
        <View>
          <Label>{tr("Runs", "触发条件")}</Label>
          <Text testID="automation-detail-runs" class={`${uiType("base")} text-foreground`}>
            {runsSummary(t(), backend().home())}
          </Text>
          <If when={t().source.type === "schedule" && t().nextAt}>
            <Text class={`mt-0.5 ${uiType("xs")} text-subtle`}>{tf("Next run: {when}", "下次运行：{when}", { when: new Date(t().nextAt!).toLocaleString() })}</Text>
          </If>
        </View>
        <Instructions prompt={t().prompt} />
        <SourceBlock trigger={t()} />
      </Scroll>

      <View class="flex-row items-center gap-2 border-t border-border/60 px-5 pb-4 pt-3">
        <Button
          testID="automation-delete"
          icon="trash"
          variant="danger"
          size="lg"
          label={tr("Delete", "删除")}
          onPress={() => {
            void confirmDeleteAutomation(t()).then((deleted) => deleted && closeAutomationModal());
          }}
        />
        <View class="flex-1" />
        <Button
          testID="automation-toggle"
          icon={t().enabled ? "pause" : "play"}
          size="lg"
          label={toggleLabel(t())}
          stableLabels={[tr("Pause", "暂停"), tr("Resume", "恢复")]}
          onPress={() => void setAutomationEnabled(t().id, !t().enabled)}
        />
        <Button testID="automation-edit" icon="pencil" size="lg" label={tr("Edit", "编辑")} onPress={() => openAutomationEdit(t().id)} />
      </View>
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
                  class={`${uiMinHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} hover:bg-accent focus:bg-accent active:bg-accent`}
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

const draftDefaults = () => ({ cwd: workspacePath() || backend().home(), agent: activeAgentId() });

/** The Super Agents as round chips: the owner a new or changed automation wakes. */
function OwnerPicker(props: { value: string; onChange: (personaId: string) => void }) {
  return (
    <View testID="automation-owner" class="flex-row flex-wrap gap-1.5">
      <Each of={personalAgentIds()}>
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
function Editor(props: { draft: TriggerDraft; saving: boolean; onChange: (draft: TriggerDraft) => void; onSave: () => void; onCancel: () => void; onBack?: () => void }) {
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
    closeAutomationModal();
    void draftForPersona(
      ownerId(),
      editing() ? tf("Help me adjust the automation “{name}”: ", "帮我调整自动化「{name}」：", { name }) : tr("Set up an automation for me: ", "帮我建一个自动化："),
    );
  };

  return (
    <View testID="automation-form" class="min-h-0 shrink">
      <View class="flex-row items-center justify-between gap-2 px-6 pb-2 pt-5">
        <Text class={`${uiType("lg")} font-semibold text-foreground`} role="header">
          {editing() ? tr("Edit automation", "编辑自动化") : tr("New automation", "新建自动化")}
        </Text>
        <IconButton icon="x" size="sm" label={tr("Close", "关闭")} tooltip={false} onPress={props.onCancel} />
      </View>

      <Scroll class="min-h-0 shrink" contentClass="gap-6 px-6 pb-4 pt-2">
        <If when={d().target === "persona"}>
          <View class="flex-row items-center gap-2 rounded-xl corner-squircle bg-muted/50 py-1.5 pl-3 pr-1.5">
            <Text class={`min-w-0 flex-1 ${uiType("xs")} text-muted-foreground`}>
              {editing() ? tf("Rather not by hand? Ask {name} to change it", "不想手动调？直接让 {name} 帮你改", { name: owner().name }) : tf("Easier: tell {name} in a sentence", "更推荐直接和 {name} 说一句让 TA 建", { name: owner().name })}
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

      <View class="flex-row items-center justify-end gap-2 px-6 pb-5 pt-3">
        <If when={props.onBack}>
          {(back) => <Button testID="automation-back" icon="chevronLeft" label={tr("Back", "返回")} variant="ghost" size="lg" onPress={back()} />}
        </If>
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

const WIDTH: Record<AutomationModalState["mode"], string> = {
  detail: "max-w-[460px]",
  edit: "max-w-[500px]",
  create: "max-w-[500px]",
};

/** The layer itself: whichever state the store names, kept whole through its own close. */
export function AutomationModal() {
  /** The last state shown, held while the layer fades out so it never empties mid-close. */
  const shown = signal<AutomationModalState | null>(untracked(automationModal));
  const draft = signal<TriggerDraft | undefined>(undefined);
  const saving = signal(false);

  effect(() => {
    const state = automationModal();
    if (!state) return;
    untracked(() => {
      shown.set(state);
      if (state.mode === "edit") {
        const trigger = automationOf(state.triggerId);
        draft.set(trigger ? draftOf(trigger, draftDefaults()) : undefined);
      } else if (state.mode === "create") {
        const next = draftForPreset(state.preset ?? "schedule", draftDefaults());
        if (state.personaId && state.personaId !== "default") next.personaId = state.personaId;
        draft.set(next);
      }
    });
  });

  // A trigger deleted while it is shown (here, in a list, or by an agent) takes the layer with it.
  effect(() => {
    const state = automationModal();
    if (!state || (state.mode !== "detail" && state.mode !== "edit")) return;
    if (automationsReady() && !automationOf(state.triggerId)) untracked(closeAutomationModal);
  });

  const triggerOf = () => {
    const state = shown();
    return state && (state.mode === "detail" || state.mode === "edit") ? automationOf(state.triggerId) : undefined;
  };
  const save = async () => {
    const form = draft();
    if (!form || saving() || draftProblem(form)) return;
    saving.set(true);
    try {
      const input = inputOf(form, backend().home());
      const saved = form.id ? await updateAutomation(form.id, input) : await createAutomation(input);
      if (saved) openAutomationDetail(saved.id);
    } finally {
      saving.set(false);
    }
  };
  const back = () => {
    const state = shown();
    if (state?.mode === "edit") openAutomationDetail(state.triggerId);
  };

  return (
    <FloatingLayer
      open={automationModal() !== null}
      onClose={closeAutomationModal}
      closeLabel={tr("Close", "关闭")}
      panelClass={`max-h-[84%] w-full rounded-[22px] ${WIDTH[shown()?.mode ?? "detail"]}`}
      testID="automation-modal"
    >
      <If when={shown()?.mode === "detail" ? triggerOf() : undefined}>{(trigger) => <Detail trigger={trigger()} />}</If>
      <If when={shown()?.mode === "edit" || shown()?.mode === "create" ? draft() : undefined}>
        {(form) => <Editor draft={form()} saving={saving()} onChange={(next) => draft.set(next)} onSave={() => void save()} onCancel={closeAutomationModal} onBack={shown()?.mode === "edit" ? back : undefined} />}
      </If>
    </FloatingLayer>
  );
}
