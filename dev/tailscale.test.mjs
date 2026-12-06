// Tailscale discovery, endpoint classification, and address validation tests:
//   node --test dev/tailscale.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prioritizeDirectEndpoints } from "../sidecar/cloud-race.mjs";
import {
  classifyEndpoint,
  clientConnect,
  createPacketQueue,
  isAddress,
  isTailscaleHost,
  isTailscaleIp,
  parsePairingLink,
  ReliableSession,
} from "../sidecar/remote-protocol.mjs";
import {
  buildTailscaleEndpoints,
  detectTailscale,
  parseTailscaleServe,
  parseTailscaleStatus,
  tailscaleIpsFromInterfaces,
} from "../sidecar/tailscale.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("isTailscaleIp matches CGNAT 100.64.0.0/10 and fd7a:115c:a1e0::/48", () => {
  assert.equal(isTailscaleIp("100.64.0.1"), true);
  assert.equal(isTailscaleIp("100.100.100.100"), true);
  assert.equal(isTailscaleIp("100.127.255.254"), true);
  assert.equal(isTailscaleIp("::ffff:100.88.12.34"), true);
  assert.equal(isTailscaleIp("100.63.255.255"), false);
  assert.equal(isTailscaleIp("100.128.0.1"), false);
  assert.equal(isTailscaleIp("192.168.1.5"), false);
  assert.equal(isTailscaleIp("10.0.0.1"), false);

  assert.equal(isTailscaleIp("fd7a:115c:a1e0::1"), true);
  assert.equal(isTailscaleIp("[fd7a:115c:a1e0:ab12::42]"), true);
  assert.equal(isTailscaleIp("FD7A:115C:A1E0::2%utun4"), true);
  assert.equal(isTailscaleIp("fd7a:115c:a1e1::1"), false);
  assert.equal(isTailscaleIp("fe80::1"), false);
  assert.equal(isTailscaleIp("::1"), false);
});

test("isTailscaleHost and classifyEndpoint distinguish lan, tailscale, and direct TLS", () => {
  assert.equal(isTailscaleHost("macbook.tail1234.ts.net"), true);
  assert.equal(isTailscaleHost("macbook.tail1234.ts.net:47600"), true);
  assert.equal(isTailscaleHost("https://macbook.tail1234.ts.net"), true);
  assert.equal(isTailscaleHost("100.64.1.2:47600"), true);
  assert.equal(isTailscaleHost("[fd7a:115c:a1e0::1]:47600"), true);
  assert.equal(isTailscaleHost(".ts.net"), false);
  assert.equal(isTailscaleHost("example.com"), false);

  assert.equal(classifyEndpoint("192.168.1.5:47600"), "lan");
  assert.equal(classifyEndpoint("macbook.local:47600"), "lan");
  assert.equal(classifyEndpoint("http://192.168.1.5:47600"), "lan");
  assert.equal(classifyEndpoint("100.70.1.2:47600"), "tailscale");
  assert.equal(classifyEndpoint("[fd7a:115c:a1e0::1]:47600"), "tailscale");
  assert.equal(classifyEndpoint("mac.tail1234.ts.net:47600"), "tailscale");
  assert.equal(classifyEndpoint("https://mac.tail1234.ts.net"), "tailscale");
  assert.equal(classifyEndpoint("wss://mac.tail1234.ts.net:8443"), "tailscale");
  assert.equal(classifyEndpoint("https://pipi.example.com"), "direct");
  assert.equal(classifyEndpoint("wss://pipi.example.com:8443"), "direct");
});

