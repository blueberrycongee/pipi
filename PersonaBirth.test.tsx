import { expect, test } from "nsh/test";
import type { DaemonSession } from "./pi/daemon";
import type { CreatedPersonaCard } from "./lib/persona-card";
import {
  clearPersonaBirthTelemetry,
  collapsedBirthPersonaIds,
  incomingPersonaIds,
  markPersonaBirthRowsSeen,
  launchPersonaBirthForHarness,
  notePersonaCardMounted,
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

async function launch(open: boolean) {
  resetPersonaBirthForHarness();
  clearPersonaBirthTelemetry();
  setPersonaBirthSidebarOpenForHarness(open);
  registerPersonaBirthLayerRoot(box(0, 0, 1000, 700) as never);
  registerPersonaBirthRow("nova", box(12, 120, 240, 32) as never);
  registerPersonaBirthSidebarToggle(box(92, 10, 28, 28) as never);
  const s = session();
  reservePersonaBirth(s);
  expect(incomingPersonaIds().has("nova")).toBe(true);
  launchPersonaBirthForHarness(cardOf(s), box(420, 420, 40, 40) as never);
  await settle(30);
}

test("persona birth flies to the expanded sidebar row and lands once", async () => {
  await launch(true);
  await settle(650);
  const [entry] = personaBirthTelemetry();
  expect(entry).toMatchObject({ eventId: "pb_s_nova", personaId: "nova", mode: "sidebar-row", frames: 0 });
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
