// Antigravity's deferred finalization and post-settle wakes, through the bridge
// on the scripted agent (`dev/fake-acp.mjs` with `FAKE_ACP_AGY=1`):
// - A non-daemon background command, scheduled wake, detached subagent, or
//   unread high-priority inbox wake holds the turn OPEN across `end_turn`
//   (`isStreaming: true`) while keeping the pre-wake reply visible, waiting
//   indefinitely for running tools and up to the open-reply quiet limit until
//   `usage_update` closes the wake reply.
// - A daemon (`IsDaemon: true`) settles immediately and wakes cleanly in its
//   own post-settle turn if it ever exits later.
// - Steering on agy >= 1.5.0 sends `session/prompt` without `session/cancel`
//   so running background commands survive; only explicit `abort` cancels.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");
const FAKE_ACP = path.join(__dirname, "..", "dev", "fake-acp.mjs");

// Shorten the post-`usage_update` debounce and open-reply quiet limit in tests
// so runs finish in milliseconds while still separating short debounce vs long reply waits.
const FAST_TIMINGS = {
  PIPI_ACP_DEFERRED_FINALIZE_MS: "150",
  PIPI_ACP_OPEN_REPLY_QUIET_MS: "4000",
  PIPI_ACP_SUBAGENT_POLL_MS: "100",
  PIPI_ACP_SWARM_WATCH_POLL_MS: "120",
  PIPI_ACP_WAKE_QUIET_MS: "500",
};

function startBridge(t, fakeEnv = {}, fakePath = FAKE_ACP) {
  const home = tempDir("pipi-acp-wake-");
  const agyHome = path.join(home, "agy-home");
  fs.mkdirSync(agyHome, { recursive: true });
  const acpLog = fakeEnv.FAKE_ACP_LOG || path.join(home, "fake.jsonl");
  const config = {
    cwd: home,
    agentId: "fake-agy",
    driver: "acp",
    runtimeMode: "full-access",
    customAgent: { id: "fake-agy", name: "Fake agy", command: process.execPath, args: [fakePath] },
  };
  const env = {
    ...process.env,
    PIPI_HOME: path.join(home, "pipi"),
    PI_CODING_AGENT_DIR: path.join(home, "agent"),
    ANTIGRAVITY_CLI_HOME: agyHome,
    FAKE_ACP_AGY: "1",
    FAKE_ACP_LOG: acpLog,
    ...FAST_TIMINGS,
    ...fakeEnv,
  };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify(config)], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  const records = [];
  const waits = new Map();
  let watchers = [];
  let buffer = "";
  let seq = 0;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === "response" && waits.has(record.id)) {
        waits.get(record.id)(record);
        waits.delete(record.id);
        continue;
      }
      records.push(record);
      watchers = watchers.filter((w) => !w());
    }
  });
  const send = (command) =>
    new Promise((resolve) => {
      const id = `t${++seq}`;
      waits.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    });
  const waitFor = (pred, ms = 8000, label = "condition") =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`waited ${ms}ms for ${label}: ${JSON.stringify(records.map((r) => r.type))}`)), ms);
      const check = () => {
        if (!pred()) return false;
        clearTimeout(timer);
        resolve();
        return true;
      };
      if (!check()) watchers.push(check);
    });
  /** Resolves once `count` settles have been seen in all, or rejects after `ms`. */
  const settles = (count, ms = 8000) =>
    waitFor(() => records.filter((r) => r.type === "agent_settled").length >= count, ms, `settle #${count}`);
  const write = (record) => child.stdin.write(`${JSON.stringify(record)}\n`);
  const methods = () =>
    fs
      .readFileSync(acpLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line).method);
  return { records, send, write, waitFor, settles, methods, agyHome, acpLog, prompt: (message) => send({ type: "prompt", message }) };
}

/** The records of each run, from its `agent_start` to its `agent_settled`. */
function runs(records) {
  const out = [];
  let run;
  for (const r of records) {
    if (r.type === "agent_start") out.push((run = []));
    run?.push(r);
    if (r.type === "agent_settled") run = undefined;
  }
  return out;
}
const textOf = (run) =>
  run
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta")
    .map((r) => r.assistantMessageEvent.delta)
    .join("");
const thoughtsOf = (run) =>
  run
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "thinking_delta")
    .map((r) => r.assistantMessageEvent.delta)
    .join("");
const promptOf = (run) => run.find((r) => r.type === "message_start" && r.message.role === "user")?.message.content[0].text;
const toolEnds = (run) => run.filter((r) => r.type === "tool_execution_end").map((r) => [r.toolName, r.result.content[0].text, r.isError]);
const assistantTexts = (run) =>
  run
    .filter((r) => r.type === "message_end" && r.message.role === "assistant")
    .map((r) => r.message.content.filter((b) => b.type === "text").map((b) => b.text).join(""));

test("a late update naming another ACP thread enters neither live output nor history", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_FOREIGN_UPDATE: "1" });
  await bridge.prompt("hello");
  await bridge.settles(1);
  const { data } = await bridge.send({ type: "get_messages" });
  assert.match(JSON.stringify(data.messages), /bash finished/);
  assert.doesNotMatch(JSON.stringify(data.messages), /FOREIGN REPLY/);
  assert.doesNotMatch(textOf(bridge.records), /FOREIGN REPLY/);
});

