// pipi's cloud: accounts and a relay, in one Node process with nothing to
// install (`docs/remote.md`).
//
//   node cloud/server.mjs            # PORT=8787, data in ./data
//
// What it is for: a phone away from home reaching the computer at home, or one
// computer's daemon reaching another as a peer. Both sign in to the same
// account here; the target computer keeps one connection open, and the relay
// forwards an authenticated peer's packets down it.
//
// What it is not: a party to the conversation. The phone and the computer
// encrypt end to end (`sidecar/remote-protocol.mjs`) with keys this server
// never holds, and a new phone is let in by the person at the computer, not by
// this server. It knows accounts (an email address), which computers an
// account has, and when they talk.
//
// Sign-in is a six-digit code sent by email: no passwords to keep. Mail goes
// out through Resend (`RESEND_API_KEY`, `PIPI_MAIL_FROM`) or to a webhook of
// your own (`PIPI_MAIL_WEBHOOK`); with neither, the code is printed to this
// process's log, which is how a server on your own machine is used.
//
// A sign-in is a bearer token whose hash this server keeps; it ends when its
// holder signs out, when another device on the account ends it
// (`DELETE /v1/sessions/:id`), or when nothing has used it for
// `PIPI_CLOUD_SESSION_TTL_MS` (90 days). Ending one closes the connections it
// opened — a revoked phone's relayed channel dies with its token, not at the
// next reconnect.
//
// A computer proves it is the machine that named itself: it keeps a secret
// beside its hostId and shows it on every link (`host.key`); this server keeps
// only the hash. A sign-in alone cannot claim a computer's name or push the
// real one aside — a stolen token can open sockets, not become the computer.
//
// Environment:
//   PORT, HOST               where to listen (8787, 0.0.0.0)
//   PIPI_CLOUD_DATA          directory of `cloud.json` (./data)
//   PIPI_CLOUD_ALLOW         who may sign in: `me@example.com,@example.org` (anyone)
//   RESEND_API_KEY, PIPI_MAIL_FROM | PIPI_MAIL_WEBHOOK    how codes are mailed
//   PIPI_CLOUD_SESSION_TTL_MS, PIPI_CLOUD_MAX_SESSIONS   sign-in lifetime (90d, 32; tests tune these)
//   PIPI_REGION, PIPI_PUBLIC_URL, PIPI_RELAY_PEERS       multi-region /v1/endpoints discovery
//   PIPI_APPLE_APP_IDS                                   TeamID.app ids for Universal Links AASA
//   APNS_KEY_P8/APNS_KEY_PATH, APNS_KEY_ID, APNS_TEAM_ID, APNS_BUNDLE_ID, APNS_DRY_RUN
//
// Run it behind TLS (a reverse proxy, a platform's own): tokens travel in
// headers. `X-Forwarded-For` is trusted for rate limits when `PIPI_CLOUD_PROXY=1`.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PUSH_APNS_PAYLOAD_BYTES, PUSH_MAX_ENVELOPE_CHARS } from "../sidecar/push-crypto.mjs";
import { acceptWebSocket, refuseUpgrade } from "../sidecar/ws.mjs";
import { apnsReason, createApnsPusher } from "./apns.mjs";
import { appleAppIds, appleAppSiteAssociation, endpointDocument, pairLandingHtml, parseRelayPeers } from "./shared.mjs";

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.PIPI_CLOUD_DATA || path.join(process.cwd(), "data");
const DATA_FILE = path.join(DATA_DIR, "cloud.json");
const ALLOW = (process.env.PIPI_CLOUD_ALLOW || "")
  .split(",")
  .map((entry) => entry.trim().toLowerCase())
  .filter(Boolean);
const BEHIND_PROXY = process.env.PIPI_CLOUD_PROXY === "1";
const MAILER = process.env.RESEND_API_KEY ? "resend" : process.env.PIPI_MAIL_WEBHOOK ? "webhook" : "log";
const SECRET = String(process.env.PIPI_CLOUD_SECRET ?? "").trim();
const SECRET_HASH = SECRET ? createHash("sha256").update(SECRET).digest("base64url") : "";
const SECRET_ACCOUNT = String(process.env.PIPI_CLOUD_SECRET_ACCOUNT ?? "owner@self-hosted").trim().toLowerCase() || "owner@self-hosted";
const AUTH_MODES = SECRET_HASH ? ["secret", "email"] : ["email"];
const REGION = clipEnv(process.env.PIPI_REGION, 40) || "self-hosted";
const RELAY_PEERS = parseRelayPeers(process.env.PIPI_RELAY_PEERS);
const PUBLIC_URL = clipEnv(process.env.PIPI_PUBLIC_URL, 240).replace(/\/+$/, "");
const APPLE_APP_IDS = appleAppIds(process.env.PIPI_APPLE_APP_IDS);
const VERSION = process.env.PIPI_CLOUD_VERSION || packageVersion();
const APNS = createApnsPusher();

