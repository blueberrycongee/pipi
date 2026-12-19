import { expect, test } from "nsh/test";
import { clearPacers } from "../lib/stream-pacer";
import { clearVeils } from "../lib/veil";
import type { AgentMessage } from "../pi/protocol";
import { parseSessionSnapshot, parseSessionSnapshotTailFirst } from "../pi/session-file";
import { Transcript, type Row } from "../pi/transcript";
import { buildDisplayRows, DisplayProjector, stableDisplayRows, type DisplayRow } from "../pi/turns";
import { clearProseState, proseExpansion, proseRows } from "../views/Prose";

const benchmarkFoldsToken = { benchmark: "folds-static" };
const now = () => (performance as { now: () => number }).now();
const fmt = (n: number) => Math.round(n * 100) / 100;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)] ?? 0;
const stats = (xs: number[]) => ({ median: fmt(median(xs)), p95: fmt(p95(xs)), max: fmt(Math.max(...xs)) });

function answerMarkdown(turn: number, salt: string): string {
  return [
    `## Result ${turn}`,
    "",
    `The inspected path is stable now. This answer carries enough Markdown structure to represent a real coding reply: emphasis, links, bullets, and a code block. Turn ${turn} cites \`views/Chat.tsx\` and explains the tradeoff in a few sentences so the parser has meaningful work to do.`,
    "",
    "- Keeps ordering and row identity stable",
    "- Leaves folded process rows compact",
    "- Preserves streaming semantics while rendering Markdown",
    "",
    "```ts",
    "export function example(input: number) {",
    "  const rows = project(input);",
    "  return rows.filter((row) => row.visible);",
    "}",
    "```",
    "",
    `A closing paragraph with **bold**, *italic*, and [a link](https://example.com/${turn}) for inline parsing. ${salt}`,
  ].join("\n");
}

function heavyHistory(turns = 160, salt = "shared"): AgentMessage[] {
  const out: AgentMessage[] = [];
  const usage = { input: 100, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 180, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  for (let t = 0; t < turns; t++) {
    const at = 1_700_000_000_000 + t * 10_000;
    out.push({ role: "user", content: `Investigate slice ${t} and fix the regression`, timestamp: at } as AgentMessage);
    out.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: `I need to inspect files for slice ${t}, compare behavior, then patch the narrowest cause.` },
        { type: "text", text: `I will inspect slice ${t} first.` },
        { type: "toolCall", id: `r${t}`, name: "read", arguments: { path: `src/feature-${t}.ts` } },
        { type: "toolCall", id: `g${t}`, name: "grep", arguments: { pattern: "regression", path: "src" } },
      ],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage,
      stopReason: "toolUse",
      timestamp: at + 1000,
    } as unknown as AgentMessage);
    out.push(
      { role: "toolResult", toolCallId: `r${t}`, toolName: "read", content: [{ type: "text", text: `export const value${t} = ${t};\n`.repeat(40) }], isError: false, timestamp: at + 1200 } as AgentMessage,
      { role: "toolResult", toolCallId: `g${t}`, toolName: "grep", content: [{ type: "text", text: `src/feature-${t}.ts: match\n`.repeat(20) }], isError: false, timestamp: at + 1400 } as AgentMessage,
    );
    out.push({
      role: "assistant",
      content: [{ type: "text", text: answerMarkdown(t, salt) }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage,
      stopReason: "stop",
      timestamp: at + 2200,
    } as unknown as AgentMessage);
  }
  return out;
}

function piJsonl(messages: AgentMessage[]): string {
  const lines = [JSON.stringify({ type: "session", id: "perf-session", cwd: "/perf/project", timestamp: 1_700_000_000_000 })];
  messages.forEach((message, i) => lines.push(JSON.stringify({ type: "message", id: `m${i}`, parentId: i ? `m${i - 1}` : null, message })));
  return `${lines.join("\n")}\n`;
}

interface ExpandTiming { build: number; stable: number; prose: number; buildTimes?: number[]; stableTimes?: number[]; proseTimes?: number[] }

