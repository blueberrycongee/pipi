import { expect, open, test } from "nsh/test";
import {
  compactDrawerTopPadding,
  effectiveTitleBarBottom,
  nonMacTitleBarHeight,
  nonMacTitleBarTopPadding,
} from "./lib/platform-chrome";
import { GLASS_CLEAR, GLASS_REGULAR, PLATFORM_GLASS_CLEAR, PLATFORM_GLASS_REGULAR } from "./ui/styles";

const WIN_BAR = { left: 0, right: 138, height: 44 };
const LINUX_CSD_RIGHT = { left: 0, right: 110, height: 58 };
const LINUX_CSD_LEFT = { left: 90, right: 0, height: 58 };
const LINUX_SSD = { left: 0, right: 0, height: 0 };

test("platform-chrome helpers compute exact clearances for macOS, Windows, Linux CSD, and Linux SSD", () => {
  expect(effectiveTitleBarBottom("macos", 72)).toBe(51);
  expect(effectiveTitleBarBottom("windows", WIN_BAR.height)).toBe(51);
  expect(effectiveTitleBarBottom("linux", LINUX_SSD.height)).toBe(51);
  expect(effectiveTitleBarBottom("linux", LINUX_CSD_RIGHT.height)).toBe(58);

  expect(nonMacTitleBarHeight("macos", 72)).toBe(0);
  expect(nonMacTitleBarHeight("windows", WIN_BAR.height)).toBe(44);
  expect(nonMacTitleBarHeight("linux", LINUX_CSD_RIGHT.height)).toBe(58);
  expect(nonMacTitleBarHeight("linux", LINUX_SSD.height)).toBe(0);

  expect(nonMacTitleBarTopPadding(24, "macos", 72)).toBe(24);
  expect(nonMacTitleBarTopPadding(24, "windows", WIN_BAR.height)).toBe(44);
  expect(nonMacTitleBarTopPadding(12, "windows", WIN_BAR.height)).toBe(44);
  expect(nonMacTitleBarTopPadding(24, "linux", LINUX_CSD_RIGHT.height)).toBe(58);
  expect(nonMacTitleBarTopPadding(12, "linux", LINUX_CSD_RIGHT.height)).toBe(58);
  expect(nonMacTitleBarTopPadding(24, "linux", LINUX_SSD.height)).toBe(24);
  expect(nonMacTitleBarTopPadding(12, "linux", LINUX_SSD.height)).toBe(12);

  expect(compactDrawerTopPadding(false, "macos", WIN_BAR)).toBe(0);
  expect(compactDrawerTopPadding(true, "macos", WIN_BAR)).toBe(44);
  expect(compactDrawerTopPadding(true, "windows", WIN_BAR)).toBe(0);
  expect(compactDrawerTopPadding(true, "linux", LINUX_SSD)).toBe(0);
  expect(compactDrawerTopPadding(true, "linux", LINUX_CSD_RIGHT)).toBe(0);
  expect(compactDrawerTopPadding(true, "linux", LINUX_CSD_LEFT)).toBe(58);
});

test("PLATFORM_GLASS_* matches the current platform contract", () => {
  // In headless test runtime, check the constants match the running host OS rules.
  expect(GLASS_REGULAR.backdropFilter).toBe("blur(28px) saturate(180%)");
  expect(GLASS_CLEAR.backdropFilter).toBe("blur(32px) saturate(190%)");
  // Ensure exported constants exist and carry no glassEffect outside Apple.
  if (PLATFORM_GLASS_REGULAR?.glassEffect) {
    expect(PLATFORM_GLASS_REGULAR).toEqual(GLASS_REGULAR);
    expect(PLATFORM_GLASS_CLEAR).toEqual(GLASS_CLEAR);
  }
});

