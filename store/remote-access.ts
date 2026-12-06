import { batch, effect, lifecycle, Notifications, signal, Storage, untracked, wakeCount } from "nsh";
import { tr } from "../lib/i18n";
import type { Transport } from "../pi/client";
import { createLineSplitter } from "../pi/jsonl";
import type { Route } from "../remote/client";
import {
  type CloudAccount,
  CloudError,
  createRelayInvite,
  normalizeCloudUrl,
  removeHost,
  signInWithSecret,
  signOut,
  startSignIn,
  verifySignIn,
} from "../remote/cloud";
import {
  classifyEndpoint,
  type HostEndpoints,
  isTailscaleIp,
  parsePairingLink,
  type TailscaleEndpoints,
} from "../sidecar/remote-protocol.mjs";
import { pushDaemonConfig, toast } from "./app";
import { backend } from "./backend";
import { loadMobileBeta, mobileBetaEnabled } from "./mobile-beta";
import {
  agentSendScope,
  agentSessionTools,
  archivedSessions,
  ensureWorkspaceListed,
  forgetWorkspace,
  lastActiveWorkspace,
  preferredAgentId,
  preferredRuntimeMode,
  recentWorkspaces,
  runInBackground,
  sessionTreeDepth,
  sessionTreeMax,
  setSessionArchived,
  storedAgentOverrides,
  storedCustomAgents,
  worktreeIsolationDefault,
} from "./prefs";

export type { HostEndpoints, Route, TailscaleEndpoints };

/**
 * Remote access on the computer: whether the user's phone may drive this
 * computer's agents, which devices are paired, and the cloud account that
 * lets them reach it from anywhere (`docs/remote.md`).
 *
 * The work is the daemon's (`sidecar/remote-host.mjs`); this module starts
 * it, tells it what the app knows (the projects, the agents' settings, the
 * sign-in) and mirrors what it reports. Off by default: nothing listens until
 * the user turns it on.
 */

const KEY = "pipi.remote-access.v1";

interface Stored {
  enabled: boolean;
  /** Keep the daemon and remote host online after the desktop window closes. */
  headless?: boolean;
  cloud?: CloudAccount;
  /** The server last typed into the sign-in form. */
  cloudUrl?: string;
  /** Optional custom direct endpoint (`https://…` or `host:port`), e.g. Tailscale Serve/Funnel or reverse proxy. */
  customEndpoint?: string;
  /** Whether same-account computers may discover and trust one another as mesh peers. Default on. */
  meshAutoTrust?: boolean;
}

export type MeshRoute = Route | "local";

export interface MeshComputer {
  id: string;
  name: string;
  platform: string;
  role: "desktop" | "headless" | "mobile" | string;
  online: boolean;
  connectionState?: string;
  route?: MeshRoute;
  endpoint?: string;
  scope: "full-control" | "read-only";
  addresses: string[];
  lastSeenAt?: number;
  self?: boolean;
  direction?: "self" | "inbound" | "outbound" | "both";
  meshPeer?: boolean;
  inbound?: boolean;
  pairedDeviceId?: string;
  inboundOnline?: boolean;
  inboundRoute?: Route;
  lastError?: string;
}

export interface RemoteHostStatus {
  hostId: string;
  name: string;
  pid: number;
  startedAt: number;
  standalone: boolean;
  mode: "headless" | "managed" | string;
  role: string;
  capabilities: string[];
  listenPort: number;
  controlPort: number | null;
  cloud: {
    state: "off" | "connecting" | "online" | "error" | "signed_out" | string;
    url?: string;
    healthy?: boolean;
    latencyMs?: number;
    checkedAt?: number;
    region?: string;
    version?: string;
    endpointCount?: number;
    error?: string;
  };
  trust: {
    autoMesh: boolean;
    enrolled: boolean;
    account?: string;
    accountEmail?: string;
    anchorId?: string;
    certified: boolean;
    meshDeviceId?: string;
    meshGrantReady: boolean;
    lastSyncAt?: number;
    lastError?: string;
  };
  at: number;
}

export interface SshStep {
  id: string;
  label: string;
  status: "running" | "done" | "failed" | string;
  message?: string;
  at?: number;
}

export interface SshOnboardResult {
  hostId?: string;
  hostName?: string;
  pairingLink: string;
  systemdSnippet: string;
  launchdSnippet: string;
  steps: SshStep[];
  probe?: Record<string, unknown>;
  peer?: { id?: string; name?: string };
}

