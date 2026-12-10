import { signal } from "nsh";
import { tr } from "../lib/i18n";
import { undoableAction } from "../lib/undoable";
import type { MemoryChangedEvent, MemoryListResult, MemoryRecord, MemoryStats } from "../pi/daemon";
import { backend } from "./backend";

export type MemoryFilter = "all" | "global" | `persona:${string}`;

export interface MemorySummary {
  active: number;
  pinned: number;
  loadedAt: number;
}

export interface MemoryBrowserState {
  personaId: string;
  items: MemoryRecord[];
  ownerCounts: Record<string, number>;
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
const emptyBrowser = (filter: MemoryFilter = "all"): MemoryBrowserState => ({
  personaId: "*",
  items: [],
  ownerCounts: {},
  total: 0,
  stats: emptyStats(),
  query: "",
  filter,
  loading: false,
  loaded: false,
  stale: false,
  error: "",
});

/** Per-persona list facts for lightweight summary callers. */
export const memorySummaries = signal<Record<string, MemorySummary>>({});
/** The global memory settings browser state. */
export const memoryBrowser = signal<MemoryBrowserState>(emptyBrowser());

const memoryModalOpen = signal(false);
const summaryRequests = new Map<string, Promise<void>>();
let browserRequest = 0;
let browserInvalidation = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

export function setMemoryModalOpen(open: boolean): void {
  memoryModalOpen.set(open === true);
  if (!open) {
    clearTimeout(searchTimer);
    searchTimer = undefined;
  }
}

export const memoryIsPinned = (memory: MemoryRecord) => memory.pinned === true || Number(memory.pinned) === 1;
export const memoryIsGlobal = (memory: MemoryRecord) => memory.scope === "global" || memory.persona_id === "global";
export const memoryOwnerKey = (memory: MemoryRecord) => (memoryIsGlobal(memory) ? "global" : memory.persona_id || "default");
export const memoryTitle = (memory: MemoryRecord) => memory.title.trim() || memory.content.split("\n")[0].trim() || tr("Untitled memory", "未命名记忆");

/**
 * Strips raw Markdown syntax for clean plain-text collapsed previews without
 * altering the stored memory data.
 */
export function stripMarkdownPreview(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/\r\n?/g, "\n")
    // Drop fenced code delimiters while keeping their inner lines.
    .replace(/^[ \t]*```[^\n]*$/gm, "")
    .replace(/^[ \t]*~~~[^\n]*$/gm, "")
    // Drop horizontal rules.
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, "")
    // Strip ATX heading prefixes.
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    // Strip blockquote markers.
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
    // Strip unordered/ordered list bullets and task checkboxes.
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "")
    .replace(/^[ \t]*\[[ xX]\][ \t]+/gm, "")
    // Images and links -> readable label text.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Inline code backticks.
    .replace(/`+([^`]+)`+/g, "$1")
    // Bold, strikethrough, and emphasis (keeping snake_case identifiers intact).
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(^|[^\w])__([^_\n]+)__(?=[^\w]|$)/g, "$1$2")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/\*([^*\s][^*\n]*?)\*/g, "$1")
    .replace(/(^|[^\w])_([^_\s][^_\n]*?)_(?=[^\w]|$)/g, "$1$2")
    // Collapse whitespace/newlines into clean single-spaced prose.
    .replace(/\s+/g, " ")
    .trim();
}

function countOwners(items: readonly MemoryRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = memoryOwnerKey(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export function memoryMatchesFilter(memory: MemoryRecord, filter: MemoryFilter): boolean {
  if (filter === "all") return true;
  if (filter === "global") return memoryIsGlobal(memory);
  if (filter.startsWith("persona:")) {
    const target = filter.slice("persona:".length);
    return !memoryIsGlobal(memory) && (memory.persona_id || "default") === target;
  }
  return true;
}

const cloneStats = (stats: MemoryStats): MemoryStats => ({ ...stats });

function rememberSummary(personaId: string, result: MemoryListResult) {
  memorySummaries.update((all) => ({
    ...all,
    [personaId]: { active: result.stats.active, pinned: result.stats.pinned, loadedAt: Date.now() },
  }));
}

/** Lazily fills one persona's summary counts when needed. */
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
      // A daemon without memory support simply leaves the summary quiet.
    } finally {
      summaryRequests.delete(personaId);
    }
  })();
  summaryRequests.set(personaId, request);
  return request;
}

