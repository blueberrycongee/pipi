import crypto from "crypto";
import os from "os";
import process from "process";
import {
  checkForPackage,
  checkForUpdate,
  downloadPackage,
  downloadUpdate,
  installAndRestart,
  installOnQuit,
  restartToPackage,
  type AppUpdate,
  type DownloadUpdateOptions,
  type PackageUpdate,
  type UpdateProgress,
} from "nsh/updater";
import { defaultAgentStatuses } from "../agents/catalog";
import type {
  AcpRegistryResult,
  AgentCliUpdateCheckResult,
  AgentCliUpgradeResult,
  AgentHarnessStatus,
  AgentOverride,
  CustomAgentConfig,
  RuntimeMode,
  StartAgentOptions,
  WorktreeInfo,
} from "../agents/types";
import type { Transport } from "../pi/client";
import { DYNAMIC_WALLPAPER_ENABLED, SUPPORTED_WALLPAPER_EXTENSIONS } from "../lib/wallpaper";
import type { EditorInfo } from "../lib/editors";
import type { DiscoveredBot } from "../lib/bot-import";
import { parsePmsetAudioAssertions, type SystemAudioProbeResult } from "../lib/audio-probe";
import { setWorkspaceHomeProvider } from "../lib/workspace-path";
import { activeLanguage, tr } from "../lib/i18n";
import { type CredentialKind, removeCredential, saveApiKey, storedCredentials } from "../pi/credentials";
import {
  DaemonClient,
  type DaemonCallbacks,
  type MemoryForgetResult,
  type MemoryListInput,
  type MemoryListResult,
  type MemoryRememberInput,
  type MemoryRememberResult,
} from "../pi/daemon";
import { DaemonWebSocketTransport } from "../pi/daemon-websocket";
import {
  deleteSession,
  listSessions,
  listWorkspaceSessions,
  readSessionSnapshot,
  type SessionSnapshot,
  type SessionSnapshotOptions,
  type SessionSummary,
} from "../pi/sessions";
import { setSessionEditsPathProvider } from "../pi/session-file";
import { usageStats, type UsageStats } from "../pi/usage";
import { daemonHome, daemonNeedsSessionEnsure, ensureDaemonOnce, hasBundledNodeRuntime, isAppTranslocated, readDaemonInstance, runHelper, spawnHelperTransport, startAgent, startPi, uiMacosLoginSessionId, uiSidecarFingerprint } from "../pi/sidecar";
import type { GitDiffOptions, GitDiffResult } from "../sidecar/git-diff.mjs";

/**
 * Everything the store asks of the machine: the Pi & external agent processes,
 * session files, credential store, external agent discovery, git worktrees,
 * multi-agent orchestrator, and folder panel.
 */
export interface RemoteFileStat {
  exists: boolean;
  size?: number;
  mimeType?: string;
  mtimeMs?: number;
  isMarkdown?: boolean;
}

export interface RemoteFileRead {
  ok: true;
  encoding: "utf8" | "base64";
  data: string;
  mimeType?: string;
  size?: number;
  mtimeMs?: number;
}

