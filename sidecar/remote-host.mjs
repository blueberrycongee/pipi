// The computer's side of remote access (`docs/remote.md`):
//
//   node sidecar/remote-host.mjs '{"dataDir":"…","port":47600}'
//
// pipi on a phone has no agents of its own: it drives the ones on this
// computer. This daemon is what it talks to. It does for a paired device what
// `store/backend.ts` does for the desktop app — start an agent process and
// pipe its JSONL, list sessions, probe agents, read and write `auth.json` — so
// the phone runs the same store over a remote `Backend` (`remote/backend.ts`).
//
// A device reaches it two ways, over the same end-to-end encrypted channel
// (`remote-protocol.mjs`):
// - directly, on the local network: a WebSocket to this daemon's port;
// - through the relay (`cloud/server.mjs`) the user signed in to: this daemon
//   keeps one outgoing connection there, and the relay forwards each device's
//   packets down it. The relay sees who talks to whom, never what is said.
//
// Who may connect: a device that proves a one-time pairing code (shown in
// Settings, as a QR code), one that proves the key it was given when paired,
// or — through the relay only — a device of the same account that the person
// at this computer lets in after comparing a six-digit code on both screens.
//
// The desktop app is this daemon's parent. It reads JSONL commands on stdin
// (`configure`, `pairing_start`, `pairing_cancel`, `approve`, `revoke`) and
// writes JSONL events on stdout (`ready`, `devices`, `pairing`, `approval`,
// `approval_done`, `cloud`, `addresses`). It ends, with every agent it
// started, when stdin closes.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { agentDirPath, externalSessionsBase, legacyExternalSessionsBase } from "./env-paths.mjs";
import { connectDaemon } from "./daemon-client.mjs";
import { sealPushPayload } from "./push-crypto.mjs";
import { collectGitDiff } from "./git-diff.mjs";
import { createRemoteMediaService } from "./remote-media.mjs";
import {
  buildPairingLink,
  createPacketQueue,
  createPairingCode,
  fromBase64Url,
  hostHandshake,
  isAddress,
  isTailscaleHost,
  isTailscaleIp,
  PROTOCOL_VERSION,
  randomBytes,
  randomId,
  ReliableSession,
  RemoteError,
  secureChannel,
  signData,
  createTrustAnchor,
  createHostCertificate,
  createDeviceGrant,
  generateSigningKeyPair,
  meshDelegatedDeviceId,
  validateDelegatedChain,
  validateDeviceGrant,
  validateHostCertificate,
  validateTrustAnchor,
  toBase64Url,
} from "./remote-protocol.mjs";
import { buildTailscaleEndpoints, detectTailscale, tailscaleIpsFromInterfaces } from "./tailscale.mjs";
import { CLIENT_SCOPE_FULL_CONTROL, CLIENT_SCOPE_READ_ONLY, CLIENT_SCOPES, controlOpAllowed, controlScopeErrorMessage } from "./remote-scope.mjs";
import { createMeshClient, loadPeers, pairPeer, patchPeer, removePeer } from "./mesh-client.mjs";
import { onboardSshHost, probeSshHost } from "./ssh-onboard.mjs";
import { acceptWebSocket, refuseUpgrade } from "./ws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Backward-compatible argument parsing: the desktop still passes one JSON object
// as argv[2], while `pipi serve` uses flags. `--standalone` is deliberately not
// part of the JSON contract so accidental app configuration cannot detach the
// process from the desktop's lifecycle unless the launcher asked for it.
 */
function parseHostArgs(argv) {
  const out = {};
  const flagKeys = new Set();
  const takeValue = (key, value) => {
    out[key] = value;
    flagKeys.add(key);
  };
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (arg === "--standalone") {
      takeValue("standalone", true);
    } else if (arg === "--pair") {
      takeValue("pair", true);
    } else if (arg === "--port") {
      takeValue("port", Number(argv[++at]));
    } else if (arg === "--name") {
      takeValue("name", argv[++at]);
    } else if (arg === "--cloud-url") {
      takeValue("cloudUrl", argv[++at]);
    } else if (arg === "--cloud-token") {
      takeValue("cloudToken", argv[++at]);
    } else if (arg === "--role") {
      takeValue("role", argv[++at]);
    } else if (arg.startsWith("--port=")) {
      takeValue("port", Number(arg.slice("--port=".length)));
    } else if (arg.startsWith("--name=")) {
      takeValue("name", arg.slice("--name=".length));
    } else if (arg.startsWith("--cloud-url=")) {
      takeValue("cloudUrl", arg.slice("--cloud-url=".length));
    } else if (arg.startsWith("--cloud-token=")) {
      takeValue("cloudToken", arg.slice("--cloud-token=".length));
    } else if (arg.startsWith("--role=")) {
      takeValue("role", arg.slice("--role=".length));
    } else if (arg.trim().startsWith("{")) {
      try {
        Object.assign(out, JSON.parse(arg));
      } catch (error) {
        throw new Error(`invalid remote-host JSON arguments: ${error instanceof Error ? error.message : error}`);
      }
    }
  }
  return { config: out, flagKeys };
}

const parsedArgs = parseHostArgs(process.argv.slice(2));
const config = parsedArgs.config;
const explicitArgKeys = parsedArgs.flagKeys;
const standalone = config.standalone === true;

const DEFAULT_PORT = 47600;
const PAIRING_TTL_MS = 10 * 60_000;
const PAIRING_MAX_FAILURES = 5;
const APPROVAL_TTL_MS = 2 * 60_000;
/** How long a device may be away before the agents it started are ended. */
const DETACHED_GRACE_MS = Number(process.env.PIPI_REMOTE_GRACE_MS) || 30 * 60_000;
/** What a device may run, and with which first argument when the helper is a toolset. */
const HELPERS = new Map([
  ["probe-agents.mjs", undefined],
  ["list-sessions.mjs", undefined],
  // A worktree is created from the phone but removed only from the computer: `remove` deletes folders.
  ["worktree.mjs", new Set(["status", "create"])],
  ["usage-stats.mjs", undefined],
]);
/** Helper invocations that create or change files/state rather than merely inspect it. */
const HELPER_WRITES = new Map([
  ["worktree.mjs", new Set(["create", "remove"])],
]);
/** Processes one device session may hold at once — an agent plus its daemon link needs a handful. */
const MAX_SESSION_PROCS = 32;
/** One `stdin` message's size; the app's own slicing stays far under it. */
const MAX_STDIN_CHARS = 1024 * 1024;
/** Coalescing window for streaming agent stdout/stderr frames sent to mobile devices. */
const STREAM_COALESCE_MS = 16;
const STREAM_FLUSH_BYTES = 16 * 1024;
const RELAY_INVITE_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Virtual/container/Apple-internal interfaces excluded from LAN advertisements. */
const IGNORED_LAN_IFACE = /^(docker|veth|br-|vmnet|vboxnet|awdl|llw|anpi|bridge)/i;

const dataDir = config.dataDir || path.join(os.homedir(), ".pipi");
const processStartedAt = Date.now();
const stateFile = path.join(dataDir, "remote", "host.json");
const hostControlFile = path.join(dataDir, "remote", "host-control.json");
const hostConfigFile = path.join(dataDir, "remote", "host-config.json");

/** Attached local control clients (standalone mode only): desktop bridges and the CLI. */
const controlClients = new Set();

function emit(record) {
  const line = `${JSON.stringify(record)}\n`;
  // stdin/stdout mode remains byte-for-byte the desktop contract. In standalone
  // mode stdout is usually /dev/null, but tests may still pipe it, so writing is
  // harmless; the authoritative attach channel is the local control socket.
  try {
    process.stdout.write(line);
  } catch {}
  for (const conn of [...controlClients]) {
    try {
      if (!conn.destroyed) conn.write(line);
    } catch {}
  }
}

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/**
 * The `reason` a `result` or `exit` record carries beside `error`: one word a device can switch on
 * (`error` is for people). Named `reason`, not `code`, because an `exit`'s `code` is already the
 * process's exit status.
 */
const errorReason = (error) => (typeof error?.code === "string" ? error.code : "failed");

/** Absence is the pre-M3 pairing; an explicit unknown future scope fails closed, never wider. */
function normalizeDeviceScope(value) {
  if (value === undefined || value === null || value === "") return CLIENT_SCOPE_FULL_CONTROL;
  return CLIENT_SCOPES.includes(value) ? value : CLIENT_SCOPE_READ_ONLY;
}

// ── What the host remembers ───────────────────────────────────────────────────────

function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

/** Serializes merge-and-write host.json transactions across sibling host processes. */
function withStateFileLock(fn) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const lock = `${stateFile}.lock`;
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
      if (Date.now() >= deadline) throw new Error("host.json is locked by another pipi process");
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

/** `{ hostId, hostKey, devices: [{ id, name, platform, key, createdAt, lastSeenAt, route, account, scope, scopeUpdatedAt }], revoked: { id: when } }`, private to the user. */
function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (parsed && typeof parsed.hostId === "string" && Array.isArray(parsed.devices)) {
      return {
        hostId: parsed.hostId,
        hostKey: typeof parsed.hostKey === "string" ? parsed.hostKey : toBase64Url(randomBytes(32)),
        // Scope is host-owned authority, never device-supplied. Absence is the pre-M3 full-control pairing.
        devices: parsed.devices.map((device) => ({
          ...device,
          scope: normalizeDeviceScope(device?.scope),
          scopeUpdatedAt: Number.isFinite(device?.scopeUpdatedAt) ? device.scopeUpdatedAt : 0,
        })),
        revoked: parsed.revoked && typeof parsed.revoked === "object" ? parsed.revoked : {},
        trust: parsed.trust && typeof parsed.trust === "object" ? parsed.trust : undefined,
      };
    }
  } catch {}
  return { hostId: randomId("h"), hostKey: toBase64Url(randomBytes(32)), devices: [], revoked: {} };
}

const state = loadState();

/** Revocations stay on record this long, so a host that missed one cannot resurrect the device on its next merge. */
const REVOKED_KEPT_MS = 90 * 24 * 60 * 60_000;

/**
 * Another remote host can share this data directory (a dev build beside the installed app, both
 * answering for the same computer). The file is the union of what each of them knows, so writes
 * merge instead of overwrite: devices the other host paired join ours, and a device either host
 * revoked stays revoked — which is why a revocation is a tombstone, not a deletion. Resolves
 * `true` when the devices list changed.
 */
function mergeState() {
  const disk = loadState();
  if (disk.hostId !== state.hostId) return false; // a different install's file — leave its pairings alone
  if (typeof disk.hostKey === "string" && disk.hostKey && disk.hostKey !== state.hostKey) state.hostKey = disk.hostKey;
  if (disk.trust && typeof disk.trust === "object") {
    // Trust material is one bundle: a renewed certificate is meaningful only
    // with the host keypair it certifies. Holes may be filled, and a strictly
    // newer matching bundle wins, but an older sibling never replaces either half.
    if (!state.trust) state.trust = JSON.parse(JSON.stringify(disk.trust));
    else {
      if (!state.trust.anchor && disk.trust.anchor) state.trust.anchor = disk.trust.anchor;
      if (!state.trust.account && disk.trust.account) state.trust.account = disk.trust.account;
      const sameAnchor = state.trust.anchor?.anchorId && disk.trust.anchor?.anchorId === state.trust.anchor.anchorId &&
        (!state.trust.anchor.publicKey || disk.trust.anchor.publicKey === state.trust.anchor.publicKey);
      if (!state.trust.anchorPrivateKey && disk.trust.anchorPrivateKey && sameAnchor) state.trust.anchorPrivateKey = disk.trust.anchorPrivateKey;
      const diskCertificate = disk.trust.hostCertificate;
      const diskPair = disk.trust.hostKeyPair;
      const diskBundle = diskCertificate?.hostPublicKey && diskPair?.publicKey === diskCertificate.hostPublicKey && diskPair.privateKey
        ? { certificate: diskCertificate, keyPair: diskPair }
        : undefined;
      const localCertificate = state.trust.hostCertificate;
      const localPair = state.trust.hostKeyPair;
      const localBundle = localCertificate?.hostPublicKey && localPair?.publicKey === localCertificate.hostPublicKey && localPair.privateKey
        ? { certificate: localCertificate, keyPair: localPair }
        : undefined;
      const version = (certificate) => [Number(certificate?.expiresAt) || 0, Number(certificate?.issuedAt) || 0];
      const newer = (candidate, current) => {
        const [candidateExpiry, candidateIssued] = version(candidate);
        const [currentExpiry, currentIssued] = version(current);
        return candidateExpiry > currentExpiry || (candidateExpiry === currentExpiry && candidateIssued > currentIssued);
      };
      if (diskBundle && (!localBundle || newer(diskBundle.certificate, localBundle.certificate))) {
        state.trust.hostCertificate = diskBundle.certificate;
        state.trust.hostKeyPair = diskBundle.keyPair;
      } else {
        if (!state.trust.hostCertificate && diskCertificate) state.trust.hostCertificate = diskCertificate;
        if (!state.trust.hostKeyPair && diskPair?.publicKey === state.trust.hostCertificate?.hostPublicKey) state.trust.hostKeyPair = diskPair;
      }
    }
  }
  const before = state.devices.length;
  let changed = false;
  for (const [id, at] of Object.entries(disk.revoked)) if (!(id in state.revoked) || state.revoked[id] < at) state.revoked[id] = at;
  for (const device of disk.devices) {
    if (state.revoked[device.id]) continue;
    device.scope = normalizeDeviceScope(device.scope);
    if (!Number.isFinite(device.scopeUpdatedAt)) device.scopeUpdatedAt = 0;
    if (!Number.isFinite(device.keyUpdatedAt)) device.keyUpdatedAt = 0;
    const existing = state.devices.find((entry) => entry.id === device.id);
    if (!existing) {
      state.devices.push(device);
      changed = true;
    } else {
      const deviceKeyVersion = device.keyUpdatedAt || 0;
      const existingKeyVersion = existing.keyUpdatedAt || 0;
      // New rotations carry keyUpdatedAt. For pre-rotation-metadata rows the
      // only ordering information is the record's own seen/created time, but a
      // legacy row must never overwrite a key that explicitly says when it rotated.
      const keyIsNewer = deviceKeyVersion
        ? deviceKeyVersion > existingKeyVersion
        : !existingKeyVersion && (device.lastSeenAt || device.createdAt || 0) > (existing.lastSeenAt || existing.createdAt || 0);
      if (keyIsNewer && device.key && device.key !== existing.key) {
        existing.key = device.key;
        existing.keyUpdatedAt = deviceKeyVersion || device.lastSeenAt || device.createdAt || 0;
        changed = true;
      }
      const deviceSeenVersion = device.lastSeenAt || device.createdAt || 0;
      const existingSeenVersion = existing.lastSeenAt || existing.createdAt || 0;
      if (deviceSeenVersion > existingSeenVersion) {
        if (device.name && device.name !== existing.name) {
          existing.name = device.name;
          changed = true;
        }
        if (device.delegatedPublicKey && device.delegatedPublicKey !== existing.delegatedPublicKey) {
          existing.delegatedPublicKey = device.delegatedPublicKey;
          changed = true;
        }
      } else if (!existing.delegatedPublicKey && device.delegatedPublicKey) {
        existing.delegatedPublicKey = device.delegatedPublicKey;
        changed = true;
      }
      if ((device.lastSeenAt || 0) > (existing.lastSeenAt || 0)) existing.lastSeenAt = device.lastSeenAt;
      if ((device.scopeUpdatedAt || 0) > (existing.scopeUpdatedAt || 0) && device.scope !== existing.scope) {
        existing.scope = device.scope;
        existing.scopeUpdatedAt = device.scopeUpdatedAt;
        changed = true;
      }
    }
  }
  for (const device of state.devices) {
    device.scope = normalizeDeviceScope(device.scope);
    if (!Number.isFinite(device.scopeUpdatedAt)) device.scopeUpdatedAt = 0;
  }
  const cutoff = Date.now() - REVOKED_KEPT_MS;
  state.devices = state.devices.filter((device) => !state.revoked[device.id]);
  for (const id of Object.keys(state.revoked)) if (state.revoked[id] < cutoff) delete state.revoked[id];
  // A tombstone written by a sibling host is an order to drop channels this
  // process already accepted, not only a rule for the next handshake. A device
  // that just asked to forget itself gets one response-frame grace period; its
  // own timer below still closes the channel immediately after that answer.
  for (const session of [...sessions.values()]) {
    if (state.revoked[session.deviceId] && !(session.revokeGraceUntil > Date.now())) endSession(session);
  }
  return changed || state.devices.length !== before;
}

