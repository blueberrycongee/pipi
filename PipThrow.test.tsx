import { expect, open, test, type App } from "nsh/test";

// Verifies Personal Agent (Pip SMS) bottom-follow reliability and iMessage
// CKThrowAnimationManager-style Throw + Morph send choreography:
//
// 1. Long conversation already at bottom: single send, rapid 3-message burst,
//    and Pip reply all stay 100% pinned to bottom (0 lost bottom-follow).
// 2. Scroll up -> scroll back to bottom -> send within 300ms (inside
//    INPUT_WINDOW_MS): never swallows or loses bottom-follow.
// 3. Send while scrolled up (off-bottom): smoothly returns to bottom.
// 4. Throw + Morph flight: real bubble starts at opacity 0 while floating clone
//    flies continuously from composer input origin to real bubble slot, concurrent
//    burst clones stay alive simultaneously, handoff lands within < 1pt and
//    reveals real bubble at opacity 1 with zero residual clones.
// 5. Reduced Motion and session switching cleanly skip/cancel flights; normal
//    coding sessions never launch SMS throw clones.
//
//   nsh test PipThrow.test.tsx --target macos

interface Sample {
  t: number;
  id: string;
  v: Record<string, number>;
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

async function openPip(storage: Record<string, string> = {}, opts: { reducedMotion?: boolean; clock?: Record<string, never> } = {}) {
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    reducedMotion: opts.reducedMotion ?? false,
    ...(opts.clock ? { clock: opts.clock } : {}),
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(LONG_HISTORY),
      "harness.pace": "80",
      "harness.reply": "Got all of those — everything stayed pinned right at the bottom.",
      ...storage,
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Reply 14: everything is lined up cleanly and ready for the next step.");
  return app;
}

const isPinnedAtBottom = (app: App, bubbleText: string) => {
  if (app.shows("label:Scroll to bottom")) return false;
  const bubble = app.layout(`text:${bubbleText}`);
  const composer = app.layout("id:composer-docked");
  if (!bubble || !composer) return false;
  // Newest bubble must sit visibly inside the viewport above the composer.
  return !bubble.hidden && bubble.y >= 44 && bubble.y + bubble.height <= composer.y + 4;
};

test("long Pip thread stays 100% pinned at bottom on single send, 3-message burst, and Pip reply", async () => {
  const app = await openPip();
  await app.wait(250);
  expect(app.shows("label:Scroll to bottom")).toBe(false);

  // Single send while already at bottom
  await app.type("label:Message", "Single check message");
  await app.submit("label:Message");
  await app.waitFor("text:Single check message");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
  await app.wait(350);
  expect(isPinnedAtBottom(app, "Single check message")).toBe(true);

  // Wait for reply to arrive and confirm still pinned at bottom
  await app.waitFor("text:Got all of those — everything stayed pinned right at the bottom.");
  await app.wait(350);
  expect(isPinnedAtBottom(app, "Got all of those — everything stayed pinned right at the bottom.")).toBe(true);

  // Rapid 3-message burst (no queue UI, stays pinned at bottom throughout)
  for (const msg of ["Burst alpha", "Burst beta", "Burst gamma"]) {
    await app.type("label:Message", msg);
    await app.submit("label:Message");
    await app.wait(120);
  }
  expect(app.shows("label:Remove from queue")).toBe(false);
  await app.waitFor("text:Burst gamma");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
  await app.wait(450);
  expect(isPinnedAtBottom(app, "Burst gamma")).toBe(true);
  expect(app.shows("label:Scroll to bottom")).toBe(false);
}, 120000);

test("scrolling back to bottom and sending within 300ms never loses bottom-follow, and sending from off-bottom returns to bottom", async () => {
  const app = await openPip();
  await app.wait(250);

  // 1. Scroll up into history, then scroll back down to bottom, then immediately send (<300ms)
  await app.scroll("label:Conversation", -320);
  await app.waitUntil(() => app.shows("label:Scroll to bottom"), { timeout: 3000 });
  await app.scroll("label:Conversation", 600);
  await app.wait(180);
  await app.type("label:Message", "Quick send after scroll back");
  await app.submit("label:Message");
  await app.waitFor("text:Quick send after scroll back");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
  await app.waitFor("text:Got all of those — everything stayed pinned right at the bottom.");
  await app.wait(400);
  expect(isPinnedAtBottom(app, "Quick send after scroll back")).toBe(true);
  expect(app.shows("label:Scroll to bottom")).toBe(false);

  // 2. Scroll far up (off-bottom) and send -> must return to bottom cleanly
  await app.scroll("label:Conversation", -520);
  await app.waitUntil(() => app.shows("label:Scroll to bottom"), { timeout: 3000 });
  await app.type("label:Message", "Return from history");
  await app.submit("label:Message");
  await app.waitFor("text:Return from history");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
  await app.wait(500);
  expect(isPinnedAtBottom(app, "Return from history")).toBe(true);
  expect(app.shows("label:Scroll to bottom")).toBe(false);
}, 120000);

test("Throw + Morph hides real bubble during flight, moves clone continuously from composer to target within < 1pt, and hands off cleanly", async () => {
  const SEND = 2400;
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(LONG_HISTORY),
      "harness.pace": "120",
      "harness.trace": `${SEND - 200}:1400`,
      "harness.then": `${SEND}:send:First flying bubble;${SEND + 140}:send:Second concurrent bubble;${SEND + 280}:send:Third concurrent bubble`,
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 30000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as Sample[];

  const rootSamples = samples.filter((s) => s.id === "throw-root" && s.v.x !== undefined);
  expect(rootSamples.length).toBeGreaterThan(0);
  const rootX = rootSamples[0].v.x;
  const rootY = rootSamples[0].v.y;

  const throwIds = [...new Set(samples.filter((s) => s.id.startsWith("throw:")).map((s) => s.id))];
  expect(throwIds.length).toBe(3);

  // Confirm all three clones flew concurrently at some timestamp
  const framesWithClones = new Map<number, number>();
  for (const s of samples) {
    if (s.id.startsWith("throw:")) framesWithClones.set(s.t, (framesWithClones.get(s.t) ?? 0) + 1);
  }
  const maxConcurrent = Math.max(...framesWithClones.values());
  expect(maxConcurrent).toBe(3);

  // Compositor-driven regression evidence: each flight measured its slot across
  // the bridge at most a couple of times total (the retired rAF engine measured
  // every frame — ~48 times per flight), stepped zero JS animation frames, and
  // retargeted its native springs only a handful of times.
  const tele = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as {
    id: string;
    measures: number;
    retargets: number;
    frames: number;
    durationMs: number;
    errorPt: number;
    unitWidth: number;
    targetWidth: number;
    targetHeight: number;
    scaleAtHandoff: number;
    scaleErrorPt: number;
    verifiedErrorPt: number;
    clipCleared: boolean;
  }[];
  expect(tele.length).toBe(3);
  for (const t of tele) {
    console.log(`[telemetry ${t.id}] measures=${t.measures} retargets=${t.retargets} jsFrames=${t.frames} duration=${t.durationMs}ms err=${t.errorPt}pt verified=${t.verifiedErrorPt}pt scale=${t.scaleErrorPt}pt`);
    expect(t.measures).toBeLessThanOrEqual(2);
    expect(t.frames).toBe(0);
    expect(t.retargets).toBeLessThanOrEqual(3);
    expect(t.errorPt).toBeLessThan(0.25);
    expect(t.verifiedErrorPt).toBeLessThan(0.25);
    expect(t.scaleErrorPt).toBeLessThan(0.25);
    expect(Math.abs(t.scaleAtHandoff - 1) * t.targetWidth).toBeLessThan(0.25);
    expect(t.clipCleared).toBe(true);
  }

  for (const tid of throwIds) {
    const rowId = tid.slice("throw:".length);
    const flight = samples.filter((s) => s.id === tid && s.v.x !== undefined && s.v.y !== undefined);
    expect(flight.length).toBeGreaterThanOrEqual(5);

    const first = flight[0];
    const last = flight[flight.length - 1];
    // Starts in lower-left (composer input area) and moves rightward & upward toward the right-aligned bubble slot
    expect(last.v.x).toBeGreaterThan(first.v.x + 80);
    expect(last.v.y).toBeLessThan(first.v.y - 20);
    // Blue pill morph blooms monotonically to 1. Native animation starts before
    // the next display-frame sample, so the first observed value can already be mid-bloom.
    const morph = samples.filter((s) => s.id === rowId && s.v.eo !== undefined);
    expect(morph.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < morph.length; i++) {
      expect(morph[i].v.eo + 0.002).toBeGreaterThanOrEqual(morph[i - 1].v.eo);
    }
    expect(morph[morph.length - 1].v.eo).toBeGreaterThan(0.98);

    // Compare clone's final frame position against the real bubble's exact measured coordinates at handoff
    const bubbleFrames = samples.filter((s) => s.id === rowId && s.v.x !== undefined && s.v.y !== undefined);
    const nearEnd = bubbleFrames.reduce((best, cur) =>
      Math.abs(cur.t - last.t) < Math.abs(best.t - last.t) ? cur : best,
    );
    const thrown = tele.find((item) => item.id === rowId);
    expect(thrown).toBeTruthy();
    const targetX = nearEnd.v.x - rootX + (thrown?.targetWidth ?? 0) - (thrown?.unitWidth ?? 0);
    const targetY = nearEnd.v.y - rootY + (nearEnd.v.h ?? thrown?.targetHeight ?? 0);
    const landErr = Math.hypot(last.v.x - targetX, last.v.y - targetY);
    console.log(`[throw ${rowId}] start=(${first.v.x},${first.v.y}) end=(${last.v.x},${last.v.y}) target=(${targetX.toFixed(1)},${targetY.toFixed(1)}) err=${landErr.toFixed(2)}pt frames=${flight.length}`);
    expect(landErr).toBeLessThanOrEqual(0.25);
    const scales = flight.map((sample) => sample.v.s).filter((v) => v !== undefined);
    expect(Math.abs(scales[scales.length - 1] - 1) * (thrown?.targetWidth ?? 0)).toBeLessThan(0.25);
  }

  // After flight finishes, zero clones remain and real bubbles are at full opacity 1
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
  expect(app.count("id:pip-throw-clone")).toBe(0);
  expect(app.viewStyle("text:First flying bubble")?.effectiveOpacity ?? 1).toBe(1);
  expect(app.viewStyle("text:Second concurrent bubble")?.effectiveOpacity ?? 1).toBe(1);
}, 120000);

test("medium Chinese and multi-line throws glide monotonically without a horizontal slingshot", async () => {
  const SEND = 2400;
  const medium = "这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅";
  const multi = "第一行很短\\n第二行是稍微长一点的中文内容用来折行\\n第三行收尾";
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
      "harness.trace": `${SEND - 200}:2300`,
      "harness.then": `${SEND}:send:${medium};${SEND + 1050}:send:${multi}`,
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 30000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as Sample[];

  const rootSamples = samples.filter((s) => s.id === "throw-root" && s.v.x !== undefined);
  expect(rootSamples.length).toBeGreaterThan(0);
  const rootX = rootSamples[0].v.x;
  const rootY = rootSamples[0].v.y;
  const throwIds = [...new Set(samples.filter((s) => s.id.startsWith("throw:")).map((s) => s.id))];
  expect(throwIds.length).toBe(2);

  const tele = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as {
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
  }[];
  expect(tele.length).toBe(2);
  for (const t of tele) {
    expect(t.measures).toBeLessThanOrEqual(2);
    expect(t.frames).toBe(0);
    expect(t.retargets).toBeLessThanOrEqual(2);
    expect(t.errorPt).toBeLessThan(0.25);
    expect(t.verifiedErrorPt).toBeLessThan(0.25);
    expect(t.scaleErrorPt).toBeLessThan(0.25);
    expect(Math.abs(t.scaleAtHandoff - 1) * t.targetWidth).toBeLessThan(0.25);
    expect(t.clipCleared).toBe(true);
  }

  for (const [index, tid] of throwIds.entries()) {
    const rowId = tid.slice("throw:".length);
    const flight = samples.filter((s) => s.id === tid && s.v.x !== undefined && s.v.y !== undefined);
    expect(flight.length).toBeGreaterThanOrEqual(5);
    const first = flight[0];
    const last = flight[flight.length - 1];
    const bubbleFrames = samples.filter((s) => s.id === rowId && s.v.x !== undefined && s.v.y !== undefined);
    const nearEnd = bubbleFrames.reduce((best, cur) =>
      Math.abs(cur.t - last.t) < Math.abs(best.t - last.t) ? cur : best,
    );
    const thrown = tele.find((item) => item.id === rowId);
    expect(thrown).toBeTruthy();
    const targetX = nearEnd.v.x - rootX + (thrown?.targetWidth ?? 0) - (thrown?.unitWidth ?? 0);
    const targetY = nearEnd.v.y - rootY + (nearEnd.v.h ?? thrown?.targetHeight ?? 0);
    const landErr = Math.hypot(last.v.x - targetX, last.v.y - targetY);
    console.log(`[medium throw ${rowId}] start=(${first.v.x},${first.v.y}) end=(${last.v.x},${last.v.y}) target=(${targetX.toFixed(1)},${targetY.toFixed(1)}) err=${landErr.toFixed(2)}pt`);

    // The regression this guards: a medium-width bubble must never be flung past
    // its right-aligned seat and snapped back. Allow only the spring's sub-pixel
    // residual (well under the 4pt visible-overshoot ceiling); otherwise x is
    // nondecreasing from the composer to the seat.
    for (const sample of flight) {
      expect(sample.v.x).toBeLessThanOrEqual(targetX + 4);
    }
    let xBack = 0;
    let yBack = 0;
    for (let i = 1; i < flight.length; i++) {
      if (flight[i].v.x < flight[i - 1].v.x) xBack += flight[i - 1].v.x - flight[i].v.x;
      if (flight[i].v.y > flight[i - 1].v.y) yBack += flight[i].v.y - flight[i - 1].v.y;
    }
    expect(xBack).toBeLessThanOrEqual(2.5);
    expect(yBack).toBeLessThanOrEqual(4.5);
    expect(landErr).toBeLessThanOrEqual(0.25);

    // One uniform right-bottom-anchored scale channel: no liquid scaleX/scaleY
    // deformation and no separately blooming background width.
    const scales = flight.map((sample) => sample.v.s).filter((v) => v !== undefined);
    expect(scales.length).toBeGreaterThan(3);
    expect(Math.min(...scales)).toBeGreaterThanOrEqual(0.835);
    expect(Math.max(...scales)).toBeLessThanOrEqual(1.01);
    expect(Math.abs(scales[scales.length - 1] - 1) * (thrown?.targetWidth ?? 0)).toBeLessThan(0.25);
  }

  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
}, 120000);

test("Throw handoff never exposes a blank or double-drawn bubble frame", async () => {
  const SEND = 2400;
  const text = "Atomic handoff visibility probe";
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(LONG_HISTORY),
      "harness.pace": "120",
      "harness.then": `${SEND}:send:${text}`,
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Reply 14: everything is lined up cleanly and ready for the next step.");
  const bubbleIndex = app.count("id:message-bubble");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 1, { timeout: 6000 });

  let blankFrames = 0;
  let doubleDrawnFrames = 0;
  let revealed = false;
  for (let i = 0; i < 250; i++) {
    const clones = app.count("id:pip-throw-clone");
    const bubble = app.viewStyle(`id:message-bubble >> nth=${bubbleIndex}`);
    const realOpacity = bubble?.opacity ?? bubble?.effectiveOpacity ?? 0;
    if (clones === 0 && realOpacity < 1) blankFrames++;
    if (clones > 0 && realOpacity > 0) doubleDrawnFrames++;
    if (clones === 0 && realOpacity === 1) {
      revealed = true;
      break;
    }
    await app.wait(4);
  }
  expect(blankFrames).toBe(0);
  expect(doubleDrawnFrames).toBe(0);
  expect(revealed).toBe(true);
}, 120000);

