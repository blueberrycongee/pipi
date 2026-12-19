import crypto from "crypto";
import * as fs from "fs/promises";
import { AlertDialog } from "nsh/base";
import { splitDocMessage } from "../lib/doc-wire";
import { fileNameOfPath, joinPath } from "../lib/file-path";
import { tr } from "../lib/i18n";
import { splitFileMessage } from "../lib/media";
import { spawnHelperTransport } from "../pi/sidecar";
import { buildDisplayRows } from "../pi/turns";
import {
  activeTranscriptHasEarlier, currentDaemonId, currentView, earlierHistoryState, hydrateEarlierRows,
  isLeavingSession, isPersonaSession, isRunning, isSnapshotPending, isStopping, isSwitching, transcriptRows, waitingCount,
} from "./app";
import { backend } from "./backend";
import { docAssistantAt } from "./doc-assistant";
import {
  applyDocEdit, docAt, docFileContent, docIsBlank, docPassage, docTabTitle, flushDoc, isGeneratedNoteName,
  newDocPath, notes, notesDir, refreshNotes, undoDoc, type MarkdownDoc,
} from "./docs";
import { openDocTab, openTabs, visibleDocPaths } from "./tabs";

type Args = Record<string, unknown>;
type Options = { signal?: AbortSignal; requester?: { personaId: string; title: string } };
const codes = ["not_found", "conflict", "busy", "unavailable", "invalid_args", "cancelled"] as const;
type Code = typeof codes[number];

function fail(code: Code): never {
  throw Object.assign(new Error(code), { code });
}

function check(signal?: AbortSignal) {
  if (signal?.aborted) fail("cancelled");
}

function requesterLabel({ requester }: Options) {
  if (!requester?.personaId || !/^[a-z0-9._-]{1,48}$/.test(requester.personaId)) fail("unavailable");
  const title = requester.title.replace(/[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/g, " ").trim();
  if (!title) fail("unavailable");
  return `${tr("Super Agent", "Super Agent")} · ${title.slice(0, 80)} (${requester.personaId})`;
}

function textArg(value: unknown, max = 1024): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) fail("invalid_args");
  return value;
}

function integerArg(value: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (fallback ? 1 : 0) || value > max) fail("invalid_args");
  return value;
}

function page(text: string, args: Args) {
  const offset = integerArg(args.offset, 0);
  let end = Math.min(offset + integerArg(args.limit, 1200, 4000), text.length);
  if (offset > text.length || /[\uDC00-\uDFFF]/.test(text.charAt(offset))) fail("invalid_args");
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end += end === offset + 1 ? 1 : -1;
  return { text: text.slice(offset, end), offset, total: text.length, ...(end < text.length ? { nextOffset: end } : {}) };
}

function excerpt(text: string, at: number) {
  return text.slice(Math.max(0, at - 40), at + 160).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
}

function notePath(path: string) {
  const name = fileNameOfPath(path);
  return /^[^/\\:\0]+\.(md|markdown)$/i.test(name) && joinPath(notesDir(), name) === path;
}

async function inspect(path: string, fresh = false) {
  const doc = docAt(path);
  const note = notePath(path);
  if (!doc && !note) fail("invalid_args");
  if (/(^|[\\/])\.\.?([\\/]|$)|[\x00-\x1f]/.test(path)) fail("invalid_args");
  if (note && !(await fs.lstat(notesDir())).isDirectory()) fail("invalid_args");
  const stat = await fs.lstat(path).catch(error => {
    if (error.code !== "ENOENT" || (!doc && !fresh)) throw error;
  });
  if (fresh && (stat || doc)) fail("conflict");
  if (stat && !stat.isFile()) fail("invalid_args");
  if (docAt(path) !== doc || (note && !notePath(path))) fail("conflict");
  return { doc, stat };
}

const instances = new WeakMap<MarkdownDoc, number>();
const edits = new WeakMap<MarkdownDoc, { version: string; empty: boolean }>();
let serial = Date.now();