function clipEnv(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

function packageVersion() {
  try {
    return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "dev";
  } catch {
    return "dev";
  }
}

const CODE_TTL_MS = 10 * 60_000;
const INVITE_TTL_MS = Number(process.env.PIPI_CLOUD_INVITE_TTL_MS) || 10 * 60_000;
const CODE_ATTEMPTS = 5;
const MAX_HOSTS_PER_ACCOUNT = 20;
const MAX_CHANNELS_PER_HOST = 16;
/** Codes asked for and not yet used: a ceiling, so mail-rate-limited starts cannot grow it without end. */
const MAX_PENDING_CODES = 5_000;
const MAX_PENDING_INVITES = 1_000;
/** A sign-in nothing has touched for this long ends. */
const SESSION_IDLE_TTL_MS = Number(process.env.PIPI_CLOUD_SESSION_TTL_MS) || 90 * 86_400_000;
/** Sign-ins one account may hold; the least recently used ends first. */
const MAX_SESSIONS_PER_ACCOUNT = Number(process.env.PIPI_CLOUD_MAX_SESSIONS) || 32;
/** A peer that cannot keep up is cut off rather than buffered without end. */
const MAX_BUFFERED = 32 * 1024 * 1024;

const log = (...parts) => console.log(new Date().toISOString(), ...parts);

// ── What is kept ──────────────────────────────────────────────────────────────────

/**
 * One JSON file: accounts by id, account ids by email, sign-ins by the hash
 * of their token (a stolen file signs no one in), computers by id. Enough for
 * one node; a second node needs this behind a database.
 */
function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    const loaded = { accounts: {}, emails: {}, tokens: {}, hosts: {}, push: {}, ...parsed };
    for (const [hash, entry] of Object.entries(loaded.tokens)) {
      if (Date.now() - (entry.lastUsedAt ?? entry.createdAt ?? 0) > SESSION_IDLE_TTL_MS) delete loaded.tokens[hash];
    }
    return loaded;
  } catch {
    return { accounts: {}, emails: {}, tokens: {}, hosts: {}, push: {} };
  }
}

const db = load();
let saveTimer;

function writeDbAtomic() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(temp, DATA_FILE);
}

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    try {
      writeDbAtomic();
    } catch (error) {
      log("could not save", error);
    }
  }, 200);
}

const id = (prefix, bytes = 12) => `${prefix}_${randomBytes(bytes).toString("base64url")}`;
const hashToken = (token) => createHash("sha256").update(String(token)).digest("base64url");
const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);


// Delegated trust directory. These records are certificates only: public keys,
// signatures and metadata. The relay rejects anything shaped like private key
// material and never needs it to route or store the directory.
function containsPrivateMaterial(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return false;
  if (Array.isArray(value)) return value.some((entry) => containsPrivateMaterial(entry, depth + 1));
  return Object.entries(value).some(([key, entry]) => /private|secret|deviceKey/i.test(key) || containsPrivateMaterial(entry, depth + 1));
}
function cleanTrustCertificate(value, type) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "invalid_certificate", "That trust certificate is invalid");
  if (value.type !== type || value.version !== 1) throw new HttpError(400, "invalid_certificate", "That trust certificate type is invalid");
  if (typeof value.signature !== "string" || value.signature.length < 40 || value.signature.length > 180) throw new HttpError(400, "invalid_certificate", "That trust signature is invalid");
  if (typeof value.account !== "string" || !value.account || value.account.length > 160) throw new HttpError(400, "invalid_certificate", "That trust account is invalid");
  if (!Number.isFinite(value.issuedAt) || !Number.isFinite(value.expiresAt)) throw new HttpError(400, "invalid_certificate", "That trust certificate time is invalid");
  if (containsPrivateMaterial(value)) throw new HttpError(400, "private_material", "Private key material is not accepted");
  return JSON.parse(JSON.stringify(value));
}
function trustDirectory(account) {
  if (!account.trust || typeof account.trust !== "object") account.trust = { hosts: {}, devices: {} };
  if (!account.trust.hosts || typeof account.trust.hosts !== "object") account.trust.hosts = {};
  if (!account.trust.devices || typeof account.trust.devices !== "object") account.trust.devices = {};
  return account.trust;
}
function publicTrustDirectory(account) {
  const trust = trustDirectory(account);
  return {
    anchor: trust.anchor,
    hosts: Object.values(trust.hosts).sort((a, b) => String(a.hostId).localeCompare(String(b.hostId))),
    devices: Object.values(trust.devices).sort((a, b) => String(a.deviceId).localeCompare(String(b.deviceId))),
  };
}
function trustHostKey(req, body) {
  const account = signedIn(req);
  const hostId = clip(body.hostId, 64);
  const publicKey = String(body.publicKey ?? "");
  if (!/^h_[A-Za-z0-9_-]{8,60}$/.test(hostId) || !/^[A-Za-z0-9_-]{80,180}$/.test(publicKey)) throw new HttpError(400, "invalid_host_key", "That host key is invalid");
  if (containsPrivateMaterial(body)) throw new HttpError(400, "private_material", "Private key material is not accepted");
  const registered = db.hosts[hostId];
  if (!registered || registered.accountId !== account.id || !registered.keyHash || !keyMatches(registered.keyHash, String(body.hostKey ?? ""))) {
    throw new HttpError(401, "unauthorized", "The host could not prove itself");
  }
  const trust = trustDirectory(account);
  const previousKey = typeof trust.hosts[hostId]?.publicKey === "string" ? trust.hosts[hostId].publicKey : undefined;
  if (previousKey && previousKey !== publicKey) throw new HttpError(409, "host_key_conflict", "That host public key is already pinned");
  trust.hosts[hostId] = {
    ...(trust.hosts[hostId] && typeof trust.hosts[hostId] === "object" ? trust.hosts[hostId] : {}),
    hostId,
    publicKey,
    name: clip(body.name || hostId, 60),
    platform: clip(body.platform || "unknown", 20),
    role: body.role === "headless" || body.role === "desktop" ? body.role : "desktop",
    updatedAt: Date.now(),
  };
  save();
  return { ok: true, host: trust.hosts[hostId] };
}
function trustAnchorPut(req, body) {
  const account = signedIn(req);
  const anchorCert = cleanTrustCertificate(body.anchor ?? body, "pipi-delegated-trust-anchor");
  if (anchorCert.account !== account.id) throw new HttpError(403, "wrong_account", "That trust anchor belongs to another account");
  const trust = trustDirectory(account);
  const created = !trust.anchor;
  // First writer wins: replacing a root needs explicit signed rotation (not v1),
  // so a relay/database write cannot silently swap the root under enrolled hosts.
  if (!trust.anchor) trust.anchor = anchorCert;
  else if (trust.anchor.publicKey !== anchorCert.publicKey || trust.anchor.anchorId !== anchorCert.anchorId) return { ok: true, created: false, conflict: true, anchor: trust.anchor };
  save();
  return { ok: true, created, anchor: trust.anchor };
}
function trustHostCertificatePut(req, body) {
  const account = signedIn(req);
  const cert = cleanTrustCertificate(body.certificate ?? body, "pipi-delegated-host");
  if (cert.account !== account.id) throw new HttpError(403, "wrong_account", "That host certificate belongs to another account");
  const trust = trustDirectory(account);
  const host = trust.hosts[cert.hostId] || { hostId: cert.hostId, updatedAt: Date.now() };
  trust.hosts[cert.hostId] = {
    ...host,
    hostId: cert.hostId,
    publicKey: host.publicKey || cert.hostPublicKey,
    name: clip(cert.hostName || host.name || cert.hostId, 60),
    platform: clip(cert.platform || host.platform || "unknown", 20),
    role: cert.role === "headless" || cert.role === "desktop" ? cert.role : host.role || "desktop",
    certificate: cert,
    updatedAt: Date.now(),
  };
  save();
  return { ok: true, host: trust.hosts[cert.hostId] };
}
function trustDeviceGrantPut(req, body) {
  const account = signedIn(req);
  const grant = cleanTrustCertificate(body.grant ?? body, "pipi-delegated-device");
  if (grant.account !== account.id) throw new HttpError(403, "wrong_account", "That device grant belongs to another account");
  const trust = trustDirectory(account);
  const previous = trust.devices[grant.deviceId];
  if (!previous || Number(previous.grant?.issuedAt || 0) <= grant.issuedAt) trust.devices[grant.deviceId] = { deviceId: grant.deviceId, grant, updatedAt: Date.now() };
  save();
  return { ok: true, device: trust.devices[grant.deviceId] };
}