function saveState() {
  try {
    const changed = withStateFileLock(() => {
      const merged = mergeState();
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const temp = `${stateFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, stateFile);
      return merged;
    });
    if (changed) emitDevices();
  } catch (error) {
    emit({ type: "error", message: `Could not save paired devices: ${errorText(error)}` });
  }
}

/**
 * What the desktop app tells this daemon about itself, handed on to devices (`info`): the projects, how
 * agents are set up, and the rules of the session daemon both drive. A device takes these as its own
 * while it is connected, so the two never tell the session daemon different things.
 */
let app = {
  name: config.name || os.hostname().replace(/\.local$/, ""),
  workspaces: [],
  activeWorkspace: undefined,
  agentOverrides: {},
  customAgents: [],
  defaultAgentId: "pi",
  runtimeMode: "full-access",
  archivedSessions: {},
  agentSessionTools: true,
  agentSendScope: "all",
  sessionTreeDepth: 2,
  sessionTreeMax: 8,
  worktreeIsolationDefault: true,
  runInBackground: false,
  meshAutoTrust: true,
};

/** This computer's IPv4 addresses on its local networks, most likely first (excluding Tailscale and VM/Docker/AWDL bridges). */
function lanAddresses() {
  const found = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (IGNORED_LAN_IFACE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4") continue;
      if (entry.address.startsWith("169.254.") || isTailscaleIp(entry.address)) continue;
      // Wi-Fi and Ethernet before other non-excluded interfaces.
      const rank = /^(en|eth|wl|wlan|Wi-Fi|Ethernet)/i.test(name) ? 0 : 1;
      found.push({ rank, address: entry.address });
    }
  }
  found.sort((a, b) => a.rank - b.rank);
  return [...new Set(found.map((entry) => entry.address))];
}

function normalizeCustomEndpoint(value) {
  if (typeof value !== "string") return undefined;
  let trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  if (!/^(https?|wss?):\/\//i.test(trimmed)) {
    const firstColon = trimmed.indexOf(":");
    const lastColon = trimmed.lastIndexOf(":");
    if (!trimmed.startsWith("[") && firstColon !== -1 && firstColon !== lastColon) {
      trimmed = `[${trimmed}]`;
    }
  }
  if (!isAddress(trimmed)) return undefined;
  return trimmed;
}

function formatCustomAddress(endpoint, listenPort) {
  if (!endpoint) return undefined;
  if (/^(https?|wss?):\/\//i.test(endpoint)) return endpoint;
  if (!listenPort) return endpoint;
  if (endpoint.startsWith("[")) {
    return /\]:\d+$/.test(endpoint) ? endpoint : `${endpoint}:${listenPort}`;
  }
  return /:\d+$/.test(endpoint) ? endpoint : `${endpoint}:${listenPort}`;
}

let port = 0;
let customEndpoint = normalizeCustomEndpoint(config.customEndpoint);
let tailscaleState;

function currentTailscale() {
  return tailscaleState ?? buildTailscaleEndpoints(tailscaleIpsFromInterfaces(), port);
}

function endpointsInfo() {
  const lan = port ? lanAddresses().map((address) => `${address}:${port}`) : [];
  const tailscale = currentTailscale();
  return {
    lan,
    tailscale,
    ...(customEndpoint ? { custom: customEndpoint } : {}),
  };
}

const addresses = () => {
  const ep = endpointsInfo();
  const customAddr = formatCustomAddress(ep.custom, port);
  const list = [...ep.lan, ...ep.tailscale.addresses, ...(customAddr ? [customAddr] : [])];
  return [...new Set(list)];
};

const hostRole = () => (config.role === "desktop" || config.role === "headless" ? config.role : standalone ? "headless" : "desktop");
const hostCapabilities = () => ["remote", "mesh", "push", ...(standalone ? ["headless"] : [])];
const hostInfo = () => ({
  id: state.hostId,
  name: app.name,
  platform: process.platform,
  role: hostRole(),
  capabilities: hostCapabilities(),
  addresses: addresses(),
  endpoints: endpointsInfo(),
});

/** Runtime facts the desktop control center shows; `controlPort` exists only for a standalone/headless host. */
const runtimeInfo = () => ({
  pid: process.pid,
  startedAt: processStartedAt,
  standalone,
  mode: standalone ? "headless" : "managed",
  role: hostRole(),
  capabilities: hostCapabilities(),
  listenPort: port,
  controlPort: controlPort || null,
});

let cloudHealth = { healthy: false };
let trustLastSyncAt = 0;
let trustLastError;

function trustStatus() {
  const trust = state.trust;
  const meshDeviceId = meshDelegatedDeviceId(state.hostId);
  return {
    autoMesh: app.meshAutoTrust !== false,
    enrolled: Boolean(trust?.anchor && trust?.hostCertificate),
    account: typeof trust?.account === "string" ? trust.account : undefined,
    accountEmail: typeof trust?.accountEmail === "string" ? trust.accountEmail : undefined,
    anchorId: typeof trust?.anchor?.anchorId === "string" ? trust.anchor.anchorId : undefined,
    certified: Boolean(trust?.hostCertificate),
    meshDeviceId,
    meshGrantReady: Boolean(trust?.hostCertificate && trust?.hostKeyPair?.publicKey),
    ...(trustLastSyncAt ? { lastSyncAt: trustLastSyncAt } : {}),
    ...(trustLastError ? { lastError: trustLastError } : {}),
  };
}

function hostStatusPayload() {
  return {
    type: "host_status",
    hostId: state.hostId,
    name: app.name,
    ...runtimeInfo(),
    cloud: {
      state: cloud.linked ? "online" : cloud.url && cloud.token ? "connecting" : "off",
      ...(cloud.url ? { url: cloud.url } : {}),
      ...cloudHealth,
    },
    trust: trustStatus(),
    at: Date.now(),
  };
}

let lastHostStatusKey = "";
function emitHostStatus(force = false) {
  const payload = hostStatusPayload();
  const { at: _at, ...keyed } = payload;
  const key = JSON.stringify(keyed);
  if (!force && key === lastHostStatusKey) return;
  lastHostStatusKey = key;
  emit(payload);
}

// ── Devices ───────────────────────────────────────────────────────────────────────

/** sid → session: what one running app on one device has open here. */
const sessions = new Map();

const activeDeviceSession = (id) => [...sessions.values()].find((session) => session.deviceId === id && session.reliable.attached);

function devicesPayload() {
  return state.devices.map(({ key: _key, ...device }) => {
    const active = activeDeviceSession(device.id);
    return { ...device, online: Boolean(active), ...(active?.activeRoute ? { activeRoute: active.activeRoute } : {}) };
  });
}

function emitDevices() {
  emit({ type: "devices", devices: devicesPayload() });
}

// ── Mesh control-center projection and local control commands ─────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function inboundComputerDevices() {
  return devicesPayload().filter((device) => device.role === "desktop" || device.role === "headless");
}

/**
 * One control-center row per computer. The daemon's `devices_list` is the
 * outbound mesh view (peers this computer can call); host state also knows
 * inbound computers paired to control this machine. Delegated same-account
 * rows are merged when the stable delegated device id names the same host.
 */
function mergeMeshComputerRows(meshDevices) {
  const inbound = inboundComputerDevices();
  const used = new Set();
  const rows = [];
  for (const device of meshDevices) {
    const self = device?.self === true;
    let match;
    if (!self && device?.id) {
      const delegatedId = meshDelegatedDeviceId(String(device.id));
      match = inbound.find((entry) => !used.has(entry.id) && entry.id === delegatedId);
      if (!match) {
        match = inbound.find(
          (entry) =>
            !used.has(entry.id) &&
            entry.name === device.name &&
            entry.platform === device.platform &&
            (entry.role === device.role || entry.role === "desktop" || entry.role === "headless"),
        );
      }
    }
    if (match) used.add(match.id);
    rows.push({
      ...device,
      direction: self ? "self" : match ? "both" : "outbound",
      meshPeer: !self,
      inbound: Boolean(match),
      ...(match
        ? {
            pairedDeviceId: match.id,
            scope: match.scope || device.scope || CLIENT_SCOPE_FULL_CONTROL,
            inboundOnline: Boolean(match.online),
            ...(match.activeRoute ? { inboundRoute: match.activeRoute } : {}),
          }
        : {}),
    });
  }
  for (const entry of inbound) {
    if (used.has(entry.id)) continue;
    rows.push({
      id: entry.id,
      name: entry.name,
      platform: entry.platform,
      role: entry.role || "desktop",
      online: Boolean(entry.online),
      ...(entry.activeRoute ? { route: entry.activeRoute } : {}),
      scope: entry.scope || CLIENT_SCOPE_FULL_CONTROL,
      addresses: [],
      ...(Number.isFinite(entry.lastSeenAt) ? { lastSeenAt: entry.lastSeenAt } : {}),
      direction: "inbound",
      meshPeer: false,
      inbound: true,
      pairedDeviceId: entry.id,
    });
  }
  rows.sort((a, b) => {
    if (a.direction === "self") return -1;
    if (b.direction === "self") return 1;
    if (Boolean(a.online) !== Boolean(b.online)) return a.online ? -1 : 1;
    return String(a.name || "").localeCompare(String(b.name || ""));
  });
  return rows;
}

function fallbackMeshComputerRows() {
  const peers = loadPeers(dataDir).map((peer) => ({
    id: peer.id,
    name: peer.name,
    platform: peer.platform,
    role: peer.role,
    online: false,
    connectionState: "offline",
    scope: peer.scope || CLIENT_SCOPE_FULL_CONTROL,
    addresses: peer.addresses,
    ...(peer.lastSeenAt ? { lastSeenAt: peer.lastSeenAt } : {}),
  }));
  return mergeMeshComputerRows([
    {
      id: state.hostId,
      name: app.name,
      platform: process.platform,
      role: hostRole(),
      online: true,
      route: "local",
      scope: CLIENT_SCOPE_FULL_CONTROL,
      self: true,
      addresses: addresses(),
    },
    ...peers,
  ]);
}

async function meshComputerReport() {
  try {
    const reply = await daemonControlCall("tool", { name: "devices_list", args: {} }, 6_000);
    const list = Array.isArray(reply.result?.devices) ? reply.result.devices : [];
    return { devices: mergeMeshComputerRows(list) };
  } catch (error) {
    return { devices: fallbackMeshComputerRows(), error: errorText(error) };
  }
}

let meshRefreshRunning = false;
async function refreshMeshDevices() {
  if (meshRefreshRunning) return;
  meshRefreshRunning = true;
  try {
    const report = await meshComputerReport();
    emit({ type: "mesh_devices", devices: report.devices, at: Date.now(), ...(report.error ? { error: report.error } : {}) });
  } finally {
    meshRefreshRunning = false;
  }
}

function meshRequestId(command) {
  return typeof command.requestId === "string" && command.requestId.length <= 96 ? command.requestId : undefined;
}

function emitMeshAction(command, action, ok, extra = {}) {
  emit({ type: "mesh_action", action, ok, ...(meshRequestId(command) ? { requestId: meshRequestId(command) } : {}), ...extra });
}

function peerByReference(ref) {
  const wanted = String(ref ?? "").trim();
  if (!wanted) return undefined;
  const peers = loadPeers(dataDir);
  const byId = peers.find((peer) => peer.id === wanted);
  if (byId) return byId;
  const matches = peers.filter((peer) => peer.name.toLowerCase() === wanted.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

function pairedComputerByReference(ref) {
  const wanted = String(ref ?? "").trim();
  if (!wanted) return undefined;
  return inboundComputerDevices().find((device) => device.id === wanted);
}

async function bestEffortPeerCall(peer, name, args = {}, timeoutMs = 4_500) {
  const client = createMeshClient({ dataDir, role: hostRole(), name: app.name, delegatedSync: false });
  try {
    const work = client.callPeer(peer.id, name, args, timeoutMs).catch(() => undefined);
    await Promise.race([work, sleep(timeoutMs)]);
  } catch {
    // Removal/reconnect is local truth even when the peer is offline.
  } finally {
    try {
      client.stop();
    } catch {}
  }
}

async function strictPeerCall(peer, name, args = {}, timeoutMs = 8_000) {
  const client = createMeshClient({ dataDir, role: hostRole(), name: app.name, delegatedSync: false });
  try {
    return await client.callPeer(peer.id, name, args, timeoutMs);
  } finally {
    try {
      client.stop();
    } catch {}
  }
}

function rememberPeerScope(peer, scope) {
  patchPeer(dataDir, peer.id, (target) => (target.scope === scope ? undefined : { ...target, scope }));
}

async function meshPairCommand(command) {
  try {
    const peer = await pairPeer({
      dataDir,
      input: typeof command.input === "string" ? command.input : "",
      address: typeof command.address === "string" ? command.address : undefined,
      code: typeof command.code === "string" ? command.code : undefined,
      role: hostRole(),
      name: app.name,
    });
    emitMeshAction(command, "pair", true, { device: { id: peer.id, name: peer.name, role: peer.role }, message: `${peer.name} joined the mesh` });
  } catch (error) {
    emitMeshAction(command, "pair", false, { error: errorText(error) });
  }
  void refreshMeshDevices();
}

async function meshRemoveCommand(command) {
  const ref = String(command.deviceId ?? command.device ?? "").trim();
  const pairedRef = typeof command.pairedDeviceId === "string" ? command.pairedDeviceId : "";
  try {
    const peer = peerByReference(ref);
    const paired = pairedComputerByReference(pairedRef || ref);
    if (!peer && !paired) throw new Error(`unknown mesh computer "${ref}"`);
    if (peer) {
      // Best-effort remote tombstone first: the peer forgets this computer's
      // credential even when it later sees the same account delegated chain.
      await bestEffortPeerCall(peer, "device.forget", {}, 4_500);
      removePeer(dataDir, peer.id);
    }
    if (paired) revokeDevice(paired.id);
    emitMeshAction(command, "remove", true, { deviceId: ref, message: "The computer was removed" });
  } catch (error) {
    emitMeshAction(command, "remove", false, { deviceId: ref, error: errorText(error) });
  }
  void refreshMeshDevices();
}

async function meshSetScopeCommand(command) {
  const ref = String(command.deviceId ?? command.device ?? "").trim();
  const scope = command.scope === CLIENT_SCOPE_READ_ONLY ? CLIENT_SCOPE_READ_ONLY : command.scope === CLIENT_SCOPE_FULL_CONTROL ? CLIENT_SCOPE_FULL_CONTROL : "";
  const pairedRef = typeof command.pairedDeviceId === "string" ? command.pairedDeviceId : "";
  try {
    if (!scope) throw new Error(`Unknown device scope "${String(command.scope)}"`);
    const peer = peerByReference(ref);
    const paired = pairedComputerByReference(pairedRef || ref);
    if (!peer && !paired) throw new Error(`unknown mesh computer "${ref}"`);
    if (paired) setDeviceScope(paired.id, scope);
    if (peer) {
      // A full-control peer session may change host-owned scope on the far end;
      // a read-only one cannot widen itself, by design.
      await strictPeerCall(peer, "host.set_scope", { deviceId: peer.deviceId, scope }, 8_000);
      rememberPeerScope(peer, scope);
    }
    emitMeshAction(command, "scope", true, { deviceId: ref, scope, message: scope === CLIENT_SCOPE_READ_ONLY ? "Read-only access" : "Full control" });
  } catch (error) {
    emitMeshAction(command, "scope", false, { deviceId: ref, error: errorText(error) });
  }
  void refreshMeshDevices();
}

async function meshTestCommand(command) {
  const ref = String(command.deviceId ?? command.device ?? "").trim();
  try {
    if (!ref) throw new Error("a mesh computer is needed");
    const reply = await daemonControlCall("tool", { name: "agents_list", args: { device: ref } }, 22_000);
    const count = Array.isArray(reply.result?.agents) ? reply.result.agents.length : 0;
    emitMeshAction(command, "test", true, { deviceId: ref, message: count ? `Connected; ${count} agents available` : "Connected", result: reply.result });
  } catch (error) {
    emitMeshAction(command, "test", false, { deviceId: ref, error: errorText(error) });
  }
  void refreshMeshDevices();
}

const MESH_CONTROL_TOOLS = new Set(["devices_list", "agents_list", "workspaces_list", "sessions_list", "session_read", "session_start", "session_send", "session_stop"]);

async function meshToolCommand(command) {
  const requestId = meshRequestId(command);
  const name = typeof command.name === "string" ? command.name : "";
  const device = typeof command.device === "string" ? command.device.trim() : "";
  try {
    if (!MESH_CONTROL_TOOLS.has(name)) throw new Error(`Unknown mesh tool "${name}"`);
    if (!device) throw new Error("a mesh computer is needed");
    const args = command.args && typeof command.args === "object" && !Array.isArray(command.args) ? command.args : {};
    const reply = await daemonControlCall("tool", { name, args: { ...args, device } }, 35_000);
    if (reply.type === "error") throw new Error(reply.error || "The mesh tool failed");
    emit({ type: "mesh_tool_result", ...(requestId ? { requestId } : {}), ok: true, name, device, result: reply.result });
  } catch (error) {
    emit({ type: "mesh_tool_result", ...(requestId ? { requestId } : {}), ok: false, name, device, error: errorText(error) });
  }
  if (name === "session_start") void refreshMeshDevices();
}

function sshErrorPayload(error) {
  return {
    code: typeof error?.code === "string" ? error.code : "failed",
    message: errorText(error),
    ...(error?.step ? { step: error.step } : {}),
    ...(Array.isArray(error?.steps) ? { steps: error.steps } : {}),
    ...(error?.probe ? { probe: error.probe } : {}),
    ...(error?.pairingLink ? { pairingLink: error.pairingLink } : {}),
  };
}

function sshCommandOptions(command) {
  return {
    target: command.target,
    user: command.user,
    host: command.host,
    port: command.port,
    identityFile: command.identityFile,
    connectTimeout: command.connectTimeout,
    servePort: command.servePort,
    useCloudRelay: command.useCloudRelay !== false,
    cloudUrl: command.cloudUrl,
    cloudToken: command.cloudToken,
    relayInvite: command.relayInvite,
    dataDir,
    localName: app.name,
    localRole: hostRole(),
    onStep: (step) => emit({ type: "ssh_progress", ...(meshRequestId(command) ? { requestId: meshRequestId(command) } : {}), operation: "onboard", step }),
  };
}

async function sshProbeCommand(command) {
  const requestId = meshRequestId(command);
  try {
    const result = await probeSshHost({
      target: command.target,
      user: command.user,
      host: command.host,
      port: command.port,
      identityFile: command.identityFile,
      connectTimeout: command.connectTimeout,
    });
    emit({ type: "ssh_result", ...(requestId ? { requestId } : {}), operation: "probe", ok: true, result });
  } catch (error) {
    emit({ type: "ssh_result", ...(requestId ? { requestId } : {}), operation: "probe", ok: false, error: sshErrorPayload(error) });
  }
}

async function sshOnboardCommand(command) {
  const requestId = meshRequestId(command);
  try {
    const result = await onboardSshHost(sshCommandOptions(command));
    emit({ type: "ssh_result", ...(requestId ? { requestId } : {}), operation: "onboard", ok: true, result });
    void refreshMeshDevices();
  } catch (error) {
    emit({ type: "ssh_result", ...(requestId ? { requestId } : {}), operation: "onboard", ok: false, error: sshErrorPayload(error) });
  }
}

function detachString(value) {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

const clip = (value, max) => detachString(String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max));

function addDevice(intro, route, account, enrollment = {}) {
  mergeState();
  const now = Date.now();
  const requestedId = typeof enrollment.id === "string" && /^[A-Za-z0-9_-]{3,96}$/.test(enrollment.id) ? enrollment.id : undefined;
  if (requestedId && state.revoked[requestedId]) throw new RemoteError("revoked", "This device was revoked on this computer");
  const introRole = intro?.role === "desktop" || intro?.role === "headless" || intro?.role === "mobile" ? intro.role : undefined;
  const enrollmentRole = enrollment.role === "desktop" || enrollment.role === "headless" || enrollment.role === "mobile" ? enrollment.role : undefined;
  // Role is authority, not self-description. A signed delegated grant wins; a
  // manually paired computer role is possible only when this host's local pairing
  // flow explicitly offered it. Everything else is a phone-shaped mobile device.
  const authoritativeRole = enrollmentRole ?? (enrollment.allowComputerRole === true ? introRole : undefined) ?? "mobile";
  let device = requestedId ? state.devices.find((entry) => entry.id === requestedId) : undefined;
  if (device) {
    device.name = clip(intro?.name, 60) || device.name;
    device.platform = clip(intro?.platform, 20) || device.platform;
    device.role = authoritativeRole;
    device.key = toBase64Url(randomBytes(32));
    device.keyUpdatedAt = now;
    device.lastSeenAt = now;
    device.route = route;
    if (account) device.account = account;
  } else {
    device = {
      id: requestedId || randomId("d"),
      name: clip(intro?.name, 60) || "Phone",
      platform: clip(intro?.platform, 20) || "unknown",
      role: authoritativeRole,
      key: toBase64Url(randomBytes(32)),
      keyUpdatedAt: now,
      createdAt: now,
      lastSeenAt: now,
      route,
      scope: enrollment.scope === undefined ? CLIENT_SCOPE_FULL_CONTROL : normalizeDeviceScope(enrollment.scope),
      scopeUpdatedAt: now,
      ...(account ? { account } : {}),
    };
    state.devices.push(device);
  }
  if (typeof enrollment.delegatedPublicKey === "string") device.delegatedPublicKey = enrollment.delegatedPublicKey;
  if (enrollment.delegated === true) device.enrollment = "delegated";
  saveState();
  return device;
}

function revokeDevice(id) {
  state.devices = state.devices.filter((device) => device.id !== id);
  // A tombstone, not a deletion: a host sharing the file must not merge the device back.
  state.revoked[id] = Date.now();
  saveState();
  for (const session of [...sessions.values()]) if (session.deviceId === id) endSession(session);
  emitDevices();
}

function setDeviceScope(id, scope) {
  const device = state.devices.find((entry) => entry.id === id);
  if (!device) throw new RemoteError("unknown_device", "This device is no longer paired");
  if (!CLIENT_SCOPES.includes(scope)) throw new RemoteError("invalid", `Unknown device scope "${String(scope)}"`);
  if (device.scope === scope) return;
  device.scope = scope;
  device.scopeUpdatedAt = Date.now();
  saveState();
  emitDevices();
  const effectiveScope = device.scope;
  // Scope is fixed when the daemon control channel says hello. Retire only this device's
  // daemon links so the app's normal reconnect starts the replacement with the new scope;
  // the session daemon and the agent processes it owns are not touched.
  for (const session of sessions.values()) {
    if (session.deviceId !== id) continue;
    for (const [pid, proc] of session.procs) {
      if (proc.kind === "daemon" || (effectiveScope !== CLIENT_SCOPE_FULL_CONTROL && proc.kind === "agent")) {
        // Keep the entry until `close` confirms the process is really gone: a read-only
        // device must not inherit an untracked writer if SIGTERM is ignored or delayed.
        killProc(proc);
      }
    }
  }
}

// ── Pairing codes and approvals ───────────────────────────────────────────────────

/** The one code on offer: `{ code, expiresAt, failures, burned, timer }` — failures are per peer, so a stranger guessing cannot spend the owner's code for them. */
let pairing;

function cancelPairing(announce = true) {
  if (!pairing) return;
  clearTimeout(pairing.timer);
  pairing = undefined;
  if (announce) emit({ type: "pairing", code: null });
}

function pairingPayload() {
  if (!pairing) return undefined;
  return {
    type: "pairing",
    code: pairing.code,
    expiresAt: pairing.expiresAt,
    link: buildPairingLink({
      hostId: state.hostId,
      name: app.name,
      addresses: addresses(),
      code: pairing.code,
      relay: cloud.linked ? cloud.url : undefined,
      relayInvite: cloud.linked ? pairing.relayInvite : undefined,
      universalBaseUrl: cloud.linked && /^https:\/\//i.test(cloud.url) ? cloud.url : undefined,
    }),
  };
}

function emitPairing() {
  const payload = pairingPayload();
  if (payload) emit(payload);
}

function startPairing(options = {}) {
  cancelPairing(false);
  // A fixed code is for tests only: a real one is random, every time.
  const code = process.env.PIPI_REMOTE_TEST_CODE || createPairingCode();
  const relayInvite = typeof options?.relayInvite === "string" && RELAY_INVITE_RE.test(options.relayInvite) ? options.relayInvite : undefined;
  pairing = { code, relayInvite, allowComputerRole: options?.allowComputerRole === true, expiresAt: Date.now() + PAIRING_TTL_MS, failures: new Map(), burned: new Set(), timer: setTimeout(() => cancelPairing(), PAIRING_TTL_MS) };
  emitPairing();
}

/** requestId → `{ decide }`: devices waiting for the person at this computer. */
const approvals = new Map();
/** Who a pending approval is about → its requestId, so a repeat request supersedes rather than stacks. */
const requestPeers = new Map();

// ── Sessions: what a device has open ──────────────────────────────────────────────

function createSession(device) {
  // One app runs per device: what an earlier run of it left open has no one to return to. Only a
  // session with no channel is ended here, though — one still attached answers to its keepalive;
  // a phone that went away without closing falls silent and ends itself on the watchdog and grace.
  for (const other of [...sessions.values()]) if (other.deviceId === device.id && !other.reliable.attached) endSession(other);
  const session = { sid: randomId("s", 12), deviceId: device.id, reliable: new ReliableSession(), procs: new Map(), graceTimer: undefined };
  session.reliable.onMessage = (message) => handleMessage(session, message);
  session.reliable.onOverflow = () => endSession(session);
  session.reliable.onDetach = () => {
    touchDevice(device.id);
    clearTimeout(session.graceTimer);
    session.graceTimer = setTimeout(() => endSession(session), DETACHED_GRACE_MS);
    emitDevices();
  };
  sessions.set(session.sid, session);
  // The monitor doubles as the lightweight cross-host summary/push feed: a pooled
  // background phone connection must not have to start a daemon job itself first.
  ensureDaemonMonitor();
  return session;
}

function endSession(session) {
  if (!sessions.delete(session.sid)) return;
  if (sessions.size === 0) clearPersonaAvatarCache();
  clearTimeout(session.graceTimer);
  for (const proc of session.procs.values()) killProc(proc);
  session.procs.clear();
  session.reliable.onDetach = () => {};
  session.reliable.detach();
  emitDevices();
}

function touchDevice(id) {
  const device = state.devices.find((entry) => entry.id === id);
  if (!device) return;
  device.lastSeenAt = Date.now();
  saveState();
}

// ── Processes a device runs here ──────────────────────────────────────────────────

function killProc(proc) {
  // Retiring is synchronous write revocation: even if the child ignores or delays
  // SIGTERM, no already-queued frame can keep writing through its old authority.
  proc.retiring = true;
  try {
    proc.kill();
  } catch {}
}

function deviceScope(session) {
  const device = state.devices.find((entry) => entry.id === session?.deviceId);
  // A session without its device record is already an inconsistent state: fail closed.
  if (!device) return CLIENT_SCOPE_READ_ONLY;
  return normalizeDeviceScope(device.scope);
}

/** Host-owned write authority: a read-only device may inspect, never mutate this computer. */
function requireFullControl(session) {
  if (deviceScope(session) !== CLIENT_SCOPE_FULL_CONTROL) throw new RemoteError("forbidden", "This device is read-only");
}

// ── The local session daemon: mesh RPC and offline-push triggers ────────────────

let daemonControlChannel;
let daemonControlPromise;
let daemonControlSeq = 0;
let daemonControlHello;
const daemonControlPending = new Map();
/** Session state the monitor has already accounted for; the initial hello is a baseline, never a push storm. */
const daemonSessions = new Map();
let daemonMonitorErrorAt = 0;

function resetDaemonControl() {
  const channel = daemonControlChannel;
  const waitingHello = daemonControlHello;
  daemonControlChannel = undefined;
  daemonControlPromise = undefined;
  daemonControlHello = undefined;
  waitingHello?.reject(new Error("pipi daemon disconnected"));
  for (const pending of daemonControlPending.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error("pipi daemon disconnected"));
  }
  daemonControlPending.clear();
  if (channel) {
    try {
      channel.close();
    } catch {}
  }
}

function handleDaemonControlMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (typeof msg.id === "string" && daemonControlPending.has(msg.id)) {
    const pending = daemonControlPending.get(msg.id);
    daemonControlPending.delete(msg.id);
    clearTimeout(pending.timer);
    pending.resolve(msg);
    return;
  }
  if (msg.type === "hello") {
    daemonSessions.clear();
    for (const session of Array.isArray(msg.sessions) ? msg.sessions : []) {
      if (session?.id) daemonSessions.set(session.id, session);
    }
    const waitingHello = daemonControlHello;
    daemonControlHello = undefined;
    waitingHello?.resolve();
    return;
  }
  if (msg.type === "session" && msg.session?.id) {
    trackDaemonSession(msg.session);
    return;
  }
  if (msg.type === "session_removed" && typeof msg.sessionId === "string") {
    const removedSession = daemonSessions.get(msg.sessionId);
    daemonSessions.delete(msg.sessionId);
    broadcastSessionSummary(msg.sessionId, true);
    if (removedSession?.parentId) {
      const parent = daemonSessions.get(removedSession.parentId);
      if (parent?.persona === true) broadcastSessionSummary(parent);
    }
  }
}

async function ensureDaemonControl() {
  // The daemon inherits this when it is spawned, letting its mesh identity match
  // the service that owns it (`pipi serve` is headless; a desktop bridge is not).
  process.env.PIPI_MESH_ROLE ||= hostRole();
  if (daemonControlChannel && !daemonControlChannel.conn.destroyed) return daemonControlChannel;
  if (daemonControlPromise) return daemonControlPromise;
  daemonControlPromise = (async () => {
    const channel = await connectDaemon({ home: path.join(dataDir, "daemon"), kind: "cli", syncEvents: true, timeoutMs: 10_000 });
    daemonControlChannel = channel;
    channel.onLine(handleDaemonControlMessage);
    let helloTimer;
    const hello = new Promise((resolve, reject) => {
      const waiting = { resolve, reject };
      daemonControlHello = waiting;
      helloTimer = setTimeout(() => {
        if (daemonControlHello === waiting) daemonControlHello = undefined;
        reject(new Error("pipi daemon did not answer"));
      }, 4_000);
      helloTimer.unref?.();
    });
    channel.conn.on("close", () => {
      if (daemonControlChannel === channel) resetDaemonControl();
    });
    channel.conn.on("error", () => {});
    try {
      await hello;
    } catch (error) {
      clearTimeout(helloTimer);
      if (daemonControlChannel === channel) resetDaemonControl();
      else {
        try {
          channel.close();
        } catch {}
      }
      throw error;
    }
    clearTimeout(helloTimer);
    return channel;
  })().finally(() => {
    // Keep the resolved channel reference; clear only the startup promise so reconnects serialize.
    daemonControlPromise = undefined;
  });
  return daemonControlPromise;
}

function ensureDaemonMonitor() {
  if (process.env.PIPI_REMOTE_DISABLE_PUSH === "1") return;
  void ensureDaemonControl().catch((error) => {
    const nowMs = Date.now();
    if (nowMs - daemonMonitorErrorAt > 30_000) {
      daemonMonitorErrorAt = nowMs;
      emit({ type: "error", message: `Could not watch the session daemon: ${errorText(error)}` });
    }
  });
}

async function daemonControlCall(type, payload = {}, timeoutMs = 20_000) {
  const channel = await ensureDaemonControl();
  const id = `rh_${++daemonControlSeq}_${Date.now().toString(36)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      daemonControlPending.delete(id);
      reject(new Error(`pipi daemon did not answer "${type}"`));
    }, timeoutMs);
    timer.unref?.();
    daemonControlPending.set(id, { resolve, reject, timer });
    channel.send({ id, type, ...payload });
  });
}

