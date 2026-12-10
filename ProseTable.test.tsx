import { expect, open, test } from "nsh/test";
import { TextView } from "nsh/base";
import { tableColumnSpecs } from "./views/Prose";

const USER_PERF_TABLE = [
  "| M | Strategy | Params | CAGR | Daily SR | Hourly SR | MaxDD | AnnTO |",
  "| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
  "| **11** | `funding_carry_voladj_v3` | 3 | **38.92%** | **1.53** | 1.62 | -26.42% | 73.6 |",
  "| **12** | `cs_idio_momentum_v1` | 4 | **51.77%** | **1.72** | 1.95 | -21.38% | 106.1 |",
  "| **13** | `cs_efficiency_whale_v1` | 3 | **38.07%** | **1.49** | 1.61 | **-18.75%** | 83.3 |",
  "| **14** | `multi_alpha_orthog_v1` | 4 | **65.00%** | **2.13** | 2.29 | -20.54% | 90.8 |",
].join("\n");

test("tableColumnSpecs assigns compact widths to short numeric columns, generous width to code identifiers, and caps long prose", () => {
  const perfDoc = TextView.parse(USER_PERF_TABLE, { streaming: false });
  const perfTable = perfDoc.blocks[0];
  expect(perfTable?.type).toBe("table");
  if (perfTable?.type !== "table") return;

  const specs = tableColumnSpecs(perfTable);
  expect(specs.length).toBe(8);
  // Short numeric column `M` stays compact (~52px), far below the old 96px floor.
  expect(specs[0].minWidth).toBeGreaterThanOrEqual(48);
  expect(specs[0].minWidth).toBeLessThanOrEqual(64);
  // Identifier column `Strategy` accommodates `funding_carry_voladj_v3` without mid-word wrapping.
  expect(specs[1].minWidth).toBeGreaterThanOrEqual(165);
  expect(specs[1].minWidth).toBeLessThanOrEqual(240);
  // `Params` stays tighter than `Strategy`.
  expect(specs[2].minWidth).toBeLessThan(90);
  expect(specs[1].minWidth).toBeGreaterThan(specs[0].minWidth * 3);

  // Long CJK prose column caps minWidth (<= 240px) while receiving the highest grow weight.
  const proseTableMd = [
    "| # | 命令 | 说明 | 状态 |",
    "| --- | --- | --- | --- |",
    "| 1 | `funding_carry_voladj_v3` | 提取目标网页正文并自动清洗导航栏、广告和冗余脚本，支持中英文混排长段落自动换行展示。 | 已完成 |",
  ].join("\n");
  const proseTable = TextView.parse(proseTableMd, { streaming: false }).blocks[0];
  expect(proseTable?.type).toBe("table");
  if (proseTable?.type !== "table") return;
  const proseSpecs = tableColumnSpecs(proseTable);
  expect(proseSpecs[0].minWidth).toBeLessThanOrEqual(60);
  expect(proseSpecs[2].minWidth).toBe(240);
  expect(proseSpecs[2].grow).toBeGreaterThan(proseSpecs[1].grow * 3);
  expect(proseSpecs[2].grow).toBeGreaterThan(proseSpecs[0].grow * 10);
});

async function tryShot(app: { screenshot(path: string): Promise<unknown> }, path: string): Promise<boolean> {
  try {
    await app.screenshot(path);
    return true;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "a screenshot needs a real platform, which draws the app: run the test with `--target`") throw error;
    return false;
  }
}

test("table inline code aligns flush on line 1 with zero blank first line and no mid-word split on Strategy", async () => {
  const app = await open("./dev/ProseTableStage.tsx", {
    width: 820,
    height: 760,
    platform: "macos",
    colorScheme: "light",
  });
  await app.waitUntil(() => {
    const raw = app.texts().find((t) => t.startsWith("{\"lines\":"));
    return Boolean(raw);
  });

  // Even inside a 72px narrow probe box, table-mode inline code emits zero U+FFFC spacers
  // and starts directly with text on line 0 (never an empty ghost first line).
  const probeRaw = app.texts().find((t) => t.startsWith("{\"lines\":"))!;
  const probe = JSON.parse(probeRaw) as { lines: string[]; attachments: number };
  expect(probe.attachments).toBe(0);
  expect(probe.lines.length).toBeGreaterThanOrEqual(1);
  expect(probe.lines[0].startsWith("funding_c")).toBe(true);
  expect(probe.lines[0]).not.toBe("\uFFFC");

  // In the 8-column perf table, `11` and `funding_carry_voladj_v3` share the exact same top y,
  // and `funding_carry_voladj_v3` renders on a single line (height <= 24pt).
  const m11 = app.layout("text:11 >> nth=0")!;
  const strat1 = app.layout("text:funding_carry_voladj_v3 >> nth=0")!;
  const headStrat = app.layout("text:Strategy >> nth=0")!;
  const headParams = app.layout("text:Params >> nth=0")!;
  const valParams = app.layout("text:3 >> nth=0")!;
  expect(Math.abs(m11.y - strat1.y)).toBeLessThanOrEqual(1);
  expect(strat1.height).toBeLessThanOrEqual(24);
  // Header and body cells align on the exact same left/right column tracks.
  expect(Math.abs(headStrat.x - strat1.x)).toBeLessThanOrEqual(1);
  expect(Math.abs((headParams.x + headParams.width) - (valParams.x + valParams.width))).toBeLessThanOrEqual(1);

  // In the forced-wrap table, the 53-char identifier aligns flush on line 1 with its sibling `11` cell.
  const wrapM11 = app.layout("text:11 >> nth=1")!;
  const wrapCode = app.layout("text:very_long_funding_carry_voladj_strategy_identifier_v3")!;
  expect(Math.abs(wrapM11.y - wrapCode.y)).toBeLessThanOrEqual(1);

  const realTarget = await tryShot(app, ".nsh/shots/table-after-light.png");
  if (realTarget) {
    // Under real CoreText layout, both the 72px probe and the 53-char cell genuinely wrap across lines.
    expect(probe.lines.length).toBeGreaterThanOrEqual(2);
    expect(wrapCode.height).toBeGreaterThan(28);
  }
});

test("table inline code renders cleanly in dark mode too", async () => {
  const app = await open("./dev/ProseTableStage.tsx", {
    width: 820,
    height: 760,
    platform: "macos",
    colorScheme: "dark",
  });
  await app.waitUntil(() => Boolean(app.texts().find((t) => t.startsWith("{\"lines\":"))));
  const m11 = app.layout("text:11 >> nth=0")!;
  const strat1 = app.layout("text:funding_carry_voladj_v3 >> nth=0")!;
  expect(Math.abs(m11.y - strat1.y)).toBeLessThanOrEqual(1);
  expect(strat1.height).toBeLessThanOrEqual(24);
  await tryShot(app, ".nsh/shots/table-after-dark.png");
});
