import fs from "fs/promises";
import { platform } from "nsh";
import { AlertDialog } from "nsh/base";
import { queueModeLabel, tf, tr } from "../lib/i18n";
import { workspaceListPath } from "../lib/workspace-path";
import { PiClient, PiError } from "../pi/client";
import type { DaemonClient } from "../pi/daemon";
import type { SessionState } from "../pi/protocol";
import { withoutImageNotes, withoutPreamble, type Row } from "../pi/transcript";
import { allRecents, type RecentItem } from "../views/Sidebar";
import { createSheetOpen } from "../views/create-sheet";
import * as app from "./app";
import { backend } from "./backend";
import { isOnboardingOpen } from "./onboarding";
import { pipFocusState } from "./pip-interactions";
import * as prefs from "./prefs";
import { focusedPane, isTabInSplit, splitDrag } from "./split";
import { openDaemonSessionTab, openSessionTab } from "./tabs";
import { appUpdateVisible } from "./update";

type Args = Record<string, unknown>;
type Options = { signal?: AbortSignal; requester?: { personaId: string; title: string } };
type Context = ReturnType<typeof actionContext>;
type Target = ReturnType<typeof primary>;
type Failure = "not_found" | "conflict" | "busy" | "unavailable" | "invalid_args" | "cancelled";

function fail(code: Failure): never {
  throw Object.assign(new Error(code), { code });
}

function text(value: unknown, max = 4096) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) fail("invalid_args");
  return value;
}

function integer(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail("invalid_args");
  return value;
}

function page<T>(list: T[], { offset = 0, limit = 12 }: Args) {
  const start = integer(offset, 0, list.length);
  const end = Math.min(start + integer(limit, 1, 25), list.length);
  const items: T[] = [];
  let budget = 14_000;
  for (let i = start; i < end; i++) {
    budget -= Buffer.byteLength(JSON.stringify(list[i]), "utf8") + 1;
    if (budget < 0) {
      if (!items.length) fail("unavailable");
      break;
    }
    items.push(list[i]);
  }
  const next = start + items.length;
  return { items, total: list.length, offset: start, nextOffset: next < list.length ? next : undefined };
}

function actionContext(args: Args, { signal, requester }: Options) {
  const view = app.currentView(), conversation = app.conversationKey(), pane = focusedPane();
  const unchanged = () => view === app.currentView() && conversation === app.conversationKey() && pane === focusedPane();
  const only = (...keys: string[]) => {
    if (Object.keys(args).some((key) => !keys.includes(key))) fail("invalid_args");
  };
  function check() {
    if (signal?.aborted) fail("cancelled");
    if (!platform.desktop || !prefs.agentSessionTools()) fail("unavailable");
  }

  async function waitWhile(pending: () => boolean) {
    const until = Date.now() + 45_000;
    while (pending()) {
      check();
      if (Date.now() >= until) fail("busy");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    check();
  }

  function canSend(id: string) {
    if (prefs.agentSendScope() === "all") return true;
    const caller = app.personalAgents().find((s) => !s.parentId && (s.personaId ?? "default") === requester?.personaId);
    return caller && (caller.id === id || app.descendantTopologyOf(caller.id).some((s) => s.id === id));
  }

  function ready(empty = false) {
    check();
    if (app.isSwitching() || app.isSnapshotPending() || app.isRenaming() || app.pendingDialog() || app.isPaletteOpen() ||
        app.hasPendingPersonaBurst() || pipFocusState() || splitDrag() || createSheetOpen() || isOnboardingOpen() || appUpdateVisible()) fail("busy");
    if (empty && (focusedPane() !== "primary" || app.isStageView() || app.composerDraft() ||
        app.composerAttachments().length || app.composerFiles().length || app.composerDocs().length)) fail("busy");
  }

  function idle(target: Target, empty = false) {
    ready(empty);
    const { sessionId, conversationId, file } = target;
    if (primary(sessionId, conversationId).file !== file) fail("conflict");
    const state = app.sessionState()!;
    if (app.isRunning() || app.isBashRunning() || app.isStopping() || app.daemonRunningOf(sessionId) ||
        state.isCompacting || state.isStreaming || state.pendingMessageCount || (file && app.isSessionRunning(file))) fail("busy");
  }

  function requestedBy() {
    if (!requester?.personaId || !requester.title) fail("unavailable");
    const agent = (requester.title + " (" + requester.personaId + ")").replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/g, " ");
    return tf("Requested by {agent}", "由 {agent} 发起", { agent });
  }

  async function confirm(title: string, detail: string) {
    ready();
    if (!unchanged()) fail("conflict");
    const { action } = await AlertDialog.show({
      title, description: requestedBy() + "\n\n" + detail,
      actions: [{ id: "cancel", role: "cancel", label: tr("Cancel", "取消") }, { id: "confirm", label: tr("Confirm", "确认") }],
    });
    if (action !== "confirm") fail("cancelled");
    ready();
    if (!unchanged()) fail("conflict");
  }

  check();
  return { only, check, waitWhile, ready, idle, confirm, requestedBy, canSend, unchanged, signal };
}

