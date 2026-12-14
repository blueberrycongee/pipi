import { batch, computed, signal } from "nsh";
import type {
  AgentCliUpdateInfo,
  AgentCliUpgradeProgress,
  AgentCliUpgradeResult,
  AgentHarnessStatus,
  AgentInstallChannel,
} from "../agents/types";
import { tf, tp, tr } from "../lib/i18n";
import { backend } from "./backend";
import {
  agentAutoUpdateCheck,
  clearSkippedAgentVersionPref,
  skipAgentVersionPref,
  skippedAgentVersions,
  storedAgentOverrides,
  storedCustomAgents,
} from "./prefs";

/**
 * External coding-agent CLI update detection & safe one-click upgrade state.
 *
 * - Delayed asynchronous check after boot (12s default, never blocks first paint),
 *   throttled on disk by the sidecar (18h TTL).
 * - Only checks installed & enabled built-in CLIs; disabled or missing engines
 *   never trigger network traffic.
 * - Offline / timeout failures during background checks remain completely silent.
 * - "Skip this version" persists per `(agentId, latestVersion)` until a newer
 *   version is published; "Remind me later" hides the floating card for the run.
 */

export interface AgentCliUpgradeState {
  phase: "idle" | "running" | "succeeded" | "failed";
  channel?: AgentInstallChannel;
  channelLabel?: string;
  logs: string[];
  lastLine?: string;
  newVersion?: string;
  error?: string;
  fallbackCommand?: string;
  releaseUrl?: string;
}

const MAX_UI_LOGS = 80;

const updatesById = signal<Record<string, AgentCliUpdateInfo>>({});
const lastCheckedAt = signal<number | undefined>(undefined);
const checking = signal(false);
const dismissedForRun = signal(false);
const upgradeStates = signal<Record<string, AgentCliUpgradeState>>({});

let agentsProvider: () => readonly AgentHarnessStatus[] = () => [];
let refreshAgentsProvider: () => Promise<void> = async () => undefined;
let toastProvider: (tone: "info" | "success" | "warning" | "error", text: string) => void = () => undefined;
let adoptAgentProvider: (agent: AgentHarnessStatus) => void = () => undefined;

/** Wires `store/app.ts` hooks once so this store stays decoupled from circular imports. */
export function bindAgentCliUpdateHooks(hooks: {
  agents: () => readonly AgentHarnessStatus[];
  refreshAgents: () => Promise<void>;
  adoptAgent?: (agent: AgentHarnessStatus) => void;
  toast: (tone: "info" | "success" | "warning" | "error", text: string) => void;
}) {
  agentsProvider = hooks.agents;
  refreshAgentsProvider = hooks.refreshAgents;
  adoptAgentProvider = hooks.adoptAgent ?? (() => undefined);
  toastProvider = hooks.toast;
}

export const cliUpdatesMap = () => updatesById();
export const cliUpdatesLastCheckedAt = () => lastCheckedAt();
export const cliUpdatesChecking = () => checking();
export const cliUpgradeStatesMap = () => upgradeStates();

export function cliUpdateFor(agentId: string): AgentCliUpdateInfo | undefined {
  return updatesById()[agentId];
}

export function cliUpgradeStateFor(agentId: string): AgentCliUpgradeState | undefined {
  return upgradeStates()[agentId];
}

/** True when `agentId` is currently installed, enabled, and non-custom. */
function isAgentEligible(agentId: string): boolean {
  const agent = agentsProvider().find((a) => a.id === agentId);
  return Boolean(agent && agent.available === true && agent.enabled !== false && !agent.isCustom);
}

/** All installed, enabled engines that currently have a newer CLI version available (including skipped). */
export const allPendingCliUpdates = computed<AgentCliUpdateInfo[]>(() => {
  const map = updatesById();
  const list: AgentCliUpdateInfo[] = [];
  for (const agent of agentsProvider()) {
    if (!agent.available || agent.enabled === false || agent.isCustom) continue;
    const info = map[agent.id];
    if (info && info.updateAvailable) list.push(info);
  }
  return list;
});

/** Unskipped CLI updates eligible to notify the user on the floating card and Settings badge. */
export const availableCliUpdates = computed<AgentCliUpdateInfo[]>(() => {
  const skipped = skippedAgentVersions();
  return allPendingCliUpdates().filter((item) => skipped[item.agentId] !== item.latestVersion);
});

