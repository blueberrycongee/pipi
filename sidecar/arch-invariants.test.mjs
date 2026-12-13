// Runtime architecture invariants on the Node side — INV-13 (LF-only framing
// through the real bridge host), INV-14 (loopback binds, 0o600, constant-time
// webhook auth), INV-15 (the daemon's Node children inherit the login-PATH
// handoff), INV-19 (read-only tables name only tools the daemon exposes) and
// INV-23 (the read-only control table still agrees with `requiredControlScope`).
// Each case is the behaviour the static gate points at, asserted directly; the
// last case in each pair proves the check can still tell a violation from a
// conforming source.
//
//   node --test sidecar/arch-invariants.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { daemonToolSurface, unhandedNodeChildren } from "../scripts/check-agent-invariants.mjs";
import { sidecarHandoffEnv } from "./env-paths.mjs";
import {
  buildCapabilitiesUpdateBlock,
  buildExternalOrchestrationPrompt,
  buildMcpInstructions,
  buildPiOrchestrationInstructions,
  CAPABILITIES_HELP,
  CAPABILITIES_VERSION,
  OBSOLETE_CAPABILITY_COPY_RULES,
  PIPI_CAPABILITY_REGISTRY,
  renderCapabilitiesDoc,
} from "./pipi-capabilities.mjs";
import { CLIENT_SCOPE_FULL_CONTROL, CLIENT_SCOPE_READ_ONLY, controlOpAllowed, READ_ONLY_CONTROL_OPS, requiredControlScope } from "./remote-scope.mjs";
import { signStandardWebhook, verifyWebhook } from "./triggers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => fs.readFileSync(path.join(here, name), "utf8");

const setLiteral = (source, name) => {
  const match = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(source);
  return match ? [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
};

// ── INV-13 ──────────────────────────────────────────────────────────────────

test("INV-13 · the bridge host frames NDJSON on LF only, carrying U+2028/U+2029 intact", async () => {
  const host = path.join(here, "external-bridge-host.mjs");
  const child = spawn(process.execPath, [host], { env: { ...process.env, PIPI_EXTERNAL_HOST_IDLE_MS: "400" }, stdio: ["pipe", "pipe", "pipe"] });
  const sessionId = "s\u2028x\u2029y";
  const records = [];
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let at = buffer.indexOf("\n");
    while (at !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.trim()) records.push(JSON.parse(line));
      at = buffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the bridge host did not exit in time (stderr: ${stderr.slice(-400)})`));
    }, 10_000);
    child.once("error", reject);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  // One record whose JSON string holds both Unicode line separators. A splitter
  // that treated them as record ends would never parse this line.
  child.stdin.write(
    `${JSON.stringify({ op: "open", sessionId, config: { driver: "acp", command: "definitely-not-a-real-binary-xyz" } })}\n`,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  child.stdin.write(`${JSON.stringify({ op: "shutdown" })}\n`);
  await exited;
  const exit = records.find((record) => record.type === "exit");
  assert.ok(exit, `the host wrote no exit record (stderr: ${stderr.slice(-400)})`);
  assert.equal(exit.sessionId, sessionId, "the record's sessionId did not survive the frame");
  assert.equal(stderr.includes("bad command"), false, "the host saw a broken line — it split inside the JSON string");
});

// ── INV-14 ──────────────────────────────────────────────────────────────────

test("INV-14 · webhook auth accepts a real signature and rejects every tampered one", () => {
  const secret = ["whsec", Buffer.from("pipi-arch-test-webhook-fixture").toString("base64")].join("_");
  const id = "msg_arch";
  const timestamp = "1700000000";
  const rawBody = '{"event":"build.failed"}';
  const headers = { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signStandardWebhook(secret, id, timestamp, rawBody) };
  assert.equal(verifyWebhook({ secret, headers, rawBody, now: Number(timestamp) * 1000 }).ok, true);
  assert.equal(verifyWebhook({ secret, headers: { ...headers, "webhook-signature": "v1,AAAA" }, rawBody, now: Number(timestamp) * 1000 }).ok, false);
  assert.equal(verifyWebhook({ secret, headers, rawBody: `${rawBody} `, now: Number(timestamp) * 1000 }).ok, false);
  assert.equal(verifyWebhook({ secret, headers: { ...headers, "webhook-timestamp": "1700009999" }, rawBody, now: Number(timestamp) * 1000 }).ok, false);
  // Bearer is compared by digest, so a correct token passes and a prefix does not.
  assert.equal(verifyWebhook({ secret, headers: { authorization: `Bearer ${secret}` } }).ok, true);
  assert.equal(verifyWebhook({ secret, headers: { authorization: `Bearer ${secret.slice(0, -1)}` } }).ok, false);
});

test("INV-14 · every sidecar listener binds loopback, and the trigger store stays owner-only", () => {
  const daemon = read("pipi-daemon.mjs");
  const listeners = [...daemon.matchAll(/\.listen\(([^;\n]*)\)/g)].map((match) => match[1]);
  assert.ok(listeners.length >= 3, "the daemon's listeners disappeared from the scan");
  for (const args of listeners) assert.match(args, /127\.0\.0\.1/, `a listener is not loopback-bound: ${args}`);
  const triggers = read("triggers.mjs");
  assert.match(triggers, /crypto\.timingSafeEqual/);
  assert.match(triggers, /0o600/);
  assert.equal(/0o6(?:44|66)/.test(triggers), false, "a trigger store file became group/world readable");
});

// ── INV-15 ──────────────────────────────────────────────────────────────────

test("INV-15 · every Node child the daemon spawns traces back to sidecarHandoffEnv", () => {
  const daemon = read("pipi-daemon.mjs");
  assert.deepEqual(unhandedNodeChildren(daemon), []);
  // The check still distinguishes a handoff from none.
  const bare = 'const child = spawn(pipiNodeExecutable(), [HELPER], { env: { ...childEnv() } });';
  assert.equal(unhandedNodeChildren(bare).length, 1);
});

test("INV-15 · the handed login PATH and proxy are removed before any child inherits them", async () => {
  const envPaths = path.join(here, "env-paths.mjs");
  const script = `
    const before = { login: process.env.PIPI_LOGIN_PATH, proxy: process.env.PIPI_SYSTEM_PROXY };
    const mod = await import(${JSON.stringify(`file://${envPaths}`)});
    process.stdout.write(JSON.stringify({ before, after: { login: process.env.PIPI_LOGIN_PATH, proxy: process.env.PIPI_SYSTEM_PROXY }, handoff: mod.sidecarHandoffEnv() }));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, PIPI_LOGIN_PATH: "/handed/only", PIPI_SYSTEM_PROXY: '{"proxy":"http://127.0.0.1:1"}' },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (out += chunk));
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`env probe exited ${code}`))));
  });
  const report = JSON.parse(out);
  assert.equal(report.before.login, "/handed/only");
  assert.equal(report.before.proxy, '{"proxy":"http://127.0.0.1:1"}');
  assert.equal(report.after.login, undefined);
  assert.equal(report.after.proxy, undefined);
  assert.equal(typeof report.handoff, "object");
  if (process.platform !== "win32") assert.match(report.handoff.PIPI_LOGIN_PATH, /\S/);
});