function expandForChat(rows: readonly Row[], running: boolean, stable: (next: DisplayRow[]) => DisplayRow[], timing?: ExpandTiming, projector?: DisplayProjector, expandProse?: (rows: readonly DisplayRow[]) => unknown[], persistentProcessOf?: Map<string, string>) {
  const processOf = persistentProcessOf ?? new Map<string, string>();
  let at = now();
  const context = { cwd: "/perf/project", home: "/Users/pip", persona: false, lang: "en" as const };
  const projected = projector ? projector.project(rows, running, {}, processOf, context, { reuseArrays: true, foldsToken: benchmarkFoldsToken }) : buildDisplayRows(rows, running, {}, processOf, context);
  const built = now() - at;
  at = now();
  const stabilized = stable(projected);
  const stabilizedMs = now() - at;
  at = now();
  const out: unknown[] = expandProse ? expandProse(stabilized) : [];
  if (!expandProse) {
    for (const row of stabilized) {
      if (row.kind === "text") out.push(...proseRows(row));
      else out.push(row);
    }
  }
  const proseMs = now() - at;
  if (timing) {
    timing.build += built;
    timing.stable += stabilizedMs;
    timing.prose += proseMs;
    timing.buildTimes?.push(built);
    timing.stableTimes?.push(stabilizedMs);
    timing.proseTimes?.push(proseMs);
  }
  return out;
}

function measureLoad(raw: string, warmBefore?: Transcript) {
  clearProseState();
  const t0 = now();
  const snap = parseSessionSnapshot(raw)!;
  const t1 = now();
  const fresh = new Transcript();
  fresh.load(snap.messages, false);
  const t2 = now();
  if (warmBefore) fresh.adopt(warmBefore.rows());
  const t3 = now();
  const stable = stableDisplayRows();
  const expandTiming = { build: 0, stable: 0, prose: 0 };
  const rendered = expandForChat(fresh.rows(), false, stable, expandTiming);
  const t4 = now();
  const timeRows = rendered.filter((row) => (row as { kind: string }).kind === "time").length;
  return { parse: t1 - t0, transcript: t2 - t1, adopt: t3 - t2, projection: t4 - t3, projectionBuild: expandTiming.build, projectionStable: expandTiming.stable, projectionProse: expandTiming.prose, total: t4 - t0, rows: fresh.rows().length, chatRows: rendered.length, timeRows };
}

function measureTailLoad(raw: string) {
  clearProseState();
  const t0 = now();
  const snap = parseSessionSnapshotTailFirst(raw, { minTurns: 12 })!;
  const t1 = now();
  const fresh = new Transcript();
  fresh.load(snap.messages, false);
  fresh.earlierAvailable = snap.truncatedHead === true;
  const t2 = now();
  const stable = stableDisplayRows();
  const expandTiming = { build: 0, stable: 0, prose: 0 };
  const rendered = expandForChat(fresh.rows(), false, stable, expandTiming);
  const t3 = now();
  return { parse: t1 - t0, transcript: t2 - t1, projection: t3 - t2, total: t3 - t0, rows: fresh.rows().length, chatRows: rendered.length, truncated: snap.truncatedHead === true };
}

/**
 * Watermark-hit warm switch: the transcript and its projection caches are the
 * ones already resident. Republishing the same transcript version must cost a
 * tail validation, not a parse/load or an O(history) projection scan.
 */
function measureWarmHit(messages: AgentMessage[]) {
  clearPacers();
  clearVeils();
  const transcript = new Transcript();
  transcript.load(messages, false);
  const stable = stableDisplayRows();
  const projector = new DisplayProjector();
  const warmProcessOf = new Map<string, string>();
  const expandProse = proseExpansion() as (rows: readonly DisplayRow[]) => unknown[];
  expandForChat(transcript.snapshotRows(), false, stable, undefined, projector, expandProse, warmProcessOf);
  const times: number[] = [];
  for (let i = 0; i < 20; i++) {
    const at = now();
    expandForChat(transcript.rows(), false, stable, undefined, projector, expandProse, warmProcessOf);
    times.push(now() - at);
  }
  return stats(times);
}

