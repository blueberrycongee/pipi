// Single-page Super Agent details (4-tab deconstruction):
// - Zero secondary tabs (Memory / Automations / Persona / Settings tabs are gone)
// - Conditional "Watching" card at top (shown only when the agent has automations)
// - Identity card with inline "Persona & Rules" (PERSONA.md) drill-down editor
// - Engine & Model inline thinking switching + popover Escape without leaving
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
    width: 1100,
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
  if (app.count("id:persona-welcome-engine")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });
}

test("the capsule opens a single-page Super Agent profile with zero secondary tabs and Escape returns to chat", async () => {
  const app = await launch({ "harness.triggers": JSON.stringify({ triggers: [], events: [] }) });
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-space");
  await app.waitFor("id:agent-settings-tab");

  // All 4 secondary tabs are completely gone.
  expect(app.count("id:agent-space-tab-memory")).toBe(0);
  expect(app.count("id:agent-space-tab-automations")).toBe(0);
  expect(app.count("id:agent-space-tab-persona")).toBe(0);
  expect(app.count("id:agent-space-tab-settings")).toBe(0);

  // When this agent has no automations, the Watching section renders nothing at all.
  expect(app.count("id:agent-settings-watching")).toBe(0);

  // Identity, PERSONA.md entry, and Engine & Model are immediately on screen.
  expect(app.count("id:agent-settings-identity")).toBe(1);
  expect(app.count("id:agent-settings-persona-rules")).toBe(1);
  expect(app.count("id:agent-settings-engine")).toBe(1);
  expect(app.count("id:agent-settings-engine >> text:Pi")).toBe(1);
  expect(app.count("id:agent-settings-engine-trigger >> text:Claude Sonnet 4.5")).toBe(1);
  expect(app.count("id:agent-space-back")).toBe(1);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  expect(app.count("id:composer-input")).toBe(1);
});

test("Persona & Rules opens PERSONA.md in the native document editor and Back / Escape return to profile then chat", async () => {
  const app = await launch();
  await openPip(app);
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:agent-settings-persona-rules");

  await app.press("id:agent-settings-persona-rules");
  await app.waitFor("id:agent-space-persona-title");
  await app.waitFor("id:agent-space-persona-reveal");
  expect(app.count("id:doc-editor")).toBeGreaterThanOrEqual(1);
  expect(app.count("id:agent-space-persona-save-state")).toBe(1);

  // First Escape returns to the single-page agent profile.
  await app.keyboard.press("escape");
  await app.waitFor("id:agent-settings-tab");
  expect(app.count("id:agent-space")).toBe(1);

  // Clicking the active sidebar agent returns cleanly to chat.
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.count("id:agent-space") === 0);
  expect(app.count("id:composer-input")).toBe(1);
});

test("Watching card renders only when the agent owns automations, toggles in place, and jumps to trigger detail", async () => {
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

  // Inline Switch toggles without leaving the profile.
  expect(app.accessibility("id:agent-settings-watching-switch-t_pip_watch")?.checked).toBe("true");
  await app.press("id:agent-settings-watching-switch-t_pip_watch");
  await app.waitUntil(() => app.accessibility("id:agent-settings-watching-switch-t_pip_watch")?.checked === "false");
  expect(app.count("id:agent-space")).toBe(1);

  // Clicking the row opens the trigger's detail in the global Automations watchboard.
  await app.press("id:agent-settings-watching-open-t_pip_watch");
  await app.waitFor("id:automations-stage");
  await app.waitFor("id:agent-automation-detail-t_pip_watch");
});

test("single-page profile supports inline thinking switching and popover Escape without leaving", async () => {
  const app = await launch();
  await openPip(app);
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-settings-tab");

  await app.waitFor("id:agent-settings-thinking-segmented");
  await app.press("id:agent-settings-thinking-high");
  await app.waitUntil(() => app.accessibility("id:agent-settings-thinking-high")?.selected === true);
  expect(app.count("id:agent-settings-run-engine-panel")).toBe(0);

  // Avatar popover closes on Escape without leaving Agent Space.
  await app.press("id:agent-settings-avatar");
  await app.waitFor("id:agent-settings-coat-picker");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-settings-coat-picker") === 0, { timeout: 1500 });
  expect(app.count("id:agent-space")).toBe(1);

  await app.press("id:agent-settings-avatar-trigger");
  await app.waitFor("id:agent-settings-coat-picker");
  await app.press("id:agent-settings-coat-shiba");
  await app.waitUntil(() => app.count("id:agent-settings-identity >> text:Shiba") === 1, { timeout: 1500 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-settings-coat-picker") === 0, { timeout: 1500 });
  expect(app.count("id:agent-space")).toBe(1);

  // Engine/model popover closes on first Escape; second Escape exits to chat.
  await app.press("id:agent-settings-engine-trigger");
  await app.waitFor("id:agent-settings-run-engine-panel");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-settings-run-engine-panel") === 0, { timeout: 1500 });
  expect(app.count("id:agent-space")).toBe(1);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:agent-space") === 0, { timeout: 1500 });
});
