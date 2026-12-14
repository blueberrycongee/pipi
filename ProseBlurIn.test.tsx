import { expect, open, test } from "nsh/test";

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

test("desktop streaming prose mounts mist only during the active mist window, excludes tables/code/bubbles/history, preserves selection, and hides mist from a11y", async () => {
  const app = await open("./dev/ProseBlurInStage.tsx", {
    width: 820,
    height: 900,
    platform: "macos",
    colorScheme: "light",
    clock: { time: 100_000 },
  });

  // Let initial chunks fully settle before pausing the manual clock.
  await app.clock!.runFor(600);
  expect(app.count("id:prose-mist-overlay")).toBe(0);

  // Pause clock so `press` renders frame 0 (p === 0) without running the veil animation to completion.
  app.clock!.pause();
  await app.press("id:btn-stream-delta");

  // Frame 0 (p === 0): mist === 0 so no mist overlay should mount yet!
  expect(app.count("id:prose-mist-overlay")).toBe(0);

  // Advance 48ms into the active mist window (duration ~276ms -> p ≈ 0.17 < 0.55).
  await app.clock!.runFor(48);

  // Normal prose surfaces (paragraph, heading, list, blockquote) mount exactly one mist layer each.
  expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(1);
  expect(app.count("id:heading-case >> id:prose-mist-overlay")).toBe(1);
  expect(app.count("id:list-case >> id:prose-mist-overlay")).toBe(1);
  expect(app.count("id:quote-case >> id:prose-mist-overlay")).toBe(1);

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

  // Advance past VEIL_MIST_CUTOFF (55% of 276ms + 44ms wave ≈ 196ms; total ~228ms elapsed).
  await app.clock!.runFor(180);
  expect(app.count("id:prose-mist-overlay")).toBe(0);

  // Finish full fade and verify crisp layer settles to full opacity.
  await app.clock!.runFor(200);
  expect(app.count("id:prose-mist-overlay")).toBe(0);
  const settledCode = app.spanStyle("id:para-case >> text:fx");
  expect(parseAlpha(settledCode.color)).toBeGreaterThan(0.98);
  app.dispose();
});

test("dragging a selection during active mist survives mist unmount intact because the base Text never remounts", async () => {
  const app = await open("./dev/ProseBlurInStage.tsx", {
    width: 820,
    height: 900,
    platform: "macos",
    colorScheme: "light",
    clock: { time: 150_000 },
  });
  await app.clock!.runFor(600);
  app.clock!.pause();
  await app.press("id:btn-stream-delta");
  await app.clock!.runFor(32);
  expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(1);

  // Drag across the text while mist is mounted (40px drag takes ~74ms so mist is still active at drop).
  await app.drag("id:para-case >> text:/Settled prefix/ >> nth=0", { x: -40, y: 0 }, { hold: 10 });
  expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(1);
  const readProbe = () => JSON.parse(app.texts().at(-1) ?? "{}") as { text: string; clears: number };
  const beforeUnmount = readProbe();
  expect(beforeUnmount.text.length).toBeGreaterThan(0);
  expect(beforeUnmount.clears).toBe(0);

  // Advance past VEIL_MIST_CUTOFF so mist unmounts; selection must remain intact with zero clears!
  await app.clock!.runFor(240);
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
      height: 900,
      platform: "macos",
      colorScheme,
      clock: { time: 300_000 },
    });
    await app.clock!.runFor(600);
    app.clock!.pause();
    await app.press("id:btn-stream-delta");
    await app.clock!.runFor(48);
    expect(app.count("id:para-case >> id:prose-mist-overlay")).toBe(1);
    const crisp = parseAlpha(app.spanStyle("id:para-case >> text:fx >> nth=0").color);
    app.dispose();
    return crisp;
  };

  const lightCrisp = await sampleCrisp("light");
  const darkCrisp = await sampleCrisp("dark");
  expect(lightCrisp).toBeGreaterThan(0);
  expect(darkCrisp).toBeGreaterThan(lightCrisp);
});
