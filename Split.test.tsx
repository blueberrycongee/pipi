import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

// Drag-to-split view: dragging a session or document from the sidebar (or a
// tab pill down from the top strip) into the main workspace reveals left/right
// dashed drop zones ("Add left split" / "Add right split"). Dropping opens a
// live concurrent split pane beside the primary view; Escape cancels cleanly.
//
//   nsh test Split.test.tsx

const launch = (scenario = "welcome", extra: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1220,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": scenario, "harness.distinct": "1", "pipi.prefs.v1": "{}", ...extra },
  });

const REFACTOR = "Refactor the transcript reducer";
const NOTES = "Release notes for 0.1";
const LOOK = "Look around and tell me what this project is";
const row = (title: string) => `id:sidebar-recents >> text:${title}`;

const SPLIT_LONG_REPLY = Array.from(
  { length: 12 },
  (_, i) => `### Part ${i + 1} of the plan\n\nSection ${i + 1} explains a step of the work in a few lines, so the reply grows past the viewport while it streams.`,
).join("\n\n");

const SPLIT_PIP_HISTORY = Array.from({ length: 14 }, (_, i) => [
  { role: "user", content: `Past split message ${i + 1}: checking how the thread rests at the bottom.`, timestamp: i * 10 + 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: `Split reply ${i + 1}: everything is lined up cleanly and ready for the next step.` }],
    provider: "test",
    model: "test",
    timestamp: i * 10 + 2,
    stopReason: "stop",
  },
]).flat();



const PERSONA_RESEARCHER = {
  id: "s_researcher",
  title: "Researcher",
  titleLocked: true,
  persona: true,
  personaId: "researcher",
  cwd: "/Users/pip/.pipi/personas/researcher",
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  loaded: true,
  depth: 0,
  createdAt: Date.now() - 70_000,
  lastActive: Date.now() - 5_000,
};

const personaStorage = () => ({ "harness.daemonSessions": JSON.stringify([PERSONA_RESEARCHER]) });



test("splitting the only active surface keeps that surface in the split while primary starts fresh", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.rightClick(row(REFACTOR));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${REFACTOR}`);
  expect(app.count("id:split-pane >> text:What are we building?")).toBe(0);
});

test("dragging a sidebar session into the right drop zone opens a live split chat", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);

  // Drag another session horizontally from the sidebar into the right drop zone.
  await app.dragAndHold(row(NOTES), { x: 860, y: 120 });
  await app.waitFor("id:split-drop-left");
  await app.waitFor("id:split-drop-right");
  await app.waitFor("text:Add left split");
  await app.waitFor("text:Add right split");

  await app.drop();
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);

  // Per-pane floating TopChrome: both panes align at the exact same top edge,
  // and the split pane owns its own title pill and right-side control capsule.
  const primaryTop = app.layout("label:Conversation")!.y;
  const splitTop = app.layout("id:split-pane")!.y;
  const splitListTop = app.layout("label:Split conversation")!.y;
  expect(Math.abs(splitTop - primaryTop)).toBeLessThanOrEqual(1);
  expect(Math.abs(splitListTop - splitTop)).toBeLessThanOrEqual(1);
  expect(app.count("id:split-pane >> id:split-pane-title")).toBe(1);
  expect(app.count("id:split-pane >> id:split-swap")).toBe(1);
  expect(app.count("id:split-pane >> id:split-promote")).toBe(1);
  expect(app.count("id:split-pane >> id:split-close")).toBe(1);

  // Primary conversation stays intact alongside the split pane.
  expect(app.count(`label:Conversation >> text:${REFACTOR}`)).toBeGreaterThan(0);

  // Both panes share the exact same unified three-island Composer UI (attach button, capsule, engine trigger) with aligned bottom edges and independent drafts.
  expect(app.count("id:split-pane >> label:Attach file")).toBe(1);
  expect(app.count("id:split-pane >> id:split-composer-engine")).toBe(1);
  expect(app.count("id:split-pane >> label:Send options")).toBe(0);
  const primaryBar = app.layout("id:composer-message-bar >> nth=0")!;
  const splitBar = app.layout("id:composer-message-bar >> nth=1")!;
  expect(Math.abs(primaryBar.height - splitBar.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs((primaryBar.y + primaryBar.height) - (splitBar.y + splitBar.height))).toBeLessThanOrEqual(0.5);
  await app.type("label:Message", "Draft in primary only");

  // Send a message directly inside the split pane's own composer without touching primary's draft.
  await app.type("id:split-composer-input", "Hello from split pane");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> text:Hello from split pane");
  await app.waitFor("id:split-pane >> text:Here is the plan.");
  expect(app.count("text:Draft in primary only")).toBe(1);

  // Swap left/right, then close split cleanly.
  await app.press("id:split-swap");
  await app.waitFor("label:Left split pane");
  await app.press("id:split-close");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
});

test("dragging a sidebar session to the left drop zone opens a left split, and Escape cancels mid-drag", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");

  // Mid-drag Escape cancels without opening a split.
  await app.dragAndHold(row(NOTES), { x: 260, y: 120 });
  await app.waitFor("id:split-drop-left");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:split-drop-overlay") === 0);
  await app.drop();
  expect(app.count("id:split-pane")).toBe(0);

  // Dropping in the left zone opens a left split pane.
  await app.dragAndHold(row(NOTES), { x: 260, y: 120 });
  await app.waitFor("id:split-drop-left");
  await app.drop();
  await app.waitFor("label:Left split pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);
});

test("dragging the session pill downward into the workspace opens split view", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("label:Release notes for 0.1");

  // Pull the active session pill (Notes) downward into the right half of the workspace.
  await app.dragAndHold("id:session-pill", { x: 260, y: 260 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);
});

test("dragging the resize sash tracks the pointer, double-click reset, and width floor", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");

  const width = () => app.layout("id:split-pane")?.width ?? 0;
  const expectDelta = (actual: number, expected: number) => {
    expect(actual).toBeGreaterThan(expected - 8);
    expect(actual).toBeLessThan(expected + 8);
  };

  const initial = width();
  await app.dragAndHold("id:split-resize-sash-hit", { x: -100 });
  expectDelta(width() - initial, 100);
  await app.drop();
  const widenedRightSplit = width();
  expectDelta(widenedRightSplit - initial, 100);
  await app.drag("id:split-resize-sash-hit", { x: 70 });
  expectDelta(widenedRightSplit - width(), 70);

  await app.press("id:split-swap");
  await app.waitFor("label:Left split pane");
  const beforeLeftSplit = width();
  await app.drag("id:split-resize-sash-hit", { x: 80 });
  const widenedLeftSplit = width();
  expectDelta(widenedLeftSplit - beforeLeftSplit, 80);
  await app.drag("id:split-resize-sash-hit", { x: -50 });
  expectDelta(widenedLeftSplit - width(), 50);

  await app.wait(700);
  await app.drag("id:split-resize-sash-hit", { x: 0 });
  await app.drag("id:split-resize-sash-hit", { x: 0 });
  expectDelta(width() - initial, 0);

  await app.drag("id:split-resize-sash-hit", { x: -300 });
  const narrowest = width();
  expectDelta(narrowest - 280, 0);
  await app.drag("id:split-resize-sash-hit", { x: 100 });
  expectDelta(width() - narrowest, 100);
});

test("the top strip's promote control moves a live fresh split session into the primary pane", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  await app.keyboard.press("mod+\\");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-composer-input");
  const probe = "fresh split promotion probe";
  await app.type("id:split-composer-input", probe);
  await app.press("id:split-send");
  await app.waitFor(`id:split-pane >> text:${probe}`);
  await app.waitFor("id:split-pane >> text:Here is the plan.");

  // A brand-new split has no file or daemon id in its original target: the
  // split chrome's promote action must use the controller's live session metadata.
  await app.press("id:split-pane >> id:split-promote");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.waitFor(`label:Conversation >> text:${probe}`);
  await app.waitFor("label:Conversation >> text:Here is the plan.");
}, 30000);

test("split chat uses the primary conversation's release, reattach, and jump-to-latest behavior", async () => {
  const app = await launch("stream", { "harness.reply": SPLIT_LONG_REPLY });
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.rightClick(row(LOOK));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${LOOK}`);

  const pill = "id:split-pane >> label:Scroll to bottom";
  await app.type("id:split-composer-input", "make a long plan");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> text:Part 4 of the plan", { timeout: 20000 });
  expect(app.shows(pill)).toBe(false);

  // Any deliberate upward scroll releases the split transcript, and growth never pulls it back.
  await app.scroll("label:Split conversation", -400);
  await app.waitFor(pill, { timeout: 3000 });
  for (let i = 0; i < 5; i++) {
    await app.wait(240);
    expect(app.shows(pill)).toBe(true);
  }

  // The explicit way back animates to the tail and reattaches following — and the jump sticks.
  await app.press(pill);
  await app.waitUntil(() => !app.shows(pill), { timeout: 4000 });
  for (let i = 0; i < 4; i++) {
    await app.wait(240);
    expect(app.shows(pill)).toBe(false);
  }

  // Dragging the sash changes the viewport, not the reader's contract: a following split stays at its end.
  await app.drag("id:split-resize-sash-hit", { x: -120 });
  await app.wait(240);
  expect(app.shows(pill)).toBe(false);
}, 90000);

