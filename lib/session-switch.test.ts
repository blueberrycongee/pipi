import { expect, test } from "nsh/test";
import {
  countOpacityValleys,
  derivePresentation,
  finishCurtainPhase,
  HIDDEN_CODING_SURFACE_EVICT_MS,
  HIDDEN_SURFACE_EVICT_MS,
  KEEP_ALIVE_CODING_LIMIT,
  KEEP_ALIVE_PARKED_ROW_BUDGET,
  KEEP_ALIVE_PERSONA_LIMIT,
  selectSurfaceEvictions,
  transitionCurtain,
  type CurtainPhase,
  type PresentationInput,
} from "./session-switch";

type PersonaStub = { id: string; title: string };

const personaA: PersonaStub = { id: "s_alpha", title: "Alpha" };
const personaB: PersonaStub = { id: "s_beta", title: "Beta" };

function baseInput(overrides: Partial<PresentationInput<PersonaStub>> = {}): PresentationInput<PersonaStub> {
  return {
    settledScreen: "transcript",
    curtain: "steady",
    leaving: false,
    snapPending: false,
    coldTargetPending: false,
    heroLayout: true,
    presentedSurface: {
      key: 1,
      persona: true,
      daemonId: personaA.id,
      personaSession: personaA,
      personaName: personaA.title,
      working: false,
    },
    targetPersona: true,
    targetPersonaSession: personaA,
    targetPersonaName: personaA.title,
    targetWorking: false,
    heldWelcomePersona: false,
    heldWelcomePersonaSession: undefined,
    heldWelcomePersonaName: "Pip",
    ...overrides,
  };
}

test("warm switch between two Super Agents keeps reading shell mounted and holds outgoing identity until atomic commit", () => {
  // Phase 1: snapPending (local disk read < 250ms) — never drops to waiting, never unmounts PersonaHeader, never flashes B's working state.
  const duringSnap = derivePresentation(
    baseInput({
      snapPending: true,
      targetPersona: true,
      targetPersonaSession: personaB,
      targetPersonaName: personaB.title,
      targetWorking: true,
    }),
  );
  expect(duringSnap.stage).toBe("transcript");
  expect(duringSnap.readingShell).toBe(true);
  expect(duringSnap.holdingOutgoing).toBe(true);
  expect(duringSnap.surfacePresented).toBe(true);
  expect(duringSnap.persona).toBe(true);
  expect(duringSnap.personaSession).toBe(personaA);
  expect(duringSnap.personaName).toBe("Alpha");
  expect(duringSnap.working).toBe(false);
  expect(duringSnap.hero).toBe(false);
  expect(duringSnap.waitingOverlay).toBe(false);

  // Phase 2: coldTargetPending (surface B measuring off-stage for 1-2 frames) — still atomic on A.
  const duringColdSettle = derivePresentation(
    baseInput({
      coldTargetPending: true,
      targetPersona: true,
      targetPersonaSession: personaB,
      targetPersonaName: personaB.title,
      targetWorking: true,
    }),
  );
  expect(duringColdSettle.readingShell).toBe(true);
  expect(duringColdSettle.holdingOutgoing).toBe(true);
  expect(duringColdSettle.personaSession).toBe(personaA);
  expect(duringColdSettle.working).toBe(false);
  expect(duringColdSettle.waitingOverlay).toBe(false);

  // Phase 3: atomic commit — presentedSurface flips to B in the same batch; header + list + composer align on B.
  const committed = derivePresentation(
    baseInput({
      presentedSurface: {
        key: 2,
        persona: true,
        daemonId: personaB.id,
        personaSession: personaB,
        personaName: personaB.title,
        working: true,
      },
      targetPersona: true,
      targetPersonaSession: personaB,
      targetPersonaName: personaB.title,
      targetWorking: true,
    }),
  );
  expect(committed.readingShell).toBe(true);
  expect(committed.holdingOutgoing).toBe(false);
  expect(committed.personaSession).toBe(personaB);
  expect(committed.personaName).toBe("Beta");
  expect(committed.working).toBe(true);
  expect(committed.hero).toBe(false);
});