function primary(id: string, conversationId?: string) {
  const current = app.currentDaemonSession();
  const state = app.sessionState();
  if (app.isSwitching() || app.isSnapshotPending() || app.sidecarPhase().name !== "ready") fail("busy");
  if (!current || current.id !== id || !state?.sessionId || app.currentView().name !== "chat" || focusedPane() !== "primary" ||
      (conversationId && state.sessionId !== conversationId) || (current.file && current.file !== state.sessionFile)) fail("conflict");
  return { sessionId: id, conversationId: state.sessionId, file: state.sessionFile };
}

function history(archived: boolean, match: { file?: string; cwd?: string; query?: string }) {
  const rows: (RecentItem & { archivedAt?: number })[] = archived ? app.archivedSessionItems() : allRecents();
  return rows.flatMap(({ session, child, cwd, archivedAt }) => {
    const live = child ? app.daemonSessionOfId(child.id) : app.daemonSessionByFile(session?.path);
    const file = session?.path ?? live?.file;
    if ((match.file && match.file !== file) || live?.persona || (file && app.isPersonaSessionPath(file)) || (!session && !live)) return [];
    const folder = cwd ?? app.projectCwdOf(live!.cwd, live);
    if (match.cwd && match.cwd !== folder) return [];
    const title = session ? app.sessionDisplayTitle(session) : app.daemonSessionTitle(live!);
    const { query } = match;
    if (query && ![title, folder, session?.firstMessage ?? app.findKnownSessionSummary(file)?.firstMessage].some((v) => v?.toLowerCase().includes(query))) return [];
    return [{
      file, sessionId: live?.id, cwd: folder, title: title.length > 160 ? title.slice(0, 159) + "…" : title,
      agentId: session?.agentId ?? live?.agentId, modified: session?.modified ?? live?.lastActive, archivedAt,
    }];
  });
}

function saved(file: string, archived = prefs.isSessionArchived(file)) {
  const [item] = history(archived, { file });
  if (!item) fail("not_found");
  return item;
}

async function openChat({ ready, waitWhile }: Context, sessionId: string | undefined, file: string | undefined, newTab: unknown) {
  if (newTab !== undefined && typeof newTab !== "boolean") fail("invalid_args");
  ready(true);
  const live = app.daemonSessionOfId(sessionId);
  const item = file ? saved(file) : undefined;
  if (sessionId && !live) fail("not_found");
  const ref = file ?? live?.file ?? `daemon:${sessionId}`;
  if (isTabInSplit({ kind: "chat", ref }) || (app.currentView().name === "doc" && !newTab)) fail("conflict");
  if (file) await openSessionTab(file, item!.cwd, { newTab, agentId: item!.agentId });
  else openDaemonSessionTab(sessionId!, { newTab });
  await waitWhile(() => app.isSwitching() || app.isSnapshotPending());
  const shown = primary(sessionId ?? item?.sessionId ?? app.currentDaemonId() ?? "");
  if (file && shown.file !== file) fail("conflict");
  return shown;
}

