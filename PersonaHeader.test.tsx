// A Super Agent's conversation and its side drawer (`views/PersonaInfoDrawer.tsx`):
// a press on the floating identity's capsule (or ⌘⇧I) opens and closes it, the
// drawer's gear opens the identity panel, and the drawer lists only this Super
// Agent's automations — each a switch and a press from the window's automation
// layer — docked beside the chat when there is room and laid over it in a
// narrow window, where Escape closes it.
//
//   nsh test PersonaHeader.test.tsx
import { expect, open, test } from "nsh/test";
import wallpaperPicture from "./assets/brand/dmg-background@2x.png";
import type { Trigger } from "./pi/triggers";

type Launched = Awaited<ReturnType<typeof open>>;

const GUARD = { dedupWindowMs: 60_000, debounceMs: 0, cooldownMs: 0, maxPerHour: 30 };
function trigger(over: Partial<Trigger> & Pick<Trigger, "id" | "name" | "source">): Trigger {
  const at = Date.now() - 3_600_000;
  return { enabled: true, guard: GUARD, target: { type: "persona" }, prompt: "", createdAt: at, updatedAt: at, createdBy: "user", ceiling: "full-access", fireCount: 0, ...over };
}

const persona = (personaId: string, title: string, createdAt: number) => ({
  id: personaId === "default" ? "s_pip" : `s_${personaId}`,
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
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
});

const TRIGGERS = [
  trigger({ id: "t_mirror", name: "Source mirror pull", source: { type: "schedule", cron: "0 10 * * 1-5" } }),
  trigger({ id: "t_hook", name: "Webhook try", source: { type: "webhook", secret: "whsec_drawer", secretHint: "whsec_…awer" }, webhook: { url: "http://127.0.0.1:49999/hooks/t_hook" } }),
  trigger({ id: "t_night", name: "Evening wrap-up", enabled: false, source: { type: "schedule", cron: "0 21 * * *" } }),
  trigger({ id: "t_other", name: "arXiv feed", target: { type: "persona", personaId: "researcher" }, source: { type: "schedule", everyMinutes: 60 } }),
];

const launch = (extra: Record<string, string> = {}, locale = "en-US") => {
  const now = Date.now();
  return open("./Harness.tsx", {
    width: 1180,
    height: 860,
    platform: "macos",
    locale,
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip", now - 90_000), persona("researcher", "Researcher", now - 60_000)]),
      "harness.triggers": JSON.stringify({ triggers: TRIGGERS, events: [] }),
      ...extra,
    },
  });
};

/** Pip's conversation with a message in it, so the floating identity is up. */
async function openPip(app: Launched) {
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  if (app.count("id:persona-welcome-engine")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });
}

