// APNs token auth for the Worker runtime: WebCrypto ES256 JWTs and ordinary
// `fetch` (Cloudflare carries the upstream connection over HTTP/2 as needed).
// Like the Node sender, the fetch implementation is injectable and dry-run
// mode records the exact request for tests.

const encoder = new TextEncoder();
const JWT_REFRESH_SECONDS = 45 * 60;

const b64urlBytes = (bytes) => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlText = (text) => b64urlBytes(encoder.encode(text));

function pemBytes(pem) {
  const body = String(pem).replace(/\\n/g, "\n").replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s+/g, "");
  const binary = atob(body);
  const out = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) out[at] = binary.charCodeAt(at);
  return out;
}

export async function importApnsPrivateKey(keyP8) {
  return crypto.subtle.importKey("pkcs8", pemBytes(keyP8), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

/** Signs one APNs provider JWT; WebCrypto's P-256 ECDSA output is already JWS raw `r || s`. */
export async function signApnsJwt({ keyP8, keyId, teamId, iat = Math.floor(Date.now() / 1000) }) {
  const header = b64urlText(JSON.stringify({ alg: "ES256", typ: "JWT", kid: keyId }));
  const claims = b64urlText(JSON.stringify({ iss: teamId, iat }));
  const input = `${header}.${claims}`;
  const key = await importApnsPrivateKey(keyP8);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(input)));
  if (signature.length !== 64) throw new Error("APNs JWT signature is not a P-256 JWS signature");
  return `${input}.${b64urlBytes(signature)}`;
}

export function createWorkerApnsPusher(options = {}) {
  const env = options.env ?? {};
  const keyP8 = String(options.keyP8 ?? env.APNS_KEY_P8 ?? "").trim();
  const keyId = String(options.keyId ?? env.APNS_KEY_ID ?? "").trim();
  const teamId = String(options.teamId ?? env.APNS_TEAM_ID ?? "").trim();
  const bundleId = String(options.bundleId ?? env.APNS_BUNDLE_ID ?? "").trim();
  const dryRun = Boolean(options.dryRun ?? env.APNS_DRY_RUN === "1");
  const dryRunStatus = Number(options.dryRunStatus ?? env.APNS_DRY_RUN_STATUS ?? 200) || 200;
  const fetcher = options.fetcher ?? env.APNS_FETCH ?? globalThis.fetch?.bind(globalThis);
  const configured = Boolean(keyP8 && keyId && teamId);
  const requests = [];
  let cached = "";
  let refreshAt = 0;
  let pending = "";

  async function jwt() {
    const now = Math.floor((options.now ? options.now() : Date.now()) / 1000);
    if (cached && now < refreshAt) return cached;
    if (pending) return pending;
    pending = (async () => {
      try {
        const signed = await signApnsJwt({ keyP8, keyId, teamId, iat: now });
        cached = signed;
        refreshAt = now + JWT_REFRESH_SECONDS;
        return signed;
      } finally {
        pending = "";
      }
    })();
    return pending;
  }

  return {
    configured,
    dryRun,
    requests,
    async send(input) {
      const token = String(input?.token ?? "").trim();
      if (!/^[A-Fa-f0-9]{64,256}$/.test(token)) throw new Error("APNs device token is invalid");
      if (!configured) return { status: 503, body: JSON.stringify({ reason: "NotConfigured" }), error: "not_configured" };
      const topic = String(input?.bundleId ?? bundleId ?? "").trim();
      if (!topic) return { status: 503, body: JSON.stringify({ reason: "MissingTopic" }), error: "not_configured" };
      const sandbox = Boolean(input?.sandbox);
      const authority = sandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com";
      const headers = {
        authorization: `bearer ${await jwt()}`,
        "apns-topic": topic,
        "apns-push-type": input?.pushType || "alert",
        "apns-priority": Number(input?.priority ?? 10) === 5 ? "5" : "10",
        "apns-expiration": String(Math.max(0, Math.floor(Number(input?.expiration ?? 0) || 0))),
      };
      if (typeof input?.collapseId === "string" && input.collapseId && input.collapseId.length <= 64 && !/[\x00-\x1f\x7f]/.test(input.collapseId)) headers["apns-collapse-id"] = input.collapseId;
      const payload = typeof input?.payload === "string" ? input.payload : JSON.stringify(input?.payload ?? {});
      const request = { authority, method: "POST", path: `/3/device/${token}`, url: `https://${authority}/3/device/${token}`, headers, payload, token, sandbox };
      if (dryRun) {
        requests.push(request);
        const status = dryRunStatus;
        return { status, body: status === 200 ? "{}" : JSON.stringify({ reason: status === 410 ? "Unregistered" : "DryRunFailure" }), dryRun: true, request };
      }
      if (!fetcher) return { status: 503, body: JSON.stringify({ reason: "FetchUnavailable" }), error: "fetch_unavailable" };
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 10_000);
      try {
        const response = await fetcher(request.url, { method: "POST", headers, body: payload, signal: abort.signal });
        return { status: response.status, headers: response.headers, body: await response.text() };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function apnsReason(result) {
  try {
    return JSON.parse(result?.body || "{}").reason;
  } catch {
    return undefined;
  }
}
