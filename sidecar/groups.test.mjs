import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import { connectDaemon } from "./daemon-client.mjs";
import {
  appendMessage,
  createGroup,
  deleteGroup,
  getGroup,
  incrementUnread,
  listGroups,
  loadGroups,
  markGroupRead,
  MAX_HOPS,
  recentMessages,
  removePersonaFromAllGroups,
  resolveRouteTarget,
  saveGroups,
  STICKY_WINDOW_MS,
  updateGroup,
  updateLastActive,
} from "./groups.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function tmpHome() {
  return tempDir("pipi-groups-test-");
}

test("loadGroups returns empty array when no file exists", () => {
  const store = loadGroups(tmpHome());
  assert.deepEqual(store.groups, []);
});

test("createGroup persists and reloads", () => {
  const home = tmpHome();
  const store = loadGroups(home);
  const group = createGroup(store, { name: "Test Group", memberPersonaIds: ["a", "b"], defaultPersonaId: "a" });
  assert.equal(group.name, "Test Group");
  assert.equal(group.memberPersonaIds.length, 2);
  assert.equal(group.defaultPersonaId, "a");
  assert.ok(group.id.startsWith("g_"));
  assert.equal(group.unreadCount, 0);
  assert.deepEqual(group.messages, []);

  const reloaded = loadGroups(home);
  assert.equal(reloaded.groups.length, 1);
  assert.equal(reloaded.groups[0].id, group.id);
  assert.equal(reloaded.groups[0].name, "Test Group");

  const stat = fs.statSync(path.join(home, "groups.json"));
  assert.equal((stat.mode & 0o777).toString(8), "600");
});

test("createGroup requires at least 2 members", () => {
  const store = loadGroups(tmpHome());
  assert.throws(() => createGroup(store, { name: "Bad", memberPersonaIds: ["a"] }), /at least 2/);
  assert.throws(() => createGroup(store, { name: "Bad", memberPersonaIds: [] }), /at least 2/);
});

test("createGroup defaults defaultPersonaId to first member", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "Test", memberPersonaIds: ["x", "y"] });
  assert.equal(group.defaultPersonaId, "x");
});

test("updateGroup patches name and members", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "Old", memberPersonaIds: ["a", "b", "c"] });
  const updated = updateGroup(store, group.id, { name: "New", memberPersonaIds: ["a", "b"] });
  assert.equal(updated.name, "New");
  assert.equal(updated.memberPersonaIds.length, 2);
  assert.equal(updated.defaultPersonaId, "a");
});

test("updateGroup resets default when removed from members", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  const updated = updateGroup(store, group.id, { memberPersonaIds: ["b", "c"] });
  assert.equal(updated.defaultPersonaId, "b");
});

test("deleteGroup removes the group", () => {
  const store = loadGroups(tmpHome());
  const g1 = createGroup(store, { name: "A", memberPersonaIds: ["a", "b"] });
  const g2 = createGroup(store, { name: "B", memberPersonaIds: ["c", "d"] });
  deleteGroup(store, g1.id);
  assert.equal(listGroups(store).length, 1);
  assert.equal(getGroup(store, g1.id), undefined);
  assert.equal(getGroup(store, g2.id)?.name, "B");
});

test("appendMessage adds to timeline and caps at 200", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b"] });
  appendMessage(store, group.id, { role: "user", text: "hello", at: 1 });
  appendMessage(store, group.id, { role: "assistant", senderPersonaId: "a", senderName: "A", text: "hi", at: 2 });
  const g = getGroup(store, group.id);
  assert.equal(g.messages.length, 2);
  assert.equal(g.messages[0].text, "hello");
  assert.equal(g.messages[1].senderPersonaId, "a");

  for (let i = 0; i < 210; i++) {
    appendMessage(store, group.id, { role: "user", text: `msg-${i}`, at: i + 3 });
  }
  const capped = getGroup(store, group.id);
  assert.ok(capped.messages.length <= 200);
});

test("MAX_HOPS is 4 and STICKY_WINDOW_MS is 10 minutes", () => {
  assert.equal(MAX_HOPS, 4);
  assert.equal(STICKY_WINDOW_MS, 10 * 60_000);
});

test("resolveRouteTarget: explicit mention routes strictly even when busy", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  const availability = { isBusy: (id) => id === "b", isIdle: (id) => id !== "b" };
  const result = resolveRouteTarget(store, group.id, ["b", "c"], availability, { rng: () => 0 });
  assert.equal(result.targetPersonaId, "b");
  assert.equal(result.hop, 0);
});

test("resolveRouteTarget: sticky lastActive within 10min window when idle", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  updateLastActive(store, group.id, "b");
  const availability = { isBusy: () => false, isIdle: () => true };
  // Even with rng pointing at "a" or "c", idle sticky "b" wins inside the 10min window.
  assert.equal(resolveRouteTarget(store, group.id, undefined, availability, { rng: () => 0 }).targetPersonaId, "b");
  assert.equal(resolveRouteTarget(store, group.id, undefined, availability, { rng: () => 0.99 }).targetPersonaId, "b");
});

test("resolveRouteTarget: random idle pick for new group, expired sticky window, or busy sticky member", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  // Fresh group (never bound to defaultPersonaId "a"): deterministic rng selects across all idle members.
  assert.equal(resolveRouteTarget(store, group.id, undefined, undefined, { rng: () => 0.0 }).targetPersonaId, "a");
  assert.equal(resolveRouteTarget(store, group.id, undefined, undefined, { rng: () => 0.4 }).targetPersonaId, "b");
  assert.equal(resolveRouteTarget(store, group.id, undefined, undefined, { rng: () => 0.9 }).targetPersonaId, "c");

  // Sticky window expired -> picks randomly among idle members rather than pinning to defaultPersonaId.
  updateLastActive(store, group.id, "b");
  const g = getGroup(store, group.id);
  g.lastActiveAt = Date.now() - 11 * 60_000;
  saveGroups(store);
  assert.equal(resolveRouteTarget(store, group.id, undefined, undefined, { rng: () => 0.9 }).targetPersonaId, "c");
  assert.equal(resolveRouteTarget(store, group.id, undefined, undefined, { rng: () => 0.4 }).targetPersonaId, "b");

  // Sticky member is still within 10min window, but busy -> picks randomly among remaining idle members.
  updateLastActive(store, group.id, "b");
  const busyB = { isBusy: (id) => id === "b", isIdle: (id) => id !== "b" };
  assert.equal(resolveRouteTarget(store, group.id, undefined, busyB, { rng: () => 0.0 }).targetPersonaId, "a");
  assert.equal(resolveRouteTarget(store, group.id, undefined, busyB, { rng: () => 0.9 }).targetPersonaId, "c");

  // Everyone busy -> falls back to random pick across all group members.
  const allBusy = { isBusy: () => true, isIdle: () => false };
  assert.equal(resolveRouteTarget(store, group.id, undefined, allBusy, { rng: () => 0.0 }).targetPersonaId, "a");
  assert.equal(resolveRouteTarget(store, group.id, undefined, allBusy, { rng: () => 0.5 }).targetPersonaId, "b");
  assert.equal(resolveRouteTarget(store, group.id, undefined, allBusy, { rng: () => 0.99 }).targetPersonaId, "c");
});