test("a press on Pip's identity opens its drawer — only Pip's automations, each a switch and a press from the layer — and closes it again; the gear opens the identity panel", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  expect(app.count("id:persona-info-drawer")).toBe(0);
  await openPip(app);

  // The capsule is the avatar and the name: no ⚡ beside it, no chevron on it.
  await app.waitFor("id:persona-header-capsule");
  const avatar = app.layout("id:persona-header-avatar-frame")!;
  expect(avatar.width).toBe(52);
  expect(avatar.height).toBe(52);
  expect(avatar.y).toBe(11);
  expect(app.count("id:persona-drawer-toggle")).toBe(0);
  expect(app.count("id:persona-header-chevron")).toBe(0);

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-info-drawer-docked");
  expect(app.count("id:persona-panel")).toBe(0);
  for (const id of ["t_mirror", "t_hook", "t_night"]) expect(app.count(`id:persona-drawer-automation-${id}`)).toBe(1);
  expect(app.count("id:persona-drawer-automation-t_other")).toBe(0);
  expect(app.count("id:persona-drawer-automation-t_mirror >> text:Weekdays at 10:00")).toBe(1);
  expect(app.count("id:persona-drawer-automation-t_hook >> text:When a webhook fires")).toBe(1);
  expect(app.count("id:persona-drawer-automation-t_night >> text:Paused")).toBe(1);
  expect(app.count("id:persona-drawer-empty")).toBe(0);
  expect(app.count("id:persona-drawer-engine")).toBe(1);
  expect(app.count("id:persona-drawer-persona-md")).toBe(1);
  expect(app.count("id:persona-drawer-memory-md")).toBe(0);
  // Docked: the chat narrows beside it rather than sitting under it.
  const drawer = app.layout("id:persona-info-drawer")!;
  const composer = app.layout("id:composer-input")!;
  expect(composer.x + composer.width).toBeLessThan(drawer.x);
  // Its own column: the gear and the close stand over the name, not beside the body.
  const settings = app.layout("id:persona-drawer-settings")!;
  const close = app.layout("id:persona-drawer-close")!;
  const name = app.layout("id:persona-drawer-name")!;
  expect(settings.y + settings.height).toBeLessThanOrEqual(name.y);
  expect(close.y + close.height).toBeLessThanOrEqual(name.y);
  expect(close.x).toBeGreaterThan(settings.x + 120);
  expect(settings.x).toBeGreaterThanOrEqual(drawer.x);
  expect(close.x + close.width).toBeLessThanOrEqual(drawer.x + drawer.width);

  // The switch turns one on without opening it.
  await app.press("label:Enable Evening wrap-up");
  await app.waitUntil(() => app.count("id:persona-drawer-automation-t_night >> text:Every day at 21:00") === 1);
  expect(app.count("id:automation-modal")).toBe(0);

  // A press on the row opens it whole in the window's layer.
  await app.press("label:Webhook try");
  await app.waitFor("id:automation-detail-t_hook");
  await app.press("id:automation-webhook-key-copy");
  await app.waitUntil(() => app.clipboard() === "whsec_drawer");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:automation-modal") === 0);
  // Escape that closed the layer left the docked drawer where it was.
  expect(app.count("id:persona-info-drawer-docked")).toBe(1);

  // The capsule closes it again; ⌘⇧I toggles it the same way; × closes it too.
  await app.press("id:persona-header-capsule");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  expect(app.count("id:persona-panel")).toBe(0);
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.shows("id:persona-info-drawer"));
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.press("id:persona-header-capsule");
  await app.waitUntil(() => app.shows("id:persona-info-drawer"));
  await app.press("id:persona-drawer-close");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));

  // Avatar, coat, name, engine and delete live behind the drawer's gear; that panel has no Automations door.
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.shows("id:persona-info-drawer"));
  await app.press("id:persona-drawer-settings");
  await app.waitFor("id:persona-panel");
  await app.waitFor("id:persona-name-input");
  expect(app.count("id:persona-open-automations")).toBe(0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-panel") === 0);
});

test("the drawer follows the Super Agent in front, hides on a coding session, and in a narrow window lays over the chat where Escape closes it", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.setViewport(980, 820);
  await openPip(app);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-overlay");
  // Over the chat, not beside it: the composer keeps its width under the drawer.
  const drawer = app.layout("id:persona-info-drawer")!;
  const composer = app.layout("id:composer-input")!;
  expect(composer.x + composer.width).toBeGreaterThan(drawer.x);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));

  // A press anywhere outside it puts it away — the conversation, the sidebar —
  // while presses inside it, and the capsule's own toggle, are the drawer's.
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-overlay");
  await app.press("label:Webhook try");
  await app.waitFor("id:automation-detail-t_hook");
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:automation-detail-t_hook") === 0);
  await app.wait(200);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.press("id:composer-input");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-overlay");
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-overlay");
  await app.press("id:persona-header-capsule");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.wait(300);
  expect(app.shows("id:persona-info-drawer")).toBe(false);

  // Docked beside the chat again, where the sidebar's presses leave it open:
  // another Super Agent shows its own automations, its own name.
  await app.setViewport(1180, 860);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-docked");
  await app.waitUntil(() => app.shows("id:persona-info-drawer"));
  await app.press("id:sidebar-persona-researcher");
  await app.waitUntil(() => app.count("id:persona-drawer-automation-t_other") === 1, { timeout: 10_000 });
  expect(app.count("id:persona-drawer-automation-t_hook")).toBe(0);
  expect(app.accessibility("id:persona-drawer-name")?.name).toBe("Researcher");

  // A coding session has no drawer; coming back to a Super Agent brings it back.
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"), { timeout: 10_000 });
  await app.keyboard.press("mod+shift+i");
  expect(app.shows("id:persona-info-drawer")).toBe(false);
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.shows("id:persona-info-drawer"), { timeout: 10_000 });
});

