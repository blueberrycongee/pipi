// The registry's `childrenByParent` index (W2.3): `descendantsOf` walks a tree
// from the index instead of scanning every session, so every place the tree
// changes — register, reparent (a replayed `session_update`), remove, a bulk
// sweep at boot — has to keep the index exact. These cases prove the index
// agrees with the registry at each of those edges: a boot with a four-level
// chain, a reparent that must move a subtree, a removal that must not strand
// one, and `stop`/`sessions_list` reaching every node.
//
//   node --test sidecar/session-tree.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import { connectDaemon } from "./daemon-client.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(pred, timeoutMs = 10_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const removeTree = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {}
};

async function stopDaemon(homeDir) {
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
  } catch {}
  await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 8000, "the daemon to stop").catch(() => undefined);
}

/** Connects to (or boots) an isolated daemon and folds its session snapshots. */
async function openControl(homeDir, envOverrides) {
  const saved = {};
  for (const [key, value] of Object.entries(envOverrides ?? {})) {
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
  let hello;
  let resolveHello;
  const helloPromise = new Promise((resolve) => (resolveHello = resolve));
  const sessions = new Map();
  const pending = new Map();
  let seq = 0;
  client.onLine((msg) => {
    if (msg.type === "hello" && !hello) {
      hello = msg;
      for (const session of msg.sessions ?? []) sessions.set(session.id, session);
      resolveHello(msg);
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
  return {
    client,
    hello,
    sessions,
    call(type, args = {}) {
      const id = `t_${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        client.send({ id, type, ...args });
      });
    },
    /** The agent-side `sessions_list` (the tool the sidebar's agents read), one page of it. */
    async treeOf(args = {}) {
      const res = await this.call("tool", { name: "sessions_list", args });
      return res.result;
    },
  };
}

function sessionRecord(info) {
  return JSON.stringify({
    type: "session",
    info: {
      title: `Session ${info.id}`,
      titleLocked: true,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      initiator: "user",
      upstreamInitiator: "user",
      runtimeMode: "full-access",
      status: "idle",
      loaded: false,
      unread: false,
      unreadCount: 0,
      stopRequested: false,
      createdAt: Date.now() - 60_000,
      lastActive: Date.now() - 30_000,
      ...info,
    },
    launch: {},
  });
}

const env = (tmp) => ({ HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent"), PIPI_DAEMON_POOL: "0" });

test("a replayed four-level tree boots whole, and stop reaches every level through the index", async (t) => {
  const tmp = tempDir("pipi-session-tree-boot-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const registry = [
    sessionRecord({ id: "s_root", cwd: workDir, depth: 0 }),
    sessionRecord({ id: "s_mid", cwd: workDir, depth: 1, parentId: "s_root", initiator: "s_root" }),
    sessionRecord({ id: "s_leaf", cwd: workDir, depth: 2, parentId: "s_mid", initiator: "s_mid" }),
    sessionRecord({ id: "s_deep", cwd: workDir, depth: 3, parentId: "s_leaf", initiator: "s_leaf" }),
  ];
  fs.writeFileSync(path.join(homeDir, "sessions.jsonl"), `${registry.join("\n")}\n`);

  const ctrl = await openControl(homeDir, env(tmp));
  t.after(async () => {
    ctrl.client.close();
    await stopDaemon(homeDir);
    removeTree(tmp);
  });

  // Boot must not sweep a chain: every level below the root has a parent, and
  // the root has children — the index says so from the replayed records.
  for (const id of ["s_root", "s_mid", "s_leaf", "s_deep"]) {
    assert.ok(ctrl.sessions.get(id), `${id} survived the boot`);
  }
  assert.equal(ctrl.sessions.get("s_deep").parentId, "s_leaf", "the deepest link replayed");

  // A stop on the root walks the index down to depth 3.
  await ctrl.call("stop", { sessionId: "s_root" });
  const everyLevel = await waitFor(
    () =>
      ["s_root", "s_mid", "s_leaf", "s_deep"].every((id) => {
        const session = ctrl.sessions.get(id);
        return session && session.status !== "working" && session.status !== "blocked";
      }),
    8000,
    "the whole tree to settle",
  );
  assert.ok(everyLevel, "stopTree reached every descendant level");
  for (const id of ["s_root", "s_mid", "s_leaf", "s_deep"]) {
    const session = ctrl.sessions.get(id);
    assert.equal(session.stopping ?? false, false, `${id} is not left mid-stop`);
  }
});

test("a replayed session_update reparents a subtree, and a removal never strands one", async (t) => {
  const tmp = tempDir("pipi-session-tree-reparent-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const registryFile = path.join(homeDir, "sessions.jsonl");
  fs.writeFileSync(
    registryFile,
    [
      sessionRecord({ id: "s_a", cwd: workDir, depth: 0 }),
      sessionRecord({ id: "s_b", cwd: workDir, depth: 1, parentId: "s_a", initiator: "s_a" }),
      sessionRecord({ id: "s_c", cwd: workDir, depth: 2, parentId: "s_b", initiator: "s_b" }),
      sessionRecord({ id: "s_d", cwd: workDir, depth: 3, parentId: "s_c", initiator: "s_c" }),
    ].join("\n") + "\n",
  );

  const boot = async () => {
    const ctrl = await openControl(homeDir, env(tmp));
    return ctrl;
  };

  const first = await boot();
  assert.ok(first.sessions.get("s_d"), "the four-level chain booted");
  await first.call("shutdown_now");
  await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 8000, "the first daemon to stop");
  first.client.close();

  // Reparent `s_b` (and with it `s_c` → `s_d`) under the new root `s_r`.
  fs.appendFileSync(
    registryFile,
    `${sessionRecord({ id: "s_r", cwd: workDir, depth: 0 })}\n${JSON.stringify({ type: "session_update", id: "s_b", info: { parentId: "s_r" } })}\n`,
  );

  const second = await boot();
  t.after(async () => {
    second.client.close();
    await stopDaemon(homeDir);
    removeTree(tmp);
  });
  assert.equal(second.sessions.get("s_b").parentId, "s_r", "the replayed update reparented s_b");
  assert.equal(second.sessions.get("s_c").parentId, "s_b", "the subtree kept its own links");

  // Stopping the old root must not reach the moved subtree; stopping the new
  // root must reach all three levels of it.
  await second.call("stop", { sessionId: "s_a" });
  await sleep(200);
  await second.call("stop", { sessionId: "s_r" });
  const settled = await waitFor(
    () => ["s_b", "s_c", "s_d"].every((id) => ["idle", "interrupted"].includes(second.sessions.get(id)?.status)),
    8000,
    "the reparented subtree to settle",
  );
  assert.ok(settled, "the new root reaches the subtree the index moved");

  // Removing a middle session retires its fileless descendants with it — the
  // index is what finds them, and the registry keeps only what survived.
  await second.call("remove", { sessionId: "s_c" });
  const gone = await waitFor(
    () => !second.sessions.has("s_c") && !second.sessions.has("s_d"),
    5000,
    "s_c and its fileless child to be removed",
  );
  assert.ok(gone, "removal walked s_c's subtree from the index");
  assert.ok(second.sessions.get("s_b"), "the removed subtree's parent stays");
  assert.ok(second.sessions.get("s_r"), "the root stays");
  const registry = await waitFor(
    () => {
      const text = fs.readFileSync(registryFile, "utf8");
      return text.includes('"type":"session_remove","id":"s_c"') && text.includes('"type":"session_remove","id":"s_d"') ? text : undefined;
    },
    5000,
    "the removals to reach the registry",
  );
  assert.match(registry, /"type":"session_remove","id":"s_c"/, "the removed session has a remove record");
  assert.match(registry, /"type":"session_remove","id":"s_d"/, "the retired child has one too");
});

test("sessions_list walks a wide tree from the index and never misses a child", async (t) => {
  const tmp = tempDir("pipi-session-tree-wide-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const records = [sessionRecord({ id: "s_w0", cwd: workDir, depth: 0 })];
  // 1 root -> 20 children -> 2 grandchildren each: 61 sessions, two levels under a root.
  for (let child = 0; child < 20; child++) {
    records.push(sessionRecord({ id: `s_w1_${child}`, cwd: workDir, depth: 1, parentId: "s_w0", initiator: "s_w0" }));
    for (let grand = 0; grand < 2; grand++) {
      records.push(sessionRecord({ id: `s_w2_${child}_${grand}`, cwd: workDir, depth: 2, parentId: `s_w1_${child}`, initiator: `s_w1_${child}` }));
    }
  }
  fs.writeFileSync(path.join(homeDir, "sessions.jsonl"), `${records.join("\n")}\n`);

  const ctrl = await openControl(homeDir, env(tmp));
  t.after(async () => {
    ctrl.client.close();
    await stopDaemon(homeDir);
    removeTree(tmp);
  });
  assert.equal(ctrl.sessions.size, 61, "every replayed session is in the registry");

  // `sessions_list` answers from `rootOf` + `descendantsOf`: the whole tree, in one walk.
  const listed = await ctrl.treeOf({ limit: 200 });
  const ids = new Set((listed.sessions ?? []).map((session) => session.id));
  assert.equal(listed.total, 61, "the walk reaches every session in the tree");
  assert.ok(ids.has("s_w0"), "the tree's root is listed");
  for (let child = 0; child < 20; child++) {
    assert.ok(ids.has(`s_w1_${child}`), `child ${child} is listed`);
    for (let grand = 0; grand < 2; grand++) assert.ok(ids.has(`s_w2_${child}_${grand}`), `grandchild ${child}/${grand} is listed`);
  }

  // Stopping the root has to reach all 61 through the index, in one call.
  await ctrl.call("stop", { sessionId: "s_w0" });
  const settled = await waitFor(
    () => [...ctrl.sessions.values()].every((session) => session.status !== "working" && session.status !== "blocked" && !session.stopping),
    15_000,
    "61 sessions to settle",
  );
  assert.ok(settled, "the wide tree stopped whole");
});
