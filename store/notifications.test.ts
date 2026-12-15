import { expect, test } from "nsh/test";
import type { DaemonSession, GroupMessage, GroupRecord } from "../pi/daemon";
import {
  closeDesktopNotification,
  configureNotificationsForTest,
  ingestDaemonSessionsForNotifications,
  ingestGroupMessageForNotification,
  notificationPermission,
  resetNotificationsForTest,
  forgetDaemonSessionNotification,
  toggleDesktopNotifications,
  type DesktopNotificationNative,
  type DesktopNotificationPermission,
  type DesktopNotificationTarget,
} from "./notifications";
import { desktopNotifications, setDesktopNotifications } from "./prefs";
import { previewMarkdownSource } from "../sidecar/preview-text.mjs";

type ShownNotification = { id: string; title: string; body: string; silent?: boolean; sound?: string };

type FakeNative = DesktopNotificationNative & {
  shown: ShownNotification[];
  showCalls: ShownNotification[];
  closed: string[];
  permissionCalls: number;
  requestCalls: number;
  permissionValue: DesktopNotificationPermission;
  requestOutcome: DesktopNotificationPermission;
  emitPress(id: string): void;
};

function fakeNative(permission: DesktopNotificationPermission = "granted"): FakeNative {
  const listeners = new Set<(event: { id?: string }) => void>();
  const fake: FakeNative = {
    shown: [],
    showCalls: [],
    closed: [],
    permissionCalls: 0,
    requestCalls: 0,
    permissionValue: permission,
    requestOutcome: "granted",
    async permission() {
      fake.permissionCalls++;
      return fake.permissionValue;
    },
    async requestPermission() {
      fake.requestCalls++;
      fake.permissionValue = fake.requestOutcome;
      return fake.permissionValue;
    },
    async show(options: ShownNotification) {
      fake.showCalls.push(options);
      const at = fake.shown.findIndex((item) => item.id === options.id);
      if (at >= 0) fake.shown[at] = options;
      else fake.shown.push(options);
      return true;
    },
    async close(id: string) {
      fake.closed.push(id);
    },
    on(event: "press", listener: (event: { id?: string }) => void) {
      if (event !== "press") return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emitPress(id: string) {
      for (const listener of [...listeners]) listener({ id });
    },
  };
  return fake;
}

function personaSession(id: string, patch: Partial<DaemonSession> = {}): DaemonSession {
  return {
    id,
    title: `Agent ${id}`,
    cwd: "/tmp/pipi-notifications",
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
    persona: true,
    personaId: id,
    visibleReplySeq: 0,
    ...patch,
  };
}

function groupRecord(id: string, name = "Command Room"): GroupRecord {
  return {
    id,
    name,
    memberPersonaIds: ["alpha", "beta"],
    defaultPersonaId: "alpha",
    createdAt: 1,
    updatedAt: 1,
    unreadCount: 0,
    messages: [],
  };
}

function groupMessage(id: string, patch: Partial<GroupMessage> = {}): GroupMessage {
  return {
    id,
    role: "assistant",
    senderPersonaId: "alpha",
    senderName: "Antigravity",
    text: "hello",
    at: 1,
    ...patch,
  };
}

function configureEnabled(native: FakeNative, options: Parameters<typeof configureNotificationsForTest>[0] = {}) {
  setDesktopNotifications(true);
  configureNotificationsForTest({
    native,
    desktop: true,
    foreground: false,
    permission: "granted",
    ...options,
  });
}

function cleanupNotificationTest() {
  setDesktopNotifications(false);
  notificationPermission.set("default");
  resetNotificationsForTest();
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("desktop notification permission is requested only by the toggle and refusal stays quiet", async () => {
  const native = fakeNative("default");
  configureNotificationsForTest({ native, desktop: true, permission: "default" });
  try {
    expect(desktopNotifications()).toBe(false);
    expect(await toggleDesktopNotifications(true)).toBe(true);
    expect(native.permissionCalls).toBe(1);
    expect(native.requestCalls).toBe(1);
    expect(desktopNotifications()).toBe(true);
    expect(notificationPermission()).toBe("granted");

    expect(await toggleDesktopNotifications(false)).toBe(false);
    expect(native.requestCalls).toBe(1);
    expect(desktopNotifications()).toBe(false);

    native.permissionValue = "denied";
    native.requestOutcome = "denied";
    expect(await toggleDesktopNotifications(true)).toBe(false);
    expect(native.requestCalls).toBe(1);
    expect(desktopNotifications()).toBe(false);
    expect(notificationPermission()).toBe("denied");

    native.permissionValue = "unavailable";
    native.requestOutcome = "unavailable";
    expect(await toggleDesktopNotifications(true)).toBe(false);
    expect(native.requestCalls).toBe(1);
    expect(desktopNotifications()).toBe(false);
    expect(notificationPermission()).toBe("unavailable");
  } finally {
    cleanupNotificationTest();
  }
});

test("persona reply baselines never backfill and stable ids collapse successive notifications", () => {
  const native = fakeNative();
  configureEnabled(native);
  try {
    const base = personaSession("s_notify_base", { title: "Writer" });
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 3 }], { hydrate: true });
    expect(native.shown).toHaveLength(0);

    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 3, visibleReplyKind: "reply", lastVisibleReplyPreview: "old" }]);
    expect(native.shown).toHaveLength(0);

    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 4, visibleReplyKind: "reply", lastVisibleReplyPreview: "A clean reply" }]);
    expect(native.shown).toHaveLength(1);
    expect(native.shown[0]).toMatchObject({ id: "persona:s_notify_base", title: "Writer", body: "A clean reply" });

    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 5, visibleReplyKind: "reply", lastVisibleReplyPreview: "Another reply" }]);
    expect(native.showCalls).toHaveLength(2);
    expect(native.showCalls.map((item) => item.id)).toEqual(["persona:s_notify_base", "persona:s_notify_base"]);
    expect(native.shown).toHaveLength(1);
    expect(native.shown[0].body).toBe("Another reply");
  } finally {
    cleanupNotificationTest();
  }
});

