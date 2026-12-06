// Personal multi-machine Agent Mesh (`sidecar/mesh-client.mjs`):
//
// One pipi daemon reaches another computer's `remote-host.mjs` as a paired
// desktop/headless peer over the exact phone channel (`remote-protocol.mjs`):
// LAN/Tailscale direct endpoints are tried first, the configured cloud relay is
// the fallback, and the daemon-tool RPC that crosses it stays end-to-end
// encrypted. This module is Node-side only; it has no nsh or UI dependencies.
//
// Peers live in `<dataDir>/remote/peers.json` as
// `{ id, name, platform, role, key, addresses, cloudUrl, addedAt, lastSeenAt }`.
// `key` is the device credential the peer issued to this computer and never
// leaves the machine.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  classifyEndpoint,
  clientConnect,
  createPacketQueue,
  fromBase64Url,
  isAddress,
  normalizePairingCode,
  parsePairingLink,
  PROTOCOL_VERSION,
  ReliableSession,
  RemoteError,
  meshDelegatedDeviceId,
  validateDelegatedChain,
  validateDeviceGrant,
  validateHostCertificate,
  validateTrustAnchor,
} from "./remote-protocol.mjs";
import { cloudEndpointCandidates, prioritizeDirectEndpoints } from "./cloud-race.mjs";

const CONNECT_TIMEOUT_MS = 5_000;
const DESCRIPTOR_TIMEOUT_MS = 2_500;
const DEFAULT_PORT = 47600;
const RELAY_DELAY_MS = 500;
const DIRECT_STAGGER_MS = 90;
const CALL_TIMEOUT_MS = 30_000;
const ONLINE_WAIT_MS = 12_000;
const RETRY_FLOOR_MS = Number(process.env.PIPI_MESH_RETRY_MS) || 400;
const RETRY_CAP_MS = Number(process.env.PIPI_MESH_RETRY_CAP_MS) || 5_000;
const DELEGATED_SYNC_INTERVAL_MS = Number(process.env.PIPI_MESH_DELEGATED_SYNC_MS) || 5_000;
const TERMINAL_AUTH_ERROR_CODES = new Set(["revoked", "unknown_device", "forbidden", "denied", "auth_failed", "unauthorized"]);

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RemoteError("aborted", "Cancelled"));
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new RemoteError("aborted", "Cancelled"));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (signal) timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
const clean = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export function peersFile(dataDir) {
  return path.join(dataDir, "remote", "peers.json");
}

export function meshCloudFile(dataDir) {
  return path.join(dataDir, "remote", "mesh-cloud.json");
}

/** The remote-access data dir beside a daemon home: `<dataDir>/daemon` → `<dataDir>`. */
export function meshDataDirForDaemonHome(home) {
  if (process.env.PIPI_REMOTE_DATA_DIR) return path.resolve(process.env.PIPI_REMOTE_DATA_DIR);
  const resolved = path.resolve(home || path.join(os.homedir(), ".pipi"));
  return path.basename(resolved) === "daemon" ? path.dirname(resolved) : resolved;
}

function normalizeRole(value, fallback = "desktop") {
  return value === "desktop" || value === "headless" || value === "mobile" ? value : fallback;
}

function normalizePeer(raw) {
  if (!raw || typeof raw.id !== "string" || typeof raw.key !== "string" || typeof raw.deviceId !== "string") return undefined;
  const addedAt = Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now();
  const updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : Number.isFinite(raw.lastSeenAt) ? raw.lastSeenAt : addedAt;
  return {
    id: raw.id,
    deviceId: raw.deviceId,
    key: raw.key,
    name: clean(raw.name, 60) || "Computer",
    platform: clean(raw.platform, 20) || "unknown",
    role: normalizeRole(raw.role, "headless"),
    addresses: Array.isArray(raw.addresses) ? [...new Set(raw.addresses.filter((entry) => typeof entry === "string" && isAddress(entry)))].slice(0, 16) : [],
    ...(typeof raw.cloudUrl === "string" && raw.cloudUrl ? { cloudUrl: raw.cloudUrl } : {}),
    ...(typeof raw.scope === "string" ? { scope: raw.scope } : {}),
    addedAt,
    updatedAt,
    ...(Number.isFinite(raw.lastSeenAt) ? { lastSeenAt: raw.lastSeenAt } : {}),
    ...(typeof raw.lastEndpoint === "string" ? { lastEndpoint: raw.lastEndpoint } : {}),
  };
}

function peerLockFile(dataDir) {
  return `${peersFile(dataDir)}.lock`;
}

function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

/**
 * Serializes this computer's read-modify-write peer-table transactions. The
 * table is shared by the app, a dev daemon and CLI writers, so the lock is a
 * file rather than a JS queue; a crashed holder's lock expires conservatively.
 */
function withPeerTableLock(dataDir, fn) {
  fs.mkdirSync(path.dirname(peersFile(dataDir)), { recursive: true });
  const lock = peerLockFile(dataDir);
  const token = `${process.pid}:${Date.now()}:${Math.random()}`;
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      try {
        fs.writeFileSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > 10_000) fs.unlinkSync(lock);
      } catch {}
      if (Date.now() >= deadline) throw new Error("peers.json is locked by another pipi process");
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (fs.readFileSync(lock, "utf8") === token) fs.unlinkSync(lock);
    } catch {}
  }
}