async function project(action: string, args: Args, { only, ready, confirm, check, requestedBy, unchanged }: Context) {
  const list = prefs.recentWorkspaces();
  const directory = async (cwd: string) => {
    if (!(await fs.stat(cwd).catch(() => undefined))?.isDirectory()) fail("not_found");
    if (!unchanged() || list !== prefs.recentWorkspaces()) fail("conflict");
  };
  if (action === "project.list") {
    only("offset", "limit");
    return page(list.map((cwd, index) => ({
      cwd, index, active: cwd === app.activeProjectPath(), collapsed: prefs.isWorkspaceCollapsed(cwd), missing: app.missingWorkspaces().has(cwd),
    })), args);
  }
  if (action === "project.add") {
    only("cwd");
    ready();
    const cwd = args.cwd === undefined ? await backend().pickFolder(tr("Choose a folder to work in", "选择工作文件夹") + " · " + requestedBy()) : text(args.cwd);
    check();
    if (!cwd) fail("cancelled");
    const absolute = platform.os === "windows" ? /^(?:[a-z]:[\\/]|\\\\)/i.test(cwd) : cwd.startsWith("/");
    if (!absolute || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(cwd) ||
        workspaceListPath(cwd) !== cwd || app.isPersonaFolder(cwd) || app.isChatFolder(cwd)) fail("invalid_args");
    if (args.cwd !== undefined && !list.includes(cwd)) await confirm(tr("Add Folder to Workspaces", "添加到工作区"), cwd);
    await directory(cwd);
    ready();
    if (list.includes(cwd)) return { cwd, added: false };
    if (list.length >= 20) fail("conflict");
    app.addWorkspace(cwd);
    if (!prefs.recentWorkspaces().includes(cwd)) fail("unavailable");
    return { cwd, added: true };
  }
  const cwd = text(args.cwd);
  if (!list.includes(cwd)) fail("not_found");
  if (action === "project.move") {
    only("cwd", "index");
    const index = integer(args.index, 0, list.length - 1);
    const next = list.filter((path) => path !== cwd);
    next.splice(index, 0, cwd);
    ready();
    prefs.reorderWorkspaces(next);
    if (prefs.recentWorkspaces()[index] !== cwd) fail("conflict");
    return { cwd, index };
  }
  if (action === "project.collapse") {
    only("cwd", "collapsed");
    if (typeof args.collapsed !== "boolean") fail("invalid_args");
    ready();
    prefs.setWorkspaceCollapsed(cwd, args.collapsed);
    if (prefs.isWorkspaceCollapsed(cwd) !== args.collapsed) fail("conflict");
    return { cwd, collapsed: args.collapsed };
  }
  if (app.missingWorkspaces().has(cwd)) fail("not_found");
  const open = async (path: string) => {
    ready(true);
    if (!unchanged() || !prefs.recentWorkspaces().includes(cwd)) fail("conflict");
    await app.openWorkspace(path);
    if (app.workspacePath() !== path || app.currentView().name !== "chat" || app.isSwitching() || app.sidecarPhase().name !== "ready") fail("conflict");
    return primary(app.currentDaemonId() ?? "").sessionId;
  };
  if (action === "project.open") {
    only("cwd");
    await directory(cwd);
    return { cwd, sessionId: await open(cwd) };
  }
  const { worktreeStatus, createWorktree } = backend();
  if (!worktreeStatus) fail("unavailable");
  if (action === "project.git") {
    only("cwd", "offset", "limit");
    const { worktrees = [], ...status } = await worktreeStatus(cwd);
    if (!prefs.recentWorkspaces().includes(cwd)) fail("conflict");
    return { cwd, ...status, worktrees: page(worktrees, args) };
  }
  if (action !== "project.worktree") fail("invalid_args");
  only("cwd", "label");
  const label = args.label === undefined ? "session" : text(args.label, 48);
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(label)) fail("invalid_args");
  if (!createWorktree) fail("unavailable");
  ready(true);
  const before = await worktreeStatus(cwd);
  if (!before.isGitRepo || !before.headCommit || !/^[a-f0-9]+$/i.test(before.headCommit)) fail("unavailable");
  if (!prefs.recentWorkspaces().includes(cwd)) fail("conflict");
  await confirm(tr("New Isolated Git Worktree", "新建独立 Git 工作树"), [cwd, before.branch, before.headCommit, label].join("\n"));
  const current = await worktreeStatus(cwd);
  ready(true);
  if (!unchanged() || !prefs.recentWorkspaces().includes(cwd) || before.root !== current.root ||
      before.branch !== current.branch || before.headCommit !== current.headCommit) fail("conflict");
  const tree = await createWorktree(cwd, label).catch(() => fail("unavailable"));
  const status = await worktreeStatus(tree.path);
  if (!status.isGitRepo || status.branch !== tree.branch || status.headCommit !== before.headCommit ||
      !status.worktrees?.some((wt) => wt.branch === tree.branch && wt.headCommit?.startsWith(before.headCommit!))) fail("conflict");
  const sessionId = await open(tree.path).catch(() => undefined);
  return { path: tree.path, branch: tree.branch, headCommit: status.headCommit, opened: !!sessionId, sessionId };
}

