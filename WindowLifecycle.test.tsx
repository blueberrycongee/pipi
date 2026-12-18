import { expect, open, test } from "nsh/test";
import type { OpenOptions } from "nsh/test";
import { fakeBackend } from "./dev/fake-pi";
import type { DaemonClient } from "./pi/daemon";
import { boot, hasLiveDaemonForQuit, shutdownDaemonNowOnQuit } from "./store/app";
import { useBackend } from "./store/backend";

const runningDaemonSession = (id = "s_active_run", title = "Background build task") => {
  const now = Date.now();
  return {
    id,
    title,
    titleLocked: true,
    cwd: "/Users/pip/code/pipi",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    initiator: "user",
    runtimeMode: "full-access",
    status: "working",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now - 5_000,
    lastActive: now - 1_000,
  };
};

const daemonLifecycle = (app: { storage(): Record<string, string> }) =>
  JSON.parse(app.storage()["harness.daemonLifecycle"] ?? "{}") as {
    stopAllCalls?: number;
    shutdownIfIdleCalls?: number;
    shutdownNowCalls?: number;
  };

const waitForMenuInstalled = async (app: { waitUntil(fn: () => boolean): Promise<void>; storage(): Record<string, string> }) => {
  await app.waitUntil(() => Number(app.storage()["harness.menuInstalls"] ?? 0) >= 1);
};

const launch = (options: OpenOptions = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
    ...options,
  });

test("macOS close hides the main window and reopen restores it with live state intact", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "keep this draft across hide and reopen");
  expect(app.value("label:Message")).toBe("keep this draft across hide and reopen");

  const main = app.window("main");
  expect(main.state()?.visible).toBe(true);

  await main.pressClose();
  expect(app.quit()).toBe(false);
  expect(app.windowIds()).toContain("main");
  expect(main.state()?.visible).toBe(false);

  await app.reopen();
  expect(app.quit()).toBe(false);
  expect(main.state()?.visible).toBe(true);
  expect(main.state()?.focused).toBe(true);
  expect(app.value("label:Message")).toBe("keep this draft across hide and reopen");
});

test("macOS close hides while sessions run, and quitRequest reveals the window to confirm", async () => {
  const app = await launch({
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([runningDaemonSession()]),
    },
  });
  await app.waitFor("text:What are we building?");

  const main = app.window("main");
  // Closing the window on macOS hides it without stopping runs, prompting, or quitting.
  await main.pressClose();
  expect(app.quit()).toBe(false);
  expect(main.state()?.visible).toBe(false);
  expect(app.dialogs().length).toBe(0);

  // Triggering Quit while hidden brings the window back and shows the confirmation dialog.
  // Cancelling keeps the app alive.
  app.onDialog(() => "Cancel");
  await app.quitRequest();
  await app.waitUntil(() => app.dialogs().length === 1);
  expect(app.dialogs()[0]?.title).toBe("1 session is still running.");
  expect(main.state()?.visible).toBe(true);
  expect(app.quit()).toBe(false);

  // Choosing "Keep Running This Time" approves the quit request without mutating global runInBackground or shutting down the daemon.
  app.onDialog(() => "Keep Running This Time");
  await app.quitRequest();
  await app.waitUntil(() => app.quit());
  expect(app.dialogs().length).toBe(2);
  expect(app.quit()).toBe(true);
  const stored = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { runInBackground?: boolean };
  expect(stored.runInBackground).not.toBe(true);
  expect(daemonLifecycle(app)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 0 });
});

test("macOS Stop All & Quit stops running sessions and shuts down the idle daemon without enabling background mode", async () => {
  const app = await launch({
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([runningDaemonSession()]),
    },
  });
  await app.waitFor("text:What are we building?");

  app.onDialog(() => "Stop All & Quit");
  await app.quitRequest();
  await app.waitUntil(() => app.quit());
  expect(app.dialogs().length).toBe(1);
  expect(app.dialogs()[0]?.title).toBe("1 session is still running.");
  expect(app.quit()).toBe(true);
  const stored = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { runInBackground?: boolean };
  expect(stored.runInBackground).not.toBe(true);
  expect(daemonLifecycle(app)).toEqual({ stopAllCalls: 1, shutdownIfIdleCalls: 1, shutdownNowCalls: 0 });
});

