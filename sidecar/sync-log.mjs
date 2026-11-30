// Bounded control-plane sync log (`sidecar/sync-log.mjs`):
//
// The daemon owns one in-memory log per process generation. Every event gets a
// strictly increasing `seq` inside a random `epoch`; reconnecting clients ask
// `resume` for the exact events after their network cursor. Live frames may be
// held by id, but they never advance that cursor — only a resume response (or
// an explicit snapshot re-baseline) may. When the log cannot prove a gapless
// incremental answer it says `horizonReset` instead of guessing.
import crypto from "node:crypto";

export const SYNC_LOG_CAPACITY = 1024;
export const SYNC_RESUME_LIMIT = 256;
export const SYNC_RESUME_MAX_LIMIT = 512;
export const SYNC_HELD_IDS_CAP = 200;

export const HORIZON_TOO_OLD = "too_old";
export const HORIZON_EPOCH_CHANGED = "epoch_changed";
export const HORIZON_TOO_MANY = "too_many";

const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const validSeq = (value) => Number.isSafeInteger(value) && value >= 0;
const validEpoch = (value) => typeof value === "string" && value.length > 0;

/** A fresh daemon generation. Randomness keeps a restarted daemon's seq 1 from impersonating the previous epoch. */
export function newSyncEpoch() {
  return `e_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
}

/**
 * Client-held live event ids. The whole field is ignored when it is malformed
 * or over cap — the same conservative rule Raft uses: duplicates are safer than
 * trusting a partial list as complete.
 */
export function parseSyncHeldIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > SYNC_HELD_IDS_CAP) return null;
  if (!value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 256)) return null;
  return [...new Set(value)];
}

function normalizeResumeLimit(limit) {
  if (limit === undefined) return SYNC_RESUME_LIMIT;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new TypeError("sync resume limit must be a positive integer");
  return Math.min(limit, SYNC_RESUME_MAX_LIMIT);
}

function normalizeLastSeq(lastSeq) {
  const seq = lastSeq ?? 0;
  if (!validSeq(seq)) throw new TypeError("sync resume lastSeq must be a non-negative safe integer");
  return seq;
}

function validCursor(cursor) {
  return Boolean(cursor && validEpoch(cursor.epoch) && validSeq(cursor.seq));
}

/** The daemon-side bounded event journal. */
export class SyncLog {
  constructor({ capacity = SYNC_LOG_CAPACITY, epoch = newSyncEpoch(), now = () => Date.now() } = {}) {
    if (!positiveInteger(capacity)) throw new TypeError("sync log capacity must be a positive integer");
    if (!validEpoch(epoch)) throw new TypeError("sync log epoch must be a non-empty string");
    this.capacity = Math.floor(capacity);
    this.epoch = epoch;
    this.now = now;
    this.lastSeq = 0;
    this.events = [];
  }

  cursor(seq = this.lastSeq) {
    return { epoch: this.epoch, seq };
  }

  /** Appends one control-plane event and answers the immutable wire envelope it was assigned. */
  append(kind, payload = {}, meta = {}) {
    if (typeof kind !== "string" || !kind) throw new TypeError("sync event kind must be a non-empty string");
    const seq = this.lastSeq + 1;
    const event = {
      id: `${this.epoch}:${seq}`,
      epoch: this.epoch,
      seq,
      at: this.now(),
      kind,
      ...(typeof meta.sessionId === "string" && meta.sessionId ? { sessionId: meta.sessionId } : {}),
      payload: payload && typeof payload === "object" ? payload : { value: payload },
    };
    this.lastSeq = seq;
    this.events.push(event);
    if (this.events.length > this.capacity) this.events.splice(0, this.events.length - this.capacity);
    return event;
  }

  /**
   * Resumes after `{ epoch, lastSeq }`, omitting live events the caller already
   * holds by id. The returned cursor is the log head covered by this answer,
   * never merely the last event that happened to be in the page. A reset answer
   * carries the head cursor too: it is the baseline the client adopts together
   * with the full snapshot it is told to reload.
   */
  resume({ epoch, lastSeq, heldIds, limit } = {}) {
    if (epoch !== undefined && !validEpoch(epoch)) throw new TypeError("sync resume epoch must be a non-empty string");
    const since = normalizeLastSeq(lastSeq);
    const maxEvents = normalizeResumeLimit(limit);
    const cursor = this.cursor();
    const reset = (reason) => ({ epoch: this.epoch, cursor, events: [], horizonReset: true, reason });

    if (epoch !== undefined && epoch !== this.epoch) return reset(HORIZON_EPOCH_CHANGED);
    // A cursor ahead of this epoch's head cannot be a descendant of the log.
    if (since > this.lastSeq) return reset(HORIZON_EPOCH_CHANGED);

    const oldest = this.events[0]?.seq;
    if (oldest !== undefined && since < oldest - 1) return reset(HORIZON_TOO_OLD);

    const parsedHeld = parseSyncHeldIds(heldIds);
    const held = new Set(parsedHeld ?? []);
    const events = this.events.filter((event) => event.seq > since && !held.has(event.id));
    if (events.length > maxEvents) return reset(HORIZON_TOO_MANY);
    return { epoch: this.epoch, cursor, events, horizonReset: false };
  }
}

/**
 * The client-side cursor fence, kept here because it is the other half of the
 * wire contract. `noteLive` only collects ids for the next resume's `heldIds`;
 * it never advances `networkCursor`. `acceptResume` is the sole incremental
 * advance, and it is generation-fenced so a stale response from before a
 * reconnect cannot overwrite the new connection's state. `rebaseline` is the
 * explicit full-snapshot adoption path used after a horizon reset.
 */
export function createSyncCursorTracker({ heldIdsCap = SYNC_HELD_IDS_CAP } = {}) {
  if (!positiveInteger(heldIdsCap)) throw new TypeError("held ids cap must be a positive integer");
  let generation = 1;
  let networkCursor;
  let heldIds = new Set();
  let heldIdsOverflowed = false;

  const clearHeld = () => {
    heldIds = new Set();
    heldIdsOverflowed = false;
  };
  const adopt = (cursor, expectedGeneration) => {
    if (expectedGeneration !== generation || !validCursor(cursor)) return false;
    if (networkCursor && networkCursor.epoch === cursor.epoch && cursor.seq < networkCursor.seq) return false;
    networkCursor = { epoch: cursor.epoch, seq: cursor.seq };
    clearHeld();
    return true;
  };

  return {
    get generation() {
      return generation;
    },
    get networkCursor() {
      return networkCursor ? { ...networkCursor } : undefined;
    },
    /** A reconnect invalidates in-flight responses, but not the cursor or live-held evidence already safely stored. */
    reconnect() {
      generation += 1;
      return generation;
    },
    /** Records a live frame for resume dedupe. Deliberately returns without touching `networkCursor`. */
    noteLive(event) {
      const id = typeof event === "string" ? event : event?.id;
      if (typeof id !== "string" || !id || heldIds.has(id) || heldIdsOverflowed) return false;
      const seq = typeof event === "object" ? event.seq : undefined;
      const epoch = typeof event === "object" ? event.epoch : undefined;
      if (networkCursor && validSeq(seq) && epoch === networkCursor.epoch && seq <= networkCursor.seq) return false;
      if (heldIds.size >= heldIdsCap) {
        heldIds.clear();
        heldIdsOverflowed = true;
        return false;
      }
      heldIds.add(id);
      return true;
    },
    resumePayload({ limit } = {}) {
      const payload = { generation, lastSeq: networkCursor?.seq ?? 0, ...(limit !== undefined ? { limit } : {}) };
      if (networkCursor) payload.epoch = networkCursor.epoch;
      if (!heldIdsOverflowed && heldIds.size) payload.heldIds = [...heldIds];
      return payload;
    },
    acceptResume(response) {
      if (!response || response.horizonReset) return false;
      return adopt(response.cursor, response.generation);
    },
    /** Adopts the cursor belonging to a full snapshot; never use it for a live frame. */
    rebaseline(cursor, expectedGeneration = generation) {
      return adopt(cursor, expectedGeneration);
    },
  };
}
