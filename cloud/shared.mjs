// Small protocol pieces shared by the two cloud deployment shapes: the Node
// server (`cloud/server.mjs`) and the Cloudflare Worker (`cloud/worker/`).
// This file is runtime-neutral — no Node imports, no Worker-only objects.

export const CLOUD_CAPABILITIES = ["relay", "mesh", "push-apns", "aasa"];
export const CLOUD_PROTOCOL_VERSION = 1;

const trimSlash = (url) => String(url ?? "").trim().replace(/\/+$/, "");

/** Parses `PIPI_RELAY_PEERS`: comma-separated `https://…` or `region=https://…` entries. */
export function parseRelayPeers(value) {
  const peers = [];
  for (const entry of String(value ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const split = trimmed.indexOf("=");
    let region = "";
    let raw = trimmed;
    if (split > 0 && /^[A-Za-z0-9._-]{1,40}$/.test(trimmed.slice(0, split))) {
      region = trimmed.slice(0, split);
      raw = trimmed.slice(split + 1);
    }
    const url = trimSlash(raw).replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) continue;
    if (!region) region = new URL(url).hostname.split(".")[0] || "peer";
    if (!peers.some((peer) => peer.url === url)) peers.push({ region, url });
    if (peers.length >= 12) break;
  }
  return peers;
}

/** What `/healthz` and `/v1/endpoints` say about one relay node. */
export function endpointDocument({ region, version, authModes, peers = [], selfUrl = "" }) {
  const endpoints = [];
  if (selfUrl) endpoints.push({ region, url: trimSlash(selfUrl), self: true });
  for (const peer of peers) if (!endpoints.some((entry) => entry.url === peer.url)) endpoints.push(peer);
  return {
    ok: true,
    service: "pipi-cloud",
    v: CLOUD_PROTOCOL_VERSION,
    region,
    version,
    authModes,
    capabilities: [...CLOUD_CAPABILITIES],
    endpoints,
  };
}

/** Parses `PIPI_APPLE_APP_IDS` (`TEAMID.dev.pipi.app,TEAMID.dev.pipi.app.ios`). */
export function appleAppIds(value) {
  const appIds = String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => /^[A-Z0-9]{10}\.[A-Za-z0-9.-]{2,160}$/.test(entry));
  return { appIds: appIds.length ? appIds : ["TEAMID.dev.pipi.app"], configured: appIds.length > 0 };
}

/**
 * An Apple App Site Association document for pipi's pairing links. The
 * placeholder bundle id is syntactically valid but obviously not deployable;
 * operators set PIPI_APPLE_APP_IDS to their real TeamID-prefixed app ids.
 */
export function appleAppSiteAssociation(value) {
  const { appIds } = appleAppIds(value);
  return {
    applinks: {
      apps: [],
      details: [
        {
          appIDs: appIds,
          paths: ["/pair", "/pair/*", "/join", "/join/*"],
        },
      ],
    },
  };
}

const escapeHtml = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** The small web landing page at `/pair`: the app is tried first, with a custom-scheme fallback. */
export function pairLandingHtml(query = "") {
  const suffix = query ? `?${query}` : "";
  const deepLink = `pipi://pair${suffix}`;
  const escaped = escapeHtml(deepLink);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <title>Pair with pipi</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif;background:#f7f5f0;color:#171512}
    main{width:min(420px,calc(100vw - 48px));padding:32px;border-radius:28px;background:rgba(255,255,255,.82);box-shadow:0 24px 80px rgba(34,28,18,.14);text-align:center}
    h1{font-size:24px;margin:0 0 10px} p{margin:0 0 22px;color:#665f53;line-height:1.5}
    a.button{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 22px;border-radius:999px;background:#171512;color:white;text-decoration:none;font-weight:650}
    small{display:block;margin-top:18px;color:#8a8376;word-break:break-all}
    @media (prefers-color-scheme:dark){body{background:#12110f;color:#f2eee7}main{background:rgba(31,29,25,.9);box-shadow:0 24px 80px rgba(0,0,0,.4)}p{color:#aaa398}a.button{background:#f2eee7;color:#171512}small{color:#7e786c}}
  </style>
</head>
<body>
  <main>
    <h1>Open pipi to pair</h1>
    <p>This link carries a pairing invitation for pipi. On iPhone it should open the app directly; otherwise use the button below, or install pipi first.</p>
    <a class="button" href="${escaped}">Open in pipi</a>
    <small>${escaped}</small>
  </main>
  <script>setTimeout(function(){location.href=${JSON.stringify(deepLink)}},80)</script>
</body>
</html>`;
}
