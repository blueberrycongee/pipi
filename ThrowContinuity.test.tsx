import { expect, open, test } from "nsh/test";

// Strict frame-continuity acceptance for a Pip send: the throw must already be
// translating when its morph first appears, never restart or fold back mid-arc,
// and the bottom-following list must glide rather than snap. Run on a full,
// bottom-pinned conversation with an artificially late slot measurement:
//
//   nsh test ThrowContinuity.test.tsx --target macos

interface Sample { t: number; id: string; v: Record<string, number> }

const LONG_HISTORY = Array.from({ length: 14 }, (_, i) => [
  { role: "user", content: `Past message ${i + 1}: checking how the thread rests at the bottom.`, timestamp: i * 10 + 1 },
  { role: "assistant", content: [{ type: "text", text: `Reply ${i + 1}: everything is lined up cleanly and ready for the next step.` }], provider: "test", model: "test", timestamp: i * 10 + 2, stopReason: "stop" },
]).flat();

const frameScale = (dt: number) => Math.min(2, Math.max(1, dt / 8.33));

function continuity(flight: Sample[]) {
  const eps = 0.002;
  let visual = -1;
  let move = -1;
  for (let i = 1; i < flight.length; i++) {
    if (visual < 0 && ["bg", "sx", "sy", "bgx"].some((k) => Math.abs((flight[i].v[k] ?? 0) - (flight[0].v[k] ?? 0)) > eps)) visual = i;
    if (move < 0 && Math.hypot(flight[i].v.x - flight[0].v.x, flight[i].v.y - flight[0].v.y) > 0.05) move = i;
    if (visual >= 0 && move >= 0) break;
  }
  // Estimate velocities over windows of at least one display frame. The native
  // host sometimes delivers a short catch-up frame beside a long one; treating
  // that pair as independent frames invents acceleration that the continuous
  // closed-form spring never had.
  const intervals = [] as { t: number; dt: number; step: number; vx: number; vy: number; speed: number }[];
  for (let i = 0; i < flight.length - 1; i++) {
    let j = i + 1;
    while (j < flight.length - 1 && flight[j].t - flight[i].t < 6) j++;
    const dt = flight[j].t - flight[i].t;
    if (dt < 2) continue;
    const dx = flight[j].v.x - flight[i].v.x;
    const dy = flight[j].v.y - flight[i].v.y;
    const step = Math.hypot(dx, dy);
    intervals.push({ t: flight[j].t, dt, step, vx: dx / dt, vy: dy / dt, speed: step / dt });
    i = j - 1;
  }
  let maxStep8 = 0, maxStepAt = 0, maxSpeed = 0;
  let maxDv8 = 0, maxDvAt = 0, maxDrop8 = 0, maxDropAt = 0;
  let maxAngle = 0, maxAngleAt = 0;
  for (const it of intervals) {
    const step8 = it.step / frameScale(it.dt);
    if (step8 > maxStep8) { maxStep8 = step8; maxStepAt = it.t; }
    maxSpeed = Math.max(maxSpeed, it.speed);
  }
  for (let i = 1; i < intervals.length; i++) {
    const a = intervals[i - 1], b = intervals[i];
    const mid = Math.max(1, (a.dt + b.dt) / 2);
    const dv = Math.hypot(b.vx - a.vx, b.vy - a.vy) / frameScale(mid);
    if (dv > maxDv8) { maxDv8 = dv; maxDvAt = b.t; }
    const drop = (a.speed - b.speed) / frameScale(mid);
    if (drop > maxDrop8) { maxDrop8 = drop; maxDropAt = b.t; }
    if (a.speed > 0.08 && b.speed > 0.08) {
      const dot = a.vx * b.vx + a.vy * b.vy;
      const angle = Math.acos(Math.max(-1, Math.min(1, dot / (a.speed * b.speed)))) * 180 / Math.PI;
      if (angle > maxAngle) { maxAngle = angle; maxAngleAt = b.t; }
    }
  }
  const first = flight[0];
  const last = flight[flight.length - 1];
  const travel = Math.max(1, Math.hypot(last.v.x - first.v.x, last.v.y - first.v.y));
  let xBack = 0, yBack = 0, stillAfterVisualMs = 0;
  for (let i = 1; i < flight.length; i++) {
    if (flight[i].v.x < flight[i - 1].v.x - 0.05) xBack += flight[i - 1].v.x - flight[i].v.x;
    if (flight[i].v.y > flight[i - 1].v.y + 0.05) yBack += flight[i].v.y - flight[i - 1].v.y;
    const dt = flight[i].t - flight[i - 1].t;
    const moved = Math.hypot(flight[i].v.x - flight[i - 1].v.x, flight[i].v.y - flight[i - 1].v.y);
    const progress = Math.hypot(flight[i].v.x - first.v.x, flight[i].v.y - first.v.y) / travel;
    if (visual >= 0 && i > visual && move >= 0 && progress < 0.9 && moved <= 0.05) stillAfterVisualMs += dt;
  }
  const visualT = visual >= 0 ? flight[visual].t : 0;
  const earlySpeeds = visual >= 0 ? intervals.filter((it) => it.t >= visualT).slice(0, 6).map((it) => Math.round(it.speed * 1000)) : [];
  const firstFast = visual >= 0 ? intervals.find((it) => it.t >= visualT && it.speed >= 0.4) : undefined;
  return {
    timeTo400Ms: firstFast ? firstFast.t - visualT : -1,
    earlySpeeds,
    translationLagMs: visual >= 0 && move >= 0 ? Math.max(0, flight[move].t - flight[visual].t) : -1,
    initialSamples: move >= 0 ? move : -1,
    stillAfterVisualMs,
    maxStep8, maxStepAt, maxSpeed,
    maxDv8, maxDvAt, maxDrop8, maxDropAt,
    maxAngle, maxAngleAt,
    xBack, yBack,
  };
}