export interface Backend {
  /** The user's home directory. */
  home(): string;
  /** The app's own data directory (its storage and preferences live there). */
  dataDir(): string;
  startPi(cwd: string): Promise<Transport>;
  startAgent?(options: StartAgentOptions): Promise<Transport>;
  probeAgents?(options?: { overrides?: Record<string, AgentOverride>; customAgents?: CustomAgentConfig[]; force?: boolean }): Promise<AgentHarnessStatus[]>;
  /** Connects to the session daemon directly over loopback WebSocket, starting it through the one-shot ensure helper when absent or stale. */
  connectDaemon?(callbacks: DaemonCallbacks): Promise<DaemonClient>;
  /** Super Agent memory reads through the daemon's existing `memory` tool. */
  memoryList?(input: MemoryListInput): Promise<MemoryListResult>;
  /** Creates or updates a memory; an id-only write restores a soft-archived row. */
  memoryRemember?(input: MemoryRememberInput): Promise<MemoryRememberResult>;
  /** Toggles the pinned bit server-side without rewriting title or body. */
  memorySetPinned?(id: string, personaId: string | undefined, pinned: boolean): Promise<MemoryRememberResult>;
  /** Soft-archives a memory so Undo can restore it. */
  memoryForget?(id: string, personaId: string | undefined): Promise<MemoryForgetResult>;
  /** Restores a soft-archived memory. */
  memoryRestore?(id: string, personaId: string | undefined): Promise<MemoryRememberResult>;
  worktreeStatus?(cwd: string): Promise<{ isGitRepo: boolean; root?: string; branch?: string; headCommit?: string; dirty?: boolean; worktrees?: WorktreeInfo[] }>;
  /** Byte-capped read-only working-copy or commit diff for mobile review. */
  gitDiff?(cwd: string, options?: GitDiffOptions): Promise<GitDiffResult>;
  /** On a phone: uploads a file into the computer's controlled temporary attachment directory. */
  uploadFile?(file: { name: string; mimeType?: string; dataBase64: string; uploadId?: string; chunkBase64?: string; offset?: number; final?: boolean }): Promise<{ path: string; name: string; size: number; mimeType: string; expiresAt?: number; done?: boolean; received?: number }>;
  /** On a phone: safely probes a host-side document/media path without treating it as a phone-local file. */
  statRemoteFile?(path: string): Promise<RemoteFileStat>;
  /** On a phone: reads a host-side document or media payload through the host's read-only media boundary. */
  readRemoteFile?(path: string, encoding: "utf8" | "base64"): Promise<RemoteFileRead>;
  /** On a phone: reads one registered Super Agent's PERSONA.md or MEMORY.md. */
  personaRead?(args: { personaId?: string; sessionId?: string; file: "PERSONA.md" | "MEMORY.md" }): Promise<{ personaId: string; file: string; path: string; content: string; size: number; mtimeMs: number }>;
  /** On a phone: writes one registered Super Agent's PERSONA.md or MEMORY.md. */
  personaWrite?(args: { personaId?: string; sessionId?: string; file: "PERSONA.md" | "MEMORY.md"; content: string }): Promise<{ personaId: string; file: string; path: string; size: number; mtimeMs: number }>;
  readPersonaAvatar?(path: string): Promise<{ data: string; mimeType: string } | undefined>;
  createWorktree?(cwd: string, label: string): Promise<WorktreeInfo>;
  removeWorktree?(cwd: string, worktreePath: string): Promise<void>;
  listSessions(cwd: string): Promise<SessionSummary[]>;
  listWorkspaceSessions?(cwds: string[]): Promise<Record<string, SessionSummary[]>>;
  /** A saved session file's settled contents, read straight from disk: a switch can show it while the agent attaches and loads its own. */
  readSessionSnapshot(path: string, options?: SessionSnapshotOptions): Promise<SessionSnapshot | undefined>;
  /** Token use and cost across every saved session on this machine. */
  usageStats?(): Promise<UsageStats>;
  deleteSession(path: string): Promise<void>;
  storedCredentials(): Promise<Record<string, CredentialKind>>;
  saveApiKey(provider: string, key: string): Promise<void>;
  removeCredential(provider: string): Promise<void>;
  /**
   * Starts the remote access daemon (`sidecar/remote-host.mjs`), which lets the user's phone drive this
   * computer's agents. Its pipes speak the JSONL `store/remote-access.ts` reads. Absent where there is no
   * computer to reach (a phone, a test without one).
   */
  startRemoteHost?(config: { dataDir: string; name?: string; headless?: boolean }): Promise<Transport>;
  /** Shows the system's folder panel; resolves with the folder, or `undefined` when cancelled or unavailable. Throws `NoPickerError` when no picker tool exists. */
  pickFolder(prompt: string): Promise<string | undefined>;
  /**
   * On a phone: tells the computer about an archived or unarchived session so both stay in sync.
   * The computer broadcasts the updated list back to all devices via the `host` op.
   */
  notifyArchive?(path: string, archived: boolean, cwd?: string): void;
  /** On a phone: tells the computer about a workspace being added or removed so both stay in sync. */
  notifyWorkspace?(path: string, listed: boolean): void;
  /** Shows the system's image file picker; resolves with the selected image path, or `undefined` when cancelled. Throws `NoPickerError` when no picker tool exists. */
  pickImage?(prompt: string): Promise<string | undefined>;
  /** Shows the system's file picker limited to `extensions` (without dots); resolves with the picked path, or `undefined` when cancelled. Throws `NoPickerError` when no picker tool exists. */
  pickFile?(prompt: string, extensions?: string[]): Promise<string | undefined>;
  /** Shows the system's Save As dialog; resolves with the destination path, or `undefined` when cancelled. Throws `NoPickerError` when no picker tool exists. */
  pickSaveFile?(prompt: string, defaultName?: string, defaultDir?: string): Promise<string | undefined>;
  /** Reveals a file or opens a folder in the OS file manager (Finder / Explorer / xdg-open). */
  revealPath?(path: string): Promise<void>;
  /** Opens a local file with its default OS application. */
  openPath?(path: string): Promise<void>;
  /** The editors installed on this machine, each with its icon exported where one could be read. Reads disk only: no window, no prompt. */
  probeEditors?(): Promise<EditorInfo[]>;
  /** The bots this machine's own tools already keep (OpenClaw, Hermes, Claude Code, OpenCode, Cursor, Codex): read-only notes, no secrets. */
  discoverBots?(options?: { refresh?: boolean }): Promise<DiscoveredBot[]>;
  /** The official Agent Client Protocol registry, fetched and normalized by the daemon (never by the UI). */
  acpRegistry?(options?: { refresh?: boolean }): Promise<AcpRegistryResult>;
  /** Checks installed & enabled external coding-agent CLIs for newer versions via the daemon/sidecar. */
  checkAgentCliUpdates?(options?: { force?: boolean; agents?: AgentHarnessStatus[]; ignoredAgents?: string[] }): Promise<AgentCliUpdateCheckResult>;
  /** Persists a skipped update version for one external agent CLI. */
  skipAgentCliUpdate?(agentId: string, version: string): Promise<{ ok: boolean; skippedVersions: Record<string, string>; error?: string }>;
  /** Persists whether update checks are skipped for an entire external agent CLI. */
  setAgentCliUpdateIgnored?(agentId: string, ignored: boolean): Promise<{ ok: boolean; ignoredAgents: string[]; error?: string }>;
  /** Executes a safe, high-confidence upgrade for one external agent CLI. */
  upgradeAgentCli?(input: {
    agentId: string;
    binaryPath: string;
    currentVersion?: string;
    latestVersion?: string;
    overrides?: Record<string, AgentOverride>;
    customAgents?: CustomAgentConfig[];
  }): Promise<AgentCliUpgradeResult>;
  /** Opens a local file in one of the editors `probeEditors` found. */
  openInEditor?(editor: EditorInfo, path: string): Promise<void>;
  /** Asks the app's update source (`nsh.json` → `updater`) for a newer version; `null` when up to date or updates don't apply here. */
  checkAppUpdate?(options?: { locale?: string | null }): Promise<AppUpdate | null>;
  /** Downloads the update the last check found; rejects when there is none or it cannot install here. */
  downloadAppUpdate?(onProgress?: (progress: UpdateProgress) => void, options?: DownloadUpdateOptions): Promise<void>;
  /** Replaces the app with the downloaded update and relaunches; settles only on failure. */
  installAppUpdate?(): Promise<void>;
  /** Stages the downloaded full-app update to install automatically when pipi quits (without relaunching). */
  installAppUpdateOnQuit?(): Promise<void>;
  /** Asks the update source for a signed package of the app's code (the small, incremental update); `null` when the app trusts no package roots, none is newer, or this runtime cannot run it. */
  checkAppPackage?(options?: { locale?: string | null }): Promise<PackageUpdate | null>;
  /** Downloads and verifies the package the last package check found; it runs from the app's next start. */
  downloadAppPackage?(onProgress?: (progress: UpdateProgress) => void): Promise<void>;
  /** Restarts the app into the downloaded package; settles only on failure. */
  restartToPackage?(): Promise<void>;
  /** Whether the embedded Node runtime is present (or not applicable outside a packaged install). */
  hasBundledNodeRuntime?(): Promise<boolean>;
  /** macOS only: whether the app bundle is running from a read-only Gatekeeper App Translocation path. */
  isAppTranslocated?(): boolean;
  /** macOS only: whether the Mac is playing music, from `coreaudiod`'s power assertions (no permission, no prompt). Rejects when the probe fails. */
  probeSystemAudio?(): Promise<SystemAudioProbeResult>;
}

