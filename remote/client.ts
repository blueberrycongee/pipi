import { signal } from "nsh";
import type { Exit, Transport } from "../pi/client";
import {
  type ClientAuth,
  clientConnect,
  type DelegatedDeviceGrant,
  type DeviceCredentials,
  type HostEnrollmentCertificate,
  type TrustAnchorCertificate,
  fromBase64Url,
  type HostDescription,
  type Pipe,
  ReliableSession,
  RemoteError,
} from "../sidecar/remote-protocol.mjs";
import { configuredCloudEndpoints } from "./cloud";
import { type DirectPipeResult, openDirectPipe, openRelayPipeRace, probeDirectHost } from "./link";
import { cloudEndpointCandidates, prioritizeDirectEndpoints } from "../sidecar/cloud-race.mjs";

/**
 * A device's connection to one computer (`sidecar/remote-host.mjs`): calls,
 * and processes over there with their pipes over here, as `Transport`s the
 * store drives like local children.
 *
 * The connection is expected to break — a phone sleeps, changes network,
 * walks out of Wi-Fi range — and to come back without the conversation
 * noticing: messages are numbered and kept until acknowledged (`ReliableSession`),
 * the computer keeps the session and its agents for a while, and on the way
 * back each side sends what the other missed. Only when the computer no longer
 * has the session (it restarted, the device was away too long) do the
 * processes count as ended, and the store re-attaches them on the fresh session.
 */

/** A computer this device is paired with: where it was last, and the key it gave this device. */
export interface SavedHost {
  id: string;
  name: string;
  /** Node's name for its system: `darwin`, `win32`, `linux`. */
  platform: string;
  /** Its direct endpoints (`host:port`, `[ipv6]:port`, Tailscale, or `https://…`) when last seen. */
  addresses: string[];
  deviceId: string;
  /** base64url; it never leaves this device. */
  deviceKey: string;
  lastConnectedAt?: number;
  /** Project folders opened from this device, beside the computer's own list. */
  extraWorkspaces?: string[];
  /** The direct endpoint that last actually connected, tried first after a restart. Hosts may not re-advertise manual port-forwards or loopback test endpoints. */
  lastEndpoint?: string;
}

/** What to connect to, and what this device has to show for itself. */
export interface DelegatedTargetCredential {
  account: string;
  deviceId: string;
  devicePrivateKey: string | object;
  anchor: TrustAnchorCertificate;
  hostCertificate: HostEnrollmentCertificate;
  grant: DelegatedDeviceGrant;
}

export type Target =
  | { kind: "saved"; host: SavedHost }
  /** A pairing link's contents, or an address and a code typed by hand (no `hostId` then). `relay` is the cloud the link says the computer is linked to. */
  | { kind: "pair"; addresses: string[]; code: string; hostId?: string; name?: string; relay?: string; relayAuth?: { url: string; token: string } }
  /** A computer of the signed-in account this device is not paired with: reached through the relay, let in at the computer. */
  | { kind: "request"; hostId: string; name: string; addresses: string[] }
  /** A same-account computer enrolled in delegated trust: certificates prove both sides, no approval prompt. */
  | { kind: "delegated"; hostId: string; name: string; addresses: string[]; credential: DelegatedTargetCredential };

export type Route = "lan" | "tailscale" | "direct" | "relay";

export type LinkState =
  | { name: "idle" }
  | { name: "connecting" }
  /** The computer is asking its user: both screens show `sas`. */
  | { name: "approval"; sas: string }
  | { name: "online"; route: Route; endpoint?: string; latencyMs?: number }
  /** Not reachable now, and trying again on its own: `code` says why the last try failed, `since` when the first did. */
  | { name: "reconnecting"; code: string; since: number; attempt: number; retryAt?: number; reason?: string }
  /** Stopped, and needs the user: `code` says why (`describeFailure`). */
  | { name: "failed"; code: string; message: string };

