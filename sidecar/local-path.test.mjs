import assert from "node:assert/strict";
import test from "node:test";
import { normalizeLocalPathInput } from "./local-path.mjs";

const hostPath = (posix) => (process.platform === "win32" ? posix.replaceAll("/", "\\") : posix);

test("normalizeLocalPathInput handles file URLs, Windows drives, and tilde spellings uniformly", () => {
  assert.equal(normalizeLocalPathInput("shots/a.png", "/repo"), hostPath("/repo/shots/a.png"));
  assert.equal(normalizeLocalPathInput("file:///tmp/a%20b.png", "/repo"), hostPath("/tmp/a b.png"));
  assert.equal(normalizeLocalPathInput("file:///C:/Users/A/a%20b.png", "/repo"), "C:\\Users\\A\\a b.png");
  assert.equal(normalizeLocalPathInput("file://localhost/C:/Users/A/a.png", "/repo"), "C:\\Users\\A\\a.png");
  assert.equal(normalizeLocalPathInput("~\\Pictures\\a.png", "/repo", { home: "C:\\Users\\A" }), "C:\\Users\\A\\Pictures\\a.png");
  assert.equal(normalizeLocalPathInput("~/Pictures/a.png", "/repo", { home: "/home/a" }), hostPath("/home/a/Pictures/a.png"));
  assert.equal(normalizeLocalPathInput("out\\a.png", "C:\\src\\proj"), "C:\\src\\proj\\out\\a.png");
});
