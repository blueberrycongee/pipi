import { computed, signal } from "nsh";
import type { FileAttachment } from "../lib/media";
import type { GroupMessage, GroupRecord } from "../pi/daemon";
import type { Attachment } from "./app";

const groupList = signal<GroupRecord[]>([]);

export const groups = computed(() => groupList());

export const groupById = (id: string): GroupRecord | undefined => groupList().find((g) => g.id === id);

export const groupUnreadTotal = computed(() => groupList().reduce((sum, g) => sum + g.unreadCount, 0));

export function setGroupList(records: GroupRecord[]): void {
  groupList.set([...records]);
}

export function upsertGroup(record: GroupRecord): void {
  const current = groupList();
  const idx = current.findIndex((g) => g.id === record.id);
  if (idx >= 0) {
    const next = [...current];
    next[idx] = record;
    groupList.set(next);
  } else {
    groupList.set([...current, record]);
  }
}

export function removeGroup(id: string): void {
  groupList.set(groupList().filter((g) => g.id !== id));
  groupComposerDrafts.delete(id);
}

/** An unsent group composer draft — the text, its image attachments, and its file attachments. */
export interface GroupComposerDraft {
  text: string;
  files: FileAttachment[];
  attachments?: Attachment[];
}

const GROUP_DRAFT_LIMIT = 24;
const groupComposerDrafts = new Map<string, GroupComposerDraft>();

/**
 * Stashes a group's unsent composer draft so switching groups and back restores
 * it; empty drafts are dropped outright. Bounded like `savedComposerDrafts`.
 */
export function saveGroupComposerDraft(groupId: string, draft: GroupComposerDraft): void {
  groupComposerDrafts.delete(groupId);
  const attachments = draft.attachments ?? [];
  if (!draft.text && draft.files.length === 0 && attachments.length === 0) return;
  groupComposerDrafts.set(groupId, { text: draft.text, files: [...draft.files], attachments: [...attachments] });
  while (groupComposerDrafts.size > GROUP_DRAFT_LIMIT) {
    const oldest = groupComposerDrafts.keys().next().value;
    if (oldest === undefined) break;
    groupComposerDrafts.delete(oldest);
  }
}

export function loadGroupComposerDraft(groupId: string): GroupComposerDraft | undefined {
  const held = groupComposerDrafts.get(groupId);
  return held ? { text: held.text, files: [...held.files], attachments: [...(held.attachments ?? [])] } : undefined;
}

export function clearGroupUnread(groupId: string): void {
  const current = groupList();
  const idx = current.findIndex((g) => g.id === groupId);
  if (idx < 0 || current[idx].unreadCount === 0) return;
  const next = [...current];
  next[idx] = { ...current[idx], unreadCount: 0 };
  groupList.set(next);
}

export function appendGroupMessage(groupId: string, msg: GroupMessage): void {
  const current = groupList();
  const idx = current.findIndex((g) => g.id === groupId);
  if (idx < 0) return;
  const group = current[idx];
  if (msg.id && group.messages.some((known) => known.id === msg.id)) return;
  const messages = [...group.messages, msg];
  if (messages.length > 200) messages.splice(0, messages.length - 200);
  const updated = { ...group, messages, updatedAt: Date.now() };
  const next = [...current];
  next[idx] = updated;
  groupList.set(next);
}

export function updateGroupActivity(record: GroupRecord): void {
  const current = groupList();
  const idx = current.findIndex((g) => g.id === record.id);
  if (idx < 0) return;
  const next = [...current];
  const existing = next[idx];
  const incoming = record.messages ?? [];
  const messages = incoming.length >= existing.messages.length ? incoming : existing.messages;
  next[idx] = {
    ...existing,
    unreadCount: record.unreadCount,
    lastActivePersonaId: record.lastActivePersonaId,
    lastActiveAt: record.lastActiveAt,
    updatedAt: record.updatedAt,
    respondingPersonaId: record.respondingPersonaId,
    respondingState: record.respondingState,
    respondingPersonaIds: record.respondingPersonaIds,
    respondingStates: record.respondingStates,
    messages,
  };
  groupList.set(next);
}