export interface PairedDevice {
  id: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
  /** How it was paired: on the local network, or through the cloud. */
  route: "lan" | "relay";
  /** Live transport route while connected (`"lan" | "tailscale" | "direct" | "relay"`). */
  activeRoute?: Route;
  account?: string;
  online: boolean;
  /** Host-owned daemon control scope; pre-M3 pairings default to full control. */
  scope: "full-control" | "read-only";
}

/** A pairing code on offer: what the QR code holds, until `expiresAt`. */
export interface PairingOffer {
  code: string;
  link: string;
  expiresAt: number;
  /** Whether the pairing QR carries a one-time relay invite (`rt`) for 1-scan phone onboarding. */
  hasRelayInvite: boolean;
}

/** A device of the account asking to be let in: both screens show `sas`. */
export interface AccessRequest {
  requestId: string;
  sas: string;
  account?: string;
  device: { name: string; platform: string };
}

export type HostPhase =
  | { name: "off" }
  | { name: "starting" }
  | { name: "ready"; hostId: string; computerName: string; port: number; addresses: string[] }
  | { name: "failed"; detail: string };

/** `signed_out`: the cloud no longer takes the stored sign-in. */
export type CloudLink = { state: "off" | "connecting" | "online" | "error" | "signed_out"; message?: string };

const stored = signal<Stored>({ enabled: false });
const phase = signal<HostPhase>({ name: "off" });
const endpoints = signal<HostEndpoints | undefined>(undefined);
const devices = signal<PairedDevice[]>([]);
const offer = signal<PairingOffer | undefined>(undefined);
const requests = signal<AccessRequest[]>([]);
const cloudLink = signal<CloudLink>({ state: "off" });
const meshComputers = signal<MeshComputer[]>([]);
const meshDevicesError = signal<string | undefined>(undefined);
const hostStatus = signal<RemoteHostStatus | undefined>(undefined);
const sshSteps = signal<Record<string, SshStep[]>>({});
const latestSshRequestId = signal<string | undefined>(undefined);

export const remoteAccessEnabled = () => stored().enabled;
export const remoteHeadlessEnabled = () => stored().headless === true;
export const remoteAccessAvailable = () => mobileBetaEnabled() && backend().startRemoteHost !== undefined;
export const remoteHostPhase = () => phase();
export const hostEndpoints = () => endpoints();
export const customEndpoint = () => stored().customEndpoint ?? "";
export const pairedDevices = () => devices();
export const pairingOffer = () => offer();
export const pendingAccessRequest = () => requests()[0];
export const desktopCloudAccount = () => stored().cloud;
export const desktopCloudUrl = () => stored().cloudUrl ?? "";
export const desktopCloudLink = () => cloudLink();
export const meshComputerList = () => meshComputers();
export const meshComputerError = () => meshDevicesError();
export const remoteHostStatus = () => hostStatus();
export const sshProgressSteps = (requestId: string) => sshSteps()[requestId] ?? [];
export const latestSshSteps = () => {
  const id = latestSshRequestId();
  return id ? (sshSteps()[id] ?? []) : [];
};
export const meshAutoTrustEnabled = () => stored().meshAutoTrust !== false;

let host: Transport | undefined;
let generation = 0;
let pairingEpoch = 0;
let loaded = false;

function change(patch: Partial<Stored>) {
  stored.set({ ...stored(), ...patch });
  Storage.setItem(KEY, JSON.stringify(stored())).catch(() => undefined);
}

function send(command: Record<string, unknown>) {
  if (!host) return;
  try {
    void Promise.resolve(host.write(`${JSON.stringify(command)}\n`)).catch(() => undefined);
  } catch {
    // The daemon is gone; its exit handler says so.
  }
}

function parseRoute(value: unknown): Route | undefined {
  return value === "lan" || value === "tailscale" || value === "direct" || value === "relay" ? value : undefined;
}

function extractHostPart(addr: string): string {
  const trimmed = addr.trim();
  if (/^(https?|wss?):\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.replace(/^\[|\]$/g, "");
    } catch {
      return "";
    }
  }
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 1 ? trimmed.slice(1, end) : "";
  }
  const first = trimmed.indexOf(":");
  const last = trimmed.lastIndexOf(":");
  return first !== -1 && first === last ? trimmed.slice(0, first) : trimmed;
}

