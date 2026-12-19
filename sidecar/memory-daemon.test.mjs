import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  const commandLog = path.join(dir, "get-messages-log.jsonl");
  fs.mkdirSync(sessionDir, { recursive: true });
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
if (process.argv[2] === "--version") {
  process.stdout.write("1.8.0\\n");
  process.exit(0);
}
const SESSION_DIR = ${JSON.stringify(sessionDir)};
const COMMAND_LOG = ${JSON.stringify(commandLog)};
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
async function callMcp(name, args) {
  const res = await fetch(process.env.PIPI_ORCHESTRATOR_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.PIPI_ORCHESTRATOR_TOKEN },
    body: JSON.stringify({ jsonrpc: "2.0", id: "mock_" + Math.random(), method: "tools/call", params: { name, arguments: args } }),
  });
  return res.json();
}
async function turn(prompt) {
  const user = { role: "user", content: [{ type: "text", text: String(prompt || "") }], timestamp: Date.now() };
  messages.push(user);
  save();
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: user });
  emit({ type: "message_end", message: user });
  let clean = textOf(user.content).replace(/^<pipi-persona\\b[^>]*>[\\s\\S]*?<\\/pipi-persona>\\s*/, "");
  const wrapped = /^<pipi-message\\b[^>]*>([\\s\\S]*?)<\\/pipi-message>\\s*$/.exec(clean);
  if (wrapped) clean = wrapped[1].trim();
  let replyText = \`memory mock reply: \${clean.slice(-240)}\`;
  if (clean.startsWith("edit-memory-mock:")) {
    const editResult = await callMcp("message_edit", { content: "edited by memory mock" });
    replyText = editResult?.result?.isError ? "memory mock edit failed" : "<no-reply/>";
  }
  const reply = { role: "assistant", content: [{ type: "text", text: replyText }], stopReason: "stop", timestamp: Date.now() + 1 };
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
      try { fs.appendFileSync(COMMAND_LOG, JSON.stringify({ tailTurns: Object.hasOwn(cmd, "tailTurns") ? cmd.tailTurns : null }) + "\\n"); } catch {}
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

  const toolList = (await mcp("tools/list")).body.result.tools;
  const listed = toolList.map((tool) => tool.name);
  assert.ok(listed.includes("memory"), "tools/list exposes the unified memory tool");
  assert.equal(listed.filter((name) => name === "memory").length, 1, "memory is one consolidated tool, not a family of fragments");
  const memoryTool = toolList.find((tool) => tool.name === "memory");
  for (const action of ["list", "remember", "forget", "compact"]) assert.ok(memoryTool.inputSchema.properties.action.enum.includes(action), `memory action enum exposes ${action}`);
  for (const key of ["pinnedOnly", "includeArchived", "offset"]) assert.ok(memoryTool.inputSchema.properties[key], `memory schema exposes ${key}`);
  assert.equal(memoryTool.inputSchema.additionalProperties, false);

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

  const initialList = await memory({ action: "list" });
  assert.equal(initialList.personaId, "default");
  assert.deepEqual(initialList.stats, {
    activeMemories: 1,
    pinnedMemories: 1,
    archivedMemories: 1,
    pinnedBytes: 98,
    pinnedBudgetBytes: 4096,
    indexedSessions: 0,
    indexedMessages: 0,
  });
  assert.equal(initialList.total, 1, "archived memories stay out of the default list");
  assert.equal(initialList.memories[0]?.id, pinned.id);
  assert.equal(initialList.memories[0]?.pinned, 1);
  assert.ok(initialList.memories[0]?.created_at && initialList.memories[0]?.updated_at);
  assert.equal((await memory({ action: "list", includeArchived: true })).total, 2);
  assert.equal((await memory({ action: "list", pinnedOnly: true })).total, 1);
  assert.equal((await memory({ action: "list", query: "茉莉花茶" })).memories[0]?.id, pinned.id);
  assert.equal((await memory({ action: "list", query: "茉莉花茶", kind: "preference", scope: "persona", limit: 10, offset: 0 })).total, 1);
  assert.equal((await memory({ action: "list", query: "不存在的关键词" })).total, 0);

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

  // 3. Project pins enter openings; partial remember/restore, dedupe metadata, compact, and memory_changed stay on the control surface.
  const projectPinned = (await memory({
    action: "remember",
    title: "项目级置顶决策",
    content: "项目级置顶记忆必须进入新开场。",
    kind: "decision",
    scope: "project",
    project: work,
    pinned: true,
  })).memory;
  ctrl.events.length = 0;
  const repinned = (await memory({ action: "remember", id: projectPinned.id, pinned: true })).memory;
  assert.equal(repinned.title, "项目级置顶决策", "partial pin preserves title/content");
  assert.equal(repinned.content, "项目级置顶记忆必须进入新开场。");
  assert.equal(repinned.kind, "decision");
  const rememberEvent = await ctrl.waitUntil(() => ctrl.events.find((event) => event.type === "memory_changed" && event.personaId === "default"), 2500);
  assert.equal(rememberEvent.reason, "remember");
  assert.equal(typeof rememberEvent.revision, "number");
  assert.equal(rememberEvent.memories, undefined, "memory_changed carries no memory payload");
  assert.equal(rememberEvent.memory, undefined);

  await memory({ action: "forget", id: projectPinned.id });
  const restored = (await memory({ action: "remember", id: projectPinned.id })).memory;
  assert.equal(restored.archived_at, null, "bare id remember restores a soft archive");
  assert.equal(restored.pinned, 1, "restore preserves the pin bit");

  const dedupeBase = (await memory({ action: "remember", title: "Tea duplicate", content: "same tea memory", pinned: true })).memory;
  const deduped = await memory({ action: "remember", title: "  tea   duplicate ", content: "same   tea memory", tags: ["tea"] });
  assert.equal(deduped.deduped, true);
  assert.equal(deduped.replacedId, dedupeBase.id);
  assert.equal(deduped.memory.pinned, 1, "exact conservative dedupe merge preserves pins");
  const distinctSameTitle = await memory({ action: "remember", title: "Tea duplicate", content: "same tea memory, different condition", tags: ["tea"] });
  assert.notEqual(distinctSameTitle.memory.id, dedupeBase.id, "same title with different content never merges");
  assert.equal(distinctSameTitle.deduped, undefined);
  assert.equal(distinctSameTitle.memory.pinned, 0, "distinct entry never inherits pin");
  assert.equal(distinctSameTitle.possibleRelated?.[0]?.id, dedupeBase.id);
  const compactBase = (await memory({ action: "remember", title: "Compact duplicate", content: "compact duplicate body", dedupe: false })).memory;
  const compactCopy = (await memory({ action: "remember", title: "Compact duplicate", content: "compact duplicate body", dedupe: false })).memory;
  ctrl.events.length = 0;
  const compacted = await memory({ action: "compact" });
  assert.ok(compacted.archivedCount >= 1, JSON.stringify(compacted));
  assert.ok(compacted.archivedIds.includes(compactCopy.id) || compacted.archivedIds.includes(compactBase.id), "compact archives one unpinned duplicate");
  assert.equal(compacted.archivedIds.includes(dedupeBase.id), false, "compact never archives the pinned row");
  assert.equal(compacted.archivedIds.includes(distinctSameTitle.memory.id), false, "compact retains same-title different-content entries");
  const compactEvent = await ctrl.waitUntil(() => ctrl.events.find((event) => event.type === "memory_changed" && event.personaId === "default"), 2500);
  assert.equal(compactEvent.reason, "compact");
  const compactRows = await memory({ action: "sql", sql: "SELECT archived_at FROM memories WHERE id IN (?, ?)", params: [compactBase.id, compactCopy.id] });
  assert.equal(compactRows.rows.length, 2, "compact only soft-archives; rows remain queryable");
  const forgetProbe = (await memory({ action: "remember", title: "Forget broadcast probe", content: "soft archive broadcast probe" })).memory;
  ctrl.events.length = 0;
  const forgotten = await memory({ action: "forget", id: forgetProbe.id });
  assert.equal(forgotten.forgotten, true);
  assert.equal(forgotten.hard, false, "forget defaults to soft archive");
  assert.ok(forgotten.archivedAt, "soft archive returns archivedAt");
  const forgetEvent = await ctrl.waitUntil(() => ctrl.events.find((event) => event.type === "memory_changed" && event.personaId === "default"), 2500);
  assert.equal(forgetEvent.reason, "forget");

  // 4. Legacy MEMORY.md migrates once and pinned memory is injected into the persona opening.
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
  assert.ok(personaTranscript.includes("项目级置顶记忆必须进入新开场"), "project-scoped pinned content is injected even when the opening has no explicit project key");
  assert.ok(personaTranscript.includes("memory(action:") && personaTranscript.includes("remember"), "opening teaches SQL-first remember");
  for (const action of ["schema", "list", "search", "sql", "forget"]) assert.ok(personaTranscript.includes(action), `opening mentions memory ${action}`);
  assert.equal(personaTranscript.includes("<memory-index"), false, "the opening no longer injects the legacy memory file");
  assert.equal(personaTranscript.includes("MEMORY.md"), false, "the opening no longer teaches or embeds MEMORY.md");
  const legacyRows = await memory({
    action: "sql",
    sql: "SELECT COUNT(*) AS count FROM memories WHERE id LIKE 'legacy_%' AND content LIKE '%legacy migration marker%'",
  });
  assert.equal(legacyRows.rows[0].count, 1, "MEMORY.md imports exactly once");
  const pinnedBytes = Number(/<pinned-memories bytes=\\"(\d+)\\"/.exec(personaTranscript)?.[1] || 0);
  assert.ok(pinnedBytes > 0 && pinnedBytes <= 4096, `pinned injection stays within 4 KB (${pinnedBytes})`);

  // A later external edit is noticed by signature and folds only the new lines into SQLite.
  fs.appendFileSync(path.join(personaDir, "MEMORY.md"), "- legacy append marker: 晚上喝咖啡\n");
  const appended = await memory({ action: "list", query: "legacy append marker" });
  assert.equal(appended.total, 1, "memory list warms a changed legacy file before reading");
  assert.ok(appended.memories[0]?.content.includes("晚上喝咖啡"));
  const legacyAfterAppend = await memory({
    action: "sql",
    sql: "SELECT COUNT(*) AS count FROM memories WHERE id LIKE 'legacy_%' AND (content LIKE '%legacy migration marker%' OR content LIKE '%legacy append marker%')",
  });
  assert.equal(legacyAfterAppend.rows[0].count, 2, "the changed legacy file imports exactly one new row");
  assert.equal((await memory({ action: "list", query: "legacy append marker" })).total, 1, "a second warmup stays idempotent");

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
  const indexedList = await memory({ action: "list", limit: 1 });
  assert.ok(indexedList.stats.indexedSessions >= 2, `expected indexed sessions in stats, got ${indexedList.stats.indexedSessions}`);
  assert.ok(indexedList.stats.indexedMessages >= 4, `expected indexed messages in stats, got ${indexedList.stats.indexedMessages}`);
  assert.ok(indexedList.stats.activeMemories >= 3, "stats remain persona-visible memory counts, not message counts");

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
  for (const action of ["search", "sql", "list"]) {
    const args = action === "search" ? { action, query: "group-memory-anchor" } : action === "sql" ? { action, sql: "SELECT COUNT(*) AS count FROM memories" } : { action };
    const response = await roCall("tool", { name: "memory", args });
    if (action === "list") assert.ok(response.result.stats && Array.isArray(response.result.memories), "read-only memory list returns the UI contract");
  }
  await assert.rejects(
    roCall("tool", { name: "memory", args: { action: "remember", title: "denied", content: "denied" } }),
    /requires full-control/,
  );
  await assert.rejects(
    roCall("tool", { name: "memory", args: { action: "forget", id: pinned.id } }),
    /requires full-control/,
  );
  await assert.rejects(
    roCall("tool", { name: "memory", args: { action: "compact" } }),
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


test("message_edit asks Pi for only the two-turn tail before falling back", async (t) => {
  const tmp = tmpDir("pipi-memory-message-edit-tail-");
  const home = path.join(tmp, "home");
  const mockBin = writeMemoryMockAgent(tmp);
  const ctrl = await openControl(home, { HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_MEMORY_IDLE_CLOSE_MS: "120" });
  let daemonPid;
  t.after(async () => {
    try { ctrl.client.close(); } catch {}
    try {
      if (!daemonPid) daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
      if (processAlive(daemonPid)) process.kill(daemonPid, "SIGTERM");
      await waitPidGone(daemonPid, 2500);
    } catch {}
    await removeTmp(tmp);
  });
  await configureMemoryAgent(ctrl, mockBin);

  const started = await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "editor", personaName: "Editor", message: "initial editable answer" },
  });
  const session = started.session;
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.status === "idle");
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.file);
  const file = ctrl.sessions.get(session.id).file;
  const editFile = path.join(home, "message-edits", `${createHash("sha256").update(file).digest("hex")}.pipi-edits.jsonl`);
  const nativeFiles = fs.readdirSync(path.dirname(file));

  await ctrl.call("send", {
    sessionId: session.id,
    message: '<pipi-message from="s_worker" title="Worker" agent="Pi" status="idle">edit-memory-mock:rewrite</pipi-message>',
  });
  await ctrl.waitUntil(() => fs.existsSync(editFile) && fs.readFileSync(editFile, "utf8").includes("edited by memory mock"), 5000);
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.status === "idle", 5000);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), nativeFiles);
  assert.equal(fs.existsSync(`${file}.pipi-edits.jsonl`), false);

  const logPath = path.join(tmp, "get-messages-log.jsonl");
  const requests = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(requests.length >= 1, "message_edit actually fetched messages");
  assert.deepEqual([...new Set(requests.map((request) => request.tailTurns))], [2], "the hot path asks only for the latest two turns; no full-history serialization");

  daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
});

test("memory evolution: conservative dedupe, supersession, scope/persona/group isolation, and forget exclusion in daemon", async (t) => {
  const tmp = tmpDir("pipi-memory-evolve-");
  const home = path.join(tmp, "home");
  const repoA = path.join(tmp, "repo-alpha");
  const repoB = path.join(tmp, "repo-beta");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  const mockBin = writeMemoryMockAgent(tmp);
  const ctrl = await openControl(home, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  let daemonPid;
  t.after(async () => {
    try { ctrl.client.close(); } catch {}
    try {
      if (!daemonPid) daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
      if (processAlive(daemonPid)) process.kill(daemonPid, "SIGTERM");
      await waitPidGone(daemonPid, 2500);
    } catch {}
    await removeTmp(tmp);
  });

  await configureMemoryAgent(ctrl, mockBin);
  const ext = await ctrl.call("external_token");
  const mcp = async (method, params = {}, token = ext.token) => {
    const res = await fetch(ext.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: `me_${Math.random()}`, method, params }),
    });
    return { status: res.status, body: await res.json() };
  };
  const memory = async (args, token = ext.token) => {
    const response = await mcp("tools/call", { name: "memory", arguments: args }, token);
    const result = response.body.result;
    if (result?.isError) throw new Error(result.content?.[0]?.text || "memory tool failed");
    return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text || "{}");
  };

  // Start three Super Agents: default (Pip), ally (group teammate), and scout (outsider).
  const pip = (await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "default", personaName: "Pip", message: "hello pip" },
  })).session;
  const ally = (await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "ally", personaName: "Ally", message: "hello ally" },
  })).session;
  const outsider = (await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "scout", personaName: "Scout", message: "hello scout" },
  })).session;
  await ctrl.waitUntil(() =>
    ctrl.sessions.get(pip.id)?.status === "idle" &&
    ctrl.sessions.get(ally.id)?.status === "idle" &&
    ctrl.sessions.get(outsider.id)?.status === "idle"
  );
  const pipToken = await ctrl.waitUntil(() => tokenFor(home, pip.id));
  const allyToken = await ctrl.waitUntil(() => tokenFor(home, ally.id));
  const scoutToken = await ctrl.waitUntil(() => tokenFor(home, outsider.id));

  // 1. Same title, different conditions keep two independent IDs and survive compact.
  const prod = (await memory({
    action: "remember",
    title: "发布流程",
    content: "正式版必须手动确认",
    scope: "project",
    project: repoA,
    kind: "decision",
    pinned: true,
    sourceKind: "user",
  }, pipToken)).memory;
  const betaWrite = await memory({
    action: "remember",
    title: "发布流程",
    content: "测试版每晚自动发布",
    scope: "project",
    project: repoA,
    kind: "preference",
  }, pipToken);
  assert.notEqual(betaWrite.memory.id, prod.id);
  assert.equal(betaWrite.memory.pinned, 0);
  assert.equal(betaWrite.possibleRelated?.[0]?.id, prod.id);
  const compactRes = await memory({ action: "compact" }, pipToken);
  assert.equal(compactRes.archivedCount, 0);

  // 2. Super Agent remembering scope: "project" without explicit project never infers persona dir.
  const noProject = (await memory({
    action: "remember",
    title: "无项目路径测试",
    content: "不应把角色目录存成项目路径",
    scope: "project",
  }, pipToken)).memory;
  assert.equal(noProject.project, null);

  // 3. Explicit supersession + non-refreshing pin/restore timestamps.
  const prodUpdatedAt = prod.updated_at;
  await sleep(15);
  const unpinned = (await memory({ action: "remember", id: prod.id, pinned: false }, pipToken)).memory;
  assert.equal(unpinned.updated_at, prodUpdatedAt, "pin toggle must not refresh updated_at");
  const repinned = (await memory({ action: "remember", id: prod.id, pinned: true }, pipToken)).memory;
  assert.equal(repinned.updated_at, prodUpdatedAt);

  const prodV2 = await memory({
    action: "remember",
    supersedesId: prod.id,
    title: "发布流程",
    content: "以后正式版也自动发布",
    kind: "decision",
  }, pipToken);
  assert.equal(prodV2.supersededId, prod.id);
  assert.equal(prodV2.memory.supersedes_id, prod.id);
  const activeSearch = await memory({ action: "search", query: "发布流程 正式版", project: repoA, includeMessages: false }, pipToken);
  assert.deepEqual(activeSearch.results.map((hit) => hit.id), [prodV2.memory.id]);
  const historyList = await memory({ action: "list", supersedesId: prod.id }, pipToken);
  assert.deepEqual(historyList.memories.map((row) => row.id).sort(), [prod.id, prodV2.memory.id].sort());

  // 4. Project A context includes global rules; projectOnly stays strict.
  const buildA = (await memory({ action: "remember", title: "A 构建", content: "项目 A 构建必须跑 check", scope: "project", project: repoA, kind: "decision" }, pipToken)).memory;
  const buildB = (await memory({ action: "remember", title: "B 构建", content: "项目 B 构建使用 make", scope: "project", project: repoB, kind: "decision" }, pipToken)).memory;
  const buildGlobal = (await memory({ action: "remember", title: "全局构建", content: "所有项目构建禁止跳过校验", scope: "global", kind: "decision" }, pipToken)).memory;
  const ctxHits = await memory({ action: "search", query: "构建", project: repoA, includeMessages: false }, pipToken);
  assert.deepEqual(ctxHits.results.map((hit) => hit.id).sort(), [buildA.id, buildGlobal.id].sort());
  assert.equal(ctxHits.results.some((hit) => hit.id === buildB.id), false);
  const strictHits = await memory({ action: "search", query: "构建", project: repoA, projectOnly: true, includeMessages: false }, pipToken);
  assert.deepEqual(strictHits.results.map((hit) => hit.id), [buildA.id]);

  // 5. Cross-persona & group isolation + forget/exclude-source closure.
  const pipPrivate = (await memory({ action: "remember", title: "Pip 私密笔记", content: "pip-private-token-99", scope: "persona" }, pipToken)).memory;
  await assert.rejects(memory({ action: "search", query: "pip-private-token-99", personaId: "default" }, scoutToken), /cannot access memory for persona/);
  await assert.rejects(memory({ action: "remember", id: pipPrivate.id, content: "tampered" }, scoutToken), /cannot modify memory/);
  await assert.rejects(memory({ action: "remember", supersedesId: pipPrivate.id, content: "hijacked" }, scoutToken), /cannot modify memory/);
  await assert.rejects(memory({ action: "forget", id: pipPrivate.id }, scoutToken), /cannot modify memory/);
  assert.equal((await memory({ action: "search", query: "pip-private-token-99" }, scoutToken)).results.length, 0);
  const scoutSql = await memory({ action: "sql", sql: "SELECT id FROM memories WHERE id = ?", params: [pipPrivate.id] }, scoutToken);
  assert.equal(scoutSql.rowCount, 0, "persona-scoped SQL isolates other personas' private memories");
  await assert.rejects(memory({ action: "sql", sql: "SELECT id FROM main.memories" }, scoutToken), /schema-qualified/);

  // Group containing default (Pip) + ally: members can search its messages, Scout (non-member) cannot,
  // and Pip forgetting a derived memory excludes the group quote cleanly.
  const pipTeamGroup = (await ctrl.call("group_create", { name: "Pip Team Room", memberPersonaIds: ["default", "ally"], defaultPersonaId: "default" })).group;
  await ctrl.call("group_send", { groupId: pipTeamGroup.id, message: "群聊偏好：导出统一采用 zstd-group-anchor 压缩" });
  await ctrl.waitUntil(async () => {
    const res = await memory({ action: "search", query: "zstd-group-anchor" }, pipToken);
    return res.results.some((hit) => hit.source === "message" && hit.group_id === pipTeamGroup.id);
  }, 10000);
  assert.ok((await memory({ action: "search", query: "zstd-group-anchor" }, allyToken)).results.some((hit) => hit.group_id === pipTeamGroup.id), "group member persona can search group messages");
  assert.equal((await memory({ action: "search", query: "zstd-group-anchor" }, scoutToken)).results.length, 0, "non-member persona cannot search another group's messages");
  const scoutGroupSql = await memory({ action: "sql", sql: "SELECT id FROM indexed_messages WHERE group_id = ?", params: [pipTeamGroup.id] }, scoutToken);
  assert.equal(scoutGroupSql.rowCount, 0, "persona-scoped SQL hides non-member group messages");

  const derived = (await memory({
    action: "remember",
    title: "压缩格式偏好",
    content: "群聊偏好：导出统一采用 zstd-group-anchor 压缩",
    sourceGroupId: pipTeamGroup.id,
  }, pipToken)).memory;
  const forgotDerived = await memory({ action: "forget", id: derived.id }, pipToken);
  assert.equal(forgotDerived.forgotten, true);
  assert.ok(forgotDerived.excludedSources >= 1);
  assert.equal((await memory({ action: "search", query: "zstd-group-anchor" }, pipToken)).results.length, 0, "forgetting excludes both the memory and the underlying group quote");
  await memory({ action: "remember", id: derived.id }, pipToken);
  assert.ok((await memory({ action: "search", query: "zstd-group-anchor" }, pipToken)).results.some((hit) => hit.id === derived.id), "restoring lifts the source exclusion");

  daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
});

test("Super Agent session_start never auto-injects <pipi-memory-context> even with matching project and global memories", async (t) => {
  const tmp = tmpDir("pipi-memory-no-relay-");
  const home = path.join(tmp, "home");
  const repoDir = path.join(tmp, "orders-app");
  const otherRepo = path.join(tmp, "other-app");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Pip Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Orders App\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });

  const mockBin = writeMemoryMockAgent(tmp);
  const ctrl = await openControl(home, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  let daemonPid;
  t.after(async () => {
    try { ctrl.client.close(); } catch {}
    try {
      if (!daemonPid) daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
      if (processAlive(daemonPid)) process.kill(daemonPid, "SIGTERM");
      await waitPidGone(daemonPid, 2500);
    } catch {}
    await removeTmp(tmp);
  });

  await configureMemoryAgent(ctrl, mockBin);
  const ext = await ctrl.call("external_token");
  const callMcp = async (name, args, token) => {
    const res = await fetch(ext.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: `mr_${Math.random()}`, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.json();
    const result = body.result;
    if (result?.isError) throw new Error(result.content?.[0]?.text || `${name} failed`);
    return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text || "{}");
  };

  const firstUserPromptBody = (transcriptFile) => {
    const entries = fs.readFileSync(transcriptFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const userEntry = entries.find((entry) => entry?.type === "message" && entry?.message?.role === "user");
    assert.ok(userEntry, "child transcript has a user prompt");
    const raw = typeof userEntry.message.content === "string"
      ? userEntry.message.content
      : userEntry.message.content.map((b) => b?.text ?? "").join("\n");
    const match = raw.match(/^<pipi-message\b[^>]*>\n([\s\S]*)\n<\/pipi-message>$/);
    assert.ok(match, `expected clean <pipi-message> envelope, got: ${raw}`);
    return { raw, inner: match[1] };
  };

  const pip = (await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "default", personaName: "Pip", message: "ready to dispatch" },
  })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(pip.id)?.status === "idle");
  const pipToken = await ctrl.waitUntil(() => tokenFor(home, pip.id));

  // Store both project-scoped and global-scoped memories matching the exact cwd and task semantics.
  const projectDecision = (await callMcp("memory", {
    action: "remember",
    title: "导出兼容性",
    content: "用户确认过旧导入器按列号读取，调整 CSV 列顺序时第一列必须保留订单号。",
    scope: "project",
    project: repoDir,
    kind: "decision",
    pinned: true,
    sourceKind: "user",
  }, pipToken)).memory;
  const globalDecision = (await callMcp("memory", {
    action: "remember",
    title: "全局 CSV 导出规范",
    content: "调整 CSV 列顺序时统一输出 UTF-8 并保留表头。",
    scope: "global",
    kind: "decision",
    pinned: true,
    sourceKind: "user",
  }, pipToken)).memory;
  await callMcp("memory", {
    action: "remember",
    title: "其他仓库 CSV 规则",
    content: "调整 CSV 列顺序时第一列必须是客户编码",
    scope: "project",
    project: otherRepo,
    kind: "decision",
  }, pipToken);

  // Super Agent itself still retains full access to both project and global memories.
  const superAgentRecall = await callMcp("memory", { action: "search", query: "CSV", project: repoDir }, pipToken);
  const recalledIds = superAgentRecall.results.map((hit) => hit.id);
  assert.ok(recalledIds.includes(projectDecision.id), "Super Agent retains project memory");
  assert.ok(recalledIds.includes(globalDecision.id), "Super Agent retains global memory");

  // 1. Direct project dispatch receives ONLY the explicit message, with NO <pipi-memory-context>.
  const directMessage = "请调整 CSV 列顺序";
  const direct = await callMcp("session_start", {
    agent: "pi",
    title: "CSV columns direct",
    cwd: repoDir,
    worktree: false,
    message: directMessage,
  }, pipToken);
  await ctrl.waitUntil(() => ctrl.sessions.get(direct.id)?.status === "idle" && ctrl.sessions.get(direct.id)?.file, 10000);
  const directPrompt = firstUserPromptBody(ctrl.sessions.get(direct.id).file);
  assert.equal(directPrompt.raw.includes("<pipi-memory-context"), false, "direct project dispatch must not inject <pipi-memory-context>");
  assert.equal(directPrompt.raw.includes("旧导入器按列号读取"), false, "project memory must not be injected into child prompt");
  assert.equal(directPrompt.raw.includes("统一输出 UTF-8 并保留表头"), false, "global memory must not be injected into child prompt");
  assert.equal(directPrompt.raw.includes("客户编码"), false, "other repository memory must not leak");
  assert.equal(directPrompt.inner, directMessage, "direct child receives only the explicit message");

  // 2. Worktree dispatch also receives ONLY the explicit message, with NO <pipi-memory-context>.
  const wtMessage = "调整 CSV 列顺序并补单测";
  const wt = await callMcp("session_start", {
    agent: "pi",
    title: "CSV columns worktree",
    cwd: repoDir,
    worktree: true,
    message: wtMessage,
  }, pipToken);
  await ctrl.waitUntil(() => ctrl.sessions.get(wt.id)?.status === "idle" && ctrl.sessions.get(wt.id)?.file, 10000);
  const wtSession = ctrl.sessions.get(wt.id);
  assert.ok(wtSession.worktree?.baseCwd, "worktree child records baseCwd");
  const wtPrompt = firstUserPromptBody(wtSession.file);
  assert.equal(wtPrompt.raw.includes("<pipi-memory-context"), false, "worktree dispatch must not inject <pipi-memory-context>");
  assert.equal(wtPrompt.raw.includes("旧导入器按列号读取"), false, "project memory must not be injected into worktree child");
  assert.equal(wtPrompt.raw.includes("统一输出 UTF-8 并保留表头"), false, "global memory must not be injected into worktree child");
  assert.equal(wtPrompt.inner, wtMessage, "worktree child receives only the explicit message");

  // 3. Workspace-free Chat dispatch also receives ONLY the explicit message.
  const chatMessage = "讨论一下如何调整 CSV 列顺序";
  const chatChild = await callMcp("session_start", {
    agent: "pi",
    title: "Chat CSV question",
    worktree: false,
    message: chatMessage,
  }, pipToken);
  await ctrl.waitUntil(() => ctrl.sessions.get(chatChild.id)?.status === "idle" && ctrl.sessions.get(chatChild.id)?.file, 10000);
  const chatPrompt = firstUserPromptBody(ctrl.sessions.get(chatChild.id).file);
  assert.equal(chatPrompt.raw.includes("<pipi-memory-context"), false, "workspace-free Chat dispatch must not inject <pipi-memory-context>");
  assert.equal(chatPrompt.inner, chatMessage, "Chat child receives only the explicit message");

  // 4. Child transcript indexing and worktree-to-primary-repo folding remain intact.
  const indexedDirect = await callMcp("memory", {
    action: "sql",
    sql: "SELECT role, source_kind, text FROM indexed_messages WHERE session_id = ? AND role = 'user'",
    params: [direct.id],
  }, ext.token);
  assert.equal(indexedDirect.rowCount, 1);
  assert.equal(indexedDirect.rows[0].source_kind, "subagent");
  assert.equal(indexedDirect.rows[0].text, directMessage);

  const indexedWt = await callMcp("memory", {
    action: "sql",
    sql: "SELECT im.source_kind, im.text, s.project FROM indexed_messages im JOIN indexed_sessions s ON s.session_id = im.session_id WHERE im.session_id = ? AND im.role = 'user'",
    params: [wt.id],
  }, ext.token);
  assert.equal(indexedWt.rowCount, 1);
  assert.equal(indexedWt.rows[0].source_kind, "subagent");
  assert.equal(indexedWt.rows[0].text, wtMessage);
  assert.equal(indexedWt.rows[0].project, repoDir, "worktree session indexes under the primary repository project");

  daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
});

test("persona_delete transactionally purges that persona's SQL memories, transcripts, and FTS rows only", async (t) => {
  const tmp = tmpDir("pipi-memory-persona-delete-");
  const home = path.join(tmp, "home");
  const mockBin = writeMemoryMockAgent(tmp);
  const ctrl = await openControl(home, {
    HOME: tmp,
    PIPI_DAEMON_POOL: "0",
    PIPI_MEMORY_IDLE_CLOSE_MS: "120",
  });
  let daemonPid;
  t.after(async () => {
    try { ctrl.client.close(); } catch {}
    try {
      if (!daemonPid) daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
      if (processAlive(daemonPid)) process.kill(daemonPid, "SIGTERM");
      await waitPidGone(daemonPid, 2500);
    } catch {}
    await removeTmp(tmp);
  });

  await configureMemoryAgent(ctrl, mockBin);
  const memory = async (args) => (await ctrl.call("tool", { name: "memory", args })).result;

  await memory({ action: "remember", title: "Default keepsake", content: "default keepsake remains after ghost deletion" });
  await memory({ action: "remember", title: "Ghost memory", content: "ghostmemory42 must disappear", personaId: "ghost" });
  const ghostStart = await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "ghost", personaName: "Ghost", message: "ghostanchor42 remember this persona transcript" },
  });
  const ghost = ghostStart.session;
  await ctrl.waitUntil(() => ctrl.sessions.get(ghost.id)?.status === "idle");
  await ctrl.waitUntil(() => ctrl.sessions.get(ghost.id)?.file);

  // Search once as the persona so its completed transcript has been primed into SQL.
  const beforeSearch = await memory({ action: "search", query: "ghostanchor42", personaId: "ghost" });
  assert.ok(beforeSearch.results.some((hit) => hit.source === "message" && hit.session_id === ghost.id), JSON.stringify(beforeSearch.results));

  // A group answer carries exact sender_persona_id ownership in SQL; it must
  // disappear with the persona even though it is not part of the persona transcript.
  const group = (await ctrl.call("group_create", { name: "Ghost Squad", memberPersonaIds: ["default", "ghost"], defaultPersonaId: "ghost" })).group;
  await ctrl.call("group_send", { groupId: group.id, mentions: ["ghost"], message: "ghostgroup42 please answer" });
  await ctrl.waitUntil(async () => {
    const rows = await memory({ action: "sql", sql: "SELECT COUNT(*) AS count FROM indexed_messages WHERE group_id = ? AND sender_persona_id = 'ghost'", params: [group.id] });
    return rows.rows[0].count > 0;
  }, 10000);

  const before = await memory({
    action: "sql",
    sql: "SELECT (SELECT COUNT(*) FROM memories WHERE persona_id = 'ghost') AS memories, (SELECT COUNT(*) FROM indexed_sessions WHERE persona_id = 'ghost') AS sessions, (SELECT COUNT(*) FROM indexed_messages WHERE session_id = ?) AS messages, (SELECT COUNT(*) FROM indexed_messages WHERE sender_persona_id = 'ghost') AS sent, (SELECT COUNT(*) FROM memories_fts WHERE memories_fts MATCH 'ghostmemory42') AS memoryFts, (SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH 'ghostanchor42') AS messageFts",
    params: [ghost.id],
  });
  assert.ok(before.rows[0].memories >= 1, "seed memory exists before delete");
  assert.ok(before.rows[0].sessions >= 1, "persona transcript session is indexed before delete");
  assert.ok(before.rows[0].messages >= 2, "persona transcript messages are indexed before delete");
  assert.ok(before.rows[0].sent >= 1, "persona group replies are indexed before delete");
  assert.ok(before.rows[0].memoryFts >= 1, "memory FTS sees the seed before delete");
  assert.ok(before.rows[0].messageFts >= 1, "message FTS sees the transcript before delete");

  ctrl.events.length = 0;
  const deleted = await ctrl.call("persona_delete", { sessionId: ghost.id });
  assert.equal(deleted.type, "ok");
  assert.equal(fs.existsSync(path.join(home, "personas", "ghost")), false);
  const purgeEvent = await ctrl.waitUntil(() => ctrl.events.find((event) => event.type === "memory_changed" && event.personaId === "ghost"), 2500);
  assert.equal(purgeEvent.reason, "purge");
  assert.equal(typeof purgeEvent.revision, "number");

  const after = await memory({
    action: "sql",
    sql: "SELECT (SELECT COUNT(*) FROM memories WHERE persona_id = 'ghost') AS ghostMemories, (SELECT COUNT(*) FROM memories WHERE persona_id = 'default') AS defaultMemories, (SELECT COUNT(*) FROM indexed_sessions WHERE persona_id = 'ghost') AS ghostSessions, (SELECT COUNT(*) FROM indexed_messages WHERE session_id = ?) AS ghostMessages, (SELECT COUNT(*) FROM indexed_messages WHERE sender_persona_id = 'ghost') AS ghostSent, (SELECT COUNT(*) FROM memories_fts WHERE memories_fts MATCH 'ghostmemory42') AS memoryFts, (SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH 'ghostanchor42') AS messageFts",
    params: [ghost.id],
  });
  assert.deepEqual(after.rows[0], {
    ghostMemories: 0,
    defaultMemories: 1,
    ghostSessions: 0,
    ghostMessages: 0,
    ghostSent: 0,
    memoryFts: 0,
    messageFts: 0,
  });
  assert.equal((await memory({ action: "search", query: "ghostmemory42", includeMessages: true })).results.length, 0, "no ghost memory survives FTS search");

  // Recreating the same persona id must open without resurrecting the deleted memory.
  const recreated = (await ctrl.call("start_session", {
    input: { agentId: "pi", persona: true, personaId: "ghost", personaName: "Ghost", message: "fresh opening" },
  })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(recreated.id)?.status === "idle");
  await ctrl.waitUntil(() => ctrl.sessions.get(recreated.id)?.file);
  const transcript = fs.readFileSync(ctrl.sessions.get(recreated.id).file, "utf8");
  assert.equal(transcript.includes("ghostmemory42"), false, "recreated persona does not inherit ghost memories");

  daemonPid = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid;
});