test("isAddress accepts host:port, [ipv6]:port, and http(s)/ws(s) URLs while rejecting unsafe forms", () => {
  assert.equal(isAddress("192.168.1.5:47600"), true);
  assert.equal(isAddress("192.168.1.5"), true);
  assert.equal(isAddress("[fd7a:115c:a1e0::1]:47600"), true);
  assert.equal(isAddress("mac.tail1234.ts.net:47600"), true);
  assert.equal(isAddress("https://mac.tail1234.ts.net"), true);
  assert.equal(isAddress("wss://relay.example.com:8443/pipi"), true);

  assert.equal(isAddress(""), false);
  assert.equal(isAddress("evil host"), false);
  assert.equal(isAddress("https://user:pass@example.com"), false);
  assert.equal(isAddress("https://example.com?q=1"), false);
  assert.equal(isAddress("https://example.com#frag"), false);
  assert.equal(isAddress("ftp://example.com"), false);
  assert.equal(isAddress("192.168.1.5:0"), false);
  assert.equal(isAddress("192.168.1.5:70000"), false);
  assert.equal(isAddress("[notipv6]:47600"), false);
  assert.equal(isAddress(`https://${"a".repeat(250)}.com`), false);
  assert.equal(isAddress("192.168.1.5\n47600"), false);
});

test("tailscaleIpsFromInterfaces extracts Tailscale IPv4 and IPv6 and ignores LAN/internal", () => {
  const found = tailscaleIpsFromInterfaces({
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
    utun4: [
      { address: "100.88.1.5", family: "IPv4", internal: false },
      { address: "fe80::1", family: "IPv6", internal: false },
      { address: "fd7a:115c:a1e0::8801", family: "IPv6", internal: false },
    ],
  });
  assert.deepEqual(found, { ip4: "100.88.1.5", ip6: "fd7a:115c:a1e0::8801" });
});

test("parseTailscaleStatus parses running and stopped CLI JSON", () => {
  const running = parseTailscaleStatus(
    JSON.stringify({
      BackendState: "Running",
      Self: {
        Online: true,
        DNSName: "MacBook-Pro.tail1234.ts.net.",
        TailscaleIPs: ["100.77.2.9", "fd7a:115c:a1e0::7702"],
      },
    }),
  );
  assert.deepEqual(running, {
    online: true,
    backendState: "Running",
    ip4: "100.77.2.9",
    ip6: "fd7a:115c:a1e0::7702",
    dnsName: "macbook-pro.tail1234.ts.net",
  });

  const stopped = parseTailscaleStatus(
    JSON.stringify({
      BackendState: "Stopped",
      Self: {
        Online: false,
        DNSName: "MacBook-Pro.tail1234.ts.net.",
        TailscaleIPs: ["100.77.2.9", "fd7a:115c:a1e0::7702"],
      },
    }),
  );
  assert.deepEqual(stopped, { online: false, backendState: "Stopped" });
  assert.deepEqual(parseTailscaleStatus("not json"), { online: false });
});

test("parseTailscaleServe matches loopback proxy targets for localPort", () => {
  const serve = JSON.stringify({
    Web: {
      "macbook.tail1234.ts.net:443": {
        Handlers: {
          "/": { Proxy: "http://127.0.0.1:47600" },
        },
      },
      "macbook.tail1234.ts.net:8443": {
        Handlers: {
          "/": { Proxy: "http://localhost:47601" },
        },
      },
    },
  });
  assert.equal(parseTailscaleServe(serve, 47600), "https://macbook.tail1234.ts.net");
  assert.equal(parseTailscaleServe(serve, 47601), "https://macbook.tail1234.ts.net:8443");
  assert.equal(parseTailscaleServe(serve, 9999), undefined);
  assert.equal(parseTailscaleServe("{", 47600), undefined);
});

test("buildTailscaleEndpoints orders serveUrl, MagicDNS, IPv4, then IPv6", () => {
  const built = buildTailscaleEndpoints(
    {
      online: true,
      ip4: "100.77.2.9",
      ip6: "fd7a:115c:a1e0::7702",
      dnsName: "macbook.tail1234.ts.net",
      serveUrl: "https://macbook.tail1234.ts.net",
    },
    47600,
  );
  assert.equal(built.online, true);
  assert.deepEqual(built.addresses, [
    "https://macbook.tail1234.ts.net",
    "macbook.tail1234.ts.net:47600",
    "100.77.2.9:47600",
    "[fd7a:115c:a1e0::7702]:47600",
  ]);

  // Explicit online: false (e.g. BackendState: "Stopped") never promotes stale IPs/DNS to active.
  const stoppedBuilt = buildTailscaleEndpoints(
    {
      online: false,
      ip4: "100.77.2.9",
      ip6: "fd7a:115c:a1e0::7702",
      dnsName: "macbook.tail1234.ts.net",
      serveUrl: "https://macbook.tail1234.ts.net",
    },
    47600,
  );
  assert.deepEqual(stoppedBuilt, { online: false, addresses: [] });
});

