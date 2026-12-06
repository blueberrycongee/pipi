// The wire between a phone and the computer it drives (`docs/remote.md`),
// shared by both ends: the app imports this file (QuickJS) and so do
// `sidecar/remote-host.mjs` and the tests (Node). It uses only what both have:
// WebCrypto (`crypto.subtle`), `TextEncoder`, `atob` / `btoa`.
//
// Three layers, each over the one below:
//
// 1. A pipe of packets (`Pipe`): a WebSocket to the computer on the local
//    network, or one to the relay, which forwards packets it cannot read.
// 2. A secure channel (`clientHandshake` / `hostHandshake`, `secureChannel`):
//    an ephemeral P-256 exchange, authenticated by what the two ends already
//    share — a pairing code shown on the computer, or the key a paired device
//    was given — then AES-256-GCM in each direction. A device with neither
//    (it reached the computer through the user's cloud account) gets a channel
//    that both screens confirm with a six-digit code before it is trusted.
// 3. A session that survives the pipe (`ReliableSession`): numbered messages,
//    acknowledged, kept until acknowledged and sent again after a reconnect,
//    so a phone that slept through part of a reply misses none of it. A replay
//    of those kept messages is bracketed by unnumbered `{"c":"start"}` /
//    `{"c":"end"}` control frames; older peers ignore them.

// 2: `request` handshakes derive a longer confirmation code, and attached
// sessions keep each other alive with `{"p"}`/`{"q"}` frames (a v1 peer would
// ignore them and be timed out by a v2 one).
export const PROTOCOL_VERSION = 2;

// Offline push rides the same pairing credential, never the relay's trust.
export { PUSH_APNS_PAYLOAD_BYTES, PUSH_ENVELOPE_OVERHEAD_BYTES, PUSH_MAX_ENVELOPE_CHARS, PUSH_PAYLOAD_VERSION, PUSH_PLAINTEXT_BYTES, sealPushPayload, unsealPushPayload } from "./push-crypto.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

// ── Bytes ─────────────────────────────────────────────────────────────────────────

export function utf8(text) {
  return encoder.encode(text);
}

export function text(bytes) {
  return decoder.decode(bytes);
}

export function concatBytes(...parts) {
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

export function randomBytes(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function toBase64Url(bytes) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(value) {
  const base64 = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) out[at] = binary.charCodeAt(at);
  return out;
}

/** Compares without stopping at the first difference. */
export function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let at = 0; at < a.length; at++) diff |= a[at] ^ b[at];
  return diff === 0;
}

async function sha256(bytes) {
  return new Uint8Array(await subtle().digest("SHA-256", bytes));
}


// ── Delegated trust certificates ────────────────────────────────────────────────
//
// Delegation is a certificate chain, not a shared secret uploaded to the relay:
// every device/host signs with a P-256 ECDSA key kept on that machine. Only the
// public keys and signatures below ever leave it. Certificates are signed over a
// canonical JSON encoding so Node, QuickJS and the worker agree byte for byte.
export const DELEGATED_TRUST_VERSION = 1;
export const DELEGATED_TRUST_TTL_MS = 180 * 24 * 60 * 60_000;

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry ?? null)).join(",")}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function certificatePayload(certificate) {
  if (!certificate || typeof certificate !== "object" || Array.isArray(certificate)) return undefined;
  const { signature: _signature, ...payload } = certificate;
  return payload;
}

export async function generateSigningKeyPair() {
  const pair = await subtle().generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    publicKey: toBase64Url(new Uint8Array(await subtle().exportKey("spki", pair.publicKey))),
    privateKey: toBase64Url(new Uint8Array(await subtle().exportKey("pkcs8", pair.privateKey))),
  };
}

