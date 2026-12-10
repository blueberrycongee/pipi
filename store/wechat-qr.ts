import { signal, untracked } from "nsh";
import type { WechatStatus } from "../lib/persona-presets";
import {
  bindWechatPersona,
  onStoreTeardown,
  onWechatStatusChange,
  pollWechatQr,
  startWechatQr,
  wechatStatus,
} from "./app";

export type WechatQrPhase = "idle" | "loading" | "waiting" | "scanned" | "expired" | "error";

export interface WechatQrState {
  phase: WechatQrPhase;
  ownerId: string;
  personaId: string;
  qrUrl: string;
  error: string;
}

export interface JustPairedEntry {
  /** Transcript row count latched when pairing completed; null until observed on the surface. */
  atRowCount: number | null;
}

export type WeChatBubbleMode = "connect" | "pairing" | "paired";

const IDLE_QR_STATE: WechatQrState = {
  phase: "idle",
  ownerId: "",
  personaId: "",
  qrUrl: "",
  error: "",
};

const ANY_WECHAT_PERSONA = "*";
const QR_POLL_INTERVAL_MS = 2000;
const QR_RECONNECT_GRACE_MS = 10_000;

const qrStateSignal = signal<WechatQrState>(IDLE_QR_STATE);
const justPairedSignal = signal<Record<string, JustPairedEntry>>({});

const wechatBindingJobs = new Map<string, Promise<void>>();

let ownerSeq = 0;
let qrGeneration = 0;
let qrTimer: ReturnType<typeof setTimeout> | undefined;
let qrToken = "";
let activeOwnerCheck: (() => boolean) | undefined;
let activeOnConnected: (() => void) | undefined;
let lastQrConnectedAt = 0;
let lastQrConnectedPersonaId = "";

/** Allocates a stable unique owner id for a surface sharing the single daemon QR login slot. */
export function nextQrOwnerId(prefix: string): string {
  ownerSeq += 1;
  return `${prefix}:${ownerSeq}`;
}

/** Reactive snapshot of the single active WeChat QR login flow. */
export function wechatQrState(): WechatQrState {
  return qrStateSignal();
}

/** Deduplicated persona binding for the connected WeChat channel. */
export function bindWechatPersonaDeduped(personaId: string): Promise<void> {
  const status = wechatStatus();
  if (status.boundPersonaId === personaId) return Promise.resolve();
  const key = `${status.accountId ?? "unknown"}:${personaId}`;
  const existing = wechatBindingJobs.get(key);
  if (existing) return existing;
  const job = bindWechatPersona(personaId);
  wechatBindingJobs.set(key, job);
  const forget = () => {
    if (wechatBindingJobs.get(key) === job) wechatBindingJobs.delete(key);
  };
  void job.then(forget, forget);
  return job;
}

/** Heals a missing `boundPersonaId` once when a WeChat companion sees a connected channel. */
export function healWechatPersonaBinding(personaId: string | undefined): void {
  const status = wechatStatus();
  if (!personaId || status.status !== "connected" || status.boundPersonaId) return;
  void bindWechatPersonaDeduped(personaId).catch(() => undefined);
}

function clearQrTimer() {
  if (qrTimer !== undefined) {
    clearTimeout(qrTimer);
    qrTimer = undefined;
  }
}

function stopQrInternal() {
  qrGeneration += 1;
  clearQrTimer();
  qrToken = "";
  activeOwnerCheck = undefined;
  activeOnConnected = undefined;
  if (untracked(qrStateSignal).phase !== "idle") {
    qrStateSignal.set(IDLE_QR_STATE);
  }
}

/** Stops the active QR login poll. When `ownerId` is passed, only stops if that surface owns it. */
export function stopQr(ownerId?: string): void {
  if (ownerId !== undefined && untracked(qrStateSignal).ownerId !== ownerId) return;
  stopQrInternal();
}

function recordJustPaired(personaId: string | undefined) {
  const key = personaId || ANY_WECHAT_PERSONA;
  justPairedSignal.update((prev) => {
    const existing = prev[key];
    if (existing) return prev;
    return { ...prev, [key]: { atRowCount: null } };
  });
}