test("slow switch past 250ms keeps shell mounted, switches header to target only once veiled, and never double-flashes curtain", () => {
  let curtain: CurtainPhase = "steady";

  // t = 0..250ms: warm grace (leaving = false) -> curtain stays steady.
  expect(transitionCurtain(curtain, { leaving: false, targetCommitted: false, reducedMotion: false })).toEqual({
    kind: "none",
    phase: "steady",
  });

  // t = 250ms: patience expires (leaving = true) -> monotonic dim 1 -> 0.
  const dim = transitionCurtain(curtain, { leaving: true, targetCommitted: false, reducedMotion: false });
  expect(dim).toEqual({ kind: "dim", phase: "dimming", toOpacity: 0, immediate: false });
  curtain = dim.phase;

  // During dimming: outgoing A is still visible (fading out), so chrome stays on A to prevent cross-persona mismatch.
  const midDim = derivePresentation(
    baseInput({
      curtain,
      leaving: true,
      targetPersona: true,
      targetPersonaSession: personaB,
      targetPersonaName: personaB.title,
      targetWorking: true,
    }),
  );
  expect(midDim.readingShell).toBe(true);
  expect(midDim.holdingOutgoing).toBe(true);
  expect(midDim.personaSession).toBe(personaA);
  expect(midDim.hero).toBe(false);
  expect(midDim.waitingOverlay).toBe(true);

  // Dim timer completes -> curtain enters veiled (opacity 0).
  curtain = finishCurtainPhase(curtain);
  expect(curtain).toBe("veiled");

  // Once veiled (A is opacity 0), persistent PersonaHeader stays mounted and displays target B's static identity.
  const veiled = derivePresentation(
    baseInput({
      curtain,
      leaving: true,
      targetPersona: true,
      targetPersonaSession: personaB,
      targetPersonaName: personaB.title,
      targetWorking: true,
    }),
  );
  expect(veiled.readingShell).toBe(true);
  expect(veiled.holdingOutgoing).toBe(false);
  expect(veiled.personaSession).toBe(personaB);
  expect(veiled.personaName).toBe("Beta");
  expect(veiled.working).toBe(true);
  expect(veiled.hero).toBe(false);

  // Snapshot arrives while surface B is still settling off-stage (leaving = false, targetCommitted = false):
  // curtain MUST stay veiled (0) — NEVER snap back to 1 while A is still mounted!
  expect(transitionCurtain(curtain, { leaving: false, targetCommitted: false, reducedMotion: false })).toEqual({
    kind: "none",
    phase: "veiled",
  });

  // Surface B settles & commits (targetCommitted = true) -> single monotonic reveal 0 -> 1.
  const reveal = transitionCurtain(curtain, { leaving: false, targetCommitted: true, reducedMotion: false });
  expect(reveal).toEqual({ kind: "reveal", phase: "revealing", toOpacity: 1, immediate: false });
  curtain = finishCurtainPhase(reveal.phase);
  expect(curtain).toBe("steady");
});

test("mid-dim target commit stops descending and rises monotonically once without reversing into a double flash", () => {
  let curtain: CurtainPhase = "steady";
  curtain = transitionCurtain(curtain, { leaving: true, targetCommitted: false, reducedMotion: false }).phase;
  expect(curtain).toBe("dimming");

  // Data arrives while dimming, surface B still settling -> keep dimming, do NOT snap up.
  expect(transitionCurtain(curtain, { leaving: false, targetCommitted: false, reducedMotion: false })).toEqual({
    kind: "none",
    phase: "dimming",
  });

  // Surface B commits while still dimming -> single reveal 0.x -> 1.0.
  const reveal = transitionCurtain(curtain, { leaving: false, targetCommitted: true, reducedMotion: false });
  expect(reveal).toEqual({ kind: "reveal", phase: "revealing", toOpacity: 1, immediate: false });
});

