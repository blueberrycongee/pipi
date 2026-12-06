// Tailscale discovery for `sidecar/remote-host.mjs`: detects Tailscale IPv4
// (`100.64.0.0/10`) and IPv6 (`fd7a:115c:a1e0::/48`) directly from network
// interfaces, and enriches them with MagicDNS (`*.ts.net`) and active
// `tailscale serve` HTTPS endpoints from the local Tailscale CLI when present.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { isTailscaleHost, isTailscaleIp } from "./remote-protocol.mjs";

const CLI_TIMEOUT_MS = 2_000;

/** Extracts Tailscale IPv4 (`100.64.0.0/10`) and IPv6 (`fd7a:115c:a1e0::/48`) from `os.networkInterfaces()`. */
export function tailscaleIpsFromInterfaces(interfaces = os.networkInterfaces()) {
  let ip4;
  let ip6;
  for (const entries of Object.values(interfaces ?? {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal || typeof entry.address !== "string") continue;
      const addr = cleanTailscaleIp(entry.address);
      if (!addr) continue;
      if (entry.family === "IPv4" || entry.family === 4) ip4 ??= addr;
      else if (entry.family === "IPv6" || entry.family === 6) ip6 ??= addr;
    }
  }
  return { ...(ip4 ? { ip4 } : {}), ...(ip6 ? { ip6 } : {}) };
}

function cleanTailscaleIp(value) {
  let cleaned = String(value ?? "").trim();
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) cleaned = cleaned.slice(1, -1);
  cleaned = cleaned.split("%")[0];
  return isTailscaleIp(cleaned) ? cleaned : undefined;
}

function cleanMagicDnsName(value) {
  const cleaned = String(value ?? "").trim().replace(/\.+$/, "").toLowerCase();
  return cleaned.endsWith(".ts.net") && isTailscaleHost(cleaned) ? cleaned : undefined;
}

/** Parses `tailscale status --json` output into normalized Tailscale info. */
export function parseTailscaleStatus(jsonText) {
  let parsed;
  try {
    parsed = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
  } catch {
    return { online: false };
  }
  if (!parsed || typeof parsed !== "object") return { online: false };
  const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState : undefined;
  const self = parsed.Self && typeof parsed.Self === "object" ? parsed.Self : undefined;
  const online = backendState === "Running" && Boolean(self) && self.Online !== false;
  if (!online) {
    return {
      online: false,
      ...(backendState ? { backendState } : {}),
    };
  }
  let ip4;
  let ip6;
  if (Array.isArray(self?.TailscaleIPs)) {
    for (const raw of self.TailscaleIPs) {
      if (typeof raw !== "string") continue;
      const ip = raw.trim().split("%")[0];
      if (!isTailscaleIp(ip)) continue;
      if (ip.includes(":")) ip6 ??= ip;
      else ip4 ??= ip;
    }
  }
  const dnsName = cleanMagicDnsName(self?.DNSName);
  return {
    online,
    ...(backendState ? { backendState } : {}),
    ...(ip4 ? { ip4 } : {}),
    ...(ip6 ? { ip6 } : {}),
    ...(dnsName ? { dnsName } : {}),
  };
}

function tailscaleOrigin(parsedUrl) {
  if (parsedUrl.protocol !== "https:" || !parsedUrl.hostname || parsedUrl.username || parsedUrl.password || parsedUrl.pathname !== "/" || parsedUrl.search || parsedUrl.hash) return undefined;
  const host = parsedUrl.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!isTailscaleIp(host) && !cleanMagicDnsName(host)) return undefined;
  return parsedUrl.origin;
}

