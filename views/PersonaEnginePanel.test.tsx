import { expect, open, test } from "nsh/test";
import type { AgentDriver } from "../agents/types";
import type { Model, ThinkingLevel } from "../pi/protocol";
import {
  effectiveThinkingLevelsForSelection,
  reconcileThinkingLevel,
  thinkingLevelsForSelection,
} from "./PersonaEnginePanel";

// Focused headless coverage for the shared engine panel: cold effort inference,
// prewarm recovery, and the left icon-rail + focused detail layout.
//
//   nsh test views/PersonaEnginePanel.test.tsx

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const agent = (id: string, driver: AgentDriver) => ({ id, driver });
const mkModel = (provider: string, id: string, name: string, extra: Record<string, unknown> = {}): Model => ({
  id,
  name,
  api: provider,
  provider,
  reasoning: true,
  input: ["text", "image"],
  cost: zeroCost,
  ...extra,
});

const launch = (storage: Record<string, string> = {}, size?: { width?: number; height?: number }) =>
  open("../Harness.tsx", {
    width: size?.width ?? 1180,
    height: size?.height ?? 920,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "multi", ...storage },
  });

const makeModels = (provider: string, count: number, extra: Record<string, unknown> = {}): Model[] =>
  Array.from({ length: count }, (_, i) => mkModel(provider, `${provider}-model-${i + 1}`, `${provider} Model ${i + 1}`, extra));

function diverseCatalogs() {
  return {
    devin: {
      models: makeModels("devin", 24, { effortLevels: ["low", "medium", "high"] }),
      thinkingLevels: ["low", "medium", "high"] as ThinkingLevel[],
      modelConfigs: [
        {
          id: "speed",
          name: "Speed",
          type: "select" as const,
          currentValue: "standard",
          options: [
            { value: "standard", name: "Standard" },
            { value: "fast", name: "Fast" },
          ],
        },
      ],
    },
    pi: {
      models: [
        ...makeModels("anthropic", 10),
        mkModel("openai", "plain-fast", "Plain Fast", { reasoning: false }),
        ...makeModels("openai", 5),
      ],
      thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"] as ThinkingLevel[],
    },
    qoder: {
      models: [
        mkModel("qoder", "qoder-lite", "Qoder Lite", { reasoning: false }),
        mkModel("qoder", "qoder-pro", "Qoder Pro", { reasoning: false }),
      ],
      thinkingLevels: ["off"] as ThinkingLevel[],
    },
  };
}

async function openBlankCreate(app: any) {
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:persona-create-form");
  await app.press("id:persona-engine-trigger");
  await app.waitFor("id:persona-engine-panel");
}

async function openWelcomeRunPanel(app: any) {
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-engine");
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
}

