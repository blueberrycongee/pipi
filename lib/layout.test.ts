import { expect, test } from "nsh/test";
import { nativeTitleBarHeight, SHEET_INSET, stripLine, TITLE_BAR_HEIGHT, titleBarRightPadding, titleBarTopPadding } from "./layout";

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

test("Linux asks for a bar twice the strip's line so its centered controls sit on it", () => {
  expect(nativeTitleBarHeight("linux", SHEET_INSET) / 2).toBe(stripLine(SHEET_INSET));
  expect(nativeTitleBarHeight("linux", SHEET_INSET)).toBe(58);
  expect(nativeTitleBarHeight("linux", 0)).toBe(TITLE_BAR_HEIGHT);
  for (const os of ["macos", "windows"]) {
    expect(nativeTitleBarHeight(os, SHEET_INSET)).toBe(TITLE_BAR_HEIGHT);
    expect(nativeTitleBarHeight(os, 0)).toBe(TITLE_BAR_HEIGHT);
  }
});