/** True when at least one CLI upgrade is actively running. */
export const anyCliUpgrading = computed<boolean>(() =>
  Object.values(upgradeStates()).some((st) => st.phase === "running"),
);

/** Whether the non-blocking floating CLI update card should be shown. */
export const cliUpdateReminderVisible = computed<boolean>(() => {
  if (dismissedForRun()) return false;
  if (availableCliUpdates().length > 0) return true;
  // Keep card visible while an in-card upgrade is actively running.
  return anyCliUpgrading();
});

export function isCliVersionSkipped(agentId: string, version: string): boolean {
  return skippedAgentVersions()[agentId] === version;
}

/** Handles live streaming progress events pushed by the daemon during `agent_update_run`. */
export function receiveAgentUpdateProgress(event: AgentCliUpgradeProgress) {
  if (!event?.agentId) return;
  upgradeStates.update((prev) => {
    const cur = prev[event.agentId] ?? { phase: "running" as const, logs: [] };
    const logs = event.line ? [...cur.logs, event.line].slice(-MAX_UI_LOGS) : cur.logs;
    const nextPhase: AgentCliUpgradeState["phase"] =
      event.phase === "failed"
        ? "failed"
        : event.phase === "done"
          ? "succeeded"
          : "running";
    return {
      ...prev,
      [event.agentId]: {
        ...cur,
        phase: nextPhase,
        channel: event.channel ?? cur.channel,
        channelLabel: event.channelLabel ?? cur.channelLabel,
        logs,
        lastLine: event.line ?? cur.lastLine,
        newVersion: event.newVersion ?? cur.newVersion,
        error: event.error ?? (nextPhase === "running" ? undefined : cur.error),
      },
    };
  });
}

let activeCheckPromise: Promise<void> | undefined;

/**
 * Checks installed & enabled external agent CLIs for updates.
 * - Automatic calls (`manual: false`) respect the user's `agentAutoUpdateCheck` toggle and
 *   the sidecar's 18h cache TTL, and never surface error toasts offline.
 * - Manual calls (`manual: true`) bypass the TTL and report a calm summary toast.
 */
export function checkAgentCliUpdates(options: { manual?: boolean } = {}): Promise<void> {
  const manual = options.manual === true;
  if (!manual && !agentAutoUpdateCheck()) return Promise.resolve();
  const check = backend().checkAgentCliUpdates;
  if (!check) return Promise.resolve();
  if (activeCheckPromise) return activeCheckPromise;

  const eligibleAgents = agentsProvider().filter((a) => a.available && a.enabled !== false && !a.isCustom);
  if (eligibleAgents.length === 0) {
    if (manual) toastProvider("info", tr("No installed engines to check", "没有已安装的引擎可检查"));
    return Promise.resolve();
  }

  const owningBackend = backend();
  const run = (async () => {
    checking.set(true);
    try {
      const result = await check({ force: manual, agents: eligibleAgents });
      if (backend() !== owningBackend) return;
      if (!result || !result.ok) return;

      const prevAvailableKeys = new Set(
        Object.values(updatesById())
          .filter((u) => u.updateAvailable)
          .map((u) => `${u.agentId}@${u.latestVersion}`),
      );
      const nextMap: Record<string, AgentCliUpdateInfo> = {};
      for (const item of result.updates ?? []) {
        nextMap[item.agentId] = item;
      }

      // If a brand-new update appeared (or user checked manually), allow the reminder card again.
      const hasNewerOffer = (result.updates ?? []).some(
        (u) =>
          u.updateAvailable &&
          skippedAgentVersions()[u.agentId] !== u.latestVersion &&
          !prevAvailableKeys.has(`${u.agentId}@${u.latestVersion}`),
      );

      batch(() => {
        updatesById.set(nextMap);
        if (result.checkedAt) lastCheckedAt.set(result.checkedAt);
        if (hasNewerOffer) dismissedForRun.set(false);
        // Adopt any persisted skipped versions from the sidecar state on disk.
        for (const [id, ver] of Object.entries(result.skippedVersions ?? {})) {
          if (id && ver && !skippedAgentVersions()[id]) {
            skipAgentVersionPref(id, ver);
          }
        }
      });

      if (manual) {
        const pendingCount = (result.updates ?? []).filter((u) => u.updateAvailable).length;
        if (pendingCount === 0) {
          toastProvider("success", tr("All enabled agent CLIs are up to date", "所有已启用的引擎 CLI 均已是最新版本"));
        } else {
          toastProvider(
            "info",
            tp(pendingCount, "{count} agent CLI update available", "{count} agent CLI updates available", "{count} 个引擎 CLI 有可用更新"),
          );
        }
      }
    } catch {
      if (manual && backend() === owningBackend) {
        toastProvider("warning", tr("Could not check for agent CLI updates", "无法检查引擎 CLI 更新"));
      }
    } finally {
      checking.set(false);
    }
  })();

  activeCheckPromise = run;
  void run.finally(() => {
    if (activeCheckPromise === run) activeCheckPromise = undefined;
  });
  return run;
}

