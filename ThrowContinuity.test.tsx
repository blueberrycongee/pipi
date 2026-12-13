import { expect, open, test } from "nsh/test";

// Frame-level continuity contract for the real-device-calibrated iMessage
// send: one monotonic native scroll, a right-bottom-anchored throw with a
// controlled 2–3pt upward overshoot, no horizontal slingshot, a sub-point
// handoff after few retargets, no correction after the arc has landed, and a
// bubble and footer slot that stay perfectly still after handoff until the
// burst window has handed off to the run.
//
//   nsh test ThrowContinuity.test.tsx

interface Sample {
  t: number;
  id: string;
  v: Record<string, number>;
}

interface ThrowTelemetryRow {
  id: string;
  measures: number;
  retargets: number;
  lateRetargets: number;
  gateReads: number;
  durationMs: number;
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

interface ContinuityOptions {
  draftBefore?: string;
  /** A draft typed this long after the send: the burst then waits 2.5s for the typing to pause. */
  draftAfter?: { at: number; text: string };
  measureDelay?: number;
  /** Phase skew (pt) of the first slot read's scroll offset, as on a real machine at peak scroll velocity. */
  scrollSkew?: number;
  /** How long after the send the trace runs: past the 1.2s burst flush by default. */
  traceAfterSend?: number;
  width?: number;
  height?: number;
  transcriptWidth?: "narrow" | "medium" | "wide" | "full";
}

function continuityStorage(text: string, opts: ContinuityOptions = {}) {
  const wire = text.replace(/\n/g, "\\n");
  const steps = [
    ...(opts.draftBefore ? [`${SEND - 700}:draft:${opts.draftBefore.replace(/\n/g, "\\n")}`] : []),
    `${SEND}:send:${wire}`,
    ...(opts.draftAfter ? [`${SEND + opts.draftAfter.at}:draft:${opts.draftAfter.text}`] : []),
  ];
  return {
    "harness.scenario": "history",
    "harness.history": JSON.stringify(LONG_HISTORY),
    "harness.runDelay": "3000",
    "harness.trace": `${SEND - 200}:${200 + (opts.traceAfterSend ?? 1800)}`,
    "harness.then": steps.join(";"),
    ...(opts.transcriptWidth ? { "pipi.prefs.v1": JSON.stringify({ transcriptWidth: opts.transcriptWidth }) } : {}),
    ...(opts.measureDelay ? { "harness.throwMeasureDelay": String(opts.measureDelay) } : {}),
    ...(opts.scrollSkew ? { "harness.throwScrollSkew": String(opts.scrollSkew) } : {}),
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
  // Every correction lands while the arc is still sweeping: nothing kicks a bubble that already reads as landed.
  expect(telemetry.lateRetargets).toBe(0);
  // The landing waits on native completions, not a bridge poll: one read opens the gate, one more after the seat glide.
  expect(telemetry.gateReads).toBeLessThanOrEqual(3);
  expect(telemetry.durationMs).toBeLessThan(750);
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

  // After handoff the real bubble is the only thing on screen: it must not move,
  // and the footer slot under it must not close and reopen while the burst waits.
  const afterHandoff = row.filter((s) => s.t >= last.t);
  expect(afterHandoff.length).toBeGreaterThan(10);
  const seat = afterHandoff[0];
  let postDrift = 0;
  for (const s of afterHandoff) {
    postDrift = Math.max(postDrift, Math.abs(s.v.x - seat.v.x), Math.abs(s.v.y - seat.v.y), Math.abs((s.v.h ?? 0) - (seat.v.h ?? 0)));
  }
  const footer = samples.filter((s) => s.id === "footer" && s.v.h !== undefined);
  const opened = footer.findIndex((s) => s.v.h === 36);
  expect(opened).toBeGreaterThanOrEqual(0);
  const footerHeights = footer.slice(opened).map((s) => s.v.h);

  const result = { samples, flight, telemetry, handoffError, xBack, yOvershoot, minScrollDelta, completed320, totalScroll: total, targetHeight: telemetry.targetHeight, postDrift, footerHeights, traceEnd: samples[samples.length - 1].t, handoffAt: last.t };
  console.log(`[continuity ${rowId}] retargets=${telemetry.retargets} late=${telemetry.lateRetargets} duration=${telemetry.durationMs} yOvershoot=${yOvershoot.toFixed(2)} scrollReverse=${Math.min(0, minScrollDelta).toFixed(2)} handoff=${handoffError.toFixed(2)} postDrift=${postDrift.toFixed(2)} footerMin=${Math.min(...footerHeights)} scroll320=${(completed320 * 100).toFixed(1)}%`);
  return result;
}

function expectSharedContinuity(result: ReturnType<typeof analyzeContinuity>) {
  expect(result.handoffError).toBeLessThanOrEqual(0.25);
  expect(result.postDrift).toBeLessThanOrEqual(0.25);
  expect(Math.min(...result.footerHeights)).toBe(36);
  // The trace reaches past the burst window's 1.2s flush into the run.
  expect(result.traceEnd - result.handoffAt).toBeGreaterThanOrEqual(900);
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

async function runContinuity(text: string, opts: ContinuityOptions = {}) {
  const app = await open("./Harness.tsx", {
    width: opts.width ?? 960,
    height: opts.height ?? 680,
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
  const line1 = "第一行输入内容比较长在输入框里仍然是一行但进到气泡里面会换成两行显示完整呈现输入宽度足够".padEnd(68, "宽");
  const line2 = "第二行同样是比较长的中文内容在输入框中一行显示在气泡中需要两行显示完整呈现出输入宽度足够".padEnd(68, "宽");
  const draft = `${line1}\n${line2}\n第三行收尾`;
  const result = await runContinuity(draft, { draftBefore: draft, measureDelay: 40 });
  expectSharedContinuity(result);
  expect(result.targetHeight).toBeGreaterThan(100);
  expect(result.targetHeight).toBeLessThan(150);
}, 120000);

test("a peak-scroll phase skew in the first slot read is absorbed mid-flight, never kicked in after landing", async () => {
  // Headless reads are phase-exact; 2.5pt is the error a real machine's first
  // read carries at peak bottom-follow velocity. Confirming only once the arc
  // had landed restarted the underdamped spring from rest at ~480ms.
  const result = await runContinuity("这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅", { measureDelay: 40, scrollSkew: 2.5 });
  expectSharedContinuity(result);
  expect(result.telemetry.retargets).toBeGreaterThanOrEqual(1);
  // After the arc's overshoot apex the bubble only falls back into its seat: no second reversal.
  const tail = result.flight.filter((s) => s.t >= result.flight[0].t + 420);
  let reversals = 0;
  let direction = 0;
  for (let i = 1; i < tail.length; i++) {
    const dy = tail[i].v.y - tail[i - 1].v.y;
    if (Math.abs(dy) < 0.02) continue;
    const next = Math.sign(dy);
    if (direction !== 0 && next !== direction) reversals++;
    direction = next;
  }
  expect(reversals).toBe(0);
}, 120000);

test("typing after a send holds the burst 2.5s without collapsing the footer slot under the landed bubble", async () => {
  const result = await runContinuity("这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅", {
    measureDelay: 40,
    draftAfter: { at: 700, text: "还有一件事" },
    traceAfterSend: 3400,
  });
  expectSharedContinuity(result);
  expect(result.traceEnd - result.handoffAt).toBeGreaterThanOrEqual(2500);
}, 120000);

test("a 1280pt window's full-width stage throws and lands with the same continuity", async () => {
  const result = await runContinuity("这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅", { measureDelay: 40, width: 1280, height: 720, transcriptWidth: "full" });
  expectSharedContinuity(result);
  expect(result.telemetry.unitWidth).toBeGreaterThan(result.telemetry.targetWidth);
}, 120000);

for (const transcriptWidth of ["medium", "narrow"] as const) {
  test(`a 1440pt window's centered ${transcriptWidth} stage throws and lands with the same continuity`, async () => {
    const result = await runContinuity("这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅", { measureDelay: 40, width: 1440, height: 820, transcriptWidth });
    expectSharedContinuity(result);
  }, 120000);
}