/** How often the same session+kind may wake the same offline device. */
const PUSH_THROTTLE_MS = Number(process.env.PIPI_REMOTE_PUSH_THROTTLE_MS) || 60_000;
const pushSentAt = new Map();

const LAST_PREVIEW_MAX_CHARS = 120;

function summaryStatus(status) {
  if (status === "blocked" || status === "working" || status === "failed") return status;
  if (status === "interrupted") return "failed";
  return "idle";
}

function clipPreview(value, max = LAST_PREVIEW_MAX_CHARS) {
  const cleaned = String(value ?? "")
    .replace(/<pipi-(?:persona|message|event)\b[^>]*>[\s\S]*?<\/pipi-(?:persona|message|event)>/gi, " ")
    .replace(/<(?:no-reply|pipi-noop)\s*\/>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return detachString(cleaned.length > max ? `${cleaned.slice(0, Math.max(1, max - 1)).trimEnd()}…` : cleaned);
}

function avatarHashFor(avatarPath) {
  if (typeof avatarPath !== "string" || !avatarPath) return undefined;
  return crypto.createHash("sha256").update(avatarPath).digest("hex").slice(0, 12);
}

function personaSubtasksFor(sessionId) {
  let activeSubtasks = 0;
  let blockedSubtasks = 0;
  let failedSubtasks = 0;
  let subtaskUnread = 0;
  let blockedPromptSummary;
  for (const child of daemonSessions.values()) {
    if (!child || child.parentId !== sessionId) continue;
    const childStatus = summaryStatus(child.status);
    if (childStatus === "blocked") {
      blockedSubtasks++;
      if (!blockedPromptSummary) blockedPromptSummary = clip(child.activity || "Approval is needed", 180);
    } else if (childStatus === "failed") {
      failedSubtasks++;
    } else if (childStatus === "working" || child.starting === true) {
      activeSubtasks++;
    }
    subtaskUnread += Math.max(0, Math.floor(Number(child.unreadCount) || 0));
  }
  return { activeSubtasks, blockedSubtasks, failedSubtasks, subtaskUnread, blockedPromptSummary };
}

/** Metadata-only session projection for pooled background hosts; no transcript rows ever ride it. */
function sessionSummary(info) {
  const sessionId = String(info?.id ?? "");
  const status = summaryStatus(info?.status);
  const unreadCount = Math.max(0, Math.floor(Number(info?.unreadCount) || 0));
  const isPersona = info?.persona === true;
  const subtasks = isPersona && sessionId ? personaSubtasksFor(sessionId) : undefined;
  const avatar = isPersona && typeof info?.avatar === "string" && info.avatar ? info.avatar : undefined;
  const coat = isPersona && typeof info?.coat === "string" && info.coat ? info.coat : undefined;
  const description = isPersona && typeof info?.description === "string" && info.description.trim() ? clip(info.description.trim(), 160) : undefined;
  const lastPreview = isPersona && typeof info?.lastPreview === "string" ? clipPreview(info.lastPreview, LAST_PREVIEW_MAX_CHARS) : undefined;
  const pendingPromptSummary =
    status === "blocked"
      ? clip(info?.activity || "Approval is needed", 180)
      : status === "failed" && info?.error
        ? clip(info.error, 180)
        : subtasks?.blockedPromptSummary;
  return {
    sessionId,
    title: clip(info?.title || "New session", 160),
    cwd: typeof info?.cwd === "string" ? info.cwd : "",
    agentId: typeof info?.agentId === "string" ? info.agentId : "pi",
    status,
    unreadCount,
    lastActive: Number(info?.lastActive) || 0,
    persona: isPersona,
    ...(isPersona ? { personaId: String(info?.personaId || "default") } : info?.personaId ? { personaId: String(info.personaId) } : {}),
    ...(info?.parentId ? { parentId: String(info.parentId) } : {}),
    ...(pendingPromptSummary ? { pendingPromptSummary } : {}),
    ...(isPersona
      ? {
          ...(coat ? { coat } : {}),
          ...(avatar ? { avatar, hasAvatar: true, avatarHash: avatarHashFor(avatar) } : { hasAvatar: false }),
          ...(description ? { description } : {}),
          ...(lastPreview ? { lastPreview } : {}),
          activeSubtasks: subtasks.activeSubtasks,
          blockedSubtasks: subtasks.blockedSubtasks,
          failedSubtasks: subtasks.failedSubtasks,
          totalUnread: unreadCount + subtasks.subtaskUnread,
        }
      : {}),
  };
}

function sessionSummaries() {
  return [...daemonSessions.values()].map(sessionSummary).filter((entry) => entry.sessionId);
}

function broadcastSessionSummary(info, removed = false) {
  const summary = removed ? { sessionId: String(info) } : sessionSummary(info);
  if (!summary.sessionId) return;
  for (const session of sessions.values()) {
    if (!session.reliable.attached) continue;
    session.reliable.send({ op: "session_summary", session: summary, removed, at: Date.now() });
  }
}

function trackDaemonSession(info) {
  const previous = daemonSessions.get(info.id);
  daemonSessions.set(info.id, info);
  broadcastSessionSummary(info);
  const parentId = info.parentId || previous?.parentId;
  if (parentId) {
    const parent = daemonSessions.get(parentId);
    if (parent?.persona === true) broadcastSessionSummary(parent);
  }
  let kind;
  if (!previous) {
    // A detached/headless session can reach blocked or failed before the first
    // working-state event is delivered. The hello baseline above is the only
    // state treated as history; a newly appearing alert is still an alert.
    if (info.status === "blocked") kind = "blocked";
    else if (info.status === "failed") kind = "failed";
  } else if (info.status === "blocked" && previous.status !== "blocked") kind = "blocked";
  else if (info.status === "failed" && previous.status !== "failed") kind = "failed";
  else if (info.status === "idle" && Number(info.unreadCount || 0) > Number(previous.unreadCount || 0)) kind = "done";
  if (kind) void sendOfflinePushes(info, kind).catch(() => undefined);
}

function requestHttp(url, { method = "GET", headers, body, signal, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (error) {
      reject(error);
      return;
    }
    const transport = target.protocol === "https:" ? https : target.protocol === "http:" ? http : undefined;
    if (!transport) {
      reject(new Error(`Unsupported URL protocol "${target.protocol}"`));
      return;
    }
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const req = transport.request(target, { method, headers }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        total += chunk.length;
        if (total > 8 * 1024 * 1024) {
          req.destroy(new Error("response is too large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", fail);
      res.on("end", () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks, total).toString("utf8");
        const status = res.statusCode || 0;
        resolve({
          status,
          ok: status >= 200 && status < 300,
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    req.on("error", fail);
    const abort = () => req.destroy(new Error("The operation was aborted"));
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", abort));
    if (timeoutMs) {
      req.setTimeout(timeoutMs, () => req.destroy(new Error("The operation timed out")));
    }
    req.end(body);
  });
}

async function postJson(url, body) {
  const response = await requestHttp(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`push relay answered ${response.status}`);
  return response.json().catch(() => ({}));
}

/**
 * Encrypts a small session-state notice for every paired phone that is not
// attached now. Desktop/headless mesh peers are machines with their own daemon
// and deliberately do not receive APNs pushes. The relay sees only ciphertext;
// dedupe is host-local and intentionally conservative.
 */
async function sendOfflinePushes(info, kind) {
  if (!cloud.url || !cloud.linked) return;
  const nowMs = Date.now();
  const targets = state.devices.filter((device) => {
    if (device.role === "desktop" || device.role === "headless") return false;
    if (activeDeviceSession(device.id)) return false;
    return typeof device.key === "string" && device.key.length >= 32;
  });
  for (const device of targets) {
    const throttleKey = `${device.id}:${info.id}:${kind}`;
    if (nowMs - (pushSentAt.get(throttleKey) || 0) < PUSH_THROTTLE_MS) continue;
    pushSentAt.set(throttleKey, nowMs);
    try {
      const ciphertext = await sealPushPayload(device.key, {
        kind: kind === "blocked" ? "approval" : kind === "done" ? "finished" : kind,
        hostId: state.hostId,
        hostName: app.name,
        sessionId: info.id,
        title: info.title || "Session",
        at: Number(info.lastActive) || nowMs,
      });
      await postJson(`${cloud.url}/v1/push/send`, {
        hostId: state.hostId,
        hostKey: state.hostKey,
        targetDeviceId: device.id,
        encryptedPayload: ciphertext,
        collapseId: `${state.hostId}:${info.id}`,
        threadId: state.hostId,
        priority: kind === "blocked" ? 10 : 5,
      });
    } catch {
      // Push is best-effort by design: relay/APNs/device-registration failures must not affect the session.
    }
  }
}

/** Tools another computer may ask this host's daemon to run. */
const MESH_READ_ONLY_TOOLS = new Set(["agents_list", "workspaces_list", "sessions_list", "session_read", "devices_list"]);
const MESH_WRITE_TOOLS = new Set(["session_start", "session_send", "session_stop"]);

async function forwardDaemonTool(args, session) {
  const device = state.devices.find((entry) => entry.id === session?.deviceId);
  if (!device || (device.role !== "desktop" && device.role !== "headless")) throw new RemoteError("forbidden", "Only a paired computer may use daemon tools");
  const name = typeof args?.name === "string" ? args.name : "";
  if (!MESH_READ_ONLY_TOOLS.has(name) && !MESH_WRITE_TOOLS.has(name)) throw new RemoteError("unknown_call", `Unknown daemon tool "${name}"`);
  const controlMsg = { type: "tool", name, args: args?.args ?? {} };
  if (!controlOpAllowed(deviceScope(session), controlMsg)) throw new RemoteError("forbidden", controlScopeErrorMessage(controlMsg));
  const reply = await daemonControlCall("tool", { name, args: args?.args ?? {} });
  if (reply.type === "error") throw new RemoteError("failed", reply.error || "The daemon tool failed");
  return reply.result;
}

/** The command line of an agent process, as `pi/sidecar.ts` builds it for the desktop app. */
function commandFor(kind, options, session) {
  if (kind !== "agent") throw new RemoteError("invalid", `Unknown process kind "${kind}"`);
  // A direct agent is a write-capable process of its own, outside the session daemon's RPC gate.
  requireFullControl(session);
  const cwd = String(options?.cwd ?? "");
  if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new RemoteError("no_folder", `The folder no longer exists: ${cwd}`);
  const agentId = String(options.agentId ?? "pi");
  // What runs is decided here, not on the wire: the binary and its flags come from the computer's
  // own configuration — the roster and per-agent overrides the app pushed — never what a device claims.
  const override = app.agentOverrides?.[agentId] ?? {};
  const customAgent = app.customAgents?.find((entry) => entry.id === agentId || entry.id === options.customAgent?.id);
  if (options.customAgent && !customAgent) throw new RemoteError("unknown_agent", `"${String(options.customAgent.id ?? agentId)}" is not a configured agent`);
  const driver = customAgent ? "acp" : (options.driver ?? (agentId === "pi" ? "pi" : agentId));
  const shared = { runtimeMode: options.runtimeMode ?? "full-access", binaryPath: override.binaryPath, extraArgs: override.extraArgs };
  if (driver === "pi") return { script: "launch-pi.mjs", args: [JSON.stringify(shared)], cwd };
  return { script: "external-agent.mjs", args: [JSON.stringify({ cwd, agentId, driver, customAgent, ...shared })], cwd };
}

function createProcessIO(session, pid, proc) {
  const send = (record) => session.reliable.send(record);
  // An agent streams a record per token: coalesce over a short 16ms frame window (flushing early
  // past 16 KiB or on exit) to keep mobile radio wakeups and AES-GCM frame churn low.
  const flush = () => {
    if (proc.flush) {
      clearTimeout(proc.flush);
      proc.flush = undefined;
    }
    for (const stream of ["stdout", "stderr"]) {
      const data = proc.pending[stream];
      if (!data) continue;
      proc.pending[stream] = "";
      send({ op: stream, pid, data });
    }
  };
  let exited = false;
  return {
    send,
    write(stream, chunk) {
      if (exited) return;
      const data = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!data) return;
      proc.pending[stream] += data;
      if (proc.pending.stdout.length + proc.pending.stderr.length >= STREAM_FLUSH_BYTES) {
        flush();
      } else if (!proc.flush) {
        proc.flush = setTimeout(flush, STREAM_COALESCE_MS);
        proc.flush.unref?.();
      }
    },
    finish(exit) {
      if (exited) return;
      exited = true;
      flush();
      if (session.procs.get(pid) === proc) session.procs.delete(pid);
      send({ op: "exit", pid, ...exit });
    },
  };
}

function createDaemonProcessBridge({ home, clientScope, onStdout, onStderr, onExit }) {
  let conn;
  let killed = false;
  let inputEnded = false;
  let endsAtLineBreak = true;
  let finalBreakWritten = false;
  let orderly = false;
  let pendingWrites = 0;
  let exitReported = false;
  let orderlyCloseTimer;
  const abortConnect = new AbortController();
  const queuedInput = [];

  const reportExit = (exit) => {
    if (exitReported) return;
    exitReported = true;
    onExit(exit);
  };
  const closeConn = () => {
    if (conn && !conn.destroyed) conn.destroy();
  };
  const closeConnOrderly = () => {
    if (!conn || conn.destroyed) return;
    conn.end();
    orderlyCloseTimer = setTimeout(() => closeConn(), 1_000);
    orderlyCloseTimer.unref?.();
  };
  const finishInputIfFlushed = () => {
    if (!inputEnded || pendingWrites > 0 || orderly || killed || !conn || conn.destroyed) return;
    orderly = true;
    closeConnOrderly();
  };
  const writeConn = (chunk) => {
    if (!conn || conn.destroyed || killed || !chunk.length) return;
    pendingWrites++;
    conn.write(chunk, () => {
      pendingWrites--;
      finishInputIfFlushed();
    });
  };
  const appendFinalLineBreak = () => {
    if (!inputEnded || endsAtLineBreak || finalBreakWritten || killed || !conn || conn.destroyed) return;
    finalBreakWritten = true;
    writeConn(Buffer.from([0x0a]));
  };
  const flushQueuedInput = () => {
    for (const chunk of queuedInput.splice(0)) writeConn(chunk);
    appendFinalLineBreak();
    finishInputIfFlushed();
  };

  const start = async () => {
    let channel;
    try {
      channel = await connectDaemon({ home, kind: "device", timeoutMs: 15_000, clientScope, syncEvents: true, raw: true, signal: abortConnect.signal });
    } catch (error) {
      if (killed) return;
      onStderr(`daemon-link: ${error instanceof Error ? error.message : error}\n`);
      reportExit({ code: 1, signal: null });
      return;
    }
    if (killed) {
      channel.close();
      return;
    }
    conn = channel.conn;
    if (!conn || conn.destroyed || conn.closed) {
      reportExit({ code: 1, signal: null });
      return;
    }

    const decoder = new StringDecoder("utf8");
    const writeBytes = (chunk) => {
      const text = decoder.write(chunk);
      if (text) onStdout(text);
    };
    if (channel.staleDaemon) {
      onStdout(
        `${JSON.stringify({
          type: "link",
          staleDaemon: true,
          daemonFingerprint: channel.daemonFingerprint,
          expectedFingerprint: channel.expectedFingerprint,
        })}\n`,
      );
    }
    for (const chunk of channel.replayChunks ?? []) writeBytes(chunk);
    conn.on("data", writeBytes);
    conn.on("close", () => {
      clearTimeout(orderlyCloseTimer);
      if (killed) return;
      const tail = decoder.end();
      if (tail) onStdout(tail);
      reportExit({ code: orderly ? 0 : 1, signal: null });
    });
    conn.on("error", () => {
      if (killed) return;
      closeConn();
      reportExit({ code: 1, signal: null });
    });
    conn.resume();
    flushQueuedInput();
  };
  void start();

  return {
    write(data) {
      if (killed || inputEnded) return;
      const chunk = Buffer.from(data, "utf8");
      if (!chunk.length) return;
      endsAtLineBreak = chunk[chunk.length - 1] === 0x0a;
      if (!conn) queuedInput.push(chunk);
      else writeConn(chunk);
    },
    end() {
      if (killed || inputEnded) return;
      inputEnded = true;
      appendFinalLineBreak();
      finishInputIfFlushed();
    },
    kill(signal = "SIGTERM") {
      if (killed) return;
      killed = true;
      abortConnect.abort();
      queuedInput.length = 0;
      clearTimeout(orderlyCloseTimer);
      closeConn();
      queueMicrotask(() => reportExit({ code: null, signal }));
    },
  };
}

function spawnDaemonProc(session, message) {
  const pid = message.pid;
  const proc = { kind: "daemon", pending: { stdout: "", stderr: "" }, flush: undefined };
  session.procs.set(pid, proc);
  const io = createProcessIO(session, pid, proc);
  // The bridge joins the session daemon with device authority, not the computer's (`kind` in `pipi-daemon.mjs`).
  // Its read-only/full-control scope is host-owned state and is passed only as a launch property — the phone cannot widen itself.
  const bridge = createDaemonProcessBridge({
    home: path.join(dataDir, "daemon"),
    clientScope: deviceScope(session),
    onStdout: (data) => io.write("stdout", data),
    onStderr: (data) => io.write("stderr", data),
    onExit: (exit) => io.finish(exit),
  });
  proc.writeStdin = (data) => bridge.write(data);
  proc.endStdin = () => bridge.end();
  proc.kill = (signal) => bridge.kill(signal);
  // A device daemon link means sessions can change state now; the host monitor is
  // what turns blocked/failed/unread transitions into offline E2EE pushes.
  ensureDaemonMonitor();
  io.send({ op: "spawned", pid });
}

function spawnChildProc(session, message) {
  const pid = message.pid;
  const send = (record) => session.reliable.send(record);
  let command;
  try {
    command = commandFor(message.kind, message.options, session);
  } catch (error) {
    send({ op: "exit", pid, error: errorText(error), reason: errorReason(error) });
    return;
  }
  // Tests stand a scripted agent in for the real launchers.
  const script = process.env.PIPI_REMOTE_TEST_AGENT || path.join(__dirname, command.script);
  let child;
  try {
    child = spawn(process.execPath, [script, ...command.args], { cwd: command.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (error) {
    send({ op: "exit", pid, error: errorText(error), reason: "spawn_failed" });
    return;
  }
  const proc = { child, kind: message.kind, pending: { stdout: "", stderr: "" }, flush: undefined };
  session.procs.set(pid, proc);
  const io = createProcessIO(session, pid, proc);
  proc.writeStdin = (data) => {
    if (child.stdin.destroyed) return;
    try {
      child.stdin.write(data);
    } catch {}
  };
  proc.endStdin = () => {
    if (child.stdin.destroyed) return;
    try {
      child.stdin.end();
    } catch {}
  };
  proc.kill = (signal = "SIGTERM") => {
    try {
      child.stdin?.destroy();
    } catch {}
    try {
      child.kill(signal);
    } catch {}
  };
  for (const stream of ["stdout", "stderr"]) {
    child[stream].setEncoding("utf8");
    child[stream].on("data", (chunk) => io.write(stream, chunk));
  }
  child.stdin.on("error", () => {});
  // The device waits for this before it calls the process started.
  child.on("spawn", () => io.send({ op: "spawned", pid }));
  child.on("error", (error) => io.finish({ error: errorText(error), reason: errorReason(error) === "failed" ? "spawn_failed" : errorReason(error) }));
  // `close`, not `exit`: the last of stdout has been read by then.
  child.on("close", (code, signal) => io.finish({ code, signal }));
}

function spawnProc(session, message) {
  const pid = message.pid;
  const send = (record) => session.reliable.send(record);
  if (typeof pid !== "number" || session.procs.has(pid)) {
    // A silent return leaves the device waiting on a `spawned` that never comes.
    if (session.procs.has(pid)) send({ op: "exit", pid, error: `A process numbered ${pid} is already running`, reason: "invalid" });
    return;
  }
  if (session.procs.size >= MAX_SESSION_PROCS) {
    send({ op: "exit", pid, error: `This session already runs ${MAX_SESSION_PROCS} processes`, reason: "cap" });
    return;
  }
  if (message.kind === "daemon") {
    spawnDaemonProc(session, message);
    return;
  }
  spawnChildProc(session, message);
}

// ── Calls a device makes ──────────────────────────────────────────────────────────

function runHelper(script, args) {
  if (!HELPERS.has(script)) return Promise.reject(new RemoteError("forbidden", `Unknown helper "${script}"`));
  const list = Array.isArray(args) ? args.map(String) : [];
  const actions = HELPERS.get(script);
  if (actions && !actions.has(list[0])) return Promise.reject(new RemoteError("forbidden", `A device may not run "${script}" with "${list[0] ?? ""}"`));
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(__dirname, script), ...list], { timeout: 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      // `killed` is the timeout; a non-zero exit is the helper's own complaint (its stderr says what).
      if (error) reject(new RemoteError(error.killed ? "timeout" : "helper_failed", String(stderr).trim() || errorText(error)));
      else resolve(stdout);
    });
  });
}

const authFile = () => path.join(agentDirPath(), "auth.json");

/** `auth.json` as Pi documents it (`pi/credentials.ts` is the desktop's reader of the same file). */
async function readAuth() {
  try {
    const parsed = JSON.parse(await fsp.readFile(authFile(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

async function writeAuth(auth) {
  await fsp.mkdir(agentDirPath(), { recursive: true });
  await fsp.writeFile(authFile(), `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") await fsp.chmod(authFile(), 0o600).catch(() => undefined);
}

const CASE_FOLDED_FILESYSTEM = process.platform === "darwin" || process.platform === "win32";
const comparePath = (value) => (CASE_FOLDED_FILESYSTEM ? value.toLowerCase() : value);

function pathInside(root, target) {
  const relative = path.relative(comparePath(root), comparePath(target));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function canonicalExistingPath(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return undefined;
  }
}

/** Canonical path of a live session file, or undefined when a link or escape makes it ineligible. */
function sessionFileTarget(file) {
  if (typeof file !== "string" || !file.endsWith(".jsonl")) return undefined;
  const resolved = path.resolve(file);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return undefined;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
  const target = canonicalExistingPath(resolved);
  if (!target || !target.endsWith(".jsonl")) return undefined;
  // Pi keeps `<agent-dir>/sessions/<cwd-slug>/*.jsonl`; the bridge keeps
  // `<pipi-home>/external-sessions/…` (and legacy `<agent-dir>/pipi-external-sessions/…`).
  // All move to PI_CODING_AGENT_SESSION_DIR when it is set. Nothing else is the device's.
  const roots = [
    ...new Set([
      process.env.PI_CODING_AGENT_SESSION_DIR || path.join(agentDirPath(), "sessions"),
      externalSessionsBase(),
      legacyExternalSessionsBase(),
    ]),
  ];
  const inside = roots.some((root) => {
    const realRoot = canonicalExistingPath(path.resolve(root));
    return realRoot && pathInside(realRoot, target);
  });
  return inside ? target : undefined;
}

/** Whether `file` is a session file where agents keep them: the only files a device may delete. */
function isSessionFile(file) {
  return Boolean(sessionFileTarget(file));
}

const SESSION_FILE_MAX_BYTES = 64 * 1024 * 1024;
const SESSION_FILE_READ_CHUNK_MIN_BYTES = 4 * 1024;
const SESSION_FILE_READ_CHUNK_MAX_BYTES = 256 * 1024;

function sameInode(one, two) {
  if (one.dev !== two.dev) return false;
  if (one.ino && two.ino) return one.ino === two.ino;
  return true;
}

async function readSessionFile(file) {
  const target = sessionFileTarget(file);
  if (!target) throw new RemoteError("forbidden", "Not a session file");
  const before = await fsp.lstat(target).catch(() => undefined);
  if (!before?.isFile() || before.isSymbolicLink()) throw new RemoteError("forbidden", "Not a session file");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fsp.open(target, flags).catch((error) => {
    if (error?.code === "ELOOP") throw new RemoteError("forbidden", "Not a session file");
    throw error;
  });
  try {
    const stat = await handle.stat();
    const after = await fsp.lstat(target).catch(() => undefined);
    if (!stat.isFile() || stat.size > SESSION_FILE_MAX_BYTES || !after?.isFile() || after.isSymbolicLink() || !sameInode(before, stat) || !sameInode(after, stat)) {
      throw new RemoteError(stat.size > SESSION_FILE_MAX_BYTES ? "too_large" : "forbidden", stat.size > SESSION_FILE_MAX_BYTES ? "Session files over 64 MiB cannot be read on a phone" : "Not a session file");
    }
    const chunkSize = Math.min(SESSION_FILE_READ_CHUNK_MAX_BYTES, Math.max(SESSION_FILE_READ_CHUNK_MIN_BYTES, stat.size + 1));
    const chunks = [];
    let total = 0;
    while (total <= SESSION_FILE_MAX_BYTES) {
      const length = Math.min(chunkSize, SESSION_FILE_MAX_BYTES + 1 - total);
      const chunk = Buffer.alloc(length);
      let bytesInChunk = 0;
      while (bytesInChunk < length) {
        const { bytesRead } = await handle.read(chunk, bytesInChunk, length - bytesInChunk, null);
        if (!bytesRead) break;
        bytesInChunk += bytesRead;
      }
      if (!bytesInChunk) break;
      total += bytesInChunk;
      if (total > SESSION_FILE_MAX_BYTES) throw new RemoteError("too_large", "Session files over 64 MiB cannot be read on a phone");
      chunks.push(bytesInChunk === length ? chunk : chunk.subarray(0, bytesInChunk));
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return bytes.toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** What a device is told as its session begins, and again whenever the desktop app changes any of it. */
const describeApp = () => {
  const { name: _name, ...shared } = app;
  return { protocol: PROTOCOL_VERSION, host: hostInfo(), home: os.homedir(), dataDir, ...shared };
};

// ── Controlled upload and persona-note files ──────────────────────────────────

const UPLOAD_MAX_BYTES = Number(process.env.PIPI_REMOTE_UPLOAD_MAX_BYTES) || 20 * 1024 * 1024;
const UPLOAD_TTL_MS = Number(process.env.PIPI_REMOTE_UPLOAD_TTL_MS) || 24 * 60 * 60_000;
const PERSONA_NOTE_BYTES = 256 * 1024;
const PERSONA_NOTE_FILES = new Set(["PERSONA.md", "MEMORY.md"]);
const PERSONA_AVATAR_MAX_BYTES = 5 * 1024 * 1024;
const PERSONA_AVATAR_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);
const PERSONA_AVATAR_CACHE_ENTRIES = 8;
const PERSONA_AVATAR_CACHE_BYTES = 4 * 1024 * 1024;
const personaAvatarCache = new Map();
let personaAvatarCacheBytes = 0;

const uploadsRoot = () => path.join(dataDir, "remote", "uploads");

function safeDevicePart(id) {
  return String(id ?? "device").replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 96) || "device";
}

function safeUploadName(value) {
  // Client paths are display metadata only: the host keeps just the final
  // segment, then removes control characters and leading dots. A crafted
  // `../../` therefore names a harmless file beside the other uploads.
  const tail = String(value ?? "file").replace(/\\/g, "/").split("/").pop() ?? "file";
  const base = tail
    .replace(/[\0-\x1f\x7f]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 120);
  return base || "file";
}

async function cleanupUploads(now = Date.now()) {
  const root = uploadsRoot();
  const devices = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const deviceDir of devices) {
    if (!deviceDir.isDirectory()) continue;
    const dir = path.join(root, deviceDir.name);
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      const stat = await fsp.stat(file).catch(() => undefined);
      if (!stat) continue;
      if (now - stat.mtimeMs > UPLOAD_TTL_MS) await fsp.unlink(file).catch(() => undefined);
    }
    await fsp.rmdir(dir).catch(() => undefined);
  }
}

setInterval(() => void cleanupUploads(), Math.min(60 * 60_000, Math.max(5_000, UPLOAD_TTL_MS / 4))).unref?.();

function decodeBase64Field(encoded, what, { allowEmpty = false, maxBytes = UPLOAD_MAX_BYTES } = {}) {
  if (!encoded) {
    if (allowEmpty) return Buffer.alloc(0);
    throw new RemoteError("invalid", `${what} is needed as base64`);
  }
  const compact = String(encoded).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) throw new RemoteError("invalid", `${what} is not valid base64`);
  const estimated = Math.floor(compact.length / 4) * 3 - (compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0);
  if (estimated > maxBytes) throw new RemoteError("too_large", `Files over ${Math.floor(UPLOAD_MAX_BYTES / 1024 / 1024)} MiB cannot be uploaded`);
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length > maxBytes) throw new RemoteError("too_large", `Files over ${Math.floor(UPLOAD_MAX_BYTES / 1024 / 1024)} MiB cannot be uploaded`);
  return bytes;
}

function uploadMimeType(value) {
  return typeof value === "string" && value.length <= 160 && /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(?:\s*;.*)?$/.test(value)
    ? value
    : "application/octet-stream";
}

async function uploadDirectory(session) {
  await cleanupUploads();
  const dir = path.join(uploadsRoot(), safeDevicePart(session.deviceId));
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await fsp.chmod(dir, 0o700).catch(() => undefined);
  return dir;
}

function checkedUploadPath(dir, file) {
  const rootReal = fs.realpathSync(dir);
  if (!path.resolve(file).startsWith(rootReal + path.sep)) throw new RemoteError("invalid", "That file name is not allowed");
  return file;
}

async function finishUploadFile(dir, part, name, mimeType) {
  const file = checkedUploadPath(dir, path.join(dir, `${Date.now()}-${randomId("u", 8)}-${name}`));
  await fsp.rename(part, file);
  if (process.platform !== "win32") await fsp.chmod(file, 0o600).catch(() => undefined);
  const stat = await fsp.stat(file);
  return { path: file, name, size: stat.size, mimeType, expiresAt: stat.mtimeMs + UPLOAD_TTL_MS, done: true };
}

async function uploadFile(args, session) {
  requireFullControl(session);
  const name = safeUploadName(args?.name);
  const mimeType = uploadMimeType(args?.mimeType);
  const dir = await uploadDirectory(session);

  // Chunked form: the phone sends bounded raw-byte chunks at explicit offsets,
  // so a 20 MiB attachment never has to materialize as one encrypted message
  // and the client can show honest progress. The one-shot form below remains
  // for avatars and small files.
  if (args?.uploadId !== undefined || args?.chunkBase64 !== undefined || args?.offset !== undefined) {
    const uploadId = typeof args?.uploadId === "string" ? args.uploadId : "";
    if (!/^u_[A-Za-z0-9_-]{6,64}$/.test(uploadId)) throw new RemoteError("invalid", "A safe upload id is needed");
    const offset = Number(args?.offset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > UPLOAD_MAX_BYTES) throw new RemoteError("invalid", "The upload offset is invalid");
    const bytes = decodeBase64Field(typeof args?.chunkBase64 === "string" ? args.chunkBase64 : typeof args?.dataBase64 === "string" ? args.dataBase64 : "", "Chunk bytes", { allowEmpty: args?.final === true });
    if (bytes.length > 1024 * 1024) throw new RemoteError("too_large", "One upload chunk is limited to 1 MiB");
    const part = checkedUploadPath(dir, path.join(dir, `.${uploadId}.part`));
    const current = (await fsp.stat(part).catch(() => undefined))?.size ?? 0;
    if (offset !== current) throw new RemoteError("conflict", `Upload continues at byte ${current}, not ${offset}`);
    if (current + bytes.length > UPLOAD_MAX_BYTES) throw new RemoteError("too_large", `Files over ${Math.floor(UPLOAD_MAX_BYTES / 1024 / 1024)} MiB cannot be uploaded`);
    await fsp.appendFile(part, bytes, { mode: 0o600 });
    if (process.platform !== "win32") await fsp.chmod(part, 0o600).catch(() => undefined);
    const received = current + bytes.length;
    if (args?.final !== true) return { done: false, received };
    return { ...(await finishUploadFile(dir, part, name, mimeType)), received };
  }

  const bytes = decodeBase64Field(typeof args?.dataBase64 === "string" ? args.dataBase64 : typeof args?.data === "string" ? args.data : "", "File bytes");
  const file = checkedUploadPath(dir, path.join(dir, `${Date.now()}-${randomId("u", 8)}-${name}`));
  await fsp.writeFile(file, bytes, { flag: "wx", mode: 0o600 });
  const stat = await fsp.stat(file);
  return { path: file, name, size: stat.size, mimeType, expiresAt: stat.mtimeMs + UPLOAD_TTL_MS, done: true };
}

function normalizePersonaIdHost(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw || raw === "pip" || raw === "default") return "default";
  const slug = raw.replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 48);
  return slug || "default";
}

function expectedPersonaDir(personaId) {
  const daemonHome = path.join(dataDir, "daemon");
  return personaId === "default" ? path.join(daemonHome, "persona") : path.join(daemonHome, "personas", personaId);
}

async function daemonSessionsList() {
  const reply = await daemonControlCall("list", {}, 4_000);
  return Array.isArray(reply.sessions) ? reply.sessions : [];
}

async function personaNoteTarget(args) {
  const file = typeof args?.file === "string" ? args.file : "";
  if (!PERSONA_NOTE_FILES.has(file)) throw new RemoteError("forbidden", "Only PERSONA.md and MEMORY.md may be opened here");
  const list = await daemonSessionsList();
  const sessionId = typeof args?.sessionId === "string" ? args.sessionId : "";
  const requestedPersona = normalizePersonaIdHost(args?.personaId);
  const session = list.find((entry) => entry?.persona === true && (sessionId ? entry.id === sessionId : normalizePersonaIdHost(entry.personaId) === requestedPersona));
  if (!session) throw new RemoteError("forbidden", "That Super Agent is not registered on this computer");
  const personaId = normalizePersonaIdHost(session.personaId);
  const dir = expectedPersonaDir(personaId);
  let realDir;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    throw new RemoteError("not_found", "That Super Agent's folder does not exist");
  }
  let realSession;
  try {
    realSession = fs.realpathSync(String(session.cwd ?? ""));
  } catch {
    throw new RemoteError("forbidden", "That Super Agent's registered folder is unavailable");
  }
  if (realSession !== realDir) throw new RemoteError("forbidden", "That path is outside the registered Super Agent folder");
  const target = path.join(realDir, file);
  const targetReal = fs.existsSync(target) ? fs.realpathSync(target) : target;
  if (path.resolve(targetReal) !== path.resolve(target)) throw new RemoteError("forbidden", "Notebook links outside the Super Agent folder are not allowed");
  return { path: target, file, personaId, dir: realDir };
}

async function readPersonaNote(args) {
  const target = await personaNoteTarget(args);
  const stat = await fsp.stat(target.path).catch(() => undefined);
  if (!stat?.isFile()) throw new RemoteError("not_found", `${target.file} does not exist yet`);
  if (stat.size > PERSONA_NOTE_BYTES) throw new RemoteError("too_large", `${target.file} is too large to review on a phone`);
  return {
    personaId: target.personaId,
    file: target.file,
    path: target.path,
    content: await fsp.readFile(target.path, "utf8"),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

async function writePersonaNote(args, session) {
  requireFullControl(session);
  const target = await personaNoteTarget(args);
  if (typeof args?.content !== "string") throw new RemoteError("invalid", "Markdown content is needed");
  if (Buffer.byteLength(args.content, "utf8") > PERSONA_NOTE_BYTES) throw new RemoteError("too_large", `${target.file} is limited to 256 KiB`);
  await fsp.mkdir(target.dir, { recursive: true, mode: 0o700 });
  const temp = path.join(target.dir, `.${target.file}.${process.pid}.${Date.now()}.tmp`);
  await fsp.writeFile(temp, args.content.replace(/\r\n/g, "\n"), { mode: 0o600 });
  if (process.platform !== "win32") await fsp.chmod(temp, 0o600).catch(() => undefined);
  await fsp.rename(temp, target.path);
  const stat = await fsp.stat(target.path);
  return { personaId: target.personaId, file: target.file, path: target.path, size: stat.size, mtimeMs: stat.mtimeMs };
}

function personaAvatarRoots() {
  const roots = [];
  for (const daemon of ["daemon", "daemon-dev"]) {
    roots.push(path.join(dataDir, daemon, "persona"));
    roots.push(path.join(dataDir, daemon, "personas"));
  }
  return roots;
}

function cachedPersonaAvatar(key) {
  const hit = personaAvatarCache.get(key);
  if (!hit) return undefined;
  personaAvatarCache.delete(key);
  personaAvatarCache.set(key, hit);
  return hit.payload;
}

function clearPersonaAvatarCache() {
  personaAvatarCache.clear();
  personaAvatarCacheBytes = 0;
}

function rememberPersonaAvatar(key, payload) {
  const previous = personaAvatarCache.get(key);
  if (previous) personaAvatarCacheBytes -= previous.bytes;
  const entry = { payload, bytes: payload.data.length };
  personaAvatarCache.set(key, entry);
  personaAvatarCacheBytes += entry.bytes;
  while (personaAvatarCache.size > PERSONA_AVATAR_CACHE_ENTRIES || personaAvatarCacheBytes > PERSONA_AVATAR_CACHE_BYTES) {
    const oldestKey = personaAvatarCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = personaAvatarCache.get(oldestKey);
    personaAvatarCache.delete(oldestKey);
    personaAvatarCacheBytes -= oldest?.bytes ?? 0;
  }
}

function lexicallyInsidePersonaAvatarRoots(candidate) {
  const resolved = path.resolve(candidate);
  return personaAvatarRoots().some((root) => resolved.startsWith(path.resolve(root) + path.sep));
}

async function readPersonaAvatar(args) {
  const requested = typeof args?.path === "string" ? args.path : "";
  if (!requested || !path.isAbsolute(requested)) throw new RemoteError("invalid", "An absolute avatar path is needed");
  let real;
  try {
    real = fs.realpathSync(requested);
  } catch {
    if (!lexicallyInsidePersonaAvatarRoots(requested)) throw new RemoteError("forbidden", "That path is outside the Super Agent avatar folders");
    throw new RemoteError("not_found", "That avatar does not exist");
  }
  const inside = personaAvatarRoots().some((root) => {
    try {
      const realRoot = fs.realpathSync(root);
      return real.startsWith(realRoot + path.sep);
    } catch {
      return false;
    }
  });
  if (!inside) throw new RemoteError("forbidden", "That path is outside the Super Agent avatar folders");
  const mimeType = PERSONA_AVATAR_TYPES.get(path.extname(real).toLowerCase());
  if (!mimeType) throw new RemoteError("forbidden", "Only avatar image files may be read here");
  const stat = await fsp.stat(real);
  if (!stat.isFile()) throw new RemoteError("not_found", "That avatar does not exist");
  if (stat.size > PERSONA_AVATAR_MAX_BYTES) throw new RemoteError("too_large", "Avatars over 5 MiB cannot be read on a phone");
  const key = `${real}\0${stat.mtimeMs}\0${stat.size}`;
  const cached = cachedPersonaAvatar(key);
  if (cached) return cached;
  const bytes = await fsp.readFile(real);
  if (bytes.length > PERSONA_AVATAR_MAX_BYTES) throw new RemoteError("too_large", "Avatars over 5 MiB cannot be read on a phone");
  const payload = { ok: true, mimeType, data: bytes.toString("base64"), mtimeMs: stat.mtimeMs };
  rememberPersonaAvatar(key, payload);
  return payload;
}

async function diffFolderAllowed(folder) {
  const resolved = path.resolve(folder);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return false;
  }
  const roots = [...new Set([app.activeWorkspace, ...(Array.isArray(app.workspaces) ? app.workspaces : [])].filter((entry) => typeof entry === "string" && entry))];
  try {
    // Agent sessions may run in pipi-managed worktrees outside the workspace
    // root. Their daemon-declared cwd is still a folder this device may review;
    // it is not a license to browse the rest of the disk.
    const reply = await daemonControlCall("list", {}, 3_000);
    for (const sessionInfo of Array.isArray(reply.sessions) ? reply.sessions : []) {
      if (typeof sessionInfo?.cwd === "string" && sessionInfo.cwd) roots.push(sessionInfo.cwd);
      if (typeof sessionInfo?.worktree?.baseCwd === "string" && sessionInfo.worktree.baseCwd) roots.push(sessionInfo.worktree.baseCwd);
    }
  } catch {
    // The workspace list remains authoritative while the daemon is unavailable.
  }
  return [...new Set(roots)].some((root) => {
    try {
      const base = fs.realpathSync(path.resolve(root));
      return real === base || real.startsWith(base + path.sep);
    } catch {
      return false;
    }
  });
}

async function remoteMediaRoots() {
  const roots = [...new Set([app.activeWorkspace, ...(Array.isArray(app.workspaces) ? app.workspaces : [])].filter((entry) => typeof entry === "string" && entry))];
  try {
    const reply = await daemonControlCall("list", {}, 3_000);
    for (const sessionInfo of Array.isArray(reply.sessions) ? reply.sessions : []) {
      if (typeof sessionInfo?.cwd === "string" && sessionInfo.cwd) roots.push(sessionInfo.cwd);
      if (typeof sessionInfo?.worktree?.baseCwd === "string" && sessionInfo.worktree.baseCwd) roots.push(sessionInfo.worktree.baseCwd);
    }
  } catch {
    // The configured workspace list remains authoritative while the daemon is unavailable.
  }
  return roots;
}

const remoteMedia = createRemoteMediaService({ dataDir, roots: remoteMediaRoots });
const MEDIA_READ_MAX_CONCURRENT = 4;
let mediaReadActive = 0;
const mediaReadWaiting = [];

async function remoteMediaRead(args, session) {
  if (mediaReadActive >= MEDIA_READ_MAX_CONCURRENT) await new Promise((resolve) => mediaReadWaiting.push(resolve));
  mediaReadActive++;
  try {
    return await remoteMedia.read(args, { deviceId: session?.deviceId });
  } finally {
    mediaReadActive--;
    mediaReadWaiting.shift()?.();
  }
}

const CALLS = {
  info: async () => describeApp(),
  "daemon.sessions_summary": async () => {
    // Refresh from the daemon when possible, but answer from the monitor cache:
    // the inbox must stay cheap enough for every pooled background host.
    try {
      const reply = await daemonControlCall("list", {}, 4_000);
      if (Array.isArray(reply.sessions)) {
        daemonSessions.clear();
        for (const info of reply.sessions) if (info?.id) daemonSessions.set(info.id, info);
      }
    } catch {}
    return { host: hostInfo(), sessions: sessionSummaries(), at: Date.now() };
  },
  "daemon.tool": forwardDaemonTool,
  helper: async ({ script, args }, session) => {
    const list = Array.isArray(args) ? args : [];
    if (HELPER_WRITES.get(script)?.has(String(list[0] ?? ""))) requireFullControl(session);
    // Probe inputs shape process resolution and can name executables. Like agent
    // launches, they come only from this computer's own configuration, never the wire.
    if (script === "probe-agents.mjs") {
      return runHelper(script, [JSON.stringify({ overrides: app.agentOverrides ?? {}, customAgents: app.customAgents ?? [] })]);
    }
    if (script === "worktree.mjs") {
      const folder = typeof list[1] === "string" && list[1] ? list[1] : app.activeWorkspace;
      if (!folder || !(await diffFolderAllowed(folder))) throw new RemoteError("forbidden", "That folder is not one of this computer's workspaces");
    }
    return runHelper(script, args);
  },
  "media.stat": (args, session) => remoteMedia.stat(args, { deviceId: session?.deviceId }),
  "media.read": (args, session) => remoteMediaRead(args, session),
  "git.diff": async ({ cwd, mode, commit }, session) => {
    const folder = typeof cwd === "string" && cwd ? path.resolve(cwd) : app.activeWorkspace;
    if (!folder || !(await diffFolderAllowed(folder))) throw new RemoteError("forbidden", "That folder is not one of this computer's workspaces");
    const diffMode = ["all", "unstaged", "staged", "commits"].includes(mode) ? mode : "all";
    if (commit !== undefined && (typeof commit !== "string" || !/^[0-9a-f]{4,64}$/i.test(commit.trim()))) throw new RemoteError("invalid", "A commit must be a hexadecimal hash");
    return collectGitDiff(folder, { mode: diffMode, ...(commit ? { commit: commit.trim() } : {}) });
  },
  "file.upload": uploadFile,
  "persona.read": readPersonaNote,
  "persona.write": writePersonaNote,
  "persona.avatar": readPersonaAvatar,
  // What a device changes of the lists it shares with the desktop app goes to the app, which keeps them:
  // a session archived on the phone is archived on the computer, a folder opened there is a project here.
  "prefs.archive": async ({ path: file, archived, cwd }, session) => {
    requireFullControl(session);
    // Only a name is marked in the app's lists — nothing here is written or removed (`session.delete`
    // is where a path becomes an act, and it is checked against the session roots).
    if (typeof file !== "string" || !file.endsWith(".jsonl")) throw new RemoteError("invalid", "A session file is needed");
    emit({ type: "device_archive", path: file, archived: Boolean(archived), cwd: typeof cwd === "string" ? cwd : undefined });
  },
  "prefs.workspace": async ({ path: folder, listed }, session) => {
    requireFullControl(session);
    if (typeof folder !== "string" || !folder) throw new RemoteError("invalid", "A folder is needed");
    const resolved = path.resolve(folder);
    const stat = await fsp.stat(resolved).catch(() => undefined);
    if (!stat?.isDirectory()) throw new RemoteError("no_folder", `The folder no longer exists: ${resolved}`);
    emit({ type: "device_workspace", path: resolved, listed: Boolean(listed) });
  },
  "credentials.list": async () => {
    const kinds = {};
    for (const [provider, entry] of Object.entries(await readAuth())) kinds[provider] = entry?.type === "api_key" ? "api_key" : "oauth";
    return kinds;
  },
  "credentials.save": async ({ provider, key }, session) => {
    requireFullControl(session);
    if (typeof provider !== "string" || !provider || typeof key !== "string") throw new RemoteError("invalid", "A provider and a key are needed");
    const auth = await readAuth();
    const previous = auth[provider]?.type === "api_key" ? auth[provider] : {};
    auth[provider] = { ...previous, type: "api_key", key: key.trim() };
    await writeAuth(auth);
  },
  "credentials.remove": async ({ provider }, session) => {
    requireFullControl(session);
    const auth = await readAuth();
    if (!(provider in auth)) return;
    delete auth[provider];
    await writeAuth(auth);
  },
  "session.delete": async ({ path: file }, session) => {
    requireFullControl(session);
    const target = sessionFileTarget(file);
    if (!target) throw new RemoteError("forbidden", "Not a session file");
    await fsp.unlink(target);
  },
  /** A session file's contents, for the device's snapshot reader — the same files `session.delete` may reach. */
  "fs.read": async ({ path: file }) => readSessionFile(file),
  /** The folders inside `path` (the home directory when none is given): what the phone's folder picker lists. */
  "fs.dirs": async ({ path: dir }) => {
    const resolved = path.resolve(dir || os.homedir());
    const entries = await fsp.readdir(resolved, { withFileTypes: true });
    const dirs = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) isDir = await fsp.stat(path.join(resolved, entry.name)).then((stat) => stat.isDirectory(), () => false);
      if (isDir) dirs.push(entry.name);
    }
    dirs.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    const parent = path.dirname(resolved);
    return { path: resolved, parent: parent === resolved ? null : parent, dirs: dirs.slice(0, 2000), separator: path.sep };
  },
  // The device unpairs itself, as a revoke from the computer would: the tombstone keeps another
  // host sharing this file from merging it back. Its sessions end a breath later, so the answer
  // to this call still reaches it before the channel goes.
  "host.set_scope": async ({ deviceId, scope }, session) => {
    const caller = state.devices.find((entry) => entry.id === session?.deviceId);
    if (!caller || (caller.role !== "desktop" && caller.role !== "headless")) throw new RemoteError("forbidden", "Only a paired computer may change host control scopes");
    requireFullControl(session);
    if (String(deviceId ?? "") !== session.deviceId) throw new RemoteError("forbidden", "A computer may change only its own device scope");
    setDeviceScope(String(deviceId ?? ""), scope);
    return { deviceId: String(deviceId ?? ""), scope: scope === CLIENT_SCOPE_READ_ONLY ? CLIENT_SCOPE_READ_ONLY : CLIENT_SCOPE_FULL_CONTROL };
  },
  "device.forget": async (_args, session) => {
    const id = session.deviceId;
    session.revokeGraceUntil = Date.now() + 500;
    state.devices = state.devices.filter((device) => device.id !== id);
    state.revoked[id] = Date.now();
    saveState();
    emitDevices();
    setTimeout(() => {
      for (const s of [...sessions.values()]) if (s.deviceId === id) endSession(s);
    }, 250);
  },
};

function handleMessage(session, message) {
  if (!message || typeof message !== "object") return;
  const send = (record) => session.reliable.send(record);
  switch (message.op) {
    case "call": {
      // `hasOwn`: a name like "constructor" finds a prototype method, not a call.
      const call = Object.hasOwn(CALLS, message.name) ? CALLS[message.name] : undefined;
      const id = message.id;
      Promise.resolve()
        .then(() => {
          if (!call) throw new RemoteError("unknown_call", `Unknown call "${message.name}"`);
          return call(message.args ?? {}, session);
        })
        .then(
          (data) => send({ op: "result", id, ok: true, data }),
          (error) => send({ op: "result", id, ok: false, error: errorText(error), reason: errorReason(error) }),
        );
      return;
    }
    case "spawn":
      return spawnProc(session, message);
    case "stdin": {
      const proc = session.procs.get(message.pid);
      // A downgraded read-only device cannot keep driving a direct agent through a kill race.
      // Daemon links stay writable here because the session daemon enforces the same scope per RPC.
      if (proc?.retiring) return;
      if (proc?.kind === "agent" && deviceScope(session) !== CLIENT_SCOPE_FULL_CONTROL) return;
      if (proc && typeof message.data === "string" && message.data.length <= MAX_STDIN_CHARS) proc.writeStdin(message.data);
      return;
    }
    case "end": {
      const proc = session.procs.get(message.pid);
      if (proc && !proc.retiring) proc.endStdin();
      return;
    }
    case "kill": {
      const proc = session.procs.get(message.pid);
      if (proc) killProc(proc);
      return;
    }
    // A device back from the background asks whether the connection it holds is still one.
    case "ping":
      return send({ op: "pong", id: message.id });
    // The device is done here: nothing it started is kept for its return.
    case "bye":
      return endSession(session);
  }
}

// ── A device arrives ──────────────────────────────────────────────────────────────

function readJsonWithin(channel, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RemoteError("timeout", "Timed out")), ms);
  });
  return Promise.race([channel.read(), timeout])
    .finally(() => clearTimeout(timer))
    .then((raw) => {
      if (raw === null) throw new RemoteError("closed", "The device left");
      return JSON.parse(raw);
    });
}

