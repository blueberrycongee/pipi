import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const STICKY_WINDOW_MS = 10 * 60_000;
const MAX_MESSAGES = 200;
const MAX_HOPS = 4;
const MAX_GROUP_NAME_CHARS = 80;
const MAX_GROUP_MEMBERS = 32;
const MAX_GROUP_MESSAGE_CHARS = 16_000;
const MAX_GROUP_ATTACHMENTS = 16;

function groupsFilePath(home) {
  return path.join(home, "groups.json");
}

function atomicWriteFileSync(target, body) {
  const staging = `${target}.tmp.${process.pid}`;
  fs.writeFileSync(staging, body, { mode: 0o600 });
  try { fs.chmodSync(staging, 0o600); } catch {}
  const handle = fs.openSync(staging, "r");
  try { fs.fsyncSync(handle); } catch {} finally { fs.closeSync(handle); }
  fs.renameSync(staging, target);
  try { fs.chmodSync(target, 0o600); } catch {}
}

export function loadGroups(home) {
  const filePath = groupsFilePath(home);
  let raw;
  try { raw = fs.readFileSync(filePath, "utf8"); } catch { return { home, filePath, groups: [] }; }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === 1 && Array.isArray(parsed.groups)) {
      return { home, filePath, groups: parsed.groups };
    }
  } catch {}
  return { home, filePath, groups: [] };
}

export function saveGroups(store) {
  const body = JSON.stringify({ version: 1, groups: store.groups }, null, 2);
  atomicWriteFileSync(store.filePath, body);
}

export function listGroups(store) {
  return store.groups;
}

export function getGroup(store, id) {
  return store.groups.find((g) => g.id === id);
}

function cleanGroupName(name) {
  if (typeof name !== "string") throw new Error("group name is required");
  const clean = name.replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("group name is required");
  if ([...clean].length > MAX_GROUP_NAME_CHARS) throw new Error(`group name is limited to ${MAX_GROUP_NAME_CHARS} characters`);
  return clean;
}

function cleanMemberPersonaIds(memberPersonaIds) {
  if (!Array.isArray(memberPersonaIds)) throw new Error("a group needs at least 2 members");
  const clean = [];
  const seen = new Set();
  for (const raw of memberPersonaIds) {
    if (typeof raw !== "string" || !raw.trim()) throw new Error("group members must be Super Agent ids");
    const id = raw.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    clean.push(id);
  }
  if (clean.length < 2) throw new Error("a group needs at least 2 members");
  if (clean.length > MAX_GROUP_MEMBERS) throw new Error(`a group is limited to ${MAX_GROUP_MEMBERS} members`);
  return clean;
}

function cleanAttachments(input) {
  if (!Array.isArray(input)) return undefined;
  const paths = input.filter((item) => typeof item === "string" && item.trim()).slice(0, MAX_GROUP_ATTACHMENTS);
  return paths.length ? paths : undefined;
}

