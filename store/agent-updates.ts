import { batch, computed, signal } from "nsh";
import { supportsAgentCliUpdates } from "../agents/catalog";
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
  ignoredAgentUpdates,
  isAgentUpdateIgnoredPref,
  setAgentUpdateIgnoredPref,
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
export const ignoredAgentUpdateIds = computed(() =>
  ignoredAgentUpdates().filter((id) => supportsAgentCliUpdates(id)),
);

export function isAgentCliUpdateSupported(agentId: string): boolean {
  return supportsAgentCliUpdates(agentId);
}

export function isAgentCliUpdateIgnored(agentId: string): boolean {
  return supportsAgentCliUpdates(agentId) && isAgentUpdateIgnoredPref(agentId);
}

export function cliUpdateFor(agentId: string): AgentCliUpdateInfo | undefined {
  return updatesById()[agentId];
}

export function cliUpgradeStateFor(agentId: string): AgentCliUpgradeState | undefined {
  return upgradeStates()[agentId];
}

export function extractSemverSimple(raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const match = /\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?\b/.exec(raw);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined;
  return `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ""}`;
}

function isSemverUpdateAvailable(currentRaw: string, latestRaw: string): boolean {
  const parse = (raw: string) => {
    const clean = extractSemverSimple(raw);
    if (!clean) return undefined;
    const dash = clean.indexOf("-");
    const core = dash === -1 ? clean : clean.slice(0, dash);
    const pre = dash === -1 ? [] : clean.slice(dash + 1).split(".");
    const [major, minor, patch] = core.split(".").map(Number);
    return { major, minor, patch, pre };
  };
  const cur = parse(currentRaw);
  const lat = parse(latestRaw);
  if (!cur || !lat) return false;
  if (cur.pre.length === 0 && lat.pre.length > 0) return false;
  if (cur.major !== lat.major) return cur.major < lat.major;
  if (cur.minor !== lat.minor) return cur.minor < lat.minor;
  if (cur.patch !== lat.patch) return cur.patch < lat.patch;
  if (cur.pre.length === 0 && lat.pre.length === 0) return false;
  if (cur.pre.length === 0) return false;
  if (lat.pre.length === 0) return true;
  const len = Math.max(cur.pre.length, lat.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= cur.pre.length) return true;
    if (i >= lat.pre.length) return false;
    const a = cur.pre[i];
    const b = lat.pre[i];
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return Number(a) < Number(b);
    if (aNum !== bNum) return aNum;
    return a < b;
  }
  return false;
}

/**
 * Pure reconciler keeping cached `updatesById` consistent with newly probed
 * `agents` after a local Re-scan or upgrade:
 * - Drops stale channel metadata if an agent switched `binaryPath` (or became unavailable/custom);
 * - Updates `currentVersion` and clears `updateAvailable` when the local binary
 *   already reached or surpassed `latestVersion` (preventing `v1.10.0 → v1.10.0`).
 */
export function reconcileAgentUpdatesWithProbedAgents(
  updates: Record<string, AgentCliUpdateInfo>,
  probedAgents: readonly AgentHarnessStatus[],
): Record<string, AgentCliUpdateInfo> {
  if (!Object.keys(updates).length || !probedAgents.length) return updates;
  const byId = new Map(probedAgents.map((a) => [a.id, a]));
  let changed = false;
  const next: Record<string, AgentCliUpdateInfo> = {};

  for (const [id, info] of Object.entries(updates)) {
    const agent = byId.get(id);
    if (!agent) {
      next[id] = info;
      continue;
    }
    if (!agent.available || agent.isCustom) {
      changed = true;
      continue;
    }
    if (agent.binaryPath && info.binaryPath && agent.binaryPath !== info.binaryPath) {
      changed = true;
      continue;
    }
    const probedVer = extractSemverSimple(agent.version || agent.statusText);
    if (probedVer && probedVer !== info.currentVersion) {
      const updateAvailable = isSemverUpdateAvailable(probedVer, info.latestVersion);
      next[id] = {
        ...info,
        currentVersion: probedVer,
        updateAvailable,
        skipped: updateAvailable ? info.skipped : false,
      };
      changed = true;
      continue;
    }
    next[id] = info;
  }

  return changed ? next : updates;
}

let agentSyncGen = 0;
let ignoredSyncGen = 0;
const locallyTouchedIgnored = new Set<string>();
const ignoredOpSeqById = new Map<string, number>();
const confirmedIgnoredById = new Map<string, boolean>();
const rollbackUpdateById = new Map<string, AgentCliUpdateInfo>();
const rollbackUpgradeStateById = new Map<string, AgentCliUpgradeState>();
let ignoreSyncTail: Promise<void> = Promise.resolve();