async function measureStream(messages: AgentMessage[]) {
  clearPacers();
  clearVeils();
  const transcript = new Transcript();
  transcript.load(messages, false);
  const stable = stableDisplayRows();
  const projector = new DisplayProjector();
  const streamProcessOf = new Map<string, string>();
  const expandProse = proseExpansion() as (rows: readonly DisplayRow[]) => unknown[];
  expandForChat(transcript.snapshotRows(), false, stable, undefined, projector, expandProse, streamProcessOf);

  const update = (assistantMessageEvent: object) => transcript.apply({ type: "message_update", assistantMessageEvent } as never);
  transcript.apply({ type: "message_start", message: { role: "user", content: "stream benchmark", timestamp: 1_700_000_500_000 } as AgentMessage });
  transcript.apply({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", timestamp: 1_700_000_500_100 } as unknown as AgentMessage });
  update({ type: "text_start", contentIndex: 0 });
  update({ type: "text_delta", contentIndex: 0, delta: "seed " });
  // Land the first-token frame before measuring steady-state text deltas. That
  // empty-to-nonempty projection transition is benchmarked separately in
  // measureFirstToken; scaling here measures rows already visible.
  expandForChat(transcript.snapshotRows(), true, stable, undefined, projector, expandProse, streamProcessOf);

  const applyTimes: number[] = [];
  const frameTimes: number[] = [];
  const expandTiming = { build: 0, stable: 0, prose: 0, buildTimes: [] as number[], stableTimes: [] as number[], proseTimes: [] as number[] };
  let streamed = "";
  let rendered: unknown[] = [];
  for (let i = 0; i < 300; i++) {
    const delta = `${i % 10 === 9 ? "\n\n" : "word" + (i % 7) + " "}`;
    streamed += delta;
    let at = now();
    update({ type: "text_delta", contentIndex: 0, delta });
    const rows = transcript.snapshotRows();
    applyTimes.push(now() - at);
    at = now();
    rendered = expandForChat(rows, true, stable, expandTiming, projector, expandProse, streamProcessOf);
    frameTimes.push(now() - at);
    if (i % 24 === 23) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  // Structural sharing must preserve exactly the same flat rows a full
  // expansion would materialize; the performance win is invalid otherwise.
  const fullProcessOf = new Map<string, string>();
  const fullDisplay = buildDisplayRows(transcript.snapshotRows(), true, {}, fullProcessOf, { cwd: "/perf/project", home: "/Users/pip", persona: false, lang: "en" as const });
  const expected: unknown[] = [];
  for (const row of fullDisplay) {
    if (row.kind === "text") expected.push(...proseRows(row));
    else expected.push(row);
  }
  const keyOf = (row: unknown) => {
    const value = row as { kind?: string; id?: string; rowId?: string };
    return `${value?.kind ?? "?"}:${value?.id ?? "?"}:${value?.rowId ?? ""}`;
  };
  expect(Array.isArray(rendered)).toBe(true);
  expect(rendered.map(keyOf)).toEqual(expected.map(keyOf));
  return { rows: transcript.rows().length, apply: stats(applyTimes), frame: stats(frameTimes), expand: { build: fmt(expandTiming.build), stable: fmt(expandTiming.stable), prose: fmt(expandTiming.prose), buildMedian: fmt(median(expandTiming.buildTimes)), stableMedian: fmt(median(expandTiming.stableTimes)), proseMedian: fmt(median(expandTiming.proseTimes)) }, totalFrameMs: fmt(frameTimes.reduce((a, b) => a + b, 0)), over8: frameTimes.filter((x) => x > 8).length, over16: frameTimes.filter((x) => x > 16).length, chars: streamed.length };
}

/**
 * The frame a reply is born on: from its first chunk in hand (`text_start` and
 * the first `text_delta`, as the client delivers them) to the chat's rows
 * holding its first words — transcript, projection and Markdown, everything
 * this side of the list. Twenty turns in a row under the heavy history.
 */
function measureFirstToken(messages: AgentMessage[]) {
  clearPacers();
  clearVeils();
  const transcript = new Transcript();
  transcript.load(messages, false);
  const stable = stableDisplayRows();
  const projector = new DisplayProjector();
  const firstTokenProcessOf = new Map<string, string>();
  expandForChat(transcript.snapshotRows(), false, stable, undefined, projector, undefined, firstTokenProcessOf);

  const times: number[] = [];
  let shown = 0;
  for (let turn = 0; turn < 20; turn++) {
    const at = 1_700_000_600_000 + turn * 10_000;
    const user = { role: "user", content: `first token benchmark ${turn}`, timestamp: at } as AgentMessage;
    transcript.apply({ type: "agent_start" } as never);
    transcript.apply({ type: "message_start", message: user });
    transcript.apply({ type: "message_end", message: user });
    transcript.apply({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", timestamp: at + 100 } as unknown as AgentMessage });
    // The frame before: the sent bubble and the working turn, already on screen.
    expandForChat(transcript.snapshotRows(), true, stable, undefined, projector, undefined, firstTokenProcessOf);

    const first = `First${turn} words `;
    const began = now();
    transcript.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } } as never);
    transcript.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: first } } as never);
    const rendered = expandForChat(transcript.snapshotRows(), true, stable, undefined, projector, undefined, firstTokenProcessOf);
    times.push(now() - began);
    const last = rendered.at(-1) as { kind?: string; block?: unknown } | undefined;
    if (last?.kind === "prose" && JSON.stringify(last.block).includes(`First${turn}`)) shown++;

    const done = { role: "assistant", content: [{ type: "text", text: first }], stopReason: "stop", timestamp: at + 200 } as unknown as AgentMessage;
    transcript.apply({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: first } } as never);
    transcript.apply({ type: "message_end", message: done });
    transcript.apply({ type: "agent_end", messages: [] } as never);
    expandForChat(transcript.snapshotRows(), false, stable, undefined, projector, undefined, firstTokenProcessOf);
  }
  return { times, shown };
}

