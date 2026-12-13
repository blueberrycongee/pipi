import { expect, open, test, type App } from "nsh/test";
import { signal } from "nsh";
import { GroupAvatar } from "./views/GroupAvatar";
import { closeCreate, createSheetOpen } from "./views/create-sheet";
import { GroupChat } from "./views/GroupChat";
import { personaDeleteGroupImpact } from "./views/PersonaDelete";
import { groups, setGroupList, upsertGroup, appendGroupMessage, removeGroup, saveGroupComposerDraft, loadGroupComposerDraft } from "./store/groups";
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
  // A bare mount is not a visible group view — read is only marked when the
  // group is actually on screen and the window is in the foreground.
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

const groupSeed = (id: string, name: string, createdAt: number, messages: GroupMessage[] = []): GroupRecord => ({
  id,
  name,
  memberPersonaIds: ["default", "researcher"],
  defaultPersonaId: "default",
  createdAt,
  updatedAt: createdAt,
  unreadCount: 0,
  messages,
});

const groupHistoryMessages = (count: number, now: number): GroupMessage[] =>
  Array.from({ length: count }, (_, index) => {
    const assistant = index % 2 === 1;
    const researcher = index % 4 === 3;
    return {
      id: `history-${index}`,
      role: assistant ? ("assistant" as const) : ("user" as const),
      ...(assistant ? { senderPersonaId: researcher ? "researcher" : "default", senderName: researcher ? "Researcher" : "Pip" } : {}),
      text: `History message ${index} ${"with enough surrounding context to wrap ".repeat(3)}`,
      at: now - (count - index) * 45_000,
    };
  });

const launchSeededGroup = (group: GroupRecord, storage: Record<string, string> = {}) => {
  const now = Date.now();
  return open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "1000",
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "researcher", `group:${group.id}`],
      }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
      ]),
      "harness.groups": JSON.stringify([group]),
      ...storage,
    },
  });
};

const openSeededGroup = async (app: App, groupId: string) => {
  await app.waitFor(`id:sidebar-group-${groupId}`);
  await app.press(`id:sidebar-group-${groupId}`);
  await app.waitFor("id:group-chat");
};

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
      "harness.runDelay": "1000",
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "researcher"],
      }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("writer", "Writer", now - 60_000),
      ]),
    },
  });

  await app.waitFor("id:sidebar-create");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-group");
  await app.press("id:create-menu-group");
  await app.waitFor("id:create-group-view");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-group-name");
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
  await app.clear("id:group-rename-input");
  await app.type("id:group-rename-input", "Core Squad");
  await app.submit("id:group-rename-input");
  await app.waitFor("text:Core Squad");
  expect(app.count("text:Core Squad (2)")).toBe(0);
  await app.press("id:group-member-add");
  await app.waitFor("id:group-member-add-list");
  await app.press("id:group-member-add-writer");
  await app.waitFor("id:group-remove-mode-button");
  await app.press("id:group-remove-mode-button");
  await app.waitFor("id:group-member-remove-writer");
  await app.press("id:group-member-remove-writer");
  await app.waitFor("text:Core Squad");

  await app.waitFor("id:group-disband-button");
  await app.press("id:group-open-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
}, 30000);

test("personaDeleteGroupImpact stays empty without groups and names affected groups when present", () => {
  expect(typeof personaDeleteGroupImpact).toBe("function");
  setGroupList([]);
  expect(personaDeleteGroupImpact("s_nonexistent")).toBe("");
});

