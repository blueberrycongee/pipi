import { batch, computed, effect, lifecycle, platform, signal, Storage, untracked, UrlScheme, wakeCount } from "nsh";
import { tp, tr } from "../lib/i18n";
import {
  generateSigningKeyPair,
  isAddress,
  normalizePairingCode,
  parsePairingLink,
  validateDelegatedChain,
  validateDeviceGrant,
  validateHostCertificate,
  validateTrustAnchor,
  type DelegatedDeviceGrant,
  type HostEnrollmentCertificate,
  type TrustAnchorCertificate,
} from "../sidecar/remote-protocol.mjs";
import {
  boot,
  childSessionsOfDaemon,
  personaCoatOf,
  personalAgents,
  reconcileOpenSessionSnapshot,
  reconnectDaemon,
  runSilentCatchup,
  shutdownStore,
} from "../store/app";
import { useBackend } from "../store/backend";
import { adoptHostPrefs, loadPrefs, setSidebarOpen } from "../store/prefs";
import { type HostInfo, remoteBackend, type RemoteFolder } from "./backend";
import { type DelegatedTargetCredential, type LinkState, RemoteConnection, type Route, type SavedHost, type Target } from "./client";
import {
  type AuthMode,
  type CloudAccount,
  CloudError,
  type CloudHost,
  type CloudSession,
  fetchServerInfo,
  fetchTrustDirectory,
  listHosts,
  listSessions,
  normalizeCloudUrl,
  redeemRelayInvite,
  removeHost,
  revokeSession,
  type ServerInfo,
  signInWithSecret as cloudSignInWithSecret,
  signOut,
  startSignIn,
  verifySignIn,
} from "./cloud";
import {
  configureKeychainStorage,
  deleteCloudToken,
  deleteHostKey,
  getDelegatedIdentityKey,
  setDelegatedIdentityKey,
  migrateRemoteSecrets,
  serializeRemoteStored,
  setCloudToken,
  setHostKey,
} from "./keychain";
import { syncPushRegistration, unregisterPushToken } from "./push";
import {
  aggregateAccountSuperAgents,
  normalizeRemoteSessionSummary,
  type AccountSuperAgent,
  type AccountSuperAgentStatus,
  type RemoteSessionSummary,
  type SuperAgentHostMeta,
} from "./super-agents";

export { type AuthMode, describeCloudError, type ServerInfo } from "./cloud";
export type { Route } from "./client";
export type { AccountSuperAgent, AccountSuperAgentStatus, RemoteSessionSummary } from "./super-agents";

/**
 * A phone's own state: the account it is signed in to, the computers it is
 * paired with, and the connection to the one it drives. Once that connection
 * is up, the app's store (`store/app.ts`) runs on it as it runs on a desktop,
 * over a remote backend (`remote/backend.ts`).
 *
 * The signals are private; screens (`mobile/`) read the accessors and call
 * the actions below.
 */

const KEY = "pipi.remote.v1";
/** The port a computer listens on unless it is taken: what an address typed without one means. */
export const DEFAULT_HOST_PORT = 47600;

interface StoredDelegation {
  account: string;
  anchor: TrustAnchorCertificate;
  grant: DelegatedDeviceGrant;
  hostCertificates: Record<string, HostEnrollmentCertificate>;
  updatedAt: number;
}

interface Stored {
  /** The cloud sign-in, when there is one. */
  cloud?: CloudAccount;
  /** The server last typed into the sign-in form. */
  cloudUrl?: string;
  hosts: SavedHost[];
  /** The computer to return to at the next launch. */
  lastHostId?: string;
  /** Account delegated trust chain (public certificates only; the signing key lives in the secret store). */
  delegation?: StoredDelegation;
}

/** `setup`: choosing a computer, or on the way to it. `session`: driving one. */
export type Stage = "loading" | "setup" | "session";

const stored = signal<Stored>({ hosts: [] });
const stage = signal<Stage>("loading");
const connection = signal<RemoteConnection | undefined>(undefined);
/** Multi-host connection pool. The active connection is also in this map once its host id is known. */
const pool = new Map<string, RemoteConnection>();
const poolVersion = signal(0);
const bumpPool = () => poolVersion.set(poolVersion() + 1);
/** Host name while redeeming a single-use QR relay invite (`rt`) before dialing. */
const redeemingHost = signal<string | undefined>(undefined);
/** The connection is up and the session is being opened over it. */
const entering = signal(false);
const enterFailure = signal<string | undefined>(undefined);
const cloudHosts = signal<CloudHost[]>([]);
const cloudHostsState = signal<"idle" | "loading" | "ready" | "failed">("idle");
const cloudSessions = signal<CloudSession[]>([]);
const cloudSessionsState = signal<"idle" | "loading" | "ready" | "failed">("idle");
const folderRequest = signal<{ prompt: string; resolve: (path: string | undefined) => void } | undefined>(undefined);
/** Attention learned from encrypted pushes for hosts whose sessions are not attached in the foreground. */
const hostSessionAttentionMap = signal<Record<string, { blocked: number; failed: number; unread: number }>>({});
/** Metadata-only daemon session summaries per pooled host; never transcript rows. */
const hostSessionSummariesMap = signal<Record<string, Record<string, RemoteSessionSummary>>>({});
/** Inbox rows the reader cleared (`<hostId>:<sessionId>`): the session stays listed, only its row in the inbox goes — until the host says something new about it. */
const clearedAttention = signal<string[]>([]);
const restoreAttention = (keep: (id: string) => boolean) => {
  const next = clearedAttention().filter(keep);
  if (next.length !== clearedAttention().length) clearedAttention.set(next);
};

/** Tracks connections that have successfully completed `info` and booted into `session`. */
const enteredConnections = new WeakSet<RemoteConnection>();
let pairEpoch = 0;

export const remoteStage = () => stage();
export const cloudAccount = () => stored().cloud;
export const lastCloudUrl = () => stored().cloudUrl ?? "";
export const savedHosts = () => stored().hosts;
export const accountHosts = () => cloudHosts();
export const accountHostsState = () => cloudHostsState();
export const accountSessions = () => cloudSessions();
export const accountSessionsState = () => cloudSessionsState();
export const activeConnection = () => connection();
/** The host the session surface is currently driving. */
export const activeHostId = () => connection()?.hostId;
/** Every live host connection in the pool, keyed by host id. Reading the version signal keeps callers reactive. */
export const hostConnections = (): Map<string, RemoteConnection> => {
  poolVersion();
  return new Map(pool);
};
export const hostConnection = (hostId: string): RemoteConnection | undefined => {
  poolVersion();
  return pool.get(hostId);
};
export const hostLinkState = (hostId: string): LinkState => hostConnection(hostId)?.state() ?? { name: "idle" };
/** Link-level attention for a background host: approval needed, failed, or persistently reconnecting. */
export const hostAttention = (hostId: string): LinkState | undefined => {
  const state = hostLinkState(hostId);
  return state.name === "approval" || state.name === "failed" || state.name === "reconnecting" ? state : undefined;
};
export type HostSessionAttention = { blocked: number; failed: number; unread: number };
export const hostSessionAttention = (hostId: string): HostSessionAttention => hostSessionAttentionMap()[hostId] ?? { blocked: 0, failed: 0, unread: 0 };
export function noteHostAttention(hostId: string, kind: "approval" | "finished" | "failed" | "message") {
  const current = hostSessionAttentionMap()[hostId] ?? { blocked: 0, failed: 0, unread: 0 };
  const next = { ...current };
  if (kind === "approval") next.blocked++;
  else if (kind === "failed") next.failed++;
  else next.unread++;
  hostSessionAttentionMap.set({ ...hostSessionAttentionMap(), [hostId]: next });
}
export function clearHostAttention(hostId: string) {
  if (!hostSessionAttentionMap()[hostId]) return;
  const next = { ...hostSessionAttentionMap() };
  delete next[hostId];
  hostSessionAttentionMap.set(next);
}


