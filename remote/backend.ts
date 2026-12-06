import { Picker } from "nsh";
import { defaultAgentStatuses } from "../agents/catalog";
import type { AgentHarnessStatus, AgentOverride, CustomAgentConfig, RuntimeMode, StartAgentOptions, WorktreeInfo } from "../agents/types";
import { tr } from "../lib/i18n";
import type { Transport } from "../pi/client";
import type { CredentialKind } from "../pi/credentials";
import { parseSessionSnapshot, type SessionSummary } from "../pi/sessions";
import { SidecarError } from "../pi/sidecar";
import { EMPTY_USAGE, type UsageStats } from "../pi/usage";
import type { AgentSendScope, ArchivedSessionMeta, SessionTreeDepth, SessionTreeMax } from "../store/prefs";
import type { HostDescription } from "../sidecar/remote-protocol.mjs";
import type { Backend } from "../store/backend";
import { DaemonClient, type DaemonCallbacks } from "../pi/daemon";
import type { RemoteConnection } from "./client";
import { sharedRemoteAvatarCache } from "./avatar-cache";

/** What a computer tells a device about itself as a session begins (`info` in `sidecar/remote-host.mjs`). */
export interface HostInfo {
  protocol: number;
  host: HostDescription;
  home: string;
  dataDir: string;
  /** The desktop app's project folders, and the one it had open. */
  workspaces: string[];
  activeWorkspace?: string;
  agentOverrides: Record<string, AgentOverride>;
  customAgents: CustomAgentConfig[];
  defaultAgentId: string;
  runtimeMode: RuntimeMode;
  /** Sessions moved to Archive on the computer: shared with the device so both show the same list. */
  archivedSessions?: Record<string, ArchivedSessionMeta>;
  agentSessionTools?: boolean;
  agentSendScope?: AgentSendScope;
  sessionTreeDepth?: SessionTreeDepth;
  sessionTreeMax?: SessionTreeMax;
  worktreeIsolationDefault?: boolean;
  runInBackground?: boolean;
}

/** The folders inside one folder of the computer's, for the phone's folder picker. */
export interface RemoteFolder {
  path: string;
  parent: string | null;
  dirs: string[];
  separator: string;
}

/**
 * The store's `Backend` on a device with no agents of its own: every process
 * and file is the computer's, reached through `connection`. The store above
 * it is the desktop's, unchanged — it cannot tell these pipes from a child's.
 *
 * `pickFolder` is the device's own: a phone has no folder panel of the
 * computer's to show, so the app lists its folders itself (`mobile/FolderPicker.tsx`).
 */