/** tokenHash → the sockets it opened (host links, device channels). A sign-in that ends ends them. */
const live = new Map();

function track(hash, ws) {
  let set = live.get(hash);
  if (!set) live.set(hash, (set = new Set()));
  set.add(ws);
  ws.on("close", () => {
    set.delete(ws);
    if (!set.size && live.get(hash) === set) live.delete(hash);
  });
}

/** Ends a sign-in: the token is forgotten and every connection it opened is closed. */
function dropToken(hash, reason = "revoked") {
  if (!delete db.tokens[hash]) return false;
  save();
  for (const ws of live.get(hash) ?? []) ws.close(1008, reason);
  return true;
}

/** Once a day is enough to tell which sign-ins are still in use. */
function touch(entry) {
  if (Date.now() - (entry.lastUsedAt ?? 0) <= 86_400_000) return;
  entry.lastUsedAt = Date.now();
  save();
}

/** The sign-in `token` names: `{ account, entry, hash }`, or `undefined`. An idle one ends here. */
function sessionOf(token) {
  if (typeof token !== "string" || token.length < 20) return undefined;
  const hash = hashToken(token);
  const entry = db.tokens[hash];
  if (!entry) return undefined;
  const account = db.accounts[entry.accountId];
  if (!account) return undefined;
  if (Date.now() - (entry.lastUsedAt ?? entry.createdAt ?? 0) > SESSION_IDLE_TTL_MS) {
    dropToken(hash, "expired");
    return undefined;
  }
  touch(entry);
  return { account, entry, hash };
}

const accountOf = (token) => sessionOf(token)?.account;

// ── Limits ────────────────────────────────────────────────────────────────────────

const buckets = new Map();

/** Whether `key` may act once more: at most `max` times per `windowMs`. */
function allowed(key, max, windowMs) {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (bucket.count >= max) return false;
  bucket.count++;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(key);
  for (const [email, pending] of codes) if (pending.expiresAt <= now) codes.delete(email);
  for (const [hash, invite] of invites) if (invite.expiresAt <= now) invites.delete(hash);
  for (const [hash, entry] of Object.entries(db.tokens)) {
    if (now - (entry.lastUsedAt ?? entry.createdAt ?? 0) > SESSION_IDLE_TTL_MS) dropToken(hash, "expired");
  }
}, 60_000).unref();

function clientIp(req) {
  if (BEHIND_PROXY) {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress ?? "unknown";
}

// ── Sign-in by emailed code ───────────────────────────────────────────────────────

/** email → `{ hash, expiresAt, attempts }`: codes sent and not yet used. In memory: a restart asks for a new code. */
const codes = new Map();
/** inviteHash → `{ accountId, expiresAt }`: single-use QR relay invites minted by a signed-in device. */
const invites = new Map();

const normalizeEmail = (value) => String(value ?? "").trim().toLowerCase();
const isEmail = (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const mayJoin = (email) => !ALLOW.length || ALLOW.some((entry) => (entry.startsWith("@") ? email.endsWith(entry) : email === entry));

async function mail(email, code) {
  const subject = `${code} is your pipi sign-in code`;
  const text = `Your pipi sign-in code is ${code}.\n\nIt works once, for the next 10 minutes. If you did not ask for it, ignore this message.\n`;
  if (MAILER === "resend") {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: process.env.PIPI_MAIL_FROM || "pipi <onboarding@resend.dev>", to: [email], subject, text }),
    });
    if (!response.ok) throw new Error(`mail provider answered ${response.status}`);
  } else if (MAILER === "webhook") {
    const response = await fetch(process.env.PIPI_MAIL_WEBHOOK, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: email, subject, text, code }),
    });
    if (!response.ok) throw new Error(`mail webhook answered ${response.status}`);
  } else {
    log(`sign-in code for ${email}: ${code}`);
  }
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

