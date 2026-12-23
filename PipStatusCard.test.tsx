import { expect, open, test, type App } from "nsh/test";

type ScenarioId = "long-thinking" | "extreme-thinking" | "tool-detail" | "short-pip" | "long-idle";

const launchStage = (scenario: ScenarioId, colorScheme: "light" | "dark" = "light") =>
  open("./dev/PipStatusCardStage.tsx", {
    width: 560,
    height: 320,
    platform: "macos",
    locale: "zh-CN",
    colorScheme,
    clock: {},
    storage: { "stage.scenario": scenario },
  });

function assertInsideCard(app: App, testID: string, card: { x: number; y: number; width: number; height: number }) {
  const box = app.layout(`id:${testID}`);
  expect(box).toBeDefined();
  expect(box!.width).toBeGreaterThan(0);
  expect(box!.height).toBeGreaterThan(0);
  expect(box!.x).toBeGreaterThanOrEqual(card.x - 0.5);
  expect(box!.x + box!.width).toBeLessThanOrEqual(card.x + card.width + 0.5);
  expect(box!.y).toBeGreaterThanOrEqual(card.y - 0.5);
  expect(box!.y + box!.height).toBeLessThanOrEqual(card.y + card.height + 0.5);
  return box!;
}

async function openCard(app: App) {
  await app.waitFor("id:stage-status-trigger");
  await app.press("id:stage-status-trigger");
  await app.waitFor("id:pip-status-card");
  await app.wait(220);
  return app.layout("id:pip-status-card")!;
}

test("long active persona name keeps elapsed time inside the card and renders headline clearly without an orphan dot", async () => {
  const app = await launchStage("long-thinking");
  const card = await openCard(app);

  const avatar = assertInsideCard(app, "pip-status-avatar", card);
  const name = assertInsideCard(app, "pip-status-name", card);
  const elapsed = assertInsideCard(app, "pip-status-elapsed", card);
  const dot = assertInsideCard(app, "pip-status-dot", card);
  const headline = assertInsideCard(app, "pip-status-headline", card);

  expect(name.x + name.width).toBeLessThanOrEqual(elapsed.x + 0.5);
  expect(headline.width).toBeGreaterThan(32);
  expect(headline.y).toBeGreaterThanOrEqual(name.y + name.height - 2);
  expect(Math.abs((dot.x + dot.width / 2) - (avatar.x + avatar.width / 2))).toBeLessThanOrEqual(1.5);
  expect(app.count("id:pip-status-card >> text:公司官网架构师 · Neon")).toBe(1);
  expect(app.count("id:pip-status-card >> text:正在思考")).toBe(1);
  expect(app.count("id:pip-status-card >> text:13m 46s")).toBe(1);
  expect(app.texts().filter((t) => t === "·")).toHaveLength(0);
});

test("extreme 40+ character persona name truncates gracefully without pushing elapsed time past the card border", async () => {
  const app = await launchStage("extreme-thinking");
  const card = await openCard(app);

  assertInsideCard(app, "pip-status-avatar", card);
  const name = assertInsideCard(app, "pip-status-name", card);
  const elapsed = assertInsideCard(app, "pip-status-elapsed", card);
  assertInsideCard(app, "pip-status-dot", card);
  const headline = assertInsideCard(app, "pip-status-headline", card);

  expect(name.x + name.width).toBeLessThanOrEqual(elapsed.x + 0.5);
  expect(elapsed.width).toBeGreaterThan(30);
  expect(headline.width).toBeGreaterThan(32);
});

test("short persona name renders balanced header and status rows inside the card", async () => {
  const app = await launchStage("short-pip");
  const card = await openCard(app);

  assertInsideCard(app, "pip-status-avatar", card);
  const name = assertInsideCard(app, "pip-status-name", card);
  const elapsed = assertInsideCard(app, "pip-status-elapsed", card);
  assertInsideCard(app, "pip-status-dot", card);
  const headline = assertInsideCard(app, "pip-status-headline", card);

  expect(name.x + name.width).toBeLessThanOrEqual(elapsed.x + 0.5);
  expect(headline.width).toBeGreaterThan(32);
  expect(app.count("id:pip-status-card >> text:Pip")).toBe(1);
  expect(app.count("id:pip-status-card >> text:正在思考")).toBe(1);
});

test("tool-running state keeps headline and long detail aligned and truncated inside the card", async () => {
  const app = await launchStage("tool-detail");
  const card = await openCard(app);

  assertInsideCard(app, "pip-status-avatar", card);
  const name = assertInsideCard(app, "pip-status-name", card);
  const elapsed = assertInsideCard(app, "pip-status-elapsed", card);
  assertInsideCard(app, "pip-status-dot", card);
  const headline = assertInsideCard(app, "pip-status-headline", card);
  const detail = assertInsideCard(app, "pip-status-detail", card);

  expect(name.x + name.width).toBeLessThanOrEqual(elapsed.x + 0.5);
  expect(Math.abs(headline.x - name.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(detail.x - name.x)).toBeLessThanOrEqual(1);
  expect(detail.height).toBeLessThanOrEqual(18);
  expect(app.count("id:pip-status-card >> text:正在处理")).toBe(1);
});

test("long idle persona card aligns message time, turn summary, process toggle, and engine caption without overflow", async () => {
  const app = await launchStage("long-idle");
  const card = await openCard(app);

  assertInsideCard(app, "pip-status-avatar", card);
  const name = assertInsideCard(app, "pip-status-name", card);
  const time = assertInsideCard(app, "pip-status-time", card);
  assertInsideCard(app, "pip-status-turn-summary", card);
  const toggle = assertInsideCard(app, "pip-process-toggle", card);
  assertInsideCard(app, "pip-status-engine", card);

  expect(name.x + name.width).toBeLessThanOrEqual(time.x + 0.5);
  expect(app.count("id:pip-status-card >> text:查看过程")).toBe(1);

  await app.press("id:pip-process-toggle");
  await app.waitFor("id:pip-status-card >> text:收起过程");
  const updatedCard = app.layout("id:pip-status-card")!;
  assertInsideCard(app, "pip-process-toggle", updatedCard);
  expect(toggle.width).toBeGreaterThan(40);
});
