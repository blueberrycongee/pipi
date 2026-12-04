// Per-field reactivity isolation and no-op write guards for `store/prefs.ts`.
//
//   nsh test store/prefs.test.ts
import { effect, Storage } from "nsh";
import { expect, test } from "nsh/test";
import {
  archivedSessions,
  clampPersonaDrawerWidth,
  collapsedWorkspaces,
  docRankOverrides,
  docsFolder,
  externalEditor,
  isGroupCollapsed,
  isSessionArchived,
  isWorkspaceCollapsed,
  lastActiveWorkspace,
  loadPrefs,
  personaDrawerWidth,
  personaOrder,
  setPersonaDrawerWidth,
  storedPinnedPersonalAgentIds,
  setPinnedPersonalAgentIds,
  recentRankOverrides,
  recentWorkspaces,
  rememberWorkspace,
  sessionRankOverrides,
  setDocRankOverrides,
  setDocsFolderPref,
  setExternalEditor,
  setGroupCollapsed,
  setOpenTabs,
  setPersonaOrder,
  setSessionArchived,
  setWorkspaceCollapsed,
  storedOpenTabs,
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

test("the Super Agent drawer's width clamps on read and on write, and persists", async () => {
  // Stored widths outside the drawer's range are clamped when read.
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ personaDrawerWidth: 1000 }));
  await loadPrefs();
  expect(personaDrawerWidth()).toBe(480);
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ personaDrawerWidth: 50 }));
  await loadPrefs();
  expect(personaDrawerWidth()).toBe(240);
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ personaDrawerWidth: "wide" }));
  await loadPrefs();
  expect(personaDrawerWidth()).toBe(288);

  // Writes are clamped too, and land in storage.
  setPersonaDrawerWidth(320);
  expect(personaDrawerWidth()).toBe(320);
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({}));
  setPersonaDrawerWidth(10);
  expect(personaDrawerWidth()).toBe(240);
  expect(JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}").personaDrawerWidth).toBe(240);

  // The pane-aware ceiling never squeezes the conversation past 55%, nor below the floor.
  expect(clampPersonaDrawerWidth(900, 600)).toBe(330);
  expect(clampPersonaDrawerWidth(300, 400)).toBe(240);
  expect(clampPersonaDrawerWidth(9999, 1600)).toBe(480);
});