test("a long split reply pauses at the reading horizon instead of yanking to the end on settle", async () => {
  const app = await launch("stream", { "harness.reply": SPLIT_LONG_REPLY });
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.rightClick(row(LOOK));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${LOOK}`);

  await app.type("id:split-composer-input", "make a long plan");
  await app.press("id:split-send");
  await app.waitUntil(() => app.count("id:split-stop") === 0, { timeout: 60000 });
  const pill = "id:split-pane >> label:Scroll to bottom";
  await app.waitFor(pill, { timeout: 5000 });
  await app.press(pill);
  await app.waitFor(pill, { state: "gone", timeout: 5000 });
}, 90000);

test("the split jump pill rides the composer as the composer grows", async () => {
  const app = await launch("stream", { "harness.reply": SPLIT_LONG_REPLY });
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.rightClick(row(LOOK));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${LOOK}`);

  await app.type("id:split-composer-input", "make a long plan");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> text:Part 4 of the plan", { timeout: 20000 });
  const pill = "id:split-pane >> label:Scroll to bottom";
  await app.scroll("label:Split conversation", -400);
  await app.waitFor(pill, { timeout: 3000 });
  const before = app.layout(pill)!.y;
  await app.type("id:split-composer-input", "\n".repeat(7));
  await app.waitUntil(() => (app.layout(pill)?.y ?? before) < before - 20, { timeout: 3000 });
  expect(app.layout(pill)!.y).toBeLessThan(before - 20);
}, 90000);


test("a document assistant visible in the split pane stays read while it replies", async () => {
  const dir = tempDir("pipi-split-doc-assistant");
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.files": JSON.stringify({
      [`${dir}/docs/brief.md`]: "# Split Brief\n\nSide-by-side writing.\n",
    }),
  });
  await app.waitFor("id:sidebar-docs >> text:Split Brief");
  await app.rightClick("id:sidebar-docs >> text:Split Brief");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> id:doc-orb");

  await app.press("id:split-pane >> id:doc-orb-trigger");
  await app.waitFor("id:split-pane >> id:doc-orb-input");
  await app.type("id:split-pane >> id:doc-orb-input", "Give me a plan");
  await app.submit("id:split-pane >> id:doc-orb-input");
  await app.waitFor("id:split-pane >> id:doc-orb-copy", { timeout: 10_000 });

  // The reply was produced while its document was genuinely on screen in the
  // split pane: collapsing the drawer and input must not reveal an unread pearl.
  await app.press("id:split-pane >> id:doc-orb-collapse");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:split-pane >> id:doc-orb-input") === 0, { timeout: 3000 });
  expect(app.count("id:split-pane >> id:doc-orb-unread")).toBe(0);
});

test("context menu and ⌘\\ split documents and chats", async () => {
  const dir = tempDir("pipi-split-docs");
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.files": JSON.stringify({
      [`${dir}/docs/brief.md`]: "# Split Brief\n\nSide-by-side writing.\n",
    }),
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:sidebar-docs >> text:Split Brief");

  // Right-click a document in the sidebar → Split Right.
  await app.rightClick("id:sidebar-docs >> text:Split Brief");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Split Brief");

  // There is no top-strip split button (it would crowd Windows' caption
  // controls); the pane's own close button closes the document split, while
  // ⌘\ opens and closes a fresh split chat.
  expect(app.count("id:tabbar-split-toggle")).toBe(0);
  await app.press("id:split-close");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.keyboard.press("mod+\\");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-composer-input");
  await app.keyboard.press("mod+\\");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
});


test("side-by-side personal agents share one header line and repeat no title in the strip", async () => {
  const app = await launch("stream", personaStorage());
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  await app.type("label:Message", "hello researcher");
  await app.submit("label:Message");
  await app.waitFor("label:Conversation >> text:Here is the plan.");

  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> text:Hey, I'm Pip.");
  await app.type("id:split-composer-input", "hello split pip");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> text:Here is the plan.");

  await app.waitUntil(() => app.count("id:persona-header") === 2, { timeout: 5000 });
  const primaryHeader = app.layout("id:persona-header >> nth=0")!;
  const splitHeader = app.layout("id:split-pane >> id:persona-header")!;
  expect(Math.abs(primaryHeader.y - splitHeader.y)).toBeLessThanOrEqual(1);

  // A persona already has its centered capsule in its own TopChrome, so the
  // split pane renders no coding SessionPill title alongside its control capsule.
  expect(app.count("id:split-pane-title")).toBe(0);
  expect(app.count("id:split-pane >> id:split-swap")).toBe(1);
  expect(app.count("id:split-pane >> id:split-promote")).toBe(1);
  expect(app.count("id:split-pane >> id:split-close")).toBe(1);
}, 60000);

test("a personal-agent tab dragged into split keeps iMessage rendering through side and focus changes", async () => {
  const app = await launch("stream", personaStorage());
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "hello Pip");
  await app.submit("label:Message");
  await app.waitFor("label:Conversation >> text:hello Pip");
  await app.waitFor("label:Conversation >> text:Here is the plan.");

  // Open a fresh coding tab, then drag Pip from the sidebar into right split.
  await app.keyboard.press("mod+t");
  await app.waitFor("id:session-pill");
  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");

  // The split's own transcript, identity and presence are the persona's, while the
  // replacement primary pane remains an ordinary coding surface — and both share the unified three-island bar aligned flush at the bottom.
  expect(app.count("id:split-pane >> id:pip-sms-bubble")).toBeGreaterThan(0);
  expect(app.count("id:split-pane >> id:persona-header >> text:Pip")).toBe(1);
  expect(app.count("id:split-pane >> id:composer-message-bar")).toBe(1);
  expect(app.count("id:split-pane >> text:Here is the plan.")).toBeGreaterThan(0);
  expect(app.count("id:composer-message-bar")).toBe(2);
  expect(app.count("id:persona-header")).toBe(1);

  // Moving the pane to the left does not change its rendering mode.
  await app.press("id:split-swap");
  await app.waitFor("label:Left split pane");
  expect(app.count("id:split-pane >> id:pip-sms-bubble")).toBeGreaterThan(0);
  expect(app.count("id:split-pane >> id:persona-header >> text:Pip")).toBe(1);
  expect(app.count("id:split-pane >> id:composer-message-bar")).toBe(1);

  // Focus moving between panes is irrelevant to the pane-local persona predicate.
  await app.type("id:composer-input", "ordinary primary draft");
  await app.type("id:split-composer-input", "persona split draft");
  expect(app.count("id:split-pane >> id:pip-sms-bubble")).toBeGreaterThan(0);
  expect(app.count("id:split-pane >> id:composer-message-bar")).toBe(1);

  // Opening another personal agent in the primary pane makes both panes personal,
  // but each keeps its own identity rather than sharing the active pane's persona.
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  expect(app.count("id:split-pane >> id:persona-header >> text:Pip")).toBe(1);
  expect(app.count("id:split-pane >> id:pip-sms-bubble")).toBeGreaterThan(0);
  expect(app.count("id:split-pane >> text:Researcher")).toBe(0);
});

