import { batch, createAnimatedValue, reduceMotion, signal, untracked, type AnimatedValue, type ViewRef } from "nsh";
import type { DaemonSession } from "../pi/daemon";
import type { CreatedPersonaCard } from "../lib/persona-card";
import { sidebarOpen } from "../store/prefs";

export interface PersonaBirthTelemetry {
  eventId: string;
  personaId: string;
  mode: "sidebar-row" | "sidebar-toggle" | "skipped";
  reason?: "reduceMotion" | "offscreen" | "stale" | "seen";
  originX: number;
  originY: number;
  targetX: number;
  targetY: number;
  durationMs: number;
  frames: number;
}

export interface PersonaBirthFlight {
  eventId: string;
  card: CreatedPersonaCard;
  mode: "sidebar-row" | "sidebar-toggle";
  tx: AnimatedValue;
  ty: AnimatedValue;
  scale: AnimatedValue;
  opacity: AnimatedValue;
  glow: AnimatedValue;
  durationMs: number;
  startX: number;
  startY: number;
  targetX: number;
  targetY: number;
  landingScale: number;
  landingStarted?: boolean;
  finishTimer?: ReturnType<typeof setTimeout>;
  handoffTimer?: ReturnType<typeof setTimeout>;
}

interface ReservedBirth {
  card: CreatedPersonaCard;
  reservedAt: number;
  releaseTimer?: ReturnType<typeof setTimeout>;
}

const FRESH_MS = 30_000;
const RESERVE_VISIBLE_MS = 600;
const LANDING_MS = 460;
const LANDING_LEAD_MS = 40;
const ROW_AVATAR_CENTER_X = 20.5;
const ROW_LANDING_SCALE = 0.625;
const FLIGHT_EASING = [0.22, 0.85, 0.32, 1] as [number, number, number, number];

const reserved = new Map<string, ReservedBirth>();
const cardNodes = new Map<string, ViewRef>();
const rowNodes = new Map<string, ViewRef>();
const landingTimers = new Map<string, ReturnType<typeof setTimeout>>();
let toggleNode: ViewRef | undefined;
let layerRoot: ViewRef | undefined;

export const activePersonaBirthFlights = signal<PersonaBirthFlight[]>([]);
export const incomingPersonaIds = signal<ReadonlySet<string>>(new Set());
export const landingPersonaIds = signal<ReadonlySet<string>>(new Set());
export const collapsedBirthPersonaIds = signal<ReadonlySet<string>>(new Set());
const seenBirthEventIds = new Set<string>();
const telemetry: PersonaBirthTelemetry[] = [];
let sidebarOpenForHarness: boolean | undefined;

export function setPersonaBirthSidebarOpenForHarness(open: boolean | undefined) {
  sidebarOpenForHarness = open;
}

export function resetPersonaBirthForHarness() {
  cancelPersonaBirths();
  for (const birth of reserved.values()) clearTimeout(birth.releaseTimer);
  reserved.clear();
  for (const timer of landingTimers.values()) clearTimeout(timer);
  landingTimers.clear();
  seenBirthEventIds.clear();
  telemetry.length = 0;
  incomingPersonaIds.set(new Set());
  landingPersonaIds.set(new Set());
  collapsedBirthPersonaIds.set(new Set());
  sidebarOpenForHarness = undefined;
  cardNodes.clear();
  rowNodes.clear();
  toggleNode = undefined;
  layerRoot = undefined;
}

