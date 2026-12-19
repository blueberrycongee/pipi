import { batch } from "nsh";
import type {
  AcpRegistryResult,
  AgentCliUpdateCheckResult,
  AgentCliUpgradeProgress,
  AgentCliUpgradeResult,
  AgentHarnessStatus,
  CustomAgentConfig,
  RuntimeMode,
  WorktreeInfo,
} from "../agents/types";
import type { SessionSummary } from "./sessions";
import type { SessionTailRead } from "./session-file";
import type { EditorInfo } from "../lib/editors";
import type { DiscoveredBot, PersonaImportOrigin } from "../lib/bot-import";
import type { CoatId } from "../mascot/geometry";
import type { Exit, Transport } from "./client";
import { createLineSplitter } from "./jsonl";
import type { ImageContent, Model, SessionModelConfig, SlashCommand, ThinkingLevel } from "./protocol";
import type { Trigger, TriggerEvent, TriggerInput, TriggersSnapshot, TriggerTestMode, TriggerTestResult } from "./triggers";
import type { PresetId, PresetProbeResult } from "../lib/persona-presets";
import type { SessionLineageSegment } from "../sidecar/session-lineage-core.mjs";

export type { SessionLineageSegment };

export interface GroupMessage {
  id: string;
  role: "user" | "assistant";
  senderPersonaId?: string;
  senderName?: string;
  text: string;
  attachments?: unknown;
  at: number;
  mentions?: string[];
}

export interface GroupRecord {
  id: string;
  name: string;
  memberPersonaIds: string[];
  defaultPersonaId: string;
  lastActivePersonaId?: string;
  lastActiveAt?: number;
  createdAt: number;
  updatedAt: number;
  unreadCount: number;
  messages: GroupMessage[];
  /** Runtime-only member currently composing the group's reply, when one is. */
  respondingPersonaId?: string;
  respondingState?: "working" | "queued";
  /** All members currently composing or queued for this group (newest active first). */
  respondingPersonaIds?: string[];
  respondingStates?: Record<string, "working" | "queued">;
}

/** Cached engine catalog shared across fresh sessions and windows by the session daemon. */
export interface AgentCatalog {
  models: Model[];
  thinkingLevels: ThinkingLevel[];
  modelConfigs?: SessionModelConfig[];
  commands?: SlashCommand[];
  updatedAt: number;
}

/**
 * One session as the daemon reports it: the registry entry every client
 * (sidebar, agent tools, CLI) reads. `status` is daemon-owned truth, never
 * inferred: a session's own stream says `working`/`blocked`, its exit says
 * `failed`, a replayed registry says `interrupted`.
 */
export interface DaemonSession {
  id: string;
  title: string;
  titleLocked?: boolean;
  cwd: string;
  file?: string;
  /** Ordered predecessor engine segments (oldest → newest) persisted by the daemon across engine switches. */
  lineage?: SessionLineageSegment[];
  /** Monotonic counter incremented each time a confirmed `new_session` resets this session's transcript and lineage. */
  resetSeq?: number;
  agentId: string;
  agentName: string;
  driver: string;
  parentId?: string;
  initiator?: string;
  /** The upstream caller the daemon keeps for this session's current chain (`user`, `external`, or a session id). */
  upstreamInitiator?: string;
  /** A personal agent: one per persona id, in its own folder of notes. */
  persona?: boolean;
  personaId?: string;
  /** Copied into the persona folder, so it survives the original image moving away. */
  avatar?: string;
  /** The persona's chosen mascot coat; absent means default Pip follows the app setting and custom personas use a stable fallback. */
  coat?: CoatId;
  /** The concise role or personality line written when the persona was created. */
  description?: string;
  /** Latest short human-facing reply preview (persona sessions only, capped at 120 chars). */
  lastPreview?: string;
  /** Monotonic count of visible 1:1 Super Agent reply surfaces in this daemon run (volatile, never persisted). */
  visibleReplySeq?: number;
  /** What the newest visible reply surface was: prose, a card/media surface, a blocking approval, or a failure. */
  visibleReplyKind?: "reply" | "card" | "blocked" | "failed";
  /** Cleaned short preview of the newest visible reply or failure; empty when the frontend should use its localized fallback. */
  lastVisibleReplyPreview?: string;
  /** The engine/model/thinking choices the persona was created with (persona sessions only). */
  choice?: { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel; modelConfigs?: Record<string, string | boolean> };
  personaChoiceVersion?: string;
  /** The session that created this persona through `persona_create`, when one did. */
  createdBy?: string;
  /** The external bot this Super Agent was imported from, when one was: the server-side dedupe key. */
  importedFrom?: PersonaImportOrigin;
  /** The built-in preset this persona was adopted from, when one was. */
  presetId?: string;
  /** Capability boundary persisted for a future Group roster; not user-facing Group UI in Phase 1. */
  rosterCapability?: string;
  /** The automation that started this session, when an event did. */
  triggerId?: string;
  /** The group chat that originated this child session, so its completion routes back to that group. */
  originGroupId?: string;
  runtimeMode: RuntimeMode;
  worktree?: WorktreeInfo;
  status: "idle" | "working" | "blocked" | "failed" | "interrupted";
  /** Coarse live activity phase while the session is working, so returning to a running chat starts on the right cue immediately. */
  activity?: "thinking" | "tool" | "writing";
  /** A user stop is being gracefully enforced; pressing stop again must escalate to force. */
  stopping?: boolean;
  /** The last user stop is durable until new work starts: an exit belonging to it is never revived. */
  stopRequested?: boolean;
  /** The daemon is still starting or reopening this session's process. */
  starting?: boolean;
  error?: string;
  unread: boolean;
  /** Numeric form of the unread notice; absent only in records from older daemons. */
  unreadCount?: number;
  loaded: boolean;
  depth: number;
  createdAt: number;
  lastActive: number;
}

/**
 * Whether a daemon session represents user-visible work right now.
 * `starting` is deliberately not work: it also covers an idle process merely
 * being reopened for an attach or engine switch. Real runs report `working`
 * before their process startup begins; a graceful stop remains work until enforced.
 */
export function daemonSessionHasLiveWork(session: Pick<DaemonSession, "status" | "stopping"> | undefined): boolean {
  return session?.status === "working" || session?.status === "blocked" || session?.stopping === true;
}

/** What `workspace_health` reports for the UI's curated folder list. */
export interface WorkspaceHealth {
  missingWorkspaces: string[];
  ephemeralWorkspaces: string[];
  staleSessionCount: number;
  staleSessionIds: string[];
}

export type MemoryScope = "persona" | "global" | "project";
export type MemorySourceKind = "user" | "assistant" | "subagent" | "automation";

/** One durable Super Agent memory row, in the daemon database's snake_case shape. */
export interface MemoryRecord {
  id: string;
  persona_id: string;
  scope: MemoryScope | (string & {});
  project?: string;
  kind: string;
  title: string;
  content: string;
  tags?: string;
  pinned: number | boolean;
  source_session_id?: string;
  source_kind?: MemorySourceKind | (string & {});
  source_message_id?: string | null;
  source_group_id?: string | null;
  supersedes_id?: string | null;
  superseded_at?: number | null;
  superseded_by?: string | null;
  created_at: number;
  updated_at: number;
  archived_at?: number | null;
}

/** The list call's aggregate facts, normalized to the compact names the UI reads. */
export interface MemoryStats {
  active: number;
  pinned: number;
  archived: number;
  pinnedBytes: number;
  pinnedBudgetBytes: number;
}

export interface MemoryListInput {
  personaId?: string;
  allPersonas?: boolean;
  query?: string;
  pinnedOnly?: boolean;
  scope?: MemoryScope;
  limit?: number;
  offset?: number;
}

export interface MemoryListResult {
  memories: MemoryRecord[];
  total: number;
  stats: MemoryStats;
  personaId: string;
}

export interface MemoryRememberInput {
  id?: string;
  personaId?: string;
  content?: string;
  title?: string;
  kind?: string;
  scope?: MemoryScope;
  project?: string;
  pinned?: boolean;
  supersedesId?: string;
  sourceKind?: MemorySourceKind;
  sourceMessageId?: string;
  sourceGroupId?: string;
}

export interface MemoryRememberResult {
  memory: MemoryRecord;
  personaId: string;
  deduped?: boolean;
  replacedId?: string;
  supersededId?: string;
  possibleRelated?: unknown[];
  similar?: unknown[];
}

