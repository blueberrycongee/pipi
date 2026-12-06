// Multi-region selection and pairing-link compatibility: fast healthy regions
// win without waiting for slow ones, dead regions degrade away, cached winners
// are reused, direct-route priority stays LAN → Tailscale → custom, and both
// pipi:// and Universal Link pairing URLs parse.
//
//   node --test dev/multi-region.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import {
  cloudEndpointCandidates,
  normalizeCloudEndpoint,
  prioritizeDirectEndpoints,
  raceCloudEndpoints,
  resetCloudEndpointCache,
  splitCloudEndpoints,
} from "../sidecar/cloud-race.mjs";
import { buildPairingLink, parsePairingLink } from "../sidecar/remote-protocol.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const response = (info = {}) => ({ ok: true, json: async () => ({ ok: true, service: "pipi-cloud", ...info }) });

test("endpoint lists normalize ws/http aliases and keep primary first without duplicates", () => {
  assert.equal(normalizeCloudEndpoint("wss://relay.example.com/"), "https://relay.example.com");
  assert.equal(normalizeCloudEndpoint("relay.example.com"), "https://relay.example.com");
  assert.equal(normalizeCloudEndpoint("ftp://relay.example.com"), "");
  assert.deepEqual(splitCloudEndpoints("https://a.example.com, wss://b.example.com/,a.example.com"), [
    "https://a.example.com",
    "https://b.example.com",
  ]);
  assert.deepEqual(cloudEndpointCandidates("https://a.example.com", ["https://b.example.com", "https://a.example.com"]), [
    "https://a.example.com",
    "https://b.example.com",
  ]);
});

test("the fastest healthy region wins while a slow region is still answering", async () => {
  resetCloudEndpointCache();
  const started = Date.now();
  const calls = [];
  const result = await raceCloudEndpoints(["https://slow.example.com", "https://fast.example.com"], {
    timeoutMs: 500,
    fetcher: async (url) => {
      calls.push(url);
      if (url.includes("slow")) await sleep(90);
      else await sleep(8);
      return response({ region: url.includes("slow") ? "slow" : "fast" });
    },
  });
  assert.equal(result.url, "https://fast.example.com");
  assert.equal(result.healthy, true);
  assert.equal(result.info.region, "fast");
  assert.ok(Date.now() - started < 80);
  assert.deepEqual(calls.sort(), ["https://fast.example.com/healthz", "https://slow.example.com/healthz"]);
});

test("dead regions degrade away and a healthy winner is cached briefly", async () => {
  resetCloudEndpointCache();
  let healthyCalls = 0;
  const fetcher = async (url) => {
    if (url.includes("dead")) throw new Error("connect reset");
    healthyCalls++;
    await sleep(6);
    return response({ region: "alive" });
  };
  const first = await raceCloudEndpoints(["https://dead.example.com", "https://alive.example.com"], { fetcher, timeoutMs: 500, cacheMs: 1000 });
  assert.equal(first.url, "https://alive.example.com");
  assert.equal(first.healthy, true);
  const second = await raceCloudEndpoints(["https://dead.example.com", "https://alive.example.com"], { fetcher, timeoutMs: 500, cacheMs: 1000 });
  assert.equal(second.url, "https://alive.example.com");
  assert.equal(second.cached, true);
  assert.equal(healthyCalls, 1);

  const excluded = await raceCloudEndpoints(["https://dead.example.com", "https://alive.example.com"], {
    fetcher,
    timeoutMs: 500,
    refresh: true,
    exclude: ["https://alive.example.com"],
  });
  assert.equal(excluded.healthy, false);
  assert.equal(excluded.url, "https://dead.example.com");
});

test("a single manually configured relay is never silently replaced", async () => {
  resetCloudEndpointCache();
  const result = await raceCloudEndpoints("https://manual.example.com", {
    timeoutMs: 30,
    fetcher: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(result.url, "https://manual.example.com");
  assert.equal(result.healthy, false);
});

test("direct candidates stay LAN first, then Tailscale, then custom TLS; last-good only wins inside its tier", () => {
  const ordered = prioritizeDirectEndpoints(
    ["100.80.1.2:47600", "https://host.tailnet.ts.net:8443", "192.168.1.20:47600", "10.0.0.8:47600"],
    "https://host.tailnet.ts.net:8443",
  );
  assert.deepEqual(ordered.map((entry) => entry.kind), ["lan", "lan", "tailscale", "tailscale"]);
  assert.equal(ordered[2].endpoint, "https://host.tailnet.ts.net:8443");
  assert.equal(ordered[2].lastGood, true);
  const customLast = prioritizeDirectEndpoints(["https://custom.example.com:8443", "192.168.1.20:47600"], "https://custom.example.com:8443");
  assert.equal(customLast[0].kind, "lan");
  assert.equal(customLast[1].kind, "direct");
});

test("pairing links build and parse as custom scheme and HTTPS Universal Links", () => {
  const input = {
    hostId: "h_studio01",
    name: "Studio Mac",
    addresses: ["192.168.1.20:47600", "100.80.1.2:47600"],
    code: "1234567890AB",
    relay: "https://relay.example.com",
    relayInvite: "invite-token_123",
  };
  const custom = buildPairingLink(input);
  assert.match(custom, /^pipi:\/\/pair\?/);
  const parsedCustom = parsePairingLink(custom);
  assert.equal(parsedCustom.hostId, input.hostId);
  assert.equal(parsedCustom.relay, input.relay);
  assert.equal(parsedCustom.relayInvite, input.relayInvite);
  assert.equal(parsedCustom.universal, undefined);

  const universal = buildPairingLink({ ...input, universalBaseUrl: "https://relay.example.com" });
  assert.match(universal, /^https:\/\/relay\.example\.com\/pair\?/);
  const parsedUniversal = parsePairingLink(universal);
  assert.equal(parsedUniversal.hostId, input.hostId);
  assert.deepEqual(parsedUniversal.addresses, input.addresses);
  assert.equal(parsedUniversal.universal, true);
  assert.equal(parsePairingLink("https://relay.example.com/not-pair?v=2"), undefined);
  assert.equal(parsePairingLink("https://user:pass@relay.example.com/pair?v=2"), undefined);
});
