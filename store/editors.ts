import { platform, signal } from "nsh";
import {
  PIPI_EDITOR,
  editorChoices,
  remembersChoice,
  resolveEditor,
  sortEditors,
  type ChoiceOptions,
  type EditorChoice,
  type EditorInfo,
} from "../lib/editors";
import { tr } from "../lib/i18n";
import { docOpener, toast } from "./app";
import { backend } from "./backend";
import { ensureDocOnDisk } from "./docs";
import { externalEditor, setExternalEditor } from "./prefs";

/** A list this old is read again the next time someone opens the menu: an editor installed meanwhile turns up. */
const STALE_MS = 60_000;

const detected = signal<EditorInfo[]>([]);
let probing: Promise<void> | undefined;
let probedAt = 0;

async function probe() {
  try {
    const found = await backend().probeEditors?.();
    if (found) detected.set(sortEditors(found));
  } catch {
    // No list is no fault to report: the system's handler still opens the file.
  } finally {
    probedAt = Date.now();
    probing = undefined;
  }
}

/**
 * Looks for the machine's editors, once and in the background. Nothing waits
 * on it: until it lands a file opens with the system's handler.
 */
export function warmEditors(): Promise<void> {
  if (probing) return probing;
  if (probedAt) return Promise.resolve();
  probing = probe();
  return probing;
}

/** Looks again when the list has aged — on a menu or the setting opening, never on a timer. */
export function refreshEditors(force = false): Promise<void> {
  if (probing) return probing;
  if (!force && probedAt && Date.now() - probedAt < STALE_MS) return Promise.resolve();
  probing = probe();
  return probing;
}

/** Forgets the list, for a backend swapped under the app in tests. */
export function resetEditors() {
  detected.set([]);
  probing = undefined;
  probedAt = 0;
}

export const installedEditors = () => detected();

/** What this file opens with now. */
export function editorFor(filePath: string, options: ChoiceOptions = {}): EditorChoice {
  return resolveEditor(externalEditor(), detected(), filePath, options);
}

export function editorChoicesFor(filePath: string, options: ChoiceOptions = {}): EditorChoice[] {
  return editorChoices(detected(), filePath, options);
}

/**
 * Opens the file with one of its choices. `remember` keeps the choice as the
 * preference — every button for a file of the kind follows at once.
 */
export async function openWithEditor(id: string, filePath: string, options: { remember?: boolean } = {}): Promise<void> {
  if (!filePath) return;
  if (options.remember && remembersChoice(filePath)) setExternalEditor(id);
  if (id === PIPI_EDITOR && docOpener.open) {
    const handled = await Promise.resolve(docOpener.open(filePath)).catch(() => false);
    if (handled) return;
  }
  const editor = id === PIPI_EDITOR ? undefined : detected().find((candidate) => candidate.id === id);
  try {
    // An open document's last words are on disk before another program reads it.
    await ensureDocOnDisk(filePath);
    const open = backend().openInEditor;
    if (editor && open) await open(editor, filePath);
    else await backend().openPath?.(filePath);
  } catch (error) {
    toast("error", `${tr("Could not open the file", "无法打开文件")}: ${error instanceof Error ? error.message : String(error)}`);
    // The editor may have gone since it was found.
    if (editor) void refreshEditors(true);
  }
}

/** Opens the file with what its button shows. */
export function openInPreferredEditor(filePath: string, options: ChoiceOptions = {}): Promise<void> {
  return openWithEditor(editorFor(filePath, options).id, filePath);
}

/** The file manager, as each system names it. */
export function revealLabel(): string {
  if (platform.os === "macos") return tr("Show in Finder", "在访达中显示");
  if (platform.os === "windows") return tr("Show in Explorer", "在资源管理器中显示");
  return tr("Show in File Manager", "在文件管理器中显示");
}
