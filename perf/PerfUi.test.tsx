// Comparative end-to-end sidebar/startup timings. Absolute values include test-driver
// settling, so read them Before/After with the same harness rather than as frame cost.
import { expect, test, open } from "nsh/test";

const now = () => (performance as { now: () => number }).now();
const fmt = (n: number) => Math.round(n * 100) / 100;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

function manySessions(count: number) {
  const base = Date.now();
  return Array.from({ length: count }, (_, i) => ({
    path: `/sessions/perf-${i}.jsonl`,
    id: `perf-${i}`,
    name: `Perf task ${i}`,
    firstMessage: "",
    messageCount: 8,
    created: base - (i + 1) * 60_000,
    modified: base - (i + 1) * 55_000,
  }));
}

test("end-to-end performance benchmark: 120-session sidebar open and switching", async () => {
  const sessions = manySessions(120);
  const base = Date.now();
  const daemonSessions = sessions.slice(0, 36).map((session, i) => ({
    id: `daemon-perf-${i}`,
    title: `Background job ${i}`,
    cwd: "/Users/pip/code/pipi",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "auto",
    status: i % 3 === 0 ? "working" : "idle",
    unread: i % 5 === 0,
    loaded: true,
    depth: 0,
    createdAt: session.created,
    lastActive: base - i * 1000,
  }));
  const bootAt = now();
  const openStartedAt = now();
  const app = await open("../Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "multi",
      "harness.sessions": JSON.stringify(sessions),
      "harness.daemonSessions": JSON.stringify(daemonSessions),
      "harness.distinct": "1",
    },
  });
  const openResolveMs = now() - openStartedAt;
  await app.waitFor("text:What are we building?");
  const bootMs = now() - bootAt;
  const mountedRows =
    app.count("id:sidebar-flat-row") +
    app.count("id:sidebar-workspaces") +
    app.count("id:sidebar-recents") +
    app.count("id:sidebar-docs") +
    app.count("id:sidebar-archived");

  await app.waitUntil(() => Boolean(app.storage()["harness.menuInstalls"]));
  await app.wait(150);
  const menuInstallsAtBoot = Number(app.storage()["harness.menuInstalls"] ?? 0);
  await app.scroll("label:Workspaces and sessions", 700);
  await app.waitFor("id:sidebar-recents >> text:Perf task 0", { timeout: 8000 });
  // The multi scenario boots on an unsaved draft: Archive is legitimately
  // disabled there and becomes enabled once the first saved session is active.
  // That one semantic menu change is not session-switch churn. Cross it once,
  // let the debounce settle, then measure the ten like-for-like switches.
  const prompt = (index: number) => `label:Conversation >> text:Perf task ${index}`;
  const switchTo = async (index: number) => {
    await app.press(`id:sidebar-recents >> text:Perf task ${index}`);
    await app.waitUntil(() => app.shows(prompt(index)) && app.shows("label:Conversation >> text:Here is the plan."));
  };
  await switchTo(0);
  await app.wait(180);
  const menuInstallsBeforeSwitches = Number(app.storage()["harness.menuInstalls"] ?? 0);
  const switchTimes: number[] = [];
  let previous = 0;
  // Only rows inside the virtual viewport are pressable now — by design. Ten
  // real switches across those visible sessions exercise the same shell/menu
  // invalidation path without scrolling the benchmark into a different test.
  for (let i = 0; i < 10; i++) {
    const index = (i % 3) + 1;
    const at = now();
    await switchTo(index);
    switchTimes.push(now() - at);
    expect(app.count(prompt(previous))).toBe(0);
    previous = index;
  }
  await app.wait(180);
  const menuInstallsAfterSwitches = Number(app.storage()["harness.menuInstalls"] ?? 0);
  const bootEvents = JSON.parse(app.storage()["harness.bootEvents"] ?? "[]") as { name: string; at: number }[];
  const initialBootEnd = bootEvents.findIndex((event) => event.name === "launch:afterFinishFresh");
  const start = bootEvents.find((event) => event.name === "boot:start");
  const appBootMs = start && initialBootEnd >= 0 ? fmt(bootEvents[initialBootEnd].at - start.at) : undefined;
  expect(appBootMs).toBeDefined();
  console.log(`PERF_PROBE ${JSON.stringify({ bootMs: fmt(bootMs), openResolveMs: fmt(openResolveMs), mountedRows, menuInstallsAtBoot, menuInstallsBeforeSwitches, menuInstallsAfterSwitches, sidebar: JSON.parse(app.storage()["harness.sidebarMetrics"] ?? "{}"), timeline: JSON.parse(app.storage()["harness.timeline"] ?? "{}"), bootEvents: initialBootEnd >= 0 ? bootEvents.slice(0, initialBootEnd + 1) : bootEvents, menuLog: JSON.parse(app.storage()["harness.menuInstallLog"] ?? "[]") })}`);
  // v0.2.75's measured same-harness baseline was 2241ms (blueprint). Require
  // the structural -40% boot improvement rather than a noisy absolute target.
  expect(bootMs).toBeLessThanOrEqual(2241 * 0.6);
  expect(mountedRows).toBeLessThanOrEqual(40);
  expect(menuInstallsAtBoot).toBeLessThanOrEqual(2);
  expect(menuInstallsAfterSwitches).toBe(menuInstallsBeforeSwitches);
  console.log(`PERF_UI ${JSON.stringify({ sessions: sessions.length, bootMs: fmt(bootMs), appBootMs, openResolveMs: fmt(openResolveMs), mountedRows, menuInstallsAtBoot, menuInstallsBeforeSwitches, menuInstallsAfterSwitches, sessionSwitchMs: { median: fmt(median(switchTimes)), max: fmt(Math.max(...switchTimes)) }, samples: switchTimes.map(fmt) })}`);
});
