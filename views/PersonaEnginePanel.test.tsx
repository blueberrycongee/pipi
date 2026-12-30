import { expect, open, test } from "nsh/test";
import type { AgentDriver } from "../agents/types";
import { thinkingShortLabel } from "../lib/i18n";
import type { Model, ThinkingLevel } from "../pi/protocol";
import {
  effectiveThinkingLevelsForSelection,
  estimateSegmentTextPx,
  fitsSegmentedControl,
  reconcileThinkingLevel,
  segmentSlotTextPx,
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
      modelConfigs: [
        {
          id: "tier",
          name: "Service tier",
          type: "select" as const,
          currentValue: "standard",
          options: [
            { value: "standard", name: "Standard", description: "Default throughput" },
            { value: "priority", name: "Priority", description: "Lower latency" },
            { value: "flex", name: "Flex", description: "Lower cost" },
            { value: "batch", name: "Batch", description: "Async queue" },
          ],
        },
      ],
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

test("deterministic segment width formula fits 4 short labels at 13pt and degrades cleanly for 5+ levels, 4+ configs, or 16pt scale", () => {
  const controlW = 240;
  expect(segmentSlotTextPx(controlW, 4)).toBe(45);
  expect(Math.round(estimateSegmentTextPx("X-High", 1) * 10)).toBe(372);
  expect(fitsSegmentedControl(["Low", "Med", "High", "X-High"], 4, controlW, 1)).toBe(true);
  expect(fitsSegmentedControl(["Off", "Min", "Low", "Med", "High", "X-High"], 4, controlW, 1)).toBe(false);
  expect(fitsSegmentedControl(["Standard", "Fast"], 3, controlW, 1)).toBe(true);
  expect(fitsSegmentedControl(["Standard", "Priority", "Flex", "Fast"], 3, controlW, 1)).toBe(false);
  // At 16pt (scale = 16/13) with a 96px capped label (controlW = 228, slotPx = 42), X-High overflows and degrades.
  expect(fitsSegmentedControl(["Low", "Med", "High", "X-High"], 4, 228, 16 / 13)).toBe(false);
  // xhigh and max have distinct short labels so a 4-level ladder never collides.
  expect(thinkingShortLabel("xhigh")).not.toBe(thinkingShortLabel("max"));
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

  // The right effort rail is present during the cold skeleton, not only after prewarm.
  expect(app.count("id:persona-thinking-rail")).toBe(1);
  expect(app.count("id:persona-thinking-fader")).toBe(1);
  expect(app.count("id:persona-thinking-low")).toBe(1);
  expect(app.count("id:persona-thinking-medium")).toBe(1);
  expect(app.count("id:persona-thinking-high")).toBe(1);

  await app.press("id:persona-thinking-high");
  await app.waitUntil(() => app.accessibility("id:persona-thinking-high")?.selected === true);

  // The real catalog advertises only low/medium, so the user's temporary high pick converges.
  await app.waitFor("id:persona-model-gemini-4-neon", { timeout: 6000 });
  await app.waitUntil(() => app.count("id:persona-thinking-high") === 0);
  expect(app.accessibility("id:persona-thinking-medium")?.selected).toBe(true);
  // With Effort on the right rail and no modelConfigs, the bottom dock stays unmounted.
  expect(app.count("id:persona-model-controls")).toBe(0);
}, 30000);

test("browsing Codex replaces its default placeholder with discovered models before switching engines", async () => {
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "codex"]),
    "harness.prewarmCatalogs": JSON.stringify({
      codex: { catalog: { models: makeModels("codex", 2), thinkingLevels: ["low", "high"] } },
    }),
  });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);
  await app.press("id:composer-run-engine-codex");
  await app.waitFor("id:composer-run-model-codex-model-1");
  expect(app.count("id:composer-run-model-codex-model-2")).toBe(1);
  expect(app.count("id:composer-run-model-default")).toBe(0);
  expect(app.count("id:composer-run-apply >> text:Switch to Codex")).toBe(1);
});

