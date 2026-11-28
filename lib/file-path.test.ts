// Windows/POSIX path spelling helpers.
//
//   nsh test lib/file-path.test.ts
import { expect, test } from "nsh/test";
import { fileNameOfPath, isPathInside, joinPath, parentPathOf, trimTrailingPathSeparators } from "./file-path";

test("POSIX paths keep their exact spelling and shape", () => {
  expect(trimTrailingPathSeparators("/Users/me/Documents/")).toBe("/Users/me/Documents");
  expect(joinPath("/Users/me/Documents", "note.md")).toBe("/Users/me/Documents/note.md");
  expect(parentPathOf("/Users/me/Documents/note.md")).toBe("/Users/me/Documents");
  expect(fileNameOfPath("/Users/me/Documents/note.md")).toBe("note.md");
  expect(isPathInside("/Users/me/Documents/note.md", "/Users/me/Documents/")).toBe(true);
  expect(isPathInside("/Users/me/Documents2/note.md", "/Users/me/Documents")).toBe(false);
});

test("Windows paths split, join, and compare as native paths", () => {
  expect(trimTrailingPathSeparators("C:\\Users\\me\\Documents\\")).toBe("C:\\Users\\me\\Documents");
  expect(joinPath("C:\\Users\\me\\Documents", "note.md")).toBe("C:\\Users\\me\\Documents\\note.md");
  expect(parentPathOf("C:\\Users\\me\\Documents\\note.md")).toBe("C:\\Users\\me\\Documents");
  expect(parentPathOf("C:\\note.md")).toBe("C:\\");
  expect(fileNameOfPath("C:\\Users\\me\\Documents\\note.md")).toBe("note.md");
  expect(isPathInside("C:\\Users\\me\\Documents\\note.md", "C:\\Users\\me\\Documents\\")).toBe(true);
  expect(isPathInside("C:\\Users\\me\\Documents2\\note.md", "C:\\Users\\me\\Documents")).toBe(false);
  expect(isPathInside("c:\\users\\me\\documents\\note.md", "C:\\Users\\me\\Documents")).toBe(true);
});

test("mixed separators are understood without rewriting the path", () => {
  expect(parentPathOf("C:\\Users/me\\Documents\\note.md")).toBe("C:\\Users/me\\Documents");
  expect(fileNameOfPath("C:\\Users/me\\Documents\\note.md")).toBe("note.md");
  expect(isPathInside("C:\\Users/me\\Documents\\note.md", "C:/Users\\me/Documents")).toBe(true);
  expect(joinPath("/Users/me\\Documents", "note.md")).toBe("/Users/me\\Documents\\note.md");
});

test("bare and root paths keep useful parents", () => {
  expect(parentPathOf("note.md")).toBe("");
  expect(parentPathOf("/note.md")).toBe("/");
  expect(fileNameOfPath("/")).toBe("/");
});