async function startSignIn(req, body) {
  const email = normalizeEmail(body.email);
  if (!isEmail(email)) throw new HttpError(400, "bad_email", "That does not look like an email address");
  if (!mayJoin(email)) throw new HttpError(403, "not_allowed", "This server does not take sign-ins from that address");
  if (!allowed(`start:ip:${clientIp(req)}`, 20, 3_600_000) || !allowed(`start:email:${email}`, 5, 3_600_000) || codes.size >= MAX_PENDING_CODES) {
    throw new HttpError(429, "slow_down", "Too many codes asked for. Try again later");
  }
  // A fixed code is for tests, and only where no mail is sent.
  const code = MAILER === "log" && process.env.PIPI_CLOUD_TEST_CODE ? process.env.PIPI_CLOUD_TEST_CODE : String(randomInt(0, 1_000_000)).padStart(6, "0");
  codes.set(email, { hash: hashToken(code), expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 });
  try {
    await mail(email, code);
  } catch (error) {
    codes.delete(email);
    log("mail failed", error);
    throw new HttpError(502, "mail_failed", "The code could not be sent. Try again");
  }
  return { ok: true, expiresIn: CODE_TTL_MS / 1000 };
}

function findOrCreateAccount(email) {
  let account = db.accounts[db.emails[email]];
  if (!account) {
    account = { id: id("a"), email, createdAt: Date.now() };
    db.accounts[account.id] = account;
    db.emails[email] = account.id;
  }
  return account;
}

function issueSession(account, device) {
  const token = randomBytes(32).toString("base64url");
  const sessionId = hashToken(token);
  db.tokens[sessionId] = {
    accountId: account.id,
    label: clip(device?.name, 60),
    platform: clip(device?.platform, 20),
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  };
  // Sign-ins pile up as devices come and go: past the ceiling the least recently used ends.
  const mine = Object.entries(db.tokens).filter(([, entry]) => entry.accountId === account.id);
  if (mine.length > MAX_SESSIONS_PER_ACCOUNT) {
    const excess = mine.length - MAX_SESSIONS_PER_ACCOUNT;
    mine.sort((a, b) => (a[1].lastUsedAt ?? 0) - (b[1].lastUsedAt ?? 0));
    for (const [hash] of mine.slice(0, excess)) dropToken(hash);
  }
  save();
  return { token, sessionId, email: account.email, account: { id: account.id, email: account.email } };
}

function verifySignIn(req, body) {
  const email = normalizeEmail(body.email);
  const code = String(body.code ?? "").replace(/\D/g, "");
  if (!allowed(`verify:ip:${clientIp(req)}`, 60, 3_600_000)) throw new HttpError(429, "slow_down", "Too many tries. Try again later");
  const pending = codes.get(email);
  if (!pending || pending.expiresAt <= Date.now()) throw new HttpError(400, "expired", "That code has expired. Ask for a new one");
  const given = Buffer.from(hashToken(code));
  const wanted = Buffer.from(pending.hash);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    if (++pending.attempts >= CODE_ATTEMPTS) codes.delete(email);
    throw new HttpError(400, "wrong_code", "That code is not right");
  }
  codes.delete(email);
  return issueSession(findOrCreateAccount(email), body.device);
}

/** Single-user self-hosted sign-in using the server's `PIPI_CLOUD_SECRET` passphrase. */
function secretSignIn(req, body) {
  if (!SECRET_HASH) throw new HttpError(404, "not_enabled", "Secret sign-in is not enabled on this server");
  if (!allowed(`secret:ip:${clientIp(req)}`, 20, 3_600_000)) throw new HttpError(429, "slow_down", "Too many tries. Try again later");
  const given = typeof body.secret === "string" ? body.secret : "";
  if (!given || !keyMatches(SECRET_HASH, given)) throw new HttpError(401, "wrong_secret", "That access secret is not right");
  return issueSession(findOrCreateAccount(SECRET_ACCOUNT), body.device);
}

/** Mints a single-use, 10-minute invite code so another device can join this account in one QR scan. */
function createInvite(req) {
  const account = signedIn(req);
  if (!allowed(`invite:acc:${account.id}`, 30, 3_600_000) || invites.size >= MAX_PENDING_INVITES) {
    throw new HttpError(429, "slow_down", "Too many invites created. Try again later");
  }
  const invite = randomBytes(24).toString("base64url");
  const expiresAt = Date.now() + INVITE_TTL_MS;
  invites.set(hashToken(invite), { accountId: account.id, expiresAt });
  return { invite, expiresAt };
}

/** Trades a single-use invite code for a regular per-device session token. */
function redeemInvite(req, body) {
  if (!allowed(`redeem:ip:${clientIp(req)}`, 30, 3_600_000)) throw new HttpError(429, "slow_down", "Too many tries. Try again later");
  const raw = typeof body.invite === "string" ? body.invite.trim() : "";
  const hash = raw ? hashToken(raw) : "";
  const entry = hash ? invites.get(hash) : undefined;
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) invites.delete(hash);
    throw new HttpError(400, "invalid_invite", "That invite is invalid or has expired");
  }
  invites.delete(hash);
  const account = db.accounts[entry.accountId];
  if (!account) throw new HttpError(400, "invalid_invite", "That invite is invalid or has expired");
  return issueSession(account, body.device);
}

