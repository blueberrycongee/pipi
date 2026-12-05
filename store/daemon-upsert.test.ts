import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { fakeBackend } from "../dev/fake-pi";
import type { DaemonSession } from "../pi/daemon";
import { activeToasts, daemonSessionOfId, daemonSessions, refreshSessions, upsertDaemonSession, upsertDaemonSessions, workspaceSessions } from "./app";
import { useBackend } from "./backend";
import { rememberWorkspace } from "./prefs";

// Registry-update performance semantics: exact clones must not repaint the
// sidebar signal, while unread/status transitions and nested business fields
// must never be swallowed. Session-list refreshes coalesce without going stale.
//
//   nsh test store/daemon-upsert.test.ts

const baseDaemonSession = (id: string, title = "Perf child"): DaemonSession => ({
  id,
  title,
  cwd: `/tmp/${id}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  unreadCount: 0,
  loaded: true,
  depth: 0,
  createdAt: 1,
  lastActive: 1,
});

test("an unchanged daemon push reuses the session and array references", () => {
  useBackend(fakeBackend({ sessions: [] }));
  const session: DaemonSession = {
    ...baseDaemonSession("s_perf_equal"),
    persona: true,
    personaId: "writer",
    choice: {
      model: { provider: "anthropic", id: "claude" },
      thinkingLevel: "medium",
      modelConfigs: { streaming: true, mode: "fast" },
    },
    worktree: { path: "/tmp/wt", branch: "wt-branch", baseCwd: "/tmp", dirty: false },
  };
  upsertDaemonSession(session);
  const listBefore = daemonSessions();
  const heldBefore = listBefore.find((item) => item.id === session.id);
  expect(heldBefore).toBeTruthy();

  upsertDaemonSession(JSON.parse(JSON.stringify(session)) as DaemonSession);
  expect(daemonSessions()).toBe(listBefore);
  expect(daemonSessions().find((item) => item.id === session.id)).toBe(heldBefore);
});

test("semantic equality never swallows nested, unread, or toast-carrying changes", () => {
  useBackend(fakeBackend({ sessions: [] }));
  const title = "Perf unread child";
  const session = baseDaemonSession("s_perf_unread", title);
  upsertDaemonSession(session);
  const idleList = daemonSessions();

  upsertDaemonSession({ ...session, worktree: { path: "/tmp/wt", branch: "changed", dirty: true }, lastActive: 2 });
  expect(daemonSessions()).not.toBe(idleList);

  upsertDaemonSession({ ...daemonSessions().find((item) => item.id === session.id)!, status: "working", lastActive: 3 });
  const beforeToast = activeToasts().length;
  upsertDaemonSession({ ...daemonSessions().find((item) => item.id === session.id)!, status: "idle", unread: true, unreadCount: 1, lastActive: 4 });

  const held = daemonSessions().find((item) => item.id === session.id);
  expect(held?.unread).toBe(true);
  expect(held?.unreadCount).toBe(1);
  expect(activeToasts().length).toBeGreaterThan(beforeToast);
  expect(activeToasts().some((toast) => toast.text.includes(title))).toBe(true);
});

test("refreshSessions coalesces bursts and trailing scans without going stale", async () => {
  const burstCwd = "/tmp/refresh-burst-perf";
  const trailingCwd = "/tmp/refresh-trailing-perf";
  const newest = { path: "/sessions/newest.jsonl", id: "newest", firstMessage: "latest", messageCount: 2, created: 1, modified: 2 };
  const older = { path: "/sessions/older.jsonl", id: "older", firstMessage: "older", messageCount: 1, created: 1, modified: 1 };
  const newer = { path: "/sessions/newer.jsonl", id: "newer", firstMessage: "newer", messageCount: 2, created: 1, modified: 2 };
  let burstCalls = 0;
  let trailingCalls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const backing = fakeBackend({ sessions: [] });
  useBackend({
    ...backing,
    async listSessions(cwd) {
      if (cwd === burstCwd) {
        burstCalls++;
        return [newest];
      }
      if (cwd === trailingCwd) {
        trailingCalls++;
        if (trailingCalls === 1) {
          await firstGate;
          return [older];
        }
        return [newer];
      }
      return [];
    },
  });

  const first = refreshSessions(burstCwd);
  const second = refreshSessions(burstCwd);
  const third = refreshSessions(burstCwd);
  expect(second).toBe(third);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(burstCalls).toBe(0);
  await Promise.all([first, second, third]);
  expect(burstCalls).toBe(1);
  expect(workspaceSessions()[burstCwd]?.[0]?.path).toBe(newest.path);

  const initial = refreshSessions(trailingCwd);
  await new Promise((resolve) => setTimeout(resolve, 180));
  expect(trailingCalls).toBe(1);
  const trailingA = refreshSessions(trailingCwd);
  const trailingB = refreshSessions(trailingCwd);
  expect(trailingA).toBe(trailingB);
  releaseFirst();
  await Promise.all([initial, trailingA, trailingB]);
  expect(trailingCalls).toBe(2);
  expect(workspaceSessions()[trailingCwd]?.[0]?.path).toBe(newer.path);
});

test("200-session control-plane upserts stay indexed, targeted, and reference-stable", () => {
  useBackend(fakeBackend({ sessions: [] }));
  const sessions = Array.from({ length: 200 }, (_, index) => ({
    ...baseDaemonSession(`s_perf_cp_${index}`, `Control plane ${index}`),
    cwd: `/tmp/project-${index % 20}`,
    createdAt: index + 1,
    lastActive: index + 1,
  }));
  const baseline = daemonSessions().length;
  for (const session of sessions) upsertDaemonSession(session);
  expect(daemonSessions().length).toBe(baseline + 200);

  const targetId = "s_perf_cp_100";
  const untouched = daemonSessions().find((session) => session.id === "s_perf_cp_42");
  const started = performance.now();
  let pushes = 0;
  for (let round = 0; round < 200; round++) {
    const held = daemonSessions().find((session) => session.id === targetId)!;
    upsertDaemonSession({ ...held, status: round % 2 === 0 ? "working" : "idle", lastActive: 1000 + round });
    pushes++;
  }
  const changedList = daemonSessions();
  expect(changedList.length).toBe(baseline + 200);
  expect(changedList.find((session) => session.id === "s_perf_cp_42")).toBe(untouched);
  expect(changedList.find((session) => session.id === targetId)?.lastActive).toBe(1199);

  // Exact semantic clones of every record are no-ops: no array broadcast for any of the 200 rows.
  const beforeNoop = daemonSessions();
  for (const session of beforeNoop) {
    upsertDaemonSession(JSON.parse(JSON.stringify(session)) as DaemonSession);
    pushes++;
  }
  const elapsedMs = performance.now() - started;
  expect(daemonSessions()).toBe(beforeNoop);
  expect(changedList.find((session) => session.id === "s_perf_cp_42")).toBe(untouched);
  expect(elapsedMs).toBeLessThan(2000);
  console.log(`CONTROL_PLANE_200 ${JSON.stringify({ sessions: 200, pushes, elapsedMs: Math.round(elapsedMs * 100) / 100 })}`);
});

test("background upsert workspace scans trailing-debounce per cwd and ignore non-settling chatter", async () => {
  // Only a listed folder has a session list to refresh: an unlisted or scratch
  // `cwd` is never scanned behind the person's back.
  const cwd = "/Users/pip/code/refresh-daemon-upsert-debounce";
  const chatterCwd = "/Users/pip/code/refresh-daemon-upsert-chatter";
  rememberWorkspace(cwd);
  rememberWorkspace(chatterCwd);
  let calls = 0;
  let chatterCalls = 0;
  const backing = fakeBackend({ sessions: [] });
  useBackend({
    ...backing,
    async listSessions(target) {
      if (target === cwd) calls++;
      if (target === chatterCwd) chatterCalls++;
      return [];
    },
  });

  for (let index = 0; index < 6; index++) {
    upsertDaemonSession({ ...baseDaemonSession(`s_debounce_${index}`), cwd, file: `/sessions/d${index}.jsonl` });
  }
  upsertDaemonSession({ ...baseDaemonSession("s_debounce_chatter"), cwd: chatterCwd, title: "before", status: "working" });
  upsertDaemonSession({ ...baseDaemonSession("s_debounce_chatter"), cwd: chatterCwd, title: "after", status: "working" });

  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(calls).toBe(0);
  expect(chatterCalls).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 1550));
  expect(calls).toBe(1);
  expect(chatterCalls).toBe(0);

  upsertDaemonSession({ ...baseDaemonSession("s_debounce_chatter"), cwd: chatterCwd, title: "after", status: "idle" });
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(chatterCalls).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 1550));
  expect(chatterCalls).toBe(1);
});

test("bulk upsertDaemonSessions ingests 400 sessions in O(N) with a single reactive broadcast", () => {
  useBackend(fakeBackend({ sessions: [] }));
  const incoming: DaemonSession[] = Array.from({ length: 400 }, (_, i) => ({
    ...baseDaemonSession(`s_bulk_hello_${i}`, `Bulk ${i}`),
    cwd: `/tmp/bulk-repo-${i % 10}`,
    parentId: i >= 200 ? `s_bulk_hello_${i - 200}` : undefined,
    createdAt: 10_000 + i,
    lastActive: 10_000 + i,
  }));

  let broadcasts = 0;
  effect(() => {
    daemonSessions();
    broadcasts++;
  });
  broadcasts = 0;

  upsertDaemonSessions(incoming, { hydrate: true });
  expect(broadcasts).toBe(1);
  expect(daemonSessionOfId("s_bulk_hello_0")?.title).toBe("Bulk 0");
  expect(daemonSessionOfId("s_bulk_hello_399")?.parentId).toBe("s_bulk_hello_199");

  // Re-ingesting exact semantic clones publishes zero broadcasts.
  broadcasts = 0;
  upsertDaemonSessions(JSON.parse(JSON.stringify(incoming)) as DaemonSession[], { hydrate: true });
  expect(broadcasts).toBe(0);
});
