import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sidecarFingerprint } from "./daemon-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function copySidecarTree(destination) {
  fs.mkdirSync(destination, { recursive: true });
  for (const name of fs.readdirSync(__dirname)) {
    if (name.endsWith(".mjs") && !name.endsWith(".test.mjs")) {
      fs.copyFileSync(path.join(__dirname, name), path.join(destination, name));
    }
  }
}

test("sidecarFingerprint follows the sidecar contents, not the directory they sit in", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-fingerprint-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const one = path.join(tmp, "one");
  const two = path.join(tmp, "two");
  copySidecarTree(one);
  copySidecarTree(two);

  const first = sidecarFingerprint(one);
  assert.equal(sidecarFingerprint(two), first, "the same bytes are the same runtime wherever they live — a byte-identical update never strands a daemon");
  assert.equal(sidecarFingerprint(one), first, "the fingerprint is deterministic");

  fs.appendFileSync(path.join(one, "pipi-daemon.mjs"), "// changed\n");
  assert.notEqual(sidecarFingerprint(one), first, "new daemon code changes the fingerprint");

  fs.appendFileSync(path.join(two, "message-edits.mjs"), "// changed\n");
  assert.notEqual(sidecarFingerprint(two), first, "daemon-imported helper code changes the fingerprint");

  copySidecarTree(two);
  fs.appendFileSync(path.join(two, "pipi-cli.mjs"), "// changed\n");
  assert.equal(sidecarFingerprint(two), first, "files outside the daemon's runtime leave the fingerprint alone");
});
