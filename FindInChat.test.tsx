import { expect, open, test, type App } from "nsh/test";
import type { GroupRecord } from "./pi/daemon";

const REFACTOR = "Refactor the transcript reducer";
const NOTES = "Release notes for 0.1";
const sidebarRow = (title: string) => `id:sidebar-recents >> text:${title}`;

const now = Date.now();

const personaSeed = (personaId: string, title: string, extra: Record<string, unknown> = {}) => ({
  id: `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  coat: personaId === "default" ? "cow" : "siamese",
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
  createdAt: now - 80_000,
  lastActive: now - 10_000,
  ...extra,
});

function findCountText(app: App): string | undefined {
  return app.texts().find((t) => /^\d+ \/ \d+$/.test(t));
}

test("coding session: mod+f opens FindBar, Enter/Shift+Enter step without blurring, 0/0 disables nav, Esc closes and restores composer focus", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "pipi.prefs.v1": JSON.stringify({ appearance: "light", language: "en", sidebarOpen: true, onboardingCompleted: true }),
    },
  });

  await app.waitFor("text:What are we building?");
  // Create a multi-turn coding conversation with repeated keywords.
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:Read the manifest.");

  await app.type("label:Message", "make a long plan");
  await app.submit("label:Message");
  await app.waitFor("text:Part 1 of the plan", { timeout: 20000 });

  // Open Find-in-Conversation via ⌘F
  await app.keyboard.press("mod+f");
  await app.waitFor("id:find-bar");
  await app.waitFor("id:find-in-chat-input");

  // Type a query that matches multiple rows
  await app.type("id:find-in-chat-input", "Part ");
  await app.waitUntil(() => /^1 \/ \d+$/.test(findCountText(app) ?? ""), { timeout: 3000 });
  const initialCount = findCountText(app) ?? "";
  const total = Number(initialCount.split("/")[1]?.trim());
  expect(total).toBeGreaterThanOrEqual(3);
  await app.waitFor("id:find-current-match");
  expect(app.enabled("id:find-in-chat-prev")).toBe(true);
  expect(app.enabled("id:find-in-chat-next")).toBe(true);

  // Enter steps forward without blurring the find input (submitBehavior="submit")
  await app.submit("id:find-in-chat-input");
  await app.waitUntil(() => findCountText(app) === `2 / ${total}`, { timeout: 3000 });
  // Second submit proves input kept focus after Enter
  await app.submit("id:find-in-chat-input");
  await app.waitUntil(() => findCountText(app) === `3 / ${total}`, { timeout: 3000 });

  // Shift+Enter steps backward
  await app.keyboard.press("shift+enter");
  await app.waitUntil(() => findCountText(app) === `2 / ${total}`, { timeout: 3000 });

  // mod+g / mod+shift+g step forward and backward
  await app.keyboard.press("mod+g");
  await app.waitUntil(() => findCountText(app) === `3 / ${total}`, { timeout: 3000 });
  await app.keyboard.press("mod+shift+g");
  await app.waitUntil(() => findCountText(app) === `2 / ${total}`, { timeout: 3000 });

  // Zero matches shows 0 / 0 and disables prev/next buttons
  await app.clear("id:find-in-chat-input");
  await app.type("id:find-in-chat-input", "zzz_nonexistent_token_999");
  await app.waitUntil(() => findCountText(app) === "0 / 0", { timeout: 3000 });
  expect(app.count("id:find-current-match")).toBe(0);
  expect(app.enabled("id:find-in-chat-prev")).toBe(false);
  expect(app.enabled("id:find-in-chat-next")).toBe(false);

  // Escape closes FindBar, clears highlight, and restores focus to Composer
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:find-bar") === 0, { timeout: 3000 });
  expect(app.count("id:find-current-match")).toBe(0);

  // Pressing a character immediately after Escape goes into the restored Composer input
  await app.keyboard.press("z");
  await app.waitUntil(() => (app.value("label:Message") ?? "").includes("z"), { timeout: 3000 });
}, 40000);

test("FindBar hides PromptJumpPill while open and auto-closes on session switch", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "pipi.prefs.v1": JSON.stringify({ appearance: "light", language: "en", sidebarOpen: true, onboardingCompleted: true }),
    },
  });

  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a long plan");
  await app.submit("label:Message");
  await app.waitFor("text:Part 1 of the plan", { timeout: 20000 });
  // Scroll down so PromptJumpPill appears
  const deadline = Date.now() + 15000;
  for (;;) {
    await app.scroll("label:Conversation", 4000).catch(() => {});
    if (app.count("label:Back to the prompt") > 0) break;
    if (Date.now() > deadline) break;
    await app.wait(120);
  }
  const hadJumpPill = app.count("label:Back to the prompt") > 0;

  await app.keyboard.press("mod+f");
  await app.waitFor("id:find-bar");
  if (hadJumpPill) {
    await app.waitUntil(() => app.count("label:Back to the prompt") === 0, { timeout: 3000 });
  }

  // Switching to another session automatically closes FindBar
  await app.press(sidebarRow(REFACTOR));
  await app.waitUntil(() => app.count("id:find-bar") === 0, { timeout: 4000 });
}, 40000);

test("Super Agent: FindBar sits strictly below PersonaHeader and matches pip-bubble once per bubble", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({ appearance: "light", language: "en", sidebarOpen: true, onboardingCompleted: true }),
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip")]),
    },
  });

  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.", { timeout: 8000 });

  // Send a prompt that produces a multi-bubble reply in Pip mode
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:Read the manifest.", { timeout: 10000 });

  await app.keyboard.press("mod+f");
  await app.waitFor("id:find-bar");

  // FindBar top must sit at or below topVeilHeight(true) (94pt) so PersonaHeader is never obscured.
  const barBox = app.layout("id:find-bar")!;
  expect(barBox).toBeTruthy();
  expect(barBox.y).toBeGreaterThanOrEqual(94);

  // Query appearing in only one bubble of the multi-bubble reply matches 1 / 1 (never duplicated via fullText).
  await app.type("id:find-in-chat-input", "const answer = 42;");
  await app.waitUntil(() => findCountText(app) === "1 / 1", { timeout: 3000 });
}, 30000);

test("GroupChat: mod+f finds messages, positions below header, and Escape closes FindBar without stopping active member response", async () => {
  const group: GroupRecord = {
    id: "g_find_test",
    name: "Release Sync",
    memberPersonaIds: ["default", "researcher"],
    defaultPersonaId: "default",
    createdAt: now - 90_000,
    updatedAt: now - 10_000,
    unreadCount: 0,
    messages: [
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `gm_${i}`,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        ...(i % 2 === 1 ? { senderPersonaId: "default", senderName: "Pip" } : {}),
        text: i === 0 ? "Early anchor keyword: deploy-beacon-01" : i === 11 ? "Late anchor keyword: deploy-beacon-01" : `Regular group update #${i}`,
        at: now - (20 - i) * 60_000,
      })),
    ],
  };

  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.runDelay": "60000",
      "pipi.prefs.v1": JSON.stringify({ appearance: "light", language: "en", sidebarOpen: true, onboardingCompleted: true }),
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip"), personaSeed("researcher", "Researcher")]),
      "harness.groups": JSON.stringify([group]),
    },
  });

  await app.waitFor(`id:sidebar-group-${group.id}`);
  await app.press(`id:sidebar-group-${group.id}`);
  await app.waitFor("id:group-chat");
  await app.waitFor("id:group-composer-input");

  // Trigger a long-running member response so respondingMembers().length > 0
  await app.type("id:group-composer-input", "hold this response");
  await app.submit("id:group-composer-input");
  await app.waitFor("id:group-typing");
  await app.waitFor("id:composer-stop");

  // Open FindBar in GroupChat while member is streaming
  await app.keyboard.press("mod+f");
  await app.waitFor("id:find-bar");
  const barBox = app.layout("id:find-bar")!;
  expect(barBox.y).toBeGreaterThanOrEqual(94);

  await app.type("id:find-in-chat-input", "deploy-beacon-01");
  await app.waitUntil(() => findCountText(app) === "1 / 2", { timeout: 3000 });
  await app.waitFor("id:find-current-match");

  await app.submit("id:find-in-chat-input");
  await app.waitUntil(() => findCountText(app) === "2 / 2", { timeout: 3000 });

  // Pressing Escape closes FindBar ONLY — the responding group member MUST keep running!
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:find-bar") === 0, { timeout: 3000 });
  expect(app.count("id:group-typing")).toBeGreaterThan(0);
  expect(app.count("id:composer-stop")).toBeGreaterThan(0);
}, 30000);