function normalizeEndpoints(raw: unknown, fallbackAddresses: string[] = []): HostEndpoints {
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const lan = Array.isArray(obj.lan) ? obj.lan.filter((v): v is string => typeof v === "string") : [];
    const ts = obj.tailscale && typeof obj.tailscale === "object" ? (obj.tailscale as Record<string, unknown>) : {};
    const tsAddresses = Array.isArray(ts.addresses) ? ts.addresses.filter((v): v is string => typeof v === "string") : [];
    const tailscale: TailscaleEndpoints = {
      online: Boolean(ts.online),
      ...(typeof ts.ip4 === "string" && ts.ip4 ? { ip4: ts.ip4 } : {}),
      ...(typeof ts.ip6 === "string" && ts.ip6 ? { ip6: ts.ip6 } : {}),
      ...(typeof ts.dnsName === "string" && ts.dnsName ? { dnsName: ts.dnsName } : {}),
      ...(typeof ts.serveUrl === "string" && ts.serveUrl ? { serveUrl: ts.serveUrl } : {}),
      addresses: tsAddresses,
    };
    const custom = typeof obj.custom === "string" && obj.custom.trim() ? obj.custom.trim() : undefined;
    return { lan, tailscale, ...(custom ? { custom } : {}) };
  }
  const lan: string[] = [];
  const tsAddresses: string[] = [];
  let ip4: string | undefined;
  let ip6: string | undefined;
  let dnsName: string | undefined;
  let serveUrl: string | undefined;
  let custom: string | undefined;
  for (const addr of fallbackAddresses) {
    if (typeof addr !== "string" || !addr.trim()) continue;
    const kind = classifyEndpoint(addr);
    if (kind === "tailscale") {
      tsAddresses.push(addr);
      const hostPart = extractHostPart(addr);
      if (/^https:\/\//i.test(addr)) serveUrl ??= addr;
      if (hostPart.toLowerCase().endsWith(".ts.net")) dnsName ??= hostPart.toLowerCase();
      else if (isTailscaleIp(hostPart)) {
        if (hostPart.includes(":")) ip6 ??= hostPart;
        else ip4 ??= hostPart;
      }
    } else if (kind === "direct") {
      custom ??= addr;
    } else {
      lan.push(addr);
    }
  }
  const tailscale: TailscaleEndpoints = {
    online: tsAddresses.length > 0,
    ...(ip4 ? { ip4 } : {}),
    ...(ip6 ? { ip6 } : {}),
    ...(dnsName ? { dnsName } : {}),
    ...(serveUrl ? { serveUrl } : {}),
    addresses: tsAddresses,
  };
  return { lan, tailscale, ...(custom ? { custom } : {}) };
}

/**
 * What the daemon hands a device about this app: the projects, how agents are set up here, which sessions
 * are archived, and the rules of the session daemon. The device takes them as its own (`adoptHostPrefs`):
 * the two drive one session daemon, and must not tell it different things.
 */
function configuration() {
  const cloud = stored().cloud;
  const custom = stored().customEndpoint;
  return {
    type: "configure",
    workspaces: recentWorkspaces(),
    activeWorkspace: lastActiveWorkspace(),
    agentOverrides: storedAgentOverrides(),
    customAgents: storedCustomAgents(),
    defaultAgentId: preferredAgentId(),
    runtimeMode: preferredRuntimeMode(),
    archivedSessions: archivedSessions(),
    agentSessionTools: agentSessionTools(),
    agentSendScope: agentSendScope(),
    sessionTreeDepth: sessionTreeDepth(),
    sessionTreeMax: sessionTreeMax(),
    worktreeIsolationDefault: worktreeIsolationDefault(),
    runInBackground: runInBackground(),
    customEndpoint: custom || null,
    meshAutoTrust: stored().meshAutoTrust !== false,
    cloud: cloud ? { url: cloud.url, token: cloud.token } : null,
  };
}

/** Whether the daemon has reported its devices once: a device in a later report that was not in the last is newly paired. */
let devicesKnown = false;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
const meshToolPending = new Map<string, Pending>();
const meshActionPending = new Map<string, Pending>();
const sshPending = new Map<string, Pending>();
let requestSeq = 0;