function localDelegatedPublicKey(dataDir) {
  try {
    const trust = JSON.parse(fs.readFileSync(path.join(dataDir, "remote", "host.json"), "utf8"))?.trust;
    return typeof trust?.hostKeyPair?.publicKey === "string" ? trust.hostKeyPair.publicKey : undefined;
  } catch {
    return undefined;
  }
}

function normalizeRemoved(value) {
  const removed = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return removed;
  // Mesh removal tombstones do not age out: only an explicit new pairing may clear one.
  for (const [id, at] of Object.entries(value)) {
    if (typeof id === "string" && id && Number.isFinite(at)) removed[id] = at;
  }
  return removed;
}

function parsePeerTable(parsed) {
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.peers) ? parsed.peers : [];
  const removed = normalizeRemoved(Array.isArray(parsed) ? undefined : parsed?.removed);
  const peers = [];
  const seen = new Set();
  for (const raw of list) {
    const peer = normalizePeer(raw);
    if (!peer || removed[peer.id] || seen.has(peer.id)) continue;
    seen.add(peer.id);
    peers.push(peer);
  }
  return { peers, removed };
}

function readPeerTable(dataDir) {
  try {
    return parsePeerTable(JSON.parse(fs.readFileSync(peersFile(dataDir), "utf8")));
  } catch {
    return { peers: [], removed: {} };
  }
}

function writePeerTable(dataDir, table) {
  fs.mkdirSync(path.dirname(peersFile(dataDir)), { recursive: true });
  const temp = `${peersFile(dataDir)}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ peers: table.peers, removed: table.removed }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, peersFile(dataDir));
}

function transactPeers(dataDir, mutate) {
  return withPeerTableLock(dataDir, () => {
    const table = readPeerTable(dataDir);
    const result = mutate(table);
    if (result?.write) writePeerTable(dataDir, table);
    return result?.value;
  });
}

export function loadPeers(dataDir) {
  return readPeerTable(dataDir).peers;
}

function peerRemoved(dataDir, id) {
  return Boolean(readPeerTable(dataDir).removed[id]);
}

/** Whole-table replacement for imports/tests; runtime patches use the narrower operations below. */
export function savePeers(dataDir, peers) {
  return transactPeers(dataDir, (table) => {
    table.peers = peers.map(normalizePeer).filter(Boolean);
    const seen = new Set();
    table.peers = table.peers.filter((peer) => !seen.has(peer.id) && (seen.add(peer.id), true));
    for (const peer of table.peers) delete table.removed[peer.id];
    return { write: true };
  });
}

/**
 * Adds or patches one peer inside the locked table. Automatic discovery never
 * clears a removal tombstone; an explicit user pairing passes `explicit: true`.
 */
export function upsertPeer(dataDir, peer, { explicit = false } = {}) {
  const normalized = normalizePeer(peer);
  if (!normalized) throw new Error("invalid mesh peer");
  return transactPeers(dataDir, (table) => {
    if (table.removed[normalized.id] && !explicit) return { write: false, value: undefined };
    delete table.removed[normalized.id];
    const previous = table.peers.find((entry) => entry.id === normalized.id);
    const merged = { ...previous, ...normalized, updatedAt: Date.now() };
    table.peers = [merged, ...table.peers.filter((entry) => entry.id !== normalized.id)];
    return { write: true, value: merged };
  });
}

/** Patches one existing record without republishing the rest of the table. */
export function patchPeer(dataDir, id, patch) {
  return transactPeers(dataDir, (table) => {
    const index = table.peers.findIndex((entry) => entry.id === id);
    if (index < 0 || table.removed[id]) return { write: false, value: undefined };
    const current = table.peers[index];
    const patched = patch({ ...current });
    if (!patched) return { write: false, value: undefined };
    const normalized = normalizePeer({ ...current, ...patched, id: current.id });
    if (!normalized) return { write: false, value: undefined };
    table.peers[index] = { ...normalized, updatedAt: Date.now() };
    return { write: true, value: normalized };
  });
}

export function removePeer(dataDir, idOrName) {
  return Boolean(transactPeers(dataDir, (table) => {
    const matches = table.peers.filter((peer) => peer.id === idOrName || peer.name === idOrName);
    if (!matches.length) return { write: false, value: false };
    const at = Date.now();
    for (const peer of matches) table.removed[peer.id] = at;
    table.peers = table.peers.filter((peer) => !matches.includes(peer));
    return { write: true, value: true };
  }));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function hostState(dataDir) {
  return readJson(path.join(dataDir, "remote", "host.json"));
}

function hostConfig(dataDir) {
  return readJson(path.join(dataDir, "remote", "host-config.json"));
}

function meshCloud(dataDir) {
  return readJson(meshCloudFile(dataDir));
}

async function writeMeshCloud(dataDir, account) {
  await fsp.mkdir(path.dirname(meshCloudFile(dataDir)), { recursive: true });
  await fsp.writeFile(meshCloudFile(dataDir), `${JSON.stringify(account, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") await fsp.chmod(meshCloudFile(dataDir), 0o600).catch(() => undefined);
}

/** Resolves a direct endpoint (`host:port`, `[ipv6]:port`, bare host, `http(s)://`, `ws(s)://`) to descriptor/link URLs. */
function resolveDirectEndpoint(raw) {
  const trimmed = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) throw new RemoteError("unreachable", "Empty endpoint");
  if (/^(https?|wss?):\/\//i.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new RemoteError("unreachable", `Invalid endpoint ${raw}`);
    }
    const secure = parsed.protocol === "https:" || parsed.protocol === "wss:";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return {
      httpBase: `${secure ? "https" : "http"}://${parsed.host}${basePath}`,
      wsBase: `${secure ? "wss" : "ws"}://${parsed.host}${basePath}`,
      endpoint: trimmed,
      route: classifyEndpoint(trimmed),
    };
  }
  let authority = trimmed;
  if (authority.startsWith("[")) {
    if (authority.endsWith("]")) authority = `${authority}:${DEFAULT_PORT}`;
  } else {
    const firstColon = authority.indexOf(":");
    const lastColon = authority.lastIndexOf(":");
    if (firstColon !== -1 && firstColon !== lastColon) authority = `[${authority}]:${DEFAULT_PORT}`;
    else if (!/:\d+$/.test(authority)) authority = `${authority}:${DEFAULT_PORT}`;
  }
  return { httpBase: `http://${authority}`, wsBase: `ws://${authority}`, endpoint: authority, route: classifyEndpoint(authority) };
}

