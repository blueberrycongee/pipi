import { expect, test } from "nsh/test";
import {
  APP_ICON_IDS,
  APP_ICONS,
  appIconAssetUrl,
  appIconLabel,
  appIconNativeAsset,
  appIconOption,
  appIconUiAsset,
  DEFAULT_APP_ICON,
  isAppIconId,
} from "./app-icons";

test("APP_ICONS defines all 10 unique colorways with distinct UI and macOS Dock assets", () => {
  expect(APP_ICON_IDS).toEqual([
    "classic",
    "obsidian",
    "cobalt",
    "emerald",
    "violet",
    "terracotta",
    "crimson",
    "amber",
    "matcha",
    "silver",
  ]);
  expect(APP_ICONS).toHaveLength(10);
  expect(DEFAULT_APP_ICON).toBe("classic");

  const uiUrls = new Set<string>();
  const dockUrls = new Set<string>();
  for (const option of APP_ICONS) {
    expect(isAppIconId(option.id)).toBe(true);
    expect(option.label().length).toBeGreaterThan(0);
    expect(appIconLabel(option.id)).toBe(option.label());
    const uiUrl = appIconAssetUrl(option.uiSrc);
    const dockUrl = appIconAssetUrl(option.dockSrc);
    expect(uiUrl).toContain(`${option.id}.png`);
    expect(dockUrl).toContain(`${option.id}-dock.png`);
    expect(uiUrl).not.toBe(dockUrl);
    uiUrls.add(uiUrl);
    dockUrls.add(dockUrl);
  }
  expect(uiUrls.size).toBe(10);
  expect(dockUrls.size).toBe(10);
});

test("isAppIconId rejects invalid values and appIconNativeAsset picks the right variant per OS", () => {
  expect(isAppIconId("classic")).toBe(true);
  expect(isAppIconId("silver")).toBe(true);
  expect(isAppIconId("")).toBe(false);
  expect(isAppIconId("neon")).toBe(false);
  expect(isAppIconId(null)).toBe(false);
  expect(isAppIconId(42)).toBe(false);

  expect(appIconAssetUrl(appIconNativeAsset("cobalt", "macos"))).toContain("cobalt-dock.png");
  expect(appIconAssetUrl(appIconNativeAsset("cobalt", "windows"))).toContain("cobalt.png");
  expect(appIconAssetUrl(appIconUiAsset("obsidian"))).toContain("obsidian.png");
  expect(appIconOption("invalid" as never).id).toBe(DEFAULT_APP_ICON);
});
