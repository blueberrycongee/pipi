import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { encodePiSessionCwd } from "./list-sessions-core.mjs";

// Pi keeps each cwd's sessions in `sessions/--<encoded-cwd>--/`. The encoding
// is what finds them at all, and it is host-independent in the one way that
// matters here: a Windows drive path keeps neither its backslashes nor its
// colon, so a Windows install can list its own history.

test("a POSIX cwd encodes its separators, never its letters", () => {
  assert.equal(encodePiSessionCwd("/Users/foo/repo"), "Users-foo-repo");
  assert.equal(encodePiSessionCwd("/Users/foo/my repo"), "Users-foo-my repo");
});

test("a Windows drive path loses backslashes and the drive colon", () => {
  const encoded = encodePiSessionCwd(String.raw`C:\Users\foo\repo`, path.win32.resolve);
  assert.equal(encoded, "C--Users-foo-repo");
  assert.ok(!encoded.includes("\\"), "a backslash must not reach the session directory name");
  assert.ok(!encoded.includes(":"), "the drive colon must not reach the session directory name");
});

test("a UNC path drops both leading backslashes", () => {
  const encoded = encodePiSessionCwd(String.raw`\\server\share\repo`, path.win32.resolve);
  assert.equal(encoded, "server-share-repo");
});
