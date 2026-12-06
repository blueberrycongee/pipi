// End-to-end encrypted offline push payloads (`docs/remote.md`), shared by
// the host that seals them, the phone that opens them, and the tests. Like
// `remote-protocol.mjs`, this file uses only WebCrypto and the small byte
// helpers every runtime here has, so the same code runs in Node, QuickJS/nsh,
// a browser, and a Cloudflare Worker.
//
// The relay and Apple APNs carry only the envelope this module returns: one
// base64url string holding a version byte, a random 96-bit nonce, and an
// AES-256-GCM ciphertext. The key is not the device/channel key itself but an
// HKDF-SHA256 subkey of it in the independent `pipi-push-v1` domain, so a push
// ciphertext can never be replayed or reinterpreted as channel traffic.

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

export const PUSH_PAYLOAD_VERSION = 1;
/** JSON plaintext is fitted under this budget before sealing. */
export const PUSH_PLAINTEXT_BYTES = 1536;
/** version byte + nonce + GCM tag, before base64url expansion. */
export const PUSH_ENVELOPE_OVERHEAD_BYTES = 1 + 12 + 16;
/** A safe cap for the ciphertext envelope inside APNs' 4 KB total payload budget. */
export const PUSH_MAX_ENVELOPE_CHARS = 2200;
/** Apple's documented maximum for one remote-notification payload. */
export const PUSH_APNS_PAYLOAD_BYTES = 4096;

const KINDS = new Set(["approval", "finished", "failed", "message"]);
const LEGACY_KINDS = new Map([["blocked", "approval"], ["done", "finished"]]);
const PUSH_INFO = "pipi-push-v1";
const PUSH_SALT = "pipi-push-v1-domain-separation";
const PUSH_AAD = "pipi-push-v1-envelope";

function utf8(text) {
  return encoder.encode(text);
}

function text(bytes) {
  return decoder.decode(bytes);
}