test("resolveRouteTarget: mention overrides sticky", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  updateLastActive(store, group.id, "b");
  const result = resolveRouteTarget(store, group.id, ["c"]);
  assert.equal(result.targetPersonaId, "c");
});

test("resolveRouteTarget: multiple groups isolate sticky state and timelines independently", () => {
  const store = loadGroups(tmpHome());
  const gA = createGroup(store, { name: "Room A", memberPersonaIds: ["a", "b", "c"] });
  const gB = createGroup(store, { name: "Room B", memberPersonaIds: ["a", "b", "d"] });
  updateLastActive(store, gA.id, "b");
  updateLastActive(store, gB.id, "d");
  appendMessage(store, gA.id, { role: "user", text: "only in A", at: 1 });
  appendMessage(store, gB.id, { role: "user", text: "only in B", at: 2 });

  assert.equal(resolveRouteTarget(store, gA.id, undefined, undefined, { rng: () => 0 }).targetPersonaId, "b");
  assert.equal(resolveRouteTarget(store, gB.id, undefined, undefined, { rng: () => 0 }).targetPersonaId, "d");
  assert.deepEqual(getGroup(store, gA.id).messages.map((m) => m.text), ["only in A"]);
  assert.deepEqual(getGroup(store, gB.id).messages.map((m) => m.text), ["only in B"]);
});

test("removePersonaFromAllGroups cleans up membership", () => {
  const store = loadGroups(tmpHome());
  const g1 = createGroup(store, { name: "G1", memberPersonaIds: ["a", "b", "c"] });
  const g2 = createGroup(store, { name: "G2", memberPersonaIds: ["a", "d", "e"] });
  const { affected } = removePersonaFromAllGroups(store, "a");
  assert.ok(affected.includes(g1.id));
  assert.ok(affected.includes(g2.id));
  assert.equal(getGroup(store, g1.id).memberPersonaIds.includes("a"), false);
  assert.equal(getGroup(store, g1.id).defaultPersonaId, "b");
});

test("removePersonaFromAllGroups auto-deletes group with <2 members", () => {
  const store = loadGroups(tmpHome());
  const g1 = createGroup(store, { name: "G1", memberPersonaIds: ["a", "b"] });
  const g2 = createGroup(store, { name: "G2", memberPersonaIds: ["b", "c", "d"] });
  const { affected, deleted } = removePersonaFromAllGroups(store, "b");
  assert.ok(deleted.includes(g1.id));
  assert.equal(getGroup(store, g1.id), undefined);
  assert.ok(affected.includes(g2.id));
  assert.equal(getGroup(store, g2.id).memberPersonaIds.includes("b"), false);
});

test("markGroupRead and incrementUnread", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b"] });
  incrementUnread(store, group.id);
  incrementUnread(store, group.id);
  assert.equal(getGroup(store, group.id).unreadCount, 2);
  markGroupRead(store, group.id);
  assert.equal(getGroup(store, group.id).unreadCount, 0);
});

test("recentMessages returns last N messages", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b"] });
  for (let i = 0; i < 15; i++) {
    appendMessage(store, group.id, { role: "user", text: `msg-${i}`, at: i });
  }
  const recent = recentMessages(store, group.id, 5);
  assert.equal(recent.length, 5);
  assert.equal(recent[0].text, "msg-10");
  assert.equal(recent[4].text, "msg-14");
});

test("daemon group_create, group_update, group_mark_read, and group_delete keep NDJSON framing intact", async (t) => {
  const home = tmpHome();
  const savedIdle = process.env.PIPI_DAEMON_IDLE_EXIT_MS;
  const savedWatchdog = process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
  process.env.PIPI_DAEMON_IDLE_EXIT_MS = "5000";
  process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = "1000";
  let client;
  try {
    client = await connectDaemon({ home });
  } finally {
    if (savedIdle === undefined) delete process.env.PIPI_DAEMON_IDLE_EXIT_MS;
    else process.env.PIPI_DAEMON_IDLE_EXIT_MS = savedIdle;
    if (savedWatchdog === undefined) delete process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
    else process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = savedWatchdog;
  }
  const pending = new Map();
  const pushes = [];
  let helloResolve;
  const helloReady = new Promise((resolve) => (helloResolve = resolve));
  let seq = 0;

  client.onLine((msg) => {
    if (msg.type === "hello") {
      helloResolve(msg);
      return;
    }
    if (msg.type === "group_update" || msg.type === "group_deleted" || msg.type === "group_activity") {
      if (msg.type === "group_deleted" || !msg.id) pushes.push(msg);
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });

  const call = (type, args = {}) =>
    new Promise((resolve, reject) => {
      const id = `g_${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${type} timed out (likely broken NDJSON frame)`));
      }, 4000);
      pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      client.send({ id, type, ...args });
    });

  t.after(async () => {
    try { await call("shutdown_now"); } catch {}
    client.close();
  });

  await helloReady;

  // Seed two personas so ensureGroupPersonasExist accepts them.
  const p1 = await call("start_session", { input: { agentId: "pi", persona: true, personaId: "default", personaName: "Pip" } });
  const p2 = await call("start_session", { input: { agentId: "pi", persona: true, personaId: "researcher", personaName: "Researcher" } });
  const p3 = await call("start_session", { input: { agentId: "pi", persona: true, personaId: "writer", personaName: "Writer" } });
  assert.ok(p1.session && p2.session && p3.session);

  // Create group: broadcastGroupFrame("group_update") immediately precedes respond("group_create").
  // Without a trailing newline in broadcastGroupFrame, both JSON objects concatenate and drop the RPC reply.
  const created = await call("group_create", {
    name: "Launch Squad",
    memberPersonaIds: ["default", "researcher"],
    defaultPersonaId: "default",
  });
  assert.equal(created.type, "group_create");
  assert.equal(created.group.name, "Launch Squad");
  assert.deepEqual(created.group.memberPersonaIds, ["default", "researcher"]);
  assert.ok(pushes.some((p) => p.type === "group_update" && p.group?.id === created.group.id));

  // Update group: both broadcast and RPC response use type "group_update", and groupId never collides with RPC id.
  const updated = await call("group_update", {
    groupId: created.group.id,
    memberPersonaIds: ["default", "researcher", "writer"],
  });
  assert.equal(updated.type, "group_update");
  assert.deepEqual(updated.group.memberPersonaIds, ["default", "researcher", "writer"]);

  // Read group: groupId never collides with RPC id.
  const read = await call("group_read", { groupId: created.group.id });
  assert.equal(read.type, "group_read");
  assert.equal(read.group.id, created.group.id);

  // Mark read: broadcastGroupFrame("group_activity") precedes respond("ok").
  const marked = await call("group_mark_read", { groupId: created.group.id });
  assert.equal(marked.type, "ok");

  // Delete group: broadcastGroupFrame("group_deleted") precedes respond("ok").
  const deleted = await call("group_delete", { groupId: created.group.id });
  assert.equal(deleted.type, "ok");
  assert.ok(pushes.some((p) => p.type === "group_deleted" && p.id === created.group.id));
});

