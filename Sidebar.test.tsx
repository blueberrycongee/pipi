import { afterAll, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

// Session changes restart or reload an agent, which real CLIs take a while to
// do; the sidebar must go straight from where it was to where it lands, with
// no half-started state in between. On a manual clock, each test reads the
// sidebar frame by frame through the change (`open` and `press` run the clock
// some 400ms on their own, so the delay is longer than that).

const DELAY = 1500;

const launch = (scenario: string) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": scenario, "harness.startDelay": String(DELAY) },
  });

/** What `probe` reads at each frame, until the agent has surely settled. */
async function frames<T>(app: App, probe: () => T): Promise<T[]> {
  const seen: T[] = [probe()];
  for (let elapsed = 0; elapsed < DELAY * 2; elapsed += 16) {
    await app.wait(16);
    seen.push(probe());
  }
  return seen;
}

const DRAFT = "id:sidebar-workspaces >> text:New session";
const RECENT_DRAFT = "id:sidebar-recents >> text:New session";
const weight = (app: App, selector: string) => (app.count(selector) ? app.spanStyle(selector).fontWeight : 0);

test("the wide sidebar footer links to pipi on GitHub while keeping mod+k for the command palette", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");

  expect(app.count("label:pipi on GitHub")).toBe(1);
  expect(app.count("label:Command palette")).toBe(0);

  await app.hover("id:sidebar-recents >> text:Release notes for 0.1");
  await app.hover("label:pipi on GitHub");
  await app.wait(800);
  await app.waitFor("text:pipi on GitHub");

  await app.press("label:pipi on GitHub");
  expect(app.openedUrls()).toEqual(["https://github.com/blueberrycongee/pipi"]);

  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("label:Commands") === 0);
});

test("Chat leads Workspaces, collapsed cap stays fixed at 6, and expanding appends hidden folders cleanly", async () => {
  const paths = Array.from({ length: 8 }, (_, i) => `/Users/pip/code/ws-${i + 1}`);
  const names = paths.map((path) => path.split("/").pop()!);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({
        workspaces: paths,
        activeWorkspace: paths[6],
        collapsedWorkspaces: paths,
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");

  // Flat row geometry owns the whole gap above each row: Chat leads Workspaces,
  // and consecutive 28pt rows stand exactly one 32pt outer slot apart with no
  // second 4pt padding inside the row itself.
  const chatRow = app.layout("id:sidebar-chat-workspace")!;
  const firstProject = app.layout("label:Expand ws-1")!;
  const secondProject = app.layout("label:Expand ws-2")!;
  expect(chatRow.height).toBe(28);
  expect(firstProject.height).toBe(28);
  expect(secondProject.height).toBe(28);
  expect(firstProject.y - chatRow.y).toBe(32);
  expect(secondProject.y - firstProject.y).toBe(32);

  const labels = ["Chat", ...names, "Show more…", "Show less"];
  const rowOrder = () => {
    const texts = app.texts();
    const rows = texts.slice(texts.indexOf("Workspaces") + 1, texts.indexOf("Recent"));
    return labels.filter((label) => rows.includes(label)).sort((a, b) => rows.indexOf(a) - rows.indexOf(b));
  };
  const collapsed = rowOrder();
  expect(collapsed).toEqual(["Chat", ...names.slice(0, 6), "Show more…"]);

  await app.press("id:sidebar-workspaces-more");
  const expanded = rowOrder();
  expect(expanded).toEqual(["Chat", ...names, "Show less"]);
  const collapsedItems = collapsed.filter((label) => label !== "Show more…");
  expect(expanded.filter((label) => collapsedItems.includes(label))).toEqual(collapsedItems);

  await app.press("id:sidebar-workspaces-more");
  expect(rowOrder()).toEqual(collapsed);
});

test("a collapsed group count shares the heading label's optical baseline", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");
  if (app.count("label:Collapse Recent")) await app.press("label:Collapse Recent");
  await app.waitUntil(() => app.count("id:sidebar-recents-count") === 1);

  const label = app.layout("id:sidebar-recents-heading-label")!;
  const count = app.layout("id:sidebar-recents-count")!;
  expect(count.x).toBeGreaterThan(label.x);
  expect(count.y).toBeGreaterThanOrEqual(label.y - 0.5);
  expect(count.y + count.height).toBeLessThanOrEqual(label.y + label.height + 1.5);
  expect(Math.abs(count.y - label.y)).toBeLessThanOrEqual(2.5);
});

test("selecting a Recent session from a folded workspace never expands Workspaces or shifts Recent", async () => {
  const paths = Array.from({ length: 7 }, (_, i) => `/Users/pip/code/ws-${i + 1}`);
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.workspaceSessions": JSON.stringify({
        [paths[0]!]: [],
        [paths[6]!]: [
          {
            path: "/sessions/ws7-task.jsonl",
            id: "ws7-1",
            name: "Hidden workspace task",
            firstMessage: "",
            messageCount: 4,
            created: now - 10_000,
            modified: now - 10_000,
          },
        ],
      }),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: paths,
        activeWorkspace: paths[0],
        collapsedWorkspaces: paths,
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:sidebar-recents >> text:Hidden workspace task");

  expect(app.count("id:sidebar-workspaces >> text:ws-7")).toBe(0);
  expect(app.count("id:sidebar-workspaces-more")).toBe(1);
  const recentsYBefore = app.layout("id:sidebar-recents-heading-label")!.y;

  await app.press("id:sidebar-recents >> text:Hidden workspace task");
  await app.waitFor("text:Here is the plan.");

  expect(app.count("id:sidebar-workspaces >> text:ws-7")).toBe(0);
  expect(app.count("id:sidebar-workspaces-more")).toBe(1);
  expect(app.layout("id:sidebar-recents-heading-label")!.y).toBe(recentsYBefore);
});

test("switching the engine keeps the open draft's row in place", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => app.count(DRAFT) === 1);

  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.press("id:composer-run-engine-claude");
  await app.waitFor("id:composer-run-apply");
  await app.press("id:composer-run-apply");
  const drafts = await frames(app, () => app.count(DRAFT));

  expect(drafts.every((count) => count === 1)).toBe(true);
  expect(app.texts()).toContain("Claude Code · ~");
});

test("opening a recent session in another folder goes straight to it", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");
  const target = "id:sidebar-recents >> text:Fix QuickJS GC mark phase";

  await app.press(target);
  const seen = await frames(app, () => ({ drafts: app.count(DRAFT), weight: weight(app, target) }));

  // No passing draft row while the new process starts, and the clicked row is marked from the first frame.
  expect(seen.every((frame) => frame.drafts === 0)).toBe(true);
  expect(seen.every((frame) => frame.weight > 400)).toBe(true);
  expect(app.texts()).toContain("Here is the plan.");
});

test("opening a session in another folder shows no passing state in the chat", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-recents >> text:Fix QuickJS GC mark phase");
  const seen = await frames(app, () => app.texts());

  // What was on screen stays (dimmed) until the destination lands; nothing else passes through.
  const passing = ["Connect a model to begin", "Pi is not running", "Connect a model provider to start", "No model"];
  expect(passing.filter((text) => seen.some((frame) => frame.includes(text)))).toEqual([]);
  expect(app.texts()).not.toContain("What are we building?");
  // The title bar names the destination from the first frame (the sidebar's button says "New session" throughout).
  const untitled = (frame: string[]) => frame.filter((text) => text === "New session").length;
  expect(seen.filter((frame) => untitled(frame) > untitled(app.texts())).length).toBe(0);
  expect(app.texts()).toContain("Here is the plan.");
});

test("opening a session from Recent leaves the current one's mark where it is", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitFor("text:Here is the plan.");
  await app.waitUntil(() => weight(app, "id:sidebar-workspaces >> text:Refactor the transcript reducer") > 400);

  await app.press("id:sidebar-recents >> text:Look around and tell me what this project is");
  const seen = await frames(app, () => weight(app, "id:sidebar-recents >> text:Refactor the transcript reducer"));

  expect(seen.every((w) => w <= 400)).toBe(true);
  expect(weight(app, "id:sidebar-recents >> text:Look around and tell me what this project is")).toBeGreaterThan(400);
});

test("starting a new session lists and marks the draft under Recent", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");
  expect(app.count(RECENT_DRAFT)).toBe(1);

  // With the active project collapsed, Recent's draft row carries the active mark.
  await app.press("label:Collapse pipi");
  await app.waitUntil(() => app.count(DRAFT) === 0);
  expect(app.count(RECENT_DRAFT)).toBe(1);
  expect(weight(app, RECENT_DRAFT)).toBeGreaterThan(400);

  // Opening a recent session clears the draft row; starting a new session puts it right back at the top of Recent.
  await app.press("id:sidebar-recents >> text:Fix QuickJS GC mark phase");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  expect(app.count(RECENT_DRAFT)).toBe(0);

  await app.press("id:sidebar-new-session");
  await app.waitUntil(() => app.texts().includes("What are we building?"));
  expect(app.count(RECENT_DRAFT)).toBe(1);
  expect(weight(app, RECENT_DRAFT)).toBeGreaterThan(400);
});

test("clicking New session in a collapsed folder leaves it collapsed and lists draft under Recent", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");

  // Collapse pipi
  await app.press("label:Collapse pipi");
  await app.waitUntil(() => app.count(DRAFT) === 0);

  // Open a saved session
  await app.press("id:sidebar-recents >> text:Fix QuickJS GC mark phase");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  expect(app.count(RECENT_DRAFT)).toBe(0);

  // Starting a new session from the collapsed folder's + button — which only
  // shows (and only answers a press) while its row sits under the pointer.
  await app.hover("label:New session in pipi");
  await app.press("label:New session in pipi");
  await app.waitUntil(() => app.texts().includes("What are we building?"));

  // The folder remains collapsed (no draft in workspaces)
  expect(app.count(DRAFT)).toBe(0);
  expect(app.count("label:Expand pipi")).toBe(1);
  // And the draft appears under Recent
  expect(app.count(RECENT_DRAFT)).toBe(1);
  expect(weight(app, RECENT_DRAFT)).toBeGreaterThan(400);
});

test("Recent's own New session action highlights Recent's draft and keeps it once saved", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));

  await app.hover("id:sidebar-recents-action");
  await app.press("id:sidebar-recents-action");
  await app.waitUntil(() => app.texts().includes("What are we building?"));
  expect(weight(app, RECENT_DRAFT)).toBeGreaterThan(400);
  expect(weight(app, DRAFT)).toBeLessThanOrEqual(400);

  await app.type("label:Message", "brand new recent task");
  await app.submit("label:Message");
  await app.waitUntil(() => app.texts().includes("Steps"));
  // Graduating from draft to saved swaps in place immediately with no duplicate row.
  expect(app.count("id:sidebar-recents >> text:brand new recent task")).toBe(1);
  expect(weight(app, "id:sidebar-recents >> text:brand new recent task")).toBeGreaterThan(400);
  expect(weight(app, "id:sidebar-workspaces >> text:brand new recent task")).toBeLessThanOrEqual(400);
});

test("reopening a draft while its reveal is closing keeps the draft row alive", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  expect(app.count(RECENT_DRAFT)).toBe(1);

  // Abandon the draft (starts ~265ms close reveal), then re-create a draft mid-close (at 80ms)
  // and advance past the original close timeout (400ms): the draft row must stay open.
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.wait(80);
  await app.hover("id:sidebar-recents-action");
  await app.press("id:sidebar-recents-action");
  await app.wait(400);
  expect(app.count(RECENT_DRAFT)).toBe(1);
  expect(weight(app, RECENT_DRAFT)).toBeGreaterThan(400);

  // Reduced motion also opens and closes the draft cleanly.
  const quiet = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await quiet.waitFor("text:What are we building?");
  expect(quiet.count(RECENT_DRAFT)).toBe(1);
  await quiet.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  expect(quiet.count(RECENT_DRAFT)).toBe(0);
  await quiet.hover("id:sidebar-recents-action");
  await quiet.press("id:sidebar-recents-action");
  expect(quiet.count(RECENT_DRAFT)).toBe(1);
});

test("a running session shows its mark on every row it has unless both its folder and Recent are folded", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "multi-slow" },
  });
  await app.waitFor("text:What are we building?");
  expect(app.count("id:sidebar-project-running")).toBe(0);
  expect(app.count("id:sidebar-draft-running")).toBe(0);
  expect(app.count("id:sidebar-session-running")).toBe(0);

  // A "long" run streams for far longer than any action below can possibly pump.
  await app.type("label:Message", "long check alignment");
  await app.submit("label:Message");
  // The draft's folder row and its Recent row both carry the mark.
  expect(app.count("id:sidebar-draft-running")).toBe(2);
  // Expanded active folder and inactive folders never duplicate Pip.
  expect(app.count("id:sidebar-project-running")).toBe(0);

  // Folding both the active folder and Recent hands the running mark up to the folded project row.
  await app.press("label:Collapse pipi");
  await app.press("label:Collapse Recent");
  expect(app.count("id:sidebar-project-running")).toBe(1);
});