test("stale compact hydration cannot rewind a newer baseline or replay a suppressed reply", () => {
  const native = fakeNative();
  configureEnabled(native, { foreground: true, isViewingPersona: () => true });
  try {
    const base = personaSession("s_notify_compact");
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 1 }], { hydrate: true });
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 2, visibleReplyKind: "reply", lastVisibleReplyPreview: "seen while open" }]);
    expect(native.shown).toHaveLength(0);

    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 1 }], { hydrate: true });
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 2, visibleReplyKind: "reply", lastVisibleReplyPreview: "seen while open" }]);
    expect(native.shown).toHaveLength(0);

    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 3, visibleReplyKind: "reply", lastVisibleReplyPreview: "newer" }]);
    expect(native.shown).toHaveLength(0);
  } finally {
    cleanupNotificationTest();
  }
});

test("foreground visibility suppresses while background, another surface, and folding still notify", () => {
  const native = fakeNative();
  let foreground = true;
  let viewing = true;
  configureEnabled(native, {
    foreground: () => foreground,
    isViewingPersona: () => viewing,
  });
  try {
    const base = personaSession("s_notify_visibility");
    ingestDaemonSessionsForNotifications([base]);
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 1, visibleReplyKind: "reply", lastVisibleReplyPreview: "visible in primary or split" }]);
    expect(native.shown).toHaveLength(0);

    viewing = false;
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 2, visibleReplyKind: "reply", lastVisibleReplyPreview: "foreground elsewhere" }]);
    expect(native.shown).toHaveLength(1);
    expect(native.shown[0].body).toBe("foreground elsewhere");

    viewing = true;
    foreground = false;
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 3, visibleReplyKind: "reply", lastVisibleReplyPreview: "background even though open" }]);
    expect(native.showCalls).toHaveLength(2);
    expect(native.showCalls.map((item) => item.id)).toEqual(["persona:s_notify_visibility", "persona:s_notify_visibility"]);
    expect(native.shown).toHaveLength(1);
    expect(native.shown[0].body).toBe("background even though open");

    setDesktopNotifications(false);
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 4, visibleReplyKind: "reply", lastVisibleReplyPreview: "preference off" }]);
    expect(native.showCalls).toHaveLength(2);
  } finally {
    cleanupNotificationTest();
  }
});