test("Reduced Motion skips Throw + Morph, session switch cancels in-flight clones, and coding sessions never throw", async () => {
  // 1. Reduced Motion: zero clones, immediate full opacity
  const reducedApp = await openPip({}, { reducedMotion: true, clock: {} });
  await reducedApp.type("label:Message", "Instant reduced motion send");
  await reducedApp.submit("label:Message");
  await reducedApp.waitFor("text:Instant reduced motion send");
  expect(reducedApp.count("id:pip-throw-clone")).toBe(0);
  expect(reducedApp.viewStyle("text:Instant reduced motion send")?.effectiveOpacity ?? 1).toBe(1);

  // 2. Normal motion: trigger send via harness.then (no submit quiet-wait) so we catch
  //    the clone live mid-air, verify real bubble opacity === 0, and cancel via session switch.
  const SEND = 6000;
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(LONG_HISTORY),
      "harness.pace": "120",
      "harness.then": `${SEND}:send:Mid-flight check`,
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Reply 14: everything is lined up cleanly and ready for the next step.");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 1, { timeout: 6000 });
  expect(app.count("id:pip-throw-clone")).toBe(1);
  const bubbleCount = app.count("id:message-bubble");
  const lastBubbleStyle = app.viewStyle(`id:message-bubble >> nth=${bubbleCount - 1}`);
  expect(lastBubbleStyle?.opacity).toBe(0);

  // Switch away to a normal coding session mid-flight -> clone cancels immediately
  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");
  expect(app.count("id:pip-throw-clone")).toBe(0);

  // Coding session send never launches a Pip throw clone
  await app.type("label:Message", "Ordinary coding prompt");
  await app.submit("label:Message");
  expect(app.count("id:pip-throw-clone")).toBe(0);
}, 120000);

