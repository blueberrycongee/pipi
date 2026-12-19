import { AlertDialog } from "nsh/base";
import { tr, tf } from "../lib/i18n";
import type { AppConfirmation } from "../pi/daemon";
import { deletePersonalAgent, personalAgents } from "../store/app";
import { groups } from "../store/groups";
import { askDisbandGroup } from "./GroupDelete";

const label = (name: string) => name.replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();

/**
 * Describes how deleting this Super Agent affects any groups it belongs to.
 * Only shown when the Super Agent is actually in at least one group.
 */
export function personaDeleteGroupImpact(sessionId: string): string {
  const persona = personalAgents().find((agent) => agent.id === sessionId);
  const personaId = persona?.personaId;
  if (!personaId) return "";
  return groupImpact(groups().filter((group) => group.memberPersonaIds.includes(personaId)));
}

function groupImpact(memberOf: { name: string; memberPersonaIds: string[] }[]): string {
  if (memberOf.length === 0) return "";
  const sep = tr(", ", "、");
  const quote = (name: string) => tf("“{name}”", "「{name}」", { name: label(name) });
  const willDisband = memberOf.filter((group) => group.memberPersonaIds.length <= 2).map((group) => quote(group.name));
  const willLeave = memberOf.filter((group) => group.memberPersonaIds.length > 2).map((group) => quote(group.name));
  const history = tr("Disbanded groups lose their chat history.", "解散群聊也会删除群聊记录。");
  if (willDisband.length > 0 && willLeave.length > 0) {
    return tf(
      "It will also leave {leave} and disband {disband}.",
      "它还将退出 {leave}，并自动解散仅剩 1 人的 {disband}。",
      { leave: willLeave.join(sep), disband: willDisband.join(sep) },
    ) + " " + history;
  }
  if (willDisband.length > 0) {
    return tf(
      "This will also disband {disband}.",
      "此操作还将自动解散仅剩 1 人的 {disband}。",
      { disband: willDisband.join(sep) },
    ) + " " + history;
  }
  return tf(
    "It will also be removed from {leave}.",
    "它还将退出群聊 {leave}。",
    { leave: willLeave.join(sep) },
  );
}

async function askDeletePersona(title: string, impact: string): Promise<boolean> {
  const base = tf(
    "“{title}” and its entire folder will be deleted, including its persona, notes, files and saved memories. Individual chat files and coding sessions are kept. This cannot be undone.",
    "将删除「{title}」及其整个文件夹，包括人设、笔记、资料和已保存的记忆。单聊记录文件和编码会话会保留。此操作无法撤销。",
    { title },
  );
  const { action } = await AlertDialog.show({
    title: tr("Delete this Super Agent?", "删除此 Super Agent？"),
    description: impact ? `${base}\n\n${impact}` : base,
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Delete", "删除"), role: "destructive", id: "delete" },
    ],
  });
  return action === "delete";
}

export async function confirmDeletePersonalAgent(sessionId: string, title: string): Promise<boolean> {
  const impact = tr("Automations targeting it will pause and its channels will be unbound.", "发给它的自动化将暂停，绑定的渠道将解绑。");
  return await askDeletePersona(title, [impact, personaDeleteGroupImpact(sessionId)].filter(Boolean).join("\n")) && deletePersonalAgent(sessionId);
}

export async function confirmAppAction(request: AppConfirmation): Promise<boolean> {
  const by = tf("Requested by {agent}", "由 {agent} 发起", { agent: `${label(request.requester.title)} (${request.requester.personaId})` });
  if (request.action === "group.delete") {
    const members = tf("{count} members", "{count} 名成员", { count: request.memberCount });
    const messages = tf("{messages} msgs", "{messages} 消息", { messages: request.messageCount });
    return askDisbandGroup(label(request.name), `${by}\n${request.groupId} · ${members} · ${messages}\n\n`);
  }
  const sep = tr(", ", "、");
  const details = [
    by,
    groupImpact(request.groups),
    request.automations.length && tf("Pause automations · {names}", "暂停自动化 · {names}", { names: request.automations.map((item) => label(item.name)).join(sep) }),
    request.channels.length && tf("Unbind channels · {names}", "解除渠道绑定 · {names}", { names: request.channels.join(sep) }),
  ];
  return askDeletePersona(`${label(request.title)} (${request.personaId} · ${request.sessionId})`, details.filter(Boolean).join("\n"));
}
