// The protocol's own pieces, in Node, on in-memory pipes:
// `node --test dev/proto-session.test.mjs`
//
// `dev/remote.test.mjs` runs the whole stack (real host, real relay); this
// file pokes at the seams — queue bounds, handshake caps, version refusal,
// and the keepalive a session runs while attached.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildPairingLink,
  clientHandshake,
  createPacketQueue,
  hostHandshake,
  pairingSecret,
  parsePairingLink,
  ReliableSession,
  utf8,
} from "../sidecar/remote-protocol.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Two ends of one in-memory byte pipe; `cut()` ends both. */
function pipePair() {
  const a = createPacketQueue();
  const b = createPacketQueue();
  const cut = () => {
    a.end();
    b.end();
  };
  return [
    { read: () => a.read(), write: (packet) => b.push(packet.slice()), close: cut },
    { read: () => b.read(), write: (packet) => a.push(packet.slice()), close: cut },
  ];
}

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

/** Two ends that drop everything sent and only end when closed: a blackholed link. */
function blackholePair() {
  const a = createPacketQueue();
  const b = createPacketQueue();
  const cut = () => {
    a.end();
    b.end();
  };
  return [
    { send: async () => {}, read: () => a.read(), close: cut },
    { send: async () => {}, read: () => b.read(), close: cut },
  ];
}

const lookup = { pairingCodes: () => [], deviceKey: () => undefined, allowRequest: true };

test("a packet queue holds only so much for a slow reader", async () => {
  const queue = createPacketQueue({ maxPackets: 3, maxBytes: 100 });
  queue.push(utf8("one"));
  queue.push(utf8("two"));
  assert.equal((await queue.read()).length, 3);
  queue.push(utf8("three"));
  queue.push(utf8("four"));
  assert.equal(queue.ended, false);
  queue.push(utf8("five"));
  assert.equal(queue.ended, true);
  await assert.rejects(queue.read(), { code: "backpressure" });

  const big = createPacketQueue({ maxPackets: 100, maxBytes: 10 });
  big.push(utf8("12345"));
  await big.read();
  big.push(utf8("12345678901"));
  assert.equal(big.ended, true);
  await assert.rejects(big.read(), { code: "backpressure" });

  // A reader already waiting is handed the packet without counting it.
  const drained = createPacketQueue({ maxPackets: 1, maxBytes: 4 });
  const first = drained.read();
  drained.push(utf8("fits"));
  drained.push(utf8("too"));
  assert.equal((await first).length, 4);
  assert.equal(drained.ended, false);
});

test("a handshake refuses an oversized message and a different version", async () => {
  {
    // The host floods instead of answering: the first thing the client reads is not a handshake.
    const [client, host] = pipePair();
    host.write(new Uint8Array(100 * 1024));
    await assert.rejects(clientHandshake(client, { kind: "request" }), { code: "protocol" });
  }
  {
    // A host from another version: the client is told before any keys are read.
    const [client, host] = pipePair();
    host.read().then(() => host.write(utf8(JSON.stringify({ t: "hello", v: 999, e: "AA", n: "AA" }))));
    await assert.rejects(clientHandshake(client, { kind: "request" }), { code: "version" });
  }
  {
    // A client from another version gets the same answer from the host.
    const [client, host] = pipePair();
    const refused = hostHandshake(host, lookup);
    client.write(utf8(JSON.stringify({ t: "hello", v: 1, kind: "request", commit: "AAAA" })));
    const answer = JSON.parse(new TextDecoder().decode(await client.read()));
    assert.equal(answer.code, "version");
    await assert.rejects(refused, { code: "version" });
  }
});

