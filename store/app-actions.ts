import { platform } from "nsh";
import { AlertDialog } from "nsh/base";
import { tf, tr } from "../lib/i18n";
import { SETTINGS_SECTIONS } from "../lib/settings-sections";
import { COAT_IDS } from "../mascot/geometry";
import type { AppActions } from "../pi/daemon";
import { createSheetOpen, openCreate } from "../views/create-sheet";
import { closeFind, isFindOpen, searchConversation, type FindTarget } from "../views/FindBar";
import { searchPalette } from "../views/Palette";
import * as app from "./app";
import { runPreferenceAction } from "./app-preferences";
import { backend, NoPickerError } from "./backend";
import { runDocAction } from "./doc-actions";
import { docTabTitle, refreshNotes, resetDocsFolder } from "./docs";
import { groupById } from "./groups";
import { runIntegrationAction } from "./integration-actions";
import { mobileBetaEnabled } from "./mobile-beta";
import { isOnboardingOpen } from "./onboarding";
import { refreshNotificationPermission } from "./notifications";
import {
  autoArchiveDays, desktopNotifications, docsFolder, externalEditor, prefsReady, resetFontSizes,
  setDesktopNotifications, setDocsFolderPref, setWallpaperFolderPref, sidebarMode,
} from "./prefs";
import * as split from "./split";
import * as tabs from "./tabs";
import { automationOf, loadAutomations } from "./triggers";
import { appUpdateVisible } from "./update";
import { runWorkAction } from "./work-actions";

let pendingPicker: string | null = null;

type Options = Parameters<AppActions["run"]>[2];
type ErrorCode = "not_found" | "conflict" | "busy" | "unavailable" | "invalid_args" | "cancelled";

function failure(code: ErrorCode, message: string = code) {
  return Object.assign(new Error(message), { code });
}

function checkActive(options: Options) {
  if (options.signal?.aborted) throw failure("cancelled");
  if (!platform.desktop || !prefsReady()) throw failure("unavailable");
  const by = options.requester;
  if (by && persona(by.personaId).title !== by.title) throw failure("conflict");
}

function busy() {
  return isOnboardingOpen() || appUpdateVisible() || app.pendingDialog() || app.isRenaming() || split.splitDrag() || createSheetOpen();
}

function checkpoint(options: Options) {
  const state = () => [
    backend(), app.currentView(), app.currentDaemonId(), app.activeProjectPath(), tabs.activeTabId(), split.splitTarget(),
    split.focusedPane(), app.personaInspector(), options.requester && persona(options.requester.personaId).id,
  ];
  const before = state();
  return () => {
    checkActive(options);
    if (busy() || app.isPaletteOpen() || app.isSwitching() || app.isSnapshotPending() || state().some((entry, i) => entry !== before[i])) throw failure("conflict");
  };
}

const label = (name: string) => name.replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();

async function confirmChange(options: Options, title: string, detail: string) {
  checkActive(options);
  const by = options.requester;
  if (!by) throw failure("unavailable");
  const requester = tf("Requested by {agent}", "由 {agent} 发起", { agent: `${label(by.title)} (${label(by.personaId)})` });
  const result = await AlertDialog.show({
    title,
    description: `${requester}\n\n${detail}`,
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Apply", "应用"), id: "apply" },
    ],
  });
  if (result.action !== "apply") throw failure("cancelled");
}

