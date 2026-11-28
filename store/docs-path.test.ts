// Document identity and display names across Windows, POSIX, and mixed path spellings.
//
//   nsh test store/docs-path.test.ts
import { expect, test } from "nsh/test";
import { fakeBackend } from "../dev/fake-pi";
import { useBackend } from "./backend";
import { docTabTitle, isGeneratedNoteName, isNote, notesDir } from "./docs";
import { setDocsFolderPref } from "./prefs";

test("document names use the file component on Windows and mixed paths", () => {
  expect(docTabTitle("C:\\Users\\me\\Documents\\note.md")).toBe("note");
  expect(docTabTitle("C:\\Users/me\\Documents\\roadmap.markdown")).toBe("roadmap");
  expect(docTabTitle("/Users/me/Documents/note.md")).toBe("note");
  expect(isGeneratedNoteName("C:\\Users\\me\\Documents\\note-2026-01-01.md")).toBe(true);
  expect(isGeneratedNoteName("C:\\Users/me\\Documents\\note-2026-01-01.md")).toBe(true);
});

test("isNote understands a Windows default documents folder across separator spellings", () => {
  useBackend(fakeBackend({ dataDir: "C:\\Users\\me\\AppData\\pipi" }));
  setDocsFolderPref(undefined);
  expect(notesDir()).toBe("C:\\Users\\me\\AppData\\pipi\\docs");
  expect(isNote("C:\\Users\\me\\AppData\\pipi\\docs\\note.md")).toBe(true);
  expect(isNote("C:/Users/me/AppData/pipi/docs/note.md")).toBe(true);
  expect(isNote("C:\\Users/me\\AppData\\pipi/docs\\note.md")).toBe(true);
  expect(isNote("C:\\Users\\me\\AppData\\pipi\\docs2\\note.md")).toBe(false);
});

test("isNote understands a custom Windows documents folder with trailing or mixed separators", () => {
  useBackend(fakeBackend({ dataDir: "/Users/me/Library/Application Support/pipi" }));
  setDocsFolderPref("C:\\Users\\me\\Documents\\");
  expect(notesDir()).toBe("C:\\Users\\me\\Documents");
  expect(isNote("C:\\Users\\me\\Documents\\note.md")).toBe(true);
  expect(isNote("C:/Users/me/Documents/note.md")).toBe(true);
  expect(isNote("C:\\Users/me\\Documents\\note.md")).toBe(true);
  expect(isNote("C:\\Users\\me\\Documents2\\note.md")).toBe(false);
  expect(isNote("/Users/me/Documents/note.md")).toBe(false);
  setDocsFolderPref(undefined);
});
