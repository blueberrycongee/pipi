import { expect, open, test, type App } from "nsh/test";

// Focused desktop notification settings coverage: the opt-in row, deliberate
// permission request, denied/unavailable guidance, and Settings/foreground
// permission refreshes on the scripted Harness backend.
//
//   nsh test views/Settings.test.tsx

const WELCOME = "text:What are we building?";
const ROW = "id:settings-desktop-notifications";
const STATUS = "id:settings-desktop-notifications-status";

const launch = (storage: Record<string, string> = {}, platform: "macos" | "windows" = "macos") =>
  open("../Harness.tsx", {
    width: 1180,
    height: 900,
    platform,
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.notifications": "granted",
      ...storage,
    },
  });

const prefs = (app: App) =>
  JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as {
    desktopNotifications?: boolean;
    autoDownloadUpdates?: boolean;
    installUpdatesOnQuit?: boolean;
    appIcon?: string;
  };
const updateStats = (app: App) =>
  JSON.parse(app.storage()["harness.updateStats"] ?? "{}") as {
    checkCalls?: number;
    downloadCalls?: number;
    installCalls?: number;
    installOnQuitCalls?: number;
  };
const appIconState = (app: App) =>
  JSON.parse(app.storage()["harness.appIconState"] ?? "{}") as {
    setCalls?: number;
    resetCalls?: number;
    lastByteLength?: number;
    lastPngHeader?: boolean;
    activeAssetUrl?: string;
  };
const notificationState = (app: App) =>
  JSON.parse(app.storage()["harness.notificationState"] ?? "{}") as {
    permission?: string;
    permissionCalls?: number;
    requestCalls?: number;
    shown?: unknown[];
  };

async function openGeneralNotifications(app: App) {
  await app.waitFor(WELCOME);
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.press("id:settings-nav-general");
  await app.waitFor(ROW);
}

test("desktop notifications are opt-in; an already-granted switch needs no permission prompt", async () => {
  const app = await launch({ "harness.notifications": "granted" });
  await openGeneralNotifications(app);
  await app.waitFor("text:Notify when a Super Agent or group replies while you are away.");
  expect(prefs(app).desktopNotifications).not.toBe(true);
  expect(app.count(STATUS)).toBe(0);

  await app.press(ROW);
  await app.waitUntil(() => prefs(app).desktopNotifications === true);
  expect(notificationState(app).requestCalls ?? 0).toBe(0);
  expect(app.count(STATUS)).toBe(0);
});

test("the switch is the only place that asks, and a granted prompt enables the preference", async () => {
  const app = await launch({ "harness.notifications": "default", "harness.notificationsRequest": "granted" });
  await openGeneralNotifications(app);
  await app.waitFor("text:Notify when a Super Agent or group replies while you are away.");
  expect(prefs(app).desktopNotifications).not.toBe(true);

  await app.press(ROW);
  await app.waitUntil(() => prefs(app).desktopNotifications === true);
  await app.waitUntil(() => (notificationState(app).requestCalls ?? 0) === 1);
  expect(notificationState(app).permission).toBe("granted");
});

test("denied and unavailable permission stay off with restrained secondary guidance", async () => {
  const denied = await launch({ "harness.notifications": "denied" });
  await openGeneralNotifications(denied);
  await denied.waitFor("text:Notifications are turned off for pipi in System Settings.");
  await denied.press(ROW);
  await denied.wait(150);
  expect(prefs(denied).desktopNotifications).not.toBe(true);
  expect(notificationState(denied).requestCalls ?? 0).toBe(0);

  const unavailable = await launch({ "harness.notifications": "unavailable" }, "windows");
  await openGeneralNotifications(unavailable);
  await unavailable.waitFor("text:System notifications are unavailable in this build.");
  expect(unavailable.enabled(ROW)).toBe(false);
  await unavailable.wait(150);
  expect(prefs(unavailable).desktopNotifications).not.toBe(true);
  expect(notificationState(unavailable).requestCalls ?? 0).toBe(0);
});

test("opening Settings and returning to the foreground refresh system permission without prompting", async () => {
  const app = await launch({ "harness.notifications": "granted" });
  await app.waitFor(WELCOME);
  await app.waitUntil(() => (notificationState(app).permissionCalls ?? 0) >= 1);
  const beforeSettings = notificationState(app).permissionCalls ?? 0;

  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.press("id:settings-nav-general");
  await app.waitFor(ROW);
  await app.waitUntil(() => (notificationState(app).permissionCalls ?? 0) > beforeSettings);
  expect(notificationState(app).requestCalls ?? 0).toBe(0);

  const beforeLifecycle = notificationState(app).permissionCalls ?? 0;
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.waitUntil(() => (notificationState(app).permissionCalls ?? 0) > beforeLifecycle);
  expect(notificationState(app).requestCalls ?? 0).toBe(0);
});