async function live(doc: MarkdownDoc, expected?: unknown) {
  if (docAt(doc.path) !== doc) fail("conflict");
  const session = doc.session();
  if (!session || session.composing) fail("busy");
  const revision = session.revision;
  const text = await docFileContent(doc.path);
  if (text === undefined || docAt(doc.path) !== doc || session.revision !== revision) fail("conflict");
  if (!instances.has(doc)) instances.set(doc, ++serial);
  const stamp = [instances.get(doc), doc.updateSeq(), session.selection, session.undoDepth, session.redoDepth];
  const version = crypto.createHash("sha256").update(JSON.stringify(stamp)).update(text).digest("hex");
  if (expected !== undefined && version !== expected) fail("conflict");
  return { session, version, text };
}

function describe(path: string) {
  const doc = docAt(path);
  return {
    path, title: docTabTitle(path).slice(0, 100), open: Boolean(doc), visible: visibleDocPaths().includes(path),
    ...(doc && { dirty: doc.dirty(), saving: doc.saving(), readOnly: doc.readOnly() }),
  };
}

async function list(args: Args) {
  const query = args.query === undefined ? "" : textArg(args.query, 100).toLowerCase();
  const paths = new Set([...visibleDocPaths(), ...openTabs().filter(t => t.kind === "doc").map(t => t.ref), ...notes().map(n => n.path)]);
  const matching = [...paths].filter(path => !query || docTabTitle(path).toLowerCase().includes(query));
  const offset = integerArg(args.offset, 0);
  const end = offset + integerArg(args.limit, 8, 12);
  const docs = await Promise.all(matching.slice(offset, end).map(async path => {
    if (path.length <= 1024 && await inspect(path).catch(() => undefined)) return describe(path);
  }));
  return { docs: docs.filter(Boolean), ...(end < matching.length ? { nextOffset: end } : {}) };
}

async function open(path: string, signal?: AbortSignal) {
  check(signal);
  openDocTab(path, { newTab: true });
  const doc = docAt(path);
  if (!doc) fail("unavailable");
  for (let i = 0; !doc.session() && i < 100; i++) {
    check(signal);
    if (docAt(path) !== doc) fail("conflict");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return { ...describe(path), version: (await live(doc)).version };
}

async function createFile(path: string, content: string, signal?: AbortSignal, validate?: () => Promise<unknown>) {
  if (!notePath(path)) fail("invalid_args");
  await inspect(path, true);
  const root = notesDir();
  const child = await spawnHelperTransport("manage-doc.mjs", [root, fileNameOfPath(path)]);
  let written = false;
  child.onStdout(chunk => { written ||= chunk === "ok"; });
  const done = new Promise<number | null>(resolve => child.onExit(exit => resolve(exit.code ?? null)));
  try {
    await child.write(content);
    await validate?.();
    check(signal);
    if (root !== notesDir() || docAt(path)) fail("conflict");
    await child.write("\0");
    child.end();
    const code = await done;
    if (code !== 0 || !written) fail(code === 2 ? "conflict" : "unavailable");
  } catch (error) {
    child.kill();
    throw error;
  }
  void refreshNotes();
}

async function edit(action: string, doc: MarkdownDoc, args: Args, options: Options) {
  const { signal } = options;
  const requester = requesterLabel(options);
  const path = doc.path;
  const expected = textArg(args.version);
  const undo = action === "doc.undo";
  const prior = edits.get(doc);
  if (undo && prior?.version !== expected) fail("conflict");
  const text = undo ? "" : textArg(args.text, 16000);
  const verify = async () => {
    check(signal);
    const { stat } = await inspect(path);
    const disk = stat && await fs.readFile(path, "utf8");
    const snapshot = await live(doc, expected);
    check(signal);
    if (doc.readOnly() || !snapshot.session.isEditable || !visibleDocPaths().includes(path)) fail("unavailable");
    const assistant = docAssistantAt(path);
    if (doc.dirty() || doc.saving() || assistant?.running() || assistant?.connecting()) fail("busy");
    if (disk === undefined ? !docIsBlank(path) : disk !== snapshot.text) fail("conflict");
    return snapshot.session;
  };
  const session = await verify();
  const { type, anchor, head } = session.selection;
  const range = type === "text" && anchor !== undefined && head !== undefined
    ? { from: Math.min(anchor, head), to: Math.max(anchor, head) } : undefined;
  if (action === "doc.replace" && (!range || range.from === range.to)) fail("conflict");
  if (action === "doc.insert" && (!range || range.from !== range.to)) fail("conflict");
  const label = undo ? tr("Undo", "撤销") : action === "doc.replace" ? tr("Replace selection", "替换选中")
    : action === "doc.insert" ? tr("Insert", "插入") : tr("Append", "追加末尾");
  const deleting = undo && prior?.empty && notePath(path) && isGeneratedNoteName(path);
  const answer = await AlertDialog.show({
    title: `${requester} · ${deleting ? tr("Delete this document?", "删除这篇文档？") : label}`,
    description: `${path}\n\n${text.slice(0, 300)}${text.length > 300 ? "…" : ""}`,
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: deleting ? tr("Delete", "删除") : label, role: "destructive", id: "apply" },
    ],
  });
  if (answer.action !== "apply") fail("cancelled");
  await verify();
  const depth = session.undoDepth;
  const empty = session.isEmpty && docIsBlank(path);
  const mode = action === "doc.replace" ? "replace" : action === "doc.insert" ? "insert" : "append";
  if (!(undo ? undoDoc(path) : applyDocEdit(path, mode, text, range))) fail("unavailable");
  const { version } = await live(doc);
  edits.delete(doc);
  if (!undo && session.undoDepth > depth) edits.set(doc, { version, empty });
  if (undo) await new Promise(resolve => setTimeout(resolve, 0));
  await flushDoc(path);
  const { stat } = await inspect(path);
  const disk = stat && await fs.readFile(path, "utf8");
  const current = await live(doc, version);
  const saved = !doc.dirty() && !doc.saving() && (docIsBlank(path) ? disk === undefined : disk === current.text);
  return { ...describe(path), version, saved, undoable: edits.has(doc) };
}