export interface ConnectionHooks {
  /** The cloud sign-in, when there is one: the relay is a route then. */
  cloud(): { url: string; token: string } | undefined;
  /** How this device introduces itself. */
  device(): { name: string; platform: string; role?: "desktop" | "headless" | "mobile"; delegatedPublicKey?: string };
  /** The computer gave this device its key: keep it. */
  onPaired(host: SavedHost): void;
  /** The computer's name or addresses as of this connection. */
  onHost(host: HostDescription): void;
  /** A delegated trust chain issued by an enrolled host: public certificates only; the signing key never appears here. */
  onDelegation?(hostId: string, delegation: DeviceCredentials["delegation"]): void;
  /** Metadata-only cross-host session summary pushed by the host (never transcript rows). */
  onSessionSummary?(session: unknown, removed: boolean): void;
  /** A direct endpoint proved itself end to end: remember it for the next launch. */
  onEndpoint?(hostId: string, endpoint: string): void;
  /** The desktop app changed what it shares with its devices (`describeApp` in `sidecar/remote-host.mjs`): the projects, the archive, the agents' settings. */
  onHostInfo?(info: unknown): void;
  /** The computer no longer knows this device (it was removed there): forget its key. */
  onForgotten(hostId: string): void;
  /** The connection is up: the first time, and after each return. */
  onOnline?(): void;
  /** The computer had no record of the previous remote session (`resumed: false`): called after the fresh channel is attached and old processes are notified. */
  onSessionReset?(): void;
  /** A connection that was up has ended for good (`code` says why): called before its processes report their end. */
  onEnded?(code: string): void;
  /**
   * Optional override for opening a direct pipe (LAN/Tailscale/Direct-TLS).
   * Defaults to `openDirectPipe`; tests use it to simulate Wi-Fi ↔ 5G races.
   */
  dialDirect?(endpoint: string, expectHostId?: string, signal?: AbortSignal): Promise<DirectPipeResult>;
  /**
   * Optional override for probing whether a direct LAN endpoint is reachable
   * again while currently online on Tailscale/Direct/Relay. Defaults to
   * `probeDirectHost`.
   */
  probeHost?(endpoint: string, expectHostId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  /**
   * A batch of replayed/backlogged frames is ready to be applied. The hook owns
   * invoking `flush` — usually inside one silent store batch — so a reconnect
   * repaints once instead of once per frame. Without the hook the batcher
   * invokes `flush` itself.
   */
  onCatchupFlush?(flush: () => void, info: CatchupFlushInfo): void;
}

/** Why the processes of a lost session ended, as their exit says it. */
export const CONNECTION_LOST = "The connection to the computer was lost";

/** Failures no retry mends: the user has something to do first. */
const FATAL = new Set(["unknown_device", "revoked", "denied", "approval_expired", "version", "auth_failed", "not_allowed", "unauthorized", "not_found", "host_taken"]);
/** Which of two failed routes says more about why: the relay knows whether the computer is connected at all. */
const TELLING = ["unauthorized", "version", "not_found", "offline", "busy", "cloud_unreachable", "unreachable"];

const codeOf = (error: unknown) => (error instanceof RemoteError ? error.code : ((error as { code?: string })?.code ?? "unreachable"));
const rank = (error: unknown) => {
  const at = TELLING.indexOf(codeOf(error));
  return at < 0 ? TELLING.length : at;
};
const sameCloud = (a: string, b: string) => a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

/** A connection that stayed up this long counts as good: the reconnect wait starts over after it. */
const STABLE_MS = 30_000;

/** Head start given to direct routes (LAN, Tailscale, Direct-TLS) before the relay joins the race. */
const RELAY_DELAY_MS = 1_000;
/** Small staggers inside the direct tier: LAN is trusted first, Tailscale next, custom TLS last. */
const TAILSCALE_DELAY_MS = 100;
const DIRECT_DELAY_MS = 200;

/** Silence after an outbound frame before we probe the socket for a silent Wi-Fi ↔ cellular blackhole. */
const SEND_WATCHDOG_MS = 3_500;

/** How long a liveness probe waits for any inbound frame before declaring the socket dead. */
const PROBE_TIMEOUT_MS = 2_500;
/** Timeout for a silent LAN reachability check when returning to Wi-Fi from Tailscale/Direct/Relay. */
const LAN_UPGRADE_PROBE_MS = 800;

/** A slice of stdin: well under what one packet may carry. */
const STDIN_SLICE = 160_000;

/** A replay window ends after this much quiet when its boundary frame never arrives (older hosts have none). */
const CATCHUP_IDLE_MS = 300;
/** Even a pathological peer cannot keep an explicit catch-up window open past this absolute cap. */
const CATCHUP_MAX_MS = 10_000;
/** A heuristic OS-queue burst has no ordered end, so it can hold live output only briefly. */
const CATCHUP_IMPLICIT_MAX_MS = 300;
/** Queued output right after a foreground return is held briefly to tell a replay burst from live traffic. */
const CATCHUP_PREBUFFER_MS = 24;
const CATCHUP_PREBUFFER_STREAMS = 3;
/** One already-large queued chunk is worth treating as catch-up even when it is not part of a frame burst. */
const CATCHUP_PREBUFFER_BYTES = 1024;
/** How long after a foreground return/resumed attach a burst may still be recognized as catch-up. */
const CATCHUP_IMPLICIT_WINDOW_MS = 1_500;
/** Past this much replayed work the store additionally reconciles from the session snapshot instead of trusting a long parade. */
export const CATCHUP_SNAPSHOT_FRAMES = 200;
export const CATCHUP_SNAPSHOT_BYTES = 256 * 1024;

export type RemoteWireMessage = Record<string, unknown> & { op?: string; id?: number; pid?: number; data?: unknown };

export interface CatchupFlushInfo {
  /** Reliable frames received inside the window, before merging. */
  frames: number;
  /** Messages left after adjacent stream chunks and superseded snapshots were merged. */
  messages: number;
  /** Approximate wire bytes of those frames. */
  bytes: number;
  /** The count a protocol catch-up boundary announced (`0` for an implicitly detected burst). */
  expected: number;
  /** Whether the peer sent explicit `{"c":"start"}` … `{"c":"end"}` boundaries. */
  explicit: boolean;
  /** `false` when the link or the safety timeout cut the window short. */
  complete: boolean;
  /** Whether the raw backlog crossed the snapshot-reconciliation thresholds. */
  oversized: boolean;
  reason: "end" | "timeout" | "detach" | "reset";
}

type CatchupMessage = RemoteWireMessage;
const streamPartsKey = Symbol("catchupStreamParts");
type MergedStreamMessage = CatchupMessage & { [streamPartsKey]?: string[] };

const messageBytes = (message: CatchupMessage) => {
  const data = typeof message.data === "string" ? message.data.length : 0;
  return data + 96;
};

const isStreamMessage = (message: CatchupMessage) => (message.op === "stdout" || message.op === "stderr") && typeof message.data === "string";

const canMergeStream = (left: CatchupMessage, right: CatchupMessage) =>
  left.op === right.op && (left.op === "stdout" || left.op === "stderr") && left.pid === right.pid && typeof left.data === "string" && typeof right.data === "string";

const snapshotKey = (message: CatchupMessage) => {
  if (message.op === "host") return "host";
  if (message.op !== "session_summary") return undefined;
  const session = message.session as { sessionId?: unknown } | undefined;
  return typeof session?.sessionId === "string" ? `session:${session.sessionId}` : undefined;
};

/** Folds one frame into a catch-up queue without changing what the bytes mean. */
function mergeCatchupMessage(messages: CatchupMessage[], message: CatchupMessage) {
  const copy = { ...message };
  const key = snapshotKey(copy);
  if (key) {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (snapshotKey(messages[index]) === key) messages.splice(index, 1);
    }
  }
  const last = messages[messages.length - 1] as MergedStreamMessage | undefined;
  if (last && canMergeStream(last, copy)) {
    // Concatenating frame by frame would copy the whole backlog at every step.
    // Keep the pieces and materialize the one merged chunk as the batch flushes.
    const parts = last[streamPartsKey];
    if (parts) parts.push(copy.data as string);
    else last[streamPartsKey] = [last.data as string, copy.data as string];
    return;
  }
  messages.push(copy);
}

function materializeMergedStreams(messages: CatchupMessage[]) {
  for (const message of messages as MergedStreamMessage[]) {
    const parts = message[streamPartsKey];
    if (!parts) continue;
    message.data = parts.join("");
    delete message[streamPartsKey];
  }
}

/**
 * Holds the frames of one replay window and lets them out once. Explicit
 * protocol boundaries are the strong signal; the small foreground/reattach
 * prebuffer is the fallback for an older host, and for output the operating
 * system queued while the app itself was suspended without dropping the link.
 */
interface ActiveCatchup {
  explicit: boolean;
  expected: number;
  frames: number;
  bytes: number;
  messages: CatchupMessage[];
  idleTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
}

interface PrebufferCatchup {
  messages: CatchupMessage[];
  streamFrames: number;
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
}

export class CatchupBatcher {
  #dispatch: (message: CatchupMessage) => void;
  #dispatchBuffered: (message: CatchupMessage) => void;
  #flush: ((flush: () => void, info: CatchupFlushInfo) => void) | undefined;
  #idleMs: number;
  #active: ActiveCatchup | undefined;
  #prebuffer: PrebufferCatchup | undefined;
  #implicitUntil = 0;

  constructor(options: {
    dispatch: (message: CatchupMessage) => void;
    dispatchBuffered: (message: CatchupMessage) => void;
    flush?: (flush: () => void, info: CatchupFlushInfo) => void;
    idleMs?: number;
  }) {
    this.#dispatch = options.dispatch;
    this.#dispatchBuffered = options.dispatchBuffered;
    this.#flush = options.flush;
    this.#idleMs = options.idleMs ?? CATCHUP_IDLE_MS;
  }

  /** Whether a replay/burst window is currently collecting frames. */
  get active() {
    return this.#active !== undefined;
  }

  noteForeground(active: boolean) {
    if (active) this.#implicitUntil = Date.now() + CATCHUP_IMPLICIT_WINDOW_MS;
  }

  noteAttach(resumed: boolean) {
    if (resumed) this.#implicitUntil = Date.now() + CATCHUP_IMPLICIT_WINDOW_MS;
  }

