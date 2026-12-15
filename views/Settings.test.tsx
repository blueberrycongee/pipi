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

const prefs = (app: App) => JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { desktopNotifications?: boolean };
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
