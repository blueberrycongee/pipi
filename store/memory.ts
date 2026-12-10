import { signal } from "nsh";
import { tr } from "../lib/i18n";
import { undoableAction } from "../lib/undoable";
import type { MemoryChangedEvent, MemoryListResult, MemoryRecord, MemoryStats } from "../pi/daemon";
import { backend } from "./backend";

export type MemoryFilter = "all" | "pinned" | "global";

export interface MemorySummary {
  active: number;
  pinned: number;
  loadedAt: number;
}

export interface MemoryBrowserState {
  personaId: string;
  items: MemoryRecord[];
  total: number;
  stats: MemoryStats;
  query: string;
  filter: MemoryFilter;
  loading: boolean;
  loaded: boolean;
  stale: boolean;
  error: string;
}

const emptyStats = (): MemoryStats => ({ active: 0, pinned: 0, archived: 0, pinnedBytes: 0, pinnedBudgetBytes: 4096 });
const emptyBrowser = (personaId: string): MemoryBrowserState => ({
  personaId,
  items: [],
  total: 0,
  stats: emptyStats(),
  query: "",
  filter: "all",
  loading: false,
  loaded: false,
  stale: false,
  error: "",
});

/** Per-persona list facts for the drawer's one quiet summary row. */
export const memorySummaries = signal<Record<string, MemorySummary>>({});
/** The memory layer's one browser state; opening it for another Super Agent resets it. */
export const memoryBrowser = signal<MemoryBrowserState>(emptyBrowser("default"));

const memoryModalOpen = signal(false);
const summaryRequests = new Map<string, Promise<void>>();
let browserRequest = 0;
let browserInvalidation = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

export function setMemoryModalOpen(open: boolean): void {
  memoryModalOpen.set(open === true);
}

export const memoryIsPinned = (memory: MemoryRecord) => memory.pinned === true || Number(memory.pinned) === 1;
export const memoryTitle = (memory: MemoryRecord) => memory.title.trim() || memory.content.split("\n")[0].trim() || tr("Untitled memory", "未命名记忆");

const memoryByteLength = (text: string) => {
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length;
  }
};
const memoryPinnedLineBytes = (memory: MemoryRecord) => {
  const title = memory.title.replace(/\s+/g, " ").trim();
  const content = memory.content.replace(/\s+/g, " ").trim();
  const place = memory.scope === "project" && memory.project ? ` (${memory.project})` : "";
  return memoryByteLength(`- [${memory.kind}] ${title}${title && content ? ": " : ""}${content}${place}`);
};

const cloneStats = (stats: MemoryStats): MemoryStats => ({ ...stats });

function rememberSummary(personaId: string, result: MemoryListResult) {
  memorySummaries.update((all) => ({
    ...all,
    [personaId]: { active: result.stats.active, pinned: result.stats.pinned, loadedAt: Date.now() },
  }));
}

/** Lazily fills the drawer's count once per persona; `force` is the daemon's change push. */
export async function ensureMemorySummary(personaIdInput: string | undefined, options: { force?: boolean } = {}): Promise<void> {
  const personaId = personaIdInput || "default";
  if (!options.force && memorySummaries()[personaId]) return;
  const existing = summaryRequests.get(personaId);
  if (existing) return existing;
  const request = (async () => {
    const list = backend().memoryList;
    if (!list) return;
    try {
      rememberSummary(personaId, await list({ personaId, limit: 1 }));
    } catch {
      // A daemon without memory support simply leaves the row quiet.
    } finally {
      summaryRequests.delete(personaId);
    }
  })();
  summaryRequests.set(personaId, request);
  return request;
}

