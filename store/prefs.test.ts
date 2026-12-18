// Per-field reactivity isolation and no-op write guards for `store/prefs.ts`.
//
//   nsh test store/prefs.test.ts
import { effect, Storage } from "nsh";
import { expect, test } from "nsh/test";
import {
  _resetPrefsForTests,
  applyActiveTheme,
  archivedSessions,
  autoDownloadUpdates,
  collapsedWorkspaces,
  cycleSidebar,
  docRankOverrides,
  docsFolder,
  ensureWorkspaceListed,
  externalEditor,
  flushPrefsNow,
  installUpdatesOnQuit,
  isGroupCollapsed,
  isSessionArchived,
  isWorkspaceCollapsed,
  lastActiveWorkspace,
  loadPrefs,
  personaOrder,
  storedPinnedPersonalAgentIds,
  setAccentColor,
  setAutoDownloadUpdates,
  setInstallUpdatesOnQuit,
  setPinnedPersonalAgentIds,
  recentRankOverrides,
  recentWorkspaces,
  rememberWorkspace,
  sessionRankOverrides,
  setActiveWorkspaceOnly,
  setDocRankOverrides,
  setDocsFolderPref,
  setExternalEditor,
  setGroupCollapsed,
  setOpenTabs,
  setPersonaOrder,
  setPrefsPersistDebounceForTest,
  setSessionArchived,
  setSidebarMode,
  setSidebarOpen,
  setSidebarRail,
  setSidebarWidth,
  setWorkspaceCollapsed,
  sidebarMode,
  sidebarOpen,
  sidebarRail,
  storedOpenTabs,
  themeApplyMetrics,
  toggleSidebarHidden,
} from "./prefs";

function track<T>(read: () => T) {
  let runs = 0;
  effect(() => {
    read();
    runs++;
  });
  return {
    get runs() {
      return runs;
    },
    reset() {
      runs = 0;
    },
  };
}

test("setOpenTabs isolates unrelated pref slices and skips identical writes", () => {
  const workspaces = track(() => recentWorkspaces());
  const collapsedWs = track(() => collapsedWorkspaces());
  const wsCollapsed = track(() => isWorkspaceCollapsed("/Users/pip/code/pipi"));
  const groupCollapsed = track(() => isGroupCollapsed("recents"));
  const archived = track(() => archivedSessions());
  const sessionArchived = track(() => isSessionArchived("/sessions/one.jsonl"));
  const recentRanks = track(() => recentRankOverrides());
  const sessionRanks = track(() => sessionRankOverrides("/Users/pip/code/pipi"));
  const docRanks = track(() => docRankOverrides());
  const docs = track(() => docsFolder());
  const tabs = track(() => storedOpenTabs());

  // Reset after initial synchronous subscription runs.
  for (const probe of [workspaces, collapsedWs, wsCollapsed, groupCollapsed, archived, sessionArchived, recentRanks, sessionRanks, docRanks, docs, tabs]) {
    probe.reset();
  }

  setOpenTabs([{ kind: "chat", ref: "/sessions/one.jsonl", file: "/sessions/one.jsonl" }]);
  expect(tabs.runs).toBe(1);
  expect(workspaces.runs).toBe(0);
  expect(collapsedWs.runs).toBe(0);
  expect(wsCollapsed.runs).toBe(0);
  expect(groupCollapsed.runs).toBe(0);
  expect(archived.runs).toBe(0);
  expect(sessionArchived.runs).toBe(0);
  expect(recentRanks.runs).toBe(0);
  expect(sessionRanks.runs).toBe(0);
  expect(docRanks.runs).toBe(0);
  expect(docs.runs).toBe(0);

  // Writing the exact same tab list is a no-op.
  tabs.reset();
  setOpenTabs([{ kind: "chat", ref: "/sessions/one.jsonl", file: "/sessions/one.jsonl" }]);
  expect(tabs.runs).toBe(0);
});

