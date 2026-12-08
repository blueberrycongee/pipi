import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendMessage,
  createGroup,
  deleteGroup,
  getGroup,
  incrementUnread,
  listGroups,
  loadGroups,
  markGroupRead,
  recentMessages,
  removePersonaFromAllGroups,
  resolveRouteTarget,
  saveGroups,
  updateGroup,
  updateLastActive,
} from "./groups.mjs";

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipi-groups-test-"));
}

test("loadGroups returns empty array when no file exists", () => {
  const store = loadGroups(tmpHome());
  assert.deepEqual(store.groups, []);
});

test("createGroup persists and reloads", () => {
  const home = tmpHome();
  const store = loadGroups(home);
  const group = createGroup(store, { name: "Test Group", memberPersonaIds: ["a", "b"], defaultPersonaId: "a" });
  assert.equal(group.name, "Test Group");
  assert.equal(group.memberPersonaIds.length, 2);
  assert.equal(group.defaultPersonaId, "a");
  assert.ok(group.id.startsWith("g_"));
  assert.equal(group.unreadCount, 0);
  assert.deepEqual(group.messages, []);

  const reloaded = loadGroups(home);
  assert.equal(reloaded.groups.length, 1);
  assert.equal(reloaded.groups[0].id, group.id);
  assert.equal(reloaded.groups[0].name, "Test Group");

  const stat = fs.statSync(path.join(home, "groups.json"));
  assert.equal((stat.mode & 0o777).toString(8), "600");
});

test("createGroup requires at least 2 members", () => {
  const store = loadGroups(tmpHome());
  assert.throws(() => createGroup(store, { name: "Bad", memberPersonaIds: ["a"] }), /at least 2/);
  assert.throws(() => createGroup(store, { name: "Bad", memberPersonaIds: [] }), /at least 2/);
});

test("createGroup defaults defaultPersonaId to first member", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "Test", memberPersonaIds: ["x", "y"] });
  assert.equal(group.defaultPersonaId, "x");
});

test("updateGroup patches name and members", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "Old", memberPersonaIds: ["a", "b", "c"] });
  const updated = updateGroup(store, group.id, { name: "New", memberPersonaIds: ["a", "b"] });
  assert.equal(updated.name, "New");
  assert.equal(updated.memberPersonaIds.length, 2);
  assert.equal(updated.defaultPersonaId, "a");
});

test("updateGroup resets default when removed from members", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  const updated = updateGroup(store, group.id, { memberPersonaIds: ["b", "c"] });
  assert.equal(updated.defaultPersonaId, "b");
});

test("deleteGroup removes the group", () => {
  const store = loadGroups(tmpHome());
  const g1 = createGroup(store, { name: "A", memberPersonaIds: ["a", "b"] });
  const g2 = createGroup(store, { name: "B", memberPersonaIds: ["c", "d"] });
  deleteGroup(store, g1.id);
  assert.equal(listGroups(store).length, 1);
  assert.equal(getGroup(store, g1.id), undefined);
  assert.equal(getGroup(store, g2.id)?.name, "B");
});

test("appendMessage adds to timeline and caps at 200", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b"] });
  appendMessage(store, group.id, { role: "user", text: "hello", at: 1 });
  appendMessage(store, group.id, { role: "assistant", senderPersonaId: "a", senderName: "A", text: "hi", at: 2 });
  const g = getGroup(store, group.id);
  assert.equal(g.messages.length, 2);
  assert.equal(g.messages[0].text, "hello");
  assert.equal(g.messages[1].senderPersonaId, "a");

  for (let i = 0; i < 210; i++) {
    appendMessage(store, group.id, { role: "user", text: `msg-${i}`, at: i + 3 });
  }
  const capped = getGroup(store, group.id);
  assert.ok(capped.messages.length <= 200);
});

test("resolveRouteTarget: explicit mention routes to mentioned persona", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  const result = resolveRouteTarget(store, group.id, ["b"]);
  assert.equal(result.targetPersonaId, "b");
  assert.equal(result.hop, 0);
});

test("resolveRouteTarget: sticky lastActive within 10min window", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b"], defaultPersonaId: "a" });
  updateLastActive(store, group.id, "b");
  const result = resolveRouteTarget(store, group.id);
  assert.equal(result.targetPersonaId, "b");
});

test("resolveRouteTarget: falls back to defaultPersonaId after window expires", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b"], defaultPersonaId: "a" });
  updateLastActive(store, group.id, "b");
  const g = getGroup(store, group.id);
  g.lastActiveAt = Date.now() - 11 * 60_000;
  saveGroups(store);
  const result = resolveRouteTarget(store, group.id);
  assert.equal(result.targetPersonaId, "a");
});

test("resolveRouteTarget: mention overrides sticky", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  updateLastActive(store, group.id, "b");
  const result = resolveRouteTarget(store, group.id, ["c"]);
  assert.equal(result.targetPersonaId, "c");
});

test("removePersonaFromAllGroups cleans up membership", () => {
  const store = loadGroups(tmpHome());
  const g1 = createGroup(store, { name: "G1", memberPersonaIds: ["a", "b", "c"] });
  const g2 = createGroup(store, { name: "G2", memberPersonaIds: ["a", "d", "e"] });
  const { affected } = removePersonaFromAllGroups(store, "a");
  assert.ok(affected.includes(g1.id));
  assert.ok(affected.includes(g2.id));
  assert.equal(getGroup(store, g1.id).memberPersonaIds.includes("a"), false);
  assert.equal(getGroup(store, g1.id).defaultPersonaId, "b");
});

test("removePersonaFromAllGroups auto-deletes group with <2 members", () => {
  const store = loadGroups(tmpHome());
  const g1 = createGroup(store, { name: "G1", memberPersonaIds: ["a", "b"] });
  const g2 = createGroup(store, { name: "G2", memberPersonaIds: ["b", "c", "d"] });
  const { affected, deleted } = removePersonaFromAllGroups(store, "b");
  assert.ok(deleted.includes(g1.id));
  assert.equal(getGroup(store, g1.id), undefined);
  assert.ok(affected.includes(g2.id));
  assert.equal(getGroup(store, g2.id).memberPersonaIds.includes("b"), false);
});

test("markGroupRead and incrementUnread", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b"] });
  incrementUnread(store, group.id);
  incrementUnread(store, group.id);
  assert.equal(getGroup(store, group.id).unreadCount, 2);
  markGroupRead(store, group.id);
  assert.equal(getGroup(store, group.id).unreadCount, 0);
});

test("recentMessages returns last N messages", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b"] });
  for (let i = 0; i < 15; i++) {
    appendMessage(store, group.id, { role: "user", text: `msg-${i}`, at: i });
  }
  const recent = recentMessages(store, group.id, 5);
  assert.equal(recent.length, 5);
  assert.equal(recent[0].text, "msg-10");
  assert.equal(recent[4].text, "msg-14");
});