test("top-right (i) button cleanly opens and closes the drawer in both docked and overlay modes without immediately reopening", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await openPip(app);
  await app.waitFor("id:top-chrome-persona-panel");

  // Docked mode (1180x860): first press opens, second press closes cleanly.
  await app.press("id:top-chrome-persona-panel");
  await app.waitFor("id:persona-info-drawer-docked");
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.press("id:top-chrome-persona-panel");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.wait(300);
  expect(app.shows("id:persona-info-drawer")).toBe(false);

  // Overlay mode (980x820): first press opens, second press closes instead of outside-dismiss + reopen.
  await app.setViewport(980, 820);
  await app.press("id:top-chrome-persona-panel");
  await app.waitFor("id:persona-info-drawer-overlay");
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.press("id:top-chrome-persona-panel");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.wait(300);
  expect(app.shows("id:persona-info-drawer")).toBe(false);

  // Pressing outside while open in overlay mode still dismisses the drawer.
  await app.press("id:top-chrome-persona-panel");
  await app.waitFor("id:persona-info-drawer-overlay");
  await app.press("id:composer-input");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.wait(250);
  expect(app.shows("id:persona-info-drawer")).toBe(false);
});

test("dragging the drawer's left edge resizes it within its bounds, double-pressing restores the default, and the width is remembered", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-info-drawer-docked");
  // The edge is there once the drawer has finished opening.
  await app.waitFor("id:persona-drawer-sash-hit");

  const width = () => app.layout("id:persona-info-drawer")!.width;
  const stored = () => {
    const raw = app.storage()["pipi.prefs.v1"];
    return raw ? (JSON.parse(raw) as { personaDrawerWidth?: number }).personaDrawerWidth : undefined;
  };
  expect(Math.round(width())).toBe(288);

  // A drag on its left edge widens it, and the release remembers the width.
  await app.drag("id:persona-drawer-sash-hit", { x: -60 });
  await app.waitUntil(() => Math.round(width()) === 348);
  expect(stored()).toBe(348);

  // Never below its 240pt floor while held there; let go still flung toward
  // the floor, it folds as the sidebar does, keeping its pre-drag width.
  await app.dragAndHold("id:persona-drawer-sash-hit", { x: 130 });
  await app.waitUntil(() => Math.round(width()) === 240);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.drop();
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  expect(stored()).toBe(348);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-drawer-sash-hit");
  expect(Math.round(width())).toBe(348);

  // Dragged on well past the floor it folds the moment it passes, and the next
  // open comes back at the width it had before the drag.
  await app.dragAndHold("id:persona-drawer-sash-hit", { x: 200 });
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.drop();
  expect(stored()).toBe(348);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-drawer-sash-hit");
  expect(Math.round(width())).toBe(348);

  // Never wider than its 480pt ceiling, nor more than 55% of the primary pane.
  await app.drag("id:persona-drawer-sash-hit", { x: -400 });
  await app.waitUntil(() => width() > 240);
  expect(width()).toBeLessThanOrEqual(480);
  expect(stored()).toBeLessThanOrEqual(480);

  // A double press on the same edge returns the resting width.
  await app.drag("id:persona-drawer-sash-hit", { x: 0 });
  await app.drag("id:persona-drawer-sash-hit", { x: 0 });
  await app.waitUntil(() => Math.round(width()) === 288);
  expect(stored()).toBe(288);

  // The blue line a drag shows is the drawer's own left edge, never the hit
  // area's far side: the hit area spans the window while dragged.
  await app.dragAndHold("id:persona-drawer-sash-hit", { x: -30 });
  const line = app.layout("id:persona-drawer-sash-line")!;
  const panel = app.layout("id:persona-info-drawer")!;
  expect(Math.abs(line.x - panel.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(line.x - (panel.x + panel.width))).toBeGreaterThan(10);
  await app.drop();
  await app.waitUntil(() => Math.round(width()) === 318);
});