test("resolveRouteTarget: unmentioned busy member yields to a random idle member, mentions stay strict", () => {
  const store = loadGroups(tmpHome());
  const group = createGroup(store, { name: "T", memberPersonaIds: ["a", "b", "c"], defaultPersonaId: "a" });
  const availability = {
    isBusy: (id) => id === "a",
    isIdle: (id) => id !== "a",
  };
  assert.equal(resolveRouteTarget(store, group.id, undefined, availability, { rng: () => 0 }).targetPersonaId, "b");
  assert.equal(resolveRouteTarget(store, group.id, undefined, availability, { rng: () => 0.9 }).targetPersonaId, "c");
  assert.equal(resolveRouteTarget(store, group.id, ["a"], availability, { rng: () => 0 }).targetPersonaId, "a");
});

function writeGroupMockAgent(dir) {
  const controlDir = path.join(dir, "control");
  fs.mkdirSync(controlDir, { recursive: true });
  const scriptPath = path.join(dir, "group-mock-pi.mjs");
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

if (process.argv[2] === "--version") {
  process.stdout.write("1.8.0\\n");
  process.exit(0);
}
const CONTROL_DIR = ${JSON.stringify(controlDir)};
let seq = 0;
let messages = [];
const sessionFile = path.join(process.cwd(), "mock-transcript.jsonl");
let streaming = false;
let aborted = false;
const queued = { steering: [], followUp: [] };
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function saveMessages() {
  fs.writeFileSync(sessionFile, messages.map((message) => JSON.stringify({ type: "message", message })).join("\\n") + (messages.length ? "\\n" : ""));
}

async function callMcp(name, args) {
  const res = await fetch(process.env.PIPI_ORCHESTRATOR_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.PIPI_ORCHESTRATOR_TOKEN },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } }),
  });
  return res.json();
}

function token(prompt, name) {
  const matches = [...prompt.matchAll(new RegExp("(?:^|\\\\s)" + name + ":([^\\\\s;]+)", "g"))];
  return matches.at(-1)?.[1];
}

async function waitRelease(name) {
  const file = path.join(CONTROL_DIR, name);
  const deadline = Date.now() + 10000;
  while (!aborted && Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await sleep(15);
  }
}

async function oneTurn(prompt, images = []) {
  const user = { role: "user", content: images.length ? [{ type: "text", text: prompt }, ...images] : prompt, timestamp: Date.now() };
  messages.push(user);
  saveMessages();
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: user });
  emit({ type: "message_end", message: user });
  if (/\\bcrash\\b/.test(prompt)) {
    setTimeout(() => process.exit(1), 40);
    await new Promise(() => {});
  }
  let reply = "echo";
  let didHandoff = false;
  const marker = token(prompt, "reply");
  if (marker) reply = marker;
  const waitToken = token(prompt, "wait");
  const handoffTarget = token(prompt, "handoff-to");
  const hopZero = /<pipi-group\\b[^>]*\\shop="0"/.test(prompt);
  if (handoffTarget && hopZero) {
    didHandoff = true;
    const visibleHandoff = prompt.includes("visible-handoff");
    const customBodyMatch = /handoff-body:\\[([^\\]]+)\\]/.exec(prompt);
    let handoffMessage = customBodyMatch
      ? customBodyMatch[1] + " reply:" + (marker || "handoff-answer")
      : "reply:" + (marker || "handoff-answer") + (waitToken ? " wait:" + waitToken : "");
    if (prompt.includes("nest-group")) {
      handoffMessage = /<pipi-group\\b[\\s\\S]*<\\/pipi-group>/.exec(prompt)?.[0] || handoffMessage;
    }
    try {
      const result = await callMcp("session_send", {
        personaId: handoffTarget,
        message: handoffMessage,
        ...(visibleHandoff ? {} : { silent: true }),
      });
      if (result?.error || result?.result?.isError) reply = "handoff-call-error";
      else reply = "<pipi-noop/>";
    } catch (error) {
      reply = "handoff-threw:" + String(error?.message || error).slice(0, 80);
    }
  } else if (prompt.includes("nest-group")) {
    reply = "group-tags:" + ((prompt.match(/<pipi-group\\b/g) || []).length);
  }
  if (prompt.includes("spawn-group-child")) {
    try {
      const result = await callMcp("session_start", {
        title: "scoped child",
        agent: "pi",
        message: "reply:group-child wait:group-child-release",
      });
      if (result?.error || result?.result?.isError) reply = "spawn-error";
    } catch {
      reply = "spawn-threw";
    }
  }
  if (waitToken && !didHandoff) await waitRelease(waitToken);
  const asst = { role: "assistant", content: [{ type: "text", text: reply }], stopReason: aborted ? "aborted" : "stop", timestamp: Date.now() };
  messages.push(asst);
  saveMessages();
  emit({ type: "message_start", message: asst });
  emit({ type: "message_end", message: asst });
  emit({ type: "turn_end" });
}

async function run(prompt, images = []) {
  streaming = true;
  aborted = false;
  emit({ type: "agent_start" });
  let next = { text: prompt, images };
  while (next) {
    await oneTurn(next.text, next.images || []);
    if (aborted) break;
    const text = queued.steering.shift() ?? queued.followUp.shift();
    next = text === undefined ? undefined : { text, images: [] };
    if (next) emit({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
  }
  streaming = false;
  emit({ type: "agent_end", willRetry: false });
  emit({ type: "agent_settled", aborted });
}

function answer(cmd) {
  if (cmd.type === "get_state") {
    return { sessionId: "mock", sessionFile, isStreaming: streaming, isCompacting: false, messageCount: messages.length, pendingMessageCount: queued.steering.length + queued.followUp.length, thinkingLevel: "medium", steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true, model: { id: "mock-1", name: "Mock 1", api: "mock", provider: "mock", reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } };
  }
  if (cmd.type === "get_messages") return { messages };
  if (cmd.type === "get_entries") return { entries: messages.map((message, i) => ({ type: "message", id: String(i), parentId: i ? String(i - 1) : null, message })), leafId: messages.length ? String(messages.length - 1) : null };
  if (cmd.type === "abort") {
    aborted = streaming;
    queued.steering.length = 0;
    queued.followUp.length = 0;
    emit({ type: "queue_update", steering: [], followUp: [] });
    return {};
  }
  if (cmd.type === "clear_queue") {
    const cleared = { steering: [...queued.steering], followUp: [...queued.followUp] };
    queued.steering.length = 0;
    queued.followUp.length = 0;
    emit({ type: "queue_update", steering: [], followUp: [] });
    return cleared;
  }
  if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
    const text = String(cmd.message ?? "");
    if (/\\breject\\b/.test(text)) throw new Error("mock prompt rejected");
    if (streaming) {
      const steer = cmd.type === "steer" || cmd.streamingBehavior === "steer";
      (steer ? queued.steering : queued.followUp).push(text);
      emit({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
      return { disposition: "queued" };
    }
    void run(text, Array.isArray(cmd.images) ? cmd.images : []);
    return { disposition: "started" };
  }
  return {};
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at !== -1; at = buffer.indexOf("\\n")) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    let cmd;
    try { cmd = JSON.parse(line); } catch { continue; }
    try {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: answer(cmd) });
    } catch (error) {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: false, error: String(error?.message || error) });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return {
    mockBin: scriptPath,
    release: (name) => fs.writeFileSync(path.join(controlDir, name), "release"),
  };
}

