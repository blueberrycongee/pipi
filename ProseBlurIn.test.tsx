import { expect, open, test } from "nsh/test";
import { veilMistOverlayStyle } from "./views/Prose";

function parseAlpha(color: string | null | undefined): number {
  if (!color) return 0;
  const trimmed = color.trim();
  const rgba = /^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(trimmed);
  if (rgba) return rgba[1] !== undefined ? Number(rgba[1]) : 1;
  if (trimmed.startsWith("#")) {
    if (trimmed.length === 9) return parseInt(trimmed.slice(7, 9), 16) / 255;
    if (trimmed.length === 7 || trimmed.length === 4) return 1;
  }
  return 0;
}

test("veilMistOverlayStyle removes blur filter and hides opacity when idle, and restores both when active", () => {
  const idle = veilMistOverlayStyle(false);
  const active = veilMistOverlayStyle(true);
  expect(idle.opacity).toBe(0);
  expect(idle.filter).toBeUndefined();
  expect(active.opacity).toBe(1);
  expect(typeof active.filter).toBe("string");
  expect(active.filter).toMatch(/^blur\(/);
});

test("desktop streaming prose keeps mist mounted while streaming, activates only during the mist window, unmounts cleanly on stream end, excludes tables/code/bubbles/history, and hides mist from a11y", async () => {
  const app = await open("./dev/ProseBlurInStage.tsx", {
    width: 820,
    height: 1200,
    platform: "macos",
    colorScheme: "light",
    clock: { time: 100_000 },
  });

  // Let initial chunks settle while streaming remains active: keep-alive overlays stay mounted at opacity 0.
  await app.clock!.runFor(600);
  for (const id of ["para-case", "heading-case", "list-case", "quote-case"]) {
    expect(app.count(`id:${id} >> id:prose-mist-overlay`)).toBe(1);
    expect(app.viewStyle(`id:${id} >> id:prose-mist-overlay`)?.opacity).toBe(0);
  }

  // Pause clock so `press` renders frame 0 (p === 0) without running the veil animation to completion.
  app.clock!.pause();
  await app.press("id:btn-stream-delta");

  // Frame 0 (p === 0): mist === 0 so keep-alive overlay remains idle (opacity 0, no active blur).
  for (const id of ["para-case", "heading-case", "list-case", "quote-case"]) {
    expect(app.count(`id:${id} >> id:prose-mist-overlay`)).toBe(1);
    expect(app.viewStyle(`id:${id} >> id:prose-mist-overlay`)?.opacity).toBe(0);
  }

  // Advance 48ms into the active mist window (duration ~276ms -> p ≈ 0.17 < 0.55).
  await app.clock!.runFor(48);

  // Normal prose surfaces (paragraph, heading, list, blockquote) activate their mounted mist layer.
  for (const id of ["para-case", "heading-case", "list-case", "quote-case"]) {
    expect(app.count(`id:${id} >> id:prose-mist-overlay`)).toBe(1);
    expect(app.viewStyle(`id:${id} >> id:prose-mist-overlay`)?.opacity).toBe(1);
  }

  // Excluded surfaces MUST remain strictly single-layer (zero mist overlay).
  expect(app.count("id:table-case >> id:prose-mist-overlay")).toBe(0);
  expect(app.count("id:code-case >> id:prose-mist-overlay")).toBe(0);
  expect(app.count("id:bubble-case >> id:prose-mist-overlay")).toBe(0);
  expect(app.count("id:pip-bubble-case >> id:prose-mist-overlay")).toBe(0);
  expect(app.count("id:history-case >> id:prose-mist-overlay")).toBe(0);

  // Accessibility tree exposes the heading ONCE (mist overlay is hidden and carries no header role).
  const headingA11y = app.accessibility("id:heading-case");
  const collectHeaders = (node: typeof headingA11y): number => {
    if (!node) return 0;
    return (node.role === "header" ? 1 : 0) + node.children.reduce((sum, c) => sum + collectHeaders(c), 0);
  };
  expect(collectHeaders(headingA11y)).toBe(1);

  // Crisp inline-code foreground uses `split.crisp`, while its capsule background uses `split.target`
  // (strictly greater alpha than crisp fg during the mist phase).
  const crispCode = app.spanStyle("id:para-case >> text:fx >> nth=0");
  const crispAlpha = parseAlpha(crispCode.color);
  const bgAlpha = parseAlpha(crispCode.backgroundColor);
  expect(crispAlpha).toBeGreaterThan(0);
  expect(bgAlpha).toBeGreaterThan(crispAlpha);

  // Advance past VEIL_MIST_CUTOFF (55% of 276ms + 44ms wave ≈ 196ms; total ~228ms elapsed) while still streaming:
  // overlay drops back to opacity 0 without unmounting.
  await app.clock!.runFor(180);
  for (const id of ["para-case", "heading-case", "list-case", "quote-case"]) {
    expect(app.count(`id:${id} >> id:prose-mist-overlay`)).toBe(1);
    expect(app.viewStyle(`id:${id} >> id:prose-mist-overlay`)?.opacity).toBe(0);
  }

  // Finish streaming and let chunks settle: every mist overlay MUST completely unmount (zero residuals).
  await app.press("id:btn-stream-end");
  await app.clock!.runFor(200);
  expect(app.count("id:prose-mist-overlay")).toBe(0);
  const settledCode = app.spanStyle("id:para-case >> text:fx");
  expect(parseAlpha(settledCode.color)).toBeGreaterThan(0.98);
  app.dispose();
});

test("streaming pauses (useMist true -> false -> true) keep prose-mist-overlay mounted with zero remounts and unmount cleanly after stream end", async () => {
  const app = await open("./dev/ProseBlurInStage.tsx", {
    width: 820,
    height: 1200,
    platform: "macos",
    colorScheme: "light",
    clock: { time: 120_000 },
  });

  await app.clock!.runFor(600);
  app.clock!.pause();

  const overlaySel = "id:para-case >> id:prose-mist-overlay";
  expect(app.count(overlaySel)).toBe(1);
  expect(app.viewStyle(overlaySel)?.opacity).toBe(0);

  // Delta 1 -> active mist -> pause past VEIL_MIST_CUTOFF and full settle (320ms+).
  await app.press("id:btn-stream-delta");
  let delta1ActiveFrames = 0;
  let delta1IdleAfterActive = 0;
  for (let i = 0; i < 24; i++) {
    await app.clock!.runFor(16);
    expect(app.count(overlaySel)).toBe(1);
    const op = app.viewStyle(overlaySel)?.opacity ?? -1;
    if (op === 1) delta1ActiveFrames++;
    else if (delta1ActiveFrames > 0 && op === 0) delta1IdleAfterActive++;
  }
  expect(delta1ActiveFrames).toBeGreaterThan(0);
  expect(delta1IdleAfterActive).toBeGreaterThan(0);

  // Delta 2 arrives after a long streaming pause: overlay re-activates with zero unmount/remount.
  await app.press("id:btn-stream-delta-2");
  expect(app.count(overlaySel)).toBe(1);
  let delta2ActiveFrames = 0;
  for (let i = 0; i < 4; i++) {
    await app.clock!.runFor(16);
    expect(app.count(overlaySel)).toBe(1);
    if (app.viewStyle(overlaySel)?.opacity === 1) delta2ActiveFrames++;
  }
  expect(delta2ActiveFrames).toBeGreaterThan(0);

  // Ending the stream mid-mist keeps the overlay until the final chunk settles, then completely unmounts it.
  await app.press("id:btn-stream-end");
  expect(app.count(overlaySel)).toBe(1);
  await app.clock!.runFor(400);
  expect(app.count("id:prose-mist-overlay")).toBe(0);
  app.dispose();
});

test("long streaming blocks exceeding VEIL_MIST_MAX_BLOCK_CHARS degrade smoothly to single-layer fade with zero mist overlays", async () => {
  const app = await open("./dev/ProseBlurInStage.tsx", {
    width: 820,
    height: 1200,
    platform: "macos",
    colorScheme: "light",
    clock: { time: 140_000 },
  });

  await app.clock!.runFor(600);
  app.clock!.pause();

  // Blocks already above VEIL_MIST_MAX_BLOCK_CHARS never mount a mist overlay.
  expect(app.count("id:long-para-case >> id:prose-mist-overlay")).toBe(0);
  expect(app.count("id:long-list-case >> id:prose-mist-overlay")).toBe(0);
  // A paragraph still under the threshold mounts its keep-alive mist overlay.
  expect(app.count("id:crossing-para-case >> id:prose-mist-overlay")).toBe(1);

  await app.press("id:btn-stream-delta");
  await app.clock!.runFor(48);

  // Long paragraph & list item stay strictly single-layer with zero mist overlays.
  expect(app.count("id:long-para-case >> id:prose-mist-overlay")).toBe(0);
  expect(app.count("id:long-list-case >> id:prose-mist-overlay")).toBe(0);
  // Crossing paragraph immediately sheds its mist overlay once its length exceeds VEIL_MIST_MAX_BLOCK_CHARS.
  expect(app.count("id:crossing-para-case >> id:prose-mist-overlay")).toBe(0);

  // Single-layer fade still runs smoothly on the long paragraph: fg and bg share the same cubic ease-out target alpha.
  const fadingCode = app.spanStyle("id:long-para-case >> text:long_fx");
  const fgAlpha = parseAlpha(fadingCode.color);
  const bgAlpha = parseAlpha(fadingCode.backgroundColor);
  expect(fgAlpha).toBeGreaterThan(0);
  expect(fgAlpha).toBeLessThan(0.95);
  expect(Math.abs(fgAlpha - bgAlpha)).toBeLessThan(0.05);

  await app.clock!.runFor(400);
  const settledLongCode = app.spanStyle("id:long-para-case >> text:long_fx");
  expect(parseAlpha(settledLongCode.color)).toBeGreaterThan(0.98);
  expect(app.count("id:long-para-case >> id:prose-mist-overlay")).toBe(0);
  app.dispose();
});

test("dragging a selection during active mist survives both streaming pause and stream-end mist unmount intact because the base Text never remounts", async () => {
  const app = await open("./dev/ProseBlurInStage.tsx", {
    width: 820,
    height: 1200,
    platform: "macos",
    colorScheme: "light",
    clock: { time: 150_000 },
  });
  await app.clock!.runFor(600);
  app.clock!.pause();
  await app.press("id:btn-stream-delta-auto-end");
  await app.clock!.runFor(32);
  expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(1);
  expect(app.viewStyle("id:para-case >> id:prose-mist-overlay")?.opacity).toBe(1);

  // Drag across the text while mist is active (40px drag takes ~74ms so mist is still active at drop).
  await app.drag("id:para-case >> text:/Settled prefix/ >> nth=0", { x: -40, y: 0 }, { hold: 10 });
  expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(1);
  const readProbe = () => JSON.parse(app.texts().at(-1) ?? "{}") as { text: string; clears: number };
  const beforeUnmount = readProbe();
  expect(beforeUnmount.text.length).toBeGreaterThan(0);
  expect(beforeUnmount.clears).toBe(0);

  // Advance past VEIL_MIST_CUTOFF during streaming pause (before auto-end at 360ms): mist idles at opacity 0, selection stays intact.
  await app.clock!.runFor(200);
  expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(1);
  expect(app.viewStyle("id:para-case >> id:prose-mist-overlay")?.opacity).toBe(0);
  const duringPause = readProbe();
  expect(duringPause.text).toBe(beforeUnmount.text);
  expect(duringPause.clears).toBe(0);

  // Advance past async stream-end (360ms) so mist unmounts completely without any pointer click; selection must remain intact with zero clears!
  await app.clock!.runFor(200);
  expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(0);
  const afterUnmount = readProbe();
  expect(afterUnmount.text).toBe(beforeUnmount.text);
  expect(afterUnmount.clears).toBe(0);
  app.dispose();
});

test("iOS, Android, and reducedMotion explicitly degrade to single-layer with zero mist overlays", async () => {
  for (const cfg of [
    { platform: "ios" as const, reducedMotion: false },
    { platform: "android" as const, reducedMotion: false },
    { platform: "macos" as const, reducedMotion: true },
  ]) {
    const app = await open("./dev/ProseBlurInStage.tsx", {
      width: 420,
      height: 840,
      platform: cfg.platform,
      reducedMotion: cfg.reducedMotion,
      colorScheme: "light",
      clock: { time: 200_000 },
    });
    await app.clock!.runFor(600);
    app.clock!.pause();
    await app.press("id:btn-stream-delta");
    await app.clock!.runFor(48);
    expect(app.count("id:prose-mist-overlay")).toBe(0);
    await app.clock!.runFor(60);
    expect(app.count("id:prose-mist-overlay")).toBe(0);
    app.dispose();
  }
});

test("dark mode runs blur-in with calmer mist weight and higher crisp contribution than light mode", async () => {
  const sampleCrisp = async (colorScheme: "light" | "dark") => {
    const app = await open("./dev/ProseBlurInStage.tsx", {
      width: 820,
      height: 1200,
      platform: "macos",
      colorScheme,
      clock: { time: 300_000 },
    });
    await app.clock!.runFor(600);
    app.clock!.pause();
    await app.press("id:btn-stream-delta");
    await app.clock!.runFor(48);
    expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(1);
    expect(app.viewStyle("id:para-case >> id:prose-mist-overlay")?.opacity).toBe(1);
    const crisp = parseAlpha(app.spanStyle("id:para-case >> text:fx >> nth=0").color);
    app.dispose();
    return crisp;
  };

  const lightCrisp = await sampleCrisp("light");
  const darkCrisp = await sampleCrisp("dark");
  expect(lightCrisp).toBeGreaterThan(0);
  expect(darkCrisp).toBeGreaterThan(lightCrisp);
});