test("rememberWorkspace skips no-op writes and isolates unrelated slices", () => {
  const workspaces = track(() => recentWorkspaces());
  const activeWs = track(() => lastActiveWorkspace());
  const archived = track(() => archivedSessions());
  const docRanks = track(() => docRankOverrides());
  const tabs = track(() => storedOpenTabs());

  rememberWorkspace("/Users/pip/code/pipi");
  for (const probe of [workspaces, activeWs, archived, docRanks, tabs]) probe.reset();

  // Calling rememberWorkspace again for the already-listed active workspace does nothing.
  rememberWorkspace("/Users/pip/code/pipi");
  expect(workspaces.runs).toBe(0);
  expect(activeWs.runs).toBe(0);
  expect(archived.runs).toBe(0);
  expect(docRanks.runs).toBe(0);
  expect(tabs.runs).toBe(0);

  // Switching active workspace to another already-listed folder leaves workspaces array untouched.
  rememberWorkspace("/Users/pip/code/nsh");
  workspaces.reset();
  activeWs.reset();
  archived.reset();
  docRanks.reset();
  rememberWorkspace("/Users/pip/code/pipi");
  expect(workspaces.runs).toBe(0);
  expect(activeWs.runs).toBe(1);
  expect(archived.runs).toBe(0);
  expect(docRanks.runs).toBe(0);
});

test("collapse, archive, and docs prefs only notify their own subscribers", () => {
  const wsCollapsed = track(() => isWorkspaceCollapsed("/Users/pip/code/pipi"));
  const groupCollapsed = track(() => isGroupCollapsed("docs"));
  const archived = track(() => isSessionArchived("/sessions/one.jsonl"));
  const docRanks = track(() => docRankOverrides());
  const docs = track(() => docsFolder());

  for (const probe of [wsCollapsed, groupCollapsed, archived, docRanks, docs]) probe.reset();

  setWorkspaceCollapsed("/Users/pip/code/pipi", true);
  expect(wsCollapsed.runs).toBe(1);
  expect(groupCollapsed.runs).toBe(0);
  expect(archived.runs).toBe(0);
  expect(docRanks.runs).toBe(0);
  expect(docs.runs).toBe(0);

  // No-op collapse does not notify.
  wsCollapsed.reset();
  setWorkspaceCollapsed("/Users/pip/code/pipi", true);
  expect(wsCollapsed.runs).toBe(0);

  // Group collapse, archive, doc ranks, and docs folder each stay isolated.
  setGroupCollapsed("docs", true);
  expect(groupCollapsed.runs).toBe(1);
  expect(wsCollapsed.runs).toBe(0);
  expect(archived.runs).toBe(0);

  setSessionArchived("/sessions/one.jsonl", true, "/Users/pip/code/pipi");
  expect(archived.runs).toBe(1);
  expect(docRanks.runs).toBe(0);
  expect(docs.runs).toBe(0);

  setDocRankOverrides({ "/docs/a.md": 100 });
  expect(docRanks.runs).toBe(1);
  expect(docs.runs).toBe(0);

  setDocsFolderPref("/tmp/custom-docs");
  expect(docs.runs).toBe(1);
  docs.reset();
  setDocsFolderPref("/tmp/custom-docs/");
  expect(docs.runs).toBe(0);
});

test("personaOrder hydrates cleanly, dedupes writes, and isolates unrelated pref slices", async () => {
  await Storage.setItem(
    "pipi.prefs.v1",
    JSON.stringify({ personaOrder: ["writer", "", "writer", "default", 7, null, "researcher"] }),
  );
  await loadPrefs();
  expect(personaOrder()).toEqual(["writer", "default", "researcher"]);

  const order = track(() => personaOrder());
  const tabs = track(() => storedOpenTabs());
  order.reset();
  tabs.reset();

  // Exact rewrites are no-ops; malformed duplicate entries are stripped before comparing.
  setPersonaOrder(["writer", "default", "researcher"]);
  expect(order.runs).toBe(0);
  setPersonaOrder(["writer", "default", "default", "researcher"]);
  expect(order.runs).toBe(0);

  // A real reorder notifies the order's subscribers, and only them.
  setPersonaOrder(["default", "writer", "researcher"]);
  expect(personaOrder()).toEqual(["default", "writer", "researcher"]);
  expect(order.runs).toBe(1);
  expect(tabs.runs).toBe(0);

  order.reset();
  setOpenTabs([{ kind: "chat", ref: "/sessions/persona-order-isolation.jsonl", file: "/sessions/persona-order-isolation.jsonl" }]);
  expect(order.runs).toBe(0);
});