  /** Opens an explicit protocol replay window. */
  start(count: number) {
    const prebuffer = this.#takePrebuffer();
    if (this.#active) {
      this.#active.explicit = true;
      this.#active.expected = Math.max(0, Math.floor(count) || 0);
      // An explicit end is ordered behind the replay on the same channel: only the
      // absolute cap is a fallback for it. Idle silence belongs to heuristic bursts,
      // where there is no boundary frame to wait for.
      if (this.#active.idleTimer !== undefined) {
        clearTimeout(this.#active.idleTimer);
        this.#active.idleTimer = undefined;
      }
      if (prebuffer) for (const message of prebuffer.messages) this.#appendActive(message);
      return;
    }
    this.#active = this.#newActive(true, Math.max(0, Math.floor(count) || 0));
    if (prebuffer) for (const message of prebuffer.messages) this.#appendActive(message);
  }

  /** The peer closed its explicit replay window. */
  end() {
    this.#finish("end", true);
  }

  /** The channel went away inside a window: apply what verifiably arrived, once. */
  abort(reason: "detach" | "reset" = "detach") {
    this.#finish(reason, false);
  }

  /** A deliberate close: nobody is going to look at a partial batch. */
  cancel() {
    this.#clearActive();
    this.#clearPrebuffer();
    this.#implicitUntil = 0;
  }

  /** The reliable session is being replaced; nothing further can belong to the old window. */
  reset() {
    this.abort("reset");
    const prebuffer = this.#takePrebuffer();
    if (prebuffer) for (const message of prebuffer.messages) this.#dispatch(message);
    this.#implicitUntil = 0;
  }

  /** Receives one reliable-session message, either holding it in the window or dispatching it now. */
  message(message: CatchupMessage) {
    if (this.#active) {
      this.#appendActive(message);
      return;
    }
    if (this.#prebuffer) {
      this.#appendPrebuffer(message);
      return;
    }
    if (isStreamMessage(message) && Date.now() <= this.#implicitUntil) {
      const timer = setTimeout(() => this.#flushPrebuffer(), CATCHUP_PREBUFFER_MS);
      (timer as { unref?: () => void }).unref?.();
      const prebuffer = { messages: [{ ...message }], streamFrames: 1, bytes: messageBytes(message), timer };
      this.#prebuffer = prebuffer;
      if (prebuffer.bytes >= CATCHUP_PREBUFFER_BYTES) this.#activateImplicit(prebuffer);
      return;
    }
    this.#dispatch(message);
  }

  #newActive(explicit: boolean, expected: number): ActiveCatchup {
    const active: ActiveCatchup = { explicit, expected, frames: 0, bytes: 0, messages: [] };
    active.maxTimer = setTimeout(
      () => {
        if (this.#active === active) this.#finish("timeout", false);
      },
      explicit ? CATCHUP_MAX_MS : CATCHUP_IMPLICIT_MAX_MS,
    );
    (active.maxTimer as { unref?: () => void }).unref?.();
    return active;
  }

  #appendActive(message: CatchupMessage) {
    const active = this.#active;
    if (!active) return;
    active.frames++;
    active.bytes += messageBytes(message);
    mergeCatchupMessage(active.messages, message);
    if (active.idleTimer !== undefined) clearTimeout(active.idleTimer);
    if (!active.explicit) {
      active.idleTimer = setTimeout(() => {
        if (this.#active === active) this.#finish("timeout", false);
      }, this.#idleMs);
      (active.idleTimer as { unref?: () => void }).unref?.();
    }
  }

  #appendPrebuffer(message: CatchupMessage) {
    const prebuffer = this.#prebuffer;
    if (!prebuffer) return;
    prebuffer.messages.push({ ...message });
    prebuffer.bytes += messageBytes(message);
    if (isStreamMessage(message)) prebuffer.streamFrames++;
    if (prebuffer.streamFrames >= CATCHUP_PREBUFFER_STREAMS || prebuffer.bytes >= CATCHUP_PREBUFFER_BYTES) this.#activateImplicit(prebuffer);
  }

  #activateImplicit(prebuffer: PrebufferCatchup) {
    clearTimeout(prebuffer.timer);
    this.#prebuffer = undefined;
    this.#active = this.#newActive(false, 0);
    for (const message of prebuffer.messages) this.#appendActive(message);
  }

  #flushPrebuffer() {
    const prebuffer = this.#prebuffer;
    if (!prebuffer) return;
    clearTimeout(prebuffer.timer);
    this.#prebuffer = undefined;
    if (prebuffer.streamFrames >= CATCHUP_PREBUFFER_STREAMS || prebuffer.bytes >= CATCHUP_PREBUFFER_BYTES) {
      this.#activateImplicit(prebuffer);
      return;
    }
    for (const message of prebuffer.messages) this.#dispatch(message);
  }

  #takePrebuffer() {
    const prebuffer = this.#prebuffer;
    if (!prebuffer) return undefined;
    clearTimeout(prebuffer.timer);
    this.#prebuffer = undefined;
    return prebuffer;
  }

  #clearPrebuffer() {
    const prebuffer = this.#takePrebuffer();
    prebuffer?.messages.splice(0);
  }

  #clearActive() {
    const active = this.#active;
    if (!active) return;
    if (active.idleTimer !== undefined) clearTimeout(active.idleTimer);
    if (active.maxTimer !== undefined) clearTimeout(active.maxTimer);
    this.#active = undefined;
    active.messages.splice(0);
  }

  #finish(reason: CatchupFlushInfo["reason"], complete: boolean) {
    const active = this.#active;
    if (!active) return;
    if (active.idleTimer !== undefined) clearTimeout(active.idleTimer);
    if (active.maxTimer !== undefined) clearTimeout(active.maxTimer);
    this.#active = undefined;
    if (!active.messages.length) return;
    const info: CatchupFlushInfo = {
      frames: active.frames,
      messages: active.messages.length,
      bytes: active.bytes,
      expected: active.expected,
      explicit: active.explicit,
      complete,
      oversized: active.frames > CATCHUP_SNAPSHOT_FRAMES || active.bytes > CATCHUP_SNAPSHOT_BYTES,
      reason,
    };
    materializeMergedStreams(active.messages);
    let delivered = false;
    const deliver = () => {
      if (delivered) return;
      delivered = true;
      for (const message of active.messages) {
        try {
          this.#dispatchBuffered(message);
        } catch (error) {
          console.warn("remote: a catch-up message handler failed", error);
        }
      }
    };
    if (!this.#flush) {
      deliver();
      return;
    }
    try {
      this.#flush(deliver, info);
    } catch (error) {
      console.warn("remote: the catch-up flush hook failed", error);
      deliver();
    }
  }
}

type JsonObject = Record<string, unknown>;
type StreamEntry = { line: string; record?: JsonObject; inner?: JsonObject; dirty?: boolean; drop?: boolean };

const objectOf = (value: unknown): JsonObject | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined);

function streamEntries(input: string) {
  const end = input.lastIndexOf("\n");
  if (end < 0) return { entries: [] as StreamEntry[], tail: input };
  const complete = input.slice(0, end);
  return {
    entries: complete ? complete.split("\n").map((line) => ({ line }) as StreamEntry) : [],
    tail: input.slice(end + 1),
  };
}

function joinStreamEntries(entries: StreamEntry[], tail: string) {
  const lines = entries.filter((entry) => !entry.drop).map((entry) => (entry.dirty && entry.record ? JSON.stringify(entry.record) : entry.line));
  return `${lines.length ? `${lines.join("\n")}\n` : ""}${tail}`;
}

const deltaEndType: Record<string, string> = { text_delta: "text_end", thinking_delta: "thinking_end", toolcall_delta: "toolcall_end" };
const endDeltaType: Record<string, string> = { text_end: "text_delta", thinking_end: "thinking_delta", toolcall_end: "toolcall_delta" };