// ── Computers ─────────────────────────────────────────────────────────────────────

/** hostId → `{ ws, accountId, addresses, channels: Map<ch, clientWs>, nextChannel }`: the computers connected now. */
const online = new Map();
const HOST_ROLES = new Set(["desktop", "headless", "mobile"]);

function cleanRole(value, fallback = "desktop") {
  const role = clip(value, 20);
  return HOST_ROLES.has(role) ? role : fallback;
}

function cleanCapabilities(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((entry) => clip(entry, 40)).filter(Boolean))].slice(0, 16);
}

function hostsOf(account) {
  return Object.values(db.hosts)
    .filter((host) => host.accountId === account.id)
    .map((host) => {
      const connected = online.get(host.id);
      return {
        id: host.id,
        name: host.name,
        platform: host.platform,
        role: cleanRole(host.role),
        capabilities: cleanCapabilities(host.capabilities),
        online: Boolean(connected),
        addresses: connected?.addresses ?? [],
        lastSeenAt: host.lastSeenAt,
      };
    })
    .sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeenAt - a.lastSeenAt);
}

/** The sign-ins of one account, this device's first: a session's `id` is its token's hash — a secret no one but the account ever sees. */
function sessionsOf(account, token) {
  const self = typeof token === "string" ? hashToken(token) : "";
  return Object.entries(db.tokens)
    .filter(([, entry]) => entry.accountId === account.id)
    .map(([hash, entry]) => ({
      id: hash,
      label: entry.label || "Device",
      platform: entry.platform || "",
      createdAt: entry.createdAt ?? 0,
      lastUsedAt: entry.lastUsedAt ?? 0,
      current: hash === self,
    }))
    .sort((a, b) => Number(b.current) - Number(a.current) || b.lastUsedAt - a.lastUsedAt);
}

function describeHost(raw) {
  const hostId = clip(raw?.id, 64);
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(hostId)) return undefined;
  const addresses = Array.isArray(raw.addresses) ? raw.addresses.filter((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 256).slice(0, 16) : [];
  const key = clip(raw?.key, 128);
  return {
    id: hostId,
    name: clip(raw.name, 60) || "Computer",
    platform: clip(raw.platform, 20),
    role: cleanRole(raw.role),
    capabilities: cleanCapabilities(raw.capabilities),
    addresses,
    key: /^[A-Za-z0-9_-]{32,128}$/.test(key) ? key : undefined,
  };
}

/** Whether `key` is the one `keyHash` remembers: compared in constant time. */
function keyMatches(keyHash, key) {
  const claimed = hashToken(key);
  return claimed.length === keyHash.length && timingSafeEqual(Buffer.from(claimed), Buffer.from(keyHash));
}

function sendJson(ws, record) {
  ws.send(JSON.stringify(record));
}

/** The first message of every socket says who it is; nothing else is read before it. */
function firstMessage(ws) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => done(undefined), 10_000);
    const done = (value) => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("close", onClose);
      resolve(value);
    };
    const onMessage = (data, isBinary) => {
      if (isBinary) return done(undefined);
      try {
        done(JSON.parse(data));
      } catch {
        done(undefined);
      }
    };
    const onClose = () => done(undefined);
    ws.on("message", onMessage);
    ws.on("close", onClose);
  });
}

function refuse(ws, code, message) {
  sendJson(ws, { t: "error", code, message });
  ws.close(1008, code);
}

async function serveHost(ws) {
  const hello = await firstMessage(ws);
  const session = hello?.t === "auth" ? sessionOf(hello.token) : undefined;
  if (!session) return refuse(ws, "unauthorized", "Sign in again");
  const { account, entry } = session;
  track(session.hash, ws);
  const described = describeHost(hello.host);
  if (!described) return refuse(ws, "bad_host", "Unreadable computer");
  const known = db.hosts[described.id];
  if (known && known.accountId !== account.id) return refuse(ws, "host_taken", "This computer is linked to another account");
  // A computer keeps a secret beside its hostId and shows it here; only its hash is kept.
  // The first link that shows a key binds it — after that, the same key must come back:
  // a stolen sign-in can open a socket, but it cannot take a computer's name or push
  // the real one aside to answer for it. A link showing no key is a host from before
  // keys: it is let on until its computer shows one, and refused after.
  if (known?.keyHash && !keyMatches(known.keyHash, described.key ?? "")) return refuse(ws, "host_taken", "Another computer holds this identity");
  if (!known && Object.values(db.hosts).filter((host) => host.accountId === account.id).length >= MAX_HOSTS_PER_ACCOUNT) {
    return refuse(ws, "too_many", "This account has too many computers. Remove one first");
  }
  db.hosts[described.id] = {
    id: described.id,
    accountId: account.id,
    name: described.name,
    platform: described.platform,
    role: described.role,
    capabilities: described.capabilities,
    keyHash: known?.keyHash ?? (described.key ? hashToken(described.key) : undefined),
    lastSeenAt: Date.now(),
  };
  save();
  // The same computer connecting again (it restarted, its network changed) replaces its older connection — the key proved it is the same one when there is a key to prove.
  online.get(described.id)?.ws.close(1000, "replaced");
  const host = { ws, accountId: account.id, addresses: described.addresses, role: described.role, capabilities: described.capabilities, channels: new Map(), nextChannel: 1 };
  online.set(described.id, host);
  sendJson(ws, { t: "ready" });
  log(`host online ${described.id}`);

  ws.on("message", (data, isBinary) => {
    touch(entry);
    if (isBinary) {
      if (data.length < 4) return;
      const client = host.channels.get(data.readUInt32BE(0));
      if (!client) return;
      if (client.bufferedAmount > MAX_BUFFERED) return closeChannel(host, data.readUInt32BE(0), "slow");
      client.send(data.subarray(4));
      return;
    }
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message.t === "ping") sendJson(ws, { t: "pong" });
    else if (message.t === "close" && typeof message.ch === "number") closeChannel(host, message.ch, "closed", false);
    else if (message.t === "update") {
      const next = describeHost(message.host);
      const record = db.hosts[described.id];
      if (!next || next.id !== described.id || !record) return;
      host.addresses = next.addresses;
      Object.assign(record, { name: next.name, platform: next.platform, role: next.role, capabilities: next.capabilities });
      save();
    }
  });
  ws.on("close", () => {
    if (online.get(described.id) === host) online.delete(described.id);
    for (const client of host.channels.values()) client.close(1001, "host_offline");
    host.channels.clear();
    const record = db.hosts[described.id];
    if (record) {
      record.lastSeenAt = Date.now();
      save();
    }
    log(`host offline ${described.id}`);
  });
}

