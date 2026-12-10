// The Super Agent memory surface: the (i) drawer's one quiet Memory row, its
// lazily loaded count, and the floating memory layer — progressive filters,
// pinned budget, pin toggles, inline adding, and undoable forgetting.
//
//   nsh test PersonaMemoryModal.test.tsx
import { readFile } from "fs/promises";
import { expect, open, test } from "nsh/test";
import type { MemoryListInput, MemoryRecord } from "./pi/daemon";
import { backend, useBackend, type Backend } from "./store/backend";
import {
  memoryBrowser,
  memorySummaries,
  prepareMemoryBrowser,
  receiveMemoryChanged,
  resetMemoryStoreForTest,
  setMemoryModalOpen,
} from "./store/memory";

type Launched = Awaited<ReturnType<typeof open>>;

const persona = (personaId: string, title: string, createdAt: number) => ({
  id: personaId === "default" ? "s_pip" : `s_${personaId}`,
  title,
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
  createdAt,
  lastActive: createdAt,
});

const memory = (id: string, title: string, content: string, at: number, over: Record<string, unknown> = {}) => ({
  id,
  persona_id: "default",
  scope: "persona",
  kind: "fact",
  title,
  content,
  tags: "",
  pinned: 0,
  created_at: at,
  updated_at: at,
  archived_at: null,
  ...over,
});

const launch = (memories: Array<Record<string, unknown>>, extra: Record<string, string> = {}) => {
  const now = Date.now();
  return open("./Harness.tsx", {
    width: 1180,
    height: 860,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip", now - 90_000)]),
      "harness.memories": JSON.stringify(memories),
      ...extra,
    },
  });
};

/** Pip's conversation with a message in it, so the floating identity is up. */
async function openPip(app: Launched) {
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  if (app.count("id:persona-welcome-engine")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });
}

async function openMemoryLayer(app: Launched) {
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-info-drawer");
  await app.press("id:persona-drawer-memory");
  await app.waitFor("id:persona-memory-modal", { timeout: 10_000 });
}

