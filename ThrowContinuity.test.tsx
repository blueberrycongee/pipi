import { expect, open, test } from "nsh/test";

// Frame-level continuity contract for the real-device-calibrated iMessage
// send: one monotonic native scroll, a right-bottom-anchored throw with a
// controlled 2–3pt upward overshoot, no horizontal slingshot, and a sub-point
// handoff after few retargets.
//
//   nsh test ThrowContinuity.test.tsx --target macos

interface Sample {
  t: number;
  id: string;
  v: Record<string, number>;
}

interface ThrowTelemetryRow {
  id: string;
  measures: number;
  retargets: number;
  frames: number;
  errorPt: number;
  unitWidth: number;
  targetWidth: number;
  targetHeight: number;
  scaleAtHandoff: number;
  scaleErrorPt: number;
  verifiedErrorPt: number;
  clipCleared: boolean;
}

const LONG_HISTORY = Array.from({ length: 14 }, (_, i) => [
  { role: "user", content: `Past message ${i + 1}: checking how the thread rests at the bottom.`, timestamp: i * 10 + 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: `Reply ${i + 1}: everything is lined up cleanly and ready for the next step.` }],
    provider: "test",
    model: "test",
    timestamp: i * 10 + 2,
    stopReason: "stop",
  },
]).flat();

const SEND = 2400;

function continuityStorage(text: string, opts: { draftBefore?: string; measureDelay?: number } = {}) {
  const wire = text.replace(/\n/g, "\\n");
  const steps = [
    ...(opts.draftBefore ? [`${SEND - 700}:draft:${opts.draftBefore.replace(/\n/g, "\\n")}`] : []),
    `${SEND}:send:${wire}`,
  ];
  return {
    "harness.scenario": "history",
    "harness.history": JSON.stringify(LONG_HISTORY),
    "harness.runDelay": "3000",
    "harness.trace": `${SEND - 200}:1400`,
    "harness.then": steps.join(";"),
    ...(opts.measureDelay ? { "harness.throwMeasureDelay": String(opts.measureDelay) } : {}),
  };
}

function analyzeContinuity(storage: Record<string, string>) {
  const samples = JSON.parse(storage["harness.traceOut"]) as Sample[];
  const tele = JSON.parse(storage["harness.throwTelemetry"] ?? "[]") as ThrowTelemetryRow[];
  expect(tele.length).toBe(1);
  const telemetry = tele[0];
  expect(telemetry.frames).toBe(0);
  expect(telemetry.measures).toBeLessThanOrEqual(2);
  expect(telemetry.retargets).toBeLessThanOrEqual(2);
  expect(telemetry.errorPt).toBeLessThan(0.25);
  expect(telemetry.verifiedErrorPt).toBeLessThan(0.25);
  expect(telemetry.scaleErrorPt).toBeLessThan(0.25);
  expect(Math.abs(telemetry.scaleAtHandoff - 1) * telemetry.targetWidth).toBeLessThan(0.25);
  expect(telemetry.clipCleared).toBe(true);

  const rootSamples = samples.filter((s) => s.id === "throw-root" && s.v.x !== undefined);
  expect(rootSamples.length).toBeGreaterThan(0);
  const rootX = rootSamples[0].v.x;
  const rootY = rootSamples[0].v.y;

  const throwIds = [...new Set(samples.filter((s) => s.id.startsWith("throw:")).map((s) => s.id))];
  expect(throwIds.length).toBe(1);
  const throwId = throwIds[0];
  const rowId = throwId.slice("throw:".length);
  const flight = samples.filter((s) => s.id === throwId);
  const row = samples.filter((s) => s.id === rowId && s.v.h !== undefined);
  expect(flight.length).toBeGreaterThan(8);
  expect(row.length).toBeGreaterThan(0);

  const last = flight[flight.length - 1];
  const nearEnd = [...row].reverse().find((s) => s.t <= last.t + 24) ?? row[row.length - 1];
  const targetX = nearEnd.v.x - rootX + telemetry.targetWidth - telemetry.unitWidth;
  const targetY = nearEnd.v.y - rootY + (nearEnd.v.h ?? telemetry.targetHeight);
  const handoffError = Math.hypot(last.v.x - targetX, last.v.y - targetY);

  let xBack = 0;
  for (let i = 1; i < flight.length; i++) {
    if (flight[i].v.x < flight[i - 1].v.x) xBack += flight[i - 1].v.x - flight[i].v.x;
  }
  const yOvershoot = targetY - Math.min(...flight.map((s) => s.v.y));

  const scroll = samples.filter((s) => s.id === "list" && (s.v.scroll !== undefined || s.v.y !== undefined));
  expect(scroll.length).toBeGreaterThan(10);
  const beforeSend = scroll.filter((s) => s.t < 200);
  const base = beforeSend.length ? beforeSend[beforeSend.length - 1].v.scroll ?? beforeSend[beforeSend.length - 1].v.y : scroll[0].v.scroll ?? scroll[0].v.y;
  const final = scroll[scroll.length - 1].v.scroll ?? scroll[scroll.length - 1].v.y;
  let minScrollDelta = Infinity;
  for (let i = 1; i < scroll.length; i++) minScrollDelta = Math.min(minScrollDelta, (scroll[i].v.scroll ?? scroll[i].v.y) - (scroll[i - 1].v.scroll ?? scroll[i - 1].v.y));
  const total = final - base;
  const at320Sample = [...scroll].reverse().find((s) => s.t <= 520);
  const at320 = (at320Sample?.v.scroll ?? at320Sample?.v.y) ?? final;
  const completed320 = total > 0.5 ? (at320 - base) / total : 1;

  const result = { samples, flight, telemetry, handoffError, xBack, yOvershoot, minScrollDelta, completed320, totalScroll: total, targetHeight: telemetry.targetHeight };
  console.log(`[continuity ${rowId}] retargets=${telemetry.retargets} yOvershoot=${yOvershoot.toFixed(2)} scrollReverse=${Math.min(0, minScrollDelta).toFixed(2)} handoff=${handoffError.toFixed(2)} scroll320=${(completed320 * 100).toFixed(1)}%`);
  return result;
}