test("dragging an unstarted personal agent from the sidebar starts it in split as a message conversation", async () => {
  const app = await launch("stream");
  await app.waitFor("text:What are we building?");
  expect(app.count("id:sidebar-pip")).toBe(1);

  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> id:composer-message-bar");
  await app.waitFor("id:split-pane >> text:Hey, I'm Pip.");

  await app.type("id:split-composer-input", "hello from the sidebar drag");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> text:hello from the sidebar drag");
  await app.waitFor("id:split-pane >> text:Here is the plan.");
  await app.waitUntil(() => app.count("id:split-stop") === 0);
  expect(app.count("id:split-pane >> id:pip-sms-bubble")).toBeGreaterThan(0);
  expect(app.count("id:split-pane >> id:persona-header >> text:Pip")).toBe(1);

  // The ordinary primary surface did not inherit persona presentation, while both share the unified three-island composer.
  expect(app.count("id:composer-message-bar")).toBe(2);
  expect(app.count("id:persona-header")).toBe(1);

  // Once that same personal agent is open as a primary tab, dragging its sidebar
  // row out again moves the existing conversation cleanly back into the split.
  await app.press("id:split-close");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.press("id:sidebar-pip");
  await app.waitFor("label:Conversation >> text:Here is the plan.");
  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> id:composer-message-bar");
  expect(app.count("id:split-pane >> id:pip-sms-bubble")).toBeGreaterThan(0);
  expect(app.count("id:split-pane >> id:persona-header >> text:Pip")).toBe(1);
});

test("a wedged split persona prompt stays one bubble through primary switches and reattach", async () => {
  const app = await launch("stream");
  await app.waitFor("text:What are we building?");

  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> text:Hey, I'm Pip.");
  await app.type("id:split-composer-input", "external-never-settle");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> text:external-never-settle");
  // Let the wedged agent emit `message_start(user)` without `message_end(user)`:
  // `get_messages` already contains the prompt, while liveReplay still owes its echo.
  await app.wait(500);
  expect(app.count("id:split-pane >> id:message-bubble")).toBe(1);

  // Work in the primary pane while the right pane is thinking. Neither unrelated
  // switches nor looking at the persona itself may fan the replay back into it.
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  expect(app.count("id:split-pane >> id:message-bubble")).toBe(1);
  await app.press(row(NOTES));
  await app.waitFor(`label:Conversation >> text:${NOTES}`);
  expect(app.count("id:split-pane >> id:message-bubble")).toBe(1);

  // Close and reopen the pane: the fresh attach's history already has the user
  // message, and its live replay must confirm rather than twin it.
  await app.press("id:split-close");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> text:external-never-settle");
  await app.wait(300);
  expect(app.count("id:split-pane >> id:message-bubble")).toBe(1);
}, 60000);

test("a split personal agent uses its own engine panel without touching the primary pane", async () => {
  const app = await launch("stream");
  await app.waitFor("text:What are we building?");

  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Hey, I'm Pip.");
  await app.waitFor("id:split-composer-engine");
  expect(app.count("id:split-persona-welcome-engine")).toBe(0);
  expect(app.accessibility("id:composer-engine")?.label).toContain("Pi");

  // Same-engine picks in the split apply immediately and stay pane-local.
  await app.press("id:split-composer-engine");
  await app.waitFor("id:split-composer-run-engine-panel");
  await app.press("id:split-composer-run-model-gpt-5.1");
  await app.waitUntil(() => app.accessibility("id:split-composer-engine")?.label === "Pi · GPT-5.1 · Medium");
  await app.waitFor("id:split-composer-run-thinking-high");
  await app.press("id:split-composer-run-thinking-high");
  await app.waitUntil(() => app.accessibility("id:split-composer-engine")?.label === "Pi · GPT-5.1 · High");
  expect(app.accessibility("id:composer-engine")?.label).toContain("Pi");

  // A cross-engine preview can still be cancelled with zero side effects.
  await app.press("id:split-composer-run-engine-claude");
  await app.waitFor("id:split-composer-run-apply");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:split-composer-run-engine-panel") === 0, { timeout: 1500 }).catch(() => undefined);
  expect(app.accessibility("id:split-composer-engine")?.label).toBe("Pi · GPT-5.1 · High");

  // Applying the preview is the split pane's own atomic engine switch.
  await app.press("id:split-composer-engine");
  await app.waitFor("id:split-composer-run-engine-panel");
  await app.press("id:split-composer-run-engine-claude");
  await app.waitFor("id:split-composer-run-apply");
  await app.press("id:split-composer-run-apply");
  await app.waitUntil(() => app.accessibility("id:split-composer-engine")?.label === "Claude Code · Default", { timeout: 5000 });
  expect(app.accessibility("id:composer-engine")?.label).toContain("Pi");

  // Once the split conversation exists, the same unified header panel opens inside
  // the narrower pane without being clipped, and switching back preserves rows locally.
  await app.type("id:split-composer-input", "hello split persona");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> text:Here is the plan.");
  await app.press("id:split-pane >> id:persona-header-capsule");
  await app.waitFor("id:split-persona-run-engine-panel");
  const panelLayout = app.layout("id:persona-panel")!;
  const splitLayout = app.layout("id:split-pane")!;
  expect(panelLayout.width).toBeLessThanOrEqual(splitLayout.width);
  expect(panelLayout.x).toBeGreaterThanOrEqual(0);
  expect(panelLayout.x + panelLayout.width).toBeLessThanOrEqual(1220);
  expect(panelLayout.y).toBeGreaterThanOrEqual(0);
  expect(panelLayout.y + panelLayout.height).toBeLessThanOrEqual(780);
  // Switching to Classic line-art set inside the narrow split popover keeps the 2x7 grid compact without vertical overflow.
  await app.press("id:coat-style-classic");
  await app.waitFor("id:persona-coat-classic-siamese");
  await app.press("id:persona-coat-classic-siamese");
  const classicPanelLayout = app.layout("id:persona-panel")!;
  expect(classicPanelLayout.y + classicPanelLayout.height).toBeLessThanOrEqual(780);
  await app.press("id:split-persona-run-engine-pi");
  await app.waitFor("id:split-persona-run-apply");
  await app.press("id:split-persona-run-apply");
  await app.waitFor("id:split-pane >> text:Switched agent from Claude Code to Pi");
  expect(app.count("id:split-pane >> text:hello split persona")).toBeGreaterThan(0);
  expect(app.count("label:Conversation >> text:Switched agent from Claude Code to Pi")).toBe(0);
  expect(app.accessibility("id:composer-engine")?.label).toContain("Pi");
}, 120000);