async function openGroupControl(homeDir, envOverrides = {}) {
  const saved = {};
  const env = { PIPI_DAEMON_IDLE_EXIT_MS: "5000", PIPI_DAEMON_HOME_WATCHDOG_MS: "1000", PIPI_DAEMON_POOL: "0", ...envOverrides };
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  let client;
  try {
    client = await connectDaemon({ home: homeDir });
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
      for (const session of msg.sessions || []) sessions.set(session.id, session);
      helloResolve(msg);
    } else if ((msg.type === "session" || msg.type === "attach_start") && msg.session && !msg.id) {
      sessions.set(msg.session.id, msg.session);
    } else if (msg.type === "session_removed" && msg.sessionId) {
      sessions.delete(msg.sessionId);
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await hello;
  const call = (type, args = {}) => new Promise((resolve, reject) => {
    const id = `gq_${++seq}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${type} timed out`));
    }, 8000);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    client.send({ id, type, ...args });
  });
  const waitUntil = async (pred, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await pred();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("Timed out waiting for condition");
  };
  const readMessages = async (sessionId) => (await call("tool", { name: "session_read", args: { session: sessionId, verbose: true } })).result;
  const readGroup = async (groupId) => (await call("group_read", { groupId, limit: 200 })).group;
  const listSessions = async () => (await call("list")).sessions;
  return { client, call, events, sessions, waitUntil, readMessages, readGroup, listSessions };
}

async function setupGroupDaemon(t, prefix) {
  const tmp = tempDir(prefix);
  const homeDir = path.join(tmp, "home");
  const { mockBin, release } = writeGroupMockAgent(tmp);
  const ctrl = await openGroupControl(homeDir, { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent"), PIPI_DAEMON_LINGER: "0" });
  t.after(async () => {
    let shutdownFailed = false;
    try { await ctrl.call("shutdown_now"); } catch { shutdownFailed = true; }
    ctrl.client.close();
    let pid;
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      pid = inst.pid;
      process.kill(pid, "SIGTERM");
    } catch {}
    const gracefulDeadline = Date.now() + 1500;
    while (processAlive(pid) && Date.now() < gracefulDeadline) await sleep(25);
    if ((shutdownFailed || processAlive(pid)) && Number.isInteger(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  });
  await ctrl.call("config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, binaryPath: mockBin, models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text"] }], supportedRuntimeModes: ["full-access"], supportsWorktree: false }],
    overrides: { pi: { binaryPath: mockBin } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });
  const startPersona = async (personaId, personaName) => {
    const started = (await ctrl.call("start_session", { input: { persona: true, personaId, personaName, agentId: "pi" } })).session;
    await ctrl.waitUntil(() => ctrl.sessions.get(started.id)?.loaded === true);
    return started;
  };
  return { tmp, ctrl, release, startPersona };
}

function groupActivityEvents(ctrl, groupId) {
  return ctrl.events.filter((event) => event.type === "group_activity" && event.group?.id === groupId);
}

function latestGroupActivity(ctrl, groupId) {
  return groupActivityEvents(ctrl, groupId).at(-1)?.group;
}

function sessionText(message) {
  if (typeof message?.text === "string") return message.text;
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) return message.content.filter((block) => block?.type === "text").map((block) => block.text || "").join("\n");
  return "";
}

async function personaUnreadCounts(ctrl) {
  const rows = await ctrl.listSessions();
  return new Map(rows.filter((session) => session.persona).map((session) => [session.personaId || "default", session.unreadCount || 0]));
}

test("group handoff keeps the receiving member typing after the noop sender settles, with zero 1:1 unread", async (t) => {
  const { ctrl, release, startPersona } = await setupGroupDaemon(t, "pipi-group-handoff-idle-");
  const alpha = await startPersona("alpha", "Alpha");
  const beta = await startPersona("beta", "Beta");
  await startPersona("gamma", "Gamma");
  const created = await ctrl.call("group_create", { name: "Handoff", memberPersonaIds: ["alpha", "beta", "gamma"], defaultPersonaId: "alpha" });
  const groupId = created.group.id;
  ctrl.events.length = 0;

  await ctrl.call("group_send", { groupId, mentions: ["alpha"], message: "handoff-to:beta reply:handoff-answer wait:handoff-release" });
  await ctrl.waitUntil(() => latestGroupActivity(ctrl, groupId)?.respondingPersonaId === "beta" && latestGroupActivity(ctrl, groupId)?.respondingState === "working");
  await ctrl.waitUntil(() => ctrl.sessions.get(alpha.id)?.status === "idle");
  await new Promise((resolve) => setTimeout(resolve, 80));

  const during = latestGroupActivity(ctrl, groupId);
  assert.equal(during?.respondingPersonaId, "beta");
  assert.equal(during?.respondingState, "working");
  assert.deepEqual(during?.respondingPersonaIds, ["beta"]);

  release("handoff-release");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(groupId)).messages.some((message) => message.role === "assistant" && message.text.includes("handoff-answer")));
  const finished = await ctrl.readGroup(groupId);
  const reply = finished.messages.find((message) => message.role === "assistant" && message.text.includes("handoff-answer"));
  assert.equal(reply.senderPersonaId, "beta");
  assert.equal(finished.respondingPersonaId, undefined);
  const unread = await personaUnreadCounts(ctrl);
  assert.equal(unread.get("alpha") || 0, 0);
  assert.equal(unread.get("beta") || 0, 0);
  assert.equal(ctrl.sessions.get(beta.id)?.unreadCount || 0, 0);
});

