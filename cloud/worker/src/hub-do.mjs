// Durable Objects behind the edge deployment. `AccountHub` owns durable account
// state; `RelayCell` owns live WebSocket cells and uses hibernation-safe
// attachments so a sleeping object can rebuild who each socket is.
import { apnsReason, createWorkerApnsPusher } from "./apns.mjs";
import { HttpError, base64url, bearer, bytesOf, clip, errorResponse, isEmail, json, normalizeEmail, randomBytes, randomId, readJson, sameText, sha256Text } from "./util.mjs";

const CODE_TTL_MS = 10 * 60_000;
const INVITE_TTL_MS = 10 * 60_000;
const SESSION_IDLE_TTL_MS = 90 * 86_400_000;
const MAX_SESSIONS_PER_ACCOUNT = 32;
const MAX_HOSTS_PER_ACCOUNT = 20;
const MAX_CHANNELS_PER_HOST = 16;
const PUSH_MAX_ENVELOPE_CHARS = 2200;
const PUSH_APNS_PAYLOAD_BYTES = 4096;
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const HOST_ROLES = new Set(["desktop", "headless", "mobile"]);

const cleanRole = (value, fallback = "desktop") => (HOST_ROLES.has(clip(value, 20)) ? clip(value, 20) : fallback);
const cleanCapabilities = (value) => (Array.isArray(value) ? [...new Set(value.map((entry) => clip(entry, 40)).filter(Boolean))].slice(0, 16) : []);
const hashToken = sha256Text;

async function listMap(storage, prefix) {
  const listed = await storage.list({ prefix });
  return listed instanceof Map ? [...listed.values()] : Object.values(listed ?? {});
}

/** One AccountHub instance is enough for pipi's personal-cloud scale; its keys are namespaced by account. */
export class AccountHub {
  constructor(state, env) {
    this.state = state;
    this.env = env ?? {};
    this.storage = state.storage;
    this.buckets = new Map();
    this.hostUpserts = new Map();
    this.sessionDeletes = new Map();
    this.apns = undefined;
  }

  apnsPusher() {
    if (!this.apns) this.apns = createWorkerApnsPusher({ env: this.env });
    return this.apns;
  }

  allowed(key, max, windowMs) {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (bucket.count >= max) return false;
    bucket.count++;
    return true;
  }

