import { expect, test } from "nsh/test";
import type { DaemonSession } from "./pi/daemon";
import type { CreatedPersonaCard } from "./lib/persona-card";
import {
  activePersonaBirthFlights,
  cancelPersonaBirths,
  clearPersonaBirthTelemetry,
  collapsedBirthPersonaIds,
  incomingPersonaIds,
  landingPersonaIds,
  markPersonaBirthRowsSeen,
  launchPersonaBirthForHarness,
  personaBirthTelemetry,
  registerPersonaBirthLayerRoot,
  registerPersonaBirthRow,
  registerPersonaBirthSidebarToggle,
  reservePersonaBirth,
  resetPersonaBirthForHarness,
  setPersonaBirthSidebarOpenForHarness,
} from "./ui/persona-birth";

const box = (x: number, y: number, width: number, height: number) => ({
  measure: async () => ({ pagePosition: { x, y }, bounds: { size: { width, height } } }),
});

function session(personaId = "nova", createdAt = Date.now()): DaemonSession {
  return {
    id: `s_${personaId}`,
    title: "Nova",
    cwd: `/Users/pip/.pipi/personas/${personaId}`,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: false,
    depth: 0,
    createdAt,
    lastActive: createdAt,
    persona: true,
    personaId,
    coat: "shiba",
    createdBy: "s_pip",
    choice: { model: { provider: "mock", id: "mock-1" }, thinkingLevel: "high" },
  };
}

function cardOf(s: DaemonSession): CreatedPersonaCard {
  return {
    eventId: `pb_${s.id}`,
    sessionId: s.id,
    personaId: s.personaId!,
    name: s.title,
    coat: s.coat,
    agentId: s.agentId,
    agentName: s.agentName,
    model: s.choice?.model,
    thinkingLevel: s.choice?.thinkingLevel,
    createdAt: s.createdAt,
  };
}