test("queued group handoff is upgraded to working when flushed behind another group turn", async (t) => {
  const { ctrl, release, startPersona } = await setupGroupDaemon(t, "pipi-group-handoff-queued-");
  await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  await startPersona("gamma", "Gamma");
  const busyGroup = (await ctrl.call("group_create", { name: "Busy", memberPersonaIds: ["beta", "gamma"], defaultPersonaId: "beta" })).group;
  const mainGroup = (await ctrl.call("group_create", { name: "Main", memberPersonaIds: ["alpha", "beta", "gamma"], defaultPersonaId: "alpha" })).group;
  ctrl.events.length = 0;

  await ctrl.call("group_send", { groupId: busyGroup.id, mentions: ["beta"], message: "reply:busy-answer wait:busy-release" });
  await ctrl.waitUntil(() => latestGroupActivity(ctrl, busyGroup.id)?.respondingPersonaId === "beta");
  await ctrl.call("group_send", { groupId: mainGroup.id, mentions: ["alpha"], message: "handoff-to:beta reply:main-answer wait:main-release" });
  await ctrl.waitUntil(() => {
    const activity = latestGroupActivity(ctrl, mainGroup.id);
    return activity?.respondingPersonaId === "beta" && activity?.respondingState === "queued";
  });

  release("busy-release");
  await ctrl.waitUntil(() => {
    const activity = latestGroupActivity(ctrl, mainGroup.id);
    return activity?.respondingPersonaId === "beta" && activity?.respondingState === "working";
  });
  release("main-release");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(mainGroup.id)).messages.some((message) => message.role === "assistant" && message.text.includes("main-answer")));
  const main = await ctrl.readGroup(mainGroup.id);
  assert.equal(main.messages.find((message) => message.role === "assistant" && message.text.includes("main-answer"))?.senderPersonaId, "beta");
  assert.equal(main.respondingPersonaId, undefined);
  const unread = await personaUnreadCounts(ctrl);
  assert.equal(unread.get("alpha") || 0, 0);
  assert.equal(unread.get("beta") || 0, 0);
});

test("parallel group routes keep later members typing when the first member settles", async (t) => {
  const { ctrl, release, startPersona } = await setupGroupDaemon(t, "pipi-group-parallel-");
  const alpha = await startPersona("alpha", "Alpha");
  const beta = await startPersona("beta", "Beta");
  const gamma = await startPersona("gamma", "Gamma");
  const sessionByPersona = new Map([["alpha", alpha.id], ["beta", beta.id], ["gamma", gamma.id]]);
  const group = (await ctrl.call("group_create", { name: "Parallel", memberPersonaIds: ["alpha", "beta", "gamma"], defaultPersonaId: "alpha" })).group;
  ctrl.events.length = 0;

  const firstSend = await ctrl.call("group_send", { groupId: group.id, message: "reply:first-answer wait:first-release" });
  const firstPersona = firstSend.targetPersonaId;
  await ctrl.waitUntil(() => ctrl.sessions.get(sessionByPersona.get(firstPersona))?.status === "working");
  const secondSend = await ctrl.call("group_send", { groupId: group.id, message: "reply:second-answer wait:second-release" });
  const secondPersona = secondSend.targetPersonaId;
  assert.notEqual(secondPersona, firstPersona, "busy first member must yield unaddressed second message to another idle member");
  await ctrl.waitUntil(async () => {
    const read = await ctrl.readGroup(group.id);
    return read.respondingPersonaIds?.includes(firstPersona) && read.respondingPersonaIds?.includes(secondPersona);
  });

  release("first-release");
  await ctrl.waitUntil(async () => {
    const read = await ctrl.readGroup(group.id);
    return read.respondingPersonaId === secondPersona && !read.respondingPersonaIds?.includes(firstPersona);
  });
  const during = await ctrl.readGroup(group.id);
  assert.equal(during.respondingState, "working");

  release("second-release");
  await ctrl.waitUntil(async () => {
    const read = await ctrl.readGroup(group.id);
    return read.messages.some((message) => message.role === "assistant" && message.text.includes("first-answer")) && read.messages.some((message) => message.role === "assistant" && message.text.includes("second-answer")) && !read.respondingPersonaId;
  });
  const unread = await personaUnreadCounts(ctrl);
  assert.equal(unread.get(firstPersona) || 0, 0);
  assert.equal(unread.get(secondPersona) || 0, 0);
});

test("handoff strips an already wrapped pipi-group message instead of nesting it twice", async (t) => {
  const { ctrl, startPersona } = await setupGroupDaemon(t, "pipi-group-nested-");
  await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  const group = (await ctrl.call("group_create", { name: "Nested", memberPersonaIds: ["alpha", "beta"], defaultPersonaId: "alpha" })).group;

  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "handoff-to:beta nest-group" });
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((message) => message.text.includes("group-tags:")));
  const read = await ctrl.readGroup(group.id);
  const reply = read.messages.find((message) => message.text.includes("group-tags:"));
  assert.equal(reply.text, "group-tags:1");
  assert.equal(reply.senderPersonaId, "beta");
});

test("a 1:1 steer sent during a group turn is deferred until the group reply lands", async (t) => {
  const { ctrl, release, startPersona } = await setupGroupDaemon(t, "pipi-group-isolation-");
  const alpha = await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  const group = (await ctrl.call("group_create", { name: "Isolation", memberPersonaIds: ["alpha", "beta"], defaultPersonaId: "alpha" })).group;
  ctrl.events.length = 0;

  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "reply:group-answer wait:group-release" });
  await ctrl.waitUntil(() => latestGroupActivity(ctrl, group.id)?.respondingPersonaId === "alpha");
  ctrl.client.send({ type: "in", sessionId: alpha.id, line: JSON.stringify({ id: "u1", type: "steer", message: "reply:direct-answer" }) });
  await ctrl.waitUntil(() => ctrl.events.some((event) => {
    if (event.type !== "out" || event.sessionId !== alpha.id || typeof event.line !== "string") return false;
    try {
      const record = JSON.parse(event.line);
      return record.id === "u1" && record.type === "response" && record.data?.disposition === "queued";
    } catch {
      return false;
    }
  }));

  release("group-release");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((message) => message.text.includes("group-answer")));
  await ctrl.waitUntil(async () => sessionText((await ctrl.readMessages(alpha.id)).messages?.at(-1)).includes("direct-answer") || (await ctrl.readMessages(alpha.id)).lastAnswer?.includes("direct-answer"));

  const groupRead = await ctrl.readGroup(group.id);
  assert.equal(groupRead.messages.some((message) => message.text.includes("group-answer")), true);
  assert.equal(groupRead.messages.some((message) => message.text.includes("direct-answer")), false);
  const rows = await ctrl.readMessages(alpha.id);
  assert.equal((rows.messages || []).some((message) => sessionText(message).includes("direct-answer")), true);
  const listed = await ctrl.listSessions();
  assert.ok((listed.find((session) => session.id === alpha.id)?.unreadCount || 0) > 0);
});

test("force-stopping a member clears its zombie group typing state", async (t) => {
  const { ctrl, startPersona } = await setupGroupDaemon(t, "pipi-group-zombie-");
  const alpha = await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  const group = (await ctrl.call("group_create", { name: "Zombie", memberPersonaIds: ["alpha", "beta"], defaultPersonaId: "alpha" })).group;

  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "reply:zombie-answer wait:never-release" });
  await ctrl.waitUntil(() => latestGroupActivity(ctrl, group.id)?.respondingPersonaId === "alpha");
  await ctrl.call("stop", { sessionId: alpha.id, force: true });
  await ctrl.waitUntil(async () => !(await ctrl.readGroup(group.id)).respondingPersonaId);
});