function closeChannel(host, channel, reason, tellHost = true) {
  const client = host.channels.get(channel);
  if (!client) return;
  host.channels.delete(channel);
  client.close(1000, reason);
  if (tellHost && !host.ws.closed) sendJson(host.ws, { t: "close", ch: channel });
}

async function serveClient(ws) {
  const hello = await firstMessage(ws);
  const session = hello?.t === "auth" ? sessionOf(hello.token) : undefined;
  if (!session) return refuse(ws, "unauthorized", "Sign in again");
  const { account, entry } = session;
  track(session.hash, ws);
  const record = db.hosts[clip(hello.host, 64)];
  if (!record || record.accountId !== account.id) return refuse(ws, "not_found", "That computer is not on this account");
  const host = online.get(record.id);
  if (!host) return refuse(ws, "offline", "That computer is not connected");
  if (host.channels.size >= MAX_CHANNELS_PER_HOST) return refuse(ws, "busy", "Too many devices are connected to that computer");
  const channel = host.nextChannel++;
  host.channels.set(channel, ws);
  // The computer is told who the relay let through; it decides for itself whether to trust the device.
  // A peer may be a phone, but may just as well be another computer's daemon — the role and
  // stable device id are metadata for the host's pairing/authorization decision, never proof.
  const peerRole = cleanRole(hello.peerRole ?? hello.device?.role, "mobile");
  const peerDeviceId = clip(hello.peerDeviceId ?? hello.device?.deviceId ?? hello.device?.id, 96);
  const device = { name: clip(hello.device?.name, 60), platform: clip(hello.device?.platform, 20), role: peerRole, ...(peerDeviceId ? { deviceId: peerDeviceId } : {}) };
  sendJson(host.ws, { t: "open", ch: channel, account: account.email, device, ...(peerDeviceId ? { peerDeviceId } : {}), peerRole });
  sendJson(ws, { t: "ready" });
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(channel, 0);
  ws.on("message", (data, isBinary) => {
    if (!isBinary || host.channels.get(channel) !== ws) return;
    touch(entry);
    if (host.ws.bufferedAmount > MAX_BUFFERED) return closeChannel(host, channel, "slow");
    host.ws.send(Buffer.concat([prefix, data]));
  });
  ws.on("close", () => {
    if (host.channels.get(channel) !== ws) return;
    host.channels.delete(channel);
    if (!host.ws.closed) sendJson(host.ws, { t: "close", ch: channel });
  });
}

// ── End-to-end encrypted offline push ─────────────────────────────────────────────
//
// A registration names an APNs token; a send names only ciphertext. The relay can
// see that a device was told to wake, never which session or what happened there.

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{3,96}$/;
const PUSH_TOKEN_RE = /^[A-Fa-f0-9]{64,256}$/;
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{2,159}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const pushKey = (accountId, deviceId) => `${accountId}:${deviceId}`;