function deltaParts(record: JsonObject | undefined) {
  if (record?.type !== "message_update") return undefined;
  const event = objectOf(record.assistantMessageEvent);
  const type = event?.type;
  const contentIndex = event?.contentIndex;
  if (typeof type !== "string" || typeof contentIndex !== "number" || !event) return undefined;
  return { event, type, contentIndex };
}

/**
 * Compacts one concatenated Pi JSONL stream for replay only. Deltas of one
 * content block concatenate; once its authoritative `*_end` is present the
 * deltas are redundant. Unparseable lines and unknown records are preserved
 * byte-for-byte, and a trailing partial line is never touched.
 */
export function compactPiProtocolStream(input: string): string {
  const { entries, tail } = streamEntries(input);
  if (!entries.length) return input;
  const open = new Map<string, StreamEntry>();
  for (const entry of entries) {
    try {
      entry.record = JSON.parse(entry.line) as JsonObject;
    } catch {
      open.clear();
      continue;
    }
    const parts = deltaParts(entry.record);
    if (!parts) {
      open.clear();
      continue;
    }
    const { event, type, contentIndex } = parts;
    if (type in deltaEndType) {
      if (typeof event.delta !== "string") continue;
      const key = `${type}:${contentIndex}`;
      const prior = open.get(key);
      if (!prior?.record) {
        open.set(key, entry);
        continue;
      }
      const priorParts = deltaParts(prior.record);
      if (!priorParts) continue;
      priorParts.event.delta = `${priorParts.event.delta as string}${event.delta}`;
      if ("usage" in entry.record) prior.record.usage = entry.record.usage;
      prior.dirty = true;
      entry.drop = true;
      continue;
    }
    const deltaType = endDeltaType[type];
    if (!deltaType) continue;
    const key = `${deltaType}:${contentIndex}`;
    const prior = open.get(key);
    if (prior) {
      prior.drop = true;
      open.delete(key);
    }
  }
  return joinStreamEntries(entries, tail);
}

/**
 * The same replay compaction one layer up, for the daemon link: outer records
 * stay ordered, repeated id-less session snapshots keep only their newest form,
 * and nested `out` lines compact as Pi JSONL per session.
 */
export function compactDaemonProtocolStream(input: string): string {
  const { entries, tail } = streamEntries(input);
  if (!entries.length) return input;
  const open = new Map<string, StreamEntry>();
  const sessionPushes = new Map<string, StreamEntry>();
  const clearSession = (sessionId: string) => {
    for (const key of [...open.keys()]) if (key.startsWith(`${sessionId}:`)) open.delete(key);
  };
  for (const entry of entries) {
    try {
      entry.record = JSON.parse(entry.line) as JsonObject;
    } catch {
      continue;
    }
    const record = entry.record;
    if (record.type === "session" && typeof record.id !== "string") {
      const session = objectOf(record.session);
      const sessionId = session?.id;
      if (typeof sessionId === "string" && sessionId) {
        const prior = sessionPushes.get(sessionId);
        if (prior) prior.drop = true;
        sessionPushes.set(sessionId, entry);
      }
      continue;
    }
    if (record.type !== "out" || typeof record.sessionId !== "string" || typeof record.line !== "string") continue;
    const sessionId = record.sessionId;
    try {
      entry.inner = JSON.parse(record.line) as JsonObject;
    } catch {
      clearSession(sessionId);
      continue;
    }
    const parts = deltaParts(entry.inner);
    if (!parts) {
      clearSession(sessionId);
      continue;
    }
    const { event, type, contentIndex } = parts;
    if (type in deltaEndType) {
      if (typeof event.delta !== "string") continue;
      const key = `${sessionId}:${type}:${contentIndex}`;
      const prior = open.get(key);
      if (!prior?.record || !prior.inner) {
        open.set(key, entry);
        continue;
      }
      const priorParts = deltaParts(prior.inner);
      if (!priorParts) continue;
      priorParts.event.delta = `${priorParts.event.delta as string}${event.delta}`;
      if ("usage" in entry.inner) prior.inner.usage = entry.inner.usage;
      prior.record.line = JSON.stringify(prior.inner);
      prior.dirty = true;
      entry.drop = true;
      continue;
    }
    const deltaType = endDeltaType[type];
    if (!deltaType) continue;
    const key = `${sessionId}:${deltaType}:${contentIndex}`;
    const prior = open.get(key);
    if (prior) {
      prior.drop = true;
      open.delete(key);
    }
  }
  return joinStreamEntries(entries, tail);
}

interface RemoteProc {
  kind: "agent" | "daemon";
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  early: { stdout: string; stderr: string };
  exitHandlers: Array<(exit: Exit) => void>;
  exited?: Exit;
  started?: { resolve: () => void; reject: (error: Error) => void };
}

interface PendingReset {
  calls: Array<{ resolve: (data: unknown) => void; reject: (error: Error) => void }>;
  procs: RemoteProc[];
}