function nativeSocketPipe(socket, queue) {
  return {
    read: () => queue.read(),
    async write(packet) {
      if (socket.readyState !== 1) throw new RemoteError("closed", "The socket is closed");
      socket.send(packet);
    },
    close() {
      try {
        socket.close();
      } catch {}
    },
  };
}

function openNativeSocket(url, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new RemoteError("aborted", "Cancelled"));
    let socket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      return reject(new RemoteError("unreachable", error instanceof Error ? error.message : String(error)));
    }
    socket.binaryType = "arraybuffer";
    const queue = createPacketQueue();
    let settled = false;
    const timer = setTimeout(() => fail(new RemoteError("unreachable", "Timed out")), timeoutMs);
    const onAbort = () => fail(new RemoteError("aborted", "Cancelled"));
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      queue.end();
      try {
        socket.close();
      } catch {}
      reject(error);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.onopen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ socket, queue, pipe: nativeSocketPipe(socket, queue) });
    };
    socket.onmessage = (event) => {
      if (typeof event.data === "string") queue.pushControl?.(event.data);
      else queue.push(new Uint8Array(event.data));
    };
    socket.onerror = () => fail(new RemoteError("unreachable", `Nothing answered at ${url}`));
    socket.onclose = () => {
      queue.end();
      if (!settled) fail(new RemoteError("unreachable", `Nothing answered at ${url}`));
    };
  });
}

/** A direct pipe to a mesh peer's remote-host. */
export async function openDirectPipe(endpoint, expectHostId, signal) {
  const resolved = resolveDirectEndpoint(endpoint);
  if (expectHostId) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), DESCRIPTOR_TIMEOUT_MS);
    const onOuter = () => abort.abort();
    signal?.addEventListener("abort", onOuter, { once: true });
    try {
      const response = await fetch(`${resolved.httpBase}/v1/host`, { signal: abort.signal, cache: "no-store" });
      const described = await response.json();
      if (described?.id !== expectHostId) throw new RemoteError("unreachable", `${resolved.endpoint} is another computer now`);
      if (described.pipi !== PROTOCOL_VERSION) throw new RemoteError("version", "The computer runs a different version of pipi");
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      throw new RemoteError(signal?.aborted ? "aborted" : "unreachable", `Nothing answered at ${resolved.endpoint}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuter);
    }
  }
  const opened = await openNativeSocket(`${resolved.wsBase}/v1/link`, CONNECT_TIMEOUT_MS, signal);
  return { pipe: opened.pipe, route: resolved.route, endpoint: resolved.endpoint };
}

/**
 * A pipe to `hostId` through a relay. The peer role metadata lets the relay and
 * host tell another computer apart from a phone, but authorization remains the
 * E2EE pairing credential's job.
 */
export async function openRelayPipe(cloudUrl, token, hostId, device, signal) {
  const url = `${String(cloudUrl).replace(/\/+$/, "").replace(/^http/i, "ws")}/v1/connect`;
  let socket;
  try {
    socket = new WebSocket(url);
  } catch (error) {
    throw new RemoteError("cloud_unreachable", error instanceof Error ? error.message : String(error));
  }
  socket.binaryType = "arraybuffer";
  const queue = createPacketQueue();
  const pipe = nativeSocketPipe(socket, queue);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => fail(new RemoteError("cloud_unreachable", "The cloud could not be reached")), CONNECT_TIMEOUT_MS + 3_000);
    const onAbort = () => fail(new RemoteError("aborted", "Cancelled"));
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      pipe.close();
      reject(error);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.onopen = () => {
      socket.send(JSON.stringify({ t: "auth", token, host: hostId, device }));
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") {
        queue.push(new Uint8Array(event.data));
        return;
      }
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.t === "ready") {
        if (!settled) {
          settled = true;
          cleanup();
          resolve(pipe);
        }
      } else if (message.t === "error") {
        fail(new RemoteError(message.code || "cloud_unreachable", message.message || "The relay refused the connection"));
      }
    };
    socket.onerror = () => fail(new RemoteError("cloud_unreachable", "The cloud could not be reached"));
    socket.onclose = () => {
      queue.end();
      if (!settled) fail(new RemoteError("cloud_unreachable", "The relay closed the connection"));
    };
  });
}

function firstSuccess(attempts, failure) {
  return new Promise((resolve, reject) => {
    if (!attempts.length) return reject(failure);
    let pending = attempts.length;
    let settled = false;
    let worst;
    const rank = (error) => {
      const order = ["version", "unauthorized", "not_found", "offline", "busy", "cloud_unreachable", "unreachable", "timeout"];
      const at = order.indexOf(error instanceof RemoteError ? error.code : error?.code);
      return at < 0 ? order.length : at;
    };
    for (const attempt of attempts) {
      attempt.run().then(
        (value) => {
          if (settled) {
            value?.pipe?.close?.();
            return;
          }
          settled = true;
          for (const other of attempts) if (other !== attempt) other.abort?.abort();
          resolve(value);
        },
        (error) => {
          if (!worst || rank(error) < rank(worst)) worst = error;
          if (--pending === 0 && !settled) reject(worst || failure);
        },
      );
    }
  });
}

async function redeemRelayInvite(relayUrl, invite, device) {
  const response = await fetch(`${relayUrl.replace(/\/+$/, "")}/v1/auth/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite, device }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.message || body?.code || `relay invite failed (${response.status})`);
  if (!body?.token || !body?.account) throw new Error("relay invite did not return a token");
  return { url: relayUrl.replace(/\/+$/, ""), token: body.token, account: body.account };
}

