import { expect, test } from "nsh/test";
import { Animated, batch, effect, signal } from "nsh";
import { _setTouchLayoutOverrideForTest } from "../lib/layout";
import { _bubbleLagBusForProbe, pushWave, subscribeBubbleLag, useBubbleLag } from "./bubble-lag";
import { motionTraceOn } from "./motion-trace";
import { createSmsThrowSurface } from "./pip-throw";
import { Presence, presenceMotion, _lazyAnimatedAllocationsForProbe } from "./Reveal";
import { RollingText } from "./RollingText";
import { _pipCompanionEntranceAllocationsForProbe, PipBubbleView, useEditHistoryReveal } from "../views/PipPresence";
import type { PipBubbleRow } from "../views/Prose";
import { _tabPillChannelAllocationsForProbe, createTabPillChannels } from "../views/TabBar";
import {
  DURATION,
  isRowSeen,
  markRowsSeen,
  popupBlur,
  popupStyle,
  SMS_ENTRANCE_SPRING,
  useRowEntrance,
  useSmsBubbleEntrance,
} from "./motion";
import {
  COMPOSER_SURFACE,
  GLASS_CLEAR,
  GLASS_CONTROL_SURFACE,
  GLASS_PANEL_SURFACE,
  GLASS_PILL_SURFACE,
  GLASS_REGULAR,
  GLASS_SURFACE_WASH,
  POPUP,
  POPUP_TOAST,
  SCRIM,
  surfaceForOs,
} from "./styles";

/** The entrance spring, sampled off the curve the native driver runs and read as
 * the bubble's own scale: born at `bornScale`, landing at 1.
 * `side` picks which of the two iMessage entrances (the sent throw, the received
 * reply) — they are deliberately not the same spring. */
function entranceScale(side: "sent" | "received", fps = 60): { scales: number[]; peak: number; settleMs: number } {
  const { stiffness, damping, mass } = SMS_ENTRANCE_SPRING[side];
  const born = SMS_ENTRANCE_SPRING.bornScale[side];
  const scales = Animated.sampleSpring({ stiffness, damping, mass, from: 0, toValue: 1 }, fps).map(
    (v) => born + (1 - born) * v,
  );
  let settleMs = 0;
  scales.forEach((scale, i) => {
    if (Math.abs(scale - 1) > 0.005) settleMs = (i / fps) * 1000;
  });
  return { scales, peak: Math.max(...scales), settleMs };
}

test("a sent bubble is born at 70% and overshoots to ~104% as it lands", () => {
  expect(SMS_ENTRANCE_SPRING.bornScale.sent).toBe(0.7);
  const { peak, settleMs } = entranceScale("sent");
  // The reference figure is measured off the screen, so hold the peak, not the ratio.
  expect(peak).toBeGreaterThan(1.02);
  expect(peak).toBeLessThan(1.06);
  expect(Math.round(peak * 100) / 100).toBe(1.04);
  // "All of it inside 400ms."
  expect(settleMs).toBeLessThan(400);
});

test("the sent bubble is the bouncier of the two, and both rest inside 400ms", () => {
  const sent = entranceScale("sent");
  const received = entranceScale("received");
  expect(received.peak).toBeGreaterThan(0.99);
  expect(received.peak).toBeLessThan(1.01);
  expect(sent.peak - 1).toBeGreaterThan(received.peak - 1);
  expect(received.settleMs).toBeLessThan(sent.settleMs);
  expect(received.settleMs).toBeLessThan(400);
  expect(SMS_ENTRANCE_SPRING.bornScale.received).toBeLessThan(1);
});

test("an entrance springs size and place only — never width, which would re-wrap the words", () => {
  markRowsSeen([]);
  const style = useSmsBubbleEntrance(
    () => "bubble",
    () => "right",
  ) as Record<string, unknown>;
  const moves = (style.transform as Record<string, unknown>[]).map((entry) => Object.keys(entry)[0]);
  expect(moves.sort()).toEqual(["scale", "translateX", "translateY"]);
  for (const forbidden of ["width", "height", "maxWidth", "minWidth", "padding", "fontSize"]) {
    expect(forbidden in style).toBe(false);
  }
  // The bubble grows out of the corner it was thrown from, so that corner stays put.
  expect(style.transformOrigin).toBe("right bottom");
});

test("delegated SMS rows are claimed only by their bubble, not the outer row", () => {
  markRowsSeen([]);
  for (const [id, side] of [["user-live", "right"], ["reply#b0", "left"], ["reply#b1", "left"]] as const) {
    useRowEntrance(() => id, undefined, () => "delegate");
    expect(isRowSeen(id)).toBe(false);
    useSmsBubbleEntrance(() => id, () => side);
    expect(isRowSeen(id)).toBe(true);
  }
});

