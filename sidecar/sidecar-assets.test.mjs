import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("every runtime sidecar helper is registered for OTA materialization", () => {
  const runtimeHelpers = fs
    .readdirSync(__dirname)
    .filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"))
    .sort();
  const source = fs.readFileSync(path.join(__dirname, "../pi/sidecar.ts"), "utf8");
  const registered = [...source.matchAll(/^  "([^"]+\.mjs)": \w+,$/gm)].map((match) => match[1]).sort();
  assert.deepEqual(registered, runtimeHelpers);
  for (const name of runtimeHelpers) {
    assert.match(source, new RegExp(`\\.\\./sidecar/${name.replaceAll(".", "\\.")}\\?url`), `${name} is imported as a bundled asset`);
  }
});

/** The file names between a declaration and its closing bracket, in the order written. */
function listedNames(source, declaration) {
  const at = source.indexOf(declaration);
  assert.notEqual(at, -1, `${declaration} is declared`);
  const open = source.indexOf("[", at);
  const close = source.indexOf("]", open);
  return [...source.slice(open + 1, close).matchAll(/"([^"]+\.mjs)"/g)].map((match) => match[1]);
}

test("the daemon fingerprint names exactly the UI's files, in its own order", () => {
  // The UI compares its own fingerprint with the one a running daemon reports: a
  // helper added to one list and not the other makes two byte-identical trees
  // disagree, and every connect replaces a daemon that was never stale.
  const ui = listedNames(fs.readFileSync(path.join(__dirname, "../pi/sidecar.ts"), "utf8"), "export const SIDECAR_FINGERPRINT_FILES");
  const daemon = listedNames(fs.readFileSync(path.join(__dirname, "daemon-client.mjs"), "utf8"), "const FINGERPRINT_FILES");
  assert.ok(ui.length > 0 && daemon.length > 0);
  assert.deepEqual(daemon, ui);
});
