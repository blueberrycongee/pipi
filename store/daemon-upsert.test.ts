import * as fs from "fs/promises";
import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { fakeBackend } from "../dev/fake-pi";
import { isMobile } from "../lib/layout";
import type { DaemonSession } from "../pi/daemon";
import {
  activeDaemonSessionCount,
  activeToasts,
  daemonRunningOf,
  daemonSessionOfId,
  daemonSessions,
  daemonSessionTopology,
  daemonStatusOf,
  daemonTopologyOfId,
  daemonUnreadCountOf,
  daemonVolatileOf,
  personalAgents,
  refreshAgents,
  refreshSessions,
  showChat,
  upsertDaemonSession,
  upsertDaemonSessions,
  workspaceSessions,
} from "./app";
import { useBackend } from "./backend";
import { closeDoc, docText, ensureDoc } from "./docs";
import { rememberWorkspace } from "./prefs";
import { closeSplit, openSplit } from "./split";
import { docWatchProbe, visibleDocPaths } from "./tabs";

async function removeTree(target: string) {
  const stat = await fs.stat(target).catch(() => undefined);
  if (!stat) return;
  if (!stat.isDirectory()) {
    await fs.unlink(target).catch(() => undefined);
    return;
  }
  for (const name of await fs.readdir(target).catch(() => [] as string[])) {
    await removeTree(`${target}/${name}`);
  }
  await fs.rmdir(target).catch(() => undefined);
}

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

