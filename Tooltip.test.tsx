import { expect, open, test } from "nsh/test";
import { TIP_MOTION_CLASS, tipTransformOrigin, tooltipsSuppressed } from "./ui/Tip";
import { boardDrag } from "./views/persona-board";
import { pointerResting, rowDrag } from "./views/sidebar-drag";

test("tooltip motion is scoped to opacity and transform with a directional origin", () => {
  expect(TIP_MOTION_CLASS).toContain("transition-[opacity,transform]");
  expect(TIP_MOTION_CLASS).not.toContain("transition-all");
  expect(tipTransformOrigin("top")).toBe("center bottom");
  expect(tipTransformOrigin("bottom")).toBe("center top");
  expect(tipTransformOrigin("left")).toBe("right center");
  expect(tipTransformOrigin("right")).toBe("left center");
});

test("sidebar, board, and resting-pointer interactions suppress tooltips globally", () => {
  expect(tooltipsSuppressed()).toBe(false);

  pointerResting.set(true);
  expect(tooltipsSuppressed()).toBe(true);
  pointerResting.set(false);
  expect(tooltipsSuppressed()).toBe(false);

  rowDrag.set({ list: "test", id: "row" });
  expect(tooltipsSuppressed()).toBe(true);
  rowDrag.set(null);
  expect(tooltipsSuppressed()).toBe(false);

  boardDrag.set({ id: "persona", from: "grid", at: 0, target: null });
  expect(tooltipsSuppressed()).toBe(true);
  boardDrag.set(null);
  expect(tooltipsSuppressed()).toBe(false);
});

test("tip waits 700ms, exempt and disabled icon buttons stay quiet, and suppression wins", async () => {
  const app = await open("./dev/TooltipFixture.tsx", {
    width: 520,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });
  await app.waitFor("id:tooltip-fixture-action");

  expect(app.accessibility("id:tooltip-fixture-off")?.label).toBe("Fixture close");
  expect(app.accessibility("id:tooltip-fixture-disabled")?.label).toBe("Fixture disabled");

  await app.hover("id:tooltip-fixture-off");
  await app.wait(800);
  expect(app.count("text:Fixture close")).toBe(0);

  await app.hover("id:tooltip-fixture-disabled");
  await app.wait(800);
  expect(app.count("text:Fixture disabled")).toBe(0);

  await app.hover("id:tooltip-fixture-action");
  await app.wait(600);
  expect(app.count("text:Fixture action")).toBe(0);
  await app.wait(200);
  await app.waitFor("text:Fixture action");

  await app.press("id:tooltip-fixture-toggle");
  await app.waitFor("text:Tooltips suppressed");
  await app.hover("id:tooltip-fixture-action");
  await app.wait(800);
  expect(app.count("text:Fixture action")).toBe(0);
});