function cloudAuthFor(dataDir, preferredUrl) {
  const mesh = meshCloud(dataDir);
  const config = hostConfig(dataDir)?.cloud;
  const candidates = [];
  if (mesh?.token && mesh?.url) candidates.push({ url: mesh.url, token: mesh.token });
  if (config?.token && config?.url) candidates.push({ url: config.url, token: config.token });
  if (!preferredUrl) return candidates[0];
  const wanted = preferredUrl.replace(/\/+$/, "").toLowerCase();
  return candidates.find((entry) => {
    if (!entry.token) return false;
    const exact = entry.url.replace(/\/+$/, "").toLowerCase() === wanted;
    // Regional aliases are trusted only when the operator explicitly put them in
    // the same configured endpoint set; an unrelated URL never receives a token.
    const cluster = cloudEndpointCandidates(entry.url, [entry.url, ...String(process.env.PIPI_CLOUD_ENDPOINTS || "").split(",")]);
    return exact || cluster.some((url) => url.replace(/\/+$/, "").toLowerCase() === wanted);
  });
}

/**
 * Pairs this computer with the computer a pairing link names and records it in
 * `peers.json`. Manual `address` + `code` input is accepted too. The returned
 * record is the merged durable peer, including the credential this computer was issued.
 */
export async function pairPeer({ dataDir, input, address, code, role = "desktop", name, platform = process.platform, signal } = {}) {
  if (!dataDir) throw new Error("dataDir is required");
  const parsed = parsePairingLink(input);
  const normalizedCode = normalizePairingCode(code || "");
  if (!parsed && (!address || !normalizedCode)) throw new Error("pass a pipi pairing link, or an address plus its 12-character code");
  const target = parsed || { hostId: undefined, name: "", addresses: [address], code: normalizedCode };
  const deviceName = clean(name, 60) || os.hostname().replace(/\.local$/, "") || "pipi computer";
  let relayAuth;
  if (parsed?.relay && parsed.relayInvite) {
    try {
      relayAuth = await redeemRelayInvite(parsed.relay, parsed.relayInvite, { name: deviceName, platform });
    } catch {
      // Direct endpoints often still work; an expired invite must not make LAN pairing impossible.
    }
  }
  const abort = new AbortController();
  const onOuter = () => abort.abort();
  signal?.addEventListener("abort", onOuter, { once: true });
  try {
    const directAttempts = prioritizeDirectEndpoints(target.addresses, undefined).map((entry, index) => {
      const control = new AbortController();
      return {
        abort: control,
        run: async () => {
          if (index) await sleep(index * DIRECT_STAGGER_MS);
          return openDirectPipe(entry.endpoint, target.hostId, control.signal);
        },
      };
    });
    const cloud = relayAuth || cloudAuthFor(dataDir, target.relay);
    if (cloud?.token && target.hostId) {
      const control = new AbortController();
      directAttempts.push({
        abort: control,
        run: async () => {
          if (directAttempts.length > 1) await sleep(RELAY_DELAY_MS);
          const urls = cloudEndpointCandidates(target.relay || cloud.url, [cloud.url, ...String(process.env.PIPI_CLOUD_ENDPOINTS || "").split(",")]);
          let lastError;
          for (const url of urls) {
            try {
              const pipe = await openRelayPipe(url, cloud.token, target.hostId, { name: deviceName, platform, role, deviceId: undefined }, control.signal);
              return { pipe, route: "relay", endpoint: url };
            } catch (error) {
              lastError = error;
            }
          }
          throw lastError || new RemoteError("cloud_unreachable", "The cloud could not be reached");
        },
      });
    }
    const opened = await firstSuccess(directAttempts, new RemoteError("unreachable", "The computer could not be reached"));
    const conn = await clientConnect(opened.pipe, {
      auth: { kind: "pair", code: target.code },
      intro: { name: deviceName, platform, role, delegatedPublicKey: localDelegatedPublicKey(dataDir) },
    });
    const peer = {
      id: conn.host?.id || target.hostId,
      deviceId: conn.paired.deviceId,
      key: conn.paired.deviceKey,
      name: conn.host?.name || target.name || "Computer",
      platform: conn.host?.platform || "unknown",
      role: normalizeRole(conn.host?.role, "headless"),
      addresses: [...new Set([...(conn.host?.addresses ?? []), ...target.addresses, opened.endpoint].filter(Boolean))],
      ...(target.relay ? { cloudUrl: target.relay } : relayAuth?.url ? { cloudUrl: relayAuth.url } : cloud?.url ? { cloudUrl: cloud.url } : {}),
      ...(opened.route !== "relay" ? { lastEndpoint: opened.endpoint } : {}),
      addedAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    conn.channel.close();
    // The invite's account becomes durable only after the host proved the pairing
    // code end to end — and even then it never silently replaces an existing cloud.
    if (relayAuth && !cloudAuthFor(dataDir)) await writeMeshCloud(dataDir, relayAuth);
    return upsertPeer(dataDir, peer, { explicit: true });
  } finally {
    signal?.removeEventListener("abort", onOuter);
    abort.abort();
  }
}

class MeshPeerConnection {
  constructor(peer, owner) {
    this.peer = peer;
    this.owner = owner;
    this.state = "connecting";
    this.route = undefined;
    this.endpoint = undefined;
    this.session = new ReliableSession();
    this.calls = new Map();
    this.nextCall = 1;
    this.stopped = false;
    this.abort = new AbortController();
    this.onlineResolvers = new Set();
    this.session.onMessage = (message) => this.onMessage(message);
    this.session.onDetach = () => {
      this.rejectAll(new Error(`The connection to ${this.peer.name} was lost`));
      this.detached?.();
    };
  }

  updatePeer(peer) {
    if (peer?.key !== this.peer?.key || peer?.deviceId !== this.peer?.deviceId) this.lastError = undefined;
    this.peer = peer;
  }

  start() {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.run().finally(() => {
      this.running = false;
    });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
    this.session.detach();
    this.rejectAll(new Error("Mesh peer removed"));
    this.detached?.();
    this.resolveOnline(false);
  }

  tieAbort(control) {
    const abort = () => control.abort();
    if (this.abort.signal.aborted) {
      control.abort();
      return () => {};
    }
    this.abort.signal.addEventListener("abort", abort, { once: true });
    return () => this.abort.signal.removeEventListener("abort", abort);
  }

  async run() {
    let attempt = 0;
    while (!this.stopped) {
      try {
        const opened = await this.dial();
        if (this.stopped) {
          opened.pipe.close();
          break;
        }
        const abortPipe = () => opened.pipe.close();
        this.abort.signal.addEventListener("abort", abortPipe, { once: true });
        let conn;
        try {
          conn = await clientConnect(opened.pipe, {
            auth: { kind: "device", deviceId: this.peer.deviceId, deviceKey: fromBase64Url(this.peer.key) },
            sid: this.sid,
            received: this.session.received,
          });
        } finally {
          this.abort.signal.removeEventListener("abort", abortPipe);
        }
        if (this.stopped) {
          conn.channel.close();
          break;
        }
        this.sid = conn.sid;
        this.host = conn.host;
        this.session.attach(conn.channel, conn.resumed ? conn.received : 0);
        this.route = opened.route;
        this.endpoint = opened.endpoint;
        this.state = "online";
        attempt = 0;
        this.owner.peerSeen(this.peer.id, conn.host, opened);
        this.resolveOnline(true);
        await new Promise((resolve) => {
          this.detached = resolve;
        });
        this.detached = undefined;
      } catch (error) {
        if (!this.stopped) this.lastError = error;
      }
      if (this.stopped) break;
      this.state = "connecting";
      this.route = undefined;
      this.endpoint = undefined;
      this.resolveOnline(false);
      const wait = Math.min(RETRY_CAP_MS, RETRY_FLOOR_MS * 2 ** Math.min(attempt++, 4));
      try {
        await sleep(wait, this.abort.signal);
      } catch {
        break;
      }
    }
  }

  async dial() {
    const peer = this.peer;
    const attempts = prioritizeDirectEndpoints(peer.addresses, peer.lastEndpoint).map((entry, index) => {
      const control = new AbortController();
      return {
        abort: control,
        run: async () => {
          const untie = this.tieAbort(control);
          try {
            if (index) await sleep(index * DIRECT_STAGGER_MS, control.signal);
            return await openDirectPipe(entry.endpoint, peer.id, control.signal);
          } finally {
            untie();
          }
        },
      };
    });
    const cloud = cloudAuthFor(this.owner.dataDir, peer.cloudUrl);
    if (cloud?.token) {
      const control = new AbortController();
      attempts.push({
        abort: control,
        run: async () => {
          const untie = this.tieAbort(control);
          try {
            if (attempts.length > 1) await sleep(RELAY_DELAY_MS, control.signal);
            const urls = cloudEndpointCandidates(peer.cloudUrl || cloud.url, [cloud.url, ...String(process.env.PIPI_CLOUD_ENDPOINTS || "").split(",")]);
            let lastError;
            for (const url of urls) {
              try {
                const pipe = await openRelayPipe(url, cloud.token, peer.id, this.owner.identity(), control.signal);
                return { pipe, route: "relay", endpoint: url };
              } catch (error) {
                lastError = error;
              }
            }
            throw lastError || new RemoteError("cloud_unreachable", "The cloud could not be reached");
          } finally {
            untie();
          }
        },
      });
    }
    return firstSuccess(attempts, new RemoteError("unreachable", `${peer.name} could not be reached`));
  }

  onMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.op === "result") {
      const pending = this.calls.get(message.id);
      if (!pending) return;
      this.calls.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.data);
      else pending.reject(Object.assign(new Error(message.error || "remote call failed"), { code: message.reason }));
      return;
    }
    if (message.op === "host") {
      this.owner.peerSeen(this.peer.id, message.data?.host, undefined);
    }
  }

  rejectAll(error) {
    for (const pending of this.calls.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.calls.clear();
  }

  resolveOnline(online) {
    const waiting = [...this.onlineResolvers];
    this.onlineResolvers.clear();
    for (const resolve of waiting) resolve(online && this.state === "online");
  }

  async waitOnline(ms = ONLINE_WAIT_MS) {
    if (this.state === "online" && this.session.attached) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
      this.onlineResolvers.add((ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      this.start();
    });
  }

  async call(name, args = {}, timeoutMs = CALL_TIMEOUT_MS) {
    const waitMs = Math.max(250, Math.min(ONLINE_WAIT_MS, timeoutMs));
    if (!(await this.waitOnline(waitMs))) {
      if (this.lastError instanceof RemoteError && TERMINAL_AUTH_ERROR_CODES.has(this.lastError.code)) {
        throw this.lastError;
      }
      throw new Error(`${this.peer.name} is not online`);
    }
    const id = this.nextCall++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new Error(`${this.peer.name} did not answer`));
      }, timeoutMs);
      timer.unref?.();
      this.calls.set(id, { resolve, reject, timer });
      this.session.send({ op: "call", id, name, args });
    });
  }
}