// ── INV-19 ──────────────────────────────────────────────────────────────────

test("INV-19 · read-only tables name only tools the daemon exposes, and only accepted actions", () => {
  const daemon = read("pipi-daemon.mjs");
  const surface = daemonToolSurface(daemon);
  assert.ok(surface.tools.includes("automations"), "the daemon tool surface could not be read");
  assert.ok(surface.tools.includes("session_read"));
  const extension = read("pipi-orchestrator-extension.mjs");
  const scope = read("remote-scope.mjs");
  const piFileTools = new Set(["read", "grep", "find", "ls"]);

  for (const [file, source, name] of [
    ["pipi-orchestrator-extension.mjs", extension, "READ_ONLY_TOOLS"],
    ["remote-scope.mjs", scope, "READ_ONLY_SESSION_TOOLS"],
  ]) {
    const names = setLiteral(source, name);
    assert.ok(names.length > 0, `${file} ${name} could not be read`);
    for (const tool of names) {
      if (piFileTools.has(tool)) continue;
      assert.ok(surface.tools.includes(tool), `${file} ${name} carries a ghost tool: ${tool}`);
    }
  }
  // Every tool the daemon itself marks read-only is one the approval gate lets through.
  const extensionReadOnly = new Set(setLiteral(extension, "READ_ONLY_TOOLS"));
  for (const tool of surface.readOnly) assert.ok(extensionReadOnly.has(tool), `the extension would gate ${tool}, which the daemon marks read-only`);
  // The read-only automation actions are a subset of what the daemon accepts.
  for (const action of setLiteral(extension, "READ_ONLY_AUTOMATION_ACTIONS")) assert.ok(surface.automationActions.includes(action), `unknown read-only action: ${action}`);
  // Memory reads are action-scoped too: the control channel and the Pi approval
  // gate may only bypass writes for actions the daemon itself classifies as reads.
  const daemonMemoryReads = setLiteral(daemon, "MEMORY_READ_ACTIONS");
  assert.deepEqual(daemonMemoryReads, ["schema", "sql", "search", "list"]);
  for (const [file, source] of [
    ["pipi-orchestrator-extension.mjs", extension],
    ["remote-scope.mjs", scope],
  ]) {
    const actions = setLiteral(source, "READ_ONLY_MEMORY_ACTIONS");
    assert.ok(actions.length > 0, `${file} READ_ONLY_MEMORY_ACTIONS could not be read`);
    for (const action of actions) assert.ok(daemonMemoryReads.includes(action), `${file} allows unknown/write memory action: ${action}`);
  }
  // The control-channel scope table and the extension agree on the daemon's reads.
  const fromScope = setLiteral(scope, "READ_ONLY_SESSION_TOOLS").filter((tool) => !piFileTools.has(tool));
  assert.deepEqual(fromScope.sort(), ["agents_list", "devices_list", "session_read", "sessions_list", "workspaces_list"]);
  for (const tool of fromScope) assert.ok(extensionReadOnly.has(tool), `the extension does not treat ${tool} as read-only`);
  // And the surface parser really does separate a ghost from a real tool.
  assert.equal(daemonToolSurface('const SESSION_TOOLS = [\n  {\n    name: "agents_list",\n  },\n];').tools.includes("triggers_list"), false);
});

