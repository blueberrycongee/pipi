import { AlertDialog } from "nsh/base";
import { tf, tr } from "../lib/i18n";
import { deleteGroupAction, toast } from "../store/app";

/**
 * Confirms before disbanding a group chat. Keeps every member Super Agent,
 * its 1:1 conversation, and its memory intact — only the group thread is removed.
 */
export async function confirmDeleteGroup(groupId: string, name: string): Promise<boolean> {
  const cleanName = name.trim() || tr("this group", "这个群聊");
  const { action } = await AlertDialog.show({
    title: tf("Disband “{name}”?", "解散「{name}」？", { name: cleanName }),
    description: tr(
      "The group's chat history will be removed. Its Super Agents, their chats, and their memories are kept. This cannot be undone.",
      "群聊记录将被移除，群内的 Super Agent 及其各自的对话与记忆都会保留。该操作无法撤销。",
    ),
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Disband group", "解散群聊"), role: "destructive", id: "delete" },
    ],
  });
  if (action !== "delete") return false;
  const deleted = await deleteGroupAction(groupId);
  if (deleted) toast("info", tf("Disbanded “{name}”", "已解散「{name}」", { name: cleanName }));
  return deleted;
}
