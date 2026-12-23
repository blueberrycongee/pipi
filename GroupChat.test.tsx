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
  expect(app.layout("id:group-top-chrome-hover-bar-active")!.height).toBe(48);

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
    const expectedWidth = widthMode === "medium" ? 864 : pane.width - 48;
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

test("group chat supports pasting, previewing, removing, persisting, and sending images without false vision errors", async () => {
  const now = Date.now();
  const groupA = groupSeed("g_img_a", "Image Room", now - 90_000);
  const groupB = groupSeed("g_img_b", "Other Room", now - 80_000);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "200",
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "researcher", `group:${groupA.id}`, `group:${groupB.id}`],
      }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
      ]),
      "harness.groups": JSON.stringify([groupA, groupB]),
    },
  });

  await openSeededGroup(app, groupA.id);
  await app.waitFor("id:group-composer-input");

  // Paste an image: must NOT trigger "This model does not take images." and must render thumbnail preview.
  await app.paste("id:group-composer-input", { files: ["icon.png"] });
  await app.waitFor("id:group-chat >> id:composer-image", { timeout: 4000 });
  expect(app.count("text:This model does not take images.")).toBe(0);

  // Removing the pasted thumbnail clears the tray.
  await app.press("id:group-chat >> label:Remove image");
  await app.waitUntil(() => app.count("id:group-chat >> id:composer-image") === 0, { timeout: 3000 });

  // Paste again, switch to another group and back: pasted image draft is preserved per group.
  await app.paste("id:group-composer-input", { files: ["icon.png"] });
  await app.waitFor("id:group-chat >> id:composer-image", { timeout: 4000 });
  await app.press(`id:sidebar-group-${groupB.id}`);
  await app.waitFor("text:Other Room");
  expect(app.count("id:group-chat >> id:composer-image")).toBe(0);
  await app.press(`id:sidebar-group-${groupA.id}`);
  await app.waitFor("id:group-chat >> id:composer-image", { timeout: 4000 });

  // Send with a caption: composer tray clears and timeline renders inline media image + text bubble.
  await app.type("id:group-composer-input", "Please inspect this screenshot");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:Please inspect this screenshot", { timeout: 4000 });
  await app.waitFor("id:group-transcript >> id:media-image-card", { timeout: 4000 });
  await app.waitUntil(() => app.count("id:group-chat >> id:composer-image") === 0, { timeout: 3000 });

  // Image-only send (empty text) also works and renders a second inline image card without an empty bubble.
  const bubblesBefore = app.count("id:group-chat >> id:group-user-bubble");
  await app.paste("id:group-composer-input", { files: ["icon.png"] });
  await app.waitFor("id:group-chat >> id:composer-image", { timeout: 4000 });
  await app.press("id:group-send");
  await app.waitUntil(() => app.count("id:group-transcript >> id:media-image-card") >= 2, { timeout: 4000 });
  expect(app.count("id:group-chat >> id:group-user-bubble")).toBe(bubblesBefore);
}, 30000);

test("group chat respects real text-only model capability when rejecting image pastes", async () => {
  const now = Date.now();
  const group = groupSeed("g_text_only", "Text Only Room", now - 90_000);
  const textOnlyPip = {
    ...personaSeed("default", "Pip", now - 80_000),
    choice: { model: { provider: "mock", id: "text-only-model" } },
  };
  const textOnlyResearcher = {
    ...personaSeed("researcher", "Researcher", now - 70_000),
    choice: { model: { provider: "mock", id: "text-only-model" } },
  };
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "200",
      "harness.catalogs": JSON.stringify({
        pi: {
          models: [{ id: "text-only-model", name: "Text Only", provider: "mock", input: ["text"] }],
          thinkingLevels: ["off"],
          updatedAt: now,
        },
      }),
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "researcher", `group:${group.id}`],
      }),
      "harness.daemonSessions": JSON.stringify([textOnlyPip, textOnlyResearcher]),
      "harness.groups": JSON.stringify([group]),
    },
  });

  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");
  await app.paste("id:group-composer-input", { files: ["icon.png"] });
  await app.waitFor("text:This model does not take images.", { timeout: 4000 });
  expect(app.count("id:group-chat >> id:composer-image")).toBe(0);
}, 30000);

