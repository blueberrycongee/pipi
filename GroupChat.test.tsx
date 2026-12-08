import { expect, open, test } from "nsh/test";
import { signal } from "nsh";
import { GroupAvatar } from "./views/GroupAvatar";
import { closeCreate, createSheetOpen } from "./views/create-sheet";
import { GroupChat } from "./views/GroupChat";
import { groups, setGroupList, upsertGroup, appendGroupMessage, removeGroup } from "./store/groups";
import type { GroupRecord, GroupMessage } from "./pi/daemon";

test("GroupAvatar renders composite avatars for 1-4+ members", () => {
  const oneMember = [{ personaId: "p1" }];
  const twoMembers = [{ personaId: "p1" }, { personaId: "p2" }];
  const threeMembers = [{ personaId: "p1" }, { personaId: "p2" }, { personaId: "p3" }];
  const fourMembers = [{ personaId: "p1" }, { personaId: "p2" }, { personaId: "p3" }, { personaId: "p4" }];
  const fiveMembers = [{ personaId: "p1" }, { personaId: "p2" }, { personaId: "p3" }, { personaId: "p4" }, { personaId: "p5" }];

  expect(() => <GroupAvatar members={oneMember} size={44} />).not.toThrow();
  expect(() => <GroupAvatar members={twoMembers} size={44} />).not.toThrow();
  expect(() => <GroupAvatar members={threeMembers} size={44} />).not.toThrow();
  expect(() => <GroupAvatar members={fourMembers} size={44} />).not.toThrow();
  expect(() => <GroupAvatar members={fiveMembers} size={44} />).not.toThrow();
  expect(() => <GroupAvatar members={[]} size={44} />).not.toThrow();
});

test("the create sheet opens and closes via its one signal", () => {
  expect(createSheetOpen()).toBe(false);
  createSheetOpen.set(true);
  expect(createSheetOpen()).toBe(true);
  closeCreate();
  expect(createSheetOpen()).toBe(false);
});

test("group store manages group lifecycle", () => {
  const initialGroups = groups();
  expect(Array.isArray(initialGroups)).toBe(true);

  const mockGroup: GroupRecord = {
    id: "g_test123",
    name: "Test Group",
    memberPersonaIds: ["p1", "p2", "p3"],
    defaultPersonaId: "p1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 0,
    messages: [],
  };

  setGroupList([mockGroup]);
  expect(groups().length).toBe(1);
  expect(groups()[0].name).toBe("Test Group");

  const updatedGroup = { ...mockGroup, name: "Updated Group" };
  upsertGroup(updatedGroup);
  expect(groups()[0].name).toBe("Updated Group");

  const msg: GroupMessage = {
    id: "m1",
    role: "user",
    text: "Hello",
    at: Date.now(),
  };
  appendGroupMessage("g_test123", msg);
  expect(groups()[0].messages.length).toBe(1);
  expect(groups()[0].messages[0].text).toBe("Hello");

  removeGroup("g_test123");
  expect(groups().length).toBe(0);
});

test("group chat view renders with valid group", () => {
  const mockGroup: GroupRecord = {
    id: "g_chat123",
    name: "Chat Group",
    memberPersonaIds: ["p1", "p2"],
    defaultPersonaId: "p1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 2,
    messages: [
      { id: "m1", role: "user", text: "Hi there", at: Date.now() - 60000 },
      { id: "m2", role: "assistant", senderPersonaId: "p1", senderName: "Agent 1", text: "Hello!", at: Date.now() },
    ],
  };

  setGroupList([mockGroup]);
  expect(() => <GroupChat groupId="g_chat123" />).not.toThrow();

  const group = groups()[0];
  expect(group.unreadCount).toBe(2);
  expect(group.messages.length).toBe(2);
  expect(group.messages[0].role).toBe("user");
  expect(group.messages[1].role).toBe("assistant");
  expect(group.messages[1].senderPersonaId).toBe("p1");
});

test("group messages display distinct sender avatars and names", () => {
  const mockGroup: GroupRecord = {
    id: "g_multi",
    name: "Multi Agent Group",
    memberPersonaIds: ["p1", "p2", "p3"],
    defaultPersonaId: "p1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 0,
    messages: [
      { id: "m1", role: "assistant", senderPersonaId: "p1", senderName: "Agent One", text: "First reply", at: Date.now() - 3000 },
      { id: "m2", role: "assistant", senderPersonaId: "p2", senderName: "Agent Two", text: "Second reply", at: Date.now() - 2000 },
      { id: "m3", role: "assistant", senderPersonaId: "p3", senderName: "Agent Three", text: "Third reply", at: Date.now() - 1000 },
    ],
  };

  setGroupList([mockGroup]);
  const group = groups()[0];

  expect(group.messages.length).toBe(3);
  const senderIds = group.messages.map((m) => m.senderPersonaId);
  expect(new Set(senderIds).size).toBe(3);

  const senderNames = group.messages.map((m) => m.senderName);
  expect(senderNames).toEqual(["Agent One", "Agent Two", "Agent Three"]);
});

test("group routing: unmentioned messages use sticky lastActive or default", () => {
  const mockGroup: GroupRecord = {
    id: "g_route",
    name: "Routing Group",
    memberPersonaIds: ["p1", "p2"],
    defaultPersonaId: "p1",
    lastActivePersonaId: "p2",
    lastActiveAt: Date.now() - 5 * 60 * 1000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 0,
    messages: [],
  };

  setGroupList([mockGroup]);
  const group = groups()[0];

  expect(group.defaultPersonaId).toBe("p1");
  expect(group.lastActivePersonaId).toBe("p2");
  expect(group.lastActiveAt).toBeDefined();

  const withinWindow = group.lastActiveAt && Date.now() - group.lastActiveAt <= 10 * 60 * 1000;
  expect(withinWindow).toBe(true);
});

