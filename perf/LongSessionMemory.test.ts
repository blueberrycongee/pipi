import { expect, test } from "nsh/test";
import { Transcript, TOOL_OUTPUT_MEMORY_CHARS, TOOL_OUTPUT_MEMORY_LINES } from "../pi/transcript";
import { estimateRowsFootprint } from "../store/visited-cache";
import { _rememberBurstMemoryForTest, burstMemoryStats } from "../store/app";
import { clearProseState, allocateProseConversation, evictProseConversation, pipBubbleRows, proseCacheStats, proseRows, switchProseConversation } from "../views/Prose";
import { releaseSplitThrowSurface, splitThrowSurfaceCount, splitThrowSurfaceFor } from "../views/SplitPane";
import { markRowsSeen, seenRowCount } from "../ui/motion";
import { markPacersSeeded, seededPacerCount } from "../lib/stream-pacer";
import { markVeilsSeeded, peekRowVeil, rowVeilCount, seededVeilIdCount } from "../lib/veil";
import type { ImageContent } from "../pi/protocol";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function bigOutput(index: number): string {
  const line = `${index}: tool output line with enough deterministic text to make the result large. `;
  return Array.from({ length: 2400 }, (_, lineIndex) => `${line}${lineIndex}`).join("\n");
}

test("settled streaming replies release every RowVeil and settled history allocates none", async () => {
  clearProseState();
  switchProseConversation(9101);
  for (let i = 0; i < 300; i++) {
    const id = `memory-stream-${i}`;
    const text = `Streaming reply ${i}: the final words of this answer are visible without retaining its veil.`;
    proseRows({ id, text, streaming: true });
    proseRows({ id, text, streaming: false });
  }

  await wait(420);
  expect(rowVeilCount()).toBe(0);

  proseRows({ id: "memory-history", text: "A settled history row allocates no streaming veil.", streaming: false });
  expect(peekRowVeil("memory-history")).toBeUndefined();
  expect(rowVeilCount()).toBe(0);
  clearProseState();
  switchProseConversation(0);
}, 20000);

test("auxiliary prose buckets and split throw surfaces are evicted on close", () => {
  clearProseState();
  const before = proseCacheStats();
  const throwBefore = splitThrowSurfaceCount();
  for (let i = 0; i < 20; i++) {
    const bucket = allocateProseConversation();
    const id = `memory-split-row-${i}`;
    proseRows({ id, text: `Split reply ${i}`, streaming: false }, bucket);
    pipBubbleRows({ id: `memory-split-pip-${i}`, text: `Pip split reply ${i}` }, bucket);
    splitThrowSurfaceFor(`memory-split-${i}`);
    evictProseConversation(bucket);
    releaseSplitThrowSurface(`memory-split-${i}`);
  }
  const after = proseCacheStats();
  expect(after.conversations).toBe(before.conversations);
  expect(after.proseEntries).toBe(before.proseEntries);
  expect(after.pipBubbleEntries).toBe(before.pipBubbleEntries);
  expect(splitThrowSurfaceCount()).toBe(throwBefore);
  clearProseState();
});

test("300 finished 200KB tool outputs stay within the rows memory budget; args and path-backed images are slimmed", () => {
  const t = new Transcript();
  const halfwayAt = 150;
  let halfwayFootprint = 0;
  for (let i = 0; i < 300; i++) {
    const id = `memory-tool-${i}`;
    t.apply({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "cat large.log" } });
    t.apply({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "bash",
      result: { content: [{ type: "text", text: bigOutput(i) }] },
      isError: false,
    });
    if (i + 1 === halfwayAt) halfwayFootprint = estimateRowsFootprint(t.rows());
  }

  const rows = t.rows().filter((row) => row.kind === "tool");
  expect(rows).toHaveLength(300);
  for (const row of rows) {
    if (row.kind !== "tool") continue;
    expect(row.output.length).toBeLessThanOrEqual(TOOL_OUTPUT_MEMORY_CHARS);
    expect(row.output.split("\n").length).toBeLessThanOrEqual(TOOL_OUTPUT_MEMORY_LINES);
    expect(row.hiddenChars).toBeGreaterThan(0);
    expect(row.hiddenLines).toBeGreaterThan(0);
  }

  const footprint = estimateRowsFootprint(t.rows());
  console.log(`LONG_SESSION_MEMORY ${JSON.stringify({ toolRows: rows.length, footprint, halfwayFootprint, secondHalfGrowth: footprint - halfwayFootprint })}`);
  expect(footprint).toBeLessThan(28 * 1024 * 1024);
  expect(footprint - halfwayFootprint).toBeLessThan(12 * 1024 * 1024);

  const argContent = `content-${"x".repeat(200 * 1024)}`;
  t.apply({ type: "tool_execution_start", toolCallId: "memory-write", toolName: "write", args: { path: "big.txt", content: argContent } });
  t.apply({ type: "tool_execution_end", toolCallId: "memory-write", toolName: "write", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  const write = t.rows().find((row) => row.kind === "tool" && row.name === "write");
  expect(write?.kind).toBe("tool");
  if (write?.kind === "tool") expect((write.args.content as string).length).toBeLessThanOrEqual(TOOL_OUTPUT_MEMORY_CHARS);

  const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png", path: "/tmp/original.png", cachePath: "/tmp/media-cache/original.png" };
  const u = new Transcript();
  u.apply({ type: "message_start", message: { role: "user", content: [image], timestamp: 1 } });
  const user = u.rows()[0];
  expect(user.kind).toBe("user");
  if (user.kind === "user") {
    expect(user.imageBlocks?.[0]?.data).toBeUndefined();
    expect(user.imageBlocks?.[0]?.path).toBe("/tmp/original.png");
    expect(user.imageBlocks?.[0]?.cachePath).toBe("/tmp/media-cache/original.png");
  }
}, 30000);

test("seen, seeded and burst-memory caches stay under their rolling bounds", () => {
  markRowsSeen(Array.from({ length: 2300 }, (_, i) => `seen-${i}`));
  expect(seenRowCount()).toBe(2000);

  markPacersSeeded(Array.from({ length: 2300 }, (_, i) => `paced-${i}`));
  expect(seededPacerCount()).toBeLessThanOrEqual(2048);
  markVeilsSeeded(Array.from({ length: 2300 }, (_, i) => `veiled-${i}`));
  expect(seededVeilIdCount()).toBeLessThanOrEqual(2048);

  const held = new Transcript();
  const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png", path: "/tmp/burst.png" };
  const first = held.stageUser("burst one", [image]);
  const second = held.stageUser("burst two", [image]);
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  for (let i = 0; i < 30; i++) {
    _rememberBurstMemoryForTest(`memory-session-${i}`, [
      { held, rowId: first!, burstKey: `burst-${i}`, text: "burst one", images: [image], mode: "followUp" },
      { held, rowId: second!, burstKey: `burst-${i}`, text: "burst two", images: [image], mode: "followUp" },
    ]);
  }
  const stats = burstMemoryStats();
  expect(stats.keys).toBeLessThanOrEqual(24);
  expect(stats.inlineImages).toBe(0);
});