test("ordinary skipped rows still seed seen IDs and delegation preserves history seeds", () => {
  markRowsSeen(["history"]);
  useRowEntrance(() => "coding-prose", undefined, () => true);
  expect(isRowSeen("coding-prose")).toBe(true);
  useRowEntrance(() => "history", undefined, () => "delegate");
  expect(isRowSeen("history")).toBe(true);
});

test("composer focus stays within the 220ms state-transition budget", () => {
  expect(COMPOSER_SURFACE.split(" ")).toContain("duration-220");
  expect(COMPOSER_SURFACE.split(" ")).toContain("motion-reduce:transition-none");
});

test("macOS 26 Liquid Glass recipes thin tints over NSGlassEffectView while Windows frosts and Linux stays opaque", () => {
  expect(GLASS_REGULAR).toEqual({ glassEffect: "regular", backdropFilter: "blur(28px) saturate(180%)" });
  expect(GLASS_CLEAR).toEqual({ glassEffect: "clear", backdropFilter: "blur(32px) saturate(190%)" });
  // INV-06: SCRIM must stay a plain tint with no backdrop or glass.
  expect(SCRIM).toBe("bg-scrim");
  expect(POPUP_TOAST).toContain("bg-popover");
  expect(POPUP_TOAST).not.toMatch(/bg-popover\/\d+/);

  // macOS keeps every glass wash thinned so NSGlassEffectView's refraction and specular rim read clearly.
  const macComposer = surfaceForOs(GLASS_SURFACE_WASH.composer, "macos");
  expect(macComposer).toContain("bg-card/48");
  expect(macComposer).toContain("focus-within:bg-card/56");
  expect(macComposer).toContain("dark:bg-card/40");
  expect(macComposer).toContain("dark:focus-within:bg-card/48");

  const winComposer = surfaceForOs(GLASS_SURFACE_WASH.composer, "windows");
  expect(winComposer).toContain("bg-card/78");
  expect(winComposer).toContain("dark:bg-card/74");

  // Linux draws no backdrop filter, so every platform wash resolves to a clean opaque token.
  for (const wash of Object.values(GLASS_SURFACE_WASH)) {
    const linux = surfaceForOs(wash, "linux");
    expect(linux).not.toMatch(/\/\d+/);
  }

  expect(POPUP).toContain("corner-squircle");
  expect(GLASS_PANEL_SURFACE).toContain("rounded-2xl");
  expect(GLASS_PILL_SURFACE).toContain("rounded-full");
  expect(GLASS_CONTROL_SURFACE).toContain("border-hairline-hover");
});

test("popup entry uses the shared 120ms duration for every anchor", () => {
  for (const placement of ["top", "bottom", "left", "right"] as const) {
    for (const align of ["start", "center", "end"] as const) {
      expect(popupStyle(placement, align).transitionDuration).toBe(DURATION.instant);
      expect(popupStyle(placement, align).transitionDuration).toBe(120);
    }
  }
  expect(popupStyle().transitionDuration).toBe(120);
});

