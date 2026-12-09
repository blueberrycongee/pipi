import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectDaemon } from "./daemon-client.mjs";

/**
 * `persona_import` and `discover_bots` on the real daemon: what lands on disk,
 * that a second import of the same bot is the same Super Agent, and that the
 * default Pip's folder is never touched.
 */

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

async function openControl(homeDir, extras = {}) {
  const client = await connectDaemon({ home: homeDir, ...extras });
  let reqSeq = 0;
  const pending = new Map();
  const events = [];
  const sessions = new Map();
  let greeted = false;
  let helloReady;
  const helloPromise = new Promise((resolve) => (helloReady = resolve));
  client.onLine((msg) => {
    events.push(msg);
    if (msg.type === "hello" && !greeted) {
      greeted = true;
      for (const session of msg.sessions ?? []) sessions.set(session.id, session);
      helloReady(msg);
      return;
    }
    if ((msg.type === "session" || msg.type === "attach_start") && msg.session) sessions.set(msg.session.id, msg.session);
    if (msg.type === "session_removed" && msg.sessionId) sessions.delete(msg.sessionId);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await helloPromise;
  const call = (type, args = {}) => {
    const id = `pi_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  const waitUntil = async (pred, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await pred();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("timed out waiting for condition");
  };
  return { client, call, events, sessions, waitUntil };
}

function stopDaemon(home) {
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
  } catch {}
}

const IMPORT = {
  source: "openclaw",
  sourceId: "workspace",
  sourceDisplayPath: "~/.openclaw/workspace",
  name: "Codex",
  description: "AI companion · Focused, curious, warm",
  personaBody: "# Codex\n\nAI companion · Focused, curious, warm\n\nBe genuinely helpful.",
  memoryBody: "# Memory\n\nImported from OpenClaw.\n\n## About You\n\n- Timezone: Asia/Shanghai\n",
  agentId: "pi",
};

test("an imported bot lands as a lazy Super Agent, and importing it twice is one Super Agent", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-import-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await ctrl.call("config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"] }],
    overrides: {},
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });

  const first = await ctrl.call("persona_import", { input: IMPORT });
  assert.equal(first.created, true);
  const created = first.session;
  assert.equal(created.persona, true);
  assert.equal(created.personaId, "codex");
  assert.equal(created.title, "Codex");
  assert.equal(created.status, "idle", "an import never starts an agent process");
  assert.equal(created.loaded, false);
  assert.equal(created.agentId, "pi");
  assert.deepEqual(
    { source: created.importedFrom.source, sourceId: created.importedFrom.sourceId, sourceDisplayPath: created.importedFrom.sourceDisplayPath },
    { source: "openclaw", sourceId: "workspace", sourceDisplayPath: "~/.openclaw/workspace" },
  );
  assert.equal(typeof created.importedFrom.importedAt, "number");
  assert.deepEqual(ctrl.sessions.get(created.id), created, "the registry push carries the record to every client");

  const dir = path.join(home, "personas", "codex");
  assert.equal(created.cwd, dir);
  const persona = fs.readFileSync(path.join(dir, "PERSONA.md"), "utf8");
  assert.ok(persona.startsWith("# Codex\n"));
  assert.match(persona, /Be genuinely helpful\./);
  assert.equal(fs.existsSync(path.join(dir, "MEMORY.md")), false, "imports no longer materialize a MEMORY.md template");
  assert.equal(fs.statSync(path.join(dir, "PERSONA.md")).mode & 0o777, 0o600, "PERSONA.md is owner-only");
  const importedMemories = (await ctrl.call("tool", { name: "memory", args: { action: "list", personaId: "codex", query: "Timezone" } })).result;
  assert.equal(importedMemories.total, 1);
  assert.ok(importedMemories.memories[0]?.content.includes("Asia/Shanghai"), "memoryBody lands directly in memory.sqlite");

  const again = await ctrl.call("persona_import", { input: IMPORT });
  assert.equal(again.created, false, "the same bot is never two Super Agents");
  assert.equal(again.session.id, created.id);
  const personas = [...ctrl.sessions.values()].filter((session) => session.persona);
  assert.equal(personas.length, 1);

  // A different bot in the same source is its own Super Agent.
  const other = await ctrl.call("persona_import", { input: { ...IMPORT, sourceId: "second", name: "Nova" } });
  assert.equal(other.created, true);
  assert.equal(other.session.personaId, "nova");

  // Idempotency and `importedFrom` survive a daemon restart (the registry).
  await ctrl.waitUntil(() => {
    const text = fs.existsSync(path.join(home, "sessions.jsonl")) ? fs.readFileSync(path.join(home, "sessions.jsonl"), "utf8") : "";
    return text.includes('"sourceId":"workspace"') ? text : undefined;
  });
  const registry = fs.readFileSync(path.join(home, "sessions.jsonl"), "utf8");
  assert.match(registry, /"importedFrom":\{"source":"openclaw","sourceId":"workspace"/);
});

test("an import never writes the default Pip's folder, even when the bot is called Pip", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-import-default-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await ctrl.call("config", { agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true }], overrides: {}, allowAgentTools: true, linger: true });

  const pip = await ctrl.call("persona_import", { input: { ...IMPORT, sourceId: "pipish", name: "Pip" } });
  assert.notEqual(pip.session.personaId, "default");
  assert.notEqual(pip.session.personaId, "pip");
  assert.notEqual(pip.session.cwd, path.join(home, "persona"));
  assert.ok(pip.session.cwd.startsWith(path.join(home, "personas") + path.sep));
  const fallback = await ctrl.call("persona_import", { input: { ...IMPORT, sourceId: "defaultish", name: "default" } });
  assert.ok(fallback.session.cwd.startsWith(path.join(home, "personas") + path.sep));
  assert.equal(fs.existsSync(path.join(home, "persona")), false, "nothing ever writes the default Pip's folder");
  assert.equal(fs.existsSync(path.join(home, "personas", "pip")), false);
  assert.equal(fs.existsSync(path.join(home, "personas", "default")), false);
});

test("a real avatar is copied into the persona's folder; a missing one falls back to the coat", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-import-avatar-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const avatar = path.join(home, "face.png");
  fs.writeFileSync(avatar, TINY_PNG);
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await ctrl.call("config", { agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true }], overrides: {}, allowAgentTools: true, linger: true });

  const withImage = await ctrl.call("persona_import", { input: { ...IMPORT, sourceId: "face", avatarPath: avatar } });
  assert.ok(withImage.session.avatar, "the copied avatar is the record's");
  assert.ok(withImage.session.avatar.startsWith(withImage.session.cwd + path.sep));
  assert.equal(fs.readFileSync(withImage.session.avatar).equals(TINY_PNG), true);

  const gone = await ctrl.call("persona_import", { input: { ...IMPORT, sourceId: "gone", name: "Gone", avatarPath: path.join(home, "missing.png") } });
  assert.equal(gone.created, true, "an image that vanished never fails the import");
  assert.equal(gone.session.avatar, undefined);
  assert.ok(gone.session.coat, "the bot wears a Pip coat instead");
});

test("persona_import validates its input and refuses anything that is not a known source", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-import-bad-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await assert.rejects(ctrl.call("persona_import", { input: { ...IMPORT, source: "raft" } }), /unknown bot source/);
  await assert.rejects(ctrl.call("persona_import", { input: { ...IMPORT, sourceId: "" } }), /sourceId/);
  await assert.rejects(ctrl.call("persona_import", { input: { ...IMPORT, name: "   " } }), /name/);
});

test("discover_bots is a read-only control op; persona_import is not", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-import-scope-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const owner = await openControl(home);
  const reader = await openControl(home, { clientScope: "read-only" });
  t.after(() => {
    owner.client.close();
    reader.client.close();
    stopDaemon(home);
  });

  const found = await reader.call("discover_bots", {});
  assert.ok(Array.isArray(found.bots), "a read-only client may read what the machine already has");
  for (const bot of found.bots) {
    assert.equal(typeof bot.key, "string");
    assert.equal(typeof bot.source, "string");
    assert.equal(typeof bot.name, "string");
  }

  await assert.rejects(reader.call("persona_import", { input: IMPORT }), /requires full-control/);
  const created = await owner.call("persona_import", { input: IMPORT });
  assert.equal(created.created, true);
});