test("pair and device keep the six-digit code; only request carries the long one", async () => {
  const code = "TESTC0DE2345";
  {
    const [client, host] = pipePair();
    const [c, h] = await Promise.all([clientHandshake(client, { kind: "pair", code }), hostHandshake(host, { ...lookup, pairingCodes: () => [code] })]);
    assert.match(c.sas, /^\d{6}$/);
    assert.equal(c.sas, h.sas);
  }
  {
    const key = pairingSecret("x");
    const [client, host] = pipePair();
    const [c] = await Promise.all([clientHandshake(client, { kind: "device", deviceId: "d_1", deviceKey: key }), hostHandshake(host, { ...lookup, deviceKey: () => key })]);
    assert.match(c.sas, /^\d{6}$/);
  }
  {
    const [client, host] = pipePair();
    const [c] = await Promise.all([clientHandshake(client, { kind: "request" }), hostHandshake(host, lookup)]);
    assert.match(c.sas, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  }
});

test("a silent peer is declared gone and the session lets the channel go", async () => {
  const [a, b] = blackholePair();
  const left = new ReliableSession({ heartbeatMs: 30, deadAfterMs: 90 });
  const right = new ReliableSession({ heartbeatMs: 30, deadAfterMs: 90 });
  const gone = (session) =>
    new Promise((resolve) => {
      session.onDetach = (failure) => resolve(failure);
    });
  const leftGone = gone(left);
  const rightGone = gone(right);
  left.attach(a, 0);
  right.attach(b, 0);
  // The sleep's timer is what keeps the loop here: the session's beats are unref'd.
  const [leftWhy, rightWhy] = await Promise.all([leftGone, rightGone, sleep(500)]);
  // Whichever deadline trips first closes both pipes; the other may end clean.
  assert.ok([leftWhy?.code, rightWhy?.code].includes("timeout"), `expected a timeout, got ${leftWhy?.code}, ${rightWhy?.code}`);
  assert.equal(left.attached, false);
  assert.equal(right.attached, false);
});

test("a peer that answers keepalives but says nothing else stays attached", async () => {
  const [a, b] = channelPair();
  const left = new ReliableSession({ heartbeatMs: 25, deadAfterMs: 75 });
  // The right side never pings of its own (heartbeatMs: 0) but still answers them.
  const right = new ReliableSession({ heartbeatMs: 0 });
  let leftGone;
  left.onDetach = (failure) => (leftGone = failure);
  left.attach(a, 0);
  right.attach(b, 0);
  await sleep(200);
  assert.equal(leftGone, undefined, "ponged keepalives kept the channel");
  assert.equal(left.attached, true);
  left.detach();
  right.detach();
});

test("ordinary traffic counts as a sign of life", async () => {
  const [a, b] = channelPair();
  const left = new ReliableSession({ heartbeatMs: 40, deadAfterMs: 120 });
  const right = new ReliableSession({ heartbeatMs: 0 });
  let leftGone;
  left.onDetach = (failure) => (leftGone = failure);
  left.attach(a, 0);
  right.attach(b, 0);
  for (let at = 0; at < 6; at++) {
    right.send({ n: at });
    await sleep(35);
  }
  assert.equal(leftGone, undefined);
  assert.equal(left.received, 6);
  left.detach();
  right.detach();
});

test("a gap in the numbers ends the channel with the reason kept", async () => {
  const [a, b] = channelPair();
  const left = new ReliableSession({ heartbeatMs: 0 });
  const why = new Promise((resolve) => {
    left.onDetach = resolve;
  });
  left.attach(a, 0);
  // The first frame to arrive claims to be the second message.
  await b.send('{"s":2,"m":{}}');
  const failure = await why;
  assert.equal(failure?.code, "protocol");
});

test("a resent message is taken once", async () => {
  const [a, b] = channelPair();
  const left = new ReliableSession({ heartbeatMs: 0 });
  const seen = [];
  left.onMessage = (message) => seen.push(message.n);
  left.attach(a, 0);
  await b.send('{"s":1,"m":{"n":1}}');
  await b.send('{"s":1,"m":{"n":1}}');
  await b.send('{"s":2,"m":{"n":2}}');
  await sleep(20);
  assert.deepEqual(seen, [1, 2]);
  left.detach();
});

test("probe confirms a live peer and detaches a blackholed one", async () => {
  const unattached = new ReliableSession({ heartbeatMs: 0 });
  assert.equal(await unattached.probe(50), false);

  {
    const [a, b] = channelPair();
    const left = new ReliableSession({ heartbeatMs: 0 });
    const right = new ReliableSession({ heartbeatMs: 0 });
    left.attach(a, 0);
    right.attach(b, 0);
    assert.equal(await left.probe(200), true);
    assert.equal(left.attached, true);
    left.detach();
    right.detach();
  }

  {
    const [a, b] = blackholePair();
    const left = new ReliableSession({ heartbeatMs: 0 });
    let detachReason;
    left.onDetach = (failure) => (detachReason = failure);
    left.attach(a, 0);
    const ok = await left.probe(60);
    assert.equal(ok, false);
    assert.equal(left.attached, false);
    assert.equal(detachReason?.code, "timeout");
    b.close();
  }
});

test("setBackground pauses heartbeat deadlines until foregrounded again", async () => {
  const [a, b] = blackholePair();
  const left = new ReliableSession({ heartbeatMs: 25, deadAfterMs: 60 });
  let detachReason;
  const detached = new Promise((resolve) => {
    left.onDetach = (failure) => {
      detachReason = failure;
      resolve(failure);
    };
  });
  left.attach(a, 0);
  left.setBackground(true);
  await sleep(140);
  assert.equal(left.attached, true, "backgrounded session stays attached without firing timeout");
  assert.equal(detachReason, undefined);

  left.setBackground(false);
  const failure = await Promise.race([detached, sleep(300).then(() => "still-open")]);
  assert.equal(failure?.code, "timeout");
  assert.equal(left.attached, false);
  b.close();
});

test("a fatal channel.send error immediately detaches the session", async () => {
  const queue = createPacketQueue();
  let closed = false;
  const brokenChannel = {
    send: async () => {
      throw new Error("EPIPE");
    },
    read: () => queue.read(),
    close() {
      closed = true;
      queue.end();
    },
  };
  const session = new ReliableSession({ heartbeatMs: 0 });
  const detached = new Promise((resolve) => {
    session.onDetach = resolve;
  });
  session.attach(brokenChannel, 0);
  session.send({ op: "ping" });
  const failure = await detached;
  assert.equal(closed, true);
  assert.equal(session.attached, false);
  assert.equal(failure?.code, "closed");
});

test("pairing links only emit and parse relayInvite (rt) when relay (r) is present", () => {
  const withoutRelay = buildPairingLink({
    hostId: "h_1",
    name: "Mac",
    addresses: ["192.168.1.5:47600"],
    code: "7K2Q9XM4TB1R",
    relay: undefined,
    relayInvite: "inv_orphan_123",
  });
  assert.equal(withoutRelay.includes("rt="), false);
  assert.equal(parsePairingLink(withoutRelay)?.relayInvite, undefined);

  // Even a hand-crafted link carrying rt without r ignores the unredeemable invite.
  const crafted = `${withoutRelay}&rt=inv_orphan_123`;
  assert.equal(parsePairingLink(crafted)?.relayInvite, undefined);

  const withRelay = buildPairingLink({
    hostId: "h_1",
    name: "Mac",
    addresses: ["192.168.1.5:47600"],
    code: "7K2Q9XM4TB1R",
    relay: "https://relay.example.com",
    relayInvite: "inv_valid_456",
  });
  assert.equal(withRelay.includes("rt=inv_valid_456"), true);
  const parsed = parsePairingLink(withRelay);
  assert.equal(parsed?.relay, "https://relay.example.com");
  assert.equal(parsed?.relayInvite, "inv_valid_456");
});