test("a coding session split beside a personal agent stays in the coding transcript style", async () => {
  const app = await launch("stream");
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "hello Pip");
  await app.submit("label:Message");
  await app.waitFor("label:Conversation >> text:Here is the plan.");

  await app.rightClick(row(LOOK));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${LOOK}`);

  expect(app.count("id:split-pane >> id:pip-sms-bubble")).toBe(0);
  expect(app.count("id:split-pane >> id:persona-header")).toBe(0);
  expect(app.count("id:split-pane >> id:composer-message-bar")).toBe(1);
  expect(app.count("id:split-pane >> label:Attach file")).toBe(1);
  expect(app.count("label:Conversation >> id:pip-sms-bubble")).toBeGreaterThan(0);
  // Both panes' unified three-island bars sit flush at the bottom with identical height.
  const primaryBar = app.layout("id:composer-message-bar >> nth=0")!;
  const splitBar = app.layout("id:composer-message-bar >> nth=1")!;
  expect(Math.abs(primaryBar.height - splitBar.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs((primaryBar.y + primaryBar.height) - (splitBar.y + splitBar.height))).toBeLessThanOrEqual(0.5);
});

test("a primary persona send never moves the split persona transcript", async () => {
  const app = await launch("stream", personaStorage());
  await app.waitFor("text:What are we building?");

  // Primary (left) is one personal agent; the split (right) is another.
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Hey, I'm Pip.");

  // Give the right-hand persona a settled, visible transcript before the probe.
  await app.type("id:split-composer-input", "right pane seed");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> text:right pane seed");
  await app.waitFor("id:split-pane >> text:Here is the plan.");
  await app.waitUntil(() => (app.layout("id:split-pane >> id:pip-working-footer")?.height ?? 0) <= 0.5, { timeout: 5000 });
  await app.wait(300);

  type Box = { x: number; y: number; width: number; height: number };
  const box = (value: { x: number; y: number; width: number; height: number } | null | undefined): Box | undefined =>
    value ? { x: value.x, y: value.y, width: value.width, height: value.height } : undefined;
  const userBubbles = "id:split-pane >> id:message-bubble";
  const pipBubbles = "id:split-pane >> id:pip-sms-bubble";
  const capture = () => ({
    pane: box(app.layout("id:split-pane")),
    list: box(app.layout("label:Split conversation")),
    footer: box(app.layout("id:split-pane >> id:pip-working-footer")),
    user: Array.from({ length: app.count(userBubbles) }, (_, index) => box(app.layout(`${userBubbles} >> nth=${index}`))),
    pip: Array.from({ length: app.count(pipBubbles) }, (_, index) => box(app.layout(`${pipBubbles} >> nth=${index}`))),
  });
  const deltaBox = (before: Box | undefined, after: Box | undefined) => {
    if (!before || !after) return before === after ? 0 : Number.POSITIVE_INFINITY;
    return Math.max(
      Math.abs(after.x - before.x),
      Math.abs(after.y - before.y),
      Math.abs(after.width - before.width),
      Math.abs(after.height - before.height),
    );
  };
  const deltaSnapshot = (before: ReturnType<typeof capture>, after: ReturnType<typeof capture>) =>
    Math.max(
      deltaBox(before.pane, after.pane),
      deltaBox(before.list, after.list),
      deltaBox(before.footer, after.footer),
      ...before.user.map((item, index) => deltaBox(item, after.user[index])),
      ...before.pip.map((item, index) => deltaBox(item, after.pip[index])),
      Math.abs(before.user.length - after.user.length) === 0 ? 0 : Number.POSITIVE_INFINITY,
      Math.abs(before.pip.length - after.pip.length) === 0 ? 0 : Number.POSITIVE_INFINITY,
    );

  const before = capture();
  expect(before.user.length).toBeGreaterThan(0);
  expect(before.pip.length).toBeGreaterThan(0);
  expect(before.pane?.width ?? 0).toBeGreaterThan(0);

  // Even the composer's growth while the left draft is typed is the left pane's alone.
  const probe = "left pane probe\nwith a second line\nand a third line";
  await app.type("id:composer-input", probe);
  let maxDelta = deltaSnapshot(before, capture());

  // Sample through the whole Throw + Morph/reserved-footer window, not just after it settles.
  await app.press("id:composer-send");
  for (let elapsed = 0; elapsed < 1500; elapsed += 16) {
    maxDelta = Math.max(maxDelta, deltaSnapshot(before, capture()));
    await app.wait(16);
  }
  await app.wait(300);
  maxDelta = Math.max(maxDelta, deltaSnapshot(before, capture()));

  console.log(`[split isolation] max right-pane geometry delta=${maxDelta.toFixed(3)}pt`);
  expect(maxDelta).toBeLessThanOrEqual(0.01);
}, 60000);

interface SplitThrowTelemetryRow {
  id: string;
  surface: string;
  errorPt: number;
  durationMs: number;
  measures: number;
  retargets: number;
  scaleAtHandoff: number;
  clipCleared: boolean;
}

interface SplitMotionSample {
  t: number;
  id: string;
  v: Record<string, number>;
}

const splitThrowTelemetry = (app: { storage(): Record<string, string> }) =>
  JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as SplitThrowTelemetryRow[];

const expectCleanSplitThrow = (tele: SplitThrowTelemetryRow) => {
  expect(tele.errorPt).toBeLessThanOrEqual(0.3);
  expect(tele.durationMs).toBeLessThan(1600);
  expect(tele.measures).toBeLessThanOrEqual(2);
  expect(tele.retargets).toBeLessThanOrEqual(2);
  expect(tele.scaleAtHandoff).toBe(1);
  expect(tele.clipCleared).toBe(true);
};

test("a split personal agent send throws on its own surface, hands off cleanly, and never replays the bubble entrance", async () => {
  const app = await launch("history", {
    "harness.history": JSON.stringify(SPLIT_PIP_HISTORY),
    "harness.throwTelemetryLive": "1",
    "harness.throwMeasureDelay": "40",
    "harness.trace": "0:12000",
    "harness.traceFilter": "^(u|throw)",
  });
  await app.waitFor("text:Split reply 14: everything is lined up cleanly and ready for the next step.");

  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> text:Split reply 14: everything is lined up cleanly and ready for the next step.");

  const text = "split surface throw probe";
  await app.type("id:split-composer-input", text);
  await app.press("id:split-send");
  await app.waitUntil(() => splitThrowTelemetry(app).some((row) => row.surface.startsWith("split:")), { timeout: 8000 });
  const tele = splitThrowTelemetry(app).find((row) => row.surface.startsWith("split:"))!;
  expectCleanSplitThrow(tele);
  expect(splitThrowTelemetry(app).some((row) => row.surface === "primary")).toBe(false);

  await app.waitUntil(() => app.count("id:split-pane >> id:pip-throw-clone") === 0, { timeout: 3000 });
  await app.waitFor(`id:split-pane >> text:${text}`);
  expect(app.count(`id:split-pane >> text:${text}`)).toBe(1);
  expect(app.count(`label:Conversation >> text:${text}`)).toBe(0);
  expect(app.shows("id:split-pane >> label:Scroll to bottom")).toBe(false);

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 12000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as SplitMotionSample[];
  const entrance = samples.filter((sample) => sample.id === tele.id && sample.v.ex !== undefined);
  expect(entrance.length).toBeGreaterThan(0);
  for (const sample of entrance) {
    expect(sample.v.eo).toBe(1);
    expect(sample.v.ex).toBe(0);
    expect(sample.v.ey).toBe(0);
    expect(sample.v.es).toBe(1);
  }
}, 30000);

test("primary and split personal agent sends keep independent throw surfaces", async () => {
  const app = await launch("history", {
    ...personaStorage(),
    "harness.history": JSON.stringify(SPLIT_PIP_HISTORY),
    "harness.throwTelemetryLive": "1",
    "harness.throwMeasureDelay": "40",
  });
  await app.waitFor("text:Split reply 14: everything is lined up cleanly and ready for the next step.");

  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Split reply 14: everything is lined up cleanly and ready for the next step.");
  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> text:Split reply 14: everything is lined up cleanly and ready for the next step.");

  const primaryText = "primary surface independence probe";
  const splitText = "split surface independence probe";
  await app.type("id:composer-input", primaryText);
  await app.type("id:split-composer-input", splitText);
  await app.press("id:composer-send");
  await app.press("id:split-send");

  await app.waitUntil(
    () => splitThrowTelemetry(app).some((row) => row.surface === "primary") && splitThrowTelemetry(app).some((row) => row.surface.startsWith("split:")),
    { timeout: 10000 },
  );
  const telemetry = splitThrowTelemetry(app);
  const primary = telemetry.find((row) => row.surface === "primary")!;
  const split = telemetry.find((row) => row.surface.startsWith("split:"))!;
  expect(primary.id).not.toBe(split.id);
  expectCleanSplitThrow(primary);
  expectCleanSplitThrow(split);
  await app.waitFor(`label:Conversation >> text:${primaryText}`);
  await app.waitFor(`id:split-pane >> text:${splitText}`);
  expect(app.count(`id:split-pane >> text:${primaryText}`)).toBe(0);
  expect(app.count(`label:Conversation >> text:${splitText}`)).toBe(0);
}, 30000);

test("pressing the left composer takes the keyboard back when the focused pane drifted to the split", async () => {
  const dir = tempDir("pipi-split-focus");
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.files": JSON.stringify({ [`${dir}/docs/brief.md`]: "# Split Brief\n\nSide-by-side writing.\n" }),
    // Well after the steps below: the pane moves to the split while the left field keeps the keyboard.
    "harness.then": "3500:focuspane:split",
  });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.rightClick("id:sidebar-docs >> text:Split Brief");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane >> text:Split Brief");

  // Writing on the left gives Pip's message bar the keyboard and its drawn caret.
  await app.type("label:Message", "left draft");
  await app.waitFor("id:composer-caret");

  // The pane drifts away; the field still holds the keyboard, so no `onFocus` will come.
  await app.waitUntil(() => app.count("id:composer-caret") === 0, { timeout: 5000 });

  // A press on that same field is the pane's again: the caret is back.
  await app.press("id:composer-input");
  await app.waitFor("id:composer-caret");
  expect(app.value("id:composer-input")).toBe("left draft");
});

test("promoting an unstarted split chat preserves agent and draft without errors", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);

  // Open a fresh unstarted split chat without sending any message.
  await app.keyboard.press("mod+\\");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-composer-input");

  // Switch the split pane's agent via the unified engine panel and type draft text without sending.
  await app.press("id:split-pane >> id:split-composer-engine");
  await app.waitFor("id:split-composer-run-engine-panel");
  await app.press("id:split-composer-run-engine-claude");
  await app.waitFor("id:split-composer-run-apply");
  await app.press("id:split-composer-run-apply");
  await app.waitUntil(() => Boolean(app.accessibility("id:split-composer-engine")?.label?.includes("Claude Code")));
  const draftText = "unstarted split draft";
  await app.type("id:split-composer-input", draftText);

  // Promote from the split pane's SessionPill popover ("Open in main pane").
  await app.press("id:split-session-pill");
  await app.waitFor("id:split-session-popover");
  await app.press("id:split-session-popover >> text:Open in main pane");
  await app.waitUntil(() => app.count("id:split-pane") === 0);

  // Zero error banners/toasts, split closed, interactive chat landed in primary with draft & agent preserved.
  expect(app.count("id:toast-scale")).toBe(0);
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => Boolean(app.accessibility("id:composer-engine")?.label?.includes("Claude Code")));
  expect(app.value("id:composer-input")).toBe(draftText);

  await app.press("id:composer-send");
  await app.waitFor(`label:Conversation >> text:${draftText}`);
  await app.waitFor("label:Conversation >> text:Here is the plan.");
  expect(app.count("id:toast-scale")).toBe(0);

  // Promoting a completely empty unstarted split chat via the top-right promote button also succeeds cleanly.
  await app.keyboard.press("mod+shift+[");
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.keyboard.press("mod+w");
  await app.waitFor(`label:Conversation >> text:${draftText}`);

  await app.keyboard.press("mod+\\");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-composer-input");
  await app.press("id:split-pane >> id:split-promote");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  expect(app.count("id:toast-scale")).toBe(0);
  await app.waitFor("text:What are we building?");
}, 30000);

test("closing the active doc tab exits split cleanly when only the split Super Agent remains", async () => {
  const dir = tempDir("pipi-split-close-doc-persona");
  const researcherCwd = `${dir}/personas/researcher`;
  const personaMd = `${dir}/docs/PERSONA.md`;
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.daemonSessions": JSON.stringify([{ ...PERSONA_RESEARCHER, cwd: researcherCwd }]),
    "harness.files": JSON.stringify({ [personaMd]: "# Researcher\n\nPersona instructions.\n" }),
  });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  await app.waitFor("id:sidebar-docs >> text:Researcher");
  await app.rightClick("id:sidebar-docs >> text:Researcher");
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("id:doc-editor");
  await app.waitFor("id:doc-pill");

  // Split View keeps PERSONA.md in the left pane and opens Researcher in the right split pane.
  await app.press("id:top-chrome-split");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Hey, I'm Researcher.");
  expect(app.count("id:doc-editor")).toBe(1);

  // Closing PERSONA.md from the left pane's pill popover exits split cleanly to single-pane Researcher.
  await app.press("id:doc-pill");
  await app.waitFor("id:session-pill-open-docs");
  await app.press("id:session-pill-doc-close-0");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.waitFor("text:Hey, I'm Researcher.");
  expect(app.count("id:doc-editor")).toBe(0);
  expect(app.count("text:Hey, I'm Researcher.")).toBe(1);
}, 30000);

test("closing the active doc tab switches primary to a third distinct tab while keeping split Super Agent open", async () => {
  const dir = tempDir("pipi-split-close-doc-third");
  const researcherCwd = `${dir}/personas/researcher`;
  const personaMd = `${dir}/docs/PERSONA.md`;
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.daemonSessions": JSON.stringify([{ ...PERSONA_RESEARCHER, cwd: researcherCwd }]),
    "harness.files": JSON.stringify({ [personaMd]: "# Researcher\n\nPersona instructions.\n" }),
  });
  await app.waitFor("text:What are we building?");

  // Tabs: [Refactor (0), Researcher (1), PERSONA.md (2, active)].
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.keyboard.press("mod+t");
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  await app.waitFor("id:sidebar-docs >> text:Researcher");
  await app.rightClick("id:sidebar-docs >> text:Researcher");
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("id:doc-editor");

  // Drag Researcher (tab 1, the immediate neighbor of PERSONA.md) into the right split pane.
  await app.dragAndHold("id:sidebar-persona-researcher", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Hey, I'm Researcher.");

  // Closing PERSONA.md skips the already-split Researcher tab and switches primary to Refactor.
  await app.press("id:doc-pill");
  await app.waitFor("id:session-pill-open-docs");
  await app.press("id:session-pill-doc-close-0");
  await app.waitUntil(() => app.count("id:doc-editor") === 0);
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  expect(app.count("id:split-pane")).toBe(1);
  expect(app.count("id:split-pane >> text:Hey, I'm Researcher.")).toBe(1);
  expect(app.count("label:Conversation >> text:Hey, I'm Researcher.")).toBe(0);
}, 30000);

test("Escape and Cmd+. stop the focused split pane instead of the unfocused primary pane", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);

  // Open a live split chat beside the primary session.
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);

  // Start a wedged run in primary first.
  await app.press("id:composer-input");
  await app.type("id:composer-input", "never settle");
  await app.submit("id:composer-input");
  await app.waitFor("id:composer-stop");

  // Focus split and start a wedged run there too.
  await app.press("id:split-composer-input");
  await app.type("id:split-composer-input", "never settle");
  await app.submit("id:split-composer-input");
  await app.waitFor("id:split-stop");
  await app.wait(160);

  // Escape stops the focused split pane while primary keeps running.
  await app.keyboard.press("escape");
  await app.waitFor("id:split-pane >> label:Force stop");
  expect(app.count("id:composer-stop")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitFor("id:split-send", { timeout: 5000 });
  expect(app.count("id:composer-stop")).toBe(1);

  // Start split again and verify Cmd+. also targets the focused split pane, leaving primary untouched.
  await app.press("id:split-composer-input");
  await app.type("id:split-composer-input", "never settle");
  await app.submit("id:split-composer-input");
  await app.waitFor("id:split-stop");
  await app.wait(160);

  await app.keyboard.press("mod+.");
  await app.waitFor("id:split-pane >> label:Force stop");
  expect(app.count("id:composer-stop")).toBe(1);
  await app.keyboard.press("mod+.");
  await app.waitFor("id:split-send", { timeout: 5000 });
  expect(app.count("id:composer-stop")).toBe(1);

  // Focusing primary lets Escape stop primary cleanly.
  await app.press("id:composer-input");
  await app.keyboard.press("escape");
  await app.waitFor("label:Force stop");
  await app.keyboard.press("escape");
  await app.waitFor("label:Send", { timeout: 5000 });
}, 40000);

test("Cmd+Enter inside Settings or PERSONA.md does not send a focused split composer draft", async () => {
  const dir = tempDir("pipi-split-stage-cmd-enter");
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip_stage",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: `${dir}/persona`,
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: Date.now() - 80_000,
        lastActive: Date.now() - 10_000,
      },
    ]),
  });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  // Open a coding split pane and type a draft while split is focused.
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.press("id:split-composer-input");
  await app.type("id:split-composer-input", "hold this split draft");
  expect(app.value("id:split-composer-input")).toBe("hold this split draft");

  // Open Settings and press Cmd+Enter: split draft must remain unsent.
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.keyboard.press("mod+enter");
  await app.wait(150);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0);
  expect(app.value("id:split-composer-input")).toBe("hold this split draft");
  expect(app.count("label:Split conversation >> text:hold this split draft")).toBe(0);

  // Open PERSONA.md (agent-space) and press Cmd+Enter: split draft must still remain unsent.
  await app.press("id:composer-input");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:agent-settings-persona-rules");
  await app.press("id:agent-settings-persona-rules");
  await app.waitFor("id:agent-space");
  await app.keyboard.press("mod+enter");
  await app.wait(150);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  expect(app.value("id:split-composer-input")).toBe("hold this split draft");
  expect(app.count("label:Split conversation >> text:hold this split draft")).toBe(0);
}, 30000);

test("split Super Agent right inspector opens and closes while primary displays a Markdown document", async () => {
  const dir = tempDir("pipi-split-doc-inspector");
  const researcherCwd = `${dir}/personas/researcher`;
  const personaMd = `${dir}/docs/PERSONA.md`;
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.daemonSessions": JSON.stringify([{ ...PERSONA_RESEARCHER, cwd: researcherCwd }]),
    "harness.files": JSON.stringify({ [personaMd]: "# Researcher\n\nPersona instructions.\n" }),
  });
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  await app.type("id:composer-input", "Hello researcher");
  await app.submit("id:composer-input");
  await app.waitFor("id:persona-header", { timeout: 10_000 });

  await app.waitFor("id:sidebar-docs >> text:Researcher");
  await app.rightClick("id:sidebar-docs >> text:Researcher");
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("id:doc-editor");

  await app.press("id:top-chrome-split");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> id:persona-header-capsule");
  expect(app.count("id:doc-editor")).toBe(1);

  // Clicking the split Super Agent capsule → Open Details opens its RightInspector overlay even though primary is a doc.
  await app.press("id:split-pane >> id:persona-header-capsule");
  await app.waitFor("id:persona-open-space");
  await app.press("id:persona-open-space");
  await app.waitFor("id:persona-inspector-overlay");
  const splitOverlayBackdrop = app.layout("id:persona-inspector-backdrop")!;
  expect(Math.round(splitOverlayBackdrop.x)).toBe(0);
  await app.press("id:persona-inspector-close");
  await app.waitUntil(() => app.count("id:persona-inspector-overlay") === 0);

  // Focusing the split Super Agent and pressing Cmd+Shift+I also toggles its inspector.
  await app.press("id:split-composer-input");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-inspector-overlay");
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.count("id:persona-inspector-overlay") === 0);
}, 30000);

const SPLIT_TOOLCALL_HISTORY = [
  { role: "user", content: "Investigate window glass brightness change across video frames", timestamp: 1000 },
  {
    role: "assistant",
    content: [
      { type: "toolCall", id: "tc_skill", name: "skill", arguments: { name: "reverse-engineer-anything" } },
      { type: "text", text: "I'll align the video frames to the window and compare the glass against nearby pixels." },
      { type: "toolCall", id: "tc_bash_1", name: "bash", arguments: { command: "cat /Users/pip/.agents/skills/reverse-engineer-anything/SKILL.md" } },
      { type: "toolCall", id: "tc_bash_2", name: "bash", arguments: { command: "ls -l /tmp/nsh-video-frames" } },
      { type: "toolCall", id: "tc_bash_3", name: "bash", arguments: { command: "rg -n 'glass|island' views/Shell.tsx" } },
      { type: "toolCall", id: "tc_bash_4", name: "bash", arguments: { command: "python3 -c 'import cv2; print(cv2.__version__)'" } },
      { type: "toolCall", id: "tc_bash_5", name: "bash", arguments: { command: "sed -n '1,90p' AGENTS.md" } },
      { type: "toolCall", id: "tc_bash_6", name: "bash", arguments: { command: "rg -n 'TopChrome' views/TopChrome.tsx" } },
    ],
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    stopReason: "toolUse",
    timestamp: 2000,
  },
  { role: "toolResult", toolCallId: "tc_skill", toolName: "skill", content: [{ type: "text", text: "loaded skill" }], isError: false, timestamp: 2100 },
  { role: "toolResult", toolCallId: "tc_bash_1", toolName: "bash", content: [{ type: "text", text: "skill docs" }], isError: false, timestamp: 2200 },
  { role: "toolResult", toolCallId: "tc_bash_2", toolName: "bash", content: [{ type: "text", text: "frame_001.png" }], isError: false, timestamp: 2300 },
  { role: "toolResult", toolCallId: "tc_bash_3", toolName: "bash", content: [{ type: "text", text: "views/Shell.tsx:42" }], isError: false, timestamp: 2400 },
  { role: "toolResult", toolCallId: "tc_bash_4", toolName: "bash", content: [{ type: "text", text: "4.10.0" }], isError: false, timestamp: 2500 },
  { role: "toolResult", toolCallId: "tc_bash_5", toolName: "bash", content: [{ type: "text", text: "# pipi" }], isError: false, timestamp: 2600 },
  { role: "toolResult", toolCallId: "tc_bash_6", toolName: "bash", content: [{ type: "text", text: "views/TopChrome.tsx:18" }], isError: false, timestamp: 2700 },
  {
    role: "assistant",
    content: [
      { type: "text", text: "The first brightness shift happens at 0.33s while the window is still stationary." },
      { type: "toolCall", id: "tc_bash_7", name: "bash", arguments: { command: "nl -ba views/App.tsx | head -n 40" } },
      { type: "thinking", thinking: "Investigating UI changes across Shell and TopChrome glass layers." },
      { type: "toolCall", id: "tc_bash_8", name: "bash", arguments: { command: "nl -ba views/TopChrome.tsx | sed -n '1,60p'" } },
      { type: "toolCall", id: "tc_mcp", name: "mcp_list_tools", arguments: { server: "pipi" } },
      { type: "toolCall", id: "tc_bash_9", name: "bash", arguments: { command: "nl -ba views/SessionPill.tsx | sed -n '1,40p'" } },
    ],
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    stopReason: "toolUse",
    timestamp: 3000,
  },
  { role: "toolResult", toolCallId: "tc_bash_7", toolName: "bash", content: [{ type: "text", text: "App.tsx lines" }], isError: false, timestamp: 3100 },
  { role: "toolResult", toolCallId: "tc_bash_8", toolName: "bash", content: [{ type: "text", text: "TopChrome lines" }], isError: false, timestamp: 3200 },
  { role: "toolResult", toolCallId: "tc_mcp", toolName: "mcp_list_tools", content: [{ type: "text", text: "sessions_list" }], isError: false, timestamp: 3300 },
  { role: "toolResult", toolCallId: "tc_bash_9", toolName: "bash", content: [{ type: "text", text: "SessionPill lines" }], isError: false, timestamp: 3400 },
  {
    role: "assistant",
    content: [{ type: "text", text: "Root cause confirmed: the glass tint shifts before the frame drag starts." }],
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    stopReason: "stop",
    timestamp: 4500,
  },
];

test("a historical coding session opened in right or left split folds multi-step tool calls and expands on press", async () => {
  const app = await open("./Harness.tsx", {
    width: 1220,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(SPLIT_TOOLCALL_HISTORY),
      "pipi.prefs.v1": "{}",
    },
  });
  const answer = "Root cause confirmed: the glass tint shifts before the frame drag starts.";
  const commentary1 = "I'll align the video frames to the window and compare the glass against nearby pixels.";
  const commentary2 = "The first brightness shift happens at 0.33s while the window is still stationary.";
  await app.waitFor(`label:Conversation >> text:${answer}`);

  // Switch primary to another session, then open the multi-toolcall history in the right split.
  await app.press(row(NOTES));
  await app.waitFor("label:Conversation >> text:Here is the plan.");
  await app.rightClick(row(LOOK));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`label:Split conversation >> text:${answer}`);

  // Completed turn is folded behind its TurnHeaderRow — no raw tool calls or commentary sprawl flat across the pane.
  expect(app.count("id:split-pane >> id:turn-process-header")).toBe(1);
  expect(app.count(`label:Split conversation >> text:${commentary1}`)).toBe(0);
  expect(app.count(`label:Split conversation >> text:${commentary2}`)).toBe(0);
  expect(app.count("label:Split conversation >> text:SKILL.md")).toBe(0);
  expect(app.count("label:Split conversation >> text:AGENTS.md")).toBe(0);
  expect(app.count("label:Split conversation >> text:SessionPill.tsx")).toBe(0);

  // Expanding the turn header reveals commentary paragraphs plus compact grouped activity summaries (still collapsed).
  const splitTurnHeader = "label:Split conversation >> text:Finished in 3 seconds";
  await app.press(splitTurnHeader);
  await app.waitFor(`label:Split conversation >> text:${commentary1}`);
  await app.waitFor(`label:Split conversation >> text:${commentary2}`);
  expect(app.count("label:Split conversation >> text:Ran 6 commands")).toBe(1);
  expect(app.count("label:Split conversation >> text:SKILL.md")).toBe(0);
  expect(app.count("label:Split conversation >> text:AGENTS.md")).toBe(0);
  expect(app.count("label:Split conversation >> text:SessionPill.tsx")).toBe(0);

  // Clicking the grouped activity summary unfolds its individual tool calls inside activity-details, then collapses again.
  await app.press("label:Split conversation >> text:Ran 6 commands");
  await app.waitFor("id:split-pane >> id:activity-details");
  await app.waitFor("label:Split conversation >> text:sed -n '1,90p' AGENTS.md");
  await app.press("label:Split conversation >> text:Ran 6 commands");
  await app.waitUntil(() => app.count("label:Split conversation >> text:sed -n '1,90p' AGENTS.md") === 0);

  // Swapping right -> left keeps fold state intact and symmetric.
  await app.press("id:split-swap");
  await app.waitFor("label:Left split pane");
  expect(app.count(`label:Split conversation >> text:${commentary1}`)).toBe(1);
  expect(app.count("label:Split conversation >> text:Ran 6 commands")).toBe(1);

  // Collapsing the turn header hides commentary and activity rows again.
  await app.press(splitTurnHeader);
  await app.waitUntil(() => app.count(`label:Split conversation >> text:${commentary1}`) === 0);
  expect(app.count("label:Split conversation >> text:Ran 6 commands")).toBe(0);

  // Closing and opening directly in Left Split starts folded cleanly as well.
  await app.press("id:split-close");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.dragAndHold(row(LOOK), { x: 260, y: 120 });
  await app.waitFor("id:split-drop-left");
  await app.drop();
  await app.waitFor("label:Left split pane");
  await app.waitFor(`label:Split conversation >> text:${answer}`);
  expect(app.count("id:split-pane >> id:turn-process-header")).toBe(1);
  expect(app.count(`label:Split conversation >> text:${commentary1}`)).toBe(0);
  expect(app.count("label:Split conversation >> text:SKILL.md")).toBe(0);
}, 40000);

test("a running coding session in split folds tool-call groups without polluting primary folds", async () => {
  const app = await open("./Harness.tsx", {
    width: 1220,
    height: 1400,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "stream", "harness.distinct": "1", "pipi.prefs.v1": "{}" },
  });
  const looked = "Let me take a look around.";
  const firstStep = "I'll start by looking at how the project is laid out.";
  const secondStep = "The list follows by hand. Let me check the tests before changing it.";
  const stepsAnswer = "Everything else is as it was, and the tests pass.";

  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Conversation >> text:Here is the plan.");
  expect(app.count(`label:Conversation >> text:${looked}`)).toBe(0);

  // Open another historical coding session in right split: both panes start folded independently.
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("label:Split conversation >> text:Here is the plan.");
  expect(app.count(`label:Split conversation >> text:${looked}`)).toBe(0);

  // Toggling a turn in split must not open primary's turn; toggling primary must survive split close/reopen.
  await app.press("label:Split conversation >> text:Finished in under 1 second");
  await app.waitFor(`label:Split conversation >> text:${looked}`);
  expect(app.count(`label:Conversation >> text:${looked}`)).toBe(0);
  await app.press("label:Conversation >> text:Finished in under 1 second");
  await app.waitFor(`label:Conversation >> text:${looked}`);

  // Start a multi-step streaming run inside the split pane.
  await app.type("id:split-composer-input", "make a plan in steps");
  await app.press("id:split-send");
  await app.waitFor(`label:Split conversation >> text:${secondStep}`, { timeout: 20000 });
  expect(app.count("id:split-stop")).toBe(1);
  expect(app.count("id:split-pane >> text:Working")).toBeGreaterThan(0);

  // While running, the first wave's 3 tool calls [read, read, grep] stay grouped into one compact activity row instead of flat rows.
  expect(app.count("label:Split conversation >> text:Read 2 files, Searched scrollToEnd")).toBe(1);
  expect(app.count("label:Split conversation >> text:views/Chat.tsx")).toBe(0);

  // Clicking the grouped activity row expands its step list mid-run.
  await app.press("label:Split conversation >> text:Read 2 files, Searched scrollToEnd");
  await app.waitFor("id:split-pane >> id:activity-details");
  await app.waitFor("label:Split conversation >> text:views/Chat.tsx");

  // Folding the running turn's header hides its process rows cleanly while the run continues.
  await app.press("id:split-pane >> text:Working");
  await app.waitUntil(() => app.count(`label:Split conversation >> text:${firstStep}`) === 0);

  // Once the run finishes, its process remains folded behind Finished, while primary's fold choice is untouched.
  await app.waitFor(`label:Split conversation >> text:${stepsAnswer}`, { timeout: 60000 });
  await app.waitFor("id:split-send", { timeout: 20000 });
  expect(app.count(`label:Split conversation >> text:${firstStep}`)).toBe(0);
  expect(app.count(`label:Split conversation >> text:${secondStep}`)).toBe(0);
  expect(app.count(`label:Conversation >> text:${looked}`)).toBe(1);

  // Closing the split pane never clears or mutates primary's expanded turn.
  await app.press("id:split-close");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  expect(app.count(`label:Conversation >> text:${looked}`)).toBe(1);
}, 60000);

test("moving an already-running coding session into right split keeps tool calls folded while running", async () => {
  const app = await open("./Harness.tsx", {
    width: 1220,
    height: 1400,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "slow", "harness.distinct": "1", "pipi.prefs.v1": "{}" },
  });
  const secondStep = "The list follows by hand. Let me check the tests before changing it.";

  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitFor(`label:Conversation >> text:${secondStep}`, { timeout: 30000 });
  expect(app.count("id:composer-stop")).toBe(1);

  // Open the actively running session into the right split pane mid-run.
  await app.rightClick(row(REFACTOR));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`label:Split conversation >> text:${secondStep}`, { timeout: 15000 });
  expect(app.count("id:split-stop")).toBe(1);
  expect(app.count("id:split-pane >> text:Working")).toBeGreaterThan(0);

  // Consecutive tool calls remain grouped in a single collapsed activity row rather than sprawling flat.
  expect(app.texts().some((text) => text.startsWith("Read 2 files, Searched"))).toBe(true);
  expect(app.count("label:Split conversation >> text:views/Chat.tsx")).toBe(0);
  expect(app.count("label:Split conversation >> text:package.json")).toBe(0);

  // Clicking the running header folds the process cleanly inside the split pane.
  await app.press("id:split-pane >> text:Working");
  await app.waitUntil(() => app.count(`label:Split conversation >> text:${secondStep}`) === 0);
}, 60000);

test("mod+alt+left and mod+alt+right switch pane focus even while an Input or DocEditor is focused", async () => {
  const dir = tempDir("pipi-split-focus-shortcuts");
  const docPath = `${dir}/docs/focus-note.md`;
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.files": JSON.stringify({ [docPath]: "# Focus Note\n\nBody text.\n" }),
  });
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);

  // 1. Primary Chat + Right Split Chat: switching panes while inputs are focused routes typing directly.
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-composer-input");

  // Focus split input first, verify typing lands in split, then mod+alt+left jumps to primary input.
  await app.press("id:split-composer-input");
  await app.keyboard.press("r");
  await app.waitUntil(() => app.value("id:split-composer-input") === "r", { timeout: 2000 });

  await app.keyboard.press("mod+alt+left");
  await app.wait(40);
  await app.keyboard.press("l");
  await app.waitUntil(() => app.value("id:composer-input") === "l", { timeout: 2000 });
  expect(app.value("id:split-composer-input")).toBe("r");

  // From focused primary input, mod+alt+right jumps straight back to split input.
  await app.keyboard.press("mod+alt+right");
  await app.wait(40);
  await app.keyboard.press("x");
  await app.waitUntil(() => app.value("id:split-composer-input") === "rx", { timeout: 2000 });
  expect(app.value("id:composer-input")).toBe("l");

  // Command Palette exposes Focus Left Pane / Focus Right Pane while split is open.
  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.type("label:Commands", "Focus Left Pane");
  await app.waitFor("text:Focus Left Pane");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.count("label:Commands") === 0, { timeout: 2000 });
  await app.wait(40);
  await app.keyboard.press("p");
  await app.waitUntil(() => app.value("id:composer-input") === "lp", { timeout: 2000 });

  // 2. Primary Chat + Right Split DocEditor: mod+alt+right focuses DocEditor, mod+alt+left returns from RichEditor to Chat.
  await app.waitFor("id:sidebar-docs >> text:Focus Note");
  await app.rightClick("id:sidebar-docs >> text:Focus Note");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane >> id:doc-editor");

  await app.keyboard.press("mod+alt+left");
  await app.wait(40);
  await app.keyboard.press("a");
  await app.waitUntil(() => app.value("id:composer-input") === "lpa", { timeout: 2000 });

  await app.keyboard.press("mod+alt+right");
  await app.wait(40);
  // While split DocEditor owns focus, typing must NOT land in primary composer, and mod+alt+left still breaks out back to primary!
  await app.keyboard.press("b");
  await app.wait(40);
  expect(app.value("id:composer-input")).toBe("lpa");

  await app.keyboard.press("mod+alt+left");
  await app.wait(40);
  await app.keyboard.press("c");
  await app.waitUntil(() => app.value("id:composer-input") === "lpac", { timeout: 2000 });
}, 40000);

test("split peripheral dimming tones down unfocused pills and three-island composers without dimming single-pane PersonaHeader", async () => {
  const app = await open("./Harness.tsx", {
    width: 1220,
    height: 820,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "welcome", "harness.distinct": "1", "pipi.prefs.v1": "{}" },
  });
  await app.waitFor("text:What are we building?");

  // Single-pane Super Agent must never be dimmed even though its `focused()` prop is false outside split.
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "hello Pip");
  await app.submit("label:Message");
  await app.waitFor("id:persona-header-capsule", { timeout: 10_000 });
  expect(app.viewStyle("id:persona-header-capsule")?.opacity).toBe(1);
  expect(app.viewStyle("id:composer-message-bar-islands")?.opacity).toBe(1);

  // Open a coding session in split right -> split pane is focused, primary PersonaHeader & composer dim to 0.65.
  await app.rightClick(row(REFACTOR));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-session-pill");
  await app.wait(220);

  expect(Math.abs((app.viewStyle("id:persona-header-capsule")?.opacity ?? 0) - 0.65)).toBeLessThan(0.05);
  expect(app.viewStyle("id:split-session-pill")?.opacity).toBe(1);
  expect(app.viewStyle("id:split-pane >> id:composer-message-bar-islands")?.opacity).toBe(1);

  // Focusing the primary pane restores primary opacity to 1 and dims the split pane to 0.65.
  await app.press("label:Message");
  await app.wait(220);
  expect(app.viewStyle("id:persona-header-capsule")?.opacity).toBe(1);
  expect(Math.abs((app.viewStyle("id:split-session-pill")?.opacity ?? 0) - 0.65)).toBeLessThan(0.05);
  expect(Math.abs((app.viewStyle("id:split-pane >> id:composer-message-bar-islands")?.opacity ?? 0) - 0.65)).toBeLessThan(0.05);
}, 40000);

test("closing Settings with Escape keeps keyboard focus on primary Chat instead of stealing it to an unfocused split DocEditor", async () => {
  const dir = tempDir("pipi-split-settings-doc-focus");
  const docPath = `${dir}/docs/sidebar-note.md`;
  const app = await launch("welcome", {
    "harness.dataDir": dir,
    "harness.files": JSON.stringify({ [docPath]: "# Sidebar Note\n\nBackground draft.\n" }),
  });
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);

  // Open DocEditor in the right split pane, then return focus to primary Chat.
  await app.waitFor("id:sidebar-docs >> text:Sidebar Note");
  await app.rightClick("id:sidebar-docs >> text:Sidebar Note");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane >> id:doc-editor");

  await app.keyboard.press("mod+alt+left");
  await app.wait(40);
  await app.keyboard.press("x");
  await app.waitUntil(() => app.value("id:composer-input") === "x", { timeout: 2000 });

  // Open Settings and dismiss with Escape: primary Chat must retain focus past setTimeout(..., 0).
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-modal-panel");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0, { timeout: 2000 });
  await app.wait(80);

  await app.keyboard.press("y");
  await app.waitUntil(() => app.value("id:composer-input") === "xy", { timeout: 2000 });
}, 40000);

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("closing and reopening a split session preserves its unsent draft and image attachment, and splitting primary carries them over", async () => {
  const dir = tempDir("pipi-split-draft-stash");
  const imgPath = `${dir}/shot.png`;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(imgPath, TINY_PNG);

  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);

  // Open NOTES in the right split pane, type a draft, and attach a file.
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);
  await app.type("id:split-composer-input", "keep this split draft");
  await app.dropFiles("id:split-composer-input", [`file://${imgPath}`]);
  await app.waitFor("id:split-pane >> label:Remove file");

  // Toggle split closed with Cmd+\ and reopen the same session: draft and file attachment must still be there.
  await app.keyboard.press("mod+\\");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> label:Remove file");
  expect(app.value("id:split-composer-input")).toBe("keep this split draft");

  // Close split, compose a draft + inline image in primary REFACTOR, then open REFACTOR in split:
  // both draft and image move with it and survive another Cmd+\ close & reopen.
  await app.keyboard.press("mod+\\");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.type("id:composer-input", "carry from primary");
  await app.dropFiles("id:composer-input", [`file://${imgPath}`]);
  await app.waitFor("label:Remove image");

  await app.rightClick(row(REFACTOR));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> label:Remove image");
  expect(app.value("id:split-composer-input")).toBe("carry from primary");

  await app.keyboard.press("mod+\\");
  await app.waitUntil(() => app.count("id:split-pane") === 0);
  await app.rightClick(row(REFACTOR));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> label:Remove image");
  expect(app.value("id:split-composer-input")).toBe("carry from primary");
}, 40000);

