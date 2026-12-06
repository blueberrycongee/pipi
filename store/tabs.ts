import * as fs from "fs/promises";
import { batch, cleanup, computed, effect, signal, untracked } from "nsh";
import { plainMarkdown } from "../lib/doc-wire";
import { fileNameOfPath, parentPathOf } from "../lib/file-path";
import { tr, tf } from "../lib/i18n";
import { sessionTitle } from "../pi/sessions";
import {
  activeDaemonSessionCount,
  activeProjectPath,
  attachDoc,
  composerAttachments,
  composerDocs,
  composerDraft,
  currentDaemonSession,
  currentTitle,
  currentView,
  daemonSessionByFile,
  daemonSessionOfId,
  daemonSessionTitle,
  detachDoc,
  docOpener,
  docRefText,
  ensureChatFolder,
  findKnownSessionSummary,
  isChatFolder,
  isRunning,
  isSwitching,
  lastProject,
  newSession,
  newSessionInWorkspace,
  onPersonalAgentCleanup,
  openDaemonSession,
  openSession,
  pendingSession,
  savedSessions,
  sessionState,
  setDraft,
  settleDocRef,
  showChat,
  showDoc,
  toast,
  transcriptRows,
  workspaceSessions,
} from "./app";
import { backend, NoPickerError } from "./backend";
import {
  closeDoc,
  deleteNoteFile,
  docAt,
  docFileContent,
  docIsBlank,
  docPassage,
  docTabTitle,
  docText,
  ensureDoc,
  flushDoc,
  isNote,
  newDocPath,
  notes,
  notesDir,
  refreshNotes,
  syncDoc,
} from "./docs";
import { forgetDocRank, prefsReady, setGroupCollapsed, setOpenTabs, storedOpenTabs } from "./prefs";
import { appForeground } from "../ui/motion";

/**
 * Single-active-stage navigation state: one primary surface at a time — either
 * the active chat session or a Markdown document — with no multi-tab strip.
 *
 * Clicking any session or document in the sidebar, starting a new session
 * (`⌘N`), creating a note (`⌘⇧N`), or dropping a Markdown file replaces the
 * primary stage cleanly in-place without accumulating hidden tabs.
 */

export interface OpenTab {
  kind: "chat" | "doc";
  ref: string;
  /** chat with a `"daemon:"` ref only: the session file it resolved to once. */
  file?: string;
}

export const tabId = (tab: OpenTab) => `${tab.kind}:${tab.ref}`;

const DAEMON_REF = "daemon:";
const DRAFT_REF = "draft:";
const daemonRefId = (ref: string) => (ref.startsWith(DAEMON_REF) ? ref.slice(DAEMON_REF.length) : undefined);
export const isDraftRef = (ref: string) => ref === "" || ref.startsWith(DRAFT_REF);

const stage = signal<OpenTab | undefined>(undefined);
/** At most one entry: the current primary stage surface. */
export const openTabs = computed<OpenTab[]>(() => {
  const cur = stage();
  return cur ? [cur] : [];
});

/**
 * Documents opened by expanding a session's composer draft (`⌘E` / `draftToDoc`):
 * remembers which chat ref they came from so they can return directly to it.
 */
const draftOrigins = signal<Record<string, string>>({});

function clearDraftOrigin(path: string) {
  if (!(path in draftOrigins())) return;
  draftOrigins.update((all) => {
    const next = { ...all };
    delete next[path];
    return next;
  });
}

/** True when the chat surface is an unstarted blank new session (even if Pi assigned a file at boot). */
function isCurrentChatUnstarted(): boolean {
  const pending = pendingSession();
  if (pending) return !pending.file && !pending.daemonId;
  const ds = currentDaemonSession();
  if (ds && (ds.parentId || ds.persona || ds.initiator === "external" || ds.status !== "idle" || ds.unread)) return false;
  if (transcriptRows().length > 0 || (sessionState()?.messageCount ?? 0) > 0 || isRunning()) return false;
  const file = sessionState()?.sessionFile;
  if (file && findKnownSessionSummary(file)) return false;
  return true;
}