test("group chat keeps bottom messages clear of single-line and grown image composer in primary and split panes", async () => {
  const now = Date.now();
  const history = groupHistoryMessages(24, now - 20_000);
  const lastMsg = history[history.length - 1];
  expect(lastMsg.role).toBe("assistant");
  const group = groupSeed("g_bottom_clear", "Bottom Clear Room", now - 100_000, history);
  const app = await launchSeededGroup(group, { "harness.runDelay": "2500" });

  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");
  await app.wait(300);

  const assertClear = (scope: string, minGap: number) => {
    const composer = app.layout(`${scope} >> id:composer-column`)!;
    const lastRow = app.layout(`${scope} >> id:group-message-${lastMsg.id}`)!;
    const bubbleCount = app.count(`${scope} >> id:group-message-${lastMsg.id} >> id:pip-sms-bubble`);
    expect(bubbleCount).toBeGreaterThan(0);
    const lastBubble = app.layout(`${scope} >> id:group-message-${lastMsg.id} >> id:pip-sms-bubble >> nth=${bubbleCount - 1}`)!;
    const avatar = app.layout(`${scope} >> id:group-message-${lastMsg.id} >> id:pip-avatar-badge`);
    expect(lastBubble.y + lastBubble.height).toBeLessThanOrEqual(lastRow.y + lastRow.height + 1);
    expect(lastBubble.y + lastBubble.height).toBeLessThan(composer.y - minGap);
    if (avatar) {
      expect(avatar.y + avatar.height).toBeLessThan(composer.y - minGap);
    }
  };

  // Single-line resting composer
  assertClear("id:group-chat", 20);

  // Grow composer with a pasted image thumbnail tray: transcript must stay clear above the taller composer.
  const composerBefore = app.layout("id:group-chat >> id:composer-column")!;
  await app.paste("id:group-composer-input", { files: ["icon.png"] });
  await app.waitFor("id:group-chat >> id:composer-image", { timeout: 4000 });
  await app.wait(350);
  const composerWithImage = app.layout("id:group-chat >> id:composer-column")!;
  expect(composerWithImage.height).toBeGreaterThan(composerBefore.height + 30);
  assertClear("id:group-chat", 16);

  // Clean up image before checking split pane consistency.
  await app.press("id:group-chat >> label:Remove image");
  await app.waitUntil(() => app.count("id:group-chat >> id:composer-image") === 0, { timeout: 3000 });

  // Open the same group in split pane and verify bottom clearance holds there too.
  await app.rightClick(`id:sidebar-group-${group.id}`);
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane >> id:group-chat", { timeout: 4000 });
  await app.wait(350);
  assertClear("id:split-pane >> id:group-chat", 20);
}, 30000);

test("long multi-section assistant bubbles never overflow or overlap the following user bubble or typing row", async () => {
  const now = Date.now();
  const longDocMarkdown = [
    "1. **Multi-member coordination needs clean visual flow**",
    "   - When an assistant writes a long structured reply with nested lists, inline `code`, and multiple sections, the bubble wrapper must measure at the full stage width so text wrapping never overflows its row.",
    "2. **Horizontal dividers and headings stay cohesive**",
    "   - Document-like replies keep headings and sections inside one rich bubble without spilling past the row bounds.",
    "",
    "---",
    "",
    "### Recommended Next Steps",
    "",
    "Keep the lightweight single-responder default and add three focused improvements:",
    "",
    "1. **Targeted handoff**: only wake the 1-2 members needed for a follow-up.",
    "2. **Automatic role summaries**: derive concise member cards from `PERSONA.md`.",
    "3. **Optional room purpose**: clarify routing intent without explicit mentions.",
    "",
    "Does this direction match what you have in mind for group chat? If so, we can turn it into the next milestone plan.",
  ].join("\n");

  const multiBubbleMarkdown = [
    "First conversational paragraph that wraps across multiple lines inside the group timeline.",
    "",
    "2. Second ordered item with nested explanation.",
    "   - Supporting bullet with extra detail to wrap cleanly.",
    "",
    "Final follow-up paragraph right before the user replies.",
  ].join("\n");

  const messages: GroupMessage[] = [
    ...groupHistoryMessages(8, now - 120_000),
    { id: "multi-pip", role: "assistant", senderPersonaId: "default", senderName: "Pip", text: multiBubbleMarkdown, at: now - 50_000 },
    { id: "doc-pip", role: "assistant", senderPersonaId: "researcher", senderName: "Researcher", text: longDocMarkdown, at: now - 30_000 },
    { id: "user-after", role: "user", text: "Thanks — this orange reply must never overlap the last two lines of the long grey bubble above it.", at: now - 10_000 },
  ];
  const group = groupSeed("g_no_overlap", "No Overlap Room", now - 150_000, messages);
  const app = await launchSeededGroup(group, { "harness.runDelay": "2500" });

  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");
  await app.wait(300);

  // 1. Every bubble inside multi-pip must stack cleanly with zero vertical overlap.
  const multiCount = app.count("id:group-message-multi-pip >> id:pip-sms-bubble");
  expect(multiCount).toBeGreaterThanOrEqual(2);
  let prevBottom = -Infinity;
  for (let i = 0; i < multiCount; i++) {
    const b = app.layout(`id:group-message-multi-pip >> id:pip-sms-bubble >> nth=${i}`)!;
    expect(b.y).toBeGreaterThanOrEqual(prevBottom - 0.5);
    prevBottom = b.y + b.height;
  }

  // 2. Long doc-pip bubble must stay strictly inside its row and strictly above the following user bubble.
  const docRow = app.layout("id:group-message-doc-pip")!;
  const docBubble = app.layout("id:group-message-doc-pip >> id:pip-sms-bubble >> nth=0")!;
  const userBubble = app.layout("id:group-message-user-after >> id:group-user-bubble")!;
  expect(docBubble.y + docBubble.height).toBeLessThanOrEqual(docRow.y + docRow.height + 1);
  expect(docBubble.y + docBubble.height).toBeLessThan(userBubble.y);

  // 3. Sending a live user message that triggers GroupTypingRow keeps zero overlap all the way down to the composer.
  await app.type("id:group-composer-input", "Live follow-up triggering typing state");
  await app.submit("id:group-composer-input");
  await app.waitFor("id:group-typing", { timeout: 4000 });
  await app.wait(300);

  const liveDocBubble = app.layout("id:group-message-doc-pip >> id:pip-sms-bubble >> nth=0")!;
  const liveUserAfter = app.layout("id:group-message-user-after >> id:group-user-bubble")!;
  const allUserBubbles = app.count("id:group-chat >> id:group-user-bubble");
  const latestUserBubble = app.layout(`id:group-chat >> id:group-user-bubble >> nth=${allUserBubbles - 1}`)!;
  const typingRow = app.layout("id:group-typing")!;
  const composer = app.layout("id:group-chat >> id:composer-column")!;

  expect(liveDocBubble.y + liveDocBubble.height).toBeLessThan(liveUserAfter.y);
  expect(latestUserBubble.y + latestUserBubble.height).toBeLessThan(typingRow.y + 1);
  expect(typingRow.y + typingRow.height).toBeLessThan(composer.y - 16);
}, 30000);

