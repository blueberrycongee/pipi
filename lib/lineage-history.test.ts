import { expect, test } from "nsh/test";
import type { SessionLineageSegment } from "../pi/daemon";
import type { SessionMessageEdit, SessionTailRead } from "../pi/session-file";
import type { Row } from "../pi/transcript";
import {
  extractReusableLineagePrefix,
  FIRST_PAINT_LINEAGE_MAX_BYTES,
  loadEarlierLineageBatch,
  loadLineageTailPrefix,
  MAX_FIRST_PAINT_LINEAGE_SEGMENTS,
  setLineageCursor,
  type LineageFileReader,
} from "./lineage-history";
import { Transcript } from "../pi/transcript";
import { estimateRowsFootprint, selectVisitedEvictions, VISITED_TRANSCRIPT_BYTES_BUDGET, VISITED_TRANSCRIPT_LIMIT } from "../store/visited-cache";

function buildPiRaw(cwd: string, turns: number, prefix: string, includeCollidingTool = false): string {
  const lines = [JSON.stringify({ type: "session", version: 3, id: prefix, timestamp: "2026-01-01T00:00:00.000Z", cwd })];
  let parentId: string | null = null;
  for (let i = 0; i < turns; i++) {
    const uId = `u_${i}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id: uId,
        parentId,
        message: { role: "user", content: [{ type: "text", text: `${prefix} user ${i}` }], timestamp: 1_000 + i * 20 },
      }),
    );
    let lastParent = uId;
    if (includeCollidingTool && i === turns - 1) {
      const tcId = `tc_${i}`;
      lines.push(
        JSON.stringify({
          type: "message",
          id: tcId,
          parentId: lastParent,
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "item_0", name: "read", arguments: { path: `${prefix}.ts` } }],
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            stopReason: "toolUse",
            timestamp: 1_001 + i * 20,
          },
        }),
      );
      const trId = `tr_${i}`;
      lines.push(
        JSON.stringify({
          type: "message",
          id: trId,
          parentId: tcId,
          message: {
            role: "toolResult",
            toolCallId: "item_0",
            toolName: "read",
            content: [{ type: "text", text: `ok ${prefix}` }],
            isError: false,
            timestamp: 1_002 + i * 20,
          },
        }),
      );
      lastParent = trId;
    }
    const aId = `a_${i}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id: aId,
        parentId: lastParent,
        message: {
          role: "assistant",
          content: [{ type: "text", text: `${prefix} answer ${i}` }],
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          stopReason: "stop",
          timestamp: 1_003 + i * 20,
        },
      }),
    );
    parentId = aId;
  }
  return `${lines.join("\n")}\n`;
}

function buildExternalRaw(cwd: string, agentId: string, turns: number, prefix: string, includeCollidingTool = false): string {
  const lines = [
    JSON.stringify({
      type: "pipi_external_session",
      version: 2,
      id: prefix,
      agentId,
      driver: agentId,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  ];
  for (let i = 0; i < turns; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: `${prefix} user ${i}` }], timestamp: 5_000 + i * 20 },
      }),
    );
    if (includeCollidingTool && i === turns - 1) {
      lines.push(
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "item_0", name: "read", arguments: { path: `${prefix}.ts` } }],
            provider: agentId,
            model: `${agentId}-model`,
            stopReason: "toolUse",
            timestamp: 5_001 + i * 20,
          },
        }),
      );
      lines.push(
        JSON.stringify({
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "item_0",
            toolName: "read",
            content: [{ type: "text", text: `ok ${prefix}` }],
            isError: false,
            timestamp: 5_002 + i * 20,
          },
        }),
      );
    }
    lines.push(
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `${prefix} answer ${i}` }],
          provider: agentId,
          model: `${agentId}-model`,
          stopReason: "stop",
          timestamp: 5_003 + i * 20,
        },
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

