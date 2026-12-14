// The floating Super Agent identity with the unified 308px RightInspector:
// - Primary capsule and top-chrome (i) toggle the docked/overlay RightInspector side-by-side with the live chat.
// - Switching Super Agents keeps RightInspector open and updates its target in place; switching to a coding session closes it.
// - Split-pane capsule keeps the quick engine popover and "Open Details" opens RightInspector in Overlay mode for that split pane.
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

const launch = (extra: Record<string, string> = {}, size: { width?: number; height?: number } = {}) =>
  open("./Harness.tsx", {
    width: size.width ?? 1180,
    height: size.height ?? 860,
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

test("the primary identity capsule toggles the 308px docked RightInspector beside the live chat and keeps PersonaHeader centered", async () => {
  const app = await launch();
  await openPip(app);

  const avatar = app.layout("id:persona-header-avatar-frame")!;
  expect(avatar.width).toBe(52);
  expect(avatar.height).toBe(52);
  expect(app.count("id:persona-header-chevron")).toBe(0);
  expect(app.count("id:persona-inspector")).toBe(0);

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-inspector-docked");
  await app.waitFor("id:agent-settings-tab");
  expect(Math.round(app.layout("id:persona-inspector-docked")!.width)).toBe(308);
  // Live chat and floating header stay visible beside the docked inspector.
  expect(app.count("id:composer-input")).toBe(1);
  expect(app.count("id:persona-header")).toBe(1);
  expect(app.accessibility("id:sidebar-pip")?.selected).toBe(true);

  // PersonaHeader stays centered within the narrowed chat column (no edge clipping).
  const headerBox = app.layout("id:persona-header")!;
  const capsuleBox = app.layout("id:persona-header-capsule")!;
  const headerCenter = headerBox.x + headerBox.width / 2;
  const capsuleCenter = capsuleBox.x + capsuleBox.width / 2;
  expect(Math.abs(headerCenter - capsuleCenter)).toBeLessThanOrEqual(2);

  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);
  expect(app.count("id:composer-input")).toBe(1);
  expect(app.count("id:persona-header")).toBe(1);
});

test("the top-chrome info button toggles RightInspector and its close button dismisses it", async () => {
  const app = await launch();
  await openPip(app);
  await app.press("id:top-chrome-persona-panel");
  await app.waitFor("id:persona-inspector-docked");
  await app.press("id:persona-inspector-close");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);
});

test("switching between Super Agents keeps RightInspector open and refreshes in place, while a coding tab closes it", async () => {
  const app = await launch();
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-inspector-docked");
  expect(app.count("id:agent-settings-name-button >> text:Pip")).toBe(1);

  // Switch to Researcher: inspector remains open and shows Researcher in place.
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("id:agent-settings-name-button >> text:Researcher");
  expect(app.count("id:persona-inspector-docked")).toBe(1);

  // Opening a new coding tab automatically closes the Super Agent inspector.
  await app.keyboard.press("mod+t");
  await app.waitFor("id:session-pill");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);
});

test("a split-pane identity keeps the quick engine popover and Open Details opens an Overlay RightInspector for that split pane", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.dragAndHold("id:sidebar-persona-researcher", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.type("id:split-composer-input", "hello split");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> id:persona-header-capsule", { timeout: 10_000 });

  await app.press("id:split-pane >> id:persona-header-capsule");
  await app.waitFor("id:split-persona-run-engine-panel");
  expect(app.count("id:persona-open-space")).toBe(1);
  expect(app.count("id:persona-inspector-overlay")).toBe(0);

  await app.press("id:persona-open-space");
  await app.waitFor("id:persona-inspector-overlay");
  expect(app.count("id:split-persona-run-engine-panel")).toBe(0);
  expect(app.count("id:persona-inspector-overlay >> id:agent-settings-name-button >> text:Researcher")).toBe(1);
  expect(app.count("id:split-pane")).toBe(1);
  const splitBackdrop = app.layout("id:persona-inspector-backdrop")!;
  expect(Math.round(splitBackdrop.x)).toBe(0);
  expect(Math.round(splitBackdrop.width)).toBe(1180);

  await app.press("id:persona-inspector-close");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);
  expect(app.count("id:split-pane")).toBe(1);
});

test("narrow pane (< 820px) opens RightInspector as a frosted Overlay drawer with full-window scrim over the sidebar", async () => {
  const app = await launch({}, { width: 920, height: 780 });
  await openPip(app);
  // With 240px sidebar open, primary pane width is ~680px (< 820px threshold) -> Overlay mode.
  const sidebar = app.layout("id:sidebar-container")!;
  expect(sidebar.width).toBeGreaterThan(150);

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-inspector-overlay");
  expect(app.count("id:persona-inspector-docked")).toBe(0);

  // Scrim is portaled to Shell's RightInspectorOverlayHost so it spans the full window including the left sidebar.
  const backdrop = app.layout("id:persona-inspector-backdrop")!;
  expect(Math.round(backdrop.x)).toBe(0);
  expect(Math.round(backdrop.y)).toBe(0);
  expect(Math.round(backdrop.width)).toBe(920);
  expect(Math.round(backdrop.height)).toBe(780);
  expect(backdrop.x).toBeLessThanOrEqual(sidebar.x);
  expect(backdrop.x + backdrop.width).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);

  // Pressing over the left sidebar region hits the full-window scrim and dismisses the drawer.
  await app.press("id:persona-inspector-backdrop", {
    position: {
      x: Math.round(sidebar.x + sidebar.width / 2),
      y: Math.round(sidebar.y + sidebar.height / 2),
    },
  });
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);
});