test("detectTailscale works without CLI when disabled", async () => {
  const detected = await detectTailscale({
    port: 47600,
    cli: false,
    interfaces: {
      utun5: [{ address: "100.99.4.2", family: "IPv4", internal: false }],
    },
  });
  assert.equal(detected.online, true);
  assert.equal(detected.ip4, "100.99.4.2");
  assert.deepEqual(detected.addresses, ["100.99.4.2:47600"]);
});

test("prioritizeDirectEndpoints orders LAN/private IP before Tailscale and custom TLS even after Tailscale was lastGood", () => {
  const ordered = prioritizeDirectEndpoints(
    [
      "https://proxy.example.com",
      "100.77.2.9:47600",
      "macbook.tail1234.ts.net:47600",
      "192.168.1.23:47600",
      "10.8.0.2:47600",
    ],
    "100.77.2.9:47600",
  );
  assert.deepEqual(
    ordered.map((entry) => [entry.endpoint, entry.kind]),
    [
      ["192.168.1.23:47600", "lan"],
      ["10.8.0.2:47600", "lan"],
      ["100.77.2.9:47600", "tailscale"],
      ["macbook.tail1234.ts.net:47600", "tailscale"],
      ["https://proxy.example.com", "direct"],
    ],
  );
});

function wsPipe(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    const queue = createPacketQueue();
    const pipe = { read: () => queue.read(), write: (packet) => socket.send(packet), close: () => socket.close() };
    socket.onopen = () => resolve(pipe);
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") queue.push(new Uint8Array(event.data));
    };
    socket.onclose = () => {
      queue.end();
      reject(new Error("closed"));
    };
    socket.onerror = () => reject(new Error(`could not connect to ${url}`));
  });
}

function startHostChild(dataDir, port, code) {
  const child = spawn(
    process.execPath,
    [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir, port, name: "ZeroRelay Mac" })],
    {
      env: { ...process.env, PIPI_REMOTE_TEST_CODE: code, PIPI_DISABLE_TAILSCALE_CLI: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const seen = [];
  const waiting = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const at = waiting.findIndex((waiter) => waiter.match(event));
      if (at >= 0) waiting.splice(at, 1)[0].resolve(event);
      else seen.push(event);
    }
  });
  return {
    child,
    send: (command) => child.stdin.write(`${JSON.stringify(command)}\n`),
    next(type, where = () => true, timeoutMs = 8_000) {
      const match = (event) => event.type === type && where(event);
      const at = seen.findIndex(match);
      if (at >= 0) return Promise.resolve(seen.splice(at, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiting.indexOf(entry);
          if (idx >= 0) waiting.splice(idx, 1);
          reject(new Error(`timed out waiting for ${type}`));
        }, timeoutMs);
        const entry = {
          match,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        };
        waiting.push(entry);
      });
    },
  };
}