test("a non-daemon background command keeps the run open across end_turn and outlasts slow model thinking", async (t) => {
  // Model takes 600ms (> 150ms post-usage debounce) after job 1 finishes before emitting its first token.
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "400", FAKE_ACP_THINK_MS: "600" });
  assert.equal((await bridge.prompt("start a background job")).success, true);

  // Pre-wake reply is checkpointed as a visible message while the run stays streaming.
  await bridge.waitFor(
    () => bridge.records.some((r) => r.type === "message_end" && r.message.role === "assistant"),
    5000,
    "pre-wake message_end",
  );
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "run must NOT settle while background job runs");
  const { data: midState } = await bridge.send({ type: "get_state" });
  assert.equal(midState.isStreaming, true, "isStreaming stays true while waiting on background command");
  const preEnd = bridge.records.find((r) => r.type === "message_end" && r.message.role === "assistant");
  const bgCall = preEnd.message.content.find((b) => b.type === "toolCall" && b.name === "job 1");
  assert.equal(bgCall?.background, true, "open background tool stays marked running while held open");

  // `configOptions` model catalog wins over legacy `models.availableModels` when both are sent.
  const { data: catalog } = await bridge.send({ type: "get_available_models" });
  assert.ok(catalog.models.some((m) => m.id === "deepseek-v4-flash"));
  assert.ok(!catalog.models.some((m) => m.id === "legacy-agy-model"));

  // Once the background job finishes and its reply ends with usage_update, the single run settles.
  await bridge.settles(1, 10_000);
  const allRuns = runs(bridge.records);
  assert.equal(allRuns.length, 1, "pre-wake and post-wake work belong to one continuous run");
  const [run] = allRuns;
  assert.deepEqual(assistantTexts(run), ["Waiting for the job.", "Job 1 finished: all good."]);
  const assistantEnds = run.filter((r) => r.type === "message_end" && r.message.role === "assistant");
  assert.equal(assistantEnds[1]?.message.turnStart, true, "wake reply opens its own visual turn after checkpoint");
  assert.deepEqual(toolEnds(run), [["job 1", "job 1 done", false]]);
  assert.equal(run.find((r) => r.type === "tool_execution_end")?.toolCallId, bgCall.id);

  // Saved history keeps both visible replies and clears the background flag once toolEnd landed.
  const { data } = await bridge.send({ type: "get_messages" });
  const said = data.messages.filter((m) => m.role === "assistant").map((m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
  assert.deepEqual(said, ["Waiting for the job.", "Job 1 finished: all good."]);
  const firstSavedBg = data.messages.find((m) => m.role === "assistant")?.content.find((b) => b.type === "toolCall" && b.id === bgCall.id);
  assert.equal(firstSavedBg?.background, undefined, "background flag clears once toolEnd lands");
});

test("a daemon (IsDaemon: true) settles on end_turn and wakes in its own turn if it exits later", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "350", FAKE_ACP_THINK_MS: "500" });
  assert.equal((await bridge.prompt("start a background daemon")).success, true);
  // Daemons do not hold the initial turn open.
  await bridge.settles(1, 5000);
  const [firstRun] = runs(bridge.records);
  assert.equal(textOf(firstRun), "Waiting for the job.");
  const firstEnd = firstRun.find((r) => r.type === "message_end" && r.message.role === "assistant");
  const bgCall = firstEnd.message.content.find((b) => b.type === "toolCall" && b.name === "job 1");
  assert.equal(bgCall?.background, true);

  // When the daemon exits later, a post-settle wake turn opens and waits through the 500ms think gap.
  await bridge.settles(2, 8000);
  const [, wake] = runs(bridge.records);
  assert.equal(promptOf(wake), undefined, "no prompt opens a post-settle daemon wake");
  assert.equal(textOf(wake), "Job 1 finished: all good.");
  assert.deepEqual(toolEnds(wake), [["job 1", "job 1 done", false]]);

  // A subsequent prompt still runs cleanly as its own turn.
  await bridge.prompt("hello");
  await bridge.settles(3, 8000);
  assert.equal(textOf(runs(bridge.records)[2]), "I ran the tool — bash finished.");
});

test("two parallel background jobs stay in one open run and keep both wake replies visible", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "350" });
  await bridge.prompt("start a background job, twice");
  await bridge.settles(1, 10_000);
  const allRuns = runs(bridge.records);
  assert.equal(allRuns.length, 1);
  const [run] = allRuns;
  assert.deepEqual(assistantTexts(run), [
    "Waiting for the job.",
    "Job 1 finished: all good.",
    "Job 2 finished: all good.",
  ]);
  assert.deepEqual(toolEnds(run), [
    ["job 1", "job 1 done", false],
    ["job 2", "job 2 done", false],
  ]);
});