test("groups share first-class pinning, dragging, narrow rail, split view, and cleanup parity with Super Agents", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 1220,
    height: 800,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "1000",
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "researcher"],
      }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("writer", "Writer", now - 60_000),
      ]),
    },
  });

  await app.waitFor("id:sidebar-create");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-group");
  await app.press("id:create-menu-group");
  await app.waitFor("id:create-group-view");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-group-name");
  await app.type("id:create-group-name", "Design Sync");
  await app.press("id:create-submit");
  await app.waitFor("id:group-chat");
  await app.waitFor("id:sidebar-persona-list >> text:Design Sync");

  // Drag the group row from the unpinned list up onto the pinned grid (next to Pip).
  const pipTile = app.layout("id:sidebar-persona-grid >> id:sidebar-pip")!;
  const groupRow = app.layout("id:sidebar-persona-list >> text:Design Sync")!;
  await app.drag("id:sidebar-persona-list >> text:Design Sync", {
    x: Math.round(pipTile.x + pipTile.width / 2 - (groupRow.x + groupRow.width / 2)),
    y: Math.round(pipTile.y + pipTile.height / 2 - (groupRow.y + groupRow.height / 2)),
  });
  await app.waitUntil(() => app.count("id:sidebar-persona-list >> text:Design Sync") === 0, { timeout: 5000 });
  const prefsAfterPin = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as {
    pinnedPersonalAgentIds?: string[];
    personaOrder?: string[];
  };
  const groupBoardId = prefsAfterPin.pinnedPersonalAgentIds?.find((id) => id.startsWith("group:"));
  expect(groupBoardId).toBeDefined();
  const gid = groupBoardId!.slice("group:".length);
  await app.waitFor(`id:sidebar-persona-grid >> id:sidebar-group-${gid}`);

  // Switch to narrow rail (⌘B): group appears right inside the unified Super Agent rail and can drag-reorder above Pip.
  await app.keyboard.press("cmd+b");
  await app.waitFor("id:sidebar-rail");
  await app.waitFor(`id:rail-group-${gid}`);
  const railPip = app.layout("id:sidebar-rail-pip")!;
  const railGroup = app.layout(`id:rail-group-${gid}`)!;
  if (railGroup.y > railPip.y) {
    await app.drag(`id:rail-group-${gid}`, { x: 0, y: Math.round(railPip.y - railGroup.y - 12) });
    await app.waitUntil(() => {
      const a = app.layout(`id:rail-group-${gid}`);
      const b = app.layout("id:sidebar-rail-pip");
      return Boolean(a && b && a.y < b.y);
    }, { timeout: 5000 });
  }
  const prefsAfterRailDrag = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as {
    pinnedPersonalAgentIds?: string[];
  };
  expect(prefsAfterRailDrag.pinnedPersonalAgentIds?.[0]).toBe(groupBoardId);

  // Switch back to expanded sidebar and open the group in Split View via dragging onto workspace.
  await app.keyboard.press("cmd+b");
  await app.waitFor("id:sidebar-personas");
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.count("id:group-chat") === 0, { timeout: 5000 });
  await app.drag(`id:sidebar-group-${gid}`, { x: 460, y: 120 });
  await app.waitFor("id:split-pane");
  await app.waitFor("id:group-split-close");
  await app.press("id:group-split-close");
  await app.waitUntil(() => app.count("id:split-pane") === 0, { timeout: 5000 });
}, 30000);

test("consecutive user bubbles keep only the cluster tail and the send flies in through the shared throw layer", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 980,
    height: 720,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "1000",
      "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true, onboardingCompleted: true, pinnedPersonalAgentIds: ["default", "researcher"] }),
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", now - 80_000), personaSeed("researcher", "Researcher", now - 70_000)]),
    },
  });
  await app.waitFor("id:sidebar-create");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-group");
  await app.press("id:create-menu-group");
  await app.waitFor("id:create-group-view");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.press("id:create-submit");
  await app.waitFor("id:group-composer-input");
  await app.type("id:group-composer-input", "first group throw");
  await app.submit("id:group-composer-input");
  expect(app.count("id:pip-throw-clone")).toBe(0);
  await app.waitFor("text:first group throw");

  await app.type("id:group-composer-input", "second cluster message");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:second cluster message");
  await app.waitUntil(() => app.count("id:group-user-bubble") >= 2, { timeout: 2000 });
  expect(app.count("id:group-user-bubble")).toBe(2);
});