/** The shown chat surface's real conversation ref: pending destination, else file, else daemon id, else "". */
function liveChatRef(): string {
  const pending = pendingSession();
  if (pending) {
    if (pending.file) return pending.file;
    if (pending.daemonId) {
      const ds = daemonSessionOfId(pending.daemonId);
      return ds?.file ?? `${DAEMON_REF}${pending.daemonId}`;
    }
    return "";
  }
  const file = sessionState()?.sessionFile;
  if (file) return file;
  const ds = currentDaemonSession();
  if (ds?.file) return ds.file;
  return ds ? `${DAEMON_REF}${ds.id}` : "";
}

/** The underlying chat surface's ref: its file, `"daemon:<id>"` file-less, or `""` when unstarted. */
function currentChatRef(): string {
  return isCurrentChatUnstarted() ? "" : liveChatRef();
}

/** The active stage's id; `undefined` while Settings covers the workspace. */
export const activeTabId = computed(() => {
  const v = currentView();
  if (v.name === "doc") return `doc:${v.docId}`;
  if (v.name === "chat") return `chat:${currentChatRef()}`;
  return undefined;
});

const splitDocPathSource = signal<{ read: () => string | undefined } | undefined>(undefined);

/**
 * Connects the split pane's visible document path to the disk watch and doc
 * lifecycle without introducing a `store/tabs ↔ store/split` import cycle.
 */
export function registerSplitDocPathReader(read: () => string | undefined) {
  splitDocPathSource.set({ read });
}

/** A document left the primary stage without being explicitly closed: flush & settle composer refs, preserving its editor session (caret + undo history). */
function parkDoc(path: string) {
  const text = docText(path);
  if (text !== undefined) settleDocRef(path, text);
  void flushDoc(path);
}

/** A document was explicitly closed or deleted: flush & release its editor session unless the split pane still shows it. */
function letDocGo(path: string) {
  clearDraftOrigin(path);
  const text = docText(path);
  if (text !== undefined) settleDocRef(path, text);
  if (untracked(() => splitDocPathSource()?.read()) === path) return;
  void closeDoc(path);
}

/** Replaces the single primary stage in-place, parking any previous document cleanly. */
function setStage(next: OpenTab) {
  const prev = untracked(stage);
  if (prev && prev.kind === next.kind && prev.ref === next.ref && prev.file === next.file) return;
  stage.set(next);
  if (prev?.kind === "doc" && (next.kind !== "doc" || next.ref !== prev.ref)) {
    parkDoc(prev.ref);
  }
}

/** The tab already stands for the shown chat: by its ref, or by a `"daemon:"` name whose session the file belongs to. */
const ownsChat = (t: OpenTab, ref: string) =>
  t.kind === "chat" &&
  !isDraftRef(t.ref) &&
  (t.ref === ref || (daemonRefId(t.ref) !== undefined && daemonSessionOfId(daemonRefId(t.ref)!)?.file === ref));

/** Follows the active chat/doc view so `stage` always reflects what is on screen. */
effect(() => {
  const v = currentView();
  if (v.name === "doc") {
    untracked(() => setStage({ kind: "doc", ref: v.docId }));
    return;
  }
  if (v.name !== "chat") return;
  const real = currentChatRef();
  const file = real && !daemonRefId(real) ? real : undefined;
  untracked(() => {
    setStage({ kind: "chat", ref: real, ...(file ? { file } : {}) });
  });
});

let notesBooted = false;
effect(() => {
  if (!prefsReady() || notesBooted) return;
  notesBooted = true;
  void refreshNotes();
  // Clear legacy multi-tab prefs from prior versions so nothing stale lingers.
  if (untracked(storedOpenTabs).length > 0) setOpenTabs([]);
});

/** The live daemon session behind a chat stage entry, when the daemon still knows it. */
export function chatTabSession(tab: OpenTab) {
  if (tab.kind !== "chat" || isDraftRef(tab.ref)) return undefined;
  const id = daemonRefId(tab.ref);
  return id ? daemonSessionOfId(id) : daemonSessionByFile(tab.ref);
}

