import { expect, test } from "nsh/test";
import { fakeBackend } from "../dev/fake-pi";
import type { Row } from "../pi/transcript";
import { boot, conversationKey, openSession, sidecarPhase, transcriptRows, visitedTranscriptCacheStats } from "./app";
import { useBackend } from "./backend";
import { estimateRowsFootprint, selectVisitedEvictions, VISITED_TRANSCRIPT_BYTES_BUDGET, VISITED_TRANSCRIPT_LIMIT } from "./visited-cache";

//   nsh test store/visited-cache.test.ts

const until = async (condition: () => boolean, what: string) => {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > 5000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("visited eviction enforces count and byte budgets, with pinned entries last but never immune", () => {
  const entry = (key: string, bytes: number, ordinal: number, retain = 0) => ({ key, value: key, bytes, ordinal, retain });
  const entries = [
    entry("old-plain", 7_000_000, 1),
    entry("mid-pinned", 7_000_000, 2, 1),
    entry("new-plain", 7_000_000, 3),
    entry("older-pinned", 7_000_000, 4, 1),
  ];

  const byteEvictions = selectVisitedEvictions(entries, 12, 10_000_000);
  expect(byteEvictions.map((item) => item.key)).toEqual(["old-plain", "new-plain", "mid-pinned"]);

  expect(VISITED_TRANSCRIPT_LIMIT).toBe(10);
  expect(VISITED_TRANSCRIPT_BYTES_BUDGET).toBe(8 * 1024 * 1024);

  const countEvictions = selectVisitedEvictions(
    Array.from({ length: VISITED_TRANSCRIPT_LIMIT + 2 }, (_, index) => entry(`s${index}`, 100, index + 1, index === 0 ? 1 : 0)),
    VISITED_TRANSCRIPT_LIMIT,
    VISITED_TRANSCRIPT_BYTES_BUDGET,
  );
  expect(countEvictions.map((item) => item.key)).toEqual(["s1", "s2"]);
});

test("row footprint estimation counts nested text and shared objects once", () => {
  const shared = { output: "abcdef" };
  const rows = [
    { kind: "text", id: "t", text: "x".repeat(1000), streaming: false },
    { kind: "tool", id: "a", name: "read", status: "done", args: { path: "/tmp/a" }, result: shared },
    { kind: "tool", id: "b", name: "read", status: "done", args: { path: "/tmp/b" }, result: shared },
  ] as unknown as Row[];
  const small = estimateRowsFootprint([{ kind: "text", id: "t", text: "x", streaming: false } as Row]);
  const large = estimateRowsFootprint(rows);
  expect(large).toBeGreaterThan(small + 1900);
  const withoutSharing = estimateRowsFootprint([
    rows[0],
    { ...rows[1], result: { output: "abcdef" } },
    { ...rows[2], result: { output: "abcdef" } },
  ] as unknown as Row[]);
  expect(withoutSharing).toBeGreaterThan(large);
});

test("the live visited cache evicts at the configured limit and reloads an evicted session on its conversation key", async () => {
  const now = Date.now();
  const sessions = Array.from({ length: VISITED_TRANSCRIPT_LIMIT + 2 }, (_, index) => ({
    path: `/sessions/budget-${index}.jsonl`,
    id: `budget-${index}`,
    name: `Budget session ${index}`,
    firstMessage: "",
    messageCount: 5,
    created: now - (index + 1) * 60_000,
    modified: now - (index + 1) * 55_000,
  }));
  useBackend(fakeBackend({ sessions, distinctHistories: true }));
  await boot();
  await until(() => sidecarPhase().name === "ready", "Pi");

  await openSession(sessions[0].path);
  await until(() => transcriptRows().length > 0, "the first session");
  const firstKey = conversationKey();

  for (const session of sessions.slice(1)) {
    await openSession(session.path);
    await until(() => transcriptRows().length > 0, session.name);
  }

  const stats = visitedTranscriptCacheStats();
  expect(stats.count).toBe(VISITED_TRANSCRIPT_LIMIT);
  expect(stats.count).toBeLessThanOrEqual(stats.limit);
  expect(stats.bytes).toBeGreaterThan(0);
  expect(stats.bytes).toBeLessThanOrEqual(stats.byteBudget);

  await openSession(sessions[0].path);
  await until(() => transcriptRows().length > 0, "the evicted first session");
  expect(conversationKey()).toBe(firstKey);
  console.log(`VISITED_BUDGET ${JSON.stringify(stats)}`);
}, 120000);
