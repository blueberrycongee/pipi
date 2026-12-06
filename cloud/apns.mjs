// Apple Push Notification service over Node's own HTTP/2 client — no SDK and
// no dependency. Token authentication is an ES256 JWT signed with the `.p8`
// private key Apple issues; tokens are cached for 45 minutes (Apple accepts
// them for an hour).
//
// The transport is deliberately small and injectable: tests can pass
// `transport(request)` or use `APNS_DRY_RUN=1` and inspect exactly what would
// have gone to Apple without possessing a real APNs credential.
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";

const APNS_PRODUCTION = "api.push.apple.com";
const APNS_SANDBOX = "api.sandbox.push.apple.com";
const JWT_REFRESH_SECONDS = 45 * 60;

const base64url = (bytes) => Buffer.from(bytes).toString("base64url");
const utf8 = (value) => Buffer.from(String(value), "utf8");

/** Normalizes a `.p8` PEM pasted into an environment variable (escaped newlines included). */
export function normalizeP8(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const unescaped = raw.replace(/\\n/g, "\n");
  if (unescaped.includes("-----BEGIN PRIVATE KEY-----")) return unescaped;
  if (/^[A-Za-z0-9+/=\r\n]+$/.test(unescaped)) return `-----BEGIN PRIVATE KEY-----\n${unescaped.replace(/\s+/g, "")}\n-----END PRIVATE KEY-----\n`;
  return unescaped;
}

/** Reads the APNs private key from `APNS_KEY_P8` or `APNS_KEY_PATH`. */
export function apnsKeyFromEnv(env = process.env) {
  if (env.APNS_KEY_P8) return normalizeP8(env.APNS_KEY_P8);
  if (env.APNS_KEY_PATH) {
    try {
      return normalizeP8(fs.readFileSync(env.APNS_KEY_PATH, "utf8"));
    } catch {
      return "";
    }
  }
  return "";
}

/** Signs one APNs provider JWT (`ES256`, JWS raw P-256 signature). */
export function signApnsJwt({ keyP8, keyId, teamId, iat = Math.floor(Date.now() / 1000) }) {
  if (!keyP8 || !keyId || !teamId) throw new Error("APNs key, key id, and team id are required");
  const header = base64url(utf8(JSON.stringify({ alg: "ES256", typ: "JWT", kid: keyId })));
  const claims = base64url(utf8(JSON.stringify({ iss: teamId, iat })));
  const input = `${header}.${claims}`;
  const key = createPrivateKey({ key: normalizeP8(keyP8), format: "pem" });
  const signature = cryptoSign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  if (signature.length !== 64) throw new Error("APNs JWT signature is not a P-256 JWS signature");
  return `${input}.${base64url(signature)}`;
}

/** Mints and caches provider tokens for 45 minutes, as Apple recommends. */
export class ApnsJwtProvider {
  #keyP8;
  #keyId;
  #teamId;
  #now;
  #cached = "";
  #refreshAt = 0;

  constructor({ keyP8, keyId, teamId, now }) {
    this.#keyP8 = keyP8;
    this.#keyId = keyId;
    this.#teamId = teamId;
    this.#now = now ?? (() => Date.now());
  }

