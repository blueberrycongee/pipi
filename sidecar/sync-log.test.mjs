import assert from "node:assert/strict";
import test from "node:test";
import {
  HORIZON_EPOCH_CHANGED,
  HORIZON_TOO_MANY,
  HORIZON_TOO_OLD,
  SYNC_HELD_IDS_CAP,
  SyncLog,
  createSyncCursorTracker,
  parseSyncHeldIds,
} from "./sync-log.mjs";

const makeLog = (options = {}) => new SyncLog({ epoch: "test-epoch", now: () => 1000, ...options });

test("append assigns a strictly monotonic seq inside one stable epoch", () => {
  const log = makeLog();
  const first = log.append("session", { session: { id: "s1" } }, { sessionId: "s1" });
  const second = log.append("message", { text: "hello" }, { sessionId: "s1" });
  assert.equal(first.epoch, "test-epoch");
  assert.equal(second.epoch, "test-epoch");
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.notEqual(first.id, second.id);
  assert.equal(first.sessionId, "s1");
  assert.deepEqual(log.cursor(), { epoch: "test-epoch", seq: 2 });
  assert.throws(() => log.append(""), /kind/);
});

test("resume returns exactly events after lastSeq and a head cursor", () => {
  const log = makeLog();
  const one = log.append("session", { n: 1 });
  const two = log.append("message", { n: 2 });
  const three = log.append("dialog", { n: 3 });
  const resumed = log.resume({ epoch: log.epoch, lastSeq: one.seq });
  assert.equal(resumed.horizonReset, false);
  assert.equal(resumed.reason, undefined);
  assert.deepEqual(resumed.events.map((event) => event.seq), [two.seq, three.seq]);
  assert.deepEqual(resumed.cursor, { epoch: log.epoch, seq: three.seq });
  assert.ok(resumed.events.every((event) => event.epoch === log.epoch && event.id.includes(`${event.seq}`)));

  const empty = log.resume({ epoch: log.epoch, lastSeq: three.seq });
  assert.deepEqual(empty.events, []);
  assert.deepEqual(empty.cursor, { epoch: log.epoch, seq: three.seq });
});

test("heldIds remove live-received events without moving the boundary backwards", () => {
  const log = makeLog();
  log.append("session", { n: 1 });
  const two = log.append("message", { n: 2 });
  const three = log.append("message", { n: 3 });
  const four = log.append("session", { n: 4 });
  const resumed = log.resume({ epoch: log.epoch, lastSeq: 1, heldIds: [two.id, three.id, two.id] });
  assert.deepEqual(resumed.events.map((event) => event.id), [four.id]);
  assert.deepEqual(resumed.cursor, { epoch: log.epoch, seq: four.seq });
});

test("malformed or over-cap heldIds are ignored as a whole, never trusted partially", () => {
  assert.deepEqual(parseSyncHeldIds(undefined), []);
  assert.deepEqual(parseSyncHeldIds(["a", "a", "b"]), ["a", "b"]);
  assert.equal(parseSyncHeldIds(["a", 1]), null);
  assert.equal(parseSyncHeldIds(Array.from({ length: SYNC_HELD_IDS_CAP + 1 }, (_, i) => `id${i}`)), null);

  const log = makeLog();
  const one = log.append("message", { n: 1 });
  const two = log.append("message", { n: 2 });
  const invalid = log.resume({ lastSeq: 0, heldIds: [one.id, 42] });
  assert.deepEqual(invalid.events.map((event) => event.id), [one.id, two.id]);
});

test("a ring-window overflow reports horizonReset too_old at the exact gap boundary", () => {
  const log = makeLog({ capacity: 3 });
  for (let n = 1; n <= 4; n++) log.append("session", { n });
  // Retained: 2,3,4. seq 1 is exactly contiguous with retained 2; seq 0 has a gap.
  assert.equal(log.resume({ lastSeq: 1 }).horizonReset, false);
  const reset = log.resume({ lastSeq: 0 });
  assert.equal(reset.horizonReset, true);
  assert.equal(reset.reason, HORIZON_TOO_OLD);
  assert.deepEqual(reset.events, []);
  assert.deepEqual(reset.cursor, { epoch: log.epoch, seq: 4 });
});

test("epoch mismatch and a cursor ahead of the log both force a safe epoch_changed reset", () => {
  const log = makeLog();
  log.append("session", { n: 1 });
  const wrong = log.resume({ epoch: "older-epoch", lastSeq: 0 });
  assert.equal(wrong.horizonReset, true);
  assert.equal(wrong.reason, HORIZON_EPOCH_CHANGED);
  assert.equal(wrong.epoch, log.epoch);
  assert.deepEqual(wrong.cursor, { epoch: log.epoch, seq: 1 });

  const ahead = log.resume({ epoch: log.epoch, lastSeq: 99 });
  assert.equal(ahead.horizonReset, true);
  assert.equal(ahead.reason, HORIZON_EPOCH_CHANGED);
});