test("on an empty welcome the drawer's engine row and gear open the Super Agent's settings over the whole window", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  // Pip with no messages at all: its hero, and no floating identity on screen.
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  expect(app.count("id:persona-header")).toBe(0);
  // Nothing of the settings layer exists before it is first asked for.
  expect(app.count("id:persona-panel")).toBe(0);
  expect(app.count("id:persona-settings-modal")).toBe(0);

  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-docked");

  // The engine row opens it over the whole window, centered — never at the chat's top edge.
  await app.press("id:persona-drawer-engine");
  await app.waitFor("id:persona-panel");
  await app.waitFor("id:persona-name-input");
  expect(app.count("id:persona-settings-modal >> id:persona-panel")).toBe(1);
  const panel = app.layout("id:persona-panel")!;
  const layer = app.layout("id:persona-settings-modal")!;
  expect(layer.width).toBeGreaterThanOrEqual(1100);
  expect(layer.height).toBeGreaterThanOrEqual(700);
  expect(Math.abs(panel.x + panel.width / 2 - (layer.x + layer.width / 2))).toBeLessThanOrEqual(2);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-panel") === 0);
  // Escape took the layer, not the drawer.
  expect(app.count("id:persona-info-drawer-docked")).toBe(1);

  // The gear is the same door.
  await app.press("id:persona-drawer-settings");
  await app.waitFor("id:persona-panel");
  expect(app.count("id:persona-settings-modal >> id:persona-panel")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-panel") === 0);
});

test("settings keeps the close button level with a single-engine badge", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi"]) });
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-docked");
  await app.press("id:persona-drawer-settings");
  await app.waitFor("id:persona-settings-modal");
  await app.waitFor("id:persona-run-engine-single");

  const badge = app.layout("id:persona-run-engine-single")!;
  const close = app.layout("id:persona-panel-close")!;
  const host = app.layout("id:persona-engine-panel-host")!;
  expect(app.count("id:persona-run-engine-pills")).toBe(0);
  expect(app.count("id:persona-run-engine-picker-toggle")).toBe(0);
  expect(Math.round(badge.height)).toBe(32);
  expect(Math.abs(close.y + close.height / 2 - (badge.y + badge.height / 2))).toBeLessThanOrEqual(1);
  expect(badge.x + badge.width).toBeLessThan(close.x);
  expect(close.x + close.width).toBeLessThanOrEqual(host.x + host.width + 1);

  await app.press("id:persona-panel-close");
  await app.waitUntil(() => app.count("id:persona-settings-modal") === 0);
}, 30000);

test("settings with ten engines keeps the identity wing pure and the 7+ engine picker inside the right wing", async () => {
  const ids = ["pi", "claude", "codex", "devin", "cursor", "opencode", "gemini", "copilot", "grok", "goose"];
  const app = await launch({ "harness.agents": JSON.stringify(ids) });
  await app.waitFor("id:sidebar-persona-researcher");
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-docked");
  await app.press("id:persona-drawer-settings");
  await app.waitFor("id:persona-settings-modal");
  await app.waitFor("id:persona-run-engine-picker-toggle");

  const box = (id: string) => app.layout(`id:${id}`)!;
  const bottom = (id: string) => box(id).y + box(id).height;
  const panel = box("persona-panel");
  const layer = box("persona-settings-modal");
  const identity = box("persona-avatar-picker");
  const host = box("persona-engine-panel-host");
  const toggle = box("persona-run-engine-picker-toggle");
  const close = box("persona-panel-close");
  expect(panel.width).toBe(661);
  expect(identity.width).toBe(320);
  expect(host.width).toBe(340);
  expect(app.count("id:persona-engine-picker")).toBe(0);
  expect(app.count("id:persona-run-engine-chips")).toBe(0);
  expect(app.count("id:persona-avatar-picker >> id:persona-run-engine-selector")).toBe(0);
  expect(app.count("id:persona-avatar-picker >> id:persona-run-engine-pi")).toBe(0);
  expect(app.count("id:persona-run-engine-single")).toBe(0);
  expect(app.count("id:persona-run-engine-pills")).toBe(0);
  expect(app.count("id:persona-engine-panel-host >> id:persona-run-engine-picker-toggle")).toBe(1);
  expect(Math.round(toggle.height)).toBe(36);
  expect(Math.abs(close.y + close.height / 2 - (toggle.y + toggle.height / 2))).toBeLessThanOrEqual(1);
  expect(toggle.x + toggle.width).toBeLessThan(close.x);
  expect(close.x + close.width).toBeLessThanOrEqual(host.x + host.width + 1);
  expect(bottom("persona-panel")).toBeLessThanOrEqual(layer.y + layer.height + 1);
  expect(bottom("persona-engine-panel-host")).toBeLessThanOrEqual(bottom("persona-panel") + 1);
  expect(bottom("persona-delete-button")).toBeLessThanOrEqual(bottom("persona-panel") + 1);
  expect(Math.abs(bottom("persona-delete-button") - (bottom("persona-avatar-picker") - 16))).toBeLessThanOrEqual(2);

  await app.press("id:persona-run-engine-picker-toggle");
  await app.waitFor("id:persona-run-engine-picker-grid");
  for (const id of ids) expect(app.count(`id:persona-run-engine-option-${id}`)).toBe(1);
  const grid = box("persona-run-engine-picker-grid");
  const controls = box("persona-run-model-controls");
  expect(grid.y + grid.height).toBeLessThanOrEqual(controls.y + 1);
  expect(controls.y + controls.height).toBeLessThanOrEqual(bottom("persona-engine-panel-host") + 1);
  expect(bottom("persona-engine-panel-host")).toBeLessThanOrEqual(bottom("persona-panel") + 1);

  await app.press("id:persona-panel-close");
  await app.waitUntil(() => app.count("id:persona-settings-modal") === 0);
}, 30000);