test("end-to-end performance benchmark: large history and streaming", async () => {
  const messages = heavyHistory(300);
  const raw = piJsonl(messages);
  const cold = [] as ReturnType<typeof measureLoad>[];
  for (let i = 0; i < 5; i++) cold.push(measureLoad(piJsonl(heavyHistory(300, `cold-${i}`))));
  const seed = new Transcript();
  seed.load(parseSessionSnapshot(raw)!.messages, false);
  const warm = Array.from({ length: 5 }, () => measureLoad(raw, seed));
  const warmRepeat = warm.slice(1);
  const tailCold1500 = [] as ReturnType<typeof measureTailLoad>[];
  const tailCold6000 = [] as ReturnType<typeof measureTailLoad>[];
  const raw6000 = piJsonl(heavyHistory(1200));
  for (let i = 0; i < 5; i++) {
    tailCold1500.push(measureTailLoad(raw));
    tailCold6000.push(measureTailLoad(raw6000));
  }
  const warmHit = measureWarmHit(messages);
  const streamRuns = [] as Awaited<ReturnType<typeof measureStream>>[];
  for (let i = 0; i < 3; i++) streamRuns.push(await measureStream(messages));
  const firstToken = measureFirstToken(messages);
  const scaledMessages = heavyHistory(600);
  const scaledRuns = [] as Awaited<ReturnType<typeof measureStream>>[];
  for (let i = 0; i < 3; i++) scaledRuns.push(await measureStream(scaledMessages));
  const scaledStream = scaledRuns[0];
  const stream6000 = await measureStream(heavyHistory(1200));
  const result = {
    records: messages.length,
    jsonlBytes: raw.length,
    firstToken: stats(firstToken.times),
    cold: {
      parse: stats(cold.map((x) => x.parse)),
      transcript: stats(cold.map((x) => x.transcript)),
      projection: stats(cold.map((x) => x.projection)),
      projectionBuild: stats(cold.map((x) => x.projectionBuild)),
      projectionStable: stats(cold.map((x) => x.projectionStable)),
      projectionProse: stats(cold.map((x) => x.projectionProse)),
      total: stats(cold.map((x) => x.total)),
      rows: cold[0].rows,
      chatRows: cold[0].chatRows,
    },
    warmSwitch: {
      first: { projection: fmt(warm[0].projection), total: fmt(warm[0].total) },
      parse: stats(warmRepeat.map((x) => x.parse)),
      transcript: stats(warmRepeat.map((x) => x.transcript)),
      adopt: stats(warmRepeat.map((x) => x.adopt)),
      projection: stats(warmRepeat.map((x) => x.projection)),
      projectionBuild: stats(warmRepeat.map((x) => x.projectionBuild)),
      projectionStable: stats(warmRepeat.map((x) => x.projectionStable)),
      projectionProse: stats(warmRepeat.map((x) => x.projectionProse)),
      total: stats(warmRepeat.map((x) => x.total)),
    },
    tailFirstCold: {
      records1500: { parse: stats(tailCold1500.map((x) => x.parse)), transcript: stats(tailCold1500.map((x) => x.transcript)), projection: stats(tailCold1500.map((x) => x.projection)), total: stats(tailCold1500.map((x) => x.total)), rows: tailCold1500[0].rows, chatRows: tailCold1500[0].chatRows, truncated: tailCold1500[0].truncated },
      records6000: { parse: stats(tailCold6000.map((x) => x.parse)), transcript: stats(tailCold6000.map((x) => x.transcript)), projection: stats(tailCold6000.map((x) => x.projection)), total: stats(tailCold6000.map((x) => x.total)), rows: tailCold6000[0].rows, chatRows: tailCold6000[0].chatRows, truncated: tailCold6000[0].truncated },
    },
    watermarkWarmHit: warmHit,
    streamScaling: {
      records: scaledStream.rows >= 3000 ? 3000 : scaledStream.rows,
      rows: scaledStream.rows,
      frameMedian: scaledStream.frame.median,
      frameP95: scaledStream.frame.p95,
      growthVs1500Rows: fmt(median(scaledRuns.map((x) => x.frame.median)) / Math.max(0.01, median(streamRuns.map((x) => x.frame.median)))),
      runMedians: scaledRuns.map((x) => x.frame.median),
      baselineRunMedians: streamRuns.map((x) => x.frame.median),
      expand: scaledStream.expand,
    },
    stream6000: {
      records: 6000,
      rows: stream6000.rows,
      frame: stream6000.frame,
      over8: stream6000.over8,
      over16: stream6000.over16,
      expand: stream6000.expand,
    },
    stream: {
      records: messages.length,
      apply: stats(streamRuns.flatMap((x) => x.apply ? [x.apply.median] : [])),
      frameMedianAcrossRuns: stats(streamRuns.map((x) => x.frame.median)),
      frameP95AcrossRuns: stats(streamRuns.map((x) => x.frame.p95)),
      frameMaxAcrossRuns: stats(streamRuns.map((x) => x.frame.max)),
      over8Frames: streamRuns.map((x) => x.over8),
      over16Frames: streamRuns.map((x) => x.over16),
      detail: streamRuns[0],
    },
  };
  console.log(`PERF ${JSON.stringify(result)}`);
  expect(cold[0].rows).toBe(1800);
  const days = new Set(messages.filter((m) => m.role === "user").map((m) => new Date(m.timestamp).toDateString()));
  expect(cold[0].timeRows).toBe(days.size);
  expect(cold[0].chatRows - cold[0].timeRows).toBe(2100);
  expect(streamRuns[0].chars).toBe(1680);
  expect(scaledStream.rows).toBeGreaterThanOrEqual(3000);
  expect(scaledStream.chars).toBe(1680);
  expect(tailCold1500[0].truncated).toBe(true);
  expect(tailCold6000[0].truncated).toBe(true);
  // Workstream B hard red lines. These are intentionally exact: a regression
  // must fail here rather than be absorbed by a loose comparative budget.
  expect(stats(tailCold1500.map((x) => x.total)).median).toBeLessThanOrEqual(12);
  expect(stats(tailCold6000.map((x) => x.total)).median).toBeLessThanOrEqual(15);
  expect(warmHit.median).toBeLessThanOrEqual(5);
  expect(median(scaledRuns.map((x) => x.frame.median)) / Math.max(0.01, median(streamRuns.map((x) => x.frame.median)))).toBeLessThan(1.2);
  expect(stream6000.rows).toBeGreaterThanOrEqual(6000);
  expect(stream6000.frame.median).toBeLessThanOrEqual(0.8);
  expect(stream6000.over8).toBe(0);
  expect(firstToken.shown).toBe(20);
});