  token() {
    const nowSeconds = Math.floor(this.#now() / 1000);
    if (this.#cached && nowSeconds < this.#refreshAt) return this.#cached;
    this.#cached = signApnsJwt({ keyP8: this.#keyP8, keyId: this.#keyId, teamId: this.#teamId, iat: nowSeconds });
    this.#refreshAt = nowSeconds + JWT_REFRESH_SECONDS;
    return this.#cached;
  }
}

const validDeviceToken = (token) => /^[A-Fa-f0-9]{64,256}$/.test(String(token ?? ""));
const validCollapseId = (value) => typeof value === "string" && value.length <= 64 && !/[\x00-\x1f\x7f]/.test(value);

/**
 * Creates an APNs sender. `transport` is injectable and receives one plain
 * request object `{ authority, method, path, headers, payload, token, sandbox }`;
 * `dryRun` records the same object in `requests` and answers `dryRunStatus`.
 */
export function createApnsPusher(options = {}) {
  const env = options.env ?? process.env;
  const keyP8 = normalizeP8(options.keyP8 ?? apnsKeyFromEnv(env));
  const keyId = String(options.keyId ?? env.APNS_KEY_ID ?? "").trim();
  const teamId = String(options.teamId ?? env.APNS_TEAM_ID ?? "").trim();
  const bundleId = String(options.bundleId ?? env.APNS_BUNDLE_ID ?? "").trim();
  const dryRun = Boolean(options.dryRun ?? env.APNS_DRY_RUN === "1");
  const dryRunStatus = Number(options.dryRunStatus ?? env.APNS_DRY_RUN_STATUS ?? 200) || 200;
  const transport = options.transport;
  const configured = Boolean(keyP8 && keyId && teamId);
  const provider = configured ? new ApnsJwtProvider({ keyP8, keyId, teamId, now: options.now }) : undefined;
  const sessions = new Map();
  const requests = [];

  function sessionFor(authority) {
    const existing = sessions.get(authority);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = http2.connect(`https://${authority}`);
    // Stream errors are reported on their own requests; this listener keeps a
    // connection-level GOAWAY/error from becoming an unhandled process error.
    session.on("error", () => {});
    sessions.set(authority, session);
    return session;
  }

  function sendHttp2(request) {
    return new Promise((resolve, reject) => {
      const session = sessionFor(request.authority);
      const stream = session.request({
        ":method": "POST",
        ":path": request.path,
        ...request.headers,
      });
      let status = 0;
      let responseHeaders = {};
      let body = "";
      stream.setEncoding("utf8");
      stream.setTimeout(10_000, () => stream.close(http2.constants.NGHTTP2_CANCEL));
      let settled = false;
      const finish = (complete, value) => {
        if (settled) return;
        settled = true;
        complete(value);
      };
      stream.on("response", (headers) => {
        responseHeaders = headers;
        status = Number(headers[":status"]) || 0;
      });
      stream.on("data", (chunk) => (body += chunk));
      stream.on("end", () => finish(resolve, { status, headers: responseHeaders, body }));
      stream.on("error", (error) => finish(reject, error));
      stream.on("close", () => finish(reject, new Error("APNs stream closed before completing")));
      stream.end(request.payload);
    });
  }

  return {
    configured,
    dryRun,
    requests,
    /** Sends one already-assembled JSON payload to one device token. */
    async send(input) {
      const token = String(input?.token ?? "").trim();
      if (!validDeviceToken(token)) throw new Error("APNs device token is invalid");
      if (!configured) return { status: 503, body: JSON.stringify({ reason: "NotConfigured" }), error: "not_configured" };
      const topic = String(input?.bundleId ?? bundleId ?? "").trim();
      if (!topic) return { status: 503, body: JSON.stringify({ reason: "MissingTopic" }), error: "not_configured" };
      const sandbox = Boolean(input?.sandbox);
      const authority = sandbox ? APNS_SANDBOX : APNS_PRODUCTION;
      const priority = Number(input?.priority ?? 10) === 5 ? "5" : "10";
      const headers = {
        authorization: `bearer ${provider.token()}`,
        "apns-topic": topic,
        "apns-push-type": input?.pushType || "alert",
        "apns-priority": priority,
        "apns-expiration": String(Math.max(0, Math.floor(Number(input?.expiration ?? 0) || 0))),
      };
      if (validCollapseId(input?.collapseId)) headers["apns-collapse-id"] = input.collapseId;
      const payload = typeof input?.payload === "string" ? input.payload : JSON.stringify(input?.payload ?? {});
      const request = {
        authority,
        method: "POST",
        path: `/3/device/${token}`,
        headers,
        payload,
        token,
        sandbox,
      };
      if (dryRun) {
        requests.push(request);
        const status = dryRunStatus;
        return { status, headers: {}, body: status === 200 ? "{}" : JSON.stringify({ reason: status === 410 ? "Unregistered" : "DryRunFailure" }), dryRun: true, request };
      }
      if (transport) return transport(request);
      return sendHttp2(request);
    },
    close() {
      for (const session of sessions.values()) session.close();
      sessions.clear();
    },
  };
}

/** The JSON reason APNs returns, when it returns one. */
export function apnsReason(result) {
  try {
    return JSON.parse(result?.body || "{}").reason;
  } catch {
    return undefined;
  }
}
