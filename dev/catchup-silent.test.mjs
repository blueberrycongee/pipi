// Silent remote catch-up, in Node: protocol replay boundaries, client-side
// backlog coalescing, JSONL delta compaction, and the store's oversized
// snapshot reconciliation wiring.
//
//   node --test dev/catchup-silent.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { createPacketQueue, ReliableSession } from "../sidecar/remote-protocol.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Two ends of one in-memory text pipe, as `SecureChannel` shapes them. */
function channelPair() {
  const a = createPacketQueue();
  const b = createPacketQueue();
  const cut = () => {
    a.end();
    b.end();
  };
  return [
    { send: async (message) => b.push(message), read: () => a.read(), close: cut },
    { send: async (message) => a.push(message), read: () => b.read(), close: cut },
  ];
}

let clientModule;
/**
 * `remote/client.ts` is an app module (`nsh`, route-opening helpers). The pure
 * catch-up pieces are runtime-neutral, so the test stubs exactly those two
 * route/cloud seams and imports the real TypeScript source otherwise.
 */
async function loadClient() {
  if (clientModule) return clientModule;
  const nsh = `export function signal(value) {
    const read = () => value;
    read.set = (next) => { value = next; };
    read.update = (fn) => { value = fn(value); };
    return read;
  }`;
  const cloud = `export function configuredCloudEndpoints() { return []; }`;
  const link = `export async function openDirectPipe() { throw new Error("not used in this test"); }
    export async function openRelayPipeRace() { throw new Error("not used in this test"); }
    export async function probeDirectHost() { return false; }`;
  const encode = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const loader = `
    const encode = (source) => \`data:text/javascript;base64,\${Buffer.from(source).toString("base64")}\`;
    const nsh = ${JSON.stringify(nsh)};
    const cloud = ${JSON.stringify(cloud)};
    const link = ${JSON.stringify(link)};
    export async function resolve(specifier, context, next) {
      if (specifier === "nsh") return { url: encode(nsh), shortCircuit: true };
      if (specifier === "./cloud" && context.parentURL?.endsWith("/remote/client.ts")) return { url: encode(cloud), shortCircuit: true };
      if (specifier === "./link" && context.parentURL?.endsWith("/remote/client.ts")) return { url: encode(link), shortCircuit: true };
      return next(specifier, context);
    }
  `;
  register(encode(loader), import.meta.url);
  clientModule = await import("../remote/client.ts");
  return clientModule;
}

test("a 100-message reliable replay is bracketed by catch-up boundaries", async () => {
  const host = new ReliableSession({ heartbeatMs: 0 });
  const device = new ReliableSession({ heartbeatMs: 0 });
  const [hostFirst, deviceFirst] = channelPair();
  host.attach(hostFirst, 0);
  device.attach(deviceFirst, 0);
  host.detach();
  device.detach();
  await sleep(10);

  for (let index = 0; index < 100; index++) host.send({ op: "stdout", pid: 1, data: `piece ${index}\n` });

  const timeline = [];
  const during = [];
  device.onCatchupStart = (count) => timeline.push(["start", count]);
  device.onCatchupEnd = (complete) => timeline.push(["end", complete]);
  device.onMessage = (message) => {
    during.push(device.inCatchup);
    timeline.push(["message", message.data]);
  };

  const [hostSecond, deviceSecond] = channelPair();
  host.attach(hostSecond, 0);
  device.attach(deviceSecond, 0);
  await sleep(50);

  assert.deepEqual(timeline[0], ["start", 100]);
  assert.deepEqual(timeline.at(-1), ["end", true]);
  assert.equal(timeline.filter(([kind]) => kind === "message").length, 100);
  assert.equal(during.length, 100);
  assert.ok(during.every(Boolean), "every replayed frame arrived inside the catch-up window");
  assert.equal(device.inCatchup, false);
  host.detach();
  device.detach();
});