test("running marks wear the owning persona's coat and distinguish user-started sessions in both groups", async () => {
  const now = Date.now();
  const base = {
    cwd: "/Users/pip/code/pipi",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    unread: false,
    loaded: true,
    createdAt: now,
    lastActive: now,
  };
  const persona = (id: string, personaId: string, title: string, coat: string) => ({
    ...base,
    id,
    persona: true,
    personaId,
    coat,
    title,
    titleLocked: true,
    cwd: `/Users/pip/.pipi/personas/${personaId}`,
    status: "idle",
    depth: 0,
  });
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "multi",
      "harness.daemonSessions": JSON.stringify([
        persona("s_ginger", "ginger", "Ginger", "ginger"),
        persona("s_cow", "cow", "Cow", "cow"),
        {
          ...base,
          id: "s_ginger_work",
          title: "Refactor the transcript reducer",
          file: "/sessions/two.jsonl",
          parentId: "s_ginger",
          initiator: "s_ginger",
          upstreamInitiator: "s_ginger",
          status: "working",
          depth: 1,
        },
        {
          ...base,
          id: "s_ginger_grandchild",
          title: "Nested persona repair",
          parentId: "s_ginger_work",
          initiator: "s_ginger_work",
          upstreamInitiator: "s_ginger_work",
          status: "working",
          depth: 2,
        },
        {
          ...base,
          id: "s_cow_work",
          title: "Why does the build fail on Linux?",
          file: "/sessions/three.jsonl",
          initiator: "s_cow",
          upstreamInitiator: "s_cow",
          status: "working",
          depth: 1,
        },
        {
          ...base,
          id: "s_user_work",
          title: "Look around and tell me what this project is",
          file: "/sessions/one.jsonl",
          initiator: "user",
          upstreamInitiator: "user",
          status: "working",
          depth: 0,
        },
      ]),
    },
  });
  await app.waitFor("text:What are we building?");

  const layouts = (selector: string) => {
    const count = app.count(selector);
    return Array.from({ length: count }, (_, i) => app.layout(`${selector} >> nth=${i}`)).filter((box) => box !== null);
  };
  const center = (box: { y: number; height: number }) => box.y + box.height / 2;
  const nearestMarkDelta = (group: string, title: string, mark: string) => {
    const text = app.layout(`id:${group} >> text:${title}`);
    if (!text) return Number.POSITIVE_INFINITY;
    const deltas = layouts(`id:${group} >> id:${mark}`).map((box) => Math.abs(center(box) - center(text)));
    return deltas.length ? Math.min(...deltas) : Number.POSITIVE_INFINITY;
  };

  for (const group of ["sidebar-workspaces", "sidebar-recents"]) {
    expect(app.count(`id:${group} >> id:sidebar-running-pip`)).toBe(3);
    expect(app.count(`id:${group} >> id:sidebar-running-persona-ginger`)).toBe(2);
    expect(app.count(`id:${group} >> id:sidebar-running-persona-cow`)).toBe(1);
    expect(app.count(`id:${group} >> id:sidebar-running-spinner`)).toBe(1);
    expect(nearestMarkDelta(group, "Refactor the transcript reducer", "sidebar-running-persona-ginger")).toBeLessThan(10);
    expect(nearestMarkDelta(group, "Nested persona repair", "sidebar-running-persona-ginger")).toBeLessThan(10);
    expect(nearestMarkDelta(group, "Why does the build fail on Linux?", "sidebar-running-persona-cow")).toBeLessThan(10);
    expect(nearestMarkDelta(group, "Look around and tell me what this project is", "sidebar-running-spinner")).toBeLessThan(10);
    expect(nearestMarkDelta(group, "Look around and tell me what this project is", "sidebar-running-pip")).toBeGreaterThan(10);
  }
});

test("a collapsed project's running mark follows one owner, stays neutral for user work, and generalizes across owners", async () => {
  const now = Date.now();
  const base = {
    cwd: "/Users/pip/code/pipi",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    unread: false,
    loaded: true,
    createdAt: now,
    lastActive: now,
  };
  const persona = (id: string, personaId: string, coat: string) => ({
    ...base,
    id,
    persona: true,
    personaId,
    coat,
    title: personaId,
    titleLocked: true,
    cwd: `/Users/pip/.pipi/personas/${personaId}`,
    status: "idle",
    depth: 0,
  });
  const child = (id: string, parentId: string) => ({
    ...base,
    id,
    title: id,
    parentId,
    initiator: parentId,
    upstreamInitiator: parentId,
    status: "working",
    depth: 1,
  });
  const userWork = {
    ...base,
    id: "s_user_collapsed",
    title: "User work",
    initiator: "user",
    upstreamInitiator: "user",
    status: "working",
    depth: 0,
  };
  const collapsedPrefs = JSON.stringify({ collapsedWorkspaces: ["/Users/pip/code/pipi"], collapsedGroups: ["archived", "recents"] });
  const launchCollapsed = async (sessions: unknown[]) => {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 900,
      platform: "macos",
      locale: "en-US",
      reducedMotion: true,
      storage: {
        "harness.scenario": "multi",
        "harness.daemonSessions": JSON.stringify(sessions),
        "pipi.prefs.v1": collapsedPrefs,
      },
    });
    await app.waitFor("text:What are we building?");
    if (app.count("label:Collapse pipi")) await app.press("label:Collapse pipi");
    if (app.count("label:Collapse Recent")) await app.press("label:Collapse Recent");
    return app;
  };

  const single = await launchCollapsed([persona("s_ginger", "ginger", "ginger"), child("s_ginger_child", "s_ginger")]);
  await single.waitFor("text:What are we building?");
  expect(single.count("id:sidebar-workspaces >> id:sidebar-running-persona-ginger")).toBe(1);
  expect(single.count("id:sidebar-workspaces >> id:sidebar-running-spinner")).toBe(0);

  const mixedUser = await launchCollapsed([
    persona("s_ginger", "ginger", "ginger"),
    child("s_ginger_child", "s_ginger"),
    userWork,
  ]);
  await mixedUser.waitFor("text:What are we building?");
  expect(mixedUser.count("id:sidebar-workspaces >> id:sidebar-running-spinner")).toBe(1);
  expect(mixedUser.count("id:sidebar-workspaces >> id:sidebar-running-pip")).toBe(0);

  const mixedPersonas = await launchCollapsed([
    persona("s_ginger", "ginger", "ginger"),
    persona("s_cow", "cow", "cow"),
    child("s_ginger_child", "s_ginger"),
    child("s_cow_child", "s_cow"),
  ]);
  await mixedPersonas.waitFor("text:What are we building?");
  expect(mixedPersonas.count("id:sidebar-workspaces >> id:sidebar-running-pip")).toBe(1);
  expect(mixedPersonas.count("id:sidebar-workspaces >> id:sidebar-running-persona-ginger")).toBe(0);
  expect(mixedPersonas.count("id:sidebar-workspaces >> id:sidebar-running-persona-cow")).toBe(0);
});

test("a run parked by a session switch keeps its mark on every row the session has", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "multi-slow" },
  });
  await app.waitFor("text:What are we building?");

  // Open a session from Recent and set it working. Recent owns the highlight,
  // but the on-screen run still marks the session's folder row as well.
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  await app.type("label:Message", "keep working in the background");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-session-running") === 1);
  expect(app.count("id:sidebar-workspaces >> id:sidebar-session-running")).toBe(1);

  // Switching away through the folder parks the run; the session's folder row
  // and its Recent row both keep the running mark.
  await app.press("id:sidebar-workspaces >> text:Look around and tell me what this project is");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> id:sidebar-session-running") === 1);
  expect(app.count("id:sidebar-recents >> id:sidebar-session-running")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> id:sidebar-session-running")).toBe(1);
});

test("a folded project row marks a run still working inside, whichever project is open", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "multi-slow" },
  });
  await app.waitFor("text:What are we building?");

  // A run in pipi is parked when a session in another folder takes the screen.
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  await app.type("label:Message", "keep working in the background");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-session-running") === 1);
  await app.press("id:sidebar-workspaces >> text:Fix QuickJS GC mark phase");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> id:sidebar-session-running") === 1);

  // Fold its folder and Recent: the folded project row still says the run is on,
  // even though pipi is not the open workspace.
  await app.press("label:Collapse pipi");
  await app.press("label:Collapse Recent");
  expect(app.count("id:sidebar-project-running")).toBe(1);
});

test("switching between two running sessions across collapsed workspaces keeps both folders collapsed", async () => {
  const switchDelay = 600;
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "multi-slow", "harness.startDelay": String(switchDelay) },
  });
  await app.waitFor("text:What are we building?");

  const pipiSession = "id:sidebar-recents >> text:Refactor the transcript reducer";
  const nshSession = "id:sidebar-recents >> text:Fix QuickJS GC mark phase";

  // Start a long run in pipi, then switch to nsh and start a second long run there.
  await app.press(pipiSession);
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  await app.type("label:Message", "long work in pipi");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-session-running") === 1);

  await app.press(nshSession);
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  await app.type("label:Message", "long work in nsh");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-session-running") === 2);

  // Collapse both workspaces in the sidebar.
  await app.press("label:Collapse pipi");
  await app.press("label:Collapse nsh");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Refactor the transcript reducer") === 0);
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Fix QuickJS GC mark phase") === 0);

  const probe = () => ({
    pipiCollapsed: app.count("label:Expand pipi"),
    nshCollapsed: app.count("label:Expand nsh"),
    workspaceRows:
      app.count("id:sidebar-workspaces >> text:Refactor the transcript reducer") +
      app.count("id:sidebar-workspaces >> text:Fix QuickJS GC mark phase"),
    recentRunning: app.count("id:sidebar-recents >> id:sidebar-session-running"),
    pipiWeight: weight(app, pipiSession),
    nshWeight: weight(app, nshSession),
  });

  // Switch from nsh's running session to pipi's running session.
  await app.press(pipiSession);
  const toPipi = [probe()];
  for (let elapsed = 0; elapsed < switchDelay * 2; elapsed += 16) {
    await app.wait(16);
    toPipi.push(probe());
  }
  expect(toPipi.every((f) => f.pipiCollapsed === 1 && f.nshCollapsed === 1 && f.workspaceRows === 0)).toBe(true);
  expect(toPipi.every((f) => f.recentRunning === 2)).toBe(true);
  expect(toPipi.every((f) => f.pipiWeight > 400 && f.nshWeight <= 400)).toBe(true);

  // Switch right back to nsh's running session: both folders still stay collapsed.
  await app.press(nshSession);
  const toNsh = [probe()];
  for (let elapsed = 0; elapsed < switchDelay * 2; elapsed += 16) {
    await app.wait(16);
    toNsh.push(probe());
  }
  expect(toNsh.every((f) => f.pipiCollapsed === 1 && f.nshCollapsed === 1 && f.workspaceRows === 0)).toBe(true);
  expect(toNsh.every((f) => f.recentRunning === 2)).toBe(true);
  expect(toNsh.every((f) => f.nshWeight > 400 && f.pipiWeight <= 400)).toBe(true);
});

test("sessions a draft started nest under its row in Recent too", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");

  // The compare sheet starts sibling sessions under the open one — the draft here.
  await app.keyboard.press("mod+shift+o");
  await app.waitFor("text:Compare Agents");
  await app.type("label:Comparison task", "Audit security and add rate limiting");
  await app.press("text:Launch Comparison");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Pi · Audit security and add rate limiting") === 1);

  // The same tree nests under Recent's draft row — one row in each group.
  expect(app.count("id:sidebar-recents >> text:Pi · Audit security and add rate limiting")).toBe(1);
  expect(app.count("id:sidebar-recents >> text:Claude Code · Audit security and add rate limiting")).toBe(1);
  expect(app.count("id:sidebar-recents >> text:Codex · Audit security and add rate limiting")).toBe(1);
});

test("children of a saved session nest under its row in Recent too", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));

  await app.keyboard.press("mod+shift+o");
  await app.waitFor("text:Compare Agents");
  await app.type("label:Comparison task", "Audit security and add rate limiting");
  await app.press("text:Launch Comparison");
  await app.waitUntil(() => app.count("id:sidebar-recents >> text:Pi · Audit security and add rate limiting") === 1);

  // The children hang under the parent's row in both groups, marks and all.
  expect(app.count("id:sidebar-workspaces >> text:Pi · Audit security and add rate limiting")).toBe(1);
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-child-unread") >= 3);
  expect(app.count("id:sidebar-workspaces >> id:sidebar-child-unread")).toBeGreaterThanOrEqual(3);
});