/** Returns the transient post-pairing confirmation record for a WeChat companion, if any. */
export function justPairedEntryFor(personaId: string | undefined): JustPairedEntry | undefined {
  const map = justPairedSignal();
  if (personaId && map[personaId]) return map[personaId];
  return map[ANY_WECHAT_PERSONA];
}

/** Latches the baseline row count when the confirmation bubble is first observed. */
export function latchJustPairedRowCount(personaId: string | undefined, rowCount: number): void {
  const map = untracked(justPairedSignal);
  const key = personaId && map[personaId] ? personaId : map[ANY_WECHAT_PERSONA] ? ANY_WECHAT_PERSONA : undefined;
  if (!key) return;
  const entry = map[key];
  if (!entry || entry.atRowCount !== null) return;
  justPairedSignal.update((prev) => {
    const current = prev[key];
    if (!current || current.atRowCount !== null) return prev;
    return { ...prev, [key]: { atRowCount: rowCount } };
  });
}

/** Clears the transient post-pairing confirmation for one persona or for all personas. */
export function clearJustPaired(personaId?: string): void {
  const map = untracked(justPairedSignal);
  if (personaId === undefined) {
    if (Object.keys(map).length === 0) return;
    justPairedSignal.set({});
    return;
  }
  if (!(personaId in map) && !(ANY_WECHAT_PERSONA in map)) return;
  justPairedSignal.update((prev) => {
    if (!(personaId in prev) && !(ANY_WECHAT_PERSONA in prev)) return prev;
    const next = { ...prev };
    delete next[personaId];
    delete next[ANY_WECHAT_PERSONA];
    return next;
  });
}

/** Derives whether and which conversational WeChat pairing bubble should render for a persona. */
export function weChatBubbleMode(
  status: WechatStatus,
  persona: { presetId?: string; personaId?: string } | undefined,
  rowCount: number,
): WeChatBubbleMode | undefined {
  if (persona?.presetId !== "wechat-companion") return undefined;
  if (status.status !== "connected") return "connect";
  const pairedCount = status.pairedCount ?? 0;
  if (pairedCount === 0) {
    return status.pairingCode ? "pairing" : undefined;
  }
  const entry = justPairedEntryFor(persona.personaId);
  if (!entry) return undefined;
  if (entry.atRowCount !== null && rowCount > entry.atRowCount) return undefined;
  return "paired";
}

function scheduleNextPoll(generation: number) {
  clearQrTimer();
  if (generation !== qrGeneration) return;
  if (activeOwnerCheck && !activeOwnerCheck()) {
    stopQrInternal();
    return;
  }
  qrTimer = setTimeout(() => {
    qrTimer = undefined;
    void pollLoop(generation);
  }, QR_POLL_INTERVAL_MS);
}

async function pollLoop(generation: number): Promise<void> {
  if (generation !== qrGeneration || !qrToken) return;
  if (activeOwnerCheck && !activeOwnerCheck()) {
    stopQrInternal();
    return;
  }
  const token = qrToken;
  const ownerId = untracked(qrStateSignal).ownerId;
  const targetPersona = untracked(qrStateSignal).personaId;

  try {
    const result = await pollWechatQr(token);
    if (generation !== qrGeneration) return;
    if (activeOwnerCheck && !activeOwnerCheck()) {
      stopQrInternal();
      return;
    }

    if (result.status === "connected") {
      const onConnected = activeOnConnected;
      lastQrConnectedAt = Date.now();
      lastQrConnectedPersonaId = targetPersona;
      stopQrInternal();
      const current = untracked(wechatStatus);
      if (current.status === "connected" && (current.pairedCount ?? 0) >= 1) {
        recordJustPaired(targetPersona || current.boundPersonaId || undefined);
        lastQrConnectedAt = 0;
        lastQrConnectedPersonaId = "";
      }
      if (targetPersona && !current.boundPersonaId) {
        void bindWechatPersonaDeduped(targetPersona).catch(() => undefined);
      }
      onConnected?.();
      return;
    }

    if (result.status === "expired") {
      clearQrTimer();
      qrToken = "";
      qrStateSignal.set({
        phase: "expired",
        ownerId,
        personaId: targetPersona,
        qrUrl: "",
        error: "",
      });
      return;
    }

    const nextPhase: WechatQrPhase = result.scanned ? "scanned" : "waiting";
    const current = untracked(qrStateSignal);
    if (current.ownerId === ownerId && current.phase !== nextPhase) {
      qrStateSignal.set({ ...current, phase: nextPhase });
    }
    scheduleNextPoll(generation);
  } catch (error) {
    if (generation !== qrGeneration) return;
    const message = error instanceof Error ? error.message : String(error);
    if (/no active QR login session/i.test(message)) {
      clearQrTimer();
      qrToken = "";
      qrStateSignal.set({
        phase: "error",
        ownerId,
        personaId: targetPersona,
        qrUrl: "",
        error: message,
      });
      return;
    }
    scheduleNextPoll(generation);
  }
}

