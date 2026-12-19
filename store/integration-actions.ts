import { platform, type ViewRef, windowSize } from "nsh";
import { compactLayout } from "../lib/layout";
import { channelTypeForPreset, visiblePersonaPresets } from "../lib/persona-presets";
import manifest from "../nsh.json";
import { PROVIDERS } from "../pi/providers";
import { isZoomOpen } from "../ui/Zoom";
import { channelCard, isAgentInspectorEditing } from "../views/AgentSettingsTab";
import { cliReminderOpen } from "../views/AgentUpdateCard";
import { currentSetupPreset, importSelectionForReview } from "../views/CreateSheet";
import { createSheetOpen, createSheetView, openCreate } from "../views/create-sheet";
import { showPairing } from "../views/Devices";
import { isSettingsNavOpen, setSettingsNavOpen, setupControls } from "../views/Settings";
import { isWallpaperAdjustOpen } from "../views/Wallpaper";
import * as cli from "./agent-updates";
import * as app from "./app";
import { backend } from "./backend";
import { mobileBetaEnabled } from "./mobile-beta";
import { isOnboardingOpen } from "./onboarding";
import { pendingAccessRequest, remoteHostPhase } from "./remote-access";
import { focusedPane, splitDrag } from "./split";
import { appUpdate, appUpdateVisible, checkAppUpdateForReview, dismissAppUpdate, openAppUpdateCard } from "./update";
import { wechatQrState } from "./wechat-qr";

function fail(code: "invalid_args" | "not_found" | "unavailable" | "busy" | "conflict" | "cancelled"): never {
  throw Object.assign(new Error(code), { code });
}

function id(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(value)) fail("invalid_args");
  return value;
}

function version(value?: string) {
  return typeof value === "string" ? value.match(/^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,48})?$/)?.[0] : undefined;
}

function pipiStatus() {
  const state = appUpdate();
  const offer = "update" in state ? state.update : undefined;
  return {
    version: manifest.version, phase: state.phase, visible: appUpdateVisible(),
    canCheck: !!(backend().checkAppPackage || backend().checkAppUpdate),
    ...(offer && { latest: version(offer.version), kind: offer.kind, manualOnly: offer.canInstall === false }),
    ...(state.phase === "ready" && { stagedOnQuit: !!state.stagedOnQuit, stagingOnQuit: !!state.stagingOnQuit }),
    ...(state.phase === "downloading" && { received: state.received, total: state.total }),
  };
}

function cliStatus() {
  const items = app.availableAgents().filter((a) =>
    a.available && a.enabled !== false && !a.isCustom && cli.isAgentCliUpdateSupported(a.id),
  ).map(({ id: agentId, version: installed }) => {
    const ignored = cli.isAgentCliUpdateIgnored(agentId);
    const offer = ignored ? undefined : cli.cliUpdateFor(agentId);
    return {
      agentId, ignored, current: version(cli.extractSemverSimple(offer?.currentVersion ?? installed)),
      upgrade: cli.cliUpgradeStateFor(agentId)?.phase,
      ...(offer && {
        latest: version(offer.latestVersion), checkedAt: Number.isFinite(offer.checkedAt) ? offer.checkedAt : undefined,
        updateAvailable: offer.updateAvailable === true, skipped: cli.isCliVersionSkipped(agentId, offer.latestVersion),
        canAutoUpgrade: offer.canAutoUpgrade === true,
      }),
    };
  });
  return { checking: cli.cliUpdatesChecking(), visible: !!cliReminderOpen?.(), canCheck: !!backend().checkAgentCliUpdates && items.some((a) => !a.ignored), items };
}