function makeMemoryTailReader(files: Record<string, string>, editsByFile: Record<string, SessionMessageEdit[]> = {}): LineageFileReader {
  return {
    async readFileTail(filePath, maxBytes = 256 * 1024, endOffsetBytes, _minTurns, options): Promise<SessionTailRead & { endOffsetBytes?: number }> {
      const content = files[filePath];
      if (content === undefined) throw new Error("ENOENT");
      const buf = new TextEncoder().encode(content);
      const nl = buf.indexOf(10);
      const headLine = new TextDecoder().decode(buf.subarray(0, nl));
      const headEndBytes = nl + 1;
      const end = typeof endOffsetBytes === "number" ? Math.max(0, Math.min(endOffsetBytes, buf.length)) : buf.length;
      const tailBytes = Math.min(maxBytes, Math.max(0, end - headEndBytes));
      const tailOffsetBytes = end - tailBytes;
      const slice = buf.subarray(tailOffsetBytes, end);
      const startsAtLine = tailOffsetBytes === 0 || tailOffsetBytes === headEndBytes || buf[tailOffsetBytes - 1] === 10;
      const firstNl = slice.indexOf(10);
      const lineStartBytes = startsAtLine ? tailOffsetBytes : firstNl >= 0 ? tailOffsetBytes + firstNl + 1 : end;
      return {
        headLine,
        tailText: new TextDecoder().decode(slice),
        tailOffsetBytes,
        totalBytes: buf.length,
        mtimeMs: 12345,
        endOffsetBytes: end,
        headEndBytes,
        lineStartBytes,
        ...(options?.includeEdits ? { edits: editsByFile[filePath] ?? [] } : {}),
      };
    },
  };
}

const rowTexts = (rows: readonly Row[]) =>
  rows
    .map((r) => (r.kind === "user" || r.kind === "text" ? r.text : r.kind === "summary" ? `[DIV] ${r.title}` : ""))
    .filter(Boolean);

test("heterogeneous Pi -> Antigravity -> Devin lineage stitches tail, deduplicates toolCallIds, applies edits, and pages cleanly to byte 0", async () => {
  const filePi = "/sessions/seg-pi.jsonl";
  const fileAg = "/sessions/seg-ag.pipi-agent.jsonl";
  const lineage: SessionLineageSegment[] = [
    { sessionId: "s_pi", file: filePi, agentId: "pi", agentName: "Pi", toAgentId: "antigravity", toAgentName: "Antigravity", switchedAt: 100 },
    { sessionId: "s_ag", file: fileAg, agentId: "antigravity", agentName: "Antigravity", toAgentId: "devin", toAgentName: "Devin", switchedAt: 200 },
  ];
  const files: Record<string, string> = {
    [filePi]: buildPiRaw("/proj", 6, "pi", true),
    [fileAg]: buildExternalRaw("/proj", "antigravity", 8, "ag", true),
  };
  const editsByFile: Record<string, SessionMessageEdit[]> = {
    [fileAg]: [
      {
        type: "message_edit",
        key: JSON.stringify([5_003 + 7 * 20, "ag answer 7"]),
        original: "ag answer 7",
        originalAt: 5_003 + 7 * 20,
        content: "ag EDITED answer 7",
        at: 9_000,
      },
    ],
  };

  // Current Devin segment has 2 turns, so first paint requests remaining 10 turns across lineage.
  // Antigravity has 8 turns, Pi provides the newest 2 turns -> total 10 turns across both segments!
  const loaded = await loadLineageTailPrefix({
    lineage,
    remainingTurns: 10,
    currentAgentId: "devin",
    currentAgentName: "Devin",
    persona: true,
    lang: () => "en",
    reader: makeMemoryTailReader(files, editsByFile),
  });

  expect(loaded.hasMore).toBe(true);
  expect(loaded.cursor.oldestSegmentIndex).toBe(0);
  expect(loaded.cursor.segmentHeadOffset).toBeGreaterThan(0);

  // Every row ID must be globally unique even though BOTH Pi and Antigravity used toolCallId "item_0"!
  const ids = loaded.rows.map((r) => r.id);
  expect(new Set(ids).size).toBe(ids.length);
  const toolRows = loaded.rows.filter((r) => r.kind === "tool");
  expect(toolRows.length).toBe(2);
  expect(toolRows[0]!.id).not.toBe(toolRows[1]!.id);

  // Edit overlay applied to Antigravity segment
  const firstTexts = rowTexts(loaded.rows);
  expect(firstTexts).toContain("ag EDITED answer 7");
  expect(firstTexts).not.toContain("ag answer 7");
  expect(firstTexts).toContain("[DIV] Switched agent from Pi to Antigravity");
  expect(firstTexts).toContain("[DIV] Switched agent from Antigravity to Devin");
  expect(firstTexts).toContain("pi user 4");
  expect(firstTexts).not.toContain("pi user 0");

  // Page upward into remaining Pi turns until exhausted
  const allRows = [...loaded.rows];
  let more = loaded.hasMore;
  while (more) {
    const page = await loadEarlierLineageBatch({
      cursor: loaded.cursor,
      turnBatch: 3,
      persona: true,
      lang: () => "en",
      reader: makeMemoryTailReader(files, editsByFile),
      existingIds: new Set(allRows.map((r) => r.id)),
    });
    allRows.unshift(...page.rows);
    more = page.hasMore;
  }

  const finalIds = allRows.map((r) => r.id);
  expect(new Set(finalIds).size).toBe(finalIds.length);
  const finalTexts = rowTexts(allRows);
  expect(finalTexts[0]).toBe("pi user 0");
  expect(finalTexts.filter((t) => t === "pi user 0")).toHaveLength(1);
  expect(finalTexts.filter((t) => t === "ag user 0")).toHaveLength(1);
  expect(finalTexts.filter((t) => t.startsWith("[DIV]"))).toEqual([
    "[DIV] Switched agent from Pi to Antigravity",
    "[DIV] Switched agent from Antigravity to Devin",
  ]);
});

