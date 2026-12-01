import { AlertDialog } from "nsh/base";
import { tr, tf } from "../lib/i18n";
import { deletePersonalAgent } from "../store/app";

export async function confirmDeletePersonalAgent(sessionId: string, title: string): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: tr("Delete this Super Agent?", "删除此 Super Agent？"),
    description: tf("“{title}”, its PERSONA.md, MEMORY.md and avatar will be removed from this device. Sessions it started are kept. This cannot be undone.", "“{title}”及其 PERSONA.md、MEMORY.md 和头像将从此设备移除；它发起的编码会话会保留。该操作无法撤销。", {"title": title}),
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Delete", "删除"), role: "destructive", id: "delete" },
    ],
  });
  if (action !== "delete") return false;
  return deletePersonalAgent(sessionId);
}