export interface MemoryForgetResult {
  id: string;
  hard: boolean;
  forgotten: boolean;
  excludedSources?: number;
  archivedAt?: number;
  personaId?: string;
}

/** The daemon's lightweight memory-write broadcast. */
export interface MemoryChangedEvent {
  personaId: string;
  revision: number;
  reason: string;
}

export interface DaemonAttachSpec {
  id?: string;
  /** Client-owned correlation for the daemon's early attach_start push while the process is still starting. */
  attachTag?: string;
  file?: string;
  /** Reuse the record but start a new conversation rather than reopening its last file. */
  fresh?: boolean;
  title?: string;
  cwd: string;
  agentId: string;
  agentName?: string;
  driver?: string;
  runtimeMode?: RuntimeMode;
  binaryPath?: string;
  extraArgs?: string[];
  customAgent?: CustomAgentConfig;
  initialChoice?: { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel; modelConfigs?: Record<string, string | boolean> };
  /** Inline surfaces can attach while hidden; omitted means the attach itself is a visible view. */
  viewing?: boolean;
  /** Optional predecessor session to chain into this session's persisted `lineage` on engine switch. */
  continueFrom?: { sessionId?: string; file?: string; agentId?: string; agentName?: string };
  /** Explicit persisted lineage segments to preserve when creating or adopting a session. */
  lineage?: SessionLineageSegment[];
}

export type AppConfirmation = {
  requester: { personaId: string; title: string };
} & (
  | { action: "group.delete"; groupId: string; name: string; memberCount: number; messageCount: number }
  | { action: "persona.delete"; sessionId: string; personaId: string; title: string; groups: { name: string; memberPersonaIds: string[] }[]; channels: string[]; automations: { name: string }[]; subtasks: number }
);

export interface AppActions {
  run(action: string, args: Record<string, unknown>, options: { signal?: AbortSignal; requester?: AppConfirmation["requester"] }): Promise<unknown>;
  confirm(request: AppConfirmation): Promise<boolean>;
}

export interface DaemonCallbacks {
  onSession(session: DaemonSession): void;
  /** Bulk ingestion hook for `hello` and `hydrateCompactHello` (falls back to per-session `onSession` when omitted). */
  onSessions?(sessions: DaemonSession[], options?: { hydrate?: boolean }): void;
  onSessionRemoved?(sessionId: string, deletedPersonaId?: string): void;
  onCatalog?(agentId: string, catalog: AgentCatalog): void;
  /** The automations and their recent events: on connect, then whenever either changes. */
  onTriggers?(snapshot: TriggersSnapshot): void;
  onGroupUpdate?(group: GroupRecord): void;
  onGroupMessage?(groupId: string, message: GroupMessage, group: GroupRecord): void;
  onGroupDeleted?(groupId: string): void;
  onGroupActivity?(group: GroupRecord): void;
  /** External channel status: on connect, then whenever any channel changes. */
  onChannelStatus?(channelType: import("../lib/channels").ChannelType, status: import("../lib/channels").ChannelStatus): void;
  /** Snapshot of all external channel statuses received on hello / channels_status. */
  onChannelsSnapshot?(channels: Record<string, import("../lib/channels").ChannelStatus>): void;
  /** WeChat channel status: on connect, then whenever it changes. */
  onWechatStatus?(status: import("../lib/persona-presets").WechatStatus): void;
  /** A Super Agent memory write landed: on every control client, lightly debounced by the daemon. */
  onMemoryChanged?(event: MemoryChangedEvent): void;
  /** Live progress/log lines while the daemon upgrades an external agent CLI. */
  onAgentUpdateProgress?(event: AgentCliUpgradeProgress): void;
  onExit?(): void;
  /** When true, compact hello defers `hydrateCompactHello()` until the caller triggers it after first paint. */
  deferCompactHydrate?: boolean;
  /** Maximum time to wait for the initial `hello` record after transport open (defaults to 8000ms). */
  helloTimeoutMs?: number;
}

const triggersSnapshot = (value: unknown): TriggersSnapshot | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const from = value as Partial<TriggersSnapshot>;
  if (!Array.isArray(from.triggers)) return undefined;
  return {
    pausedAll: from.pausedAll === true,
    ...(typeof from.webhookPort === "number" ? { webhookPort: from.webhookPort } : {}),
    ...(typeof from.webhookPortError === "string" ? { webhookPortError: from.webhookPortError } : {}),
    triggers: from.triggers,
    events: Array.isArray(from.events) ? from.events : [],
  };
};

const channelStatusSnapshot = (
  channelType: import("../lib/channels").ChannelType,
  value: unknown,
): import("../lib/channels").ChannelStatus | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const from = value as Record<string, unknown>;
  const status = from.status;
  if (status !== "unlinked" && status !== "connected" && status !== "expired" && status !== "error") return undefined;
  return {
    channelType,
    status,
    ...(typeof from.accountId === "string" ? { accountId: from.accountId } : {}),
    ...(typeof from.boundPersonaId === "string" ? { boundPersonaId: from.boundPersonaId } : {}),
    ...(typeof from.pairingCode === "string" ? { pairingCode: from.pairingCode } : {}),
    ...(typeof from.pairingExpiresAt === "number" ? { pairingExpiresAt: from.pairingExpiresAt } : {}),
    ...(typeof from.pairingRotation === "number" ? { pairingRotation: from.pairingRotation } : {}),
    ...(typeof from.pairedCount === "number" ? { pairedCount: from.pairedCount } : {}),
    ...(typeof from.error === "string" ? { error: from.error } : {}),
    ...(from.meta && typeof from.meta === "object" && !Array.isArray(from.meta)
      ? { meta: from.meta as Record<string, unknown> }
      : {}),
  };
};

const channelsMapSnapshot = (value: unknown): Record<string, import("../lib/channels").ChannelStatus> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, import("../lib/channels").ChannelStatus> = {};
  for (const [channelType, raw] of Object.entries(value as Record<string, unknown>)) {
    const parsed = channelStatusSnapshot(channelType, raw);
    if (parsed) out[channelType] = parsed;
  }
  return Object.keys(out).length ? out : undefined;
};

const wechatStatusSnapshot = (value: unknown): import("../lib/persona-presets").WechatStatus | undefined => {
  const parsed = channelStatusSnapshot("wechat", value);
  if (!parsed || parsed.status === "error") return undefined;
  return parsed as import("../lib/persona-presets").WechatStatus;
};

const memoryChangedSnapshot = (value: unknown): MemoryChangedEvent | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const from = value as Record<string, unknown>;
  if (typeof from.personaId !== "string" || !from.personaId) return undefined;
  return {
    personaId: from.personaId,
    revision: typeof from.revision === "number" ? from.revision : 0,
    reason: typeof from.reason === "string" ? from.reason : "update",
  };
};

interface VirtualTransport extends Transport {
  sessionId: string;
}

interface VirtualStream {
  /** The attach request this stream answers to; daemon replay frames scoped by it belong to this stream alone. */
  attachId?: string;
  out: Array<(chunk: string) => void>;
  /** Pre-parsed record handlers: a stream is fed either framed text or records, never both. */
  records: Array<(record: unknown) => void>;
  err: Array<(chunk: string) => void>;
  exit: Array<(e: Exit) => void>;
  bufOut: string[];
  bufErr: string[];
  bufExit?: Exit;
  readyOut: boolean;
  readyErr: boolean;
  readyExit: boolean;
  ended: boolean;
}

/** What the daemon says an error is beyond its words, so the app can say it in its own: `pi_too_old` is a Pi older than pipi speaks. */
export type DaemonErrorDetail = { code: "pi_too_old"; version: string; minimum: string };

/** A request the daemon refused, with the `detail` it gave for it. */
export class DaemonError extends Error {
  constructor(
    message: string,
    readonly detail?: DaemonErrorDetail,
  ) {
    super(message);
    this.name = "DaemonError";
  }
}

/**
 * The app's handle on the session daemon: one NDJSON line channel (through
 * loopback WebSocket) multiplexing every session the app has attached. Each
 * attached session hands back a `Transport`-shaped view — `write` becomes an
 * `in` frame, `out`/`err`/`exit` frames become its callbacks — so `PiClient`
 * keeps speaking the one internal protocol, engine-agnostic, while the daemon
 * owns every process. `end`/`kill` detach rather than end the process: the
 * daemon's sessions are meant to outlive the window looking at them.
 */