export interface GlobalAttentionItem {
  id: string;
  hostId: string;
  hostName: string;
  platform: string;
  route?: Route;
  sessionId: string;
  title: string;
  project: string;
  agentId: string;
  kind: "blocked" | "failed" | "working" | "unread";
  preview: string;
  updatedAt: number;
  unreadCount: number;
  persona?: boolean;
  personaId?: string;
}

const attentionRank = { blocked: 0, failed: 1, working: 2, unread: 3 } as const;
const baseName = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() || cwd || "pipi";

function hostDisplay(hostId: string) {
  const saved = stored().hosts.find((host) => host.id === hostId);
  const cloud = cloudHosts().find((host) => host.id === hostId);
  const link = pool.get(hostId);
  const state = link?.state();
  return {
    name: saved?.name || cloud?.name || link?.hostName || hostId,
    platform: saved?.platform || cloud?.platform || "unknown",
    route: state?.name === "online" ? state.route : undefined,
  };
}

function replaceHostSessionSummaries(hostId: string, list: unknown) {
  const next: Record<string, RemoteSessionSummary> = {};
  for (const raw of Array.isArray(list) ? list : []) {
    const normalized = normalizeRemoteSessionSummary(raw);
    if (!normalized) continue;
    next[normalized.sessionId] = normalized;
  }
  hostSessionSummariesMap.set({ ...hostSessionSummariesMap(), [hostId]: next });
  restoreAttention((id) => !id.startsWith(`${hostId}:`));
}

function updateHostSessionSummary(hostId: string, raw: unknown, removed: boolean) {
  const current = { ...(hostSessionSummariesMap()[hostId] ?? {}) };
  const item = raw as Partial<RemoteSessionSummary> | undefined;
  if (!item || typeof item.sessionId !== "string" || !item.sessionId) return;
  if (removed) delete current[item.sessionId];
  else {
    const normalized = normalizeRemoteSessionSummary(raw);
    if (!normalized) return;
    current[normalized.sessionId] = normalized;
  }
  hostSessionSummariesMap.set({ ...hostSessionSummariesMap(), [hostId]: current });
  restoreAttention((id) => id !== `${hostId}:${item.sessionId}`);
}

function clearHostSessionSummaries(hostId: string) {
  const current = hostSessionSummariesMap();
  if (!(hostId in current)) return;
  const next = { ...current };
  delete next[hostId];
  hostSessionSummariesMap.set(next);
}

/** Metadata-only session summaries one pooled computer reports, newest first. */
export function hostSessionSummaries(hostId: string): RemoteSessionSummary[] {
  return Object.values(hostSessionSummariesMap()[hostId] ?? {}).sort((a, b) => b.lastActive - a.lastActive);
}

/**
 * Account-wide Super Agents aggregated across the active foreground computer and
 * every pooled computer in the account mesh. Ordered by:
 *   blocked (needs confirmation) > unread > working > most recently active.
 */
export const accountSuperAgents = computed<AccountSuperAgent[]>(() => {
  poolVersion();
  const activeId = activeHostId();
  const inSession = stage() === "session" && Boolean(activeId);
  const summariesByHost = hostSessionSummariesMap();
  const hosts = new Map<string, SuperAgentHostMeta>();

  const metaFor = (hostId: string): SuperAgentHostMeta => {
    const existing = hosts.get(hostId);
    if (existing) return existing;
    const display = hostDisplay(hostId);
    const link = hostId === activeId ? connection() : pool.get(hostId);
    const linkStateNow = link?.state();
    const meta: SuperAgentHostMeta = {
      hostId,
      hostName: display.name,
      hostOnline: linkStateNow?.name === "online",
      isActiveHost: hostId === activeId,
      platform: display.platform,
      ...(display.route ? { route: display.route } : {}),
    };
    hosts.set(hostId, meta);
    return meta;
  };

  const perHost: { host: SuperAgentHostMeta; summaries: RemoteSessionSummary[] }[] = [];

  if (inSession && activeId) {
    const livePersonas = personalAgents();
    if (livePersonas.length > 0) {
      const hostSummaries = summariesByHost[activeId] ?? {};
      const activeList: RemoteSessionSummary[] = [];
      for (const persona of livePersonas) {
        const kids = childSessionsOfDaemon(persona.id);
        let activeSubtasks = 0;
        let blockedSubtasks = 0;
        let failedSubtasks = 0;
        let subtaskUnread = 0;
        let blockedChildPrompt: string | undefined;
        let latestChildActive = 0;
        for (const kid of kids) {
          const kidStatus = kid.status === "interrupted" ? "failed" : kid.status;
          if (kidStatus === "blocked") {
            blockedSubtasks++;
            if (!blockedChildPrompt && kid.activity) blockedChildPrompt = kid.activity;
          } else if (kidStatus === "failed") {
            failedSubtasks++;
          } else if (kidStatus === "working" || kid.starting === true) {
            activeSubtasks++;
          }
          subtaskUnread += typeof kid.unreadCount === "number" && kid.unreadCount > 0 ? Math.floor(kid.unreadCount) : kid.unread ? 1 : 0;
          if ((kid.lastActive || 0) > latestChildActive) latestChildActive = kid.lastActive || 0;
        }
        const ownUnread = typeof persona.unreadCount === "number" && persona.unreadCount > 0 ? Math.floor(persona.unreadCount) : persona.unread ? 1 : 0;
        const ownStatus = persona.status === "interrupted" ? "failed" : persona.status;
        const cached = hostSummaries[persona.id];
        const pendingPromptSummary =
          ownStatus === "blocked"
            ? persona.activity || cached?.pendingPromptSummary
            : ownStatus === "failed" && persona.error
              ? persona.error
              : blockedChildPrompt || cached?.pendingPromptSummary;
        const resetChanged = (persona.resetSeq ?? 0) !== (cached?.resetSeq ?? 0);
        const lastPreview = resetChanged || persona.lastPreview === "" ? (persona.lastPreview || undefined) : (persona.lastPreview || cached?.lastPreview);
        activeList.push({
          sessionId: persona.id,
          title: persona.title || "Pip",
          cwd: persona.cwd || "",
          agentId: persona.agentId || "pi",
          status: ownStatus,
          unreadCount: ownUnread,
          lastActive: Math.max(persona.lastActive || persona.createdAt || 0, latestChildActive),
          persona: true,
          personaId: persona.personaId || "default",
          coat: personaCoatOf(persona),
          ...(persona.avatar ? { avatar: persona.avatar, hasAvatar: true } : { hasAvatar: cached?.hasAvatar ?? false }),
          ...(cached?.avatarHash ? { avatarHash: cached.avatarHash } : {}),
          ...(persona.description ? { description: persona.description } : {}),
          ...(lastPreview ? { lastPreview } : {}),
          ...((persona.resetSeq ?? 0) > 0 ? { resetSeq: persona.resetSeq } : {}),
          ...(pendingPromptSummary ? { pendingPromptSummary } : {}),
          activeSubtasks,
          blockedSubtasks,
          failedSubtasks,
          totalUnread: ownUnread + subtaskUnread,
        });
      }
      perHost.push({ host: metaFor(activeId), summaries: activeList });
    } else if (summariesByHost[activeId]) {
      perHost.push({ host: metaFor(activeId), summaries: Object.values(summariesByHost[activeId]) });
    }
  }

  for (const [hostId, record] of Object.entries(summariesByHost)) {
    if (inSession && hostId === activeId && perHost.some((entry) => entry.host.hostId === activeId)) continue;
    perHost.push({ host: metaFor(hostId), summaries: Object.values(record) });
  }

  return aggregateAccountSuperAgents(perHost, (personaId, coat) => coat || personaCoatOf({ personaId }));
});