test("a scheduled wake (Run schedule) holds the run open until it fires", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "350" });
  await bridge.prompt("start a background schedule");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "message_end" && r.message.role === "assistant"));
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "schedule must hold the run open");
  await bridge.settles(1, 8000);
  const [run] = runs(bridge.records);
  assert.deepEqual(assistantTexts(run), ["Waiting for the schedule.", "Schedule fired: DONE."]);
  assert.deepEqual(toolEnds(run), [["Run schedule", "timer fired", false]]);
});

test("a long one-shot schedule settles on end_turn without holding the run open", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "60000" });
  await bridge.prompt("start a background schedule-long");
  await bridge.settles(1, 3000);
  const [run] = runs(bridge.records);
  assert.deepEqual(assistantTexts(run), ["Scheduled the overnight report."]);
  assert.equal(run.at(-1)?.aborted, false);
  assert.equal(run.some((r) => r.type === "message_end" && r.message?.stopReason === "error"), false);
  assert.equal(bridge.methods().includes("session/cancel"), false);
});

test("a recurring cron schedule held open by agy releases cleanly, avoids stall kill, and keeps follow-ups unblocked", async (t) => {
  const bridge = startBridge(t, {
    FAKE_ACP_WAKE_MS: "60000",
    PIPI_SESSION_ID: "s_cron_release",
    PIPI_ACP_TURN_SILENCE_MS: "120",
    PIPI_ACP_TURN_STALL_MS: "350",
    PIPI_ACP_DEFERRED_FINALIZE_MS: "150",
    PIPI_ACP_TRAILING_TEXT_FLUSH_MS: "80",
  });
  await bridge.prompt("start a background open-prompt-cron");
  await bridge.settles(1, 3000);
  const [firstRun] = runs(bridge.records);
  assert.deepEqual(assistantTexts(firstRun), ["Cron scheduled and running."]);
  assert.equal(firstRun.at(-1)?.aborted, false);
  assert.equal(firstRun.some((r) => r.type === "message_end" && r.message?.stopReason === "error"), false);
  assert.equal(bridge.methods().includes("session/cancel"), false, "releasing a cron prompt must not cancel the job");
  const lastWatch = bridge.records.filter((r) => r.type === "pipi_background_watch").at(-1);
  assert.equal(lastWatch?.active, true, "daemon backgroundWatch stays active while the cron tool remains open");

  // Wait past the shortened stall deadline to verify the detached prompt watcher exited without dropping the peer.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const { data: state } = await bridge.send({ type: "get_state" });
  assert.equal(state.isStreaming, false);

  // Follow-up prompts held open behind the inherited cron also release cleanly instead of stalling.
  await bridge.prompt("start a background open-prompt-followup");
  await bridge.settles(2, 3000);
  const [, secondRun] = runs(bridge.records);
  assert.deepEqual(assistantTexts(secondRun), ["Follow-up reply while cron is open."]);
  assert.equal(secondRun.at(-1)?.aborted, false);
  assert.equal(secondRun.some((r) => r.type === "message_end" && r.message?.stopReason === "error"), false);
});

test("an open cron schedule does not release while a non-daemon background job is still running", async (t) => {
  const bridge = startBridge(t, {
    FAKE_ACP_WAKE_MS: "500",
    PIPI_ACP_DEFERRED_FINALIZE_MS: "120",
  });
  await bridge.prompt("start a background open-prompt-cron-job");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "message_end" && r.message.role === "assistant"));
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "must wait for blocking job 1 before releasing");

  await bridge.settles(1, 5000);
  const [run] = runs(bridge.records);
  assert.deepEqual(assistantTexts(run), ["Cron armed; waiting on job 1.", "Job 1 complete; cron still running."]);
  assert.deepEqual(toolEnds(run), [["job 1", "job 1 done", false]]);
  assert.equal(run.at(-1)?.aborted, false);
  assert.equal(run.some((r) => r.type === "message_end" && r.message?.stopReason === "error"), false);
});

test("a detached invoke_subagent holds the run open until the child reports to the parent inbox", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "450" });
  await bridge.prompt("start a background subagent");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "message_end" && r.message.role === "assistant"));
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "active detached subagent must hold the run open");
  await bridge.settles(1, 8000);
  const [run] = runs(bridge.records);
  assert.deepEqual(assistantTexts(run), ["Subagent launched; waiting.", "Subagent finished."]);
});

test("an unread high-priority wake in the inbox holds the run open even when the tool already completed before end_turn", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "400" });
  await bridge.prompt("start a background pending-inbox");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "message_end" && r.message.role === "assistant"));
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "unread high-priority inbox wake must hold the run open");
  await bridge.settles(1, 8000);
  const [run] = runs(bridge.records);
  assert.deepEqual(assistantTexts(run), ["Waiting for the job.", "Mix finished."]);
});

