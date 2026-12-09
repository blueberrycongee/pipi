import { AlertDialog } from "nsh/base";
import { tr, tf } from "../lib/i18n";
import { deletePersonalAgent, personalAgents } from "../store/app";
import { groups } from "../store/groups";

/**
 * Describes how deleting this Super Agent affects any groups it belongs to.
 * Only shown when the Super Agent is actually in at least one group.
 */
export function personaDeleteGroupImpact(sessionId: string): string {
  const persona = personalAgents().find((agent) => agent.id === sessionId);
  const personaId = persona?.personaId;
  if (!personaId) return "";
  const memberOf = groups().filter((group) => group.memberPersonaIds.includes(personaId));
  if (memberOf.length === 0) return "";
  const sep = tr(", ", "、");
  const quote = (name: string) => tf("“{name}”", "「{name}」", { name });
  const willDisband = memberOf.filter((group) => group.memberPersonaIds.length <= 2).map((group) => quote(group.name));
  const willLeave = memberOf.filter((group) => group.memberPersonaIds.length > 2).map((group) => quote(group.name));
  if (willDisband.length > 0 && willLeave.length > 0) {
    return tf(
      "It will also leave {leave} and disband {disband}.",
      "它还将退出 {leave}，并自动解散仅剩 1 人的 {disband}。",
      { leave: willLeave.join(sep), disband: willDisband.join(sep) },
    );
  }
  if (willDisband.length > 0) {
    return tf(
      "This will also disband {disband}.",
      "此操作还将自动解散仅剩 1 人的 {disband}。",
      { disband: willDisband.join(sep) },
    );
  }
  return tf(
    "It will also be removed from {leave}.",
    "它还将退出群聊 {leave}。",
    { leave: willLeave.join(sep) },
  );
}

export async function confirmDeletePersonalAgent(sessionId: string, title: string): Promise<boolean> {
  const base = tf(
    "“{title}”, its PERSONA.md, MEMORY.md and avatar will be removed from this device. Sessions it started are kept. This cannot be undone.",
    "“{title}”及其 PERSONA.md、MEMORY.md 和头像将从此设备移除；它发起的编码会话会保留。该操作无法撤销。",
    { title },
  );
  const impact = personaDeleteGroupImpact(sessionId);
  const { action } = await AlertDialog.show({
    title: tr("Delete this Super Agent?", "删除此 Super Agent？"),
    description: impact ? `${base}\n\n${impact}` : base,
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Delete", "删除"), role: "destructive", id: "delete" },
    ],
  });
  if (action !== "delete") return false;
  return deletePersonalAgent(sessionId);
}