function concatBytes(...parts) {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function randomBytes(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function pushToBase64Url(bytes) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function pushFromBase64Url(value) {
  const input = String(value);
  if (!/^[A-Za-z0-9_-]*$/.test(input) || input.length % 4 === 1) throw new TypeError("invalid base64url");
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) out[at] = binary.charCodeAt(at);
  return out;
}

async function sha256(bytes) {
  return new Uint8Array(await subtle().digest("SHA-256", bytes));
}

function deviceKeyBytes(deviceKey) {
  const bytes = typeof deviceKey === "string" ? pushFromBase64Url(deviceKey) : deviceKey instanceof Uint8Array ? deviceKey : undefined;
  if (!bytes || bytes.length !== 32) throw new TypeError("deviceKey must be the paired device's 32-byte key");
  return bytes;
}

/** Derives the independent AES-256-GCM push key from a paired device's 32-byte key. */
export async function derivePushKey(deviceKey) {
  const raw = deviceKeyBytes(deviceKey);
  const material = await subtle().importKey("raw", raw, "HKDF", false, ["deriveBits"]);
  const salt = await sha256(utf8(PUSH_SALT));
  const bits = new Uint8Array(await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: utf8(PUSH_INFO) }, material, 256));
  return subtle().importKey("raw", bits, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

const codePoints = (value) => [...String(value)];
const cutCodePoints = (value, max) => codePoints(value).slice(0, max).join("");
const clean = (value, max) => cutCodePoints(String(value ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim(), max);

/** Cuts a string to at most `maxBytes` of UTF-8 without splitting inside a Unicode code point. */
function truncateUtf8(value, maxBytes) {
  if (utf8(value).length <= maxBytes) return value;
  const chars = codePoints(value);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (utf8(chars.slice(0, middle).join("")).length <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return chars.slice(0, low).join("");
}

/**
 * The plaintext contract. Unknown fields are deliberately dropped: a host that
 * accidentally puts a path or secret into an extra field never leaks it into a
 * notification service it did not mean to name.
 */
export function normalizePushPayload(payload) {
  if (!payload || typeof payload !== "object") throw new TypeError("payload must be an object");
  const rawKind = clean(payload.kind, 20);
  const kind = LEGACY_KINDS.get(rawKind) ?? rawKind;
  if (!KINDS.has(kind)) throw new TypeError("payload kind must be approval, finished, failed, or message");
  const hostName = clean(payload.hostName, 80);
  const title = clean(payload.title, 240);
  const preview = clean(payload.preview, 1200);
  const normalized = {
    v: PUSH_PAYLOAD_VERSION,
    kind,
    hostId: clean(payload.hostId, 80),
    ...(hostName ? { hostName } : {}),
    sessionId: clean(payload.sessionId, 96),
    ...(title ? { title } : {}),
    ...(preview ? { preview } : {}),
    at: Number.isFinite(payload.at) ? Math.floor(payload.at) : Date.now(),
  };
  if (!normalized.hostId || !normalized.sessionId) throw new TypeError("payload needs hostId and sessionId");

  // Fit the plaintext budget by shrinking the human-readable fields first —
  // never the routing fields. Preview takes the cut before the title, and the
  // title before the host name. A pathological id that still cannot fit is an
  // error rather than a silent mutation of routing data.
  for (;;) {
    const bytes = utf8(JSON.stringify(normalized)).length;
    if (bytes <= PUSH_PLAINTEXT_BYTES) return normalized;
    const over = bytes - PUSH_PLAINTEXT_BYTES;
    if (normalized.preview) {
      const current = utf8(normalized.preview).length;
      normalized.preview = truncateUtf8(normalized.preview, Math.max(0, current - over - 8));
      continue;
    }
    if (normalized.title) {
      const current = utf8(normalized.title).length;
      normalized.title = truncateUtf8(normalized.title, Math.max(0, current - over - 8));
      continue;
    }
    if (normalized.hostName) {
      const current = utf8(normalized.hostName).length;
      normalized.hostName = truncateUtf8(normalized.hostName, Math.max(0, current - over - 8));
      continue;
    }
    throw new TypeError("push payload cannot fit the plaintext budget");
  }
}

/**
 * Encrypts a push payload for one paired device. Returns the compact base64url
 * envelope carried as `pipi.ciphertext` inside an otherwise generic APNs
 * notification. The envelope is capped well inside Apple's 4 KB total budget.
 */
export async function sealPushPayload(deviceKey, payload) {
  const normalized = normalizePushPayload(payload);
  const plain = utf8(JSON.stringify(normalized));
  const nonce = randomBytes(12);
  const key = await derivePushKey(deviceKey);
  const ciphertext = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: nonce, additionalData: utf8(PUSH_AAD) }, key, plain));
  const envelope = pushToBase64Url(concatBytes(new Uint8Array([PUSH_PAYLOAD_VERSION]), nonce, ciphertext));
  if (envelope.length > PUSH_MAX_ENVELOPE_CHARS) throw new TypeError("push payload exceeds the APNs envelope budget");
  return envelope;
}

/** Opens an envelope sealed by `sealPushPayload`; any tampering or wrong key rejects. */
export async function unsealPushPayload(deviceKey, envelope) {
  let packed;
  try {
    packed = pushFromBase64Url(String(envelope ?? ""));
  } catch {
    throw new TypeError("push envelope is not base64url");
  }
  if (packed.length < PUSH_ENVELOPE_OVERHEAD_BYTES + 2 || packed.length > PUSH_PLAINTEXT_BYTES + PUSH_ENVELOPE_OVERHEAD_BYTES) throw new TypeError("push envelope has a bad size");
  if (packed[0] !== PUSH_PAYLOAD_VERSION) throw new TypeError("push envelope has an unknown version");
  const nonce = packed.slice(1, 13);
  const ciphertext = packed.slice(13);
  const key = await derivePushKey(deviceKey);
  let plain;
  try {
    plain = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: nonce, additionalData: utf8(PUSH_AAD) }, key, ciphertext));
  } catch {
    throw new TypeError("push envelope could not be opened");
  }
  let payload;
  try {
    payload = JSON.parse(text(plain));
  } catch {
    throw new TypeError("push payload is unreadable");
  }
  const kind = LEGACY_KINDS.get(payload?.kind) ?? payload?.kind;
  if (!payload || payload.v !== PUSH_PAYLOAD_VERSION || !KINDS.has(kind)) throw new TypeError("push payload is unreadable");
  return { ...payload, kind };
}