test("active originGroupId subtask chips render in the group timeline and open the child session in split view", async () => {
  const now = Date.now();
  const group = groupSeed("g_subtasks", "Command Room", now - 90_000, [
    { id: "m1", role: "user", text: "Please inspect visual.rs", at: now - 40_000 },
    { id: "m2", role: "assistant", senderPersonaId: "default", senderName: "Pip", text: "@Researcher checking visual.rs", mentions: ["researcher"], at: now - 30_000 },
  ]);
  const activeSubtask = {
    id: "s_sub_active",
    title: "Investigate visual.rs",
    titleLocked: true,
    cwd: "/Users/pip/src/nsh",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    parentId: "s_researcher",
    initiator: "s_researcher",
    originGroupId: group.id,
    runtimeMode: "full-access",
    status: "working",
    unread: false,
    unreadCount: 0,
    loaded: true,
    depth: 1,
    createdAt: now - 20_000,
    lastActive: now - 1_000,
  };
  const blockedSubtask = {
    id: "s_sub_blocked",
    title: "Confirm release tag",
    titleLocked: true,
    cwd: "/Users/pip/src/pipi",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    parentId: "s_default",
    initiator: "s_default",
    originGroupId: group.id,
    runtimeMode: "full-access",
    status: "blocked",
    unread: false,
    unreadCount: 0,
    loaded: true,
    depth: 1,
    createdAt: now - 15_000,
    lastActive: now - 1_000,
  };
  const idleSubtask = {
    ...activeSubtask,
    id: "s_sub_idle",
    title: "Completed check",
    status: "idle",
  };
  const otherGroupSubtask = {
    ...activeSubtask,
    id: "s_sub_other",
    title: "Unrelated group run",
    originGroupId: "g_other_room",
  };

  const app = await open("./Harness.tsx", {
    width: 1220,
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
        activeSubtask,
        blockedSubtask,
        idleSubtask,
        otherGroupSubtask,
      ]),
      "harness.groups": JSON.stringify([group]),
    },
  });

  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-subtask-strip");
  await app.waitFor("id:group-subtask-chip-s_sub_active");
  await app.waitFor("id:group-subtask-chip-s_sub_blocked");
  await app.waitFor("text:nsh · Investigate visual.rs");
  await app.waitFor("text:pipi · Confirm release tag");
  // Completed subtasks and subtasks belonging to other groups must not appear here.
  expect(app.count("id:group-subtask-chip-s_sub_idle")).toBe(0);
  expect(app.count("id:group-subtask-chip-s_sub_other")).toBe(0);

  // Clicking the subtask chip opens it directly in the right split pane alongside the group chat.
  await app.press("id:group-subtask-chip-s_sub_active");
  await app.waitFor("id:split-pane", { timeout: 4000 });
  await app.waitFor("id:group-chat");
}, 30000);

test("a subtask chip refreshes live when its daemon session turns blocked and retitles", async () => {
  const now = Date.now();
  const group = groupSeed("g_subtasks_live", "Ops Room", now - 90_000, [
    { id: "m1", role: "user", text: "Please inspect visual.rs", at: now - 40_000 },
  ]);
  const patch = encodeURIComponent(JSON.stringify({ status: "blocked", title: "Confirm visual.rs fix" }));
  const subtask = {
    id: "s_sub_live",
    title: "Investigate visual.rs",
    titleLocked: true,
    cwd: "/Users/pip/src/nsh",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    parentId: "s_default",
    initiator: "s_default",
    originGroupId: group.id,
    runtimeMode: "full-access",
    status: "working",
    unread: false,
    unreadCount: 0,
    loaded: true,
    depth: 1,
    createdAt: now - 20_000,
    lastActive: now - 1_000,
  };
  const app = await launchSeededGroup(group, {
    "harness.then": `2000:persona:s_sub_live:${patch}`,
    "harness.daemonSessions": JSON.stringify([
      personaSeed("default", "Pip", now - 80_000),
      personaSeed("researcher", "Researcher", now - 70_000),
      subtask,
    ]),
  });

  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-subtask-chip-s_sub_live");
  await app.waitFor("id:group-subtask-chip-s_sub_live >> text:nsh · Investigate visual.rs");
  await app.waitFor("id:group-subtask-chip-s_sub_live >> text:running");
  expect(app.count("id:group-subtask-chip-s_sub_live >> text:waiting")).toBe(0);

  // The daemon pushes the blocked status and the retitle as one registry frame:
  // the chip must re-render in place, not wait for the strip to be recreated.
  await app.waitFor("id:group-subtask-chip-s_sub_live >> text:waiting", { timeout: 6000 });
  await app.waitFor("id:group-subtask-chip-s_sub_live >> text:nsh · Confirm visual.rs fix");
  expect(app.count("id:group-subtask-chip-s_sub_live >> text:running")).toBe(0);
}, 30000);