function publicPushRegistration(record) {
  return {
    deviceId: record.deviceId,
    platform: record.platform,
    bundleId: record.bundleId,
    sandbox: Boolean(record.sandbox),
    hostIds: Array.isArray(record.hostIds) ? record.hostIds : [],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function registerPush(req, body) {
  const account = signedIn(req);
  const deviceId = clip(body.deviceId, 96);
  const platform = clip(body.platform, 20);
  const pushToken = String(body.pushToken ?? "").trim().toLowerCase();
  const bundleId = clip(body.bundleId, 160);
  if (!DEVICE_ID_RE.test(deviceId)) throw new HttpError(400, "bad_device", "That device id is invalid");
  if (platform !== "ios") throw new HttpError(400, "bad_platform", "Only iOS APNs registrations are supported");
  if (!PUSH_TOKEN_RE.test(pushToken)) throw new HttpError(400, "bad_push_token", "That APNs token is invalid");
  if (!BUNDLE_ID_RE.test(bundleId)) throw new HttpError(400, "bad_bundle", "That bundle id is invalid");
  const hostIds = Array.isArray(body.hostIds)
    ? [...new Set(body.hostIds.map((entry) => clip(entry, 64)).filter((entry) => db.hosts[entry]?.accountId === account.id))].slice(0, 20)
    : undefined;
  const key = pushKey(account.id, deviceId);
  const previous = db.push[key];
  const now = Date.now();
  db.push[key] = {
    deviceId,
    accountId: account.id,
    platform,
    pushToken,
    bundleId,
    sandbox: Boolean(body.sandbox),
    hostIds: hostIds ?? previous?.hostIds ?? [],
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  };
  save();
  return { ok: true, registration: publicPushRegistration(db.push[key]) };
}

function unregisterPush(req, deviceId) {
  const account = signedIn(req);
  const cleanId = clip(deviceId, 96);
  const key = pushKey(account.id, cleanId);
  if (db.push[key]) {
    delete db.push[key];
    save();
  }
  return { ok: true };
}

/** Who may ask for a push: an account sign-in, or the host itself proving its host key. */
function pushSender(req, body) {
  const token = bearer(req);
  const hostId = clip(body.hostId, 64);
  const record = db.hosts[hostId];
  if (token) {
    const session = sessionOf(token);
    if (!session) throw new HttpError(401, "unauthorized", "Sign in again");
    if (!record || record.accountId !== session.account.id) throw new HttpError(404, "not_found", "That computer is not on this account");
    return { account: session.account, host: record, via: "account" };
  }
  if (!record?.keyHash || !keyMatches(record.keyHash, String(body.hostKey ?? ""))) throw new HttpError(401, "unauthorized", "The host could not prove itself");
  const account = db.accounts[record.accountId];
  if (!account) throw new HttpError(404, "not_found", "That computer is not on this account");
  return { account, host: record, via: "host" };
}

function pushNotificationPayload({ targetDeviceId, hostId, threadId, badge, encryptedPayload, mutableContent }) {
  const aps = {
    alert: { title: "pipi" },
    "mutable-content": mutableContent === false ? 0 : 1,
    sound: "default",
  };
  const cleanThread = clip(threadId, 80);
  if (cleanThread) aps["thread-id"] = cleanThread;
  if (Number.isInteger(badge) && badge >= 0 && badge <= 9999) aps.badge = badge;
  return {
    aps,
    pipi: { v: 1, hostId, deviceId: targetDeviceId, ciphertext: encryptedPayload },
  };
}

async function sendEncryptedPush(req, body) {
  const { account, host } = pushSender(req, body);
  if (!allowed(`push:${account.id}`, 240, 3_600_000)) throw new HttpError(429, "slow_down", "Too many pushes. Try again later");
  const targetDeviceId = clip(body.targetDeviceId, 96);
  if (!DEVICE_ID_RE.test(targetDeviceId)) throw new HttpError(400, "bad_device", "That device id is invalid");
  const key = pushKey(account.id, targetDeviceId);
  const registration = db.push[key];
  if (!registration) throw new HttpError(404, "not_found", "That device has no push registration");
  if (Array.isArray(registration.hostIds) && registration.hostIds.length && !registration.hostIds.includes(host.id)) {
    throw new HttpError(403, "not_allowed", "That device does not take pushes from this computer");
  }
  const encryptedPayload = String(body.encryptedPayload ?? "");
  if (!BASE64URL_RE.test(encryptedPayload) || encryptedPayload.length > PUSH_MAX_ENVELOPE_CHARS) {
    throw new HttpError(400, "bad_encrypted_payload", "The encrypted push payload is invalid or too large");
  }
  const collapseId = clip(body.collapseId, 64);
  const threadId = clip(body.threadId, 80) || host.id;
  const priority = Number(body.priority ?? 10) === 5 ? 5 : 10;
  const payload = pushNotificationPayload({ targetDeviceId, hostId: host.id, threadId, badge: body.badge, encryptedPayload, mutableContent: body.mutableContent !== false });
  const payloadText = JSON.stringify(payload);
  if (Buffer.byteLength(payloadText, "utf8") > PUSH_APNS_PAYLOAD_BYTES) throw new HttpError(413, "too_large", "The push is larger than APNs' 4 KB budget");

  let result;
  try {
    result = await APNS.send({
      token: registration.pushToken,
      bundleId: registration.bundleId,
      sandbox: registration.sandbox,
      collapseId,
      priority,
      payload: payloadText,
    });
  } catch (error) {
    log("apns send failed", error);
    throw new HttpError(502, "push_failed", "APNs could not be reached");
  }
  const reason = apnsReason(result);
  if (result.status === 410 || reason === "Unregistered") {
    delete db.push[key];
    save();
    throw new HttpError(410, "push_unregistered", "That device's push token is no longer valid");
  }
  if (result.status !== 200) {
    if (result.status === 503 || result.error === "not_configured") throw new HttpError(503, "push_not_configured", "APNs is not configured on this relay");
    throw new HttpError(502, "push_failed", `APNs answered ${result.status || "an error"}${reason ? ` (${reason})` : ""}`);
  }
  return { ok: true, apnsStatus: 200, dryRun: Boolean(result.dryRun), mutableContent: body.mutableContent !== false };
}

// ── HTTP ──────────────────────────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let failed = false;
    const chunks = [];
    const fail = (error) => {
      if (failed) return;
      failed = true;
      reject(error);
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024) {
        fail(new HttpError(413, "too_large", "Request too large"));
        return;
      }
      if (!failed) chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new HttpError(400, "bad_json", "Unreadable request"));
      }
    });
    req.on("error", fail);
  });
}

const bearer = (req) => /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];

function signedIn(req) {
  const account = accountOf(bearer(req));
  if (!account) throw new HttpError(401, "unauthorized", "Sign in again");
  return account;
}