async function withEngine({ idle, signal }: Context, target: Target, work: (client: PiClient, daemon: DaemonClient, state: SessionState) => Promise<unknown>) {
  idle(target);
  const daemon = await app.automationDaemon();
  idle(target);
  const held = app.currentDaemonSession()!;
  if (!held.loaded) fail("unavailable");
  const { transport, session } = await daemon.attach({ id: held.id, cwd: held.cwd, agentId: held.agentId, viewing: false });
  try {
    idle(target);
    signal?.addEventListener("abort", transport.end, { once: true });
    if (session.id !== held.id || session.file !== target.file || session.agentId !== held.agentId) fail("conflict");
    const client = new PiClient(transport, { onEvent() {}, onUiRequest() {}, onExit() {} });
    const state = await client.request("get_state");
    idle(target);
    if (state.sessionFile !== target.file || state.sessionId !== target.conversationId) fail("conflict");
    if (state.isCompacting || state.isStreaming || state.pendingMessageCount) fail("busy");
    return await work(client, daemon, state);
  } finally {
    signal?.removeEventListener("abort", transport.end);
    transport.end();
  }
}

async function archive(action: string, args: Args, ctx: Context) {
  const { only, ready, idle, confirm } = ctx;
  if (action === "archive.list") {
    only("archived", "cwd", "query", "offset", "limit");
    const { archived = false } = args;
    if (typeof archived !== "boolean") fail("invalid_args");
    const query = args.query === undefined ? "" : text(args.query, 256).trim().toLowerCase();
    const cwd = args.cwd === undefined ? undefined : text(args.cwd);
    return { archived, ...page(history(archived, { query, cwd }), args) };
  }
  const file = text(args.file);
  if (action === "archive.open") {
    only("file", "newTab");
    return openChat(ctx, undefined, file, args.newTab);
  }
  if (action === "archive.put" || action === "archive.restore") {
    only("file");
    const put = action === "archive.put";
    const item = saved(file, !put);
    const available = () => {
      ready(put && app.openFile() === file);
      if (put && app.isSessionRunning(file)) fail("busy");
      if (put && isTabInSplit({ kind: "chat", ref: file })) fail("conflict");
    };
    available();
    if (put) {
      if (app.daemonSessionByFile(file)?.loaded) {
        await confirm(tr("Archive Session", "归档会话"), file);
        available();
        const now = saved(file, false);
        if (now.sessionId !== item.sessionId || now.cwd !== item.cwd) fail("conflict");
      }
      prefs.setSessionArchived(file, true, item.cwd);
      backend().notifyArchive?.(file, true, item.cwd);
    } else {
      const list = prefs.recentWorkspaces();
      if (!list.includes(item.cwd) && item.cwd !== app.workspacePath() && list.length >= 20) fail("conflict");
      app.unarchiveSession(file);
    }
    if (prefs.isSessionArchived(file) !== put || app.archivedSessionItems().some((i) => i.session.path === file) !== put) fail("conflict");
    return { file, archived: put };
  }
  const target = primary(app.currentDaemonId() ?? "");
  if (file !== target.file || app.isPersonaSession() || app.isPersonaSessionPath(file)) fail("conflict");
  const pi = app.activeAgentId() === "pi";
  idle(target, action === "archive.duplicate" || action === "archive.fork");
  if (action === "archive.rename") {
    only("file", "name");
    const name = text(args.name, 120).trim();
    const cwd = app.workspacePath();
    await app.renameSession(name);
    const found = await backend().listSessions(cwd);
    idle(target);
    if (app.sessionState()?.sessionName !== name || !found.some((entry) => entry.path === file && entry.name === name)) fail("unavailable");
    return { file, name };
  }
  if (action === "archive.duplicate") {
    only("file");
    if (!await app.duplicateSession()) fail("unavailable");
    const copy = primary(target.sessionId);
    if (!copy.file || copy.file === file || copy.conversationId === target.conversationId) fail("conflict");
    return copy;
  }
  if (!pi) fail("unavailable");
  if (action === "archive.forkPoints" || action === "archive.fork") {
    const list = action === "archive.forkPoints";
    only("file", ...(list ? ["offset", "limit"] : ["entryId"]));
    const entryId = list ? undefined : text(args.entryId, 256);
    return withEngine(ctx, target, async (client, daemon) => {
      const { messages } = await client.request("get_fork_messages");
      idle(target, !list);
      const clean = (raw: string) => withoutPreamble(withoutImageNotes(raw));
      if (!entryId) return page(messages.map((m) => ({ entryId: m.entryId, preview: clean(m.text).slice(0, 160) })), args);
      if (!messages.some((m) => m.entryId === entryId)) fail("not_found");
      const result = await client.request("fork", { entryId });
      if (result.cancelled) fail("cancelled");
      const branch = await client.request("get_state");
      if (!branch.sessionFile || branch.sessionFile === file || branch.sessionId === target.conversationId) fail("unavailable");
      idle(target, true);
      daemon.reportFile(target.sessionId, branch.sessionFile);
      await openSessionTab(branch.sessionFile, app.workspacePath(), { agentId: "pi" });
      const shown = primary(target.sessionId, branch.sessionId);
      if (shown.file !== branch.sessionFile) fail("conflict");
      ready(true);
      const draft = clean(result.text ?? "");
      if (draft) app.setDraft(draft);
      return { ...shown, draftRestored: Boolean(draft && app.composerDraft() === draft) };
    });
  }
  only("file");
  if (action === "archive.compact") {
    if (!ctx.canSend(target.sessionId)) fail("unavailable");
    await confirm(tr("Compact Context", "压缩上下文"), file);
    return withEngine(ctx, target, async (client) => {
      if (!ctx.canSend(target.sessionId)) fail("conflict");
      const result = await client.request("compact");
      if (!result?.summary || !Number.isFinite(result.tokensBefore)) fail("unavailable");
      return { file, tokensBefore: result.tokensBefore, estimatedTokensAfter: result.estimatedTokensAfter };
    });
  }
  if (action === "archive.export") {
    await confirm(tr("Export as HTML", "导出为 HTML"), file);
    return withEngine(ctx, target, async (client) => {
      const { path } = await client.request("export_html");
      const stat = path && /\.html?$/i.test(path) && await fs.stat(path).catch(() => undefined);
      if (!stat || !stat.isFile() || !stat.size) fail("unavailable");
      return { file, path, bytes: stat.size };
    });
  }
  fail("invalid_args");
}

