// The floating Super Agent identity after the Agent Space cutover: the primary
// capsule is a binary Chat ↔ Space toggle, while the split-pane capsule keeps a
// light quick panel with one explicit door into the full space.
//
//   nsh test PersonaHeader.test.tsx
import { expect, open, test } from "nsh/test";

type Launched = Awaited<ReturnType<typeof open>>;

const now = Date.now();
const persona = (personaId: string, title: string) => ({
  id: personaId === "default" ? "s_pip" : `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  cwd: personaId === "default" ? "/tmp/pip-persona" : `/tmp/pip-personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  loaded: true,
  depth: 0,
  createdAt: now - 90_000,
  lastActive: now - 90_000,
});

const launch = (extra: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 860,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
      ...extra,
    },
  });

async function openPip(app: Launched) {
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  if (app.count("id:persona-welcome-avatar")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });
}

test("the primary identity capsule opens Agent Space and its shortcut toggles back to the same chat", async () => {
  const app = await launch();
  await openPip(app);

  const avatar = app.layout("id:persona-header-avatar-frame")!;
  expect(avatar.width).toBe(52);
  expect(avatar.height).toBe(52);
  expect(app.count("id:persona-header-chevron")).toBe(0);
  expect(app.count("id:agent-space")).toBe(0);

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-space");
  await app.waitFor("id:agent-settings-tab");
  expect(app.count("id:agent-space-tab-memory")).toBe(0);
  expect(app.accessibility("id:sidebar-pip")?.selected).toBe(true);

  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  expect(app.count("id:composer-input")).toBe(1);
  expect(app.count("id:persona-header")).toBe(1);
});

test("the top-chrome info button opens Agent Space while the stage owns the covered chrome", async () => {
  const app = await launch();
  await openPip(app);
  await app.press("id:top-chrome-persona-panel");
  await app.waitFor("id:agent-space");
  await app.press("id:agent-space-back");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
});

test("a split-pane identity keeps the quick engine popover and Open Full Space enters Agent Space", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.dragAndHold("id:sidebar-pip", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.type("id:split-composer-input", "hello split");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> id:persona-header-capsule", { timeout: 10_000 });

  await app.press("id:split-pane >> id:persona-header-capsule");
  await app.waitFor("id:split-persona-run-engine-panel");
  expect(app.count("id:persona-open-space")).toBe(1);
  expect(app.count("id:agent-space")).toBe(0);

  await app.press("id:persona-open-space");
  await app.waitFor("id:agent-space");
  expect(app.count("id:split-persona-run-engine-panel")).toBe(0);
  expect(app.count("id:split-pane")).toBe(1);

  await app.press("id:agent-space-back");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  expect(app.count("id:split-pane")).toBe(1);
});

test("Agent Space covers both panes of a split workspace instead of sitting inside only one pane", async () => {
  const app = await launch();
  await openPip(app);
  await app.dragAndHold("id:sidebar-persona-researcher", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");

  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:agent-space");
  const space = app.layout("id:agent-space")!;
  const split = app.layout("id:split-pane")!;
  expect(space.x).toBeLessThanOrEqual(split.x);
  expect(space.x + space.width).toBeGreaterThanOrEqual(split.x + split.width);
});