test("DocEditor: mod+f never opens FindBar (zero key-swallow over RichEditor)", async () => {
  const docPath = "/tmp/pipi-find-doc-test.md";
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.files": JSON.stringify({ [docPath]: "# Architecture Brief\n\nDoc body text for find test.\n" }),
      "pipi.prefs.v1": JSON.stringify({ appearance: "light", language: "en", sidebarOpen: true, onboardingCompleted: true }),
    },
  });

  await app.waitFor("text:What are we building?");
  // Open a new document tab via ⌘⇧N
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("text:Untitled", { timeout: 5000 });
  await app.wait(200);

  // Press ⌘F inside DocEditor — conversation FindBar must NOT open!
  await app.keyboard.press("mod+f");
  await app.wait(250);
  expect(app.count("id:find-bar")).toBe(0);
  expect(app.count("id:find-in-chat-input")).toBe(0);
}, 30000);

test("SplitPane: FindBar stays inside narrow split pane bounds without overflow", async () => {
  const app = await open("./Harness.tsx", {
    width: 980,
    height: 760,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "pipi.prefs.v1": JSON.stringify({ appearance: "dark", language: "en", sidebarOpen: true, onboardingCompleted: true }),
    },
  });

  await app.waitFor("text:What are we building?");
  await app.press(sidebarRow(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.rightClick(sidebarRow(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);

  // Focus split pane via its composer input and open FindBar
  await app.type("id:split-composer-input", "");
  await app.keyboard.press("mod+f");
  await app.waitFor("id:split-pane >> id:find-bar");

  const splitBox = app.layout("id:split-pane")!;
  const barBox = app.layout("id:split-pane >> id:find-bar")!;
  expect(barBox.x).toBeGreaterThanOrEqual(splitBox.x + 12);
  expect(barBox.x + barBox.width).toBeLessThanOrEqual(splitBox.x + splitBox.width - 12);
  expect(barBox.width).toBeLessThanOrEqual(288);
}, 30000);