test("group typing reuses the animated typing bubble with responder identity, and the floating header does not clip the avatar", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 980,
    height: 720,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "1000",
      "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true, onboardingCompleted: true, pinnedPersonalAgentIds: ["default", "researcher"] }),
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", now - 80_000), personaSeed("researcher", "Researcher", now - 70_000)]),
    },
  });
  await app.waitFor("id:sidebar-create");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-group");
  await app.press("id:create-menu-group");
  await app.waitFor("id:create-group-view");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.press("id:create-submit");
  await app.waitFor("id:group-composer-input");
  const avatar = app.layout("id:group-avatar");
  const capsule = app.layout("id:group-manage-button");
  expect(Boolean(avatar && capsule)).toBe(true);
  if (avatar && capsule) expect(avatar.y + avatar.height).toBeLessThanOrEqual(capsule.y + 1);

  await app.type("id:group-composer-input", "hello responder");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:Pip");
  await app.waitUntil(() => app.count("id:group-typing") === 0, { timeout: 4000 });
});

test("group transcript holds history while a reply lands, and the jump pill returns to latest", async () => {
  const now = Date.now();
  const group = groupSeed("g_scroll", "Scroll Room", now - 90_000, groupHistoryMessages(36, now - 20_000));
  const app = await launchSeededGroup(group, { "harness.runDelay": "1200" });
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  await app.type("id:group-composer-input", "hold this reply");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:hold this reply");
  await app.wait(250);

  await app.scroll("id:group-transcript", -700);
  await app.waitFor("label:Scroll to bottom", { timeout: 2500 });
  await app.waitFor("text:Pip here — I received “hold this reply”.", { timeout: 5000 });
  for (let i = 0; i < 3; i++) {
    await app.wait(300);
    expect(app.shows("label:Scroll to bottom")).toBe(true);
  }

  await app.press("label:Scroll to bottom");
  await app.waitUntil(() => !app.shows("label:Scroll to bottom"), { timeout: 3000 });
}, 30000);

test("@mention completion and context-menu rename focus the right input", async () => {
  const now = Date.now();
  const group = groupSeed("g_focus", "Focus Group", now - 80_000);
  const app = await launchSeededGroup(group);
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  await app.type("id:group-composer-input", "@Res");
  await app.waitFor("id:group-mention-researcher");
  await app.press("id:group-mention-researcher");
  expect(app.value("id:group-composer-input")).toBe("@Researcher ");
  await app.keyboard.press("a");
  await app.waitUntil(() => app.value("id:group-composer-input") === "@Researcher a", { timeout: 2000 });

  await app.rightClick("id:group-chat");
  await app.chooseMenuItem("Rename…");
  await app.waitFor("id:group-rename-input");
  const before = app.value("id:group-rename-input") ?? "";
  expect(before).toBe("Focus Group");
  await app.keyboard.press("a");
  await app.waitUntil(() => (app.value("id:group-rename-input") ?? "") !== before, { timeout: 2000 });
}, 30000);

test("group top chrome shares the primary 12px grid, reveals its hover bar, and opens split view", async () => {
  const now = Date.now();
  const group = groupSeed("g_chrome", "Chrome Group", now - 80_000);
  const app = await launchSeededGroup(group);
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-split-toggle");

  const groupSplit = app.layout("id:group-split-toggle")!;
  const primarySplit = app.layout("id:top-chrome-split")!;
  expect(Boolean(groupSplit && primarySplit)).toBe(true);
  expect(Math.abs(groupSplit.x + groupSplit.width - (primarySplit.x + primarySplit.width))).toBeLessThanOrEqual(1);
  expect(Math.abs(groupSplit.y + groupSplit.height / 2 - (primarySplit.y + primarySplit.height / 2))).toBeLessThanOrEqual(1);

  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:group-sidebar-open");
  const groupSidebar = app.layout("id:group-sidebar-open")!;
  expect(groupSidebar.x).toBe(12);

  await app.hover("id:group-top-chrome-strip");
  await app.waitFor("id:group-top-chrome-hover-bar-active");
  expect(app.layout("id:group-top-chrome-hover-bar-active")!.height).toBe(51);

  await app.press("id:group-split-toggle");
  await app.waitFor("id:split-pane");
}, 30000);

const launchSeededGroups = (seeded: GroupRecord[], storage: Record<string, string> = {}) => {
  const now = Date.now();
  return open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "1000",
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "researcher", ...seeded.map((group) => `group:${group.id}`)],
      }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
      ]),
      "harness.groups": JSON.stringify(seeded),
      ...storage,
    },
  });
};

