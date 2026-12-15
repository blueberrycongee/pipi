import { expect, open, test } from "nsh/test";
import { splitFormattedKeystroke, splitKeystrokeTokens } from "./ui/kbd";
import { TIP_MOTION_CLASS, tipTransformOrigin, tooltipsSuppressed } from "./ui/Tip";
import { boardDrag } from "./views/persona-board";
import { pointerResting, rowDrag } from "./views/sidebar-drag";

test("splitKeystrokeTokens splits modifiers cleanly and normalizes escape across platforms", () => {
  // Apple formatting: strip leading ⌃/⌥/⇧/⌘, keep full primary key intact, normalize ⎋ -> Esc.
  expect(splitFormattedKeystroke("⇧⌘I", true)).toEqual(["⇧", "⌘", "I"]);
  expect(splitFormattedKeystroke("⌘\\", true)).toEqual(["⌘", "\\"]);
  expect(splitFormattedKeystroke("⌘.", true)).toEqual(["⌘", "."]);
  expect(splitFormattedKeystroke("⎋", true)).toEqual(["Esc"]);
  expect(splitFormattedKeystroke("⌘⎋", true)).toEqual(["⌘", "Esc"]);
  expect(splitFormattedKeystroke("↩", true)).toEqual(["↩"]);
  expect(splitFormattedKeystroke("0", true)).toEqual(["0"]);
  expect(splitFormattedKeystroke("←", true)).toEqual(["←"]);
  expect(splitFormattedKeystroke("⌘Space", true)).toEqual(["⌘", "Space"]);
  expect(splitFormattedKeystroke("⌃⌥⇧⌘F12", true)).toEqual(["⌃", "⌥", "⇧", "⌘", "F12"]);

  // Non-Apple formatting: split on "+" while preserving literal "+".
  expect(splitFormattedKeystroke("Ctrl+Shift+I", false)).toEqual(["Ctrl", "Shift", "I"]);
  expect(splitFormattedKeystroke("Ctrl+\\", false)).toEqual(["Ctrl", "\\"]);
  expect(splitFormattedKeystroke("Ctrl+.", false)).toEqual(["Ctrl", "."]);
  expect(splitFormattedKeystroke("Ctrl++", false)).toEqual(["Ctrl", "+"]);
  expect(splitFormattedKeystroke("+", false)).toEqual(["+"]);
  expect(splitFormattedKeystroke("Esc", false)).toEqual(["Esc"]);
  expect(splitFormattedKeystroke("Ctrl+Space", false)).toEqual(["Ctrl", "Space"]);

  // Live keymap.label integration for all common app keystrokes.
  for (const stroke of ["mod+shift+i", "mod+\\", "mod+.", "escape", "enter", "0", "ArrowLeft", "mod+space"]) {
    const tokens = splitKeystrokeTokens(stroke);
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of tokens) {
      expect(token.length).toBeGreaterThan(0);
    }
  }
  expect(splitKeystrokeTokens("escape")).toEqual(["Esc"]);
});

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

test("tip waits 420ms, splits shortcut keycaps, honors disabledTooltip while keeping default disabled controls quiet, and suppression wins", async () => {
  const app = await open("./dev/TooltipFixture.tsx", {
    width: 720,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });
  await app.waitFor("id:tooltip-fixture-action");

  expect(app.accessibility("id:tooltip-fixture-off")?.label).toBe("Fixture close");
  expect(app.accessibility("id:tooltip-fixture-disabled")?.label).toBe("Fixture disabled");

  await app.hover("id:tooltip-fixture-off");
  await app.wait(600);
  expect(app.count("text:Fixture close")).toBe(0);

  await app.hover("id:tooltip-fixture-disabled");
  await app.wait(600);
  expect(app.count("text:Fixture disabled")).toBe(0);

  await app.hover("id:tooltip-fixture-chip-disabled");
  await app.wait(600);
  expect(app.count("text:Normal chip tip")).toBe(0);

  // First hover waits 420ms: hidden at 350ms, visible after another 120ms.
  await app.hover("id:tooltip-fixture-action");
  await app.wait(350);
  expect(app.count("text:Fixture action")).toBe(0);
  await app.wait(120);
  await app.waitFor("text:Fixture action");

  // Hovering a shortcut icon button renders separate micro-keycap tokens.
  await app.hover("id:tooltip-fixture-shortcut");
  await app.wait(500);
  await app.waitFor("text:Fixture shortcut");
  expect(app.count("text:⇧")).toBeGreaterThanOrEqual(1);
  expect(app.count("text:⌘")).toBeGreaterThanOrEqual(1);
  expect(app.count("text:I")).toBeGreaterThanOrEqual(1);

  // Disabled controls with disabledTooltip explain why they are disabled.
  await app.hover("id:tooltip-fixture-disabled-explained");
  await app.wait(500);
  await app.waitFor("text:Locked while busy");

  await app.hover("id:tooltip-fixture-chip-disabled-explained");
  await app.wait(500);
  await app.waitFor("text:Chip locked reason");

  await app.press("id:tooltip-fixture-toggle");
  await app.waitFor("text:Tooltips suppressed");
  await app.hover("id:tooltip-fixture-action");
  await app.wait(600);
  expect(app.count("text:Fixture action")).toBe(0);
});