/** Re-pulls the authoritative lightweight summary baseline after a reconnect; this is what removes ghost badges. */
export async function refreshHostSessionSummaries(hostId: string, link?: RemoteConnection) {
  const target = link ?? pool.get(hostId) ?? (connection()?.hostId === hostId ? connection() : undefined);
  if (!target || target.state().name !== "online") return;
  try {
    const reply = await target.call<{ sessions?: unknown }>("daemon.sessions_summary");
    if (pool.get(hostId) === target || connection()?.hostId === hostId) replaceHostSessionSummaries(hostId, reply.sessions);
  } catch {
    // Older hosts simply have no summaries yet; the inbox keeps push-derived attention.
  }
}

/** Aggregated cross-host triage list, ordered blocked > failed > working > unread, then newest first. */
export function globalAttentionItems(filter?: "all" | "blocked" | "working" | "failed" | "unread"): GlobalAttentionItem[] {
  const items: GlobalAttentionItem[] = [];
  const cleared = clearedAttention();
  for (const [hostId, sessions] of Object.entries(hostSessionSummariesMap())) {
    const host = hostDisplay(hostId);
    for (const session of Object.values(sessions)) {
      const kind = session.status === "blocked" ? "blocked" : session.status === "failed" ? "failed" : session.status === "working" ? "working" : session.unreadCount > 0 ? "unread" : undefined;
      if (!kind || cleared.includes(`${hostId}:${session.sessionId}`)) continue;
      items.push({
        id: `${hostId}:${session.sessionId}`,
        hostId,
        hostName: host.name,
        platform: host.platform,
        ...(host.route ? { route: host.route } : {}),
        sessionId: session.sessionId,
        title: session.title,
        project: baseName(session.cwd),
        agentId: session.agentId,
        kind,
        preview:
          session.pendingPromptSummary ||
          (kind === "blocked"
            ? tr("Needs your approval", "需要你的确认")
            : kind === "failed"
              ? tr("Run failed", "运行失败")
              : kind === "unread"
                ? tp(session.unreadCount, "{count} unread message", "{count} unread messages", "{count} 条未读", { count: session.unreadCount })
                : kind === "working"
                  ? tr("Running", "运行中")
                  : session.title),
        updatedAt: session.lastActive || 0,
        unreadCount: session.unreadCount,
        ...(session.persona ? { persona: true } : {}),
        ...(session.personaId ? { personaId: session.personaId } : {}),
      });
    }
  }
  // Push-derived attention for hosts whose summaries are not online yet appears as host-level placeholders.
  for (const [hostId, counts] of Object.entries(hostSessionAttentionMap())) {
    const host = hostDisplay(hostId);
    const kinds = [
      ["blocked", counts.blocked],
      ["failed", counts.failed],
      ["unread", counts.unread],
    ] as const;
    for (const [kind, count] of kinds) {
      for (let index = 0; index < count; index++) {
        const id = `${hostId}:push:${kind}:${index}`;
        if (items.some((item) => item.hostId === hostId && item.kind === kind)) continue;
        items.push({
          id,
          hostId,
          hostName: host.name,
          platform: host.platform,
          ...(host.route ? { route: host.route } : {}),
          sessionId: "",
          title: host.name,
          project: "",
          agentId: "pi",
          kind,
          preview: kind === "blocked" ? tr("Needs your approval", "需要你的确认") : kind === "failed" ? tr("Run failed", "运行失败") : tr("Reply ready", "回复已完成"),
          updatedAt: 0,
          unreadCount: kind === "unread" ? 1 : 0,
        });
      }
    }
  }
  items.sort((a, b) => attentionRank[a.kind] - attentionRank[b.kind] || b.updatedAt - a.updatedAt || a.hostName.localeCompare(b.hostName));
  return !filter || filter === "all" ? items : items.filter((item) => item.kind === filter);
}

export function globalAttentionCount() {
  return globalAttentionItems().filter((item) => item.kind !== "working").length;
}

/** Clears one inbox row locally. Reconnect/reconciliation resurrects it only if the host really still reports it. */
export function clearGlobalAttentionItem(id: string) {
  const [hostId, sessionId] = id.split(/:(.+)/);
  if (!hostId || !sessionId || sessionId.startsWith("push:")) return;
  if (!clearedAttention().includes(id)) clearedAttention.set([...clearedAttention(), id]);
}

export const allHostsAttention = (): { hostId: string; state: LinkState }[] => {
  poolVersion();
  return [...pool.entries()].flatMap(([hostId, link]) => {
    const state = link.state();
    return state.name === "approval" || state.name === "failed" || state.name === "reconnecting" ? [{ hostId, state }] : [];
  });
};
export const isRedeemingInvite = () => redeemingHost() !== undefined;
export const isEnteringSession = () => entering();
export const sessionEnterFailure = () => enterFailure();
export const pendingFolderRequest = () => folderRequest();

/** The state of the connection to the chosen computer; `idle` when none is chosen. */
export const linkState = (): LinkState => connection()?.state() ?? { name: "idle" };

/** The active transport route when connected (`"lan" | "tailscale" | "direct" | "relay"`), else `undefined`. */
export const activeRoute = (): Route | undefined => {
  const current = linkState();
  return current.name === "online" ? current.route : undefined;
};

/** The active endpoint when connected, else `undefined`. */
export const activeEndpoint = (): string | undefined => {
  const current = linkState();
  return current.name === "online" ? current.endpoint : undefined;
};

/** The computer the connection is to, by name. */
export const connectedHostName = () => connection()?.hostName || redeemingHost() || tr("Computer", "电脑");