async function message(action: string, args: Args, signal?: AbortSignal) {
  const sessionId = currentDaemonId();
  if (!sessionId || currentView().name !== "chat") fail("unavailable");
  if (isSwitching() || isLeavingSession() || isSnapshotPending()) fail("busy");
  if (action !== "message.search" || args.sessionId !== undefined) {
    if (sessionId !== textArg(args.sessionId)) fail("conflict");
  }
  if (action === "message.earlier") {
    if (earlierHistoryState() === "loading") fail("busy");
    const loaded = await hydrateEarlierRows(10, { manual: true });
    check(signal);
    if (currentDaemonId() !== sessionId || isSwitching() || currentView().name !== "chat") fail("conflict");
    if (earlierHistoryState() === "error") fail("unavailable");
    return { sessionId, loaded, hasEarlier: activeTranscriptHasEarlier() };
  }
  const id = action === "message.quote" ? textArg(args.id) : undefined;
  const query = args.query === undefined ? "" : textArg(args.query, 128);
  const rows = buildDisplayRows(transcriptRows(), isRunning() || waitingCount() > 0 || isStopping(), { chosen: () => false }, undefined, { persona: isPersonaSession() });
  const limit = id ? 1 : integerArg(args.limit, 6, 12);
  const items = [];
  let offset = id ? 0 : integerArg(args.offset, 0);
  while (offset < rows.length && items.length < limit) {
    const row = rows[rows.length - ++offset];
    if (id && !id.startsWith(row.id + ":")) continue;
    const text = row.kind === "user" && !row.queued && !row.deliveryState ? splitDocMessage(splitFileMessage(row.text).said).said
      : row.kind === "text" && !row.streaming && !row.editing ? row.text : "";
    if (!text.trim()) continue;
    const at = id ? 0 : text.indexOf(query);
    if (at < 0) continue;
    const key = row.id + ":" + crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
    const meta = { id: key, role: row.kind === "user" ? "user" : "assistant" };
    if (id && id !== key) fail("conflict");
    if (id) return { sessionId, ...meta, ...page(text, args) };
    items.push({ ...meta, excerpt: excerpt(text, at) });
  }
  if (id) fail("not_found");
  return { sessionId, items, ...(offset < rows.length ? { nextOffset: offset } : {}), hasEarlier: activeTranscriptHasEarlier() };
}