/**
 * Thrown by the desktop pickers when no picker tool could be launched at all
 * (Linux without zenity or kdialog) — distinct from a cancelled pick, which
 * resolves `undefined`.
 */
export class NoPickerError extends Error {
  constructor() {
    super("no desktop picker available");
    this.name = "NoPickerError";
  }
}

export type DesktopPickerRunner = (command: string, args: string[], options: { timeoutMs: number }) => Promise<{ code?: number | null; stdout: string }>;

/**
 * Tries each `[command, args]` picker in order, returning its chosen path or `""`.
 * Only an `ENOENT` launch failure means "that binary is absent" and moves on to
 * the next picker. Once a picker starts, its empty/nonzero exit is the user's
 * cancel (or that picker's own failure), never a reason to open a second panel.
 */
export async function runDesktopPicker(
  candidates: Array<[string, string[]]>,
  run: DesktopPickerRunner = (command, args, options) => process.run(command, args, options),
): Promise<string> {
  for (const [command, args] of candidates) {
    try {
      const { code, stdout } = await run(command, args, { timeoutMs: 600_000 });
      const path = stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
      return code === 0 && path ? path : "";
    } catch (error) {
      const launchError = error as { code?: unknown; message?: unknown };
      if (launchError?.code === "ENOENT" || (typeof launchError?.message === "string" && /\bENOENT\b/.test(launchError.message))) continue;
      throw error;
    }
  }
  throw new NoPickerError();
}