test("multi-step reactive wake streams as one continuous live run with isStreaming true", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "350" });
  await bridge.prompt("start a background multistep job");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "tool_execution_end"));
  const { data: midState } = await bridge.send({ type: "get_state" });
  assert.equal(midState.isStreaming, true, "bridge reports isStreaming=true throughout multi-step wake");

  await bridge.settles(1, 10_000);
  const allRuns = runs(bridge.records);
  assert.equal(allRuns.length, 1, "initial prompt and all 3 wake steps stream inside a single continuous run");
  const [run] = allRuns;
  assert.deepEqual(assistantTexts(run), ["Waiting for the job.", "Multi-step wake complete."]);
  assert.equal(thoughtsOf(run), "Thinking about: start a background multistep jobStep 1 back.Step 2 back.");
  assert.deepEqual(toolEnds(run), [
    ["job 1", "job 1 done", false],
    ["edit", "edited app.ts", false],
    ["bash", "clean", false],
  ]);
});

test("steering a held-open background run preserves the command without session/cancel, while Stop (abort) cancels it", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "500" });
  await bridge.prompt("start a background job");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "message_end" && r.message.role === "assistant"));
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0);

  // Steering while held open sends the new prompt WITHOUT session/cancel, so the
  // background command keeps running and completes in the same overall run.
  const steered = await bridge.prompt("hello");
  assert.equal(steered.data?.disposition, "queued");
  await bridge.settles(1, 8000);
  assert.equal(bridge.methods().includes("session/cancel"), false, "steering a held-open run must not cancel running commands");
  const allText = runs(bridge.records).map(textOf).join("\n");
  assert.ok(allText.includes("I ran the tool — bash finished."), "steered prompt reply must land");
  assert.ok(allText.includes("Job 1 finished: all good."), "preserved background job wake must still complete");

  // Explicit Stop (abort) on a held-open run DOES send session/cancel and settles immediately as aborted.
  const stopBridge = startBridge(t, { FAKE_ACP_WAKE_MS: "60000" });
  await stopBridge.prompt("start a background job");
  await stopBridge.waitFor(() => stopBridge.records.some((r) => r.type === "message_end" && r.message.role === "assistant"));
  assert.equal(stopBridge.records.filter((r) => r.type === "agent_settled").length, 0);
  await stopBridge.send({ type: "abort" });
  await stopBridge.settles(1, 8000);
  assert.equal(stopBridge.methods().includes("session/cancel"), true, "Stop must send session/cancel to end background commands");
  assert.equal(stopBridge.records.filter((r) => r.type === "agent_settled").at(-1)?.aborted, true);
});

test("steering a live in-flight prompt on agy >= 1.5.0 sends session/prompt without session/cancel", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_TICK_MS: "50" });
  await bridge.prompt("tick for me");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "thinking_delta"));

  const steered = await bridge.prompt("hello");
  assert.equal(steered.data?.disposition, "queued");
  await bridge.settles(1, 8000);
  assert.equal(bridge.methods().includes("session/cancel"), false, "live prompt-steering on agy >= 1.5.0 must not send session/cancel");
  assert.ok(textOf(runs(bridge.records)[0]).includes("I ran the tool — bash finished."));
});

test("an agy process exiting while a turn is held open fails the run cleanly instead of hanging", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "250" });
  await bridge.prompt("start a background crash");
  await bridge.settles(1, 8000);
  const [run] = runs(bridge.records);
  const errEnd = run.find((r) => r.type === "message_end" && r.message.role === "assistant" && r.message.stopReason === "error");
  assert.ok(errEnd, "peer exit during deferred wait must end the turn with an error");
});

test("what still arrives ahead of a prompt's echo is kept out of its answer", async (t) => {
  // agy can still hold a daemon wake's frames and flush them when the next prompt lands.
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "100", FAKE_ACP_HOLD: "1" });
  await bridge.prompt("start a background daemon");
  await bridge.settles(1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await bridge.prompt("hello");
  await bridge.settles(2);
  const next = runs(bridge.records)[1];
  const assistantEnds = next.filter((r) => r.type === "message_end" && r.message.role === "assistant");
  const ends = assistantEnds.map((r) => r.message.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
  assert.deepEqual(ends, ["Job 1 finished: all good.", "I ran the tool — bash finished."]);
  assert.equal(assistantEnds[0].message.turnStart, undefined);
  assert.equal(assistantEnds[1].message.turnStart, true, "reply after split begins a new visual turn");
  const assistantStarts = next.filter((r) => r.type === "message_start" && r.message.role === "assistant");
  assert.equal(assistantStarts[1]?.message.turnStart, true);
  assert.deepEqual(toolEnds(next)[0], ["job 1", "job 1 done", false], "the job keeps its name");
});

test("switching back to a saved session strips stale background flags", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "60000" });
  await bridge.prompt("start a background daemon");
  await bridge.settles(1);
  const { data: state } = await bridge.send({ type: "get_state" });
  assert.ok(state.sessionFile);
  await bridge.send({ type: "new_session" });
  await bridge.send({ type: "switch_session", sessionPath: state.sessionFile });
  const { data } = await bridge.send({ type: "get_messages" });
  const call = data.messages.find((m) => m.role === "assistant")?.content.find((b) => b.type === "toolCall");
  assert.equal(call?.name, "job 1");
  assert.equal(call?.background, undefined);
});