test("effectiveThinkingLevelsForSelection infers cold ladders without overriding real metadata", () => {
  expect(effectiveThinkingLevelsForSelection(agent("pi", "pi"), undefined, [])).toEqual([
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  expect(effectiveThinkingLevelsForSelection(agent("claude", "claude"), undefined, [])).toEqual(["off", "low", "medium", "high"]);
  for (const entry of [
    agent("antigravity", "acp"),
    agent("gemini", "acp"),
    agent("devin", "acp"),
    agent("custom-acp", "acp"),
    agent("codex", "codex"),
    agent("cursor", "cursor"),
  ]) {
    expect(effectiveThinkingLevelsForSelection(entry, undefined, [])).toEqual(["low", "medium", "high"]);
  }
  expect(effectiveThinkingLevelsForSelection(agent("opencode", "opencode"), undefined, [])).toEqual([]);

  // A previously probed ladder always wins over the temporary engine-family ladder.
  expect(effectiveThinkingLevelsForSelection(agent("opencode", "opencode"), undefined, ["minimal", "high"])).toEqual(["minimal", "high"]);

  // The compatibility export is the same cold-aware resolution used by the existing creation forms.
  expect(thinkingLevelsForSelection(agent("antigravity", "acp"), undefined, [])).toEqual(["low", "medium", "high"]);

  // Ready models still obey only their real metadata: unsupported reasoning stays hidden,
  // while ACP-advertised effort ladders are preserved exactly.
  const silent = mkModel("antigravity", "plain", "Plain", { reasoning: false });
  expect(effectiveThinkingLevelsForSelection(agent("antigravity", "acp"), silent, [])).toEqual([]);
  const ladder = mkModel("antigravity", "neon", "Neon", { effortLevels: ["low", "high"] });
  expect(effectiveThinkingLevelsForSelection(agent("antigravity", "acp"), ladder, ["low", "medium", "high"])).toEqual(["low", "high"]);
});

test("reconcileThinkingLevel preserves valid picks and converges invalid ones smoothly", () => {
  expect(reconcileThinkingLevel("high", ["low", "medium", "high"])).toBe("high");
  expect(reconcileThinkingLevel("high", ["low", "medium"])).toBe("medium");
  expect(reconcileThinkingLevel(undefined, ["low", "high"], "high")).toBe("high");
  expect(reconcileThinkingLevel("high", ["off"])).toBeUndefined();
});

test("a cold engine shows clickable effort immediately, then reconciles it when the real catalog arrives", async () => {
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "claude", "devin", "antigravity"]),
    "harness.prewarmCatalogs": JSON.stringify({
      antigravity: {
        delayMs: 2400,
        catalog: {
          models: [mkModel("antigravity", "gemini-4-neon", "Gemini 4 Neon", { effortLevels: ["low", "medium"] })],
          thinkingLevels: ["low", "medium"],
        },
      },
    }),
  });
  await app.waitFor("text:What are we building?");
  await openBlankCreate(app);

  await app.waitFor("id:persona-engine-antigravity");
  await app.press("id:persona-engine-antigravity");
  await app.waitFor("id:persona-model-skeleton");

  // The bottom control is present during the cold skeleton, not only after prewarm.
  expect(app.count("id:persona-thinking-segmented")).toBe(1);
  expect(app.count("id:persona-thinking-low")).toBe(1);
  expect(app.count("id:persona-thinking-medium")).toBe(1);
  expect(app.count("id:persona-thinking-high")).toBe(1);

  await app.press("id:persona-thinking-high");
  await app.waitUntil(() => app.accessibility("id:persona-thinking-high")?.selected === true);

  // The real catalog advertises only low/medium, so the user's temporary high pick converges.
  await app.waitFor("id:persona-model-gemini-4-neon", { timeout: 6000 });
  await app.waitUntil(() => app.count("id:persona-thinking-high") === 0);
  expect(app.accessibility("id:persona-thinking-medium")?.selected).toBe(true);
  expect(app.count("id:persona-model-controls")).toBe(1);
}, 30000);

test("the cold-catalog timeout offers Reload and restarting the probe restores the skeleton", async () => {
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "antigravity"]),
  });
  await app.waitFor("text:What are we building?");
  await openBlankCreate(app);

  await app.waitFor("id:persona-engine-antigravity");
  await app.press("id:persona-engine-antigravity");
  await app.waitFor("id:persona-model-skeleton");
  expect(app.count("id:persona-thinking-segmented")).toBe(1);

  await app.waitFor("id:persona-model-fallback", { timeout: 11_000 });
  expect(app.count("id:persona-model-reload")).toBe(1);
  expect(app.count("id:persona-thinking-segmented")).toBe(1);

  await app.press("id:persona-model-reload");
  await app.waitFor("id:persona-model-skeleton", { timeout: 2000 });
  expect(app.count("id:persona-model-fallback")).toBe(0);
  expect(app.count("id:persona-thinking-segmented")).toBe(1);
}, 30000);

test("tabs mode hides the left rail and shows the single-engine header when N is 1", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi"]) });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);

  await app.waitFor("id:composer-run-engine-single");
  expect(app.count("id:composer-run-engine-rail")).toBe(0);
  expect(app.count("id:composer-run-engine-header >> text:Pi")).toBe(1);
  expect(app.count("id:composer-run-current-engine")).toBe(0);
  expect(app.count("id:composer-run-apply")).toBe(0);
  expect(Math.round(app.layout("id:composer-run-engine-panel")!.width)).toBe(300);
});