/** Direct endpoints known for the active target (from live connection, saved host, or account listing). */
export function activeHostAddresses(): readonly string[] {
  const link = connection();
  const hostId = link?.hostId;
  const saved = hostId ? stored().hosts.find((entry) => entry.id === hostId) : undefined;
  const cloud = hostId ? cloudHosts().find((entry) => entry.id === hostId) : undefined;
  const merged = [...(link?.addresses ?? []), ...(saved?.addresses ?? []), ...(cloud?.addresses ?? [])];
  return [...new Set(merged.map((entry) => entry.trim()).filter(Boolean))];
}

/** Saved host record for the currently active connection, when paired. */
export function activeSavedHost(): SavedHost | undefined {
  const hostId = activeHostId();
  return hostId ? stored().hosts.find((entry) => entry.id === hostId) : undefined;
}

/** How this device names itself to a computer and to the cloud. */
let delegatedIdentity: { publicKey: string; privateKey: string } | undefined;
let delegatedIdentityPromise: Promise<{ publicKey: string; privateKey: string }> | undefined;

/** Loads or creates the phone's delegated signing identity. Only the private half is secret-tier state. */
export function ensureDelegatedIdentity() {
  delegatedIdentityPromise ??= (async () => {
    const raw = await getDelegatedIdentityKey().catch(() => undefined);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { publicKey?: string; privateKey?: string };
        if (typeof parsed.publicKey === "string" && typeof parsed.privateKey === "string") {
          delegatedIdentity = { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
          return delegatedIdentity;
        }
      } catch {}
    }
    delegatedIdentity = await generateSigningKeyPair();
    await setDelegatedIdentityKey(JSON.stringify(delegatedIdentity)).catch(() => undefined);
    return delegatedIdentity;
  })();
  return delegatedIdentityPromise;
}

export function deviceIdentity(): { name: string; platform: string; role: "mobile"; delegatedPublicKey?: string } {
  const name = platform.os === "ios" ? (platform.idiom === "pad" ? "iPad" : "iPhone") : platform.os === "android" ? (platform.idiom === "pad" ? "Android tablet" : "Android phone") : `pipi (${platform.os})`;
  return { name, platform: platform.os, role: "mobile", ...(delegatedIdentity?.publicKey ? { delegatedPublicKey: delegatedIdentity.publicKey } : {}) };
}

function syncEncryptedPushRegistration() {
  const account = untracked(cloudAccount);
  if (!account) return;
  void syncPushRegistration(account, untracked(savedHosts)).catch(() => undefined);
}

function forgetEncryptedPushRegistration(host: SavedHost | undefined) {
  const account = untracked(cloudAccount);
  if (!account || !host?.deviceId) return;
  void unregisterPushToken(account, host.deviceId).catch(() => undefined);
}

function change(patch: Partial<Stored>) {
  stored.set({ ...stored(), ...patch });
  Storage.setItem(KEY, JSON.stringify(serializeRemoteStored(stored()))).catch(() => undefined);
}

function saveHost(host: SavedHost) {
  if (host.deviceKey) void setHostKey(host.id, host.deviceKey).catch(() => undefined);
  const others = stored().hosts.filter((entry) => entry.id !== host.id);
  const previous = stored().hosts.find((entry) => entry.id === host.id);
  change({ hosts: [{ ...previous, ...host }, ...others] });
  syncEncryptedPushRegistration();
}

function patchHost(id: string, patch: Partial<SavedHost>) {
  if (!stored().hosts.some((entry) => entry.id === id)) return;
  change({ hosts: stored().hosts.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) });
}

const sameUrl = (a: string, b: string) => a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

/** What a failure of the connection means, in words for the person holding the phone. */
export function describeFailure(code: string): string {
  switch (code) {
    case "auth_failed":
      return tr("That code did not match. Check it on the computer, or make a new one there.", "配对码不匹配。请在电脑上核对，或重新生成一个。");
    case "unknown_device":
      return tr("This phone was removed on the computer. Pair it again.", "这台手机已在电脑上被移除，请重新配对。");
    case "revoked":
      return tr("This phone was removed. Pair it again.", "这台手机已被电脑移除。请重新配对。");
    case "denied":
      return tr("The request was declined on the computer.", "电脑端拒绝了这次连接请求。");
    case "approval_expired":
      return tr("No one answered on the computer. Try again when you are at it.", "电脑端无人确认。请在电脑旁时重试。");
    case "version":
      return tr("The computer runs a different version of pipi. Update both.", "电脑上的 pipi 版本不同，请将两端都更新到最新版。");
    case "unauthorized":
      return tr("Your sign-in has ended. Sign in again.", "登录已失效，请重新登录。");
    case "not_found":
      return tr("That computer is no longer on your account.", "这台电脑已不在你的账号下。");
    case "offline":
      return tr("The computer is offline. Open pipi on it and try again.", "电脑已离线。请在电脑上打开 pipi 后重试。");
    case "busy":
      return tr("Too many devices are connected to that computer.", "连接到这台电脑的设备过多。");
    case "not_allowed":
      return tr("Pair this phone with a code from the computer first.", "请先用电脑上的配对码配对这台手机。");
    case "cloud_unreachable":
      return tr("The cloud could not be reached. Check this phone's connection.", "无法连接云端，请检查手机网络。");
    default:
      return untracked(cloudAccount)
        ? tr("The computer is offline. Open pipi on it and try again.", "电脑已离线。请在电脑上打开 pipi 后重试。")
        : tr("The computer could not be reached. Check this phone's connection and try again.", "无法连接电脑。请检查手机网络后重试。");
  }
}

// ── Delegated multi-host trust ────────────────────────────────────────────────────

function parseStoredDelegation(raw: unknown): StoredDelegation | undefined {
  const value = raw as StoredDelegation | undefined;
  if (!value || typeof value !== "object" || !value.anchor || !value.grant || typeof value.account !== "string") return undefined;
  return {
    account: value.account,
    anchor: value.anchor,
    grant: value.grant,
    hostCertificates: value.hostCertificates && typeof value.hostCertificates === "object" ? value.hostCertificates : {},
    updatedAt: Number(value.updatedAt) || 0,
  };
}

async function adoptDelegation(hostId: string, delegation: unknown) {
  try {
    await ensureDelegatedIdentity();
    const value = delegation as NonNullable<StoredDelegation> & { hostCertificate?: HostEnrollmentCertificate };
    const hostCertificate = (value.hostCertificate ?? value.hostCertificates?.[hostId]) as HostEnrollmentCertificate | undefined;
    const grant = value.grant;
    const anchor = value.anchor;
    if (!hostCertificate || !grant || !anchor) return;
    if (!delegatedIdentity || grant.devicePublicKey !== delegatedIdentity.publicKey) return;
    const chainOk = await validateDelegatedChain({ grant, hostCertificate, anchor, account: value.account, hostId, deviceId: grant.deviceId });
    if (!chainOk) return;
    const current = parseStoredDelegation(untracked(stored).delegation);
    if (current && (current.account !== value.account || current.anchor.anchorId !== anchor.anchorId || current.anchor.publicKey !== anchor.publicKey)) return; // root continuity: no silent replacement
    const hostCertificates = { ...(current?.hostCertificates ?? {}), [hostId]: hostCertificate };
    change({
      delegation: {
        account: value.account,
        anchor,
        grant,
        hostCertificates,
        updatedAt: Date.now(),
      },
    });
    void refreshDelegatedTrust();
  } catch {
    // A bad certificate chain is simply not adopted.
  }
}

