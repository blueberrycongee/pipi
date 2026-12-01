import { expect, test } from "nsh/test";
import { fakeBackend } from "../dev/fake-pi";
import type { DaemonSession } from "../pi/daemon";
import { activeToasts, daemonSessions, refreshSessions, upsertDaemonSession, workspaceSessions } from "./app";
import { useBackend } from "./backend";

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