test("INV-19 · PIPI_CAPABILITY_REGISTRY covers every Super Agent SESSION_TOOL and forbids obsolete UI copy", () => {
  const daemon = read("pipi-daemon.mjs");
  const surface = daemonToolSurface(daemon);
  assert.ok(surface.personaTools.length >= 10, "Super Agent SESSION_TOOLS surface could not be read");
  assert.match(CAPABILITIES_VERSION, /^cap_[0-9a-f]{12}$/, "CAPABILITIES_VERSION is a deterministic content fingerprint");

  const registeredTools = new Set();
  for (const entry of PIPI_CAPABILITY_REGISTRY) {
    assert.equal(typeof entry.id, "string");
    assert.ok(entry.id.length > 0);
    assert.equal(typeof entry.userSummary, "string");
    assert.ok(entry.userSummary.length > 10, `${entry.id} needs a meaningful userSummary`);
    assert.ok(Array.isArray(entry.examples) && entry.examples.length >= 1 && entry.examples.length <= 2, `${entry.id} needs 1-2 examples`);
    assert.equal(typeof entry.appEntry, "string");
    assert.ok(entry.appEntry.length > 0, `${entry.id} needs a current v0.3.0 appEntry`);
    assert.equal(typeof entry.availableWhen, "function", `${entry.id} needs an availableWhen predicate`);
    assert.ok(Array.isArray(entry.tools) && entry.tools.length > 0, `${entry.id} must bind at least one tool`);
    for (const tool of entry.tools) {
      assert.ok(surface.tools.includes(tool), `PIPI_CAPABILITY_REGISTRY entry "${entry.id}" names unknown tool "${tool}"`);
      registeredTools.add(tool);
    }
    // User-facing plain language must never leak internal tool names or jargon.
    const plainText = [entry.title, entry.userSummary, ...entry.examples].join("\n");
    for (const jargon of ["session_start", "present_files", "SQL-first MCP", 'mode: "baseline"', "automations"]) {
      assert.equal(plainText.includes(jargon), false, `${entry.id} plain-language copy leaks internal jargon "${jargon}"`);
    }
  }
  for (const tool of surface.personaTools) {
    assert.ok(registeredTools.has(tool), `Super Agent tool "${tool}" in SESSION_TOOLS is missing from PIPI_CAPABILITY_REGISTRY`);
  }

  // Rendered runtime capability docs & prompts must never carry retired pre-v0.3.0 UI paths.
  const renderedSurfaces = [
    ["CAPABILITIES_HELP", CAPABILITIES_HELP],
    ["renderCapabilitiesDoc(persona+mesh)", renderCapabilitiesDoc({ persona: true, mobileBeta: true })],
    ["buildMcpInstructions(persona)", buildMcpInstructions({ persona: true, allowAgentTools: true, mobileBeta: true })],
    ["buildMcpInstructions(coding)", buildMcpInstructions({ persona: false, external: false, allowAgentTools: true })],
    ["buildMcpInstructions(external)", buildMcpInstructions({ external: true, allowAgentTools: true })],
    ["buildExternalOrchestrationPrompt(persona)", buildExternalOrchestrationPrompt({ persona: true, mobileBeta: true })],
    ["buildPiOrchestrationInstructions(persona)", buildPiOrchestrationInstructions({ persona: true, mobileBeta: true })],
    ["buildCapabilitiesUpdateBlock", buildCapabilitiesUpdateBlock({ previousVersion: "cap_000000000000", persona: true, mobileBeta: true })],
  ];
  for (const [label, text] of renderedSurfaces) {
    for (const rule of OBSOLETE_CAPABILITY_COPY_RULES) {
      assert.equal(rule.pattern.test(text), false, `${label} reintroduced obsolete UI copy (${rule.id}): ${rule.reason}`);
    }
  }
});

