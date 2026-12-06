// HTTP edge router for the Worker cloud. Durable state lives in AccountHub;
// live relay sockets live in RelayCell. The public wire contract is the same
// as `cloud/server.mjs`.
import { appleAppSiteAssociation, endpointDocument, pairLandingHtml, parseRelayPeers } from "../../shared.mjs";
import { AccountHub, RelayCell } from "./hub-do.mjs";
import { errorResponse, json } from "./util.mjs";

export { AccountHub, RelayCell };

const VERSION = "0.1.0";
const HUB_ROUTES = [/^\/v1\/auth\//, /^\/v1\/sessions(?:\/|$)/, /^\/v1\/hosts(?:\/|$)/, /^\/v1\/me$/, /^\/v1\/push\//, /^\/v1\/trust\//];
const RELAY_ROUTES = new Set(["/v1/host", "/v1/connect", "/v1/relay/host", "/v1/relay/connect"]);

function authModes(env) {
  const modes = [];
  if (env.PIPI_CLOUD_SECRET) modes.push("secret");
  modes.push("email");
  return modes;
}

function nodeInfo(env, request) {
  const region = env.PIPI_REGION || request.cf?.colo || "edge";
  return {
    region,
    version: env.PIPI_CLOUD_VERSION || VERSION,
    authModes: authModes(env),
    peers: parseRelayPeers(env.PIPI_RELAY_PEERS),
    selfUrl: env.PIPI_PUBLIC_URL || new URL(request.url).origin,
  };
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const info = nodeInfo(env, request);
      if (path === "/healthz" || path === "/v1/endpoints") {
        const document = endpointDocument(info);
        if (path === "/v1/endpoints") return json(document);
        return json({
          ok: true,
          ...document,
          time: new Date().toISOString(),
          push: { configured: Boolean(env.APNS_KEY_P8 && env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_BUNDLE_ID), dryRun: env.APNS_DRY_RUN === "1" },
          durableObjects: ["AccountHub", "RelayCell"],
        });
      }
      if (path === "/.well-known/apple-app-site-association" || path === "/apple-app-site-association") {
        return new Response(JSON.stringify(appleAppSiteAssociation(env.PIPI_APPLE_APP_IDS)), {
          headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
        });
      }
      if (path === "/pair" || path.startsWith("/pair/") || path === "/join" || path.startsWith("/join/")) {
        return new Response(pairLandingHtml(url.search.replace(/^\?/, "")), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      if (RELAY_ROUTES.has(path)) {
        const id = env.RELAY_CELL.idFromName("relay");
        return env.RELAY_CELL.get(id).fetch(request);
      }
      if (HUB_ROUTES.some((route) => route.test(path))) {
        const id = env.ACCOUNT_HUB.idFromName("directory");
        return env.ACCOUNT_HUB.get(id).fetch(request);
      }
      return json({ error: "not_found", message: "Not found" }, 404);
    } catch (error) {
      return errorResponse(error);
    }
  },
};