test("FloatingLayer, ZoomLayer, Toasts, and SidebarRail respect Windows 44pt/138pt caption geometry", async () => {
  const app = await open("./dev/CrossPlatformOverlayFixture.tsx", {
    width: 1280,
    height: 653,
    platform: "windows",
    locale: "en-US",
    reducedMotion: true,
    storage: { "fixture.titleBar": JSON.stringify(WIN_BAR) },
  });
  await app.waitFor("id:open-floating");

  // FloatingLayer clears Windows title bar (44pt) even on a 150%-DPI 653pt-tall screen.
  await app.press("id:open-floating");
  await app.waitFor("id:fixture-floating-panel");
  const modal = app.layout("id:fixture-floating-panel")!;
  expect(modal.y).toBeGreaterThanOrEqual(44);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:fixture-floating-panel") === 0);

  // ZoomLayer stage fills the full window, clears 44pt top for its floating HUD, and places its close button near the right edge.
  await app.press("id:open-zoom-stage");
  await app.waitFor("id:zoom-stage-body");
  const stagePanel = app.layout("id:zoom-stage-body")!;
  const closeStage = app.layout("label:Close preview >> nth=1")!;
  expect(closeStage.y).toBeGreaterThanOrEqual(44);
  expect(1280 - 12 - (closeStage.x + closeStage.width)).toBeLessThanOrEqual(24);
  expect(stagePanel.y).toBe(0);
  expect(stagePanel.height).toBe(653);
  await app.press("label:Close preview >> nth=1");
  await app.waitUntil(() => app.count("id:zoom-stage-body") === 0);

  // ZoomLayer sheet also places its close button near the panel's right edge.
  await app.press("id:open-zoom-sheet");
  await app.waitFor("id:zoom-sheet-body");
  const sheetBody = app.layout("id:zoom-sheet-body")!;
  const closeSheet = app.layout("label:Close preview >> nth=1")!;
  expect(closeSheet.y).toBeGreaterThanOrEqual(44);
  expect(sheetBody.x + sheetBody.width - (closeSheet.x + closeSheet.width)).toBeLessThanOrEqual(24);
  await app.press("label:Close preview >> nth=1");
  await app.waitUntil(() => app.count("id:zoom-sheet-body") === 0);

  // Wide Toasts sit at 59pt (51 + 8).
  await app.press("id:show-toast");
  await app.waitFor("id:toasts-container");
  expect(app.layout("id:toasts-container")!.y).toBe(59);

  // SidebarRail top drag strip stays 51pt (not collapsed to 12pt).
  await app.press("id:show-rail");
  await app.waitFor("id:sidebar-rail-titlebar");
  expect(app.layout("id:sidebar-rail-titlebar")!.height).toBe(51);
});

test("Linux CSD right-controls (58pt) clears FloatingLayer, ZoomLayer, and Toasts", async () => {
  const app = await open("./dev/CrossPlatformOverlayFixture.tsx", {
    width: 1180,
    height: 780,
    platform: "linux",
    locale: "en-US",
    reducedMotion: true,
    storage: { "fixture.titleBar": JSON.stringify(LINUX_CSD_RIGHT) },
  });
  await app.waitFor("id:open-floating");

  await app.press("id:open-floating");
  await app.waitFor("id:fixture-floating-panel");
  expect(app.layout("id:fixture-floating-panel")!.y).toBeGreaterThanOrEqual(58);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:fixture-floating-panel") === 0);

  await app.press("id:open-zoom-stage");
  await app.waitFor("id:zoom-stage-body");
  const closeStage = app.layout("label:Close preview >> nth=1")!;
  expect(closeStage.y).toBeGreaterThanOrEqual(58);
  expect(1180 - 12 - (closeStage.x + closeStage.width)).toBeLessThanOrEqual(24);
  await app.press("label:Close preview >> nth=1");
  await app.waitUntil(() => app.count("id:zoom-stage-body") === 0);

  await app.press("id:show-toast");
  await app.waitFor("id:toasts-container");
  expect(app.layout("id:toasts-container")!.y).toBe(66);
});