/** A non-JSON answer (`/pair`'s small landing page); JSON remains the default. */
class RawResponse {
  constructor(status, body, headers = {}) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

function nodeInfo() {
  return endpointDocument({ region: REGION, version: VERSION, authModes: AUTH_MODES, peers: RELAY_PEERS, selfUrl: PUBLIC_URL });
}

async function route(req) {
  const url = new URL(req.url, "http://localhost");
  const { pathname } = url;
  const key = `${req.method} ${pathname}`;
  if (key === "GET /healthz" || key === "GET /") return { ...nodeInfo(), push: { configured: APNS.configured, dryRun: APNS.dryRun } };
  if (key === "GET /v1/endpoints") return nodeInfo();
  if (key === "GET /.well-known/apple-app-site-association" || key === "GET /apple-app-site-association") {
    return new RawResponse(200, JSON.stringify(appleAppSiteAssociation(process.env.PIPI_APPLE_APP_IDS)), {
      "content-type": "application/json",
      "x-pipi-aasa-configured": APPLE_APP_IDS.configured ? "true" : "false",
    });
  }
  if (req.method === "GET" && (pathname === "/pair" || pathname === "/pair/" || pathname.startsWith("/pair/"))) {
    return new RawResponse(200, pairLandingHtml(url.search.replace(/^\?/, "")), { "content-type": "text/html; charset=utf-8" });
  }
  if (key === "POST /v1/auth/start") return startSignIn(req, await readBody(req));
  if (key === "POST /v1/auth/verify") return verifySignIn(req, await readBody(req));
  if (key === "POST /v1/auth/secret") return secretSignIn(req, await readBody(req));
  if (key === "POST /v1/auth/invite") return createInvite(req);
  if (key === "POST /v1/auth/redeem") return redeemInvite(req, await readBody(req));
  if (key === "POST /v1/auth/signout") {
    const token = bearer(req);
    if (token) dropToken(hashToken(token));
    return { ok: true };
  }
  if (key === "GET /v1/me") {
    const account = signedIn(req);
    return { account: { id: account.id, email: account.email }, hosts: hostsOf(account) };
  }
  if (key === "GET /v1/hosts") return { hosts: hostsOf(signedIn(req)) };
  if (key === "GET /v1/sessions") return { sessions: sessionsOf(signedIn(req), bearer(req)) };
  if (key === "GET /v1/trust/directory") return publicTrustDirectory(signedIn(req));
  if (key === "PUT /v1/trust/host-key") return trustHostKey(req, await readBody(req));
  if (key === "PUT /v1/trust/anchor") return trustAnchorPut(req, await readBody(req));
  if (key === "PUT /v1/trust/host-cert") return trustHostCertificatePut(req, await readBody(req));
  if (key === "PUT /v1/trust/device") return trustDeviceGrantPut(req, await readBody(req));
  if (key === "POST /v1/push/register") return registerPush(req, await readBody(req));
  if (key === "POST /v1/push/unregister") {
    const body = await readBody(req);
    return unregisterPush(req, body.deviceId);
  }
  if (key === "POST /v1/push/send") return sendEncryptedPush(req, await readBody(req));
  const pushMatch = /^\/v1\/push\/register\/([A-Za-z0-9_-]{3,96})$/.exec(pathname);
  if (pushMatch && req.method === "DELETE") return unregisterPush(req, pushMatch[1]);
  const hostMatch = /^\/v1\/hosts\/([A-Za-z0-9_-]{6,64})$/.exec(pathname);
  if (hostMatch && req.method === "DELETE") {
    const account = signedIn(req);
    const record = db.hosts[hostMatch[1]];
    if (record && record.accountId === account.id) {
      delete db.hosts[record.id];
      save();
      online.get(record.id)?.ws.close(1000, "removed");
    }
    return { ok: true };
  }
  const sessionMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]{20,64})$/.exec(pathname);
  if (sessionMatch && req.method === "DELETE") {
    const account = signedIn(req);
    const entry = db.tokens[sessionMatch[1]];
    if (!entry || entry.accountId !== account.id) throw new HttpError(404, "not_found", "That sign-in is not on this account");
    dropToken(sessionMatch[1]);
    return { ok: true };
  }
  throw new HttpError(404, "not_found", "Not found");
}

const server = http.createServer((req, res) => {
  route(req).then(
    (data) => {
      if (data instanceof RawResponse) {
        res.writeHead(data.status, { "cache-control": "no-store", ...data.headers });
        res.end(data.body);
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(data));
    },
    (error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) log("request failed", error);
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: error instanceof HttpError ? error.code : "internal", message: error instanceof HttpError ? error.message : "Something went wrong" }));
    },
  );
});

server.on("clientError", (error, socket) => {
  log("bad client connection", error?.code || error?.message || error);
  try {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  } catch {}
});

server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url, "http://localhost");
  const hostSocket = pathname === "/v1/host" || pathname === "/v1/relay/host";
  const clientSocket = pathname === "/v1/connect" || pathname === "/v1/relay/connect";
  if (!hostSocket && !clientSocket) return refuseUpgrade(socket, 404, "Not Found");
  if (!allowed(`ws:ip:${clientIp(req)}`, 600, 3_600_000)) return refuseUpgrade(socket, 429, "Too Many Requests");
  const ws = acceptWebSocket(req, socket, head);
  if (!ws) return;
  void (hostSocket ? serveHost(ws) : serveClient(ws));
});

server.listen(PORT, HOST, () => {
  log(`pipi cloud listening on ${HOST}:${server.address().port} (auth: ${AUTH_MODES.join(",")}, mail: ${MAILER}${ALLOW.length ? `, allow: ${ALLOW.join(" ")}` : ""})`);
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      try {
        writeDbAtomic();
      } catch {}
    }
    APNS.close();
    for (const set of live.values()) {
      for (const ws of set) ws.close(1001, "shutdown");
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 250).unref();
  });
}