test("a session in Recent keeps its place when it takes a message; only a new one goes on top", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  const saved = [
    "Look around and tell me what this project is",
    "Refactor the transcript reducer",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ];
  const titles = ["a task of today", ...saved];
  /** Recent's session rows, top to bottom: the texts after its heading, which the chat's follow. */
  const recent = () => {
    const texts = app.texts();
    const rows = texts.slice(texts.indexOf("Recent") + 1);
    return titles.filter((title) => rows.includes(title)).sort((a, b) => rows.indexOf(a) - rows.indexOf(b));
  };
  expect(recent()).toEqual(saved);

  // The oldest session takes a message: its last activity is now the newest of all.
  await app.press("id:sidebar-recents >> text:Release notes for 0.1");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  await app.type("label:Message", "one more note");
  await app.submit("label:Message");
  const orders = await frames(app, () => recent().join(" | "));
  expect(orders.every((order) => order === saved.join(" | "))).toBe(true);

  // A session the list has not shown before lands on top, where its draft row was.
  await app.hover("id:sidebar-recents-action");
  await app.press("id:sidebar-recents-action");
  await app.waitUntil(() => app.texts().includes("What are we building?"));
  await app.type("label:Message", "a task of today");
  await app.submit("label:Message");
  await frames(app, () => 0);
  expect(recent()).toEqual(titles);
});

test("a child session archives from its row in the tree, and comes back when restored", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  const roots = app.count("id:sidebar-workspaces >> label:Archive");

  await app.keyboard.press("mod+shift+o");
  await app.waitFor("text:Compare Agents");
  await app.type("label:Comparison task", "Audit security and add rate limiting");
  await app.press("text:Launch Comparison");
  const title = "Claude Code · Audit security and add rate limiting";
  const sibling = "Pi · Audit security and add rate limiting";
  await app.waitUntil(() => app.count(`id:sidebar-workspaces >> text:${title}`) === 1);
  // Its transcript is what the archive keeps: each child's row offers Archive once it has one.
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> label:Archive") === roots + 3, { timeout: 20000 });

  // The children hang under the second saved row, in the order started: Pi, Claude Code, Codex.
  // The action shows (and only answers a press) while its row sits under the pointer.
  await app.hover(`id:sidebar-workspaces >> text:${title}`);
  await app.press("id:sidebar-workspaces >> label:Archive >> nth=3");
  await app.waitUntil(() => app.count(`id:sidebar-workspaces >> text:${title}`) === 0);
  // It left both trees, its siblings stay, and it is in the archive.
  expect(app.count(`id:sidebar-recents >> text:${title}`)).toBe(0);
  expect(app.count(`id:sidebar-workspaces >> text:${sibling}`)).toBe(1);
  expect(app.count(`id:sidebar-recents >> text:${sibling}`)).toBe(1);
  // In the archive it keeps the same real daemon title its tree row had.
  await app.waitFor("text:Archived");
  const saved = `id:sidebar-archived >> text:${title}`;
  if (app.count(saved) === 0) await app.press("text:Archived");
  await app.waitUntil(() => app.count(saved) === 1);

  // Restored from the archive, it hangs under its parent again.
  await app.hover(saved);
  await app.press("id:sidebar-archived >> label:Unarchive");
  await app.waitUntil(() => app.count(`id:sidebar-workspaces >> text:${title}`) === 1);
  expect(app.count(`id:sidebar-recents >> text:${title}`)).toBe(1);
  expect(app.count(saved)).toBe(0);
}, 60000);

test("a failed fileless daemon session localizes its title, opens cleanly without bleeding another session, and does not return", async () => {
  const now = Date.now();
  const zombie = {
    id: "s_zombie_1",
    title: "New session",
    cwd: "/Users/pip",
    agentId: "claude",
    agentName: "Claude Code",
    driver: "claude",
    initiator: "user",
    runtimeMode: "full-access",
    status: "interrupted",
    unread: false,
    loaded: false,
    depth: 0,
    createdAt: now - 10_000,
    lastActive: now - 10_000,
  };
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "zh-CN",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.startDelay": String(DELAY),
      "harness.distinct": "1",
      "harness.daemonSessions": JSON.stringify([zombie]),
    },
  });
  await app.waitFor("text:今天要构建什么？");

  // Open an existing saved session first so the chat holds another conversation's messages.
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.count("label:对话 >> text:Refactor the transcript reducer") > 0);
  await app.wait(DELAY + 200);

  // In zh-CN, the untitled failed daemon row says "新会话" (never raw English "New session") and carries the alert mark.
  expect(app.texts()).not.toContain("New session");
  expect(app.count("id:sidebar-recents >> id:sidebar-child-failed")).toBe(1);

  // Clicking the failed "新会话" row must never bleed or morph into "Refactor the transcript reducer".
  await app.press("id:sidebar-recents >> text:新会话");
  const seen = await frames(app, () => ({
    leaked: app.count("label:对话 >> text:Refactor the transcript reducer") > 0,
    welcome: app.texts().includes("今天要构建什么？"),
    failedMarks: app.count("id:sidebar-recents >> id:sidebar-child-failed"),
  }));
  expect(seen.some((f) => f.leaked)).toBe(false);
  expect(seen.at(-1)?.welcome).toBe(true);
  expect(seen.every((f) => f.failedMarks === 0)).toBe(true);

  // Leaving it untouched for another session retires the recovered zombie instead of bringing the alert row back.
  await app.press("id:sidebar-recents >> text:Release notes for 0.1");
  await app.waitUntil(() => app.count("label:对话 >> text:Release notes for 0.1") > 0);
  await app.wait(DELAY + 200);
  expect(app.count("id:sidebar-recents >> id:sidebar-child-failed")).toBe(0);
  expect(app.count("id:sidebar-workspaces >> id:sidebar-child-failed")).toBe(0);
});

test("failed fileless daemon sessions (root and child) expose Archive and retire cleanly when archived", async () => {
  const now = Date.now();
  const seeded = [
    {
      id: "s_failed_root",
      title: "New session",
      cwd: "/Users/pip",
      agentId: "claude",
      agentName: "Claude Code",
      driver: "claude",
      initiator: "user",
      runtimeMode: "full-access",
      status: "failed",
      unread: false,
      loaded: false,
      depth: 0,
      createdAt: now - 5_000,
      lastActive: now - 5_000,
    },
    {
      id: "s_parent_saved",
      title: "Refactor the transcript reducer",
      cwd: "/Users/pip",
      file: "/sessions/two.jsonl",
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      initiator: "user",
      runtimeMode: "full-access",
      status: "idle",
      unread: false,
      loaded: false,
      depth: 0,
      createdAt: now - 20_000,
      lastActive: now - 20_000,
    },
    {
      id: "s_failed_child",
      title: "Codex · Broken worktree setup",
      titleLocked: true,
      cwd: "/Users/pip",
      parentId: "s_parent_saved",
      agentId: "codex",
      agentName: "Codex",
      driver: "codex",
      initiator: "user",
      runtimeMode: "full-access",
      status: "failed",
      unread: false,
      loaded: false,
      depth: 1,
      createdAt: now - 3_000,
      lastActive: now - 3_000,
    },
  ];
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "zh-CN",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify(seeded),
    },
  });
  await app.waitFor("text:今天要构建什么？");
  // Move onto a saved session so there is no open draft row sharing the "新会话" label.
  await app.press("id:sidebar-recents >> text:Look around and tell me what this project is");
  await app.waitFor("text:Here is the plan.");

  expect(app.count("id:sidebar-recents >> id:sidebar-child-failed")).toBe(2);
  expect(app.count("id:sidebar-workspaces >> id:sidebar-child-failed")).toBe(2);

  // Archive the failed fileless root row from Recent.
  await app.hover("id:sidebar-recents >> text:新会话");
  await app.press("id:sidebar-recents >> label:归档 >> nth=0");
  await app.waitUntil(() => app.count("id:sidebar-recents >> text:新会话") === 0);
  expect(app.count("id:sidebar-workspaces >> text:新会话")).toBe(0);
  expect(app.texts()).toContain("「新会话」已归档。");

  // Archive the failed fileless child row from Recent too.
  await app.hover("id:sidebar-recents >> text:Codex · Broken worktree setup");
  const childIdx = app
    .texts()
    .slice(app.texts().indexOf("最近") + 1)
    .filter((t) => ["Look around and tell me what this project is", "Refactor the transcript reducer", "Codex · Broken worktree setup"].includes(t))
    .indexOf("Codex · Broken worktree setup");
  await app.press(`id:sidebar-recents >> label:归档 >> nth=${childIdx}`);
  await app.waitUntil(() => app.count("id:sidebar-recents >> text:Codex · Broken worktree setup") === 0);
  expect(app.count("id:sidebar-workspaces >> text:Codex · Broken worktree setup")).toBe(0);
  // Fileless failed sessions have no saved transcript on disk, so they retire cleanly rather than leaving ghosts in Archived.
  expect(app.count("text:已归档")).toBe(0);
});

test("starting a new session from a saved session detaches onto a fresh draft without mutating or duplicating the saved row", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));

  // Pressing New session must detach into a fresh draft instead of resetting the saved session to "New session".
  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");

  expect(app.count("id:sidebar-recents >> text:Refactor the transcript reducer")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:Refactor the transcript reducer")).toBe(1);
  expect(app.count("id:sidebar-recents >> text:New session")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:New session")).toBe(1);

  // Sending in the new draft never replaces or duplicates the saved session.
  await app.type("label:Message", "unrelated fresh draft");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:sidebar-recents >> text:unrelated fresh draft") === 1);
  expect(app.count("id:sidebar-recents >> text:Refactor the transcript reducer")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:Refactor the transcript reducer")).toBe(1);

  // Opening the saved session again still shows its intact conversation.
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
});

test("Pip's delegated sessions stand beside user sessions in both groups while coding descendants stay nested", async () => {
  const now = Date.now();
  const base = {
    cwd: "/Users/pip", agentId: "pi", agentName: "Pi", driver: "pi",
    runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
    createdAt: now, lastActive: now,
  };
  const app = await open("./Harness.tsx", {
    width: 1180, height: 900, platform: "macos", reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        { ...base, id: "s_pip", persona: true, title: "Pip", titleLocked: true, cwd: "/Users/pip/.pipi/persona", depth: 0 },
        { ...base, id: "s_saved", title: "Refactor the transcript reducer", file: "/sessions/two.jsonl", parentId: "s_pip", initiator: "s_pip", depth: 1 },
        { ...base, id: "s_job", title: "Pip delegated job", cwd: "/Users/pip/.pipi-worktrees/job", worktree: { baseCwd: "/Users/pip" }, parentId: "s_pip", initiator: "s_pip", depth: 1, status: "blocked" },
        { ...base, id: "s_nested", title: "Nested coding task", parentId: "s_saved", depth: 2, status: "failed" },
      ]),
    },
  });
  await app.waitFor("text:What are we building?");
  for (const group of ["sidebar-workspaces", "sidebar-recents"]) {
    expect(app.count(`id:${group} >> text:Refactor the transcript reducer`)).toBe(1);
    expect(app.count(`id:${group} >> text:Pip delegated job`)).toBe(1);
    expect(app.count(`id:${group} >> text:Nested coding task`)).toBe(1);
    expect(app.count(`id:${group} >> text:Pip`)).toBe(0);
    expect(app.count(`id:${group} >> id:sidebar-child-failed`)).toBe(1);
    expect(app.count(`id:${group} >> id:sidebar-child-blocked`)).toBe(1);
    const user = app.layout(`id:${group} >> text:Look around and tell me what this project is`)!;
    const saved = app.layout(`id:${group} >> text:Refactor the transcript reducer`)!;
    const job = app.layout(`id:${group} >> text:Pip delegated job`)!;
    const nested = app.layout(`id:${group} >> text:Nested coding task`)!;
    expect(saved.x).toBe(user.x);
    expect(job.x).toBe(user.x);
    expect(nested.x).toBeGreaterThan(saved.x);
  }
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitFor("text:Here is the plan.");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  for (const group of ["sidebar-workspaces", "sidebar-recents"]) {
    expect(app.count(`id:${group} >> text:Pip delegated job`)).toBe(1);
    expect(app.count(`id:${group} >> text:Pip`)).toBe(0);
  }
  await app.hover("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.press("id:sidebar-workspaces >> label:Archive >> nth=1");
  await app.waitUntil(() => app.count("id:sidebar-recents >> text:Refactor the transcript reducer") === 0);
  for (const group of ["sidebar-workspaces", "sidebar-recents"]) {
    expect(app.count(`id:${group} >> text:Nested coding task`)).toBe(0);
    expect(app.count(`id:${group} >> text:Pip delegated job`)).toBe(1);
  }
  await app.waitFor("text:Archived");
  const archived = "id:sidebar-archived >> text:Refactor the transcript reducer";
  if (!app.count(archived)) await app.press("text:Archived");
  await app.hover(archived);
  await app.press("id:sidebar-archived >> label:Unarchive");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Refactor the transcript reducer") === 1);
  expect(app.count("id:sidebar-recents >> text:Nested coding task")).toBe(1);
});

