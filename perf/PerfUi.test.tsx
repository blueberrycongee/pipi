// Comparative end-to-end sidebar/startup timings. Absolute values include test-driver
// settling, so read them Before/After with the same harness rather than as frame cost.
import { test, open } from "nsh/test";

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
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:sidebar-recents >> text:Perf task 0");
  const bootMs = now() - bootAt;

  const switchTimes: number[] = [];
  for (let i = 0; i < 6; i++) {
    const index = i * 7;
    const at = now();
    await app.press(`id:sidebar-recents >> text:Perf task ${index}`);
    await app.waitUntil(() => app.texts().includes("Here is the plan."));
    switchTimes.push(now() - at);
  }
  console.log(`PERF_UI ${JSON.stringify({ sessions: sessions.length, bootMs: fmt(bootMs), sessionSwitchMs: { median: fmt(median(switchTimes)), max: fmt(Math.max(...switchTimes)) }, samples: switchTimes.map(fmt) })}`);
});