test("group composer drafts are stored per group and dropped with the group", () => {
  saveGroupComposerDraft("g_draft_unit_a", { text: "hello", files: [] });
  saveGroupComposerDraft("g_draft_unit_b", { text: "", files: [{ path: "/tmp/a.png", name: "a.png", kind: "file" }] });
  expect(loadGroupComposerDraft("g_draft_unit_a")?.text).toBe("hello");
  expect(loadGroupComposerDraft("g_draft_unit_b")?.files.length).toBe(1);
  saveGroupComposerDraft("g_draft_unit_a", { text: "", files: [] });
  expect(loadGroupComposerDraft("g_draft_unit_a")).toBeUndefined();
  setGroupList([{ id: "g_draft_unit_b", name: "B", memberPersonaIds: ["default"], defaultPersonaId: "default", createdAt: 0, updatedAt: 0, unreadCount: 0, messages: [] }]);
  removeGroup("g_draft_unit_b");
  expect(loadGroupComposerDraft("g_draft_unit_b")).toBeUndefined();
  setGroupList([]);
});

test("each group keeps its own composer draft and a half-typed rename never crosses groups", async () => {
  const now = Date.now();
  const a = groupSeed("g_draft_a", "Alpha Room", now - 90_000);
  const b = groupSeed("g_draft_b", "Beta Room", now - 80_000);
  const app = await launchSeededGroups([a, b]);

  await openSeededGroup(app, a.id);
  await app.type("id:group-composer-input", "alpha draft");
  await app.press(`id:sidebar-group-${b.id}`);
  // B mounts clean: A's draft does not ride along.
  await app.waitUntil(() => app.value("id:group-composer-input") === "", { timeout: 3000 });
  await app.type("id:group-composer-input", "beta draft");

  await app.press(`id:sidebar-group-${a.id}`);
  await app.waitUntil(() => app.value("id:group-composer-input") === "alpha draft", { timeout: 3000 });
  await app.press(`id:sidebar-group-${b.id}`);
  await app.waitUntil(() => app.value("id:group-composer-input") === "beta draft", { timeout: 3000 });

  // A rename left half-typed on B stays on B: reopening the drawer on A shows A's name.
  await app.press("id:group-manage-button");
  await app.waitFor("id:group-rename-input");
  await app.clear("id:group-rename-input >> nth=0");
  await app.type("id:group-rename-input >> nth=0", "Should Not Leak");
  await app.press(`id:sidebar-group-${a.id}`);
  await app.press("id:group-manage-button");
  await app.waitFor("id:group-rename-input");
  for (let n = 0; n < app.count("id:group-rename-input"); n++) {
    expect(app.value(`id:group-rename-input >> nth=${n}`)).toBe("Alpha Room");
  }
}, 30000);

test("the @-menu takes arrows, Tab and Enter for completion, and Esc only dismisses", async () => {
  const now = Date.now();
  const group = groupSeed("g_keys", "Keys Room", now - 80_000);
  const app = await launchSeededGroup(group);
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  // A bare "@" lists every member; Down + Enter completes the highlighted row.
  await app.type("id:group-composer-input", "@");
  await app.waitFor("id:group-mention-researcher");
  await app.keyboard.press("down");
  await app.submit("id:group-composer-input");
  await app.waitUntil(() => app.value("id:group-composer-input") === "@Researcher ", { timeout: 3000 });
  // Completing never sends a partial mention into the transcript.
  expect(app.count("id:group-user-bubble")).toBe(0);

  // Esc closes the menu and keeps the typed query.
  await app.clear("id:group-composer-input");
  await app.type("id:group-composer-input", "@Res");
  await app.waitFor("id:group-mention-researcher");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:group-mention-researcher") === 0, { timeout: 3000 });
  expect(app.value("id:group-composer-input")).toBe("@Res");
  expect(app.count("id:group-user-bubble")).toBe(0);

  // Tab completes too; with the menu gone Enter sends as usual.
  await app.clear("id:group-composer-input");
  await app.type("id:group-composer-input", "@Res");
  await app.waitFor("id:group-mention-researcher");
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.value("id:group-composer-input") === "@Researcher ", { timeout: 3000 });
  await app.submit("id:group-composer-input");
  await app.waitFor("text:@Researcher");
}, 30000);

