// Super Agent 308px RightInspector + slim PersonaRulesStage:
// - Capsule and ⌘⇧I open the 308px RightInspector beside the live chat
// - Conditional "Watching" card (shown only when the agent owns automations) with All › link
// - Identity Hero with 76px avatar popover (tile="sm" 284px) and inline Edit/Done renaming
// - Engine & Model adaptive thinking selector (compact Segmented <= 4 levels, dropdown > 4 levels)
// - Persona & Rules opens slim PersonaRulesStage (PERSONA.md) with Side by side split button
//
//   nsh test AgentSpace.test.tsx
import { expect, open, test } from "nsh/test";

const now = Date.now();
const GUARD = { dedupWindowMs: 60_000, debounceMs: 0, cooldownMs: 0, maxPerHour: 30 };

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
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
      ...extra,
    },
  });

async function openPip(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  if (app.count("id:persona-welcome-avatar")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });
}

test("the capsule opens the 308px RightInspector beside live chat and Escape dismisses it", async () => {
  const app = await launch({ "harness.triggers": JSON.stringify({ triggers: [], events: [] }) });
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-inspector-docked");
  await app.waitFor("id:agent-settings-tab");

  // No full-screen agent-space stage is mounted; the live chat stays interactive beside the 308px panel.
  expect(app.count("id:agent-space")).toBe(0);
  expect(Math.round(app.layout("id:persona-inspector-docked")!.width)).toBe(308);
  expect(app.count("id:composer-input")).toBe(1);

  // When this agent has no automations, the Watching section renders nothing at all.
  expect(app.count("id:agent-settings-watching")).toBe(0);

  // Identity hero, Engine & Model, and Persona & Rules are immediately on screen.
  expect(app.count("id:agent-settings-identity")).toBe(1);
  expect(app.count("id:agent-settings-persona-rules")).toBe(1);
  expect(app.count("id:agent-settings-engine")).toBe(1);
  expect(app.count("id:agent-settings-engine >> text:Pi")).toBe(1);
  expect(app.count("id:agent-settings-engine-trigger >> text:Claude Sonnet 4.5")).toBe(1);
  expect(app.count("id:persona-inspector-close")).toBe(1);
  expect(app.count("id:agent-settings-edit-toggle")).toBe(1);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);
  expect(app.count("id:composer-input")).toBe(1);
});

test("Persona & Rules opens slim PersonaRulesStage with Side-by-side split button and Escape returns with inspector open", async () => {
  const app = await launch();
  await openPip(app);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:agent-settings-persona-rules");

  await app.press("id:agent-settings-persona-rules");
  await app.waitFor("id:agent-space");
  await app.waitFor("id:agent-space-persona-title");
  await app.waitFor("id:agent-space-persona-split");
  await app.waitFor("id:agent-space-persona-reveal");
  expect(app.count("id:doc-editor")).toBeGreaterThanOrEqual(1);
  expect(app.count("id:agent-space-persona-save-state")).toBe(1);

  // Escape leaves PersonaRulesStage and returns straight to chat with RightInspector still open.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  await app.waitFor("id:persona-inspector-docked");
  expect(app.count("id:composer-input")).toBe(1);

  // Clicking Side by side opens PERSONA.md in the right split pane and returns to chat.
  await app.press("id:agent-settings-persona-rules");
  await app.waitFor("id:agent-space-persona-split");
  await app.press("id:agent-space-persona-split");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  await app.waitFor("id:split-pane");
  expect(app.count("id:persona-inspector")).toBe(0);
});

