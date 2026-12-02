import { tf, tr } from "./i18n";
import { fileExtension, isMarkdownPath } from "./media";

/** An editor found on this machine. `target` is the sidecar's own business: how it starts it. */
export interface EditorInfo {
  id: string;
  name: string;
  kind: "markdown" | "code";
  /** A PNG on disk, when the editor's own icon could be read. */
  icon?: string;
  target?: unknown;
}

/** One row of the "open with" list: an editor, the app's own document page, or the system's handler. */
export interface EditorChoice {
  id: string;
  name: string;
  icon?: string;
  builtin?: "pipi" | "system";
}

export const SYSTEM_EDITOR = "system";
export const PIPI_EDITOR = "pipi";

/** What a writing tool opens; the rest of what reads as text goes to code editors. */
const PROSE_EXTS = new Set(["md", "markdown", "mdown", "mdx", "txt", "text"]);

const TEXT_EXTS = new Set([
  ...PROSE_EXTS,
  "rst", "adoc", "org", "tex", "bib", "log", "diff", "patch",
  "json", "jsonl", "json5", "jsonc", "yaml", "yml", "toml", "xml", "csv", "tsv", "ini", "conf", "cfg", "env", "properties", "plist", "lock",
  "html", "htm", "xhtml", "css", "scss", "sass", "less", "svg", "vue", "svelte", "astro",
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts",
  "py", "pyi", "ipynb", "rb", "go", "rs", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "cxx", "hpp", "m", "mm", "cs", "fs", "php",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql", "lua", "r", "dart", "scala", "ex", "exs", "erl", "hs", "clj", "zig", "nim", "pl",
  "gradle", "proto", "graphql", "gql", "tf", "hcl", "nix", "cmake", "mk", "dockerfile", "gitignore", "editorconfig",
]);

/** The order an editor is reached for when the person has not said which. */
const CODE_RANK = ["cursor", "vscode", "vscode-insiders", "zed", "windsurf", "antigravity", "sublime", "nova", "fleet", "webstorm", "idea", "xcode"];
/** Obsidian and Bear keep their own libraries: opening a loose file there is the person's call, never a guess. */
const PROSE_RANK = ["typora", "ia-writer", "marktext", "macdown"];

/** Display order: writing tools, then code editors, each as the sidecar listed them. */
export function sortEditors(editors: readonly EditorInfo[]): EditorInfo[] {
  const seen = new Set<string>();
  const unique = editors.filter((editor) => {
    if (!editor?.id || !editor.name || seen.has(editor.id)) return false;
    seen.add(editor.id);
    return true;
  });
  return [...unique.filter((editor) => editor.kind === "markdown"), ...unique.filter((editor) => editor.kind !== "markdown")];
}

/** Whether an editor has anything to do with this file: text, or a name with no extension (`Makefile`). */
export function isEditorFile(filePath?: string): boolean {
  if (!filePath) return false;
  const ext = fileExtension(filePath);
  if (ext) return TEXT_EXTS.has(ext);
  const name = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  return name.length > 0 && !name.endsWith(".");
}

function isProseFile(filePath: string): boolean {
  return PROSE_EXTS.has(fileExtension(filePath));
}

function applies(editor: EditorInfo, filePath: string): boolean {
  if (!isEditorFile(filePath)) return false;
  return editor.kind === "code" || isProseFile(filePath);
}

export interface ChoiceOptions {
  /** The file is already open in the app's own document page: that is no destination. */
  inDoc?: boolean;
}

/** Everything this file can be opened with, in menu order; the system's handler always closes the list. */
export function editorChoices(editors: readonly EditorInfo[], filePath: string, options: ChoiceOptions = {}): EditorChoice[] {
  const choices: EditorChoice[] = sortEditors(editors)
    .filter((editor) => applies(editor, filePath))
    .map((editor) => ({ id: editor.id, name: editor.name, icon: editor.icon }));
  if (isMarkdownPath(filePath) && !options.inDoc) choices.push({ id: PIPI_EDITOR, name: "pipi", builtin: "pipi" });
  choices.push({ id: SYSTEM_EDITOR, name: tr("System Default", "系统默认应用"), builtin: "system" });
  return choices;
}

/**
 * The one the button opens with: the person's choice where it is installed and
 * fits the file, otherwise the best editor here for this kind of file, and the
 * system's handler when there is none.
 */
export function resolveEditor(preferred: string | undefined, editors: readonly EditorInfo[], filePath: string, options: ChoiceOptions = {}): EditorChoice {
  const choices = editorChoices(editors, filePath, options);
  const chosen = preferred ? choices.find((choice) => choice.id === preferred) : undefined;
  if (chosen) return chosen;
  const ranks = isProseFile(filePath) ? [...PROSE_RANK, ...CODE_RANK] : CODE_RANK;
  for (const id of ranks) {
    const hit = choices.find((choice) => choice.id === id);
    if (hit) return hit;
  }
  return choices[choices.length - 1];
}

/** Whether picking this choice for this file is a preference worth keeping: a PDF's only choice says nothing. */
export function remembersChoice(filePath: string): boolean {
  return isEditorFile(filePath);
}

/** "Open in Cursor" — the button's tooltip and the menu's rows. */
export function openLabel(choice: EditorChoice): string {
  if (choice.builtin === "system") return tr("Open with System Default", "用系统默认应用打开");
  return tf("Open in {editor}", "在 {editor} 中打开", { editor: choice.name });
}

/** The setting's rows: follow the file, each editor found, the app's own page, the system's handler. */
export function editorPreferenceChoices(editors: readonly EditorInfo[]): EditorChoice[] {
  return [
    ...sortEditors(editors).map((editor) => ({ id: editor.id, name: editor.name, icon: editor.icon })),
    { id: PIPI_EDITOR, name: "pipi", builtin: "pipi" as const },
    { id: SYSTEM_EDITOR, name: tr("System Default", "系统默认应用"), builtin: "system" as const },
  ];
}