/** Display label for a chat stage entry. */
export function chatTabTitle(tab: OpenTab): string {
  if (isDraftRef(tab.ref)) return tr("New session", "新会话");
  const id = daemonRefId(tab.ref);
  const ds = id ? daemonSessionOfId(id) : daemonSessionByFile(tab.ref);
  const file = id ? (ds?.file ?? tab.file) : tab.ref;
  if (file) {
    const base = fileNameOfPath(file);
    const fallback = base && !base.endsWith(".jsonl")
      ? base
      : base.replace(/\.pipi-agent\.jsonl$|\.jsonl$/, "") || tr("Session", "会话");
    if (ds) return daemonSessionTitle(ds, fallback);
    const summary = findKnownSessionSummary(file);
    if (summary) return sessionTitle(summary, fallback);
    return fallback;
  }
  return ds ? daemonSessionTitle(ds) : tr("Session", "会话");
}

/** Switches the active stage in-place to `tab` (chat session or Markdown document). */
export function selectTab(tab: OpenTab) {
  if (tab.kind === "doc") {
    ensureDoc(tab.ref);
    batch(() => {
      setStage({ kind: "doc", ref: tab.ref });
      showDoc(tab.ref);
    });
    return;
  }
  if (isDraftRef(tab.ref)) {
    const alreadyUnstarted = untracked(isCurrentChatUnstarted);
    batch(() => {
      setStage({ kind: "chat", ref: "" });
      showChat();
      if (!alreadyUnstarted) {
        if (isChatFolder(untracked(activeProjectPath))) void newSessionInWorkspace(lastProject());
        else void newSession();
      }
    });
    return;
  }
  const activeReal = untracked(liveChatRef);
  if (activeReal && ownsChat(tab, activeReal)) {
    batch(() => {
      setStage(tab);
      showChat();
    });
    return;
  }
  const id = daemonRefId(tab.ref);
  if (id) {
    if (daemonSessionOfId(id)) {
      openDaemonSessionTab(id);
    } else if (tab.file) {
      void openSessionTab(tab.file);
    }
    return;
  }
  void openSessionTab(tab.ref);
}

/** Opens a saved session in-place on the active stage. */
export function openSessionTab(path: string, cwd?: string, options?: { agentId?: string }) {
  let result: ReturnType<typeof openSession>;
  batch(() => {
    setStage({ kind: "chat", ref: path, file: path });
    result = openSession(path, cwd, options?.agentId);
  });
  return result!;
}

/** Opens a daemon session in-place on the active stage. */
export function openDaemonSessionTab(sessionId: string) {
  const ds = daemonSessionOfId(sessionId);
  if (!ds) return;
  const ref = ds.file ?? `${DAEMON_REF}${ds.id}`;
  batch(() => {
    setStage({ kind: "chat", ref, ...(ds.file ? { file: ds.file } : {}) });
    openDaemonSession(sessionId);
  });
}

/** Starts a fresh empty session in-place on the active stage (`⌘N`, sidebar "New session"). */
export function openNewSessionTab(options?: { cwd?: string }) {
  let result: ReturnType<typeof newSession> | ReturnType<typeof newSessionInWorkspace>;
  const cwd = options?.cwd ?? (isChatFolder(activeProjectPath()) ? lastProject() : undefined);
  batch(() => {
    setStage({ kind: "chat", ref: "" });
    if (cwd) {
      result = newSessionInWorkspace(cwd);
    } else {
      showChat();
      result = newSession();
    }
  });
  return result!;
}

/** Starts a fresh chat with no project (`chatFolder`) in-place. */
export async function openNewChatTab() {
  const cwd = await ensureChatFolder();
  return openNewSessionTab({ cwd });
}