function requirePairedDevice(id) {
  mergeState();
  const device = state.devices.find((entry) => entry.id === id);
  if (!device || state.revoked[id]) throw new RemoteError("revoked", "This device was revoked on this computer");
  return device;
}

/**
 * Takes a new connection from its first packet to an attached session.
 * `via` is `"lan"` or `"relay"`; `account` is who the relay says the device
 * signed in as; `activeRoute` is `"lan" | "tailscale" | "direct" | "relay"`.
 */
async function welcome(pipe, via, account, peer, activeRoute = via) {
  let channel;
  let consumedPairing;
  try {
    const keys = await hostHandshake(pipe, {
      // A peer that kept guessing wrong gets no more tries at this code.
      pairingCodes: () => (pairing && pairing.expiresAt > Date.now() && !pairing.burned.has(peer) ? [pairing.code] : []),
      consumePairingCode: (code) => {
        if (!pairing || pairing.code !== code || pairing.expiresAt <= Date.now() || pairing.burned.has(peer)) return false;
        consumedPairing = pairing;
        cancelPairing();
        return true;
      },
      deviceKey: (id) => {
        // A host sharing the data directory may have paired or revoked since this one read the file.
        mergeState();
        const device = state.devices.find((entry) => entry.id === id);
        return device ? fromBase64Url(device.key) : undefined;
      },
      delegated: (grant, deviceId) => delegatedVerdict(grant, deviceId),
      hostProof: async (proof) => {
        const pair = state.trust?.hostKeyPair;
        if (!pair?.privateKey || !pair?.publicKey) return undefined;
        return { publicKey: pair.publicKey, signature: await signData(pair.privateKey, proof) };
      },
      // Asking without a secret is for devices the relay vouches for: on the local network anyone could ask.
      allowRequest: via === "relay",
    });
    channel = secureChannel(pipe, keys);
    // The code is spent as it is used: one code, one device — a second handshake cannot ride it.
    const allowComputerRole = keys.kind === "pair" && consumedPairing?.code === keys.code && consumedPairing.allowComputerRole === true;
    if (keys.kind === "pair" && pairing?.code === keys.code) cancelPairing();
    let device;
    let nextRead;
    if (keys.kind === "device") {
      device = state.devices.find((entry) => entry.id === keys.deviceId);
      if (!device) throw new RemoteError("unknown_device", "This device is no longer paired");
      const delegation = await issueDeviceGrant(device);
      await channel.send(JSON.stringify({ t: "welcome", host: hostInfo(), ...(delegation ? { delegation } : {}) }));
    } else if (keys.kind === "delegated") {
      const intro = await readJsonWithin(channel, 20_000);
      if (intro?.t !== "device") throw new RemoteError("protocol", "Expected the device's introduction");
      const grant = keys.delegated?.grant;
      device = addDevice(intro, via, account, {
        id: grant.deviceId,
        delegated: true,
        delegatedPublicKey: grant.devicePublicKey,
        scope: grant.scope,
        role: grant.role,
      });
      await channel.send(JSON.stringify({
        t: "paired",
        device: { id: device.id, key: device.key },
        host: hostInfo(),
        ...(delegatedPackage() ? { delegation: { ...delegatedPackage(), grant } } : {}),
      }));
    } else {
      const intro = await readJsonWithin(channel, 20_000);
      if (intro?.t !== "device") throw new RemoteError("protocol", "Expected the device's introduction");
      if (keys.kind === "request") {
        // One pending question per device: a reconnect asks again, the stale prompt is answered "no".
        const requestKey = `${account ?? ""} ${intro.name ?? ""} ${intro.platform ?? ""}`;
        const prior = requestPeers.get(requestKey);
        if (prior) approvals.get(prior)?.decide(false);
        const requestId = randomId("r");
        await channel.send(JSON.stringify({ t: "pending" }));
        // Until the answer, the only thing the device can do is leave.
        nextRead = channel.read();
        const left = nextRead.then(() => "left", () => "left");
        const decision = new Promise((resolve) => {
          const timer = setTimeout(() => resolve("expired"), APPROVAL_TTL_MS);
          approvals.set(requestId, {
            decide: (allow) => {
              clearTimeout(timer);
              resolve(allow ? "allowed" : "denied");
            },
          });
        });
        requestPeers.set(requestKey, requestId);
        emit({ type: "approval", requestId, sas: keys.sas, account, device: { name: clip(intro.name, 60) || "Phone", platform: clip(intro.platform, 20) || "unknown" } });
        const outcome = await Promise.race([decision, left]);
        approvals.delete(requestId);
        if (requestPeers.get(requestKey) === requestId) requestPeers.delete(requestKey);
        emit({ type: "approval_done", requestId });
        if (outcome !== "allowed") {
          if (outcome !== "left") await channel.send(JSON.stringify({ t: "denied", reason: outcome })).catch(() => undefined);
          channel.close();
          return;
        }
      }
      device = addDevice(intro, via, account, { delegatedPublicKey: typeof intro.delegatedPublicKey === "string" ? intro.delegatedPublicKey : undefined, allowComputerRole });
      const delegation = await issueDeviceGrant(device);
      await channel.send(JSON.stringify({ t: "paired", device: { id: device.id, key: device.key }, host: hostInfo(), ...(delegation ? { delegation } : {}) }));
    }
    let open;
    if (nextRead) {
      const raw = await nextRead;
      if (raw === null) throw new RemoteError("closed", "The device left");
      open = JSON.parse(raw);
    } else {
      open = await readJsonWithin(channel, 20_000);
    }
    if (open?.t !== "open") throw new RemoteError("protocol", "Expected the session to open");
    device = requirePairedDevice(device.id);
    let session = typeof open.sid === "string" ? sessions.get(open.sid) : undefined;
    if (session && session.deviceId !== device.id) session = undefined;
    const resumed = Boolean(session);
    session ??= createSession(device);
    clearTimeout(session.graceTimer);
    session.activeRoute = activeRoute;
    await channel.send(JSON.stringify({ t: "open", sid: session.sid, resumed, received: session.reliable.received }));
    session.reliable.attach(channel, resumed && typeof open.received === "number" ? open.received : 0);
    touchDevice(device.id);
    emitDevices();
  } catch (error) {
    if (error?.code === "auth_failed" && error.kind === "pair" && pairing) {
      const wrong = (pairing.failures.get(peer) ?? 0) + 1;
      pairing.failures.set(peer, wrong);
      if (wrong >= PAIRING_MAX_FAILURES) pairing.burned.add(peer);
    }
    channel?.close();
    try {
      pipe.close();
    } catch {}
  }
}