test("macOS quitRequest exits cleanly when idle and keeps daemon alive when runInBackground is enabled", async () => {
  const idle = await launch();
  await idle.waitFor("text:What are we building?");
  await idle.quitRequest();
  await idle.waitUntil(() => idle.quit());
  expect(idle.quit()).toBe(true);
  expect(daemonLifecycle(idle)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 1, shutdownNowCalls: 0 });

  const bg = await launch({
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({ runInBackground: true }),
      "harness.daemonSessions": JSON.stringify([runningDaemonSession()]),
    },
  });
  await bg.waitFor("text:What are we building?");
  await bg.quitRequest();
  await bg.waitUntil(() => bg.quit());
  expect(bg.dialogs().length).toBe(0);
  expect(bg.quit()).toBe(true);
  expect(daemonLifecycle(bg)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 0 });
});

test("macOS Quit pipi Completely (⌥⌘Q) confirms when a daemon is connected even if count === 0, and exits directly when no daemon exists", async () => {
  const withDaemon = await launch({
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({ runInBackground: true }),
    },
  });
  await withDaemon.waitFor("text:What are we building?");
  await waitForMenuInstalled(withDaemon);

  // Even with zero locally visible running sessions, a connected daemon requires confirmation before shutdown_now.
  withDaemon.onDialog(() => "Cancel");
  await withDaemon.keyboard.press("mod+alt+q");
  await withDaemon.waitUntil(() => withDaemon.dialogs().length === 1);
  expect(withDaemon.dialogs()[0]?.title).toBe("Quit pipi completely?");
  expect(withDaemon.dialogs()[0]?.message).toBe(
    "This stops the background service along with any background tasks and automations.",
  );
  expect(withDaemon.quit()).toBe(false);
  expect(daemonLifecycle(withDaemon)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 0 });

  withDaemon.onDialog(() => "Quit Completely");
  await withDaemon.keyboard.press("mod+alt+q");
  await withDaemon.waitUntil(() => withDaemon.quit());
  expect(withDaemon.dialogs().length).toBe(2);
  expect(withDaemon.quit()).toBe(true);
  expect(daemonLifecycle(withDaemon)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 1 });

  // When no background daemon exists at all and count === 0, Quit pipi Completely exits immediately without prompting.
  const noDaemon = await launch({
    storage: {
      "harness.scenario": "welcome",
      "harness.noDaemon": "1",
    },
  });
  await noDaemon.waitFor("text:Pi could not start");
  await waitForMenuInstalled(noDaemon);

  await noDaemon.keyboard.press("mod+alt+q");
  await noDaemon.waitUntil(() => noDaemon.quit());
  expect(noDaemon.dialogs().length).toBe(0);
  expect(noDaemon.quit()).toBe(true);
});

test("macOS Quit pipi Completely keeps window open on shutdownNow failure, supports Retry and Quit Window Only, and blocks close-hide while prompting", async () => {
  // 1. First shutdownNow fails -> Cancel keeps window open; next attempt fails once then Retry succeeds.
  const retryApp = await launch({
    storage: {
      "harness.scenario": "welcome",
      "harness.shutdownNowFailCount": "2",
    },
  });
  await retryApp.waitFor("text:What are we building?");
  await waitForMenuInstalled(retryApp);

  const main = retryApp.window("main");
  const retryAnswers = ["Quit Completely", "Cancel", "Quit Completely", "Retry"];
  let answerIndex = 0;
  retryApp.onDialog(() => retryAnswers[answerIndex++] ?? "Cancel");

  await retryApp.keyboard.press("mod+alt+q");
  await retryApp.waitUntil(() => retryApp.dialogs().length === 2);
  expect(retryApp.dialogs()[1]?.title).toBe("The background service did not stop in time.");
  expect(retryApp.dialogs()[1]?.buttons).toEqual(["Cancel", "Quit Window Only", "Retry"]);
  expect(main.state()?.visible).toBe(true);
  expect(retryApp.quit()).toBe(false);
  expect(daemonLifecycle(retryApp)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 1 });

  await retryApp.keyboard.press("mod+alt+q");
  await retryApp.waitUntil(() => retryApp.quit());
  expect(retryApp.dialogs().length).toBe(4);
  expect(retryApp.quit()).toBe(true);
  expect(daemonLifecycle(retryApp)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 3 });

  // 2. While exitPrompting is active during a slow shutdownNow, macOS close-press must NOT hide the window;
  //    then on timeout failure, choosing "Quit Window Only" exits the frontend window explicitly.
  const windowOnlyApp = await launch({
    storage: {
      "harness.scenario": "welcome",
      "harness.shutdownNowDelay": "1200",
    },
  });
  await windowOnlyApp.waitFor("text:What are we building?");
  await waitForMenuInstalled(windowOnlyApp);

  const windowOnlyMain = windowOnlyApp.window("main");
  const windowOnlyAnswers = ["Quit Completely", "Quit Window Only"];
  let woIdx = 0;
  windowOnlyApp.onDialog(() => windowOnlyAnswers[woIdx++] ?? "Cancel");

  await windowOnlyApp.keyboard.press("mod+alt+q");
  await windowOnlyApp.waitUntil(() => (daemonLifecycle(windowOnlyApp).shutdownNowCalls ?? 0) === 1);
  // Press Close while `confirmCompleteQuit` is still inside `exitPrompting = true` awaiting bounded shutdown timeout.
  await windowOnlyMain.pressClose();
  expect(windowOnlyMain.state()?.visible).toBe(true);
  expect(windowOnlyApp.quit()).toBe(false);

  await windowOnlyApp.wait(950);
  await windowOnlyApp.waitUntil(() => windowOnlyApp.quit(), { timeout: 5000 });
  expect(windowOnlyApp.dialogs().length).toBe(2);
  expect(windowOnlyApp.dialogs()[1]?.title).toBe("The background service did not stop in time.");
  expect(windowOnlyApp.quit()).toBe(true);
  expect(daemonLifecycle(windowOnlyApp)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 1 });
});