test("General shows inline app updates banner and persists both automatic update switches", async () => {
  const app = await launch();
  await app.waitFor(WELCOME);
  await app.press("label:Settings");
  await app.waitFor("id:settings-app-updates");

  expect(app.count("id:settings-update-banner")).toBe(1);
  expect(app.count("id:settings-update-check")).toBe(1);
  expect(app.texts()).toContain("Download updates automatically");
  expect(app.texts()).toContain("Downloads new versions in the background.");
  expect(app.texts()).toContain("Install updates when pipi quits");
  expect(app.texts()).toContain("Your sessions keep running in the background.");

  // Both switches default on; toggling each persists cleanly.
  await app.press("id:settings-auto-download-updates");
  await app.waitUntil(() => prefs(app).autoDownloadUpdates === false);
  await app.press("id:settings-install-updates-on-quit");
  await app.waitUntil(() => prefs(app).installUpdatesOnQuit === false);

  await app.press("id:settings-auto-download-updates");
  await app.waitUntil(() => prefs(app).autoDownloadUpdates === true);
  await app.press("id:settings-install-updates-on-quit");
  await app.waitUntil(() => prefs(app).installUpdatesOnQuit === true);

  // Settings search indexes automatic updates and jumps to General.
  await app.press("id:settings-nav-about");
  await app.waitFor("text:Explore on GitHub");
  await app.type("id:settings-nav-search", "quit");
  await app.waitFor("id:settings-search-hit-app-updates");
  await app.press("id:settings-search-hit-app-updates");
  await app.waitFor("id:settings-app-updates");
});

test("General inline banner tracks silent auto-download progress, stages on quit, syncs About, and opens Notes", async () => {
  const app = await launch({
    "harness.settings": "general",
    "harness.update": JSON.stringify({
      version: "0.3.24",
      notes: "## English\n- Seamless background updates",
      bytes: 1_200_000,
      rate: 1_500,
      package: false,
    }),
  });

  await app.waitFor("id:settings-app-updates");
  await app.waitFor("text:Downloading pipi 0.3.24…", { timeout: 8000 });
  expect(app.count("id:update-card-layer")).toBe(0);
  expect(app.count("id:settings-update-icon-badge")).toBe(1);
  expect(app.count("id:settings-update-notes")).toBe(1);
  await app.waitFor("id:settings-update-progress-fill", { timeout: 3000 });
  await app.waitUntil(() => app.texts().some((text) => /^\d+%$/.test(text)), { timeout: 3000 });

  await app.waitFor("text:pipi 0.3.24 is ready", { timeout: 8000 });
  await app.waitFor("text:Will install automatically when pipi quits.", { timeout: 3000 });
  expect(app.count("id:update-card-layer")).toBe(0);
  expect(app.count("id:settings-update-restart")).toBe(1);
  await app.waitUntil(() => (updateStats(app).installOnQuitCalls ?? 0) === 1, { timeout: 3000 });

  // About reflects the staged-on-quit state too.
  await app.press("id:settings-nav-about");
  await app.waitFor("text:Version 0.3.24 will install when pipi quits");

  // Returning to General and pressing Notes opens UpdateCard with staged-on-quit copy.
  await app.press("id:settings-nav-general");
  await app.waitFor("id:settings-update-notes");
  await app.press("id:settings-update-notes");
  await app.waitFor("id:update-card");
  expect(app.texts()).toContain("Installs when pipi quits, or restart now");
});