test("an interaction_ question reaches the user as a single-question form, and the picked answer goes back", async (t) => {
  const bridge = startBridge(t, {});
  await bridge.prompt("ask me something");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "extension_ui_request"));
  const req = bridge.records.find((r) => r.type === "extension_ui_request");
  assert.equal(req.method, "form", "an interaction_ id is normalized to a question form, never an auto-approval");
  assert.equal(req.fields.length, 1);
  assert.deepEqual(
    req.fields[0].options.map((o) => [o.value, o.label]),
    [
      ["opt_a", "Option A"],
      ["opt_b", "Option B"],
    ],
  );
  bridge.write({ type: "extension_ui_response", id: req.id, answers: { answer: "opt_b" } });
  await bridge.settles(1);
  const [run] = runs(bridge.records);
  assert.equal(textOf(run), "You picked opt_b.", "the picked option's own id is what the agent gets");
});

test("Antigravity form answers retain wire ids and a steer waits for the answer and turn to finish", async (t) => {
  const bridge = startBridge(t);
  await bridge.prompt("ask form");
  await bridge.waitFor(() => bridge.records.some((r) => r.method === "form"), 8000, "question form");
  const form = bridge.records.find((r) => r.method === "form");
  assert.deepEqual(form.fields.map((field) => [field.id, field.kind, field.other?.id]), [
    ["q1", "choice", "q1_other"], ["q2", "multiChoice", "q2_other"],
  ]);
  assert.equal(form.fields[0].label, "Which fruit should we use?");
  assert.deepEqual(form.fields[0].options[1], { value: "2", label: "Pear" });
  const init = JSON.parse(fs.readFileSync(bridge.acpLog, "utf8").split("\n")[0]);
  assert.deepEqual(init.params.clientCapabilities.elicitation, { form: {} });
  assert.deepEqual(init.params.capabilities.elicitation, { form: {} });

  const steer = await bridge.send({ type: "steer", message: "then run the next prompt" });
  assert.equal(steer.data.disposition, "queued");
  const { data: state } = await bridge.send({ type: "get_state" });
  assert.equal(state.isStreaming, true);
  assert.equal(bridge.methods().filter((method) => method === "session/prompt").length, 1);

  const answers = { q1_other: "Mango", q2: ["2", "1"], q2_other: "Granola", unasked: "ignore this key" };
  bridge.write({ type: "extension_ui_response", id: form.id, answers });
  await bridge.settles(1);
  const [first, next] = runs(bridge.records);
  assert.match(textOf(first), /Form response: \{"action":"accept","content":\{"q1_other":"Mango","q2":\["2","1"\],"q2_other":"Granola"\}\}/);
  assert.ok(next.some((r) => r.type === "message_end" && r.message?.role === "user" && r.message.content[0].text === "then run the next prompt"));
  assert.equal(bridge.methods().includes("session/cancel"), false);
});

test("declining or withdrawing a form dismisses it and resolves its ACP request", async (t) => {
  const bridge = startBridge(t);
  await bridge.prompt("ask form");
  await bridge.waitFor(() => bridge.records.some((r) => r.method === "form"));
  const first = bridge.records.find((r) => r.method === "form");
  bridge.write({ type: "extension_ui_response", id: first.id, declined: true });
  await bridge.settles(1);
  assert.ok(bridge.records.some((r) => r.method === "dismiss" && r.id === first.id));
  assert.match(textOf(runs(bridge.records)[0]), /Form response: \{"action":"decline"\}/);

  await bridge.prompt("ask form withdraw");
  await bridge.settles(2);
  const last = bridge.records.findLast((r) => r.method === "form");
  assert.notEqual(last.id, first.id);
  assert.ok(bridge.records.some((r) => r.method === "dismiss" && r.id === last.id));
  assert.match(textOf(runs(bridge.records)[1]), /Form response: \{"action":"cancel"\}/);
});

test("changing sessions on Antigravity never sends session/close to tear down the worker", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "60000" });
  await bridge.prompt("start a background daemon");
  await bridge.settles(1);

  await bridge.send({ type: "new_session" });
  await bridge.send({ type: "get_available_models" });
  await bridge.prompt("hello");
  await bridge.settles(2);

  const methods = bridge.methods();
  assert.ok(methods.filter((m) => m === "session/new").length >= 2);
  assert.equal(methods.includes("session/close"), false, "agy session worker must not receive session/close");
});

test("new_session mid-turn settles the interrupted turn as aborted and saves the aborted record to disk", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_TICK_MS: "40" });
  void bridge.prompt("tick for me");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "thinking_delta"));
  const { data: stateBefore } = await bridge.send({ type: "get_state" });
  assert.ok(stateBefore.sessionFile);

  await bridge.send({ type: "new_session" });

  const abortedEnd = bridge.records.find(
    (r) => r.type === "message_end" && r.message?.role === "assistant" && r.message.stopReason === "aborted",
  );
  assert.ok(abortedEnd, "interrupted turn must emit message_end with stopReason=aborted");
  const settled = bridge.records.find((r) => r.type === "agent_settled");
  assert.equal(settled?.aborted, true, "interrupted turn must emit agent_settled(aborted=true)");

  const savedMsgs = fs
    .readFileSync(stateBefore.sessionFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message);
  assert.ok(
    savedMsgs.some((m) => m.role === "assistant" && m.stopReason === "aborted"),
    "outgoing session file must persist the aborted assistant record",
  );
});