export function createGroup(store, input) {
  const name = cleanGroupName(input?.name);
  const memberPersonaIds = cleanMemberPersonaIds(input?.memberPersonaIds);
  const members = new Set(memberPersonaIds);
  const resolvedDefault = typeof input?.defaultPersonaId === "string" && members.has(input.defaultPersonaId)
    ? input.defaultPersonaId
    : memberPersonaIds[0];
  const now = Date.now();
  const group = {
    id: `g_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    name,
    memberPersonaIds,
    defaultPersonaId: resolvedDefault,
    lastActivePersonaId: undefined,
    lastActiveAt: undefined,
    createdAt: now,
    updatedAt: now,
    unreadCount: 0,
    messages: [],
  };
  store.groups.push(group);
  saveGroups(store);
  return group;
}

export function updateGroup(store, id, patch) {
  const group = getGroup(store, id);
  if (!group) throw new Error(`group ${id} not found`);
  if (patch.name !== undefined) group.name = cleanGroupName(patch.name);
  if (patch.memberPersonaIds !== undefined) {
    group.memberPersonaIds = cleanMemberPersonaIds(patch.memberPersonaIds);
    if (!group.memberPersonaIds.includes(group.defaultPersonaId)) {
      group.defaultPersonaId = group.memberPersonaIds[0];
    }
    if (group.lastActivePersonaId && !group.memberPersonaIds.includes(group.lastActivePersonaId)) {
      group.lastActivePersonaId = undefined;
      group.lastActiveAt = undefined;
    }
  }
  if (patch.defaultPersonaId !== undefined) {
    if (!group.memberPersonaIds.includes(patch.defaultPersonaId)) {
      throw new Error("defaultPersonaId must be a member");
    }
    group.defaultPersonaId = patch.defaultPersonaId;
  }
  group.updatedAt = Date.now();
  saveGroups(store);
  return group;
}

export function deleteGroup(store, id) {
  const idx = store.groups.findIndex((g) => g.id === id);
  if (idx < 0) throw new Error(`group ${id} not found`);
  store.groups.splice(idx, 1);
  saveGroups(store);
}

export function appendMessage(store, groupId, msg) {
  const group = getGroup(store, groupId);
  if (!group) return undefined;
  if (msg?.role !== "user" && msg?.role !== "assistant") throw new Error("group message role must be user or assistant");
  const text = typeof msg.text === "string" ? msg.text : "";
  if ([...text].length > MAX_GROUP_MESSAGE_CHARS) throw new Error(`group messages are limited to ${MAX_GROUP_MESSAGE_CHARS} characters`);
  const message = {
    id: msg.id || randomUUID().replace(/-/g, "").slice(0, 12),
    role: msg.role,
    senderPersonaId: typeof msg.senderPersonaId === "string" ? msg.senderPersonaId : undefined,
    senderName: typeof msg.senderName === "string" ? msg.senderName : undefined,
    text,
    attachments: cleanAttachments(msg.attachments),
    at: typeof msg.at === "number" && Number.isFinite(msg.at) ? msg.at : Date.now(),
    mentions: Array.isArray(msg.mentions) ? msg.mentions.filter((m) => typeof m === "string") : undefined,
  };
  group.messages.push(message);
  if (group.messages.length > MAX_MESSAGES) {
    group.messages.splice(0, group.messages.length - MAX_MESSAGES);
  }
  group.updatedAt = Date.now();
  saveGroups(store);
  return message;
}

export function markGroupRead(store, id) {
  const group = getGroup(store, id);
  if (!group) return;
  group.unreadCount = 0;
  group.updatedAt = Date.now();
  saveGroups(store);
}

export function incrementUnread(store, id, count = 1) {
  const group = getGroup(store, id);
  if (!group) return;
  group.unreadCount += Math.max(1, Math.floor(count));
  saveGroups(store);
}

export function removePersonaFromAllGroups(store, personaId) {
  const affected = [];
  const toDelete = [];
  for (const group of store.groups) {
    const idx = group.memberPersonaIds.indexOf(personaId);
    if (idx < 0) continue;
    group.memberPersonaIds.splice(idx, 1);
    if (group.defaultPersonaId === personaId) {
      group.defaultPersonaId = group.memberPersonaIds[0] || "";
    }
    if (group.lastActivePersonaId === personaId) {
      group.lastActivePersonaId = undefined;
      group.lastActiveAt = undefined;
    }
    group.updatedAt = Date.now();
    if (group.memberPersonaIds.length < 2) {
      toDelete.push(group.id);
    } else {
      affected.push(group.id);
    }
  }
  for (const id of toDelete) {
    const idx = store.groups.findIndex((g) => g.id === id);
    if (idx >= 0) store.groups.splice(idx, 1);
  }
  if (toDelete.length > 0 || affected.length > 0) saveGroups(store);
  return { affected, deleted: toDelete };
}

export function resolveRouteTarget(store, groupId, mentions, availability, options = {}) {
  const group = getGroup(store, groupId);
  if (!group) throw new Error(`group ${groupId} not found`);
  const members = new Set(group.memberPersonaIds);
  // 1. Explicit @mentions always win strictly, regardless of busy state.
  if (Array.isArray(mentions) && mentions.length > 0) {
    const first = mentions.find((m) => members.has(m));
    if (first) return { targetPersonaId: first, hop: 0 };
  }
  const now = typeof options?.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const rng = typeof options?.rng === "function" ? options.rng : Math.random;
  const isBusy = (id) => {
    if (typeof availability?.isBusy === "function") return Boolean(availability.isBusy(id));
    if (typeof availability?.isIdle === "function") return !availability.isIdle(id);
    return false;
  };
  const isIdle = (id) => {
    if (typeof availability?.isIdle === "function") return Boolean(availability.isIdle(id)) && !isBusy(id);
    return !isBusy(id);
  };
  // 2. Sticky continuity: stay with the last active member within 10 minutes if it is idle.
  if (
    group.lastActivePersonaId &&
    members.has(group.lastActivePersonaId) &&
    typeof group.lastActiveAt === "number" &&
    now - group.lastActiveAt <= STICKY_WINDOW_MS &&
    !isBusy(group.lastActivePersonaId)
  ) {
    return { targetPersonaId: group.lastActivePersonaId, hop: 0 };
  }
  // 3. New group, expired sticky window, or busy sticky member: randomly pick an idle member
  // (falling back to any non-busy member, or all members when everyone is busy).
  const idleMembers = group.memberPersonaIds.filter((id) => isIdle(id));
  const nonBusyMembers = idleMembers.length > 0 ? idleMembers : group.memberPersonaIds.filter((id) => !isBusy(id));
  const pool = nonBusyMembers.length > 0 ? nonBusyMembers : group.memberPersonaIds;
  const sample = Number(rng());
  const clamped = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1 - Number.EPSILON) : 0;
  const targetPersonaId = pool[Math.floor(clamped * pool.length)] ?? pool[0];
  return { targetPersonaId, hop: 0 };
}

export function updateLastActive(store, groupId, personaId) {
  const group = getGroup(store, groupId);
  if (!group) return;
  if (!group.memberPersonaIds.includes(personaId)) return;
  group.lastActivePersonaId = personaId;
  group.lastActiveAt = Date.now();
  group.updatedAt = Date.now();
  saveGroups(store);
}

export function recentMessages(store, groupId, limit = 8) {
  const group = getGroup(store, groupId);
  if (!group) return [];
  return group.messages.slice(-limit);
}

export { MAX_HOPS, STICKY_WINDOW_MS };