test("more unheld missed events than the response limit reports too_many instead of a partial illusion", () => {
  const log = makeLog();
  for (let n = 1; n <= 4; n++) log.append("session", { n });
  const exact = log.resume({ lastSeq: 0, limit: 4 });
  assert.equal(exact.horizonReset, false);
  assert.equal(exact.events.length, 4);

  const held = log.events[2].id;
  const fittingBecauseHeld = log.resume({ lastSeq: 0, limit: 3, heldIds: [held] });
  assert.equal(fittingBecauseHeld.horizonReset, false);
  assert.equal(fittingBecauseHeld.events.length, 3);

  const reset = log.resume({ lastSeq: 0, limit: 3 });
  assert.equal(reset.horizonReset, true);
  assert.equal(reset.reason, HORIZON_TOO_MANY);
  assert.deepEqual(reset.events, []);
  assert.deepEqual(reset.cursor, { epoch: log.epoch, seq: 4 });
});

test("resume input validation rejects malformed cursors and limits", () => {
  const log = makeLog();
  assert.throws(() => log.resume({ epoch: "" }), /epoch/);
  assert.throws(() => log.resume({ lastSeq: -1 }), /lastSeq/);
  assert.throws(() => log.resume({ lastSeq: 1.5 }), /lastSeq/);
  assert.throws(() => log.resume({ limit: 0 }), /limit/);
  assert.throws(() => log.resume({ limit: Number.POSITIVE_INFINITY }), /limit/);
});

test("live events never advance networkCursor; only a same-generation resume response does", () => {
  const log = makeLog();
  const one = log.append("session", { n: 1 });
  const two = log.append("message", { n: 2 });
  const tracker = createSyncCursorTracker();
  assert.equal(tracker.generation, 1);
  assert.equal(tracker.networkCursor, undefined);

  assert.equal(tracker.noteLive(two), true);
  assert.equal(tracker.networkCursor, undefined, "a live frame must not move the network cursor");
  const payload = tracker.resumePayload();
  assert.equal(payload.lastSeq, 0);
  assert.deepEqual(payload.heldIds, [two.id]);

  const response = { generation: tracker.generation, cursor: { epoch: log.epoch, seq: two.seq } };
  assert.equal(tracker.acceptResume(response), true);
  assert.deepEqual(tracker.networkCursor, { epoch: log.epoch, seq: two.seq });
  assert.equal(tracker.resumePayload().heldIds, undefined, "held evidence is consumed by the accepted resume");

  assert.equal(tracker.noteLive(one), false, "already-covered events are not held again");
  assert.equal(tracker.acceptResume({ generation: tracker.generation, cursor: { epoch: log.epoch, seq: one.seq } }), false, "same-generation cursor never rewinds");
  assert.deepEqual(tracker.networkCursor, { epoch: log.epoch, seq: two.seq });
});

test("acceptResume refuses a horizon-reset cursor until an explicit snapshot rebaseline", () => {
  const tracker = createSyncCursorTracker();
  const reset = {
    generation: tracker.generation,
    cursor: { epoch: "e", seq: 10 },
    horizonReset: true,
    reason: "too_old",
  };
  assert.equal(tracker.acceptResume(reset), false);
  assert.equal(tracker.networkCursor, undefined, "a reset head is not evidence that missed events were applied");
  assert.equal(tracker.rebaseline(reset.cursor, tracker.generation), true);
  assert.deepEqual(tracker.networkCursor, { epoch: "e", seq: 10 });
});

test("generation fencing rejects stale async resume responses after reconnect", () => {
  const tracker = createSyncCursorTracker();
  const firstGeneration = tracker.generation;
  assert.equal(tracker.reconnect(), firstGeneration + 1);
  assert.equal(tracker.acceptResume({ generation: firstGeneration, cursor: { epoch: "e", seq: 10 } }), false);
  assert.equal(tracker.networkCursor, undefined);
  assert.equal(tracker.acceptResume({ generation: tracker.generation, cursor: { epoch: "e", seq: 10 } }), true);
  assert.deepEqual(tracker.networkCursor, { epoch: "e", seq: 10 });
});

test("snapshot rebaseline is explicit, generation-fenced, and clears held live evidence", () => {
  const tracker = createSyncCursorTracker();
  tracker.noteLive({ id: "e:9", epoch: "e", seq: 9 });
  assert.equal(tracker.rebaseline({ epoch: "e", seq: 9 }, tracker.generation), true);
  assert.deepEqual(tracker.networkCursor, { epoch: "e", seq: 9 });
  assert.equal(tracker.resumePayload().heldIds, undefined);

  const generation = tracker.generation;
  tracker.reconnect();
  assert.equal(tracker.rebaseline({ epoch: "e", seq: 20 }, generation), false, "a pre-reconnect snapshot generation is stale");
  assert.deepEqual(tracker.networkCursor, { epoch: "e", seq: 9 });
});

test("held-id overflow sends no partial heldIds list", () => {
  const tracker = createSyncCursorTracker({ heldIdsCap: 2 });
  assert.equal(tracker.noteLive("e:1"), true);
  assert.equal(tracker.noteLive("e:2"), true);
  assert.equal(tracker.noteLive("e:3"), false);
  assert.equal(tracker.resumePayload().heldIds, undefined);
});