async function pick(target: "wallpaper" | "wallpaperFolder" | "docsFolder", options: Options) {
  const image = target === "wallpaper";
  const docs = target === "docsFolder";
  const title = image ? tr("Choose wallpaper", "选择壁纸（图片 / 视频 / project.json）")
    : docs ? tr("Choose documents folder", "选择文档文件夹") : tr("Choose wallpaper folder", "选择壁纸文件夹");
  const select = image ? backend().pickImage : backend().pickFolder;
  if (!select || !options.requester) throw failure("unavailable");
  const recheck = checkpoint(options);
  const current = () => docs ? docsFolder() : app.wallpaperFolder();
  const before = current();
  const wallpaper = app.wallpaper();
  const check = () => {
    recheck();
    if (current() !== before || (!docs && app.wallpaper() !== wallpaper)) throw failure("conflict");
  };
  pendingPicker = target + "Picker";
  try {
    const picked = await select(title);
    check();
    if (!picked) throw failure("cancelled");
    await confirmChange(options, title, label(picked));
    check();
    if (docs) {
      setDocsFolderPref(picked);
      await refreshNotes();
    } else if (image) {
      if (!await app.setWallpaperFromPath(picked)) throw failure("unavailable");
    } else {
      setWallpaperFolderPref(picked);
      if (!wallpaper) await app.randomWallpaper(picked);
    }
    return { opened: pendingPicker, waitingForLocal: false, applied: true };
  } catch (error) {
    if (error instanceof NoPickerError) throw failure("unavailable");
    throw error;
  } finally {
    pendingPicker = null;
  }
}

function text(value: unknown, max = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) throw failure("invalid_args", "Expected a nonempty string within the allowed length");
  return value;
}

function choice<T extends string>(value: unknown, values: readonly T[]): T {
  if (!values.includes(value as T)) throw failure("invalid_args", `Expected one of ${values.join(", ")}`);
  return value as T;
}

function index(value: unknown, max: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) throw failure("invalid_args", `Expected an integer from 0 to ${max}`);
  return value;
}

function findTarget(): FindTarget | undefined {
  if (app.isStageView()) return;
  const secondary = split.focusedPane() === "split" && split.isSplitOpen();
  const kind = secondary ? split.splitTarget()?.kind : app.currentView().name;
  if (kind === "chat") return secondary ? "split-chat" : "primary-chat";
  if (kind === "group") return secondary ? "split-group" : "primary-group";
}

function splitSessionId() {
  const target = split.splitTarget();
  if (target?.kind !== "chat") return;
  const live = split.splitLiveSession();
  return (live?.key === (target.file || target.ref) ? live.daemonId() : undefined) ?? target.daemonId;
}

function status() {
  const view = app.currentView();
  const pane = split.splitState();
  const target = findTarget();
  const switching = app.isSwitching() || app.isSnapshotPending();
  const secondary = !app.isStageView() && split.focusedPane() === "split";
  const sessionId = secondary ? splitSessionId() : view.name === "chat" && !switching ? app.currentDaemonId() : undefined;
  return {
    view: view.name,
    ...(view.name === "settings" ? { section: view.section, agentId: view.agent ?? null } : {}),
    groupId: secondary ? (pane?.target.kind === "group" ? pane.target.groupId : null) : view.name === "group" ? view.groupId : null,
    sessionId: sessionId ?? null, activeTabId: tabs.activeTabId() ?? null, tabCount: tabs.openTabs().length,
    switching, pendingPicker, sidebar: sidebarMode(), pane: split.focusedPane(),
    split: pane && { side: pane.side, ratio: pane.ratio, kind: pane.target.kind },
    inspector: app.personaInspector().open ? app.personaInspector().personaId : null,
    palette: app.isPaletteOpen(), find: target && isFindOpen(target) ? target : null,
  };
}

async function afterSwitch() {
  if (app.isSwitching()) await app.waitForChange();
  return status();
}

function selectedTab(id: unknown) {
  const key = text(id, 4096);
  const tab = tabs.openTabs().find((t) => tabs.tabId(t) === key);
  if (!tab) throw failure("not_found", "Tab not open. Refresh tab.list");
  return tab;
}

function focus(pane: split.FocusedPane) {
  split.focusPane(pane);
  split.focusPaneSurface(pane);
}

function persona(id: unknown) {
  const key = text(id);
  const session = app.personalAgents().find((s) => (s.personaId ?? "default") === key);
  if (!session) throw failure("not_found", "Unknown Super Agent. Refresh sessions_list");
  return session;
}