/** Reconciles `updatesById` and non-running upgrade state against freshly probed `agents`. */
export function syncAgentCliUpdatesWithAgents(probedAgents: readonly AgentHarnessStatus[]) {
  agentSyncGen += 1;
  const current = updatesById();
  const reconciled = reconcileAgentUpdatesWithProbedAgents(current, probedAgents);
  if (reconciled === current) return;
  batch(() => {
    updatesById.set(reconciled);
    upgradeStates.update((prev) => {
      let next: Record<string, AgentCliUpgradeState> | undefined;
      for (const [id, st] of Object.entries(prev)) {
        if (st.phase === "running") continue;
        // Clear stale failed state if the agent's channel changed or was updated outside pipi.
        if (st.phase === "failed" && (!(id in reconciled) || !reconciled[id].updateAvailable)) {
          if (!next) next = { ...prev };
          delete next[id];
        }
      }
      return next ?? prev;
    });
  });
}

/** True when `agentId` is currently installed, enabled, update-supported, non-custom, and not skipped for updates. */
function isAgentEligible(agentId: string): boolean {
  const agent = agentsProvider().find((a) => a.id === agentId);
  return Boolean(
    agent &&
      agent.available === true &&
      agent.enabled !== false &&
      !agent.isCustom &&
      supportsAgentCliUpdates(agent.id) &&
      !isAgentCliUpdateIgnored(agent.id),
  );
}