test("a detach inside a replay closes the catch-up window safely", async () => {
  const [deviceChannel, peer] = channelPair();
  const device = new ReliableSession({ heartbeatMs: 0 });
  const events = [];
  const detached = new Promise((resolve) => {
    device.onDetach = (failure) => {
      events.push(["detach", failure?.code ?? null]);
      resolve(failure);
    };
  });
  device.onCatchupStart = (count) => events.push(["start", count]);
  device.onCatchupEnd = (complete) => events.push(["end", complete]);
  device.attach(deviceChannel, 0);

  await peer.send('{"c":"start","n":2}');
  await peer.send('{"s":1,"m":{"op":"stdout","pid":1,"data":"partial\\n"}}');
  await sleep(20);
  assert.equal(device.inCatchup, true);
  peer.close();
  await detached;
  await sleep(10);

  assert.deepEqual(events[0], ["start", 2]);
  assert.ok(events.some((event) => event[0] === "end" && event[1] === false), "the window ended incompletely");
  assert.ok(events.some((event) => event[0] === "detach"), "the detach itself was still reported");
  assert.ok(events.findIndex((event) => event[0] === "end") < events.findIndex((event) => event[0] === "detach"), "catch-up reset happens before detach notification");
  assert.equal(device.inCatchup, false);
});

test("the client batcher merges 100 out frames into one flush callback", async () => {
  const { CatchupBatcher } = await loadClient();
  const immediate = [];
  const buffered = [];
  const flushes = [];
  const batcher = new CatchupBatcher({
    dispatch: (message) => immediate.push(message),
    dispatchBuffered: (message) => buffered.push(message),
    flush: (flush, info) => {
      flushes.push(info);
      flush();
    },
  });

  batcher.start(100);
  for (let index = 0; index < 100; index++) batcher.message({ op: "stdout", pid: 7, data: `piece ${index}\n` });
  batcher.end();

  assert.equal(immediate.length, 0, "no frame leaked through one at a time");
  assert.equal(flushes.length, 1, "one catch-up flush callback, not one UI update per frame");
  assert.equal(flushes[0].frames, 100);
  assert.equal(flushes[0].messages, 1);
  assert.equal(flushes[0].explicit, true);
  assert.equal(flushes[0].complete, true);
  assert.equal(buffered.length, 1, "adjacent same-process stdout frames were concatenated");
  assert.equal((buffered[0].data.match(/piece /g) ?? []).length, 100);
});

test("an explicit replay window waits out network quiet until its ordered end", async () => {
  const { CatchupBatcher } = await loadClient();
  const flushes = [];
  const batcher = new CatchupBatcher({
    dispatch: () => {},
    dispatchBuffered: () => {},
    idleMs: 25,
    flush: (flush, info) => {
      flushes.push(info);
      flush();
    },
  });

  batcher.start(2);
  batcher.message({ op: "stdout", pid: 1, data: "first\n" });
  await sleep(70);
  assert.equal(flushes.length, 0, "a bounded replay is not cut into a live parade by a slow network gap");
  batcher.message({ op: "stdout", pid: 1, data: "second\n" });
  batcher.end();
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].complete, true);
});

test("an OS-queued foreground burst is caught even without protocol boundaries", async () => {
  const { CatchupBatcher } = await loadClient();
  const immediate = [];
  const buffered = [];
  const flushes = [];
  const batcher = new CatchupBatcher({
    dispatch: (message) => immediate.push(message),
    dispatchBuffered: (message) => buffered.push(message),
    idleMs: 30,
    flush: (flush, info) => {
      flushes.push(info);
      flush();
    },
  });

  batcher.noteForeground(true);
  for (let index = 0; index < 10; index++) batcher.message({ op: "stdout", pid: 3, data: `queued ${index}\n` });
  assert.equal(immediate.length, 0, "the burst was held rather than leaking its first frames");
  await sleep(90);

  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].explicit, false);
  assert.equal(flushes[0].complete, false);
  assert.equal(flushes[0].reason, "timeout");
  assert.equal(buffered.length, 1);
  assert.equal((buffered[0].data.match(/queued /g) ?? []).length, 10);
});

