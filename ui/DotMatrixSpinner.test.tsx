import { signal } from "nsh";
import type { AnimatedValue } from "nsh";
import { expect, open, test } from "nsh/test";
import { _setDotMatrixSpinnerProbe, DotMatrixSpinner } from "./DotMatrixSpinner";
import { LayerActive } from "./motion";

test("DotMatrixSpinner renders 8 native GPU dot views with zero Canvas and 12 fps step cadence", async () => {
  const compiled = DotMatrixSpinner.toString();
  expect(compiled).not.toContain("Canvas");
  expect(compiled).toMatch(/frameRate:\s*12/);

  const app = await open("../dev/ForegroundGatingStage.tsx", {
    width: 320,
    height: 180,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });
  expect(app.count("id:dot-matrix-spinner-dot")).toBe(8);

  const readings: string[] = [];
  for (let i = 0; i < 5; i++) {
    await app.wait(110);
    const line = app.texts().find((text) => text.startsWith("S:")) ?? "";
    const match = /spinner=([0-9.-]+)/.exec(line);
    if (match) readings.push(match[1]);
  }
  expect(new Set(readings).size).toBeGreaterThan(1);
});

test("DotMatrixSpinner exposes phase via _setDotMatrixSpinnerProbe and freezes cleanly on layer inactivity and reduced motion", async () => {
  let probed: AnimatedValue | undefined;
  let stops = 0;
  const sets: number[] = [];
  _setDotMatrixSpinnerProbe((phase) => {
    probed = phase;
    const origStop = phase.stop.bind(phase);
    phase.stop = (() => {
      stops++;
      return origStop();
    }) as typeof phase.stop;
    const origSet = phase.set.bind(phase);
    phase.set = ((v: number) => {
      sets.push(v);
      return origSet(v);
    }) as typeof phase.set;
  });
  try {
    const mounted = signal(true);
    const active = signal(true);
    <If when={mounted()}>
      <LayerActive.Provider value={active}>
        <DotMatrixSpinner size={14} />
      </LayerActive.Provider>
    </If>;
    expect(probed).toBeDefined();
    expect(sets).toContain(0);

    const stopsBefore = stops;
    sets.length = 0;
    // Hiding the layer stops the animation and snaps phase back to 0.
    active.set(false);
    expect(stops).toBeGreaterThan(stopsBefore);
    expect(sets).toContain(0);

    mounted.set(false);
  } finally {
    _setDotMatrixSpinnerProbe(null);
  }

  // Reduced motion holds phase at 0 while keeping all 8 dots rendered.
  const reduced = await open("../dev/ForegroundGatingStage.tsx", {
    width: 320,
    height: 180,
    platform: "macos",
    locale: "en-US",
    clock: {},
    reducedMotion: true,
  });
  expect(reduced.count("id:dot-matrix-spinner-dot")).toBe(8);
  await reduced.wait(500);
  const sampleLine = reduced.texts().find((text) => text.startsWith("S:")) ?? "";
  expect(sampleLine).toContain("spinner=0.000");
});