function delegatedTargetForHost(host: CloudHost): Target | undefined {
  const delegation = parseStoredDelegation(untracked(stored).delegation);
  const certificate = delegation?.hostCertificates[host.id];
  if (!delegation || !certificate || !delegatedIdentity) return undefined;
  const credential: DelegatedTargetCredential = {
    account: delegation.account,
    deviceId: delegation.grant.deviceId,
    devicePrivateKey: delegatedIdentity.privateKey,
    anchor: delegation.anchor,
    hostCertificate: certificate,
    grant: delegation.grant,
  };
  return { kind: "delegated", hostId: host.id, name: host.name, addresses: host.addresses, credential };
}

let delegatedTrustRetries = 0;
async function refreshDelegatedTrust() {
  const account = untracked(cloudAccount);
  const delegation = parseStoredDelegation(untracked(stored).delegation);
  if (!account || !delegation || !delegatedIdentity) return;
  try {
    const directory = await fetchTrustDirectory(account);
    if (untracked(cloudAccount)?.token !== account.token) return;
    const anchor = directory.anchor as TrustAnchorCertificate | undefined;
    if (!anchor || anchor.anchorId !== delegation.anchor.anchorId || anchor.publicKey !== delegation.anchor.publicKey || !(await validateTrustAnchor(delegation.anchor, { account: delegation.account }))) return;
    const hostCertificates = { ...delegation.hostCertificates };
    let changed = false;
    for (const entry of directory.hosts) {
      const certificate = entry.certificate as HostEnrollmentCertificate | undefined;
      if (!certificate || hostCertificates[entry.hostId]) continue;
      if (await validateHostCertificate(certificate, delegation.anchor, { account: delegation.account, hostId: entry.hostId })) {
        hostCertificates[entry.hostId] = certificate;
        changed = true;
      }
    }
    if (changed) change({ delegation: { ...delegation, hostCertificates, updatedAt: Date.now() } });
    syncDelegatedHosts();
    // Enrollment certificates appear asynchronously as the account's root host
    // signs them. Retry discovery for a short while instead of making the first
    // phone pairing race the computers' trust sync.
    const missing = untracked(cloudHosts).some((host) => host.role !== "mobile" && !hostCertificates[host.id] && !stored().hosts.some((saved) => saved.id === host.id) && !pool.has(host.id));
    if (missing && delegatedTrustRetries < 20) {
      delegatedTrustRetries += 1;
      setTimeout(() => void refreshDelegatedTrust(), 1_500);
    } else if (!missing) delegatedTrustRetries = 0;
  } catch {
    // Trust discovery is best-effort; saved hosts continue over their existing keys.
  }
}

/** Adds every delegated same-account computer to the background pool without an approval prompt. */
export function syncDelegatedHosts() {
  const delegation = parseStoredDelegation(untracked(stored).delegation);
  if (!delegation || !delegatedIdentity) return;
  for (const host of untracked(cloudHosts)) {
    if (host.role === "mobile") continue;
    if (stored().hosts.some((saved) => saved.id === host.id) || pool.has(host.id)) continue;
    const target = delegatedTargetForHost(host);
    if (target) connectTo(target, { activate: false });
  }
}

// ── Launch ────────────────────────────────────────────────────────────────────────

let loaded = false;

/** Reads what the phone remembers and returns to the computer it last drove. Call once, before the first screen. */
export async function loadRemote() {
  if (loaded) return;
  loaded = true;
  // Appearance and language are this device's own, wanted before any computer is chosen.
  await loadPrefs();
  // The sessions drawer is the desktop's sidebar: on a phone it starts shut, whatever a last run left.
  setSidebarOpen(false);
  try {
    const raw = await Storage.getItem(KEY);
    if (raw) {
      configureKeychainStorage(Storage);
      const parsed = JSON.parse(raw) as Partial<Stored>;
      const migrated = await migrateRemoteSecrets(parsed);
      stored.set({
        cloud: migrated.stored.cloud && typeof migrated.stored.cloud.token === "string" ? (migrated.stored.cloud as unknown as Stored["cloud"]) : undefined,
        cloudUrl: typeof migrated.stored.cloudUrl === "string" ? migrated.stored.cloudUrl : undefined,
        hosts: Array.isArray(migrated.stored.hosts)
          ? migrated.stored.hosts.filter((host) => host && typeof host.id === "string" && typeof host.deviceKey === "string") as unknown as SavedHost[]
          : [],
        lastHostId: typeof migrated.stored.lastHostId === "string" ? migrated.stored.lastHostId : undefined,
        delegation: parseStoredDelegation((parsed as { delegation?: unknown }).delegation),
      });
      // The ordinary remote document is metadata-only from the first launch on.
      Storage.setItem(KEY, JSON.stringify(serializeRemoteStored(stored()))).catch(() => undefined);
    } else configureKeychainStorage(Storage);
  } catch {
    // Unreadable state is replaced at the next change.
  }
  stage.set("setup");

  // A pairing QR code scanned with the system camera opens the app with its link.
  UrlScheme.on("open", ({ url }) => void pairWithLink(url));

  // Track foreground/background transitions: pause keepalives & retries in background,
  // probe or wake immediately with reset backoff on return to active.
  let wasLifecycle = untracked(lifecycle);
  effect(() => {
    const now = lifecycle();
    if (now !== wasLifecycle) {
      wasLifecycle = now;
      untracked(() => {
          connection()?.setForeground(now === "active");
          for (const link of pool.values()) if (link !== connection()) link.setForeground(now === "active");
        });
    }
  });

  // System wake (lid open / sleep resume): wake reconnection immediately or verify live link.
  let lastWake = untracked(wakeCount);
  effect(() => {
    const count = wakeCount();
    if (count !== lastWake) {
      lastWake = count;
      untracked(() => {
        const links = new Set<RemoteConnection>([...pool.values()]);
        const active = connection();
        if (active) links.add(active);
        for (const link of links) {
          if (link.state().name === "online") void link.checkAlive(2_500);
          else link.wake({ resetBackoff: true });
        }
      });
    }
  });

  await ensureDelegatedIdentity().catch(() => undefined);
  const last = stored().hosts.find((host) => host.id === stored().lastHostId);
  if (last && !untracked(connection)) connectTo({ kind: "saved", host: last });
  connectAllHosts();
  if (stored().cloud) void refreshAccountHosts();
  syncEncryptedPushRegistration();
}

// ── Connecting ────────────────────────────────────────────────────────────────────

function targetHostId(target: Target): string | undefined {
  return target.kind === "saved" ? target.host.id : target.hostId;
}

function rememberConnection(link: RemoteConnection) {
  const hostId = link.hostId;
  if (!hostId) return;
  const existing = pool.get(hostId);
  if (existing === link) {
    bumpPool();
    return;
  }
  existing?.close();
  pool.set(hostId, link);
  bumpPool();
}