test("group-scoped stop preserves unrelated queues and child sessions, and never interrupts a 1:1 turn", async (t) => {
  const { ctrl, release, startPersona } = await setupGroupDaemon(t, "pipi-group-scoped-stop-");
  const alpha = await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  await startPersona("gamma", "Gamma");
  const groupA = (await ctrl.call("group_create", { name: "Scope A", memberPersonaIds: ["alpha", "beta"], defaultPersonaId: "alpha" })).group;
  const groupB = (await ctrl.call("group_create", { name: "Scope B", memberPersonaIds: ["alpha", "gamma"], defaultPersonaId: "alpha" })).group;
  const row = async (id) => (await ctrl.listSessions()).find((session) => session.id === id);
  const assistantWith = async (sessionId, text) => {
    const rows = await ctrl.readMessages(sessionId);
    return (rows.messages || []).filter((message) => message.role === "assistant" && sessionText(message).includes(text));
  };

  await ctrl.call("group_send", { groupId: groupA.id, mentions: ["alpha"], message: "reply:group-a-answer wait:group-a-release spawn-group-child" });
  await ctrl.waitUntil(async () => {
    const current = await row(alpha.id);
    return current?.status === "working" && current.initiator === `group:${groupA.id}`;
  });
  const groupChild = await ctrl.waitUntil(async () => {
    const child = (await ctrl.listSessions()).find((session) => session.parentId === alpha.id && session.originGroupId === groupA.id);
    return child?.status === "working" ? child : undefined;
  });
  const unrelated = (await ctrl.call("start_session", { input: { parentId: alpha.id, title: "unrelated child", agentId: "pi", message: "reply:unrelated-child wait:unrelated-release" } })).session;
  await ctrl.waitUntil(async () => (await row(unrelated.id))?.status === "working");

  const queuedDirect = await ctrl.call("send", { sessionId: alpha.id, message: "reply:direct-after-stop wait:direct-after-release" });
  assert.equal(queuedDirect.queued, true);
  const queuedGroupB = await ctrl.call("group_send", { groupId: groupB.id, mentions: ["alpha"], message: "reply:group-b-answer" });
  assert.equal(queuedGroupB.delivery, "queued");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(groupB.id)).respondingState === "queued");

  await ctrl.call("stop", { sessionId: alpha.id, groupId: groupA.id });
  await ctrl.waitUntil(async () => {
    const current = await row(alpha.id);
    return current?.status === "working" && current.initiator === "user";
  });
  await ctrl.waitUntil(async () => (await row(groupChild.id))?.status === "idle");
  assert.equal((await row(unrelated.id))?.status, "working");
  assert.equal((await ctrl.readGroup(groupB.id)).respondingState, "queued");
  const stoppedGroup = await ctrl.readGroup(groupA.id);
  assert.equal(stoppedGroup.respondingPersonaId, undefined);
  assert.equal(stoppedGroup.messages.some((message) => message.role === "assistant" && message.text.includes("group-a-answer")), false);

  release("direct-after-release");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(groupB.id)).messages.some((message) => message.role === "assistant" && message.text.includes("group-b-answer")));
  assert.equal((await assistantWith(alpha.id, "direct-after-stop")).length > 0, true);
  release("unrelated-release");
  await ctrl.waitUntil(async () => (await assistantWith(unrelated.id, "unrelated-child")).length > 0);

  await ctrl.call("send", { sessionId: alpha.id, message: "reply:direct-active wait:direct-active-release" });
  await ctrl.waitUntil(async () => {
    const current = await row(alpha.id);
    return current?.status === "working" && current.initiator === "user";
  });
  await ctrl.call("group_send", { groupId: groupA.id, mentions: ["alpha"], message: "reply:must-not-start" });
  await ctrl.waitUntil(async () => (await ctrl.readGroup(groupA.id)).respondingState === "queued");

  await ctrl.call("stop", { sessionId: alpha.id, groupId: groupA.id });
  const stillDirect = await row(alpha.id);
  assert.equal(stillDirect?.status, "working");
  assert.equal(stillDirect?.initiator, "user");
  assert.equal((await ctrl.readGroup(groupA.id)).respondingPersonaId, undefined);
  release("direct-active-release");
  await ctrl.waitUntil(async () => (await assistantWith(alpha.id, "direct-active")).length > 0);
  const finalGroup = await ctrl.readGroup(groupA.id);
  assert.equal(finalGroup.messages.some((message) => message.role === "assistant" && message.text.includes("must-not-start")), false);
});

test("an immediately rejected group dispatch clears the member's typing state", async (t) => {
  const { ctrl, startPersona } = await setupGroupDaemon(t, "pipi-group-reject-");
  const alpha = await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  const group = (await ctrl.call("group_create", { name: "Reject", memberPersonaIds: ["alpha", "beta"], defaultPersonaId: "alpha" })).group;
  ctrl.events.length = 0;

  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "reject" });
  await ctrl.waitUntil(() => ctrl.sessions.get(alpha.id)?.status === "failed");
  await ctrl.waitUntil(async () => !(await ctrl.readGroup(group.id)).respondingPersonaId);
  const read = await ctrl.readGroup(group.id);
  assert.deepEqual(read.respondingPersonaIds ?? [], []);
  // The optimistic typing state really appeared before the rejection, so the
  // clearing above is the settle path's doing, not a state that never existed.
  assert.equal(
    groupActivityEvents(ctrl, group.id).some((event) => (event.group.respondingPersonaIds ?? []).includes("alpha")),
    true,
  );
});

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=";