/** Runs a safe, high-confidence one-click upgrade for one installed agent CLI. */
export async function upgradeAgentCli(agentId: string): Promise<AgentCliUpgradeResult | undefined> {
  const info = updatesById()[agentId];
  const agent = agentsProvider().find((a) => a.id === agentId);
  const binaryPath = info?.binaryPath ?? agent?.binaryPath;
  const runUpgrade = backend().upgradeAgentCli;
  if (!binaryPath || !runUpgrade) return undefined;
  if (upgradeStates()[agentId]?.phase === "running") return undefined;

  upgradeStates.update((prev) => ({
    ...prev,
    [agentId]: {
      phase: "running",
      channel: info?.channel,
      channelLabel: info?.channelLabel,
      logs: info?.upgradeCommand ? [`$ ${info.upgradeCommand}`] : [],
      lastLine: info?.upgradeCommand ? `$ ${info.upgradeCommand}` : undefined,
      fallbackCommand: info?.upgradeCommand,
      releaseUrl: info?.releaseUrl,
    },
  }));

  try {
    const result = await runUpgrade({
      agentId,
      binaryPath,
      currentVersion: info?.currentVersion ?? agent?.version,
      latestVersion: info?.latestVersion,
      overrides: storedAgentOverrides(),
      customAgents: storedCustomAgents(),
    });

    if (result.ok) {
      const updatedVersion = result.newVersion || info?.latestVersion;
      const reachedTarget = Boolean(
        updatedVersion &&
          info?.latestVersion &&
          (updatedVersion === info.latestVersion || result.updated === true),
      );
      batch(() => {
        upgradeStates.update((prev) => ({
          ...prev,
          [agentId]: {
            phase: "succeeded",
            channel: result.channel,
            channelLabel: result.channelLabel,
            logs: result.logs?.length ? result.logs.slice(-MAX_UI_LOGS) : prev[agentId]?.logs ?? [],
            lastLine: prev[agentId]?.lastLine,
            newVersion: updatedVersion,
            fallbackCommand: result.fallbackCommand,
            releaseUrl: result.releaseUrl ?? info?.releaseUrl,
          },
        }));
        if (info && updatedVersion) {
          updatesById.update((prev) => ({
            ...prev,
            [agentId]: {
              ...info,
              currentVersion: updatedVersion,
              updateAvailable: !reachedTarget && updatedVersion !== info.latestVersion,
            },
          }));
        }
        clearSkippedAgentVersionPref(agentId);
        if (result.agent) adoptAgentProvider(result.agent);
      });
      void refreshAgentsProvider();
      const name = info?.agentName ?? agent?.name ?? agentId;
      toastProvider(
        "success",
        updatedVersion
          ? tf("{name} updated to v{version}", "{name} 已更新至 v{version}", { name, version: updatedVersion })
          : tf("{name} updated", "{name} 已完成更新", { name }),
      );
    } else {
      upgradeStates.update((prev) => ({
        ...prev,
        [agentId]: {
          phase: "failed",
          channel: result.channel,
          channelLabel: result.channelLabel,
          logs: result.logs?.length ? result.logs.slice(-MAX_UI_LOGS) : prev[agentId]?.logs ?? [],
          lastLine: prev[agentId]?.lastLine,
          error: result.error,
          fallbackCommand: result.fallbackCommand || info?.upgradeCommand,
          releaseUrl: result.releaseUrl ?? info?.releaseUrl,
        },
      }));
      const name = info?.agentName ?? agent?.name ?? agentId;
      toastProvider("warning", tf("Could not update {name}", "{name} 更新未完成", { name }));
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    upgradeStates.update((prev) => ({
      ...prev,
      [agentId]: {
        phase: "failed",
        channel: info?.channel,
        channelLabel: info?.channelLabel,
        logs: prev[agentId]?.logs ?? [],
        lastLine: prev[agentId]?.lastLine,
        error: message,
        fallbackCommand: info?.upgradeCommand,
        releaseUrl: info?.releaseUrl,
      },
    }));
    const name = info?.agentName ?? agent?.name ?? agentId;
    toastProvider("warning", tf("Could not update {name}", "{name} 更新未完成", { name }));
    return undefined;
  }
}

/** Upgrades all currently available high-confidence CLIs sequentially (avoids package-manager lock contention). */
export async function upgradeAllAgentClis(): Promise<void> {
  const targets = availableCliUpdates().filter((item) => item.canAutoUpgrade && isAgentEligible(item.agentId));
  for (const target of targets) {
    await upgradeAgentCli(target.agentId);
  }
}

/** Persists a skip for `(agentId, latestVersion)` so this version won't prompt again. */
export function skipAgentCliUpdate(agentId: string, version?: string) {
  const targetVersion = version ?? updatesById()[agentId]?.latestVersion;
  if (!agentId || !targetVersion) return;
  skipAgentVersionPref(agentId, targetVersion);
  void backend().skipAgentCliUpdate?.(agentId, targetVersion).catch(() => undefined);
}

/** Skips all currently surfaced unskipped CLI updates at their current target versions. */
export function skipVisibleCliUpdates() {
  const list = availableCliUpdates();
  for (const item of list) {
    skipAgentCliUpdate(item.agentId, item.latestVersion);
  }
}

/** Hides the floating reminder card for the remainder of this app run. */
export function remindLaterCliUpdates() {
  dismissedForRun.set(true);
}

export function clearCliUpgradeState(agentId: string) {
  upgradeStates.update((prev) => {
    if (!(agentId in prev)) return prev;
    const next = { ...prev };
    delete next[agentId];
    return next;
  });
}

// ── Delayed Background Schedule ──────────────────────────────────────────────

const DEFAULT_BOOT_DELAY_MS = 12_000; // 12s after boot — never blocks startup/first paint
const DEFAULT_WAKE_INTERVAL_MS = 6 * 3_600_000; // re-evaluates 18h cache TTL while long-lived
const TIMERS_KEY = "__pipiAgentCliUpdateTimers";

let bootDelayMs = DEFAULT_BOOT_DELAY_MS;
let wakeIntervalMs = DEFAULT_WAKE_INTERVAL_MS;

interface CliUpdateTimers {
  delay?: ReturnType<typeof setTimeout>;
  interval?: ReturnType<typeof setInterval>;
}

function timers(): CliUpdateTimers {
  const g = globalThis as Record<string, unknown>;
  let t = g[TIMERS_KEY] as CliUpdateTimers | undefined;
  if (!t) {
    t = {};
    g[TIMERS_KEY] = t;
  }
  return t;
}

export function stopAgentCliUpdateChecks() {
  const t = timers();
  if (t.delay !== undefined) clearTimeout(t.delay);
  if (t.interval !== undefined) clearInterval(t.interval);
  t.delay = undefined;
  t.interval = undefined;
}

/** Starts delayed, throttled background CLI update checks (silent when disabled or offline). */
export function startAgentCliUpdateChecks() {
  stopAgentCliUpdateChecks();
  if (!backend().checkAgentCliUpdates) return;
  const owningBackend = backend();
  const t = timers();
  t.delay = setTimeout(() => {
    t.delay = undefined;
    if (backend() === owningBackend) void checkAgentCliUpdates({ manual: false });
  }, bootDelayMs);
  t.interval = setInterval(() => {
    if (backend() === owningBackend) void checkAgentCliUpdates({ manual: false });
  }, wakeIntervalMs);
}

/** Tests: override boot delay / interval (e.g. fast deterministic checks in Harness). */
export function setAgentCliUpdateTimingForTest(opts: { bootDelayMs?: number; wakeIntervalMs?: number }) {
  bootDelayMs = opts.bootDelayMs ?? DEFAULT_BOOT_DELAY_MS;
  wakeIntervalMs = opts.wakeIntervalMs ?? DEFAULT_WAKE_INTERVAL_MS;
}

export function _resetAgentCliUpdatesForTests() {
  stopAgentCliUpdateChecks();
  activeCheckPromise = undefined;
  bootDelayMs = DEFAULT_BOOT_DELAY_MS;
  wakeIntervalMs = DEFAULT_WAKE_INTERVAL_MS;
  batch(() => {
    updatesById.set({});
    lastCheckedAt.set(undefined);
    checking.set(false);
    dismissedForRun.set(false);
    upgradeStates.set({});
  });
}