test("Watching card renders only when the agent owns automations, toggles in place, and jumps to Automations cleanly", async () => {
  const pipTrigger = {
    id: "t_pip_watch",
    name: "Daily digest",
    enabled: true,
    source: { type: "schedule", cron: "0 9 * * *" },
    guard: GUARD,
    target: { type: "persona", personaId: "default" },
    prompt: "Summarize news.",
    createdAt: now - 3600_000,
    updatedAt: now - 3600_000,
    createdBy: "user",
    ceiling: "full-access",
    fireCount: 2,
  };
  const otherTrigger = {
    id: "t_other_watch",
    name: "Paper scan",
    enabled: true,
    source: { type: "schedule", everyMinutes: 60 },
    guard: GUARD,
    target: { type: "persona", personaId: "researcher" },
    prompt: "Check arXiv.",
    createdAt: now - 3600_000,
    updatedAt: now - 3600_000,
    createdBy: "user",
    ceiling: "full-access",
    fireCount: 0,
  };
  const app = await launch({
    "harness.triggers": JSON.stringify({ triggers: [pipTrigger, otherTrigger], events: [] }),
  });
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-settings-watching");

  // Only Pip's automation shows here, never Researcher's.
  expect(app.count("id:agent-settings-watching-row-t_pip_watch")).toBe(1);
  expect(app.count("id:agent-settings-watching-row-t_other_watch")).toBe(0);
  expect(app.count("id:agent-settings-watching-all")).toBe(1);

  // Inline Switch toggles without leaving the inspector.
  expect(app.accessibility("id:agent-settings-watching-switch-t_pip_watch")?.checked).toBe("true");
  await app.press("id:agent-settings-watching-switch-t_pip_watch");
  await app.waitUntil(() => app.accessibility("id:agent-settings-watching-switch-t_pip_watch")?.checked === "false");
  expect(app.count("id:persona-inspector")).toBe(1);

  // Clicking the row opens the trigger's detail in the global Automations watchboard and closes the inspector.
  await app.press("id:agent-settings-watching-open-t_pip_watch");
  await app.waitFor("id:automations-stage");
  await app.waitFor("id:agent-automation-detail-t_pip_watch");
  expect(app.count("id:persona-inspector")).toBe(0);
});

test("RightInspector handles horizontal EffortFader, 284px avatar popover, and layered Escape", async () => {
  const app = await launch();
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-settings-tab");

  // Pi advertises 6 thinking levels rendered directly on the horizontal Bayer EffortFader.
  await app.waitFor("id:agent-settings-thinking-fader");
  await app.waitFor("id:agent-settings-thinking-high");
  await app.press("id:agent-settings-thinking-high");
  await app.waitUntil(() => app.accessibility("id:agent-settings-thinking-high")?.selected === true);
  await app.waitUntil(() => app.count("id:agent-settings-engine >> text:High") === 1);
  expect(app.count("id:agent-settings-run-engine-panel")).toBe(0);

  // Avatar popover opens directly from the 76px avatar with tile="sm" (284px), switches Modern <-> Classic, and closes on Escape without closing the inspector.
  await app.press("id:agent-settings-avatar");
  await app.waitFor("id:agent-settings-coat-picker");
  expect(Math.round(app.layout("id:agent-settings-coat-picker")!.width)).toBe(284);
  await app.press("id:agent-settings-coat-shiba");
  await app.press("id:coat-style-classic");
  await app.waitFor("id:agent-settings-coat-classic-siamese");
  expect(app.count("id:agent-settings-coat-shiba")).toBe(0);
  await app.press("id:agent-settings-coat-classic-siamese");
  await app.waitUntil(() => app.accessibility("id:agent-settings-coat-classic-siamese")?.selected === true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-settings-coat-picker") === 0, { timeout: 1500 });
  expect(app.count("id:persona-inspector")).toBe(1);

  // Reopening the avatar popover automatically lands on the Classic tab for classic-siamese.
  await app.press("id:agent-settings-avatar");
  await app.waitFor("id:agent-settings-coat-classic-siamese");
  expect(app.accessibility("id:agent-settings-coat-classic-siamese")?.selected).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-settings-coat-picker") === 0, { timeout: 1500 });
  expect(app.count("id:persona-inspector")).toBe(1);

  // Engine/model popover closes on first Escape; second Escape closes RightInspector.
  await app.press("id:agent-settings-engine-trigger");
  await app.waitFor("id:agent-settings-run-engine-panel");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-settings-run-engine-panel") === 0, { timeout: 1500 });
  expect(app.count("id:persona-inspector")).toBe(1);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0, { timeout: 1500 });
});