/** All installed, enabled, update-supported, non-ignored engines that currently have a newer CLI version available (including version-skipped). */
export const allPendingCliUpdates = computed<AgentCliUpdateInfo[]>(() => {
  const map = updatesById();
  const ignored = new Set(ignoredAgentUpdateIds());
  const list: AgentCliUpdateInfo[] = [];
  for (const agent of agentsProvider()) {
    if (!agent.available || agent.enabled === false || agent.isCustom || !supportsAgentCliUpdates(agent.id)) continue;
    if (ignored.has(agent.id)) continue;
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

let activeCheckPromise: Promise<{ cached: boolean; partial: boolean } | void> | undefined;

/**
 * Checks installed & enabled external agent CLIs for updates.
 * - Automatic calls (`manual: false`) respect the user's `agentAutoUpdateCheck` toggle and
 *   the sidecar's 18h cache TTL, and never surface error toasts offline.
 * - Manual calls (`manual: true`) bypass the TTL and report a calm summary toast.
 */
export function checkAgentCliUpdates(options: { manual?: boolean; current?: () => boolean } = {}) {
  const manual = options.manual === true;
  if (!manual && !agentAutoUpdateCheck()) return Promise.resolve();
  const check = backend().checkAgentCliUpdates;
  if (!check) return Promise.resolve();
  if (activeCheckPromise) return activeCheckPromise;

  const installedBuiltins = agentsProvider().filter(
    (a) => a.available && a.enabled !== false && !a.isCustom && supportsAgentCliUpdates(a.id),
  );
  if (installedBuiltins.length === 0) {
    if (manual) toastProvider("info", tr("No installed engines to check", "没有已安装的引擎可检查"));
    return Promise.resolve();
  }

  const ignoredAtStart = ignoredAgentUpdateIds();
  const ignoredSetAtStart = new Set(ignoredAtStart);
  const eligibleAgents = installedBuiltins.filter((a) => !ignoredSetAtStart.has(a.id));
  if (eligibleAgents.length === 0) {
    if (manual) {
      toastProvider("info", tr("All installed engines are skipped for updates", "所有已安装引擎均已跳过更新检查"));
    }
    return Promise.resolve();
  }

  const owningBackend = backend();
  const syncGenAtStart = agentSyncGen;
  const run = (async () => {
    checking.set(true);
    try {
      await ignoreSyncTail;
      if (backend() !== owningBackend || options.current?.() === false) return;
      const currentIgnored = ignoredAgentUpdateIds();
      const currentIgnoredSet = new Set(currentIgnored);
      const agentsToCheck = eligibleAgents.filter((a) => !currentIgnoredSet.has(a.id));
      if (agentsToCheck.length === 0) {
        if (manual) {
          toastProvider("info", tr("All installed engines are skipped for updates", "所有已安装引擎均已跳过更新检查"));
        }
        return;
      }

      const ignoredGenAtCall = ignoredSyncGen;
      const result = await check({ force: manual, agents: agentsToCheck, ignoredAgents: currentIgnored });
      if (backend() !== owningBackend || options.current?.() === false) return;
      if (!result || !result.ok) return;
      if (options.current && result.cached && !result.updates.length && !result.ignoredAgents?.length) return;

      const prevAvailableKeys = new Set(
        Object.values(updatesById())
          .filter((u) => u.updateAvailable)
          .map((u) => `${u.agentId}@${u.latestVersion}`),
      );
      const adoptedIgnored: string[] = [];
      if (ignoredSyncGen === ignoredGenAtCall && Array.isArray(result.ignoredAgents)) {
        for (const rawId of result.ignoredAgents) {
          const id = typeof rawId === "string" ? rawId.trim() : "";
          if (id && supportsAgentCliUpdates(id) && !locallyTouchedIgnored.has(id) && !isAgentUpdateIgnoredPref(id)) {
            adoptedIgnored.push(id);
          }
        }
      }
      const finalIgnoredSet = new Set([...ignoredAgentUpdateIds(), ...adoptedIgnored]);
      const nextMap: Record<string, AgentCliUpdateInfo> = {};
      for (const item of result.updates ?? []) {
        if (finalIgnoredSet.has(item.agentId)) continue;
        nextMap[item.agentId] = item;
      }
      // Only reconcile against `agentsProvider()` if a newer Re-scan actually landed
      // while this async check was in flight; otherwise trust this check's fresher
      // locally re-probed versions instead of reverting to the pre-check snapshot.
      const reconciledMap =
        agentSyncGen !== syncGenAtStart ? reconcileAgentUpdatesWithProbedAgents(nextMap, agentsProvider()) : nextMap;
      const committedUpdates = Object.values(reconciledMap);
      const partial = agentsToCheck.some((a) => !finalIgnoredSet.has(a.id) && reconciledMap[a.id]?.checkedAt !== result.checkedAt);

      // If a brand-new update appeared (or user checked manually), allow the reminder card again.
      const hasNewerOffer = committedUpdates.some(
        (u) =>
          u.updateAvailable &&
          !finalIgnoredSet.has(u.agentId) &&
          skippedAgentVersions()[u.agentId] !== u.latestVersion &&
          !prevAvailableKeys.has(`${u.agentId}@${u.latestVersion}`),
      );

      batch(() => {
        for (const id of adoptedIgnored) {
          setAgentUpdateIgnoredPref(id, true);
        }
        updatesById.set(reconciledMap);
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
        // Update version metadata only for checked engines whose version changed,
        // without triggering a full `refreshAgentsProvider()` probe on skipped engines.
        const byId = new Map(agentsProvider().map((a) => [a.id, a]));
        for (const u of committedUpdates) {
          if (finalIgnoredSet.has(u.agentId) || !u.currentVersion) continue;
          const existing = byId.get(u.agentId);
          if (!existing) continue;
          const existingVer = extractSemverSimple(existing.version || existing.statusText);
          if (existingVer === u.currentVersion && existing.version) continue;
          adoptAgentProvider({
            ...existing,
            version: u.currentVersion,
            statusText:
              existing.statusText && existingVer && existing.statusText.includes(existingVer)
                ? existing.statusText.replace(existingVer, u.currentVersion)
                : existing.statusText,
          });
        }
        const checkedRemaining = agentsToCheck.filter((a) => !finalIgnoredSet.has(a.id));
        if (options.current && (result.cached || partial)) return { cached: result.cached, partial };
        const skippedSupportedCount = installedBuiltins.filter((a) => finalIgnoredSet.has(a.id)).length;
        const pendingCount = committedUpdates.filter((u) => u.updateAvailable && !finalIgnoredSet.has(u.agentId)).length;
        if (checkedRemaining.length === 0) {
          toastProvider("info", tr("All installed engines are skipped for updates", "所有已安装引擎均已跳过更新检查"));
        } else if (pendingCount === 0) {
          if (skippedSupportedCount > 0) {
            toastProvider(
              "info",
              tf("Checked agent CLIs are up to date ({count} skipped)", "已检查的引擎 CLI 均为最新版本（已跳过 {count} 个）", {
                count: skippedSupportedCount,
              }),
            );
          } else {
            toastProvider("success", tr("All enabled agent CLIs are up to date", "所有已启用的引擎 CLI 均已是最新版本"));
          }
        } else {
          toastProvider(
            "info",
            tp(pendingCount, "{count} agent CLI update available", "{count} agent CLI updates available", "{count} 个引擎 CLI 有可用更新"),
          );
        }
      }
      return { cached: result.cached, partial };
    } catch {
      if (manual && backend() === owningBackend && options.current?.() !== false) {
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
  if (!agentId || isAgentCliUpdateIgnored(agentId)) return undefined;
  const info = updatesById()[agentId];
  const agent = agentsProvider().find((a) => a.id === agentId);
  // Prefer the latest live probed `agent.binaryPath` so an install-channel switch
  // never invokes a stale cached path.
  const binaryPath = agent?.binaryPath ?? info?.binaryPath;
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
    if (isAgentCliUpdateIgnored(target.agentId)) continue;
    const liveInfo = updatesById()[target.agentId];
    if (!liveInfo?.updateAvailable || !liveInfo.canAutoUpgrade || !isAgentEligible(target.agentId)) continue;
    await upgradeAgentCli(target.agentId);
  }
}

/** Persists whether update checks are skipped for one engine (`ignored: true`) or resumed (`ignored: false`). */
export function setAgentCliUpdateIgnored(agentId: string, ignored: boolean, current?: () => boolean) {
  const id = agentId.trim();
  if (!id || !supportsAgentCliUpdates(id)) return;
  if (!confirmedIgnoredById.has(id)) {
    confirmedIgnoredById.set(id, isAgentUpdateIgnoredPref(id));
  }
  const currentUpdate = updatesById()[id];
  if (ignored && currentUpdate && !rollbackUpdateById.has(id)) {
    rollbackUpdateById.set(id, currentUpdate);
  }
  const currentUpgradeState = upgradeStates()[id];
  if (ignored && currentUpgradeState && currentUpgradeState.phase !== "running" && !rollbackUpgradeStateById.has(id)) {
    rollbackUpgradeStateById.set(id, currentUpgradeState);
  }
  const owningBackend = backend();
  const opSeq = (ignoredOpSeqById.get(id) ?? 0) + 1;
  ignoredOpSeqById.set(id, opSeq);
  ignoredSyncGen += 1;
  locallyTouchedIgnored.add(id);
  batch(() => {
    setAgentUpdateIgnoredPref(id, ignored);
    if (ignored) {
      updatesById.update((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      upgradeStates.update((prev) => {
        const st = prev[id];
        if (!st || st.phase === "running") return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  });
  const sync = owningBackend.setAgentCliUpdateIgnored;
  if (!sync) {
    confirmedIgnoredById.set(id, ignored);
    rollbackUpdateById.delete(id);
    rollbackUpgradeStateById.delete(id);
    return;
  }
  ignoreSyncTail = ignoreSyncTail
    .catch(() => undefined)
    .then(async () => {
      let ok = false;
      try {
        const res = current?.() === false ? undefined : await sync(id, ignored);
        ok = res?.ok === true && (!current || res.ignoredAgents.includes(id) === ignored);
      } catch {
        ok = false;
      }
      if (ok) {
        if (backend() === owningBackend) {
          confirmedIgnoredById.set(id, ignored);
          if (ignoredOpSeqById.get(id) === opSeq) {
            rollbackUpdateById.delete(id);
            rollbackUpgradeStateById.delete(id);
          }
        }
        return;
      }
      // Roll back to the last backend-confirmed state only if no newer toggle superseded this write.
      if (backend() !== owningBackend || ignoredOpSeqById.get(id) !== opSeq) return;
      const confirmed = confirmedIgnoredById.get(id) ?? false;
      const savedUpdate = rollbackUpdateById.get(id);
      const savedUpgradeState = rollbackUpgradeStateById.get(id);
      rollbackUpdateById.delete(id);
      rollbackUpgradeStateById.delete(id);
      ignoredSyncGen += 1;
      batch(() => {
        setAgentUpdateIgnoredPref(id, confirmed);
        if (!confirmed && savedUpdate && !updatesById()[id]) {
          updatesById.update((prev) => ({ ...prev, [id]: savedUpdate }));
        }
        if (!confirmed && savedUpgradeState && savedUpgradeState.phase !== "running" && !upgradeStates()[id]) {
          upgradeStates.update((prev) => ({ ...prev, [id]: savedUpgradeState }));
        }
      });
      const name = agentsProvider().find((a) => a.id === id)?.name ?? savedUpdate?.agentName ?? id;
      if (current?.() === false) return;
      toastProvider(
        "warning",
        ignored
          ? tf("Could not save skipped update setting for {name}", "无法保存 {name} 的跳过更新设置", { name })
          : tf("Could not resume update checks for {name}", "无法恢复 {name} 的更新检查", { name }),
      );
    });
  return ignoreSyncTail;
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
  agentSyncGen = 0;
  ignoredSyncGen = 0;
  locallyTouchedIgnored.clear();
  ignoredOpSeqById.clear();
  confirmedIgnoredById.clear();
  rollbackUpdateById.clear();
  rollbackUpgradeStateById.clear();
  ignoreSyncTail = Promise.resolve();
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
