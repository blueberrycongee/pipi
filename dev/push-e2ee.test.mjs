// The offline-push E2EE contract: the paired device key opens a compact sealed
// envelope, the push key is domain-separated from channel keys, plaintext stays
// inside the APNs budget, and tampering never opens.
//
//   node --test dev/push-e2ee.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import {
  PUSH_APNS_PAYLOAD_BYTES,
  PUSH_MAX_ENVELOPE_CHARS,
  PUSH_PLAINTEXT_BYTES,
  derivePushKey,
  normalizePushPayload,
  sealPushPayload,
  unsealPushPayload,
} from "../sidecar/push-crypto.mjs";

const key = () => new Uint8Array(randomBytes(32));
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const payload = (extra = {}) => ({
  v: 1,
  kind: "approval",
  hostId: "h_macbook01",
  hostName: "Studio Mac",
  sessionId: "s_abc123",
  title: "pipi needs an answer",
  preview: "Approve the migration step?",
  at: 1_700_000_000_000,
  ...extra,
});

test("sealPushPayload and unsealPushPayload round-trip the wire contract", async () => {
  const deviceKey = key();
  const envelope = await sealPushPayload(deviceKey, payload({ extraPath: "/secret/repo" }));
  assert.match(envelope, /^[A-Za-z0-9_-]+$/);
  assert.ok(envelope.length <= PUSH_MAX_ENVELOPE_CHARS);
  const opened = await unsealPushPayload(deviceKey, envelope);
  assert.equal(opened.v, 1);
  assert.equal(opened.kind, "approval");
  assert.equal(opened.hostId, "h_macbook01");
  assert.equal(opened.title, "pipi needs an answer");
  assert.equal(opened.preview, "Approve the migration step?");
  assert.equal(opened.extraPath, undefined);
});

test("envelopes are random, keys are independent, and wrong keys or tampering reject", async () => {
  const deviceKey = key();
  const one = await sealPushPayload(deviceKey, payload());
  const two = await sealPushPayload(deviceKey, payload());
  assert.notEqual(one, two);
  await assert.rejects(unsealPushPayload(key(), one), /could not be opened/);

  const raw = Buffer.from(one, "base64url");
  raw[20] ^= 1;
  await assert.rejects(unsealPushPayload(deviceKey, raw.toString("base64url")), /could not be opened/);
  await assert.rejects(unsealPushPayload(deviceKey, `${one.slice(0, -2)}AA`), /bad size|could not be opened/);
});

test("the push key is HKDF domain-separated from the raw paired device key", async () => {
  const deviceKey = key();
  const pushKey = await derivePushKey(deviceKey);
  assert.equal(pushKey.algorithm.name, "AES-GCM");
  assert.equal(pushKey.algorithm.length, 256);
  assert.equal(pushKey.type, "secret");
  // The derived AES key is deliberately non-extractable; the raw paired key is
  // never itself installed as an AES-GCM key.
  await assert.rejects(crypto.subtle.exportKey("raw", pushKey));
});

test("long previews shrink into the plaintext and APNs budgets without splitting Unicode", async () => {
  const deviceKey = key();
  const longPreview = "需要审批。".repeat(400) + "🙂".repeat(100);
  const normalized = normalizePushPayload(payload({ kind: "message", preview: longPreview, title: "t".repeat(400), hostName: "h".repeat(100) }));
  assert.ok(new TextEncoder().encode(JSON.stringify(normalized)).length <= PUSH_PLAINTEXT_BYTES);
  const envelope = await sealPushPayload(deviceKey, payload({ kind: "message", preview: longPreview, title: "t".repeat(400), hostName: "h".repeat(100) }));
  assert.ok(envelope.length <= PUSH_MAX_ENVELOPE_CHARS);
  const apns = JSON.stringify({ aps: { alert: { title: "pipi" }, "mutable-content": 1, sound: "default", "thread-id": "h_macbook01" }, pipi: { v: 1, hostId: "h_macbook01", deviceId: "phone", ciphertext: envelope } });
  assert.ok(new TextEncoder().encode(apns).length <= PUSH_APNS_PAYLOAD_BYTES);
  const opened = await unsealPushPayload(deviceKey, envelope);
  assert.ok(opened.preview.length < longPreview.length);
});

test("bad kinds, missing routing fields, and malformed envelopes are refused", async () => {
  assert.throws(() => normalizePushPayload(payload({ kind: "path" })), /kind/);
  assert.throws(() => normalizePushPayload(payload({ sessionId: "" })), /hostId and sessionId/);
  const deviceKey = key();
  const valid = await sealPushPayload(deviceKey, payload());
  const wrongVersion = Buffer.concat([Buffer.from([2]), Buffer.from(valid, "base64url").subarray(1)]).toString("base64url");
  await assert.rejects(unsealPushPayload(deviceKey, wrongVersion), /unknown version/);
});