/** Starts (or refreshes) the shared daemon WeChat QR login flow under one generation-guarded owner. */
export async function startQr(
  personaId: string | undefined,
  ownerId: string,
  options?: { active?: () => boolean; onConnected?: () => void },
): Promise<void> {
  const current = untracked(qrStateSignal);
  if (current.phase === "loading" && current.ownerId === ownerId) return;

  qrGeneration += 1;
  const generation = qrGeneration;
  clearQrTimer();
  qrToken = "";
  activeOwnerCheck = options?.active;
  activeOnConnected = options?.onConnected;

  const targetPersona = personaId ?? "";
  qrStateSignal.set({
    phase: "loading",
    ownerId,
    personaId: targetPersona,
    qrUrl: "",
    error: "",
  });

  try {
    const result = await startWechatQr();
    if (generation !== qrGeneration) return;
    if (activeOwnerCheck && !activeOwnerCheck()) {
      stopQrInternal();
      return;
    }
    qrToken = result.qrToken;
    qrStateSignal.set({
      phase: "waiting",
      ownerId,
      personaId: targetPersona,
      qrUrl: result.qrUrl,
      error: "",
    });
    void pollLoop(generation);
  } catch (error) {
    if (generation !== qrGeneration) return;
    qrToken = "";
    qrStateSignal.set({
      phase: "error",
      ownerId,
      personaId: targetPersona,
      qrUrl: "",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function handleWechatStatusChange(prev: WechatStatus, next: WechatStatus) {
  if (next.status !== "connected") {
    lastQrConnectedAt = 0;
    lastQrConnectedPersonaId = "";
    clearJustPaired();
    return;
  }

  const prevPaired = prev.pairedCount ?? 0;
  const nextPaired = next.pairedCount ?? 0;
  const state = untracked(qrStateSignal);
  const qrActive = state.phase === "loading" || state.phase === "waiting" || state.phase === "scanned";
  const recentQr = lastQrConnectedAt > 0 && Date.now() - lastQrConnectedAt < QR_RECONNECT_GRACE_MS;

  const pairedFromWaiting = prev.status === "connected" && prevPaired === 0 && nextPaired >= 1;
  const reconnectedViaQr = prev.status !== "connected" && nextPaired >= 1 && (qrActive || recentQr);

  if (pairedFromWaiting || reconnectedViaQr) {
    const targetPersona =
      next.boundPersonaId ||
      prev.boundPersonaId ||
      (qrActive ? state.personaId : "") ||
      (recentQr ? lastQrConnectedPersonaId : "") ||
      undefined;
    recordJustPaired(targetPersona);
    if (reconnectedViaQr) {
      lastQrConnectedAt = 0;
      lastQrConnectedPersonaId = "";
    }
  }

  // Stop any live QR flow when a daemon push confirms a fresh connection.
  if (prev.status !== "connected" && qrActive) {
    const personaId = state.personaId;
    const onConnected = activeOnConnected;
    stopQrInternal();
    if (personaId && !next.boundPersonaId) {
      void bindWechatPersonaDeduped(personaId).catch(() => undefined);
    }
    onConnected?.();
  }
}

onWechatStatusChange(handleWechatStatusChange);

onStoreTeardown(() => {
  stopQrInternal();
  lastQrConnectedAt = 0;
  lastQrConnectedPersonaId = "";
  wechatBindingJobs.clear();
  justPairedSignal.set({});
});