test("replayed Pi JSONL deltas compact to their terminal projection", async () => {
  const { compactPiProtocolStream } = await loadClient();
  const update = (type, extra = {}) => ({ type: "message_update", usage: { output: 1 }, assistantMessageEvent: { type, contentIndex: 0, ...extra } });
  const lines = [
    update("text_start"),
    update("text_delta", { delta: "Hel" }),
    update("text_delta", { delta: "lo" }),
    update("text_end", { content: "Hello" }),
    { type: "message_end", message: { role: "assistant" } },
  ];
  const compacted = compactPiProtocolStream(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const compactedRecords = compacted.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(compactedRecords.length, 3);
  assert.equal(compactedRecords.filter((record) => record.assistantMessageEvent?.type === "text_delta").length, 0, "deltas subsumed by text_end are not replayed");
  assert.equal(compactedRecords[1].assistantMessageEvent.content, "Hello");

  const ongoing = [update("text_start"), update("text_delta", { delta: "a" }), update("text_delta", { delta: "b" })];
  const partial = '{"type":"message_update"';
  const openCompacted = compactPiProtocolStream(`${ongoing.map((line) => JSON.stringify(line)).join("\n")}\n${partial}`);
  const openRecords = openCompacted.trimEnd().split("\n");
  assert.equal(openRecords.length, 3);
  assert.equal(JSON.parse(openRecords[1]).assistantMessageEvent.delta, "ab", "an open stream keeps one concatenated delta");
  assert.equal(openRecords[2], partial, "a trailing partial line is preserved byte-for-byte");
});

test("daemon output compacts nested session streams and superseded session pushes", async () => {
  const { compactDaemonProtocolStream } = await loadClient();
  const update = (type, extra = {}) => ({ type: "message_update", usage: { output: 1 }, assistantMessageEvent: { type, contentIndex: 0, ...extra } });
  const out = (inner) => ({ type: "out", sessionId: "s_1", line: JSON.stringify(inner) });
  const lines = [
    { type: "session", session: { id: "s_1", status: "working", unreadCount: 0 } },
    { type: "session", session: { id: "s_1", status: "working", unreadCount: 2 } },
    out(update("text_start")),
    out(update("text_delta", { delta: "a" })),
    out(update("text_delta", { delta: "b" })),
    out(update("text_end", { content: "ab" })),
  ];
  const compacted = compactDaemonProtocolStream(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const records = compacted.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.filter((record) => record.type === "session").length, 1, "only the newest id-less session push survives");
  assert.equal(records[0].session.unreadCount, 2);
  const inner = records.filter((record) => record.type === "out").map((record) => JSON.parse(record.line));
  assert.equal(inner.length, 2);
  assert.equal(inner.some((record) => record.assistantMessageEvent?.type === "text_delta"), false);
  assert.equal(inner.at(-1).assistantMessageEvent.content, "ab");
});

test("oversized backlogs are marked for the store's silent snapshot reconciliation", async () => {
  const { CatchupBatcher } = await loadClient();
  const flushes = [];
  const batcher = new CatchupBatcher({
    dispatch: () => {},
    dispatchBuffered: () => {},
    flush: (flush, info) => {
      flushes.push(info);
      flush();
    },
  });
  batcher.start(205);
  for (let index = 0; index < 205; index++) batcher.message({ op: "stdout", pid: 1, data: `x${index}\n` });
  batcher.end();
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].oversized, true);

  const storeSource = fs.readFileSync(path.join(root, "remote/store.ts"), "utf8");
  assert.ok(storeSource.includes("runSilentCatchup(flush)"), "the active store applies catch-up inside runSilentCatchup");
  assert.ok(storeSource.includes("info.oversized && info.complete"), "only complete oversized backlogs take the snapshot path");
  assert.ok(storeSource.includes("reconcileOpenSessionSnapshot()"), "the store reconciles oversized catch-up from the session snapshot");
  assert.ok(/onSessionReset[\s\S]{0,300}reconcileOpenSessionSnapshot/.test(storeSource), "a non-resumable remote session also takes the snapshot path");
  const appSource = fs.readFileSync(path.join(root, "store/app.ts"), "utf8");
  for (const needle of [
    "export function runSilentCatchup",
    "markTranscriptSeen(true)",
    "reconcileTick.update",
    "export async function reconcileOpenSessionSnapshot",
    "landHistory(snap.messages, transcript)",
  ]) {
    assert.ok(appSource.includes(needle), `store/app.ts contains ${needle}`);
  }
});