async function revealSession(sessionId: string, newTab = false) {
  if (!app.daemonSessionOfId(sessionId)) throw failure("not_found", "Unknown session. Refresh sessions_list");
  if (split.isTabInSplit({ kind: "chat", ref: `daemon:${sessionId}` })) {
    app.leaveStage();
    focus("split");
    return "split";
  }
  tabs.openDaemonSessionTab(sessionId, { newTab });
  await app.waitForChange();
  if (app.currentDaemonId() !== sessionId || app.currentView().name !== "chat" || app.sidecarPhase().name !== "ready") {
    throw failure("conflict", "The desktop did not switch to the requested session");
  }
  return "primary";
}

function board(zone: unknown) {
  switch (zone) {
    case "rail": return app.railPersonaIds();
    case "grid": return app.pinnedPersonalAgentIds();
    case "list": return app.listedPersonalAgentIds();
    default: throw failure("invalid_args", "Expected rail, grid or list");
  }
}

async function preference(action: string, key: unknown, value: unknown, options: Options) {
  if (action === "prefs.list") return runPreferenceAction(action, key, value);
  const editor = externalEditor();
  const recheck = checkpoint(options);
  const entry = await runPreferenceAction("prefs.get", key, undefined).catch(() => { throw failure("invalid_args"); });
  if (action === "prefs.get") return entry;
  recheck();
  if (key === "externalEditor" && externalEditor() !== editor) throw failure("conflict");
  if (!("available" in entry) || !entry.available) throw failure("unavailable");
  if (entry.choices && !entry.choices.some((choice) => choice === value)) throw failure("invalid_args");
  if (key === "autoArchiveDays" && typeof value === "number" && value > 0) {
    await confirmChange(options, tr("Archive inactive conversations", "自动归档无活动的对话"), tf("After {days} days", "{days} 天后", { days: value }));
    recheck();
    if (autoArchiveDays() !== entry.value) throw failure("conflict");
  }
  if (key === "desktopNotifications" && value === true) {
    const permission = await refreshNotificationPermission();
    recheck();
    if (desktopNotifications() !== entry.value) throw failure("conflict");
    if (permission !== "granted") {
      app.showSettings("general");
      return { key, value: entry.value, applied: false, opened: "settings", section: "general", waitingForLocal: true };
    }
    setDesktopNotifications(true);
    return { key, value, applied: true };
  }
  return runPreferenceAction(action, key, value).catch(() => { throw failure("range" in entry ? "invalid_args" : "unavailable"); });
}

