// Phone layout: Settings on a phone is a full-screen list that pushes a
// section over itself; the page's own back affordance returns to the list.
// Wide windows keep the two panes side by side and never show that back.
//
//   nsh test SettingsPhone.test.tsx
import { expect, open, test } from "nsh/test";

test("Settings on a phone pushes a section over the section list", async () => {
  const app = await open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");

  // On a phone the settings gear lives in the sidebar drawer.
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-agents");
  expect(app.shows("id:settings-nav-usage")).toBe(true);

  // A section push replaces the list; the page leads back to it.
  await app.press("id:settings-nav-usage");
  await app.waitFor("id:settings-back");
  expect(app.shows("id:settings-nav-agents")).toBe(false);

  await app.press("id:settings-back");
  await app.waitFor("id:settings-nav-agents");
  expect(app.shows("id:settings-nav-usage")).toBe(true);
});

test("the theme picker wraps inside phone Settings without overflowing", async () => {
  const app = await open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");

  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.press("id:settings-nav-general");
  await app.waitFor("id:theme-preset-default");

  const presetIds = ["default", "paper", "graphite", "nord", "tokyo", "catppuccin"];
  const boxes = presetIds.map((id) => app.layout(`id:theme-preset-${id}`)!);
  expect(boxes.every(Boolean)).toBe(true);
  expect(new Set(boxes.map((box) => Math.round(box.y))).size).toBe(2);
  for (const box of boxes) {
    expect(box.x).toBeGreaterThanOrEqual(-0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(390.5);
  }
  for (const id of ["auto", "cobalt", "frost", "violet", "rose", "terracotta", "emerald", "graphite"]) {
    const dot = app.layout(`id:theme-accent-${id}`)!;
    expect(dot).toBeTruthy();
    expect(dot.x + dot.width).toBeLessThanOrEqual(390.5);
  }
});