/**
 * The daemon's mesh manager. It owns one persistent `ReliableSession` per peer,
// refreshes the peer file so `pipi pair` / manual edits take effect without a
 * daemon restart, and offers `callTool` for MCP device routing.
 */
export class MeshClient {
  constructor({ dataDir, role = "desktop", name, platform = process.platform, delegatedSync = true } = {}) {
    if (!dataDir) throw new Error("dataDir is required");
    this.dataDir = dataDir;
    this.role = normalizeRole(role, "desktop");
    this.delegatedSyncEnabled = delegatedSync !== false;
    this.name = clean(name, 60) || os.hostname().replace(/\.local$/, "") || "pipi computer";
    this.platform = platform;
    this.peers = new Map();
    this.connections = new Map();
    this.started = false;
    this.reload();
  }

  /** Best-effort account delegated mesh enrollment: certificates only cross the cloud; private keys stay in host.json. */
  async syncDelegatedPeers() {
    if (!this.delegatedSyncEnabled || this.delegatedBusy) return;
    this.delegatedBusy = true;
    try {
      const host = hostState(this.dataDir);
      const trust = host?.trust;
      const cloud = cloudAuthFor(this.dataDir);
      if (!host?.hostId || !trust?.anchor || !trust.hostCertificate || !trust.hostKeyPair?.privateKey || !cloud?.token) return;
      const api = async (pathname) => {
        const response = await fetch(`${cloud.url.replace(/\/+$/, "")}${pathname}`, { headers: { authorization: `Bearer ${cloud.token}` } });
        if (!response.ok) throw new Error(`cloud answered ${response.status}`);
        return response.json();
      };
      const [directory, hostList] = await Promise.all([api("/v1/trust/directory"), api("/v1/hosts")]);
      if (!directory.anchor || directory.anchor.anchorId !== trust.anchor.anchorId || directory.anchor.publicKey !== trust.anchor.publicKey) return;
      const anchor = trust.anchor;
      if (!(await validateTrustAnchor(anchor, { account: trust.account }).catch(() => false))) return;
      const selfDeviceId = meshDelegatedDeviceId(host.hostId);
      const grant = (Array.isArray(directory.devices) ? directory.devices : []).find((entry) => entry.deviceId === selfDeviceId)?.grant;
      if (!grant || !(await validateDeviceGrant(grant, anchor, { account: trust.account, deviceId: selfDeviceId }).catch(() => false))) return;
      const cloudHosts = new Map((Array.isArray(hostList.hosts) ? hostList.hosts : []).map((entry) => [entry.id, entry]));
      for (const entry of Array.isArray(directory.hosts) ? directory.hosts : []) {
        if (!entry?.hostId || entry.hostId === host.hostId || peerRemoved(this.dataDir, entry.hostId)) continue;
        const existingPeer = this.peers.get(entry.hostId) || loadPeers(this.dataDir).find((peer) => peer.id === entry.hostId);
        // A manual pairing may have been the explicit approval that pinned this
        // host key. Once the anchor-certified chain exists, upgrade that peer to
        // the deterministic delegated credential rather than freezing the bootstrap key.
        if (existingPeer?.deviceId === selfDeviceId) continue;
        const certificate = entry.certificate;
        if (!certificate || !(await validateHostCertificate(certificate, anchor, { account: trust.account, hostId: entry.hostId }).catch(() => false))) continue;
        const chainOk = await validateDelegatedChain({ grant, hostCertificate: certificate, anchor, account: trust.account, hostId: entry.hostId, deviceId: selfDeviceId }).catch(() => false);
        if (!chainOk) continue;
        const cloudHost = cloudHosts.get(entry.hostId);
        const addresses = [...new Set([...(Array.isArray(cloudHost?.addresses) ? cloudHost.addresses : [])])].filter(Boolean);
        const directAttempts = prioritizeDirectEndpoints(addresses, undefined).map((candidate, index) => {
          const control = new AbortController();
          return {
            abort: control,
            run: async () => {
              if (index) await sleep(index * DIRECT_STAGGER_MS);
              return openDirectPipe(candidate.endpoint, entry.hostId, control.signal);
            },
          };
        });
        const control = new AbortController();
        directAttempts.push({
          abort: control,
          run: async () => {
            if (directAttempts.length > 1) await sleep(RELAY_DELAY_MS);
            const pipe = await openRelayPipe(cloud.url, cloud.token, entry.hostId, this.identity(), control.signal);
            return { pipe, route: "relay", endpoint: cloud.url };
          },
        });
        try {
          const opened = await firstSuccess(directAttempts, new RemoteError("unreachable", `${entry.name || entry.hostId} could not be reached`));
          const conn = await clientConnect(opened.pipe, {
            auth: {
              kind: "delegated",
              deviceId: selfDeviceId,
              devicePrivateKey: trust.hostKeyPair.privateKey,
              account: trust.account,
              hostId: entry.hostId,
              anchor,
              hostCertificate: certificate,
              grant,
            },
            intro: { ...this.identity(), delegatedPublicKey: trust.hostKeyPair.publicKey },
          });
          upsertPeer(this.dataDir, {
            id: entry.hostId,
            deviceId: conn.paired.deviceId,
            key: conn.paired.deviceKey,
            name: conn.host?.name || entry.name || "Computer",
            platform: conn.host?.platform || entry.platform || "unknown",
            role: normalizeRole(conn.host?.role || entry.role, "headless"),
            addresses: [...new Set([...(conn.host?.addresses ?? []), ...addresses, opened.endpoint].filter(Boolean))],
            cloudUrl: cloud.url,
            ...(opened.route !== "relay" ? { lastEndpoint: opened.endpoint } : {}),
            addedAt: Date.now(),
            lastSeenAt: Date.now(),
          });
          conn.channel.close();
          this.reload();
        } catch {
          // Offline/unenrolled peers are retried at the next cadence.
        }
      }
    } catch {
      // Discovery must never disturb manually paired mesh peers.
    } finally {
      this.delegatedBusy = false;
    }
  }

