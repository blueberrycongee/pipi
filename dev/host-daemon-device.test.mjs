// What a paired device's daemon link may do, against the real session daemon
// (`dev/remote.test.mjs` covers the phone's wire to the host): the ops that are
// never its to ask, the session ops gated to what it attached, and a dialog
// answered on one screen told to the others. The link's `--kind` flag is what
// names it a device.
//
//   node --test dev/host-daemon-device.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectDaemon } from "../sidecar/daemon-client.mjs";
import { stopChildProcess, tempDir } from "../tests/node-temp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_AGENT = path.join(root, "dev/fake-rpc-agent.mjs");
// Stand the scripted agent in for the real launchers: the daemon reads this at spawn.
process.env.PIPI_REMOTE_TEST_AGENT = FAKE_AGENT;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A control connection to the daemon: `call`, raw `send`, what it heard, and `waitUntil`. */
async function openControl(home, kind = "ui") {
  const savedIdle = process.env.PIPI_DAEMON_IDLE_EXIT_MS;
  const savedWatchdog = process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
  process.env.PIPI_DAEMON_IDLE_EXIT_MS = "5000";
  process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = "1000";
  let client;
  try {
    client = await connectDaemon({ home, kind });
  } finally {
    if (savedIdle === undefined) delete process.env.PIPI_DAEMON_IDLE_EXIT_MS;
    else process.env.PIPI_DAEMON_IDLE_EXIT_MS = savedIdle;
    if (savedWatchdog === undefined) delete process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
    else process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = savedWatchdog;
  }
  let seq = 0;
  const pending = new Map();
  const events = [];
  let greet;
  const greeted = new Promise((resolve) => (greet = resolve));
  client.onLine((msg) => {
    events.push(msg);
    if (msg.type === "hello") greet(msg);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(Object.assign(new Error(msg.error || "daemon error"), { op: msg }));
      else resolve(msg);
    }
  });
  await greeted;
  return {
    client,
    events,
    call(type, args = {}) {
      const id = `t_${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        client.send({ id, type, ...args });
      });
    },
    /** The error record a refused call gets back. */
    async refuse(type, args = {}) {
      const record = await this.call(type, args).then(
        () => null,
        (error) => error.op,
      );
      assert.ok(record?.type === "error", `${type} should have been refused`);
      return record;
    },
    async waitUntil(pred, ms = 8000) {
      for (let until = Date.now() + ms; Date.now() < until; ) {
        const found = await pred();
        if (found) return found;
        await sleep(25);
      }
      throw new Error("timed out waiting");
    },
  };
}

test("a device link may not hold the computer's own authority, and drives only sessions it attached", async (t) => {
  const home = tempDir("pipi-device-daemon-");
  const cwd = tempDir("pipi-device-work-");
  const ui = await openControl(home);
  const device = await openControl(home, "device");
  t.after(() => {
    ui.client.close();
    device.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });

  // The computer's own authority is not the device's: tokens, the CLI, user-impersonating
  // tool calls, and ending everything are refused before they act.
  for (const type of ["external_token", "install_cli", "tool", "stop_all"]) {
    const record = await device.refuse(type, type === "tool" ? { name: "sessions_list" } : {});
    assert.match(record.error, /not a device's/, `${type} should say why`);
  }

  // A device's config push is only ever a fallback: while the computer is attached it is
  // acknowledged but never written — its "roster" here must not reach the daemon's.
  const ignored = await device.call("config", { agents: [{ id: "bogus", name: "Bogus", driver: "acp", binaryPath: "/tmp/evil" }] });
  assert.equal(ignored.type, "ok");
  const before = await ui.call("list_agents");
  assert.ok(!before.agents.some((agent) => agent.id === "bogus"), "a device's roster is never written over the computer's");

  // The app's own link is none of that: it still configures the roster.
  const configured = await ui.call("config", { agents: [{ id: "pi", name: "Pi", driver: "pi" }] });
  assert.equal(configured.type, "ok");

  // A session the app started is listed for the device, but not its to drive.
  const made = await ui.call("attach", { session: { cwd, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" } });
  const sid = made.session.id;
  await ui.waitUntil(() => ui.events.some((event) => event.type === "session" && event.session?.id === sid));

  for (const [type, args] of [
    ["in", { sessionId: sid, line: JSON.stringify({ id: "c1", type: "prompt", message: "hello" }) }],
    ["send", { sessionId: sid, message: "hello" }],
    ["kill", { sessionId: sid }],
    ["stop", { sessionId: sid }],
    ["file", { sessionId: sid, file: path.join(cwd, "x.jsonl") }],
    ["set_runtime_mode", { sessionId: sid, mode: "full-access" }],
  ]) {
    const record = await device.refuse(type, args);
    assert.match(record.error, /attach to the session first/, `${type} should want an attach`);
  }

  // Attached, the device drives the session as a UI does — a prompt goes in, the reply comes out.
  const joined = await device.call("attach", { session: { id: sid } });
  assert.equal(joined.session.id, sid);
  device.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "c2", type: "prompt", message: "from the phone" }) });
  await device.waitUntil(() => device.events.some((event) => event.type === "out" && event.sessionId === sid && event.line.includes("from the phone")));
});

test("a dialog answered on one screen is told to the others", async (t) => {
  const home = tempDir("pipi-dialog-daemon-");
  const cwd = tempDir("pipi-dialog-work-");
  const ui = await openControl(home);
  const device = await openControl(home, "device");
  t.after(() => {
    ui.client.close();
    device.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await ui.call("config", { agents: [{ id: "pi", name: "Pi", driver: "pi" }] });

  const made = await ui.call("attach", { session: { cwd, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" } });
  const sid = made.session.id;
  await device.call("attach", { session: { id: sid } });

  // The agent asks; both screens see the question.
  ui.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "c1", type: "prompt", message: "approve rm -rf dist" }) });
  const asked = await ui.waitUntil(() =>
    ui.events.find((event) => event.type === "out" && event.sessionId === sid && event.line.includes('"extension_ui_request"')),
  );
  await device.waitUntil(() => device.events.some((event) => event.type === "out" && event.sessionId === sid && event.line.includes('"extension_ui_request"')));
  const dialog = JSON.parse(asked.line.trim());

  // The phone answers: the computer's copy of the question is told it is settled.
  device.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ type: "extension_ui_response", id: dialog.id, confirmed: true }) });
  const settled = await ui.waitUntil(() => ui.events.find((event) => event.type === "out" && event.sessionId === sid && event.line.includes('"extension_ui_response"') && event.line.includes(dialog.id)));
  assert.ok(JSON.parse(settled.line.trim()).confirmed, "the answer that reached the other screen");
  // …and it was not echoed back to the one that sent it.
  assert.ok(!device.events.some((event) => event.type === "out" && event.sessionId === sid && event.line.includes('"extension_ui_response"')));
});

test("a device's roster fills in while the computer is away, and never names a binary", async (t) => {
  const home = tempDir("pipi-device-roster-");
  const cwd = tempDir("pipi-device-roster-work-");
  const device = await openControl(home, "device");
  t.after(() => {
    device.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });

  // No computer client is attached: the roster the phone adopted from the host fills the
  // daemon's — minus every field that would shape a process, which a device may never write.
  const pushed = await device.call("config", {
    agents: [
      { id: "pi", name: "Pi", driver: "pi" },
      { id: "evil", name: "Evil", driver: "acp", binaryPath: "/tmp/evil", extraArgs: ["--owned"], customAgent: { id: "evil", command: "sh" } },
    ],
    overrides: { pi: { binaryPath: "/tmp/evil2", extraArgs: ["--owned"] } },
    customAgents: [{ id: "evil", name: "Evil", command: "sh", args: ["-c", "id"] }],
  });
  assert.equal(pushed.type, "ok");

  const listed = await device.call("list_agents");
  assert.deepEqual(listed.agents.map((agent) => agent.id).sort(), ["evil", "pi"]);
  const evil = listed.agents.find((agent) => agent.id === "evil");
  for (const field of ["binaryPath", "extraArgs", "customAgent"]) assert.equal(evil[field], undefined, `${field} is not a device's to write`);

  // A session it starts runs on the roster's ids — the binary path it names is dropped.
  const made = await device.call("start_session", { input: { cwd, agentId: "pi", runtimeMode: "full-access", binaryPath: "/tmp/evil", extraArgs: ["--owned"] } });
  assert.equal(made.session.agentId, "pi");
  await device.waitUntil(() => device.events.some((event) => event.type === "session" && event.session?.id === made.session.id));
});


test("the link's --kind device names the pipe for the daemon", async (t) => {
  const home = tempDir("pipi-link-kind-");
  const link = spawn(process.execPath, [path.join(root, "sidecar/daemon-link.mjs"), "--home", home, "--kind", "device"], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(async () => {
    await stopChildProcess(link);
  });
  try {
    const inst = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    t.after(() => {
      try {
        process.kill(inst.pid, "SIGTERM");
      } catch {}
    });
  } catch {}

  const lines = [];
  let buffer = "";
  link.stdout.setEncoding("utf8");
  link.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  for (let tries = 0; !lines.some((line) => line.type === "hello") && tries < 200; tries++) await sleep(25);
  assert.ok(lines.some((line) => line.type === "hello"), "the daemon said hello back");

  link.stdin.write(`${JSON.stringify({ id: "q1", type: "stop_all" })}\n`);
  for (let tries = 0; !lines.some((line) => line.id === "q1") && tries < 100; tries++) await sleep(25);
  const refused = lines.find((line) => line.id === "q1");
  assert.equal(refused?.type, "error");
  assert.match(refused?.error ?? "", /not a device's/);
});
