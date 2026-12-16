/**
 * Account-owned Super Agent summary normalization and cross-host aggregation.
 *
 * Kept free of `nsh` UI imports so the exact same projection logic is shared by
 * `remote/store.ts` on mobile and Node-side acceptance tests.
 */

export type RemoteSummaryRoute = "lan" | "tailscale" | "direct" | "relay";

export type AccountSuperAgentStatus = "blocked" | "working" | "failed" | "idle";

export interface RemoteSessionSummary {
  sessionId: string;
  title: string;
  cwd: string;
  agentId: string;
  status: AccountSuperAgentStatus;
  unreadCount: number;
  lastActive: number;
  persona?: boolean;
  personaId?: string;
  /** The session that started this one; absent on a root. */
  parentId?: string;
  pendingPromptSummary?: string;
  coat?: string;
  avatar?: string;
  hasAvatar?: boolean;
  avatarHash?: string;
  description?: string;
  lastPreview?: string;
  resetSeq?: number;
  activeSubtasks?: number;
  blockedSubtasks?: number;
  failedSubtasks?: number;
  totalUnread?: number;
}

export interface SuperAgentHostMeta {
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  isActiveHost: boolean;
  platform: string;
  route?: RemoteSummaryRoute;
}

export interface AccountSuperAgent {
  /** Stable key across the account's computers (`<hostId>:<personaId>`). */
  id: string;
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  isActiveHost: boolean;
  platform: string;
  route?: RemoteSummaryRoute;
  personaId: string;
  sessionId: string;
  title: string;
  agentId: string;
  coat?: string;
  avatar?: string;
  hasAvatar: boolean;
  avatarHash?: string;
  description?: string;
  /** Effective status after folding in subtask attention (`blocked > failed > working > idle`). */
  status: AccountSuperAgentStatus;
  /** Short human-facing preview: pending approval/error prompt > latest visible reply > description. */
  preview: string;
  /** Total unread count across the Super Agent itself and its subtasks. */
  unreadCount: number;
  /** Unread count on the Super Agent conversation itself. */
  ownUnreadCount: number;
  activeSubtasks: number;
  blockedSubtasks: number;
  failedSubtasks: number;
  lastActive: number;
}

const nonNegativeInt = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

const optionalNonNegativeInt = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};

/** Normalizes one wire `RemoteSessionSummary`, preserving backward compatibility with older hosts. */
export function normalizeRemoteSessionSummary(raw: unknown): RemoteSessionSummary | undefined {
  const item = raw as Partial<RemoteSessionSummary> | undefined;
  if (!item || typeof item.sessionId !== "string" || !item.sessionId) return undefined;
  const status: AccountSuperAgentStatus =
    item.status === "blocked" || item.status === "working" || item.status === "failed" ? item.status : "idle";
  const unreadCount = nonNegativeInt(item.unreadCount);
  const persona = item.persona === true;
  const activeSubtasks = optionalNonNegativeInt(item.activeSubtasks);
  const blockedSubtasks = optionalNonNegativeInt(item.blockedSubtasks);
  const failedSubtasks = optionalNonNegativeInt(item.failedSubtasks);
  const totalUnread = optionalNonNegativeInt(item.totalUnread);
  const resetSeq = optionalNonNegativeInt(item.resetSeq);
  const avatar = typeof item.avatar === "string" && item.avatar ? item.avatar : undefined;
  const hasAvatar = typeof item.hasAvatar === "boolean" ? item.hasAvatar : Boolean(avatar);
  return {
    sessionId: item.sessionId,
    title: typeof item.title === "string" ? item.title : "New session",
    cwd: typeof item.cwd === "string" ? item.cwd : "",
    agentId: typeof item.agentId === "string" ? item.agentId : "pi",
    status,
    unreadCount,
    lastActive: Number(item.lastActive) || 0,
    ...(persona ? { persona: true } : {}),
    ...(typeof item.personaId === "string" && item.personaId ? { personaId: item.personaId } : persona ? { personaId: "default" } : {}),
    ...(typeof item.parentId === "string" && item.parentId ? { parentId: item.parentId } : {}),
    ...(typeof item.pendingPromptSummary === "string" && item.pendingPromptSummary ? { pendingPromptSummary: item.pendingPromptSummary } : {}),
    ...(typeof item.coat === "string" && item.coat ? { coat: item.coat } : {}),
    ...(avatar ? { avatar } : {}),
    ...(persona || typeof item.hasAvatar === "boolean" ? { hasAvatar } : {}),
    ...(typeof item.avatarHash === "string" && item.avatarHash ? { avatarHash: item.avatarHash } : {}),
    ...(typeof item.description === "string" && item.description ? { description: item.description } : {}),
    ...(typeof item.lastPreview === "string" && item.lastPreview ? { lastPreview: item.lastPreview } : {}),
    ...(resetSeq !== undefined && resetSeq > 0 ? { resetSeq } : {}),
    ...(activeSubtasks !== undefined ? { activeSubtasks } : {}),
    ...(blockedSubtasks !== undefined ? { blockedSubtasks } : {}),
    ...(failedSubtasks !== undefined ? { failedSubtasks } : {}),
    ...(totalUnread !== undefined ? { totalUnread } : {}),
  };
}