let activeDaemonClient: DaemonClient | undefined;

const system: Backend = {
  home: () => {
    try {
      return os.homedir();
    } catch {
      return "/";
    }
  },
  dataDir: () => {
    try {
      // Read the global like lib/env.ts: under hot reload the `process`
      // module's default import is its namespace, which has no `dataDir`.
      return (globalThis as { process?: { dataDir?: string | null } }).process?.dataDir ?? os.homedir();
    } catch {
      return os.homedir();
    }
  },
  startPi,
  startAgent,
  async probeAgents(options) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.probeAgents({
          overrides: options?.overrides,
          customAgents: options?.customAgents,
          ...(options?.force ? { force: true } : {}),
        });
      } catch {}
    }
    try {
      const out = await runHelper("probe-agents.mjs", [JSON.stringify(options ?? {})]);
      const parsed: unknown = JSON.parse(out || "[]");
      return Array.isArray(parsed) ? (parsed as AgentHarnessStatus[]) : defaultAgentStatuses(options?.customAgents);
    } catch {
      return defaultAgentStatuses(options?.customAgents);
    }
  },
  async connectDaemon(callbacks) {
    // `${dataDir()}/daemon` keeps the app's daemon state (instance file,
    // session registry) in its sandboxed data directory. The UI connects to its
    // loopback WebSocket control endpoint directly; a one-shot ensure helper
    // starts/replaces it only when needed and never stays resident.
    const home = await daemonHome(system.dataDir());
    const expectedLoginSessionId = await uiMacosLoginSessionId();
    const isMacDesktop = process.platform === "macos";
    let client: DaemonClient | undefined;
    let lastError: unknown;
    let ensuredOnce = false;
    const runEnsureOnce = async () => {
      ensuredOnce = true;
      const result = await ensureDaemonOnce(home);
      if (result?.staleLoginSession) {
        console.warn(
          `pipi: daemon login session remained mismatched after rebuild (daemon=${result.daemonLoginSessionId ?? "unknown"}, expected=${result.expectedLoginSessionId ?? expectedLoginSessionId ?? "unknown"})`,
        );
      } else if (result?.staleDaemon) {
        console.warn(`pipi: daemon remained stale after rebuild (fingerprint=${result.fingerprint ?? "unknown"})`);
      }
      return result;
    };
    for (let attempt = 0; attempt < 2 && !client; attempt++) {
      let transport: DaemonWebSocketTransport | undefined;
      try {
        const expectedFingerprint = await uiSidecarFingerprint();
        let instance = await readDaemonInstance(home);
        const needsSessionEnsure =
          !ensuredOnce &&
          (daemonNeedsSessionEnsure(instance, expectedLoginSessionId) || (isMacDesktop && !expectedLoginSessionId && Boolean(instance?.loginSessionId)));
        if (!instance || instance.fingerprint !== expectedFingerprint || needsSessionEnsure) {
          await runEnsureOnce();
          instance = await readDaemonInstance(home);
        }
        const port = instance?.httpPort ?? instance?.mcpPort;
        if (!instance?.token || !port) throw new Error("daemon control endpoint is unavailable");
        transport = await DaemonWebSocketTransport.connect(`ws://127.0.0.1:${port}/control`, {
          type: "auth",
          token: instance.token,
          kind: "ui",
          compactHello: true,
          frameChunk: true,
          fingerprint: expectedFingerprint,
        });
        const connected = await DaemonClient.connect(transport, {
          ...callbacks,
          onExit: () => {
            if (activeDaemonClient === connected) activeDaemonClient = undefined;
            callbacks.onExit?.();
          },
        });
        const handshakeSession = connected.loginSessionId();
        if (expectedLoginSessionId && handshakeSession && handshakeSession !== expectedLoginSessionId) {
          connected.close();
          if (!ensuredOnce) {
            await runEnsureOnce();
            continue;
          }
          throw new Error(
            `session daemon remained in an older macOS login session (${handshakeSession}, expected ${expectedLoginSessionId}); quit and reopen pipi or stop the stale daemon`,
          );
        }
        client = connected;
      } catch (error) {
        lastError = error;
        try {
          transport?.kill();
        } catch {}
        if (attempt === 0 && !ensuredOnce) {
          try {
            await runEnsureOnce();
          } catch (ensureError) {
            lastError = ensureError;
            break;
          }
        }
      }
    }
    if (!client) throw lastError instanceof Error ? lastError : new Error(String(lastError || "could not connect to daemon"));
    activeDaemonClient = client;
    return client;
  },
  async memoryList(input) {
    if (!activeDaemonClient) throw new Error("session daemon is not connected");
    return activeDaemonClient.memoryList(input);
  },
  async memoryRemember(input) {
    if (!activeDaemonClient) throw new Error("session daemon is not connected");
    return activeDaemonClient.memoryRemember(input);
  },
  async memorySetPinned(id, personaId, pinned) {
    if (!activeDaemonClient) throw new Error("session daemon is not connected");
    return activeDaemonClient.memorySetPinned(id, personaId, pinned);
  },
  async memoryForget(id, personaId) {
    if (!activeDaemonClient) throw new Error("session daemon is not connected");
    return activeDaemonClient.memoryForget(id, personaId);
  },
  async memoryRestore(id, personaId) {
    if (!activeDaemonClient) throw new Error("session daemon is not connected");
    return activeDaemonClient.memoryRestore(id, personaId);
  },
  async worktreeStatus(cwd) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.worktreeStatus(cwd);
      } catch {}
    }
    try {
      const out = await runHelper("worktree.mjs", ["status", cwd]);
      return JSON.parse(out || '{"isGitRepo":false}');
    } catch {
      return { isGitRepo: false };
    }
  },
  async gitDiff(cwd, options) {
    try {
      return JSON.parse((await runHelper("git-diff.mjs", [cwd, options?.mode ?? "all", options?.commit ?? ""])) || '{"isGitRepo":false,"files":[]}') as GitDiffResult;
    } catch {
      return { isGitRepo: false, cwd, files: [], truncated: false, bytes: 0 };
    }
  },
  async createWorktree(cwd, label) {
    const out = await runHelper("worktree.mjs", ["create", cwd, label]);
    return JSON.parse(out) as WorktreeInfo;
  },
  async removeWorktree(cwd, worktreePath) {
    await runHelper("worktree.mjs", ["remove", cwd, worktreePath]);
  },
  startRemoteHost: (config) => spawnHelperTransport(config.headless ? "remote-host-client.mjs" : "remote-host.mjs", [JSON.stringify(config)]),
  async listSessions(cwd) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.listSavedSessions(cwd);
      } catch {}
    }
    return listSessions(cwd);
  },
  async listWorkspaceSessions(cwds) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.listSavedWorkspaceSessions(cwds);
      } catch {}
    }
    return listWorkspaceSessions(cwds);
  },
  readSessionSnapshot,
  usageStats,
  deleteSession,
  storedCredentials,
  saveApiKey,
  removeCredential,
  async pickFolder(prompt) {
    try {
      if (process.platform === "macos") {
        const { code, stdout } = await process.run("osascript", ["-e", `POSIX path of (choose folder with prompt ${JSON.stringify(prompt)})`], { timeoutMs: 600_000 });
        const path = stdout.trim().replace(/\/$/, "");
        return code === 0 && path ? path : undefined;
      }
      if (process.platform === "windows") {
        const script = [
          "Add-Type -AssemblyName System.Windows.Forms",
          `$d = New-Object System.Windows.Forms.FolderBrowserDialog`,
          `$d.Description = ${JSON.stringify(prompt)}`,
          `$d.ShowNewFolderButton = $true`,
          `if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }`,
        ].join("; ");
        const { code, stdout } = await process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { timeoutMs: 600_000 });
        const path = stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
        return code === 0 && path ? path : undefined;
      }
      if (process.platform === "linux") {
        const out = await runDesktopPicker([
          ["zenity", ["--file-selection", "--directory", `--title=${prompt}`]],
          ["kdialog", ["--getexistingdirectory", ".", "--title", prompt]],
        ]);
        return out || undefined;
      }
      return undefined;
    } catch (error) {
      if (error instanceof NoPickerError) throw error;
      return undefined;
    }
  },
  async pickImage(prompt) {
    try {
      if (process.platform === "macos") {
        const types = [
          ...SUPPORTED_WALLPAPER_EXTENSIONS,
          ...(DYNAMIC_WALLPAPER_ENABLED ? ["json", "public.image", "public.movie"] : ["public.image"]),
        ]
          .map((t) => JSON.stringify(t))
          .join(", ");
        const script = `POSIX path of (choose file of type {${types}} with prompt ${JSON.stringify(prompt)})`;
        const { code, stdout } = await process.run("osascript", ["-e", script], { timeoutMs: 600_000 });
        const path = stdout.trim();
        return code === 0 && path ? path : undefined;
      }
      if (process.platform === "windows") {
        const patterns = SUPPORTED_WALLPAPER_EXTENSIONS.map((ext) => `*.${ext}`);
        if (DYNAMIC_WALLPAPER_ENABLED) patterns.push("project.json");
        const label = DYNAMIC_WALLPAPER_ENABLED ? tr("Wallpapers", "壁纸") : tr("Images", "图片");
        const script = [
          "Add-Type -AssemblyName System.Windows.Forms",
          `$d = New-Object System.Windows.Forms.OpenFileDialog`,
          `$d.Title = ${JSON.stringify(prompt)}`,
          `$d.Filter = '${label}|${patterns.join(";")}|${tr("All files", "所有文件")}|*.*'`,
          `if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }`,
        ].join("; ");
        const { code, stdout } = await process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { timeoutMs: 600_000 });
        const path = stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
        return code === 0 && path ? path : undefined;
      }
      if (process.platform === "linux") {
        const patterns = [...SUPPORTED_WALLPAPER_EXTENSIONS.map((ext) => `*.${ext}`), ...(DYNAMIC_WALLPAPER_ENABLED ? ["project.json"] : [])].join(" ");
        const label = DYNAMIC_WALLPAPER_ENABLED ? tr("Wallpapers", "壁纸") : tr("Images", "图片");
        const out = await runDesktopPicker([
          ["zenity", ["--file-selection", `--title=${prompt}`, `--file-filter=${label} | ${patterns}`, `--file-filter=${tr("All files", "所有文件")} | *`]],
          ["kdialog", ["--getopenfilename", ".", `${patterns}|${label}`, "--title", prompt]],
        ]);
        return out || undefined;
      }
      return undefined;
    } catch (error) {
      if (error instanceof NoPickerError) throw error;
      return undefined;
    }
  },
  async pickFile(prompt, extensions = []) {
    try {
      if (process.platform === "macos") {
        const types = extensions.map((t) => JSON.stringify(t)).join(", ");
        const script = types
          ? `POSIX path of (choose file of type {${types}} with prompt ${JSON.stringify(prompt)})`
          : `POSIX path of (choose file with prompt ${JSON.stringify(prompt)})`;
        const { code, stdout } = await process.run("osascript", ["-e", script], { timeoutMs: 600_000 });
        const path = stdout.trim();
        return code === 0 && path ? path : undefined;
      }
      if (process.platform === "windows") {
        const patterns = extensions.map((ext) => `*.${ext}`).join(";") || "*.*";
        const script = [
          "Add-Type -AssemblyName System.Windows.Forms",
          `$d = New-Object System.Windows.Forms.OpenFileDialog`,
          `$d.Title = ${JSON.stringify(prompt)}`,
          `$d.Filter = '${tr("Files", "文件")}|${patterns}|${tr("All files", "所有文件")}|*.*'`,
          `if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }`,
        ].join("; ");
        const { code, stdout } = await process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { timeoutMs: 600_000 });
        const path = stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
        return code === 0 && path ? path : undefined;
      }
      if (process.platform === "linux") {
        const patterns = extensions.map((ext) => `*.${ext}`).join(" ");
        const out = await runDesktopPicker([
          ["zenity", ["--file-selection", `--title=${prompt}`, ...(patterns ? [`--file-filter=${tr("Files", "文件")} | ${patterns}`, `--file-filter=${tr("All files", "所有文件")} | *`] : [])]],
          ["kdialog", ["--getopenfilename", ".", `${patterns || "*"}|${tr("Files", "文件")}`, "--title", prompt]],
        ]);
        return out || undefined;
      }
      return undefined;
    } catch (error) {
      if (error instanceof NoPickerError) throw error;
      return undefined;
    }
  },
  async pickSaveFile(prompt, defaultName = "document.md", defaultDir) {
    try {
      if (process.platform === "macos") {
        const parts = [`choose file name with prompt ${JSON.stringify(prompt)}`, `default name ${JSON.stringify(defaultName)}`];
        if (defaultDir) parts.push(`default location (POSIX file ${JSON.stringify(defaultDir)})`);
        const script = `POSIX path of (${parts.join(" ")})`;
        const { code, stdout } = await process.run("osascript", ["-e", script], { timeoutMs: 600_000 });
        const path = stdout.trim();
        return code === 0 && path ? path : undefined;
      }
      if (process.platform === "windows") {
        const script = [
          "Add-Type -AssemblyName System.Windows.Forms",
          `$d = New-Object System.Windows.Forms.SaveFileDialog`,
          `$d.Title = ${JSON.stringify(prompt)}`,
          `$d.FileName = ${JSON.stringify(defaultName)}`,
          ...(defaultDir ? [`$d.InitialDirectory = ${JSON.stringify(defaultDir)}`] : []),
          `$d.Filter = '${tr("Markdown", "Markdown")}|*.md;*.markdown|${tr("All files", "所有文件")}|*.*'`,
          `if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }`,
        ].join("; ");
        const { code, stdout } = await process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { timeoutMs: 600_000 });
        const path = stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
        return code === 0 && path ? path : undefined;
      }
      if (process.platform === "linux") {
        const seed = defaultDir ? `${defaultDir.replace(/\/+$/, "")}/${defaultName}` : defaultName;
        const out = await runDesktopPicker([
          ["zenity", ["--file-selection", "--save", "--confirm-overwrite", `--title=${prompt}`, `--filename=${seed}`, `--file-filter=${tr("Markdown", "Markdown")} | *.md *.markdown`, `--file-filter=${tr("All files", "所有文件")} | *`]],
          ["kdialog", ["--getsavefilename", seed, `*.md *.markdown|${tr("Markdown", "Markdown")}`, "--title", prompt]],
        ]);
        return out || undefined;
      }
      return undefined;
    } catch (error) {
      if (error instanceof NoPickerError) throw error;
      return undefined;
    }
  },
  async revealPath(path) {
    if (!path) return;
    if (process.platform === "macos") {
      await process.run("sh", ["-c", 'if [ -d "$1" ]; then open "$1"; else open -R "$1"; fi', "_", path]);
      return;
    }
    if (process.platform === "windows") {
      const script = [
        `$p = ${JSON.stringify(path)}`,
        `if (Test-Path -LiteralPath $p -PathType Container) { Start-Process explorer.exe -ArgumentList $p } else { Start-Process explorer.exe -ArgumentList ("/select," + $p) }`,
      ].join("; ");
      await process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
      return;
    }
    if (process.platform === "linux") {
      await process.run("sh", ["-c", 'if [ -d "$1" ]; then xdg-open "$1"; else xdg-open "$(dirname "$1")"; fi', "_", path]);
    }
  },
  async openPath(path) {
    if (!path) return;
    if (process.platform === "macos") {
      await process.run("sh", ["-c", 'open "$1"', "_", path]);
      return;
    }
    if (process.platform === "windows") {
      const script = `Start-Process -FilePath ${JSON.stringify(path)}`;
      await process.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
      return;
    }
    if (process.platform === "linux") {
      await process.run("sh", ["-c", 'xdg-open "$1"', "_", path]);
    }
  },
  async probeEditors() {
    const cacheDir = `${system.dataDir()}/cache`;
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.probeEditors(cacheDir);
      } catch {}
    }
    const out = await runHelper("editors.mjs", ["probe", JSON.stringify({ cacheDir })]);
    const parsed: unknown = JSON.parse(out);
    return Array.isArray(parsed) ? (parsed as EditorInfo[]) : [];
  },
  async openInEditor(editor, path) {
    if (!path) return;
    await runHelper("editors.mjs", ["open", JSON.stringify({ editor: { id: editor.id, target: editor.target }, file: path })]);
  },
  async discoverBots(options) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.discoverBots(options?.refresh === true);
      } catch {}
    }
    try {
      const out = await runHelper("discover-bots.mjs", [JSON.stringify({ refresh: options?.refresh === true })]);
      const parsed: unknown = JSON.parse(out || "[]");
      return Array.isArray(parsed) ? (parsed as DiscoveredBot[]) : [];
    } catch {
      return [];
    }
  },
  async acpRegistry(options) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.acpRegistry(options?.refresh === true);
      } catch {}
    }
    try {
      const home = await daemonHome(system.dataDir());
      const out = await runHelper("acp-registry.mjs", [JSON.stringify({ refresh: options?.refresh === true, cacheFile: `${home}/acp-registry-cache.json` })]);
      const parsed: unknown = JSON.parse(out || "");
      if (parsed && typeof parsed === "object" && "ok" in parsed) return parsed as AcpRegistryResult;
      return { ok: false, error: tr("The ACP registry returned an unexpected answer.", "ACP 注册表返回了无法识别的内容。") };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  async checkAgentCliUpdates(options) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.checkAgentCliUpdates(options);
      } catch {}
    }
    try {
      const home = await daemonHome(system.dataDir());
      const out = await runHelper("agent-updates.mjs", [
        "check",
        JSON.stringify({
          force: options?.force === true,
          agents: options?.agents ?? [],
          ...(options?.ignoredAgents ? { ignoredAgents: options.ignoredAgents } : {}),
          stateFile: `${home}/agent-updates.json`,
        }),
      ]);
      const parsed: unknown = JSON.parse(out || "");
      if (parsed && typeof parsed === "object" && "ok" in parsed && (parsed as { ok?: unknown }).ok === true) {
        return parsed as AgentCliUpdateCheckResult;
      }
    } catch {}
    return { ok: true, checkedAt: Date.now(), cached: true, updates: [], skippedVersions: {}, ignoredAgents: [] };
  },
  async skipAgentCliUpdate(agentId, version) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.skipAgentCliUpdate(agentId, version);
      } catch {}
    }
    try {
      const home = await daemonHome(system.dataDir());
      const out = await runHelper("agent-updates.mjs", [
        "skip",
        JSON.stringify({ agentId, version, stateFile: `${home}/agent-updates.json` }),
      ]);
      const parsed: unknown = JSON.parse(out || "");
      if (parsed && typeof parsed === "object" && "ok" in parsed) {
        return parsed as { ok: boolean; skippedVersions: Record<string, string> };
      }
    } catch {}
    return { ok: false, skippedVersions: {} };
  },
  async setAgentCliUpdateIgnored(agentId, ignored) {
    if (activeDaemonClient) {
      try {
        return await activeDaemonClient.setAgentCliUpdateIgnored(agentId, ignored);
      } catch {}
    }
    try {
      const home = await daemonHome(system.dataDir());
      const out = await runHelper("agent-updates.mjs", [
        "ignore",
        JSON.stringify({ agentId, ignored, stateFile: `${home}/agent-updates.json` }),
      ]);
      const parsed: unknown = JSON.parse(out || "");
      if (parsed && typeof parsed === "object" && "ok" in parsed) {
        return parsed as { ok: boolean; ignoredAgents: string[] };
      }
    } catch {}
    return { ok: false, ignoredAgents: [] };
  },
  async upgradeAgentCli(input) {
    if (activeDaemonClient) {
      return activeDaemonClient.upgradeAgentCli(input);
    }
    const home = await daemonHome(system.dataDir());
    const out = await runHelper("agent-updates.mjs", [
      "run",
      JSON.stringify({
        agentId: input.agentId,
        binaryPath: input.binaryPath,
        currentVersion: input.currentVersion,
        latestVersion: input.latestVersion,
        stateFile: `${home}/agent-updates.json`,
      }),
    ]);
    const parsed: unknown = JSON.parse(out || "");
    if (parsed && typeof parsed === "object" && "ok" in parsed) {
      return parsed as AgentCliUpgradeResult;
    }
    return {
      ok: false,
      agentId: input.agentId,
      channel: "unknown",
      channelLabel: "Custom",
      fallbackCommand: "",
      logs: [],
      error: tr("Could not parse the upgrade result.", "无法解析更新结果。"),
    };
  },
  checkAppUpdate: (options) => checkForUpdate(options ?? { locale: activeLanguage() }),
  downloadAppUpdate: (onProgress, options) => downloadUpdate(onProgress, options),
  installAppUpdate: () => installAndRestart(),
  installAppUpdateOnQuit: () => installOnQuit(),
  checkAppPackage: (options) => checkForPackage(options ?? { locale: activeLanguage() }),
  downloadAppPackage: (onProgress) => downloadPackage(onProgress),
  restartToPackage: () => restartToPackage(),
  hasBundledNodeRuntime,
  isAppTranslocated: () => isAppTranslocated(),
  // Absent off macOS: nothing polls there at all.
  ...(process.platform === "macos"
    ? {
        async probeSystemAudio(): Promise<SystemAudioProbeResult> {
          // `$PPID` is the app itself: audio pipi plays does not count as the person's music.
          const { code, stdout } = await process.run("sh", ["-c", 'echo "$PPID"; exec /usr/bin/pmset -g assertions'], { timeoutMs: 1500 });
          if (code !== 0) throw new Error(`pmset exited with ${code}`);
          const self = Number.parseInt(stdout, 10);
          return parsePmsetAudioAssertions(stdout, { excludePids: Number.isFinite(self) ? [self] : [] });
        },
      }
    : {}),
};

let current = system;

/** The backend in use. */
export const backend = () => current;
setWorkspaceHomeProvider(() => current.home());
setSessionEditsPathProvider(async (path) => `${await daemonHome()}/message-edits/${crypto.createHash("sha256").update(path).digest("hex")}.pipi-edits.jsonl`);

/** Replaces the backend: call before `boot()`. */
export function useBackend(next: Backend) {
  current = next;
}