function expectSharedContinuity(result: ReturnType<typeof analyzeContinuity>) {
  expect(result.handoffError).toBeLessThanOrEqual(0.25);
  expect(result.xBack).toBeLessThanOrEqual(2.5);
  expect(result.yOvershoot).toBeGreaterThanOrEqual(1.0);
  expect(result.yOvershoot).toBeLessThanOrEqual(4.5);
  expect(result.minScrollDelta).toBeGreaterThanOrEqual(-0.5);
  expect(result.completed320).toBeGreaterThanOrEqual(0.95);

  // Translation starts with the morph, and the morph itself is already alive on
  // the first visible frame rather than flashing blue after a delay. Headless
  // display callbacks land on a 20–30ms raster quantum, so the perceptual-start
  // budget is 100ms rather than a single idealized 60Hz frame count.
  const firstMotion = result.flight.findIndex((sample, index) => {
    if (index === 0) return false;
    const previous = result.flight[index - 1];
    return Math.hypot(sample.v.x - previous.v.x, sample.v.y - previous.v.y) > 0.5;
  });
  expect(firstMotion).toBeGreaterThan(0);
  expect(result.flight[firstMotion].t - result.flight[0].t).toBeLessThanOrEqual(100);
  expect(result.flight[0].v.bg).toBeLessThan(0.5);
  expect(Math.max(...result.flight.map((s) => s.v.bg))).toBeGreaterThan(0.99);
  expect(result.flight[0].v.tail).toBeLessThan(0.35);
  expect(Math.max(...result.flight.map((s) => s.v.tail))).toBeGreaterThan(0.99);

  // One uniform scale channel: contracts into the throw, then returns through
  // only a tiny whole-bubble overshoot — glyphs are never scaleX/scaleY skewed.
  const scales = result.flight.map((s) => s.v.s);
  expect(Math.min(...scales)).toBeGreaterThanOrEqual(0.835);
  expect(Math.max(...scales)).toBeLessThanOrEqual(1.01);
  expect(Math.abs(scales[scales.length - 1] - 1) * result.telemetry.targetWidth).toBeLessThan(0.25);
}

async function runContinuity(text: string, opts: { draftBefore?: string; measureDelay?: number } = {}) {
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "zh-CN",
    storage: continuityStorage(text, opts),
  });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 30000 });
  return analyzeContinuity(app.storage());
}

test("medium Chinese send keeps scroll monotonic, overshoots lightly, and lands within a point", async () => {
  const result = await runContinuity("这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅", { measureDelay: 40 });
  expectSharedContinuity(result);
}, 120000);

test("one-line input sending wide Chinese text becomes a two-line bubble without a continuity break", async () => {
  // 68 full-width glyphs fit the wider composer field on one line but wrap in
  // the narrower final SMS bubble in the headless font metrics, exercising the
  // input-width/final-width ink crossfade.
  const text = "这是一段专门用来检查单行输入发送后在较窄气泡里换成两行显示的中文消息内容全程连贯保持自然顺畅".padEnd(68, "顺");
  const result = await runContinuity(text, { measureDelay: 40 });
  expectSharedContinuity(result);
  expect(result.targetHeight).toBeGreaterThan(48);
  expect(result.targetHeight).toBeLessThan(76);
}, 120000);

test("three-line draft shrinking back while sending a five-line bubble keeps one net monotonic scroll", async () => {
  const line1 = "第一行输入内容比较长在输入框里仍然是一行但进到气泡里面会换成两行显示完整呈现输入宽度足够".padEnd(64, "宽");
  const line2 = "第二行同样是比较长的中文内容在输入框中一行显示在气泡中需要两行显示完整呈现出输入宽度足够".padEnd(64, "宽");
  const draft = `${line1}\n${line2}\n第三行收尾`;
  const result = await runContinuity(draft, { draftBefore: draft, measureDelay: 40 });
  expectSharedContinuity(result);
  expect(result.targetHeight).toBeGreaterThan(100);
  expect(result.targetHeight).toBeLessThan(150);
}, 120000);