test("missing or deleted lineage files are silently skipped without errors or duplicate dividers", async () => {
  const filePi = "/sessions/seg-pi.jsonl";
  const deletedMid = "/sessions/seg-deleted.pipi-agent.jsonl";
  const lineage: SessionLineageSegment[] = [
    { sessionId: "s_pi", file: filePi, agentId: "pi", agentName: "Pi", toAgentId: "antigravity", toAgentName: "Antigravity", switchedAt: 100 },
    { sessionId: "s_mid", file: deletedMid, agentId: "antigravity", agentName: "Antigravity", toAgentId: "claude", toAgentName: "Claude Code", switchedAt: 200 },
  ];
  const loaded = await loadLineageTailPrefix({
    lineage,
    remainingTurns: 12,
    currentAgentId: "claude",
    currentAgentName: "Claude Code",
    persona: false,
    lang: () => "en",
    reader: makeMemoryTailReader({ [filePi]: buildPiRaw("/proj", 2, "pi") }),
  });

  expect(loaded.hasMore).toBe(false);
  const texts = rowTexts(loaded.rows);
  expect(texts).toEqual([
    "pi user 0",
    "pi answer 0",
    "pi user 1",
    "pi answer 1",
    "[DIV] Switched agent from Pi to Claude Code",
  ]);

  // All files deleted -> empty rows, hasMore false, zero errors
  const allMissing = await loadLineageTailPrefix({
    lineage,
    remainingTurns: 12,
    currentAgentId: "claude",
    currentAgentName: "Claude Code",
    persona: false,
    lang: () => "en",
    reader: makeMemoryTailReader({}),
  });
  expect(allMissing.rows).toEqual([]);
  expect(allMissing.hasMore).toBe(false);
});

test("extractReusableLineagePrefix preserves hydrated lineage prefix through boundary divider when lineage matches", async () => {
  const filePi = "/sessions/seg-pi.jsonl";
  const lineage: SessionLineageSegment[] = [
    { sessionId: "s_pi", file: filePi, agentId: "pi", agentName: "Pi", toAgentId: "claude", toAgentName: "Claude Code", switchedAt: 100 },
  ];
  const loaded = await loadLineageTailPrefix({
    lineage,
    remainingTurns: 12,
    currentAgentId: "claude",
    currentAgentName: "Claude Code",
    persona: false,
    lang: () => "en",
    reader: makeMemoryTailReader({ [filePi]: buildPiRaw("/proj", 2, "pi") }),
  });
  const tr = new Transcript(() => "en");
  tr.seedRows([...loaded.rows, { kind: "user", id: "u_cur_1", text: "new turn", images: 0 }]);
  setLineageCursor(tr, loaded.cursor);

  const reused = extractReusableLineagePrefix(tr, lineage);
  expect(reused).toBeTruthy();
  expect(reused!.prefixRows.length).toBe(loaded.rows.length);
  expect(reused!.prefixRows.at(-1)?.kind).toBe("summary");
});