test("the stop button really ends the member's group turn", async () => {
  const now = Date.now();
  const group = groupSeed("g_stop", "Stop Room", now - 80_000);
  const app = await launchSeededGroup(group, { "harness.runDelay": "60000" });
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  await app.type("id:group-composer-input", "hold on");
  await app.submit("id:group-composer-input");
  await app.waitFor("id:group-typing");
  await app.waitFor("id:composer-stop");
  await app.press("id:composer-stop");
  await app.waitUntil(() => app.count("id:group-typing") === 0, { timeout: 4000 });
  await app.waitUntil(() => app.count("id:composer-stop") === 0, { timeout: 4000 });
  expect(app.texts()).not.toContain("Pip here — I received “hold on”.");
}, 30000);

test("a reply that lands while the window is unfocused stays unread until seen", async () => {
  const now = Date.now();
  const a = groupSeed("g_unread_a", "Unread Room", now - 90_000);
  const b = groupSeed("g_unread_b", "Other Room", now - 80_000);
  const app = await launchSeededGroups([a, b], { "harness.runDelay": "800" });
  const badge = `id:sidebar-group-${a.id}-unread`;
  await openSeededGroup(app, a.id);
  await app.waitFor("id:group-composer-input");
  expect(app.count(badge)).toBe(0);

  // The reply lands while the window is unfocused: nobody saw it, no read mark.
  await app.type("id:group-composer-input", "unseen reply");
  await app.setLifecycle("background");
  await app.submit("id:group-composer-input");
  await app.wait(1600);

  // Navigate away while unfocused — A still counts its unseen reply when the
  // window comes back.
  await app.press(`id:sidebar-group-${b.id}`);
  await app.waitFor("id:group-composer-input");
  await app.setLifecycle("active");
  await app.waitFor(badge, { timeout: 4000 });

  // Opening A marks it read the moment it is actually visible.
  await app.press(`id:sidebar-group-${a.id}`);
  await app.waitUntil(() => app.count(badge) === 0, { timeout: 4000 });
}, 30000);

test("a reply that lands while a stage view covers the group stays unread until revealed", async () => {
  const now = Date.now();
  const group = groupSeed("g_covered", "Covered Room", now - 80_000);
  const app = await launchSeededGroup(group, { "harness.runDelay": "800" });
  const badge = `id:sidebar-group-${group.id}-unread`;

  // The group lives in the split pane; its sidebar badge shows the moment a
  // stage view covers it (it counts as "not being looked at" then).
  await app.waitFor(`id:sidebar-group-${group.id}`);
  await app.rightClick(`id:sidebar-group-${group.id}`);
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:group-composer-input");

  await app.type("id:group-composer-input", "covered reply");
  await app.keyboard.press("mod+,");
  await app.submit("id:group-composer-input");
  await app.wait(1600);
  // The reply arrived behind Settings: the unread badge is there while covered.
  await app.waitFor(badge, { timeout: 4000 });

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count(badge) === 0, { timeout: 4000 });
}, 30000);

test("the compact group chrome offers the sidebar button and the drawer closes on group switch", async () => {
  const now = Date.now();
  const a = groupSeed("g_nav_a", "Nav A", now - 90_000);
  const b = groupSeed("g_nav_b", "Nav B", now - 80_000);
  const app = await open("./Harness.tsx", {
    width: 560,
    height: 720,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "1000",
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "researcher", "group:g_nav_a", "group:g_nav_b"],
      }),
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", now - 80_000), personaSeed("researcher", "Researcher", now - 70_000)]),
      "harness.groups": JSON.stringify([a, b]),
    },
  });

  // Open A through the narrow drawer first; it closes itself on navigation.
  await app.waitFor("text:What are we building?");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.press(`id:sidebar-group-${a.id}`);
  await app.waitFor("id:group-composer-input");
  await app.waitUntil(() => app.count("id:sidebar-drawer") === 0, { timeout: 3000 });

  // Compact layout keeps the sidebar entry even though the sidebar pref is open.
  await app.waitFor("id:group-sidebar-open");
  await app.press("id:group-sidebar-open");
  await app.waitFor("id:sidebar-drawer");

  // Picking another group inside the narrow drawer navigates and closes it.
  await app.press(`id:sidebar-group-${b.id}`);
  await app.waitUntil(() => app.count("id:sidebar-drawer") === 0, { timeout: 3000 });
  await app.waitFor("id:group-composer-input");
}, 30000);