test("the cold-catalog timeout offers Reload and restarting the probe restores the skeleton", async () => {
  const app = await launch({
    "harness.agents": JSON.stringify(["pi", "antigravity"]),
  });
  await app.waitFor("text:What are we building?");
  await openBlankCreate(app);

  await app.waitFor("id:persona-engine-antigravity");
  await app.press("id:persona-engine-antigravity");
  await app.waitFor("id:persona-model-skeleton");
  expect(app.count("id:persona-thinking-fader")).toBe(1);

  await app.waitFor("id:persona-model-fallback", { timeout: 11_000 });
  expect(app.count("id:persona-model-reload")).toBe(1);
  expect(app.count("id:persona-thinking-fader")).toBe(1);

  await app.press("id:persona-model-reload");
  await app.waitFor("id:persona-model-skeleton", { timeout: 2000 });
  expect(app.count("id:persona-model-fallback")).toBe(0);
  expect(app.count("id:persona-thinking-fader")).toBe(1);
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
  expect(Math.round(app.layout("id:composer-run-engine-panel")!.width)).toBe(348);
  expect(Math.round(app.layout("id:composer-run-engine-panel")!.height)).toBe(396);
});

test("tabs mode renders a 48px icon-only left rail with active bar, light context header, and no dead same-engine footer when N is 4", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi", "claude", "codex", "devin"]) });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);

  await app.waitFor("id:composer-run-engine-rail");
  expect(app.count("id:composer-run-engine-single")).toBe(0);
  expect(app.count("id:composer-run-engine-header")).toBe(1);
  expect(app.count("id:composer-run-engine-header >> text:Pi")).toBe(1);
  expect(app.count("id:composer-run-current-engine")).toBe(1);
  expect(app.count("id:composer-run-current-engine >> text:Current")).toBe(1);
  expect(app.count("id:composer-run-apply")).toBe(0);
  expect(app.count("id:composer-run-engine-active-indicator")).toBe(1);

  const panel = app.layout("id:composer-run-engine-panel")!;
  const rail = app.layout("id:composer-run-engine-rail")!;
  const effortRail = app.layout("id:composer-run-thinking-rail")!;
  const list = app.layout("id:composer-run-model-list")!;
  const activeBar = app.layout("id:composer-run-engine-active-indicator")!;
  const piBtn = app.layout("id:composer-run-engine-pi")!;

  expect(Math.round(panel.width)).toBe(420);
  expect(Math.round(panel.height)).toBe(452);
  expect(Math.round(rail.width)).toBe(48);
  expect(Math.round(effortRail.width)).toBe(48);
  expect(Math.abs(rail.height - panel.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(effortRail.height - panel.height)).toBeLessThanOrEqual(1);
  expect(list.x).toBeGreaterThanOrEqual(rail.x + rail.width - 1);
  expect(effortRail.x).toBeGreaterThanOrEqual(list.x + list.width - 1);
  // Effort lives on the symmetric right rail, so with no modelConfigs the bottom dock is omitted.
  expect(app.count("id:composer-run-model-controls")).toBe(0);
  expect(app.count("id:composer-run-thinking-fader")).toBe(1);
  // Active indicator bar sits outside and to the left of the engine button without overlapping it.
  expect(activeBar.x + activeBar.width).toBeLessThanOrEqual(piBtn.x);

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
  expect(app.count("id:composer-run-engine-active-indicator")).toBe(1);
  expect(app.count("id:composer-run-apply")).toBe(1);
  expect(app.count("id:composer-run-apply >> text:Switch to Claude Code")).toBe(1);
  expect(Math.round(app.layout("id:composer-run-engine-panel")!.height)).toBe(Math.round(panel.height));
});