test("the split persona popover footer carries the shared rules and memory doors", async () => {
  const app = await launch({ "harness.scenario": "stream" }, "zh-Hans-CN");
  await app.waitFor("id:sidebar-pip");
  await app.dragAndHold("id:sidebar-pip", { x: 820, y: 160 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-composer-input");
  await app.type("id:split-composer-input", "hello split persona");
  await app.press("id:split-send");
  await app.waitFor("id:split-pane >> id:persona-header-capsule", { timeout: 10_000 });

  await app.press("id:split-pane >> id:persona-header-capsule");
  await app.waitFor("id:persona-panel-footer");
  expect(app.count("id:persona-open-persona-md >> text:人设与规则")).toBe(1);
  expect(app.count("id:persona-open-memory >> text:记忆")).toBe(1);

  await app.press("id:persona-open-memory");
  await app.waitFor("id:persona-memory-modal", { timeout: 10_000 });
  expect(app.count("id:persona-panel")).toBe(0);
}, 30000);

const settingsOpen = (app: Launched) => app.count("id:settings-nav-agents") > 0;

test("settings pins thinking controls to the duo wing bottom but keeps the stacked model list compact", async () => {
  const models = Array.from({ length: 60 }, (_, n) => ({
    id: `model-${n}`, name: `Model ${n}`, provider: "devin", reasoning: true,
  }));
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "devin"]),
    "harness.catalogs": JSON.stringify({ devin: { models, thinkingLevels: ["low", "high"] } }),
  });
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-welcome-engine");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-drawer-settings");
  await app.press("id:persona-drawer-settings");
  await app.waitFor("id:persona-settings-modal");
  await app.waitFor("id:persona-run-thinking-medium");

  const box = (id: string) => app.layout(`id:${id}`)!;
  const bottom = (id: string) => box(id).y + box(id).height;
  const identity = "persona-avatar-picker";
  const host = "persona-engine-panel-host";
  const controls = "persona-run-model-controls";
  const list = "persona-run-model-list";
  expect(box(host).x).toBeGreaterThanOrEqual(box(identity).x + box(identity).width);
  expect(Math.abs(box(host).height - box(identity).height)).toBeLessThanOrEqual(2);
  expect(Math.abs(bottom(host) - bottom(controls))).toBeLessThanOrEqual(2);

  const duoHeight = box(identity).height;
  await app.press("id:persona-run-engine-devin");
  await app.waitFor("id:persona-run-apply");
  await app.scroll(`id:${list}`, 4000);
  expect(Math.abs(box(host).height - duoHeight)).toBeLessThanOrEqual(2);
  expect(bottom(list)).toBeLessThanOrEqual(box(controls).y);
  expect(bottom(controls)).toBeLessThanOrEqual(box("persona-run-apply").y);
  expect(bottom("persona-run-apply")).toBeLessThanOrEqual(bottom(host));

  await app.press("id:persona-run-engine-pi");
  await app.setViewport(500, 860);
  await app.waitUntil(() => box(host).y >= bottom(identity));
  expect(box(list).height).toBeGreaterThan(0);
  expect(box(list).height).toBeLessThanOrEqual(144);
  expect(bottom(controls)).toBeLessThanOrEqual(bottom("persona-panel") + 2);
  expect(bottom("persona-panel")).toBeLessThanOrEqual(860);
});