export class DaemonClient {
  private seq = 0;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private pendingAttaches = new Set<string>();
  private streams = new Map<string, Set<VirtualStream>>();
  private sessions = new Map<string, DaemonSession>();
  private attachStarts = new Map<string, DaemonSession>();
  private frameChunks = new Map<string, { parts: string[]; received: number; total: number }>();
  private sessionControlOps: Array<{ type: "update"; session: DaemonSession } | { type: "remove"; sessionId: string; deletedPersonaId?: string }> = [];
  private fullControl = false;
  private appActions?: AppActions;
  private handlingAction?: { requestId: string; action: string; controller: AbortController };
  private sessionControlFlushQueued = false;
  private staleDaemon = false;
  private daemonLoginSessionId?: string;
  private restartExpected = false;
  private compactHello = false;
  private hydratingCompactHello = false;

  private constructor(
    private transport: Transport,
    private callbacks: DaemonCallbacks,
  ) {}

  static async connect(transport: Transport, callbacks: DaemonCallbacks): Promise<DaemonClient> {
    const client = new DaemonClient(transport, callbacks);
    const helloTimeoutMs = callbacks.helloTimeoutMs ?? 8_000;
    let helloTimer: ReturnType<typeof setTimeout> | undefined;
    const clearHelloTimer = () => {
      if (helloTimer !== undefined) {
        clearTimeout(helloTimer);
        helloTimer = undefined;
      }
    };
    const ready = new Promise<void>((resolve, reject) => {
      client._hello = {
        resolve: () => {
          clearHelloTimer();
          resolve();
        },
        reject: (error) => {
          clearHelloTimer();
          reject(error);
        },
      };
      if (helloTimeoutMs > 0) {
        helloTimer = setTimeout(() => {
          helloTimer = undefined;
          const waiting = client._hello;
          if (!waiting) return;
          client._hello = undefined;
          try {
            transport.kill();
          } catch {}
          waiting.reject(new Error("daemon hello timed out"));
        }, helloTimeoutMs);
      }
    });
    const splitter = createLineSplitter((line) => {
      try {
        client.onRecord(JSON.parse(line) as Record<string, unknown>);
      } catch {}
    });
    transport.onStdout((chunk) => splitter.push(chunk));
    // Ask the daemon for coalesced `out_batch`, `sessions_updated`, and
    // transparent `frame_chunk` frames for payloads above the safe WebSocket
    // frame threshold. A daemon that predates the capabilities ignores the
    // frame and keeps sending the plain lines the same splitter already reads.
    client.notify("capabilities", { outBatch: true, sessionsBatch: true, frameChunk: true });
    transport.onStderr((chunk) => {
      client.lastError = (client.lastError + chunk).slice(-4000);
    });
    transport.onExit((exit) => {
      client.disableAppActions();
      client.flushSessionControlOps();
      client.frameChunks.clear();
      const streamExit: Exit = client.restartExpected ? { ...exit, expected: true } : exit;
      for (const [, w] of client.pending) w.reject(new Error("daemon link stopped"));
      client.pending.clear();
      client.pendingAttaches.clear();
      client._hello?.reject(new Error(client.lastError || `daemon link exited (${exit.code ?? exit.signal})`));
      client._hello = undefined;
      try {
        callbacks.onExit?.();
      } finally {
        for (const set of client.streams.values()) {
          for (const stream of set) {
            if (stream.readyExit) {
              for (const h of stream.exit.splice(0)) h(streamExit);
            } else {
              stream.bufExit = streamExit;
            }
          }
        }
        client.streams.clear();
      }
    });
    // The daemon sends `hello` first thing; nothing to write.
    await ready;
    if (client.compactHello && !callbacks.deferCompactHydrate) void client.hydrateCompactHello();
    return client;
  }

  private _hello?: { resolve: () => void; reject: (e: Error) => void };
  private lastError = "";

  /**
   * Coalesces a burst of registry pushes at the microtask boundary. Removal is
   * a causal barrier for the updates before it: those updates publish together,
   * then the removal lands, so a stale update can never resurrect a row.
   */
  private queueSessionControlOps(ops: DaemonClient["sessionControlOps"]) {
    if (!ops.length) return;
    this.sessionControlOps.push(...ops);
    if (this.sessionControlFlushQueued) return;
    this.sessionControlFlushQueued = true;
    queueMicrotask(() => {
      this.sessionControlFlushQueued = false;
      this.flushSessionControlOps();
    });
  }

  private flushSessionControlOps() {
    this.sessionControlFlushQueued = false;
    const ops = this.sessionControlOps.splice(0);
    if (!ops.length) return;
    batch(() => {
      let updates: DaemonSession[] = [];
      const publishUpdates = () => {
        if (!updates.length) return;
        const latest = new Map<string, DaemonSession>();
        for (const session of updates) latest.set(session.id, session);
        const deduped = [...latest.values()];
        updates = [];
        if (deduped.length === 1 || !this.callbacks.onSessions) {
          for (const session of deduped) this.callbacks.onSession(session);
        } else {
          this.callbacks.onSessions(deduped);
        }
      };
      for (const op of ops) {
        if (op.type === "update") {
          updates.push(op.session);
        } else {
          publishUpdates();
          this.callbacks.onSessionRemoved?.(op.sessionId, op.deletedPersonaId);
        }
      }
      publishUpdates();
    });
  }

  enableAppActions(actions: AppActions) {
    if (!this.fullControl) return;
    if (this.appActions !== actions) this.handlingAction?.controller.abort();
    this.appActions = actions;
    this.notify("capabilities", { appActions: true });
  }

  private disableAppActions() {
    this.fullControl = false;
    this.appActions = undefined;
    this.handlingAction?.controller.abort();
  }

  private async handleAppAction(msg: Record<string, unknown>) {
    const handlers = this.appActions;
    const { requestId, action, args, expiresAt, requester } = msg;
    if (!this.fullControl || !handlers || typeof requestId !== "string" || !requestId || typeof action !== "string" ||
        typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || Date.now() >= expiresAt || !args || typeof args !== "object" || Array.isArray(args)) return;
    const deadline = Math.min(expiresAt, Date.now() + 45_000);
    const controller = new AbortController();
    const reply = (payload: Record<string, unknown>) => {
      if (this.appActions === handlers && !controller.signal.aborted && Date.now() < deadline) this.notify("app_action_result", { requestId, action, ...payload });
    };
    if (this.handlingAction?.requestId === requestId) return;
    if (this.handlingAction) return reply({ ok: false, code: "busy" });
    const by = requester as Partial<AppConfirmation["requester"]> | undefined;
    if (!by || typeof by.personaId !== "string" || !by.personaId.trim() || typeof by.title !== "string" || !by.title.trim()) {
      return reply({ ok: false, code: "unavailable" });
    }
    const trusted = { personaId: by.personaId, title: by.title };
    this.handlingAction = { requestId, action, controller };
    const timer = setTimeout(() => controller.abort(), deadline - Date.now());
    try {
      if (action === "persona.delete" || action === "group.delete") {
        const request = { ...args, action, requester: trusted } as AppConfirmation;
        const confirmed = await handlers.confirm(request);
        const target = request.action === "group.delete" ? { groupId: request.groupId } : { sessionId: request.sessionId, personaId: request.personaId };
        reply({ ok: true, confirmed: confirmed === true, ...target });
      } else {
        const result = await handlers.run(action, args as Record<string, unknown>, {
          requester: trusted,
          get signal() {
            if (Date.now() >= deadline) controller.abort();
            return controller.signal;
          },
        });
        reply({ ok: true, result });
      }
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      reply({ ok: false, code: typeof code === "string" && /^(not_found|conflict|busy|unavailable|invalid_args|cancelled)$/.test(code) ? code : undefined });
    } finally {
      clearTimeout(timer);
      this.handlingAction = undefined;
    }
  }