test("the external editor is kept as an id, dropped when it is not one, and writes only on a change", async () => {
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ externalEditor: "cursor" }));
  await loadPrefs();
  expect(externalEditor()).toBe("cursor");

  // What is not an editor's id — a path, a command, another type — is no preference.
  for (const stored of ["/Applications/Cursor.app", "open -a Cursor", "", 7, null, { id: "cursor" }]) {
    await Storage.setItem("pipi.prefs.v1", JSON.stringify({ externalEditor: stored }));
    await loadPrefs();
    expect(externalEditor()).toBeUndefined();
  }

  const editor = track(() => externalEditor());
  const tabs = track(() => storedOpenTabs());
  editor.reset();
  tabs.reset();
  setExternalEditor("vscode-insiders");
  expect(externalEditor()).toBe("vscode-insiders");
  expect(editor.runs).toBe(1);
  expect(tabs.runs).toBe(0);
  setExternalEditor("vscode-insiders");
  expect(editor.runs).toBe(1);
  await flushPrefsNow();
  expect(JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}").externalEditor).toBe("vscode-insiders");

  // "Automatic" clears it.
  setExternalEditor(undefined);
  expect(externalEditor()).toBeUndefined();
  expect(editor.runs).toBe(2);
});

test("pinned Super Agents default to none, and an emptied grid is remembered as empty", async () => {
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({}));
  await loadPrefs();
  expect(storedPinnedPersonalAgentIds()).toEqual([]);

  // Malformed and repeated entries are stripped; anything but a list is "never set".
  await Storage.setItem(
    "pipi.prefs.v1",
    JSON.stringify({ pinnedPersonalAgentIds: ["writer", "", "writer", 7, null, "default"] }),
  );
  await loadPrefs();
  expect(storedPinnedPersonalAgentIds()).toEqual(["writer", "default"]);
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ pinnedPersonalAgentIds: "default" }));
  await loadPrefs();
  expect(storedPinnedPersonalAgentIds()).toEqual([]);

  const pinned = track(() => storedPinnedPersonalAgentIds());
  const order = track(() => personaOrder());
  pinned.reset();
  order.reset();

  // Unpinning everything is the user's own choice: written, kept, and not the default again.
  setPinnedPersonalAgentIds([]);
  expect(storedPinnedPersonalAgentIds()).toEqual([]);
  expect(pinned.runs).toBe(1);
  expect(order.runs).toBe(0);
  await flushPrefsNow();
  expect(JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}").pinnedPersonalAgentIds).toEqual([]);
  await loadPrefs();
  expect(storedPinnedPersonalAgentIds()).toEqual([]);

  // Exact rewrites are no-ops; a real change notifies the pins' subscribers, and only them.
  pinned.reset();
  order.reset();
  setPinnedPersonalAgentIds([]);
  expect(pinned.runs).toBe(0);
  setPinnedPersonalAgentIds(["default", "writer", "default"]);
  expect(storedPinnedPersonalAgentIds()).toEqual(["default", "writer"]);
  expect(pinned.runs).toBe(1);
  setPinnedPersonalAgentIds(["default", "writer"]);
  expect(pinned.runs).toBe(1);
  expect(order.runs).toBe(0);
});

test("a pipi task worktree is remembered as its owning repository, never as a project", () => {
  rememberWorkspace("/Users/pip/code/.pipi-worktrees/pipi/pip-task-abcd");
  expect(recentWorkspaces()).toContain("/Users/pip/code/pipi");
  expect(recentWorkspaces().some((path) => path.includes("/.pipi-worktrees/"))).toBe(false);
  expect(lastActiveWorkspace()).toBe("/Users/pip/code/pipi");

  setSessionArchived("/sessions/worktree.jsonl", true, "/Users/pip/code/.pipi-worktrees/pipi/pip-task-abcd");
  expect(archivedSessions()["/sessions/worktree.jsonl"]?.cwd).toBe("/Users/pip/code/pipi");
});