test("persona kinds use restrained localized fallbacks and failure previews", () => {
  const native = fakeNative();
  configureEnabled(native);
  try {
    const fire = (id: string, kind: DaemonSession["visibleReplyKind"], preview = "") => {
      const base = personaSession(id, { title: "Pip" });
      ingestDaemonSessionsForNotifications([base]);
      ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 1, visibleReplyKind: kind, lastVisibleReplyPreview: preview }]);
    };
    fire("s_kind_reply", "reply");
    fire("s_kind_card", "card");
    fire("s_kind_card_preview", "card", "Preview text attached to the card");
    fire("s_kind_blocked", "blocked");
    fire("s_kind_failed_empty", "failed");
    fire("s_kind_failed_preview", "failed", "provider exploded");

    expect(native.shown.map((item) => item.body)).toEqual([
      "Sent a new reply.",
      "Shared a new item.",
      "Preview text attached to the card",
      "Waiting for your confirmation.",
      "Needs your attention.",
      "provider exploded",
    ]);
  } finally {
    cleanupNotificationTest();
  }
});

test("non-persona sessions never fire even when their volatile cursor changes", () => {
  const native = fakeNative();
  configureEnabled(native);
  try {
    const base = personaSession("s_not_persona", { persona: false, visibleReplySeq: 0 });
    ingestDaemonSessionsForNotifications([base]);
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 1, visibleReplyKind: "reply", lastVisibleReplyPreview: "ordinary coding reply" }]);
    expect(native.shown).toHaveLength(0);
  } finally {
    cleanupNotificationTest();
  }
});

test("group notifications format sender and cleaned markdown, fall back for attachments, and dedupe message ids", () => {
  const native = fakeNative();
  configureEnabled(native);
  try {
    const group = groupRecord("g_notify", "Command Room");
    ingestGroupMessageForNotification("g_notify", groupMessage("gm_user", { role: "user" }), group);
    expect(native.shown).toHaveLength(0);

    ingestGroupMessageForNotification(
      "g_notify",
      groupMessage("gm_markdown", { text: "## Release\n\n**Report** [shipped](https://example.com) in `production`" }),
      group,
    );
    expect(native.shown).toHaveLength(1);
    expect(native.shown[0]).toMatchObject({
      id: "group:g_notify",
      title: "Command Room",
      body: "Antigravity: Release Report shipped in production",
    });

    ingestGroupMessageForNotification(
      "g_notify",
      groupMessage("gm_markdown", { text: "a duplicate must never arrive twice" }),
      group,
    );
    expect(native.shown).toHaveLength(1);

    ingestGroupMessageForNotification(
      "g_notify",
      groupMessage("gm_attachment", { senderName: "Beta", text: "  \u200b ", attachments: ["/tmp/result.png"] }),
      group,
    );
    expect(native.showCalls).toHaveLength(2);
    expect(native.showCalls.map((item) => item.body)).toEqual(["Antigravity: Release Report shipped in production", "Beta: Shared an attachment."]);
    expect(native.shown).toHaveLength(1);
    expect(native.shown[0].body).toBe("Beta: Shared an attachment.");

    ingestGroupMessageForNotification("g_notify", groupMessage("gm_long", { senderName: undefined, text: `start ${"x".repeat(180)}` }), group);
    const longBody = native.showCalls.at(-1)?.body ?? "";
    expect([...longBody].length).toBe(140);
    expect(longBody.endsWith("…")).toBe(true);
  } finally {
    cleanupNotificationTest();
  }
});

test("group notification gates skip cleanup work, and unmatched brackets stay linear", () => {
  const native = fakeNative();
  let foreground = false;
  configureEnabled(native, { foreground: () => foreground, isViewingGroup: () => true });
  try {
    const hostile = "[".repeat(16_000);
    const group = groupRecord("g_gate_perf", "Perf Room");
    const ingestBurst = (prefix: string) => {
      const started = performance.now();
      for (let i = 0; i < 200; i++) {
        ingestGroupMessageForNotification("g_gate_perf", groupMessage(`${prefix}_${i}`, { text: hostile }), group);
      }
      return performance.now() - started;
    };

    setDesktopNotifications(false);
    expect(ingestBurst("gm_off")).toBeLessThan(50);
    setDesktopNotifications(true);
    foreground = true;
    expect(ingestBurst("gm_visible")).toBeLessThan(50);
    expect(native.showCalls).toHaveLength(0);

    const started = performance.now();
    expect(previewMarkdownSource(hostile)).toBe("");
    expect(performance.now() - started).toBeLessThan(50);
  } finally {
    cleanupNotificationTest();
  }
});