  private onRecord(msg: Record<string, unknown>) {
    switch (msg.type) {
      case "app_action": {
        void this.handleAppAction(msg);
        return;
      }
      case "app_action_cancel": {
        const active = this.handlingAction;
        if (active && msg.requestId === active.requestId && (msg.action === undefined || msg.action === active.action)) active.controller.abort();
        return;
      }
      case "frame_chunk": {
        const id = typeof msg.id === "string" ? msg.id : "";
        const index = typeof msg.index === "number" && Number.isInteger(msg.index) ? msg.index : -1;
        const total = typeof msg.total === "number" && Number.isInteger(msg.total) ? msg.total : 0;
        const data = typeof msg.data === "string" ? msg.data : undefined;
        if (!id || total < 1 || total > 1024 || index < 0 || index >= total || data === undefined) return;
        let entry = this.frameChunks.get(id);
        if (!entry) {
          if (this.frameChunks.size >= 32) {
            const oldest = this.frameChunks.keys().next().value;
            if (oldest !== undefined) this.frameChunks.delete(oldest);
          }
          entry = { parts: new Array<string>(total), received: 0, total };
          this.frameChunks.set(id, entry);
        }
        if (entry.total !== total) {
          this.frameChunks.delete(id);
          return;
        }
        if (entry.parts[index] === undefined) entry.received++;
        entry.parts[index] = data;
        if (entry.received < entry.total) return;
        this.frameChunks.delete(id);
        const assembled = entry.parts.join("");
        entry.parts.length = 0;
        try {
          const parsed = JSON.parse(assembled) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && parsed.type !== "frame_chunk") {
            this.onRecord(parsed);
          }
        } catch {}
        return;
      }
      case "link": {
        if (msg.staleDaemon === true) this.staleDaemon = true;
        return;
      }
      case "hello": {
        this.fullControl = msg.clientScope === "full-control";
        if (!this.fullControl) this.disableAppActions();
        const list = (msg.sessions as DaemonSession[]) ?? [];
        const catalogs = msg.catalogs && typeof msg.catalogs === "object" ? (msg.catalogs as Record<string, AgentCatalog>) : undefined;
        this.compactHello = msg.compact === true;
        this.daemonLoginSessionId = typeof msg.loginSessionId === "string" && msg.loginSessionId ? msg.loginSessionId : undefined;
        this.sessions = new Map(list.map((s) => [s.id, s]));
        const triggers = triggersSnapshot(msg.triggers);
        const channels = channelsMapSnapshot(msg.channels);
        const wechat = wechatStatusSnapshot(msg.wechat);
        batch(() => {
          if (this.callbacks.onSessions) {
            this.callbacks.onSessions(list, { hydrate: true });
          } else {
            for (const session of list) this.callbacks.onSession(session);
          }
          if (triggers) this.callbacks.onTriggers?.(triggers);
          if (channels) this.callbacks.onChannelsSnapshot?.(channels);
          if (wechat) this.callbacks.onWechatStatus?.(wechat);
          if (catalogs) {
            for (const [agentId, catalog] of Object.entries(catalogs)) {
              if (agentId && catalog) this.callbacks.onCatalog?.(agentId, catalog);
            }
          }
        });
        this._hello?.resolve();
        this._hello = undefined;
        return;
      }
      case "catalog": {
        if (typeof msg.agentId === "string" && msg.catalog && typeof msg.catalog === "object") {
          this.callbacks.onCatalog?.(msg.agentId, msg.catalog as AgentCatalog);
        }
        return;
      }
      case "triggers": {
        // A push when anything changes, and `list_triggers`'s own answer: the same frame either way.
        const snapshot = triggersSnapshot(msg);
        if (snapshot) this.callbacks.onTriggers?.(snapshot);
        if (typeof msg.id === "string" && this.pending.has(msg.id)) {
          const w = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          w.resolve(snapshot ?? msg);
        }
        return;
      }
      case "channel_status": {
        const channelType = typeof msg.channelType === "string" ? msg.channelType.trim() : "";
        const status = channelType ? channelStatusSnapshot(channelType, msg) : undefined;
        if (channelType && status) this.callbacks.onChannelStatus?.(channelType, status);
        if (typeof msg.id === "string" && this.pending.has(msg.id)) {
          const w = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          w.resolve(status ?? msg);
        }
        return;
      }
      case "channels_status": {
        const channels = channelsMapSnapshot(msg.channels);
        if (channels) this.callbacks.onChannelsSnapshot?.(channels);
        if (typeof msg.id === "string" && this.pending.has(msg.id)) {
          const w = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          w.resolve(channels ?? {});
        }
        return;
      }
      case "wechat_status": {
        const status = wechatStatusSnapshot(msg);
        if (status) this.callbacks.onWechatStatus?.(status);
        if (typeof msg.id === "string" && this.pending.has(msg.id)) {
          const w = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          w.resolve(status ?? msg);
        }
        return;
      }
      case "memory_changed": {
        const event = memoryChangedSnapshot(msg);
        if (event) this.callbacks.onMemoryChanged?.(event);
        return;
      }
      case "agent_update_progress": {
        if (typeof msg.agentId === "string" && typeof msg.phase === "string") {
          this.callbacks.onAgentUpdateProgress?.({
            agentId: msg.agentId,
            phase: msg.phase as AgentCliUpgradeProgress["phase"],
            ...(typeof msg.channel === "string" ? { channel: msg.channel as AgentCliUpgradeProgress["channel"] } : {}),
            ...(typeof msg.channelLabel === "string" ? { channelLabel: msg.channelLabel } : {}),
            ...(typeof msg.line === "string" ? { line: msg.line } : {}),
            ...(typeof msg.newVersion === "string" ? { newVersion: msg.newVersion } : {}),
            ...(typeof msg.error === "string" ? { error: msg.error } : {}),
          });
        }
        return;
      }
      case "attach_start": {
        const session = msg.session as DaemonSession;
        if (session?.id) {
          this.sessions.set(session.id, session);
          if (typeof msg.attachTag === "string") this.attachStarts.set(msg.attachTag, session);
          this.queueSessionControlOps([{ type: "update", session }]);
        }
        return;
      }
      case "sessions_updated": {
        const list = Array.isArray(msg.sessions) ? (msg.sessions as DaemonSession[]) : [];
        const ops: Array<{ type: "update"; session: DaemonSession }> = [];
        for (const session of list) {
          if (!session?.id) continue;
          this.sessions.set(session.id, session);
          ops.push({ type: "update" as const, session });
        }
        this.queueSessionControlOps(ops);
        return;
      }
      case "session": {
        const session = msg.session as DaemonSession;
        this.sessions.set(session.id, session);
        // `start_session`/`set_session_choices` answer with the session record itself:
        // the same frame is a push and the pending call's response. A response
        // keeps its synchronous callback while queued pushes before it publish first.
        if (typeof msg.id === "string" && this.pending.has(msg.id)) {
          const w = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          this.pendingAttaches.delete(msg.id);
          this.flushSessionControlOps();
          this.callbacks.onSession(session);
          w.resolve(msg);
        } else {
          this.queueSessionControlOps([{ type: "update", session }]);
        }
        return;
      }
      case "session_removed": {
        const sessionId = String(msg.sessionId);
        this.sessions.delete(sessionId);
        this.queueSessionControlOps([{ type: "remove", sessionId, deletedPersonaId: typeof msg.deletedPersonaId === "string" ? msg.deletedPersonaId : undefined }]);
        return;
      }
      case "group_update": {
        const group = msg.group as GroupRecord;
        if (group) this.callbacks.onGroupUpdate?.(group);
        if (typeof msg.id === "string" && this.pending.has(msg.id)) {
          const w = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          w.resolve(msg);
        }
        return;
      }
      case "group_message": {
        const groupId = String(msg.groupId);
        const message = msg.message as GroupMessage;
        const group = msg.group as GroupRecord;
        if (groupId && message) this.callbacks.onGroupMessage?.(groupId, message, group);
        return;
      }
      case "group_deleted": {
        const groupId = String(msg.groupId ?? msg.id);
        this.callbacks.onGroupDeleted?.(groupId);
        return;
      }
      case "group_activity": {
        const group = msg.group as GroupRecord;
        if (group) this.callbacks.onGroupActivity?.(group);
        return;
      }
      case "out": {
        const attachId = typeof msg.attachId === "string" ? msg.attachId : undefined;
        this.deliverOut(String(msg.sessionId), `${msg.line}\n`, attachId);
        return;
      }
      case "out_batch": {
        // A coalesced window of one session's `out` lines (`outBatch` capability):
        // one frame, one split, one reactive batch instead of one per delta.
        const lines = Array.isArray(msg.lines) ? msg.lines : [];
        if (lines.length === 0) return;
        const sessionId = String(msg.sessionId);
        const attachId = typeof msg.attachId === "string" ? msg.attachId : undefined;
        const chunk = `${lines.join("\n")}\n`;
        if (lines.length === 1) this.deliverOut(sessionId, chunk, attachId);
        else batch(() => this.deliverOut(sessionId, chunk, attachId));
        return;
      }
      case "err": {
        const set = this.streams.get(String(msg.sessionId));
        if (set) {
          const chunk = String(msg.text);
          for (const stream of [...set]) {
            if (stream.readyErr) {
              for (const h of stream.err) h(chunk);
            } else {
              stream.bufErr.push(chunk);
            }
          }
        }
        return;
      }
      case "exit": {
        const sessionId = String(msg.sessionId);
        const set = this.streams.get(sessionId);
        if (set) {
          this.streams.delete(sessionId);
          const exitPayload: Exit = { code: msg.code as number | null, signal: msg.signal as string | undefined, expected: msg.expected === true ? true : undefined };
          for (const stream of [...set]) {
            if (stream.readyExit) {
              for (const h of stream.exit.splice(0)) h(exitPayload);
            } else {
              stream.bufExit = exitPayload;
            }
          }
        }
        return;
      }
      case "detached": {
        return;
      }
      default: {
        if (typeof msg.id === "string" && this.pending.has(msg.id)) {
          const isAttach = this.pendingAttaches.delete(msg.id);
          const w = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.type === "error") {
            w.reject(new DaemonError(String(msg.error ?? "daemon error"), msg.detail as DaemonErrorDetail | undefined));
          } else if (isAttach && msg.type === "attached" && msg.session && typeof (msg.session as DaemonSession).id === "string") {
            const session = msg.session as DaemonSession;
            this.sessions.set(session.id, session);
            // Register the stream synchronously inside `onRecord` before `splitter.push`
            // advances to replayed `out` lines (`queue_update`, `pendingDialogs`) in the same chunk.
            const stream: VirtualStream = {
              attachId: msg.id,
              out: [],
              records: [],
              err: [],
              exit: [],
              bufOut: [],
              bufErr: [],
              readyOut: false,
              readyErr: false,
              readyExit: false,
              ended: false,
            };
            let set = this.streams.get(session.id);
            if (!set) {
              set = new Set();
              this.streams.set(session.id, set);
            }
            set.add(stream);
            w.resolve({ session, stream, liveReplayOverflowed: msg.liveReplayOverflowed === true });
          } else {
            w.resolve(msg);
          }
        }
      }
    }
  }

  /**
   * Hands one framed chunk of a session's output to every stream listening to it,
   * in send order. A stream that has not asked for its first handler yet buffers
   * the chunk (attach replay included), so ordering survives the handshake.
   */
  private deliverOut(sessionId: string, chunk: string, attachId?: string) {
    const set = this.streams.get(sessionId);
    if (!set) return;
    // One listener is the common case: never allocate an array for it.
    const streams = set.size === 1 ? set : [...set];
    for (const stream of streams) {
      // Attach catch-up is for the stream whose attach asked for it alone:
      // panes already live on the same session must not consume it again.
      if (attachId !== undefined && stream.attachId !== attachId) continue;
      if (!stream.readyOut) {
        stream.bufOut.push(chunk);
        continue;
      }
      this.feedStream(stream, chunk);
    }
  }

  /**
   * Feeds one chunk to one ready stream. A stream taking pre-parsed records (a
   * `PiClient` on this transport) gets each line parsed exactly once, here;
   * every other stream gets the framed text it always did.
   */
  private feedStream(stream: VirtualStream, chunk: string) {
    if (stream.records.length === 0) {
      for (const h of stream.out) h(chunk);
      return;
    }
    let start = 0;
    for (let at = chunk.indexOf("\n"); at !== -1; at = chunk.indexOf("\n", start)) {
      // A record may end this stream from inside its own handler (a detach, a
      // close): the rest of a coalesced batch is the future of a stream that no
      // longer exists, so it is never delivered to it.
      if (stream.ended) return;
      const line = chunk.slice(start, at);
      start = at + 1;
      if (!line) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        // Stdout is reserved for protocol records; a line that is not one is dropped, not fatal.
        console.warn("pi: unparseable record", line.slice(0, 200));
        continue;
      }
      for (const h of stream.records) {
        if (stream.ended) return;
        h(record);
      }
    }
  }

  private call<T>(type: string, payload: Record<string, unknown> = {}, registerStream = false, timeoutMs = 0, onReply?: (msg: T) => void): Promise<T> {
    const id = `a${++this.seq}`;
    if (registerStream) this.pendingAttaches.add(id);
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = {
        resolve: (msg: unknown) => {
          if (timer) clearTimeout(timer);
          try {
            onReply?.(msg as T);
            resolve(msg as T);
          } catch (error) {
            reject(error);
          }
        },
        reject: (error: Error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      };
      this.pending.set(id, settle);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          this.pendingAttaches.delete(id);
          reject(new Error(`${type}: daemon did not answer`));
        }, timeoutMs);
      }
      try {
        void Promise.resolve(this.transport.write(`${JSON.stringify({ ...payload, id, type })}\n`)).catch((error) => {
          this.pending.delete(id);
          this.pendingAttaches.delete(id);
          settle.reject(error instanceof Error ? error : new Error(String(error)));
        });
      } catch (error) {
        this.pending.delete(id);
        this.pendingAttaches.delete(id);
        settle.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private notify(type: string, payload: Record<string, unknown> = {}) {
    try {
      void Promise.resolve(this.transport.write(`${JSON.stringify({ type, ...payload })}\n`)).catch(() => {});
    } catch {}
  }

  /** A session by daemon id (from the last push the app saw). */
  session(id: string | undefined): DaemonSession | undefined {
    return id ? this.sessions.get(id) : undefined;
  }

  needsUpgrade(): boolean {
    return this.staleDaemon;
  }

  loginSessionId(): string | undefined {
    return this.daemonLoginSessionId;
  }

  async restartIfIdle(options?: { respectTriggers?: boolean; timeoutMs?: number }): Promise<boolean> {
    try {
      const payload = options?.respectTriggers ? { respectTriggers: true } : {};
      const res = await this.call<{ shuttingDown?: boolean }>("shutdown_if_idle", payload, false, options?.timeoutMs ?? 1500);
      if (res.shuttingDown !== true) return false;
      this.restartExpected = true;
      return true;
    } catch {
      return false;
    }
  }

  async shutdownNow(options?: { timeoutMs?: number }): Promise<boolean> {
    try {
      const res = await this.call<{ shuttingDown?: boolean }>("shutdown_now", {}, false, options?.timeoutMs ?? 800);
      if (res.shuttingDown !== true) return false;
      this.restartExpected = true;
      return true;
    } catch {
      return false;
    }
  }

  /** Fills the compact hello behind first paint: full registry plus catalog cache. */
  async hydrateCompactHello(): Promise<void> {
    if (!this.compactHello || this.hydratingCompactHello) return;
    this.hydratingCompactHello = true;
    try {
      const [, catalogState] = await Promise.all([
        this.call<{ sessions: DaemonSession[] }>("list", {}, false, 0, ({ sessions = [] }) => {
          this.flushSessionControlOps();
          for (const session of sessions) this.sessions.set(session.id, session);
          batch(() => {
            if (this.callbacks.onSessions) this.callbacks.onSessions(sessions, { hydrate: true });
            else for (const session of sessions) this.callbacks.onSession(session);
          });
        }),
        this.call<{ catalogs: Record<string, AgentCatalog> }>("catalogs"),
      ]);
      batch(() => {
        for (const [agentId, catalog] of Object.entries(catalogState.catalogs ?? {})) {
          if (agentId && catalog) this.callbacks.onCatalog?.(agentId, catalog);
        }
      });
    } catch {
      // A daemon old enough to speak compact hello speaks these reads; if it dies
      // first, the transport's normal exit path reconnects and repopulates.
    }
  }

  /** The daemon's cached model/level catalogs. */
  async catalogs(): Promise<Record<string, AgentCatalog>> {
    const res = await this.call<{ catalogs: Record<string, AgentCatalog> }>("catalogs");
    return res.catalogs ?? {};
  }

  async list(): Promise<DaemonSession[]> {
    const res = await this.call<{ sessions: DaemonSession[] }>("list");
    return res.sessions;
  }

  /** Fixed-position tail read of a session JSONL file, kept out of the QuickJS heap. `endOffsetBytes` reads an older window ending there. */
  async readFileTail(
    path: string,
    maxBytes = 256 * 1024,
    endOffsetBytes?: number,
    minTurns?: number,
    options?: { includeEdits?: boolean },
  ): Promise<SessionTailRead & { endOffsetBytes?: number }> {
    return this.call("read_file_tail", {
      path,
      maxBytes,
      ...(endOffsetBytes !== undefined ? { endOffsetBytes } : {}),
      ...(minTurns !== undefined ? { minTurns } : {}),
      ...(options?.includeEdits ? { includeEdits: true } : {}),
    });
  }

  /** Saved-session scan served by the daemon's warmed indexer. */
  async listSavedSessions(cwd: string): Promise<SessionSummary[]> {
    const res = await this.call<{ sessions: SessionSummary[] }>("list_sessions", { cwd });
    return Array.isArray(res.sessions) ? res.sessions : [];
  }

  /**
   * Saved-session scan across workspaces in one daemon RPC. The daemon answers
   * one cwd's scan as a bare array (what the CLI's single-cwd mode returns), so
   * it is wrapped here rather than letting `Object.entries` walk a summary.
   */
  async listSavedWorkspaceSessions(cwds: string[]): Promise<Record<string, SessionSummary[]>> {
    const unique = [...new Set(cwds.filter(Boolean))];
    const res = await this.call<{ sessions: Record<string, SessionSummary[]> | SessionSummary[] }>("list_sessions", { cwds: unique });
    if (Array.isArray(res.sessions)) {
      return unique.length === 1 ? { [unique[0]]: res.sessions } : {};
    }
    return res.sessions && typeof res.sessions === "object" ? res.sessions : {};
  }

  /** The daemon's in-process probe of installed agent harnesses. */
  async probeAgents(input: { overrides?: Record<string, unknown>; customAgents?: CustomAgentConfig[]; force?: boolean }): Promise<AgentHarnessStatus[]> {
    const res = await this.call<{ agents: AgentHarnessStatus[] }>("probe_agents", { input });
    return Array.isArray(res.agents) ? res.agents : [];
  }

  /** The official ACP registry, fetched and normalized by the daemon (`refresh` skips its TTL). */
  async acpRegistry(refresh = false): Promise<AcpRegistryResult> {
    return this.call<AcpRegistryResult>("acp_registry", { refresh });
  }

  /** Checks installed, enabled external agent CLIs for newer releases via the daemon. */
  async checkAgentCliUpdates(options?: {
    force?: boolean;
    agents?: AgentHarnessStatus[];
    ignoredAgents?: string[];
  }): Promise<AgentCliUpdateCheckResult> {
    return this.call<AgentCliUpdateCheckResult>(
      "agent_updates_check",
      {
        force: options?.force === true,
        ...(options?.agents ? { agents: options.agents } : {}),
        ...(options?.ignoredAgents ? { ignoredAgents: options.ignoredAgents } : {}),
      },
      false,
      25_000,
    );
  }

  /** Persists a skipped target version for one external agent CLI. */
  async skipAgentCliUpdate(agentId: string, version: string): Promise<{ ok: boolean; skippedVersions: Record<string, string>; error?: string }> {
    return this.call<{ ok: boolean; skippedVersions: Record<string, string>; error?: string }>("agent_update_skip", { agentId, version });
  }

  /** Persists whether update checks are skipped for an entire external agent CLI. */
  async setAgentCliUpdateIgnored(agentId: string, ignored: boolean): Promise<{ ok: boolean; ignoredAgents: string[]; error?: string }> {
    return this.call<{ ok: boolean; ignoredAgents: string[]; error?: string }>("agent_update_ignore", { agentId, ignored });
  }

  /** Runs a high-confidence safe upgrade for one external agent CLI and re-probes it. */
  async upgradeAgentCli(input: {
    agentId: string;
    binaryPath: string;
    currentVersion?: string;
    latestVersion?: string;
    overrides?: Record<string, unknown>;
    customAgents?: CustomAgentConfig[];
  }): Promise<AgentCliUpgradeResult> {
    return this.call<AgentCliUpgradeResult>(
      "agent_update_run",
      {
        agentId: input.agentId,
        binaryPath: input.binaryPath,
        ...(input.currentVersion ? { currentVersion: input.currentVersion } : {}),
        ...(input.latestVersion ? { latestVersion: input.latestVersion } : {}),
        input: { overrides: input.overrides, customAgents: input.customAgents },
      },
      false,
      150_000,
    );
  }

  /** Editors installed on this machine, scanned by the daemon process. */
  async probeEditors(cacheDir: string): Promise<EditorInfo[]> {
    const res = await this.call<{ editors: EditorInfo[] }>("editors_probe", { cacheDir });
    return Array.isArray(res.editors) ? res.editors : [];
  }

  /** The bots this machine's own tools already keep, read only (`refresh` re-reads the disk now). */
  async discoverBots(refresh = false): Promise<DiscoveredBot[]> {
    const res = await this.call<{ bots: DiscoveredBot[] }>("discover_bots", { refresh });
    return Array.isArray(res.bots) ? res.bots : [];
  }

  /**
   * Writes one external bot into a new Super Agent's folder and answers with its
   * registry record. The daemon is the one place that decides the folder, the
   * coat and whether the bot was already here (`created: false`).
   */
  async importPersona(input: PersonaImportInput): Promise<{ session: DaemonSession; created: boolean }> {
    const res = await this.call<{ session: DaemonSession; created?: boolean }>("persona_import", { input });
    return { session: res.session, created: res.created === true };
  }

  /** Read-only dependency facts for one preset card; never includes credential material. */
  async presetProbe(input: { presetId?: PresetId; workspace?: string } = {}): Promise<PresetProbeResult> {
    const res = await this.call<{ probe: PresetProbeResult }>("preset_probe", { input });
    return res.probe;
  }

  /** Atomically writes the preset persona, its registry record, and its starter automations. */
  async adoptPersonaPreset(input: PersonaPresetAdoptInput): Promise<PersonaPresetAdoptResult> {
    return this.call<PersonaPresetAdoptResult>("persona_adopt_preset", { input });
  }

  /** Redacted status for one registered external channel. */
  async channelStatus(channelType: import("../lib/channels").ChannelType): Promise<import("../lib/channels").ChannelStatus> {
    return this.call("channel_status", { channelType });
  }

  /** Redacted status snapshot across all registered external channels. */
  async channelsStatus(): Promise<Record<string, import("../lib/channels").ChannelStatus>> {
    return this.call("channels_status");
  }

  /** Invokes a channel-specific control action (e.g. WeChat QR start/poll/pair_reset, future Slack token configure). */
  async channelAction<T = Record<string, unknown>>(
    channelType: import("../lib/channels").ChannelType,
    action: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    return this.call("channel_action", { channelType, action, ...(params ? { params } : {}) });
  }

  /** Disconnects a registered external channel and clears its persisted credentials. */
  async channelDisconnect(channelType: import("../lib/channels").ChannelType): Promise<{ channelType: string; ok: boolean }> {
    return this.call("channel_disconnect", { channelType });
  }

  /** Binds a registered external channel to a specific persona session. */
  async channelBindPersona(
    channelType: import("../lib/channels").ChannelType,
    personaId: string,
  ): Promise<{ channelType: string; ok: boolean }> {
    return this.call("channel_bind_persona", { channelType, personaId });
  }

  /** Redacted WeChat channel status (no token). */
  async wechatStatus(): Promise<import("../lib/persona-presets").WechatStatus> {
    return this.call("wechat_status");
  }

  /** Starts a new QR login flow; returns the QR URL and token for polling. */
  async wechatQrStart(): Promise<{ qrUrl: string; qrToken: string }> {
    return this.call("wechat_qr_start");
  }

  /** Polls the QR scan status; returns "waiting" or "connected". */
  async wechatQrPoll(qrToken: string): Promise<{ status: "waiting" | "connected" | "expired"; accountId?: string; scanned?: boolean }> {
    return this.call("wechat_qr_poll", { qrToken });
  }

  /** Disconnects the WeChat channel and clears all state. */
  async wechatDisconnect(): Promise<{ ok: boolean }> {
    return this.call("wechat_disconnect");
  }

  /** Resets the pairing code for a new pairing attempt. */
  async wechatPairReset(): Promise<{ pairingCode: string; expiresAt?: number; rotation?: number }> {
    return this.call("wechat_pair_reset");
  }

  /** Binds the WeChat channel to a specific persona session. */
  async wechatBindPersona(personaId: string): Promise<{ ok: boolean }> {
    return this.call("wechat_bind_persona", { personaId });
  }

  /** Sends a control-plane message with optional non-user attribution (`fromLabel` produces a pipi-message envelope). */
  async send(sessionId: string, message: string, options: { fromLabel?: string } = {}): Promise<{ queued?: boolean; delivery?: string | false }> {
    return this.call("send", { sessionId, message, ...(options.fromLabel ? { fromLabel: options.fromLabel } : {}) });
  }

  /** Git worktree state served by the daemon process. */
  async worktreeStatus(cwd: string): Promise<{ isGitRepo: boolean; root?: string; branch?: string; headCommit?: string; dirty?: boolean; worktrees?: WorktreeInfo[] }> {
    const res = await this.call<{ status: { isGitRepo: boolean; root?: string; branch?: string; headCommit?: string; dirty?: boolean; worktrees?: WorktreeInfo[] } }>("worktree_status", { cwd });
    return res.status;
  }

  /** The early session record for an attach still starting, keyed by the caller's attachTag. */
  attachStart(tag: string | undefined): DaemonSession | undefined {
    return tag ? this.attachStarts.get(tag) : undefined;
  }

  /**
   * Joins a daemon session — spawning its process on first attach, adopting it
   * live when it is already loaded — and returns the virtual transport to
   * drive it with plus the session record.
   */
  async attach(spec: DaemonAttachSpec) {
    let attached: { session: DaemonSession; stream: VirtualStream; liveReplayOverflowed: boolean };
    try {
      attached = await this.call<typeof attached>("attach", { session: spec }, true);
    } finally {
      if (spec.attachTag) this.attachStarts.delete(spec.attachTag);
    }
    const { session, stream } = attached;
    const client = this;
    let writeBuf = "";
    /**
     * The first output handler of either kind opens the stream: whatever the
     * daemon sent before it (attach replay, early live frames) drains into it in
     * one reactive batch, in send order.
     */
    const primeStream = () => {
      if (stream.readyOut) return;
      queueMicrotask(() => {
        if (stream.ended || stream.readyOut) return;
        stream.readyOut = true;
        const chunks = stream.bufOut.splice(0);
        if (chunks.length === 0) return;
        batch(() => {
          for (const chunk of chunks) {
            if (stream.ended) return;
            client.feedStream(stream, chunk);
          }
        });
      });
    };
    const detachStream = () => {
      if (stream.ended) return;
      stream.ended = true;
      stream.bufOut.length = 0;
      stream.bufErr.length = 0;
      stream.bufExit = undefined;
      const active = client.streams.get(session.id);
      if (active) {
        active.delete(stream);
        if (active.size === 0) {
          client.streams.delete(session.id);
          client.notify("detach", { sessionId: session.id });
        }
      }
      for (const h of stream.exit.splice(0)) h({ code: 0 });
    };
    const virtual: VirtualTransport = {
      sessionId: session.id,
      write(text) {
        if (stream.ended) throw new Error("Session detached");
        writeBuf += text;
        // A read cursor: a batch of queued prompts is split once, not re-copied per line.
        let pos = 0;
        for (;;) {
          const at = writeBuf.indexOf("\n", pos);
          if (at === -1) break;
          const line = writeBuf.slice(pos, at).replace(/\r$/, "");
          pos = at + 1;
          if (line) client.notify("in", { sessionId: session.id, line, ...(stream.attachId ? { streamId: stream.attachId } : {}) });
        }
        if (pos > 0) writeBuf = writeBuf.slice(pos);
      },
      onStdout(handler) {
        stream.out.push(handler);
        primeStream();
      },
      onRecords(handler) {
        stream.records.push(handler);
        primeStream();
      },
      onStderr(handler) {
        stream.err.push(handler);
        if (!stream.readyErr) {
          queueMicrotask(() => {
            if (stream.ended || stream.readyErr) return;
            stream.readyErr = true;
            const chunks = stream.bufErr.splice(0);
            if (chunks.length === 0) return;
            batch(() => {
              for (const chunk of chunks) {
                if (stream.ended) return;
                for (const h of stream.err) h(chunk);
              }
            });
          });
        }
      },
      onExit(handler) {
        stream.exit.push(handler);
        if (!stream.readyExit) {
          queueMicrotask(() => {
            if (stream.ended || stream.readyExit) return;
            stream.readyExit = true;
            if (stream.bufExit !== undefined) {
              const exitPayload = stream.bufExit;
              stream.bufExit = undefined;
              for (const h of stream.exit.splice(0)) h(exitPayload);
            }
          });
        }
      },
      end: detachStream,
      kill: detachStream,
    };
    return { transport: virtual, session, liveReplayOverflowed: attached.liveReplayOverflowed };
  }

  /** Ends the session's process (the record survives; the next attach revives it). */
  async killSession(sessionId: string): Promise<void> {
    await this.call("kill", { sessionId });
  }

  /** Retires a daemon session (and any fileless children) from the registry altogether. */
  async removeSession(sessionId: string): Promise<void> {
    await this.call("remove", { sessionId });
  }

  /** Aborts the session's current turn and every run under it. */
  async stopTree(sessionId: string, options?: { force?: boolean; groupId?: string }): Promise<void> {
    await this.call("stop", { sessionId, ...(options?.force ? { force: true } : {}), ...(options?.groupId ? { groupId: options.groupId } : {}) });
  }

  /** Aborts every running session tree in the daemon. */
  async stopAll(): Promise<void> {
    await this.call("stop_all");
  }

  markRead(sessionId: string) {
    this.notify("mark_read", { sessionId });
  }

  /** Whether this client is actively looking at a session it keeps attached (primary chat or a visible split/inline pane). */
  setSessionViewing(sessionId: string, viewing: boolean) {
    this.notify("viewing", { sessionId, viewing });
  }

  /** The session chip's pick — the daemon stores it as this session's ceiling. */
  setRuntimeMode(sessionId: string, mode: RuntimeMode) {
    this.notify("set_runtime_mode", { sessionId, mode });
  }

  /** Tells the daemon which session file an attached process is on now (`undefined` clears it on `new_session`). */
  reportFile(sessionId: string, file: string | undefined) {
    this.notify("file", { sessionId, file: file ?? null });
  }

  /** Updates a personal agent's identity (`undefined` leaves each field unchanged; `null`/empty avatar resets it). */
  async updatePersona(
    sessionId: string,
    update: { name?: string; avatar?: string | null; clearAvatar?: boolean; coat?: CoatId | null; description?: string; persona?: string },
  ): Promise<DaemonSession> {
    const res = await this.call<{ session: DaemonSession }>("persona_update", { sessionId, ...update });
    return res.session;
  }

  /** Deletes a custom personal agent, its registry record, and its folder after the UI's confirmation. */
  async deletePersona(sessionId: string): Promise<void> {
    await this.call("persona_delete", { sessionId });
  }

  async listGroups(): Promise<GroupRecord[]> {
    const res = await this.call("group_list", {});
    return (res as { groups: GroupRecord[] }).groups ?? [];
  }

  async readGroup(groupId: string, limit?: number): Promise<GroupRecord> {
    const res = await this.call("group_read", { groupId, limit });
    return (res as { group: GroupRecord }).group;
  }

  async createGroup(input: { name: string; memberPersonaIds: string[]; defaultPersonaId?: string }): Promise<GroupRecord> {
    const res = await this.call("group_create", input);
    return (res as { group: GroupRecord }).group;
  }

  async updateGroup(groupId: string, patch: { name?: string; memberPersonaIds?: string[]; defaultPersonaId?: string }): Promise<GroupRecord> {
    const res = await this.call("group_update", { groupId, ...patch });
    return (res as { group: GroupRecord }).group;
  }

  async deleteGroup(groupId: string): Promise<void> {
    await this.call("group_delete", { groupId });
  }

  async sendGroupMessage(groupId: string, message: string, opts?: { mentions?: string[]; attachments?: unknown; images?: ImageContent[] }): Promise<{ targetPersonaId: string }> {
    const res = await this.call("group_send", { groupId, message, ...opts });
    return res as { targetPersonaId: string };
  }

  async markGroupRead(groupId: string): Promise<void> {
    await this.call("group_mark_read", { groupId });
  }

  /** Starts a detached-or-child session (the compare flow): its answer goes to the user. */
  async startSession(input: {
    title?: string;
    agentId: string;
    cwd?: string;
    persona?: boolean;
    replacePersona?: string;
    model?: string;
    thinking?: ThinkingLevel;
    modelConfigs?: Record<string, string | boolean>;
    personaId?: string;
    personaName?: string;
    personaDescription?: string;
    personaCoat?: CoatId;
    message?: string;
    parentId?: string;
    runtimeMode?: RuntimeMode;
    worktree?: boolean;
    continueFrom?: { sessionId?: string; file?: string; agentId?: string; agentName?: string };
    lineage?: SessionLineageSegment[];
  }): Promise<DaemonSession> {
    const res = await this.call<{ session: DaemonSession }>("start_session", { input });
    return res.session;
  }

  configure(config: {
    agents?: unknown[];
    overrides?: Record<string, unknown>;
    customAgents?: CustomAgentConfig[];
    allowAgentTools?: boolean;
    sendScope?: string;
    maxDepth?: number;
    maxRunning?: number;
    worktreeDefault?: boolean;
    mobileBeta?: boolean;
    linger?: boolean;
    sessionChoices?: Record<string, { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel }>;
    autoRetry?: boolean;
  }) {
    this.notify("config", config as Record<string, unknown>);
  }

  /** Asks the daemon to deeply prewarm a standby process for `spec` right away. */
  prewarm(spec: DaemonAttachSpec) {
    this.notify("prewarm", { session: spec });
  }

  /** Drops any cached catalog for `agentId` (after credentials or provider config change). */
  clearCatalog(agentId: string) {
    this.notify("clear_catalog", { agentId });
  }

  /** The project folders open in the sidebar, which `workspaces_list` names to agents. */
  setWorkspaces(paths: string[]) {
    this.notify("workspaces", { paths });
  }

  /** A read-only probe: which explicit folders are gone, and how many settled temp runs linger. */
  async workspaceHealth(workspaces: string[]): Promise<WorkspaceHealth> {
    return this.call<WorkspaceHealth>("workspace_health", { workspaces });
  }

  /** Full control: retires settled temp/missing records (never a live run, never a Super Agent, never a transcript). */
  async pruneStale(options: { sessionIds?: string[]; pruneTemp?: boolean; pruneMissing?: boolean } = {}): Promise<{ removedSessions: number }> {
    return this.call<{ removedSessions: number }>("prune_stale", options);
  }

  // ── Super Agent memory ────────────────────────────────────────────────────

  /** Calls the daemon's existing `memory` tool over the control channel; no parallel RPC surface. */
  private async memoryTool<T>(args: Record<string, unknown>): Promise<T> {
    const res = await this.call<{ result?: T }>("tool", { name: "memory", args });
    return (res && typeof res === "object" && "result" in res ? res.result : res) as T;
  }

  /** Lists active memories and their aggregate facts, newest first with pinned rows ahead. */
  async memoryList(input: MemoryListInput): Promise<MemoryListResult> {
    const res = await this.memoryTool<MemoryListResult & { stats?: Partial<MemoryStats> & Record<string, unknown> }>({ action: "list", ...input });
    const raw = (res.stats ?? {}) as Record<string, unknown>;
    const count = (key: string, legacy: string) => {
      const value = raw[key] ?? raw[legacy];
      return typeof value === "number" && Number.isFinite(value) ? value : 0;
    };
    return {
      memories: Array.isArray(res.memories) ? res.memories : [],
      total: typeof res.total === "number" ? res.total : (Array.isArray(res.memories) ? res.memories.length : 0),
      stats: {
        active: count("active", "activeMemories"),
        pinned: count("pinned", "pinnedMemories"),
        archived: count("archived", "archivedMemories"),
        pinnedBytes: count("pinnedBytes", "pinnedBytes"),
        pinnedBudgetBytes: count("pinnedBudgetBytes", "pinnedBudgetBytes") || 4096,
      },
      personaId: typeof res.personaId === "string" ? res.personaId : (input.personaId ?? "default"),
    };
  }

  /** Creates or updates a memory; an id-only write restores a soft-archived row. */
  async memoryRemember(input: MemoryRememberInput): Promise<MemoryRememberResult> {
    // The schema requires a title on a brand-new row; a one-line memory names itself by its first line.
    const title = !input.id && input.title === undefined && typeof input.content === "string" ? input.content.split("\n")[0].trim().slice(0, 80) : undefined;
    return this.memoryTool<MemoryRememberResult>({ action: "remember", ...input, ...(title ? { title } : {}) });
  }

  /** One-pin toggle, preserving the row's title, body, owner and provenance server-side. */
  async memorySetPinned(id: string, personaId: string | undefined, pinned: boolean): Promise<MemoryRememberResult> {
    void personaId;
    return this.memoryRemember({ id, pinned });
  }

  /** Soft-archives a memory so its undo window can restore it in place. */
  async memoryForget(id: string, personaId: string | undefined): Promise<MemoryForgetResult> {
    return this.memoryTool<MemoryForgetResult>({ action: "forget", id, personaId, hard: false });
  }

  /** Restores a soft-archived memory; the daemon clears `archived_at` on an id-only write without changing its owner. */
  async memoryRestore(id: string, personaId: string | undefined): Promise<MemoryRememberResult> {
    void personaId;
    return this.memoryRemember({ id });
  }

  // ── Automations ────────────────────────────────────────────────────────────

  async listTriggers(): Promise<TriggersSnapshot> {
    return this.call<TriggersSnapshot>("list_triggers");
  }

  async createTrigger(trigger: TriggerInput): Promise<Trigger> {
    return (await this.call<{ trigger: Trigger }>("create_trigger", { trigger })).trigger;
  }

  async updateTrigger(triggerId: string, patch: TriggerInput): Promise<Trigger> {
    return (await this.call<{ trigger: Trigger }>("update_trigger", { triggerId, patch })).trigger;
  }

  async deleteTrigger(triggerId: string): Promise<void> {
    await this.call("delete_trigger", { triggerId });
  }

  /** `baseline` reads the source now and fires nothing; `dry-run` says what would be sent; `fire` sends it. */
  async testTrigger(triggerId: string, mode: TriggerTestMode): Promise<TriggerTestResult> {
    return (await this.call<{ result: TriggerTestResult }>("test_trigger", { triggerId, mode })).result;
  }

  /** The kill switch: while paused, events are recorded and nothing wakes. */
  async setTriggersPaused(paused: boolean): Promise<boolean> {
    return (await this.call<{ pausedAll: boolean }>("set_triggers_paused", { paused })).pausedAll;
  }

  /** A fixed local port for webhooks (`undefined` goes back to the daemon's own port). */
  async setWebhookPort(port: number | undefined): Promise<number | undefined> {
    return (await this.call<{ webhookPort?: number }>("set_webhook_port", { port: port ?? null })).webhookPort;
  }

  async recentEvents(limit = 50): Promise<TriggerEvent[]> {
    return (await this.call<{ events: TriggerEvent[] }>("recent_events", { limit })).events;
  }

  async externalMcp(): Promise<{ url: string; token: string }> {
    const res = await this.call<{ url: string; token: string }>("external_token");
    return res;
  }

  async installCli(): Promise<string> {
    const res = await this.call<{ path: string }>("install_cli");
    return res.path;
  }

  close() {
    this.disableAppActions();
    this.transport.kill();
  }
}