async function dispatch(action: string, args: Args, options: Options) {
  const { signal } = options;
  if (action === "message.search" || action === "message.quote" || action === "message.earlier") return message(action, args, signal);
  if (action === "doc.list") return list(args);
  if (action === "doc.create") {
    if (Object.keys(args).some(key => key !== "text")) fail("invalid_args");
    const text = args.text === undefined ? "" : textArg(args.text, 16000);
    const path = await newDocPath();
    check(signal);
    if (text) await createFile(path, text, signal);
    else await inspect(path, true);
    return open(path, signal);
  }
  const path = textArg(args.path);
  const { doc, stat } = await inspect(path);
  if (stat && stat.size > 2 * 1024 * 1024) fail("unavailable");
  check(signal);
  if (action === "doc.open") return open(path, signal);
  if (action === "doc.read" || action === "doc.search" || action === "doc.selection") {
    const current = doc && await live(doc, args.version);
    const passage = action === "doc.selection" ? docPassage(path) : undefined;
    if (action === "doc.selection" && !passage?.excerpt) fail("not_found");
    const text = passage?.text ?? current?.text ?? await docFileContent(path);
    if (text === undefined) fail("not_found");
    const version = current?.version ?? crypto.createHash("sha256").update(text).digest("hex");
    if (args.version !== undefined && args.version !== version) fail("conflict");
    if (action !== "doc.search") return { path, version, dirty: doc?.dirty() ?? false, ...page(text, args) };
    const query = textArg(args.query, 128);
    const limit = integerArg(args.limit, 6, 12);
    let offset = integerArg(args.offset, 0);
    const hits = [];
    while (hits.length < limit) {
      const at = text.indexOf(query, offset);
      if (at < 0) return { path, version, hits };
      hits.push({ offset: at, excerpt: excerpt(text, at) });
      offset = at + query.length;
    }
    return { path, version, hits, nextOffset: offset };
  }
  if (!doc) fail("not_found");
  if (action === "doc.save_as") {
    const requester = requesterLabel(options).replace(/["$`\\]/g, " ");
    const { version, text } = await live(doc, textArg(args.version));
    const pick = backend().pickSaveFile;
    if (!pick) fail("unavailable");
    const root = notesDir();
    const visible = visibleDocPaths().includes(path);
    check(signal);
    const dest = await pick(`${requester} · ${tr("Save document as", "文档另存为")}`, "document.md", root);
    if (!dest) fail("cancelled");
    check(signal);
    await createFile(dest, text, signal, () => {
      if (root !== notesDir() || visible !== visibleDocPaths().includes(path)) fail("conflict");
      return live(doc, version);
    });
    return { path: dest, saved: true };
  }
  if (action === "doc.insert" || action === "doc.append" || action === "doc.replace" || action === "doc.undo") return edit(action, doc, args, options);
  fail("invalid_args");
}

let interacting = false;

export async function runDocAction(action: string, args: Args, options: Options = {}): Promise<unknown> {
  check(options.signal);
  if (!args || typeof args !== "object" || Array.isArray(args)) fail("invalid_args");
  const exclusive = /^doc\.(open|create|save_as|insert|append|replace|undo)$/.test(action);
  if (exclusive && interacting) fail("busy");
  if (exclusive) interacting = true;
  try {
    return await dispatch(action, args, options);
  } catch (error) {
    const code = (error as { code?: Code | "ENOENT" })?.code;
    if (code === "ENOENT") fail("not_found");
    if (code && codes.includes(code)) fail(code);
    fail("unavailable");
  } finally {
    if (exclusive) interacting = false;
  }
}