async function loadMemoryBrowser(): Promise<void> {
  const before = memoryBrowser();
  const personaId = before.personaId;
  const request = ++browserRequest;
  const invalidationAtStart = browserInvalidation;
  memoryBrowser.set({ ...before, loading: true, error: "" });
  const list = backend().memoryList;
  if (!list) {
    memoryBrowser.set({ ...memoryBrowser(), loading: false, loaded: true, error: "memory unavailable" });
    return;
  }
  try {
    const result = await list({
      personaId,
      query: before.query.trim() || undefined,
      pinnedOnly: before.filter === "pinned" ? true : undefined,
      scope: before.filter === "global" ? "global" : undefined,
      limit: 200,
    });
    if (request !== browserRequest || memoryBrowser().personaId !== personaId) return;
    memoryBrowser.set({
      ...memoryBrowser(),
      items: result.memories,
      total: result.total,
      stats: result.stats,
      loading: false,
      loaded: true,
      stale: browserInvalidation !== invalidationAtStart,
      error: "",
    });
    rememberSummary(personaId, result);
  } catch (error) {
    if (request !== browserRequest || memoryBrowser().personaId !== personaId) return;
    memoryBrowser.set({
      ...memoryBrowser(),
      loading: false,
      loaded: true,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** A fresh layer starts unfiltered, then asks the daemon for its first page. */
export function prepareMemoryBrowser(personaIdInput: string | undefined): void {
  const personaId = personaIdInput || "default";
  clearTimeout(searchTimer);
  browserRequest += 1;
  memoryBrowser.set({ ...emptyBrowser(personaId), loading: true });
  void ensureMemorySummary(personaId, { force: true });
  void loadMemoryBrowser();
}

/** The 150 ms search debounce lives here, outside the FloatingLayer component (INV-22). */
export function setMemoryQuery(query: string): void {
  memoryBrowser.set({ ...memoryBrowser(), query });
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void loadMemoryBrowser(), 150);
}

export function setMemoryFilter(filter: MemoryFilter): void {
  if (memoryBrowser().filter === filter) return;
  clearTimeout(searchTimer);
  memoryBrowser.set({ ...memoryBrowser(), filter });
  void loadMemoryBrowser();
}

/** Re-reads the layer after the daemon's own write broadcast. */
export function refreshMemoryBrowser(): void {
  clearTimeout(searchTimer);
  void loadMemoryBrowser();
}

function updateBrowserMemory(memory: MemoryRecord): void {
  const state = memoryBrowser();
  memoryBrowser.set({
    ...state,
    items: state.items.map((item) => (item.id === memory.id ? memory : item)),
  });
}

function adjustStatsForPin(stats: MemoryStats, pinned: boolean, rowBytes: number): MemoryStats {
  const next = cloneStats(stats);
  next.pinned = Math.max(0, next.pinned + (pinned ? 1 : -1));
  next.pinnedBytes = Math.max(0, next.pinnedBytes + (pinned ? rowBytes : -rowBytes));
  return next;
}

/** Zero-delay pin toggle: flip the visible row first, then let the daemon confirm or reload. */
export async function toggleMemoryPinned(memory: MemoryRecord): Promise<void> {
  const pinned = !memoryIsPinned(memory);
  const state = memoryBrowser();
  const optimistic: MemoryRecord = { ...memory, pinned: pinned ? 1 : 0, updated_at: Date.now() };
  const rowBytes = memoryPinnedLineBytes(memory);
  memoryBrowser.set({
    ...state,
    items: state.items.map((item) => (item.id === memory.id ? optimistic : item)),
    stats: adjustStatsForPin(state.stats, pinned, rowBytes),
  });
  const setPinned = backend().memorySetPinned;
  if (!setPinned) return;
  try {
    const result = await setPinned(memory.id, state.personaId, pinned);
    if (result.memory) updateBrowserMemory(result.memory);
  } catch {
    refreshMemoryBrowser();
  }
}

function insertMemoryLocal(memory: MemoryRecord): void {
  const state = memoryBrowser();
  const exists = state.items.some((item) => item.id === memory.id);
  const pinned = memoryIsPinned(memory);
  const rowBytes = memoryPinnedLineBytes(memory);
  memoryBrowser.set({
    ...state,
    items: [memory, ...state.items.filter((item) => item.id !== memory.id)],
    total: exists ? state.total : state.total + 1,
    stats: exists
      ? state.stats
      : {
          ...state.stats,
          active: state.stats.active + 1,
          pinned: state.stats.pinned + (pinned ? 1 : 0),
          pinnedBytes: state.stats.pinnedBytes + (pinned ? rowBytes : 0),
        },
  });
}

/**
 * Soft-archives at once, then uses the app's undoable toast as the restore
 * handle. The archive is real immediately (as the memory architecture means it
 * to be); Undo calls the id-only remember path that clears `archived_at`.
 */
export async function forgetMemory(memory: MemoryRecord): Promise<void> {
  const state = memoryBrowser();
  const forget = backend().memoryForget;
  if (!forget) return;
  try {
    await forget(memory.id, state.personaId);
  } catch (error) {
    memoryBrowser.set({ ...memoryBrowser(), error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const pinned = memoryIsPinned(memory);
  const rowBytes = memoryPinnedLineBytes(memory);
  undoableAction({
    label: tr("Forgotten", "已忘却"),
    applyOptimistic: () => {
      const now = memoryBrowser();
      memoryBrowser.set({
        ...now,
        items: now.items.filter((item) => item.id !== memory.id),
        total: Math.max(0, now.total - 1),
        stats: {
          ...now.stats,
          active: Math.max(0, now.stats.active - 1),
          pinned: Math.max(0, now.stats.pinned - (pinned ? 1 : 0)),
          pinnedBytes: Math.max(0, now.stats.pinnedBytes - (pinned ? rowBytes : 0)),
        },
      });
    },
    undo: async () => {
      insertMemoryLocal(memory);
      const restore = backend().memoryRestore;
      if (restore) await restore(memory.id, memoryBrowser().personaId);
    },
    commit: () => undefined,
  });
}

/** Adds one manual note and puts it at the top before the daemon's change frame lands. */
export async function addMemory(content: string, pinned: boolean): Promise<MemoryRecord> {
  const remember = backend().memoryRemember;
  if (!remember) throw new Error("memory unavailable");
  const state = memoryBrowser();
  const result = await remember({ personaId: state.personaId, content, pinned });
  if (result.memory) insertMemoryLocal(result.memory);
  return result.memory;
}

/** The daemon's lightweight write broadcast: an invalidation signal, not a per-persona sequence. */
export function receiveMemoryChanged(event: MemoryChangedEvent): void {
  const personaId = event.personaId || "default";
  browserInvalidation += 1;
  void ensureMemorySummary(personaId, { force: true });
  // A global row is visible in every persona, so already-loaded summaries invalidate together.
  for (const cached of Object.keys(memorySummaries())) {
    if (cached !== personaId) void ensureMemorySummary(cached, { force: true });
  }
  if (!memoryModalOpen()) {
    memoryBrowser.set({ ...memoryBrowser(), stale: true });
    return;
  }
  if (memoryBrowser().loaded) refreshMemoryBrowser();
}

/** Test hook: clears cached summaries and the browser between independent harness launches. */
export function resetMemoryStoreForTest(): void {
  clearTimeout(searchTimer);
  browserRequest += 1;
  browserInvalidation = 0;
  memoryModalOpen.set(false);
  memorySummaries.set({});
  memoryBrowser.set(emptyBrowser("default"));
}