  async mail(email, code) {
    const subject = `${code} is your pipi sign-in code`;
    const text = `Your pipi sign-in code is ${code}.\n\nIt works once, for the next 10 minutes. If you did not ask for it, ignore this message.\n`;
    if (this.env.RESEND_API_KEY) {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${this.env.RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ from: this.env.PIPI_MAIL_FROM || "pipi <onboarding@resend.dev>", to: [email], subject, text }),
      });
      if (!response.ok) throw new Error(`mail provider answered ${response.status}`);
    } else if (this.env.PIPI_MAIL_WEBHOOK) {
      const response = await fetch(this.env.PIPI_MAIL_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: email, subject, text, code }) });
      if (!response.ok) throw new Error(`mail webhook answered ${response.status}`);
    } else {
      console.log(`sign-in code for ${email}: ${code}`);
    }
  }

  async accountOf(token) {
    if (typeof token !== "string" || token.length < 20) return undefined;
    const hash = await hashToken(token);
    const entry = await this.storage.get(`token:${hash}`);
    if (!entry) return undefined;
    if (Date.now() - (entry.lastUsedAt ?? entry.createdAt ?? 0) > SESSION_IDLE_TTL_MS) {
      await this.storage.delete(`token:${hash}`);
      return undefined;
    }
    const account = await this.storage.get(`account:${entry.accountId}`);
    if (!account) return undefined;
    if (Date.now() - (entry.lastUsedAt ?? 0) > 86_400_000) await this.storage.put(`token:${hash}`, { ...entry, lastUsedAt: Date.now() });
    return { account, entry, hash };
  }

  async signedIn(request) {
    const session = await this.accountOf(bearer(request));
    if (!session) throw new HttpError(401, "unauthorized", "Sign in again");
    return session;
  }

  async revokeLive(tokenHash) {
    try {
      const binding = this.env.RELAY_CELL;
      if (!binding) return;
      await binding.get(binding.idFromName("relay")).fetch(new Request("https://pipi.internal/internal/session/revoked", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tokenHash }),
      }));
    } catch {}
  }

  async removeLiveHost(hostId) {
    try {
      const binding = this.env.RELAY_CELL;
      if (!binding) return;
      await binding.get(binding.idFromName("relay")).fetch(new Request("https://pipi.internal/internal/host/removed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hostId }),
      }));
    } catch {}
  }

  async issueSession(account, device) {
    const token = base64url(randomBytes(32));
    const sessionId = await hashToken(token);
    const now = Date.now();
    await this.storage.put(`token:${sessionId}`, { hash: sessionId, accountId: account.id, label: clip(device?.name, 60), platform: clip(device?.platform, 20), createdAt: now, lastUsedAt: now });
    const mine = (await listMap(this.storage, "token:")).filter((entry) => entry.accountId === account.id).sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
    for (const extra of mine.slice(0, Math.max(0, mine.length - MAX_SESSIONS_PER_ACCOUNT))) {
      if (extra.hash) await this.storage.delete(`token:${extra.hash}`);
    }
    return { token, sessionId, email: account.email, account: { id: account.id, email: account.email } };
  }

  async findOrCreateAccount(email) {
    const existing = await this.storage.get(`email:${email}`);
    if (existing) return this.storage.get(`account:${existing}`);
    const account = { id: randomId("a"), email, createdAt: Date.now() };
    await this.storage.put(`account:${account.id}`, account);
    await this.storage.put(`email:${email}`, account.id);
    return account;
  }

  async startSignIn(body) {
    const email = normalizeEmail(body.email);
    if (!isEmail(email)) throw new HttpError(400, "bad_email", "That does not look like an email address");
    const allow = String(this.env.PIPI_CLOUD_ALLOW ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    if (allow.length && !allow.some((entry) => (entry.startsWith("@") ? email.endsWith(entry) : email === entry))) throw new HttpError(403, "not_allowed", "This server does not take sign-ins from that address");
    if (!this.allowed(`start:${email}`, 5, 3_600_000)) throw new HttpError(429, "slow_down", "Too many codes asked for. Try again later");
    const code = !this.env.RESEND_API_KEY && !this.env.PIPI_MAIL_WEBHOOK && this.env.PIPI_CLOUD_TEST_CODE ? String(this.env.PIPI_CLOUD_TEST_CODE) : String(Math.floor(Math.random() * 1_000_000)).padStart(6, "0");
    await this.storage.put(`code:${email}`, { hash: await hashToken(code), expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 });
    try {
      await this.mail(email, code);
    } catch (error) {
      await this.storage.delete(`code:${email}`);
      throw error;
    }
    return json({ ok: true, expiresIn: CODE_TTL_MS / 1000 });
  }

  async verifySignIn(body) {
    const email = normalizeEmail(body.email);
    const pending = await this.storage.get(`code:${email}`);
    if (!pending || pending.expiresAt <= Date.now()) throw new HttpError(400, "expired", "That code has expired. Ask for a new one");
    const given = await hashToken(String(body.code ?? "").replace(/\D/g, ""));
    if (!sameText(given, pending.hash)) {
      const attempts = (pending.attempts ?? 0) + 1;
      if (attempts >= 5) await this.storage.delete(`code:${email}`);
      else await this.storage.put(`code:${email}`, { ...pending, attempts });
      throw new HttpError(400, "wrong_code", "That code is not right");
    }
    await this.storage.delete(`code:${email}`);
    return json(await this.issueSession(await this.findOrCreateAccount(email), body.device));
  }

  async secretSignIn(body) {
    const secret = String(this.env.PIPI_CLOUD_SECRET ?? "");
    if (!secret) throw new HttpError(404, "not_enabled", "Secret sign-in is not enabled on this server");
    if (!sameText(await hashToken(String(body.secret ?? "")), await hashToken(secret))) throw new HttpError(401, "wrong_secret", "That access secret is not right");
    const email = String(this.env.PIPI_CLOUD_SECRET_ACCOUNT ?? "owner@self-hosted").trim().toLowerCase() || "owner@self-hosted";
    return json(await this.issueSession(await this.findOrCreateAccount(email), body.device));
  }

  async createInvite(request) {
    const { account } = await this.signedIn(request);
    const invite = base64url(randomBytes(24));
    const expiresAt = Date.now() + (Number(this.env.PIPI_CLOUD_INVITE_TTL_MS) || INVITE_TTL_MS);
    await this.storage.put(`invite:${await hashToken(invite)}`, { accountId: account.id, expiresAt });
    return json({ invite, expiresAt });
  }

  async redeemInvite(body) {
    const hash = await hashToken(String(body.invite ?? "").trim());
    const entry = await this.storage.get(`invite:${hash}`);
    if (!entry || entry.expiresAt <= Date.now()) throw new HttpError(400, "invalid_invite", "That invite is invalid or has expired");
    await this.storage.delete(`invite:${hash}`);
    const account = await this.storage.get(`account:${entry.accountId}`);
    if (!account) throw new HttpError(400, "invalid_invite", "That invite is invalid or has expired");
    return json(await this.issueSession(account, body.device));
  }

  async sessions(request) {
    const { account, hash: self } = await this.signedIn(request);
    const sessions = (await listMap(this.storage, "token:"))
      .filter((entry) => entry.accountId === account.id)
      .map((entry) => ({ id: entry.hash, label: entry.label || "Device", platform: entry.platform || "", createdAt: entry.createdAt ?? 0, lastUsedAt: entry.lastUsedAt ?? 0, current: entry.hash === self }))
      .sort((a, b) => Number(b.current) - Number(a.current) || b.lastUsedAt - a.lastUsedAt);
    return json({ sessions });
  }

  async deleteSession(request, id) {
    const previous = this.sessionDeletes.get(id) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.deleteSessionSerial(request, id));
    this.sessionDeletes.set(id, run);
    try {
      return await run;
    } finally {
      if (this.sessionDeletes.get(id) === run) this.sessionDeletes.delete(id);
    }
  }

  async deleteSessionSerial(request, id) {
    const { account } = await this.signedIn(request);
    const entry = await this.storage.get(`token:${id}`);
    if (!entry || entry.accountId !== account.id) throw new HttpError(404, "not_found", "That sign-in is not on this account");
    await this.storage.delete(`token:${id}`);
    await this.revokeLive(id);
    return json({ ok: true });
  }

  async upsertHost(input) {
    const hostId = clip(input?.host?.id, 64) || "invalid";
    const previous = this.hostUpserts.get(hostId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.upsertHostSerial(input));
    this.hostUpserts.set(hostId, run);
    try {
      return await run;
    } finally {
      if (this.hostUpserts.get(hostId) === run) this.hostUpserts.delete(hostId);
    }
  }

  async upsertHostSerial({ token, host }) {
    const session = await this.accountOf(token);
    if (!session) throw new HttpError(401, "unauthorized", "Sign in again");
    const described = describeHost(host);
    if (!described) throw new HttpError(400, "bad_host", "Unreadable computer");
    const key = `host:${described.id}`;
    const known = await this.storage.get(key);
    if (known && known.accountId !== session.account.id) throw new HttpError(403, "host_taken", "This computer is linked to another account");
    if (known?.keyHash && !sameText(await hashToken(described.key ?? ""), known.keyHash)) throw new HttpError(403, "host_taken", "Another computer holds this identity");
    if (!known) {
      const count = (await listMap(this.storage, "host:")).filter((entry) => entry.accountId === session.account.id).length;
      if (count >= MAX_HOSTS_PER_ACCOUNT) throw new HttpError(429, "too_many", "This account has too many computers. Remove one first");
    }
    const record = {
      id: described.id,
      accountId: session.account.id,
      name: described.name,
      platform: described.platform,
      role: described.role,
      capabilities: described.capabilities,
      addresses: described.addresses,
      keyHash: known?.keyHash ?? (described.key ? await hashToken(described.key) : undefined),
      lastSeenAt: Date.now(),
      online: true,
    };
    await this.storage.put(key, record);
    return { account: session.account, host: record, tokenHash: session.hash };
  }

  async hosts(request) {
    const { account } = await this.signedIn(request);
    const hosts = (await listMap(this.storage, "host:"))
      .filter((host) => host.accountId === account.id)
      .map((host) => ({ id: host.id, name: host.name, platform: host.platform, role: cleanRole(host.role), capabilities: cleanCapabilities(host.capabilities), online: Boolean(host.online), addresses: host.addresses ?? [], lastSeenAt: host.lastSeenAt ?? 0 }))
      .sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeenAt - a.lastSeenAt);
    return json({ hosts });
  }

  async deleteHost(request, id) {
    const { account } = await this.signedIn(request);
    const host = await this.storage.get(`host:${id}`);
    if (host && host.accountId === account.id) {
      await this.storage.delete(`host:${id}`);
      await this.removeLiveHost(id);
    }
    return json({ ok: true });
  }

  async registerPush(request, body) {
    const { account } = await this.signedIn(request);
    const deviceId = clip(body.deviceId, 96);
    const platform = clip(body.platform, 20);
    const pushToken = String(body.pushToken ?? "").trim().toLowerCase();
    const bundleId = clip(body.bundleId, 160);
    if (!/^[A-Za-z0-9_-]{3,96}$/.test(deviceId)) throw new HttpError(400, "bad_device", "That device id is invalid");
    if (platform !== "ios") throw new HttpError(400, "bad_platform", "Only iOS APNs registrations are supported");
    if (!/^[A-Fa-f0-9]{64,256}$/.test(pushToken)) throw new HttpError(400, "bad_push_token", "That APNs token is invalid");
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{2,159}$/.test(bundleId)) throw new HttpError(400, "bad_bundle", "That bundle id is invalid");
    const key = `push:${account.id}:${deviceId}`;
    const previous = await this.storage.get(key);
    let hostIds = previous?.hostIds ?? [];
    if (Array.isArray(body.hostIds)) {
      const owned = new Set((await listMap(this.storage, "host:")).filter((host) => host.accountId === account.id).map((host) => host.id));
      hostIds = [...new Set(body.hostIds.map((id) => clip(id, 64)).filter((id) => owned.has(id)))].slice(0, 20);
    }
    const now = Date.now();
    const record = { deviceId, accountId: account.id, platform, pushToken, bundleId, sandbox: Boolean(body.sandbox), hostIds, createdAt: previous?.createdAt ?? now, updatedAt: now };
    await this.storage.put(key, record);
    const { pushToken: _secret, ...publicRecord } = record;
    return json({ ok: true, registration: publicRecord });
  }

  async unregisterPush(request, deviceId) {
    const { account } = await this.signedIn(request);
    await this.storage.delete(`push:${account.id}:${clip(deviceId, 96)}`);
    return json({ ok: true });
  }

  async sendPush(request, body) {
    let account;
    const host = await this.storage.get(`host:${clip(body.hostId, 64)}`);
    const token = bearer(request);
    if (token) {
      account = (await this.signedIn(request)).account;
      if (!host || host.accountId !== account.id) throw new HttpError(404, "not_found", "That computer is not on this account");
    } else {
      if (!host?.keyHash || !sameText(await hashToken(String(body.hostKey ?? "")), host.keyHash)) throw new HttpError(401, "unauthorized", "The host could not prove itself");
      account = await this.storage.get(`account:${host.accountId}`);
    }
    const deviceId = clip(body.targetDeviceId, 96);
    const pushKey = `push:${account.id}:${deviceId}`;
    const registration = await this.storage.get(pushKey);
    if (!registration) throw new HttpError(404, "not_found", "That device has no push registration");
    if (registration.hostIds?.length && !registration.hostIds.includes(host.id)) throw new HttpError(403, "not_allowed", "That device does not take pushes from this computer");
    const encryptedPayload = String(body.encryptedPayload ?? "");
    if (!/^[A-Za-z0-9_-]+$/.test(encryptedPayload) || encryptedPayload.length > PUSH_MAX_ENVELOPE_CHARS) throw new HttpError(400, "bad_encrypted_payload", "The encrypted push payload is invalid or too large");
    const threadId = clip(body.threadId, 80) || host.id;
    const aps = { alert: { title: "pipi" }, "mutable-content": body.mutableContent === false ? 0 : 1, sound: "default", "thread-id": threadId };
    if (Number.isInteger(body.badge) && body.badge >= 0 && body.badge <= 9999) aps.badge = body.badge;
    const payload = JSON.stringify({ aps, pipi: { v: 1, hostId: host.id, deviceId, ciphertext: encryptedPayload } });
    if (new TextEncoder().encode(payload).length > PUSH_APNS_PAYLOAD_BYTES) throw new HttpError(413, "too_large", "The push is larger than APNs' 4 KB budget");
    const pusher = this.apnsPusher();
    let result;
    try {
      result = await pusher.send({ token: registration.pushToken, bundleId: registration.bundleId, sandbox: registration.sandbox, collapseId: clip(body.collapseId, 64), priority: Number(body.priority ?? 10) === 5 ? 5 : 10, payload });
    } catch {
      throw new HttpError(502, "push_failed", "APNs could not be reached");
    }
    const reason = apnsReason(result);
    if (result.status === 410 || reason === "Unregistered") {
      await this.storage.delete(pushKey);
      throw new HttpError(410, "push_unregistered", "That device's push token is no longer valid");
    }
    if (result.status !== 200) {
      if (result.status === 503 || result.error === "not_configured") throw new HttpError(503, "push_not_configured", "APNs is not configured on this relay");
      throw new HttpError(502, "push_failed", `APNs answered ${result.status || "an error"}${reason ? ` (${reason})` : ""}`);
    }
    return json({ ok: true, apnsStatus: 200, dryRun: Boolean(result.dryRun), mutableContent: body.mutableContent !== false });
  }

  containsPrivateMaterial(value, depth = 0) {
    if (!value || typeof value !== "object" || depth > 8) return false;
    if (Array.isArray(value)) return value.some((entry) => this.containsPrivateMaterial(entry, depth + 1));
    return Object.entries(value).some(([key, entry]) => /private|secret|deviceKey/i.test(key) || this.containsPrivateMaterial(entry, depth + 1));
  }

  cleanTrustCertificate(value, type) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "invalid_certificate", "That trust certificate is invalid");
    if (value.type !== type || value.version !== 1) throw new HttpError(400, "invalid_certificate", "That trust certificate type is invalid");
    if (typeof value.signature !== "string" || value.signature.length < 40 || value.signature.length > 180) throw new HttpError(400, "invalid_certificate", "That trust signature is invalid");
    if (typeof value.account !== "string" || !value.account || value.account.length > 160) throw new HttpError(400, "invalid_certificate", "That trust account is invalid");
    if (!Number.isFinite(value.issuedAt) || !Number.isFinite(value.expiresAt)) throw new HttpError(400, "invalid_certificate", "That trust certificate time is invalid");
    if (this.containsPrivateMaterial(value)) throw new HttpError(400, "private_material", "Private key material is not accepted");
    return JSON.parse(JSON.stringify(value));
  }

  async trustRecord(account) {
    const key = `trust:${account.id}`;
    const trust = (await this.storage.get(key)) || { hosts: {}, devices: {} };
    if (!trust.hosts || typeof trust.hosts !== "object") trust.hosts = {};
    if (!trust.devices || typeof trust.devices !== "object") trust.devices = {};
    return { key, trust };
  }

  async trustDirectory(request) {
    const { account } = await this.signedIn(request);
    const { trust } = await this.trustRecord(account);
    return json({
      anchor: trust.anchor,
      hosts: Object.values(trust.hosts).sort((a, b) => String(a.hostId).localeCompare(String(b.hostId))),
      devices: Object.values(trust.devices).sort((a, b) => String(a.deviceId).localeCompare(String(b.deviceId))),
    });
  }

  async trustPut(request, body, kind) {
    const { account } = await this.signedIn(request);
    const { key, trust } = await this.trustRecord(account);
    if (this.containsPrivateMaterial(body)) throw new HttpError(400, "private_material", "Private key material is not accepted");
    if (kind === "host-key") {
      const hostId = clip(body.hostId, 64);
      const publicKey = String(body.publicKey ?? "");
      if (!/^h_[A-Za-z0-9_-]{8,60}$/.test(hostId) || !/^[A-Za-z0-9_-]{80,180}$/.test(publicKey)) throw new HttpError(400, "invalid_host_key", "That host key is invalid");
      const registered = await this.storage.get(`host:${hostId}`);
      if (!registered || registered.accountId !== account.id || !registered.keyHash || !sameText(await hashToken(String(body.hostKey ?? "")), registered.keyHash)) {
        throw new HttpError(401, "unauthorized", "The host could not prove itself");
      }
      const previousKey = typeof trust.hosts[hostId]?.publicKey === "string" ? trust.hosts[hostId].publicKey : undefined;
      if (previousKey && previousKey !== publicKey) throw new HttpError(409, "host_key_conflict", "That host public key is already pinned");
      trust.hosts[hostId] = {
        ...(trust.hosts[hostId] && typeof trust.hosts[hostId] === "object" ? trust.hosts[hostId] : {}),
        hostId,
        publicKey,
        name: clip(body.name || hostId, 60),
        platform: clip(body.platform || "unknown", 20),
        role: cleanRole(body.role),
        updatedAt: Date.now(),
      };
      await this.storage.put(key, trust);
      return json({ ok: true, host: trust.hosts[hostId] });
    }
    if (kind === "anchor") {
      const cert = this.cleanTrustCertificate(body.anchor ?? body, "pipi-delegated-trust-anchor");
      if (cert.account !== account.id) throw new HttpError(403, "wrong_account", "That trust anchor belongs to another account");
      const created = !trust.anchor;
      if (!trust.anchor) trust.anchor = cert;
      else if (trust.anchor.publicKey !== cert.publicKey || trust.anchor.anchorId !== cert.anchorId) return json({ ok: true, created: false, conflict: true, anchor: trust.anchor });
      await this.storage.put(key, trust);
      return json({ ok: true, created, anchor: trust.anchor });
    }
    if (kind === "host-cert") {
      const cert = this.cleanTrustCertificate(body.certificate ?? body, "pipi-delegated-host");
      if (cert.account !== account.id) throw new HttpError(403, "wrong_account", "That host certificate belongs to another account");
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
      await this.storage.put(key, trust);
      return json({ ok: true, host: trust.hosts[cert.hostId] });
    }
    const grant = this.cleanTrustCertificate(body.grant ?? body, "pipi-delegated-device");
    if (grant.account !== account.id) throw new HttpError(403, "wrong_account", "That device grant belongs to another account");
    const previous = trust.devices[grant.deviceId];
    if (!previous || Number(previous.grant?.issuedAt || 0) <= grant.issuedAt) trust.devices[grant.deviceId] = { deviceId: grant.deviceId, grant, updatedAt: Date.now() };
    await this.storage.put(key, trust);
    return json({ ok: true, device: trust.devices[grant.deviceId] });
  }

  async route(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const body = method === "POST" || method === "PUT" ? await readJson(request) : {};
    if (method === "POST" && path === "/v1/auth/start") return this.startSignIn(body);
    if (method === "POST" && path === "/v1/auth/verify") return this.verifySignIn(body);
    if (method === "POST" && path === "/v1/auth/secret") return this.secretSignIn(body);
    if (method === "POST" && path === "/v1/auth/invite") return this.createInvite(request);
    if (method === "POST" && path === "/v1/auth/redeem") return this.redeemInvite(body);
    if (method === "POST" && path === "/v1/auth/signout") {
      const token = bearer(request);
      if (token) {
        const hash = await hashToken(token);
        await this.storage.delete(`token:${hash}`);
        await this.revokeLive(hash);
      }
      return json({ ok: true });
    }
    if (method === "GET" && path === "/v1/sessions") return this.sessions(request);
    const sessionMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]{20,64})$/.exec(path);
    if (sessionMatch && method === "DELETE") return this.deleteSession(request, sessionMatch[1]);
    if (method === "GET" && (path === "/v1/hosts" || path === "/v1/me")) {
      const response = await this.hosts(request);
      if (path === "/v1/hosts") return response;
      const { account } = await this.signedIn(request);
      const data = await response.json();
      return json({ account: { id: account.id, email: account.email }, hosts: data.hosts });
    }
    const hostMatch = /^\/v1\/hosts\/([A-Za-z0-9_-]{6,64})$/.exec(path);
    if (hostMatch && method === "DELETE") return this.deleteHost(request, hostMatch[1]);
    if (method === "GET" && path === "/v1/trust/directory") return this.trustDirectory(request);
    if (method === "PUT" && path === "/v1/trust/host-key") return this.trustPut(request, body, "host-key");
    if (method === "PUT" && path === "/v1/trust/anchor") return this.trustPut(request, body, "anchor");
    if (method === "PUT" && path === "/v1/trust/host-cert") return this.trustPut(request, body, "host-cert");
    if (method === "PUT" && path === "/v1/trust/device") return this.trustPut(request, body, "device");
    if (method === "POST" && path === "/v1/push/register") return this.registerPush(request, body);
    if (method === "POST" && path === "/v1/push/unregister") return this.unregisterPush(request, body.deviceId);
    const pushMatch = /^\/v1\/push\/register\/([A-Za-z0-9_-]{3,96})$/.exec(path);
    if (pushMatch && method === "DELETE") return this.unregisterPush(request, pushMatch[1]);
    if (method === "POST" && path === "/v1/push/send") return this.sendPush(request, body);

    // RelayCell's control plane.
    if (method === "POST" && path === "/internal/host/connect") {
      try {
        return json({ ok: true, ...(await this.upsertHost(body)) });
      } catch (error) {
        if (error instanceof HttpError) return json({ ok: false, code: error.code, message: error.message }, error.status);
        throw error;
      }
    }
    if (method === "POST" && path === "/internal/host/update") {
      const described = describeHost(body.host);
      const host = described ? await this.storage.get(`host:${described.id}`) : undefined;
      if (!described || !host || host.accountId !== clip(body.accountId, 160)) return json({ ok: false, code: "not_found" }, 404);
      await this.storage.put(`host:${host.id}`, { ...host, name: described.name, platform: described.platform, role: described.role, capabilities: described.capabilities, addresses: described.addresses });
      return json({ ok: true });
    }
    if (method === "POST" && path === "/internal/host/offline") {
      const host = await this.storage.get(`host:${clip(body.hostId, 64)}`);
      if (host) await this.storage.put(`host:${host.id}`, { ...host, online: false, lastSeenAt: Date.now() });
      return json({ ok: true });
    }
    if (method === "POST" && path === "/internal/session") {
      const session = await this.accountOf(body.token);
      if (!session) return json({ ok: false, code: "unauthorized" }, 401);
      return json({ ok: true, account: session.account, tokenHash: session.hash });
    }
    if (method === "POST" && path === "/internal/host/get") {
      const host = await this.storage.get(`host:${clip(body.hostId, 64)}`);
      return json({ ok: Boolean(host), host });
    }
    return json({ error: "not_found", message: "Not found" }, 404);
  }

  async fetch(request) {
    try {
      return await this.route(request);
    } catch (error) {
      return errorResponse(error);
    }
  }
}

