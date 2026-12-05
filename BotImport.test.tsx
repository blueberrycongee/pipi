import { expect, open, test } from "nsh/test";

// The second way into an import: the Super Agents `+` dialog and the command
// palette, with the bots this Mac already had. What a re-run does (greyed, no
// duplicate), what a failing bot does (one quiet line, the others land), and
// what an empty scan says.
//
//   nsh test BotImport.test.tsx

const OPENCLAW_BOT = {
  key: "openclaw:workspace",
  source: "openclaw",
  sourceLabel: "OpenClaw",
  sourceId: "workspace",
  sourceDisplayPath: "~/.openclaw/workspace",
  name: "Codex",
  description: "AI companion · Focused, curious, warm",
  rawIdentity: "# IDENTITY.md\n\n- **Creature:** AI companion\n",
  rawSoul: "# SOUL.md - Who You Are\n\nBe genuinely helpful, not performatively helpful.\n",
  rawUser: "# USER.md\n\n- **Timezone:** Asia/Shanghai\n",
  rawMemory: "No long-term memories recorded yet.\n",
  modelHint: "codex-cli/gpt-5.4",
  memoryItemCount: 1,
};

const HERMES_BOT = {
  key: "hermes:default",
  source: "hermes",
  sourceLabel: "Hermes",
  sourceId: "default",
  sourceDisplayPath: "~/.hermes",
  name: "Hermes Agent",
  description: "An intelligent AI assistant created by Nous Research.",
  rawSoul: "You are Hermes Agent, an intelligent AI assistant created by Nous Research.",
  rawUser: "User works on Hermes internals.\n§\nUser prefers Chinese plain-language explanations.\n",
  memoryItemCount: 2,
  engineHint: "openai-codex",
  modelHint: "gpt-5.5",
};

const launch = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", ...storage },
  });

/** Opens the creation dialog and switches it to the import view. */
async function openImport(app: any) {
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:persona-create-form");
  await app.press("id:persona-create-import");
  await app.waitFor("id:persona-import-form");
}

test("the creation dialog imports the bots on this Mac, and a second visit shows them as imported", async () => {
  const app = await launch({ "harness.discoveredBots": JSON.stringify([OPENCLAW_BOT, HERMES_BOT]) });
  await openImport(app);
  await app.waitFor("id:persona-import-openclaw-workspace");
  await app.waitFor("id:persona-import-hermes-default");
  expect(app.texts()).toContain("2 found");
  expect(app.texts()).toContain("Import 2");

  await app.press("id:persona-import-submit");
  await app.waitUntil(() => app.count("id:persona-import-form") === 0);
  // Both arrive as Super Agents of their own, beside the untouched default Pip.
  await app.waitFor("text:Codex");
  await app.waitFor("text:Hermes Agent");
  await app.waitFor("text:Pip");

  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:persona-create-form");
  await app.press("id:persona-create-import");
  await app.waitFor("id:persona-import-form");
  await app.waitUntil(() => app.texts().filter((text) => text === "Imported").length === 2);
  // Nothing is selectable any more: both toggles are disabled and the button
  // reads plain "Import" instead of a count.
  expect(app.texts()).toContain("Import");
  expect(app.enabled("id:persona-import-openclaw-workspace")).toBe(false);
  expect(app.enabled("id:persona-import-hermes-default")).toBe(false);
});

test("one failing bot is one quiet toast; the others still land and the failed one stays importable", async () => {
  const app = await launch({
    "harness.discoveredBots": JSON.stringify([OPENCLAW_BOT, HERMES_BOT]),
    "harness.botImportFailIds": JSON.stringify(["hermes:default"]),
  });
  await openImport(app);
  await app.waitFor("id:persona-import-openclaw-workspace");
  await app.press("id:persona-import-submit");
  // The one failure is said the moment it happens, while the import still runs.
  await app.waitUntil(() => app.texts().some((text) => text.includes("could not be imported")), { timeout: 5000 });
  await app.waitUntil(() => app.count("id:persona-import-form") === 0);

  // The failure rolled nothing back: Codex is imported, Hermes is not.
  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:persona-create-form");
  await app.press("id:persona-create-import");
  await app.waitFor("id:persona-import-form");
  await app.waitUntil(() => app.texts().filter((text) => text === "Imported").length === 1);
  // The bot that failed is the one still offerable, ticked by default.
  await app.waitFor("text:Import 1");
  expect(app.enabled("id:persona-import-hermes-default")).toBe(true);
  await app.press("id:persona-import-hermes-default");
  await app.waitFor("text:Import");
  await app.press("id:persona-import-hermes-default");
  await app.waitFor("text:Import 1");
});

test("the command palette opens the import view directly", async () => {
  const app = await launch({ "harness.discoveredBots": JSON.stringify([HERMES_BOT]) });
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "import");
  await app.waitFor("text:Import Super Agents from this Mac");
  await app.press("text:Import Super Agents from this Mac");
  await app.waitFor("id:persona-import-form");
  await app.waitFor("id:persona-import-hermes-default");
  await app.press("id:persona-import-create-by-hand");
  await app.waitFor("id:persona-create-form");
});