function forgetConnection(link: RemoteConnection) {
  for (const [hostId, entry] of [...pool.entries()]) {
    if (entry === link) {
      pool.delete(hostId);
      bumpPool();
    }
  }
}

function connectTo(target: Target, options: { activate?: boolean } = {}) {
  const activate = options.activate !== false;
  if (activate) pairEpoch++;
  const wantedHostId = targetHostId(target);
  const previous = untracked(connection);
  if (activate && previous) {
    if (untracked(stage) === "session") shutdownStore();
    // Switching hosts no longer destroys the previous one: it stays as a
    // lightweight pooled connection so switching back is fast. Only a retry of
    // the same host — or an incomplete pairing with no id yet — is replaced.
    if ((wantedHostId && previous.hostId === wantedHostId) || !previous.hostId) {
      previous.close();
      forgetConnection(previous);
    }
  }
  if (wantedHostId) {
    const existing = pool.get(wantedHostId);
    if (existing && existing !== previous) {
      existing.close();
      pool.delete(wantedHostId);
      bumpPool();
    }
  }
  let opening = false;
  const next: RemoteConnection = new RemoteConnection(target, {
    cloud: () => untracked(cloudAccount),
    device: deviceIdentity,
    onPaired: (host) => {
      saveHost(host);
      rememberConnection(next);
      if (target.kind === "pair") {
        const pairTarget = target as Extract<Target, { kind: "pair" }> & { relayAccount?: CloudAccount };
        const pending = pairTarget.relayAccount;
        if (pending) {
          delete pairTarget.relayAccount;
          delete pairTarget.relayAuth;
          change({ cloud: pending, cloudUrl: pending.url });
          void setCloudToken(pending.url, pending.token).catch(() => undefined);
          void ensureDelegatedIdentity().then(() => refreshAccountHosts()).catch(() => undefined);
          syncEncryptedPushRegistration();
        }
      }
    },
    onHost: (host) => {
      patchHost(host.id, { name: host.name, platform: host.platform, ...(host.addresses.length ? { addresses: host.addresses } : {}), lastConnectedAt: Date.now() });
      rememberConnection(next);
    },
    onEndpoint: (hostId, endpoint) => patchHost(hostId, { lastEndpoint: endpoint }),
    onDelegation: (hostId, delegation) => void adoptDelegation(hostId, delegation),
    onSessionSummary: (session, removed) => {
      if (next.hostId) updateHostSessionSummary(next.hostId, session, removed);
    },
    onForgotten: (hostId) => {
      if (pool.get(hostId) === next) {
        pool.delete(hostId);
        bumpPool();
      }
      clearHostSessionSummaries(hostId);
      void deleteHostKey(hostId).catch(() => undefined);
      change({ hosts: stored().hosts.filter((host) => host.id !== hostId), ...(stored().lastHostId === hostId ? { lastHostId: undefined } : {}) });
    },
    // The computer's config changed (a project added, a session archived, the runtime mode changed):
    // adopt it so the phone tracks the same state as the desktop app. Background hosts keep their
    // connection but never mutate the foreground store.
    onHostInfo: (data) => {
      if (untracked(connection) !== next || untracked(stage) !== "session") return;
      adoptHostPrefs(data as Parameters<typeof adoptHostPrefs>[0]);
    },
    // Replayed output is one silent atomic hydration of the active store. A very large
    // backlog then reconciles once from the session file as well: either way the phone
    // paints the end state, never a fast-forward parade. Background pooled hosts have no
    // foreground store to hydrate, but their control replies still have to be delivered.
    onCatchupFlush: (flush, info) => {
      if (untracked(connection) !== next || untracked(stage) !== "session") {
        flush();
        return;
      }
      runSilentCatchup(flush);
      if (info.oversized && info.complete) void reconcileOpenSessionSnapshot();
    },
    // The first time the connection is up — or after a transient drop during initial `info` — open the session.
    onOnline: () => {
      if (next.hostId) void refreshHostSessionSummaries(next.hostId, next);
      if (!activate || enteredConnections.has(next) || opening || untracked(connection) !== next) return;
      opening = true;
      void enterSession(next).finally(() => {
        opening = false;
      });
    },
    // The computer started a fresh remote session (`resumed: false`): re-attach the session
    // daemon even when no tab is active, and put the durable session file on screen first —
    // there is no reliable backlog left to compact, so the settled snapshot is the one clean jump.
    onSessionReset: () => {
      if (untracked(connection) !== next || untracked(stage) !== "session") return;
      reconnectDaemon();
      void reconcileOpenSessionSnapshot();
    },
    // Removed at the computer, signed out, a version apart: the session is over, and the setup screen says why.
    onEnded: () => {
      if (untracked(connection) !== next) return;
      enteredConnections.delete(next);
      opening = false;
      if (untracked(stage) === "session") shutdownStore();
      stage.set("setup");
    },
  });
  next.setForeground(untracked(lifecycle) === "active");
  if (wantedHostId) rememberConnection(next);
  if (activate) {
    batch(() => {
      redeemingHost.set(undefined);
      connection.set(next);
      stage.set("setup");
      entering.set(false);
      enterFailure.set(undefined);
    });
  }
  next.start();
}

/** Makes an already pooled connection the active one without redialing it. */
function activatePooledConnection(link: RemoteConnection) {
  if (link.hostId) clearHostAttention(link.hostId);
  if (untracked(connection) === link) {
    if (link.state().name === "online" && untracked(stage) !== "session" && !untracked(entering)) void enterSession(link);
    return;
  }
  if (untracked(stage) === "session") shutdownStore();
  batch(() => {
    redeemingHost.set(undefined);
    connection.set(link);
    stage.set("setup");
    entering.set(false);
    enterFailure.set(undefined);
  });
  if (link.hostId) change({ lastHostId: link.hostId });
  link.start();
  if (link.state().name === "online") void enterSession(link);
  else link.wake({ resetBackoff: true });
}

async function enterSession(link: RemoteConnection) {
  entering.set(true);
  enterFailure.set(undefined);
  try {
    const described = await link.call<HostInfo>("info");
    if (untracked(connection) !== link) return;
    // Mark entered only after `info` succeeds so a drop before that auto-retries on the next `onOnline`.
    enteredConnections.add(link);
    const hostId = described.host.id;
    adoptHostPrefs(described);
    change({ lastHostId: hostId });
    useBackend(remoteBackend(link, described, pickRemoteFolder));
    stage.set("session");
    await boot();
  } catch (error) {
    if (untracked(connection) !== link) return;
    enterFailure.set(error instanceof Error ? error.message : String(error));
  } finally {
    if (untracked(connection) === link) entering.set(false);
  }
}

/** Tries the chosen computer again right away, resetting reconnect backoff. */
export function retryConnection(opts?: { forceRedial?: boolean }): void {
  const link = untracked(connection);
  if (!link) return;
  const current = link.state();
  if (current.name === "online") {
    if (untracked(enterFailure) && !untracked(entering) && !enteredConnections.has(link)) {
      void enterSession(link);
      return;
    }
    if (opts?.forceRedial || current.route === "relay") {
      link.redial();
    } else {
      void link.checkAlive(2_500);
    }
    return;
  }
  link.wake({ resetBackoff: true });
}