// ── The local network ─────────────────────────────────────────────────────────────

/**
 * Whether a peer is on this machine or one of its private networks. The
 * listener is on every interface so that a changed address needs no restart;
 * this keeps a public address closed (a VPS, a NATed cloud VM). It is not a
 * firewall — the handshake is what keeps strangers out — only less to probe.
 */
function isPrivatePeer(address) {
  const ip = String(address ?? "").replace(/^::ffff:/i, "");
  if (ip === "::1" || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** The devices connected on the local network, and until when a test keeps them all away (`test_drop`). */
const deviceSockets = new Set();
let unreachableUntil = 0;

const LISTEN_PROBE_HEADER = "x-pipi-listen-probe";
const LISTEN_PROBE_TIMEOUT_MS = 250;
const LISTEN_MAX_ATTEMPTS = 16;
let activeListenProbe = null;

function isLoopbackAddress(address) {
  const ip = String(address ?? "").replace(/^::ffff:/i, "");
  return ip === "127.0.0.1" || ip === "::1";
}

const server = http.createServer((req, res) => {
  if (
    activeListenProbe &&
    req.headers[LISTEN_PROBE_HEADER] === activeListenProbe.token &&
    isLoopbackAddress(req.socket.remoteAddress)
  ) {
    activeListenProbe.hit = true;
    res.writeHead(204, { connection: "close" });
    res.end();
    return;
  }
  if (Date.now() < unreachableUntil) return void req.socket.destroy();
  if (!isPrivatePeer(req.socket.remoteAddress)) {
    res.writeHead(403).end();
    return;
  }
  // What a client asks before it offers anything: is this the computer I paired with?
  if (req.method === "GET" && (req.url === "/" || req.url === "/v1/host")) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ pipi: PROTOCOL_VERSION, id: state.hostId }));
    return;
  }
  res.writeHead(404).end();
});

