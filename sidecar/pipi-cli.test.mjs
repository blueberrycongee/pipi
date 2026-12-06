import assert from "node:assert/strict";
import test from "node:test";
import { desktopAppDataDir, resolveMobileBetaDataDir } from "./mobile-beta.mjs";
import { extractHomeArgs, formatSendReceipt, personaDeliveryWarning, sendReceiptWarning } from "./pipi-cli.mjs";

test("extractHomeArgs supports --home <dir> and --home=<dir>, with the last occurrence winning", () => {
  assert.deepEqual(extractHomeArgs(["--home", "/old", "sessions", "--home", "/new"]), {
    args: ["sessions"],
    home: "/new",
    error: undefined,
  });
  assert.deepEqual(extractHomeArgs(["--home=/old", "send", "s_1", "hello", "--home=/new"]), {
    args: ["send", "s_1", "hello"],
    home: "/new",
    error: undefined,
  });
  assert.deepEqual(extractHomeArgs(["send", "s_1", "hello"]), { args: ["send", "s_1", "hello"], home: undefined, error: undefined });
});

test("extractHomeArgs never leaves the home value behind as a positional argument", () => {
  const parsed = extractHomeArgs(["--home", "/tmp/daemon home", "send", "s_1", "hello there"]);
  assert.deepEqual(parsed.args, ["send", "s_1", "hello there"]);
  assert.equal(parsed.home, "/tmp/daemon home");
  assert.equal(extractHomeArgs(["--home"]).error, "--home needs a directory");
  assert.equal(extractHomeArgs(["--home="]).error, "--home needs a directory");
});

test("send receipts distinguish delivered, queued, and reviving targets", () => {
  assert.equal(formatSendReceipt({ sessionId: "s_live", status: "idle", queued: false, delivery: "delivered" }), "delivered to s_live (idle)");
  assert.equal(formatSendReceipt({ sessionId: "s_busy", status: "working", queued: true, delivery: "queued" }), "queued for s_busy (working)");
  assert.equal(formatSendReceipt({ sessionId: "s_dead", status: "failed", queued: true, delivery: "reviving" }), "reviving and queued for s_dead (failed)");
  assert.equal(formatSendReceipt({ sessionId: "s_cold", status: "idle", queued: true, delivery: "reviving" }), "reviving and queued for s_cold (idle)");
  assert.equal(
    sendReceiptWarning({ sessionId: "s_dead", status: "failed", queued: true, delivery: "reviving", lastError: "ECONNRESET\nwhile connecting" }),
    "warning: target session was failed (ECONNRESET while connecting) — reviving",
  );
  assert.equal(sendReceiptWarning({ sessionId: "s_live", status: "idle", queued: false }), undefined);
});

test("persona delivery warnings name the persona, its title, and its last error", () => {
  assert.equal(
    personaDeliveryWarning(
      { id: "s_pip", title: "Pip", status: "failed", error: "provider exploded\ntwice" },
      { status: "failed", lastError: "provider exploded\ntwice" },
    ),
    "warning: persona s_pip (Pip) was failed (provider exploded twice) — reviving and delivering",
  );
  assert.equal(personaDeliveryWarning({ id: "s_pip", title: "Pip", status: "idle" }, { status: "idle" }), undefined);
});

test("resolveMobileBetaDataDir targets the desktop app dataDir by default even on a fresh install", () => {
  const emptyFs = { existsSync: () => false };
  assert.equal(desktopAppDataDir("darwin", { HOME: "/Users/u" }), "/Users/u/Library/Application Support/dev.pipi.app");
  assert.equal(
    resolveMobileBetaDataDir({ env: { HOME: "/Users/u" }, platform: "darwin", fs: emptyFs }),
    "/Users/u/Library/Application Support/dev.pipi.app",
  );
  assert.equal(
    resolveMobileBetaDataDir({ env: { USERPROFILE: String.raw`C:\Users\u` }, platform: "win32", fs: emptyFs }),
    String.raw`C:\Users\u\AppData\Roaming\dev.pipi.app`,
  );
  assert.equal(
    resolveMobileBetaDataDir({ env: { HOME: "/home/u" }, platform: "linux", fs: emptyFs }),
    "/home/u/.local/share/dev.pipi.app",
  );
  // Linux CLI-only host with ~/.pipi/daemon.json and no desktop dir keeps targeting ~/.pipi.
  const cliOnlyFs = { existsSync: (file) => file === "/home/u/.pipi/daemon.json" };
  assert.equal(
    resolveMobileBetaDataDir({ env: { HOME: "/home/u" }, platform: "linux", fs: cliOnlyFs }),
    "/home/u/.pipi",
  );
  // Explicit --home, PIPI_HOME, and PIPI_REMOTE_DATA_DIR override the default.
  assert.equal(
    resolveMobileBetaDataDir({ home: "/tmp/custom/daemon", env: { HOME: "/Users/u" }, platform: "darwin", fs: emptyFs }),
    "/tmp/custom",
  );
  assert.equal(
    resolveMobileBetaDataDir({ env: { HOME: "/Users/u", PIPI_HOME: "/tmp/env/daemon-dev" }, platform: "darwin", fs: emptyFs }),
    "/tmp/env",
  );
  assert.equal(
    resolveMobileBetaDataDir({
      home: "/tmp/custom/daemon",
      env: { HOME: "/Users/u", PIPI_REMOTE_DATA_DIR: "/tmp/override" },
      platform: "darwin",
      fs: emptyFs,
    }),
    "/tmp/override",
  );
});