test("a Pip send is one continuous motion: no takeoff stall, brake, corner, or scroll snap", async () => {
  const SEND = 2400;
  const text = "这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅";
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "zh-Hans-CN",
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(LONG_HISTORY),
      "harness.pace": "120",
      "harness.runDelay": "2800",
      // A real machine often returns the first bubble layout one or two frames late.
      "harness.throwMeasureDelay": "40",
      // Only the throw and scroll probes: row frame measurement would make the
      // recorder itself the busiest part of the frame.
      "harness.traceFilter": "^(throw:|list$)",
      "harness.trace": `${SEND - 200}:1200`,
      "harness.then": `${SEND}:send:${text}`,
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 30000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as Sample[];
  const tid = [...new Set(samples.filter((s) => s.id.startsWith("throw:")).map((s) => s.id))][0];
  expect(tid).toBeTruthy();
  const flight = samples.filter((s) => s.id === tid && s.v.x !== undefined && s.v.y !== undefined);
  expect(flight.length).toBeGreaterThan(20);
  const c = continuity(flight);

  const scroll = samples.filter((s) => s.id === "list" && s.v.scroll !== undefined);
  let scrollMax8 = 0, scrollMaxAt = 0;
  for (let i = 1; i < scroll.length; i++) {
    const dt = Math.max(1, scroll[i].t - scroll[i - 1].t);
    const step = Math.abs(scroll[i].v.scroll - scroll[i - 1].v.scroll) / frameScale(dt);
    if (step > scrollMax8) { scrollMax8 = step; scrollMaxAt = scroll[i].t; }
  }

  console.log(
    `[continuity] translationLag=${c.translationLagMs}ms timeTo400=${c.timeTo400Ms}ms earlySpeeds=${c.earlySpeeds.join("/")} stillAfterVisual=${c.stillAfterVisualMs}ms ` +
    `maxStep8=${c.maxStep8.toFixed(2)}pt @${c.maxStepAt} maxSpeed=${(c.maxSpeed * 1000).toFixed(0)}pt/s ` +
    `maxDv8=${(c.maxDv8 * 1000).toFixed(0)}pt/s @${c.maxDvAt} maxDrop8=${(c.maxDrop8 * 1000).toFixed(0)}pt/s @${c.maxDropAt} ` +
    `maxAngle=${c.maxAngle.toFixed(1)}° @${c.maxAngleAt} xBack=${c.xBack.toFixed(2)} yBack=${c.yBack.toFixed(2)}`,
  );
  console.log(`[scroll continuity] maxStep8=${scrollMax8.toFixed(2)}pt @${scrollMaxAt}`);

  // The morph and the translation are one motion: when the first visible morph
  // channel moves, x/y is already moving too. A parked takeoff would put one or
  // more display frames between those indexes.
  expect(c.translationLagMs).toBeLessThanOrEqual(1);
  expect(c.timeTo400Ms).toBeLessThanOrEqual(1);
  expect(c.stillAfterVisualMs).toBe(0);
  // No slingshot or foldback in either axis; no visible corner in the arc.
  expect(c.xBack).toBeLessThanOrEqual(0.75);
  expect(c.yBack).toBeLessThanOrEqual(0.75);
  expect(c.maxAngle).toBeLessThan(8);
  // These ceilings are not style tuning; they reject teleports and velocity
  // resets while leaving ample room for the spring's natural peak acceleration.
  expect(c.maxStep8).toBeLessThan(36);
  expect(c.maxDv8 * 1000).toBeLessThan(1500);
  expect(c.maxDrop8 * 1000).toBeLessThan(1500);
  // The bottom-following list may glide quickly, but never snaps a row-height
  // in one frame. The old defect moved 68–121pt; two-frame capped normalization
  // keeps a refresh-rate gap from hiding anything like that.
  expect(scrollMax8).toBeLessThan(16);

  const tele = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as { measures: number; retargets: number; frames: number; errorPt: number }[];
  expect(tele.length).toBe(1);
  expect(tele[0].frames).toBe(0);
  expect(tele[0].measures).toBeLessThanOrEqual(2);
  expect(tele[0].errorPt).toBeLessThan(1);
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
}, 120000);