export function remoteBackend(connection: RemoteConnection, info: HostInfo, pickFolder: (prompt: string) => Promise<string | undefined>): Backend {
  const helper = (script: string, args: string[]) => connection.call<string>("helper", { script, args });
  const readPersonaAvatarRpc = async (path: string) => {
    const avatar = await connection.call<{ data?: string; mimeType?: string }>("persona.avatar", { path });
    return typeof avatar?.data === "string" && typeof avatar.mimeType === "string" ? { data: avatar.data, mimeType: avatar.mimeType } : undefined;
  };

  const startAgent = async (options: StartAgentOptions): Promise<Transport> => {
    try {
      return await connection.spawn("agent", options);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (detail.includes("no longer exists")) throw new SidecarError(tr("The folder no longer exists", "文件夹已不存在"), options.cwd);
      throw new SidecarError(tr(`${options.agentId} could not start`, `${options.agentId} 无法启动`), detail);
    }
  };

  return {
    home: () => info.home,
    dataDir: () => info.dataDir,
    startPi: (cwd) => startAgent({ cwd, agentId: "pi", driver: "pi" }),
    startAgent,
    async probeAgents(options) {
      try {
        const parsed: unknown = JSON.parse((await helper("probe-agents.mjs", [JSON.stringify(options ?? {})])) || "[]");
        return Array.isArray(parsed) ? (parsed as AgentHarnessStatus[]) : defaultAgentStatuses(options?.customAgents);
      } catch {
        return defaultAgentStatuses(options?.customAgents);
      }
    },
    async connectDaemon(callbacks: DaemonCallbacks) {
      // The device attaches to the computer's own session daemon (`daemon-link.mjs`
      // started on it): the same sessions the desktop shows, so one conversation
      // carries across screens instead of running as the phone's private copy.
      return DaemonClient.connect(await connection.spawn("daemon"), callbacks);
    },
    async worktreeStatus(cwd) {
      try {
        return JSON.parse((await helper("worktree.mjs", ["status", cwd])) || '{"isGitRepo":false}');
      } catch {
        return { isGitRepo: false };
      }
    },
    gitDiff: (cwd, options) => connection.call("git.diff", { cwd, ...(options?.mode ? { mode: options.mode } : {}), ...(options?.commit ? { commit: options.commit } : {}) }),
    uploadFile: (file) => connection.call("file.upload", file),
    statRemoteFile: (path) => connection.call("media.stat", { path }),
    readRemoteFile: (path, encoding) => connection.call("media.read", { path, encoding }),
    async pickImage() {
      const picked = await Picker.pickImages({ multiple: false, maxDimension: 1024 }).catch(() => []);
      const image = picked[0];
      if (!image?.file) return undefined;
      const bytes = new Uint8Array(await image.file.arrayBuffer());
      const uploaded = await connection.call<{ path: string }>("file.upload", {
        name: image.file.name || "avatar.jpg",
        mimeType: image.file.type || "image/jpeg",
        dataBase64: Buffer.from(bytes).toString("base64"),
      });
      return uploaded.path;
    },
    personaRead: (args) => connection.call("persona.read", args),
    personaWrite: (args) => connection.call("persona.write", args),
    readPersonaAvatar: (path) => sharedRemoteAvatarCache.load(info.host.id, path, readPersonaAvatarRpc),
    async createWorktree(cwd, label) {
      return JSON.parse(await helper("worktree.mjs", ["create", cwd, label])) as WorktreeInfo;
    },
    async removeWorktree(cwd, worktreePath) {
      await helper("worktree.mjs", ["remove", cwd, worktreePath]);
    },
    async listSessions(cwd) {
      const parsed: unknown = JSON.parse((await helper("list-sessions.mjs", [cwd])) || "[]");
      return Array.isArray(parsed) ? (parsed as SessionSummary[]) : [];
    },
    async listWorkspaceSessions(cwds) {
      const unique = [...new Set(cwds.filter(Boolean))];
      if (unique.length === 0) return {};
      const out = await helper("list-sessions.mjs", unique);
      // One folder is answered as a list, several as a list per folder (`sidecar/list-sessions.mjs`).
      if (unique.length === 1) {
        const parsed: unknown = JSON.parse(out || "[]");
        return { [unique[0]]: Array.isArray(parsed) ? (parsed as SessionSummary[]) : [] };
      }
      const parsed: unknown = JSON.parse(out || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, SessionSummary[]>) : {};
    },
    async readSessionSnapshot(path, options) {
      try {
        const raw = await connection.call<string>("fs.read", { path });
        return parseSessionSnapshot(raw, options);
      } catch {
        return undefined;
      }
    },
    async usageStats() {
      const parsed: unknown = JSON.parse((await helper("usage-stats.mjs", [])) || "null");
      return parsed && typeof parsed === "object" ? (parsed as UsageStats) : EMPTY_USAGE;
    },
    deleteSession: (path) => connection.call<void>("session.delete", { path }),
    // What the phone changes of the lists it shares with the computer goes to the computer, which keeps them and
    // broadcasts the updated list back to every connected device (the `host` op → `adoptHostPrefs`).
    notifyArchive: (path, archived, cwd) => {
      void connection.call("prefs.archive", { path, archived, ...(cwd ? { cwd } : {}) });
    },
    notifyWorkspace: (path, listed) => {
      void connection.call("prefs.workspace", { path, listed });
    },
    storedCredentials: () => connection.call<Record<string, CredentialKind>>("credentials.list"),
    saveApiKey: (provider, key) => connection.call<void>("credentials.save", { provider, key }),
    removeCredential: (provider) => connection.call<void>("credentials.remove", { provider }),
    pickFolder,
  };
}
