import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectDaemon } from "./daemon-client.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function removeTmp(dir) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!["ENOTEMPTY", "EBUSY", "EPERM"].includes(error?.code)) throw error;
      await sleep(50);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidGone(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await sleep(25);
  }
  return !processAlive(pid);
}

/** Smallest Pi-shaped RPC agent that persists real user/assistant transcript lines. */
function writeMemoryMockAgent(dir) {
  const script = path.join(dir, "memory-mock-pi.mjs");
  const sessionDir = path.join(dir, "agent-sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
if (process.argv[2] === "--version") {
  process.stdout.write("1.8.0\\n");
  process.exit(0);
}
const SESSION_DIR = ${JSON.stringify(sessionDir)};
const sessionFile = path.join(SESSION_DIR, \`sess-\${process.pid}-\${Date.now()}.jsonl\`);
let messages = [];
let seq = 0;
function save() {
  fs.writeFileSync(sessionFile, messages.map((message) => JSON.stringify({ type: "message", timestamp: message.timestamp, message })).join("\\n") + (messages.length ? "\\n" : ""));
}
function emit(record) {
  process.stdout.write(JSON.stringify(record) + "\\n");
}
function textOf(content) {
  return Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\\n") : String(content || "");
}
async function turn(prompt) {
  const user = { role: "user", content: [{ type: "text", text: String(prompt || "") }], timestamp: Date.now() };
  messages.push(user);
  save();
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: user });
  emit({ type: "message_end", message: user });
  const clean = textOf(user.content).replace(/^<pipi-persona\\b[^>]*>[\\s\\S]*?<\\/pipi-persona>\\s*/, "");
  const reply = { role: "assistant", content: [{ type: "text", text: \`memory mock reply: \${clean.slice(-240)}\` }], stopReason: "stop", timestamp: Date.now() + 1 };
  messages.push(reply);
  save();
  emit({ type: "message_start", message: reply });
  emit({ type: "message_end", message: reply });
  emit({ type: "turn_end" });
  emit({ type: "agent_end", willRetry: false });
  emit({ type: "agent_settled", aborted: false });
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const at = buf.indexOf("\\n");
    if (at < 0) break;
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    let cmd;
    try { cmd = JSON.parse(line); } catch { continue; }
    if (cmd.type === "get_state") {
      emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: path.basename(sessionFile, ".jsonl"), sessionFile, isStreaming: false, messageCount: messages.length } });
    } else if (cmd.type === "get_messages") {
      emit({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages } });
    } else if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
      void turn(cmd.message);
    } else if (cmd.type === "new_session") {
      messages = [];
      emit({ id: cmd.id, type: "response", command: "new_session", success: true, data: { cancelled: false } });
    } else {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
save();
`;
  fs.writeFileSync(script, code, { mode: 0o755 });
  return script;
}

async function openControl(home, env = {}) {
  const saved = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  let client;
  try {
    client = await connectDaemon({ home });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  let seq = 0;
  const pending = new Map();
  const events = [];
  const sessions = new Map();
  let helloResolve;
  const hello = new Promise((resolve) => (helloResolve = resolve));
  client.onLine((msg) => {
    events.push(msg);
    if (msg.type === "hello") {
      for (const session of msg.sessions ?? []) sessions.set(session.id, session);
      helloResolve(msg);
      return;
    }
    if ((msg.type === "session" || msg.type === "attach_start") && msg.session && !msg.id) sessions.set(msg.session.id, msg.session);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.type === "error" ? reject(new Error(msg.error || "daemon error")) : resolve(msg);
    }
  });
  await hello;
  const call = (type, args = {}) => {
    const id = `m_${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  const waitUntil = async (fn, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await sleep(25);
    }
    throw new Error("timed out waiting for memory daemon condition");
  };
  return { client, call, events, sessions, waitUntil };
}

async function configureMemoryAgent(ctrl, mockBin) {
  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: mockBin,
        models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text"] }],
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      },
    ],
    overrides: { pi: { binaryPath: mockBin } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    mobileBeta: true,
    linger: true,
  });
}

function tokenFor(home, sessionId) {
  const registry = fs.readFileSync(path.join(home, "sessions.jsonl"), "utf8");
  for (const line of registry.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record.type === "session" && record.info?.id === sessionId) return record.info.token;
    } catch {}
  }
  return undefined;
}

test("memory MCP tool, indexing, persona injection, scope rules, idle close, and clean shutdown", async (t) => {
  const tmp = tmpDir("pipi-memory-daemon-");
  const home = path.join(tmp, "home");
  const work = path.join(tmp, "work");
  fs.mkdirSync(work, { recursive: true });
  const mockBin = writeMemoryMockAgent(tmp);
  const ctrl = await openControl(home, {
    HOME: tmp,
    PIPI_DAEMON_POOL: "0",
    PIPI_MEMORY_IDLE_CLOSE_MS: "120",
  });
  let readOnly;
  let daemonPid;
  t.after(async () => {
    try { readOnly?.close(); } catch {}
    try { ctrl.client.close(); } catch {}
    try {
      if (!daemonPid) daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
      if (processAlive(daemonPid)) process.kill(daemonPid, "SIGTERM");
      await waitPidGone(daemonPid, 2500);
    } catch {}
    await removeTmp(tmp);
  });

  // Daemon startup itself must stay cold: no SQLite file or static memory import.
  assert.equal(fs.existsSync(path.join(home, "memory.sqlite")), false);
  const daemonSource = fs.readFileSync(new URL("./pipi-daemon.mjs", import.meta.url), "utf8");
  assert.equal(/^import\s+.*["']\.\/memory-db\.mjs["']/m.test(daemonSource), false, "memory-db must stay dynamically lazy-loaded");
  assert.match(daemonSource, /import\(["']\.\/memory-db\.mjs["']\)/);

  await configureMemoryAgent(ctrl, mockBin);
  const ext = await ctrl.call("external_token");
  const mcp = async (method, params = {}, token = ext.token) => {
    const res = await fetch(ext.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: `mm_${Math.random()}`, method, params }),
    });
    return { status: res.status, body: await res.json() };
  };
  const memory = async (args, token = ext.token) => {
    const response = await mcp("tools/call", { name: "memory", arguments: args }, token);
    const result = response.body.result;
    if (result?.isError) throw new Error(result.content?.[0]?.text || "memory tool failed");
    return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text || "{}");
  };

  const listed = (await mcp("tools/list")).body.result.tools.map((tool) => tool.name);
  assert.ok(listed.includes("memory"), "tools/list exposes the unified memory tool");
  assert.equal(listed.filter((name) => name === "memory").length, 1, "memory is one consolidated tool, not a family of fragments");

  // 1. schema + remember/search/sql/forget closed loop.
  const schema = await memory({ action: "schema" });
  assert.ok(schema.ddl.includes("memories(") && schema.ddl.includes("indexed_messages("));
  assert.ok(Array.isArray(schema.examples) && schema.examples.length >= 3);

  const transient = (await memory({
    action: "remember",
    title: "Transient SQL memory",
    content: "temporary memory-loop-anchor for the unified memory tool",
    kind: "fact",
    scope: "persona",
    tags: ["memory", "test"],
  })).memory;
  assert.equal(transient.persona_id, "default");
  assert.match(transient.id, /^mem_/);

  const foundTransient = await memory({ action: "search", query: "memory-loop-anchor", includeMessages: false });
  assert.ok(foundTransient.results.some((hit) => hit.id === transient.id && hit.source === "memory"));
  const sqlTransient = await memory({
    action: "sql",
    sql: "SELECT id, title, pinned FROM memories WHERE id = ? AND archived_at IS NULL",
    params: [transient.id],
  });
  assert.equal(sqlTransient.rows[0]?.id, transient.id);
  assert.equal((await memory({ action: "forget", id: transient.id })).forgotten, true);
  const forgottenSql = await memory({ action: "sql", sql: "SELECT archived_at FROM memories WHERE id = ?", params: [transient.id] });
  assert.notEqual(forgottenSql.rows[0]?.archived_at, null);

  const pinned = (await memory({
    action: "remember",
    title: "饮茶偏好",
    content: "用户喜欢茉莉花茶；这条置顶记忆必须进入新开场。",
    kind: "preference",
    scope: "persona",
    pinned: true,
    tags: ["preference", "tea"],
  })).memory;

  // 2. A completed coding session is indexed and searchable in both Chinese/English and SQL.
  const started = await ctrl.call("start_session", {
    input: {
      agentId: "pi",
      cwd: work,
      title: "memory transcript source",
      message: "请检查 sqlite-memory-anchor，并记录中文记忆线索 blue-cup-42",
    },
  });
  const ordinaryId = started.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(ordinaryId)?.status === "idle");
  await ctrl.waitUntil(() => ctrl.sessions.get(ordinaryId)?.file);
  const transcriptHits = await memory({ action: "search", query: "sqlite-memory-anchor 中文记忆线索" });
  assert.ok(transcriptHits.results.some((hit) => hit.source === "message" && hit.session_id === ordinaryId), JSON.stringify(transcriptHits.results));
  const transcriptSql = await memory({
    action: "sql",
    sql: "SELECT session_id, role, text FROM indexed_messages WHERE session_id = ? AND text LIKE ? ORDER BY at LIMIT 10",
    params: [ordinaryId, "%blue-cup-42%"],
  });
  assert.ok(transcriptSql.rows.some((row) => row.role === "user" && row.text.includes("中文记忆线索")));

  // A session caller inherits the owning/default persona and its id becomes source_session_id.
  const ordinaryToken = await ctrl.waitUntil(() => tokenFor(home, ordinaryId));
  const callerMemory = (await memory({ action: "remember", title: "Caller scoped", content: "caller persona inference probe" }, ordinaryToken)).memory;
  assert.equal(callerMemory.persona_id, "default");
  assert.equal(callerMemory.source_session_id, ordinaryId);

  // 3. Legacy MEMORY.md migrates once and pinned memory is injected into the persona opening.
  const personaDir = path.join(home, "persona");
  fs.mkdirSync(personaDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(personaDir, "MEMORY.md"), "# Memory\n\n- legacy migration marker: 喜欢手写笔记\n", { mode: 0o600 });
  const personaStart = await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "default", personaName: "Pip", message: "persona opening memory probe" },
  });
  const personaId = personaStart.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(personaId)?.status === "idle");
  await ctrl.waitUntil(() => ctrl.sessions.get(personaId)?.file);
  const personaTranscript = fs.readFileSync(ctrl.sessions.get(personaId).file, "utf8");
  assert.ok(personaTranscript.includes("<pinned-memories"), "persona opening carries the pinned block");
  assert.ok(personaTranscript.includes("用户喜欢茉莉花茶"), "pinned content is injected");
  assert.ok(personaTranscript.includes("call the memory tool"), "opening teaches the unified memory tool");
  const legacyRows = await memory({
    action: "sql",
    sql: "SELECT COUNT(*) AS count FROM memories WHERE id LIKE 'legacy_%' AND content LIKE '%legacy migration marker%'",
  });
  assert.equal(legacyRows.rows[0].count, 1, "MEMORY.md imports exactly once");
  const pinnedBytes = Number(/<pinned-memories bytes=\\"(\d+)\\"/.exec(personaTranscript)?.[1] || 0);
  assert.ok(pinnedBytes > 0 && pinnedBytes <= 4096, `pinned injection stays within 4 KB (${pinnedBytes})`);

  // 4. Group user and assistant messages are indexed under group_id.
  await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "researcher", personaName: "Researcher" },
  });
  const group = (await ctrl.call("group_create", { name: "Memory Squad", memberPersonaIds: ["default", "researcher"], defaultPersonaId: "default" })).group;
  await ctrl.call("group_send", { groupId: group.id, message: "group-memory-anchor 中文群聊线索" });
  await ctrl.waitUntil(() => ctrl.events.some((event) => event.type === "group_message" && event.groupId === group.id && event.message?.role === "assistant"), 12000);
  const groupHits = await memory({ action: "search", query: "group-memory-anchor 中文群聊线索" });
  assert.ok(groupHits.results.some((hit) => hit.source === "message" && hit.group_id === group.id), JSON.stringify(groupHits.results));
  const groupSql = await memory({
    action: "sql",
    sql: "SELECT role, text FROM indexed_messages WHERE group_id = ? AND text LIKE ? ORDER BY at",
    params: [group.id, "%group-memory-anchor%"],
  });
  assert.ok(groupSql.rows.some((row) => row.role === "user"));
  assert.ok(groupSql.rows.length >= 1);

  // 5. Read-only control scope can query but cannot mutate memory.
  readOnly = await connectDaemon({ home, clientScope: "read-only" });
  let roSeq = 0;
  const roPending = new Map();
  readOnly.onLine((msg) => {
    if (!msg.id || !roPending.has(msg.id)) return;
    const { resolve, reject } = roPending.get(msg.id);
    roPending.delete(msg.id);
    msg.type === "error" ? reject(new Error(msg.error || "daemon error")) : resolve(msg);
  });
  const roCall = (type, args = {}) => {
    const id = `ro_${++roSeq}`;
    return new Promise((resolve, reject) => {
      roPending.set(id, { resolve, reject });
      readOnly.send({ id, type, ...args });
    });
  };
  const roSchema = await roCall("tool", { name: "memory", args: { action: "schema" } });
  assert.ok(roSchema.result.ddl.includes("memories"));
  for (const action of ["search", "sql"]) {
    const args = action === "search" ? { action, query: "group-memory-anchor" } : { action, sql: "SELECT COUNT(*) AS count FROM memories" };
    await roCall("tool", { name: "memory", args });
  }
  await assert.rejects(
    roCall("tool", { name: "memory", args: { action: "remember", title: "denied", content: "denied" } }),
    /requires full-control/,
  );
  await assert.rejects(
    roCall("tool", { name: "memory", args: { action: "forget", id: pinned.id } }),
    /requires full-control/,
  );

  // 6. Idle maintenance checkpoints/closes; a later query transparently reopens.
  await ctrl.waitUntil(() => !fs.existsSync(path.join(home, "memory.sqlite-wal")) && !fs.existsSync(path.join(home, "memory.sqlite-shm")), 5000);
  const reopened = await memory({ action: "search", query: "茉莉花茶", includeMessages: false });
  assert.ok(reopened.results.some((hit) => hit.id === pinned.id));

  // 7. Graceful shutdown checkpoints again, exits, and leaves no dirty WAL sidecars.
  daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
  try { readOnly.close(); } catch {}
  try { await ctrl.call("shutdown_now"); } catch {}
  ctrl.client.close();
  assert.equal(await waitPidGone(daemonPid), true, "daemon did not exit gracefully");
  assert.equal(fs.existsSync(path.join(home, "memory.sqlite-wal")), false, "shutdown left a dirty WAL");
  assert.equal(fs.existsSync(path.join(home, "memory.sqlite-shm")), false, "shutdown left a dirty SHM");
});