test("stored workspaces are hydrated with historical pipi-worktrees pollution cleaned", async () => {
  await Storage.setItem(
    "pipi.prefs.v1",
    JSON.stringify({
      workspaces: [
        "/Users/pip/code/pipi",
        "/Users/pip/code/.pipi-worktrees/pipi/pip-old-ghost",
        "/Users/pip/code/.pipi-worktrees/nsh/nsh-0-7-1-g553o",
        "/Users/pip/code/.pipi-worktrees/malformed",
        "/Users/pip/code/real-project",
      ],
      activeWorkspace: "/Users/pip/code/.pipi-worktrees/pipi/pip-old-ghost",
      collapsedWorkspaces: ["/Users/pip/code/.pipi-worktrees/nsh/nsh-0-7-1-g553o"],
      sessionRanks: {
        "/Users/pip/code/.pipi-worktrees/pipi/pip-old-ghost": { "/sessions/a.jsonl": 10 },
      },
      archivedSessions: {
        "/sessions/archived.jsonl": { archivedAt: 1, cwd: "/Users/pip/code/.pipi-worktrees/pipi/pip-old-ghost" },
      },
    }),
  );
  await loadPrefs();
  expect(recentWorkspaces()).toEqual(["/Users/pip/code/pipi", "/Users/pip/code/nsh", "/Users/pip/code/real-project"]);
  expect(lastActiveWorkspace()).toBe("/Users/pip/code/pipi");
  expect(collapsedWorkspaces()).toEqual(["/Users/pip/code/nsh"]);
  expect(archivedSessions()["/sessions/archived.jsonl"]?.cwd).toBe("/Users/pip/code/pipi");
  expect(sessionRankOverrides("/Users/pip/code/pipi")["/sessions/a.jsonl"]).toBe(10);
  expect(recentWorkspaces().some((path) => path.includes("/.pipi-worktrees/"))).toBe(false);
  const persisted = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}");
  expect(persisted.workspaces).toEqual(["/Users/pip/code/pipi", "/Users/pip/code/nsh", "/Users/pip/code/real-project"]);
  expect(JSON.stringify(persisted).includes("/.pipi-worktrees/")).toBe(false);
});


test("temp and scratch folders are never remembered as workspaces, and never adopted by viewing", () => {
  const tempPaths = ["/tmp/pipi-ws/w04", "/private/tmp/pipi-ws/w05", "/var/folders/a/b/T/c", "/tmp/pipi-ws/.pipi-worktrees/repo/task", "/tmp/.pipi-worktrees/malformed"];
  const before = recentWorkspaces().slice();
  for (const path of tempPaths) {
    rememberWorkspace(path);
    ensureWorkspaceListed(path);
  }
  expect(recentWorkspaces()).toEqual(before);
  for (const path of tempPaths) expect(recentWorkspaces()).not.toContain(path);
  expect(lastActiveWorkspace()).not.toBe(tempPaths[0]);

  // Viewing an unlisted real folder marks nothing and appends nothing.
  const unlisted = "/Users/pip/code/unlisted-repo";
  expect(recentWorkspaces()).not.toContain(unlisted);
  expect(setActiveWorkspaceOnly(unlisted)).toBe(false);
  expect(recentWorkspaces()).not.toContain(unlisted);

  // A listed folder is the only thing "viewing" may mark active.
  rememberWorkspace("/Users/pip/code/listed-repo");
  expect(recentWorkspaces()).toContain("/Users/pip/code/listed-repo");
  rememberWorkspace("/Users/pip/code/pipi");
  expect(setActiveWorkspaceOnly("/Users/pip/code/listed-repo")).toBe(true);
  expect(lastActiveWorkspace()).toBe("/Users/pip/code/listed-repo");
  expect(recentWorkspaces()).toContain("/Users/pip/code/listed-repo");
  expect(recentWorkspaces()).toContain("/Users/pip/code/pipi");
});

test("stored temp workspaces from the overnight incident are migrated out once and never come back", async () => {
  const ghost = Array.from({ length: 14 }, (_, i) => `/tmp/pipi-ws/w${String(i + 4).padStart(2, "0")}`);
  await Storage.setItem(
    "pipi.prefs.v1",
    JSON.stringify({
      workspaces: ["/Users/pip/code/pipi", ...ghost, "/Users/pip/code/nsh"],
      activeWorkspace: ghost[0],
      collapsedWorkspaces: [...ghost, "/Users/pip/code/nsh"],
      sessionRanks: {
        [ghost[0]]: { "/sessions/ghost.jsonl": 10 },
        "/Users/pip/code/pipi": { "/sessions/real.jsonl": 20 },
      },
    }),
  );
  await loadPrefs();
  expect(recentWorkspaces()).toEqual(["/Users/pip/code/pipi", "/Users/pip/code/nsh"]);
  expect(lastActiveWorkspace()).toBe("/Users/pip/code/pipi");
  expect(collapsedWorkspaces()).toEqual(["/Users/pip/code/nsh"]);
  expect(sessionRankOverrides("/Users/pip/code/pipi")["/sessions/real.jsonl"]).toBe(20);
  for (const path of ghost) expect(sessionRankOverrides(path)).toEqual({});

  // The migration is written back, not merely masked: no ghost key survives on disk.
  const persisted = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}");
  expect(persisted.workspaces).toEqual(["/Users/pip/code/pipi", "/Users/pip/code/nsh"]);
  expect(persisted.activeWorkspace).toBe("/Users/pip/code/pipi");
  expect(persisted.collapsedWorkspaces).toEqual(["/Users/pip/code/nsh"]);
  expect(JSON.stringify(persisted).includes("/tmp/pipi-ws/")).toBe(false);
});