test("toggling auto-download and install-on-quit links live with available and ready updates, and supports unknown-size indeterminate bar", async () => {
  const app = await launch({
    "harness.settings": "general",
    "pipi.prefs.v1": JSON.stringify({ autoDownloadUpdates: false, installUpdatesOnQuit: false }),
    "harness.update": JSON.stringify({
      version: "0.3.25",
      notes: "Speed improvements",
      bytes: 1_200_000,
      rate: 350,
      unknownSize: true,
      package: false,
    }),
  });

  // With both switches off, the update stops at available and shows UpdateCard; dismiss card to interact with Settings.
  await app.waitFor("text:pipi 0.3.25 is available", { timeout: 8000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:update-card-layer") === 0);
  expect(app.count("id:settings-update-action")).toBe(1);

  // Turning on auto-download immediately begins downloading with indeterminate progress bar.
  await app.press("id:settings-auto-download-updates");
  await app.waitFor("text:Downloading pipi 0.3.25…", { timeout: 3000 });
  expect(app.count("id:settings-update-progress-indeterminate")).toBe(1);

  // Reaches ready without staging since install-on-quit is still off.
  await app.waitFor("text:pipi 0.3.25 is ready", { timeout: 8000 });
  await app.waitFor("text:Restart pipi to finish updating.");
  expect(updateStats(app).installOnQuitCalls ?? 0).toBe(0);

  // Turning on install-on-quit stages the already-ready update immediately.
  await app.press("id:settings-install-updates-on-quit");
  await app.waitFor("text:Will install automatically when pipi quits.", { timeout: 3000 });
  await app.waitUntil(() => (updateStats(app).installOnQuitCalls ?? 0) === 1, { timeout: 3000 });

  // Restart now still triggers immediate installAndRestart.
  await app.press("id:settings-update-restart");
  await app.waitFor("text:Restarting pipi 0.3.25…");
  await app.waitUntil(() => (updateStats(app).installCalls ?? 0) === 1, { timeout: 3000 });
});

test("General update banner shows Applications move guidance only for macOS App Translocation and preserves release-page copy otherwise", async () => {
  // 1. macOS + App Translocation + canInstall: false -> actionable Applications move guidance + Download button.
  const translocated = await launch({
    "harness.settings": "general",
    "harness.update": JSON.stringify({
      version: "0.3.26",
      notes: "Fixes",
      package: false,
      canInstall: false,
      appTranslocated: true,
    }),
  });
  await translocated.waitFor("text:pipi 0.3.26 is available", { timeout: 8000 });
  await translocated.keyboard.press("escape");
  await translocated.waitUntil(() => translocated.count("id:update-card-layer") === 0);
  await translocated.waitFor("text:Move pipi.app to Applications and reopen for in-app updates.");
  expect(translocated.shows("id:settings-update-action >> text:Download")).toBe(true);

  // 2. macOS + non-translocated + canInstall: false -> preserves original release-page copy.
  const nonTranslocated = await launch({
    "harness.settings": "general",
    "harness.update": JSON.stringify({
      version: "0.3.26",
      notes: "Fixes",
      package: false,
      canInstall: false,
      appTranslocated: false,
    }),
  });
  await nonTranslocated.waitFor("text:pipi 0.3.26 is available", { timeout: 8000 });
  await nonTranslocated.keyboard.press("escape");
  await nonTranslocated.waitUntil(() => nonTranslocated.count("id:update-card-layer") === 0);
  await nonTranslocated.waitFor("text:Download the new version from the release page.");
  expect(nonTranslocated.texts()).not.toContain("Move pipi.app to Applications and reopen for in-app updates.");

  // 3. Non-macOS (Windows) -> never reports App Translocation even if flag is set.
  const winApp = await launch(
    {
      "harness.settings": "general",
      "harness.update": JSON.stringify({
        version: "0.3.26",
        notes: "Fixes",
        package: false,
        canInstall: false,
        appTranslocated: true,
      }),
    },
    "windows",
  );
  await winApp.waitFor("text:pipi 0.3.26 is available", { timeout: 8000 });
  await winApp.keyboard.press("escape");
  await winApp.waitUntil(() => winApp.count("id:update-card-layer") === 0);
  await winApp.waitFor("text:Download the new version from the release page.");
  expect(winApp.texts()).not.toContain("Move pipi.app to Applications and reopen for in-app updates.");
});

const APP_ICON_IDS = [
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
] as const;

test("App Icon picker renders all 10 variants, switches native icon, persists, resets, and links About", async () => {
  const app = await launch({ "harness.appIconMock": "1" });
  await app.waitFor(WELCOME);
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.press("id:settings-nav-general");
  await app.waitFor("id:settings-app-icon-grid");
  await app.waitFor("text:The icon in the taskbar, the Dock and here.");

  for (const id of APP_ICON_IDS) {
    expect(app.count(`id:settings-app-icon-${id}`)).toBe(1);
  }
  expect(app.shows("id:settings-app-icon-group >> text:Classic")).toBe(true);
  expect(app.accessibility("id:settings-app-icon-classic")?.selected).toBe(true);
  expect(appIconState(app).setCalls ?? 0).toBe(0);
  expect(appIconState(app).resetCalls ?? 0).toBe(0);

  await app.press("id:settings-app-icon-cobalt");
  await app.waitUntil(() => prefs(app).appIcon === "cobalt");
  await app.waitUntil(() => (appIconState(app).setCalls ?? 0) === 1);
  expect(app.shows("id:settings-app-icon-group >> text:Cobalt")).toBe(true);
  expect(app.accessibility("id:settings-app-icon-cobalt")?.selected).toBe(true);
  expect(app.accessibility("id:settings-app-icon-classic")?.selected).not.toBe(true);
  expect(appIconState(app).lastPngHeader).toBe(true);
  expect(appIconState(app).lastByteLength ?? 0).toBeGreaterThan(1000);
  expect(appIconState(app).activeAssetUrl).toContain("cobalt.png");

  // About page renders the active app icon reactively.
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-app-icon");
  expect(appIconState(app).activeAssetUrl).toContain("cobalt.png");

  // Switching back to Classic invokes resetAppIcon and persists classic.
  await app.press("id:settings-nav-general");
  await app.waitFor("id:settings-app-icon-classic");
  await app.press("id:settings-app-icon-classic");
  await app.waitUntil(() => prefs(app).appIcon === "classic");
  await app.waitUntil(() => (appIconState(app).resetCalls ?? 0) === 1);
  expect(app.shows("id:settings-app-icon-group >> text:Classic")).toBe(true);
  expect(app.accessibility("id:settings-app-icon-classic")?.selected).toBe(true);
  expect(appIconState(app).activeAssetUrl).toContain("classic.png");
});

test("persisted App Icon restores on launch and appears in Settings search", async () => {
  const app = await launch({
    "harness.appIconMock": "1",
    "pipi.prefs.v1": JSON.stringify({ appIcon: "emerald" }),
  });
  await app.waitFor(WELCOME);
  await app.waitUntil(() => (appIconState(app).setCalls ?? 0) === 1);
  expect(appIconState(app).lastPngHeader).toBe(true);
  expect(appIconState(app).activeAssetUrl).toContain("emerald.png");

  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-search");
  await app.type("id:settings-nav-search", "Dock");
  await app.waitFor("id:settings-search-hit-app-icon");
  await app.press("id:settings-search-hit-app-icon");
  await app.waitFor("id:settings-app-icon-emerald");
  expect(app.shows("id:settings-app-icon-group >> text:Emerald")).toBe(true);
  expect(app.accessibility("id:settings-app-icon-emerald")?.selected).toBe(true);
});

test("Sessions background switch clarifies ⌘Q vs Quit pipi Completely copy on macOS and Windows", async () => {
  const mac = await launch({}, "macos");
  await mac.waitFor(WELCOME);
  await mac.press("label:Settings");
  await mac.waitFor("id:settings-nav-sessions");
  await mac.press("id:settings-nav-sessions");
  await mac.waitFor("id:settings-run-in-background");

  expect(mac.texts()).toContain(
    "⌘Q quits the app and shuts down the idle background service. Turn on to keep sessions and automations running after quitting.",
  );
  await mac.press("id:settings-run-in-background");
  await mac.waitUntil(
    () =>
      JSON.parse(mac.storage()["pipi.prefs.v1"] ?? "{}").runInBackground === true &&
      mac
        .texts()
        .includes(
          "⌘Q closes the app window while the background service keeps sessions and automations running. Use Quit pipi Completely (⌥⌘Q) to stop everything.",
        ),
  );

  const win = await launch({}, "windows");
  await win.waitFor(WELCOME);
  await win.press("label:Settings");
  await win.waitFor("id:settings-nav-sessions");
  await win.press("id:settings-nav-sessions");
  await win.waitFor("id:settings-run-in-background");

  expect(win.texts()).toContain(
    "Closing pipi also shuts down the idle background service. Turn on to keep sessions and automations running in the background.",
  );
  await win.press("id:settings-run-in-background");
  await win.waitUntil(
    () =>
      JSON.parse(win.storage()["pipi.prefs.v1"] ?? "{}").runInBackground === true &&
      win
        .texts()
        .includes(
          "Closing pipi leaves the background service running for sessions and automations. Use Quit pipi Completely (Ctrl+Shift+Q) to stop everything.",
        ),
  );
});
