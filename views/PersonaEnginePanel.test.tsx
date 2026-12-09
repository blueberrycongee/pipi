import { expect, open, test } from "nsh/test";
import type { AgentDriver } from "../agents/types";
import type { Model, ThinkingLevel } from "../pi/protocol";
import {
  effectiveThinkingLevelsForSelection,
  reconcileThinkingLevel,
  thinkingLevelsForSelection,
} from "./PersonaEnginePanel";

// Focused headless coverage for the shared engine panel: cold effort inference,
// prewarm recovery, and the three anti-overflow engine-selector modes.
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

const launch = (storage: Record<string, string> = {}) =>
  open("../Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "multi", ...storage },
  });

async function openBlankCreate(app: any) {
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");
  await app.press("id:persona-engine-row");
  await app.waitFor("id:persona-engine-subview");
}

async function openWelcomeRunPanel(app: any) {
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-welcome-engine");
  await app.press("id:persona-welcome-engine");
  await app.waitFor("id:persona-run-engine-panel");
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

test("EngineSelectorBar renders the quiet 32px single-engine badge when N is 1", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi"]) });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);

  await app.waitFor("id:persona-run-engine-single");
  expect(app.count("id:persona-run-engine-pills")).toBe(0);
  expect(app.count("id:persona-run-engine-picker-toggle")).toBe(0);
  expect(Math.round(app.layout("id:persona-run-engine-single")!.height)).toBe(32);
});

test("EngineSelectorBar renders direct wrap pills when N is 4", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi", "claude", "codex", "devin"]) });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);

  await app.waitFor("id:persona-run-engine-pills");
  expect(app.count("id:persona-run-engine-single")).toBe(0);
  expect(app.count("id:persona-run-engine-picker-toggle")).toBe(0);
  for (const id of ["pi", "claude", "codex", "devin"]) {
    expect(app.count(`id:persona-run-engine-${id}`)).toBe(1);
    expect(Math.round(app.layout(`id:persona-run-engine-${id}`)!.height)).toBe(28);
  }
  expect(app.layout("id:persona-run-engine-pills")!.height).toBeLessThanOrEqual(64);
});

test("EngineSelectorBar stays constant-height when N is 10, and its searchable grid picks without overflow", async () => {
  const ids = ["pi", "claude", "codex", "devin", "cursor", "opencode", "gemini", "copilot", "grok", "goose"];
  const app = await launch({ "harness.agents": JSON.stringify(ids) });
  await app.waitFor("text:What are we building?");
  await openWelcomeRunPanel(app);

  await app.waitFor("id:persona-run-engine-picker-toggle");
  expect(app.count("id:persona-run-engine-single")).toBe(0);
  expect(app.count("id:persona-run-engine-pills")).toBe(0);
  expect(Math.round(app.layout("id:persona-run-engine-picker-toggle")!.height)).toBe(36);
  expect(app.count("id:persona-run-engine-picker-toggle >> text:10 engines")).toBe(1);

  await app.press("id:persona-run-engine-picker-toggle");
  await app.waitFor("id:persona-run-engine-picker-grid");
  for (const id of ids) expect(app.count(`id:persona-run-engine-option-${id}`)).toBe(1);

  const panel = app.layout("id:persona-run-engine-panel")!;
  const grid = app.layout("id:persona-run-engine-picker-grid")!;
  const controls = app.layout("id:persona-run-model-controls")!;
  expect(grid.height).toBeLessThanOrEqual(272);
  expect(grid.y + grid.height).toBeLessThanOrEqual(controls.y + 1);
  expect(controls.y + controls.height).toBeLessThanOrEqual(panel.y + panel.height + 1);

  await app.type("id:persona-run-engine-search", "zzzz");
  await app.waitFor("id:persona-run-engine-grid-empty");
  expect(app.count("id:persona-run-engine-option-pi")).toBe(0);
  expect(app.count("id:persona-run-engine-option-gemini")).toBe(0);
  await app.press("id:persona-run-engine-search-clear");
  await app.waitUntil(() => app.count("id:persona-run-engine-option-pi") === 1);

  await app.type("id:persona-run-engine-search", "gem");
  await app.waitUntil(() => app.count("id:persona-run-engine-option-gemini") === 1 && app.count("id:persona-run-engine-option-pi") === 0);
  await app.press("id:persona-run-engine-option-gemini");

  await app.waitUntil(() => app.count("id:persona-run-engine-picker-grid") === 0);
  expect(app.count("id:persona-run-engine-picker-toggle >> text:Gemini CLI")).toBe(1);
  expect(app.count("id:persona-run-apply")).toBe(1);
  expect(Math.round(app.layout("id:persona-run-engine-picker-toggle")!.height)).toBe(36);
}, 30000);