test("Settings lays over an open drawer without taking it: Escape leaves Settings first, then the drawer over the chat; ⌘⇧I under Settings changes nothing", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await openPip(app);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-drawer-sash-hit");
  const docked = app.layout("id:persona-info-drawer")!;

  // Docked: Settings comes over the window, the drawer stays in place under it.
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-agents");
  await app.wait(320);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  expect(app.count("id:persona-info-drawer-docked")).toBe(1);
  expect(Math.round(app.layout("id:persona-info-drawer")!.x)).toBe(Math.round(docked.x));
  // ⌘⇧I is not the drawer's while Settings is in front.
  await app.keyboard.press("mod+shift+i");
  await app.wait(320);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !settingsOpen(app));
  await app.wait(320);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  expect(app.count("id:persona-info-drawer-docked")).toBe(1);

  // Over the chat in a narrow window: the first Escape takes Settings, the second the drawer.
  await app.setViewport(980, 820);
  await app.waitFor("id:persona-info-drawer-overlay");
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-agents");
  await app.wait(320);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !settingsOpen(app));
  await app.wait(320);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
});

test("pressed again mid-way the drawer turns back from where it is, and settles as the last press says", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await openPip(app);
  const composerRight = () => {
    const c = app.layout("id:composer-input")!;
    return c.x + c.width;
  };
  const wide = composerRight();

  // Open, close and open again inside one opening: it ends open, beside the chat.
  await app.keyboard.press("mod+shift+i");
  await app.wait(60);
  await app.keyboard.press("mod+shift+i");
  await app.wait(60);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-drawer-sash-hit");
  await app.waitUntil(() => Math.round(app.layout("id:persona-info-drawer")!.width) === 288);
  await app.wait(320);
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  expect(composerRight()).toBeLessThan(app.layout("id:persona-info-drawer")!.x);

  // Close, open and close again: it ends closed, and the chat has its width back.
  await app.keyboard.press("mod+shift+i");
  await app.wait(50);
  await app.keyboard.press("mod+shift+i");
  await app.wait(50);
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.wait(320);
  expect(app.shows("id:persona-info-drawer")).toBe(false);
  expect(app.count("id:persona-drawer-sash-hit")).toBe(0);
  await app.waitUntil(() => Math.abs(composerRight() - wide) <= 1);

  // The same over the chat.
  await app.setViewport(980, 820);
  await app.keyboard.press("mod+shift+i");
  await app.wait(50);
  await app.keyboard.press("mod+shift+i");
  await app.wait(50);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-info-drawer-overlay");
  await app.waitFor("id:persona-drawer-sash-hit");
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  await app.keyboard.press("mod+shift+i");
  await app.wait(50);
  await app.keyboard.press("mod+shift+i");
  await app.wait(50);
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
  await app.wait(320);
  expect(app.shows("id:persona-info-drawer")).toBe(false);
});

