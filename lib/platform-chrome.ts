import { platform } from "nsh";
import type { TitleBarArea } from "nsh/desktop";
import { SHEET_INSET, TITLE_BAR_HEIGHT, titleBarArea, titleBarTopPadding } from "./layout";

/**
 * Top clearance needed to sit below native window chrome (51pt on macOS,
 * Windows, and Linux SSD; 58pt on Linux CSD when the runtime reports a taller bar).
 */
export function effectiveTitleBarBottom(
  os: string = platform.os,
  areaHeight: number = os === "macos" ? 0 : titleBarArea().height,
): number {
  const base = TITLE_BAR_HEIGHT + SHEET_INSET;
  return os === "macos" ? base : Math.max(base, areaHeight);
}

/**
 * Non-macOS native title bar height (0 on macOS because macOS inflates
 * `titleBarArea().height` after recentring traffic lights; 0 on Linux SSD;
 * 44 on Windows; 58 on Linux CSD).
 */
export function nonMacTitleBarHeight(
  os: string = platform.os,
  areaHeight: number = os === "macos" ? 0 : titleBarArea().height,
): number {
  return os === "macos" ? 0 : areaHeight;
}

/**
 * Top padding that clears the native title bar on Windows and Linux CSD without
 * wasting vertical space on Linux SSD (`height = 0`).
 */
export function nonMacTitleBarTopPadding(
  base: number,
  os: string = platform.os,
  areaHeight: number = os === "macos" ? 0 : titleBarArea().height,
): number {
  return os === "macos" ? base : titleBarTopPadding(areaHeight, base);
}

/**
 * Top inset for the narrow-mode `SwipeDrawer`: macOS reserves `TITLE_BAR_HEIGHT`,
 * left-controls Linux CSD reserves its GTK bar height, and Windows / Linux SSD
 * (`left = 0`) reserve `0`.
 */
export function compactDrawerTopPadding(
  narrow: boolean,
  os: string = platform.os,
  area?: TitleBarArea,
): number {
  if (!narrow) return 0;
  if (os === "macos") return TITLE_BAR_HEIGHT;
  const resolved = area ?? titleBarArea();
  return resolved.left > 0 ? resolved.height : 0;
}