test("a Super Agent's child sessions in its internal folder stay visible in Recent", async () => {
  const now = Date.now();
  const personaCwd = "/Users/pip/.pipi/personas/researcher";
  const base = {
    cwd: personaCwd,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    unread: false,
    loaded: true,
    createdAt: now,
    lastActive: now,
  };
  const owned = (id: string, title: string, extra: Record<string, unknown>) => ({
    ...base,
    id,
    title,
    titleLocked: true,
    parentId: "s_researcher",
    initiator: "s_researcher",
    upstreamInitiator: "s_researcher",
    depth: 1,
    ...extra,
  });
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        {
          ...base,
          id: "s_researcher",
          persona: true,
          personaId: "researcher",
          title: "Researcher",
          status: "idle",
          depth: 0,
        },
        owned("s_research_running", "Twitter research running", { status: "working" }),
        owned("s_research_finished", "Twitter research finished", {
          status: "idle",
          file: "/sessions/twitter-research.jsonl",
          unread: true,
          createdAt: now - 2_000,
          lastActive: now - 1_000,
          loaded: false,
        }),
      ]),
    },
  });
  await app.waitFor("text:What are we building?");

  expect(app.count("id:sidebar-recents >> text:Twitter research running")).toBe(1);
  expect(app.count("id:sidebar-recents >> text:Twitter research finished")).toBe(1);
  expect(app.count("id:sidebar-recents >> id:sidebar-running-persona-researcher")).toBe(1);
  expect(app.count("id:sidebar-recents >> id:sidebar-child-unread")).toBe(1);

  await app.press("id:sidebar-recents >> text:Twitter research finished");
  await app.waitUntil(() => app.count("id:session-pill >> text:Twitter research finished") === 1);
  await app.waitFor("text:Here is the plan.");
  expect(app.count("id:sidebar-recents >> text:Twitter research running")).toBe(1);
  expect(app.count("id:sidebar-recents >> text:Twitter research finished")).toBe(1);
  expect(app.count("id:sidebar-recents >> id:sidebar-child-unread")).toBe(0);

  // The real-device regression: once the settled child is read and the person
  // returns to its Super Agent, the child must still be there to reopen.
  await app.press("id:sidebar-persona-researcher");
  await app.waitUntil(() => app.accessibility("id:sidebar-persona-researcher")?.selected === true);
  expect(app.count("id:sidebar-recents >> text:Twitter research finished")).toBe(1);
  await app.press("id:sidebar-recents >> text:Twitter research finished");
  await app.waitUntil(() => app.count("id:session-pill >> text:Twitter research finished") === 1);
  await app.waitFor("text:Here is the plan.");
});

test("a settled Super Agent child in an unlisted real folder stays in Recent after it is read and closed", async () => {
  const now = Date.now();
  const personaCwd = "/Users/pip/.pipi/personas/researcher";
  const child = {
    id: "s_real_folder_child",
    title: "Unlisted repo research",
    titleLocked: true,
    cwd: "/Users/pip/code/unlisted-research",
    file: "/sessions/unlisted-research.jsonl",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: true,
    loaded: false,
    parentId: "s_researcher",
    initiator: "s_researcher",
    upstreamInitiator: "s_researcher",
    depth: 1,
    createdAt: now - 5_000,
    lastActive: now - 1_000,
  };
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        {
          id: "s_researcher",
          persona: true,
          personaId: "researcher",
          title: "Researcher",
          titleLocked: true,
          cwd: personaCwd,
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: true,
          depth: 0,
          createdAt: now - 20_000,
          lastActive: now - 20_000,
        },
        child,
      ]),
    },
  });
  await app.waitFor("text:What are we building?");

  expect(app.count("id:sidebar-recents >> text:Unlisted repo research")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:unlisted-research")).toBe(0);
  await app.press("id:sidebar-recents >> text:Unlisted repo research");
  await app.waitUntil(() => app.count("id:session-pill >> text:Unlisted repo research") === 1);
  expect(app.count("id:sidebar-recents >> id:sidebar-child-unread")).toBe(0);

  await app.press("id:sidebar-persona-researcher");
  await app.waitUntil(() => app.accessibility("id:sidebar-persona-researcher")?.selected === true);
  expect(app.count("id:sidebar-recents >> text:Unlisted repo research")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:unlisted-research")).toBe(0);

  await app.press("id:sidebar-recents >> text:Unlisted repo research");
  await app.waitUntil(() => app.count("id:session-pill >> text:Unlisted repo research") === 1);
});

test("a settled Super Agent child in Chat stays in Recent after it is read and closed", async () => {
  const now = Date.now();
  const personaCwd = "/Users/pip/.pipi/personas/researcher";
  const chatCwd = "/Users/pip/Library/Application Support/dev.pipi.app/chat";
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        {
          id: "s_researcher",
          persona: true,
          personaId: "researcher",
          title: "Researcher",
          titleLocked: true,
          cwd: personaCwd,
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: true,
          depth: 0,
          createdAt: now - 20_000,
          lastActive: now - 20_000,
        },
        {
          id: "s_chat_child",
          title: "Workspace-free research",
          titleLocked: true,
          cwd: chatCwd,
          file: "/sessions/workspace-free-research.jsonl",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: true,
          loaded: false,
          parentId: "s_researcher",
          initiator: "s_researcher",
          upstreamInitiator: "s_researcher",
          depth: 1,
          createdAt: now - 5_000,
          lastActive: now - 1_000,
        },
      ]),
    },
  });
  await app.waitFor("text:What are we building?");

  expect(app.count("id:sidebar-recents >> text:Workspace-free research")).toBe(1);
  await app.press("id:sidebar-recents >> text:Workspace-free research");
  await app.waitUntil(() => app.count("id:session-pill >> text:Workspace-free research") === 1);
  expect(app.count("id:sidebar-recents >> id:sidebar-child-unread")).toBe(0);

  await app.press("id:sidebar-persona-researcher");
  await app.waitUntil(() => app.accessibility("id:sidebar-persona-researcher")?.selected === true);
  expect(app.count("id:sidebar-recents >> text:Workspace-free research")).toBe(1);
  const prefs = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { workspaces?: string[]; activeWorkspace?: string };
  expect(prefs.workspaces ?? []).not.toContain(chatCwd);
  expect(prefs.activeWorkspace).not.toBe(chatCwd);
});

test("a read and closed Super Agent scratch child still recedes from Recent", async () => {
  const now = Date.now();
  const personaCwd = "/Users/pip/.pipi/personas/researcher";
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        {
          id: "s_researcher",
          persona: true,
          personaId: "researcher",
          title: "Researcher",
          titleLocked: true,
          cwd: personaCwd,
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: true,
          depth: 0,
          createdAt: now - 20_000,
          lastActive: now - 20_000,
        },
        {
          id: "s_scratch_child",
          title: "Scratch research",
          titleLocked: true,
          cwd: "/tmp/pipi-ws/scratch-research",
          file: "/sessions/scratch-research.jsonl",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: true,
          loaded: false,
          parentId: "s_researcher",
          initiator: "s_researcher",
          upstreamInitiator: "s_researcher",
          depth: 1,
          createdAt: now - 5_000,
          lastActive: now - 1_000,
        },
      ]),
    },
  });
  await app.waitFor("text:What are we building?");

  expect(app.count("id:sidebar-recents >> text:Scratch research")).toBe(1);
  await app.press("id:sidebar-recents >> text:Scratch research");
  await app.waitUntil(() => app.count("id:session-pill >> text:Scratch research") === 1);
  expect(app.count("id:sidebar-recents >> id:sidebar-child-unread")).toBe(0);

  await app.press("id:sidebar-persona-researcher");
  await app.waitUntil(() => app.accessibility("id:sidebar-persona-researcher")?.selected === true);
  expect(app.count("id:sidebar-recents >> text:Scratch research")).toBe(0);
  expect(app.count("id:sidebar-workspaces >> text:scratch-research")).toBe(0);
});

test("an archived Super Agent child stays out of Recent", async () => {
  const now = Date.now();
  const personaCwd = "/Users/pip/.pipi/personas/researcher";
  const archivedFile = "/sessions/archived-research.jsonl";
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        {
          id: "s_researcher",
          persona: true,
          personaId: "researcher",
          title: "Researcher",
          titleLocked: true,
          cwd: personaCwd,
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: true,
          depth: 0,
          createdAt: now - 20_000,
          lastActive: now - 20_000,
        },
        {
          id: "s_archived_child",
          title: "Archived research",
          titleLocked: true,
          cwd: personaCwd,
          file: archivedFile,
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: true,
          loaded: false,
          parentId: "s_researcher",
          initiator: "s_researcher",
          upstreamInitiator: "s_researcher",
          depth: 1,
          createdAt: now - 5_000,
          lastActive: now - 1_000,
        },
      ]),
      "pipi.prefs.v1": JSON.stringify({
        archivedSessions: { [archivedFile]: { archivedAt: now - 500, cwd: personaCwd } },
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");

  expect(app.count("id:sidebar-recents >> text:Archived research")).toBe(0);
  await app.waitFor("text:Archived");
  const archivedRow = "id:sidebar-archived >> text:Archived research";
  if (app.count(archivedRow) === 0) await app.press("text:Archived");
  await app.waitUntil(() => app.count(archivedRow) === 1);
});

test("Pip's ordinary row opens the one personal agent, whose folder of notes never joins the projects", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");
  // Nothing is pinned by default: Pip is a named row in the list, not a tile.
  const pipSelected = () => app.accessibility("id:sidebar-pip")?.selected === true;
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
  expect(app.count("id:sidebar-persona-grid >> id:sidebar-pip")).toBe(0);
  expect(app.count("id:sidebar-persona-list >> id:sidebar-pip")).toBe(1);
  expect(app.count("id:sidebar-persona-list >> text:Pip")).toBe(1);
  expect(app.layout("id:sidebar-persona-grid")?.height ?? 0).toBe(0);
  expect(pipSelected()).toBe(false);

  await app.press("id:sidebar-pip");
  await app.waitUntil(pipSelected);
  expect(app.count("id:sidebar-workspaces >> text:persona")).toBe(0);
  expect(app.count(RECENT_DRAFT)).toBe(0);
  expect(app.count(DRAFT)).toBe(0);

  // Talking to Pip leaves it Pip, not its first words.
  await app.type("label:Message", "remember the sidebar check");
  await app.submit("label:Message");
  await app.waitFor("text:remember the sidebar check");
  await app.waitFor("id:persona-header-capsule");
  expect(app.count("id:persona-header-capsule >> text:Pip")).toBe(1);
  expect(app.count("id:persona-header-capsule >> text:remember the sidebar check")).toBe(0);

  // Away and back: the same Pip, not a second one.
  await app.press("id:sidebar-recents >> text:Fix QuickJS GC mark phase");
  await app.waitUntil(() => !pipSelected() && weight(app, "id:sidebar-recents >> text:Fix QuickJS GC mark phase") > 400);
  await app.press("id:sidebar-pip");
  await app.waitUntil(pipSelected);
  expect(app.texts().filter((t) => t.includes("already runs as"))).toEqual([]);
  expect(app.count("id:sidebar-workspaces >> text:persona")).toBe(0);

  // A new session started from Pip works in a project, not in Pip's notes.
  await app.press("id:sidebar-new-session");
  await app.type("label:Message", "work started from pip");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:sidebar-recents >> text:work started from pip") === 1);
  expect(app.count("id:sidebar-workspaces >> text:work started from pip")).toBe(1);
  expect(app.count("id:sidebar-workspaces >> text:persona")).toBe(0);
  expect(app.count("id:sidebar-pip")).toBe(1);
});