test("debounced prefs coalesce bursts into one Storage.setItem and flushPrefsNow persists immediately", async () => {
  await loadPrefs();
  setPrefsPersistDebounceForTest(40);
  const originalSetItem = Storage.setItem.bind(Storage);
  let writes = 0;
  const storageObj = Storage as unknown as { setItem: typeof Storage.setItem };
  storageObj.setItem = (async (k: string, v: string) => {
    if (k === "pipi.prefs.v1") writes++;
    return originalSetItem(k, v);
  }) as typeof Storage.setItem;

  try {
    for (let i = 0; i < 10; i++) {
      setSidebarWidth(250 + i);
    }
    expect(writes).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(writes).toBe(1);
    expect(JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}").sidebarWidth).toBe(259);

    // Rapid mutation followed by flushPrefsNow persists synchronously before quit without waiting.
    writes = 0;
    setSidebarWidth(260);
    setSidebarWidth(264);
    expect(writes).toBe(0);
    await flushPrefsNow();
    expect(writes).toBe(1);
    expect(JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}").sidebarWidth).toBe(264);
  } finally {
    storageObj.setItem = originalSetItem;
    setPrefsPersistDebounceForTest(160);
  }
});

test("chained flushes during an in-flight write serialize strictly in order, final value preserved", async () => {
  await loadPrefs();
  setPrefsPersistDebounceForTest(0);
  const originalSetItem = Storage.setItem.bind(Storage);
  const storageObj = Storage as unknown as { setItem: typeof Storage.setItem };
  const writes: number[] = [];
  const pending: Array<() => void> = [];
  storageObj.setItem = ((k: string, v: string) => {
    if (k !== "pipi.prefs.v1") return originalSetItem(k, v);
    writes.push(JSON.parse(v).sidebarWidth);
    return new Promise<void>((resolve) => pending.push(() => resolve(originalSetItem(k, v).then(() => undefined))));
  }) as typeof Storage.setItem;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  try {
    // W1 starts and blocks inside Storage; W2 chains behind it.
    setSidebarWidth(271);
    expect(writes).toEqual([271]);
    setSidebarWidth(272);
    expect(writes).toEqual([271]);

    // W1's storage resolves: its tail runs while W2 is still in flight. A write
    // started now must not run beside W2 — it chains behind the whole chain.
    pending.shift()!();
    await tick();
    expect(writes).toEqual([271, 272]);
    setSidebarWidth(273);
    expect(writes).toEqual([271, 272]);

    // Draining the chain writes every snapshot in order, newest last.
    while (pending.length) {
      pending.shift()!();
      await tick();
    }
    expect(writes).toEqual([271, 272, 273]);
    await flushPrefsNow();
    expect(JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}").sidebarWidth).toBe(273);
  } finally {
    while (pending.length) pending.shift()!();
    storageObj.setItem = originalSetItem;
    setPrefsPersistDebounceForTest(160);
  }
});