function routeForUpgrade(req, socket) {
  const remote = String(socket.remoteAddress ?? "").replace(/^::ffff:/i, "");
  if (isTailscaleIp(remote)) return "tailscale";
  const hostHeader = String(req.headers.host ?? "");
  if (req.headers["tailscale-user-login"] || isTailscaleHost(hostHeader)) return "tailscale";
  const isLoopback = remote === "127.0.0.1" || remote === "::1";
  if (isLoopback && (req.headers["x-forwarded-for"] || req.headers["x-forwarded-proto"])) {
    const forwardedFor = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    if (forwardedFor && isTailscaleIp(forwardedFor)) return "tailscale";
    return "direct";
  }
  return "lan";
}

server.on("upgrade", (req, socket, head) => {
  if (Date.now() < unreachableUntil) return void socket.destroy();
  if (!isPrivatePeer(socket.remoteAddress)) return refuseUpgrade(socket, 403, "Forbidden");
  if (!String(req.url).startsWith("/v1/link")) return refuseUpgrade(socket, 404, "Not Found");
  const ws = acceptWebSocket(req, socket, head);
  if (!ws) return;
  deviceSockets.add(ws);
  const queue = createPacketQueue();
  ws.on("message", (data, isBinary) => {
    if (isBinary) queue.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  });
  ws.on("close", () => {
    deviceSockets.delete(ws);
    queue.end();
  });
  const activeRoute = routeForUpgrade(req, socket);
  // `welcome` answers for its own failures; this last catch keeps a bug in one arrival from the rest.
  void welcome({ read: () => queue.read(), write: (packet) => void ws.send(packet), close: () => ws.close() }, "lan", undefined, socket.remoteAddress, activeRoute).catch((error) =>
    emit({ type: "error", message: errorText(error) }),
  );
});