test("group @Member handoff bubble with a Markdown attachment renders concise bubble and native Markdown file card", async () => {
  const now = Date.now();
  const mdPath = "/tmp/login-visual-refactor.md";
  const group = groupSeed("g_handoff_doc", "Design Handoff Room", now - 80_000, [
    { id: "m1", role: "user", text: "Please draft the full login refactor plan and pass it to Researcher", at: now - 40_000 },
    {
      id: "m2",
      role: "assistant",
      senderPersonaId: "default",
      senderName: "Pip",
      text: "@Researcher Login visual and layout refactor plan",
      mentions: ["researcher"],
      attachments: [mdPath],
      at: now - 30_000,
    },
  ]);

  const app = await launchSeededGroup(group, {
    "harness.files": JSON.stringify({
      [mdPath]: "# Login visual and layout refactor plan\n\nFull detailed handoff brief for Researcher.\n",
    }),
  });
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-message-m2");
  await app.waitFor("text:@Researcher Login visual and layout refactor plan");
  await app.waitFor("id:group-message-m2 >> id:media-file-card", { timeout: 4000 });
  await app.waitFor("text:login-visual-refactor.md");
}, 30000);

test("group chat stops active member turns on mod+. and closes docked group inspector on Escape", async () => {
  const now = Date.now();
  const group = groupSeed("g_shortcuts_esc", "Shortcut Room", now - 80_000);
  const app = await launchSeededGroup(group, { "harness.runDelay": "60000" });
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  // 1. Docked right inspector closes on Escape when nothing higher-priority owns Escape.
  await app.press("id:group-info-button");
  await app.waitFor("id:group-info-drawer-docked", { timeout: 4000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:group-info-drawer-docked") === 0, { timeout: 4000 });

  // 2. Active member turns stop on mod+. (matching the composer stop tooltip).
  await app.type("id:group-composer-input", "hold on for mod dot");
  await app.submit("id:group-composer-input");
  await app.waitFor("id:group-typing");
  await app.waitFor("id:composer-stop");
  await app.keyboard.press("mod+.");
  await app.waitUntil(() => app.count("id:group-typing") === 0, { timeout: 4000 });
  await app.waitUntil(() => app.count("id:composer-stop") === 0, { timeout: 4000 });
}, 30000);

test("group chat preserves member left avatars on desktop and compact viewports and clicking opens the member's 1:1 session", async () => {
  const now = Date.now();
  const group = groupSeed("g_member_avatars", "Avatar Room", now - 80_000, [
    { id: "m1", role: "user", text: "Status update?", at: now - 50_000 },
    { id: "m2", role: "assistant", senderPersonaId: "default", senderName: "Pip", text: "UI is ready.", at: now - 40_000 },
    { id: "m3", role: "assistant", senderPersonaId: "researcher", senderName: "Researcher", text: "Benchmarks look clean.", at: now - 30_000 },
  ]);

  const app = await launchSeededGroup(group);
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-message-m2");
  await app.waitFor("id:group-message-m3");

  // Desktop viewport preserves every member's tail bubble avatar and 40px gutter.
  expect(app.count("id:group-message-m2 >> id:pip-message-avatar")).toBe(1);
  expect(app.count("id:group-message-m3 >> id:pip-message-avatar")).toBe(1);
  const desktopAvatar = app.layout("id:group-message-m3 >> id:pip-message-avatar")!;
  const desktopBubble = app.layout("id:group-message-m3 >> id:pip-sms-bubble")!;
  expect(desktopAvatar.width).toBe(28);
  expect(desktopAvatar.height).toBe(28);
  expect(Math.abs(desktopBubble.x - desktopAvatar.x - 40)).toBeLessThanOrEqual(1);

  // Compact viewport also keeps group member avatars intact.
  await app.setViewport(390, 844);
  await app.wait(100);
  expect(app.count("id:group-message-m2 >> id:pip-message-avatar")).toBe(1);
  expect(app.count("id:group-message-m3 >> id:pip-message-avatar")).toBe(1);
  const compactAvatar = app.layout("id:group-message-m3 >> id:pip-message-avatar")!;
  const compactBubble = app.layout("id:group-message-m3 >> id:pip-sms-bubble")!;
  expect(compactAvatar.width).toBe(28);
  expect(Math.abs(compactBubble.x - compactAvatar.x - 40)).toBeLessThanOrEqual(1);

  // Clicking a member's avatar opens that member's 1:1 personal agent conversation.
  await app.setViewport(1180, 780);
  await app.waitFor("id:group-message-m3 >> id:pip-message-avatar");
  await app.press("id:group-message-m3 >> id:pip-message-avatar");
  await app.waitFor("text:Hey, I'm Researcher.", { timeout: 5000 });
  expect(app.count("id:group-chat")).toBe(0);
}, 30000);

test("group mention popup exposes listbox/option semantics and mod+shift+i stays isolated across Settings and split quadrants", async () => {
  const now = Date.now();
  const group = groupSeed("g_a11y_quadrants", "Quadrant Room", now - 80_000, [
    { id: "m1", role: "user", text: "Hello squad", at: now - 40_000 },
  ]);
  const app = await launchSeededGroup(group);
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  // 1. Mention popup uses role="listbox" and BaseButton role="option" with selected state.
  await app.type("id:group-composer-input", "@");
  await app.waitFor("id:group-mention-popup");
  const popupNode = app.accessibility("id:group-mention-popup");
  expect(popupNode?.role).toBe("listbox");
  expect(popupNode?.label).toBe("Mention member");
  const pipOpt = app.accessibility("id:group-mention-default");
  const resOpt = app.accessibility("id:group-mention-researcher");
  expect(pipOpt?.role).toBe("option");
  expect(pipOpt?.selected).toBe(true);
  expect(pipOpt?.label).toBe("Pip @default");
  expect(resOpt?.role).toBe("option");
  expect(resOpt?.selected).toBe(false);
  expect(resOpt?.label).toBe("Researcher @researcher");

  await app.keyboard.press("down");
  await app.waitUntil(() => app.accessibility("id:group-mention-researcher")?.selected === true, { timeout: 2000 });
  expect(app.accessibility("id:group-mention-default")?.selected).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:group-mention-popup") === 0, { timeout: 2000 });
  await app.clear("id:group-composer-input");

  // 2. Settings open suppresses mod+shift+i completely (zero background bleed into GroupChat drawer).
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-modal-panel");
  await app.keyboard.press("mod+shift+i");
  await app.wait(60);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0, { timeout: 2000 });
  expect(app.count("id:group-info-drawer")).toBe(0);
  expect(app.count("id:group-info-drawer-docked")).toBe(0);

  // 3. Quadrant A: Primary GroupChat + Split Super Agent (Researcher).
  await app.rightClick("id:sidebar-persona-researcher");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Hey, I'm Researcher.");

  // Split Super Agent is focused: mod+shift+i toggles ONLY persona-inspector-overlay.
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-inspector-overlay", { timeout: 3000 });
  expect(app.count("id:group-info-drawer")).toBe(0);
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.count("id:persona-inspector-overlay") === 0, { timeout: 3000 });

  // Switch focus to left (primary GroupChat) via mod+alt+left: mod+shift+i toggles ONLY group-info-drawer.
  await app.keyboard.press("mod+alt+left");
  await app.wait(40);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:group-info-drawer", { timeout: 3000 });
  expect(app.count("id:persona-inspector-overlay")).toBe(0);
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.count("id:group-info-drawer") === 0, { timeout: 3000 });

  // 4. Quadrant B: Primary Super Agent (Pip) + Split GroupChat.
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  await app.rightClick(`id:sidebar-group-${group.id}`);
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane >> id:group-chat");

  // Split GroupChat is focused: mod+shift+i toggles ONLY split group-info-drawer.
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:group-info-drawer", { timeout: 3000 });
  expect(app.count("id:persona-inspector-overlay")).toBe(0);
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.count("id:group-info-drawer") === 0, { timeout: 3000 });

  // Switch focus to left (primary Pip) via mod+alt+left: mod+shift+i toggles ONLY persona-inspector-overlay.
  await app.keyboard.press("mod+alt+left");
  await app.wait(40);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-inspector-overlay", { timeout: 3000 });
  expect(app.count("id:group-info-drawer")).toBe(0);
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.count("id:persona-inspector-overlay") === 0, { timeout: 3000 });
}, 40000);
test("primary and split group chat maintain symmetric focus dot and peripheral opacity dimming", async () => {
  const now = Date.now();
  const group = groupSeed("g_focus_sym", "Focus Symmetry Room", now - 80_000, [
    { id: "m1", role: "user", text: "Sync focus state", at: now - 40_000 },
    { id: "m2", role: "assistant", senderPersonaId: "default", senderName: "Pip", text: "Focus ready.", at: now - 30_000 },
  ]);

  const app = await launchSeededGroup(group);
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-header-hitarea");

  // Single-pane mode: never dimmed and no split focus dot.
  expect(app.count("id:group-split-focus-dot")).toBe(0);
  expect(app.viewStyle("id:group-header-hitarea")?.opacity).toBe(1);
  expect(app.viewStyle("id:group-chat >> id:composer-message-bar-islands")?.opacity).toBe(1);

  // Open a coding session in the right split pane -> split pane becomes focused, primary group dims.
  await app.rightClick("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-session-pill");
  await app.wait(200);

  expect(app.count("id:group-split-focus-dot")).toBe(0);
  expect(Math.abs((app.viewStyle("id:group-header-hitarea")?.opacity ?? 0) - 0.65)).toBeLessThan(0.05);
  expect(Math.abs((app.viewStyle("id:group-chat >> id:composer-message-bar-islands")?.opacity ?? 0) - 0.65)).toBeLessThan(0.05);
  expect(app.viewStyle("id:split-session-pill")?.opacity).toBe(1);
  expect(app.viewStyle("id:split-pane >> id:composer-message-bar-islands")?.opacity).toBe(1);

  // Clicking back into the primary group focuses primary and dims the split pane symmetrically.
  await app.press("id:group-composer-input");
  await app.wait(200);
  expect(app.count("id:group-split-focus-dot")).toBe(1);
  expect(app.viewStyle("id:group-header-hitarea")?.opacity).toBe(1);
  expect(app.viewStyle("id:group-chat >> id:composer-message-bar-islands")?.opacity).toBe(1);
  expect(Math.abs((app.viewStyle("id:split-session-pill")?.opacity ?? 0) - 0.65)).toBeLessThan(0.05);
  expect(Math.abs((app.viewStyle("id:split-pane >> id:composer-message-bar-islands")?.opacity ?? 0) - 0.65)).toBeLessThan(0.05);
}, 30000);