/** One external bot, made ready for `persona_import`: documents first, engine second. */
export interface PersonaImportInput {
  source: string;
  sourceId: string;
  sourceDisplayPath?: string;
  name: string;
  description?: string;
  personaBody: string;
  memoryBody?: string;
  /** A local image the daemon copies into the persona's own folder; a failure falls back to the coat. */
  avatarPath?: string;
  coat?: string;
  agentId?: string;
  /** `provider/modelId` or a bare model id, only applied when this engine's catalog has it. */
  model?: { provider: string; id: string };
  thinkingLevel?: ThinkingLevel;
  modelConfigs?: Record<string, string | boolean>;
}


export interface PersonaPresetAdoptInput {
  presetId: PresetId;
  name?: string;
  description?: string;
  coat?: string;
  agentId?: string;
  model?: { provider: string; id: string };
  thinkingLevel?: ThinkingLevel;
  thinking?: ThinkingLevel;
  modelConfigs?: Record<string, string | boolean>;
  runtimeMode?: RuntimeMode;
  config: {
    /** Required for repo-auditor, optional local context for github-steward, and omitted entirely by the zero-dependency presets. */
    workspace?: string;
    githubRepo?: string;
    /** Custom Markdown library; omitted means pipi's built-in `<dataDir>/docs`. */
    docsFolder?: string;
    /** Curated radar topic-pack ids; omitted means every curated pack. */
    topicPacks?: string[];
    customRssUrl?: string;
    wechatQr?: boolean;
    channelType?: import("../lib/channels").ChannelType;
    channelConfig?: Record<string, unknown>;
  };
  selectedTriggerKeys?: string[];
  /** Optional UI-localized display names keyed by starter trigger key; blank or unknown entries fall back to daemon copy. */
  triggerTitles?: Record<string, string>;
}

export interface PersonaPresetAdoptResult {
  session: DaemonSession;
  triggers: Trigger[];
  kickoffPrompt: string;
  probe: PresetProbeResult;
}