async function settle(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function launch(open: boolean, opts: { delay?: number } = {}) {
  resetPersonaBirthForHarness();
  clearPersonaBirthTelemetry();
  setPersonaBirthSidebarOpenForHarness(open);
  registerPersonaBirthLayerRoot(box(0, 0, 1000, 700) as never);
  registerPersonaBirthRow("nova", box(12, 120, 240, 34) as never);
  registerPersonaBirthSidebarToggle(box(92, 10, 28, 28) as never);
  const s = session();
  reservePersonaBirth(s);
  expect(incomingPersonaIds().has("nova")).toBe(true);
  if (opts.delay) await settle(opts.delay);
  launchPersonaBirthForHarness(cardOf(s), box(420, 420, 40, 40) as never);
  await settle(30);
}

test("persona birth flies to the expanded sidebar row and lands once", async () => {
  await launch(true);
  await settle(650);
  const [entry] = personaBirthTelemetry();
  expect(entry).toMatchObject({ eventId: "pb_s_nova", personaId: "nova", mode: "sidebar-row", frames: 0 });
  expect(entry.targetX).toBe(16.5);
  expect(entry.targetY).toBe(121);
  expect(entry.durationMs).toBeGreaterThanOrEqual(380);
  expect(entry.durationMs).toBeLessThanOrEqual(540);
  expect(incomingPersonaIds().has("nova")).toBe(false);
});

test("persona birth flies to the collapsed sidebar toggle and leaves its persistent dot", async () => {
  await launch(false);
  await settle(680);
  const [entry] = personaBirthTelemetry();
  expect(entry).toMatchObject({ eventId: "pb_s_nova", personaId: "nova", mode: "sidebar-toggle", frames: 0 });
  expect(collapsedBirthPersonaIds().has("nova")).toBe(true);
});

test("a started flight keeps the incoming row hidden past the reserve fallback", async () => {
  await launch(true, { delay: 300 });
  await settle(300);
  expect(activePersonaBirthFlights().length).toBe(1);
  expect(incomingPersonaIds().has("nova")).toBe(true);
  await settle(300);
  expect(activePersonaBirthFlights().length).toBe(0);
  expect(incomingPersonaIds().has("nova")).toBe(false);
});

test("the row handoff leads the clone fade-out and lands at avatar scale", async () => {
  await launch(true);
  const flight = activePersonaBirthFlights()[0];
  expect(flight).toBeTruthy();
  let landingAt = 0;
  let finishedAt = 0;
  const started = Date.now();
  while (!finishedAt && Date.now() - started < 1200) {
    if (!landingAt && landingPersonaIds().has("nova")) landingAt = Date.now();
    if (activePersonaBirthFlights().length === 0) finishedAt = Date.now();
    else await settle(4);
  }
  expect(landingAt).toBeGreaterThan(0);
  expect(finishedAt).toBeGreaterThan(landingAt);
  expect(finishedAt - landingAt).toBeGreaterThanOrEqual(24);
  expect(finishedAt - landingAt).toBeLessThan(140);
  expect(flight.landingScale).toBe(0.625);
});

test("cancelling a flight stops every channel, releases the row, and never lands it", async () => {
  await launch(true);
  const flight = activePersonaBirthFlights()[0];
  expect(flight).toBeTruthy();
  const stopped: string[] = [];
  for (const [name, value] of Object.entries({ tx: flight.tx, ty: flight.ty, scale: flight.scale, opacity: flight.opacity, glow: flight.glow })) {
    const original = value.stop.bind(value);
    (value as { stop: () => unknown }).stop = () => {
      stopped.push(name);
      return original();
    };
  }
  await settle(100);
  cancelPersonaBirths();
  expect(stopped.sort()).toEqual(["glow", "opacity", "scale", "tx", "ty"]);
  expect(activePersonaBirthFlights().length).toBe(0);
  expect(incomingPersonaIds().has("nova")).toBe(false);
  expect(landingPersonaIds().has("nova")).toBe(false);
  await settle(520);
  expect(personaBirthTelemetry().length).toBe(0);
});

test("cancelling during the handoff clears the managed landing effect", async () => {
  await launch(true);
  const started = Date.now();
  while (!landingPersonaIds().has("nova") && Date.now() - started < 1000) await settle(5);
  expect(landingPersonaIds().has("nova")).toBe(true);
  cancelPersonaBirths();
  expect(landingPersonaIds().has("nova")).toBe(false);
  await settle(500);
  expect(landingPersonaIds().has("nova")).toBe(false);
});

test("history-seen, stale, and offscreen cards never replay the birth flight", async () => {
  resetPersonaBirthForHarness();
  setPersonaBirthSidebarOpenForHarness(true);
  registerPersonaBirthLayerRoot(box(0, 0, 1000, 700) as never);
  registerPersonaBirthRow("nova", box(12, 120, 240, 32) as never);
  const s = session();
  const card = cardOf(s);
  markPersonaBirthRowsSeen([{ kind: "persona-card", card }]);
  launchPersonaBirthForHarness(card, box(420, 420, 40, 40) as never);
  await settle(30);
  expect(personaBirthTelemetry().at(-1)).toMatchObject({ mode: "skipped", reason: "seen" });

  resetPersonaBirthForHarness();
  setPersonaBirthSidebarOpenForHarness(true);
  registerPersonaBirthLayerRoot(box(0, 0, 1000, 700) as never);
  const stale = session("nova", Date.now() - 60_000);
  launchPersonaBirthForHarness(cardOf(stale), box(420, 420, 40, 40) as never);
  await settle(30);
  expect(personaBirthTelemetry().at(-1)).toMatchObject({ mode: "skipped", reason: "stale" });

  resetPersonaBirthForHarness();
  setPersonaBirthSidebarOpenForHarness(true);
  registerPersonaBirthLayerRoot(box(0, 0, 1000, 700) as never);
  const fresh = session();
  launchPersonaBirthForHarness(cardOf(fresh), box(420, 420, 40, 40) as never);
  await settle(30);
  expect(personaBirthTelemetry().at(-1)).toMatchObject({ mode: "skipped", reason: "offscreen" });
});