test("tabs mode renders a 48px icon-only left rail, headerless right pane, and constant-height footer when N is 4", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi", "claude", "codex", "devin"]) });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);

  await app.waitFor("id:composer-run-engine-rail");
  expect(app.count("id:composer-run-engine-single")).toBe(0);
  expect(app.count("id:composer-run-engine-header")).toBe(0);

  const panel = app.layout("id:composer-run-engine-panel")!;
  const rail = app.layout("id:composer-run-engine-rail")!;
  const list = app.layout("id:composer-run-model-list")!;
  const controls = app.layout("id:composer-run-model-controls")!;
  const currentBtn = app.layout("id:composer-run-current-engine")!;

  expect(Math.round(panel.width)).toBe(368);
  expect(Math.round(rail.width)).toBe(48);
  expect(Math.abs(rail.height - panel.height)).toBeLessThanOrEqual(1);
  expect(list.x).toBeGreaterThanOrEqual(rail.x + rail.width - 1);
  expect(controls.x).toBeGreaterThanOrEqual(rail.x + rail.width - 1);
  expect(app.count("id:composer-run-current-engine >> text:Using Pi")).toBe(1);
  expect(app.count("id:composer-run-apply")).toBe(0);

  for (const id of ["pi", "claude", "codex", "devin"]) {
    expect(app.count(`id:composer-run-engine-${id}`)).toBe(1);
    const btn = app.layout(`id:composer-run-engine-${id}`)!;
    expect(Math.round(btn.width)).toBe(36);
    expect(Math.round(btn.height)).toBe(36);
  }
  expect(app.accessibility("id:composer-run-engine-pi")?.selected).toBe(true);

  await app.press("id:composer-run-engine-claude");
  await app.waitUntil(() => app.accessibility("id:composer-run-engine-claude")?.selected === true);
  expect(app.count("id:composer-run-current-engine")).toBe(0);
  expect(app.count("id:composer-run-apply")).toBe(1);
  expect(app.count("id:composer-run-apply >> text:Switch to Claude Code")).toBe(1);
  expect(Math.round(app.layout("id:composer-run-apply")!.height)).toBe(Math.round(currentBtn.height));
});

test("tabs mode keeps the 48px rail bounded and directly clickable without overflow when N is 10", async () => {
  const ids = ["pi", "claude", "codex", "devin", "cursor", "opencode", "gemini", "copilot", "grok", "goose"];
  const app = await launch({ "harness.agents": JSON.stringify(ids) });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);

  await app.waitFor("id:composer-run-engine-rail");
  expect(app.count("id:composer-run-engine-single")).toBe(0);
  expect(app.count("id:composer-run-engine-header")).toBe(0);

  const panel = app.layout("id:composer-run-engine-panel")!;
  const rail = app.layout("id:composer-run-engine-rail")!;
  const controls = app.layout("id:composer-run-model-controls")!;
  expect(Math.round(rail.width)).toBe(48);
  expect(Math.abs(rail.height - panel.height)).toBeLessThanOrEqual(1);
  expect(controls.y + controls.height).toBeLessThanOrEqual(panel.y + panel.height + 1);
  for (const id of ids) expect(app.count(`id:composer-run-engine-${id}`)).toBe(1);

  await app.press("id:composer-run-engine-gemini");
  await app.waitUntil(() => app.accessibility("id:composer-run-engine-gemini")?.selected === true);
  expect(app.count("id:composer-run-apply >> text:Switch to Gemini CLI")).toBe(1);
  expect(Math.round(app.layout("id:composer-run-engine-rail")!.width)).toBe(48);
}, 30000);