test("a machine with no bots says so quietly and offers the way back", async () => {
  const app = await launch();
  await openImport(app);
  await app.waitFor("id:persona-import-empty");
  expect(app.texts()).toContain("No bots to bring over on this Mac yet. pipi looks in OpenClaw, Hermes, Claude Code, OpenCode, Cursor and Codex.");
  await app.press("id:persona-import-create-by-hand");
  await app.waitFor("id:persona-create-form");
});

/** Eight bots across every source the scan reads. */
const MANY_BOTS = [
  ["openclaw", "OpenClaw", "Codex"],
  ["hermes", "Hermes", "Hermes Agent"],
  ["claude-code", "Claude Code", "Reviewer"],
  ["cursor", "Cursor", "Frontend Buddy"],
  ["codex", "Codex", "Release Captain"],
  ["opencode", "OpenCode", "Data Wrangler"],
  ["openclaw", "OpenClaw", "Researcher"],
  ["hermes", "Hermes", "Night Owl"],
].map(([source, sourceLabel, name], index) => ({
  key: `${source}:bot${index}`,
  source,
  sourceLabel,
  sourceId: `bot${index}`,
  sourceDisplayPath: `~/.${source}/bot${index}`,
  name,
  description: "A long description that the tile never shows.",
  rawSoul: `You are ${name}.`,
  memoryItemCount: 1,
}));

test("eight bots in the guide sit three across in a bounded grid that never pushes the main button off the window", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.onboarding": "true", "harness.discoveredBots": JSON.stringify(MANY_BOTS) },
  });
  await app.waitFor("id:onboarding-root");
  await app.waitUntil(() => app.count("id:onboarding-step-dot") + app.count("id:onboarding-step-active") === 5, { timeout: 5000 });
  for (let i = 0; i < 4; i++) await app.press("id:onboarding-continue");
  await app.waitFor("text:Bring your bots along");
  // The scan's default ticks the first three; "Select all" takes the rest.
  await app.waitFor("text:Import 3 and start");
  expect(app.texts()).toContain("8 found");
  expect(app.texts()).not.toContain("A long description that the tile never shows.");

  const tile = (index: number) => app.layout(`id:onboarding-import-${MANY_BOTS[index].source}-bot${index}`)!;
  // Three to a row: the first three share a top, the fourth starts the next row under the first.
  expect(Math.abs(tile(1).y - tile(0).y)).toBeLessThan(1);
  expect(Math.abs(tile(2).y - tile(0).y)).toBeLessThan(1);
  expect(tile(3).y).toBeGreaterThan(tile(0).y + tile(0).height - 1);
  expect(Math.abs(tile(3).x - tile(0).x)).toBeLessThan(1);
  expect(tile(1).x).toBeGreaterThan(tile(0).x + tile(0).width - 1);
  // The short last row keeps the columns: its tiles are as wide as the full rows'.
  expect(Math.abs(tile(6).width - tile(0).width)).toBeLessThan(2);
  expect(Math.abs(tile(7).x - tile(1).x)).toBeLessThan(2);

  // The grid is bounded, and the guide's buttons stay inside the window.
  expect(app.layout("id:onboarding-import-grid")!.height).toBeLessThanOrEqual(296);
  const main = app.layout("id:onboarding-continue")!;
  expect(main.y + main.height).toBeLessThanOrEqual(780);
  const notNow = app.layout("id:onboarding-import-not-now")!;
  expect(notNow.y + notNow.height).toBeLessThanOrEqual(780);

  // A press anywhere on a tile is its switch; "Select all" and "Clear all" take the lot.
  await app.press("id:onboarding-import-cursor-bot3");
  await app.waitFor("text:Import 4 and start");
  await app.press("id:onboarding-import-select-all");
  await app.waitFor("text:Import 8 and start");
  await app.press("id:onboarding-import-select-all");
  await app.waitFor("text:Select all");
  await app.waitFor("text:Start using pipi");
});

test("two bots in the guide pair up side by side, and one sits alone in the middle", async () => {
  const guide = async (bots: unknown[]) => {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      storage: { "harness.scenario": "welcome", "harness.onboarding": "true", "harness.discoveredBots": JSON.stringify(bots) },
    });
    await app.waitFor("id:onboarding-root");
    await app.waitUntil(() => app.count("id:onboarding-step-dot") + app.count("id:onboarding-step-active") === 5, { timeout: 5000 });
    for (let i = 0; i < 4; i++) await app.press("id:onboarding-continue");
    await app.waitFor("text:Bring your bots along");
    return app;
  };
  const pair = await guide([OPENCLAW_BOT, HERMES_BOT]);
  await pair.waitFor("id:onboarding-import-hermes-default");
  const a = pair.layout("id:onboarding-import-openclaw-workspace")!;
  const b = pair.layout("id:onboarding-import-hermes-default")!;
  expect(Math.abs(a.y - b.y)).toBeLessThan(1);
  expect(Math.abs(a.width - b.width)).toBeLessThan(2);

  const alone = await guide([HERMES_BOT]);
  await alone.waitFor("id:onboarding-import-hermes-default");
  const grid = alone.layout("id:onboarding-import-grid")!;
  const only = alone.layout("id:onboarding-import-hermes-default")!;
  expect(Math.abs(only.x + only.width / 2 - (grid.x + grid.width / 2))).toBeLessThan(2);
  expect(only.width).toBeLessThan(grid.width / 2);
});