  setDelegatedSyncEnabled(enabled) {
    const next = enabled !== false;
    if (this.delegatedSyncEnabled === next) return;
    this.delegatedSyncEnabled = next;
    if (next) {
      this.lastDelegatedSync = 0;
      void this.syncDelegatedPeers();
    }
  }

  identity() {
    return { name: this.name, platform: this.platform, role: this.role, deviceId: undefined };
  }

  reload() {
    const next = new Map(loadPeers(this.dataDir).map((peer) => [peer.id, peer]));
    for (const [id, peer] of next) {
      const existing = this.connections.get(id);
      if (existing) existing.updatePeer(peer);
    }
    for (const [id, conn] of [...this.connections]) {
      if (!next.has(id)) {
        conn.stop();
        this.connections.delete(id);
      }
    }
    this.peers = next;
    if (this.started) for (const peer of next.values()) this.ensureConnection(peer).start();
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.reload();
    for (const peer of this.peers.values()) this.ensureConnection(peer).start();
    this.poll = setInterval(() => {
      this.reload();
      if (!this.delegatedBusy && Date.now() - (this.lastDelegatedSync || 0) >= DELEGATED_SYNC_INTERVAL_MS) {
        this.lastDelegatedSync = Date.now();
        void this.syncDelegatedPeers();
      }
    }, 1_000);
    this.poll.unref?.();
    this.lastDelegatedSync = Date.now();
    void this.syncDelegatedPeers();
  }