export async function runAppAction(action: string, args: Record<string, unknown>, options: Options = {}): Promise<unknown> {
  checkActive(options);
  if (!args || typeof args !== "object" || Array.isArray(args) || ![null, Object.prototype].includes(Object.getPrototypeOf(args))) throw failure("invalid_args", "Expected plain object arguments");
  if (typeof action !== "string" || Object.keys(args).some((key) => ["signal", "requester", "__proto__", "prototype", "constructor"].includes(key))) throw failure("invalid_args");
  if (action.startsWith("doc.") || action.startsWith("message.")) return runDocAction(action, args, options);
  if (action.startsWith("archive.") || action.startsWith("project.") || action.startsWith("chat.")) return runWorkAction(action, args, options);
  if (action.startsWith("update.") || action.startsWith("setup.")) {
    if (pendingPicker) throw failure("busy");
    return runIntegrationAction(action, args, options);
  }
  const only = (...keys: string[]) => {
    if (Object.keys(args).some((key) => !keys.includes(key))) throw failure("invalid_args", "Unexpected argument. Check action help");
  };
  const page = <T>(list: readonly T[]) => {
    const offset = args.offset === undefined ? 0 : index(args.offset, list.length);
    return { total: list.length, offset, items: list.slice(offset, offset + 25) };
  };
  const waiting = (opened: string) => ({ opened, waitingForLocal: true });
  switch (action) {
    case "app.status":
      only();
      return status();
    case "prefs.list":
    case "prefs.get":
      only(...(action === "prefs.list" ? [] : ["key"]));
      return preference(action, args.key, args.value, options);
    case "tab.list": {
      only("offset");
      const result = page(tabs.openTabs());
      return { ...result, activeTabId: tabs.activeTabId() ?? null, items: result.items.map((tab) => ({
        tabId: tabs.tabId(tab), kind: tab.kind, sessionId: tabs.chatTabSession(tab)?.id ?? null, inSplit: split.isTabInSplit(tab),
        title: (tab.kind === "doc" ? docTabTitle(tab.ref) : tabs.chatTabTitle(tab)).slice(0, 160),
      })) };
    }
    case "persona.order":
      only("zone", "offset");
      return page(board(args.zone));
  }
  if (pendingPicker || busy()) {
    throw failure("busy", "Finish the current interaction on the desktop first");
  }
  if (app.isPaletteOpen() && !(action === "view.close" && args.panel === "palette") && !(action === "view.search" && args.scope === "palette")) {
    throw failure("busy", "Close the command palette first");
  }
  switch (action) {
    case "prefs.set":
      only("key", "value");
      return preference(action, args.key, args.value, options);
    case "app.pick": {
      only("target");
      const target = choice(args.target, ["wallpaper", "wallpaperFolder", "docsFolder"]);
      return pick(target, options);
    }
    case "prefs.reset": {
      only("target");
      const target = choice(args.target, ["fonts", "wallpaper", "wallpaperFolder", "docsFolder"]);
      if (target !== "fonts") {
        const recheck = checkpoint(options);
        const current = target === "wallpaper" ? app.wallpaper : target === "wallpaperFolder" ? app.wallpaperFolder : docsFolder;
        const before = current();
        const title = target === "wallpaper" ? tr("Wallpaper", "壁纸") : target === "wallpaperFolder" ? tr("Wallpaper folder", "壁纸文件夹") : tr("Documents folder", "文档文件夹");
        await confirmChange(options, title, tr("Reset", "恢复默认"));
        recheck();
        if (current() !== before) throw failure("conflict");
      }
      if (target === "fonts") resetFontSizes();
      else if (target === "wallpaper") await app.removeWallpaper();
      else if (target === "wallpaperFolder") app.clearWallpaperFolder();
      else await resetDocsFolder();
      return { reset: target };
    }
    case "prefs.shuffle": {
      only();
      const previous = app.wallpaperSource();
      if (!app.wallpaperFolder() || !await app.randomWallpaper()) throw failure("not_found", "No usable wallpaper in the configured folder");
      return { applied: true, changed: previous !== app.wallpaperSource() };
    }
    case "view.settings": {
      only("section", "agentId");
      const sections = SETTINGS_SECTIONS.map((s) => s.id);
      if (mobileBetaEnabled()) sections.push("devices");
      const section = args.section === undefined ? (args.agentId === undefined ? "general" : "agents") : choice(args.section, sections);
      if (args.agentId !== undefined) {
        const agentId = text(args.agentId);
        if (section !== "agents" || !app.availableAgentsById().has(agentId)) throw failure("invalid_args", "Expected a known agentId in the agents section");
        app.showAgentSettings(agentId);
      } else app.showSettings(section);
      return { ...waiting("settings"), section, ...(args.agentId ? { agentId: args.agentId } : {}) };
    }
    case "view.search": {
      only("scope", "query");
      const scope = choice(args.scope, ["palette", "conversation"]);
      const query = args.query === undefined ? "" : text(args.query, 512);
      if (scope === "palette") searchPalette(query);
      else {
        const target = findTarget();
        const switching = target?.startsWith("primary-") && (app.isSwitching() || app.isSnapshotPending());
        if (!target || switching || !searchConversation(target, query)) throw failure("conflict", "Focus a visible conversation first");
      }
      return { opened: scope, query, waitingForLocal: scope === "palette" || !query };
    }
    case "view.close": {
      only("panel");
      const panel = choice(args.panel, ["stage", "palette", "find", "inspector", "split"]);
      if (panel === "stage") app.leaveStage();
      if (panel === "palette") app.setPaletteOpen(false);
      if (panel === "find") {
        const target = findTarget();
        if (!target) throw failure("conflict", "Focus a conversation first");
        closeFind(target);
      }
      if (panel === "inspector") app.closePersonaInspector();
      if (panel === "split") split.closeSplit();
      return status();
    }
    case "view.compare":
      only();
      app.openCompareStage();
      return waiting("compare");
    case "view.models":
      only();
      if (app.currentView().name !== "chat" || split.focusedPane() !== "primary") throw failure("conflict", "Focus the primary chat first");
      app.openModelPicker();
      return { requested: "modelPicker", waitingForLocal: true };
    case "view.automations": {
      only("triggerId", "personaId");
      const triggerId = args.triggerId === undefined ? undefined : text(args.triggerId);
      const personaId = args.personaId === undefined ? undefined : text(args.personaId);
      if (personaId) persona(personaId);
      if (triggerId) {
        if (personaId) throw failure("invalid_args", "Choose triggerId or personaId");
        const recheck = checkpoint(options);
        await loadAutomations();
        recheck();
        if (!automationOf(triggerId)) throw failure("not_found", "Unknown automation");
      }
      app.openAutomationsStage({ triggerId, filterPersonaId: personaId });
      return { opened: "automations", triggerId: triggerId ?? null, personaId: personaId ?? null };
    }
    case "view.group": {
      only("groupId", "side");
      const id = text(args.groupId);
      const group = groupById(id);
      if (!group) throw failure("not_found", "Unknown group");
      const side = args.side === undefined ? undefined : choice(args.side, ["left", "right"]);
      app.leaveStage();
      if (side) split.openSplit({ kind: "group", groupId: id, title: group.name }, side);
      else split.revealGroupChat(id);
      return afterSwitch();
    }
    case "view.split": {
      only("tabId", "side", "ratio", "pane");
      const side = args.side === undefined ? split.splitSide() : choice(args.side, ["left", "right"]);
      const pane = args.pane === undefined ? "split" : choice(args.pane, ["primary", "split"]);
      const ratio = args.ratio;
      if (ratio !== undefined && (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < split.SPLIT_RATIO_MIN || ratio > split.SPLIT_RATIO_MAX)) throw failure("invalid_args", "Invalid split ratio");
      const tab = args.tabId === undefined ? undefined : selectedTab(args.tabId);
      app.leaveStage();
      if (tab && !split.isTabInSplit(tab)) split.openSplit(split.splitTargetFromTab(tab), side);
      else if (!split.isSplitOpen()) split.toggleSplitView(side);
      else if (side !== split.splitSide()) split.swapSplitSide();
      if (ratio !== undefined) split.setSplitRatio(ratio);
      focus(pane);
      return afterSwitch();
    }
    case "view.promote":
      only();
      if (!split.isSplitOpen()) throw failure("conflict", "Open a split first");
      app.leaveStage();
      split.promoteSplitToPrimary();
      return afterSwitch();
    case "tab.new":
      only("kind");
      if (args.kind === "chat") {
        const recheck = checkpoint(options);
        const cwd = await app.ensureChatFolder();
        recheck();
        await tabs.openNewSessionTab({ newTab: true, cwd });
      } else if (args.kind === "session" || args.kind === undefined) await tabs.openNewSessionTab({ newTab: true });
      else throw failure("invalid_args", "Expected session or chat");
      return status();
    case "tab.open":
    case "persona.open": {
      only(action === "tab.open" ? "sessionId" : "personaId", "newTab");
      if (args.newTab !== undefined && typeof args.newTab !== "boolean") throw failure("invalid_args", "Expected boolean newTab");
      const recheck = checkpoint(options);
      const sessionId = action === "tab.open" ? text(args.sessionId) : args.personaId === "default" ? await app.ensurePersonalAgent() : persona(args.personaId).id;
      recheck();
      if (!sessionId) throw failure("unavailable", "Could not open the Super Agent");
      if (action === "persona.open" && persona(args.personaId).id !== sessionId) throw failure("conflict");
      await revealSession(sessionId, args.newTab);
      return { requested: sessionId, ...status() };
    }
    case "tab.select":
    case "tab.move":
    case "tab.close": {
      if (action === "tab.move") only("tabId", "index");
      else only("tabId");
      const tab = selectedTab(args.tabId);
      const id = tabs.tabId(tab);
      if (action === "tab.move") tabs.moveTab(id, index(args.index, tabs.openTabs().length - 1));
      else if (action === "tab.close") tabs.closeTab(id);
      else if (split.isTabInSplit(tab)) {
        app.leaveStage();
        focus("split");
      } else tabs.selectTab(tab);
      return afterSwitch();
    }
    case "tab.reopen":
      only();
      if (!tabs.reopenClosedTab()) throw failure("not_found", "No closed tab to reopen");
      return afterSwitch();
    case "tab.cycle":
      only("direction");
      tabs.cycleTab(choice(args.direction, ["next", "previous"]) === "next" ? 1 : -1);
      return afterSwitch();
    case "persona.move": {
      only("id", "zone", "index");
      const id = text(args.id);
      const zone = choice(args.zone, ["rail", "grid", "list"]);
      if (!app.personalAgentIds().includes(id)) throw failure("not_found", "Unknown entry. Refresh persona.order");
      const to = index(args.index, board(zone).filter((entry) => entry !== id).length);
      if (zone === "rail") app.moveRailEntry(id, to);
      else app.placePersonalAgent(id, { zone, index: to });
      return { id, zone, index: board(zone).indexOf(id) };
    }
    case "persona.setup": {
      only("view");
      const view = choice(args.view, ["agent", "import", "group"]);
      openCreate({ view });
      return waiting(view);
    }
    case "persona.panel": {
      only("personaId", "tab");
      const id = text(args.personaId);
      const session = persona(id);
      const tab = choice(args.tab, ["settings", "persona", "memory", "automations"]);
      if (tab === "settings") {
        const pane = await revealSession(session.id);
        checkActive(options);
        if (busy() || app.isPaletteOpen() || app.isStageView() || app.isSwitching() || split.focusedPane() !== pane || persona(id).id !== session.id ||
            (pane === "primary" ? app.activePersonaId() !== id : splitSessionId() !== session.id)) throw failure("conflict");
        app.openPersonaInspector(id, pane);
        return { ...waiting("inspector"), personaId: id, pane };
      }
      app.openAgentSpace(id, tab, { automationScope: "persona" });
      return { ...waiting(tab), personaId: id };
    }
    case "persona.rename": {
      only("personaId", "name");
      const session = persona(args.personaId);
      const name = text(args.name, 100).replace(/\s+/g, " ").trim();
      if (session.title !== name) {
        const recheck = checkpoint(options);
        await confirmChange(options, tr("Rename…", "重命名…"), `${label(session.title)} (${args.personaId}) → ${label(name)}`);
        recheck();
        const current = persona(args.personaId);
        if (session.id !== current.id || session.title !== current.title) throw failure("conflict");
        if (!await app.renamePersonalAgent(session.id, name)) throw failure("unavailable", "Could not rename Super Agent");
      }
      return { personaId: args.personaId, name };
    }
    case "persona.coat": {
      only("personaId", "coat");
      const session = persona(args.personaId);
      const coat = choice(args.coat, COAT_IDS);
      if (!await app.setPersonalAgentCoat(session.id, coat)) throw failure("unavailable", "Could not set Super Agent coat");
      return { personaId: args.personaId, coat };
    }
    default: throw failure("invalid_args", "Unknown desktop action");
  }
}
