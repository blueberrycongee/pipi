import type { Row } from "../pi/transcript";

/** At most this many parked transcripts stay resident for instantaneous session switches (matches 6 personas + 4 coding hot surfaces). */
export const VISITED_TRANSCRIPT_LIMIT = 10;
/** Approximate row/text bytes all parked transcripts may hold together. */
export const VISITED_TRANSCRIPT_BYTES_BUDGET = 8 * 1024 * 1024;
/** Fixed overhead carried for each parked transcript object and its indexes. */
export const VISITED_TRANSCRIPT_OVERHEAD_BYTES = 1024;

export interface VisitedCacheEntry<T> {
  key: string;
  value: T;
  bytes: number;
  /** Monotonic insertion/recency stamp; lower is older. */
  ordinal: number;
  /** Higher priority entries are evicted later, but never exempted from the budget. */
  retain?: number;
}

/**
 * Chooses LRU evictions under both a count limit and a byte budget. Retention
 * priority only orders candidates (unpinned work first, active/pinned personas
 * last); once those are the only entries left they age out too.
 */
export function selectVisitedEvictions<T>(
  entries: readonly VisitedCacheEntry<T>[],
  limit = VISITED_TRANSCRIPT_LIMIT,
  byteBudget = VISITED_TRANSCRIPT_BYTES_BUDGET,
): VisitedCacheEntry<T>[] {
  let totalBytes = 0;
  for (const entry of entries) totalBytes += Math.max(0, entry.bytes);
  if (entries.length <= limit && totalBytes <= byteBudget) return [];

  const ordered = [...entries].sort((a, b) => (a.retain ?? 0) - (b.retain ?? 0) || a.ordinal - b.ordinal);
  const evictions: VisitedCacheEntry<T>[] = [];
  for (const candidate of ordered) {
    if (entries.length - evictions.length <= limit && totalBytes <= byteBudget) break;
    evictions.push(candidate);
    totalBytes -= Math.max(0, candidate.bytes);
  }
  return evictions;
}

/**
 * A deliberately conservative JavaScript heap footprint estimate for immutable
 * transcript rows: strings count as UTF-16 payloads, objects/arrays carry a
 * small header plus reference slots, and shared object graphs are counted once.
 * This is a budget signal, not a profiler number — it never walks prototypes or
 * closures, and deeply nested payloads degrade to a bounded object estimate.
 */
export function estimateRowsFootprint(rows: readonly Row[]): number {
  let bytes = 64 + rows.length * 8;
  const seen = new Set<object>();

  const walk = (value: unknown, depth: number): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
      bytes += 24 + value.length * 2;
      return;
    }
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      bytes += 8;
      return;
    }
    if (typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (depth > 16) {
      bytes += 256;
      return;
    }
    if (Array.isArray(value)) {
      bytes += 48 + value.length * 8;
      for (const item of value) walk(item, depth + 1);
      return;
    }
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object);
    bytes += 64 + keys.length * 8;
    for (const key of keys) {
      bytes += 16 + key.length * 2;
      walk(object[key], depth + 1);
    }
  };

  for (const row of rows) walk(row, 0);
  return bytes;
}