  stop() {
    clearInterval(this.poll);
    this.poll = undefined;
    for (const conn of this.connections.values()) conn.stop();
    this.connections.clear();
    this.started = false;
  }

  ensureConnection(peer) {
    let conn = this.connections.get(peer.id);
    if (!conn) {
      conn = new MeshPeerConnection(peer, this);
      this.connections.set(peer.id, conn);
    }
    return conn;
  }

  peerSeen(id, host, opened) {
    if (!this.peers.has(id)) return;
    const now = Date.now();
    const updated = patchPeer(this.dataDir, id, (peer) => {
      const next = { ...peer };
      let changed = false;
      if (host?.name && host.name !== peer.name) {
        next.name = host.name;
        changed = true;
      }
      if (host?.platform && host.platform !== peer.platform) {
        next.platform = host.platform;
        changed = true;
      }
      if (host?.role && host.role !== peer.role) {
        next.role = normalizeRole(host.role, peer.role);
        changed = true;
      }
      if (Array.isArray(host?.addresses) && host.addresses.length) {
        const merged = [...new Set([...host.addresses, ...peer.addresses])].slice(0, 16);
        if (JSON.stringify(merged) !== JSON.stringify(peer.addresses)) {
          next.addresses = merged;
          changed = true;
        }
      }
      if (opened?.endpoint && opened.route !== "relay" && peer.lastEndpoint !== opened.endpoint) {
        next.lastEndpoint = opened.endpoint;
        changed = true;
      }
      if (!peer.lastSeenAt || now - peer.lastSeenAt > 5_000) {
        next.lastSeenAt = now;
        changed = true;
      }
      return changed ? next : undefined;
    });
    if (updated) this.peers.set(id, updated);
  }