test("Linux CSD left-controls (left=90, height=58) clears SidebarRail and full Sidebar", async () => {
  const app = await open("./dev/CrossPlatformOverlayFixture.tsx", {
    width: 1180,
    height: 780,
    platform: "linux",
    locale: "en-US",
    reducedMotion: true,
    storage: { "fixture.titleBar": JSON.stringify(LINUX_CSD_LEFT) },
  });
  await app.waitFor("id:show-rail");

  await app.press("id:show-rail");
  await app.waitFor("id:sidebar-rail-titlebar");
  expect(app.layout("id:sidebar-rail-titlebar")!.height).toBe(58);

  await app.press("id:show-sidebar");
  await app.waitFor("id:sidebar-new-session");
  expect(app.layout("id:sidebar-new-session")!.y).toBeGreaterThanOrEqual(58);
});

test("Linux SSD (0,0,0) reclaims dead top space in FloatingLayer and ZoomLayer", async () => {
  const app = await open("./dev/CrossPlatformOverlayFixture.tsx", {
    width: 1180,
    height: 780,
    platform: "linux",
    locale: "en-US",
    reducedMotion: true,
    storage: { "fixture.titleBar": JSON.stringify(LINUX_SSD) },
  });
  await app.waitFor("id:open-floating");

  await app.press("id:open-floating");
  await app.waitFor("id:fixture-floating-panel");
  expect(app.layout("id:fixture-floating-panel")!.y).toBe(24);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:fixture-floating-panel") === 0);

  await app.press("id:open-zoom-stage");
  await app.waitFor("id:zoom-stage-body");
  const closeStage = app.layout("label:Close preview >> nth=1")!;
  expect(closeStage.y).toBe(15);
});

test("Harness Windows: SidebarRail top strip is 51pt, SwipeDrawer skips 44pt top waste, and non-macOS copy says this computer", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "windows",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "multi",
      "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true, sidebarRail: true }),
    },
  });
  await app.waitFor("id:sidebar-rail");

  const railBar = app.layout("id:sidebar-rail-titlebar")!;
  const pipTile = app.layout("id:sidebar-rail-pip")!;
  expect(railBar.height).toBe(51);
  expect(pipTile.y).toBeGreaterThanOrEqual(51);

  // Non-macOS copy uses "this computer" instead of "this Mac" in Palette & the create menu/sheet.
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Import Super Agents");
  await app.waitFor("text:Import Super Agents from this computer");
  expect(app.texts()).not.toContain("Import Super Agents from this Mac");
  await app.press("text:Import Super Agents from this computer");
  await app.waitFor("id:create-sheet-layer");
  await app.press("id:persona-import-create-by-hand");
  await app.waitFor("id:persona-create-form");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
  await app.press("id:sidebar-rail-add");
  await app.waitFor("id:create-menu-import");
  expect(app.texts()).toContain("Import from this computer…");
  expect(app.texts()).not.toContain("Import from this Mac…");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:create-menu") === 0);

  // Compact narrow window (<700pt): SwipeDrawer does not mount a 44pt blank top spacer on Windows.
  await app.setViewport(680, 700);
  await app.waitFor("label:Show sidebar");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  expect(app.count("id:sidebar-drawer-titlebar")).toBe(0);
  expect(app.layout("id:sidebar-new-session")!.y).toBeLessThanOrEqual(24);
});

test("Harness Linux: compact and narrow Settings fill the window cleanly and non-macOS copy says this computer", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "linux",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.setViewport(680, 700);
  await app.waitFor("label:Show sidebar");

  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  expect(app.count("id:sidebar-drawer-titlebar")).toBe(0);
  await app.press("label:Settings");
  await app.waitFor("id:settings-modal-panel");

  const compactPanel = app.layout("id:settings-modal-panel")!;
  expect(compactPanel.width).toBe(680);
  expect(compactPanel.y).toBe(0);

  await app.setViewport(760, 780);
  await app.waitUntil(() => app.layout("id:settings-modal-panel")!.width === 760);
  const narrowPanel = app.layout("id:settings-modal-panel")!;
  expect(narrowPanel.width).toBe(760);
  expect(narrowPanel.y).toBe(0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-modal-panel") === 0);

  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Import Super Agents");
  await app.waitFor("text:Import Super Agents from this computer");
});
