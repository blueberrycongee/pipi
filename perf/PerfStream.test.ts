import { expect, test } from "nsh/test";
import { clearPacers } from "../lib/stream-pacer";
import { clearVeils } from "../lib/veil";
import type { AgentMessage } from "../pi/protocol";
import { parseSessionSnapshot } from "../pi/session-file";
import { Transcript, type Row } from "../pi/transcript";
import { buildDisplayRows, DisplayProjector, stableDisplayRows, type DisplayRow } from "../pi/turns";
import { clearProseState, proseExpansion, proseRows } from "../views/Prose";

const now = () => (performance as { now: () => number }).now();
const fmt = (n: number) => Math.round(n * 100) / 100;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)] ?? 0;
const stats = (xs: number[]) => ({ median: fmt(median(xs)), p95: fmt(p95(xs)), max: fmt(Math.max(...xs)) });

function answerMarkdown(turn: number, salt: string): string {
  return [
    `## Result ${turn}`,
    "",
    `The inspected path is stable now. Turn ${turn} cites \`views/Chat.tsx\` and explains the tradeoff.`,
    "",
    "- Keeps ordering and row identity stable",
    "- Leaves folded process rows compact",
    "",
    "```ts",
    `export function example${turn}(input: number) {`,
    "  return input + 1;",
    "}",
    "```",
    "",
    `A closing paragraph with **bold** and *italic*. ${salt}`,
  ].join("\n");
}

function history(turns: number, salt: string): AgentMessage[] {
  const out: AgentMessage[] = [];
  const usage = { input: 100, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 180, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  for (let t = 0; t < turns; t++) {
    const at = 1_700_000_000_000 + t * 10_000;
    out.push({ role: "user", content: `Question ${t}`, timestamp: at } as AgentMessage);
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
  const lines = [JSON.stringify({ type: "session", id: "perf-stream", cwd: "/perf/project", timestamp: 1_700_000_000_000 })];
  messages.forEach((message, i) => lines.push(JSON.stringify({ type: "message", id: `m${i}`, parentId: i ? `m${i - 1}` : null, message })));
  return `${lines.join("\n")}\n`;
}

function expandForChat(rows: readonly Row[], running: boolean, stable: (next: DisplayRow[]) => DisplayRow[], projector?: DisplayProjector, expandProse?: (rows: readonly DisplayRow[]) => unknown[], processOf?: Map<string, string>) {
  const pOf = processOf ?? new Map<string, string>();
  const context = { cwd: "/perf/project", home: "/Users/pip", persona: false, lang: "en" as const };
  const projected = projector ? projector.project(rows, running, {}, pOf, context, { reuseArrays: true }) : buildDisplayRows(rows, running, {}, pOf, context);
  const stabilized = stable(projected);
  const out: unknown[] = [];
  if (expandProse) return expandProse(stabilized);
  for (const row of stabilized) {
    if (row.kind === "text") out.push(...proseRows(row));
    else out.push(row);
  }
  return out;
}

async function measureStream(turns: number, deltas: number) {
  clearPacers();
  clearVeils();
  clearProseState();
  const messages = history(turns, "stream-bench");
  const transcript = new Transcript();
  transcript.load(messages, false);
  const stable = stableDisplayRows();
  const projector = new DisplayProjector();
  const streamProcessOf = new Map<string, string>();
  const expandProseFn = proseExpansion() as (rows: readonly DisplayRow[]) => unknown[];
  expandForChat(transcript.snapshotRows(), false, stable, projector, expandProseFn, streamProcessOf);

  const update = (assistantMessageEvent: object) => transcript.apply({ type: "message_update", assistantMessageEvent } as never);
  transcript.apply({ type: "message_start", message: { role: "user", content: "stream benchmark", timestamp: 1_700_000_500_000 } as AgentMessage });
  transcript.apply({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", timestamp: 1_700_000_500_100 } as unknown as AgentMessage });
  update({ type: "text_start", contentIndex: 0 });
  update({ type: "text_delta", contentIndex: 0, delta: "seed " });
  expandForChat(transcript.snapshotRows(), true, stable, projector, expandProseFn, streamProcessOf);

  const applyTimes: number[] = [];
  const frameTimes: number[] = [];
  let streamed = "";
  for (let i = 0; i < deltas; i++) {
    const delta = `${i % 10 === 9 ? "\n\n" : "word" + (i % 7) + " "}`;
    streamed += delta;
    let at = now();
    update({ type: "text_delta", contentIndex: 0, delta });
    const rows = transcript.snapshotRows();
    applyTimes.push(now() - at);
    at = now();
    expandForChat(rows, true, stable, projector, expandProseFn, streamProcessOf);
    frameTimes.push(now() - at);
    if (i % 24 === 23) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return {
    turns,
    deltas,
    rows: transcript.rows().length,
    chars: streamed.length,
    apply: stats(applyTimes),
    frame: stats(frameTimes),
    totalFrameMs: fmt(frameTimes.reduce((a, b) => a + b, 0)),
    over4: frameTimes.filter((x) => x > 4).length,
    over8: frameTimes.filter((x) => x > 8).length,
    over16: frameTimes.filter((x) => x > 16).length,
  };
}

test("end-to-end streaming render: 50-turn history, 300 deltas", async () => {
  const result = await measureStream(50, 300);
  console.log(`PERF_STREAM ${JSON.stringify(result)}`);
  console.log(`  History: ${result.turns} turns, ${result.rows} rows`);
  console.log(`  Streamed: ${result.deltas} deltas, ${result.chars} chars`);
  console.log(`  Frame time: median=${result.frame.median}ms p95=${result.frame.p95}ms max=${result.frame.max}ms`);
  console.log(`  Apply time: median=${result.apply.median}ms p95=${result.apply.p95}ms max=${result.apply.max}ms`);
  console.log(`  Frames >4ms: ${result.over4}, >8ms: ${result.over8}, >16ms: ${result.over16}`);
  console.log(`  Total frame time: ${result.totalFrameMs}ms`);
});

test("end-to-end streaming render: 100-turn history, 300 deltas", async () => {
  const result = await measureStream(100, 300);
  console.log(`PERF_STREAM_100 ${JSON.stringify(result)}`);
  console.log(`  History: ${result.turns} turns, ${result.rows} rows`);
  console.log(`  Streamed: ${result.deltas} deltas, ${result.chars} chars`);
  console.log(`  Frame time: median=${result.frame.median}ms p95=${result.frame.p95}ms max=${result.frame.max}ms`);
  console.log(`  Apply time: median=${result.apply.median}ms p95=${result.apply.p95}ms max=${result.apply.max}ms`);
  console.log(`  Frames >4ms: ${result.over4}, >8ms: ${result.over8}, >16ms: ${result.over16}`);
  console.log(`  Total frame time: ${result.totalFrameMs}ms`);
});