/** Lets go of the chosen computer: back to the list. Agents it started for this phone end with the connection. */
export function leaveComputer() {
  pairEpoch++;
  const link = untracked(connection);
  if (untracked(stage) === "session") shutdownStore();
  link?.close();
  for (const pooled of pool.values()) pooled.close();
  pool.clear();
  bumpPool();
  batch(() => {
    redeemingHost.set(undefined);
    connection.set(undefined);
    stage.set("setup");
    entering.set(false);
    enterFailure.set(undefined);
  });
  change({ lastHostId: undefined });
  if (untracked(cloudAccount)) void refreshAccountHosts();
}

/**
 * Pairs with the computer a pairing link names (a scanned QR code, a pasted link).
 * When the link carries a single-use `relayInvite` (`rt`) for a relay (`r`) this
 * phone is not signed in to yet, auto-redeems it and persists the relay account
 * before dialing. Returns whether `link` was a valid pairing link.
 */
export function pairWithLink(link: string): boolean {
  const parsed = parsePairingLink(link);
  if (!parsed) return false;
  const target: Target = {
    kind: "pair",
    addresses: parsed.addresses,
    code: parsed.code,
    hostId: parsed.hostId,
    name: parsed.name,
    relay: parsed.relay,
  };
  const relayUrl = parsed.relay ? normalizeCloudUrl(parsed.relay) : "";
  const current = untracked(cloudAccount);
  const needsRedeem = Boolean(parsed.relayInvite && relayUrl && !current);
  if (!needsRedeem) {
    connectTo(target);
    return true;
  }
  const epoch = ++pairEpoch;
  const previous = untracked(connection);
  if (previous) {
    if (untracked(stage) === "session") shutdownStore();
    previous.close();
  }
  batch(() => {
    connection.set(undefined);
    redeemingHost.set(parsed.name || tr("Computer", "电脑"));
    stage.set("setup");
    entering.set(false);
    enterFailure.set(undefined);
  });
  void (async () => {
    try {
      const account = await redeemRelayInvite(relayUrl, parsed.relayInvite!, deviceIdentity());
      if (epoch !== pairEpoch) return;
      target.relayAuth = { url: account.url, token: account.token };
      // Held in memory for the pairing handshake only. `connectTo`'s `onPaired`
      // persists it after the host proves the pairing code.
      Object.assign(target, { relayAccount: account });
    } catch {
      // Invite may be expired or relay unreachable; proceed so direct endpoints can still pair.
    }
    if (epoch !== pairEpoch) return;
    connectTo(target);
  })();
  return true;
}

/** Normalizes a manually typed direct address (strips trailing slashes, auto-brackets bare IPv6 literals) without appending a port, or `undefined` when invalid. */
export function normalizeAddressEntry(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  if (/^(https?|wss?):\/\//i.test(trimmed)) {
    return isAddress(trimmed) ? trimmed : undefined;
  }
  let clean = trimmed;
  const firstColon = clean.indexOf(":");
  const lastColon = clean.lastIndexOf(":");
  // Unbracketed IPv6 literal (e.g. `fd7a:115c:a1e0::1`).
  if (!clean.startsWith("[") && firstColon !== -1 && firstColon !== lastColon) {
    clean = `[${clean}]`;
  }
  return isAddress(clean) ? clean : undefined;
}

/** Formats a manually typed direct address (`192.168.1.5`, `100.x.y.z`, `*.ts.net`, `[ipv6]:port`, `https://…`, `wss://…`) into a dialable endpoint, or `undefined` when invalid. */
function normalizeManualAddress(raw: string): string | undefined {
  const clean = normalizeAddressEntry(raw);
  if (!clean) return undefined;
  if (/^(https?|wss?):\/\//i.test(clean)) return clean;
  if (clean.startsWith("[")) {
    return /\]:\d+$/.test(clean) ? clean : `${clean}:${DEFAULT_HOST_PORT}`;
  }
  return /:\d+$/.test(clean) ? clean : `${clean}:${DEFAULT_HOST_PORT}`;
}

/**
 * Pairs with the computer at `address` (`192.168.1.5`, `100.x.y.z`, `*.ts.net`,
 * `[ipv6]:port`, `https://…`, `wss://…`, or a full `pipi://pair?...` link even
 * with an empty `code`). Returns why not, when the input cannot be used.
 */
export function pairManually(address: string, code: string): string | undefined {
  if (/^(pipi:|https?:\/\/)/i.test(address.trim())) {
    if (pairWithLink(address)) return undefined;
    return tr("That pairing link is not valid. Copy a fresh one from your computer.", "配对链接无效，请从电脑重新复制。");
  }
  const endpoint = normalizeManualAddress(address);
  if (!endpoint) return tr("Enter the address shown on the computer, like 192.168.1.5.", "请输入电脑上显示的地址，例如 192.168.1.5。");
  const normalized = normalizePairingCode(code);
  if (!normalized) return tr("Enter the 12-character code shown on the computer.", "请输入电脑上显示的 12 位配对码。");
  connectTo({ kind: "pair", addresses: [endpoint], code: normalized });
  return undefined;
}

/** Connects to a computer this phone is paired with. */
export function connectSaved(hostId: string) {
  const pooled = pool.get(hostId);
  if (pooled) {
    activatePooledConnection(pooled);
    return;
  }
  const host = stored().hosts.find((entry) => entry.id === hostId);
  if (host) connectTo({ kind: "saved", host });
}

/** Connects every paired computer in the background. The active host is untouched; with none, the last-used host becomes active. */
export function connectAllHosts() {
  for (const host of stored().hosts) {
    if (pool.has(host.id)) continue;
    connectTo({ kind: "saved", host }, { activate: !untracked(connection) && stored().lastHostId === host.id });
  }
}

/** Connects to a computer of the signed-in account: with this phone's key when it has one, else by asking at the computer. */
export function connectAccountHost(host: CloudHost) {
  const saved = stored().hosts.find((entry) => entry.id === host.id);
  if (saved) connectTo({ kind: "saved", host: { ...saved, name: host.name, addresses: host.addresses.length ? host.addresses : saved.addresses } });
  else {
    const delegated = delegatedTargetForHost(host);
    connectTo(delegated ?? { kind: "request", hostId: host.id, name: host.name, addresses: host.addresses });
  }
}

/** Switches the active connection to a paired host id, or to either a paired `SavedHost` or a `CloudHost` from the account. */
export function switchHost(host: string | SavedHost | CloudHost): void {
  if (typeof host === "string") {
    const pooled = pool.get(host);
    if (pooled) activatePooledConnection(pooled);
    else connectSaved(host);
    return;
  }
  if ("deviceKey" in host && typeof host.deviceKey === "string") {
    switchHost(host.id);
  } else {
    connectAccountHost(host as CloudHost);
  }
}