type Bubble = Extract<Row, { kind: "user" }>;
const bubbles = () => app.transcriptRows().filter((row): row is Bubble => row.kind === "user" && (row.queued || row.deliveryState === "failed"));

async function changeBubble({ ready, confirm, canSend, waitWhile }: Context, action: string, target: Target, messageId: string) {
  const edit = action === "chat.edit";
  const retry = action === "chat.retry";
  ready(edit);
  if (!canSend(target.sessionId)) fail("unavailable");
  const pending = bubbles();
  const row = pending.find((r) => r.id === messageId);
  if (!row || (retry ? row.deliveryState !== "failed" : !row.queued)) fail("not_found");
  const payload = row.deliveryPayload;
  if (!payload || payload.wire !== row.text || payload.text !== row.text || (payload.ids?.length ?? 1) > 1 ||
      !row.text.trim() || row.text.length > 800 || /[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/.test(row.text) ||
      (retry && (/^\s*[!/]/.test(row.text) || payload.images.length))) fail("unavailable");
  const queue = app.messageQueue();
  if (!retry) {
    const waiting = pending.filter((item) => item.queued).map((item) => item.deliveryPayload);
    const modes = new Map(waiting.map((item) => [item?.wire, item?.mode]));
    const wires = [...queue.steering, ...queue.followUp];
    if (wires.length !== waiting.length || modes.size !== wires.length || new Set(wires).size !== wires.length ||
        !queue.steering.every((wire) => modes.get(wire) === "steer") || !queue.followUp.every((wire) => modes.get(wire) === "followUp")) fail("conflict");
  }
  const title = retry ? tr("Retry message", "重发消息") : edit ? tr("Edit queued message", "编辑排队消息") : tr("Remove from queue", "从队列中移除");
  const images = payload.images.length ? " · " + tr("Images", "图片") + " × " + payload.images.length : "";
  await confirm(title, target.sessionId + " · " + messageId + images + "\n\n" + row.text);
  ready(edit);
  primary(target.sessionId, target.conversationId);
  if (!canSend(target.sessionId) || !bubbles().includes(row) || app.messageQueue() !== queue) fail("conflict");
  if (retry) {
    await app.retryFailedMessage(messageId);
    const latest = () => {
      primary(target.sessionId, target.conversationId);
      const current = app.transcriptRows().find((r) => r.id === messageId);
      if (current?.kind !== "user" || current.text !== row.text) fail("conflict");
      return current;
    };
    await waitWhile(() => {
      const current = latest();
      return current.deliveryState === "retrying" && !current.queued;
    });
    const after = latest();
    if (after.deliveryState && !after.queued) fail("unavailable");
    return { messageId, delivery: after.queued ? "queued" : "confirmed" };
  }
  await app.takeQueued(messageId, edit);
  primary(target.sessionId, target.conversationId);
  const now = app.messageQueue();
  const kept = (before: string[], after: string[]) => JSON.stringify(before.filter((wire) => wire !== payload.wire)) === JSON.stringify(after);
  if (app.transcriptRows().some((item) => item.id === messageId) || !kept(queue.steering, now.steering) || !kept(queue.followUp, now.followUp) ||
      (edit && (app.composerDraft() !== row.text || app.composerAttachments().length !== payload.images.length))) fail("conflict");
  return { messageId, withdrawn: true, restoredToComposer: edit };
}

function policy(target: Target) {
  const { steeringMode, followUpMode, autoCompactionEnabled } = app.sessionState()!;
  return { ...target, steeringMode, followUpMode, ...(app.activeAgentId() === "pi" ? { autoCompactionEnabled, autoRetry: prefs.autoRetryChoice() ?? true } : {}) };
}

async function setPolicy(ctx: Context, target: Target, key: unknown, value: unknown) {
  const { idle, confirm, canSend } = ctx;
  let title: string, label: string, apply: (client: PiClient) => Promise<void>;
  if ((key === "steeringMode" || key === "followUpMode") && (value === "all" || value === "one-at-a-time")) {
    title = key === "steeringMode" ? tr("Steering messages", "引导消息") : tr("Follow-up messages", "追问消息");
    label = queueModeLabel(value);
    apply = () => key === "steeringMode" ? app.setSteeringMode(value) : app.setFollowUpMode(value);
  } else if ((key === "autoRetry" || key === "autoCompactionEnabled") && typeof value === "boolean") {
    if (app.activeAgentId() !== "pi") fail("unavailable");
    title = key === "autoRetry" ? tr("Retry automatically", "自动重试") : tr("Compact automatically", "自动压缩");
    label = value ? tr("On", "开启") : tr("Off", "已关闭");
    apply = (client) => key === "autoRetry" ? client.request("set_auto_retry", { enabled: value }) : app.setAutoCompaction(value);
  } else fail("invalid_args");
  idle(target);
  if (!canSend(target.sessionId)) fail("unavailable");
  const before = policy(target)[key];
  const scope = key === "autoRetry" ? tr("Settings", "设置") + " · Pi · " : "";
  await confirm(title, scope + target.sessionId + "\n" + label);
  return withEngine(ctx, target, async (client, _, state) => {
    if (!canSend(target.sessionId) || policy(target)[key] !== before || (key !== "autoRetry" && state[key] !== before)) fail("conflict");
    await apply(client);
    idle(target);
    if (key === "autoRetry") {
      if (typeof value !== "boolean" || !canSend(target.sessionId) || policy(target)[key] !== before) fail("conflict");
      prefs.rememberAutoRetry(value);
    } else {
      const verified = await client.request("get_state");
      idle(target);
      if (verified.sessionId !== target.conversationId || verified[key] !== value) fail("conflict");
    }
    const after = policy(target);
    if (after[key] !== value) fail("conflict");
    return after;
  });
}

async function chat(action: string, args: Args, ctx: Context) {
  const { only } = ctx;
  const id = text(args.sessionId, 256);
  switch (action) {
    case "chat.open":
      only("sessionId", "newTab");
      return openChat(ctx, id, undefined, args.newTab);
    case "chat.queue": {
      only("sessionId", "offset", "limit");
      const target = primary(id);
      return { ...target, ...page(bubbles().map((row) => ({
        messageId: row.id, state: row.queued ? "queued" : "failed", mode: row.deliveryPayload?.mode,
        preview: row.text.slice(0, 160), images: row.images,
      })), args) };
    }
    case "chat.edit":
    case "chat.withdraw":
    case "chat.retry":
      only("sessionId", "conversationId", "messageId");
      return changeBubble(ctx, action, primary(id, text(args.conversationId, 256)), text(args.messageId, 256));
    case "chat.policy":
      only("sessionId");
      return policy(primary(id));
    case "chat.setPolicy":
      only("sessionId", "conversationId", "key", "value");
      return setPolicy(ctx, primary(id, text(args.conversationId, 256)), args.key, args.value);
    default:
      fail("invalid_args");
  }
}

export async function runWorkAction(action: string, args: Record<string, unknown>, options: Options = {}): Promise<unknown> {
  const ctx = actionContext(args, options);
  try {
    if (action.startsWith("archive.")) return await archive(action, args, ctx);
    if (action.startsWith("project.")) return await project(action, args, ctx);
    if (action.startsWith("chat.")) return await chat(action, args, ctx);
    fail("invalid_args");
  } catch (error) {
    if (error instanceof PiError) fail("unavailable");
    throw error;
  } finally {
    ctx.check();
  }
}