test("PersonaRunPanel popover keeps 0pt height delta, 0pt y delta, and fixed rail icon coordinates across wildly different engines", async () => {
  const engineIds = ["pi", "devin", "qoder", "antigravity"];
  const app = await launch(
    {
      "harness.agents": JSON.stringify(engineIds),
      "harness.catalogs": JSON.stringify(diverseCatalogs()),
    },
    { width: 1180, height: 780 },
  );
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);
  await app.waitFor("id:composer-run-engine-rail");

  const trigger = app.layout("id:composer-engine")!;
  const initialPanel = app.layout("id:composer-run-engine-panel")!;
  const initialFooter = app.layout("id:composer-run-current-engine")!;
  const initialIconYs = Object.fromEntries(engineIds.map((id) => [id, app.layout(`id:composer-run-engine-${id}`)!.y]));

  expect(Math.round(initialPanel.height)).toBe(380);
  expect(initialPanel.y + initialPanel.height).toBeLessThanOrEqual(trigger.y);

  const assertRockSolid = (footerId: string) => {
    const panel = app.layout("id:composer-run-engine-panel")!;
    const rail = app.layout("id:composer-run-engine-rail")!;
    const footer = app.layout(footerId)!;
    expect(Math.round(panel.height - initialPanel.height)).toBe(0);
    expect(Math.round(panel.y - initialPanel.y)).toBe(0);
    expect(Math.round(rail.height - initialPanel.height)).toBe(0);
    expect(panel.y + panel.height).toBeLessThanOrEqual(trigger.y);
    expect(Math.round(footer.y - initialFooter.y)).toBe(0);
    for (const id of engineIds) {
      const icon = app.layout(`id:composer-run-engine-${id}`)!;
      expect(Math.round(icon.y - initialIconYs[id]!)).toBe(0);
    }
  };

  // 1. Devin: 24 models + Search + Effort + Speed
  await app.press("id:composer-run-engine-devin");
  await app.waitFor("id:composer-run-config-speed");
  expect(app.count("id:composer-run-model-search")).toBe(1);
  expect(app.count("id:composer-run-thinking-segmented")).toBe(1);
  assertRockSolid("id:composer-run-apply");

  // Search down to 0 matches inside Devin — height and y must still not budge.
  await app.type("id:composer-run-model-search", "no-such-model-xyz");
  await app.waitFor("text:No models match “no-such-model-xyz”.");
  assertRockSolid("id:composer-run-apply");

  // 2. Qoder: 2 models, no search, no effort, no speed
  await app.press("id:composer-run-engine-qoder");
  await app.waitFor("id:composer-run-model-qoder-lite");
  expect(app.count("id:composer-run-model-search")).toBe(0);
  expect(app.count("id:composer-run-thinking-segmented")).toBe(0);
  expect(app.count("id:composer-run-config-speed")).toBe(0);
  assertRockSolid("id:composer-run-apply");

  // 3. Antigravity: cold skeleton catalog + inferred effort
  await app.press("id:composer-run-engine-antigravity");
  await app.waitFor("id:composer-run-model-skeleton");
  assertRockSolid("id:composer-run-apply");

  // 4. Back to Pi: 16 models + Search + Effort (active engine footer)
  await app.press("id:composer-run-engine-pi");
  await app.waitFor("id:composer-run-current-engine");
  expect(app.count("id:composer-run-model-search")).toBe(1);
  expect(app.count("id:composer-run-thinking-segmented")).toBe(1);
  assertRockSolid("id:composer-run-current-engine");
}, 30000);

test("CreateSheet PersonaEnginePanel popover clamps cleanly in short windows and keeps 0pt height/y delta across engines", async () => {
  const engineIds = ["pi", "devin", "qoder"];
  const app = await launch(
    {
      "harness.agents": JSON.stringify(engineIds),
      "harness.catalogs": JSON.stringify(diverseCatalogs()),
    },
    { width: 1180, height: 480 },
  );
  await app.waitFor("text:What are we building?");
  await openBlankCreate(app);
  await app.waitFor("id:persona-engine-rail");

  const initialPanel = app.layout("id:persona-engine-panel")!;
  const initialIconYs = Object.fromEntries(engineIds.map((id) => [id, app.layout(`id:persona-engine-${id}`)!.y]));

  // Clamped to Math.min(380, Math.max(260, 480 - 140)) === 340 and stays inside viewport.
  expect(Math.round(initialPanel.height)).toBe(340);
  expect(initialPanel.y).toBeGreaterThanOrEqual(0);
  expect(initialPanel.y + initialPanel.height).toBeLessThanOrEqual(480);

  for (const id of ["devin", "qoder", "pi"] as const) {
    await app.press(`id:persona-engine-${id}`);
    await app.waitUntil(() => app.accessibility(`id:persona-engine-${id}`)?.selected === true);
    const panel = app.layout("id:persona-engine-panel")!;
    expect(Math.round(panel.height - initialPanel.height)).toBe(0);
    expect(Math.round(panel.y - initialPanel.y)).toBe(0);
    for (const iconId of engineIds) {
      const icon = app.layout(`id:persona-engine-${iconId}`)!;
      expect(Math.round(icon.y - initialIconYs[iconId]!)).toBe(0);
    }
  }
}, 30000);

