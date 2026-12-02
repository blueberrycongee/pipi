import { expect, test } from "nsh/test";
import {
  PIPI_EDITOR,
  SYSTEM_EDITOR,
  editorChoices,
  editorPreferenceChoices,
  isEditorFile,
  openLabel,
  remembersChoice,
  resolveEditor,
  sortEditors,
  type EditorInfo,
} from "./editors";

const editor = (id: string, name: string, kind: EditorInfo["kind"], icon?: string): EditorInfo => ({ id, name, kind, icon });

const XCODE = editor("xcode", "Xcode", "code");
const VSCODE = editor("vscode", "VS Code", "code", "/cache/editor-icons/vscode.png");
const CURSOR = editor("cursor", "Cursor", "code");
const OBSIDIAN = editor("obsidian", "Obsidian", "markdown");
const TYPORA = editor("typora", "Typora", "markdown", "/cache/editor-icons/typora.png");
const ALL = [XCODE, VSCODE, OBSIDIAN, CURSOR, TYPORA];

const ids = (choices: { id: string }[]) => choices.map((choice) => choice.id);

test("editors list writing tools first, each once, in the order they were found", () => {
  expect(ids(sortEditors([...ALL, VSCODE]))).toEqual(["obsidian", "typora", "xcode", "vscode", "cursor"]);
  expect(sortEditors([{ id: "", name: "x", kind: "code" }, { id: "y", name: "", kind: "code" }])).toEqual([]);
});

test("an editor is offered for text, never for what it cannot read", () => {
  for (const path of ["/a/notes.md", "/a/README.MD", "/a/main.ts", "/a/data.json", "/a/Makefile", "C:\\a\\app.py", "/a/x.txt"]) {
    expect(isEditorFile(path)).toBe(true);
  }
  for (const path of ["/a/report.pdf", "/a/deck.pptx", "/a/photo.png", "/a/archive.zip", "/a/movie.mp4", "/a/thing.sketch", "", undefined]) {
    expect(isEditorFile(path)).toBe(false);
  }
});

test("a Markdown file lists writing tools, code editors, pipi's own page, then the system's handler", () => {
  expect(ids(editorChoices(ALL, "/a/notes.md"))).toEqual(["obsidian", "typora", "xcode", "vscode", "cursor", PIPI_EDITOR, SYSTEM_EDITOR]);
  // Inside the document page, that page is no destination.
  expect(ids(editorChoices(ALL, "/a/notes.md", { inDoc: true }))).toEqual(["obsidian", "typora", "xcode", "vscode", "cursor", SYSTEM_EDITOR]);
  // Code goes to code editors; plain text to both, without the document page.
  expect(ids(editorChoices(ALL, "/a/main.ts"))).toEqual(["xcode", "vscode", "cursor", SYSTEM_EDITOR]);
  expect(ids(editorChoices(ALL, "/a/x.txt"))).toEqual(["obsidian", "typora", "xcode", "vscode", "cursor", SYSTEM_EDITOR]);
  // What no editor reads has the system's handler alone.
  expect(ids(editorChoices(ALL, "/a/report.pdf"))).toEqual([SYSTEM_EDITOR]);
  expect(ids(editorChoices([], "/a/notes.md"))).toEqual([PIPI_EDITOR, SYSTEM_EDITOR]);
  expect(editorChoices(ALL, "/a/notes.md").find((choice) => choice.id === "typora")?.icon).toBe("/cache/editor-icons/typora.png");
});

test("with nothing chosen, the best editor here for the file is used", () => {
  expect(resolveEditor(undefined, ALL, "/a/notes.md").id).toBe("typora");
  expect(resolveEditor(undefined, ALL, "/a/main.ts").id).toBe("cursor");
  // Obsidian keeps its own vaults: never guessed, so a code editor takes the note.
  expect(resolveEditor(undefined, [OBSIDIAN, XCODE, VSCODE], "/a/notes.md").id).toBe("vscode");
  expect(resolveEditor(undefined, [OBSIDIAN], "/a/notes.md").id).toBe(SYSTEM_EDITOR);
  expect(resolveEditor(undefined, [], "/a/notes.md").id).toBe(SYSTEM_EDITOR);
  expect(resolveEditor(undefined, ALL, "/a/report.pdf").id).toBe(SYSTEM_EDITOR);
});

test("the person's choice stands where it is installed and fits, and falls back where it does not", () => {
  expect(resolveEditor("obsidian", ALL, "/a/notes.md").id).toBe("obsidian");
  expect(resolveEditor("xcode", ALL, "/a/main.ts").id).toBe("xcode");
  expect(resolveEditor(SYSTEM_EDITOR, ALL, "/a/notes.md").id).toBe(SYSTEM_EDITOR);
  expect(resolveEditor(PIPI_EDITOR, ALL, "/a/notes.md").id).toBe(PIPI_EDITOR);
  // A writing tool does not open code; pipi's page opens only Markdown, and not itself.
  expect(resolveEditor("typora", ALL, "/a/main.ts").id).toBe("cursor");
  expect(resolveEditor(PIPI_EDITOR, ALL, "/a/main.ts").id).toBe("cursor");
  expect(resolveEditor(PIPI_EDITOR, ALL, "/a/notes.md", { inDoc: true }).id).toBe("typora");
  // Uninstalled since it was chosen.
  expect(resolveEditor("zed", ALL, "/a/main.ts").id).toBe("cursor");
  expect(resolveEditor("cursor", ALL, "/a/report.pdf").id).toBe(SYSTEM_EDITOR);
});

test("only a choice made for a text file is kept as the preference", () => {
  expect(remembersChoice("/a/notes.md")).toBe(true);
  expect(remembersChoice("/a/main.ts")).toBe(true);
  expect(remembersChoice("/a/report.pdf")).toBe(false);
});

test("the button says where the file will open", () => {
  expect(openLabel(resolveEditor("cursor", ALL, "/a/main.ts"))).toBe("Open in Cursor");
  expect(openLabel(resolveEditor(PIPI_EDITOR, ALL, "/a/notes.md"))).toBe("Open in pipi");
  expect(openLabel(resolveEditor(SYSTEM_EDITOR, ALL, "/a/notes.md"))).toBe("Open with System Default");
});

test("the setting offers every editor found, pipi's page and the system's handler", () => {
  expect(ids(editorPreferenceChoices(ALL))).toEqual(["obsidian", "typora", "xcode", "vscode", "cursor", PIPI_EDITOR, SYSTEM_EDITOR]);
  expect(ids(editorPreferenceChoices([]))).toEqual([PIPI_EDITOR, SYSTEM_EDITOR]);
});