test("notification presses navigate and close; pending cold-start targets stay open", async () => {
  const native = fakeNative();
  const opened: DesktopNotificationTarget[] = [];
  configureEnabled(native, {
    openTarget: (target) => {
      opened.push(target);
      return !(target.kind === "persona" && target.sessionId === "s_missing");
    },
  });
  try {
    native.emitPress("persona:s_ready");
    await tick();
    expect(opened).toEqual([{ kind: "persona", sessionId: "s_ready" }]);
    expect(native.closed).toEqual(["persona:s_ready"]);

    native.emitPress("persona:s_missing");
    await tick();
    expect(opened).toEqual([
      { kind: "persona", sessionId: "s_ready" },
      { kind: "persona", sessionId: "s_missing" },
    ]);
    expect(native.closed).toEqual(["persona:s_ready"]);

    native.emitPress("group:g_ready");
    await tick();
    expect(opened.at(-1)).toEqual({ kind: "group", groupId: "g_ready" });
    expect(native.closed).toEqual(["persona:s_ready", "group:g_ready"]);

    closeDesktopNotification("persona:s_ready");
    expect(native.closed).toEqual(["persona:s_ready", "group:g_ready", "persona:s_ready"]);
  } finally {
    cleanupNotificationTest();
  }
});

test("forgetting a removed session makes its next sighting a fresh baseline", () => {
  const native = fakeNative();
  configureEnabled(native);
  try {
    const base = personaSession("s_removed_notify");
    ingestDaemonSessionsForNotifications([base]);
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 1, visibleReplyKind: "reply", lastVisibleReplyPreview: "before removal" }]);
    expect(native.shown).toHaveLength(1);

    forgetDaemonSessionNotification("s_removed_notify");
    ingestDaemonSessionsForNotifications([{ ...base, visibleReplySeq: 1, visibleReplyKind: "reply", lastVisibleReplyPreview: "same old seq" }]);
    expect(native.shown).toHaveLength(1);
  } finally {
    cleanupNotificationTest();
  }
});