async function waitForMemoryStore(predicate: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the memory store");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("the drawer's Memory row lazily loads its count and opens the responsive 560×520 memory layer", async () => {
  const now = Date.now();
  const app = await launch([
    memory("m_pin", "Core preference", "Pip should prefer concise answers.", now - 20_000, { kind: "preference", pinned: 1 }),
    memory("m_plain", "Project fact", "The desktop shell uses Native Shell.", now - 10_000),
  ]);
  await app.waitFor("text:What are we building?");
  await openPip(app);

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-info-drawer");
  await app.waitFor("id:persona-drawer-memory");
  await app.waitUntil(() => app.count("id:persona-drawer-memory >> text:2 · 1 pinned") === 1, { timeout: 10_000 });

  await app.press("id:persona-drawer-memory");
  await app.waitFor("id:persona-memory-modal", { timeout: 10_000 });
  const panel = app.layout("id:persona-memory-modal")!;
  expect(panel.width).toBe(560);
  expect(panel.height).toBe(520);
  expect(app.count("text:2 items")).toBe(1);

  // Progressive disclosure: two memories are too few for the search/filter row.
  expect(app.count("id:persona-memory-filters")).toBe(0);
  expect(app.count("id:persona-memory-budget")).toBe(1);
  expect(app.count("id:persona-memory-item-m_pin")).toBe(1);
  expect(app.count("id:persona-memory-item-m_plain")).toBe(1);
  expect(app.layout("id:persona-memory-item-m_pin")!.y).toBeLessThan(app.layout("id:persona-memory-item-m_plain")!.y);

  await app.setViewport(500, 500);
  await app.waitUntil(() => {
    const box = app.layout("id:persona-memory-modal");
    return box?.width === 452 && box?.height === 452;
  }, { timeout: 10_000 });
  await app.setViewport(1180, 860);
  await app.waitUntil(() => app.layout("id:persona-memory-modal")?.width === 560, { timeout: 10_000 });

  await app.press("id:persona-memory-close");
  await app.waitUntil(() => app.count("id:persona-memory-modal") === 0);
  await app.press("id:persona-drawer-memory");
  await app.waitFor("id:persona-memory-modal", { timeout: 10_000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-memory-modal") === 0);
  await app.press("id:persona-drawer-memory");
  await app.waitFor("id:persona-memory-modal", { timeout: 10_000 });
  await app.press("id:persona-memory-modal-layer-scrim", { position: { x: 8, y: 8 } });
  await app.waitUntil(() => app.count("id:persona-memory-modal") === 0);
});

test("an empty memory layer stays quiet, and the inline add card saves a pinned note", async () => {
  const app = await launch([]);
  await app.waitFor("text:What are we building?");
  await openPip(app);

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-info-drawer");
  await app.waitUntil(() => app.count("id:persona-drawer-memory >> text:Empty") === 1, { timeout: 10_000 });
  await app.press("id:persona-drawer-memory");
  await app.waitFor("id:persona-memory-modal", { timeout: 10_000 });
  await app.waitFor("id:persona-memory-empty", { timeout: 10_000 });
  expect(app.count("text:Nothing remembered yet")).toBe(1);
  expect(app.count("text:No matching memories")).toBe(0);

  await app.press("id:persona-memory-add");
  await app.waitFor("id:persona-memory-add-card");
  await app.type("label:Memory content", "Remember that Ada prefers concise answers.");
  await app.press("id:persona-memory-add-pinned");
  await app.press("id:persona-memory-save");

  await app.waitUntil(() => app.count("id:persona-memory-add-card") === 0, { timeout: 10_000 });
  await app.waitFor("text:Remember that Ada prefers concise answers.", { timeout: 10_000 });
  expect(app.count("text:Remember that Ada prefers concise answers.")).toBe(1);
  expect(app.count("id:persona-memory-empty")).toBe(0);
  expect(app.count("text:1 item")).toBe(1);
  expect(app.count("id:persona-memory-budget")).toBe(1);
});

test("a stored one-line memory renders its sentence only once", async () => {
  const now = Date.now();
  const repeated = "Ada prefers concise answers.";
  const app = await launch([
    memory("m_single", repeated, repeated, now - 10_000),
    memory("m_split", "Tea preference", "Ada likes jasmine tea.", now - 20_000),
  ]);
  await app.waitFor("text:What are we building?");
  await openPip(app);
  await openMemoryLayer(app);

  await app.waitFor("id:persona-memory-item-m_single", { timeout: 10_000 });
  expect(app.count(`text:${repeated}`)).toBe(1);
  expect(app.count("text:Tea preference")).toBe(1);
  expect(app.count("text:Ada likes jasmine tea.")).toBe(1);
  expect(app.layout("id:persona-memory-item-m_single")!.height).toBeLessThan(app.layout("id:persona-memory-item-m_split")!.height);
});

test("a closed memory layer defers the full browser refresh until reopening", async () => {
  resetMemoryStoreForTest();
  const now = Date.now();
  const rows = [memory("m_before", "Before close", "A fact already shown.", now - 10_000) as unknown as MemoryRecord];
  const listInputs: MemoryListInput[] = [];
  const previousBackend = backend();
  useBackend({
    memoryList: async (input: MemoryListInput) => {
      listInputs.push({ ...input });
      const active = rows.filter((row) => !row.archived_at && (row.persona_id === "global" || row.scope === "global" || row.persona_id === (input.personaId || "default")));
      const limit = Math.max(1, input.limit ?? 100);
      return {
        memories: active.slice(0, limit).map((row) => ({ ...row })),
        total: active.length,
        stats: { active: active.length, pinned: 0, archived: 0, pinnedBytes: 0, pinnedBudgetBytes: 4096 },
        personaId: input.personaId || "default",
      };
    },
  } as unknown as Backend);

  try {
    setMemoryModalOpen(true);
    prepareMemoryBrowser("default");
    await waitForMemoryStore(() => memoryBrowser().loaded);
    expect(listInputs.filter((input) => input.limit === 200).length).toBe(1);
    await waitForMemoryStore(() => memorySummaries().default?.active === 1);

    rows.push(memory("m_after", "After close", "A fact written while closed.", now) as unknown as MemoryRecord);
    setMemoryModalOpen(false);
    receiveMemoryChanged({ personaId: "default", revision: 2, reason: "remember" });
    await waitForMemoryStore(() => memorySummaries().default?.active === 2);

    expect(listInputs.filter((input) => input.limit === 200).length).toBe(1);
    expect(memoryBrowser().stale).toBe(true);
    expect(memoryBrowser().items.some((row) => row.id === "m_after")).toBe(false);

    setMemoryModalOpen(true);
    prepareMemoryBrowser("default");
    await waitForMemoryStore(() => memoryBrowser().items.some((row) => row.id === "m_after"));
    expect(listInputs.filter((input) => input.limit === 200).length).toBe(2);
    expect(memoryBrowser().stale).toBe(false);
  } finally {
    resetMemoryStoreForTest();
    useBackend(previousBackend);
  }
});

test("four memories reveal search plus the three quiet scope segments", async () => {
  const now = Date.now();
  const app = await launch([
    memory("m_tea", "Tea preference", "Ada likes jasmine tea.", now - 10_000, { kind: "preference" }),
    memory("m_decision", "Release decision", "Ship the memory surface quietly.", now - 20_000, { kind: "decision" }),
    memory("m_global", "Shared machine fact", "All projects use the same machine.", now - 30_000, { scope: "global", persona_id: "global" }),
    memory("m_project", "Project fact", "This repository uses nsh.", now - 40_000, { scope: "project", project: "/Users/pip/code/pipi" }),
  ]);
  await app.waitFor("text:What are we building?");
  await openPip(app);
  await openMemoryLayer(app);

  await app.waitFor("id:persona-memory-filters", { timeout: 10_000 });
  expect(app.count("label:Search memories")).toBe(1);
  expect(app.count("id:persona-memory-item-m_tea")).toBe(1);
  expect(app.count("id:persona-memory-item-m_project")).toBe(1);

  await app.press("id:persona-memory-filters >> text:Global");
  await app.waitUntil(() => app.count("id:persona-memory-item-m_global") === 1 && app.count("id:persona-memory-item-m_tea") === 0, { timeout: 10_000 });
  await app.press("id:persona-memory-filters >> text:Pinned");
  await app.waitFor("text:No matching memories", { timeout: 10_000 });
  expect(app.count("id:persona-memory-item-m_global")).toBe(0);
  await app.press("id:persona-memory-filters >> text:All");
  await app.waitUntil(() => app.count("id:persona-memory-item-m_tea") === 1, { timeout: 10_000 });

  expect(app.count("text:· pipi")).toBe(1);
  await app.type("label:Search memories", "tea");
  await app.waitUntil(() => app.count("id:persona-memory-item-m_tea") === 1 && app.count("id:persona-memory-item-m_decision") === 0, { timeout: 10_000 });
  expect(app.count("id:persona-memory-item-m_project")).toBe(0);
});

test("the pinned budget, zero-delay pin toggles, and undoable forgetting all stay consistent", async () => {
  const now = Date.now();
  const app = await launch([
    memory("m_core", "Core preference", "P".repeat(3500), now - 90_000, { kind: "preference", pinned: 1 }),
    memory("m_early", "Early fact", "A fact updated recently.", now - 10_000),
    memory("m_fact", "Tea fact", "Ada likes jasmine tea.", now - 20_000),
    memory("m_other", "Open thread", "Keep the layer quiet.", now - 30_000, { kind: "thread" }),
    memory("m_late", "Old fact", "An older fact that can be pinned.\nSecond line.\nThird line.\nFourth line.", now - 120_000),
  ]);
  await app.waitFor("text:What are we building?");
  await openPip(app);
  await openMemoryLayer(app);

  await app.waitFor("id:persona-memory-budget", { timeout: 10_000 });
  expect(app.count("text:3.4 / 4 KB")).toBe(1);

  expect(app.count("id:persona-memory-item-m_other >> text:Thread")).toBe(1);
  const foldedHeight = app.layout("id:persona-memory-item-m_late")!.height;
  await app.press("id:persona-memory-item-m_late");
  await app.waitUntil(() => (app.layout("id:persona-memory-item-m_late")?.height ?? 0) > foldedHeight, { timeout: 10_000 });
  await app.press("id:persona-memory-item-m_late");
  await app.waitUntil(() => app.layout("id:persona-memory-item-m_late")?.height === foldedHeight, { timeout: 10_000 });

  // Pinning the oldest note makes it leap into the pinned group at once.
  const coreY = () => app.layout("id:persona-memory-item-m_core")?.y ?? 0;
  const lateY = () => app.layout("id:persona-memory-item-m_late")?.y ?? 9999;
  expect(lateY()).toBeGreaterThan(coreY());
  await app.press("id:persona-memory-pin-m_late");
  await app.waitUntil(() => lateY() < coreY(), { timeout: 10_000 });
  await app.press("id:persona-memory-pin-m_late");
  await app.waitUntil(() => lateY() > coreY(), { timeout: 10_000 });

  await app.press("id:persona-memory-forget-m_fact");
  await app.waitUntil(() => app.count("id:persona-memory-item-m_fact") === 0, { timeout: 10_000 });
  await app.waitFor("text:Forgotten", { timeout: 10_000 });
  await app.press("text:Undo");
  await app.waitUntil(() => app.count("id:persona-memory-item-m_fact") === 1, { timeout: 10_000 });
  expect(app.count("text:5 items")).toBe(1);
});

test("the WeChat scan icon uses the background tone and the drawer uses quiet rule copy", async () => {
  const root = decodeURIComponent(import.meta.url.replace(/^asset:/, "").replace(/\/[^/]+$/, ""));
  const source = await readFile(`${root}/views/PersonaInfoDrawer.tsx`, "utf8");
  expect(source).toContain('tone="background"');
  expect(source).toContain('tr("Persona & rules", "人设与规则")');
  expect(source).not.toContain('detail="PERSONA.md"');
});