test("shutdownDaemonNowOnQuit returns failed when in-flight daemonStarting rejects or times out, stopped when it connects, and no_daemon only when absent", async () => {
  // 1. Neither daemonClient nor daemonStarting -> "no_daemon".
  const absent = fakeBackend({ noDaemon: true });
  useBackend(absent);
  await boot();
  expect(hasLiveDaemonForQuit()).toBe(false);
  expect(await shutdownDaemonNowOnQuit(200)).toBe("no_daemon");

  // 2. In-flight daemonStarting that rejects before timeout -> "failed" (never "no_daemon").
  let rejectConnect!: (error: Error) => void;
  const failing = fakeBackend({});
  failing.connectDaemon = () =>
    new Promise<DaemonClient>((_resolve, reject) => {
      rejectConnect = reject;
    });
  useBackend(failing);
  const failingBoot = boot();
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  expect(hasLiveDaemonForQuit()).toBe(true);
  const failingQuit = shutdownDaemonNowOnQuit(500);
  rejectConnect(new Error("connect refused"));
  expect(await failingQuit).toBe("failed");
  await failingBoot.catch(() => undefined);

  // 3. In-flight daemonStarting that hangs past timeout -> "failed".
  const hanging = fakeBackend({});
  hanging.connectDaemon = () => new Promise<DaemonClient>(() => {});
  useBackend(hanging);
  void boot();
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  expect(hasLiveDaemonForQuit()).toBe(true);
  expect(await shutdownDaemonNowOnQuit(60)).toBe("failed");

  // 4. In-flight daemonStarting that resolves cleanly -> waits and invokes shutdownNow -> "stopped".
  const live = fakeBackend({});
  const realConnect = live.connectDaemon!;
  let releaseConnect!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseConnect = resolve;
  });
  live.connectDaemon = async (callbacks) => {
    await gate;
    return realConnect(callbacks);
  };
  useBackend(live);
  const liveBoot = boot();
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  expect(hasLiveDaemonForQuit()).toBe(true);
  const liveQuit = shutdownDaemonNowOnQuit(500);
  releaseConnect();
  expect(await liveQuit).toBe("stopped");
  await liveBoot.catch(() => undefined);
});