test("visible reply notification fields update as volatile state without topology churn", () => {
  useBackend(fakeBackend({ sessions: [] }));
  const session: DaemonSession = {
    ...baseDaemonSession("s_visible_notify_volatile"),
    persona: true,
    personaId: "writer",
    visibleReplySeq: 0,
  };
  upsertDaemonSession(session);
  const topologyBefore = daemonTopologyOfId(session.id);

  upsertDaemonSession({
    ...session,
    visibleReplySeq: 1,
    visibleReplyKind: "reply",
    lastVisibleReplyPreview: "A visible answer",
  });
  expect(daemonVolatileOf(session.id)?.visibleReplySeq).toBe(1);
  expect(daemonVolatileOf(session.id)?.visibleReplyKind).toBe("reply");
  expect(daemonVolatileOf(session.id)?.lastVisibleReplyPreview).toBe("A visible answer");
  expect(daemonTopologyOfId(session.id)).toBe(topologyBefore);

  const listBefore = daemonSessions();
  upsertDaemonSession({
    ...session,
    visibleReplySeq: 1,
    visibleReplyKind: "reply",
    lastVisibleReplyPreview: "A visible answer",
  });
  expect(daemonSessions()).toBe(listBefore);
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
  if (isMobile()) {
    expect(activeToasts().length).toBe(beforeToast);
  } else {
    expect(activeToasts().length).toBeGreaterThan(beforeToast);
    expect(activeToasts().some((toast) => toast.text.includes(title))).toBe(true);
  }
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

test("50 consecutive volatile activity/lastActive pushes trigger 0 topology recomputes while updating per-ID cells in O(1)", () => {
  useBackend(fakeBackend({ sessions: [] }));
  const bg = {
    ...baseDaemonSession("s_vol_bg", "Background runner"),
    cwd: "/Users/pip/code/pipi",
    file: "/sessions/vol-bg.jsonl",
    status: "working" as const,
    activity: "thinking" as const,
    lastActive: 10_000,
  };
  const untouched = {
    ...baseDaemonSession("s_vol_other", "Quiet sibling"),
    cwd: "/Users/pip/code/pipi",
    file: "/sessions/vol-other.jsonl",
    status: "idle" as const,
    lastActive: 9_000,
  };
  const persona = {
    ...baseDaemonSession("s_vol_pip", "Pip"),
    persona: true,
    personaId: "vol-test-pip",
    cwd: "/Users/pip/.pipi/persona-vol",
    status: "idle" as const,
    lastActive: 8_000,
  };
  upsertDaemonSessions([bg, untouched, persona]);

  let topologyRuns = 0;
  let personalRuns = 0;
  let bgVolatileRuns = 0;
  let otherVolatileRuns = 0;
  effect(() => {
    daemonSessionTopology();
    topologyRuns++;
  });
  effect(() => {
    personalAgents();
    personalRuns++;
  });
  effect(() => {
    daemonVolatileOf(bg.id);
    bgVolatileRuns++;
  });
  effect(() => {
    daemonVolatileOf(untouched.id);
    otherVolatileRuns++;
  });
  topologyRuns = 0;
  personalRuns = 0;
  bgVolatileRuns = 0;
  otherVolatileRuns = 0;

  const phases = ["thinking", "tool", "writing"] as const;
  for (let i = 1; i <= 50; i++) {
    upsertDaemonSession({
      ...bg,
      activity: phases[i % phases.length],
      lastActive: bg.lastActive + i * 150,
    });
  }

  expect(topologyRuns).toBe(0);
  expect(personalRuns).toBe(0);
  expect(otherVolatileRuns).toBe(0);
  expect(bgVolatileRuns).toBe(50);
  expect(daemonVolatileOf(bg.id)?.activity).toBe(phases[50 % phases.length]);
  expect(daemonVolatileOf(bg.id)?.lastActive).toBe(bg.lastActive + 50 * 150);
  expect(daemonRunningOf(bg.id)).toBe(true);
  expect(daemonStatusOf(bg.id)).toBe("working");

  // Persona volatile updates (status, activity, unread) never disturb topology or personalAgents order.
  for (let i = 1; i <= 10; i++) {
    upsertDaemonSession({
      ...persona,
      status: i < 10 ? "working" : "idle",
      activity: i < 10 ? phases[i % phases.length] : undefined,
      unread: i === 10,
      unreadCount: i === 10 ? 3 : 0,
      lastActive: persona.lastActive + i * 150,
    });
  }
  expect(topologyRuns).toBe(0);
  expect(personalRuns).toBe(0);
  expect(daemonStatusOf(persona.id)).toBe("idle");
  expect(daemonUnreadCountOf(persona.id)).toBe(3);

  // Structural visibility flip on an unlisted /tmp child (working -> idle, !unread) MUST bump topology so Recent drops it.
  const scratchChild: DaemonSession = {
    ...baseDaemonSession("s_vol_scratch", "Scratch child"),
    cwd: "/tmp/pipi-ws/scratch-vol",
    parentId: persona.id,
    initiator: persona.id,
    upstreamInitiator: persona.id,
    status: "working",
    activity: "thinking",
    unread: false,
    depth: 1,
    lastActive: 20_000,
  };
  upsertDaemonSession(scratchChild);
  topologyRuns = 0;

  for (let i = 1; i <= 10; i++) {
    upsertDaemonSession({ ...scratchChild, activity: phases[i % phases.length], lastActive: 20_000 + i * 150 });
  }
  expect(topologyRuns).toBe(0);

  upsertDaemonSession({ ...scratchChild, status: "idle", activity: undefined, unread: false, lastActive: 30_000 });
  expect(topologyRuns).toBe(1);
  expect(daemonTopologyOfId(scratchChild.id)?.status).toBe("idle");
  expect(daemonStatusOf(scratchChild.id)).toBe("idle");
});

test("a daemon exit resets its busy counter, and the replacement retires the sessions it forgot", async () => {
  // A daemon that died can never push a settle, a stop or a `session_removed`
  // for what it owned. The busy counter cannot outlive it, and the first full
  // registry the replacement publishes is the truth about which rows survived.
  const backend = fakeBackend({ sessions: [] });
  let exit: (() => void) | undefined;
  useBackend({
    ...backend,
    async connectDaemon(callbacks) {
      exit = callbacks.onExit;
      return backend.connectDaemon!(callbacks);
    },
  });
  await refreshAgents();
  expect(typeof exit).toBe("function");

  const busy: DaemonSession = {
    ...baseDaemonSession("s_exit_busy", "Busy child"),
    file: "/sessions/exit-busy.jsonl",
    status: "working",
    activity: "thinking",
    lastActive: 10,
  };
  const quiet: DaemonSession = {
    ...baseDaemonSession("s_exit_quiet", "Quiet sibling"),
    file: "/sessions/exit-quiet.jsonl",
    status: "idle",
    lastActive: 9,
  };
  // Earlier cases in this file leave their own registry behind: count the delta.
  const baseline = activeDaemonSessionCount();
  upsertDaemonSessions([busy, quiet], { hydrate: true });
  expect(activeDaemonSessionCount()).toBe(baseline + 1);
  expect(daemonVolatileOf(busy.id)?.activity).toBe("thinking");

  exit!();
  expect(activeDaemonSessionCount()).toBe(0);

  // The replacement hydrates without the busy session: nothing will ever retire
  // it, so the full registry does — its row, its per-ID cells and its count.
  upsertDaemonSessions([quiet], { hydrate: true });
  expect(daemonSessions().map((session) => session.id)).toEqual([quiet.id]);
  expect(daemonSessionOfId(busy.id)).toBe(undefined);
  expect(daemonVolatileOf(busy.id)).toBe(undefined);
  expect(activeDaemonSessionCount()).toBe(0);

  // A session the replacement does list keeps its row and its cells.
  expect(daemonSessionOfId(quiet.id)?.title).toBe("Quiet sibling");
  expect(daemonVolatileOf(quiet.id)?.status).toBe("idle");

  // An empty full registry retires everything the dead daemon left.
  await refreshAgents();
  exit!();
  upsertDaemonSessions([], { hydrate: true });
  expect(daemonSessions()).toEqual([]);
  expect(activeDaemonSessionCount()).toBe(0);
});

test("reconnecting to a daemon where all busy sessions survive restores activeDaemonSessionCount", async () => {
  const backend = fakeBackend({ sessions: [] });
  let exit: (() => void) | undefined;
  useBackend({
    ...backend,
    async connectDaemon(callbacks) {
      exit = callbacks.onExit;
      return backend.connectDaemon!(callbacks);
    },
  });
  await refreshAgents();
  expect(typeof exit).toBe("function");

  const busyA: DaemonSession = {
    ...baseDaemonSession("s_survive_busy_a", "Surviving busy A"),
    file: "/sessions/survive-busy-a.jsonl",
    status: "working",
    activity: "tool",
    lastActive: 100,
  };
  const busyB: DaemonSession = {
    ...baseDaemonSession("s_survive_busy_b", "Surviving busy B"),
    file: "/sessions/survive-busy-b.jsonl",
    status: "working",
    activity: "writing",
    lastActive: 101,
  };
  const quiet: DaemonSession = {
    ...baseDaemonSession("s_survive_quiet", "Surviving quiet"),
    file: "/sessions/survive-quiet.jsonl",
    status: "idle",
    lastActive: 99,
  };

  upsertDaemonSessions([busyA, busyB, quiet], { hydrate: true });
  expect(activeDaemonSessionCount()).toBe(2);

  // Socket drop resets the busy count to 0 while keeping the list intact.
  exit!();
  expect(activeDaemonSessionCount()).toBe(0);

  // Reconnect hydrates the exact same sessions (gone.length === 0, unchanged clones):
  // activeDaemonSessionCount must recover to 2 instead of staying stuck at 0.
  upsertDaemonSessions(JSON.parse(JSON.stringify([busyA, busyB, quiet])) as DaemonSession[], { hydrate: true });
  expect(activeDaemonSessionCount()).toBe(2);
  expect(daemonSessionOfId(busyA.id)?.status).toBe("working");
  expect(daemonSessionOfId(busyB.id)?.status).toBe("working");

  // Reconnect with all prior busy sessions surviving PLUS a new busy session (still gone.length === 0).
  await refreshAgents();
  exit!();
  expect(activeDaemonSessionCount()).toBe(0);
  const busyC: DaemonSession = {
    ...baseDaemonSession("s_survive_busy_c", "New busy C"),
    file: "/sessions/survive-busy-c.jsonl",
    status: "working",
    activity: "thinking",
    lastActive: 102,
  };
  upsertDaemonSessions([busyA, busyB, busyC, quiet], { hydrate: true });
  expect(activeDaemonSessionCount()).toBe(3);

  // Clean up registry for subsequent tests.
  await refreshAgents();
  exit!();
  upsertDaemonSessions([], { hydrate: true });
  expect(activeDaemonSessionCount()).toBe(0);
});

test("doc disk watch covers split documents and does not restart on landed edits or 1 <-> 2 daemon count changes", async () => {
  const dir = `/tmp/pipi-doc-watch-p12-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const docPath = `${dir}/split-note.md`;
  try {
    useBackend(fakeBackend({ sessions: [] }));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(docPath, "# Split Note\n\nVersion one.\n");

    showChat();
    openSplit({ kind: "doc", path: docPath }, "right");
    await ensureDoc(docPath);
    expect(visibleDocPaths()).toEqual([docPath]);

    const startsBefore = docWatchProbe.starts;
    const worker1: DaemonSession = {
      ...baseDaemonSession("s_watch_1", "Watch worker 1"),
      status: "working",
      lastActive: 200,
    };
    const worker2: DaemonSession = {
      ...baseDaemonSession("s_watch_2", "Watch worker 2"),
      status: "working",
      lastActive: 201,
    };

    // 0 -> 1 busy daemon session starts the watch exactly once.
    upsertDaemonSession(worker1);
    expect(activeDaemonSessionCount()).toBe(1);
    expect(docWatchProbe.starts).toBe(startsBefore + 1);

    // A landed disk edit reconciles into the open split doc without restarting the watch.
    await fs.writeFile(docPath, "# Split Note\n\nVersion two.\n");
    const deadline = Date.now() + 5000;
    while (!(docText(docPath) ?? "").includes("Version two.") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    expect(docText(docPath) ?? "").toContain("Version two.");
    expect(docWatchProbe.starts).toBe(startsBefore + 1);

    // Unrelated daemon count transitions (1 -> 2 -> 1) keep the watch running without restarting.
    upsertDaemonSession(worker2);
    expect(activeDaemonSessionCount()).toBe(2);
    expect(docWatchProbe.starts).toBe(startsBefore + 1);

    upsertDaemonSession({ ...worker2, status: "idle", lastActive: 202 });
    expect(activeDaemonSessionCount()).toBe(1);
    expect(docWatchProbe.starts).toBe(startsBefore + 1);

    // Settling the last busy session tears down the watch cleanly.
    upsertDaemonSession({ ...worker1, status: "idle", lastActive: 203 });
    expect(activeDaemonSessionCount()).toBe(0);
    expect(docWatchProbe.active).toBe(0);
  } finally {
    closeSplit();
    await closeDoc(docPath).catch(() => undefined);
    await removeTree(dir);
  }
});