test("cross-workspace session switch preserves row hover reveal and leaves Documents and Archived untouched", async () => {
  const dir = tempDir("pipi-sidebar-isolation");
  const notePath = `${dir}/docs/checklist.md`;
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "harness.startDelay": String(DELAY),
      "harness.dataDir": dir,
      "harness.files": JSON.stringify({ [notePath]: "# Release checklist\n\nVerify sidebar isolation.\n" }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:sidebar-docs >> text:Release checklist");

  // Archive one session in pipi so the Archived section is populated and visible.
  await app.hover("id:sidebar-workspaces >> text:Release notes for 0.1");
  await app.press("id:sidebar-workspaces >> label:Archive >> nth=3");
  await app.waitFor("text:Archived");

  // Open a saved session in pipi first and let its startup settle completely.
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
  await app.waitUntil(() => weight(app, "id:sidebar-workspaces >> text:Refactor the transcript reducer") > 400);
  await app.wait(DELAY * 2);

  // Hovering a row in nsh clears pointerResting; pressing it switches cross-workspace (pipi -> nsh).
  const nshRow = "id:sidebar-workspaces >> text:Fix QuickJS GC mark phase";
  const nshArchive = "id:sidebar-workspaces >> label:Archive >> nth=3";
  await app.hover(nshRow);
  await app.press(nshRow);
  const seen = await frames(app, () => ({
    docCount: app.count("id:sidebar-docs >> text:Release checklist"),
    docWeight: weight(app, "id:sidebar-docs >> text:Release checklist"),
    archivedHeading: app.count("text:Archived"),
    nshWeight: weight(app, nshRow),
    pipiWeight: weight(app, "id:sidebar-workspaces >> text:Refactor the transcript reducer"),
  }));

  expect(seen.every((f) => f.docCount === 1 && f.docWeight <= 400)).toBe(true);
  expect(seen.every((f) => f.archivedHeading === 1)).toBe(true);
  expect(seen.filter((f) => !(f.nshWeight > 400 && f.pipiWeight <= 400))).toEqual([]);

  // Without re-hovering, the hover-only Archive action on the clicked nsh row remains interactive
  // (pointerResting stayed false because rowSignature did not change across the cross-workspace switch).
  await app.press(nshArchive);
  await app.waitUntil(() => app.count(nshRow) === 0);
  expect(app.count("id:sidebar-docs >> text:Release checklist")).toBe(1);
});

test("collapsed workspace running dot stays steady across every 16ms frame during a saved-session switch", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "multi-slow",
      "harness.startDelay": String(DELAY),
      "harness.distinct": "1",
    },
  });
  await app.waitFor("text:What are we building?");

  // Tab 0: open a saved pipi session that will go cold once we switch away.
  await app.press("id:sidebar-workspaces >> text:Look around and tell me what this project is");
  await app.waitUntil(() => weight(app, "id:sidebar-workspaces >> text:Look around and tell me what this project is") > 400);

  // Tab 1: open another pipi session in a new tab and start a long background run.
  await app.rightClick("id:sidebar-workspaces >> text:Refactor the transcript reducer");
  await app.chooseMenuItem("Open in New Tab");
  await app.waitUntil(() => weight(app, "id:sidebar-workspaces >> text:Refactor the transcript reducer") > 400);
  await app.type("label:Message", "long work in pipi");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-session-running") === 1);

  // Tab 2: open an nsh session in a new tab so pipi's run is parked in the background.
  await app.rightClick("id:sidebar-workspaces >> text:Fix QuickJS GC mark phase");
  await app.chooseMenuItem("Open in New Tab");
  await app.waitUntil(() => weight(app, "id:sidebar-workspaces >> text:Fix QuickJS GC mark phase") > 400);

  // Collapse both pipi and Recent so the collapsed pipi folder row carries the running dot.
  await app.press("label:Collapse pipi");
  await app.press("label:Collapse Recent");
  await app.waitUntil(() => app.count("id:sidebar-project-running") === 1);

  // Switch back to Tab 0 (cold saved session in pipi): startingHere must not hide the collapsed running dot.
  await app.keyboard.press("mod+shift+]");
  const seen = await frames(app, () => ({
    runningDot: app.count("id:sidebar-project-running"),
    pipiCollapsed: app.count("label:Expand pipi"),
    recentsCollapsed: app.count("label:Expand Recent"),
  }));

  expect(seen.every((f) => f.runningDot === 1)).toBe(true);
  expect(seen.every((f) => f.pipiCollapsed === 1 && f.recentsCollapsed === 1)).toBe(true);
});

test("a worktree delegation is live under its real project at once, with protocol envelopes never becoming titles", async () => {
  const now = Date.now();
  const baseCwd = "/Users/pip/code/pipi";
  const worktreeCwd = "/Users/pip/code/.pipi-worktrees/pipi/pip-live-task";
  const envelope = (body: string) => `<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\n${body}\n</pipi-message>`;
  const summaries = [
    {
      path: "/sessions/delegated.jsonl",
      id: "delegated",
      firstMessage: envelope("Envelope body should not lead"),
      messageCount: 3,
      created: now - 2_000,
      modified: now - 2_000,
    },
    {
      path: "/sessions/legacy.jsonl",
      id: "legacy",
      firstMessage: envelope("Legacy readable task"),
      messageCount: 2,
      created: now - 3_000,
      modified: now - 3_000,
    },
  ];
  const base = {
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    unread: false,
    loaded: true,
  };
  const seeded = [
    {
      ...base,
      id: "s_pip",
      persona: true,
      title: "Pip",
      titleLocked: true,
      cwd: "/Users/pip/.pipi/persona",
      status: "idle",
      depth: 0,
      createdAt: now - 10_000,
      lastActive: now - 10_000,
    },
    {
      ...base,
      id: "s_delegated_file",
      title: "Delegated registry title",
      titleLocked: true,
      cwd: baseCwd,
      file: "/sessions/delegated.jsonl",
      parentId: "s_pip",
      initiator: "s_pip",
      status: "idle",
      depth: 1,
      createdAt: now - 1_000,
      lastActive: now - 1_000,
    },
    {
      ...base,
      id: "s_legacy_registry",
      title: envelope("Registry envelope task"),
      titleLocked: true,
      cwd: baseCwd,
      parentId: "s_pip",
      initiator: "s_pip",
      status: "idle",
      depth: 1,
      createdAt: now - 500,
      lastActive: now - 500,
    },
    {
      ...base,
      id: "s_live_worktree",
      title: "Live worktree task",
      titleLocked: true,
      cwd: worktreeCwd,
      // Old daemon registry entries have no baseCwd here: the path itself must still file the task under pipi.
      worktree: { path: worktreeCwd, branch: "pipi/live-task" },
      parentId: "s_pip",
      initiator: "s_pip",
      status: "working",
      depth: 1,
      createdAt: now,
      lastActive: now,
    },
  ];
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "multi",
      "harness.sessions": JSON.stringify(summaries),
      "harness.daemonSessions": JSON.stringify(seeded),
    },
  });
  await app.waitFor("text:What are we building?");

  for (const group of ["sidebar-recents", "sidebar-workspaces"]) {
    expect(app.count(`id:${group} >> text:Live worktree task`)).toBe(1);
    expect(app.count(`id:${group} >> text:Delegated registry title`)).toBe(1);
    expect(app.count(`id:${group} >> text:Registry envelope task`)).toBe(1);
    expect(app.count(`id:${group} >> text:Legacy readable task`)).toBe(1);
    expect(app.count(`id:${group} >> id:sidebar-child-running`)).toBeGreaterThan(0);
  }
  const liveRecent = app.layout("id:sidebar-recents >> text:Live worktree task")!;
  const legacyRecent = app.layout("id:sidebar-recents >> text:Legacy readable task")!;
  const registryRecent = app.layout("id:sidebar-recents >> text:Registry envelope task")!;
  const liveWorkspace = app.layout("id:sidebar-workspaces >> text:Live worktree task")!;
  const registryWorkspace = app.layout("id:sidebar-workspaces >> text:Registry envelope task")!;
  const legacyWorkspace = app.layout("id:sidebar-workspaces >> text:Legacy readable task")!;
  expect(liveRecent.y).toBeLessThan(registryRecent.y);
  expect(liveRecent.y).toBeLessThan(legacyRecent.y);
  expect(liveWorkspace.y).toBeLessThan(registryWorkspace.y);
  expect(liveWorkspace.y).toBeLessThan(legacyWorkspace.y);
  expect(app.texts().some((text) => text.includes("<pipi-message"))).toBe(false);
  expect(app.texts()).not.toContain("Envelope body should not lead");
  expect(app.texts()).not.toContain("pip-live-task");
  expect(JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}").workspaces ?? []).not.toContain(worktreeCwd);

  // Opening the fileless worktree session attaches in its checkout, but the
  // project list still records only the repository it belongs to.
  await app.press("id:sidebar-recents >> text:Live worktree task");
  await app.waitUntil(() => app.count("id:session-pill >> text:Live worktree task") === 1);
  const workspaces = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}").workspaces ?? [];
  expect(workspaces).toContain(baseCwd);
  expect(workspaces.some((path: string) => path.includes("/.pipi-worktrees/"))).toBe(false);
  expect(app.texts()).not.toContain("pip-live-task");
});

/** What the sidebar's moving window reads as right now (`sidebarMetrics` through the harness). */
type SidebarWindowMetrics = {
  flatRows: number;
  listRows: number;
  mountedCells: number;
  windowStart: number;
  windowRows: number;
  viewport: number;
  topSpacer: number;
  bottomSpacer: number;
  recentsRecomputes: number;
  folderUnitsRecomputes: number;
  flatRowsRecomputes: number;
};
const windowMetrics = (app: App) =>
  JSON.parse(app.storage()["harness.sidebarMetrics"] ?? "{}") as SidebarWindowMetrics;

/** Real Markdown notes in one data folder: the 文档 group's own long list. */
function noteFiles(count: number) {
  const dir = tempDir("pipi-sidebar-window");
  const files: Record<string, string> = {};
  for (let i = 1; i <= count; i++) files[`${dir}/docs/note-${String(i).padStart(3, "0")}.md`] = `# Note ${i}\n`;
  return { dir, files };
}

test("a list folded short of its window comes back to its real top", async () => {
  // 120 notes: 文档's fold sits at the foot of the list, so it is the one block
  // a reader at the bottom can fold — the three steps that used to leave the
  // top of the sidebar behind a `spacer:top` taller than the view.
  const { dir, files } = noteFiles(120);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify(files),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/ws-1"],
        activeWorkspace: "/Users/pip/code/ws-1",
        collapsedGroups: ["archived"],
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  const list = "label:Workspaces and sessions";
  const fold = "id:sidebar-docs-more";

  await app.press(fold);
  await app.waitUntil(() => windowMetrics(app).flatRows > 100);
  await app.scroll(list, 100_000);
  await app.waitUntil(() => windowMetrics(app).windowStart > 60);

  // Folded to fewer rows than one window: the window is the whole list's, so
  // its start goes home instead of parking where the longer list left it.
  await app.press(fold);
  await app.waitUntil(() => windowMetrics(app).flatRows <= windowMetrics(app).windowRows);
  expect(windowMetrics(app).windowStart).toBe(0);
  expect(windowMetrics(app).topSpacer).toBe(0);

  // Unfolded again: the top of the sidebar is real rows, never a spacer
  // standing in for the rows above the reader (it read ~2900pt tall).
  await app.press(fold);
  await app.waitUntil(() => windowMetrics(app).flatRows > 100);
  await app.wait(120);
  const metrics = windowMetrics(app);
  expect(metrics.topSpacer).toBeLessThanOrEqual(60);
  expect(metrics.windowStart).toBeLessThanOrEqual(2);
  expect(metrics.listRows).toBeLessThanOrEqual(metrics.windowRows + 2);
  const listBox = app.layout(list)!;
  const firstRow = app.layout("id:sidebar-workspaces >> text:Look around and tell me what this project is");
  expect(firstRow).not.toBeNull();
  // The row at the top of the list stands at or above its edge — the list is
  // covered by rows where the reader is, not by the spacer above them.
  expect(firstRow!.y).toBeLessThanOrEqual(listBox.y + 2);
});

test("remounting the sidebar after a deep scroll starts at its real top", async () => {
  const { dir, files } = noteFiles(120);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify(files),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/ws-1"],
        activeWorkspace: "/Users/pip/code/ws-1",
        collapsedGroups: ["archived"],
        sidebarOpen: true,
        sidebarRail: false,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  const list = "label:Workspaces and sessions";
  await app.press("id:sidebar-docs-more");
  await app.waitUntil(() => windowMetrics(app).flatRows > 100);
  await app.scroll(list, 100_000);
  await app.waitUntil(() => windowMetrics(app).topSpacer > 500);
  expect(windowMetrics(app).windowStart).toBeGreaterThan(20);

  // Collapsing to the rail replaces `<Sidebar />` with `<SidebarRail />`; the
  // tree that comes back mounts a fresh native list at y = 0.
  await app.keyboard.press("mod+b");
  await app.waitFor("id:sidebar-rail");
  await app.keyboard.press("mod+b");
  await app.waitUntil(() => app.count("id:sidebar-rail") === 0);
  await app.waitFor("id:sidebar-workspaces-heading-label");
  await app.wait(120);

  const remounted = windowMetrics(app);
  expect(remounted.windowStart).toBe(0);
  expect(remounted.topSpacer).toBe(0);
  const listBox = app.layout(list)!;
  const personas = app.layout("id:sidebar-personas")!;
  expect(personas.y).toBe(listBox.y);
  const workspaces = app.layout("id:sidebar-workspaces-heading-label");
  expect(workspaces).not.toBeNull();
  expect(workspaces!.y).toBeGreaterThanOrEqual(personas.y + personas.height);
  expect(workspaces!.y).toBeLessThan(personas.y + personas.height + 30);
  expect(app.count("id:sidebar-workspaces >> text:Look around and tell me what this project is")).toBe(1);
});