/** Closes the currently active document (if any) and returns cleanly to chat. */
export function closeActiveDoc(): boolean {
  const v = untracked(currentView);
  if (v.name !== "doc") return false;
  const path = v.docId;
  const chatRef = untracked(currentChatRef);
  const file = chatRef && !daemonRefId(chatRef) ? chatRef : undefined;
  batch(() => {
    setStage({ kind: "chat", ref: chatRef, ...(file ? { file } : {}) });
    showChat();
  });
  letDocGo(path);
  return true;
}

onPersonalAgentCleanup(({ sessionId, personaId, file }) => {
  const cur = untracked(stage);
  if (!cur || cur.kind !== "chat" || isDraftRef(cur.ref)) return;
  const id = daemonRefId(cur.ref);
  const ds = id ? daemonSessionOfId(id) : daemonSessionByFile(cur.file ?? cur.ref);
  const matches =
    cur.ref === `daemon:${sessionId}` ||
    (file !== undefined && (cur.ref === file || cur.file === file)) ||
    Boolean(ds?.persona && (ds.personaId ?? "default") === personaId);
  if (!matches) return;
  batch(() => {
    setStage({ kind: "chat", ref: "" });
    showChat();
    void newSession();
  });
});

/**
 * Opens a new blank document in-place: the file is created on first words.
 * Asking again while already viewing a blank note reuses that same blank note.
 */
export async function newDocTab() {
  setGroupCollapsed("docs", false);
  const cur = untracked(stage);
  if (cur?.kind === "doc" && isNote(cur.ref) && docIsBlank(cur.ref)) {
    openDocTab(cur.ref);
    return;
  }
  openDocTab(await newDocPath());
}

/**
 * Moves the composer's draft into a new note with the caret at the end, and
 * remembers which session it came from so returning lands right back there.
 */
export async function draftToDoc() {
  const text = composerDraft();
  if (!text.trim()) return newDocTab();
  const origin = currentChatRef();
  const path = await newDocPath();
  try {
    await fs.writeFile(path, `${text.replace(/\s+$/, "")}\n`);
  } catch {
    toast("warning", tr("Could not save the document", "无法保存文档"));
    return;
  }
  setDraft("");
  setGroupCollapsed("docs", false);
  draftOrigins.update((all) => ({ ...all, [path]: origin }));
  void refreshNotes();
  ensureDoc(path, { caret: "end" });
  openDocTab(path);
}

/** Opens a Markdown file in-place on the active stage. */
export function openDocTab(path: string) {
  ensureDoc(path);
  batch(() => {
    setStage({ kind: "doc", ref: path });
    showDoc(path);
  });
}

/** Opens a document named by something said earlier (a card on a sent message): it may have been deleted since. */
export async function openDocIfThere(path: string) {
  if (docAt(path) || (await fs.exists(path).catch(() => false))) openDocTab(path);
  else toast("info", tr("That document is no longer there", "这篇文档已经不在了"));
}

/** The system's file picker onto a Markdown file, opened in-place. */
export async function pickDocTab() {
  const pick = backend().pickFile;
  if (!pick) return;
  try {
    const path = await pick(tr("Open a Markdown document", "打开一个 Markdown 文档"), ["md", "markdown", "mdown", "txt"]);
    if (path) openDocTab(path);
  } catch (error) {
    if (error instanceof NoPickerError) {
      toast("warning", tr("No file picker found — install zenity or kdialog to choose files.", "找不到文件选择器——请安装 zenity 或 kdialog。"));
    }
  }
}