test("first-paint tail stitching enforces hard budget (<= 2 predecessor segments, <= 256 KB/segment) and leaves older segments lazy", async () => {
  expect(MAX_FIRST_PAINT_LINEAGE_SEGMENTS).toBe(2);
  expect(FIRST_PAINT_LINEAGE_MAX_BYTES).toBe(256 * 1024);

  const lineage: SessionLineageSegment[] = [];
  const files: Record<string, string> = {};
  for (let i = 0; i < 5; i++) {
    const file = `/sessions/chain-${i}.jsonl`;
    lineage.push({
      sessionId: `s_${i}`,
      file,
      agentId: i % 2 === 0 ? "pi" : "antigravity",
      agentName: i % 2 === 0 ? "Pi" : "Antigravity",
      toAgentId: i === 4 ? "claude" : (i + 1) % 2 === 0 ? "pi" : "antigravity",
      toAgentName: i === 4 ? "Claude Code" : (i + 1) % 2 === 0 ? "Pi" : "Antigravity",
      switchedAt: 100 + i * 10,
    });
    // Each segment has only 2 turns (so 5 * 2 = 10 turns < DEFAULT_TAIL_TURNS = 12):
    // without the 2-segment cap, first paint would read all 5 files!
    files[file] = buildPiRaw("/proj", 2, `seg${i}`);
  }

  const readLog: Array<{ path: string; maxBytes: number }> = [];
  const baseReader = makeMemoryTailReader(files);
  const trackingReader: LineageFileReader = {
    async readFileTail(filePath, maxBytes = 256 * 1024, endOffsetBytes, minTurns, options) {
      readLog.push({ path: filePath, maxBytes });
      return baseReader.readFileTail!(filePath, maxBytes, endOffsetBytes, minTurns, options);
    },
  };

  // First paint: must only read the newest 2 predecessor segments (chain-4, chain-3) with <= 256 KB each!
  const firstPaint = await loadLineageTailPrefix({
    lineage,
    remainingTurns: 12,
    currentAgentId: "claude",
    currentAgentName: "Claude Code",
    persona: false,
    lang: () => "en",
    reader: trackingReader,
  });

  expect(readLog.map((r) => r.path)).toEqual(["/sessions/chain-4.jsonl", "/sessions/chain-3.jsonl"]);
  for (const call of readLog) {
    expect(call.maxBytes).toBeLessThanOrEqual(256 * 1024);
  }
  expect(firstPaint.hasMore).toBe(true);
  expect(firstPaint.cursor.oldestSegmentIndex).toBe(3);

  const firstTexts = rowTexts(firstPaint.rows);
  expect(firstTexts).toContain("seg4 user 0");
  expect(firstTexts).toContain("seg3 user 0");
  expect(firstTexts).not.toContain("seg2 user 0");
  expect(firstTexts).not.toContain("seg1 user 0");
  expect(firstTexts).not.toContain("seg0 user 0");

  // Lazy upward paging loads chain-2, chain-1, chain-0 on demand
  const allRows = [...firstPaint.rows];
  let more = firstPaint.hasMore;
  while (more) {
    const page = await loadEarlierLineageBatch({
      cursor: firstPaint.cursor,
      turnBatch: 2,
      persona: false,
      lang: () => "en",
      reader: trackingReader,
      existingIds: new Set(allRows.map((r) => r.id)),
    });
    allRows.unshift(...page.rows);
    more = page.hasMore;
  }

  expect(readLog.map((r) => r.path)).toEqual([
    "/sessions/chain-4.jsonl",
    "/sessions/chain-3.jsonl",
    "/sessions/chain-2.jsonl",
    "/sessions/chain-1.jsonl",
    "/sessions/chain-0.jsonl",
  ]);
  const finalTexts = rowTexts(allRows);
  expect(finalTexts[0]).toBe("seg0 user 0");
  expect(finalTexts).toContain("seg4 answer 1");

  // Stitched cross-engine rows are counted in visited-cache footprint and evicted under 10-session / 8 MiB bounds.
  const stitchedBytes = estimateRowsFootprint(allRows);
  expect(stitchedBytes).toBeGreaterThan(estimateRowsFootprint(firstPaint.rows));
  const entries = Array.from({ length: VISITED_TRANSCRIPT_LIMIT + 2 }, (_, idx) => ({
    key: `sess-${idx}`,
    value: idx,
    bytes: stitchedBytes,
    ordinal: idx,
  }));
  const evicted = selectVisitedEvictions(entries, VISITED_TRANSCRIPT_LIMIT, VISITED_TRANSCRIPT_BYTES_BUDGET);
  expect(evicted.map((e) => e.key)).toEqual(["sess-0", "sess-1"]);
});