test("Run swarm_wait holds the run open across end_turn with no reply text until the swarm wakes", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "450", PIPI_SESSION_ID: "s_swarm_wait" });
  assert.equal((await bridge.prompt("start a background swarm-wait")).success, true);

  await bridge.waitFor(
    () => bridge.records.some((r) => r.type === "pipi_background_watch" && r.active === true),
    5000,
    "pipi_background_watch active while parked in swarm_wait",
  );
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "swarm_wait must hold the run open");
  const { data: midState } = await bridge.send({ type: "get_state" });
  assert.equal(midState.isStreaming, true, "isStreaming stays true while waiting on swarm_wait");

  await bridge.settles(1, 8000);
  const allRuns = runs(bridge.records);
  assert.equal(allRuns.length, 1, "swarm_wait and its wake reply belong to one continuous run");
  assert.deepEqual(assistantTexts(allRuns[0]), ["Swarm finished: all tests green."]);
  const lastWatch = bridge.records.filter((r) => r.type === "pipi_background_watch").at(-1);
  assert.equal(lastWatch?.active, false, "background watch clears once the swarm run settles");
});

test("chained swarm_wait wakes keep one continuous run open until a non-wait reply finishes", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "350" });
  await bridge.prompt("start a background swarm-wait chain");

  await bridge.waitFor(() => bridge.records.some((r) => r.type === "tool_execution_end" && r.toolName === "Run read_board"));
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "second swarm_wait must keep the run open");

  await bridge.settles(1, 8000);
  const allRuns = runs(bridge.records);
  assert.equal(allRuns.length, 1);
  assert.deepEqual(assistantTexts(allRuns[0]), ["Swarm chain finished: verified."]);
});

test("swarm_wait followed immediately by a reply in the same turn settles without hanging", async (t) => {
  const bridge = startBridge(t, {});
  await bridge.prompt("start a background swarm-immediate");
  await bridge.settles(1, 5000);
  const allRuns = runs(bridge.records);
  assert.equal(allRuns.length, 1);
  assert.deepEqual(assistantTexts(allRuns[0]), ["Board already updated."]);
});

test("swarm_wait settles once every swarm worker on disk is killed", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "350" });
  await bridge.prompt("start a background swarm-killed");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "tool_execution_end" && r.toolName === "Run swarm_wait"));
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "run stays open while worker is alive");
  await bridge.settles(1, 8000);
  assert.equal(runs(bridge.records).length, 1);
});

test("steering during swarm_wait preserves the swarm without session/cancel, while Stop cancels it", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "60000" });
  await bridge.prompt("start a background swarm-wait never");
  await bridge.waitFor(() => bridge.records.some((r) => r.type === "tool_execution_end" && r.toolName === "Run swarm_wait"));
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0);

  const steered = await bridge.prompt("hello");
  assert.equal(steered.data?.disposition, "queued");
  await bridge.settles(1, 8000);
  assert.equal(bridge.methods().includes("session/cancel"), false, "steering during swarm_wait must not send session/cancel");
  assert.ok(runs(bridge.records).map(textOf).join("\n").includes("I ran the tool — bash finished."));

  const stopBridge = startBridge(t, { FAKE_ACP_WAKE_MS: "60000" });
  await stopBridge.prompt("start a background swarm-wait never");
  await stopBridge.waitFor(() => stopBridge.records.some((r) => r.type === "tool_execution_end" && r.toolName === "Run swarm_wait"));
  await stopBridge.send({ type: "abort" });
  await stopBridge.settles(1, 8000);
  assert.equal(stopBridge.methods().includes("session/cancel"), true, "Stop during swarm_wait must send session/cancel");
  assert.equal(stopBridge.records.filter((r) => r.type === "agent_settled").at(-1)?.aborted, true);
});

test("reply-and-park swarm turn settles cleanly while keeping daemon backgroundWatch alive until workers park", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "450", PIPI_SESSION_ID: "s_swarm_async" });
  await bridge.prompt("start a background swarm-async");
  await bridge.settles(1, 5000);
  assert.deepEqual(assistantTexts(runs(bridge.records)[0]), ["Swarm started."]);

  const watchesAfterSettle = bridge.records.filter((r) => r.type === "pipi_background_watch");
  assert.equal(watchesAfterSettle.at(-1)?.active, true, "daemon backgroundWatch stays active while swarm worker is working");

  await bridge.waitFor(
    () => bridge.records.filter((r) => r.type === "pipi_background_watch").at(-1)?.active === false,
    5000,
    "backgroundWatch releases once active swarm worker parks (ignoring passive monitor)",
  );
});