test("a tall window's list covers its own screen", async () => {
  const { dir, files } = noteFiles(120);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify(files),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/ws-1"],
        activeWorkspace: "/Users/pip/code/ws-1",
        collapsedGroups: ["archived"],
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  // A 27"/32" display's window: the sidebar's list is far taller than a
  // standard window's 34 rows ever covered.
  await app.setViewport(1180, 1400);
  await app.press("id:sidebar-docs-more");
  await app.waitUntil(() => windowMetrics(app).flatRows > 100);
  await app.wait(120);

  const tall = windowMetrics(app);
  expect(tall.viewport).toBeGreaterThan(1000);
  expect(tall.windowRows).toBeGreaterThan(34);
  // The shortest row the sidebar has is a group heading, so this many rows
  // covers the list in any mix of them: no white foot under the last one.
  expect(tall.windowRows * 24).toBeGreaterThanOrEqual(tall.viewport);

  // At the foot of the list the window reaches its last row and its real rows
  // fill the screen, with nothing parked below the reader.
  const list = "label:Workspaces and sessions";
  await app.scroll(list, 100_000);
  await app.waitUntil(() => windowMetrics(app).bottomSpacer === 0);
  const atFoot = windowMetrics(app);
  expect(atFoot.windowStart + atFoot.windowRows).toBe(atFoot.flatRows);
  expect(atFoot.listRows).toBe(atFoot.windowRows + 1);
  expect(atFoot.windowRows * 24).toBeGreaterThanOrEqual(atFoot.viewport);
  const listBox = app.layout(list)!;
  const lastRow = app.layout("id:sidebar-docs-more")!;
  expect(lastRow.y + lastRow.height).toBeGreaterThan(listBox.y + listBox.height - 16);
});

test("scrolling down across the first window shift never pulls rows backward", async () => {
  const { dir, files } = noteFiles(120);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify(files),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/ws-1"],
        activeWorkspace: "/Users/pip/code/ws-1",
        collapsedGroups: ["archived"],
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  const list = "label:Workspaces and sessions";
  await app.waitFor("id:sidebar-docs-more");
  await app.press("id:sidebar-docs-more");
  await app.waitUntil(() => windowMetrics(app).flatRows > 100);
  await app.wait(120);

  const listBox = app.layout(list)!;
  const probeNotes = ["Note 120", "Note 112", "Note 104", "Note 96", "Note 88"];
  const visibleY = () => {
    const out = new Map<string, number>();
    for (const label of probeNotes) {
      const box = app.layout(`id:sidebar-docs >> text:${label}`);
      if (box && box.y >= listBox.y - 60 && box.y <= listBox.y + listBox.height + 60) out.set(label, box.y);
    }
    return out;
  };

  let prev = visibleY();
  let prevStart = windowMetrics(app).windowStart;
  let shifts = 0;

  // Cross multiple window boundaries downward (including the critical 0 -> >0 shift):
  // visible rows must advance monotonically by the 60pt step with zero pullback.
  for (let step = 0; step < 10; step++) {
    await app.scroll(list, 60);
    await app.wait(40);
    const cur = visibleY();
    const m = windowMetrics(app);
    for (const [label, y] of cur) {
      const before = prev.get(label);
      if (before !== undefined) {
        expect(Math.abs(y - before + 60)).toBeLessThanOrEqual(2);
        break;
      }
    }
    expect(m.windowStart).toBeGreaterThanOrEqual(prevStart);
    if (m.windowStart > prevStart) shifts++;
    prev = cur;
    prevStart = m.windowStart;
  }
  expect(shifts).toBeGreaterThanOrEqual(2);

  // Scroll back to the top (windowStart === 0) and cross the first shift downward again.
  for (let step = 0; step < 16 && windowMetrics(app).windowStart > 0; step++) {
    await app.scroll(list, -60);
    await app.wait(40);
  }
  expect(windowMetrics(app).windowStart).toBe(0);
  expect(windowMetrics(app).topSpacer).toBe(0);

  prev = visibleY();
  prevStart = 0;
  let crossedAgain = false;
  for (let step = 0; step < 6; step++) {
    await app.scroll(list, 60);
    await app.wait(40);
    const cur = visibleY();
    const m = windowMetrics(app);
    for (const [label, y] of cur) {
      const before = prev.get(label);
      if (before !== undefined) {
        expect(Math.abs(y - before + 60)).toBeLessThanOrEqual(2);
        break;
      }
    }
    expect(m.windowStart).toBeGreaterThanOrEqual(prevStart);
    if (m.windowStart > prevStart) crossedAgain = true;
    prev = cur;
    prevStart = m.windowStart;
  }
  expect(crossedAgain).toBe(true);
});

function pinnedSuperAgentsSeed(count: number) {
  const now = Date.now();
  const ids = ["default", ...Array.from({ length: count - 1 }, (_, i) => `persona-${i + 1}`)];
  const records = ids.map((personaId, i) => ({
    id: `s_${personaId}`,
    title: personaId === "default" ? "Pip" : `Agent ${i}`,
    titleLocked: true,
    persona: true,
    personaId,
    cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now - (count - i) * 10_000,
    lastActive: now - (count - i) * 10_000,
  }));
  return { ids, records };
}

function numberedSessionsSeed(count: number) {
  const base = Date.now();
  return Array.from({ length: count }, (_, i) => ({
    path: `/sessions/scroll-${String(i).padStart(3, "0")}.jsonl`,
    id: `scroll-${i}`,
    name: `Scroll Item ${String(i).padStart(3, "0")}`,
    firstMessage: "",
    messageCount: 6,
    created: base - (i + 1) * 60_000,
    modified: base - (i + 1) * 55_000,
  }));
}

test("short-viewport sidebar with 17 pinned Super Agents stays filled through downward scroll, bottom fling, and return to top", async () => {
  const { ids, records } = pinnedSuperAgentsSeed(17);
  const sessions = numberedSessionsSeed(100);
  const { dir, files } = noteFiles(8);
  const app = await open("./Harness.tsx", {
    width: 1000,
    height: 460,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "multi",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify(files),
      "harness.sessions": JSON.stringify(sessions),
      "harness.daemonSessions": JSON.stringify(records),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/pipi", "/Users/pip/code/nsh", "/Users/pip/code/pi-docs"],
        activeWorkspace: "/Users/pip/code/pipi",
        collapsedWorkspaces: ["/Users/pip/code/pipi", "/Users/pip/code/nsh", "/Users/pip/code/pi-docs"],
        collapsedGroups: ["archived"],
        pinnedPersonalAgentIds: ids,
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  const list = "label:Workspaces and sessions";
  await app.waitUntil(() => windowMetrics(app).flatRows >= 110);
  await app.wait(120);

  const listBox = app.layout(list)!;
  expect(listBox.height).toBeLessThan(350);
  const personas = app.layout("id:sidebar-personas")!;
  expect(personas.y).toBe(listBox.y);
  expect(personas.height).toBeGreaterThan(listBox.height);
  await app.scroll(list, personas.height);
  expect(app.layout("id:sidebar-workspaces-heading-label")!.y).toBeLessThan(listBox.y + 30);
  expect(windowMetrics(app).mountedCells).toBeLessThanOrEqual(windowMetrics(app).windowRows + 2);

  const visibleRecentCoverage = () => {
    let minTop = Number.POSITIVE_INFINITY;
    let maxBottom = Number.NEGATIVE_INFINITY;
    let count = 0;
    for (let i = 0; i < 100; i++) {
      const box = app.layout(`id:sidebar-recents >> text:Scroll Item ${String(i).padStart(3, "0")}`);
      if (!box) continue;
      if (box.y + box.height > listBox.y && box.y < listBox.y + listBox.height) {
        minTop = Math.min(minTop, box.y);
        maxBottom = Math.max(maxBottom, box.y + box.height);
        count++;
      }
    }
    return { count, minTop, maxBottom };
  };

  // Continuous downward scroll across multiple window shifts past row 34:
  // real rows must keep covering the viewport top-to-bottom without ever revealing blank spacers.
  let prevStart = 0;
  let shifts = 0;
  for (let step = 1; step <= 18; step++) {
    await app.scroll(list, 80);
    await app.wait(30);
    const m = windowMetrics(app);
    expect(m.windowStart).toBeGreaterThanOrEqual(prevStart);
    expect(m.mountedCells).toBeLessThanOrEqual(m.windowRows + 2);
    if (m.windowStart > prevStart) shifts++;
    prevStart = m.windowStart;
    if (step >= 8) {
      const cov = visibleRecentCoverage();
      expect(cov.count).toBeGreaterThanOrEqual(7);
      expect(cov.minTop).toBeLessThanOrEqual(listBox.y + 32);
      expect(cov.maxBottom).toBeGreaterThanOrEqual(listBox.y + listBox.height - 28);
    }
  }
  expect(shifts).toBeGreaterThanOrEqual(2);

  // Fast fling straight to the bottom: last document row must reach the foot with zero blank spacer.
  await app.scroll(list, 100_000);
  await app.waitUntil(() => windowMetrics(app).bottomSpacer === 0);
  const atFoot = windowMetrics(app);
  expect(atFoot.windowStart + atFoot.windowRows).toBe(atFoot.flatRows);
  const lastDoc = app.layout("id:sidebar-docs >> text:Note 1");
  expect(lastDoc).not.toBeNull();
  expect(lastDoc!.y).toBeLessThan(listBox.y + listBox.height);
  expect(lastDoc!.y + lastDoc!.height).toBeGreaterThan(listBox.y + listBox.height - 24);

  // Fast fling straight back to the top: Super Agents lead, then Workspaces.
  await app.scroll(list, -100_000);
  await app.waitUntil(() => windowMetrics(app).windowStart === 0);
  expect(windowMetrics(app).topSpacer).toBe(0);
  expect(app.layout("id:sidebar-personas")!.y).toBe(listBox.y);
  const topHeading = app.layout("id:sidebar-workspaces-heading-label");
  expect(topHeading).not.toBeNull();
  expect(topHeading!.y).toBeGreaterThanOrEqual(listBox.y + personas.height);
  expect(topHeading!.y).toBeLessThan(listBox.y + personas.height + 30);

  // Scroll down again after returning to top and confirm window advancement still covers the viewport.
  await app.scroll(list, personas.height);
  prevStart = 0;
  let shiftsAgain = 0;
  for (let step = 1; step <= 14; step++) {
    await app.scroll(list, 80);
    await app.wait(30);
    const m = windowMetrics(app);
    expect(m.windowStart).toBeGreaterThanOrEqual(prevStart);
    if (m.windowStart > prevStart) shiftsAgain++;
    prevStart = m.windowStart;
    if (step >= 8) {
      const cov = visibleRecentCoverage();
      expect(cov.count).toBeGreaterThanOrEqual(7);
      expect(cov.maxBottom).toBeGreaterThanOrEqual(listBox.y + listBox.height - 28);
    }
  }
  expect(shiftsAgain).toBeGreaterThanOrEqual(1);
});

test("toggling folders in a short-viewport 17-Super-Agent sidebar keeps scrolled rows filled with zero blank spacers", async () => {
  const { ids, records } = pinnedSuperAgentsSeed(17);
  const sessions = numberedSessionsSeed(90);
  const { dir, files } = noteFiles(6);
  const app = await open("./Harness.tsx", {
    width: 1000,
    height: 740,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "multi",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify(files),
      "harness.sessions": JSON.stringify(sessions),
      "harness.daemonSessions": JSON.stringify(records),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/pipi", "/Users/pip/code/nsh", "/Users/pip/code/pi-docs"],
        activeWorkspace: "/Users/pip/code/pipi",
        collapsedWorkspaces: ["/Users/pip/code/pipi", "/Users/pip/code/nsh", "/Users/pip/code/pi-docs"],
        collapsedGroups: ["archived"],
        pinnedPersonalAgentIds: ids,
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  const list = "label:Workspaces and sessions";
  await app.waitUntil(() => windowMetrics(app).flatRows >= 100);
  await app.wait(120);
  const listBox = app.layout(list)!;

  // Collapse Workspaces, then scroll deep into Recent and verify real rows fill the viewport.
  await app.press("id:sidebar-workspaces-heading");
  await app.wait(80);
  for (let step = 0; step < 12; step++) {
    await app.scroll(list, 80);
    await app.wait(25);
  }
  expect(windowMetrics(app).windowStart).toBeGreaterThan(10);
  let visibleCount = 0;
  let maxBottom = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < 90; i++) {
    const box = app.layout(`id:sidebar-recents >> text:Scroll Item ${String(i).padStart(3, "0")}`);
    if (box && box.y + box.height > listBox.y && box.y < listBox.y + listBox.height) {
      visibleCount++;
      maxBottom = Math.max(maxBottom, box.y + box.height);
    }
  }
  expect(visibleCount).toBeGreaterThanOrEqual(7);
  expect(maxBottom).toBeGreaterThanOrEqual(listBox.y + listBox.height - 28);

  // Return to top, expand Workspaces, collapse then re-expand pipi folder, then scroll all the way to the bottom.
  await app.scroll(list, -100_000);
  await app.waitUntil(() => windowMetrics(app).windowStart === 0);
  await app.press("id:sidebar-workspaces-heading");
  await app.waitFor("label:Collapse pipi");
  await app.press("label:Collapse pipi");
  await app.waitFor("label:Expand pipi");
  await app.press("label:Expand pipi");
  await app.waitFor("label:Collapse pipi");
  await app.wait(80);

  await app.scroll(list, 100_000);
  await app.waitUntil(() => windowMetrics(app).bottomSpacer === 0);
  const atFoot = windowMetrics(app);
  expect(atFoot.windowStart + atFoot.windowRows).toBe(atFoot.flatRows);
  const lastNote = app.layout("id:sidebar-docs >> text:Note 1");
  expect(lastNote).not.toBeNull();
  expect(lastNote!.y + lastNote!.height).toBeGreaterThan(listBox.y + listBox.height - 24);
});

/** A Super Agent's registry record, as the daemon reports it. */
const personaRecord = (now: number) => ({
  id: "s_pip",
  persona: true,
  personaId: "default",
  title: "Pip",
  titleLocked: true,
  cwd: "/Users/pip/.pipi/persona",
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  loaded: true,
  depth: 0,
  createdAt: now - 120_000,
  lastActive: now - 120_000,
});

test("sixteen Super Agent children in /tmp scratch never join Workspaces and recede from Recent once settled", async () => {
  const now = Date.now();
  const children = Array.from({ length: 14 }, (_, i) => {
    const n = String(i + 4).padStart(2, "0");
    return {
      id: `s_w${n}`,
      title: `Overnight task ${n}`,
      titleLocked: true,
      cwd: `/tmp/pipi-ws/w${n}`,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "full-access",
      status: "working",
      unread: false,
      loaded: true,
      parentId: "s_pip",
      initiator: "s_pip",
      upstreamInitiator: "s_pip",
      depth: 1,
      createdAt: now - 60_000 + i,
      lastActive: now - 60_000 + i,
    };
  });
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([personaRecord(now), ...children]),
      // The daemon hands a child's answer to its parent without marking the child
      // unread; its registry push is what settles each scratch run.
      "harness.then": children
        .map((child) => `1500:persona:${child.id}:${encodeURIComponent(JSON.stringify({ status: "idle", unread: false }))}`)
        .join(";"),
    },
  });
  await app.waitFor("text:What are we building?");

  // Live children are supervision the person may want — each earns a Recent row.
  for (const child of children) {
    expect(app.count(`id:sidebar-recents >> text:${child.title}`)).toBe(1);
  }
  // Not one of their scratch folders ever becomes a top-level workspace.
  const workspaceRows = app.texts().slice(app.texts().indexOf("Workspaces") + 1, app.texts().indexOf("Recent"));
  for (const child of children) {
    const name = child.cwd.slice(child.cwd.lastIndexOf("/") + 1);
    expect(workspaceRows).not.toContain(name);
    expect(app.count(`id:sidebar-workspaces >> text:${name}`)).toBe(0);
  }

  // Settled scratch runs recede on their own.
  await app.waitUntil(() => children.every((child) => app.count(`id:sidebar-recents >> text:${child.title}`) === 0));
  for (const child of children) {
    const name = child.cwd.slice(child.cwd.lastIndexOf("/") + 1);
    expect(app.count(`id:sidebar-workspaces >> text:${name}`)).toBe(0);
  }
});