export async function runIntegrationAction(
  action: string, args: Record<string, unknown>,
  options: { signal?: AbortSignal; requester?: { personaId: string; title: string } } = {},
): Promise<unknown> {
  const only = (...keys: string[]) => {
    if (Object.keys(args).some((key) => !keys.includes(key))) fail("invalid_args");
  };
  const check = () => {
    if (options.signal?.aborted) fail("cancelled");
  };
  const waiting = (opened: string) => ({ opened, waitingForLocal: true });
  check();
  if (action === "update.status") {
    only();
    return { pipi: pipiStatus(), cli: cliStatus() };
  }
  if (action === "setup.presets") {
    only();
    return visiblePersonaPresets().map((p) => ({ presetId: p.id, name: p.shortName(), channel: p.channelType }));
  }
  if (action === "setup.providers") {
    only();
    return { providers: PROVIDERS.filter((p) => p.env).map((p) => p.id) };
  }

  const busy = (creating = false) => app.pendingDialog() || pendingAccessRequest() || app.isPaletteOpen() || app.isCompareOpen() ||
    app.isSwitching() || app.isSnapshotPending() || app.isRenaming() || isAgentInspectorEditing() || splitDrag() ||
    ["loading", "waiting", "scanned"].includes(wechatQrState().phase) ||
    isOnboardingOpen() || isZoomOpen() || isWallpaperAdjustOpen() || (createSheetOpen() && action !== "setup.import" && !creating) ||
    (appUpdateVisible() && !(args.target === "pipi" && (action === "update.review" || action === "update.dismiss")));
  if (busy()) fail("busy");
  const view = app.currentView();
  const current = () => !options.signal?.aborted && app.currentView() === view && !busy();
  const verify = (target: ReturnType<typeof app.currentView>) => {
    check();
    if (app.currentView() !== target || busy(action === "setup.preset")) fail("conflict");
    if (target.name === "settings" && compactLayout() && isSettingsNavOpen()) fail("unavailable");
  };
  const mounted = async () => {
    const target = app.currentView();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    verify(target);
  };
  const reveal = async (control: (() => ViewRef | undefined) | undefined, valid = () => true) => {
    if (!control) fail("busy");
    await mounted();
    const node = control();
    if (!node || !valid()) fail("conflict");
    const target = app.currentView();
    node.reveal({ vertical: action === "setup.channel" ? "start" : "center", animated: false });
    await mounted();
    const position = await node.measure();
    verify(target);
    if (node !== control() || !valid()) fail("conflict");
    if (!position || !position.bounds.size.height) fail("unavailable");
    const y = position.pagePosition.y;
    if (y >= windowSize().height || y + position.bounds.size.height <= 0) fail("unavailable");
  };
  const settings = async (section: "agents" | "devices" | "sessions", agentId?: string) => {
    if (agentId) app.showAgentSettings(agentId);
    else app.showSettings(section);
    if (compactLayout()) setSettingsNavOpen(false);
    await mounted();
    const v = app.currentView();
    if (v.name !== "settings" || v.section !== section || v.agent !== agentId) fail("conflict");
  };

  switch (action) {
    case "update.check": {
      only("target");
      if (args.target === "cli") {
        if (cli.cliUpdatesChecking() || cli.anyCliUpgrading()) fail("busy");
        if (!cliStatus().canCheck) fail("unavailable");
        const result = await cli.checkAgentCliUpdates({ manual: true, current });
        check();
        if (!current()) fail("conflict");
        const status = cliStatus();
        if (!result || !status.items.some((a) => a.latest)) fail("unavailable");
        return { cached: result.cached === true, partial: result.partial, ...status };
      }
      if (args.target !== "pipi") fail("invalid_args");
      if (!pipiStatus().canCheck) fail("unavailable");
      const pending = checkAppUpdateForReview(current);
      if (!pending) fail("busy");
      const checked = await pending;
      check();
      if (!checked) fail(current() ? "unavailable" : "conflict");
      return pipiStatus();
    }
    case "update.dismiss":
      only("target");
      if (args.target === "pipi") {
        if (!appUpdateVisible()) fail("not_found");
        dismissAppUpdate();
      } else if (args.target === "cli") {
        if (!cliReminderOpen?.()) fail("not_found");
        cli.remindLaterCliUpdates();
      } else fail("invalid_args");
      return { dismissed: args.target };
    case "update.ignore": {
      only("agentId", "ignored");
      const agentId = id(args.agentId);
      if (typeof args.ignored !== "boolean") fail("invalid_args");
      const item = cliStatus().items.find((a) => a.agentId === agentId);
      if (!item) fail("not_found");
      if (item.upgrade === "running" || cli.cliUpdatesChecking()) fail("busy");
      const agent = app.availableAgentsById().get(agentId);
      const eligible = () => current() && app.availableAgentsById().get(agentId) === agent && cli.cliUpgradeStateFor(agentId)?.phase !== "running";
      await cli.setAgentCliUpdateIgnored(agentId, args.ignored, eligible);
      check();
      if (!eligible() || cli.isAgentCliUpdateIgnored(agentId) !== args.ignored) fail("conflict");
      return { agentId, ignored: args.ignored };
    }
    case "update.review": {
      if (args.target === "pipi") {
        only("target");
        const state = appUpdate();
        if (!("update" in state)) fail("not_found");
        openAppUpdateCard();
        await mounted();
        const now = appUpdate();
        if (!appUpdateVisible() || !("update" in now) || now.update !== state.update) fail("conflict");
        return waiting("pipiUpdate");
      }
      only("target", "agentId");
      if (args.target !== "cli") fail("invalid_args");
      const agentId = id(args.agentId);
      const offer = () => cli.allPendingCliUpdates().find((u) => u.agentId === agentId);
      const item = offer();
      if (!item) fail("not_found");
      const valid = () => item === offer() && cli.cliUpgradeStateFor(agentId)?.phase !== "running";
      if (!valid()) fail("busy");
      await settings("agents");
      if (!valid()) fail("conflict");
      await reveal(setupControls.engine?.(agentId, item.canAutoUpgrade ? "update" : "guide"), valid);
      return waiting(item.canAutoUpgrade ? "cliUpdate" : "cliUpdateGuide");
    }
    case "setup.refresh": {
      only();
      if (cli.cliUpdatesChecking() || cli.anyCliUpgrading()) fail("busy");
      const refreshed = await app.refreshAgents({ force: true, forSetup: current });
      check();
      if (!current()) fail("conflict");
      if (refreshed === undefined) fail("busy");
      if (!refreshed) fail("unavailable");
      const installed = app.availableAgents().filter((a) => a.available);
      return { installed: installed.length, enabled: installed.filter((a) => a.enabled !== false).length };
    }
    case "setup.login":
    case "setup.cli": {
      const login = action === "setup.login";
      only("agentId", ...(login ? ["provider"] : []));
      if (!login && args.agentId === undefined) {
        await settings("sessions");
        await reveal(setupControls.cli?.());
        return waiting("pipiCliInstall");
      }
      const agentId = id(args.agentId);
      const agent = app.availableAgentsById().get(agentId);
      if (!agent) fail("not_found");
      const pi = login && agent.driver === "pi";
      const provider = args.provider === undefined ? undefined : id(args.provider);
      if (provider && !pi) fail("invalid_args");
      if (provider && !PROVIDERS.some((p) => p.id === provider && p.env)) fail("not_found");
      if (login ? !pi && !agent.envVar : !app.hasProbedAgents() || agent.available || !agent.installCommand) fail("unavailable");
      await settings("agents", pi ? agentId : undefined);
      const valid = () => app.availableAgentsById().get(agentId) === agent;
      if (!valid()) fail("conflict");
      await reveal(pi ? setupControls.provider?.(provider) : setupControls.engine?.(agentId, "configure"), valid);
      if (pi && !provider) return waiting("oauthGuide");
      return waiting(login ? "keyEditor" : "engineInstallGuide");
    }
    case "setup.pair": {
      only("target");
      const { target } = args;
      if (target !== "computer" && target !== "ssh") fail("invalid_args");
      if (!mobileBetaEnabled() || remoteHostPhase().name !== "ready") fail("unavailable");
      await settings("devices");
      if (!mobileBetaEnabled()) fail("unavailable");
      await reveal(showPairing?.(target), mobileBetaEnabled);
      return waiting(target === "ssh" ? "sshForm" : "computerPairingForm");
    }
    case "setup.channel": {
      only("channel");
      const { channel } = args;
      if (channel !== "wechat" && channel !== "imessage" && channel !== "slack") fail("invalid_args");
      const persona = app.activePersonaSession();
      const pid = app.activePersonaId();
      if (view.name !== "chat" || focusedPane() !== "primary" || !pid || channelTypeForPreset(persona?.presetId) !== channel) fail("not_found");
      const valid = () => {
        const status = app.channelStatus(channel);
        if (channel === "imessage" && (platform.os !== "macos" || status.meta?.platformSupported === false)) fail("unavailable");
        return (!status.boundPersonaId && status.status !== "connected") || status.boundPersonaId === pid;
      };
      if (!valid()) fail("conflict");
      app.openPersonaInspector(pid);
      await reveal(() => app.activePersonaId() === pid && focusedPane() === "primary" ? channelCard?.(pid, channel) : undefined, valid);
      return waiting("channelCard");
    }
    case "setup.preset": {
      only("presetId");
      const presetId = id(args.presetId);
      const preset = visiblePersonaPresets().find((p) => p.id === presetId);
      if (!preset) fail("not_found");
      openCreate({ presetId: preset.id });
      await mounted();
      if (currentSetupPreset?.() !== preset.id) fail("conflict");
      return waiting("preset");
    }
    case "setup.import": {
      only("selection");
      const { selection } = args;
      if (selection !== undefined && selection !== "all" && selection !== "none" && selection !== "default") fail("invalid_args");
      if (view.name !== "create" || createSheetView() !== "import") fail("not_found");
      const selected = importSelectionForReview?.(selection);
      if (selected === undefined) fail("busy");
      return { selected, waitingForLocal: true };
    }
    default: fail("invalid_args");
  }
}