test("live daemon registry and group frames notify through production ingestion wiring", async () => {
  const native = fakeNative();
  setDesktopNotifications(true);
  configureNotificationsForTest({ native, desktop: true, foreground: false, permission: "granted" });
  const { fakeBackend, fakeDaemonHarness } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const writer = personaSession("s_live_notify", { title: "Live Writer", visibleReplySeq: 0 });
  const alpha = personaSession("s_alpha_live", { title: "Alpha", personaId: "alpha", visibleReplySeq: 0 });
  const beta = personaSession("s_beta_live", { title: "Beta", personaId: "beta", visibleReplySeq: 0 });
  const group = groupRecord("g_live_notify", "Live Room");
  useBackend(fakeBackend({ sessions: [], daemonSessions: [writer, alpha, beta], groups: [group] }));
  try {
    await store.boot();
    await tick();
    expect(native.showCalls).toHaveLength(0);

    expect(fakeDaemonHarness.updateSession?.("s_live_notify", {
      visibleReplySeq: 1,
      visibleReplyKind: "reply",
      lastVisibleReplyPreview: "**Live** [reply](https://example.com)",
    })).toBe(true);
    await tick();
    expect(native.showCalls).toHaveLength(1);
    expect(native.showCalls[0]).toMatchObject({ id: "persona:s_live_notify", title: "Live Writer", body: "Live reply" });

    await store.sendGroupMessageAction("g_live_notify", "hello team", ["alpha"]);
    for (let waited = 0; native.showCalls.length < 2; waited += 10) {
      if (waited > 1000) throw new Error("timed out waiting for the live group notification");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(native.showCalls[1].id).toBe("group:g_live_notify");
    expect(native.showCalls[1].title).toBe("Live Room");
    expect(native.showCalls[1].body.startsWith("Alpha: Alpha here — I received")).toBe(true);

    // Returning from an overlay to the already-open group also clears its banner.
    store.openGroupChat("g_live_notify");
    native.closed.length = 0;
    store.showSettings();
    store.leaveStage();
    await tick();
    expect(native.closed).toContain("group:g_live_notify");
  } finally {
    store.shutdownStore();
    cleanupNotificationTest();
  }
});


test("a group visible in the split pane is marked read instead of left unread", async () => {
  const native = fakeNative();
  setDesktopNotifications(true);
  configureNotificationsForTest({ native, desktop: true, foreground: true, permission: "granted" });
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const splitStore = await import("./split");
  const { groupById } = await import("./groups");
  const alpha = personaSession("s_alpha_split_read", { title: "Alpha", personaId: "alpha", visibleReplySeq: 0 });
  const beta = personaSession("s_beta_split_read", { title: "Beta", personaId: "beta", visibleReplySeq: 0 });
  const group = groupRecord("g_split_read", "Split Room");
  useBackend(fakeBackend({ sessions: [], daemonSessions: [alpha, beta], groups: [group] }));
  try {
    await store.boot();
    await tick();
    splitStore.openSplit({ kind: "group", groupId: "g_split_read", title: "Split Room" });
    await store.sendGroupMessageAction("g_split_read", "hello split", ["alpha"]);
    for (let waited = 0; !(groupById("g_split_read")?.messages.some((message) => message.role === "assistant")); waited += 10) {
      if (waited > 1000) throw new Error("timed out waiting for the split group reply");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    for (let waited = 0; groupById("g_split_read")?.unreadCount !== 0; waited += 10) {
      if (waited > 1000) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(groupById("g_split_read")?.unreadCount).toBe(0);
    expect(native.showCalls).toHaveLength(0);
  } finally {
    splitStore.closeSplit();
    store.shutdownStore();
    cleanupNotificationTest();
  }
});

test("cold-start persona and group presses pend until hydration, navigate, and close", async () => {
  const native = fakeNative();
  configureNotificationsForTest({ native, desktop: true, foreground: false, permission: "granted" });
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const target = personaSession("s_cold_press", { title: "Cold Writer", visibleReplySeq: 1 });
  const group = groupRecord("g_cold_press", "Cold Room");
  useBackend(fakeBackend({ sessions: [], daemonSessions: [target], groups: [group] }));
  try {
    const booting = store.boot();
    native.emitPress("persona:s_cold_press");
    native.emitPress("group:g_cold_press");
    await booting;

    for (let waited = 0; store.currentDaemonId() !== "s_cold_press"; waited += 10) {
      if (waited > 5000) throw new Error("timed out waiting for the pending persona notification target");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(native.closed).toContain("persona:s_cold_press");

    for (let waited = 0; store.currentView().name !== "group" || (store.currentView() as { groupId?: string }).groupId !== "g_cold_press"; waited += 10) {
      if (waited > 5000) throw new Error("timed out waiting for the pending group notification target");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(native.closed).toContain("group:g_cold_press");
  } finally {
    store.shutdownStore();
    cleanupNotificationTest();
  }
});

test("app visibility readers account for primary, split, and inline surfaces", async () => {
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const splitStore = await import("./split");
  useBackend(fakeBackend({ sessions: [] }));
  await store.boot();
  try {
    for (let waited = 0; !store.currentDaemonId(); waited += 10) {
      if (waited > 5000) throw new Error("timed out waiting for the boot session");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const primaryId = store.currentDaemonId()!;
    expect(store.isPersonaSessionVisible(personaSession(primaryId))).toBe(true);
    expect(store.isPersonaSessionVisible(personaSession("s_not_visible_primary"))).toBe(false);

    splitStore.openSplit({ kind: "chat", ref: "daemon:s_split_visible", daemonId: "s_split_visible" });
    expect(store.isPersonaSessionVisible(personaSession("s_split_visible"))).toBe(true);
    splitStore.closeSplit();
    expect(store.isPersonaSessionVisible(personaSession("s_split_visible"))).toBe(false);

    store.openGroupChat("g_primary_visible");
    expect(store.isGroupVisible("g_primary_visible")).toBe(true);
    store.showChat();
    expect(store.isGroupVisible("g_primary_visible")).toBe(false);

    splitStore.openSplit({ kind: "group", groupId: "g_split_visible" });
    expect(store.isGroupVisible("g_split_visible")).toBe(true);
    splitStore.closeSplit();
    expect(store.isGroupVisible("g_split_visible")).toBe(false);

    store.registerInlineDaemon("s_inline_visible", () => true);
    expect(store.isPersonaSessionVisible(personaSession("s_inline_visible"))).toBe(true);
    store.unregisterInlineDaemon("s_inline_visible");
    expect(store.isPersonaSessionVisible(personaSession("s_inline_visible"))).toBe(false);
  } finally {
    splitStore.closeSplit();
    store.shutdownStore();
  }
});