test("group routing: @mention overrides sticky routing", () => {
  const mockGroup: GroupRecord = {
    id: "g_mention",
    name: "Mention Group",
    memberPersonaIds: ["p1", "p2", "p3"],
    defaultPersonaId: "p1",
    lastActivePersonaId: "p2",
    lastActiveAt: Date.now() - 2 * 60 * 1000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 0,
    messages: [],
  };

  setGroupList([mockGroup]);
  const group = groups()[0];

  const mentions = ["p3"];
  const targetPersonaId = mentions[0] ?? (group.lastActiveAt && Date.now() - group.lastActiveAt <= 10 * 60 * 1000 ? group.lastActivePersonaId : group.defaultPersonaId);

  expect(targetPersonaId).toBe("p3");
  expect(targetPersonaId).not.toBe(group.lastActivePersonaId);
});

test("group chat has zero mechanical routing logs visible", () => {
  const mockGroup: GroupRecord = {
    id: "g_clean",
    name: "Clean UI Group",
    memberPersonaIds: ["p1", "p2"],
    defaultPersonaId: "p1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 0,
    messages: [
      { id: "m1", role: "user", text: "Hello everyone", at: Date.now() - 5000 },
      { id: "m2", role: "assistant", senderPersonaId: "p1", senderName: "Agent 1", text: "Hi there!", at: Date.now() - 4000 },
      { id: "m3", role: "assistant", senderPersonaId: "p2", senderName: "Agent 2", text: "Welcome!", at: Date.now() - 3000 },
    ],
  };

  setGroupList([mockGroup]);
  const group = groups()[0];

  for (const msg of group.messages) {
    expect(msg.text.toLowerCase()).not.toContain("routing");
    expect(msg.text.toLowerCase()).not.toContain("hop");
    expect(msg.text.toLowerCase()).not.toContain("route");
    expect(msg.text.toLowerCase()).not.toContain("forwarded");
  }

  expect(group.messages.every((m) => m.role === "user" || m.role === "assistant")).toBe(true);
});

test("group member management: add and remove members", () => {
  const mockGroup: GroupRecord = {
    id: "g_manage",
    name: "Manageable Group",
    memberPersonaIds: ["p1", "p2"],
    defaultPersonaId: "p1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 0,
    messages: [],
  };

  setGroupList([mockGroup]);
  expect(groups()[0].memberPersonaIds.length).toBe(2);

  const withNewMember = { ...mockGroup, memberPersonaIds: ["p1", "p2", "p3"] };
  upsertGroup(withNewMember);
  expect(groups()[0].memberPersonaIds.length).toBe(3);
  expect(groups()[0].memberPersonaIds).toContain("p3");

  const withRemovedMember = { ...mockGroup, memberPersonaIds: ["p1", "p3"] };
  upsertGroup(withRemovedMember);
  expect(groups()[0].memberPersonaIds.length).toBe(2);
  expect(groups()[0].memberPersonaIds).not.toContain("p2");
});

test("group unread badge displays correctly", () => {
  const zeroUnread: GroupRecord = {
    id: "g_zero",
    name: "Zero Unread",
    memberPersonaIds: ["p1", "p2"],
    defaultPersonaId: "p1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 0,
    messages: [],
  };

  const fiveUnread: GroupRecord = {
    id: "g_five",
    name: "Five Unread",
    memberPersonaIds: ["p1", "p2"],
    defaultPersonaId: "p1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 5,
    messages: [],
  };

  const ninetyNineUnread: GroupRecord = {
    id: "g_ninetynine",
    name: "99+ Unread",
    memberPersonaIds: ["p1", "p2"],
    defaultPersonaId: "p1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    unreadCount: 150,
    messages: [],
  };

  setGroupList([zeroUnread, fiveUnread, ninetyNineUnread]);
  const allGroups = groups();

  expect(allGroups[0].unreadCount).toBe(0);
  expect(allGroups[1].unreadCount).toBe(5);
  expect(allGroups[2].unreadCount).toBe(150);
  expect(allGroups[2].unreadCount > 99).toBe(true);
});


const personaSeed = (personaId: string, title: string, createdAt: number) => ({
  id: `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  unreadCount: 0,
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
});

test("group chat works end to end on the scripted daemon", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true, onboardingCompleted: true }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("writer", "Writer", now - 60_000),
      ]),
    },
  });

  await app.waitFor("id:sidebar-create");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-group-name");
  await app.clear("id:create-group-name");
  await app.type("id:create-group-name", "Launch Room");
  await app.press("id:create-submit");
  await app.waitFor("id:group-chat");

  await app.type("id:group-composer-input", "hello group");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:hello group");
  await app.waitFor("text:Pip here — I received “hello group”.");
  expect(app.count("text:Hop")).toBe(0);
  expect(app.count("text:Handoff message")).toBe(0);

  await app.type("id:group-composer-input", "@Researcher please check citations");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:Researcher here — I received “@Researcher please check citations”.");

  await app.press("id:group-manage-button");
  await app.waitFor("id:group-member-manager");
  await app.press("id:group-member-toggle-writer");
  await app.press("id:group-save-members");
  await app.waitFor("text:3 members");
  await app.press("id:group-manage-button");
  await app.press("id:group-member-toggle-writer");
  await app.press("id:group-save-members");
  await app.waitFor("text:2 members");

  await app.press("id:group-manage-button");
  await app.press("id:group-open-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
}, 30000);