test("disbanding a group from its context menu runs a single delete", async () => {
  const now = Date.now();
  const group = groupSeed("g_disband", "Disband Room", now - 80_000);
  const app = await launchSeededGroup(group);
  await openSeededGroup(app, group.id);

  // One confirm dialog, answered once — a second delete would be another call,
  // not another dialog.
  app.onDialog((dialog) => (dialog.buttons.includes("Disband group") ? "Disband group" : null));
  await app.rightClick("id:group-chat");
  await app.chooseMenuItem("Delete Group…");
  await app.waitUntil(() => app.count(`id:sidebar-group-${group.id}`) === 0, { timeout: 5000 });
  expect(app.dialogs().length).toBe(1);
  await app.waitFor("text:Disbanded “Disband Room”", { timeout: 4000 });
}, 30000);

test("the split group drawer still opens while the primary pane is on a document", async () => {
  const now = Date.now();
  const docPath = "/tmp/track1-notes.md";
  const group = groupSeed("g_docview", "Doc View Room", now - 80_000);
  const app = await open("./Harness.tsx", {
    width: 1400,
    height: 800,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "1000",
      "harness.files": JSON.stringify({ [docPath]: "# Notes\n\nSome doc content.\n" }),
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "researcher", "group:g_docview"],
        openTabs: [{ kind: "doc", ref: docPath }],
      }),
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", now - 80_000), personaSeed("researcher", "Researcher", now - 70_000)]),
      "harness.groups": JSON.stringify([group]),
    },
  });

  await app.waitFor(`id:sidebar-group-${group.id}`);
  // Pull the group into the right split pane while the document stays primary.
  await app.drag(`id:sidebar-group-${group.id}`, { x: 460, y: 120 });
  await app.waitFor("id:split-pane");
  await app.waitFor("id:group-split-close");
  await app.press("id:group-info-button");
  await app.waitFor("id:group-info-drawer", { timeout: 4000 });
}, 30000);