test("first and sparse top-of-thread short bubbles use in-place bubble entrance instead of slow cross-screen Throw", async () => {
  const SEND = 2000;
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "stream",
      "harness.pace": "120",
      "harness.runDelay": "2600",
      "harness.throwTelemetryLive": "1",
      "harness.trace": `${SEND - 200}:1400`,
      "harness.then": `${SEND}:send:hi;${SEND + 300}:send:second top bubble`,
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 30000 });

  const samples = JSON.parse(app.storage()["harness.traceOut"]) as Sample[];
  // Neither the 1st message nor the 2nd top-of-viewport short bubble should launch a slow cross-screen throw clone.
  expect(samples.some((s) => s.id.startsWith("throw:"))).toBe(false);
  const tele = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as unknown[];
  expect(tele.length).toBe(0);

  // Both bubbles entered via `useSmsBubbleEntrance` (spring pop-in `es`/`ey` + monotonic `eo` -> 1) and settled visibly.
  const enteredIds = [...new Set(samples.filter((s) => /^u\d+$/.test(s.id) && s.v.es !== undefined).map((s) => s.id))];
  expect(enteredIds.length).toBe(2);
  for (const id of enteredIds) {
    const frames = samples.filter((s) => s.id === id && s.v.eo !== undefined);
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames[frames.length - 1].v.eo).toBeGreaterThan(0.98);
  }
  expect(app.count("id:pip-throw-clone")).toBe(0);
  expect(app.viewStyle("text:hi")?.effectiveOpacity ?? 1).toBe(1);
  expect(app.viewStyle("text:second top bubble")?.effectiveOpacity ?? 1).toBe(1);
}, 120000);