async function importSigningPrivateKey(privateKey) {
  const bytes = typeof privateKey === "string" ? fromBase64Url(privateKey) : privateKey;
  return subtle().importKey("pkcs8", bytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

async function importSigningPublicKey(publicKey) {
  const bytes = typeof publicKey === "string" ? fromBase64Url(publicKey) : publicKey;
  return subtle().importKey("spki", bytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

export async function signData(privateKey, data) {
  const key = typeof privateKey === "object" && privateKey?.type === "private" ? privateKey : await importSigningPrivateKey(privateKey);
  const bytes = typeof data === "string" ? utf8(data) : data;
  return toBase64Url(new Uint8Array(await subtle().sign({ name: "ECDSA", hash: "SHA-256" }, key, bytes)));
}

export async function verifyData(publicKey, signature, data) {
  try {
    const key = typeof publicKey === "object" && publicKey?.type === "public" ? publicKey : await importSigningPublicKey(publicKey);
    const bytes = typeof data === "string" ? utf8(data) : data;
    return await subtle().verify({ name: "ECDSA", hash: "SHA-256" }, key, fromBase64Url(signature), bytes);
  } catch {
    return false;
  }
}

export async function signCertificate(payload, privateKey) {
  const certificate = { ...payload };
  certificate.signature = await signData(privateKey, canonicalJson(certificatePayload(certificate)));
  return certificate;
}

export async function verifyCertificate(certificate, publicKey) {
  const payload = certificatePayload(certificate);
  if (!payload || typeof certificate.signature !== "string") return false;
  return verifyData(publicKey, certificate.signature, canonicalJson(payload));
}

const cleanCertText = (value, max = 120) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const validPublicKey = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{80,180}$/.test(value);
const validId = (value, max = 96) => typeof value === "string" && /^[A-Za-z0-9_-]{3,96}$/.test(value) && value.length <= max;
const certLive = (certificate, now = Date.now()) => Number.isFinite(certificate?.issuedAt) && Number.isFinite(certificate?.expiresAt) && certificate.issuedAt <= now + 60_000 && certificate.expiresAt > now;

export async function createTrustAnchor({ account, hostId, hostName, publicKey, privateKey, now = Date.now(), ttlMs = DELEGATED_TRUST_TTL_MS }) {
  return signCertificate(
    {
      type: "pipi-delegated-trust-anchor",
      version: DELEGATED_TRUST_VERSION,
      account: cleanCertText(account, 120),
      anchorId: randomId("ta"),
      hostId,
      hostName: cleanCertText(hostName, 60),
      publicKey,
      issuedAt: now,
      expiresAt: now + ttlMs,
    },
    privateKey,
  );
}

export async function createHostCertificate({ account, anchor, hostId, hostName, platform, role, hostPublicKey, anchorPrivateKey, now = Date.now(), ttlMs = DELEGATED_TRUST_TTL_MS }) {
  return signCertificate(
    {
      type: "pipi-delegated-host",
      version: DELEGATED_TRUST_VERSION,
      account: cleanCertText(account, 120),
      hostId,
      hostName: cleanCertText(hostName, 60),
      platform: cleanCertText(platform, 20),
      role: role === "desktop" || role === "headless" || role === "mobile" ? role : "desktop",
      hostPublicKey,
      trustAnchorId: anchor.anchorId,
      trustAnchorPublicKey: anchor.publicKey,
      issuedAt: now,
      expiresAt: now + ttlMs,
    },
    anchorPrivateKey,
  );
}

export async function createDeviceGrant({ account, anchor, hostCertificate, hostPrivateKey, deviceId, deviceName, platform, role, devicePublicKey, scope = "full-control", now = Date.now(), ttlMs = DELEGATED_TRUST_TTL_MS }) {
  // Device enrollment is delegated one level below the account anchor: every
  // certified host signs with its own host key, so a phone paired to any trusted
  // computer can mint a grant without that computer ever possessing the anchor key.
  return signCertificate(
    {
      type: "pipi-delegated-device",
      version: DELEGATED_TRUST_VERSION,
      account: cleanCertText(account, 120),
      deviceId,
      deviceName: cleanCertText(deviceName, 60),
      platform: cleanCertText(platform, 20),
      role: role === "desktop" || role === "headless" || role === "mobile" ? role : "mobile",
      devicePublicKey,
      scope: scope === "full-control" ? "full-control" : "read-only",
      trustAnchorId: anchor.anchorId,
      trustAnchorPublicKey: anchor.publicKey,
      issuerHostId: hostCertificate.hostId,
      issuerHostPublicKey: hostCertificate.hostPublicKey,
      issuerCertificate: hostCertificate,
      issuedAt: now,
      expiresAt: now + ttlMs,
    },
    hostPrivateKey,
  );
}

export async function validateTrustAnchor(anchor, { account, now = Date.now() } = {}) {
  if (!anchor || anchor.type !== "pipi-delegated-trust-anchor" || anchor.version !== DELEGATED_TRUST_VERSION) return false;
  if (!validId(anchor.anchorId) || !validId(anchor.hostId, 64) || !validPublicKey(anchor.publicKey) || !certLive(anchor, now)) return false;
  if (account && anchor.account !== account) return false;
  return verifyCertificate(anchor, anchor.publicKey);
}

export async function validateHostCertificate(certificate, anchor, { account, hostId, now = Date.now() } = {}) {
  if (!certificate || certificate.type !== "pipi-delegated-host" || certificate.version !== DELEGATED_TRUST_VERSION) return false;
  if (!validId(certificate.hostId, 64) || !validPublicKey(certificate.hostPublicKey) || !certLive(certificate, now)) return false;
  if (hostId && certificate.hostId !== hostId) return false;
  if (!anchor || certificate.trustAnchorId !== anchor.anchorId || certificate.trustAnchorPublicKey !== anchor.publicKey) return false;
  if (account && certificate.account !== account) return false;
  if (anchor.account && certificate.account !== anchor.account) return false;
  return verifyCertificate(certificate, anchor.publicKey);
}

export async function validateDeviceGrant(grant, anchor, { account, deviceId, now = Date.now() } = {}) {
  if (!grant || grant.type !== "pipi-delegated-device" || grant.version !== DELEGATED_TRUST_VERSION) return false;
  if (!validId(grant.deviceId) || !validPublicKey(grant.devicePublicKey) || !certLive(grant, now)) return false;
  if (deviceId && grant.deviceId !== deviceId) return false;
  if (!anchor || grant.trustAnchorId !== anchor.anchorId || grant.trustAnchorPublicKey !== anchor.publicKey) return false;
  if (account && grant.account !== account) return false;
  if (anchor.account && grant.account !== anchor.account) return false;
  if (grant.scope !== "read-only" && grant.scope !== "full-control") return false;
  if (grant.role !== "mobile" && grant.role !== "desktop" && grant.role !== "headless") return false;
  if (!validId(grant.issuerHostId, 64) || !validPublicKey(grant.issuerHostPublicKey)) return false;
  if (!(await validateHostCertificate(grant.issuerCertificate, anchor, { account, hostId: grant.issuerHostId, now }))) return false;
  if (grant.issuerCertificate.hostPublicKey !== grant.issuerHostPublicKey) return false;
  return verifyCertificate(grant, grant.issuerHostPublicKey);
}

/** The whole chain a delegated client shows: its device grant and the target host's enrollment under one account trust anchor. */
export async function validateDelegatedChain({ grant, hostCertificate, anchor, account, hostId, deviceId, now = Date.now() } = {}) {
  if (!(await validateTrustAnchor(anchor, { account, now }))) return false;
  if (!(await validateDeviceGrant(grant, anchor, { account, deviceId, now }))) return false;
  if (!(await validateHostCertificate(hostCertificate, anchor, { account, hostId, now }))) return false;
  return grant.account === anchor.account && hostCertificate.account === anchor.account;
}

/** Stable mesh-device id a computer uses when it acts as a delegated client of another computer. */
export function meshDelegatedDeviceId(hostId) {
  return `d_mesh_${String(hostId ?? "").replace(/^h_/, "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48)}`;
}

/** A random id that reads as one word: `prefix_` and base64url. */
export function randomId(prefix, bytes = 9) {
  return `${prefix}_${toBase64Url(randomBytes(bytes))}`;
}

// ── Pairing codes and links ───────────────────────────────────────────────────────

/** Crockford's alphabet: no I, L, O or U, so a code read aloud or typed from a screen has one spelling. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PAIRING_CODE_LENGTH = 12;

/** A one-time pairing code: 12 symbols, 60 bits. */
export function createPairingCode() {
  const bytes = randomBytes(PAIRING_CODE_LENGTH);
  let code = "";
  for (const byte of bytes) code += CODE_ALPHABET[byte & 31];
  return code;
}

/** A code as typed (any case, with or without dashes, O for 0, I or L for 1) in its one spelling; `""` when it is not one. */
export function normalizePairingCode(input) {
  const cleaned = String(input ?? "")
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (cleaned.length !== PAIRING_CODE_LENGTH) return "";
  for (const symbol of cleaned) if (!CODE_ALPHABET.includes(symbol)) return "";
  return cleaned;
}

/** `XXXX-XXXX-XXXX`, as the screens show it. */
export function formatPairingCode(code) {
  return String(code).replace(/(.{4})(?=.)/g, "$1-");
}

const MAX_ADDRESS_LENGTH = 256;
const RELAY_INVITE_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** A relay named by a pairing link: HTTPS anywhere, plain HTTP only on loopback/private networks. */
function validPairingRelay(value) {
  if (typeof value !== "string" || value.length > 512 || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host.endsWith(".local")) return true;
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * The link a pairing QR code holds: `pipi://pair?…`. `addresses` are the
 * computer's direct endpoints (`host:port`, `[ipv6]:port`, or `https://…`),
 * `relay` the cloud it is linked to (when it is), `relayInvite` an optional
 * single-use invite token for one-scan self-hosted onboarding, `code` the one-time code.
 */
export function buildPairingLink({ hostId, name, addresses, code, relay, relayInvite, universalBaseUrl }) {
  const params = [`v=${PROTOCOL_VERSION}`, `id=${encodeURIComponent(hostId)}`, `n=${encodeURIComponent(name ?? "")}`, `a=${(addresses ?? []).map(encodeURIComponent).join(",")}`, `c=${code}`];
  if (relay) params.push(`r=${encodeURIComponent(relay)}`);
  if (relay && typeof relayInvite === "string" && RELAY_INVITE_RE.test(relayInvite)) params.push(`rt=${encodeURIComponent(relayInvite)}`);
  const universal = typeof universalBaseUrl === "string" ? universalBaseUrl.trim().replace(/\/+$/, "") : "";
  if (/^https:\/\//i.test(universal) && URL.canParse(universal)) return `${universal}/pair?${params.join("&")}`;
  return `pipi://pair?${params.join("&")}`;
}

/** The query portion of a `pipi://pair?…` or HTTPS Universal Link (`https://host/pair?…`); `undefined` for anything else. */
function pairingQuery(link) {
  const raw = String(link ?? "").trim();
  const custom = /^pipi:\/\/pair\/?\?(.*)$/i.exec(raw);
  if (custom) return { query: custom[1], universal: false };
  if (!/^https:\/\//i.test(raw) || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (url.username || url.password || url.hash) return undefined;
  if (url.pathname !== "/pair" && url.pathname !== "/pair/" && !url.pathname.startsWith("/pair/")) return undefined;
  return { query: url.search.replace(/^\?/, ""), universal: true };
}

/** Reads a pairing link; `undefined` when `link` is not one. Anyone can make such a link: nothing in it is trusted until the handshake proves the code. */
export function parsePairingLink(link) {
  const match = pairingQuery(link);
  if (!match) return undefined;
  const fields = {};
  for (const pair of match.query.split("&")) {
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    try {
      fields[pair.slice(0, at)] = decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    } catch {
      return undefined;
    }
  }
  const code = normalizePairingCode(fields.c);
  const addresses = String(fields.a ?? "")
    .split(",")
    .map((address) => address.trim())
    .filter(isAddress);
  if (!code || !fields.id || (!addresses.length && !fields.r)) return undefined;
  const version = Number.parseInt(fields.v, 10);
  const relay = fields.r && validPairingRelay(fields.r) ? fields.r : undefined;
  if (fields.r && !relay) return undefined;
  const relayInvite = relay && typeof fields.rt === "string" && RELAY_INVITE_RE.test(fields.rt) ? fields.rt : undefined;
  return {
    hostId: fields.id,
    name: fields.n || "",
    addresses,
    code,
    relay,
    ...(relayInvite ? { relayInvite } : {}),
    ...(match.universal ? { universal: true } : {}),
    version: version > 0 ? version : undefined,
  };
}

function parseIpv6Groups(value) {
  if (!/^[0-9a-fA-F:]+$/.test(value)) return undefined;
  const compressedAt = value.indexOf("::");
  if (compressedAt !== value.lastIndexOf("::")) return undefined;
  const validGroup = (group) => /^[0-9a-fA-F]{1,4}$/.test(group);
  if (compressedAt >= 0) {
    const leftText = value.slice(0, compressedAt);
    const rightText = value.slice(compressedAt + 2);
    const left = leftText ? leftText.split(":") : [];
    const right = rightText ? rightText.split(":") : [];
    if (![...left, ...right].every(validGroup)) return undefined;
    const present = left.length + right.length;
    if (present >= 8) return undefined;
    return [...left, ...Array.from({ length: 8 - present }, () => "0"), ...right].map((group) => Number.parseInt(group, 16));
  }
  const groups = value.split(":");
  if (groups.length !== 8 || !groups.every(validGroup)) return undefined;
  return groups.map((group) => Number.parseInt(group, 16));
}

function validIpv4Part(part) {
  return /^\d{1,3}$/.test(part) && (part.length === 1 || !part.startsWith("0")) && Number(part) <= 255;
}

/** Whether `ip` is a Tailscale CGNAT IPv4 (`100.64.0.0/10`) or Tailscale IPv6 (`fd7a:115c:a1e0::/48`). */
export function isTailscaleIp(ip) {
  let clean = String(ip ?? "").trim();
  if (clean.startsWith("[") && clean.endsWith("]")) clean = clean.slice(1, -1);
  clean = clean.split("%")[0].replace(/^::ffff:/i, "");
  if (!clean) return false;
  if (clean.includes(":")) {
    const groups = parseIpv6Groups(clean);
    return Boolean(groups && groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0);
  }
  const parts = clean.split(".");
  if (parts.length !== 4 || !parts.every(validIpv4Part)) return false;
  const nums = parts.map(Number);
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127;
}

function extractHost(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  if (/^(https?|wss?):\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.replace(/^\[|\]$/g, "");
    } catch {
      return "";
    }
  }
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 1 ? trimmed.slice(1, end) : "";
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) return trimmed.slice(0, firstColon);
  return trimmed;
}

function validDnsHostname(value) {
  if (!value || value.length > 253) return false;
  return value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/** Whether `host` is a Tailscale IP or a MagicDNS hostname (`*.ts.net`). */
export function isTailscaleHost(host) {
  const extracted = extractHost(host).replace(/\.+$/, "").toLowerCase();
  if (!extracted) return false;
  if (isTailscaleIp(extracted)) return true;
  return extracted.length > 7 && extracted.endsWith(".ts.net") && validDnsHostname(extracted);
}

/** Classifies a direct endpoint as `"tailscale"`, `"direct"` (non-Tailscale TLS URL), or `"lan"`. */
export function classifyEndpoint(addr) {
  const trimmed = String(addr ?? "").trim();
  const host = extractHost(trimmed);
  if (isTailscaleHost(host)) return "tailscale";
  if (/^(https|wss):\/\//i.test(trimmed)) return "direct";
  return "lan";
}

/** Whether `value` is a `host:port`, `[ipv6]:port`, bare host, or `http(s)://`/`ws(s)://` endpoint this app would connect to. */
export function isAddress(value) {
  const s = String(value ?? "");
  if (!s || s.length > MAX_ADDRESS_LENGTH || /[\s\x00-\x1f\x7f]/.test(s)) return false;
  if (/^(https?|wss?):\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return false;
      if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) return false;
      return true;
    } catch {
      return false;
    }
  }
  const match = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(s);
  if (!match) return false;
  if (match[1].startsWith("[") && !match[1].includes(":")) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

// ── Pipes ─────────────────────────────────────────────────────────────────────────

/** An error both ends name the same way: `code` is what the other side or the user is told. */
export class RemoteError extends Error {
  constructor(code, message, kind) {
    super(message || code);
    this.name = "RemoteError";
    this.code = code;
    // The handshake kind a refusal came from (`remote-host.mjs` counts failed pairing codes by it).
    if (kind !== undefined) this.kind = kind;
  }
}

/**
 * Packets that arrive by event, read by `await`: `push` each one as it comes,
 * `end` when the connection is gone. `read()` resolves `null` after a clean
 * end and rejects after one with an error.
 */
export function createPacketQueue(options = {}) {
  // Packets nobody has asked for yet pile up here. Before the handshake a
  // reader drains them one at a time, so a peer that floods faster than it is
  // read is ended rather than buffered without limit.
  const maxPackets = options.maxPackets ?? 256;
  const maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
  const packets = [];
  const waiting = [];
  let bytes = 0;
  let ended = false;
  let failure;
  const queue = {
    push(packet) {
      if (ended) return;
      const next = waiting.shift();
      if (next) return next.resolve(packet);
      packets.push(packet);
      bytes += packet?.length ?? 0;
      if (packets.length > maxPackets || bytes > maxBytes) queue.end(new RemoteError("backpressure", "Packets arrived faster than they could be read"));
    },
    end(error) {
      if (ended) return;
      ended = true;
      failure = error;
      packets.length = 0;
      bytes = 0;
      for (const next of waiting.splice(0)) error ? next.reject(error) : next.resolve(null);
    },
    read() {
      if (packets.length) {
        const packet = packets.shift();
        bytes -= packet?.length ?? 0;
        return Promise.resolve(packet);
      }
      if (ended) return failure ? Promise.reject(failure) : Promise.resolve(null);
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    get ended() {
      return ended;
    },
  };
  return queue;
}

function withTimeout(promise, ms, code) {
  if (!ms) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RemoteError(code, "Timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function readJson(pipe, ms) {
  const packet = await withTimeout(pipe.read(), ms, "timeout");
  if (!packet) throw new RemoteError("closed", "The connection closed during the handshake");
  // Handshake messages are a few hundred bytes; anything near a transport's cap is not one.
  if (packet.length > 64 * 1024) throw new RemoteError("protocol", "Handshake message too large");
  let message;
  try {
    message = JSON.parse(text(packet));
  } catch {
    throw new RemoteError("protocol", "Unreadable handshake message");
  }
  if (!message || typeof message !== "object") throw new RemoteError("protocol", "Unreadable handshake message");
  if (message.t === "error") throw new RemoteError(String(message.code || "refused"), String(message.message || message.code || "Refused"));
  return message;
}

const writeJson = (pipe, message) => pipe.write(utf8(JSON.stringify(message)));

// ── Handshake ─────────────────────────────────────────────────────────────────────
//
//   client                                   host
//   hello { kind, device?, commit }   →
//                                     ←      hello { e, n }
//   key   { e, n, mac }               →
//                                     ←      ok { mac }
//
// `commit` is SHA-256 of the client's ephemeral key and nonce, sent before the
// host's: neither end can choose its key after seeing the other's, which is
// what makes six digits enough for the confirmation code of an unpaired device.
// The keys come from HKDF over the ECDH secret, salted with what the two ends
// share (the pairing code, the device's key, or nothing), bound to both keys
// and nonces. `mac` proves each end derived them: a wrong code fails here.

const KINDS = { pair: 1, device: 2, request: 3, delegated: 4 };
const HANDSHAKE_TIMEOUT_MS = 20_000;

async function generateEphemeral() {
  const pair = await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicKey = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicKey };
}

async function sharedSecret(privateKey, peerPublic) {
  let imported;
  try {
    imported = await subtle().importKey("raw", peerPublic, { name: "ECDH", namedCurve: "P-256" }, true, []);
  } catch {
    throw new RemoteError("protocol", "Bad key");
  }
  return new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: imported }, privateKey, 256));
}

/** What a pairing code is as a shared secret. */
export const pairingSecret = (code) => utf8(`pipi-pair:${code}`);

async function deriveKeys(secret, psk, kind, clientKey, clientNonce, hostKey, hostNonce) {
  const salt = await sha256(concatBytes(utf8("pipi-remote-psk"), psk));
  const info = await sha256(concatBytes(utf8("pipi-remote-v1"), new Uint8Array([KINDS[kind]]), clientKey, clientNonce, hostKey, hostNonce));
  const material = await subtle().importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const okm = new Uint8Array(await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, material, 104 * 8));
  const aes = (raw) => subtle().importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  const authKey = await subtle().importKey("raw", okm.slice(64, 96), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = async (label) => new Uint8Array(await subtle().sign("HMAC", authKey, utf8(label)));
  const number = ((okm[96] << 24) | (okm[97] << 16) | (okm[98] << 8) | okm[99]) >>> 0;
  // Six digits (20 bits) can be ground out by a relay in the middle of a
  // `request` handshake: it fixes the code the phone shows, then retries its
  // own key against the host until the host's code matches. The person
  // comparing the screens is the only defense there, so that code is eight
  // Crockford symbols (40 bits) — no grind finishes inside a connection. For
  // `pair` and `device` the shared secret proves the channel and the code is
  // never shown, so it stays the six digits it was.
  let sas = String(number % 1_000_000).padStart(6, "0");
  if (kind === "request") {
    let word = "";
    for (let at = 0; at < 8; at++) {
      const bit = at * 5;
      const window = (okm[96 + (bit >> 3)] << 8) | okm[97 + (bit >> 3)];
      word += CODE_ALPHABET[(window >> (11 - (bit & 7))) & 31];
    }
    sas = `${word.slice(0, 4)}-${word.slice(4)}`;
  }
  return {
    clientToHost: await aes(okm.slice(0, 32)),
    hostToClient: await aes(okm.slice(32, 64)),
    clientMac: await mac("client"),
    hostMac: await mac("host"),
    /** Transcript binding delegated signatures to this exact ECDH exchange. */
    proof: await sha256(concatBytes(utf8("pipi-delegated-proof-v1"), clientKey, clientNonce, hostKey, hostNonce)),
    /** The code both screens show for a device that has no secret to prove. */
    sas,
  };
}

/**
 * The client's side. `auth` is one of
 * `{ kind: "pair", code }`, `{ kind: "device", deviceId, deviceKey }`,
 * `{ kind: "request" }`. Resolves with the channel's keys and `sas`; rejects
 * with a `RemoteError` (`auth_failed`: the host did not prove the secret).
 */
export async function clientHandshake(pipe, auth) {
  const kind = auth.kind;
  if (!KINDS[kind]) throw new RemoteError("protocol", "Unknown handshake kind");
  const psk = kind === "pair" ? pairingSecret(auth.code) : kind === "device" ? auth.deviceKey : new Uint8Array(0);
  const own = await generateEphemeral();
  const nonce = randomBytes(16);
  const commit = await sha256(concatBytes(own.publicKey, nonce));
  await writeJson(pipe, {
    t: "hello",
    v: PROTOCOL_VERSION,
    kind,
    ...(kind === "device" || kind === "delegated" ? { device: auth.deviceId } : {}),
    ...(kind === "delegated" ? { grant: auth.grant } : {}),
    commit: toBase64Url(commit),
  });
  const hello = await readJson(pipe, HANDSHAKE_TIMEOUT_MS);
  if (hello.t !== "hello" || typeof hello.e !== "string" || typeof hello.n !== "string") throw new RemoteError("protocol", "Unexpected handshake message");
  if (hello.v !== PROTOCOL_VERSION) throw new RemoteError("version", "The computer runs a different version of pipi");
  const hostKey = fromBase64Url(hello.e);
  const hostNonce = fromBase64Url(hello.n);
  const secret = await sharedSecret(own.privateKey, hostKey);
  const keys = await deriveKeys(secret, psk, kind, own.publicKey, nonce, hostKey, hostNonce);
  const proofSignature = kind === "delegated" ? await signData(auth.devicePrivateKey, keys.proof) : undefined;
  await writeJson(pipe, { t: "key", e: toBase64Url(own.publicKey), n: toBase64Url(nonce), mac: toBase64Url(keys.clientMac), ...(proofSignature ? { p: proofSignature } : {}) });
  const ok = await readJson(pipe, HANDSHAKE_TIMEOUT_MS);
  if (ok.t !== "ok" || typeof ok.mac !== "string" || !sameBytes(fromBase64Url(ok.mac), keys.hostMac)) {
    throw new RemoteError("auth_failed", "The computer could not prove it holds the same secret");
  }
  if (kind === "delegated") {
    const chainOk = await validateDelegatedChain({
      grant: auth.grant,
      hostCertificate: auth.hostCertificate,
      anchor: auth.anchor,
      account: auth.account,
      hostId: auth.hostId,
      deviceId: auth.deviceId,
    });
    const proofOk =
      typeof ok.hk === "string" &&
      typeof ok.hp === "string" &&
      ok.hk === auth.hostCertificate?.hostPublicKey &&
      (await verifyData(ok.hk, ok.hp, keys.proof));
    if (!chainOk || !proofOk) throw new RemoteError("auth_failed", "The computer could not prove its delegated enrollment");
  }
  return { kind, send: keys.clientToHost, receive: keys.hostToClient, sas: keys.sas };
}

/**
 * The host's side. `lookup` answers for what the host knows:
 * - `pairingCodes()`: the codes on offer now;
 * - `deviceKey(id)`: a paired device's key, or `undefined`;
 * - `allowRequest`: whether a device with no secret may ask (relay channels only).
 *
 * Resolves with the keys, the `kind`, and `code` (the pairing code that
 * matched) or `deviceId`. Rejects with a `RemoteError` after telling the
 * client why (`auth_failed`, `unknown_device`, `not_allowed`).
 */
export async function hostHandshake(pipe, lookup) {
  const refuse = async (code, message, kind) => {
    try {
      await writeJson(pipe, { t: "error", code, message });
    } catch {}
    return new RemoteError(code, message, kind);
  };
  const hello = await readJson(pipe, HANDSHAKE_TIMEOUT_MS);
  if (hello.t !== "hello" || typeof hello.commit !== "string") throw await refuse("protocol", "Unexpected handshake message");
  if (hello.v !== PROTOCOL_VERSION) throw await refuse("version", "This computer runs a different version of pipi");
  const kind = hello.kind;
  if (!KINDS[kind]) throw await refuse("protocol", "Unknown handshake kind");
  if (kind === "request" && !lookup.allowRequest) throw await refuse("not_allowed", "Pair this device with a code first");
  let candidates;
  let deviceId;
  let delegated;
  if (kind === "device") {
    deviceId = String(hello.device ?? "");
    const key = lookup.deviceKey(deviceId);
    if (!key) throw await refuse("unknown_device", "This device is no longer paired with the computer");
    candidates = [{ psk: key }];
  } else if (kind === "pair") {
    candidates = lookup.pairingCodes().map((code) => ({ psk: pairingSecret(code), code }));
    if (!candidates.length) throw await refuse("auth_failed", "No pairing code is on offer");
  } else if (kind === "delegated") {
    deviceId = String(hello.device ?? "");
    const verdict = lookup.delegated ? await lookup.delegated(hello.grant, deviceId) : { ok: false, code: "not_allowed", message: "Delegated trust is not enrolled on this computer" };
    if (!verdict?.ok) throw await refuse(verdict?.code || "not_allowed", verdict?.message || "This device is not trusted by delegation", kind);
    delegated = { grant: hello.grant, deviceId, ...verdict };
    candidates = [{ psk: new Uint8Array(0) }];
  } else {
    candidates = [{ psk: new Uint8Array(0) }];
  }
  const own = await generateEphemeral();
  const nonce = randomBytes(16);
  await writeJson(pipe, { t: "hello", v: PROTOCOL_VERSION, e: toBase64Url(own.publicKey), n: toBase64Url(nonce) });
  const key = await readJson(pipe, HANDSHAKE_TIMEOUT_MS);
  if (key.t !== "key" || typeof key.e !== "string" || typeof key.n !== "string" || typeof key.mac !== "string") throw await refuse("protocol", "Unexpected handshake message");
  const clientKey = fromBase64Url(key.e);
  const clientNonce = fromBase64Url(key.n);
  if (!sameBytes(await sha256(concatBytes(clientKey, clientNonce)), fromBase64Url(hello.commit))) throw await refuse("protocol", "The key does not match its commitment");
  const secret = await sharedSecret(own.privateKey, clientKey);
  const clientMac = fromBase64Url(key.mac);
  for (const candidate of candidates) {
    const keys = await deriveKeys(secret, candidate.psk, kind, clientKey, clientNonce, own.publicKey, nonce);
    if (!sameBytes(clientMac, keys.clientMac)) continue;
    if (kind === "delegated") {
      const proofOk = typeof key.p === "string" && delegated?.grant?.devicePublicKey && (await verifyData(delegated.grant.devicePublicKey, key.p, keys.proof));
      if (!proofOk) continue;
    }
    let hostProof = {};
    if (kind === "delegated") {
      const proof = lookup.hostProof ? await lookup.hostProof(keys.proof) : undefined;
      if (!proof?.publicKey || !proof?.signature) throw await refuse("not_allowed", "This computer has no delegated host proof", kind);
      hostProof = { hk: proof.publicKey, hp: proof.signature };
    }
    if (kind === "pair" && lookup.consumePairingCode && lookup.consumePairingCode(candidate.code) !== true) continue;
    await writeJson(pipe, { t: "ok", mac: toBase64Url(keys.hostMac), ...hostProof });
    return { kind, send: keys.hostToClient, receive: keys.clientToHost, sas: keys.sas, code: candidate.code, deviceId, delegated };
  }
  // The handshake kind rides on the error: the host counts wrong pairing codes,
  // and a code guessed at too often is withdrawn.
  throw await refuse("auth_failed", kind === "pair" ? "That pairing code is not valid" : "This device could not prove its key", kind);
}

// ── Secure channel ────────────────────────────────────────────────────────────────

/** A message larger than this goes out in pieces: the transports cap a packet (8 MiB in the app), and a prompt with screenshots is larger. */
const FRAGMENT_BYTES = 192 * 1024;
/** What a whole message may add up to. */
const MAX_MESSAGE_BYTES = 96 * 1024 * 1024;
const WHOLE = 0;
const MORE = 1;
const LAST = 2;

function counterNonce(counter) {
  const nonce = new Uint8Array(12);
  let value = counter;
  for (let at = 11; at >= 4; at--) {
    nonce[at] = value % 256;
    value = Math.floor(value / 256);
  }
  return nonce;
}

/**
 * Text messages over a pipe, encrypted with the handshake's keys: each packet
 * is AES-256-GCM under a counter nonce, so a packet lost, repeated or moved
 * fails to open and ends the channel. `send` keeps messages in order;
 * `read()` resolves `null` when the pipe closes.
 */
export function secureChannel(pipe, keys) {
  let sendCounter = 0;
  let receiveCounter = 0;
  let sending = Promise.resolve();
  let closed = false;

  const seal = async (type, payload) => {
    const plain = new Uint8Array(payload.length + 1);
    plain[0] = type;
    plain.set(payload, 1);
    const sealed = await subtle().encrypt({ name: "AES-GCM", iv: counterNonce(sendCounter++) }, keys.send, plain);
    await pipe.write(new Uint8Array(sealed));
  };

  const open = async () => {
    const packet = await pipe.read();
    if (!packet) return null;
    let plain;
    try {
      plain = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: counterNonce(receiveCounter++) }, keys.receive, packet));
    } catch {
      throw new RemoteError("protocol", "A packet could not be opened");
    }
    if (!plain.length) throw new RemoteError("protocol", "Empty packet");
    return plain;
  };

  return {
    /** Queues a text message; resolves once it is handed to the pipe. */
    send(message) {
      const run = sending.then(async () => {
        if (closed) throw new RemoteError("closed", "The channel is closed");
        const bytes = utf8(message);
        if (bytes.length <= FRAGMENT_BYTES) return seal(WHOLE, bytes);
        for (let at = 0; at < bytes.length; at += FRAGMENT_BYTES) {
          const end = Math.min(at + FRAGMENT_BYTES, bytes.length);
          await seal(end === bytes.length ? LAST : MORE, bytes.subarray(at, end));
        }
      });
      sending = run.catch(() => undefined);
      return run;
    },
    /** The next whole message, or `null` once the pipe closed. */
    async read() {
      let parts;
      let size = 0;
      for (;;) {
        const plain = await open();
        if (!plain) return null;
        const type = plain[0];
        const payload = plain.subarray(1);
        if (type === WHOLE && !parts) return text(payload);
        if ((type !== MORE && type !== LAST) || (type === WHOLE && parts)) throw new RemoteError("protocol", "Unexpected packet");
        size += payload.length;
        if (size > MAX_MESSAGE_BYTES) throw new RemoteError("protocol", "Message too large");
        (parts ??= []).push(payload);
        if (type === LAST) return text(concatBytes(...parts));
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        pipe.close();
      } catch {}
    },
    get closed() {
      return closed;
    },
  };
}

// ── A device arriving ─────────────────────────────────────────────────────────────

async function readMessage(channel, ms) {
  const raw = await withTimeout(channel.read(), ms, "timeout");
  if (raw === null) throw new RemoteError("closed", "The connection closed");
  try {
    return JSON.parse(raw);
  } catch {
    throw new RemoteError("protocol", "Unreadable message");
  }
}

/**
 * The client's way in, from a fresh pipe to an open session (the host's side
 * is `welcome` in `remote-host.mjs`):
 *
 * 1. the handshake, with `auth`;
 * 2. a device not paired yet introduces itself (`intro`: its name and
 *    platform) and is given its key — at once when it proved a pairing code,
 *    or after the person at the computer lets it in (`onPending(sas)` is
 *    called with the code both screens show while they decide);
 * 3. the session opens: a new one, or the one named by `sid` carried on from
 *    message `received`.
 *
 * `onPaired(credentials, host)` is called as soon as the key arrives, so it
 * can be stored before anything else can fail. Rejects with a `RemoteError`:
 * the handshake's codes, `denied`, `approval_expired`.
 */
export async function clientConnect(pipe, options) {
  const keys = await clientHandshake(pipe, options.auth);
  const channel = secureChannel(pipe, keys);
  try {
    let paired;
    let host;
    if (keys.kind !== "device") await channel.send(JSON.stringify({ t: "device", ...options.intro }));
    for (;;) {
      // Waiting to be let in takes as long as the person at the computer does; the host gives up for both.
      const message = await readMessage(channel, keys.kind === "request" ? 0 : HANDSHAKE_TIMEOUT_MS);
      if (message.t === "pending") {
        options.onPending?.(keys.sas);
      } else if (message.t === "denied") {
        throw new RemoteError(message.reason === "expired" ? "approval_expired" : "denied", "The computer did not let this device in");
      } else if (message.t === "paired" && message.device) {
        paired = { deviceId: String(message.device.id), deviceKey: String(message.device.key), ...(message.delegation ? { delegation: message.delegation } : {}) };
        host = message.host;
        options.onPaired?.(paired, host);
        break;
      } else if (message.t === "welcome") {
        host = message.host;
        if (message.delegation) options.onDelegation?.(host?.id, message.delegation);
        break;
      } else {
        throw new RemoteError("protocol", "Unexpected message");
      }
    }
    await channel.send(JSON.stringify({ t: "open", sid: options.sid ?? null, received: options.received ?? 0 }));
    const open = await readMessage(channel, HANDSHAKE_TIMEOUT_MS);
    if (open.t !== "open" || typeof open.sid !== "string") throw new RemoteError("protocol", "Unexpected message");
    return { channel, host, paired, sid: open.sid, resumed: Boolean(open.resumed), received: Number(open.received) || 0 };
  } catch (error) {
    channel.close();
    throw error;
  }
}

// ── A session that survives the pipe ──────────────────────────────────────────────

const ACK_EVERY = 32;
const ACK_AFTER_MS = 400;
/** A keepalive `{"p"}` goes out this often while a channel is attached… */
const HEARTBEAT_MS = 15_000;
/** …and a peer that has said nothing at all for this long is declared gone. */
const DEAD_AFTER_MS = 35_000;

/**
 * Messages numbered, acknowledged, and kept until acknowledged, so that a
 * channel that drops takes nothing with it: `attach` a new channel with the
 * last number the peer received and everything after it goes out again.
 *
 * `onMessage(message)` gets each message once, in order. `onOverflow()` is
 * called when more than `maxLogBytes` wait unacknowledged: the session cannot
 * be carried over a reconnect any more, and its owner ends it.
 *
 * While attached, the session also keeps the channel alive on its own:
 * `{"p"}` frames (answered with `{"q"}`) every `heartbeatMs`, and a peer
 * silent for `deadAfterMs` — a laptop that slept, a relay channel that
 * blackholed — ends the channel with a `timeout` `onDetach`, which is the
 * usual way back. `heartbeatMs: 0` turns both off.
 */
export class ReliableSession {
  #log = [];
  #logBytes = 0;
  #sent = 0;
  #received = 0;
  #acked = 0;
  #unacked = 0;
  #ackTimer;
  #channel;
  #maxLogBytes;
  #heartbeatMs;
  #deadAfterMs;
  #beat;
  #heardAt = 0;
  #background = false;
  #probes = new Set();
  /** Why the channel was ended from this side, when it was. */
  #detachError;
  /** The replay window an attached peer opened, when one is open. */
  #catchup;
  onMessage = () => {};
  onOverflow = () => {};
  /** Called as a replay of missed messages begins, with how many frames it will carry. */
  onCatchupStart = () => {};
  /** Called as that replay ends — `true` at its boundary frame, `false` when the channel ended first. */
  onCatchupEnd = () => {};
  /** Called when an attached channel ends, with why (`undefined` for a clean close). */
  onDetach = () => {};

  constructor(options = {}) {
    this.#maxLogBytes = options.maxLogBytes ?? 64 * 1024 * 1024;
    this.#heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.#deadAfterMs = options.deadAfterMs ?? DEAD_AFTER_MS;
  }

  /** The number of the last message received: what the peer is told on reconnect. */
  get received() {
    return this.#received;
  }

  get attached() {
    return this.#channel !== undefined;
  }

  /** Bytes sent and not yet acknowledged. */
  get pendingBytes() {
    return this.#logBytes;
  }

  /** Whether frames arriving now are a replay of what was missed rather than live traffic. */
  get inCatchup() {
    return this.#catchup !== undefined;
  }

  /** Sends `message` (anything JSON holds) now if a channel is attached, else when one is. */
  send(message) {
    const entry = { seq: ++this.#sent, body: JSON.stringify(message) };
    this.#log.push(entry);
    this.#logBytes += entry.body.length;
    if (this.#logBytes > this.#maxLogBytes) {
      this.onOverflow();
      return;
    }
    if (this.#channel) this.#transmit(this.#channel, entry);
  }

  #sendFrame(channel, raw) {
    channel.send(raw).catch((error) => {
      if (this.#channel !== channel) return;
      const failure = error instanceof RemoteError ? error : new RemoteError("closed", error instanceof Error ? error.message : String(error));
      this.#finishChannel(channel, failure);
    });
  }

  #transmit(channel, entry) {
    this.#sendFrame(channel, `{"s":${entry.seq},"a":${this.#received},"m":${entry.body}}`);
    this.#unacked = 0;
    clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
  }

  #acknowledge(upTo) {
    if (upTo <= this.#acked) return;
    this.#acked = upTo;
    let drop = 0;
    while (drop < this.#log.length && this.#log[drop].seq <= upTo) {
      this.#logBytes -= this.#log[drop].body.length;
      drop++;
    }
    if (drop) this.#log.splice(0, drop);
  }

  #resolveProbes(ok) {
    if (!this.#probes.size) return;
    for (const pending of this.#probes) {
      clearTimeout(pending.timer);
      pending.resolve(ok);
    }
    this.#probes.clear();
  }

  #startCatchup(count) {
    if (this.#catchup) this.#endCatchup(false);
    this.#catchup = { count };
    try {
      this.onCatchupStart(count);
    } catch (error) {
      console.warn("remote: a catch-up handler failed", error);
    }
  }

  #endCatchup(complete) {
    if (!this.#catchup) return;
    this.#catchup = undefined;
    try {
      this.onCatchupEnd(complete);
    } catch (error) {
      console.warn("remote: a catch-up handler failed", error);
    }
  }

  #finishChannel(channel, failure) {
    if (this.#channel !== channel) return;
    this.#channel = undefined;
    clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
    clearTimeout(this.#beat);
    this.#beat = undefined;
    this.#resolveProbes(false);
    this.#endCatchup(false);
    try {
      channel.close();
    } catch {}
    const error = failure ?? this.#detachError;
    this.#detachError = undefined;
    this.onDetach(error);
  }

  /**
   * Carries the session over `channel`: sends again what the peer has not
   * received (`peerReceived` is its `received`), then reads until the channel
   * ends. A channel attached over another replaces it.
   */
  attach(channel, peerReceived) {
    if (!Number.isSafeInteger(peerReceived) || peerReceived < 0 || peerReceived > this.#sent) {
      throw new RemoteError("protocol", "The peer acknowledged messages it cannot have received");
    }
    this.detach();
    this.#channel = channel;
    this.#detachError = undefined;
    this.#heardAt = Date.now();
    this.#acknowledge(peerReceived);
    if (this.#log.length) {
      // A replay is not live traffic: bracket it so the peer can hold its UI
      // still and land the whole backlog as one catch-up. The control frames
      // are unnumbered and unknown-control-tolerant, so an older peer simply
      // ignores them and receives exactly the stream it always did.
      this.#sendFrame(channel, `{"c":"start","n":${this.#log.length}}`);
      for (const entry of this.#log) this.#transmit(channel, entry);
      this.#sendFrame(channel, '{"c":"end"}');
    }
    if (!this.#background) this.#scheduleBeat(channel);
    void this.#pump(channel);
  }

  /** Lets go of the channel (closing it); messages sent meanwhile wait for the next. */
  detach() {
    const channel = this.#channel;
    this.#channel = undefined;
    clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
    clearTimeout(this.#beat);
    this.#beat = undefined;
    this.#resolveProbes(false);
    this.#endCatchup(false);
    channel?.close();
  }

  /**
   * Sends an unnumbered keepalive probe (`{"p":1}`) on the active channel and
   * resolves `true` as soon as any frame arrives, or detaches the channel and
   * resolves `false` on timeout or if no channel is attached.
   */
  probe(timeoutMs = 2_500) {
    const channel = this.#channel;
    if (!channel) return Promise.resolve(false);
    return new Promise((resolve) => {
      const pending = {
        resolve,
        timer: setTimeout(() => {
          if (this.#channel === channel) {
            this.#finishChannel(channel, new RemoteError("timeout", "The connection did not answer the probe"));
          } else {
            this.#probes.delete(pending);
            resolve(false);
          }
        }, timeoutMs),
      };
      pending.timer.unref?.();
      this.#probes.add(pending);
      this.#sendFrame(channel, '{"p":1}');
    });
  }

  /** Pauses or resumes heartbeat/dead-peer timers while the app is backgrounded. */
  setBackground(paused) {
    const next = Boolean(paused);
    if (next === this.#background) return;
    this.#background = next;
    if (next) {
      clearTimeout(this.#beat);
      this.#beat = undefined;
    } else if (this.#channel) {
      this.#heardAt = Date.now();
      if (!this.#beat) this.#scheduleBeat(this.#channel);
    }
  }

  /**
   * Sends a `{"p"}` every `heartbeatMs`; a peer that implemented them answers
   * `{"q"}`, and any frame at all — a message, an ack, a pong — counts as a
   * sign of life, so the deadline only ever trips on a truly silent channel.
   */
  #scheduleBeat(channel) {
    if (!this.#heartbeatMs || this.#background) return;
    const beat = setTimeout(() => {
      this.#beat = undefined;
      if (this.#channel !== channel || this.#background) return;
      if (Date.now() - this.#heardAt >= this.#deadAfterMs) {
        this.#finishChannel(channel, new RemoteError("timeout", "The connection went quiet"));
        return;
      }
      this.#sendFrame(channel, '{"p":1}');
      if (this.#channel === channel) this.#scheduleBeat(channel);
    }, this.#heartbeatMs);
    beat.unref?.();
    this.#beat = beat;
  }

  async #pump(channel) {
    let failure;
    try {
      for (;;) {
        const raw = await channel.read();
        if (raw === null) break;
        if (this.#channel !== channel) return;
        this.#heardAt = Date.now();
        if (this.#probes.size) this.#resolveProbes(true);
        const frame = JSON.parse(raw);
        if (frame.a !== undefined) {
          if (!Number.isSafeInteger(frame.a) || frame.a < 0 || frame.a > this.#sent) throw new RemoteError("protocol", "The peer acknowledged messages it cannot have received");
          this.#acknowledge(frame.a);
        }
        if (frame.p) {
          this.#sendFrame(channel, '{"q":1}');
          continue;
        }
        if (frame.q) continue;
        if (frame.c === "start") {
          this.#startCatchup(Math.max(0, Number(frame.n) || 0));
          continue;
        }
        if (frame.c === "end") {
          this.#endCatchup(true);
          continue;
        }
        if (frame.s !== undefined && (!Number.isSafeInteger(frame.s) || frame.s < 1)) throw new RemoteError("protocol", "A message number is impossible");
        if (typeof frame.s !== "number") continue;
        // A message sent again after a reconnect that had in fact arrived.
        if (frame.s <= this.#received) {
          this.#scheduleAck(channel);
          continue;
        }
        if (frame.s !== this.#received + 1) throw new RemoteError("protocol", "A message is missing");
        this.#received = frame.s;
        this.#scheduleAck(channel);
        try {
          this.onMessage(frame.m);
        } catch (error) {
          console.warn("remote: a message handler failed", error);
        }
      }
    } catch (error) {
      failure = error;
    }
    this.#finishChannel(channel, failure);
  }

  #scheduleAck(channel) {
    const flush = () => {
      this.#ackTimer = undefined;
      this.#unacked = 0;
      if (this.#channel === channel) this.#sendFrame(channel, `{"a":${this.#received}}`);
    };
    if (++this.#unacked >= ACK_EVERY) {
      clearTimeout(this.#ackTimer);
      flush();
    } else if (this.#ackTimer === undefined) {
      this.#ackTimer = setTimeout(flush, ACK_AFTER_MS);
      this.#ackTimer.unref?.();
    }
  }
}