test("single-engine popover stays rock-solid when filtering search or picking a non-reasoning model", async () => {
  const app = await launch(
    {
      "harness.agents": JSON.stringify(["pi"]),
      "harness.catalogs": JSON.stringify({ pi: diverseCatalogs().pi }),
    },
    { width: 1180, height: 780 },
  );
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);
  await app.waitFor("id:composer-run-engine-single");

  const initialPanel = app.layout("id:composer-run-engine-panel")!;
  expect(Math.round(initialPanel.width)).toBe(300);
  expect(Math.round(initialPanel.height)).toBe(320);

  await app.type("id:composer-run-model-search", "Plain Fast");
  await app.waitFor("id:composer-run-model-plain-fast");
  const afterSearch = app.layout("id:composer-run-engine-panel")!;
  expect(Math.round(afterSearch.height - initialPanel.height)).toBe(0);
  expect(Math.round(afterSearch.y - initialPanel.y)).toBe(0);

  await app.press("id:composer-run-model-plain-fast");
  await app.waitUntil(() => app.count("id:composer-run-thinking-segmented") === 0);
  const afterNonReasoning = app.layout("id:composer-run-engine-panel")!;
  expect(Math.round(afterNonReasoning.height - initialPanel.height)).toBe(0);
  expect(Math.round(afterNonReasoning.y - initialPanel.y)).toBe(0);
}, 30000);

test("AgentSettingsTab PersonaRunPanel popover keeps 0pt height/y delta and stays anchored without flipping", async () => {
  const engineIds = ["pi", "devin", "qoder"];
  const app = await launch(
    {
      "harness.agents": JSON.stringify(engineIds),
      "harness.catalogs": JSON.stringify(diverseCatalogs()),
    },
    { width: 1180, height: 860 },
  );
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:agent-settings-engine-trigger");
  await app.press("id:agent-settings-engine-trigger");
  await app.waitFor("id:agent-settings-run-engine-rail");

  const trigger = app.layout("id:agent-settings-engine-trigger")!;
  const initialPanel = app.layout("id:agent-settings-run-engine-panel")!;
  const initialBelow = initialPanel.y >= trigger.y + trigger.height;
  const initialIconYs = Object.fromEntries(engineIds.map((id) => [id, app.layout(`id:agent-settings-run-engine-${id}`)!.y]));

  expect(Math.round(initialPanel.height)).toBe(380);

  for (const id of ["devin", "qoder", "pi"] as const) {
    await app.press(`id:agent-settings-run-engine-${id}`);
    await app.waitUntil(() => app.accessibility(`id:agent-settings-run-engine-${id}`)?.selected === true);
    const panel = app.layout("id:agent-settings-run-engine-panel")!;
    expect(Math.round(panel.height - initialPanel.height)).toBe(0);
    expect(Math.round(panel.y - initialPanel.y)).toBe(0);
    expect(panel.y >= trigger.y + trigger.height).toBe(initialBelow);
    for (const iconId of engineIds) {
      const icon = app.layout(`id:agent-settings-run-engine-${iconId}`)!;
      expect(Math.round(icon.y - initialIconYs[iconId]!)).toBe(0);
    }
  }
}, 30000);

test("switching an extended model config option in RightInspector updates selection in place without collapsing layout", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "devin"]),
    "harness.catalogs": JSON.stringify(diverseCatalogs()),
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip_cfg",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: "/tmp/pip-persona",
        agentId: "devin",
        agentName: "Devin",
        driver: "devin",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: now - 60_000,
        lastActive: now - 60_000,
      },
    ]),
  });

  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:agent-settings-config-speed");

  const beforeBox = app.layout("id:agent-settings-config-speed")!;
  expect(app.accessibility("id:agent-settings-config-speed-standard")?.selected).toBe(true);
  expect(app.accessibility("id:agent-settings-config-speed-fast")?.selected).not.toBe(true);

  await app.press("id:agent-settings-config-speed-fast");
  await app.waitUntil(() => app.accessibility("id:agent-settings-config-speed-fast")?.selected === true);
  expect(app.accessibility("id:agent-settings-config-speed-standard")?.selected).not.toBe(true);

  const afterBox = app.layout("id:agent-settings-config-speed")!;
  expect(Math.round(afterBox.width - beforeBox.width)).toBe(0);
  expect(Math.round(afterBox.height - beforeBox.height)).toBe(0);
  expect(Math.round(afterBox.y - beforeBox.y)).toBe(0);

  await app.press("id:agent-settings-config-speed-standard");
  await app.waitUntil(() => app.accessibility("id:agent-settings-config-speed-standard")?.selected === true);
}, 30000);
