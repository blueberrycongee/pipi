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