test("popup blur stays Apple-only so non-Apple backdrops never unmount", () => {
  expect(popupBlur("macos")).toBe("blur(2px)");
  expect(popupBlur("ios")).toBe("blur(2px)");
  expect(popupBlur("windows")).toBeUndefined();
  expect(popupBlur("linux")).toBeUndefined();
  expect(popupBlur("web")).toBeUndefined();
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Recycled cells must not pay for motion that never happens: a status badge that
// never lit, a settled status word, a bubble that never edited, a tab strip at
// rest. Lazy channels are created by the first real move, at the pose an eager
// one would have been born in, so a late first entrance plays exactly as before.

test("an indicator that never showed holds no native node, and its first show enters from the hidden pose", async () => {
  const shown = signal(false);
  const nodes = () => _lazyAnimatedAllocationsForProbe("presence");
  const before = nodes();

  const motion = presenceMotion(shown);
  // Mounting the component itself (as the sidebar and the tab strip do, four per
  // row) allocates nothing while it has never been shown.
  Presence({ show: false, children: null as never });
  expect(motion.mounted()).toBe(false);
  expect(nodes()).toBe(before);

  // The first show creates exactly its two channels and mounts the indicator.
  shown.set(true);
  await wait(16);
  expect(motion.mounted()).toBe(true);
  expect(nodes()).toBe(before + 2);
  expect(motion.opacity.peek()).toBeDefined();
  expect(motion.scale.peek()).toBeDefined();

  // Hiding keeps it mounted for the exit, then unmounts it; showing again reuses
  // the same channels, never creating a second pair.
  shown.set(false);
  await wait(16);
  expect(motion.mounted()).toBe(true);
  await wait(200);
  expect(motion.mounted()).toBe(false);
  shown.set(true);
  await wait(16);
  expect(motion.mounted()).toBe(true);
  expect(nodes()).toBe(before + 2);
  shown.set(false);
  await wait(200);
});

test("a settled status word keeps no glide channels; discrete mode allocates 2 and paced mode allocates 4", async () => {
  const words = signal("Thinking");
  const rowId = signal("row-a");
  const nodes = () => _lazyAnimatedAllocationsForProbe("rolling-text");
  const before = nodes();

  RollingText({ id: rowId, text: words, class: "truncate text-muted-foreground" });
  expect(nodes()).toBe(before);

  // Discrete mode never renders the outgoing `leaving` layer, so only inOpacity + inY allocate.
  words.set("Reading file.ts");
  await wait(16);
  expect(nodes()).toBe(before + 2);

  // Subsequent changes and recycled-cell snaps reuse those two channels without creating outgoing ones.
  words.set("Writing the answer");
  await wait(16);
  rowId.set("row-b");
  await wait(16);
  expect(nodes()).toBe(before + 2);

  // Paced mode renders the two-layer cross-glide, allocating all 4 channels on first commit.
  const pacedWords = signal("Step 1");
  const beforePaced = nodes();
  RollingText({ text: pacedWords, pace: true, settled: () => true, holdSettle: () => false });
  expect(nodes()).toBe(beforePaced);

  pacedWords.set("Step 2");
  await wait(16);
  expect(nodes()).toBe(beforePaced + 4);

  pacedWords.set("Step 3");
  await wait(16);
  expect(nodes()).toBe(beforePaced + 4);
});

test("a wave wakes only the settled rows it names, never an unrelated mounted row", () => {
  const surface = createSmsThrowSurface("lag-probe");
  const woke: string[] = [];
  const rows = Array.from({ length: 30 }, (_, i) => `lag-row-${i}`);
  const stops = rows.map((id) => subscribeBubbleLag(id, () => woke.push(id), surface));
  expect(_bubbleLagBusForProbe(surface).rows).toBe(30);

  // The wave's `above` list is the settled rows above the arrival, nearest first,
  // and only the first dozen ranks ever trail: the rows below stay still.
  const above = rows.slice(18).reverse();
  pushWave(above, 64, surface);
  expect([...woke].sort()).toEqual([...above].sort());
  expect(woke.some((id) => rows.slice(0, 18).includes(id))).toBe(false);
  expect(_bubbleLagBusForProbe(surface)).toMatchObject({ waves: 1, wakes: 12 });

  // A second arrival wakes the same rows again, and a glide too small to see
  // (or a wave nobody is mounted for) dispatches nothing at all.
  woke.length = 0;
  pushWave(above, 64, surface);
  expect(woke.length).toBe(above.length);
  woke.length = 0;
  pushWave(above, 2, surface);
  expect(woke).toEqual([]);
  expect(_bubbleLagBusForProbe(surface).waves).toBe(2);

  // An unmounted cell (its row left the list) is not called, and unsubscribing
  // leaves the rest of the strip intact.
  for (const stop of stops) stop();
  expect(_bubbleLagBusForProbe(surface).rows).toBe(0);
  woke.length = 0;
  pushWave(above, 64, surface);
  expect(woke).toEqual([]);
});

test("a coding conversation's rows subscribe to nothing, and a persona row wakes only for its own rank", async () => {
  const coding = createSmsThrowSurface("lag-coding");
  const persona = createSmsThrowSurface("lag-persona");

  useBubbleLag(() => "coding-row", coding, () => false);
  useBubbleLag(() => "coding-neighbour", coding, () => false);
  await wait(16);
  expect(_bubbleLagBusForProbe(coding).rows).toBe(0);
  pushWave(["coding-row"], 64, coding);
  expect(_bubbleLagBusForProbe(coding)).toMatchObject({ rows: 0, waves: 0, wakes: 0 });

  useBubbleLag(() => "persona-row", persona, () => true);
  await wait(16);
  expect(_bubbleLagBusForProbe(persona).rows).toBe(1);
  pushWave(["persona-row"], 64, persona);
  expect(_bubbleLagBusForProbe(persona)).toMatchObject({ rows: 1, waves: 1, wakes: 1 });
});

test("switching useBubbleLag participates from true to false snaps any in-flight lag back to 0", async () => {
  const surface = createSmsThrowSurface("lag-toggle");
  const participates = signal(true);
  const lag = useBubbleLag(() => "toggle-row", surface, participates);
  await wait(16);
  expect(_bubbleLagBusForProbe(surface).rows).toBe(1);

  const sets: number[] = [];
  const origSet = lag.set.bind(lag);
  lag.set = (value: number) => {
    sets.push(value);
    origSet(value);
  };

  pushWave(["toggle-row"], 64, surface);
  await wait(20);
  sets.length = 0;

  participates.set(false);
  await wait(16);

  expect(_bubbleLagBusForProbe(surface).rows).toBe(0);
  expect(sets).toContain(0);
});

test("a hundred idle status indicators hold no native animation nodes between them", () => {
  const nodes = () => _lazyAnimatedAllocationsForProbe("presence");
  const before = nodes();
  // A sidebar of a hundred settled rows, each mounting the four indicators a
  // `SessionRow` carries (or a strip of pills, same construction): every one of
  // them used to allocate its two channels eagerly, 200 native nodes for rows
  // that never showed anything.
  for (let i = 0; i < 100; i++) Presence({ show: false, testID: `idle-${i}`, children: null as never });
  expect(nodes()).toBe(before);
}, 20000);

test("an edit history that stays folded holds no reveal channels until it opens", async () => {
  const open = signal(false);
  const before = _lazyAnimatedAllocationsForProbe("edit-history-reveal");
  const reveal = useEditHistoryReveal(() => "edit-row", open);
  expect(reveal.height()).toBe(0);
  expect(reveal.style).toBeUndefined();
  expect(_lazyAnimatedAllocationsForProbe("edit-history-reveal")).toBe(before);

  // The first open creates the fade and the glide, and paints from their pose.
  open.set(true);
  await wait(16);
  expect(_lazyAnimatedAllocationsForProbe("edit-history-reveal")).toBe(before + 2);
  expect(reveal.style).toBeDefined();

  // Closing, reopening and a recycled row all reuse them: never a second pair.
  open.set(false);
  await wait(16);
  open.set(true);
  await wait(16);
  expect(_lazyAnimatedAllocationsForProbe("edit-history-reveal")).toBe(before + 2);
  expect(reveal.style).toBeDefined();
});

test("an already-open edit history mounts visible on fresh mount and on a recycled cell", async () => {
  // Fresh mount with open === true must allocate inside snapOpen(true) before style is even read.
  const beforeFresh = _lazyAnimatedAllocationsForProbe("edit-history-reveal");
  const openFresh = signal(true);
  const fresh = useEditHistoryReveal(() => "already-open-fresh", openFresh);
  await wait(16);
  expect(_lazyAnimatedAllocationsForProbe("edit-history-reveal")).toBe(beforeFresh + 2);
  expect(fresh.style).toBeDefined();
  fresh.measure(120);
  expect(fresh.height()).toBe(120);

  // Recycled cell: starts folded on row A (0 channels), then recycles onto already-open row B.
  const rowId = signal("folded-row-a");
  const openRecycled = signal(false);
  const before = _lazyAnimatedAllocationsForProbe("edit-history-reveal");
  const recycled = useEditHistoryReveal(rowId, openRecycled);
  await wait(16);
  expect(recycled.style).toBeUndefined();
  expect(_lazyAnimatedAllocationsForProbe("edit-history-reveal")).toBe(before);

  batch(() => {
    rowId.set("open-row-b");
    openRecycled.set(true);
  });
  await wait(16);
  expect(_lazyAnimatedAllocationsForProbe("edit-history-reveal")).toBe(before + 2);
  expect(recycled.style).toBeDefined();
  recycled.measure(96);
  expect(recycled.height()).toBe(96);
});

test("unmoved sibling TabPills allocate zero channels at rest and bind transform reactively on their first drag with motionTraceOn() === false", async () => {
  expect(motionTraceOn()).toBe(false);
  const before = _tabPillChannelAllocationsForProbe();
  const drag = signal<{ id: string } | null>(null);
  const settle = signal<Record<string, number> | null>(null);
  const flowing = signal(false);
  const stripActive = () => drag() !== null || settle() !== null || flowing();

  const pillA = createTabPillChannels({ id: () => "A", stripActive, dragging: () => drag()?.id === "A", tracing: false });
  const pillB = createTabPillChannels({ id: () => "B", stripActive, dragging: () => drag()?.id === "B", tracing: false });
  const pillC = createTabPillChannels({ id: () => "C", stripActive, dragging: () => drag()?.id === "C", tracing: false });

  // Strip at rest allocates 0 AnimatedValues across all pills.
  expect(_tabPillChannelAllocationsForProbe()).toBe(before);
  expect(pillA.row.moved()).toBe(false);
  expect(pillB.row.moved()).toBe(false);
  expect(pillA.liveStyle()).toBeUndefined();
  expect(pillB.liveStyle()).toBeUndefined();
  expect(pillA.liftPlateOpacity()).toBeUndefined();

  // Observe Pill B's liveStyle reactively, matching `<View style={{ width: wNow(), ...liveStyle() }}>`.
  let observedB: ReturnType<typeof pillB.liveStyle>;
  let runsB = 0;
  effect(() => {
    observedB = pillB.liveStyle();
    runsB++;
  });
  expect(observedB).toBeUndefined();

  // Start dragging Pill A: Pill B's liveStyle re-runs while Pill B is still unmoved (0 channels on B).
  drag.set({ id: "A" });
  pillA.row.lift.set(1);
  pillA.lifted.set(true);
  await wait(16);
  expect(pillA.liftPlateOpacity()).toBe(pillA.row.lift);
  expect(pillB.row.moved()).toBe(false);
  expect(observedB).toBeUndefined();
  const runsBeforeShift = runsB;

  // Pill A crosses Pill B's midpoint -> Pill B springs shift without drag()/settle()/flowing() changing.
  pillB.row.shift.set(-140);
  await wait(16);
  expect(runsB).toBeGreaterThan(runsBeforeShift);
  const transformB = observedB && "transform" in observedB ? observedB.transform : undefined;
  expect(transformB).toBeDefined();
  expect(transformB?.[0]).toEqual({ translateX: pillB.row.shift });

  // Same reactive binding when `flowing()` is already true and a previously unmoved Pill C shifts.
  drag.set(null);
  pillA.lifted.set(false);
  flowing.set(true);
  let observedC: ReturnType<typeof pillC.liveStyle>;
  effect(() => {
    observedC = pillC.liveStyle();
  });
  expect(observedC).toBeUndefined();
  pillC.row.shift.set(120);
  await wait(16);
  const transformC = observedC && "transform" in observedC ? observedC.transform : undefined;
  expect(transformC?.[0]).toEqual({ translateX: pillC.row.shift });

  pillA.stop();
  pillB.stop();
  pillC.stop();
});

test("a recycled PipBubbleView cell allocates 0 companion channels while non-tail and plays companion entrance when flipping to tail", async () => {
  markRowsSeen(["prior-row"]);
  const makeRow = (id: string, rowId: string, tail: boolean): PipBubbleRow => ({
    kind: "pip-bubble",
    id,
    rowId,
    bubbleIndex: 0,
    first: !tail,
    last: tail,
    blocks: [],
    copyText: "hello",
    fullText: "hello",
    wide: false,
    pip: { lead: !tail, tail, indent: true },
  });

  const currentRow = signal<PipBubbleRow>(makeRow("m1#b0", "m1", false));
  const before = _pipCompanionEntranceAllocationsForProbe();

  _setTouchLayoutOverrideForTest(false);
  try {
    PipBubbleView({
      get row() {
        return currentRow();
      },
    });
    await wait(16);

    // Mid-cluster bubble (`tail: false`) allocates zero companion AnimatedValues.
    expect(_pipCompanionEntranceAllocationsForProbe()).toBe(before);
    expect(isRowSeen("m1#b0#companion")).toBe(false);

    // Recycled cell transitions `tail: false -> true` onto a newly arriving tail bubble.
    currentRow.set(makeRow("m2#b1", "m2", true));
    await wait(16);
    expect(_pipCompanionEntranceAllocationsForProbe()).toBe(before + 3);
    expect(isRowSeen("m2#b1#companion")).toBe(true);

    // Transitioning back `tail: true -> false` does not allocate or mark the mid-cluster row's companion.
    currentRow.set(makeRow("m3#b0", "m3", false));
    await wait(16);
    expect(_pipCompanionEntranceAllocationsForProbe()).toBe(before + 3);
    expect(isRowSeen("m3#b0#companion")).toBe(false);

    // Transitioning `tail: false -> true` again plays the companion entrance for the new tail bubble.
    currentRow.set(makeRow("m4#b1", "m4", true));
    await wait(16);
    expect(_pipCompanionEntranceAllocationsForProbe()).toBe(before + 6);
    expect(isRowSeen("m4#b1#companion")).toBe(true);
  } finally {
    _setTouchLayoutOverrideForTest(undefined);
  }
});