test("welcome holding for a cold populated persona never flashes the persona welcome hero", () => {
  const held = derivePresentation(
    baseInput({
      settledScreen: "welcome",
      presentedSurface: undefined,
      snapPending: true,
      targetPersona: true,
      targetPersonaSession: personaB,
      targetPersonaName: personaB.title,
      targetWorking: true,
      heldWelcomePersona: false,
      heldWelcomePersonaSession: undefined,
      heldWelcomePersonaName: "Pip",
    }),
  );
  expect(held.stage).toBe("welcome");
  expect(held.hero).toBe(true);
  expect(held.persona).toBe(false);
  expect(held.personaSession).toBeUndefined();
  expect(held.working).toBe(false);

  // Once settled directly onto a confirmed empty persona Welcome (snapPending = false, coldTargetPending = false):
  const emptyPersonaWelcome = derivePresentation(
    baseInput({
      settledScreen: "welcome",
      presentedSurface: undefined,
      targetPersona: true,
      targetPersonaSession: personaB,
      targetPersonaName: personaB.title,
      targetWorking: false,
    }),
  );
  expect(emptyPersonaWelcome.stage).toBe("welcome");
  expect(emptyPersonaWelcome.hero).toBe(true);
  expect(emptyPersonaWelcome.readingShell).toBe(false);
  expect(emptyPersonaWelcome.persona).toBe(true);
  expect(emptyPersonaWelcome.personaSession).toBe(personaB);
});

test("surface pool eviction enforces per-kind caps, row budget, and protects both active and presented surfaces", () => {
  expect(KEEP_ALIVE_PERSONA_LIMIT).toBe(6);
  expect(KEEP_ALIVE_CODING_LIMIT).toBe(4);
  expect(KEEP_ALIVE_PARKED_ROW_BUDGET).toBe(2400);
  expect(HIDDEN_SURFACE_EVICT_MS).toBe(300_000);
  expect(HIDDEN_CODING_SURFACE_EVICT_MS).toBe(90_000);

  // 7 personas -> evicts oldest non-protected persona only.
  const personas = Array.from({ length: 7 }, (_, i) => ({
    key: i + 1,
    persona: true,
    rowCount: 80,
    order: i + 1,
  }));
  // Even if key 1 is oldest, protecting it (e.g. currently presented while key 7 settles) evicts key 2 instead.
  expect(selectSurfaceEvictions(personas, new Set([1, 7]))).toEqual([2]);

  // 5 coding sessions -> evicts oldest non-protected coding session.
  const codings = Array.from({ length: 5 }, (_, i) => ({
    key: 10 + i,
    persona: false,
    rowCount: 100,
    order: i + 1,
  }));
  expect(selectSurfaceEvictions(codings, new Set([14]))).toEqual([10]);

  // Parked row budget: 4 giant parked surfaces exceeding 2400 rows evict oldest until within budget.
  const giants = [
    { key: 1, persona: true, rowCount: 1000, order: 1 },
    { key: 2, persona: true, rowCount: 1000, order: 2 },
    { key: 3, persona: true, rowCount: 1000, order: 3 },
    { key: 4, persona: true, rowCount: 1000, order: 4 },
  ];
  expect(selectSurfaceEvictions(giants, new Set([4]))).toEqual([1]);
});

test("countOpacityValleys detects double-flash curves while passing flat and single-dip curves", () => {
  expect(countOpacityValleys([1, 1, 1, 1, 1])).toBe(0);
  expect(countOpacityValleys([1, 0.7, 0.3, 0, 0, 0.4, 0.8, 1])).toBe(1);
  // Classic double flash: dim -> snap up -> fade from 0 -> rise again
  expect(countOpacityValleys([1, 0.5, 0.1, 1, 0.0, 0.5, 1])).toBe(2);
});