/**
 * Sorting priority for the mobile Super Agent home feed:
 *   0: Needs confirmation (own or child blocked)
 *   1: Has unread messages (own or subtask unread)
 *   2: Actively working (own or subtask working)
 *   3: Idle / other
 */
export function superAgentSortRank(item: Pick<AccountSuperAgent, "status" | "blockedSubtasks" | "unreadCount" | "activeSubtasks">): number {
  if (item.status === "blocked" || item.blockedSubtasks > 0) return 0;
  if (item.unreadCount > 0) return 1;
  if (item.status === "working" || item.activeSubtasks > 0) return 2;
  return 3;
}

/**
 * Aggregates Super Agents across the active host and all pooled account hosts,
 * folding subtask counts into their owning Super Agent and sorting by
 * `blocked > unread > working > lastActive`.
 */
export function aggregateAccountSuperAgents(
  hosts: readonly { host: SuperAgentHostMeta; summaries: readonly RemoteSessionSummary[] }[],
  resolveCoat?: (personaId: string, coat?: string) => string | undefined,
): AccountSuperAgent[] {
  const items: AccountSuperAgent[] = [];
  const seenKeys = new Set<string>();

  for (const { host, summaries } of hosts) {
    const childrenByParent = new Map<string, RemoteSessionSummary[]>();
    for (const entry of summaries) {
      if (!entry.parentId) continue;
      let list = childrenByParent.get(entry.parentId);
      if (!list) {
        list = [];
        childrenByParent.set(entry.parentId, list);
      }
      list.push(entry);
    }

    for (const summary of summaries) {
      if (summary.persona !== true) continue;
      const personaId = summary.personaId || "default";
      const children = childrenByParent.get(summary.sessionId) ?? [];

      let computedActive = 0;
      let computedBlocked = 0;
      let computedFailed = 0;
      let computedChildUnread = 0;
      let blockedChildPrompt: string | undefined;
      let latestChildActive = 0;

      for (const child of children) {
        if (child.status === "blocked") {
          computedBlocked++;
          if (!blockedChildPrompt && child.pendingPromptSummary) blockedChildPrompt = child.pendingPromptSummary;
        } else if (child.status === "failed") {
          computedFailed++;
        } else if (child.status === "working") {
          computedActive++;
        }
        computedChildUnread += nonNegativeInt(child.unreadCount);
        if (child.lastActive > latestChildActive) latestChildActive = child.lastActive;
      }

      const activeSubtasks = summary.activeSubtasks !== undefined ? summary.activeSubtasks : computedActive;
      const blockedSubtasks = summary.blockedSubtasks !== undefined ? summary.blockedSubtasks : computedBlocked;
      const failedSubtasks = summary.failedSubtasks !== undefined ? summary.failedSubtasks : computedFailed;
      const ownUnreadCount = nonNegativeInt(summary.unreadCount);
      const unreadCount = summary.totalUnread !== undefined ? summary.totalUnread : ownUnreadCount + computedChildUnread;

      const status: AccountSuperAgentStatus =
        summary.status === "blocked" || blockedSubtasks > 0
          ? "blocked"
          : summary.status === "failed"
            ? "failed"
            : summary.status === "working" || activeSubtasks > 0
              ? "working"
              : "idle";

      const preview = (
        (status === "blocked" ? summary.pendingPromptSummary || blockedChildPrompt : undefined) ||
        (status === "failed" ? summary.pendingPromptSummary : undefined) ||
        summary.lastPreview ||
        summary.description ||
        ""
      ).trim();

      const coat = resolveCoat ? resolveCoat(personaId, summary.coat) : summary.coat;
      const baseKey = `${host.hostId}:${personaId}`;
      const id = seenKeys.has(baseKey) ? `${baseKey}:${summary.sessionId}` : baseKey;
      seenKeys.add(id);

      items.push({
        id,
        hostId: host.hostId,
        hostName: host.hostName,
        hostOnline: host.hostOnline,
        isActiveHost: host.isActiveHost,
        platform: host.platform,
        ...(host.route ? { route: host.route } : {}),
        personaId,
        sessionId: summary.sessionId,
        title: summary.title.trim() || "Pip",
        agentId: summary.agentId,
        ...(coat ? { coat } : {}),
        ...(summary.avatar ? { avatar: summary.avatar } : {}),
        hasAvatar: typeof summary.hasAvatar === "boolean" ? summary.hasAvatar : Boolean(summary.avatar),
        ...(summary.avatarHash ? { avatarHash: summary.avatarHash } : {}),
        ...(summary.description ? { description: summary.description } : {}),
        status,
        preview,
        unreadCount,
        ownUnreadCount,
        activeSubtasks,
        blockedSubtasks,
        failedSubtasks,
        lastActive: Math.max(summary.lastActive || 0, latestChildActive),
      });
    }
  }

  items.sort((a, b) => {
    const rankDiff = superAgentSortRank(a) - superAgentSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    const activeDiff = b.lastActive - a.lastActive;
    if (activeDiff !== 0) return activeDiff;
    if (a.hostOnline !== b.hostOnline) return a.hostOnline ? -1 : 1;
    const titleDiff = a.title.localeCompare(b.title);
    if (titleDiff !== 0) return titleDiff;
    return a.hostName.localeCompare(b.hostName);
  });

  return items;
}