async function loadMemoryBrowser(): Promise<void> {
  const before = memoryBrowser();
  const request = ++browserRequest;
  const invalidationAtStart = browserInvalidation;
  memoryBrowser.set({ ...before, loading: true, error: "" });
  const list = backend().memoryList;
  if (!list) {
    memoryBrowser.set({ ...memoryBrowser(), loading: false, loaded: true, error: "memory unavailable" });
    return;
  }
  const query = before.query.trim();
  try {
    const result = await list({
      allPersonas: true,
      query: query || undefined,
      limit: 500,
    });
    if (request !== browserRequest) return;
    const current = memoryBrowser();
    memoryBrowser.set({
      ...current,
      items: result.memories,
      ownerCounts: query ? current.ownerCounts : countOwners(result.memories),
      total: result.total,
      stats: result.stats,
      loading: false,
      loaded: true,
      stale: browserInvalidation !== invalidationAtStart,
      error: "",
    });
  } catch (error) {
    if (request !== browserRequest) return;
    memoryBrowser.set({
      ...memoryBrowser(),
      loading: false,
      loaded: true,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Prepares the global cross-agent memory browser, defaulting to all memories. */
export function prepareMemoryBrowser(filter: MemoryFilter = "all"): void {
  clearTimeout(searchTimer);
  browserRequest += 1;
  memoryBrowser.set({ ...emptyBrowser(filter), loading: true });
  void loadMemoryBrowser();
}

/** The 150 ms search debounce lives here, outside the view component (INV-22). */
export function setMemoryQuery(query: string): void {
  memoryBrowser.set({ ...memoryBrowser(), query });
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void loadMemoryBrowser(), 150);
}

export function setMemoryFilter(filter: MemoryFilter): void {
  if (memoryBrowser().filter === filter) return;
  memoryBrowser.set({ ...memoryBrowser(), filter });
}

/** Re-reads the browser after the daemon's own write broadcast. */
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

function adjustOwnerCount(counts: Record<string, number>, key: string, delta: number): Record<string, number> {
  const next = { ...counts };
  const updated = Math.max(0, (next[key] ?? 0) + delta);
  if (updated === 0) delete next[key];
  else next[key] = updated;
  return next;
}

/** Zero-delay pin toggle: flip the visible row first, then let the daemon confirm or reload. */
export async function toggleMemoryPinned(memory: MemoryRecord): Promise<void> {
  const pinned = !memoryIsPinned(memory);
  const state = memoryBrowser();
  const optimistic: MemoryRecord = { ...memory, pinned: pinned ? 1 : 0, updated_at: Date.now() };
  const nextStats = cloneStats(state.stats);
  nextStats.pinned = Math.max(0, nextStats.pinned + (pinned ? 1 : -1));
  memoryBrowser.set({
    ...state,
    items: state.items.map((item) => (item.id === memory.id ? optimistic : item)),
    stats: nextStats,
  });
  const setPinned = backend().memorySetPinned;
  if (!setPinned) return;
  try {
    const result = await setPinned(memory.id, memory.persona_id || "default", pinned);
    if (result.memory) updateBrowserMemory(result.memory);
  } catch {
    refreshMemoryBrowser();
  }
}

function insertMemoryLocal(memory: MemoryRecord): void {
  const state = memoryBrowser();
  const exists = state.items.some((item) => item.id === memory.id);
  const pinned = memoryIsPinned(memory);
  const items = [memory, ...state.items.filter((item) => item.id !== memory.id)];
  memoryBrowser.set({
    ...state,
    items,
    ownerCounts: exists ? state.ownerCounts : adjustOwnerCount(state.ownerCounts, memoryOwnerKey(memory), 1),
    total: exists ? state.total : state.total + 1,
    stats: exists
      ? state.stats
      : {
          ...state.stats,
          active: state.stats.active + 1,
          pinned: state.stats.pinned + (pinned ? 1 : 0),
        },
  });
}

/**
 * Soft-archives at once, then uses the app's undoable toast as the restore
 * handle. The archive is real immediately (as the memory architecture means it
 * to be); Undo calls the id-only remember path that clears `archived_at`.
 */
export async function forgetMemory(memory: MemoryRecord): Promise<void> {
  const forget = backend().memoryForget;
  if (!forget) return;
  const ownerId = memory.persona_id || "default";
  try {
    await forget(memory.id, ownerId);
  } catch (error) {
    memoryBrowser.set({ ...memoryBrowser(), error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const pinned = memoryIsPinned(memory);
  const ownerKey = memoryOwnerKey(memory);
  undoableAction({
    label: tr("Forgotten", "已忘却"),
    applyOptimistic: () => {
      const now = memoryBrowser();
      memoryBrowser.set({
        ...now,
        items: now.items.filter((item) => item.id !== memory.id),
        ownerCounts: adjustOwnerCount(now.ownerCounts, ownerKey, -1),
        total: Math.max(0, now.total - 1),
        stats: {
          ...now.stats,
          active: Math.max(0, now.stats.active - 1),
          pinned: Math.max(0, now.stats.pinned - (pinned ? 1 : 0)),
        },
      });
    },
    undo: async () => {
      insertMemoryLocal(memory);
      const restore = backend().memoryRestore;
      if (restore) await restore(memory.id, ownerId);
    },
    commit: () => undefined,
  });
}

/** Adds one memory programmatically (used by tests/tools). */
export async function addMemory(content: string, pinned: boolean, personaId = "default"): Promise<MemoryRecord> {
  const remember = backend().memoryRemember;
  if (!remember) throw new Error("memory unavailable");
  const result = await remember({ personaId, content, pinned });
  if (result.memory) insertMemoryLocal(result.memory);
  return result.memory;
}

/** The daemon's lightweight write broadcast: an invalidation signal, not a per-persona sequence. */
export function receiveMemoryChanged(event: MemoryChangedEvent): void {
  const personaId = event.personaId || "default";
  browserInvalidation += 1;
  void ensureMemorySummary(personaId, { force: true });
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
  memoryBrowser.set(emptyBrowser());
}