test("custom private IP / VPN encodes into pairing QR link, syncs live to paired phones, and supports refresh_endpoints", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-zero-relay-"));
  const port = await freePort();
  const code = "TESTC0DE9999";
  const host = startHostChild(dataDir, port, code);
  let session;
  let pipe;
  try {
    const ready = await host.next("ready");
    assert.equal(ready.port, port);

    // Pair an encrypted phone session over loopback.
    host.send({ type: "pairing_start" });
    await host.next("pairing", (ev) => ev.code === code);
    pipe = await wsPipe(`ws://127.0.0.1:${port}/v1/link`);
    const connected = await clientConnect(pipe, {
      auth: { kind: "pair", code },
      intro: { name: "Test iPhone", platform: "ios" },
    });
    session = new ReliableSession();
    const hostUpdates = [];
    let waitHostUpdate;
    session.onMessage = (msg) => {
      if (msg.op === "host") {
        if (waitHostUpdate) {
          const resolve = waitHostUpdate;
          waitHostUpdate = undefined;
          resolve(msg.data);
        } else {
          hostUpdates.push(msg.data);
        }
      }
    };
    const nextHostUpdate = () =>
      hostUpdates.length
        ? Promise.resolve(hostUpdates.shift())
        : new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("timed out waiting for host update")), 5_000);
            waitHostUpdate = (data) => {
              clearTimeout(timer);
              resolve(data);
            };
          });
    session.attach(connected.channel, 0);

    // Configure a bare WireGuard / private VPN IP without port: must append the host's listen port in addresses & pairing QR.
    const pushedPromise = nextHostUpdate();
    host.send({ type: "configure", customEndpoint: "10.8.0.2" });
    const epEvent = await host.next("endpoints", (ev) => ev.endpoints?.custom === "10.8.0.2");
    assert.equal(epEvent.endpoints.custom, "10.8.0.2");
    assert.ok(epEvent.addresses.includes(`10.8.0.2:${port}`), `expected 10.8.0.2:${port} in ${epEvent.addresses.join(",")}`);

    // Already-connected paired phone receives the updated host.addresses live.
    const pushed = await pushedPromise;
    assert.ok(pushed?.host?.addresses?.includes(`10.8.0.2:${port}`), "paired phone received custom private IP in host.addresses");

    // New pairing QR link encodes both LAN and custom private IP:port.
    host.send({ type: "pairing_start" });
    const pairing = await host.next("pairing", (ev) => typeof ev.link === "string" && ev.link.includes("10.8.0.2"));
    const parsed = parsePairingLink(pairing.link);
    assert.ok(parsed, "pairing link parses cleanly");
    assert.ok(parsed.addresses.includes(`10.8.0.2:${port}`), "pairing QR includes private IP:port");

    // Bare IPv6 private VPN address auto-brackets and appends port.
    host.send({ type: "configure", customEndpoint: "fd00::42" });
    const ipv6Ep = await host.next("endpoints", (ev) => ev.endpoints?.custom === "[fd00::42]");
    assert.ok(ipv6Ep.addresses.includes(`[fd00::42]:${port}`), "bare IPv6 custom endpoint normalized with port");

    // Explicit refresh_endpoints forces a fresh endpoints announcement.
    host.send({ type: "refresh_endpoints" });
    const refreshed = await host.next("endpoints", (ev) => ev.endpoints?.custom === "[fd00::42]");
    assert.ok(Array.isArray(refreshed.addresses), "refresh_endpoints emitted fresh addresses");
  } finally {
    session?.detach();
    pipe?.close();
    host.child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (host.child.exitCode !== null) return resolve();
      host.child.once("exit", resolve);
      setTimeout(() => {
        try {
          host.child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 1_000).unref?.();
    });
    // `remote-host` starts a detached `pipi-daemon` inside `dataDir/daemon` on session open;
    // wait briefly if it is still booting, terminate it, then remove `dataDir` cleanly.
    const killDaemonsForDir = () => {
      const pids = new Set();
      try {
        const info = JSON.parse(fs.readFileSync(path.join(dataDir, "daemon", "daemon.json"), "utf8"));
        if (Number.isInteger(info?.pid) && info.pid > 0) pids.add(info.pid);
      } catch {}
      try {
        const out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
        for (const line of out.split("\n")) {
          if (!line.includes(dataDir)) continue;
          const match = /^\s*(\d+)\s+/.exec(line);
          if (match) pids.add(Number(match[1]));
        }
      } catch {}
      for (const pid of pids) {
        if (pid === process.pid) continue;
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
      return pids;
    };
    for (let at = 0; at < 10; at++) {
      const found = killDaemonsForDir();
      if (found.size === 0 && at >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
