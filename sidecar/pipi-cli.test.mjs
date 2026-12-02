import assert from "node:assert/strict";
import test from "node:test";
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