function nextRequestId(prefix: string) {
  requestSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${requestSeq}`;
}

function clearPending(map: Map<string, Pending>, error: Error) {
  for (const pending of map.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  map.clear();
}

function finishPending(map: Map<string, Pending>, requestId: unknown, ok: boolean, value: unknown) {
  if (typeof requestId !== "string") return false;
  const pending = map.get(requestId);
  if (!pending) return false;
  map.delete(requestId);
  clearTimeout(pending.timer);
  if (ok) pending.resolve(value);
  else pending.reject(new Error(typeof value === "string" ? value : "The remote host command failed"));
  return true;
}

function hostRequest<T>(type: string, payload: Record<string, unknown>, pending: Map<string, Pending>, timeoutMs = 35_000): Promise<T> {
  if (!host) return Promise.reject(new Error("Remote access is not running"));
  const requestId = nextRequestId(type.replace(/[^a-z]+/g, "_"));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error("The remote host did not answer"));
    }, timeoutMs);
    pending.set(requestId, { resolve: resolve as (value: unknown) => void, reject, timer });
    send({ type, ...payload, requestId });
  });
}

function normalizeMeshComputer(raw: Record<string, unknown>): MeshComputer {
  const route = raw.route === "lan" || raw.route === "tailscale" || raw.route === "direct" || raw.route === "relay" || raw.route === "local" ? raw.route : undefined;
  return {
    id: String(raw.id ?? ""),
    name: String(raw.name ?? "Computer"),
    platform: String(raw.platform ?? "unknown"),
    role: String(raw.role ?? "desktop"),
    online: Boolean(raw.online),
    ...(typeof raw.connectionState === "string" ? { connectionState: raw.connectionState } : {}),
    ...(route ? { route } : {}),
    ...(typeof raw.endpoint === "string" ? { endpoint: raw.endpoint } : {}),
    scope: raw.scope === "read-only" ? "read-only" : "full-control",
    addresses: Array.isArray(raw.addresses) ? raw.addresses.filter((entry): entry is string => typeof entry === "string") : [],
    ...(Number.isFinite(raw.lastSeenAt) ? { lastSeenAt: Number(raw.lastSeenAt) } : {}),
    ...(raw.self === true ? { self: true } : {}),
    ...(typeof raw.direction === "string" ? { direction: raw.direction as MeshComputer["direction"] } : {}),
    ...(raw.meshPeer !== undefined ? { meshPeer: Boolean(raw.meshPeer) } : {}),
    ...(raw.inbound !== undefined ? { inbound: Boolean(raw.inbound) } : {}),
    ...(typeof raw.pairedDeviceId === "string" ? { pairedDeviceId: raw.pairedDeviceId } : {}),
    ...(raw.inboundOnline !== undefined ? { inboundOnline: Boolean(raw.inboundOnline) } : {}),
    ...(typeof raw.lastError === "string" ? { lastError: raw.lastError } : {}),
  };
}

function onEvent(event: Record<string, unknown>) {
  switch (event.type) {
    case "ready": {
      const addresses = Array.isArray(event.addresses) ? (event.addresses as string[]) : [];
      batch(() => {
        phase.set({ name: "ready", hostId: String(event.hostId), computerName: String(event.name), port: Number(event.port), addresses });
        endpoints.set(normalizeEndpoints(event.endpoints, addresses));
      });
      send(untracked(configuration));
      send({ type: "host_status" });
      send({ type: "mesh_refresh" });
      return;
    }
    case "endpoints": {
      const addresses = Array.isArray(event.addresses) ? (event.addresses as string[]) : undefined;
      batch(() => {
        const now = phase();
        if (now.name === "ready" && addresses) phase.set({ ...now, addresses });
        endpoints.set(normalizeEndpoints(event.endpoints, addresses ?? (now.name === "ready" ? now.addresses : [])));
      });
      return;
    }
    case "addresses": {
      const addresses = Array.isArray(event.addresses) ? (event.addresses as string[]) : [];
      batch(() => {
        const now = phase();
        if (now.name === "ready") phase.set({ ...now, addresses });
        if (event.endpoints) endpoints.set(normalizeEndpoints(event.endpoints, addresses));
        else if (!endpoints()) endpoints.set(normalizeEndpoints(undefined, addresses));
      });
      return;
    }
    case "devices": {
      const rawList = Array.isArray(event.devices) ? (event.devices as Array<Record<string, unknown>>) : [];
      const next: PairedDevice[] = rawList.map((entry) => {
        const online = Boolean(entry.online);
        const activeRoute = online ? parseRoute(entry.activeRoute) : undefined;
        return {
          id: String(entry.id),
          name: String(entry.name),
          platform: String(entry.platform),
          createdAt: Number(entry.createdAt),
          lastSeenAt: Number(entry.lastSeenAt),
          route: entry.route === "relay" ? "relay" : "lan",
          ...(activeRoute ? { activeRoute } : {}),
          ...(typeof entry.account === "string" ? { account: entry.account } : {}),
          online,
          scope: entry.scope === "read-only" ? "read-only" : "full-control",
        };
      });
      // The person at the computer is looking at a code that has just gone: say what became of it.
      if (devicesKnown) {
        for (const device of next) {
          if (!devices().some((known) => known.id === device.id)) toast("success", tr(`${device.name} is paired with this computer.`, `${device.name} 已与这台电脑配对。`));
        }
      }
      devicesKnown = true;
      devices.set(next);
      return;
    }
    // What a device changed of the lists it shares with this app: the app keeps them, and the daemon tells
    // every device what they are now (`configuration`).
    case "device_archive":
      if (typeof event.path === "string") setSessionArchived(event.path, Boolean(event.archived), typeof event.cwd === "string" ? event.cwd : undefined);
      return;
    case "device_workspace":
      if (typeof event.path !== "string") return;
      if (event.listed) ensureWorkspaceListed(event.path);
      else if (recentWorkspaces().length > 1) forgetWorkspace(event.path);
      return;
    case "pairing": {
      if (typeof event.code === "string") {
        const link = String(event.link);
        const parsed = parsePairingLink(link);
        offer.set({
          code: event.code,
          link,
          expiresAt: Number(event.expiresAt),
          hasRelayInvite: Boolean(parsed?.relay && parsed?.relayInvite),
        });
      } else {
        offer.set(undefined);
      }
      return;
    }
    case "approval": {
      const request = event as unknown as AccessRequest;
      requests.set([...requests().filter((entry) => entry.requestId !== request.requestId), request]);
      // Someone is waiting on the phone: say so even when pipi is not in front.
      if (untracked(lifecycle) !== "active") {
        void Notifications.show({
          id: `pipi-access:${request.requestId}`,
          title: tr(`${request.device.name} wants to connect`, `${request.device.name} 请求连接`),
          body: tr("Open pipi to compare the code and allow it.", "打开 pipi 核对验证码并允许。"),
        }).catch(() => undefined);
      }
      return;
    }
    case "approval_done":
      requests.set(requests().filter((entry) => entry.requestId !== event.requestId));
      void Notifications.close(`pipi-access:${String(event.requestId)}`).catch(() => undefined);
      return;
    case "cloud": {
      const state = event.state as CloudLink["state"];
      cloudLink.set({ state, message: typeof event.message === "string" ? event.message : undefined });
      return;
    }
    case "host_status":
      hostStatus.set(event as unknown as RemoteHostStatus);
      return;
    case "mesh_devices": {
      const list = Array.isArray(event.devices) ? (event.devices as Array<Record<string, unknown>>).map(normalizeMeshComputer).filter((device) => device.id) : [];
      meshComputers.set(list);
      meshDevicesError.set(typeof event.error === "string" ? event.error : undefined);
      return;
    }
    case "mesh_action":
      finishPending(meshActionPending, event.requestId, event.ok === true, event.ok === true ? event : String(event.error ?? "The mesh action failed"));
      return;
    case "mesh_tool_result":
      finishPending(meshToolPending, event.requestId, event.ok === true, event.ok === true ? event.result : String(event.error ?? "The mesh tool failed"));
      return;
    case "ssh_progress": {
      if (typeof event.requestId !== "string" || !event.step || typeof event.step !== "object") return;
      latestSshRequestId.set(event.requestId);
      const step = event.step as SshStep;
      sshSteps.update((all) => {
        const existing = step.id === "validate" ? [] : (all[event.requestId as string] ?? []);
        return { ...all, [event.requestId as string]: [...existing, step] };
      });
      return;
    }
    case "ssh_result":
      if (typeof event.requestId === "string") latestSshRequestId.set(event.requestId);
      finishPending(sshPending, event.requestId, event.ok === true, event.ok === true ? event.result : String(event.error && typeof event.error === "object" ? (event.error as { message?: string }).message : "SSH onboarding failed"));
      return;
    case "error":
      toast("warning", `${tr("Remote access", "远程访问")}: ${String(event.message)}`);
      return;
  }
}

async function startHost() {
  if (!mobileBetaEnabled()) return;
  const start = backend().startRemoteHost;
  if (!start || host) return;
  const mine = ++generation;
  devicesKnown = false;
  phase.set({ name: "starting" });
  try {
    const transport = await start({ dataDir: backend().dataDir(), headless: stored().headless === true });
    if (mine !== generation) return transport.kill();
    host = transport;
    const lines = createLineSplitter((line) => {
      try {
        onEvent(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Not a record of the daemon's.
      }
    });
    transport.onStdout((chunk) => lines.push(chunk));
    let stderr = "";
    transport.onStderr((chunk) => {
      stderr = (stderr + chunk).slice(-2_000);
    });
    transport.onExit((exit) => {
      if (host !== transport) return;
      host = undefined;
      pairingEpoch++;
      batch(() => {
        endpoints.set(undefined);
        devices.set(devices().map((device) => ({ ...device, online: false, activeRoute: undefined })));
        offer.set(undefined);
        requests.set([]);
        cloudLink.set({ state: "off" });
        meshComputers.set([]);
        meshDevicesError.set(undefined);
        hostStatus.set(undefined);
        sshSteps.set({});
        clearPending(meshToolPending, new Error("The remote host stopped"));
        clearPending(meshActionPending, new Error("The remote host stopped"));
        clearPending(sshPending, new Error("The remote host stopped"));
        phase.set(untracked(remoteAccessEnabled) ? { name: "failed", detail: stderr.trim() || exit.error || tr("The remote access service stopped.", "远程访问服务已停止。") } : { name: "off" });
      });
    });
  } catch (error) {
    if (mine !== generation) return;
    phase.set({ name: "failed", detail: error instanceof Error ? error.message : String(error) });
  }
}

function stopHost() {
  generation++;
  pairingEpoch++;
  const running = host;
  host = undefined;
  batch(() => {
    phase.set({ name: "off" });
    endpoints.set(undefined);
    devices.set(devices().map((device) => ({ ...device, online: false, activeRoute: undefined })));
    offer.set(undefined);
    requests.set([]);
    cloudLink.set({ state: "off" });
    meshComputers.set([]);
    meshDevicesError.set(undefined);
    hostStatus.set(undefined);
    sshSteps.set({});
    clearPending(meshToolPending, new Error("The remote host stopped"));
    clearPending(meshActionPending, new Error("The remote host stopped"));
    clearPending(sshPending, new Error("The remote host stopped"));
  });
  // A managed host still ends with stdin. A standalone bridge interprets that as
  // detach by design, so turning remote access off must explicitly ask the host
  // to shut down first — the documented control command, not a process kill.
  if (untracked(remoteHeadlessEnabled)) {
    try {
      void Promise.resolve(running?.write(`${JSON.stringify({ type: "shutdown" })}\n`)).catch(() => undefined);
    } catch {}
  }
  running?.end();
  setTimeout(() => running?.kill(), 1_000);
}

const TEARDOWN_KEY = "__pipiRemoteAccessTeardown";

/** Reads the stored choice and, when remote access is on, starts the daemon. Call once, after `boot()`. */
export async function loadRemoteAccess() {
  await loadMobileBeta();
  pushDaemonConfig();
  // Across a hot reload the module is evaluated anew: the daemon the last one started is not this one's.
  const g = globalThis as Record<string, unknown>;
  (g[TEARDOWN_KEY] as (() => void) | undefined)?.();
  g[TEARDOWN_KEY] = stopHost;
  if (loaded) return;
  loaded = true;
  try {
    const raw = await Storage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Stored>;
      const custom = typeof parsed.customEndpoint === "string" ? parsed.customEndpoint.trim().replace(/\/+$/, "") : "";
      stored.set({
        enabled: Boolean(parsed.enabled),
        headless: parsed.headless === true,
        cloud: parsed.cloud && typeof parsed.cloud.token === "string" ? parsed.cloud : undefined,
        cloudUrl: typeof parsed.cloudUrl === "string" ? parsed.cloudUrl : undefined,
        ...(typeof parsed.meshAutoTrust === "boolean" ? { meshAutoTrust: parsed.meshAutoTrust } : {}),
        ...(custom ? { customEndpoint: custom } : {}),
      });
    }
  } catch {
    // Unreadable state is replaced at the next change.
  }
  // The daemon follows what the app knows: a project added, an agent reconfigured, a sign-in, a custom endpoint.
  effect(() => {
    const next = configuration();
    if (phase().name === "ready") untracked(() => send(next));
  });
  // System wake (lid open / sleep resume): prompt the host sidecar to refresh endpoints & probe the relay immediately.
  let lastWake = untracked(wakeCount);
  effect(() => {
    const count = wakeCount();
    if (count !== lastWake) {
      lastWake = count;
      untracked(() => {
        if (phase().name === "ready") send({ type: "wake" });
      });
    }
  });
  // The hidden beta gate is authoritative even over an older enabled preference:
  // closed means no process, no port, no cloud; opening it again resumes the user's choice.
  effect(() => {
    const open = mobileBetaEnabled();
    const wanted = stored().enabled;
    untracked(() => {
      if (!open) {
        if (host || phase().name !== "off") stopHost();
      } else if (wanted && backend().startRemoteHost) {
        void startHost();
      }
    });
  });
  if (stored().enabled && remoteAccessAvailable()) void startHost();
}

/** Turns remote access on or off. Off ends every device's connection and the agents started for them. */
export function setRemoteAccessEnabled(enabled: boolean) {
  if (enabled && !mobileBetaEnabled()) return;
  if (enabled === stored().enabled && (enabled ? host !== undefined : host === undefined)) return;
  change({ enabled });
  if (enabled) void startHost();
  else stopHost();
}

/** Turns close-window resilience on or off; changing it for a live host restarts only the local bridge/host attachment. */
export function setRemoteHeadlessEnabled(enabled: boolean) {
  if (stored().headless === enabled) return;
  change({ headless: enabled });
  if (stored().enabled) restartRemoteHost();
}

/** Turns same-account automatic mesh trust discovery on or off (default on). */
export function setMeshAutoTrustEnabled(enabled: boolean) {
  if (meshAutoTrustEnabled() === enabled) return;
  change({ meshAutoTrust: enabled });
}

export function refreshMeshComputers() {
  send({ type: "mesh_refresh" });
}

export function meshToolCall<T = unknown>(device: string, name: string, args: Record<string, unknown> = {}, timeoutMs = 38_000): Promise<T> {
  return hostRequest<T>("mesh_tool", { device, name, args }, meshToolPending, timeoutMs);
}

function meshAction<T = unknown>(type: "mesh_pair" | "mesh_remove" | "mesh_set_scope" | "mesh_test", payload: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
  return hostRequest<T>(type, payload, meshActionPending, timeoutMs);
}

export const pairMeshComputer = (input: { input?: string; address?: string; code?: string }) => meshAction("mesh_pair", input, 30_000);
export const removeMeshComputer = (deviceId: string, pairedDeviceId?: string) => meshAction("mesh_remove", { deviceId, ...(pairedDeviceId ? { pairedDeviceId } : {}) }, 12_000);
export const testMeshComputer = (deviceId: string) => meshAction("mesh_test", { deviceId }, 25_000);
export const setMeshComputerScope = (deviceId: string, scope: "full-control" | "read-only", pairedDeviceId?: string) =>
  meshAction("mesh_set_scope", { deviceId, scope, ...(pairedDeviceId ? { pairedDeviceId } : {}) }, 12_000);

export interface MeshSessionStartResult {
  id?: string;
  sessionId?: string;
  title?: string;
  device?: string;
  deviceName?: string;
  remote?: boolean;
}

export async function startMeshSession(device: string, input: { cwd: string; agent: string; message: string; title?: string }): Promise<MeshSessionStartResult> {
  return meshToolCall<MeshSessionStartResult>(device, "session_start", {
    title: input.title || input.message.split("\n")[0].slice(0, 72) || "Remote session",
    cwd: input.cwd,
    agent: input.agent,
    message: input.message,
    detached: true,
  });
}

function sshRequest<T>(operation: "probe" | "onboard", payload: Record<string, unknown>, timeoutMs: number): Promise<T> {
  return hostRequest<T>(operation === "probe" ? "ssh_probe" : "ssh_onboard", payload, sshPending, timeoutMs);
}

export const probeSshRemote = (input: Record<string, unknown>) => sshRequest("probe", input, 35_000);

export function onboardSshRemote(input: Record<string, unknown>): Promise<SshOnboardResult> {
  const account = stored().cloud;
  const useCloud = input.useCloudRelay !== false && account;
  return sshRequest<SshOnboardResult>(
    "onboard",
    {
      ...input,
      ...(useCloud ? { cloudUrl: account.url, cloudToken: account.token } : {}),
    },
    90_000,
  );
}

/** Persists an optional custom direct endpoint (e.g. Tailscale Serve/Funnel, WireGuard/ZeroTier private IP, or reverse proxy) and updates the host sidecar. */
export function setCustomEndpoint(endpoint: string) {
  const cleaned = endpoint.trim().replace(/\/+$/, "");
  if (cleaned === customEndpoint()) return;
  change({ customEndpoint: cleaned || undefined });
}

/** Triggers an immediate LAN + Tailscale endpoint re-detection on the host sidecar. */
export function refreshHostEndpoints() {
  if (phase().name !== "ready") return;
  send({ type: "refresh_endpoints" });
}

/** Starts the daemon again after it failed. */
export function restartRemoteHost() {
  stopHost();
  if (stored().enabled && mobileBetaEnabled()) void startHost();
}

/**
 * Offers a new pairing code (replacing the one on offer). When this computer is
 * signed in to a relay, best-effort mints a one-time relay invite (`rt`) so a
 * single QR scan enrolls the phone onto the relay and completes E2EE pairing.
 */
export async function startPairing(): Promise<void> {
  const mine = ++pairingEpoch;
  const account = stored().cloud;
  if (!account) {
    send({ type: "pairing_start" });
    return;
  }
  let relayInvite: string | undefined;
  try {
    relayInvite = (await createRelayInvite(account)).invite;
  } catch {
    // Best-effort: LAN/Tailscale pairing still works when the relay is unreachable.
  }
  if (mine !== pairingEpoch || !host) return;
  send(relayInvite ? { type: "pairing_start", relayInvite } : { type: "pairing_start" });
}

/** Withdraws the pairing code on offer. */
export function cancelPairing() {
  pairingEpoch++;
  send({ type: "pairing_cancel" });
}

/** Lets a waiting device in, or turns it away. */
export function answerAccessRequest(requestId: string, allow: boolean) {
  send({ type: "approve", requestId, allow });
  requests.set(requests().filter((entry) => entry.requestId !== requestId));
}

/** Removes a paired device: its key stops working at once, and what it had running here ends. */
export const revokeDevice = (deviceId: string) => send({ type: "revoke", deviceId });
export const setDeviceScope = (deviceId: string, scope: "full-control" | "read-only") => send({ type: "set_device_scope", deviceId, scope });

// ── The account ───────────────────────────────────────────────────────────────────

/** Asks `server` to email a sign-in code to `email`; resolves with the server's URL as requests go to it. Rejects with a `CloudError`. */
export async function requestDesktopSignInCode(server: string, email: string): Promise<string> {
  const url = normalizeCloudUrl(server);
  if (!url) throw new CloudError("unreachable", "No server");
  await startSignIn(url, email.trim());
  change({ cloudUrl: url });
  return url;
}

/** Signs this computer in with the emailed code: it links itself to the account as soon as remote access is on. */
export async function completeDesktopSignIn(url: string, email: string, code: string) {
  const current = phase();
  const name = current.name === "ready" ? current.computerName : "pipi";
  const account = await verifySignIn(url, email.trim(), code, { name, platform: "desktop" });
  change({ cloud: account, cloudUrl: url });
}

/** Signs this computer in to a self-hosted relay with its shared access secret (`PIPI_CLOUD_SECRET`). */
export async function signInDesktopWithSecret(url: string, secret: string): Promise<void> {
  const normalized = normalizeCloudUrl(url);
  if (!normalized) throw new CloudError("unreachable", "No server");
  const current = phase();
  const name = current.name === "ready" ? current.computerName : "pipi";
  const account = await signInWithSecret(normalized, secret.trim(), { name, platform: "desktop" });
  change({ cloud: account, cloudUrl: normalized });
}

/** Signs this computer out and takes it off the account. Devices paired with it still reach it on the local network. */
export function signOutDesktop() {
  const account = stored().cloud;
  if (!account) return;
  const current = phase();
  change({ cloud: undefined });
  void (async () => {
    if (current.name === "ready") await removeHost(account, current.hostId).catch(() => undefined);
    await signOut(account);
  })();
}

// The cloud turned the stored sign-in down (it was ended elsewhere): forget it, and say so once.
effect(() => {
  if (cloudLink().state !== "signed_out") return;
  untracked(() => {
    if (!stored().cloud) return;
    change({ cloud: undefined });
    toast("warning", tr("pipi's cloud sign-in has ended. Sign in again in Settings → Devices.", "云端登录已失效，请在「设置 → 设备」中重新登录。"));
  });
});