test("tabs mode keeps the 48px rail bounded and directly clickable without overflow when N is 10", async () => {
  const ids = ["pi", "claude", "codex", "devin", "cursor", "opencode", "gemini", "copilot", "grok", "goose"];
  const app = await launch({ "harness.agents": JSON.stringify(ids) });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);

  await app.waitFor("id:composer-run-engine-rail");
  expect(app.count("id:composer-run-engine-single")).toBe(0);
  expect(app.count("id:composer-run-engine-header")).toBe(1);

  const panel = app.layout("id:composer-run-engine-panel")!;
  const rail = app.layout("id:composer-run-engine-rail")!;
  const effortRail = app.layout("id:composer-run-thinking-rail")!;
  expect(Math.round(rail.width)).toBe(48);
  expect(Math.round(effortRail.width)).toBe(48);
  expect(Math.abs(rail.height - panel.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(effortRail.height - panel.height)).toBeLessThanOrEqual(1);
  expect(app.count("id:composer-run-thinking-fader")).toBe(1);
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
    { width: 1180, height: 920 },
  );
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);
  await app.waitFor("id:composer-run-engine-rail");

  const trigger = app.layout("id:composer-engine")!;
  const initialPanel = app.layout("id:composer-run-engine-panel")!;
  const initialIconYs = Object.fromEntries(engineIds.map((id) => [id, app.layout(`id:composer-run-engine-${id}`)!.y]));

  expect(Math.round(initialPanel.width)).toBe(420);
  expect(Math.round(initialPanel.height)).toBe(452);
  expect(initialPanel.y + initialPanel.height).toBeLessThanOrEqual(trigger.y);
  // Active Pi with >8 models merges search at the top (no duplicate header), mounts right effort rail, and exposes 4-option tier trigger.
  expect(app.count("id:composer-run-model-search")).toBe(1);
  expect(app.count("id:composer-run-engine-header")).toBe(0);
  expect(app.count("id:composer-run-apply")).toBe(0);
  expect(app.count("id:composer-run-thinking-rail")).toBe(1);
  expect(app.count("id:composer-run-thinking-fader")).toBe(1);
  expect(app.count("id:composer-run-thinking-minimal")).toBe(1);
  expect(app.count("id:composer-run-config-tier-trigger")).toBe(1);

  const assertRockSolid = () => {
    const panel = app.layout("id:composer-run-engine-panel")!;
    const rail = app.layout("id:composer-run-engine-rail")!;
    const effortRail = app.layout("id:composer-run-thinking-rail")!;
    expect(Math.round(panel.width - initialPanel.width)).toBe(0);
    expect(Math.round(panel.height - initialPanel.height)).toBe(0);
    expect(Math.round(panel.y - initialPanel.y)).toBe(0);
    expect(Math.round(rail.height - initialPanel.height)).toBe(0);
    expect(Math.round(effortRail.width)).toBe(48);
    expect(Math.round(effortRail.height - initialPanel.height)).toBe(0);
    expect(panel.y + panel.height).toBeLessThanOrEqual(trigger.y);
    for (const id of engineIds) {
      const icon = app.layout(`id:composer-run-engine-${id}`)!;
      expect(Math.round(icon.y - initialIconYs[id]!)).toBe(0);
    }
  };

  // 1. Devin: 24 models + Search + Right-rail Effort + single-row Speed + cross-engine Apply bar inside middle pane
  await app.press("id:composer-run-engine-devin");
  await app.waitFor("id:composer-run-config-speed");
  expect(app.count("id:composer-run-model-search")).toBe(1);
  expect(app.count("id:composer-run-engine-header")).toBe(0);
  expect(app.count("id:composer-run-thinking-fader")).toBe(1);
  expect(app.accessibility("id:composer-run-thinking-fader")?.disabled).not.toBe(true);
  expect(app.count("id:composer-run-apply")).toBe(1);
  // Speed stays on a single inline row inside the 324px middle pane (INLINE_DOCK_MIN_WIDTH = 312).
  expect(Math.round(app.layout("id:composer-run-model-controls")!.height)).toBeLessThanOrEqual(52);
  assertRockSolid();

  // Search down to 0 matches inside Devin — height and y must still not budge.
  await app.type("id:composer-run-model-search", "no-such-model-xyz");
  await app.waitFor("text:No models match “no-such-model-xyz”.");
  assertRockSolid();

  // 2. Qoder: 2 non-reasoning models -> right effort rail stays mounted in muted disabled state with em-dash label, 0pt jump
  await app.press("id:composer-run-engine-qoder");
  await app.waitFor("id:composer-run-model-qoder-lite");
  expect(app.count("id:composer-run-engine-header")).toBe(1);
  expect(app.count("id:composer-run-model-search")).toBe(0);
  expect(app.count("id:composer-run-thinking-rail")).toBe(1);
  expect(app.accessibility("id:composer-run-thinking-fader")?.disabled).toBe(true);
  expect(app.count("id:composer-run-thinking-rail >> text:—")).toBe(1);
  expect(app.count("id:composer-run-config-speed")).toBe(0);
  expect(app.count("id:composer-run-apply")).toBe(1);
  assertRockSolid();

  // 3. Antigravity: cold skeleton catalog + inferred effort on right rail
  await app.press("id:composer-run-engine-antigravity");
  await app.waitFor("id:composer-run-model-skeleton");
  expect(app.accessibility("id:composer-run-thinking-fader")?.disabled).not.toBe(true);
  expect(app.count("id:composer-run-apply")).toBe(1);
  assertRockSolid();

  // 4. Back to Pi: direct 6-level effort fader on right rail + 4-option modelConfig in-pane picker overlay
  await app.press("id:composer-run-engine-pi");
  await app.waitUntil(() => app.count("id:composer-run-apply") === 0);
  expect(app.count("id:composer-run-model-search")).toBe(1);
  expect(app.count("id:composer-run-thinking-high")).toBe(1);
  await app.press("id:composer-run-thinking-high");
  await app.waitUntil(() => app.accessibility("id:composer-run-thinking-high")?.selected === true);
  assertRockSolid();

  // Opening the 4-option modelConfig in-pane picker overlay covers only the middle pane, never closes the outer popover,
  // keeps 0pt height/y delta, and returns cleanly after selecting an option or pressing Escape.
  await app.press("id:composer-run-config-tier-trigger");
  await app.waitFor("id:composer-run-picker-overlay");
  assertRockSolid();
  expect(app.count("id:composer-run-picker-back")).toBe(1);
  expect(app.count("id:composer-run-config-tier-priority")).toBe(1);
  await app.press("id:composer-run-config-tier-priority");
  await app.waitUntil(() => app.count("id:composer-run-picker-overlay") === 0);
  expect(app.count("id:composer-run-engine-panel")).toBe(1);
  expect(app.count("id:composer-run-config-tier-trigger >> text:Priority")).toBe(1);
  assertRockSolid();

  // Escape exits the in-pane picker first without dismissing the outer popover.
  await app.press("id:composer-run-config-tier-trigger");
  await app.waitFor("id:composer-run-picker-overlay");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer-run-picker-overlay") === 0);
  expect(app.count("id:composer-run-engine-panel")).toBe(1);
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

  // Clamped to Math.min(436, Math.max(260, Math.min(480 - 180, Math.floor(480 * 0.53)))) === 260 and stays inside viewport.
  expect(Math.round(initialPanel.height)).toBe(260);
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
  expect(Math.round(initialPanel.width)).toBe(348);
  expect(Math.round(initialPanel.height)).toBe(396);

  await app.type("id:composer-run-model-search", "Plain Fast");
  await app.waitFor("id:composer-run-model-plain-fast");
  const afterSearch = app.layout("id:composer-run-engine-panel")!;
  expect(Math.round(afterSearch.height - initialPanel.height)).toBe(0);
  expect(Math.round(afterSearch.y - initialPanel.y)).toBe(0);

  await app.press("id:composer-run-model-plain-fast");
  await app.waitUntil(() => app.count("id:composer-run-thinking-fader") === 0);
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

  expect(Math.round(initialPanel.width)).toBe(420);
  expect(Math.round(initialPanel.height)).toBe(452);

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
