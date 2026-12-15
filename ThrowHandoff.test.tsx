import { expect, open, test } from "nsh/test";

// Landing-handoff stability contract for Pip's Throw + Morph: the white ink is
// already exactly scale 1 for the last stretch, the clip layer is gone before
// reveal, folded bubbles keep the same box across the swap, and even a 3pt
// off-bottom scroll is part of the landing target rather than a final jump.
//
//   nsh test ThrowHandoff.test.tsx

interface Sample {
  t: number;
  id: string;
  v: Record<string, number>;
}

interface ThrowTelemetryRow {
  id: string;
  originX: number;
  unitWidth: number;
  targetY: number;
  errorPt: number;
  durationMs: number;
  targetWidth: number;
  targetHeight: number;
  measures: number;
  gateReads: number;
  retargets: number;
  scaleAtHandoff: number;
  scaleErrorPt: number;
  verifiedErrorPt: number;
  scaleSteadyMs: number;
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

function handoffStorage(text: string, traceMs = 1500) {
  return {
    "harness.scenario": "history",
    "harness.history": JSON.stringify(LONG_HISTORY),
    "harness.runDelay": "3000",
    "harness.throwMeasureDelay": "40",
    "harness.trace": `${SEND - 200}:${traceMs}`,
    "harness.then": `${SEND}:send:${text}`,
  };
}

async function runHandoffTrace(text: string, overrides: Record<string, string> = {}) {
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    storage: { ...handoffStorage(text), ...overrides },
  });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 30000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as Sample[];
  const tele = (JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as ThrowTelemetryRow[])[0];
  expect(tele).toBeTruthy();
  return { app, samples, tele };
}

function finalShell(samples: Sample[], rowId: string) {
  const shell = samples.filter((s) => s.id === `throwshell:${rowId}` && s.v.w !== undefined && s.v.h !== undefined);
  expect(shell.length).toBeGreaterThan(0);
  return shell[shell.length - 1];
}

function expectHealthyHandoff(tele: ThrowTelemetryRow) {
  expect(tele.gateReads).toBeGreaterThan(0);
  expect(tele.errorPt).toBeLessThan(0.25);
  expect(tele.verifiedErrorPt).toBeLessThan(0.25);
  expect(tele.scaleErrorPt).toBeLessThan(0.25);
  expect(Math.abs(tele.scaleAtHandoff - 1) * tele.targetWidth).toBeLessThan(0.25);
  expect(tele.scaleAtHandoff).toBe(1);
  expect(tele.scaleSteadyMs).toBeGreaterThanOrEqual(160);
  expect(tele.clipCleared).toBe(true);
}

test("a short draft launches from full input width while gliding its ink into the bubble before the tail", async () => {
  const { app, samples, tele } = await runHandoffTrace("好呀", {
    "harness.throwMeasureDelay": "0",
    "harness.then": `${SEND - 700}:draft:好呀;${SEND}:send:`,
  });
  expectHealthyHandoff(tele);
  const root = samples.find((s) => s.id === "throw-root")!;
  const field = app.layout("id:composer-input")!;
  // Full-width iMessage capsule morph: takeoff spans the composer field rather than a compact pill.
  const launchRight = root.v.x + tele.originX + tele.unitWidth;
  expect(launchRight).toBeGreaterThan(field.x + field.width);
  const flight = samples.filter((s) => s.id === `throw:${tele.id}`);
  // Unified ink starts near the composer's left edge and glides monotonically to 0 before handoff.
  expect(flight[0].v.sx).toBeLessThan(-200);
  expect(Math.abs(flight[flight.length - 1].v.sx)).toBeLessThan(0.1);
  for (let i = 1; i < flight.length; i++) {
    expect(flight[i].v.sx + 0.05).toBeGreaterThanOrEqual(flight[i - 1].v.sx);
  }
  const firstWhite = flight.find((s) => s.v.wt > 0.25)!;
  expect(firstWhite.v.tail).toBeLessThan(0.15);
  for (const { v } of flight) expect(v.dk + v.wt).toBeGreaterThan(0.85);
}, 120000);

test("white ink is exactly scale 1 through the final landing stretch, with the clip gone and shell geometry matching", async () => {
  const { samples, tele } = await runHandoffTrace("这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅");
  expectHealthyHandoff(tele);

  const flight = samples.filter((s) => s.id === `throw:${tele.id}` && s.v.s !== undefined);
  expect(flight.length).toBeGreaterThan(8);
  const scales = flight.map((s) => s.v.s);
  expect(Math.min(...scales)).toBeGreaterThanOrEqual(0.935);
  expect(Math.min(...scales)).toBeLessThan(0.98);
  expect(Math.max(...scales)).toBeLessThanOrEqual(1);

  const last = flight[flight.length - 1];
  const finalStretch = flight.filter((s) => s.t >= last.t - 160);
  expect(finalStretch.length).toBeGreaterThanOrEqual(4);
  for (const sample of finalStretch) expect(sample.v.s).toBe(1);

  const shell = finalShell(samples, tele.id);
  expect(Math.abs(shell.v.w - tele.targetWidth)).toBeLessThanOrEqual(0.2);
  expect(Math.abs(shell.v.h - tele.targetHeight)).toBeLessThanOrEqual(0.2);
}, 120000);

test("a folded bubble keeps the exact chevron height across handoff with no deferred fold flip", async () => {
  const folded = Array.from({ length: 12 }, (_, i) => `第${i + 1}行是一段足够长的中文内容用来让气泡必须折叠显示`).join("\\n");
  const { app, samples, tele } = await runHandoffTrace(folded);
  expectHealthyHandoff(tele);
  expect(tele.targetHeight).toBeGreaterThan(150);

  const shell = finalShell(samples, tele.id);
  expect(Math.abs(shell.v.w - tele.targetWidth)).toBeLessThanOrEqual(0.2);
  expect(Math.abs(shell.v.h - tele.targetHeight)).toBeLessThanOrEqual(0.2);

  await app.waitFor("label:Expand message");
  await app.wait(160);
  const count = app.count("id:message-bubble");
  const bubble = app.layout(`id:message-bubble >> nth=${count - 1}`);
  expect(bubble).toBeTruthy();
  if (bubble) expect(Math.abs(bubble.height - tele.targetHeight)).toBeLessThanOrEqual(0.5);
}, 120000);

test("a 3pt off-bottom scroll retargets the landing instead of becoming a final jump or hitting the hard ceiling", async () => {
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    storage: handoffStorage("small scroll handoff probe", 2200),
  });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 1, { timeout: 6000 });
  await app.wait(340);
  const scrolling = app.scroll("label:Conversation", -3);
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 8000 });
  await scrolling;
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10000 });

  const tele = (JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as ThrowTelemetryRow[])[0];
  expect(tele).toBeTruthy();
  expectHealthyHandoff(tele);
  expect(tele.measures).toBeGreaterThanOrEqual(2);
  expect(tele.retargets).toBeGreaterThanOrEqual(1);
  // In this fixed 960×680 history the bottom-pinned landing is y=559 on the
  // compact 20/34pt bubble grid and true 57pt message-bar figure; the
  // deliberately small scroll must move the seat by the scroll amount, not be
  // swallowed by the retired 4pt deadband.
  expect(tele.targetY).toBeGreaterThan(559.5);
  expect(tele.targetY).toBeLessThan(564);
  expect(tele.durationMs).toBeLessThan(1600);
}, 120000);