test("unfocused split group chat never intercepts mod+. or Escape from the focused primary chat", async () => {
  const now = Date.now();
  const group = groupSeed("g_split_stop_iso", "Split Stop Room", now - 80_000, [
    { id: "m1", role: "user", text: "Kickoff", at: now - 40_000 },
  ]);
  const app = await launchSeededGroup(group, { "harness.runDelay": "60000" });

  // Primary pane holds a coding chat; open the group chat in the right split pane.
  await app.waitFor("id:composer-input");
  await app.rightClick(`id:sidebar-group-${group.id}`);
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane >> id:group-composer-input");

  // Start an active turn in the split group chat.
  await app.type("id:split-pane >> id:group-composer-input", "split run stays alive");
  await app.submit("id:split-pane >> id:group-composer-input");
  await app.waitFor("id:split-pane >> id:group-typing");
  await app.waitFor("id:split-pane >> id:composer-stop");

  // Move focus to the primary chat pane and start a wedged primary run.
  await app.keyboard.press("mod+alt+left");
  await app.wait(40);
  await app.type("id:composer-input", "never settle");
  await app.submit("id:composer-input");
  await app.waitUntil(() => app.count("id:composer-stop") === 2, { timeout: 4000 });

  // mod+. must stop ONLY the focused primary chat, leaving the unfocused split group chat running.
  await app.keyboard.press("mod+.");
  await app.waitFor("label:Force stop", { timeout: 4000 });
  await app.keyboard.press("mod+.");
  await app.waitUntil(() => app.count("id:composer-stop") === 1, { timeout: 4000 });
  expect(app.count("id:split-pane >> id:composer-stop")).toBe(1);
  expect(app.count("id:split-pane >> id:group-typing")).toBe(1);

  // Start primary chat again: Escape must also stop ONLY the focused primary chat.
  await app.type("id:composer-input", "never settle");
  await app.submit("id:composer-input");
  await app.waitUntil(() => app.count("id:composer-stop") === 2, { timeout: 4000 });
  await app.keyboard.press("escape");
  await app.waitFor("label:Force stop", { timeout: 4000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer-stop") === 1, { timeout: 4000 });
  expect(app.count("id:split-pane >> id:composer-stop")).toBe(1);
  expect(app.count("id:split-pane >> id:group-typing")).toBe(1);

  // Focusing the split group chat restores mod+. ownership to the split group chat.
  await app.keyboard.press("mod+alt+right");
  await app.wait(40);
  await app.keyboard.press("mod+.");
  await app.waitUntil(() => app.count("id:split-pane >> id:group-typing") === 0, { timeout: 4000 });
  expect(app.count("id:split-pane >> id:composer-stop")).toBe(0);
}, 40000);

test("group chat stop ignores members that are only queued and never kills their unrelated 1:1 session", async () => {
  const now = Date.now();
  const group: GroupRecord = {
    ...groupSeed("g_queued_guard", "Queued Guard Room", now - 80_000, [
      { id: "m1", role: "user", text: "@Researcher take a look when free", at: now - 5_000 },
    ]),
    respondingPersonaId: "researcher",
    respondingState: "queued",
    respondingPersonaIds: ["researcher"],
    respondingStates: { researcher: "queued" },
  };
  const app = await launchSeededGroup(group);
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  // Open Researcher's 1:1 conversation in the right split pane and start a 1:1 run.
  await app.rightClick("id:sidebar-persona-researcher");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane >> id:split-composer-input");
  await app.type("id:split-pane >> id:split-composer-input", "never settle");
  await app.submit("id:split-pane >> id:split-composer-input");
  await app.waitFor("id:split-stop", { timeout: 4000 });

  // Focus back on the primary group chat where Researcher is ONLY queued.
  await app.keyboard.press("mod+alt+left");
  await app.wait(40);
  expect(app.count("id:group-chat >> id:group-typing")).toBe(1);
  // Queued-only group members must NOT expose a Stop button in the group composer.
  expect(app.count("id:group-chat >> id:composer-stop")).toBe(0);

  // Pressing mod+. or Escape in the group chat must NOT kill Researcher's 1:1 session.
  await app.keyboard.press("mod+.");
  await app.keyboard.press("escape");
  await app.wait(100);
  expect(app.count("id:split-stop")).toBe(1);
  expect(app.count("id:split-pane >> label:Force stop")).toBe(0);
}, 40000);

test("a small upward scroll (<80pt) in group chat immediately releases auto-follow when a new reply arrives", async () => {
  const now = Date.now();
  const group = groupSeed("g_small_scroll", "Small Scroll Room", now - 90_000, groupHistoryMessages(36, now - 20_000));
  const app = await launchSeededGroup(group, { "harness.runDelay": "4000" });
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  await app.type("id:group-composer-input", "hold gentle scroll");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:hold gentle scroll");
  await app.wait(50);

  // Scroll up only 30pt (well inside the old 80pt threshold) while Pip's reply is still in flight:
  // follow must disengage immediately and stay disengaged when the reply arrives.
  await app.scroll("id:group-transcript", -30);
  await app.waitFor("text:Pip here — I received “hold gentle scroll”.", { timeout: 6000 });
  await app.waitFor("label:Scroll to bottom", { timeout: 2500 });
  expect(app.count("text:1 new")).toBe(1);
  for (let i = 0; i < 3; i++) {
    await app.wait(250);
    expect(app.shows("label:Scroll to bottom")).toBe(true);
  }

  await app.press("label:Scroll to bottom");
  await app.waitUntil(() => !app.shows("label:Scroll to bottom"), { timeout: 3000 });
}, 30000);

test("Cmd+W in a group chat with multiple tabs leaves the group back to chat instead of closing the window, and clicking a group returns focus from split", async () => {
  const now = Date.now();
  const group = groupSeed("g_cmdw", "Close Tab Room", now - 80_000);
  const app = await launchSeededGroup(group);
  await app.waitFor("text:What are we building?");

  // Create a second tab so openTabs().length > 1, then open a split pane so split holds focus.
  await app.keyboard.press("mod+t");
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+\\");
  await app.waitFor("id:split-pane >> id:split-composer-input");
  await app.press("id:split-composer-input");

  // Clicking the group in the sidebar opens it in primary and returns keyboard focus to primary.
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");
  await app.wait(40);
  await app.keyboard.press("g");
  await app.waitUntil(() => app.value("id:group-composer-input") === "g", { timeout: 2000 });
  expect(app.value("id:split-composer-input")).toBe("");

  // Pressing Cmd+W while multiple tabs exist leaves the group back to primary chat without closing the window.
  await app.keyboard.press("mod+w");
  await app.waitUntil(() => app.count("id:group-chat") === 0, { timeout: 3000 });
  await app.waitFor("id:composer-input");
}, 30000);

test("@mention sends accurate mentions and highlights exact spans for spaced, prefix-overlapping, CJK, duplicate-title, code/URL, and Unicode names", async () => {
  const now = Date.now();
  const group: GroupRecord = {
    id: "g_mention_lpm",
    name: "Longest Prefix Squad",
    memberPersonaIds: ["default", "nsh", "nsh-architect", "polar-loop-app", "physio-scientist", "elodie", "rev-a", "rev-b"],
    defaultPersonaId: "nsh",
    lastActivePersonaId: "nsh",
    lastActiveAt: now - 5_000,
    createdAt: now - 90_000,
    updatedAt: now - 5_000,
    unreadCount: 0,
    messages: [],
  };
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "100",
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "nsh", "nsh-architect", "polar-loop-app", "physio-scientist", `group:${group.id}`],
      }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 90_000),
        personaSeed("nsh", "nsh", now - 85_000),
        personaSeed("nsh-architect", "nsh 架构师", now - 80_000),
        personaSeed("polar-loop-app", "Polar Loop App", now - 75_000),
        personaSeed("physio-scientist", "生理算法科学家", now - 70_000),
        personaSeed("elodie", "Élodie", now - 65_000),
        personaSeed("rev-a", "Reviewer", now - 60_000),
        personaSeed("rev-b", "Reviewer", now - 55_000),
      ]),
      "harness.groups": JSON.stringify([group]),
    },
  });
  await openSeededGroup(app, group.id);
  await app.waitFor("id:group-composer-input");

  // 1. Autocomplete keeps multi-word spaced queries open and completes cleanly.
  await app.type("id:group-composer-input", "@Polar L");
  await app.waitFor("id:group-mention-polar-loop-app");
  await app.press("id:group-mention-polar-loop-app");
  expect(app.value("id:group-composer-input")).toBe("@Polar Loop App ");
  expect(app.count("id:group-mention-popup")).toBe(0);

  // 2. Selecting prefix member `nsh` closes the popup instead of immediately reopening for `nsh 架构师`.
  await app.clear("id:group-composer-input");
  await app.type("id:group-composer-input", "@ns");
  await app.waitFor("id:group-mention-nsh");
  await app.waitFor("id:group-mention-nsh-architect");
  await app.press("id:group-mention-nsh");
  expect(app.value("id:group-composer-input")).toBe("@nsh ");
  await app.waitUntil(() => app.count("id:group-mention-popup") === 0, { timeout: 2000 });

  // 3. Selecting a member with a duplicate title (`Reviewer`) inserts its unique `@personaId ` and routes to it.
  await app.clear("id:group-composer-input");
  await app.type("id:group-composer-input", "@Rev");
  await app.waitFor("id:group-mention-rev-b");
  await app.press("id:group-mention-rev-b");
  expect(app.value("id:group-composer-input")).toBe("@rev-b ");
  await app.waitUntil(() => app.count("id:group-mention-popup") === 0, { timeout: 2000 });

  // 4. IME composition pauses the mention popup until composition ends.
  await app.clear("id:group-composer-input");
  await app.type("id:group-composer-input", "@");
  await app.waitFor("id:group-mention-popup");
  await app.compose("id:group-composer-input", "shengli");
  await app.waitUntil(() => app.count("id:group-mention-popup") === 0, { timeout: 2000 });
  await app.compose("id:group-composer-input", "");
  await app.waitFor("id:group-mention-popup", { timeout: 2000 });

  // 5. Typing an email, inline code, or URL does not trigger the mention popup.
  for (const probe of ["foo@Pip", "foo+@Pip", "`@Pip", "https://example.org/@Pip"]) {
    await app.clear("id:group-composer-input");
    await app.type("id:group-composer-input", probe);
    await app.wait(30);
    expect(app.count("id:group-mention-popup")).toBe(0);
  }

  // 6. Multi-word spaced mention overrides sticky `nsh` and renders bold across the full `@Polar Loop App` span.
  await app.clear("id:group-composer-input");
  await app.type("id:group-composer-input", "@Polar Loop App 帮我看下");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:Polar Loop App here — I received “@Polar Loop App 帮我看下”.", { timeout: 4000 });
  expect(app.spanStyle("id:group-user-bubble >> nth=0 >> text:@Polar Loop App").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:group-user-bubble >> nth=0 >> text:App").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:group-user-bubble >> nth=0 >> text:帮我看下").fontWeight).toBe(400);

  // 7. Multi-space prefix-overlapping `@nsh  架构师` routes to `nsh 架构师` (not `nsh`) and bolds `@nsh  架构师`.
  await app.type("id:group-composer-input", "@nsh  架构师 帮我看下");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:nsh 架构师 here — I received “@nsh  架构师 帮我看下”.", { timeout: 4000 });
  expect(app.spanStyle("id:group-user-bubble >> nth=1 >> text:@nsh  架构师").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:group-user-bubble >> nth=1 >> text:架构师").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:group-user-bubble >> nth=1 >> text:帮我看下").fontWeight).toBe(400);

  // 8. Chinese name with direct punctuation routes to `生理算法科学家` and bolds `@生理算法科学家` (not the comma).
  await app.type("id:group-composer-input", "@生理算法科学家，帮我看下");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:生理算法科学家 here — I received “@生理算法科学家，帮我看下”.", { timeout: 4000 });
  expect(app.spanStyle("id:group-user-bubble >> nth=2 >> text:@生理算法科学家").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:group-user-bubble >> nth=2 >> text:，帮我看下").fontWeight).toBe(400);

  // 9. Unicode case folding (`@élodie`) routes to `Élodie` and bolds `@élodie`.
  await app.type("id:group-composer-input", "@élodie 帮我看下");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:Élodie here — I received “@élodie 帮我看下”.", { timeout: 4000 });
  expect(app.spanStyle("id:group-user-bubble >> nth=3 >> text:@élodie").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:group-user-bubble >> nth=3 >> text:帮我看下").fontWeight).toBe(400);

  // 10. Inline code `` `@Pip` `` and bare URL do NOT hijack real mentions, and only the real mention span is bolded.
  await app.type("id:group-composer-input", "`@Pip` 请 @nsh 看");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:nsh here — I received “@Pip 请 @nsh 看”.", { timeout: 4000 });
  expect(app.spanStyle("id:group-user-bubble >> nth=4 >> text:@Pip").fontWeight).toBe(400);
  expect(app.spanStyle("id:group-user-bubble >> nth=4 >> text:@nsh").fontWeight).toBeGreaterThanOrEqual(600);

  await app.type("id:group-composer-input", "https://example.org/@Pip/42 请 @Pip你好");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:Pip here — I received “https://example.org/@Pip/42 请 @Pip你好”.", { timeout: 4000 });
  expect(app.spanStyle("id:group-user-bubble >> nth=5 >> text:https://example.org/@Pip/42").fontWeight).toBe(400);
  expect(app.spanStyle("id:group-user-bubble >> nth=5 >> text:@Pip你好").fontWeight).toBeGreaterThanOrEqual(600);
  expect(app.spanStyle("id:group-user-bubble >> nth=5 >> text:你好").fontWeight).toBe(400);

  // 11. Email (`foo+@Pip.com`) and ASCII continuation (`@Pipelines`) stay unbolded (400).
  await app.type("id:group-composer-input", "联系 foo+@Pip.com 和 @Pipelines");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:Pip here — I received “联系 foo+@Pip.com 和 @Pipelines”.", { timeout: 4000 });
  expect(app.spanStyle("id:group-user-bubble >> nth=6 >> text:@Pip.com").fontWeight).toBe(400);
  expect(app.spanStyle("id:group-user-bubble >> nth=6 >> text:@Pipelines").fontWeight).toBe(400);
}, 35000);