test("macOS Quit pipi Completely (⌥⌘Q) confirms running sessions, cancels cleanly, and forces full shutdown on confirm", async () => {
  const app = await launch({
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({ runInBackground: true }),
      "harness.daemonSessions": JSON.stringify([
        runningDaemonSession("s_active_1", "Build task 1"),
        runningDaemonSession("s_active_2", "Build task 2"),
      ]),
    },
  });
  await app.waitFor("text:What are we building?");
  await waitForMenuInstalled(app);

  // Hide window first so we verify complete quit reveals it for confirmation.
  const main = app.window("main");
  await main.pressClose();
  expect(main.state()?.visible).toBe(false);

  app.onDialog(() => "Cancel");
  await app.keyboard.press("mod+alt+q");
  await app.waitUntil(() => app.dialogs().length === 1);
  expect(app.dialogs()[0]?.title).toBe("Stop 2 running sessions and quit pipi completely?");
  expect(app.dialogs()[0]?.message).toBe("The background service, running sessions, and active automations will all stop.");
  expect(main.state()?.visible).toBe(true);
  expect(app.quit()).toBe(false);
  expect(daemonLifecycle(app)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 0, shutdownNowCalls: 0 });

  app.onDialog(() => "Quit Completely");
  await app.keyboard.press("mod+alt+q");
  await app.waitUntil(() => app.quit());
  expect(app.dialogs().length).toBe(2);
  expect(app.quit()).toBe(true);
  expect(daemonLifecycle(app)).toEqual({ stopAllCalls: 1, shutdownIfIdleCalls: 0, shutdownNowCalls: 1 });
});

test("Windows close quits when idle, confirms when active, and Ctrl+Shift+Q quits completely", async () => {
  const idle = await launch({ platform: "windows" });
  await idle.waitFor("text:What are we building?");
  await idle.window("main").pressClose();
  await idle.waitUntil(() => idle.quit());
  expect(idle.quit()).toBe(true);
  expect(daemonLifecycle(idle)).toEqual({ stopAllCalls: 0, shutdownIfIdleCalls: 1, shutdownNowCalls: 0 });

  const busy = await launch({
    platform: "windows",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([runningDaemonSession()]),
    },
  });
  await busy.waitFor("text:What are we building?");

  // Cancelling close keeps the Windows window open.
  busy.onDialog(() => "Cancel");
  await busy.window("main").pressClose();
  await busy.waitUntil(() => busy.dialogs().length === 1);
  expect(busy.dialogs()[0]?.title).toBe("1 session is still running.");
  expect(busy.quit()).toBe(false);

  // Stopping all sessions closes the window, stops daemon sessions, and requests idle daemon shutdown.
  busy.onDialog(() => "Stop All & Quit");
  await busy.window("main").pressClose();
  await busy.waitUntil(() => busy.quit());
  expect(busy.quit()).toBe(true);
  expect(daemonLifecycle(busy)).toEqual({ stopAllCalls: 1, shutdownIfIdleCalls: 1, shutdownNowCalls: 0 });

  // Ctrl+Shift+Q on Windows forces complete quit even with runInBackground enabled.
  const complete = await launch({
    platform: "windows",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({ runInBackground: true }),
      "harness.daemonSessions": JSON.stringify([runningDaemonSession()]),
    },
  });
  await complete.waitFor("text:What are we building?");
  await waitForMenuInstalled(complete);

  complete.onDialog(() => "Quit Completely");
  await complete.keyboard.press("mod+shift+q");
  await complete.waitUntil(() => complete.quit());
  expect(complete.dialogs().length).toBe(1);
  expect(complete.dialogs()[0]?.title).toBe("Stop 1 running session and quit pipi completely?");
  expect(complete.quit()).toBe(true);
  expect(daemonLifecycle(complete)).toEqual({ stopAllCalls: 1, shutdownIfIdleCalls: 0, shutdownNowCalls: 1 });
});

test("sidebar resize drag and chat stream callbacks never throw titleBar() outside render", async () => {
  const app = await launch({
    storage: {
      "harness.scenario": "history",
      "harness.long": "1",
    },
  });
  await app.waitFor("label:Sidebar width");

  // Exercise the sidebar resize sash's mouse-down / mouse-move / mouse-up path
  // (which reads `effectiveSidebarMinWidth` -> `titleBarArea().left` outside render).
  const sash = app.layout("label:Sidebar width");
  expect(sash).not.toBeNull();
  await app.drag("label:Sidebar width", { x: 48, y: 0 });
  const after = app.layout("label:Sidebar width");
  expect(after).not.toBeNull();
  if (sash && after) {
    expect(after.x).toBeGreaterThan(sash.x);
  }

  // Send a prompt to exercise `checkHorizon` / `horizonInset` async measure callbacks.
  await app.type("label:Message", "write a detailed checklist");
  await app.submit("label:Message");
  await app.waitFor("text:write a detailed checklist");
  await app.waitFor("label:Send");
});