test("group_send materializes pasted images into group attachments and passes resolved imageSupport to vision targets", async (t) => {
  const { ctrl, startPersona } = await setupGroupDaemon(t, "pipi-group-images-");
  const alpha = await startPersona("alpha", "Alpha");
  const beta = await startPersona("beta", "Beta");
  const sessionByPersona = new Map([["alpha", alpha], ["beta", beta]]);
  const group = (await ctrl.call("group_create", { name: "Vision Squad", memberPersonaIds: ["alpha", "beta"], defaultPersonaId: "alpha" })).group;

  // 1. Pasted image + text: daemon materializes the image to disk, persists its path on the group message,
  //    and delivers the image inline because the routed member's live model advertises input: ["text", "image"].
  const firstSend = await ctrl.call("group_send", {
    groupId: group.id,
    message: "reply:saw-image look at this screenshot",
    images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
  });
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.role === "assistant" && m.text.includes("saw-image")));

  const afterCaption = await ctrl.readGroup(group.id);
  const userMsg = afterCaption.messages.find((m) => m.role === "user" && m.text.includes("look at this screenshot"));
  assert.ok(userMsg, "user message should be published to group timeline");
  assert.equal(Array.isArray(userMsg.attachments) && userMsg.attachments.length, 1);
  const cachedPath = userMsg.attachments[0];
  assert.equal(typeof cachedPath, "string");
  assert.equal(fs.existsSync(cachedPath), true, "materialized image path should exist on disk");
  assert.deepEqual(fs.readFileSync(cachedPath), Buffer.from(TINY_PNG_BASE64, "base64"));

  const firstTarget = sessionByPersona.get(firstSend.targetPersonaId);
  assert.ok(firstTarget, "group_send should report a started persona target");
  const transcriptPath = path.join(firstTarget.cwd, "mock-transcript.jsonl");
  const rawEntries = fs.readFileSync(transcriptPath, "utf8").trim().split("\n").map((line) => JSON.parse(line).message);
  const deliveredUser = rawEntries.find((m) => m?.role === "user" && sessionText(m).includes("look at this screenshot"));
  assert.ok(deliveredUser, "target persona should receive the group prompt");
  assert.match(sessionText(deliveredUser), /also attached inline as image input/);
  const deliveredImages = Array.isArray(deliveredUser.content)
    ? deliveredUser.content.filter((part) => part?.type === "image")
    : [];
  assert.equal(deliveredImages.length, 1, "vision-capable target should receive inline image content");
  assert.equal(deliveredImages[0].mimeType, "image/png");
  assert.equal(deliveredImages[0].data, TINY_PNG_BASE64);

  // 2. Image-only group message (empty text) is accepted and materialized cleanly.
  const beforeCount = afterCaption.messages.length;
  await ctrl.call("group_send", {
    groupId: group.id,
    message: "",
    images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
  });
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.length >= beforeCount + 2);
  const afterImageOnly = await ctrl.readGroup(group.id);
  const imageOnlyMsg = afterImageOnly.messages.find((m) => m.role === "user" && m.text === "");
  assert.ok(imageOnlyMsg, "image-only user message should be accepted");
  assert.equal(Array.isArray(imageOnlyMsg.attachments) && imageOnlyMsg.attachments.length, 1);
  assert.equal(fs.existsSync(imageOnlyMsg.attachments[0]), true);
});

test("group_send longest-prefix server fallback routes spaces, overlapping prefixes, and CJK mentions away from sticky B", async (t) => {
  const { ctrl, startPersona, release } = await setupGroupDaemon(t, "pipi-group-mentions-");
  await startPersona("default", "Pip");
  await startPersona("nsh", "nsh");
  await startPersona("nsh-architect", "nsh 架构师");
  await startPersona("polar-loop-app", "Polar Loop App");
  await startPersona("physio-scientist", "生理算法科学家");

  const group = (
    await ctrl.call("group_create", {
      name: "Mention Routing Squad",
      memberPersonaIds: ["default", "nsh", "nsh-architect", "polar-loop-app", "physio-scientist"],
      defaultPersonaId: "nsh",
    })
  ).group;

  // Prime sticky lastActivePersonaId = "nsh".
  const prime = await ctrl.call("group_send", {
    groupId: group.id,
    mentions: ["nsh"],
    message: "reply:nsh-sticky-ready",
  });
  assert.equal(prime.targetPersonaId, "nsh");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.role === "assistant" && m.senderPersonaId === "nsh" && m.text.includes("nsh-sticky-ready")));
  assert.equal((await ctrl.readGroup(group.id)).lastActivePersonaId, "nsh");

  // 1. Prefix-overlapping name with omitted mentions: must route to `nsh-architect`, NOT sticky `nsh`.
  const overlapOmitted = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@nsh 架构师 reply:architect-omitted",
  });
  assert.equal(overlapOmitted.targetPersonaId, "nsh-architect");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "nsh-architect" && m.text.includes("architect-omitted")));

  // Re-prime sticky = "nsh".
  await ctrl.call("group_send", { groupId: group.id, mentions: ["nsh"], message: "reply:nsh-reprime-1" });
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "nsh" && m.text.includes("nsh-reprime-1")));

  // 2. Stale/truncated client mentions (`["nsh"]`) for `@nsh 架构师`: daemon verifies against body and routes to `nsh-architect`.
  const overlapStale = await ctrl.call("group_send", {
    groupId: group.id,
    mentions: ["nsh"],
    message: "@nsh 架构师，帮我看下 reply:architect-stale",
  });
  assert.equal(overlapStale.targetPersonaId, "nsh-architect");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "nsh-architect" && m.text.includes("architect-stale")));

  // 3. Multi-word space name with empty mentions: must route to `polar-loop-app`, NOT sticky `nsh-architect`.
  const spaced = await ctrl.call("group_send", {
    groupId: group.id,
    mentions: [],
    message: "@Polar Loop App 帮我看下 reply:polar-spaced",
  });
  assert.equal(spaced.targetPersonaId, "polar-loop-app");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "polar-loop-app" && m.text.includes("polar-spaced")));

  // 4. Chinese name followed directly by punctuation or Chinese text (no space): must route to `physio-scientist`.
  const cjkPunct = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@生理算法科学家，帮我看下 reply:physio-punct",
  });
  assert.equal(cjkPunct.targetPersonaId, "physio-scientist");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "physio-scientist" && m.text.includes("physio-punct")));

  // 5. ASCII name followed directly by Chinese (`@Pip你好`): must route to `default` (Pip).
  const asciiCjk = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@Pip你好 reply:pip-cjk",
  });
  assert.equal(asciiCjk.targetPersonaId, "default");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "default" && m.text.includes("pip-cjk")));

  // 6. Multiple mentions (`@A ... @B`): A always wins routing even when B is sticky, and order is persisted.
  const multi = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@Polar Loop App 先看，顺便 @Pip 也看下 reply:polar-first",
  });
  assert.equal(multi.targetPersonaId, "polar-loop-app");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "polar-loop-app" && m.text.includes("polar-first")));
  const afterMulti = await ctrl.readGroup(group.id);
  const multiUserMsg = afterMulti.messages.find((m) => m.role === "user" && m.text.includes("reply:polar-first"));
  assert.deepEqual(multiUserMsg?.mentions, ["polar-loop-app", "default"]);

  // 7. Email and ASCII word continuation must NOT trigger `@Pip`: sticky `polar-loop-app` handles it.
  const falsePositive = await ctrl.call("group_send", {
    groupId: group.id,
    message: "联系 foo@Pip.com 和 @Pipelines reply:sticky-not-pip",
  });
  assert.equal(falsePositive.targetPersonaId, "polar-loop-app");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "polar-loop-app" && m.text.includes("sticky-not-pip")));

  // 8. Explicit `@A` while A is busy in another group and sticky B (`nsh`) is idle:
  //    daemon must queue for A and NEVER route or fall back to B.
  await ctrl.call("group_send", { groupId: group.id, mentions: ["nsh"], message: "reply:nsh-idle-sticky" });
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "nsh" && m.text.includes("nsh-idle-sticky")));

  const otherGroup = (
    await ctrl.call("group_create", {
      name: "Other Room",
      memberPersonaIds: ["polar-loop-app", "default"],
      defaultPersonaId: "polar-loop-app",
    })
  ).group;
  await ctrl.call("group_send", {
    groupId: otherGroup.id,
    mentions: ["polar-loop-app"],
    message: "reply:other-room-done wait:polar-busy-hold",
  });
  await ctrl.waitUntil(() => latestGroupActivity(ctrl, otherGroup.id)?.respondingPersonaId === "polar-loop-app");

  ctrl.events.length = 0;
  const queuedSend = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@Polar Loop App 帮我看下 reply:queued-polar-answer",
  });
  assert.equal(queuedSend.targetPersonaId, "polar-loop-app");
  assert.equal(queuedSend.delivery, "queued");
  const duringQueued = await ctrl.readGroup(group.id);
  assert.equal(duringQueued.respondingPersonaId, "polar-loop-app");
  assert.equal(duringQueued.respondingState, "queued");
  assert.equal(
    groupActivityEvents(ctrl, group.id).some((event) => (event.group.respondingPersonaIds ?? []).includes("nsh")),
    false,
    "idle sticky B must never enter processing when A is explicitly @mentioned",
  );

  release("polar-busy-hold");
  await ctrl.waitUntil(async () => {
    const g = await ctrl.readGroup(group.id);
    return g.messages.some((m) => m.senderPersonaId === "polar-loop-app" && m.text.includes("queued-polar-answer")) && !g.respondingPersonaId;
  });
});

