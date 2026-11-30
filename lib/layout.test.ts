import { expect, test } from "nsh/test";
import { titleBarRightPadding, titleBarTopPadding } from "./layout";

// The hidden title bar's safe-area arithmetic: Windows/Linux caption buttons
// reserve real width at the window edge, and full-window layers stay below
// the bar's height.
//
//   nsh test lib/layout.test.ts

test("right padding reserves the caption buttons' width plus the layout's own gap", () => {
  expect(titleBarRightPadding(0)).toBe(12);
  expect(titleBarRightPadding(138)).toBe(150);
  // A panel already inset from the window edge only reserves the overlap that remains.
  expect(titleBarRightPadding(138, 10, 12)).toBe(136);
  expect(titleBarRightPadding(100, 10, 120)).toBe(10);
});

test("top padding keeps a layer below the title bar without growing past zero-height reports", () => {
  expect(titleBarTopPadding(0, 24)).toBe(24);
  expect(titleBarTopPadding(32, 24)).toBe(32);
  expect(titleBarTopPadding(44, 12)).toBe(44);
  expect(titleBarTopPadding(28, 24)).toBe(28);
});