test("opening an unlisted child session leaves its scratch folder out of Workspaces", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        personaRecord(now),
        {
          id: "s_scratch",
          title: "Deep scratch task",
          titleLocked: true,
          cwd: "/tmp/pipi-ws/w09",
          file: "/sessions/two.jsonl",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "working",
          unread: false,
          loaded: true,
          parentId: "s_pip",
          initiator: "s_pip",
          upstreamInitiator: "s_pip",
          depth: 1,
          createdAt: now - 10_000,
          lastActive: now - 10_000,
        },
        {
          id: "s_unlisted",
          title: "Unlisted repo task",
          titleLocked: true,
          cwd: "/Users/pip/code/unlisted-repo",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "working",
          unread: false,
          loaded: true,
          parentId: "s_pip",
          initiator: "s_pip",
          upstreamInitiator: "s_pip",
          depth: 1,
          createdAt: now - 9_000,
          lastActive: now - 9_000,
        },
      ]),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-recents >> text:Deep scratch task");
  await app.waitFor("text:Here is the plan.");

  expect(app.count("id:sidebar-workspaces >> text:w09")).toBe(0);
  expect(app.count("id:sidebar-workspaces >> text:Missing")).toBe(0);
  const stored = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}");
  expect(stored.workspaces).not.toContain("/tmp/pipi-ws/w09");
  expect(stored.activeWorkspace).not.toBe("/tmp/pipi-ws/w09");

  // A scratch run offers no promotion; a real unlisted folder offers exactly one.
  await app.rightClick("id:sidebar-recents >> text:Deep scratch task");
  expect(app.menu()!.some((item) => item.label === "Add Folder to Workspaces")).toBe(false);
  await app.closeMenu();
  await app.rightClick("id:sidebar-recents >> text:Unlisted repo task");
  expect(app.menu()!.some((item) => item.label === "Add Folder to Workspaces")).toBe(true);
  await app.chooseMenuItem("Add Folder to Workspaces");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:unlisted-repo") === 1);
  expect(JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}").workspaces).toContain("/Users/pip/code/unlisted-repo");
});

test("a missing explicit workspace shows a quiet cue, cannot start a session there, and removes cleanly", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.workspaceHealth": JSON.stringify({ missingWorkspaces: ["/Users/pip/code/gone-project"] }),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/pipi", "/Users/pip/code/gone-project"],
        activeWorkspace: "/Users/pip/code/pipi",
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Missing") === 1);

  expect(app.count("id:sidebar-workspaces >> text:gone-project")).toBe(1);
  expect(app.enabled("id:sidebar-workspaces >> label:New session in gone-project")).toBe(false);

  await app.rightClick("id:sidebar-workspaces >> text:gone-project");
  const menu = app.menu()!;
  expect(menu.find((item) => item.label === "New Session Here")?.disabled).toBe(true);
  expect(menu.find((item) => item.label === "Remove from Sidebar")?.disabled).toBe(false);
  await app.closeMenu();

  await app.rightClick("id:sidebar-workspaces >> text:gone-project");
  await app.chooseMenuItem("Remove from Sidebar");
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:gone-project") === 0);
  expect(app.count("id:sidebar-workspaces >> text:Missing")).toBe(0);
  const stored = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}");
  expect(stored.workspaces).toEqual(["/Users/pip/code/pipi"]);
});

test("an idle unlisted scratch parent keeps its Recent row while a depth-2 grandchild works or waits", async () => {
  const now = Date.now();
  const child = (id: string, title: string, parentId: string, status: string, depth: number) => ({
    id,
    title,
    titleLocked: true,
    cwd: `/tmp/pipi-ws/${id}`,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status,
    unread: false,
    loaded: true,
    parentId,
    initiator: parentId,
    upstreamInitiator: parentId,
    depth,
    createdAt: now - 30_000,
    lastActive: now - 30_000,
  });
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        personaRecord(now),
        child("s_w21", "Settled scratch parent", "s_pip", "idle", 1),
        child("s_w21g", "Deep working grandchild", "s_w21", "working", 2),
        child("s_w22", "Another settled scratch parent", "s_pip", "idle", 1),
        child("s_w22g", "Deep blocked grandchild", "s_w22", "blocked", 2),
        child("s_w23", "Quiet scratch parent", "s_pip", "idle", 1),
        child("s_w23g", "Deep settled grandchild", "s_w23", "idle", 2),
      ]),
    },
  });
  await app.waitFor("text:What are we building?");

  // An idle unlisted parent recedes only once nothing beneath it needs the
  // person: a working or blocked depth-2 grandchild keeps the whole tree listed.
  expect(app.count("id:sidebar-recents >> text:Deep working grandchild")).toBe(1);
  expect(app.count("id:sidebar-recents >> text:Deep blocked grandchild")).toBe(1);
  expect(app.count("id:sidebar-recents >> text:Settled scratch parent")).toBe(1);
  expect(app.count("id:sidebar-recents >> text:Another settled scratch parent")).toBe(1);

  // A fully settled scratch tree still recedes.
  expect(app.count("id:sidebar-recents >> text:Deep settled grandchild")).toBe(0);
  expect(app.count("id:sidebar-recents >> text:Quiet scratch parent")).toBe(0);
});

test("50 consecutive background 150ms activity/lastActive ticks trigger 0 sidebar tree recomputations while live status still updates", async () => {
  const now = Date.now();
  const bgSession = {
    id: "s_bg_steady",
    title: "Refactor the transcript reducer",
    cwd: "/Users/pip/code/pipi",
    file: "/sessions/two.jsonl",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "working",
    activity: "thinking",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now - 60_000,
    lastActive: now - 10_000,
  };
  const phases = ["thinking", "tool", "writing"] as const;
  const ticks = Array.from({ length: 50 }, (_, i) => {
    const at = 500 + i * 15;
    const patch = { activity: phases[(i + 1) % phases.length], lastActive: now + (i + 1) * 150 };
    return `${at}:persona:${bgSession.id}:${encodeURIComponent(JSON.stringify(patch))}`;
  });
  // After all 50 volatile ticks land, flip to blocked so the row's live volatile status visibly changes.
  const blockStep = `1600:persona:${bgSession.id}:${encodeURIComponent(JSON.stringify({ status: "blocked", activity: undefined, lastActive: now + 9000 }))}`;
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([personaRecord(now), bgSession]),
      "harness.then": [...ticks, blockStep].join(";"),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => app.count("id:sidebar-session-running") >= 1);
  // Wait for metrics snapshot before the 50 ticks begin at t=500ms.
  await app.wait(120);
  const before = windowMetrics(app);

  // Wait past the 50th tick (500 + 49*15 = 1235ms) and let the 50ms metrics snapshot flush.
  await app.wait(1100);
  const afterTicks = windowMetrics(app);
  expect(afterTicks.recentsRecomputes).toBe(before.recentsRecomputes);
  expect(afterTicks.folderUnitsRecomputes).toBe(before.folderUnitsRecomputes);
  expect(afterTicks.flatRowsRecomputes).toBe(before.flatRowsRecomputes);

  // Live per-ID volatile transition (working -> blocked) updates the row indicator immediately.
  await app.waitUntil(() => app.count("id:sidebar-session-blocked") >= 1);
  const afterBlocked = windowMetrics(app);
  expect(afterBlocked.recentsRecomputes).toBe(before.recentsRecomputes);
  expect(afterBlocked.folderUnitsRecomputes).toBe(before.folderUnitsRecomputes);
  expect(afterBlocked.flatRowsRecomputes).toBe(before.flatRowsRecomputes);
});

test("a collapsed workspace folder's running dot lights up and clears immediately when a child flips idle -> working -> idle", async () => {
  const now = Date.now();
  const collapsedCwd = "/Users/pip/code/collapsed-ws";
  const childSession = {
    id: "s_collapsed_runner",
    title: "Background build",
    titleLocked: true,
    cwd: collapsedCwd,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now - 30_000,
    lastActive: now - 30_000,
  };
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/pipi", collapsedCwd],
        activeWorkspace: "/Users/pip/code/pipi",
        collapsedWorkspaces: [collapsedCwd],
        collapsedGroups: ["recents"],
        sidebarOpen: true,
      }),
      "harness.daemonSessions": JSON.stringify([personaRecord(now), childSession]),
      "harness.then": [
        `450:persona:${childSession.id}:${encodeURIComponent(JSON.stringify({ status: "working", activity: "writing", lastActive: now + 1000 }))}`,
        `950:persona:${childSession.id}:${encodeURIComponent(JSON.stringify({ status: "idle", activity: undefined, unread: false, lastActive: now + 2000 }))}`,
      ].join(";"),
    },
  });
  await app.waitFor("text:What are we building?");
  expect(app.count("id:sidebar-project-running")).toBe(0);

  await app.waitUntil(() => app.count("id:sidebar-project-running") === 1);
  await app.waitUntil(() => app.count("id:sidebar-project-running") === 0);
});