test("group_send skips code/URL/email false mentions, handles multi-space/tab, Unicode case, explicit non-slug, disambiguation, and handoff prefix conflict", async (t) => {
  const { ctrl, startPersona } = await setupGroupDaemon(t, "pipi-group-redteam-");
  await startPersona("default", "Pip");
  await startPersona("nsh", "nsh");
  await startPersona("nsh-architect", "nsh 架构师");
  await startPersona("polar-loop-app", "Polar Loop App");
  await startPersona("elodie", "Élodie");
  await startPersona("rev-a", "Reviewer");
  await startPersona("rev-b", "Reviewer");

  const group = (
    await ctrl.call("group_create", {
      name: "Redteam Squad",
      memberPersonaIds: ["default", "nsh", "nsh-architect", "polar-loop-app", "elodie", "rev-a", "rev-b"],
      defaultPersonaId: "default",
    })
  ).group;

  // Prime sticky = "default" (Pip).
  await ctrl.call("group_send", { groupId: group.id, mentions: ["default"], message: "reply:pip-sticky" });
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "default" && m.text.includes("pip-sticky")));

  // P1-1: inline code, fenced code block, bare URL, Markdown link, and `foo+@Pip.com` must NOT hijack real `@nsh`.
  for (const [tag, body] of [
    ["inline-code", "`@Pip` 请 @nsh 看 reply:inline-code"],
    ["fenced-code", "```ts\n// @Pip\n```\n请 @nsh 看 reply:fenced-code"],
    ["bare-url", "https://example.org/@Pip/42 请 @nsh 看 reply:bare-url"],
    ["md-link", "[@Pip](https://example.org/@Pip/42) 请 @nsh 看 reply:md-link"],
    ["plus-email", "联系 foo+@Pip.com 请 @nsh 看 reply:plus-email"],
  ]) {
    const res = await ctrl.call("group_send", { groupId: group.id, message: body });
    assert.equal(res.targetPersonaId, "nsh", `${tag} must route to nsh, not Pip`);
    await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "nsh" && m.text.includes(tag)));
  }

  // P1-2: multi-space and tab inside member name still route to `nsh-architect` (not sticky `nsh`).
  const doubleSpace = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@nsh  架构师 帮我看下 reply:double-space",
  });
  assert.equal(doubleSpace.targetPersonaId, "nsh-architect");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "nsh-architect" && m.text.includes("double-space")));

  await ctrl.call("group_send", { groupId: group.id, mentions: ["nsh"], message: "reply:nsh-sticky-again" });
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "nsh" && m.text.includes("nsh-sticky-again")));

  const tabSpace = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@nsh\t架构师 帮我看下 reply:tab-space",
  });
  assert.equal(tabSpace.targetPersonaId, "nsh-architect");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "nsh-architect" && m.text.includes("tab-space")));

  // P2-6: Unicode case folding (`@élodie` -> `Élodie`).
  const unicodeRes = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@élodie 请看下 reply:elodie-unicode",
  });
  assert.equal(unicodeRes.targetPersonaId, "elodie");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "elodie" && m.text.includes("elodie-unicode")));

  // P1-4: explicit `mentions` without `@` in body never strips non-ASCII to guess a slug (`"nsh 研究员"` must NOT match `nsh`).
  const nonSlug = await ctrl.call("group_send", {
    groupId: group.id,
    mentions: ["nsh 研究员", "polar-loop-app"],
    message: "reply:no-lossy-slug",
  });
  assert.equal(nonSlug.targetPersonaId, "polar-loop-app");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "polar-loop-app" && m.text.includes("no-lossy-slug")));

  // P1-3: explicit duplicate title `["Reviewer"]` is rejected as ambiguous (stays with sticky `polar-loop-app`),
  // while disambiguated `@rev-b` routes directly to `rev-b`.
  const ambigExplicit = await ctrl.call("group_send", {
    groupId: group.id,
    mentions: ["Reviewer"],
    message: "reply:ambig-stays-sticky",
  });
  assert.equal(ambigExplicit.targetPersonaId, "polar-loop-app");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "polar-loop-app" && m.text.includes("ambig-stays-sticky")));

  const disambig = await ctrl.call("group_send", {
    groupId: group.id,
    message: "@rev-b 帮我看下 reply:rev-b-direct",
  });
  assert.equal(disambig.targetPersonaId, "rev-b");
  await ctrl.waitUntil(async () => (await ctrl.readGroup(group.id)).messages.some((m) => m.senderPersonaId === "rev-b" && m.text.includes("rev-b-direct")));

  // P2-7: visible handoff to `nsh` whose body starts with `@nsh 架构师 ...` must prepend `@nsh `
  // because the full-roster match at offset 0 belongs to `nsh-architect`, not `nsh`.
  await ctrl.call("group_send", {
    groupId: group.id,
    mentions: ["default"],
    message: "handoff-to:nsh visible-handoff `handoff-body:[@nsh 架构师 已经改完，请你验收]` reply:nsh-verified",
  });
  await ctrl.waitUntil(async () => {
    const g = await ctrl.readGroup(group.id);
    return g.messages.some((m) => m.senderPersonaId === "nsh" && m.text.includes("nsh-verified"));
  });
  const afterHandoff = await ctrl.readGroup(group.id);
  const handoffBubble = afterHandoff.messages.find((m) => m.senderPersonaId === "default" && m.text.includes("已经改完"));
  assert.ok(handoffBubble, "visible handoff bubble from default should be published");
  assert.equal(handoffBubble.text.startsWith("@nsh @nsh 架构师 已经改完"), true, `expected @nsh prefix, got: ${handoffBubble.text}`);
});