function probeLoopbackOwnership(probeHost, boundPort) {
  return new Promise((resolve) => {
    const token = toBase64Url(randomBytes(16));
    const probe = { token, hit: false };
    activeListenProbe = probe;
    let settled = false;
    let req;
    const finish = (ok, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeListenProbe === probe) activeListenProbe = null;
      try {
        req?.destroy();
      } catch {}
      resolve({ ok, code });
    };
    const timer = setTimeout(() => finish(false, "ETIMEDOUT"), LISTEN_PROBE_TIMEOUT_MS);
    timer.unref?.();
    req = http.request(
      {
        host: probeHost,
        port: boundPort,
        method: "GET",
        path: "/v1/host",
        agent: false,
        headers: {
          connection: "close",
          [LISTEN_PROBE_HEADER]: token,
        },
      },
      (res) => {
        res.resume();
        res.destroy();
        finish(probe.hit, probe.hit ? undefined : "EADDRINUSE");
      },
    );
    req.on("error", (error) => {
      finish(probe.hit, probe.hit ? undefined : error?.code || "ECONNRESET");
    });
    req.end();
  });
}

function closeServer() {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function listen(preferred) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    let host = "::";
    const nextCandidate = () => {
      attempt++;
      if (preferred > 0 && attempt <= 8) return preferred + attempt;
      return 0;
    };
    const retryConflict = async () => {
      await closeServer();
      if (attempt >= LISTEN_MAX_ATTEMPTS) {
        const error = new Error(`listen EADDRINUSE: could not claim an uncontested local port near ${preferred}`);
        error.code = "EADDRINUSE";
        return reject(error);
      }
      tryPort(nextCandidate());
    };
    const tryPort = (candidate) => {
      const onError = (error) => {
        if (host === "::" && (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL" || error.code === "EINVAL" || error.code === "EPROTONOSUPPORT")) {
          host = "0.0.0.0";
          return tryPort(candidate);
        }
        if (error.code !== "EADDRINUSE") return reject(error);
        // The usual port is taken (another pipi, another user): the next few, then any.
        if (attempt >= LISTEN_MAX_ATTEMPTS) return reject(error);
        tryPort(nextCandidate());
      };
      server.once("error", onError);
      const options = host === "::" ? { port: candidate, host: "::", ipv6Only: false } : { port: candidate, host: "0.0.0.0" };
      server.listen(options, async () => {
        server.off("error", onError);
        const boundPort = server.address().port;
        try {
          // On macOS/BSD, binding wildcard `::` (dual-stack) or `0.0.0.0` can
          // succeed silently even when another process already holds a more
          // specific bind such as `127.0.0.1:<port>` or `0.0.0.0:<port>`.
          // Probe loopback ownership so IPv4 traffic is guaranteed to reach
          // this listener; otherwise close and fall back to the next port.
          const v4 = await probeLoopbackOwnership("127.0.0.1", boundPort);
          if (!v4.ok) {
            if (host === "::" && v4.code === "ECONNREFUSED") {
              await closeServer();
              host = "0.0.0.0";
              return tryPort(candidate);
            }
            return void retryConflict();
          }
          if (host === "::") {
            const v6 = await probeLoopbackOwnership("::1", boundPort);
            const v6Unavailable =
              v6.code === "EAFNOSUPPORT" ||
              v6.code === "EADDRNOTAVAIL" ||
              v6.code === "ENETUNREACH" ||
              v6.code === "EHOSTUNREACH";
            if (!v6.ok && !v6Unavailable) {
              return void retryConflict();
            }
          }
          resolve(boundPort);
        } catch (error) {
          await closeServer();
          reject(error);
        }
      });
    };
    tryPort(preferred);
  });
}

// ── Account delegated trust ───────────────────────────────────────────────────────
//
// The trust root is a P-256 signing key generated by the first enrolled host of
// the account. Its private half never leaves that host; the cloud directory holds
// only certificates (public keys plus signatures). A target host accepts a
// delegated device only when the device grant and its own host certificate form
// one verified chain under the anchor it already enrolled.
const TRUST_SYNC_MS = Number(process.env.PIPI_TRUST_SYNC_MS) || 3_000;
let trustSyncRunning = false;
let trustSyncTimer;