test("3-state sidebar prefs (hidden / rail / full): hydration, persistence, isolation, and compact drawer fallback", async () => {
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({}));
  await loadPrefs();
  expect(sidebarOpen()).toBe(true);
  expect(sidebarRail()).toBe(false);
  expect(sidebarMode()).toBe("full");

  // Malformed stored sidebarRail falls back to false; true hydrates cleanly.
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ sidebarRail: "yes" }));
  await loadPrefs();
  expect(sidebarRail()).toBe(false);

  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ sidebarOpen: true, sidebarRail: true }));
  await loadPrefs();
  expect(sidebarOpen()).toBe(true);
  expect(sidebarRail()).toBe(true);
  expect(sidebarMode()).toBe("rail");

  // Reactivity isolation: changing sidebarRail does not notify unrelated pref slices.
  const railProbe = track(() => sidebarRail());
  const modeProbe = track(() => sidebarMode());
  const tabsProbe = track(() => storedOpenTabs());
  railProbe.reset();
  modeProbe.reset();
  tabsProbe.reset();

  setSidebarRail(false);
  expect(sidebarRail()).toBe(false);
  expect(sidebarMode()).toBe("full");
  expect(railProbe.runs).toBe(1);
  expect(modeProbe.runs).toBe(1);
  expect(tabsProbe.runs).toBe(0);

  // No-op write skips subscribers.
  railProbe.reset();
  setSidebarRail(false);
  expect(railProbe.runs).toBe(0);

  // Persists sidebarRail cleanly alongside sidebarOpen.
  setSidebarRail(true);
  await flushPrefsNow();
  const persisted = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}") as { sidebarOpen?: boolean; sidebarRail?: boolean };
  expect(persisted.sidebarOpen).toBe(true);
  expect(persisted.sidebarRail).toBe(true);

  // Hidden state preserves stored sidebarRail for restore.
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ sidebarOpen: false, sidebarRail: true }));
  await loadPrefs();
  expect(sidebarOpen()).toBe(false);
  expect(sidebarRail()).toBe(true);
  expect(sidebarMode()).toBe("hidden");

  // In compact headless unit viewport, cycleSidebar/toggleSidebarHidden/setSidebarMode route to drawer without throwing.
  cycleSidebar();
  toggleSidebarHidden();
  setSidebarMode("full");
  setSidebarOpen(true);

  // Restore defaults for subsequent tests.
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ sidebarOpen: true, sidebarRail: false }));
  await loadPrefs();
});

test("default no-override theme resets apply once and then dedupe", async () => {
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ themePreset: "default", accentColor: "auto", wallpaperThemeColors: false }));
  await loadPrefs();

  setAccentColor("cobalt");
  const beforeReset = themeApplyMetrics.setThemeCalls;
  setAccentColor("auto");
  expect(themeApplyMetrics.setThemeCalls).toBe(beforeReset + 1);

  const beforeRepeats = themeApplyMetrics.setThemeCalls;
  const skippedBefore = themeApplyMetrics.skippedDefaultResets;
  applyActiveTheme();
  applyActiveTheme();
  expect(themeApplyMetrics.setThemeCalls).toBe(beforeRepeats);
  expect(themeApplyMetrics.skippedDefaultResets).toBe(skippedBefore + 2);
});

test("app update prefs default to true, isolate reactivity, persist across loads, and reset cleanly", async () => {
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({}));
  await loadPrefs();
  expect(autoDownloadUpdates()).toBe(true);
  expect(installUpdatesOnQuit()).toBe(true);

  // Malformed values fall back safely to true.
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ autoDownloadUpdates: "no", installUpdatesOnQuit: 0 }));
  await loadPrefs();
  expect(autoDownloadUpdates()).toBe(true);
  expect(installUpdatesOnQuit()).toBe(true);

  const autoProbe = track(() => autoDownloadUpdates());
  const quitProbe = track(() => installUpdatesOnQuit());
  const tabsProbe = track(() => storedOpenTabs());
  autoProbe.reset();
  quitProbe.reset();
  tabsProbe.reset();

  setAutoDownloadUpdates(false);
  expect(autoDownloadUpdates()).toBe(false);
  expect(autoProbe.runs).toBe(1);
  expect(quitProbe.runs).toBe(0);
  expect(tabsProbe.runs).toBe(0);

  // No-op write does not notify subscribers.
  autoProbe.reset();
  setAutoDownloadUpdates(false);
  expect(autoProbe.runs).toBe(0);

  setInstallUpdatesOnQuit(false);
  expect(installUpdatesOnQuit()).toBe(false);
  expect(quitProbe.runs).toBe(1);
  expect(autoProbe.runs).toBe(0);

  await flushPrefsNow();
  const persisted = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}") as {
    autoDownloadUpdates?: boolean;
    installUpdatesOnQuit?: boolean;
  };
  expect(persisted.autoDownloadUpdates).toBe(false);
  expect(persisted.installUpdatesOnQuit).toBe(false);

  // Reset restores defaults in memory; loadPrefs hydrates stored values back.
  _resetPrefsForTests();
  expect(autoDownloadUpdates()).toBe(true);
  expect(installUpdatesOnQuit()).toBe(true);

  await loadPrefs();
  expect(autoDownloadUpdates()).toBe(false);
  expect(installUpdatesOnQuit()).toBe(false);

  // Clean up for subsequent tests.
  _resetPrefsForTests();
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({}));
  await loadPrefs();
});