export class RemoteConnection {
  readonly state = signal<LinkState>({ name: "idle" });
  #target: Target;
  #hooks: ConnectionHooks;
  #session = new ReliableSession();
  #sid: string | undefined;
  #credentials: DeviceCredentials | undefined;
  #hostId: string | undefined;
  #addresses: string[];
  #lastGoodEndpoint: string | undefined;
  #name: string;
  #closed = false;
  #running = false;
  #everOnline = false;
  #foreground = true;
  /** When the tries now under way began to fail: what `reconnecting` reports as `since`. */
  #downSince = 0;
  #calls = new Map<number, { resolve: (data: unknown) => void; reject: (error: Error) => void }>();
  #procs = new Map<number, RemoteProc>();
  #nextCall = 1;
  #nextPid = 1;
  /** Ends the wait between two tries (or the background pause). */
  #wake: (() => void) | undefined;
  /** Aborts the currently running dial or handshake attempt. */
  #attemptAbort: AbortController | undefined;
  /** Set when `wake({ resetBackoff: true })` asks for the next retry to start from attempt 0. */
  #resetBackoff = false;
  /** Set when a failed foreground probe asks to redial immediately without sleeping first. */
  #immediateReconnect = false;
  /** Settles when the attached channel is gone. */
  #detached: (() => void) | undefined;
  /** Why the channel ended, when the session says (`timeout` for a dead peer). */
  #detachError: unknown;
  /** Armed when an outbound frame leaves while connected; cleared on any inbound message. */
  #watchdog: ReturnType<typeof setTimeout> | undefined;
  /** Coalesces concurrent liveness probes into one in-flight check. */
  #probePromise: Promise<boolean> | undefined;
  /** Coalesces concurrent silent LAN-upgrade checks on foreground return / wake. */
  #lanUpgradePromise: Promise<boolean> | undefined;
  #lanUpgradeAbort: AbortController | undefined;
  /** Merges replayed or OS-queued output so the store can apply it as one silent batch. */
  #catchup = new CatchupBatcher({
    dispatch: (message) => this.#receive(message),
    dispatchBuffered: (message) => this.#receiveBuffered(message),
    flush: (flush, info) => {
      if (this.#hooks.onCatchupFlush) this.#hooks.onCatchupFlush(flush, info);
      else flush();
    },
  });

  constructor(target: Target, hooks: ConnectionHooks) {
    this.#target = target;
    this.#hooks = hooks;
    if (target.kind === "saved") {
      this.#credentials = { deviceId: target.host.deviceId, deviceKey: target.host.deviceKey };
      this.#hostId = target.host.id;
      this.#addresses = target.host.addresses;
      this.#lastGoodEndpoint = target.host.lastEndpoint;
      this.#name = target.host.name;
    } else if (target.kind === "delegated") {
      this.#hostId = target.hostId;
      this.#addresses = target.addresses;
      this.#name = target.name;
    } else {
      this.#hostId = target.hostId;
      this.#addresses = target.addresses;
      this.#name = target.name ?? "";
    }
    this.#wire();
  }

  /** The computer's id, once known (a pairing by hand learns it from the computer). */
  get hostId() {
    return this.#hostId;
  }

  get hostName() {
    return this.#name;
  }

  /** The direct endpoints currently known for this computer (LAN, Tailscale, private IP/VPN, custom TLS). */
  get addresses(): readonly string[] {
    return this.#addresses;
  }

  /** Replaces the candidate direct endpoints (LAN / Tailscale / custom TLS) for future dials. */
  updateAddresses(addresses: string[]) {
    const next = [...new Set(addresses.map((a) => a.trim()).filter(Boolean))];
    this.#addresses = next;
    if (this.#lastGoodEndpoint && !next.includes(this.#lastGoodEndpoint)) {
      this.#lastGoodEndpoint = undefined;
    }
  }

  /** Connects, and keeps the connection up until `close()`. Safe to call again after a failure. */
  start() {
    if (this.#running || this.#closed) return;
    this.#running = true;
    void this.#run().finally(() => {
      this.#running = false;
    });
  }

  /**
   * Tries now instead of waiting out the current backoff or a hung dial/handshake:
   * the app came to the front, the device woke, or the user tapped retry.
   */
  wake(opts?: { resetBackoff?: boolean }) {
    if (this.#closed) return;
    if (opts?.resetBackoff) this.#resetBackoff = true;
    this.#attemptAbort?.abort();
    this.#wake?.();
    if (this.state().name === "failed") this.start();
  }

  /**
   * Tracks whether the app is in the foreground:
   * - backgrounded: pauses keepalive timers and background reconnect burn.
   * - foregrounded: resumes keepalives; if online runs a fast `probe(2500)`
   *   (triggering immediate reconnect with reset backoff on failure), if
   *   reconnecting wakes immediately with reset backoff.
   */
  setForeground(active: boolean) {
    if (this.#closed) return;
    const was = this.#foreground;
    this.#foreground = active;
    this.#session.setBackground(!active);
    if (!active) {
      this.#clearWatchdog();
      this.#lanUpgradeAbort?.abort();
      return;
    }
    if (was) return;
    this.#catchup.noteForeground(true);
    const now = this.state().name;
    if (now === "online") {
      void this.#probeNow(PROBE_TIMEOUT_MS, { upgradeLan: true });
    } else if (now === "reconnecting") {
      this.wake({ resetBackoff: true });
    }
  }

  /**
   * Checks that the connection held is still alive with an unnumbered
   * `ReliableSession.probe(ms)` frame (no `#log` pollution, no leaked timer).
   * If not online, wakes reconnection immediately. When online on a non-LAN
   * route (Tailscale/Direct/Relay), also silently probes LAN to upgrade back
   * to lower latency if the phone returned to home Wi-Fi.
   */
  checkAlive(ms = PROBE_TIMEOUT_MS): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    if (this.state().name !== "online") {
      this.wake({ resetBackoff: true });
      return Promise.resolve(false);
    }
    return this.#probeNow(ms, { upgradeLan: true });
  }

  /**
   * Forces a fresh route race immediately — e.g. upgrading off `"relay"` to a
   * newly reachable LAN/Tailscale/Direct endpoint — while keeping the reliable
   * session (`#sid`) so in-flight messages and processes survive seamlessly.
   */
  redial() {
    if (this.#closed) return;
    this.#lanUpgradeAbort?.abort();
    this.#resetBackoff = true;
    this.#immediateReconnect = true;
    if (this.state().name === "online" && this.#session.attached) {
      this.#clearWatchdog();
      this.#probePromise = undefined;
      this.#detachError = new RemoteError("closed", "Reconnecting");
      this.#session.detach();
      this.#detached?.();
      return;
    }
    this.wake({ resetBackoff: true });
  }

  /** Ends the connection and tells the computer to keep nothing for it. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#catchup.cancel();
    this.#clearWatchdog();
    this.#lanUpgradeAbort?.abort();
    this.#attemptAbort?.abort();
    if (this.#session.attached) this.#session.send({ op: "bye" });
    const session = this.#session;
    // Give the goodbye a moment to leave before the channel closes.
    setTimeout(() => session.detach(), 150);
    this.#wake?.();
    this.#detached?.();
    this.#endEverything(CONNECTION_LOST);
    this.state.set({ name: "idle" });
  }

  /** Asks the computer for `name` (`CALLS` in `sidecar/remote-host.mjs`). */
  call<T>(name: string, args?: Record<string, unknown>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(CONNECTION_LOST));
    const id = this.#nextCall++;
    return new Promise<T>((resolve, reject) => {
      this.#calls.set(id, { resolve: resolve as (data: unknown) => void, reject });
      this.#send({ op: "call", id, name, args });
    });
  }

  /**
   * Starts a process on the computer: an agent (`options` are `StartAgentOptions`)
   * or a link to its session daemon. Resolves with its pipes once it runs; rejects
   * with the computer's reason when it could not start.
   */
  spawn(kind: "agent" | "daemon", options?: unknown): Promise<Transport> {
    if (this.#closed) return Promise.reject(new Error(CONNECTION_LOST));
    const pid = this.#nextPid++;
    const proc: RemoteProc = { kind, early: { stdout: "", stderr: "" }, exitHandlers: [] };
    this.#procs.set(pid, proc);
    const send = (message: Record<string, unknown>) => {
      if (!proc.exited) this.#send({ ...message, pid });
    };
    const transport: Transport = {
      write: (text) => {
        if (proc.exited) throw new Error("Process has exited");
        for (let start = 0; start < text.length; ) {
          let end = Math.min(start + STDIN_SLICE, text.length);
          // Never between the halves of one character: each slice is encoded on its own over there.
          if (end < text.length && (text.charCodeAt(end) & 0xfc00) === 0xdc00) end--;
          send({ op: "stdin", data: text.slice(start, end) });
          start = end;
        }
      },
      onStdout: (handler) => {
        proc.stdout = handler;
        if (proc.early.stdout) handler(proc.early.stdout);
        proc.early.stdout = "";
      },
      onStderr: (handler) => {
        proc.stderr = handler;
        if (proc.early.stderr) handler(proc.early.stderr);
        proc.early.stderr = "";
      },
      onExit: (handler) => {
        if (proc.exited) queueMicrotask(() => handler(proc.exited!));
        else proc.exitHandlers.push(handler);
      },
      end: () => send({ op: "end" }),
      kill: () => send({ op: "kill" }),
    };
    return new Promise<Transport>((resolve, reject) => {
      proc.started = { resolve: () => resolve(transport), reject };
      this.#send({ op: "spawn", pid, kind, options });
    });
  }

  #send(message: Record<string, unknown>) {
    this.#session.send(message);
    this.#armWatchdog();
  }

  #armWatchdog() {
    if (!this.#foreground || !this.#session.attached || this.#closed || this.#watchdog || this.#probePromise) return;
    this.#watchdog = setTimeout(() => {
      this.#watchdog = undefined;
      if (!this.#foreground || !this.#session.attached || this.#closed) return;
      void this.#probeNow(PROBE_TIMEOUT_MS);
    }, SEND_WATCHDOG_MS);
  }

  #clearWatchdog() {
    if (this.#watchdog === undefined) return;
    clearTimeout(this.#watchdog);
    this.#watchdog = undefined;
  }

  #probeNow(ms = PROBE_TIMEOUT_MS, opts?: { upgradeLan?: boolean }): Promise<boolean> {
    this.#clearWatchdog();
    if (this.#probePromise) return this.#probePromise;
    const run = this.#session
      .probe(ms)
      .then((ok) => {
        if (!ok && !this.#closed && this.#foreground && this.#probePromise === run) {
          this.#immediateReconnect = true;
          this.wake({ resetBackoff: true });
        } else if (ok && opts?.upgradeLan && !this.#closed && this.#foreground) {
          void this.#maybeUpgradeToLan();
        }
        return ok;
      })
      .finally(() => {
        if (this.#probePromise === run) this.#probePromise = undefined;
      });
    this.#probePromise = run;
    return run;
  }

  /**
   * Silently probes known LAN candidates while online on Tailscale, Direct-TLS,
   * or Relay. Only triggers `redial()` once a LAN endpoint proves it belongs to
   * this computer, keeping the live non-LAN socket untouched when still away.
   */
  #maybeUpgradeToLan(): Promise<boolean> {
    if (this.#closed || !this.#foreground || !this.#hostId) return Promise.resolve(false);
    const current = this.state();
    if (current.name !== "online" || current.route === "lan") return Promise.resolve(false);
    const lanCandidates = prioritizeDirectEndpoints(this.#addresses, this.#lastGoodEndpoint).filter(
      (candidate) => candidate.kind === "lan" && candidate.endpoint !== current.endpoint,
    );
    if (!lanCandidates.length) return Promise.resolve(false);
    if (this.#lanUpgradePromise) return this.#lanUpgradePromise;

    const hostId = this.#hostId;
    const probe = this.#hooks.probeHost ?? probeDirectHost;
    const abort = new AbortController();
    this.#lanUpgradeAbort = abort;

    const run = new Promise<boolean>((resolve) => {
      let settled = false;
      let pending = lanCandidates.length;
      const done = (found: boolean) => {
        if (settled) return;
        settled = true;
        abort.abort();
        resolve(found);
      };
      for (const candidate of lanCandidates) {
        Promise.resolve(probe(candidate.endpoint, hostId, LAN_UPGRADE_PROBE_MS, abort.signal)).then(
          (reachable) => {
            if (reachable) {
              done(true);
              return;
            }
            if (--pending === 0) done(false);
          },
          () => {
            if (--pending === 0) done(false);
          },
        );
      }
    })
      .then((reachable) => {
        if (reachable && !this.#closed && this.#foreground) {
          const now = this.state();
          if (now.name === "online" && now.route !== "lan") {
            this.redial();
            return true;
          }
        }
        return false;
      })
      .finally(() => {
        if (this.#lanUpgradeAbort === abort) this.#lanUpgradeAbort = undefined;
        if (this.#lanUpgradePromise === run) this.#lanUpgradePromise = undefined;
      });

    this.#lanUpgradePromise = run;
    return run;
  }

  #wire() {
    this.#session.setBackground(!this.#foreground);
    this.#session.onMessage = (message) => {
      this.#clearWatchdog();
      this.#catchup.message(message);
    };
    this.#session.onCatchupStart = (count) => this.#catchup.start(count);
    this.#session.onCatchupEnd = (complete) => {
      if (complete) this.#catchup.end();
      else this.#catchup.abort("detach");
    };
    this.#session.onDetach = (failure) => {
      this.#clearWatchdog();
      this.#detachError = failure;
      this.#detached?.();
    };
    // More waiting than can be kept: the session cannot be carried on, so it starts over.
    this.#session.onOverflow = () => {
      const pending = this.#resetSession();
      this.#notifyReset(pending);
      this.#detached?.();
    };
  }

  #receive(message: { op?: string; id?: number; pid?: number; ok?: boolean; data?: unknown; error?: string; code?: number | null; signal?: string | null }) {
    switch (message.op) {
      case "result": {
        const waiting = this.#calls.get(message.id ?? -1);
        if (!waiting) return;
        this.#calls.delete(message.id!);
        if (message.ok) waiting.resolve(message.data);
        else waiting.reject(new Error(message.error || "The computer refused"));
        return;
      }
      case "pong":
        return;
      case "host": {
        const host = (message.data as { host?: HostDescription } | undefined)?.host;
        if (host && typeof host === "object" && typeof host.id === "string") {
          if (typeof host.name === "string" && host.name) this.#name = host.name;
          if (Array.isArray(host.addresses) && host.addresses.length) this.#addresses = host.addresses;
          this.#hooks.onHost(host);
        }
        this.#hooks.onHostInfo?.(message.data);
        return;
      }
      case "session_summary":
        this.#hooks.onSessionSummary?.((message as { session?: unknown }).session, (message as { removed?: boolean }).removed === true);
        return;
      case "spawned": {
        const proc = this.#procs.get(message.pid ?? -1);
        proc?.started?.resolve();
        if (proc) proc.started = undefined;
        return;
      }
      case "stdout":
      case "stderr": {
        const proc = this.#procs.get(message.pid ?? -1);
        if (!proc || typeof message.data !== "string") return;
        const handler = proc[message.op];
        if (handler) handler(message.data);
        else proc.early[message.op] += message.data;
        return;
      }
      case "exit": {
        const proc = this.#procs.get(message.pid ?? -1);
        if (!proc) return;
        this.#procs.delete(message.pid!);
        this.#finish(proc, { code: message.code, signal: message.signal, error: message.error });
        return;
      }
    }
  }

  /** Applies one message of a merged catch-up batch, first folding replayed JSONL deltas into their final shape. */
  #receiveBuffered(message: CatchupMessage) {
    if (message.op === "stdout" && typeof message.data === "string" && typeof message.pid === "number") {
      const proc = this.#procs.get(message.pid);
      if (proc?.kind === "daemon") {
        this.#receive({ ...message, data: compactDaemonProtocolStream(message.data) });
        return;
      }
      if (proc?.kind === "agent") {
        this.#receive({ ...message, data: compactPiProtocolStream(message.data) });
        return;
      }
    }
    this.#receive(message);
  }

  #finish(proc: RemoteProc, exit: Exit) {
    if (proc.exited) return;
    proc.exited = exit;
    if (proc.started) {
      proc.started.reject(new Error(exit.error || "The process could not start"));
      proc.started = undefined;
    }
    for (const handler of proc.exitHandlers.splice(0)) {
      try {
        handler(exit);
      } catch {}
    }
  }

  #endEverything(why: string) {
    for (const waiting of this.#calls.values()) waiting.reject(new Error(why));
    this.#calls.clear();
    const procs = [...this.#procs.values()];
    this.#procs.clear();
    for (const proc of procs) this.#finish(proc, { error: why, linkLost: true });
  }

  /**
   * Swaps in a fresh `ReliableSession` and snapshots the old session's calls
   * and processes so they can be notified *after* the replacement channel is
   * attached (`#notifyReset`).
   */
  #resetSession(): PendingReset {
    this.#catchup.reset();
    this.#clearWatchdog();
    this.#session.onDetach = () => {};
    this.#session.onOverflow = () => {};
    this.#session.detach();
    this.#session = new ReliableSession();
    this.#sid = undefined;
    this.#wire();
    const calls = [...this.#calls.values()];
    this.#calls.clear();
    const procs = [...this.#procs.values()];
    this.#procs.clear();
    return { calls, procs };
  }

  #notifyReset(pending: PendingReset) {
    for (const waiting of pending.calls) waiting.reject(new Error(CONNECTION_LOST));
    for (const proc of pending.procs) this.#finish(proc, { error: CONNECTION_LOST, linkLost: true });
  }

  #auth(): ClientAuth {
    if (this.#credentials) return { kind: "device", deviceId: this.#credentials.deviceId, deviceKey: fromBase64Url(this.#credentials.deviceKey) };
    if (this.#target.kind === "pair") return { kind: "pair", code: this.#target.code };
    if (this.#target.kind === "delegated") {
      const credential = this.#target.credential;
      return {
        kind: "delegated",
        deviceId: credential.deviceId,
        devicePrivateKey: credential.devicePrivateKey,
        account: credential.account,
        hostId: this.#target.hostId,
        anchor: credential.anchor,
        hostCertificate: credential.hostCertificate,
        grant: credential.grant,
      };
    }
    return { kind: "request" };
  }

  /**
   * Tiered dial race with cancellation:
   * - Direct endpoints (`lastGoodEndpoint` first, then LAN / Tailscale / Direct-TLS)
   *   start immediately in parallel.
   * - Relay joins after `RELAY_DELAY_MS` (1000ms), or immediately (`0ms`) as soon as
   *   every direct dial fails.
   * - The first winner aborts the `AbortController` so every losing fetch/WebSocket
   *   closes immediately instead of lingering against nsh's 32-WS cap.
   */
  #dial(outerSignal: AbortSignal): Promise<{ pipe: Pipe; route: Route; endpoint?: string; latencyMs: number }> {
    if (outerSignal.aborted) return Promise.reject(new RemoteError("aborted", "Cancelled"));
    const cloud = this.#target.kind === "pair" && this.#target.relayAuth ? this.#target.relayAuth : this.#hooks.cloud();
    const hostId = this.#hostId;
    // A device asking to be let in has only the relay's word for who it is: that request goes through the relay alone.
    const candidates =
      this.#credentials || this.#target.kind === "pair" || this.#target.kind === "delegated" ? prioritizeDirectEndpoints(this.#addresses, this.#lastGoodEndpoint) : [];
    // A pairing link names the cloud the computer is linked to: signed in to a
    // different one, the relay route can only refuse, so it is not tried. Regional
    // endpoints the user explicitly configured are one trusted cluster; an
    // arbitrary `r=` URL still cannot talk this device into sending its token away.
    const wanted = this.#target.kind === "pair" ? this.#target.relay : undefined;
    const configured = cloud ? cloudEndpointCandidates(cloud.url, configuredCloudEndpoints()) : [];
    const trustedWanted = wanted ? configured.find((url) => sameCloud(url, wanted)) : undefined;
    const relayed = Boolean(cloud && hostId && (!wanted || trustedWanted));
    const relayUrls = relayed
      ? trustedWanted
        ? [trustedWanted, ...configured.filter((url) => !sameCloud(url, trustedWanted))]
        : configured
      : [];
    if (!candidates.length && !relayed) {
      return Promise.reject(new RemoteError("unreachable", "No way to reach the computer"));
    }

    return new Promise((resolve, reject) => {
      const dialAbort = new AbortController();
      let settled = false;
      let directPending = candidates.length;
      let relayStarted = false;
      let relayTimer: ReturnType<typeof setTimeout> | undefined;
      const tierTimers: Array<ReturnType<typeof setTimeout>> = [];
      let pending = candidates.length + (relayed ? 1 : 0);
      let worst: unknown = new RemoteError("unreachable", "No way to reach the computer");

      const groups: Record<"lan" | "tailscale" | "direct", typeof candidates> = { lan: [], tailscale: [], direct: [] };
      const tierPending: Record<"lan" | "tailscale" | "direct", number> = { lan: 0, tailscale: 0, direct: 0 };
      const tierStarted = new Set<string>();
      for (const candidate of candidates) {
        groups[candidate.kind].push(candidate);
        tierPending[candidate.kind]++;
      }

      const finish = (cb: () => void): boolean => {
        if (settled) return false;
        settled = true;
        if (relayTimer !== undefined) {
          clearTimeout(relayTimer);
          relayTimer = undefined;
        }
        for (const timer of tierTimers.splice(0)) clearTimeout(timer);
        outerSignal.removeEventListener("abort", onOuterAbort);
        dialAbort.abort();
        cb();
        return true;
      };

      const onOuterAbort = () => {
        finish(() => reject(new RemoteError("aborted", "Cancelled")));
      };
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });

      const dialDirect = this.#hooks.dialDirect ?? openDirectPipe;

      const startEndpoint = (candidate: (typeof candidates)[number]) => {
        if (settled) return;
        const epStart = Date.now();
        dialDirect(candidate.endpoint, hostId, dialAbort.signal).then(
          ({ pipe, route, endpoint }) => {
            if (!finish(() => resolve({ pipe, route, endpoint, latencyMs: Date.now() - epStart }))) {
              pipe.close();
            }
          },
          (error) => onFail(error, true, candidate.kind),
        );
      };

      const startTier = (kind: "lan" | "tailscale" | "direct") => {
        if (tierStarted.has(kind) || settled || !groups[kind].length) return;
        tierStarted.add(kind);
        for (const candidate of groups[kind]) startEndpoint(candidate);
      };

      const maybeAdvanceTiers = () => {
        for (const kind of ["lan", "tailscale", "direct"] as const) {
          if (tierPending[kind] > 0) return;
          const rest = (["lan", "tailscale", "direct"] as const).slice((["lan", "tailscale", "direct"] as const).indexOf(kind) + 1);
          const next = rest.find((entry) => groups[entry].length > 0);
          if (next) startTier(next);
        }
      };

      const onFail = (error: unknown, isDirect: boolean, kind?: "lan" | "tailscale" | "direct") => {
        if (settled) return;
        if (codeOf(error) !== "aborted" && rank(error) < rank(worst)) worst = error;
        if (isDirect) {
          directPending--;
          if (kind) {
            tierPending[kind]--;
            maybeAdvanceTiers();
          }
          if (directPending === 0 && relayed && !relayStarted) startRelay();
        }
        if (--pending === 0) {
          finish(() => reject(worst));
        }
      };

      const startRelay = () => {
        if (!relayed || relayStarted || settled) return;
        relayStarted = true;
        if (relayTimer !== undefined) {
          clearTimeout(relayTimer);
          relayTimer = undefined;
        }
        const relayStart = Date.now();
        openRelayPipeRace(relayUrls, cloud!.token, hostId!, this.#hooks.device(), dialAbort.signal).then(
          ({ pipe, url }) => {
            if (!finish(() => resolve({ pipe, route: "relay", endpoint: url, latencyMs: Date.now() - relayStart }))) {
              pipe.close();
            }
          },
          (error) => onFail(error, false),
        );
      };

      // Staggers are relative to the direct tiers that exist: a host with only
      // Tailscale is dialed immediately, while one with LAN + Tailscale + TLS
      // still gives LAN its short head start.
      let tierDelay = 0;
      for (const kind of ["lan", "tailscale", "direct"] as const) {
        if (!groups[kind].length) continue;
        if (tierDelay === 0) {
          startTier(kind);
        } else {
          const delay = tierDelay;
          tierTimers.push(
            setTimeout(() => {
              startTier(kind);
            }, delay),
          );
        }
        tierDelay += kind === "lan" ? TAILSCALE_DELAY_MS : DIRECT_DELAY_MS - TAILSCALE_DELAY_MS;
      }

      if (relayed) {
        if (candidates.length > 0) {
          relayTimer = setTimeout(() => startRelay(), RELAY_DELAY_MS);
        } else {
          startRelay();
        }
      }
    });
  }

  async #waitNext(delayMs: number): Promise<void> {
    if (this.#closed) return;
    if (!this.#foreground) {
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = undefined;
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      this.#wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.#wake = undefined;
    // If the app moved to the background while sleeping, hold off dialing until foreground returns.
    if (!this.#foreground && !this.#closed) {
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = undefined;
    }
  }

  async #run() {
    for (let attempt = 0; !this.#closed; attempt++) {
      if (this.#resetBackoff) {
        attempt = 0;
        this.#resetBackoff = false;
      }
      this.#immediateReconnect = false;

      let failure: unknown;
      const attemptAbort = new AbortController();
      this.#attemptAbort = attemptAbort;
      try {
        if (!this.#everOnline && !this.#downSince) this.state.set({ name: "connecting" });
        const { pipe, route, endpoint, latencyMs } = await this.#dial(attemptAbort.signal);
        if (this.#closed || attemptAbort.signal.aborted) {
          pipe.close();
          if (this.#closed) return;
          throw new RemoteError("aborted", "Cancelled");
        }
        const abortPipe = () => pipe.close();
        attemptAbort.signal.addEventListener("abort", abortPipe, { once: true });
        let connection;
        try {
          connection = await clientConnect(pipe, {
            auth: this.#auth(),
            intro: this.#hooks.device(),
            sid: this.#sid,
            received: this.#session.received,
            onPending: (sas) => this.state.set({ name: "approval", sas }),
            onDelegation: (hostId, delegation) => this.#hooks.onDelegation?.(hostId, delegation),
            onPaired: (credentials, host) => {
              this.#credentials = credentials;
              this.#hostId = host.id;
              this.#name = host.name;
              this.#addresses = host.addresses;
              if (credentials.delegation) this.#hooks.onDelegation?.(host.id, credentials.delegation);
              const { delegation: _delegation, ...deviceCredentials } = credentials;
              this.#hooks.onPaired({
                id: host.id,
                name: host.name,
                platform: host.platform,
                addresses: host.addresses,
                ...deviceCredentials,
                ...(route !== "relay" && endpoint ? { lastEndpoint: endpoint } : {}),
                lastConnectedAt: Date.now(),
              });
            },
          });
        } finally {
          attemptAbort.signal.removeEventListener("abort", abortPipe);
        }
        this.#attemptAbort = undefined;
        if (this.#closed) return connection.channel.close();
        if (connection.host) {
          this.#name = connection.host.name;
          if (connection.host.addresses.length) this.#addresses = connection.host.addresses;
          this.#hooks.onHost(connection.host);
        }
        const didReset = Boolean(this.#sid && !connection.resumed);
        const resetPending = didReset ? this.#resetSession() : undefined;
        this.#sid = connection.sid;
        this.#detachError = undefined;
        const gone = new Promise<void>((resolve) => {
          this.#detached = resolve;
        });
        // Attach the fresh channel BEFORE notifying old processes / `onSessionReset`,
        // so re-attaching the daemon or reviving the open session writes on the live link.
        this.#catchup.noteAttach(connection.resumed);
        this.#session.attach(connection.channel, connection.resumed ? connection.received : 0);
        this.#everOnline = true;
        this.#downSince = 0;
        if (route !== "relay" && endpoint) {
          this.#lastGoodEndpoint = endpoint;
          if (this.#hostId) this.#hooks.onEndpoint?.(this.#hostId, endpoint);
        }
        const attachedAt = Date.now();
        this.state.set({ name: "online", route, endpoint, latencyMs });
        if (resetPending) {
          this.#notifyReset(resetPending);
          try {
            this.#hooks.onSessionReset?.();
          } catch (error) {
            console.warn("remote: the session reset hook failed", error);
          }
        }
        this.#hooks.onOnline?.();
        await gone;
        this.#detached = undefined;
        if (this.#closed) return;
        // A connection that held is a good sign: the next try starts the wait
        // over. One that drops at once keeps counting, so a flapping route
        // cannot hammer the computer.
        if (Date.now() - attachedAt >= STABLE_MS) attempt = -1;
        failure = this.#detachError ?? new RemoteError("closed", "The connection dropped");
      } catch (error) {
        this.#attemptAbort = undefined;
        failure = error;
      }

      const code = codeOf(failure);
      // The wait below is skipped on a closed connection — so is its state:
      // a connection ended mid-try keeps the `idle` `close()` gave it, not a
      // `reconnecting` nobody can act on.
      if (this.#closed) return;
      // An attempt aborted by `wake()` retries immediately without treating it as a failure.
      if (code === "aborted") {
        if (this.#resetBackoff) {
          attempt = -1;
          this.#resetBackoff = false;
        }
        continue;
      }
      if (code === "unknown_device" && this.#hostId) this.#hooks.onForgotten(this.#hostId);
      // A code or a request that fails is the user's to see and mend. A computer this device is paired with is
      // waited for instead, from the first try on: it is asleep, or the phone is not home yet, and it comes back.
      if (FATAL.has(code) || !(this.#everOnline || this.#credentials)) {
        if (this.#everOnline) {
          try {
            this.#hooks.onEnded?.(code);
          } catch (error) {
            console.warn("remote: the ended hook failed", error);
          }
          this.#endEverything(CONNECTION_LOST);
          // What comes next is a first connection again: a new session on the computer.
          this.#everOnline = false;
          this.#sid = undefined;
          this.#session.onDetach = () => {};
          this.#session.onOverflow = () => {};
          this.#session.detach();
          this.#session = new ReliableSession();
          this.#wire();
        }
        this.#downSince = 0;
        this.state.set({ name: "failed", code, message: failure instanceof Error ? failure.message : String(failure) });
        return;
      }

      this.#downSince ||= Date.now();
      const reason = failure instanceof Error ? failure.message : String(failure);
      if (this.#resetBackoff) {
        attempt = 0;
        this.#resetBackoff = false;
      }
      if (this.#immediateReconnect) {
        this.#immediateReconnect = false;
        this.state.set({ name: "reconnecting", code, since: this.#downSince, attempt: attempt + 1, reason });
        attempt = -1;
        continue;
      }
      // Exponential backoff with the top half jittered out, so a crowd of
      // devices coming back at once does not arrive on the same tick.
      const ceiling = Math.min(60_000, 500 * 2 ** Math.min(Math.max(attempt, 0), 7));
      const delay = Math.round(ceiling * (0.5 + Math.random() * 0.5));
      const retryAt = this.#foreground ? Date.now() + delay : undefined;
      this.state.set({ name: "reconnecting", code, since: this.#downSince, attempt: attempt + 1, retryAt, reason });
      await this.#waitNext(delay);
    }
  }
}