test("reloading an Antigravity session backfills replies finished while disconnected without duplicating", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "60000" });
  await bridge.prompt("start a background swarm-async");
  await bridge.settles(1, 5000);
  const { data: state } = await bridge.send({ type: "get_state" });
  assert.ok(state.sessionFile);

  const header = JSON.parse(fs.readFileSync(state.sessionFile, "utf8").split("\n")[0]);
  const nativeId = header.nativeThreadId;
  assert.ok(nativeId);

  // Simulate Antigravity finishing a final swarm summary in transcript_full.jsonl
  // while pipi's bridge was detached/restarted.
  const logsDir = path.join(bridge.agyHome, "brain", nativeId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const t0 = new Date(Date.now() - 5000).toISOString();
  const t1 = new Date(Date.now() + 5000).toISOString();
  fs.writeFileSync(
    path.join(logsDir, "transcript_full.jsonl"),
    [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: t0, content: "<USER_REQUEST>\nstart a background swarm-async\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: t0, content: "Swarm started." }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: t1, tool_calls: [{ name: "read_board" }] }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: t1, thinking: "Wrapping up.", content: "Swarm completed while disconnected: all 53 tests pass." }),
    ].join("\n") + "\n",
  );

  await bridge.send({ type: "new_session" });
  await bridge.send({ type: "switch_session", sessionPath: state.sessionFile });
  const { data: firstLoad } = await bridge.send({ type: "get_messages" });
  const firstTexts = firstLoad.messages
    .filter((m) => m.role === "assistant")
    .map((m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
  assert.deepEqual(firstTexts, ["Swarm started.", "Swarm completed while disconnected: all 53 tests pass."]);

  // Reloading a second time must be idempotent (no duplicated backfill).
  await bridge.send({ type: "new_session" });
  await bridge.send({ type: "switch_session", sessionPath: state.sessionFile });
  const { data: secondLoad } = await bridge.send({ type: "get_messages" });
  const secondTexts = secondLoad.messages
    .filter((m) => m.role === "assistant")
    .map((m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
  assert.deepEqual(secondTexts, ["Swarm started.", "Swarm completed while disconnected: all 53 tests pass."]);
});

test("ask_question chat fallback closes cleanly without leaking backgroundWatch or opening a hanging wake turn", async (t) => {
  const bridge = startBridge(t, { PIPI_SESSION_ID: "s_ask_chat" });
  await bridge.prompt("ask chat");
  await bridge.settles(1, 5000);
  const { data: msgs } = await bridge.send({ type: "get_messages" });
  const assistant = msgs.messages.find((m) => m.role === "assistant");
  const askCall = assistant?.content.find((b) => b.type === "toolCall");
  assert.equal(askCall?.name, "Run ask_question");
  assert.equal(askCall?.background, undefined, "chat-fallback ask_question must not be marked background");
  const watches = bridge.records.filter((r) => r.type === "pipi_background_watch");
  assert.notEqual(watches.at(-1)?.active, true, "chat-fallback ask_question must not pin backgroundWatch active");
  // Wait past the late failed tool_call_update (60ms) and confirm it does not open a hanging wake turn.
  await new Promise((r) => setTimeout(r, 250));
  const { data: state } = await bridge.send({ type: "get_state" });
  assert.equal(state.isStreaming, false, "late ask_question tool_call_update must not open a hanging wake turn");
  assert.equal(bridge.records.filter((r) => r.type === "agent_start").length, 1);
});

test("ask_question chat fallback during a post-settle wake settles instead of hanging waitAcpDeferred", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "150", PIPI_ACP_DEFERRED_FINALIZE_MS: "150" });
  await bridge.prompt("background ask-chat");
  await bridge.settles(1, 5000);
  const [run] = runs(bridge.records);
  assert.deepEqual(assistantTexts(run), ["Waiting for the job.", "\nContinue?\n- [1] Yes\n- [2] No\n"]);
  const { data: state } = await bridge.send({ type: "get_state" });
  assert.equal(state.isStreaming, false);
});

test("parseAcpForm accepts multi-select array items combining type string with anyOf", async () => {
  const { parseAcpForm } = await import("./acp-form.mjs");
  const fields = parseAcpForm(
    {
      type: "object",
      properties: {
        q1: {
          type: "array",
          title: "Pick sizes",
          items: {
            type: "string",
            anyOf: [
              { const: "1", title: "small" },
              { const: "2", title: "medium" },
            ],
          },
        },
        q1_other: { type: "string", title: "Other" },
      },
    },
    { antigravity: true },
  );
  assert.ok(fields && fields.length === 1);
  assert.equal(fields[0].kind, "multiChoice");
  assert.deepEqual(fields[0].options, [
    { value: "1", label: "small", description: undefined },
    { value: "2", label: "medium", description: undefined },
  ]);
  assert.equal(fields[0].other?.id, "q1_other");
});

test("Antigravity session/new sends run_workflow disabledTools _meta only on 1.4.2–1.4.5 and omits _meta on >= 1.4.6", async (t) => {
  const readSessionNew = (acpLog) =>
    fs
      .readFileSync(acpLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.method === "session/new");

  for (const version of ["1.4.2", "1.4.5"]) {
    const bridge = startBridge(t, { FAKE_ACP_VERSION: version });
    await bridge.send({ type: "get_available_models" });
    const req = readSessionNew(bridge.acpLog);
    assert.ok(req, `expected session/new for ${version}`);
    assert.deepEqual(req.params._meta, { antigravity: { disabledTools: ["run_workflow"] } });
  }

  for (const version of ["1.4.6", "1.5.14"]) {
    const bridge = startBridge(t, { FAKE_ACP_VERSION: version });
    await bridge.send({ type: "get_available_models" });
    const req = readSessionNew(bridge.acpLog);
    assert.ok(req, `expected session/new for ${version}`);
    assert.equal("_meta" in req.params, false, `expected no _meta on Antigravity ${version}`);
  }
});