test("Escape while renaming in RightInspector cancels the edit without saving or closing the inspector", async () => {
  const app = await launch();
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-inspector-docked");
  await app.waitFor("id:agent-settings-name");
  expect(app.count("id:agent-settings-name-button >> text:Pip")).toBe(1);

  await app.press("id:agent-settings-edit-toggle");
  await app.waitFor("id:agent-settings-name-input");
  await app.type("id:agent-settings-name-input", " Wrong");
  expect(app.value("id:agent-settings-name-input")).toBe("Pip Wrong");

  // First Escape cancels inline rename, restores original name, and keeps RightInspector open.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-settings-name-input") === 0, { timeout: 1500 });
  await app.wait(260);
  expect(app.count("id:persona-inspector-docked")).toBe(1);
  expect(app.count("id:agent-settings-name-button >> text:Pip")).toBe(1);
  expect(app.texts()).not.toContain("Pip Wrong");

  // Second Escape now closes RightInspector cleanly without committing the cancelled draft.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0, { timeout: 1500 });

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-settings-name");
  expect(app.count("id:agent-settings-name-button >> text:Pip")).toBe(1);
});

test("entering and leaving PERSONA.md or Settings keeps docked RightInspector settled in place without collapsing", async () => {
  const app = await launch();
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-inspector-docked");
  await app.wait(280);
  expect(Math.round(app.layout("id:persona-inspector-docked")!.width)).toBe(308);

  // Opening PERSONA.md covers the workspace without unmounting or collapsing the 308px docked inspector.
  await app.press("id:agent-settings-persona-rules");
  await app.waitFor("id:agent-space");
  await app.wait(260);
  expect(app.count("id:persona-inspector-docked")).toBe(1);
  expect(Math.round(app.layout("id:persona-inspector-docked")!.width)).toBe(308);

  // Returning via Escape reveals the already-settled 308px inspector immediately without collapsing/re-entering.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  expect(Math.round(app.layout("id:persona-inspector-docked")!.width)).toBe(308);
});

test("Cmd+Shift+I in a regular coding session does not open Pip's right inspector", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  expect(app.count("id:persona-inspector")).toBe(0);

  await app.keyboard.press("mod+shift+i");
  await app.wait(200);
  expect(app.count("id:persona-inspector")).toBe(0);
  expect(app.count("id:agent-space")).toBe(0);
});

test("Cmd+B does not collapse the sidebar inside PERSONA.md or Markdown documents, while still toggling in chat", async () => {
  const app = await launch();
  await openPip(app);
  await app.wait(150);

  // Inside PERSONA.md, Cmd+B yields to the editor for Bold instead of collapsing the sidebar.
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-settings-persona-rules");
  await app.press("id:agent-settings-persona-rules");
  await app.waitFor("id:agent-space");
  await app.waitFor("id:doc-editor");
  await app.keyboard.press("mod+b");
  await app.wait(150);
  expect(app.count("id:sidebar-rail")).toBe(0);

  // Leave PERSONA.md and open a new Markdown document tab; Cmd+B still yields to the document editor.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("id:doc-editor");
  await app.keyboard.press("mod+b");
  await app.wait(150);
  expect(app.count("id:sidebar-rail")).toBe(0);

  // Back in chat, Cmd+B collapses and restores the sidebar as expected.
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-header");
  await app.keyboard.press("mod+b");
  await app.waitFor("id:sidebar-rail");
  await app.keyboard.press("mod+b");
  await app.waitUntil(() => app.count("id:sidebar-rail") === 0);
});