function describeHost(raw) {
  const hostId = clip(raw?.id, 64);
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(hostId)) return undefined;
  const addresses = Array.isArray(raw.addresses) ? raw.addresses.filter((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 256).slice(0, 16) : [];
  const key = clip(raw?.key, 128);
  return { id: hostId, name: clip(raw.name, 60) || "Computer", platform: clip(raw.platform, 20), role: cleanRole(raw.role), capabilities: cleanCapabilities(raw.capabilities), addresses, key: /^[A-Za-z0-9_-]{32,128}$/.test(key) ? key : undefined };
}

const sendQuietly = (ws, data) => {
  try {
    ws.send(data);
    return true;
  } catch {
    return false;
  }
};
const sendJson = (ws, record) => sendQuietly(ws, JSON.stringify(record));
const closeQuietly = (ws, code = 1000, reason = "") => {
  try {
    ws.close(code, reason);
  } catch {}
};

/** The singleton data plane for this edge node. */
export class RelayCell {
  constructor(state, env) {
    this.state = state;
    this.env = env ?? {};
    this.hosts = new Map();
    this.rebuilt = false;
  }

  hub() {
    return this.env.ACCOUNT_HUB.get(this.env.ACCOUNT_HUB.idFromName("directory"));
  }

  async callHub(path, body) {
    const response = await this.hub().fetch(new Request(`https://pipi.internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    return { status: response.status, body: await response.json() };
  }

  rebuild() {
    if (this.rebuilt) return;
    this.rebuilt = true;
    const sockets = this.state.getWebSockets?.() ?? [];
    for (const ws of sockets) {
      const meta = attachment(ws);
      if (meta?.kind === "host") {
        const host = { ws, accountId: meta.accountId, channels: new Map(), nextChannel: meta.nextChannel || 1 };
        this.hosts.set(meta.hostId, host);
      }
    }
    for (const ws of sockets) {
      const meta = attachment(ws);
      if (meta?.kind === "client") this.hosts.get(meta.hostId)?.channels.set(meta.channel, ws);
    }
  }

  async fetch(request) {
    if (request.method === "POST" && new URL(request.url).pathname === "/internal/session/revoked") {
      const body = await readJson(request);
      this.rebuild();
      for (const ws of this.state.getWebSockets?.() ?? []) {
        if (attachment(ws)?.tokenHash === body.tokenHash) closeQuietly(ws, 1008, "revoked");
      }
      return json({ ok: true });
    }
    if (request.method === "POST" && new URL(request.url).pathname === "/internal/host/removed") {
      const body = await readJson(request);
      this.rebuild();
      const host = this.hosts.get(clip(body.hostId, 64));
      if (host) {
        this.hosts.delete(clip(body.hostId, 64));
        for (const client of host.channels.values()) closeQuietly(client, 1001, "host_offline");
        closeQuietly(host.ws, 1000, "removed");
      }
      return json({ ok: true });
    }
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") return json({ error: "upgrade_required", message: "WebSocket required" }, 426);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const role = new URL(request.url).pathname.endsWith("/host") || new URL(request.url).pathname === "/v1/host" ? "host" : "client";
    accept(this.state, server, role);
    attach(server, { kind: "pending", role });
    try {
      return new Response(null, { status: 101, webSocket: client });
    } catch {
      // Node's undici Response refuses 101, while Workers requires it. The
      // object fallback exists only for the headless protocol tests.
      return { status: 101, webSocket: client, headers: new Headers() };
    }
  }

  async webSocketMessage(ws, message) {
    this.rebuild();
    const meta = attachment(ws);
    if (!meta) return closeQuietly(ws, 1008, "bad_state");
    if (typeof message === "string") {
      if (new TextEncoder().encode(message).byteLength > MAX_WS_PAYLOAD_BYTES) return closeQuietly(ws, 1009, "too_big");
      if (meta.kind === "pending") return this.firstMessage(ws, meta, message);
      return this.textMessage(ws, meta, message);
    }
    const bytes = bytesOf(message);
    if (bytes.byteLength > MAX_WS_PAYLOAD_BYTES) return closeQuietly(ws, 1009, "too_big");
    if (meta.kind === "pending") return this.firstMessage(ws, meta, message);
    if (meta.kind === "host") return this.hostBinary(ws, meta, bytes);
    if (meta.kind === "client") return this.clientBinary(ws, meta, bytes);
  }

  async firstMessage(ws, meta, message) {
    if (typeof message !== "string") return refuseSocket(ws, "protocol", "Unexpected handshake");
    let hello;
    try {
      hello = JSON.parse(message);
    } catch {
      return refuseSocket(ws, "protocol", "Unexpected handshake");
    }
    if (hello?.t !== "auth") return refuseSocket(ws, "unauthorized", "Sign in again");
    if (meta.role === "host") {
      const answer = await this.callHub("/internal/host/connect", { token: hello.token, host: hello.host });
      if (!answer.body.ok) return refuseSocket(ws, answer.body.code || "unauthorized", answer.body.message || "Sign in again");
      const hostRecord = answer.body.host;
      const previous = this.hosts.get(hostRecord.id);
      if (previous && previous.ws !== ws) closeQuietly(previous.ws, 1000, "replaced");
      const next = { ws, accountId: hostRecord.accountId, channels: new Map(), nextChannel: 1 };
      this.hosts.set(hostRecord.id, next);
      attach(ws, { kind: "host", hostId: hostRecord.id, accountId: hostRecord.accountId, tokenHash: answer.body.tokenHash, nextChannel: 1 });
      return sendJson(ws, { t: "ready" });
    }

    const session = await this.callHub("/internal/session", { token: hello.token });
    if (!session.body.ok) return refuseSocket(ws, "unauthorized", "Sign in again");
    const hostId = clip(hello.host, 64);
    const record = await this.callHub("/internal/host/get", { hostId });
    if (!record.body.host || record.body.host.accountId !== session.body.account.id) return refuseSocket(ws, "not_found", "That computer is not on this account");
    const host = this.hosts.get(hostId);
    if (!host) return refuseSocket(ws, "offline", "That computer is not connected");
    if (host.channels.size >= MAX_CHANNELS_PER_HOST) return refuseSocket(ws, "busy", "Too many devices are connected to that computer");
    const channel = host.nextChannel++;
    host.channels.set(channel, ws);
    const peerRole = cleanRole(hello.peerRole ?? hello.device?.role, "mobile");
    const peerDeviceId = clip(hello.peerDeviceId ?? hello.device?.deviceId ?? hello.device?.id, 96);
    const device = { name: clip(hello.device?.name, 60), platform: clip(hello.device?.platform, 20), role: peerRole, ...(peerDeviceId ? { deviceId: peerDeviceId } : {}) };
    attach(ws, { kind: "client", hostId, channel, accountId: session.body.account.id, tokenHash: session.body.tokenHash });
    persistHostMeta(host);
    if (!sendJson(host.ws, { t: "open", ch: channel, account: session.body.account.email, device, ...(peerDeviceId ? { peerDeviceId } : {}), peerRole })) {
      host.channels.delete(channel);
      return closeQuietly(ws, 1011, "host_unavailable");
    }
    sendJson(ws, { t: "ready" });
  }

  textMessage(ws, meta, text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.t === "ping") return sendJson(ws, { t: "pong" });
    if (meta.kind === "host" && message.t === "close" && typeof message.ch === "number") {
      const host = this.hosts.get(meta.hostId);
      const client = host?.channels.get(message.ch);
      if (client) {
        host.channels.delete(message.ch);
        closeQuietly(client, 1000, "closed");
      }
    } else if (meta.kind === "host" && message.t === "update") {
      const next = describeHost(message.host);
      if (!next || next.id !== meta.hostId) return;
      void this.callHub("/internal/host/update", { accountId: meta.accountId, host: next }).catch(() => {});
    }
  }

  hostBinary(ws, meta, bytes) {
    const host = this.hosts.get(meta.hostId);
    if (!host || host.ws !== ws || bytes.length < 4) return;
    const channel = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    const client = host.channels.get(channel);
    if (!client) return;
    if (!sendQuietly(client, bytes.slice(4))) {
      host.channels.delete(channel);
      closeQuietly(client, 1009, "slow");
    }
  }

  clientBinary(ws, meta, bytes) {
    const host = this.hosts.get(meta.hostId);
    if (!host || host.channels.get(meta.channel) !== ws) return;
    const out = new Uint8Array(bytes.length + 4);
    new DataView(out.buffer).setUint32(0, meta.channel);
    out.set(bytes, 4);
    if (!sendQuietly(host.ws, out)) {
      host.channels.delete(meta.channel);
      closeQuietly(ws, 1009, "slow");
    }
  }

  webSocketClose(ws) {
    this.rebuild();
    const meta = attachment(ws);
    if (meta?.kind === "host") {
      const host = this.hosts.get(meta.hostId);
      if (host?.ws === ws) {
        this.hosts.delete(meta.hostId);
        for (const client of host.channels.values()) closeQuietly(client, 1001, "host_offline");
        void this.callHub("/internal/host/offline", { hostId: meta.hostId });
      }
    } else if (meta?.kind === "client") {
      const host = this.hosts.get(meta.hostId);
      if (host?.channels.get(meta.channel) === ws) {
        host.channels.delete(meta.channel);
        sendJson(host.ws, { t: "close", ch: meta.channel });
      }
    }
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }
}

function attachment(ws) {
  try {
    return ws.deserializeAttachment?.() ?? ws.__attachment;
  } catch {
    return ws.__attachment;
  }
}

function attach(ws, meta) {
  ws.__attachment = meta;
  try {
    ws.serializeAttachment?.(meta);
  } catch {}
}

function persistHostMeta(host) {
  attach(host.ws, { ...attachment(host.ws), nextChannel: host.nextChannel });
}

function accept(state, ws, tag) {
  try {
    state.acceptWebSocket?.(ws, [tag]);
    return;
  } catch {}
  ws.accept?.();
}

function refuseSocket(ws, code, message) {
  sendJson(ws, { t: "error", code, message });
  closeQuietly(ws, 1008, code);
}