function cleanServeOrigin(hostPort) {
  const trimmed = String(hostPort ?? "").trim().replace(/\.+$/, "");
  if (!trimmed || trimmed.length > 280 || /[\s\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  const url = trimmed.endsWith(":443") ? `https://${trimmed.slice(0, -4)}` : `https://${trimmed}`;
  try {
    return tailscaleOrigin(new URL(url));
  } catch {
    return undefined;
  }
}

function cleanServeUrl(value) {
  const raw = String(value ?? "").trim().replace(/\/+$/, "");
  if (!raw || raw.length > 320 || !/^https:\/\//i.test(raw) || /[\s\x00-\x1f\x7f]/.test(raw)) return undefined;
  try {
    return tailscaleOrigin(new URL(raw));
  } catch {
    return undefined;
  }
}

/** Extracts an `https://…` URL from `tailscale serve status --json` proxying `localPort` on loopback. */
export function parseTailscaleServe(jsonText, localPort) {
  if (!localPort) return undefined;
  let parsed;
  try {
    parsed = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const targets = new Set([
    `http://127.0.0.1:${localPort}`,
    `http://localhost:${localPort}`,
    `http://[::1]:${localPort}`,
    `127.0.0.1:${localPort}`,
    `localhost:${localPort}`,
    `[::1]:${localPort}`,
  ]);
  const webs = [];
  if (parsed.Web && typeof parsed.Web === "object") webs.push(parsed.Web);
  if (parsed.Foreground && typeof parsed.Foreground === "object") {
    for (const fg of Object.values(parsed.Foreground)) {
      if (fg && typeof fg === "object" && fg.Web && typeof fg.Web === "object") webs.push(fg.Web);
    }
  }
  for (const web of webs) {
    for (const [hostPort, config] of Object.entries(web)) {
      const handlers = config?.Handlers;
      if (!handlers || typeof handlers !== "object") continue;
      const rootHandler = handlers["/"] ?? handlers[""];
      const proxy = typeof rootHandler?.Proxy === "string" ? rootHandler.Proxy.trim().replace(/\/+$/, "") : "";
      if (!proxy || !targets.has(proxy.toLowerCase())) continue;
      const origin = cleanServeOrigin(hostPort);
      if (origin) return origin;
    }
  }
  return undefined;
}

/** Builds the structured `endpoints.tailscale` payload and prioritized address list. */
export function buildTailscaleEndpoints({ online, ip4, ip6, dnsName, serveUrl } = {}, port = 0) {
  if (online === false) {
    return { online: false, addresses: [] };
  }
  const cleanIp4 = cleanTailscaleIp(ip4);
  const cleanIp6 = cleanTailscaleIp(ip6);
  const cleanDns = cleanMagicDnsName(dnsName);
  const cleanServe = cleanServeUrl(serveUrl);
  const active = Boolean(online || cleanIp4 || cleanIp6 || cleanDns || cleanServe);
  if (!active) {
    return { online: false, addresses: [] };
  }
  const addresses = [];
  const push = (value) => {
    if (value && !addresses.includes(value)) addresses.push(value);
  };
  if (cleanServe) push(cleanServe);
  if (cleanDns && port) push(`${cleanDns}:${port}`);
  if (cleanIp4 && port) push(`${cleanIp4}:${port}`);
  if (cleanIp6 && port) push(`[${cleanIp6}]:${port}`);
  return {
    online: true,
    ...(cleanIp4 ? { ip4: cleanIp4 } : {}),
    ...(cleanIp6 ? { ip6: cleanIp6 } : {}),
    ...(cleanDns ? { dnsName: cleanDns } : {}),
    ...(cleanServe ? { serveUrl: cleanServe } : {}),
    addresses,
  };
}

function candidateBinaries() {
  const list = ["tailscale"];
  if (process.platform === "darwin") {
    list.push("/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale");
  } else if (process.platform === "win32") {
    list.push("C:\\Program Files\\Tailscale\\tailscale.exe", "C:\\Program Files (x86)\\Tailscale\\tailscale.exe");
  }
  return list;
}

function runCli(binary, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function queryTailscaleCli(port, timeoutMs) {
  let activeBin;
  let statusOut;
  for (const bin of candidateBinaries()) {
    if (bin !== "tailscale" && !fs.existsSync(bin)) continue;
    try {
      statusOut = await runCli(bin, ["status", "--json"], timeoutMs);
      activeBin = bin;
      break;
    } catch {}
  }
  if (!activeBin || !statusOut) return undefined;
  const status = parseTailscaleStatus(statusOut);
  let serveUrl;
  if (status.online && port) {
    try {
      const serveOut = await runCli(activeBin, ["serve", "status", "--json"], Math.min(timeoutMs, 1_500));
      serveUrl = parseTailscaleServe(serveOut, port);
    } catch {}
  }
  return { ...status, ...(serveUrl ? { serveUrl } : {}) };
}

/**
 * Detects Tailscale status and endpoints on this machine.
 * Set `PIPI_DISABLE_TAILSCALE_CLI=1` (or `cli: false`) to inspect only network interfaces.
 */
export async function detectTailscale({ port = 0, timeoutMs = CLI_TIMEOUT_MS, interfaces, cli = process.env.PIPI_DISABLE_TAILSCALE_CLI !== "1" } = {}) {
  const fromIfaces = tailscaleIpsFromInterfaces(interfaces);
  const fromCli = cli ? await queryTailscaleCli(port, timeoutMs) : undefined;
  if (fromCli && !fromCli.online) {
    return buildTailscaleEndpoints({ online: false }, port);
  }
  const ip4 = fromCli?.ip4 ?? fromIfaces.ip4;
  const ip6 = fromCli?.ip6 ?? fromIfaces.ip6;
  const online = fromCli ? fromCli.online : Boolean(ip4 || ip6);
  return buildTailscaleEndpoints(
    {
      online,
      ip4,
      ip6,
      dnsName: fromCli?.dnsName,
      serveUrl: fromCli?.serveUrl,
    },
    port,
  );
}