test("opening a new tab or clicking a sidebar session while split is focused returns keyboard focus to primary", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);

  // Open NOTES in split right; split pane owns focus initially.
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-composer-input");
  await app.press("id:split-composer-input");
  await app.keyboard.press("s");
  await app.waitUntil(() => app.value("id:split-composer-input") === "s", { timeout: 2000 });

  // Cmd+T opens a new primary tab and returns focus to primary.
  await app.keyboard.press("mod+t");
  await app.waitFor("text:What are we building?");
  await app.wait(40);
  await app.keyboard.press("a");
  await app.waitUntil(() => app.value("id:composer-input") === "a", { timeout: 2000 });
  expect(app.value("id:split-composer-input")).toBe("s");

  // Re-focus split, then click a sidebar session: focus returns to primary.
  await app.press("id:split-composer-input");
  await app.keyboard.press("t");
  await app.waitUntil(() => app.value("id:split-composer-input") === "st", { timeout: 2000 });
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.wait(40);
  await app.keyboard.press("b");
  await app.waitUntil(() => app.value("id:composer-input") === "b", { timeout: 2000 });
  expect(app.value("id:split-composer-input")).toBe("st");

  // Re-focus split, then click a Super Agent in sidebar: focus returns to primary.
  await app.press("id:split-composer-input");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.wait(40);
  await app.keyboard.press("c");
  await app.waitUntil(() => app.value("id:composer-input") === "c", { timeout: 2000 });
  expect(app.value("id:split-composer-input")).toBe("st");
}, 40000);