// ── INV-23 ──────────────────────────────────────────────────────────────────

test("INV-23 · the read-only control table and requiredControlScope cannot drift", () => {
  const readOnlyOps = [...READ_ONLY_CONTROL_OPS];
  assert.ok(readOnlyOps.length >= 10, `the read-only control table shrank to ${readOnlyOps.length} ops — the policy table became unreadable`);
  // Every entry the table names is answered as read-only, whether the caller
  // sends `{ type }` or the bare op string.
  for (const op of readOnlyOps) {
    assert.equal(requiredControlScope({ type: op }), CLIENT_SCOPE_READ_ONLY, `${op} is in READ_ONLY_CONTROL_OPS but requiredControlScope denies it`);
    assert.equal(requiredControlScope(op), CLIENT_SCOPE_READ_ONLY, `${op} is in the table but the bare-string form denies it`);
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: op }), true, op);
  }
  // Nothing that mutates state may hide in the table: each of these writes is
  // denied to a read-only client and absent from it.
  const writes = [
    "attach",
    "in",
    "file",
    "workspaces",
    "viewing",
    "mark_read",
    "persona_update",
    "persona_delete",
    "persona_import",
    "wechat_qr_start",
    "wechat_qr_poll",
    "wechat_disconnect",
    "wechat_pair_reset",
    "wechat_bind_persona",
    "channel_action",
    "channel_disconnect",
    "channel_bind_persona",
    "kill",
    "remove",
    "stop",
    "stop_all",
    "set_runtime_mode",
    "set_session_choices",
    "start_session",
    "send",
    "prewarm",
    "clear_catalog",
    "config",
    "external_token",
    "install_cli",
    "prune_stale",
    "create_trigger",
    "update_trigger",
    "delete_trigger",
    "test_trigger",
    "shutdown",
    "shutdown_now",
    "tool",
  ];
  for (const op of writes) {
    assert.equal(READ_ONLY_CONTROL_OPS.has(op), false, `${op} mutates state but sits in READ_ONLY_CONTROL_OPS`);
    assert.equal(requiredControlScope({ type: op }), CLIENT_SCOPE_FULL_CONTROL, `${op} needs full control`);
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: op }), false, `${op} must be denied to a read-only client`);
  }
  // Unknown, missing and blank operations fail closed rather than falling through.
  for (const op of ["totally_unknown_op", "list_sessions_2", "List", ""]) {
    assert.equal(requiredControlScope({ type: op }), CLIENT_SCOPE_FULL_CONTROL, `an unknown op (${JSON.stringify(op)}) was not denied`);
  }
  assert.equal(requiredControlScope({}), CLIENT_SCOPE_FULL_CONTROL, "an op-less frame must need full control");
  assert.equal(requiredControlScope(undefined), CLIENT_SCOPE_FULL_CONTROL, "a missing frame must need full control");
  // The tool wrapper answers from its own tables, held to the same contract.
  for (const name of setLiteral(read("remote-scope.mjs"), "READ_ONLY_SESSION_TOOLS")) {
    assert.equal(requiredControlScope({ type: "tool", name }), CLIENT_SCOPE_READ_ONLY, `${name} is a read-only tool the scope denies`);
  }
  for (const name of ["session_send", "session_start", "session_stop", "message_edit", "persona_create", "persona_update", "present_files", "event_emit", "unknown_tool"]) {
    assert.equal(requiredControlScope({ type: "tool", name }), CLIENT_SCOPE_FULL_CONTROL, `${name} mutates state and needs full control`);
  }
  for (const action of ["schema", "sql", "search", "list"]) {
    assert.equal(requiredControlScope({ type: "tool", name: "memory", args: { action } }), CLIENT_SCOPE_READ_ONLY, `memory ${action} is read-only`);
  }
  for (const action of ["remember", "forget", "compact"]) {
    assert.equal(requiredControlScope({ type: "tool", name: "memory", args: { action } }), CLIENT_SCOPE_FULL_CONTROL, `memory ${action} mutates state`);
  }
  assert.equal(setLiteral(read("remote-scope.mjs"), "READ_ONLY_MEMORY_ACTIONS").includes("compact"), false, "memory compact is a write and must never become read-only");
  assert.equal(requiredControlScope({ type: "tool", name: "memory" }), CLIENT_SCOPE_FULL_CONTROL, "memory without a known read action fails closed");
});