const setAdd = (sig: typeof incomingPersonaIds, id: string) => {
  sig.update((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
};
const setDelete = (sig: typeof incomingPersonaIds, id: string) => {
  sig.update((prev) => {
    if (!prev.has(id)) return prev;
    const next = new Set(prev);
    next.delete(id);
    return next;
  });
};

export const personaBirthTelemetry = () => telemetry;
export function clearPersonaBirthTelemetry() {
  telemetry.length = 0;
}
export function markPersonaBirthSeen(eventId: string | undefined) {
  if (eventId) seenBirthEventIds.add(eventId);
}
export function isPersonaBirthSeen(eventId: string | undefined) {
  return Boolean(eventId && seenBirthEventIds.has(eventId));
}

export function markPersonaBirthRowsSeen(rows: readonly { kind: string; card?: CreatedPersonaCard }[]) {
  for (const row of rows) if (row.kind === "persona-card") markPersonaBirthSeen(row.card?.eventId);
}

function cardFromSession(session: DaemonSession): CreatedPersonaCard | undefined {
  if (!session.persona || !session.createdBy) return undefined;
  return {
    eventId: `pb_${session.id}`,
    sessionId: session.id,
    personaId: session.personaId ?? "default",
    name: session.title,
    ...(session.description ? { description: session.description } : {}),
    ...(session.coat ? { coat: session.coat } : {}),
    ...(session.avatar ? { avatar: session.avatar } : {}),
    agentId: session.agentId,
    agentName: session.agentName,
    ...(session.choice?.model ? { model: session.choice.model } : {}),
    ...(session.choice?.thinkingLevel ? { thinkingLevel: session.choice.thinkingLevel } : {}),
    ...(session.choice?.modelConfigs ? { modelConfigs: session.choice.modelConfigs } : {}),
    createdAt: session.createdAt,
  };
}

/** Step 1: a live registry push reserves the newborn persona's sidebar seat before its card reaches the stream. */
export function reservePersonaBirth(session: DaemonSession) {
  const card = cardFromSession(session);
  if (!card || card.personaId === "default") return;
  if (Date.now() - card.createdAt >= FRESH_MS || seenBirthEventIds.has(card.eventId) || reserved.has(card.personaId)) return;
  const birth: ReservedBirth = { card, reservedAt: Date.now() };
  reserved.set(card.personaId, birth);
  setAdd(incomingPersonaIds, card.personaId);
  birth.releaseTimer = setTimeout(() => {
    if (reserved.get(card.personaId) === birth) {
      birth.releaseTimer = undefined;
      setDelete(incomingPersonaIds, card.personaId);
    }
  }, RESERVE_VISIBLE_MS);
}

function mergeCard(base: CreatedPersonaCard, next: CreatedPersonaCard): CreatedPersonaCard {
  return {
    ...base,
    ...next,
    model: next.model ?? base.model,
    modelConfigs: next.modelConfigs ?? base.modelConfigs,
  };
}

export function registerPersonaBirthLayerRoot(node: ViewRef | undefined) {
  layerRoot = node;
  if (!node) cancelPersonaBirths();
}

export function registerPersonaBirthRow(personaId: string, node: ViewRef | undefined) {
  if (!node) return;
  rowNodes.set(personaId, node);
  return () => {
    if (rowNodes.get(personaId) === node) rowNodes.delete(personaId);
  };
}

export function registerPersonaBirthSidebarToggle(node: ViewRef | undefined) {
  toggleNode = node;
}

export function clearCollapsedPersonaBirth(personaId?: string) {
  collapsedBirthPersonaIds.update((prev) => {
    if (!prev.size) return prev;
    if (!personaId) return new Set();
    if (!prev.has(personaId)) return prev;
    const next = new Set(prev);
    next.delete(personaId);
    return next;
  });
}

export function notePersonaSidebarOpen() {
  clearCollapsedPersonaBirth();
}

function stopFlightAnimations(flight: PersonaBirthFlight) {
  void flight.tx.stop();
  void flight.ty.stop();
  void flight.scale.stop();
  void flight.opacity.stop();
  void flight.glow.stop();
}

function clearFlightTimers(flight: PersonaBirthFlight) {
  clearTimeout(flight.finishTimer);
  clearTimeout(flight.handoffTimer);
  flight.finishTimer = undefined;
  flight.handoffTimer = undefined;
}

function clearLandingTimer(personaId: string) {
  const timer = landingTimers.get(personaId);
  if (timer !== undefined) clearTimeout(timer);
  landingTimers.delete(personaId);
}

function clearLandingEffects() {
  for (const timer of landingTimers.values()) clearTimeout(timer);
  landingTimers.clear();
  if (untracked(landingPersonaIds).size > 0) landingPersonaIds.set(new Set());
}

function scheduleLandingTimer(personaId: string) {
  clearLandingTimer(personaId);
  const timer = setTimeout(() => {
    if (landingTimers.get(personaId) === timer) landingTimers.delete(personaId);
    setDelete(landingPersonaIds, personaId);
  }, LANDING_MS);
  landingTimers.set(personaId, timer);
}

function beginFlightLanding(flight: PersonaBirthFlight) {
  if (flight.mode !== "sidebar-row" || flight.landingStarted) return;
  if (!untracked(activePersonaBirthFlights).some((item) => item.eventId === flight.eventId)) return;
  flight.landingStarted = true;
  setAdd(landingPersonaIds, flight.card.personaId);
  scheduleLandingTimer(flight.card.personaId);
}

export function cancelPersonaBirths() {
  const flights = untracked(activePersonaBirthFlights);
  for (const flight of flights) {
    clearFlightTimers(flight);
    stopFlightAnimations(flight);
  }
  batch(() => {
    for (const flight of flights) releaseBirth(flight.card);
    if (flights.length > 0) activePersonaBirthFlights.set([]);
    clearLandingEffects();
  });
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function beziers(x0: number, y0: number, x1: number, y1: number, collapsed: boolean) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const distance = Math.hypot(dx, dy);
  const lift = clamp(distance * 0.16, 26, 76);
  const cx = x0 + dx * 0.42;
  const cy = Math.min(y0, y1) - lift * 0.65;
  const xs: { offset: number; value: number }[] = [];
  const ys: { offset: number; value: number }[] = [];
  for (let index = 0; index < 16; index++) {
    const t = index / 15;
    const q = 1 - t;
    xs.push({ offset: t, value: q * q * x0 + 2 * q * t * cx + t * t * x1 });
    ys.push({ offset: t, value: q * q * y0 + 2 * q * t * cy + t * t * y1 });
  }
  return {
    xs,
    ys,
    duration: clamp((collapsed ? 360 : 340) + distance * 0.18, collapsed ? 400 : 380, collapsed ? 540 : 520),
  };
}

function noteTelemetry(entry: PersonaBirthTelemetry) {
  telemetry.push(entry);
  if (telemetry.length > 64) telemetry.splice(0, telemetry.length - 64);
}

function releaseBirth(card: CreatedPersonaCard) {
  const birth = reserved.get(card.personaId);
  if (birth) {
    clearTimeout(birth.releaseTimer);
    birth.releaseTimer = undefined;
  }
  reserved.delete(card.personaId);
  setDelete(incomingPersonaIds, card.personaId);
}

function skipBirth(card: CreatedPersonaCard, reason: NonNullable<PersonaBirthTelemetry["reason"]>, x = 0, y = 0) {
  markPersonaBirthSeen(card.eventId);
  releaseBirth(card);
  noteTelemetry({ eventId: card.eventId, personaId: card.personaId, mode: "skipped", reason, originX: x, originY: y, targetX: x, targetY: y, durationMs: 0, frames: 0 });
}

function finishFlight(flight: PersonaBirthFlight) {
  if (!untracked(activePersonaBirthFlights).some((item) => item.eventId === flight.eventId)) return;
  const card = flight.card;
  clearFlightTimers(flight);
  stopFlightAnimations(flight);
  flight.tx.set(flight.targetX);
  flight.ty.set(flight.targetY);
  flight.scale.set(flight.landingScale);
  flight.opacity.set(0);
  if (flight.mode === "sidebar-row") beginFlightLanding(flight);
  batch(() => {
    activePersonaBirthFlights.update((list) => list.filter((item) => item.eventId !== flight.eventId));
    releaseBirth(card);
    if (flight.mode !== "sidebar-row") setAdd(collapsedBirthPersonaIds, card.personaId);
    markPersonaBirthSeen(card.eventId);
  });
  noteTelemetry({
    eventId: card.eventId,
    personaId: card.personaId,
    mode: flight.mode,
    originX: Math.round(flight.startX * 10) / 10,
    originY: Math.round(flight.startY * 10) / 10,
    targetX: Math.round(flight.targetX * 10) / 10,
    targetY: Math.round(flight.targetY * 10) / 10,
    durationMs: flight.durationMs,
    frames: 0,
  });
}

async function measurePair(node: ViewRef, target: ViewRef) {
  const root = layerRoot;
  if (!root) return undefined;
  const [rootBox, cardBox, targetBox] = await Promise.all([root.measure(), node.measure(), target.measure()]).catch(() => []);
  if (!rootBox || !cardBox || !targetBox) return undefined;
  return {
    cardX: cardBox.pagePosition.x - rootBox.pagePosition.x,
    cardY: cardBox.pagePosition.y - rootBox.pagePosition.y,
    cardW: cardBox.bounds.size.width,
    cardH: cardBox.bounds.size.height,
    targetX: targetBox.pagePosition.x - rootBox.pagePosition.x,
    targetY: targetBox.pagePosition.y - rootBox.pagePosition.y,
    targetW: targetBox.bounds.size.width,
    targetH: targetBox.bounds.size.height,
  };
}

/** Step 2: the mounted card reports its resident avatar; one frame later the compositor flight begins. */
export function notePersonaCardMounted(card: CreatedPersonaCard, node: ViewRef | undefined) {
  if (!node) return;
  cardNodes.set(card.eventId, node);
  requestAnimationFrame(() => {
    const current = cardNodes.get(card.eventId);
    if (current !== node) return;
    void launchPersonaBirth(card, node);
  });
  return () => {
    if (cardNodes.get(card.eventId) === node) cardNodes.delete(card.eventId);
  };
}

export function launchPersonaBirthForHarness(card: CreatedPersonaCard, node: ViewRef) {
  void launchPersonaBirth(card, node);
}

async function launchPersonaBirth(incomingCard: CreatedPersonaCard, node: ViewRef) {
  const held = reserved.get(incomingCard.personaId);
  const card = held ? mergeCard(held.card, incomingCard) : incomingCard;
  if (seenBirthEventIds.has(card.eventId)) return skipBirth(card, "seen");
  if (Date.now() - card.createdAt >= FRESH_MS) return skipBirth(card, "stale");
  if (untracked(reduceMotion)) return skipBirth(card, "reduceMotion");
  const collapsed = !(sidebarOpenForHarness ?? untracked(sidebarOpen));
  const target = collapsed ? toggleNode : rowNodes.get(card.personaId);
  if (!layerRoot || !target) return skipBirth(card, "offscreen");
  const measured = await measurePair(node, target);
  if (!measured) return skipBirth(card, "offscreen");
  if (!layerRoot || (collapsed ? toggleNode !== target : rowNodes.get(card.personaId) !== target)) return skipBirth(card, "offscreen");
  const originCenterX = measured.cardX + measured.cardW / 2;
  const originCenterY = measured.cardY + measured.cardH / 2;
  const compactTarget = measured.targetW <= ROW_AVATAR_CENTER_X * 2;
  const targetCenterX = collapsed || compactTarget ? measured.targetX + measured.targetW / 2 : measured.targetX + ROW_AVATAR_CENTER_X;
  const targetCenterY = measured.targetY + measured.targetH / 2;
  const landingScale = collapsed ? 0.32 : ROW_LANDING_SCALE;
  const startX = originCenterX - 16;
  const startY = originCenterY - 16;
  const endX = targetCenterX - 16;
  const endY = targetCenterY - 16;
  const path = beziers(startX, startY, endX, endY, collapsed);
  const tx = createAnimatedValue(startX);
  const ty = createAnimatedValue(startY);
  const scale = createAnimatedValue(0.86);
  const opacity = createAnimatedValue(1);
  const glow = createAnimatedValue(0.65);
  const flight: PersonaBirthFlight = {
    eventId: card.eventId,
    card,
    mode: collapsed ? "sidebar-toggle" : "sidebar-row",
    tx,
    ty,
    scale,
    opacity,
    glow,
    durationMs: path.duration,
    startX,
    startY,
    targetX: endX,
    targetY: endY,
    landingScale,
  };
  if (untracked(activePersonaBirthFlights).some((item) => item.eventId === card.eventId)) return;
  if (held) {
    clearTimeout(held.releaseTimer);
    held.releaseTimer = undefined;
  }
  activePersonaBirthFlights.update((list) => [...list, flight]);
  void tx.keyframes(path.xs, { duration: path.duration, easing: FLIGHT_EASING });
  void ty.keyframes(path.ys, { duration: path.duration, easing: FLIGHT_EASING });
  void scale.keyframes(
    collapsed
      ? [
          { offset: 0, value: 0.86 },
          { offset: 0.22, value: 1.1 },
          { offset: 0.68, value: 0.72 },
          { offset: 1, value: 0.32 },
        ]
      : [
          { offset: 0, value: 0.86 },
          { offset: 0.22, value: 1.1 },
          { offset: 0.68, value: 0.94 },
          { offset: 1, value: landingScale },
        ],
    { duration: path.duration, easing: FLIGHT_EASING },
  );
  void opacity.keyframes(
    [
      { offset: 0, value: 1 },
      { offset: 0.82, value: 1 },
      { offset: 1, value: 0 },
    ],
    { duration: path.duration, easing: FLIGHT_EASING },
  );
  void glow.keyframes([0.65, 1, 0.2], { duration: path.duration, easing: FLIGHT_EASING });
  flight.handoffTimer = setTimeout(() => beginFlightLanding(flight), Math.max(0, path.duration - LANDING_LEAD_MS));
  flight.finishTimer = setTimeout(() => finishFlight(flight), path.duration + 24);
}