test("under a running chat the drawer opens and closes again and again without sticking or clipping the conversation", async () => {
  const app = await launch({ "harness.pace": "150" });
  await app.waitFor("text:What are we building?");
  await openPip(app);
  await app.type("id:composer-input", "please never settle");
  await app.keyboard.press("enter");
  await app.waitFor("label:Stop", { timeout: 10_000 });

  for (let i = 0; i < 3; i++) {
    await app.keyboard.press("mod+shift+i");
    await app.waitFor("id:persona-drawer-sash-hit");
    const drawer = app.layout("id:persona-info-drawer")!;
    const composer = app.layout("id:composer-input")!;
    expect(Math.round(drawer.width)).toBe(288);
    expect(composer.x + composer.width).toBeLessThan(drawer.x);
    await app.keyboard.press("mod+shift+i");
    await app.waitUntil(() => !app.shows("id:persona-info-drawer"));
    await app.wait(200);
    expect(app.count("id:persona-drawer-sash-hit")).toBe(0);
  }
  // Pressed twice mid-way under the run, it still lands open.
  await app.keyboard.press("mod+shift+i");
  await app.wait(40);
  await app.keyboard.press("mod+shift+i");
  await app.wait(40);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-drawer-sash-hit");
  expect(app.shows("id:persona-info-drawer")).toBe(true);
  expect(app.count("label:Stop")).toBeGreaterThan(0);
});

test("custom photo avatar welcome stage and active PersonaHeader show restrained listening cues without shifting capsule width, hiding when working, in Settings, or backgrounded", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.musicPlaying": "1",
    "harness.musicInstant": "1",
    "harness.pace": "150",
    "harness.daemonSessions": JSON.stringify([
      { ...persona("default", "Pip", now - 90_000), avatar: wallpaperPicture.url },
      persona("researcher", "Researcher", now - 60_000),
    ]),
  });
  await app.waitFor("text:What are we building?");

  // 1. Custom photo avatar on empty Super Agent welcome stage listens along.
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-welcome-avatar");
  await app.waitFor("id:persona-listening-note", { timeout: 5_000 });
  expect(app.count("id:persona-header")).toBe(0);

  // 2. Start conversation -> settles idle -> PersonaHeader shows restrained listening cue without shifting width.
  expect(app.count("id:persona-starter-capsules")).toBe(0);
  await app.type("id:composer-input", "Hello");
  await app.submit("id:composer-input");
  await app.waitFor("id:persona-header-capsule", { timeout: 10_000 });
  await app.waitUntil(() => app.count("label:Stop") === 0, { timeout: 15_000 });
  await app.waitFor("id:persona-header-listening-note", { timeout: 5_000 });
  expect(app.count("id:persona-listening-note")).toBe(0);
  const idleCapsule = app.layout("id:persona-header-capsule")!;
  expect(idleCapsule.width).toBeGreaterThanOrEqual(44);
  expect(idleCapsule.height).toBeGreaterThanOrEqual(60);

  // 3. Starting work hides the listening cue immediately while keeping capsule width invariant (INV-10).
  await app.type("id:composer-input", "run a steady paced task");
  await app.keyboard.press("enter");
  await app.waitFor("label:Stop", { timeout: 10_000 });
  await app.waitUntil(() => app.count("id:persona-header-listening-note") === 0, { timeout: 3_000 });
  const workingCapsule = app.layout("id:persona-header-capsule")!;
  expect(Math.abs(workingCapsule.width - idleCapsule.width)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(workingCapsule.x - idleCapsule.x)).toBeLessThanOrEqual(0.5);

  // Wait for work to finish -> listening cue returns cleanly, width still identical.
  await app.waitUntil(() => app.count("label:Stop") === 0, { timeout: 15_000 });
  await app.waitFor("id:persona-header-listening-note", { timeout: 5_000 });
  const resumedCapsule = app.layout("id:persona-header-capsule")!;
  expect(Math.abs(resumedCapsule.width - idleCapsule.width)).toBeLessThanOrEqual(0.5);

  // 4. Opening Settings hides PersonaHeader's listening cue; closing restores it.
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-agents");
  await app.waitUntil(() => app.count("id:persona-header-listening-note") === 0, { timeout: 3_000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !settingsOpen(app));
  await app.waitFor("id:persona-header-listening-note", { timeout: 5_000 });

  // 5. Backgrounding window stops PersonaHeader's listening cue immediately; returning active resumes.
  await app.setLifecycle("background");
  await app.waitUntil(() => app.count("id:persona-header-listening-note") === 0, { timeout: 3_000 });
  await app.setLifecycle("active");
  await app.waitFor("id:persona-header-listening-note", { timeout: 5_000 });
}, 45_000);