async function cloudApi(pathname, method = "GET", body) {
  if (!cloud.url || !cloud.token) throw new Error("cloud is not configured");
  const response = await requestHttp(`${cloud.url}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${cloud.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {}
  if (!response.ok) throw new Error(data.message || data.error || `cloud answered ${response.status}`);
  return data;
}

async function signingKeyMatches(privateKey, publicKey) {
  try {
    const probe = randomBytes(16);
    const { verifyData } = await import("./remote-protocol.mjs");
    return await verifyData(publicKey, await signData(privateKey, probe), probe);
  } catch {
    return false;
  }
}

function trustAnchorSigner() {
  const trust = state.trust;
  if (!trust?.anchor || !trust.anchorPrivateKey) return undefined;
  if (trust.anchor.hostId !== state.hostId) return undefined;
  return trust.anchorPrivateKey;
}

function validTrustHostCertificateEntry(entry, anchor) {
  return entry?.certificate && entry.hostId && entry.publicKey && entry.certificate.hostId === entry.hostId && entry.certificate.hostPublicKey === entry.publicKey
    ? validateHostCertificate(entry.certificate, anchor, { account: anchor.account, hostId: entry.hostId })
    : Promise.resolve(false);
}

/**
 * Whether the directory entry's certificate already binds exactly this
 * `(hostId, publicKey)` under this anchor, even if it is merely expired and due
 * for renewal. Renewing that same binding grants no new authority; minting a
 * first certificate for an unknown key does.
 */
async function certificateBindsSameHostKey(entry, anchor) {
  const certificate = entry?.certificate;
  if (!certificate || certificate.hostId !== entry?.hostId || certificate.hostPublicKey !== entry?.publicKey) return false;
  if (certificate.trustAnchorId !== anchor.anchorId || certificate.trustAnchorPublicKey !== anchor.publicKey) return false;
  return validateHostCertificate(certificate, anchor, { account: anchor.account, hostId: entry.hostId, now: Number(certificate.issuedAt) + 1_000 }).catch(() => false);
}

/**
 * First host certificates are not a relay self-service: the signer must already
 * know the key as its own, as a device/host pinned by an out-of-band pairing, or
 * as the same key in a certificate it previously issued.
 */
async function mayAutoSignTrustHostEntry(entry, anchor, trust) {
  if (entry?.hostId === state.hostId && entry.publicKey === trust.hostKeyPair?.publicKey) return true;
  if (state.devices.some((device) => typeof device?.delegatedPublicKey === "string" && device.delegatedPublicKey === entry?.publicKey)) return true;
  return certificateBindsSameHostKey(entry, anchor);
}

async function syncDelegatedTrust() {
  if (trustSyncRunning || !cloud.url || !cloud.token) return;
  trustSyncRunning = true;
  try {
    state.trust ??= {};
    const trust = state.trust;
    if (!trust.hostKeyPair?.privateKey || !trust.hostKeyPair?.publicKey) trust.hostKeyPair = await generateSigningKeyPair();

    const me = await cloudApi("/v1/me");
    const accountId = String(me.account?.id ?? "");
    if (!accountId) return;
    trust.account = accountId;
    trust.accountEmail = typeof me.account?.email === "string" ? me.account.email : trust.accountEmail;

    await cloudApi("/v1/trust/host-key", "PUT", {
      hostId: state.hostId,
      publicKey: trust.hostKeyPair.publicKey,
      hostKey: state.hostKey,
      name: app.name,
      platform: process.platform,
      role: hostRole(),
    });
    let directory = await cloudApi("/v1/trust/directory");
    let anchor = directory.anchor && (await validateTrustAnchor(directory.anchor, { account: accountId })) ? directory.anchor : undefined;

    // Continuity: once this host enrolled under a root, the directory cannot swap
    // it underneath us — even by reusing the public anchor id with another key.
    // A mismatch is a relay compromise signal, never silent rotation.
    if (trust.anchor && (await validateTrustAnchor(trust.anchor, { account: accountId }))) {
      if (anchor && (anchor.anchorId !== trust.anchor.anchorId || anchor.publicKey !== trust.anchor.publicKey)) {
        throw new Error("trust anchor mismatch");
      }
      anchor = trust.anchor;
    }
    if (!anchor) {
      // First writer wins on the server. If another same-account host won a startup
      // race, discard our unused root attempt and adopt the winner's public anchor.
      const rootPair = await generateSigningKeyPair();
      const candidate = await createTrustAnchor({
        account: accountId,
        hostId: state.hostId,
        hostName: app.name,
        publicKey: rootPair.publicKey,
        privateKey: rootPair.privateKey,
      });
      const answer = await cloudApi("/v1/trust/anchor", "PUT", { anchor: candidate });
      anchor = answer.anchor && (await validateTrustAnchor(answer.anchor, { account: accountId })) ? answer.anchor : candidate;
      if (anchor.anchorId === candidate.anchorId && anchor.publicKey === candidate.publicKey) trust.anchorPrivateKey = rootPair.privateKey;
      else delete trust.anchorPrivateKey;
    }
    trust.anchor = anchor;
    trust.account = anchor.account || accountId;

    const signer = trustAnchorSigner();
    const signerValid = signer && (await signingKeyMatches(signer, anchor.publicKey));
    if (signer && !signerValid) delete trust.anchorPrivateKey;
    if (signerValid) {
      directory = await cloudApi("/v1/trust/directory");
      const entries = Array.isArray(directory.hosts) ? directory.hosts : [];
      for (const entry of entries) {
        if (!entry?.hostId || typeof entry.publicKey !== "string") continue;
        const currentValid = await validTrustHostCertificateEntry(entry, anchor).catch(() => false);
        const expiresSoon = Number(entry.certificate?.expiresAt || 0) - Date.now() < 7 * 86_400_000;
        let certificate = currentValid && !expiresSoon ? entry.certificate : undefined;
        if (!certificate && !(await mayAutoSignTrustHostEntry(entry, anchor, trust))) continue;
        if (!certificate) {
          certificate = await createHostCertificate({
            account: anchor.account,
            anchor,
            hostId: entry.hostId,
            hostName: entry.name,
            platform: entry.platform,
            role: entry.role,
            hostPublicKey: entry.publicKey,
            anchorPrivateKey: signer,
          });
          await cloudApi("/v1/trust/host-cert", "PUT", { certificate }).catch(() => undefined);
        }
      }
      directory = await cloudApi("/v1/trust/directory").catch(() => directory);
    }

    const ownEntry = (Array.isArray(directory.hosts) ? directory.hosts : []).find((entry) => entry.hostId === state.hostId);
    if (ownEntry?.certificate && ownEntry.certificate.hostPublicKey === trust.hostKeyPair.publicKey) {
      if (await validateHostCertificate(ownEntry.certificate, anchor, { account: anchor.account, hostId: state.hostId })) trust.hostCertificate = ownEntry.certificate;
    }

    // Every certified computer signs and publishes only its own mesh-device grant.
    // No host — including the anchor host — ever needs another computer's private key.
    if (trust.hostCertificate && (hostRole() === "desktop" || hostRole() === "headless")) {
      const meshDeviceId = meshDelegatedDeviceId(state.hostId);
      const existing = (Array.isArray(directory.devices) ? directory.devices : []).find((device) => device.deviceId === meshDeviceId)?.grant;
      const existingValid = existing &&
        (await validateDeviceGrant(existing, anchor, { account: anchor.account, deviceId: meshDeviceId }).catch(() => false)) &&
        existing.devicePublicKey === trust.hostKeyPair.publicKey &&
        existing.issuerHostId === state.hostId;
      if (!existingValid) {
        const grant = await createDeviceGrant({
          account: anchor.account,
          anchor,
          hostCertificate: trust.hostCertificate,
          hostPrivateKey: trust.hostKeyPair.privateKey,
          deviceId: meshDeviceId,
          deviceName: app.name,
          platform: process.platform,
          role: hostRole(),
          devicePublicKey: trust.hostKeyPair.publicKey,
          scope: CLIENT_SCOPE_FULL_CONTROL,
        });
        await cloudApi("/v1/trust/device", "PUT", { grant }).catch(() => undefined);
      }
    }
    saveState();
    trustLastSyncAt = Date.now();
    trustLastError = undefined;
    emitHostStatus();
  } catch (error) {
    trustLastError = errorText(error);
    emitHostStatus();
    // Cloud trust sync is best-effort; the relay link itself reports connectivity.
  } finally {
    trustSyncRunning = false;
    clearTimeout(trustSyncTimer);
    trustSyncTimer = setTimeout(() => void syncDelegatedTrust(), TRUST_SYNC_MS);
    trustSyncTimer.unref?.();
  }
}

function scheduleDelegatedTrustSync(delay = 50) {
  clearTimeout(trustSyncTimer);
  trustSyncTimer = setTimeout(() => void syncDelegatedTrust(), delay);
  trustSyncTimer.unref?.();
}

function delegatedPackage() {
  const trust = state.trust;
  if (!trust?.anchor || !trust.hostCertificate) return undefined;
  return { account: trust.account, anchor: trust.anchor, hostCertificate: trust.hostCertificate };
}

async function issueDeviceGrant(device) {
  try {
    const trust = state.trust;
    if (!trust?.anchor || !trust.hostCertificate || !trust.hostKeyPair?.privateKey || !device.delegatedPublicKey) return undefined;
    const grant = await createDeviceGrant({
      account: trust.account,
      anchor: trust.anchor,
      deviceId: device.id,
      deviceName: device.name,
      platform: device.platform,
      role: device.role,
      devicePublicKey: device.delegatedPublicKey,
      scope: device.scope === CLIENT_SCOPE_READ_ONLY ? CLIENT_SCOPE_READ_ONLY : CLIENT_SCOPE_FULL_CONTROL,
      hostCertificate: trust.hostCertificate,
      hostPrivateKey: trust.hostKeyPair.privateKey,
    });
    if (cloud.url && cloud.token) await cloudApi("/v1/trust/device", "PUT", { grant }).catch(() => undefined);
    return { ...delegatedPackage(), grant };
  } catch {
    return undefined;
  }
}

async function delegatedVerdict(grant, deviceId) {
  mergeState();
  if (!grant || typeof grant !== "object" || grant.deviceId !== deviceId) return { ok: false, code: "auth_failed", message: "The delegated credential is invalid" };
  if (state.revoked[deviceId]) return { ok: false, code: "revoked", message: "This device was revoked on this computer" };
  const trust = state.trust;
  if (!trust?.anchor || !trust.hostCertificate || !trust.hostKeyPair?.publicKey) return { ok: false, code: "not_allowed", message: "Delegated trust is not enrolled on this computer" };
  if (trust.hostCertificate.hostPublicKey !== trust.hostKeyPair.publicKey) return { ok: false, code: "not_allowed", message: "This computer's delegated host key changed" };
  const ok = await validateDelegatedChain({
    grant,
    hostCertificate: trust.hostCertificate,
    anchor: trust.anchor,
    account: trust.account,
    hostId: state.hostId,
    deviceId,
  }).catch(() => false);
  if (!ok) return { ok: false, code: "auth_failed", message: "The delegated credential chain is invalid" };
  return { ok: true, grant };
}

// ── The relay ─────────────────────────────────────────────────────────────────────

/**
 * The one outgoing connection to the cloud the user signed in to. Each device
 * that asks the relay for this computer becomes a channel on it: text frames
 * open and close channels, binary frames carry a channel's packets behind a
 * four-byte channel number.
 */
const cloud = {
  url: undefined,
  token: undefined,
  socket: undefined,
  linked: false,
  channels: new Map(),
  retry: undefined,
  attempts: 0,
  ping: undefined,
  heardAt: 0,
};

async function refreshCloudHealth() {
  if (!cloud.url) {
    cloudHealth = { healthy: false };
    emitHostStatus();
    return;
  }
  if (cloudHealth.probing) return;
  const url = cloud.url;
  const started = Date.now();
  cloudHealth = { ...cloudHealth, probing: true };
  try {
    const response = await requestHttp(`${url}/healthz`, { timeoutMs: 4_000 });
    const body = await response.json().catch(() => ({}));
    if (url !== cloud.url) return;
    cloudHealth = {
      healthy: response.ok && body?.service === "pipi-cloud",
      latencyMs: Date.now() - started,
      checkedAt: Date.now(),
      ...(typeof body?.region === "string" ? { region: body.region } : {}),
      ...(typeof body?.version === "string" ? { version: body.version } : {}),
      ...(Array.isArray(body?.endpoints) ? { endpointCount: body.endpoints.length } : {}),
      ...(response.ok ? {} : { error: `relay answered ${response.status}` }),
    };
  } catch (error) {
    if (url !== cloud.url) return;
    cloudHealth = { healthy: false, latencyMs: Date.now() - started, checkedAt: Date.now(), error: errorText(error) };
  }
  emitHostStatus();
}

function emitCloud(stateName, message) {
  emit({ type: "cloud", state: stateName, ...(message ? { message } : {}) });
  emitHostStatus();
  if (stateName === "online" || stateName === "connecting") void refreshCloudHealth();
}

function dropCloud() {
  clearTimeout(cloud.retry);
  clearInterval(cloud.ping);
  cloud.retry = undefined;
  cloud.ping = undefined;
  const socket = cloud.socket;
  cloud.socket = undefined;
  cloud.linked = false;
  for (const channel of cloud.channels.values()) channel.end();
  cloud.channels.clear();
  if (socket) {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try {
      socket.close();
    } catch {}
  }
}

function writeMeshCloudSnapshot(url, token) {
  try {
    const file = path.join(dataDir, "remote", "mesh-cloud.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!url || !token) {
      fs.rmSync(file, { force: true });
      return;
    }
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({ url, token, savedAt: Date.now() }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  } catch {}
}

function configureCloud(next) {
  const url = next?.url ? String(next.url).replace(/\/+$/, "") : undefined;
  const token = next?.token || undefined;
  if (url === cloud.url && token === cloud.token) return;
  dropCloud();
  cloud.url = url;
  cloud.token = token;
  cloud.attempts = 0;
  writeMeshCloudSnapshot(url, token);
  if (url && token) {
    connectCloud();
    ensureDaemonMonitor();
    scheduleDelegatedTrustSync();
    void refreshCloudHealth();
  } else {
    clearTimeout(trustSyncTimer);
    cloudHealth = { healthy: false };
    emitCloud("off");
  }
  emitHostStatus();
}

function retryCloud() {
  if (!cloud.url || !cloud.token || cloud.retry) return;
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(cloud.attempts++, 5));
  cloud.retry = setTimeout(() => {
    cloud.retry = undefined;
    connectCloud();
  }, delay);
}

function connectCloud() {
  dropCloud();
  // A blackout a test is holding over this computer covers the relay the same as the local listener.
  const blackout = unreachableUntil - Date.now();
  if (blackout > 0) {
    cloud.retry = setTimeout(() => {
      cloud.retry = undefined;
      connectCloud();
    }, blackout);
    cloud.retry.unref?.();
    return;
  }
  emitCloud("connecting");
  let socket;
  try {
    socket = new WebSocket(`${cloud.url.replace(/^http/i, "ws")}/v1/host`);
  } catch (error) {
    emitCloud("error", errorText(error));
    return retryCloud();
  }
  socket.binaryType = "arraybuffer";
  cloud.socket = socket;
  const sendJson = (record) => {
    if (socket.readyState === 1) socket.send(JSON.stringify(record));
  };
  // `key` is this host's long proof of identity: the account's token alone could be replayed
  // by whoever stole it, the key lives only in this host's state file. The cloud refuses a mismatch.
  socket.onopen = () => sendJson({ t: "auth", token: cloud.token, host: { ...hostInfo(), key: state.hostKey } });
  socket.onmessage = (event) => {
    cloud.heardAt = Date.now();
    if (typeof event.data !== "string") {
      const bytes = new Uint8Array(event.data);
      if (bytes.length < 4) return;
      const id = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
      cloud.channels.get(id)?.push(bytes.subarray(4));
      return;
    }
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.t === "ready") {
      cloud.linked = true;
      cloud.attempts = 0;
      emitCloud("online");
      emitPairing();
    } else if (message.t === "error") {
      // The sign-in is no longer good: trying again cannot help until the app signs in anew.
      const fatal = message.code === "unauthorized";
      emitCloud(fatal ? "signed_out" : "error", String(message.message || message.code || ""));
      if (fatal) {
        cloud.token = undefined;
        dropCloud();
      }
    } else if (message.t === "open" && typeof message.ch === "number") {
      const id = message.ch;
      const queue = createPacketQueue();
      cloud.channels.set(id, queue);
      const pipe = {
        read: () => queue.read(),
        write: (packet) => {
          if (socket.readyState !== 1 || cloud.channels.get(id) !== queue) return;
          const framed = new Uint8Array(packet.length + 4);
          new DataView(framed.buffer).setUint32(0, id);
          framed.set(packet, 4);
          socket.send(framed);
        },
        close: () => {
          if (cloud.channels.get(id) !== queue) return;
          cloud.channels.delete(id);
          queue.end();
          sendJson({ t: "close", ch: id });
        },
      };
      // The relay's channel is the closest thing to a peer identity here; the vouched account is better.
      const account = typeof message.account === "string" ? message.account : undefined;
      void welcome(pipe, "relay", account, account ?? `ch${id}`).catch((error) => emit({ type: "error", message: errorText(error) }));
    } else if (message.t === "close" && typeof message.ch === "number") {
      const queue = cloud.channels.get(message.ch);
      cloud.channels.delete(message.ch);
      queue?.end();
    }
  };
  const lost = () => {
    if (cloud.socket !== socket) return;
    const wasLinked = cloud.linked;
    dropCloud();
    if (!cloud.token) return;
    emitCloud(wasLinked ? "connecting" : "error", wasLinked ? undefined : "The cloud could not be reached");
    retryCloud();
  };
  socket.onclose = lost;
  socket.onerror = lost;
  cloud.heardAt = Date.now();
  // A link that went quiet without closing (a sleeping laptop's) is dropped and made again.
  cloud.ping = setInterval(() => {
    if (Date.now() - cloud.heardAt > 75_000) return lost();
    sendJson({ t: "ping" });
  }, 30_000);
}

function wakeCloud() {
  if (!cloud.url || !cloud.token) return;
  const sock = cloud.socket;
  if (sock && sock.readyState === 1) {
    const sentAt = Date.now();
    try {
      sock.send(JSON.stringify({ t: "ping" }));
    } catch {
      cloud.attempts = 0;
      return connectCloud();
    }
    const timer = setTimeout(() => {
      if (cloud.socket === sock && cloud.heardAt < sentAt) {
        cloud.attempts = 0;
        connectCloud();
      }
    }, 4_000);
    timer.unref?.();
    return;
  }
  clearTimeout(cloud.retry);
  cloud.retry = undefined;
  cloud.attempts = 0;
  connectCloud();
}

// ── Endpoint tracking ─────────────────────────────────────────────────────────────

let lastEndpointsKey = "";
let refreshingEndpoints = false;

function announceEndpointsIfChanged({ forceEmit = false, notifySessions = true } = {}) {
  const ep = endpointsInfo();
  const addr = addresses();
  const key = JSON.stringify({ ep, addr });
  const changed = key !== lastEndpointsKey;
  if (!changed && !forceEmit) return false;
  lastEndpointsKey = key;
  emit({ type: "endpoints", endpoints: ep, addresses: addr });
  emit({ type: "addresses", addresses: addr, endpoints: ep });
  if (changed) {
    emitPairing();
    if (cloud.socket?.readyState === 1) cloud.socket.send(JSON.stringify({ t: "update", host: hostInfo() }));
    if (notifySessions) {
      const snapshot = describeApp();
      for (const session of sessions.values()) session.reliable.send({ op: "host", data: snapshot });
    }
  }
  return changed;
}

async function refreshEndpoints({ useCli = true, forceEmit = false } = {}) {
  if (refreshingEndpoints) return;
  refreshingEndpoints = true;
  try {
    tailscaleState = await detectTailscale({ port, cli: useCli && process.env.PIPI_DISABLE_TAILSCALE_CLI !== "1" });
    announceEndpointsIfChanged({ forceEmit });
  } catch {
    // Best-effort discovery; keep the last known state.
    if (forceEmit) announceEndpointsIfChanged({ forceEmit: true });
  } finally {
    refreshingEndpoints = false;
  }
}

// ── Standalone local control channel ─────────────────────────────────────────────
//
// In `--standalone` mode the parent process is not the lifecycle owner. Desktop
// bridges and the CLI attach over a loopback-only NDJSON socket instead; the
// random token in `<dataDir>/remote/host-control.json` is the authority. The
// wire carries the same commands/events as stdin/stdout, so an attaching app
// sees a host that looks exactly like one it spawned itself.
let controlServer;
let controlToken;
let controlPort = 0;

function writeControl(conn, record) {
  try {
    if (!conn.destroyed) conn.write(`${JSON.stringify(record)}\n`);
  } catch {}
}

function controlSnapshot(conn) {
  writeControl(conn, {
    type: "hello",
    hostId: state.hostId,
    name: app.name,
    port,
    controlPort,
    role: hostRole(),
    capabilities: hostCapabilities(),
    ...runtimeInfo(),
  });
  writeControl(conn, { type: "ready", hostId: state.hostId, name: app.name, port, addresses: addresses(), endpoints: endpointsInfo(), role: hostRole(), capabilities: hostCapabilities(), ...runtimeInfo() });
  writeControl(conn, hostStatusPayload());
  void refreshMeshDevices();
  writeControl(conn, { type: "devices", devices: devicesPayload() });
  const ep = endpointsInfo();
  writeControl(conn, { type: "endpoints", endpoints: ep, addresses: addresses() });
  writeControl(conn, { type: "cloud", state: cloud.linked ? "online" : cloud.url && cloud.token ? "connecting" : "off" });
  const pair = pairingPayload();
  if (pair) writeControl(conn, pair);
}

function handleControlConnection(conn) {
  conn.setEncoding("utf8");
  let buffer = "";
  let authenticated = false;
  const expire = setTimeout(() => {
    if (!authenticated) conn.destroy();
  }, 5_000);
  expire.unref?.();
  conn.on("error", () => {});
  conn.on("close", () => {
    clearTimeout(expire);
    controlClients.delete(conn);
  });
  conn.on("data", (chunk) => {
    buffer += chunk;
    let consumed = false;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      consumed = true;
      if (!line) continue;
      let command;
      try {
        command = JSON.parse(line);
      } catch {
        continue;
      }
      if (!authenticated) {
        if (command?.type !== "hello" || command.token !== controlToken) {
          conn.destroy();
          return;
        }
        authenticated = true;
        clearTimeout(expire);
        controlClients.add(conn);
        controlSnapshot(conn);
        continue;
      }
      try {
        handleCommand(command);
      } catch (error) {
        writeControl(conn, { type: "error", message: errorText(error) });
      }
    }
    if (consumed) buffer = detachString(buffer);
  });
}

function startControlChannel() {
  if (!standalone) return Promise.resolve(0);
  controlToken = toBase64Url(randomBytes(24));
  controlServer = net.createServer(handleControlConnection);
  controlServer.on("error", (error) => emit({ type: "error", message: `Could not listen for local control: ${errorText(error)}` }));
  return new Promise((resolve, reject) => {
    controlServer.once("error", reject);
    controlServer.listen(0, "127.0.0.1", () => {
      controlServer.off("error", reject);
      controlPort = controlServer.address().port;
      resolve(controlPort);
    });
  });
}

function writeHostControlFile() {
  if (!standalone || !controlPort) return;
  fs.mkdirSync(path.dirname(hostControlFile), { recursive: true });
  const record = { pid: process.pid, port: controlPort, token: controlToken, hostId: state.hostId, listenPort: port, started: Date.now() };
  const temp = `${hostControlFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, hostControlFile);
}

function removeHostControlFile() {
  try {
    const record = JSON.parse(fs.readFileSync(hostControlFile, "utf8"));
    if (record?.pid === process.pid) fs.unlinkSync(hostControlFile);
  } catch {}
}

function saveHostConfigSnapshot(command) {
  if (!standalone) return;
  try {
    fs.mkdirSync(path.dirname(hostConfigFile), { recursive: true });
    const snapshot = { ...command, savedAt: Date.now() };
    const temp = `${hostConfigFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, hostConfigFile);
    if (process.platform !== "win32") fs.chmodSync(hostConfigFile, 0o600);
  } catch (error) {
    emit({ type: "error", message: `Could not persist remote-host configuration: ${errorText(error)}` });
  }
}

function readHostConfigSnapshot() {
  try {
    const parsed = JSON.parse(fs.readFileSync(hostConfigFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Re-applies the last persisted `configure` before the first client attaches.
// Explicit command-line flags win over the snapshot; the snapshot is how a
// headless host survives both the desktop and the desktop's preferences process.
 */
function applyHostConfigSnapshot() {
  const snapshot = readHostConfigSnapshot();
  const { cloud: savedCloud, customEndpoint: savedCustom, type: _type, savedAt: _savedAt, ...rest } = snapshot || {};
  for (const [key, value] of Object.entries(rest)) {
    if (!(key in app) || explicitArgKeys.has(key) || value === undefined) continue;
    app[key] = value;
  }
  if (!explicitArgKeys.has("customEndpoint") && savedCustom !== undefined) customEndpoint = normalizeCustomEndpoint(savedCustom);
  const cliCloud = config.cloudUrl ? { url: config.cloudUrl, token: config.cloudToken } : undefined;
  if (cliCloud?.url) configureCloud(cliCloud);
  else if (savedCloud !== undefined) configureCloud(savedCloud || undefined);
  if (explicitArgKeys.has("name") && typeof config.name === "string" && config.name) app.name = config.name;
}

// ── The desktop app ───────────────────────────────────────────────────────────────

/** Mirrors the desktop/headless host configuration into the local session daemon. */
function syncDaemonConfiguration() {
  void daemonControlCall("workspaces", { paths: app.workspaces }, 5_000).catch(() => undefined);
  void daemonControlCall(
    "config",
    {
      overrides: app.agentOverrides,
      customAgents: app.customAgents,
      allowAgentTools: app.agentSessionTools,
      sendScope: app.agentSendScope,
      maxDepth: app.sessionTreeDepth,
      maxRunning: app.sessionTreeMax,
      worktreeDefault: app.worktreeIsolationDefault,
      meshAutoTrust: app.meshAutoTrust !== false,
    },
    5_000,
  ).catch(() => undefined);
}

function handleCommand(command) {
  switch (command.type) {
    case "configure": {
      saveHostConfigSnapshot(command);
      const { cloud: nextCloud, customEndpoint: nextCustom, type: _type, savedAt: _savedAt, ...rest } = command;
      const renamed = typeof rest.name === "string" && rest.name && rest.name !== app.name;
      const before = JSON.stringify(app);
      for (const [key, value] of Object.entries(rest)) if (key in app && value !== undefined) app[key] = value;
      let hostBroadcast = false;
      if ("customEndpoint" in command) {
        const normalized = normalizeCustomEndpoint(nextCustom);
        if (normalized !== customEndpoint) {
          customEndpoint = normalized;
          hostBroadcast = announceEndpointsIfChanged();
        }
      }
      if ("cloud" in command) configureCloud(nextCloud);
      syncDaemonConfiguration();
      if (renamed && cloud.socket?.readyState === 1) cloud.socket.send(JSON.stringify({ t: "update", host: hostInfo() }));
      // A device that is connected follows what changed: a project added at the computer, a session archived there.
      if (!hostBroadcast && JSON.stringify(app) !== before) for (const session of sessions.values()) session.reliable.send({ op: "host", data: describeApp() });
      emitHostStatus();
      void refreshMeshDevices();
      return;
    }
    case "host_status":
      emitHostStatus(true);
      return;
    case "mesh_refresh":
      void refreshMeshDevices();
      return;
    case "mesh_pair":
      void meshPairCommand(command);
      return;
    case "mesh_remove":
      void meshRemoveCommand(command);
      return;
    case "mesh_set_scope":
      void meshSetScopeCommand(command);
      return;
    case "mesh_test":
      void meshTestCommand(command);
      return;
    case "mesh_tool":
      void meshToolCommand(command);
      return;
    case "ssh_probe":
      void sshProbeCommand(command);
      return;
    case "ssh_onboard":
      void sshOnboardCommand(command);
      return;
    case "pairing_start":
      return startPairing(command);
    case "pairing_cancel":
      return cancelPairing();
    case "approve":
      return approvals.get(command.requestId)?.decide(Boolean(command.allow));
    case "revoke":
      return revokeDevice(command.deviceId);
    case "set_device_scope":
      return setDeviceScope(command.deviceId, command.scope);
    case "refresh_endpoints":
      void refreshEndpoints({ useCli: true, forceEmit: true });
      return;
    case "wake":
      void refreshEndpoints({ useCli: true });
      wakeCloud();
      return;
    case "shutdown":
      // Explicit local control-channel shutdown: unlike stdin closing in bridge
      // mode, this is the one command that intentionally ends a standalone host.
      setTimeout(shutdown, 10).unref?.();
      return;
    // Tests only: the network between a device and this computer goes away for `ms` (every connection is
    // cut and none is taken meanwhile), as a phone walking out of range sees it.
    case "test_drop": {
      if (!process.env.PIPI_REMOTE_TEST_CODE) return;
      unreachableUntil = Date.now() + (Number(command.ms) || 0);
      for (const socket of deviceSockets) socket.terminate();
      // The relay is part of the network a phone loses too: its channels end and the link remakes after.
      for (const channel of cloud.channels.values()) channel.end();
      cloud.channels.clear();
      cloud.socket?.close();
      return;
    }
  }
}

function shutdown() {
  for (const session of [...sessions.values()]) endSession(session);
  dropCloud();
  resetDaemonControl();
  try {
    controlServer?.close();
  } catch {}
  removeHostControlFile();
  server.close();
  process.exit(0);
}

let stdinBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk;
  let consumed = false;
  for (let end = stdinBuffer.indexOf("\n"); end !== -1; end = stdinBuffer.indexOf("\n")) {
    const line = stdinBuffer.slice(0, end).trim();
    stdinBuffer = stdinBuffer.slice(end + 1);
    consumed = true;
    if (!line) continue;
    try {
      handleCommand(JSON.parse(line));
    } catch (error) {
      emit({ type: "error", message: errorText(error) });
    }
  }
  if (consumed) stdinBuffer = detachString(stdinBuffer);
});
// Managed mode keeps the original contract: the desktop closing stdin ends the
// host. Standalone mode deliberately does not — a bridge/window may come and go
// while phones and mesh peers keep their channels.
if (!standalone) process.stdin.on("end", shutdown);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, shutdown);

try {
  port = await listen(Number(config.port) || DEFAULT_PORT);
} catch (error) {
  emit({ type: "error", message: `Could not listen for devices: ${errorText(error)}` });
  process.exit(1);
}
if (standalone) {
  try {
    await startControlChannel();
  } catch (error) {
    emit({ type: "error", message: `Could not listen for local control: ${errorText(error)}` });
    process.exit(1);
  }
}
tailscaleState = buildTailscaleEndpoints(tailscaleIpsFromInterfaces(), port);
applyHostConfigSnapshot();
saveState();
writeHostControlFile();
const initialEndpoints = endpointsInfo();
const initialAddresses = addresses();
lastEndpointsKey = JSON.stringify({ ep: initialEndpoints, addr: initialAddresses });
emit({ type: "ready", hostId: state.hostId, name: app.name, port, addresses: initialAddresses, endpoints: initialEndpoints, role: hostRole(), capabilities: hostCapabilities(), ...runtimeInfo() });
emitHostStatus(true);
emitDevices();
if (config.pair === true) startPairing();
if (standalone) {
  // A headless host only makes sense with a daemon that outlives every viewer.
  // The monitor doubles as the offline-push trigger subscription.
  void daemonControlCall("config", { linger: true }, 8_000).catch(() => undefined);
}
void refreshEndpoints({ useCli: true });

// A laptop changes networks: tell the app (and the relay, for devices that ask it where this computer is).
let pollTick = 0;
setInterval(() => {
  pollTick++;
  // Interfaces refresh every 15s; full Tailscale CLI probe runs every 60s or when interfaces change.
  const ifaceChanged = announceEndpointsIfChanged();
  if (ifaceChanged || pollTick % 4 === 0) void refreshEndpoints({ useCli: true });
}, 15_000).unref();


// Relay node metadata is small and changes independently of the E2EE relay socket.
setInterval(() => {
  if (cloud.url && cloud.token) void refreshCloudHealth();
}, 30_000).unref();