test("a new session pushing the open session past batch 1 expands the workspace automatically with 0 volatile-tick recomputes", async () => {
  const now = Date.now();
  const cwd = "/Users/pip/code/pipi";
  const sessions = Array.from({ length: 8 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return {
      path: `/sessions/batch-shift-${n}.jsonl`,
      id: `batch-shift-${n}`,
      name: `Batch session ${n}`,
      firstMessage: "",
      messageCount: 4,
      created: now - (i + 1) * 60_000,
      modified: now - (i + 1) * 60_000,
    };
  });
  // Starts idle/unnamed so daemonRootEarnsRow is false; waking it inserts at index 0, shifting Batch session 08 from index 7 -> 8.
  const incoming = {
    id: "s_incoming_shift",
    title: "New session",
    cwd,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now,
    lastActive: now,
  };
  const phases = ["thinking", "tool", "writing"] as const;
  const wakeStep = `2000:persona:${incoming.id}:${encodeURIComponent(JSON.stringify({ status: "working", title: "Incoming top task", titleLocked: true, activity: "thinking", lastActive: now + 5_000 }))}`;
  const volatileTicks = Array.from({ length: 50 }, (_, i) => {
    const at = 3000 + i * 15;
    const patch = { activity: phases[(i + 1) % phases.length], lastActive: now + 6_000 + (i + 1) * 150 };
    return `${at}:persona:${incoming.id}:${encodeURIComponent(JSON.stringify(patch))}`;
  });
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "harness.sessions": JSON.stringify(sessions),
      "harness.daemonSessions": JSON.stringify([personaRecord(now), incoming]),
      "harness.then": [wakeStep, ...volatileTicks].join(";"),
    },
  });
  await app.waitFor("text:What are we building?");
  expect(app.count("id:sidebar-workspaces >> text:Batch session 08")).toBe(1);
  expect(app.count("id:sidebar-workspace-sessions-more")).toBe(0);

  // Open the 8th session (index 7, bottom of batch 1).
  await app.press("id:sidebar-workspaces >> text:Batch session 08");
  await app.waitUntil(() => weight(app, "id:sidebar-workspaces >> text:Batch session 08") > 400);
  expect(app.count("id:sidebar-workspaces >> text:Incoming top task")).toBe(0);

  // When the new daemon root arrives at index 0, Batch session 08 shifts to index 8 (batch 2)
  // without openFile/openDaemonId changing — it must stay revealed instead of hiding behind Show more.
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Incoming top task") === 1, { timeout: 5000 });
  expect(app.count("id:sidebar-workspaces >> text:Batch session 08")).toBe(1);
  expect(weight(app, "id:sidebar-workspaces >> text:Batch session 08")).toBeGreaterThan(400);
  expect(app.count("id:sidebar-workspace-sessions-more")).toBe(0);

  // Steady-state Wave 2A guarantee: 50 consecutive 150ms volatile ticks still cause 0 tree recomputes.
  await app.wait(100);
  const before = windowMetrics(app);
  await app.wait(2000);
  const after = windowMetrics(app);
  expect(after.recentsRecomputes).toBe(before.recentsRecomputes);
  expect(after.folderUnitsRecomputes).toBe(before.folderUnitsRecomputes);
  expect(after.flatRowsRecomputes).toBe(before.flatRowsRecomputes);
});

test("an already-open session that asynchronously lands past batch 1 expands the workspace automatically", async () => {
  const now = Date.now();
  const cwd = "/Users/pip/code/pipi";
  const sessions = Array.from({ length: 10 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return {
      path: `/sessions/async-batch-${n}.jsonl`,
      id: `async-batch-${n}`,
      name: `Async session ${n}`,
      firstMessage: "",
      messageCount: 4,
      created: now - (i + 1) * 60_000,
      modified: now - (i + 1) * 60_000,
    };
  });
  const parent10 = {
    id: "s_async_parent_10",
    title: "Async session 10",
    cwd,
    file: "/sessions/async-batch-10.jsonl",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: now - 10 * 60_000,
    lastActive: now - 10 * 60_000,
  };
  // Initially lives in an unlisted scratch cwd (not in pipi's folderUnits), then hydrates onto unit index 9.
  const lateChild = {
    id: "s_late_hydrated_child",
    title: "Late hydrated child",
    titleLocked: true,
    cwd: "/tmp/pipi-ws/pending-hydrate",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "working",
    unread: false,
    loaded: true,
    parentId: "s_pip",
    initiator: "s_pip",
    upstreamInitiator: "s_pip",
    depth: 1,
    createdAt: now - 5_000,
    lastActive: now - 5_000,
  };
  const hydrateStep = `2000:persona:${lateChild.id}:${encodeURIComponent(JSON.stringify({ cwd, parentId: parent10.id, initiator: parent10.id, upstreamInitiator: parent10.id, depth: 1 }))}`;
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "harness.sessions": JSON.stringify(sessions),
      "harness.daemonSessions": JSON.stringify([personaRecord(now), parent10, lateChild]),
      "harness.then": hydrateStep,
    },
  });
  await app.waitFor("text:What are we building?");
  expect(app.count("id:sidebar-workspaces >> text:Async session 10")).toBe(0);
  expect(app.count("id:sidebar-workspace-sessions-more")).toBe(1);

  // Open the child before it appears in pipi's folderUnits (batch count stays 1).
  await app.press("id:sidebar-recents >> text:Late hydrated child");
  await app.waitUntil(() => app.count("id:session-pill >> text:Late hydrated child") === 1);
  expect(app.count("id:sidebar-workspaces >> text:Async session 10")).toBe(0);

  // Once topology places the already-open child inside unit index 9, pipi expands to batch 2 automatically.
  await app.waitUntil(() => app.count("id:sidebar-workspaces >> text:Late hydrated child") === 1, { timeout: 5000 });
  expect(app.count("id:sidebar-workspaces >> text:Async session 10")).toBe(1);
  expect(app.count("id:sidebar-workspace-sessions-more")).toBe(0);
});

test("singleEmpty stays hidden while viewing a Super Agent when the sole workspace has sessions, and centers below Super Agents when truly empty", async () => {
  const now = Date.now();
  const projectCwd = "/Users/pip/code/pipi";
  const hermesPersona = {
    id: "s_hermes",
    persona: true,
    personaId: "hermes",
    title: "Hermes Agent",
    titleLocked: true,
    agentId: "pi",
    cwd: "/Users/pip/.pipi/personas/hermes",
    depth: 0,
    status: "idle",
    unread: false,
    createdAt: now - 60_000,
    lastActive: now - 60_000,
  };
  const projectSessions = [
    { path: "/sessions/sole-1.jsonl", id: "sole-1", name: "Audit auth token refresh", firstMessage: "", messageCount: 6, created: now - 120_000, modified: now - 120_000 },
    { path: "/sessions/sole-2.jsonl", id: "sole-2", name: "Fix sidebar overlay", firstMessage: "", messageCount: 4, created: now - 60_000, modified: now - 60_000 },
  ];

  // Case 1: Single workspace has saved sessions while active Super Agent persona folder has none (savedSessions() === []).
  const populated = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.sessions": "[]",
      "harness.workspaceSessions": JSON.stringify({ [projectCwd]: projectSessions }),
      "harness.daemonSessions": JSON.stringify([personaRecord(now), hermesPersona]),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: [projectCwd],
        activeWorkspace: projectCwd,
        collapsedWorkspaces: [],
        sidebarOpen: true,
      }),
    },
  });
  await populated.waitFor("text:What are we building?");
  await populated.waitFor("id:sidebar-workspaces >> text:Audit auth token refresh");
  expect(populated.count("text:No sessions here yet.")).toBe(0);

  await populated.press("id:sidebar-persona-hermes");
  await populated.waitUntil(() => populated.accessibility("id:sidebar-persona-hermes")?.selected === true);
  expect(populated.count("id:sidebar-workspaces >> text:Audit auth token refresh")).toBe(1);
  expect(populated.count("id:sidebar-workspaces >> text:Fix sidebar overlay")).toBe(1);
  expect(populated.count("text:No sessions here yet.")).toBe(0);

  // Case 2: Truly empty single-folder install still shows the watermark, centered below Super Agents.
  const empty = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.sessions": "[]",
      "harness.workspaceSessions": JSON.stringify({ [projectCwd]: [] }),
      "harness.daemonSessions": JSON.stringify([personaRecord(now), hermesPersona]),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: [projectCwd],
        activeWorkspace: projectCwd,
        collapsedWorkspaces: [],
        sidebarOpen: true,
      }),
    },
  });
  await empty.waitFor("text:What are we building?");
  await empty.waitFor("text:No sessions here yet.");
  expect(empty.count("text:No sessions here yet.")).toBe(1);

  const personasBounds = empty.layout("id:sidebar-personas")!;
  const emptyBounds = empty.layout("text:No sessions here yet.")!;
  expect(emptyBounds.y).toBeGreaterThanOrEqual(personasBounds.y + personasBounds.height);
});

test("coding session sidebar badges stay visible while viewing a document or Settings even when it was the last open chat", async () => {
  const now = Date.now();
  const projectCwd = "/Users/pip/code/pipi";
  const unreadFile = "/sessions/bg-unread.jsonl";
  const blockedFile = "/sessions/bg-blocked.jsonl";
  const failedFile = "/sessions/bg-failed.jsonl";
  const sessions = [
    { path: unreadFile, id: "bg-unread", name: "Unread coding task", firstMessage: "", messageCount: 4, created: now - 180_000, modified: now - 10_000 },
    { path: blockedFile, id: "bg-blocked", name: "Blocked coding task", firstMessage: "", messageCount: 4, created: now - 170_000, modified: now - 20_000 },
    { path: failedFile, id: "bg-failed", name: "Failed coding task", firstMessage: "", messageCount: 4, created: now - 160_000, modified: now - 30_000 },
  ];
  const daemonSessions = [
    {
      id: "d_bg_unread",
      title: "Unread coding task",
      file: unreadFile,
      cwd: projectCwd,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "full-access",
      status: "idle",
      unread: true,
      loaded: true,
      depth: 0,
      createdAt: now - 180_000,
      lastActive: now - 10_000,
    },
    {
      id: "d_bg_blocked",
      title: "Blocked coding task",
      file: blockedFile,
      cwd: projectCwd,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "full-access",
      status: "blocked",
      unread: false,
      loaded: true,
      depth: 0,
      createdAt: now - 170_000,
      lastActive: now - 20_000,
    },
    {
      id: "d_bg_failed",
      title: "Failed coding task",
      file: failedFile,
      cwd: projectCwd,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "full-access",
      status: "failed",
      unread: false,
      loaded: true,
      depth: 0,
      createdAt: now - 160_000,
      lastActive: now - 30_000,
    },
    {
      id: "d_bg_daemon_only",
      title: "Daemon-only blocked task",
      cwd: projectCwd,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "full-access",
      status: "blocked",
      unread: false,
      loaded: false,
      parentId: "s_pip",
      initiator: "s_pip",
      upstreamInitiator: "s_pip",
      depth: 1,
      createdAt: now - 150_000,
      lastActive: now - 5_000,
      pendingDialogs: [
        {
          type: "extension_ui_request",
          id: "dlg_bg_daemon_only",
          method: "form",
          agent: "Pi",
          title: "",
          message: "Pick an option.",
          fields: [{ id: "q1", label: "Choice", required: true, kind: "choice", options: [{ value: "1", label: "Yes" }, { value: "2", label: "No" }] }],
        },
      ],
    },
  ];
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.sessions": JSON.stringify(sessions),
      "harness.daemonSessions": JSON.stringify(daemonSessions),
      "harness.distinct": "1",
      "pipi.prefs.v1": JSON.stringify({
        workspaces: [projectCwd],
        activeWorkspace: projectCwd,
        collapsedWorkspaces: [],
        sidebarOpen: true,
      }),
    },
  });

  // Open the blocked coding session so it becomes the active openFile/openDaemonId.
  await app.waitFor("id:sidebar-recents >> text:Blocked coding task");
  await app.press("id:sidebar-recents >> text:Blocked coding task");
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-session-blocked") === 0);

  // Switch to a Markdown document: the previously active coding session is no longer on screen,
  // so its blocked indicator must light up in the sidebar alongside the unread and failed badges.
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("id:doc-editor");
  await app.waitFor("id:sidebar-recents >> id:sidebar-session-blocked");
  expect(app.count("id:sidebar-recents >> id:sidebar-session-unread")).toBeGreaterThanOrEqual(1);
  expect(app.count("id:sidebar-recents >> id:sidebar-session-failed")).toBeGreaterThanOrEqual(1);

  // Switch back to the blocked session (hides its own badge while on screen), then open Settings:
  // its badge must light up while Settings covers the chat, and hide again when returning to chat.
  await app.press("id:sidebar-recents >> text:Blocked coding task");
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-session-blocked") === 0);
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.waitFor("id:sidebar-recents >> id:sidebar-session-blocked");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0);
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-session-blocked") === 0);

  // DaemonSessionRow (file-less daemon task) also lights up its blocked indicator while viewing a document.
  expect(app.count("id:sidebar-recents >> id:sidebar-child-blocked")).toBe(1);
  await app.press("id:sidebar-recents >> text:Daemon-only blocked task");
  await app.waitFor("text:Pick an option.");
  await app.waitUntil(() => app.count("id:sidebar-recents >> id:sidebar-child-blocked") === 0);
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("id:doc-editor");
  await app.waitFor("id:sidebar-recents >> id:sidebar-child-blocked");
});