const VERY_LONG_HISTORY = Array.from({ length: 40 }, (_, i) => [
  { role: "user", content: `Deep history prompt ${i + 1}: reviewing earlier context far above the latest turn.`, timestamp: i * 10 + 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: `Deep history reply ${i + 1}: recording detailed notes so the transcript spans several viewports cleanly.` }],
    provider: "test",
    model: "test",
    timestamp: i * 10 + 2,
    stopReason: "stop",
  },
]).flat();

test("sending after scrolling very far up in a long Pip thread skips Throw, returns cleanly to the very bottom, and resumes Throw on bottom sends", async () => {
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(VERY_LONG_HISTORY),
      "harness.pace": "80",
      "harness.throwTelemetryLive": "1",
      "harness.reply": "Arrived right at the very bottom after returning from deep history.",
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Deep history reply 40: recording detailed notes so the transcript spans several viewports cleanly.");
  await app.wait(250);
  expect(app.shows("label:Scroll to bottom")).toBe(false);

  // Scroll very far up into deep history (thousands of pt off-bottom, virtualizing out the bottom rows & footer).
  for (let i = 0; i < 6; i++) {
    await app.scroll("label:Conversation", -600);
  }
  await app.waitUntil(() => app.shows("label:Scroll to bottom"), { timeout: 3000 });
  // Reading history alone never yanks back to the bottom.
  await app.wait(350);
  expect(app.shows("label:Scroll to bottom")).toBe(true);
  expect(isPinnedAtBottom(app, "Deep history reply 40: recording detailed notes so the transcript spans several viewports cleanly.")).toBe(false);

  // Sending while scrolled far up must skip Throw + Morph and crisply scroll all the way to the bottom.
  await app.type("label:Message", "Far up send returns crisply");
  await app.submit("label:Message");
  await app.waitFor("text:Far up send returns crisply", { timeout: 10000 });
  await app.waitFor("text:Arrived right at the very bottom after returning from deep history.", { timeout: 15000 });
  await app.waitUntil(() => !app.shows("label:Scroll to bottom"), { timeout: 5000 });
  await app.wait(450);

  expect(app.shows("label:Scroll to bottom")).toBe(false);
  expect(isPinnedAtBottom(app, "Far up send returns crisply")).toBe(true);
  expect(isPinnedAtBottom(app, "Arrived right at the very bottom after returning from deep history.")).toBe(true);
  const teleAfterHistorySend = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as unknown[];
  expect(teleAfterHistorySend.length).toBe(0);

  // Now back at the bottom, a normal short-hop send resumes Throw + Morph with sub-pixel accuracy.
  await app.type("label:Message", "Bottom hop throws again");
  await app.submit("label:Message");
  await app.waitUntil(() => {
    const rows = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as { errorPt: number }[];
    return rows.length >= 1;
  }, { timeout: 10000 });
  const teleAfterBottomSend = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as { errorPt: number; verifiedErrorPt: number }[];
  expect(teleAfterBottomSend.length).toBe(1);
  expect(teleAfterBottomSend[0].errorPt).toBeLessThan(0.25);
  expect(teleAfterBottomSend[0].verifiedErrorPt).toBeLessThan(0.25);
  expect(isPinnedAtBottom(app, "Bottom hop throws again")).toBe(true);
}, 120000);