test("Antigravity trailing prose checkpoints immediately on usage_update even while session/prompt stays open", async (t) => {
  const bridge = startBridge(t, { FAKE_ACP_WAKE_MS: "1200", PIPI_ACP_DEFERRED_FINALIZE_MS: "100" });
  await bridge.prompt("background open-prompt");
  // The pre-wake reply must flush as a completed assistant message immediately
  // on `usage_update` — before the 1200ms background job settles `session/prompt`.
  await bridge.waitFor(
    () =>
      bridge.records.some(
        (r) =>
          r.type === "message_end" &&
          r.message?.role === "assistant" &&
          r.message.content?.some((b) => b.type === "text" && b.text.includes("Running checks")),
      ),
    900,
  );
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "run remains open while background job runs");

  await bridge.settles(1, 5000);
  const [run] = runs(bridge.records);
  assert.deepEqual(assistantTexts(run), ["Running checks, waiting on background job.", "Checks finished and fixed."]);
});

test("Antigravity trailing-text fallback timer flushes completed prose even without bridge-tracked background tools", async (t) => {
  const bridge = startBridge(t, {
    FAKE_ACP_WAKE_MS: "1200",
    PIPI_ACP_TRAILING_TEXT_FLUSH_MS: "150",
    PIPI_ACP_DEFERRED_FINALIZE_MS: "100",
  });
  await bridge.prompt("background open-prompt-quiet");
  // Even when `hasAcpDeferredWork` is false, the 150ms fallback timer must survive
  // `bumpAcpDeferred()` and flush the completed prose before the 1200ms prompt resolves.
  await bridge.waitFor(
    () =>
      bridge.records.some(
        (r) =>
          r.type === "message_end" &&
          r.message?.role === "assistant" &&
          r.message.content?.some((b) => b.type === "text" && b.text.includes("First reply while prompt stays open.")),
      ),
    900,
  );
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "run stays open until session/prompt resolves");

  await bridge.settles(1, 5000);
  const [run] = runs(bridge.records);
  assert.deepEqual(assistantTexts(run), ["First reply while prompt stays open.", "Second reply before end_turn."]);
});


test("oversized ACP payloads are trimmed from live memory after every round while full disk history survives a rewrite", async (t) => {
  const home = tempDir("pipi-acp-memory-");
  const fake = path.join(home, "large-acp.mjs");
  const big = "Z".repeat(110_000);
  fs.writeFileSync(
    fake,
    `const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const big = "Z".repeat(110000);
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} }, agentInfo: { name: "large-acp", version: "1" } } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] } } });
    } else if (msg.method === "session/prompt") {
      const id = "tool-" + msg.id;
      const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } });
      update({ sessionUpdate: "tool_call", toolCallId: id, title: "write_file", kind: "write", status: "in_progress", rawInput: { path: "big.txt", content: big } });
      update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: big } }] });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      update({ sessionUpdate: "usage_update", used: 1000, size: 2000 });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, {}, fake);
  const imageData = "I".repeat(90_000);
  for (let round = 0; round < 3; round++) {
    await bridge.send({ type: "prompt", message: `big round ${round}`, ...(round === 0 ? { images: [{ type: "image", data: imageData, mimeType: "image/png" }] } : {}) });
    await bridge.settles(round + 1, 8000);
  }
  await new Promise((resolve) => setTimeout(resolve, 150));

  const snapshot = await bridge.send({ type: "get_messages" });
  const wire = JSON.stringify(snapshot.data.messages);
  assert.equal(wire.includes(big), false, "a full oversized payload stayed referenced by live history");
  assert.equal((wire.match(/trimmed in memory/g) || []).length >= 3, true, "large tool inputs/outputs were not bounded in memory");
  const image = snapshot.data.messages.find((m) => m.role === "user")?.content?.find((b) => b.type === "image");
  assert.equal(image?.data, undefined, "oversized prompt image stayed inline in memory");
  assert.ok(image?.cachePath && fs.existsSync(image.cachePath), "trimmed prompt image lost its cache file");

  const file = bridge.records.find((r) => r.type === "pipi_session_file")?.file;
  assert.ok(file, "bridge did not report its session file");
  assert.equal(fs.readFileSync(file, "utf8").includes(big), true, "full tool payload missing from disk before rewrite");
  await bridge.send({ type: "set_session_name", name: "memory rewrite" });
  const rewritten = fs.readFileSync(file, "utf8");
  assert.equal(rewritten.includes(big), true, "streaming rewrite dropped the full oversized tool payload");
  assert.equal(rewritten.includes(imageData), false, "streaming rewrite resurrected an inline copy of the new image");
  assert.equal(rewritten.includes(image.cachePath), true, "streaming rewrite dropped the image cachePath");
});