  localDevice() {
    const host = hostState(this.dataDir);
    const config = hostConfig(this.dataDir) || {};
    return {
      id: typeof host?.hostId === "string" ? host.hostId : "self",
      name: clean(config.name, 60) || this.name,
      platform: this.platform,
      role: this.role,
      online: true,
      route: "local",
      scope: "full-control",
      self: true,
      addresses: [],
    };
  }

  isSelfReference(ref) {
    if (ref === undefined || ref === null || ref === "") return true;
    const cleanRef = String(ref).trim();
    if (!cleanRef) return true;
    const local = this.localDevice();
    return cleanRef === "self" || cleanRef === "local" || cleanRef === local.id || cleanRef.toLowerCase() === local.name.toLowerCase();
  }

  resolvePeer(ref) {
    if (this.isSelfReference(ref)) return undefined;
    const wanted = String(ref ?? "").trim();
    if (!wanted) return undefined;
    this.reload();
    const byId = this.peers.get(wanted);
    if (byId) return byId;
    const lower = wanted.toLowerCase();
    const matches = [...this.peers.values()].filter((peer) => peer.name.toLowerCase() === lower);
    if (matches.length > 1) throw new Error(`device name "${wanted}" is ambiguous`);
    if (!matches.length) throw new Error(`unknown device "${wanted}" — call devices_list`);
    return matches[0];
  }

  devices() {
    this.reload();
    const peers = [...this.peers.values()].map((peer) => {
      const conn = this.connections.get(peer.id);
      return {
        id: peer.id,
        name: peer.name,
        platform: peer.platform,
        role: peer.role,
        online: conn?.state === "online" && conn.session.attached === true,
        ...(conn?.state && conn.state !== "online" ? { connectionState: conn.state } : {}),
        ...(conn?.lastError ? { lastError: conn.lastError instanceof Error ? conn.lastError.message : String(conn.lastError) } : {}),
        ...(conn?.route ? { route: conn.route } : {}),
        ...(conn?.endpoint ? { endpoint: conn.endpoint } : {}),
        scope: peer.scope || "full-control",
        addresses: peer.addresses,
        ...(peer.lastSeenAt ? { lastSeenAt: peer.lastSeenAt } : {}),
      };
    });
    return [this.localDevice(), ...peers];
  }

  async callTool(ref, name, args = {}, timeoutMs = CALL_TIMEOUT_MS) {
    let peer;
    try {
      peer = this.resolvePeer(ref);
    } catch (error) {
      if (this.delegatedSyncEnabled && cloudAuthFor(this.dataDir)?.token) {
        await this.syncDelegatedPeers().catch(() => undefined);
        peer = this.resolvePeer(ref);
      } else {
        throw error;
      }
    }
    if (!peer) return undefined;
    this.start();
    const conn = this.ensureConnection(peer);
    const result = await conn.call("daemon.tool", { name, args }, timeoutMs);
    return { result, peer };
  }

  /** Calls one of the peer host's own device calls (`device.forget`, `host.set_scope`), not a daemon tool. */
  async callPeer(ref, name, args = {}, timeoutMs = CALL_TIMEOUT_MS) {
    const peer = this.resolvePeer(ref);
    if (!peer) throw new Error(`unknown device "${String(ref)}"`);
    this.start();
    const conn = this.ensureConnection(peer);
    const result = await conn.call(name, args, timeoutMs);
    return { result, peer };
  }
}

export function createMeshClient(options) {
  return new MeshClient(options);
}
