import { Text, View } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { standing, triggerOwnerPersonaId, triggerSnippet } from "../lib/automation";
import { tf, tr } from "../lib/i18n";
import type { Trigger, TriggerTestMode } from "../pi/triggers";
import {
  availableAgents,
  copyText,
  daemonSessions,
  daemonSessionTitle,
  ensurePersonalAgent,
  focusComposer,
  personalAgents,
  personaCoatOf,
  setDraft,
} from "../store/app";
import {
  deleteAutomation,
  isTestingAutomation,
  openAutomationDetail,
  openAutomationEdit,
  setAutomationEnabled,
  testAutomation,
} from "../store/triggers";
import { openDaemonSessionTab } from "../store/tabs";
import { Icon } from "../ui/Icon";
import { uiType } from "../ui/typography";
import { PersonaAvatar } from "./PersonaAvatar";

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

export function confirmDeleteAutomation(trigger: Trigger): boolean {
  deleteAutomation(trigger.id);
  return true;
}

export const pollsSource = (trigger: Trigger) => trigger.source.type === "http" || trigger.source.type === "command";
export const runNowMode = (trigger: Trigger): TriggerTestMode => (pollsSource(trigger) || trigger.source.type === "fs" ? "baseline" : "fire");
export const toggleLabel = (trigger: Trigger) => (trigger.enabled ? tr("Pause", "暂停") : tr("Resume", "恢复"));
export const copyLabel = (trigger: Trigger) => {
  if (trigger.source.type === "webhook") return tr("Copy curl", "复制 curl");
  if (trigger.source.type === "topic") return tr("Copy pipi emit", "复制 pipi emit");
  return undefined;
};

/** Everything done to one trigger from a list, as a row's ⋯ and its right-click both offer it. */
export function triggerMenu(trigger: Trigger): MenuItem[] {
  const id = trigger.id;
  const busy = isTestingAutomation(id);
  const copy = copyLabel(trigger);
  return [
    { label: tr("View Details", "查看详情"), onSelect: () => openAutomationDetail(id) },
    { label: tr("Edit…", "编辑…"), onSelect: () => openAutomationEdit(id) },
    { label: toggleLabel(trigger), onSelect: () => void setAutomationEnabled(id, !trigger.enabled) },
    { type: "separator" },
    { label: tr("Run now", "立即运行"), disabled: busy, onSelect: () => void testAutomation(id, runNowMode(trigger)) },
    ...(copy ? [{ label: copy, onSelect: () => void copyText(triggerSnippet(trigger)) }] : []),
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
      return { text: tr("Stopped", "已停止"), tone: "text-muted-foreground" };
    default:
      return { text: tr("Error", "出错"), tone: "text-muted-foreground" };
  }
}