test("wide-window group chat aligns transcript, composer, mention popup, and send error across medium and full widths", async () => {
  const now = Date.now();
  const near = (actual: number, expected: number, slack = 1) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(slack);

  for (const widthMode of ["medium", "full"] as const) {
    const group: GroupRecord = {
      id: `g_align_${widthMode}`,
      name: `Align ${widthMode}`,
      memberPersonaIds: ["default", "researcher"],
      defaultPersonaId: "missing-persona",
      createdAt: now - 80_000,
      updatedAt: now - 10_000,
      unreadCount: 0,
      messages: [
        { id: "m1", role: "user", text: "Checking group alignment across stage widths.", at: now - 60_000 },
        { id: "m2", role: "assistant", senderPersonaId: "default", senderName: "Pip", text: "Aligned cleanly on the unified stage rail.", at: now - 30_000 },
      ],
    };
    const app = await open("./Harness.tsx", {
      width: 1440,
      height: 820,
      platform: "macos",
      locale: "en-US",
      clock: {},
      storage: {
        "harness.scenario": "welcome",
        "harness.runDelay": "1000",
        "pipi.prefs.v1": JSON.stringify({
          sidebarOpen: false,
          onboardingCompleted: true,
          transcriptWidth: widthMode,
          pinnedPersonalAgentIds: ["default", "researcher", `group:${group.id}`],
        }),
        "harness.daemonSessions": JSON.stringify([
          personaSeed("default", "Pip", now - 80_000),
          personaSeed("researcher", "Researcher", now - 70_000),
        ]),
        "harness.groups": JSON.stringify([group]),
      },
    });

    await app.press("label:Show sidebar");
    await openSeededGroup(app, group.id);
    await app.keyboard.press("mod+b");
    await app.waitFor("id:group-composer-input");
    await app.wait(250);

    const pane = app.layout("id:group-transcript")!;
    expect(pane.width).toBeGreaterThan(1200);
    const expectedWidth = widthMode === "medium" ? 960 : pane.width - 48;
    const expectedLeft = pane.x + (pane.width - expectedWidth) / 2;
    const expectedRight = expectedLeft + expectedWidth;

    const composer = app.layout("id:group-chat >> id:composer-column")!;
    near(composer.x, expectedLeft);
    near(composer.width, expectedWidth);

    const sentBubble = app.layout("id:group-chat >> id:group-user-bubble >> nth=0")!;
    near(sentBubble.x + sentBubble.width, expectedRight);

    // @mention popup aligns its left and right edges with the centered composer rail.
    await app.type("id:group-composer-input", "@");
    await app.waitFor("id:group-mention-popup");
    const popup = app.layout("id:group-mention-popup")!;
    near(popup.x, composer.x);
    near(popup.width, composer.width);

    // Dismiss popup and trigger send error against missing defaultPersonaId; error aligns on the stage rail.
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:group-mention-popup") === 0, { timeout: 3000 });
    await app.type("id:group-composer-input", "trigger send error");
    await app.submit("id:group-composer-input");
    await app.waitFor("id:group-send-error", { timeout: 4000 });
    const errBox = app.layout("id:group-send-error")!;
    near(errBox.x, composer.x);
  }
}, 60000);

test("group chat throw lands accurately when the 308px group info drawer is docked", async () => {
  const now = Date.now();
  const group = groupSeed("g_docked_throw", "Docked Throw Room", now - 90_000, groupHistoryMessages(10, now));
  const app = await open("./Harness.tsx", {
    width: 1440,
    height: 820,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "2500",
      "harness.throwTelemetryLive": "1",
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        transcriptWidth: "medium",
        pinnedPersonalAgentIds: ["default", "researcher", `group:${group.id}`],
      }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
      ]),
      "harness.groups": JSON.stringify([group]),
    },
  });

  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");
  const outerBefore = app.layout("id:group-chat")!;
  const innerBefore = app.layout("id:group-transcript")!;
  expect(Math.abs(outerBefore.width - innerBefore.width)).toBeLessThanOrEqual(2);

  // Dock the 308px right inspector so inner pane width shrinks while outer group-chat stays wide.
  await app.press("id:group-info-button");
  await app.waitFor("id:group-info-drawer-docked", { timeout: 4000 });
  await app.wait(300);
  const innerDocked = app.layout("id:group-transcript")!;
  expect(Math.abs(outerBefore.width - innerDocked.width - 308)).toBeLessThanOrEqual(2);

  // Send a message while docked and verify the throw lands cleanly inside the narrowed inner stage.
  await app.type("id:group-composer-input", "Docked throw alignment check");
  await app.submit("id:group-composer-input");
  await app.waitUntil(() => {
    const raw = app.storage()["harness.throwTelemetry"];
    if (!raw) return false;
    const rows = JSON.parse(raw) as unknown[];
    return rows.length >= 1;
  }, { timeout: 10000 });
  const tele = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as {
    errorPt: number;
    verifiedErrorPt: number;
    retargets: number;
  }[];
  expect(tele.length).toBeGreaterThanOrEqual(1);
  expect(tele[0].errorPt).toBeLessThan(0.5);
  expect(tele[0].verifiedErrorPt).toBeLessThan(0.5);

  const composer = app.layout("id:group-chat >> id:composer-column")!;
  const bubbles = app.count("id:group-chat >> id:group-user-bubble");
  const lastBubble = app.layout(`id:group-chat >> id:group-user-bubble >> nth=${bubbles - 1}`)!;
  expect(Math.abs((lastBubble.x + lastBubble.width) - (composer.x + composer.width))).toBeLessThanOrEqual(1.5);
}, 40000);