/** Updates a saved host's direct endpoints and propagates them to the live connection if active. */
export function updateHostAddresses(hostId: string, addresses: string[]): void {
  const cleaned = [...new Set(addresses.map((entry) => entry.trim()).filter(Boolean))];
  const saved = stored().hosts.find((entry) => entry.id === hostId);
  patchHost(hostId, { addresses: cleaned, ...(saved?.lastEndpoint && !cleaned.includes(saved.lastEndpoint) ? { lastEndpoint: undefined } : {}) });
  const link = pool.get(hostId) ?? (untracked(connection)?.hostId === hostId ? untracked(connection) : undefined);
  if (link) {
    link.updateAddresses(cleaned);
    const state = link.state().name;
    if (state === "reconnecting" || state === "failed") link.wake({ resetBackoff: true });
  }
}

/** Forgets a paired computer: it is asked to drop this device's key first, then the local copy goes. */
export function forgetHost(hostId: string) {
  forgetEncryptedPushRegistration(untracked(savedHosts).find((entry) => entry.id === hostId));
  void deleteHostKey(hostId).catch(() => undefined);
  const link = pool.get(hostId) ?? (untracked(connection)?.hostId === hostId ? untracked(connection) : undefined);
  if (link) {
    // Best effort — a computer that hears it deletes the key it gave this device; one that
    // does not is told nothing, and the local copy still goes.
    void link.call("device.forget").catch(() => {});
    link.close();
    pool.delete(hostId);
    bumpPool();
    if (untracked(connection) === link) leaveComputer();
  }
  clearHostSessionSummaries(hostId);
  change({ hosts: stored().hosts.filter((host) => host.id !== hostId), ...(stored().lastHostId === hostId ? { lastHostId: undefined } : {}) });
}

// ── The account ───────────────────────────────────────────────────────────────────

/** Probes a relay server's `/healthz` endpoint to discover its supported auth modes (`secret`, `email`). */
export function checkServer(url: string): Promise<ServerInfo> {
  return fetchServerInfo(url);
}

/** Signs this phone in to a self-hosted relay with its access secret. Rejects with a `CloudError`. */
export async function signInWithSecret(url: string, secret: string): Promise<void> {
  const normalized = normalizeCloudUrl(url);
  if (!normalized) throw new CloudError("unreachable", "No server");
  const account = await cloudSignInWithSecret(normalized, secret, deviceIdentity());
  change({ cloud: account, cloudUrl: normalized });
  void setCloudToken(normalized, account.token).catch(() => undefined);
  void ensureDelegatedIdentity().then(() => refreshAccountHosts()).catch(() => undefined);
  syncEncryptedPushRegistration();
}

/** Asks `server` to email a sign-in code to `email`. Rejects with a `CloudError`. */
export async function requestSignInCode(server: string, email: string): Promise<string> {
  const url = normalizeCloudUrl(server);
  if (!url) throw new CloudError("unreachable", "No server");
  await startSignIn(url, email.trim());
  change({ cloudUrl: url });
  return url;
}

/** Signs this phone in with the emailed code. Rejects with a `CloudError`. */
export async function completeSignIn(url: string, email: string, code: string) {
  const account = await verifySignIn(url, email.trim(), code, deviceIdentity());
  change({ cloud: account, cloudUrl: url });
  void setCloudToken(url, account.token).catch(() => undefined);
  void ensureDelegatedIdentity().then(() => refreshAccountHosts()).catch(() => undefined);
  syncEncryptedPushRegistration();
}

/** The cloud no longer takes the stored sign-in (it was ended elsewhere): forget it here. */
function dropCloudAccount() {
  batch(() => {
    cloudHosts.set([]);
    cloudHostsState.set("idle");
    cloudSessions.set([]);
    cloudSessionsState.set("idle");
  });
  change({ cloud: undefined });
}

/** Signs this phone out. Computers it is paired with stay paired: they are reached directly, on their network. */
export function signOutAccount() {
  const account = untracked(cloudAccount);
  if (!account) return;
  for (const host of untracked(savedHosts)) if (host.deviceId) void unregisterPushToken(account, host.deviceId).catch(() => undefined);
  void deleteCloudToken(account.url).catch(() => undefined);
  void signOut(account);
  dropCloudAccount();
}

/** Reads the account's computers from the cloud. */
export async function refreshAccountHosts() {
  const account = untracked(cloudAccount);
  if (!account) return;
  if (!untracked(cloudHosts).length) cloudHostsState.set("loading");
  try {
    const hosts = await listHosts(account);
    if (untracked(cloudAccount)?.token !== account.token) return;
    batch(() => {
      cloudHosts.set(hosts);
      cloudHostsState.set("ready");
    });
    // The cloud knows where each computer is now: a saved address from another day is replaced.
    for (const host of hosts) if (host.addresses.length) patchHost(host.id, { name: host.name, addresses: host.addresses });
    void refreshDelegatedTrust();
  } catch (error) {
    if (untracked(cloudAccount)?.token !== account.token) return;
    if (error instanceof CloudError && error.code === "unauthorized") {
      dropCloudAccount();
      return;
    }
    cloudHostsState.set("failed");
  }
}

/** Reads the account's sign-ins from the cloud: every device that holds a token. */
export async function refreshSessions() {
  const account = untracked(cloudAccount);
  if (!account) return;
  if (!untracked(cloudSessions).length) cloudSessionsState.set("loading");
  try {
    const sessions = await listSessions(account);
    if (untracked(cloudAccount)?.token !== account.token) return;
    batch(() => {
      cloudSessions.set(sessions);
      cloudSessionsState.set("ready");
    });
  } catch (error) {
    if (untracked(cloudAccount)?.token !== account.token) return;
    if (error instanceof CloudError && error.code === "unauthorized") {
      dropCloudAccount();
      return;
    }
    cloudSessionsState.set("failed");
  }
}

/** Ends another device's sign-in (it can sign in again). Rejects with a `CloudError`. */
export async function revokeAccountSession(sessionId: string) {
  const account = untracked(cloudAccount);
  if (!account) return;
  await revokeSession(account, sessionId);
  cloudSessions.set(untracked(cloudSessions).filter((entry) => entry.id !== sessionId));
}

/** Takes a computer off the account (it can link itself again by signing in there). Rejects with a `CloudError`. */
export async function removeAccountHost(hostId: string) {
  const account = untracked(cloudAccount);
  if (!account) return;
  await removeHost(account, hostId);
  cloudHosts.set(untracked(cloudHosts).filter((host) => host.id !== hostId));
}

// ── The computer's folders ────────────────────────────────────────────────────────

/** The store asks for a folder: the phone lists the computer's and resolves with the one chosen. */
function pickRemoteFolder(prompt: string): Promise<string | undefined> {
  untracked(folderRequest)?.resolve(undefined);
  return new Promise((resolve) => folderRequest.set({ prompt, resolve }));
}

/** Answers the folder the store asked for; `undefined` cancels. */
export function answerFolderRequest(path: string | undefined) {
  const request = untracked(folderRequest);
  if (!request) return;
  folderRequest.set(undefined);
  request.resolve(path);
}

/** The folders inside `path` on the computer (its home directory when none is given). */
export function browseFolder(path?: string): Promise<RemoteFolder> {
  const link = untracked(connection);
  if (!link) return Promise.reject(new Error("Not connected"));
  return link.call<RemoteFolder>("fs.dirs", { path });
}