/** Saves a document to a chosen path (preserving front matter and latest edits) and switches the stage there. */
export async function saveDocAs(path: string) {
  const pick = backend().pickSaveFile;
  if (!pick) return;
  await flushDoc(path);
  const content = await docFileContent(path);
  if (content === undefined) return;
  const rawTitle = docTabTitle(path)
    .replace(/[/\\:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  const base = rawTitle && rawTitle !== tr("Untitled", "未命名") ? rawTitle : "document";
  const defaultName = /\.(md|markdown|txt)$/i.test(base) ? base : `${base}.md`;
  let dest: string | undefined;
  try {
    dest = await pick(tr("Save document as", "文档另存为"), defaultName, activeProjectPath() || notesDir());
  } catch (error) {
    if (error instanceof NoPickerError) {
      toast("warning", tr("No file picker found — install zenity or kdialog to save files.", "找不到文件选择器——请安装 zenity 或 kdialog。"));
    }
    return;
  }
  if (!dest) return;
  if (!/\.(md|markdown|mdown|txt)$/i.test(dest)) dest = `${dest}.md`;
  try {
    const parent = parentPathOf(dest);
    if (parent) await fs.mkdir(parent, { recursive: true });
    await fs.writeFile(dest, content);
  } catch {
    toast("warning", tr("Could not save the document", "无法保存文档"));
    return;
  }
  if (dest !== path) {
    openDocTab(dest);
  }
  void refreshNotes();
  toast("info", tf("Saved as {dest}", "已保存为 {dest}", { dest: fileNameOfPath(dest) }));
}

// ── Between a document and a session ────────────────────────────────────────

export interface DocChatTargetSession {
  tab: OpenTab;
  title: string;
  current: boolean;
  agentId?: string;
}

export interface DocChatTargets {
  /** True when the underlying unstarted draft already holds unsent text or attachments. */
  hasActiveDraft: boolean;
  /** Short single-line preview of the unsent draft text. */
  draftPreview: string;
  /** The underlying unstarted draft target, if present. */
  draftTab?: OpenTab;
  /** Current live conversation underneath the document, if started. */
  sessions: DocChatTargetSession[];
}

/** Live display label for a real chat target (never falls back to a generic label if the live title is known). */
function sessionTargetTitle(tab: OpenTab, current: boolean): string {
  const title = chatTabTitle(tab);
  if (current && !isSwitching() && (title === tr("Session", "会话") || title === tr("New session", "新会话"))) {
    return currentTitle();
  }
  return title;
}

/** True when a chat target is still an unstarted blank session. */
function isUnstartedChatTab(tab: OpenTab, active: string): boolean {
  if (tab.kind !== "chat") return false;
  if (isDraftRef(tab.ref)) return true;
  if (ownsChat(tab, active)) {
    return transcriptRows().length === 0 && !(sessionState()?.messageCount) && !isRunning();
  }
  const ds = chatTabSession(tab);
  if (ds && (ds.status === "working" || ds.status === "blocked")) return false;
  const id = daemonRefId(tab.ref);
  const file = id ? (ds?.file ?? tab.file) : tab.ref;
  if (!file) return true;
  if (savedSessions().some((s) => s.path === file)) return false;
  for (const list of Object.values(workspaceSessions())) {
    if (list.some((s) => s.path === file)) return false;
  }
  return true;
}

/** Explicit destinations a document can be sent/attached to — never a mystery session. */
export function docChatTargets(): DocChatTargets {
  const active = currentChatRef();
  const unstarted = !active || isCurrentChatUnstarted();
  const draftText = composerDraft().trim();
  const draftPreview = draftText.replace(/\s+/g, " ").slice(0, 48);
  if (unstarted) {
    const draftTab: OpenTab = { kind: "chat", ref: "" };
    const hasActiveDraft = draftText.length > 0 || composerDocs().length > 0 || composerAttachments().length > 0;
    return { hasActiveDraft, draftPreview, draftTab, sessions: [] };
  }
  const file = !daemonRefId(active) ? active : undefined;
  const tab: OpenTab = { kind: "chat", ref: active, ...(file ? { file } : {}) };
  const sessions: DocChatTargetSession[] = [
    {
      tab,
      title: sessionTargetTitle(tab, true),
      current: true,
      agentId: chatTabSession(tab)?.agentId,
    },
  ];
  return { hasActiveDraft: false, draftPreview, draftTab: undefined, sessions };
}

/** The exact chat session a `⌘E` draft document came from. */
export function docDraftOrigin(path: string): { tab: OpenTab; label: string; isBlankDraft: boolean } | undefined {
  const origin = draftOrigins()[path];
  if (origin === undefined) return undefined;
  const active = currentChatRef();
  const file = origin && !isDraftRef(origin) && !daemonRefId(origin) ? origin : undefined;
  const tab: OpenTab = { kind: "chat", ref: origin, ...(file ? { file } : {}) };
  const isBlankDraft = isUnstartedChatTab(tab, active);
  const label = isBlankDraft ? "" : sessionTargetTitle(tab, ownsChat(tab, active));
  return { tab, label, isBlankDraft };
}

/**
 * Every document currently visible on screen — primary pane and/or split pane
 * (except when Settings covers the workspace). Serialized to a primitive key so
 * switching between chats while a split document stays open keeps the exact
 * same value and never restarts the watch.
 */
const visibleDocPathsKey = computed(() => {
  const view = currentView();
  if (view.name === "settings") return "";
  const primary = view.name === "doc" ? view.docId : undefined;
  const splitDoc = splitDocPathSource()?.read();
  if (!primary && !splitDoc) return "";
  if (primary && splitDoc && splitDoc !== primary) return `${primary}\0${splitDoc}`;
  return primary ?? splitDoc ?? "";
});

/** Deduplicated list of document paths currently visible across primary + split view. */
export function visibleDocPaths(): string[] {
  const key = visibleDocPathsKey();
  return key ? key.split("\0") : [];
}

/** Currently open and saved non-blank documents that can be referenced from the composer (`@`). */
export const mentionableDocs = computed<{ path: string; title: string; open: boolean }[]>(() => {
  const seen = new Set<string>();
  const out: { path: string; title: string; open: boolean }[] = [];
  for (const path of visibleDocPaths()) {
    if (seen.has(path) || docIsBlank(path)) continue;
    seen.add(path);
    out.push({ path, title: docTabTitle(path), open: true });
  }
  for (const note of notes()) {
    if (seen.has(note.path) || docIsBlank(note.path)) continue;
    seen.add(note.path);
    out.push({ path: note.path, title: docTabTitle(note.path), open: false });
  }
  return out;
});

async function readDocForChat(path: string, useSelection: boolean): Promise<{ text: string; excerpt: boolean } | undefined> {
  if (docAt(path)) {
    if (useSelection) return docPassage(path);
    const text = docText(path);
    return text !== undefined ? { text, excerpt: false } : undefined;
  }
  const text = plainMarkdown(await fs.readFile(path, "utf8").catch(() => "")).trim();
  return { text, excerpt: false };
}

/** Starts a clean new session with this document (or selection) attached. */
export async function addDocToNewSession(path: string, options?: { selection?: boolean }) {
  const passage = await readDocForChat(path, options?.selection !== false);
  if (!passage) return;
  if (!passage.text) {
    toast("info", tr("Nothing written to add yet", "还没有写下可以添加的内容"));
    return;
  }
  const targets = docChatTargets();
  attachDoc({ path, title: docTabTitle(path), text: passage.text, ...(passage.excerpt ? { excerpt: true } : {}) });
  void flushDoc(path);
  clearDraftOrigin(path);
  if (targets.draftTab && !targets.hasActiveDraft) {
    selectTab(targets.draftTab);
    showChat();
  } else {
    void openNewSessionTab();
  }
}

/** Switches to an explicit chat target and attaches this document (or selection) to its composer. */
export async function addDocToTab(path: string, tab: OpenTab, options?: { selection?: boolean }) {
  const passage = await readDocForChat(path, options?.selection !== false);
  if (!passage) return;
  if (!passage.text) {
    toast("info", tr("Nothing written to add yet", "还没有写下可以添加的内容"));
    return;
  }
  attachDoc({ path, title: docTabTitle(path), text: passage.text, ...(passage.excerpt ? { excerpt: true } : {}) });
  void flushDoc(path);
  clearDraftOrigin(path);
  selectTab(tab);
  showChat();
}

/** Returns a `⌘E` expanded draft document back to the exact session it came from. */
export async function returnDraftDocToOrigin(path: string) {
  const origin = docDraftOrigin(path);
  if (origin) return addDocToTab(path, origin.tab, { selection: false });
  return addDocToNewSession(path, { selection: false });
}

/** Pulls a document directly into the currently shown chat composer (used by `@` mentions and composer attach). */
export async function attachDocToCurrentComposer(path: string): Promise<boolean> {
  const passage = await readDocForChat(path, false);
  if (!passage || !passage.text) {
    toast("info", tr("Nothing written to add yet", "还没有写下可以添加的内容"));
    return false;
  }
  attachDoc({ path, title: docTabTitle(path), text: passage.text });
  void flushDoc(path);
  return true;
}

// An attached document is sent as it reads when sent: what was written after attaching goes too, and is on disk by then.
docRefText.read = (ref) => {
  void flushDoc(ref.path);
  return docText(ref.path) || ref.text;
};

docOpener.open = async (path) => {
  if (!(docAt(path) || (await fs.exists(path).catch(() => false)))) return false;
  openDocTab(path);
  return true;
};

/** Whether the active primary stage currently holds a document. */
export const hasDocTabs = computed(() => stage()?.kind === "doc");

/** Boolean daemon-activity gate so unrelated `1 → 2` / `2 → 1` daemon count changes never restart the watch. */
const hasActiveDaemonSession = computed(() => activeDaemonSessionCount() > 0);
const anyAgentWorking = computed(() => isRunning() || hasActiveDaemonSession());

/** How soon the file is looked at again after a look that took a write in. */
const DOC_WATCH_FAST_MS = 400;
/** How long a look that found nothing waits before the next one, and its ceiling. */
const DOC_WATCH_IDLE_MS = 1600;
const DOC_WATCH_IDLE_MAX_MS = 6000;

/** Test-only instrumentation: how many times the visible document was read, and how many looks are armed. */
export const docWatchProbe = { starts: 0, looks: 0, active: 0 };

/**
 * While agents work, every visible document (primary pane and/or split pane)
 * looks at its file: one asked to rewrite a paragraph writes the file, and the
 * document takes it in as it lands. No document on screen, no agent working,
 * or a window nobody can see arms nothing at all.
 */
effect(() => {
  if (!appForeground()) return;
  if (!anyAgentWorking()) return;
  const key = visibleDocPathsKey();
  if (!key) return;
  const paths = key.split("\0");
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleWait = DOC_WATCH_IDLE_MS;
  docWatchProbe.starts++;
  const look = () => {
    timer = undefined;
    docWatchProbe.looks++;
    const before = paths.map((path) => untracked(() => docAt(path)?.updateSeq() ?? 0));
    void Promise.all(paths.map((path) => syncDoc(path).catch(() => undefined))).then(() => {
      if (cancelled) return;
      const landed = paths.some((path, index) => untracked(() => docAt(path)?.updateSeq() ?? 0) !== before[index]);
      const wait = landed ? DOC_WATCH_FAST_MS : idleWait;
      idleWait = landed ? DOC_WATCH_IDLE_MS : Math.min(Math.round(idleWait * 1.5), DOC_WATCH_IDLE_MAX_MS);
      docWatchProbe.active++;
      timer = setTimeout(() => {
        docWatchProbe.active = Math.max(0, docWatchProbe.active - 1);
        look();
      }, wait);
    });
  };
  untracked(look);
  cleanup(() => {
    cancelled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      docWatchProbe.active = Math.max(0, docWatchProbe.active - 1);
    }
    if (!untracked(anyAgentWorking) && untracked(appForeground)) {
      const stillVisible = new Set(untracked(visibleDocPaths));
      for (const path of paths) {
        if (stillVisible.has(path)) void syncDoc(path);
      }
    }
  });
});

/** Deletes a note for good: closes it if active, flushes & deletes its file. */
export async function deleteNote(path: string) {
  detachDoc(path);
  const cur = untracked(stage);
  if (cur?.kind === "doc" && cur.ref === path) {
    closeActiveDoc();
    await closeDoc(path);
  } else if (docAt(path)) {
    await closeDoc(path);
  }
  forgetDocRank(path);
  await deleteNoteFile(path);
}

export { docTabTitle };
