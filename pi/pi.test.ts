import { expect, test } from "nsh/test";
import { estimateUserBubbleMetrics, hardBreakLines, roughUserLines, USER_FOLD_LINES, USER_PREFOLD_LINES } from "../lib/user-lines";
import { type Exit, PiClient, type Transport } from "./client";
import { DaemonClient } from "./daemon";
import { createLineSplitter } from "./jsonl";
import { sessionTitle } from "./sessions";
import { firstVisualRowDiff, type Row, rowsMutationHint, sameVisualRows, stripRunawayProtocolShell, stripSilentProtocol, Transcript, toolSummary, visibleEditVersions, withoutPreamble, withoutImageNotes, pipiEvents, pippiDeliveries } from "./transcript";
import { type ActivityRow, buildDisplayRows, classifyTool, describeActivity, describeToolCall, describeToolsSummary, DisplayProjector, displayRowIds, displayRowsChangeIndex, elapsedSeconds, extractDiffStats, spokenDuration, stableDisplayRows, type TurnHeaderRow } from "./turns";


test("session titles unwrap delegated-task envelopes into readable words", () => {
  const firstMessage = '<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\nFix the sidebar title\n</pipi-message>';
  expect(sessionTitle({ firstMessage })).toBe("Fix the sidebar title");
  expect(sessionTitle({ firstMessage: "Please refactor the sidebar" })).toBe("Please refactor the sidebar");
});

test("splits records on LF only, across chunks, keeping U+2028", () => {
  const lines: string[] = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  splitter.push('{"a":"x\u2028y"}\r\n{"b"');
  splitter.push(':1}\n\n{"c":2}');
  expect(lines).toEqual(['{"a":"x\u2028y"}', '{"b":1}']);
  splitter.push("\n");
  expect(lines).toHaveLength(3);
});

function pipe() {
  const written: string[] = [];
  let out: (chunk: string) => void = () => undefined;
  let exit: (e: { code: number }) => void = () => undefined;
  const transport: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (out = handler),
    onStderr: () => undefined,
    onExit: (handler) => void (exit = handler),
    end: () => undefined,
    kill: () => undefined,
  };
  return { transport, written, say: (record: object) => out(`${JSON.stringify(record)}\n`), sayChunk: (chunk: string) => out(chunk), die: () => exit({ code: 1 }) };
}

test("correlates responses by id, out of order, and rejects failures", async () => {
  const { transport, written, say, die } = pipe();
  const events: string[] = [];
  const client = new PiClient(transport, { onEvent: (event) => events.push(event.type), onUiRequest: () => undefined, onExit: () => undefined });
  const state = client.request("get_state");
  const model = client.request("set_model", { provider: "x", modelId: "y" });
  const ids = written.map((line) => JSON.parse(line).id);
  say({ type: "agent_start" });
  say({ id: ids[1], type: "response", command: "set_model", success: false, error: "Model not found: x/y" });
  say({ id: ids[0], type: "response", command: "get_state", success: true, data: { sessionId: "s" } });
  expect((await state).sessionId).toBe("s");
  await expect(model).rejects.toThrow("Model not found");
  expect(events).toEqual(["agent_start"]);
  const pending = client.request("get_messages");
  die();
  await expect(pending).rejects.toThrow("exited");
});

test("an id-less refusal of an unknown command settles the oldest request for it instead of hanging", async () => {
  const { transport, written, say } = pipe();
  const client = new PiClient(transport, { onEvent: () => undefined, onUiRequest: () => undefined, onExit: () => undefined });
  const levels = client.request("get_available_thinking_levels");
  const state = client.request("get_state");
  const id = JSON.parse(written[1]).id;
  say({ type: "response", command: "get_available_thinking_levels", success: false, error: "Unknown command: get_available_thinking_levels" });
  say({ id, type: "response", command: "get_state", success: true, data: { sessionId: "s" } });
  await expect(levels).rejects.toThrow("Unknown command");
  expect((await state).sessionId).toBe("s");
});

test("a response hook lands before events that share its stdout chunk", async () => {
  const { transport, written, sayChunk } = pipe();
  const order: string[] = [];
  const client = new PiClient(transport, {
    onEvent: () => order.push("event"),
    onResponse: () => order.push("response"),
    onUiRequest: () => undefined,
    onExit: () => undefined,
  });
  const state = client.request("get_state");
  const id = JSON.parse(written[0]).id;
  sayChunk(
    `${JSON.stringify({ id, type: "response", command: "get_state", success: true, data: { sessionId: "s" } })}\n${JSON.stringify({ type: "agent_start" })}\n`,
  );
  expect(order).toEqual(["response", "event"]);
  expect((await state).sessionId).toBe("s");
});

test("rebuilds a streamed turn into rows and joins tool results to their calls", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  t.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_delta", contentIndex: 0, delta: "hm" });
  update({ type: "toolcall_start", contentIndex: 1, id: "c1", toolName: "read" });
  update({ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"src/a' });
  let rows = t.rows();
  expect(rows.map((row) => row.kind)).toEqual(["user", "thinking", "tool"]);
  expect(rows[2]).toMatchObject({ status: "call", args: { path: "src/a" } });
  t.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "src/a.ts" } });
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  rows = t.rows();
  expect(rows[2]).toMatchObject({ status: "done", output: "ok", args: { path: "src/a.ts" } });
  expect(rows).toHaveLength(3);
});

test("a wire toolCallId an engine reuses across turns lands each call in its own row", () => {
  // Codex's `item_0`, ACP's `"0"` — some engines name every turn's first call
  // the same. The second occurrence must not write over the first's row in
  // place: each lands at the end, and its events keep finding it there.
  const play = (t: Transcript, prompt: string, name: string, args: Record<string, unknown>, out: string, at: number) => {
    const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
    const call = { type: "toolCall", id: "item_0", name, arguments: args };
    t.apply({ type: "message_start", message: { role: "user", content: prompt, timestamp: at } });
    t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
    update({ type: "toolcall_start", contentIndex: 0, id: "item_0", toolName: name });
    update({ type: "toolcall_end", contentIndex: 0, toolCall: call });
    t.apply({ type: "tool_execution_start", toolCallId: "item_0", toolName: name, args });
    t.apply({ type: "tool_execution_end", toolCallId: "item_0", toolName: name, result: { content: [{ type: "text", text: out }] }, isError: false });
    t.apply({ type: "message_end", message: { role: "toolResult", toolCallId: "item_0", toolName: name, content: [{ type: "text", text: out }], isError: false, timestamp: at + 1 } as never });
    t.apply({ type: "message_end", message: { role: "assistant", content: [call], stopReason: "toolUse", timestamp: at + 2 } as never });
    t.apply({ type: "agent_settled" });
  };
  const live = new Transcript();
  play(live, "one", "read", { path: "a.ts" }, "out a", 1);
  play(live, "two", "bash", { command: "ls" }, "out b", 10);
  const tools = live.rows().filter((row) => row.kind === "tool");
  expect(tools).toMatchObject([
    { id: "item_0", name: "read", args: { path: "a.ts" }, status: "done", output: "out a" },
    { name: "bash", args: { command: "ls" }, status: "done", output: "out b" },
  ]);
  expect(tools[1].id).not.toBe("item_0");
  expect(live.rows().map((row) => row.kind)).toEqual(["user", "tool", "user", "tool"]);

  // Reloaded from the file the same events persisted: each call again its own row.
  const call = (name: string, args: object, at: number) => ({ role: "assistant", content: [{ type: "toolCall", id: "item_0", name, arguments: args }], stopReason: "toolUse", timestamp: at }) as never;
  const result = (name: string, out: string, at: number) => ({ role: "toolResult", toolCallId: "item_0", toolName: name, content: [{ type: "text", text: out }], isError: false, timestamp: at }) as never;
  const fresh = new Transcript();
  fresh.load([
    { role: "user", content: "one", timestamp: 1 } as never,
    result("read", "out a", 2),
    call("read", { path: "a.ts" }, 3),
    { role: "user", content: "two", timestamp: 10 } as never,
    result("bash", "out b", 11),
    call("bash", { command: "ls" }, 12),
  ]);
  expect(fresh.rows().filter((row) => row.kind === "tool")).toMatchObject([
    { id: "item_0", name: "read", status: "done", output: "out a" },
    { name: "bash", status: "done", output: "out b" },
  ]);

  // Two same-id calls in one turn, both results read ahead of the message that
  // holds their blocks: they join their calls in the order the calls ran.
  const twin = new Transcript();
  twin.load([
    { role: "user", content: "both", timestamp: 1 } as never,
    result("read", "out a", 2),
    result("bash", "out b", 3),
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "item_0", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "item_0", name: "bash", arguments: { command: "ls" } },
      ],
      stopReason: "toolUse",
      timestamp: 4,
    } as never,
  ]);
  expect(twin.rows().filter((row) => row.kind === "tool")).toMatchObject([
    { id: "item_0", name: "read", status: "done", output: "out a" },
    { name: "bash", status: "done", output: "out b" },
  ]);
});

test("a turn's process folds once, when its answer is known, and prose never changes place before", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const shown = () => buildDisplayRows(t.rows(), true).map((row) => row.kind);
  const assistant = (content: object[]) => ({ role: "assistant", content, timestamp: 1 }) as never;
  t.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });

  // A message of prose and two calls: the prose is part of the process, the calls one row.
  t.apply({ type: "message_start", message: assistant([]) });
  update({ type: "text_start", contentIndex: 0 });
  expect(shown()).toEqual(["time", "user", "turn"]); // prose with nothing to read yet takes no row
  update({ type: "text_delta", contentIndex: 0, delta: "Looking." });
  expect(shown()).toEqual(["time", "user", "turn", "text"]);
  update({ type: "toolcall_start", contentIndex: 1, id: "c1", toolName: "read" });
  update({ type: "toolcall_start", contentIndex: 2, id: "c2", toolName: "bash" });
  // Calls the model has only begun to write have nothing to say yet: their row waits for what they are for.
  expect(shown()).toEqual(["time", "user", "turn", "text"]);
  update({ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"a.ts"}' });
  expect(shown()).toEqual(["time", "user", "turn", "text", "activity"]);
  const calls = [
    { type: "toolCall", id: "c1", name: "read", arguments: {} },
    { type: "toolCall", id: "c2", name: "bash", arguments: {} },
  ];
  t.apply({ type: "message_end", message: assistant([{ type: "text", text: "Looking." }, ...calls]) });
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false });
  t.apply({ type: "tool_execution_end", toolCallId: "c2", toolName: "bash", result: { content: [] }, isError: false });

  // The last message streams where the earlier prose did; the process stays open under it.
  t.apply({ type: "message_start", message: assistant([]) });
  update({ type: "text_delta", contentIndex: 0, delta: "Done" });
  expect(shown()).toEqual(["time", "user", "turn", "text", "activity", "text"]);
  expect(buildDisplayRows(t.rows(), true)[2]).toMatchObject({ kind: "turn", running: true, open: true });

  // It ends having called nothing: it is the answer, and the process folds under the header.
  t.apply({ type: "message_end", message: assistant([{ type: "text", text: "Done." }]) });
  const rows = buildDisplayRows(t.rows(), true);
  expect(rows.map((row) => row.kind)).toEqual(["time", "user", "turn", "text"]);
  expect(rows[2]).toMatchObject({ kind: "turn", running: false, open: false, hasDetails: true });
  expect(rows[3]).toMatchObject({ kind: "text", text: "Done.", final: true });
  // The reader's toggle shows it again, in order.
  expect(buildDisplayRows(t.rows(), false, { chosen: () => true }).map((row) => row.kind)).toEqual(["time", "user", "turn", "text", "activity", "text"]);
});

test("a turn held in one message (the bridge's play of ACP harnesses) marks its answer final, live and on reload", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  // One assistant message holding the whole turn: reasoning, commentary and a
  // call, then the answer — how external agents arrive over `get_messages` too.
  const merged = (answer: string) =>
    ({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Let me look." },
        { type: "text", text: "Checking first." },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
        { type: "thinking", thinking: "Found it." },
        { type: "text", text: answer },
      ],
      stopReason: "stop",
      timestamp: 2,
    }) as never;

  // Live: the process stays open while the turn works; once the message ends,
  // the prose after its last step is the answer and the process folds.
  t.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_end", contentIndex: 0, content: "Let me look." });
  update({ type: "text_start", contentIndex: 1 });
  update({ type: "text_end", contentIndex: 1, content: "Checking first." });
  update({ type: "toolcall_start", contentIndex: 2, id: "c1", toolName: "read" });
  update({ type: "toolcall_end", contentIndex: 2, toolCall: { id: "c1", name: "read", arguments: { path: "a.ts" } } });
  t.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a.ts" } });
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  update({ type: "thinking_start", contentIndex: 3 });
  update({ type: "thinking_end", contentIndex: 3, content: "Found it." });
  update({ type: "text_start", contentIndex: 4 });
  update({ type: "text_end", contentIndex: 4, content: "The answer." });
  t.apply({ type: "message_end", message: merged("The answer.") });

  expect(t.rows()).toMatchObject([
    { kind: "user" },
    { kind: "thinking" },
    { kind: "text", text: "Checking first." },
    { kind: "tool" },
    { kind: "thinking" },
    { kind: "text", text: "The answer.", final: true },
  ]);
  const projected = buildDisplayRows(t.rows(), false);
  expect(projected.map((row) => row.kind)).toEqual(["time", "user", "turn", "text"]);
  expect(projected[2]).toMatchObject({ open: false, hasDetails: true });

  // Reloaded from `get_messages`: a settled turn before the last one never reopens.
  const t2 = new Transcript();
  t2.load([
    { role: "user", content: "hi", timestamp: 1 },
    { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 } as never,
    merged("The answer."),
    { role: "user", content: "next", timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Second answer." }], stopReason: "stop", timestamp: 4 } as never,
  ]);
  const reloaded = buildDisplayRows(t2.rows(), false);
  expect(reloaded.map((row) => row.kind)).toEqual(["time", "user", "turn", "text", "user", "text"]);
  expect(reloaded.filter((row) => row.kind === "turn")).toMatchObject([{ open: false }]);
});

test("persona projects each completed prose block while an ACP turn is still running", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const shown = () => buildDisplayRows(t.rows(), true, {}, undefined, { persona: true });

  t.apply({ type: "message_start", message: { role: "user", content: "do a long task", timestamp: 1 } });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });

  // The bridge's ACP shape: one long assistant message holds the whole turn. A
  // prose block that has reached `text_end` is complete even though the turn is
  // nowhere near `message_end` yet.
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_end", contentIndex: 0, content: "Plan the work." });
  update({ type: "text_start", contentIndex: 1 });
  update({ type: "text_end", contentIndex: 1, content: "First completed update." });
  update({ type: "toolcall_start", contentIndex: 2, id: "c1", toolName: "bash" });
  update({ type: "toolcall_end", contentIndex: 2, toolCall: { type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } } });
  t.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  t.apply({ type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 } as never });

  expect(shown().filter((row) => row.kind === "text").map((row) => row.text)).toEqual(["First completed update."]);

  update({ type: "thinking_start", contentIndex: 3 });
  update({ type: "thinking_end", contentIndex: 3, content: "Check the result." });
  update({ type: "text_start", contentIndex: 4 });
  update({ type: "text_end", contentIndex: 4, content: "Second completed update." });
  expect(shown().filter((row) => row.kind === "text").map((row) => row.text)).toEqual(["First completed update.", "Second completed update."]);

  // Pip still never publishes half-written prose: the open block appears only at `text_end`.
  update({ type: "text_start", contentIndex: 5 });
  update({ type: "text_delta", contentIndex: 5, delta: "The final answer is still typing" });
  expect(shown().filter((row) => row.kind === "text").map((row) => row.text)).toEqual(["First completed update.", "Second completed update."]);
  update({ type: "text_end", contentIndex: 5, content: "The final answer." });
  expect(shown().filter((row) => row.kind === "text").map((row) => row.text)).toEqual(["First completed update.", "Second completed update.", "The final answer."]);
});

test("tool results read ahead of the merged message do not scramble its blocks on reload", () => {
  // The bridge writes a turn's tool results as their own messages, ahead of the
  // one assistant message holding every block (calls included). A result waits
  // for its call's row instead of minting one at the head of the turn — or the
  // turn's prose would settle out of order and commentary land in the answer.
  const result = (id: string) =>
    ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: `out ${id}` }], isError: false, timestamp: 2 }) as never;
  const merged = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "look first" },
      { type: "text", text: "Checking." },
      { type: "toolCall", id: "c1", name: "bash", arguments: {} },
      { type: "thinking", thinking: "more" },
      { type: "text", text: "Between the steps." },
      { type: "toolCall", id: "c2", name: "bash", arguments: {} },
      { type: "text", text: "The answer." },
    ],
    stopReason: "stop",
    timestamp: 3,
  } as never;

  const t = new Transcript();
  t.load([{ role: "user", content: "go", timestamp: 1 } as never, result("c1"), result("c2"), merged]);
  expect(t.rows()).toMatchObject([
    { kind: "user" },
    { kind: "thinking" },
    { kind: "text", text: "Checking." },
    { kind: "tool", id: "c1", status: "done", output: "out c1" },
    { kind: "thinking" },
    { kind: "text", text: "Between the steps." },
    { kind: "tool", id: "c2", status: "done", output: "out c2" },
    { kind: "text", text: "The answer.", final: true },
  ]);
  const projected = buildDisplayRows(t.rows(), false);
  expect(projected.map((row) => row.kind)).toEqual(["time", "user", "turn", "text"]);
  expect(projected[3]).toMatchObject({ kind: "text", text: "The answer.", final: true });

  // A result whose call was never recorded still stands as a row, where the transcript caught up with it.
  const t2 = new Transcript();
  t2.load([
    { role: "user", content: "go", timestamp: 1 } as never,
    result("orphan"),
    { role: "user", content: "next", timestamp: 4 } as never,
  ]);
  expect(t2.rows()).toMatchObject([{ kind: "user" }, { kind: "tool", id: "orphan", status: "done", output: "out orphan" }, { kind: "user" }]);
});

test("a reattached pending ACP turn reconciles the final merged message instead of appending its early steps", () => {
  // Distilled from a real Devin session file: the bridge persists each tool
  // result before the one assistant message that carries every content block.
  // A split pane attaching mid-run receives those results plus a
  // `stopReason: "pending"` assistant snapshot, then the answer keeps streaming.
  const user = { role: "user", content: [{ type: "text", text: "redo onboarding" }], timestamp: 1 } as never;
  const result = (id: string, toolName: string, text: string) =>
    ({ role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }], isError: false, timestamp: 2 }) as never;
  const steps = [
    { type: "thinking", thinking: "I need to perform a large coding task, starting by syncing" },
    { type: "toolCall", id: "call_exec", name: "exec", arguments: { command: "pwd && git status --short --branch" } },
    { type: "thinking", thinking: "I need to read the DESIGN sections from the full file" },
    { type: "toolCall", id: "call_read", name: "read", arguments: { file_path: "DESIGN.md" } },
  ];
  const pendingBase = {
    role: "assistant",
    content: steps,
    stopReason: "pending",
    turnStart: true,
    timestamp: 3,
  };
  const pending = pendingBase as never;

  const t = new Transcript();
  // SplitPane's load shape: no explicit `working` flag. The pending message itself
  // is authoritative proof that the run is still going.
  t.load([user, result("call_exec", "exec", ""), result("call_read", "read", "347 lines (truncated)"), pending]);
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  update({ type: "text_start", contentIndex: 4 });
  update({ type: "text_end", contentIndex: 4, content: "Done — committed locally, not pushed." });
  const merged = {
    ...pendingBase,
    content: [...steps, { type: "text", text: "Done — committed locally, not pushed." }],
    stopReason: "stop",
  } as never;
  t.apply({ type: "message_end", message: merged });
  t.apply({ type: "agent_settled" });

  expect(t.rows()).toMatchObject([
    { kind: "user" },
    { kind: "thinking", text: "I need to perform a large coding task, starting by syncing" },
    { kind: "tool", id: "call_exec", status: "done" },
    { kind: "thinking", text: "I need to read the DESIGN sections from the full file" },
    { kind: "tool", id: "call_read", status: "done", output: "347 lines (truncated)" },
    { kind: "text", text: "Done — committed locally, not pushed.", final: true },
  ]);
  expect(t.rows()).toHaveLength(6);

  // The same settled JSONL replay (results before the merged assistant message)
  // is ordered and successful too.
  const replayed = new Transcript();
  replayed.load([user, result("call_exec", "exec", ""), result("call_read", "read", "347 lines (truncated)"), merged]);
  expect(replayed.rows()).toMatchObject([
    { kind: "user" },
    { kind: "thinking" },
    { kind: "tool", id: "call_exec", status: "done" },
    { kind: "thinking" },
    { kind: "tool", id: "call_read", status: "done" },
    { kind: "text", text: "Done — committed locally, not pushed.", final: true },
  ]);
  expect(replayed.rows()).toHaveLength(6);
});

test("groups interleaved reasoning and tool calls between commentary boundaries into one collapsed activity row", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const assistant = (content: object[]) => ({ role: "assistant", content, timestamp: 1 }) as never;

  t.apply({ type: "message_start", message: { role: "user", content: "check selection", timestamp: 1 } });

  // Commentary 1 -> [tool, tool]
  t.apply({ type: "message_start", message: assistant([]) });
  update({ type: "text_delta", contentIndex: 0, delta: "First check recent commits." });
  update({ type: "toolcall_start", contentIndex: 1, id: "c1", toolName: "Run command" });
  update({ type: "toolcall_start", contentIndex: 2, id: "c2", toolName: "Read file" });
  t.apply({
    type: "message_end",
    message: assistant([
      { type: "text", text: "First check recent commits." },
      { type: "toolCall", id: "c1", name: "Run command", arguments: { command: "git show HEAD" } },
      { type: "toolCall", id: "c2", name: "Read file", arguments: { path: "views/Prose.tsx" } },
    ]),
  });
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "Run command", result: { content: [] }, isError: false, durationMs: 1200 });
  t.apply({ type: "tool_execution_end", toolCallId: "c2", toolName: "Read file", result: { content: [] }, isError: false, durationMs: 300 });

  const initialId = buildDisplayRows(t.rows(), true).find((row) => row.kind === "activity")?.id;
  expect(initialId).toBe("act:c1");

  // Silent intermediate turn 2: [thinking, tool] joins the SAME activity group without creating new rows!
  t.apply({ type: "message_start", message: assistant([]) });
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_delta", contentIndex: 0, delta: "Selection works on View." });
  update({ type: "thinking_end", contentIndex: 0, content: "Selection works on View." });
  update({ type: "toolcall_start", contentIndex: 1, id: "c3", toolName: "Read file" });
  t.apply({
    type: "message_end",
    message: assistant([
      { type: "thinking", thinking: "Selection works on View." },
      { type: "toolCall", id: "c3", name: "Read file", arguments: { path: "types.d.ts" } },
    ]),
  });
  t.apply({ type: "tool_execution_end", toolCallId: "c3", toolName: "Read file", result: { content: [] }, isError: false, durationMs: 500 });

  // Silent intermediate turn 3: trailing thinking + commentary 2 flushes the group and starts a new boundary
  t.apply({ type: "message_start", message: assistant([]) });
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_delta", contentIndex: 0, delta: "Now check TranscriptRow." });
  update({ type: "thinking_end", contentIndex: 0, content: "Now check TranscriptRow." });
  let midRows = buildDisplayRows(t.rows(), true);
  expect(midRows.map((r) => r.kind)).toEqual(["time", "user", "turn", "text", "activity"]);
  const group = midRows[4] as ActivityRow;
  expect(group.id).toBe(initialId);
  expect(group.steps.map((s) => s.kind)).toEqual(["tool", "tool", "thinking", "tool", "thinking"]);
  expect(group.tools).toHaveLength(3);
  // Settled, it says what was done by kind, in the order it first happened.
  expect(describeActivity(group, "zh")).toBe("已运行 git，已读取 2 个文件");
  expect(describeActivity(group, "en")).toBe("Ran git, Read 2 files");
  // While it works it names the one step under way, not a growing tally.
  const thinkingNow = { ...group, running: true, steps: [...group.steps.slice(0, -1), { ...group.steps[group.steps.length - 1], streaming: true }] } as ActivityRow;
  expect(describeActivity(thinkingNow, "zh")).toBe("正在思考");
  const reading = { ...group, running: true, steps: group.steps.slice(0, 4).map((step, at) => (at === 3 && step.kind === "tool" ? { ...step, status: "running" as const } : step)) } as ActivityRow;
  expect(describeActivity(reading, "en")).toBe("Reading types.d.ts");

  // Commentary prose flushes the accumulated process group
  update({ type: "text_delta", contentIndex: 1, delta: "Checking TranscriptRow next." });
  update({ type: "toolcall_start", contentIndex: 2, id: "c4", toolName: "Read file" });
  update({ type: "toolcall_delta", contentIndex: 2, delta: '{"path":"Rows.tsx"}' });
  midRows = buildDisplayRows(t.rows(), true);
  expect(midRows.map((r) => r.kind)).toEqual(["time", "user", "turn", "text", "activity", "text", "activity"]);

  // Consecutive reasoning-only steps also collapse into one activity row and keep their initial id when a tool joins
  const t2 = new Transcript();
  t2.apply({ type: "message_start", message: assistant([{ type: "thinking", thinking: "Step one." }]) });
  t2.apply({ type: "message_end", message: assistant([{ type: "thinking", thinking: "Step one." }]) });
  // (Each message here calls nothing, so it ends its turn: the reader's own unfold shows what the fold holds.)
  const unfolded = () => buildDisplayRows(t2.rows(), true, { chosen: () => true });
  const firstOnly = unfolded().find((r) => r.kind === "activity") as ActivityRow;
  expect(firstOnly.steps).toHaveLength(1);
  t2.apply({ type: "message_start", message: assistant([{ type: "thinking", thinking: "Step two." }]) });
  t2.apply({ type: "message_end", message: assistant([{ type: "thinking", thinking: "Step two." }]) });
  const twoThinkings = unfolded().find((r) => r.kind === "activity") as ActivityRow;
  expect(twoThinkings.id).toBe(firstOnly.id);
  expect(twoThinkings.steps).toHaveLength(2);
  expect(describeActivity(twoThinkings, "zh")).toBe("查看思考过程");

  expect(classifyTool("Read file").category).toBe("read");
  expect(classifyTool("Run command").category).toBe("command");
  expect(classifyTool("Edit-file").category).toBe("edit");
});

test("Devin's past-tense ask titles classify as questions and yield the question inside", () => {
  expect(classifyTool("ask_user_question").category).toBe("ask");
  expect(classifyTool("Asked user Which color do you prefer?").category).toBe("ask");
  expect(classifyTool("Asking user 要删除哪些旧的 pipi 内容？（可多选）").category).toBe("ask");

  const titled = describeToolCall(
    { kind: "tool", id: "ask1", name: "Asked user 要删除哪些旧的 pipi 内容？（可多选）", status: "done", args: {}, output: "", images: 0 },
    "zh",
  );
  expect(titled.verb).toBe("已提问");
  expect(titled.target).toBe("要删除哪些旧的 pipi 内容？（可多选）");

  const argued = describeToolCall(
    {
      kind: "tool",
      id: "ask2",
      name: "ask_user_question",
      status: "running",
      args: { questions: [{ question: "Which color do you prefer?", header: "Color", options: [{ label: "Red" }] }] },
      output: "",
      images: 0,
    },
    "zh",
  );
  expect(argued.verb).toBe("正在提问");
  expect(argued.target).toBe("Which color do you prefer?");
});

/** A message that works on: prose, then a call (its result follows). */
const working = (id: string, text: string, at = 2) =>
  ({ role: "assistant", content: [{ type: "text", text }, { type: "toolCall", id, name: "read", arguments: {} }], stopReason: "toolUse", timestamp: at }) as never;
const called = (id: string, at = 3) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: at }) as never;
const asked = (text: string, at = 1) => ({ role: "user", content: text, timestamp: at }) as never;
const answer = (text: string, at = 5) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: at }) as never;
const turnsOf = (rows: ReturnType<typeof buildDisplayRows>) => rows.filter((row) => row.kind === "turn") as TurnHeaderRow[];

test("a turn that is over is folded however it ended: answered, cut by a message, stopped, failed", () => {
  const t = new Transcript();
  t.load([
    // A message was sent into the run: what came before it never got an answer.
    asked("one"),
    working("c1", "Looking."),
    called("c1"),
    asked("steer", 4),
    working("c2", "Looking elsewhere."),
    called("c2"),
    answer("Done."),
    // Stopped on a call.
    asked("two", 6),
    working("c3", "Trying."),
    called("c3"),
    // Failed with nothing written.
    asked("three", 8),
    working("c4", "Again."),
    called("c4"),
    { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded", timestamp: 9 } as never,
  ]);
  // At rest, and with the session working on something else (its sub-sessions): none of them is the run's.
  for (const running of [false, true]) {
    const rows = buildDisplayRows(t.rows(), running);
    expect(rows.map((row) => row.kind)).toEqual(["time", "user", "turn", "user", "turn", "text", "user", "turn", "user", "turn", "notice"]);
    expect(turnsOf(rows)).toMatchObject([
      { open: false, running: false, hasDetails: true },
      { open: false, running: false, hasDetails: true },
      { open: false, running: false, hasDetails: true },
      { open: false, running: false, hasDetails: true },
    ]);
  }
});

test("the turn the run is on shows its process; one a run left closed is not it, though it is the last", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  t.apply({ type: "message_start", message: asked("go") });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_delta", contentIndex: 0, delta: "Looking." });
  update({ type: "toolcall_start", contentIndex: 1, id: "c1", toolName: "read" });
  expect(turnsOf(buildDisplayRows(t.rows(), true))).toMatchObject([{ running: true, open: true }]);

  // Stopped: the turn is closed with no answer, and folds.
  t.apply({ type: "agent_settled", aborted: true });
  expect(turnsOf(buildDisplayRows(t.rows(), false))).toMatchObject([{ running: false, open: false }]);
  // The next message is sent — the session runs — and its row is not here yet: that turn does not start working again.
  expect(turnsOf(buildDisplayRows(t.rows(), true))).toMatchObject([{ running: false, open: false }]);
  t.apply({ type: "message_start", message: asked("again", 2) });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_delta", contentIndex: 0, delta: "Once more." });
  expect(turnsOf(buildDisplayRows(t.rows(), true))).toMatchObject([
    { running: false, open: false },
    { running: true, open: true },
  ]);

  // A turn a message closed that goes on without a word from the reader is working again, its length not known yet.
  const t2 = new Transcript();
  t2.apply({ type: "message_start", message: asked("go") });
  t2.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  t2.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Hm." }], stopReason: "stop", timestamp: 2 } as never });
  expect(turnsOf(buildDisplayRows(t2.rows(), true))).toMatchObject([{ running: false, open: false }]);
  t2.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  t2.apply({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "c9", toolName: "read" } } as never);
  const [again] = turnsOf(buildDisplayRows(t2.rows(), true));
  expect(again).toMatchObject({ running: true, open: true });
  expect(again.durationMs).toBeUndefined();
});

test("a call is not said until it can be said whole: no placeholder line that the next delta rewrites", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const rows = () => buildDisplayRows(t.rows(), true);
  const acts = () => rows().filter((row) => row.kind === "activity") as ActivityRow[];
  t.apply({ type: "message_start", message: asked("go") });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });

  // The call's name alone would read "Reading file": it gets no row, and the header alone is live.
  update({ type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "read" });
  expect(acts()).toHaveLength(0);
  expect(turnsOf(rows())[0]).toMatchObject({ running: true, live: true });
  // Named, it is said as it is.
  update({ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"src/package.json"}' });
  expect(acts().map((row) => describeActivity(row, "en"))).toEqual(["Reading package.json"]);
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false });
  expect(acts().map((row) => describeActivity(row, "en"))).toEqual(["Read package.json"]);

  // The next call joins the same row; until it is named the row keeps saying what it last said.
  update({ type: "toolcall_start", contentIndex: 1, id: "c2", toolName: "read" });
  expect(acts().map((row) => describeActivity(row, "en"))).toEqual(["Read package.json"]);
  update({ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"views/Chat.tsx"}' });
  expect(acts().map((row) => describeActivity(row, "en"))).toEqual(["Reading Chat.tsx"]);

  // A folded working turn's header names the step it is on the same way.
  update({ type: "toolcall_start", contentIndex: 2, id: "c3", toolName: "grep" });
  const folded = turnsOf(buildDisplayRows(t.rows(), true, { chosen: () => false }))[0];
  expect(folded.activeStep).toMatchObject({ kind: "tool", name: "read" });
});

test("mid-token tool arguments wait until whole, parallel bursts advance monotonically, and mayGrow tracks trailing groups", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const acts = (running = true) => buildDisplayRows(t.rows(), running).filter((row) => row.kind === "activity") as ActivityRow[];
  t.apply({ type: "message_start", message: asked("go") });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });

  // Unclosed target string (`"views/Ro`) is still mid-token: never rendered as "Reading Ro".
  update({ type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "edit" });
  update({ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"views/Ro' });
  expect(acts()).toHaveLength(0);

  // Once `path` closes, streaming a long `newText` body shows "Updating Rows.tsx" immediately.
  const origNow = Date.now;
  let clock = origNow();
  Date.now = () => (clock += 120);
  try {
    update({ type: "toolcall_delta", contentIndex: 0, delta: 'ws.tsx","newText":"const a = 1' });
    expect(acts().map((row) => describeActivity(row, "en"))).toEqual(["Updating Rows.tsx"]);
    expect(acts()[0].mayGrow).toBe(true);
  } finally {
    Date.now = origNow;
  }

  // Parallel batch: c1, c2, c3 all running simultaneously stay on c1 even as c3 and c2 finish out of order.
  update({ type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "c1", name: "edit", arguments: { path: "views/Rows.tsx", newText: "const a = 1" } } });
  t.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "edit", args: { path: "views/Rows.tsx" } });
  t.apply({ type: "tool_execution_start", toolCallId: "c2", toolName: "read", args: { path: "pi/turns.ts" } });
  t.apply({ type: "tool_execution_start", toolCallId: "c3", toolName: "read", args: { path: "ui/RollingText.tsx" } });
  expect(describeActivity(acts()[0], "en")).toBe("Updating Rows.tsx");

  // c3 finishes first — line does NOT jump backwards to c2.
  t.apply({ type: "tool_execution_end", toolCallId: "c3", toolName: "read", result: { content: [] }, isError: false });
  expect(describeActivity(acts()[0], "en")).toBe("Updating Rows.tsx");

  // c1 finishes — advances monotonically forward to c2.
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "edit", result: { content: [] }, isError: false });
  expect(describeActivity(acts()[0], "en")).toBe("Reading turns.ts");

  // c2 finishes — still the trailing activity of a running turn, so `mayGrow` stays true until prose or turn end seals it.
  t.apply({ type: "tool_execution_end", toolCallId: "c2", toolName: "read", result: { content: [] }, isError: false });
  expect(acts()[0].mayGrow).toBe(true);

  // Commentary prose seals the preceding activity group (`mayGrow` becomes falsy).
  update({ type: "text_delta", contentIndex: 1, delta: "Done inspecting." });
  expect(acts()[0].mayGrow).toBeUndefined();
});

test("a turn's length is said in the whole seconds its timer counted", () => {
  expect(elapsedSeconds(13_900)).toBe(13);
  expect(spokenDuration(13_900, false)).toBe("13 seconds");
  expect(spokenDuration(1_999, false)).toBe("1 second");
  expect(spokenDuration(119_900, false)).toBe("1 minute 59 seconds");
  expect(spokenDuration(13_900, true)).toBe("13 秒");
});

test("only the newest row still working is live: one looping status cue at a time", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const actsOf = (rows: ReturnType<typeof buildDisplayRows>) => rows.filter((row) => row.kind === "activity") as ActivityRow[];
  t.apply({ type: "message_start", message: asked("go") });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "read" });
  update({ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"a.ts"}' });
  update({ type: "text_delta", contentIndex: 1, delta: "Looking." });
  update({ type: "toolcall_start", contentIndex: 2, id: "c2", toolName: "bash" });
  update({ type: "toolcall_delta", contentIndex: 2, delta: '{"command":"ls"}' });

  // Two runs of work still going: the later one is live, the header and the earlier one stand still.
  let rows = buildDisplayRows(t.rows(), true);
  expect(actsOf(rows).map((row) => row.live === true)).toEqual([false, true]);
  expect(turnsOf(rows)).toMatchObject([{ running: true }]);
  expect(turnsOf(rows)[0].live).toBeUndefined();

  // The process folded away: the header is the newest row still working on screen.
  rows = buildDisplayRows(t.rows(), true, { chosen: () => false });
  expect(actsOf(rows)).toHaveLength(0);
  expect(turnsOf(rows)[0]).toMatchObject({ running: true, live: true });

  // The run over: nothing is live.
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false });
  t.apply({ type: "tool_execution_end", toolCallId: "c2", toolName: "bash", result: { content: [] }, isError: false });
  t.apply({ type: "message_end", message: answer("Done.", 6) });
  rows = buildDisplayRows(t.rows(), false);
  expect(rows.every((row) => (row as { live?: boolean }).live !== true)).toBe(true);
});

test("the reader's say on a turn holds; folding a working turn folds the work as it goes on past a message", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const turn = new Map<string, boolean>();
  const work = new Map<string, boolean>();
  const shown = (running = true) => turnsOf(buildDisplayRows(t.rows(), running, { chosen: (id) => turn.get(id), said: (id) => work.get(id) }));
  /** The reader's press on a turn's header: on the one the run is on, it is their say on the work too. */
  const press = (row: TurnHeaderRow) => {
    turn.set(row.id, !row.open);
    if (row.running) work.set(row.id, !row.open);
  };
  const more = (id: string, text: string) => {
    t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
    update({ type: "text_delta", contentIndex: 0, delta: text });
    update({ type: "toolcall_start", contentIndex: 1, id, toolName: "read" });
    t.apply({ type: "message_end", message: working(id, text) });
    t.apply({ type: "tool_execution_end", toolCallId: id, toolName: "read", result: { content: [] }, isError: false });
  };
  t.apply({ type: "message_start", message: asked("go") });
  more("c1", "Looking.");
  expect(shown()).toMatchObject([{ running: true, open: true }]);

  // Folded by the reader while it works: it stays folded, working or over.
  press(shown()[0]);
  expect(shown()).toMatchObject([{ running: true, open: false }]);

  // A message sent into the run: the work goes on as a turn of its own, folded as the reader had it — twice over.
  t.apply({ type: "message_start", message: asked("steer", 2) });
  more("c2", "Looking elsewhere.");
  expect(shown()).toMatchObject([{ running: false, open: false }, { running: true, open: false }]);
  t.apply({ type: "message_start", message: asked("steer again", 3) });
  more("c3", "And here.");
  expect(shown()).toMatchObject([{ open: false }, { open: false }, { running: true, open: false }]);

  // A look inside a part that is over opens that part alone, and closing it again changes nothing either.
  press(shown()[0]);
  expect(shown()).toMatchObject([{ open: true }, { open: false }, { running: true, open: false }]);
  press(shown()[0]);
  expect(shown()).toMatchObject([{ open: false }, { open: false }, { running: true, open: false }]);

  // Their press on the working one opens it, and the work shows from there on.
  press(shown()[2]);
  expect(shown()).toMatchObject([{ open: false }, { open: false }, { running: true, open: true }]);
  t.apply({ type: "message_start", message: asked("steer once more", 4) });
  more("c4", "And there.");
  expect(shown()).toMatchObject([{ open: false }, { open: false }, { running: false, open: true }, { running: true, open: true }]);
  // What they opened stays open once over; what they said nothing on folds.
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  t.apply({ type: "message_end", message: answer("Done.") });
  t.apply({ type: "agent_settled", aborted: false });
  expect(shown(false)).toMatchObject([{ open: false }, { open: false }, { open: true }, { running: false, open: false }]);

  // An answer ends the work: the next run's turn shows its process, whatever was folded before.
  work.set(shown(false)[3].id, false);
  t.apply({ type: "message_start", message: asked("next", 6) });
  more("c5", "A new thing.");
  expect(shown().at(-1)).toMatchObject({ running: true, open: true });

  // Not so a run that was stopped: what comes next carries on work that got no answer, folded if the reader folded it.
  press(shown().at(-1)!);
  t.apply({ type: "agent_settled", aborted: true });
  t.apply({ type: "message_start", message: asked("go on", 7) });
  more("c6", "Going on.");
  expect(shown().slice(-2)).toMatchObject([{ running: false, open: false }, { running: true, open: false }]);
});

test("unanswered turnStart continuation slices coalesce into one summarized turn while background and answered turns stay clear", () => {
  const t = new Transcript();
  t.load([
    asked("build feature", 1000),
    // Initial turn spawns a background command and answers "Waiting...".
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "bg1", name: "run_command", arguments: { CommandLine: "npm test" }, background: true },
        { type: "text", text: "Waiting on test run." },
      ],
      stopReason: "stop",
      timestamp: 3000,
    } as never,
    // Later saved sessions with fragmented unanswered `turnStart: true` wake slices coalesce into one turn.
    {
      role: "assistant",
      turnStart: true,
      content: [
        { type: "thinking", thinking: "Checking logs." },
        { type: "toolCall", id: "w1", name: "edit_file", arguments: { Path: "/repo/a.ts" } },
      ],
      stopReason: "stop",
      timestamp: 10_000,
    } as never,
    { role: "toolResult", toolCallId: "w1", toolName: "edit_file", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 19_000 } as never,
    {
      role: "assistant",
      turnStart: true,
      content: [
        { type: "thinking", thinking: "Pushing changes." },
        { type: "toolCall", id: "w2", name: "run_command", arguments: { CommandLine: "git status" } },
      ],
      stopReason: "stop",
      timestamp: 20_000,
    } as never,
    { role: "toolResult", toolCallId: "w2", toolName: "run_command", content: [{ type: "text", text: "clean" }], isError: false, timestamp: 32_000 } as never,
    // A subsequent wake turn after an answer still begins its own turn once an answer separates them.
  ]);

  const rows = buildDisplayRows(t.rows(), false);
  const turns = turnsOf(rows);
  expect(turns).toHaveLength(2);
  // First turn has an active background tool (`bg1`), exposed on the folded header as `backgroundStep`.
  expect(turns[0].open).toBe(false);
  expect(turns[0].backgroundStep?.name).toBe("run_command");
  expect(turns[0].summaryTools).toBeUndefined();
  // Second turn coalesces both unanswered `turnStart: true` slices into one header with summed duration & tool summary.
  expect(turns[1].open).toBe(false);
  expect(turns[1].durationMs).toBe(21_000);
  expect(turns[1].summaryTools?.map((s) => s.name)).toEqual(["edit_file", "run_command"]);
  expect(describeToolsSummary(turns[1].summaryTools!, "zh")).toBe("已更新 a.ts，已运行 git");
});

test("deferred continuation fragments that end on prose still coalesce into the turn they continue", () => {
  const deferred = (id: string, text: string, at: number) =>
    ({
      role: "assistant",
      turnStart: true,
      content: [
        { type: "text", text },
        { type: "toolCall", id, name: "read", arguments: {} },
      ],
      stopReason: "deferred",
      timestamp: at,
    }) as never;
  const t = new Transcript();
  t.load([
    asked("measure end to end", 1000),
    deferred("w1", "Exploring the dev environment.", 3000),
    called("w1", 4000),
    deferred("w2", "Data collected; writing the report.", 5000),
    called("w2", 6000),
    { role: "assistant", turnStart: true, content: [{ type: "text", text: "Done." }], stopReason: "stop", timestamp: 8000 } as never,
  ]);

  const prose = t.rows().filter((row) => row.kind === "text");
  expect(prose.map((row) => row.final)).toEqual([false, false, true]);
  const turns = turnsOf(buildDisplayRows(t.rows(), false));
  expect(turns).toHaveLength(1);
  expect(turns[0].durationMs).toBe(2000);
});

test("a conversation loaded again keeps its rows' ids, so what is kept by row finds them", () => {
  // As it streamed: the rows the reader folded and unfolded.
  const live = new Transcript();
  const update = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  const first = { role: "assistant", content: [{ type: "thinking", thinking: "Hm." }, { type: "text", text: "Looking." }, { type: "toolCall", id: "c1", name: "read", arguments: {} }], stopReason: "toolUse", timestamp: 2 } as never;
  live.apply({ type: "message_start", message: asked("go") });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_end", contentIndex: 0, content: "Hm." });
  update({ type: "text_delta", contentIndex: 1, delta: "Looking." });
  update({ type: "toolcall_start", contentIndex: 2, id: "c1", toolName: "read" });
  live.apply({ type: "message_end", message: first });
  live.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false, durationMs: 12 });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_delta", contentIndex: 0, delta: "Do" });
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
  const displayed = (t: Transcript, running: boolean) => ids(buildDisplayRows(t.rows(), running, { chosen: () => true }));

  // The session's file, read while the run goes on: the answer is further along there than it was on screen.
  const history = [asked("go"), first, called("c1"), answer("Done.")];
  const fresh = new Transcript();
  fresh.load(history);
  expect(ids(fresh.rows())).not.toEqual(ids(live.rows()));
  fresh.adopt(live.rows());
  expect(ids(fresh.rows())).toEqual(ids(live.rows()));
  // The same rows, as the file has them: the measured times of a live run are not on file, and nothing streams.
  expect(fresh.rows()).toMatchObject([{ kind: "user" }, { kind: "thinking" }, { kind: "text" }, { kind: "tool", status: "done" }, { kind: "text", text: "Done.", final: true, streaming: false }]);
  // So the turn, its groups and the reply's actions are named as they were.
  expect(displayed(fresh, false)).toEqual(displayed(live, true));
  expect(displayRowIds(fresh.rows())).toEqual(displayRowIds(live.rows()));

  // It goes on from there under ids of its own: none of the adopted ones is handed out twice.
  fresh.apply({ type: "message_start", message: asked("more", 6) });
  fresh.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  fresh.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "More." } } as never);
  expect(new Set(ids(fresh.rows())).size).toBe(fresh.rows().length);

  // What only one of them holds pairs with nothing and breaks no pair after it: a notice of the client's own,
  // an attempt the agent retried and did not keep, a message the file gained since.
  const noted = new Transcript();
  noted.load([asked("go"), answer("Half an ans", 2), answer("Done.", 3)]);
  noted.note("info", "A note of the client's own");
  const reloaded = new Transcript();
  reloaded.load([asked("go"), answer("Done.", 3), asked("and then", 4), answer("Then this.", 5)]);
  reloaded.adopt(noted.rows());
  const before = noted.rows();
  expect(reloaded.rows().map((row) => row.id).slice(0, 2)).toEqual([before[0].id, before[2].id]);
  expect(reloaded.rows().slice(2).some((row) => before.some((old) => old.id === row.id))).toBe(false);

  // Words repeated in a conversation pair in order, each once.
  const twice = new Transcript();
  twice.load([asked("continue"), answer("Ok."), asked("continue", 6), answer("Ok.", 7)]);
  const twiceAgain = new Transcript();
  twiceAgain.load([asked("continue"), answer("Ok."), asked("continue", 6), answer("Ok.", 7)]);
  twiceAgain.adopt(twice.rows());
  expect(ids(twiceAgain.rows())).toEqual(ids(twice.rows()));
});

test("the history of a session still working leaves its last turn open and its calls running", () => {
  const history = [asked("go"), working("c1", "Looking."), called("c1"), working("c2", "Looking elsewhere.", 4)];

  // At rest, a call with no result was interrupted and the turn is over.
  const rest = new Transcript();
  rest.load(history);
  expect(rest.rows().at(-1)).toMatchObject({ kind: "tool", id: "c2", status: "error" });
  expect(turnsOf(buildDisplayRows(rest.rows(), false))).toMatchObject([{ running: false, open: false }]);

  // Working, the call is still to run, and the turn is the run's: open, as if watched from its start.
  const busy = new Transcript();
  busy.load(history, true);
  expect(busy.rows().at(-1)).toMatchObject({ kind: "tool", id: "c2", status: "queued" });
  expect(turnsOf(buildDisplayRows(busy.rows(), true))).toMatchObject([{ running: true, open: true }]);
  // What happens next lands on those rows, and the turn ends as any does.
  busy.apply({ type: "tool_execution_end", toolCallId: "c2", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  busy.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  busy.apply({ type: "message_end", message: answer("Done.") });
  expect(busy.rows().at(-2)).toMatchObject({ kind: "tool", id: "c2", status: "done", output: "ok" });
  const [turn] = turnsOf(buildDisplayRows(busy.rows(), true));
  expect(turn).toMatchObject({ running: false, open: false });
  expect(turn.durationMs).toBeGreaterThan(0);
});

test("displayRowIds names every row a transcript can project", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const assistant = (content: object[]) => ({ role: "assistant", content, timestamp: 1 }) as never;
  t.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });
  t.apply({ type: "message_start", message: assistant([]) });
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_delta", contentIndex: 0, delta: "hm" });
  update({ type: "toolcall_start", contentIndex: 1, id: "c1", toolName: "read" });
  update({ type: "toolcall_start", contentIndex: 2, id: "c2", toolName: "bash" });
  t.apply({
    type: "message_end",
    message: assistant([
      { type: "thinking", thinking: "hm" },
      { type: "toolCall", id: "c1", name: "read", arguments: {} },
      { type: "toolCall", id: "c2", name: "bash", arguments: {} },
    ]),
  });
  t.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false });
  t.apply({ type: "tool_execution_end", toolCallId: "c2", toolName: "bash", result: { content: [] }, isError: false });
  t.apply({ type: "message_start", message: assistant([]) });
  update({ type: "text_delta", contentIndex: 0, delta: "Done." });
  t.apply({ type: "message_end", message: assistant([{ type: "text", text: "Done." }]) });

  // A landing marks them all seen: whatever the fold state projects, its id was named.
  const markable = new Set(displayRowIds(t.rows()));
  for (const open of [true, false]) {
    for (const row of buildDisplayRows(t.rows(), false, { chosen: () => open })) {
      expect(markable.has(row.id)).toBe(true);
    }
  }
  // The reply's actions row is minted beside it in views/Rows.tsx.
  const answer = t.rows().find((row) => row.kind === "text")!;
  expect(markable.has(`${answer.id}#actions`)).toBe(true);
});

const deliveryRow = (id: string, from: string, fromTitle: string, text = `${fromTitle} done`, status = "idle"): Extract<Row, { kind: "delivery" }> => ({
  kind: "delivery",
  id,
  from,
  fromTitle,
  agent: "Pi",
  status,
  text,
});

test("adjacent deliveries fold into one stable group, while a lone delivery keeps its original row", () => {
  const lone = deliveryRow("d0", "s_lone", "Lone task");
  const single = buildDisplayRows([lone], false);
  expect(single).toHaveLength(1);
  expect(single[0]).toBe(lone);

  const sameSession = [
    deliveryRow("d1", "s_child", "Refactor bubbles", "First answer"),
    deliveryRow("d2", "s_child", "Refactor bubbles", "Second answer"),
    deliveryRow("d3", "s_child", "Refactor bubbles", "Third answer"),
  ];
  const grouped = buildDisplayRows(sameSession, false, {}, undefined, { persona: true, lang: "en" });
  expect(grouped).toHaveLength(1);
  expect(grouped[0]).toMatchObject({ kind: "delivery-group", id: "d1" });
  expect(grouped[0].kind === "delivery-group" && grouped[0].items.map((item) => item.id)).toEqual(["d1", "d2", "d3"]);

  const crossSession = [
    deliveryRow("d4", "s_a", "Audit API"),
    deliveryRow("d5", "s_b", "Fix tests"),
    deliveryRow("d6", "s_a", "Audit API"),
    deliveryRow("d7", "s_b", "Fix tests"),
  ];
  const crossed = buildDisplayRows(crossSession, false);
  expect(crossed).toHaveLength(1);
  expect(crossed[0].kind === "delivery-group" && new Set(crossed[0].items.map((item) => item.from)).size).toBe(2);
  expect(crossed[0].kind === "delivery-group" && crossed[0].items).toHaveLength(4);
});

test("delivery groups never reach across a visible message, but do reach across a hidden silent edit turn", () => {
  const visibleBreak: Row[] = [
    deliveryRow("d1", "s_a", "Audit API"),
    deliveryRow("d2", "s_b", "Fix tests"),
    { kind: "user", id: "u1", text: "a visible note", images: 0 },
    deliveryRow("d3", "s_a", "Audit API"),
    deliveryRow("d4", "s_b", "Fix tests"),
  ];
  const broken = buildDisplayRows(visibleBreak, false, {}, undefined, { persona: true, lang: "en" });
  expect(broken.map((row) => row.kind)).toEqual(["delivery-group", "user", "delivery-group"]);
  expect(broken[0].kind === "delivery-group" && broken[0].items).toHaveLength(2);
  expect(broken[2].kind === "delivery-group" && broken[2].items).toHaveLength(2);

  const silentEdit: Row = { kind: "tool", id: "edit1", name: "message_edit", args: { content: "progress" }, status: "done", output: "", images: 0 };
  const hiddenBreak: Row[] = [deliveryRow("d5", "s_a", "Audit API"), silentEdit, deliveryRow("d6", "s_a", "Audit API")];
  const hidden = buildDisplayRows(hiddenBreak, false, {}, undefined, { persona: true, lang: "en" });
  expect(hidden).toHaveLength(1);
  expect(hidden[0]).toMatchObject({ kind: "delivery-group", id: "d5" });
  expect(hidden[0].kind === "delivery-group" && hidden[0].items.map((item) => item.id)).toEqual(["d5", "d6"]);
});

test("delivery groups never reach across visible media, while hidden session orchestration adds no row", () => {
  const media: Row = { kind: "media", id: "m1", title: "Shots", items: [{ id: "shot", path: "/repo/shot.png", kind: "image", title: "Shot" }] };
  const aroundMedia = buildDisplayRows(
    [deliveryRow("d1", "s_a", "Audit API"), media, deliveryRow("d2", "s_a", "Audit API")],
    false,
    {},
    undefined,
    { persona: true, lang: "en" },
  );
  expect(aroundMedia.map((row) => row.kind)).toEqual(["delivery", "media", "delivery"]);

  const delegation: Row = {
    kind: "tool",
    id: "send1",
    name: "session_send",
    args: { session: "s_next", message: "continue" },
    status: "done",
    output: '{"id":"s_next","title":"Deploy follower"}',
    images: 0,
  };
  const aroundDelegation = buildDisplayRows(
    [deliveryRow("d3", "s_a", "Audit API"), delegation, deliveryRow("d4", "s_a", "Audit API")],
    false,
    {},
    undefined,
    { persona: true, lang: "en" },
  );
  expect(aroundDelegation.map((row) => row.kind)).toEqual(["delivery-group"]);
  expect(aroundDelegation[0].kind === "delivery-group" && aroundDelegation[0].items.map((item) => item.id)).toEqual(["d3", "d4"]);
});

test("session_start, session_send, and session_stop alone leave no visible persona rows", () => {
  const orchestration: Row[] = [
    {
      kind: "tool",
      id: "start1",
      name: "session_start",
      args: { agent: "codex", title: "audit" },
      status: "done",
      output: '{"id":"s1","title":"audit"}',
      images: 0,
    },
    {
      kind: "tool",
      id: "send1",
      name: "session_send",
      args: { session: "s1", message: "continue" },
      status: "done",
      output: '{"id":"s1","queued":true}',
      images: 0,
    },
    {
      kind: "tool",
      id: "stop1",
      name: "session_stop",
      args: { session: "s1" },
      status: "done",
      output: '{"id":"s1","stopped":true}',
      images: 0,
    },
  ];
  expect(buildDisplayRows(orchestration, false, {}, undefined, { persona: true, lang: "en" })).toEqual([]);
});

test("an unchanged delivery group keeps its row object, and growth keeps its row id", () => {
  const d1 = deliveryRow("d1", "s_a", "Audit API", "First answer");
  const d2 = deliveryRow("d2", "s_a", "Audit API", "Second answer");
  const user: Row = { kind: "user", id: "u1", text: "before", images: 0 };
  const stabilize = stableDisplayRows();
  const before = stabilize(buildDisplayRows([user, d1, d2], false));
  const afterUser: Row = { ...user, text: "after" };
  const after = stabilize(buildDisplayRows([afterUser, d1, d2], false));
  expect(after).not.toBe(before);
  expect(after[1]).toBe(before[1]);

  const d3 = deliveryRow("d3", "s_a", "Audit API", "Third answer");
  const grown = stabilize(buildDisplayRows([afterUser, d1, d2, d3], false));
  expect(grown[1].id).toBe(before[1].id);
  expect(grown[1]).not.toBe(after[1]);
  expect(grown[1].kind === "delivery-group" && grown[1].items).toHaveLength(3);
});

const eventRow = (
  id: string,
  trigger: string,
  name: string,
  text = `${name} fired`,
  over: Partial<Extract<Row, { kind: "event" }>> = {},
): Extract<Row, { kind: "event" }> => ({
  kind: "event",
  id,
  eventId: `ev_${id}`,
  trigger,
  name,
  source: "session",
  text,
  ...over,
});

test("adjacent same-day trigger events fold into one stable event-group across silent noop turns, while lone or separated events stay single", () => {
  const day1 = new Date(2026, 11, 13, 20, 25, 0).getTime();
  const lone = eventRow("e0", "t_watch", "Watch Super Agents", "Pip finished", { at: day1 });
  const single = buildDisplayRows([lone], false);
  expect(single.map((row) => row.kind)).toEqual(["time", "event"]);
  expect(single[1]).toMatchObject({ kind: "event", id: "e0", afterTime: true });

  const noop: Row = { kind: "text", id: "t_noop", text: "<pipi-noop/>", streaming: false, final: true };
  const invisibleNoop: Row = { kind: "text", id: "t_noop_invisible", text: "\u200b<pipi-noop>\ufeff", streaming: false, final: true };
  const rows: Row[] = [
    eventRow("e1", "t_watch", "Watch Super Agents", "Pip finished", { at: day1, summary: "Pip finished" }),
    noop,
    eventRow("e2", "t_watch", "Watch Super Agents", "Designer finished", { at: day1 + 5 * 60_000, summary: "Designer finished" }),
    invisibleNoop,
    eventRow("e3", "t_watch", "Watch Super Agents", "Researcher finished", { at: day1 + 10 * 60_000, summary: "Researcher finished" }),
  ];
  const grouped = buildDisplayRows(rows, false, {}, undefined, { persona: true, lang: "en" });
  expect(grouped.map((row) => row.kind)).toEqual(["time", "event-group"]);
  expect(grouped[1]).toMatchObject({ kind: "event-group", id: "e1", afterTime: true });
  expect(grouped[1].kind === "event-group" && grouped[1].items.map((item) => item.id)).toEqual(["e1", "e2", "e3"]);

  const separated = buildDisplayRows(
    [
      eventRow("e4", "t_watch", "Watch Super Agents", "A", { at: day1 }),
      { kind: "user", id: "u_mid", text: "visible note", images: 0, at: day1 + 60_000 },
      eventRow("e5", "t_watch", "Watch Super Agents", "B", { at: day1 + 120_000 }),
    ],
    false,
  );
  expect(separated.map((row) => row.kind)).toEqual(["time", "event", "user", "event"]);
});

test("quiet wake aggregation splits both events and deliveries at local calendar day boundaries without bridging across untimestamped items", () => {
  const day1Late = new Date(2026, 11, 13, 23, 50, 0).getTime();
  const day2Early = new Date(2026, 11, 14, 0, 10, 0).getTime();

  const eventsCrossDay = buildDisplayRows(
    [
      eventRow("e1", "t_watch", "Watch", "Before midnight", { at: day1Late }),
      eventRow("e2", "t_watch", "Watch", "No timestamp"),
      eventRow("e3", "t_watch", "Watch", "After midnight", { at: day2Early }),
      eventRow("e4", "t_watch", "Watch", "After midnight 2", { at: day2Early + 60_000 }),
    ],
    false,
  );
  expect(eventsCrossDay.map((row) => row.kind)).toEqual(["time", "event-group", "time", "event-group"]);
  expect(eventsCrossDay[1].kind === "event-group" && eventsCrossDay[1].items.map((it) => it.id)).toEqual(["e1", "e2"]);
  expect(eventsCrossDay[3].kind === "event-group" && eventsCrossDay[3].items.map((it) => it.id)).toEqual(["e3", "e4"]);
  expect(eventsCrossDay[2].kind === "time" && eventsCrossDay[2].sameDayOmitDay).toBe(false);

  const deliveriesCrossDay = buildDisplayRows(
    [
      { ...deliveryRow("d1", "s_a", "Audit API"), at: day1Late },
      deliveryRow("d2", "s_a", "Audit API"),
      { ...deliveryRow("d3", "s_a", "Audit API"), at: day2Early },
    ],
    false,
  );
  expect(deliveriesCrossDay.map((row) => row.kind)).toEqual(["time", "delivery-group", "time", "delivery"]);
  expect(deliveriesCrossDay[1].kind === "delivery-group" && deliveriesCrossDay[1].items.map((it) => it.id)).toEqual(["d1", "d2"]);
  expect(deliveriesCrossDay[3]).toMatchObject({ kind: "delivery", id: "d3", afterTime: true });
});

test("insertTimeDividers scans first and last valid timestamps for event-group and delivery-group so following messages measure from group end", () => {
  const start = new Date(2026, 11, 13, 20, 25, 0).getTime();
  const end = new Date(2026, 11, 13, 20, 58, 0).getTime();
  const soonAfter = new Date(2026, 11, 13, 21, 0, 0).getTime();

  const eventFlow = buildDisplayRows(
    [
      eventRow("e0", "t_watch", "Watch", "Untimestamped lead"),
      eventRow("e1", "t_watch", "Watch", "Start", { at: start }),
      eventRow("e2", "t_watch", "Watch", "End", { at: end }),
      { kind: "user", id: "u1", text: "just 2 minutes later", images: 0, at: soonAfter },
    ],
    false,
  );
  // Divider sits before the group at `start`, and `prevTurnTs` advances to `end` so no 15-min divider fires before `u1`.
  expect(eventFlow.map((row) => row.kind)).toEqual(["time", "event-group", "user"]);
  expect(eventFlow[0].kind === "time" && eventFlow[0].at).toBe(start);

  const deliveryFlow = buildDisplayRows(
    [
      deliveryRow("d0", "s_a", "Audit API"),
      { ...deliveryRow("d1", "s_a", "Audit API"), at: start },
      { ...deliveryRow("d2", "s_a", "Audit API"), at: end },
      { kind: "user", id: "u2", text: "just 2 minutes later", images: 0, at: soonAfter },
    ],
    false,
  );
  expect(deliveryFlow.map((row) => row.kind)).toEqual(["time", "delivery-group", "user"]);
  expect(deliveryFlow[0].kind === "time" && deliveryFlow[0].at).toBe(start);
});

test("stableDisplayRows preserves unchanged event-group identity and refreshes on event or delivery timestamp/field changes", () => {
  const ts = new Date(2026, 11, 13, 20, 25, 0).getTime();
  const e1 = eventRow("e1", "t_watch", "Watch", "First", { at: ts, summary: "First" });
  const e2 = eventRow("e2", "t_watch", "Watch", "Second", { at: ts + 60_000, summary: "Second" });
  const user: Row = { kind: "user", id: "u1", text: "before", images: 0, at: ts - 60_000 };
  const stabilize = stableDisplayRows();

  const first = stabilize(buildDisplayRows([user, e1, e2], false));
  const second = stabilize(buildDisplayRows([{ ...user, text: "edited" }, e1, e2], false));
  expect(second[2]).toBe(first[2]);

  const bumpedCount = stabilize(buildDisplayRows([{ ...user, text: "edited" }, e1, { ...e2, count: 3 }], false));
  expect(bumpedCount[2]).not.toBe(second[2]);
  expect(bumpedCount[2].id).toBe(second[2].id);

  const bumpedAt = stabilize(buildDisplayRows([{ ...user, text: "edited" }, e1, { ...e2, count: 3, at: ts + 120_000 }], false));
  expect(bumpedAt[2]).not.toBe(bumpedCount[2]);

  const stabilizeDel = stableDisplayRows();
  const d1 = { ...deliveryRow("d1", "s_a", "Audit API"), at: ts };
  const d2 = { ...deliveryRow("d2", "s_a", "Audit API"), at: ts + 60_000 };
  const delBefore = stabilizeDel(buildDisplayRows([d1, d2], false));
  const delAfter = stabilizeDel(buildDisplayRows([d1, { ...d2, at: ts + 180_000 }], false));
  expect(delAfter[1]).not.toBe(delBefore[1]);
});

test("a stopped run leaves nothing streaming or running", () => {
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "par" } });
  t.apply({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "c", toolName: "bash" } });
  t.apply({ type: "agent_settled", aborted: true });
  expect(t.rows()).toMatchObject([{ kind: "text", streaming: false }, { kind: "tool", status: "error" }]);
});

/** An assistant message as Pi ends it: `error` set, it failed on that; else it answered `text`. */
const reply = (text: string, error?: string) =>
  ({ role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason: error ? "error" : "stop", errorMessage: error, timestamp: 2 }) as never;

/** Plays one attempt at a reply: the message, then the low-level run ending. */
function attempt(t: Transcript, text: string, error?: string) {
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  if (text) t.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
  t.apply({ type: "message_end", message: reply(text, error) });
  t.apply({ type: "turn_end" });
  t.apply({ type: "agent_end", willRetry: false });
}

test("an error that is retried is never shown; one that stands is reported once, when the run settles", () => {
  const t = new Transcript();
  const notices = () => t.rows().filter((row) => row.kind === "notice");
  t.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });

  // The first attempt breaks off mid-sentence and Pi retries: no error row comes and goes.
  attempt(t, "Half an ans", "529 overloaded");
  expect(notices()).toEqual([]);
  t.apply({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 2000, errorMessage: "529 overloaded" });
  expect(notices()).toEqual([]);
  // What the failed attempt wrote stays where it was, as part of the process: it is not the answer.
  expect(t.rows()).toMatchObject([{ kind: "user" }, { kind: "text", text: "Half an ans", streaming: false }]);
  expect((t.rows()[1] as { final?: boolean }).final).toBeFalsy();

  // The retry answers: one turn, under one header, and still no error.
  attempt(t, "The whole answer.");
  t.apply({ type: "auto_retry_end", success: true, attempt: 1 });
  t.apply({ type: "agent_settled", aborted: false });
  expect(notices()).toEqual([]);
  expect(buildDisplayRows(t.rows()).filter((row) => row.kind === "turn")).toHaveLength(1);

  // Every retry fails: the failure is said once, by the last attempt's own error, not once per attempt plus a summary.
  t.apply({ type: "message_start", message: { role: "user", content: "again", timestamp: 3 } });
  attempt(t, "", "529 overloaded");
  t.apply({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 2000, errorMessage: "529 overloaded" });
  attempt(t, "", "529 overloaded");
  t.apply({ type: "auto_retry_start", attempt: 2, maxAttempts: 2, delayMs: 4000, errorMessage: "529 overloaded" });
  attempt(t, "", "529 overloaded");
  t.apply({ type: "auto_retry_end", success: false, attempt: 2, finalError: "529 overloaded" });
  expect(notices()).toEqual([]);
  t.apply({ type: "agent_settled", aborted: false });
  expect(notices()).toMatchObject([{ tone: "error", title: "The model returned an error", text: "529 overloaded" }]);
  expect(t.rows().at(-1)).toMatchObject({ kind: "notice" });
});

test("a retry the reader cancels leaves no error, and a failure with no retry keeps what it wrote as the answer", () => {
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });
  attempt(t, "", "529 overloaded");
  t.apply({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
  // Stop, while Pi waits to try again.
  t.apply({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
  t.apply({ type: "agent_settled", aborted: false });
  expect(t.rows().map((row) => row.kind)).toEqual(["user"]);

  // No retry (a bad key, retries off): the error follows what was written, which is the answer there is.
  t.apply({ type: "message_start", message: { role: "user", content: "again", timestamp: 3 } });
  attempt(t, "As far as I got", "401 invalid api key");
  t.apply({ type: "agent_settled", aborted: false });
  expect(t.rows().slice(2)).toMatchObject([
    { kind: "text", text: "As far as I got", final: true, streaming: false },
    { kind: "notice", tone: "error", text: "401 invalid api key" },
  ]);

  // The conversation moving on reports it too, in its place: before the next message, not after.
  attempt(t, "", "500 internal error");
  t.apply({ type: "message_start", message: { role: "user", content: "queued", timestamp: 5 } });
  expect(t.rows().slice(-2)).toMatchObject([{ kind: "notice", text: "500 internal error" }, { kind: "user", text: "queued" }]);
});

test("history shows the same errors a live run did: retried attempts none, a failure that stood one", () => {
  const t = new Transcript();
  t.load([
    { role: "user", content: "hi", timestamp: 1 },
    reply("", "529 overloaded"),
    reply("", "529 overloaded"),
    reply("The whole answer."),
    { role: "user", content: "again", timestamp: 3 },
    reply("", "529 overloaded"),
    reply("As far as I got", "401 invalid api key"),
  ]);
  expect(t.rows()).toMatchObject([
    { kind: "user" },
    { kind: "text", text: "The whole answer.", final: true },
    { kind: "user" },
    { kind: "text", text: "As far as I got", final: true },
    { kind: "notice", tone: "error", title: "The model returned an error", text: "401 invalid api key" },
  ]);
});


test("a live ACP-style error echo is replaced by the one failure notice", () => {
  const err = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
  const echo = `**[Error] ${err}**`;
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });
  attempt(t, echo, err);
  expect(t.rows().some((row) => row.kind === "text" && row.text.includes("ECONNRESET"))).toBe(false);
  t.apply({ type: "agent_settled", aborted: false });
  expect(t.rows()).toMatchObject([
    { kind: "user" },
    { kind: "notice", tone: "error", title: "The model returned an error", text: err },
  ]);
});

test("history strips a saved ACP error echo while preserving real prose before it", () => {
  const err = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
  const echo = `**[Error] ${err}**`;

  const exact = new Transcript();
  exact.load([{ role: "user", content: "hi", timestamp: 1 }, reply(echo, err)]);
  expect(exact.rows()).toMatchObject([
    { kind: "user" },
    { kind: "notice", tone: "error", title: "The model returned an error", text: err },
  ]);
  expect(exact.rows().some((row) => row.kind === "text")).toBe(false);

  const partial = new Transcript();
  partial.load([{ role: "user", content: "hi", timestamp: 1 }, reply(`I checked the network first.\n\n${echo}`, err)]);
  expect(partial.rows()).toMatchObject([
    { kind: "user" },
    { kind: "text", text: "I checked the network first.", final: true },
    { kind: "notice", tone: "error", text: err },
  ]);

  const different = new Transcript();
  const body = "The socket closed before the model answered, but this observation is not the provider error.";
  different.load([{ role: "user", content: "hi", timestamp: 1 }, reply(body, err)]);
  expect(different.rows()).toMatchObject([
    { kind: "user" },
    { kind: "text", text: body, final: true },
    { kind: "notice", tone: "error", text: err },
  ]);
});

test("a corrected error echo leaves no ghost row when the final message drops the block", () => {
  const err = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
  const echo = `**[Error] ${err}**`;
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  t.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_start", contentIndex: 0 });
  update({ type: "text_delta", contentIndex: 0, delta: echo });
  update({ type: "text_end", contentIndex: 0, content: echo });
  expect(t.rows().some((row) => row.kind === "text" && row.text === echo)).toBe(true);
  update({ type: "text_end", contentIndex: 0, content: "" });
  t.apply({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: err, timestamp: 2 } as never });
  t.apply({ type: "agent_settled", aborted: false });
  expect(t.rows()).toMatchObject([
    { kind: "user" },
    { kind: "notice", tone: "error", title: "The model returned an error", text: err },
  ]);
});

test("a message shows what the person wrote, not what Pi told the model about its images", () => {
  const scaled = "[Image: original 1914x2040, displayed at 1876x2000. Multiply coordinates by 1.02 to map to original image.]";
  const converted = "[Image converted from image/bmp to image/png.]";
  const omitted = "[Image omitted: could not be resized below the inline image size limit.]";
  const image = { type: "image" as const, data: "", mimeType: "image/png" };

  const t = new Transcript();
  t.load([
    { role: "user", content: [{ type: "text", text: `Too far apart\n\n${converted}\n${scaled}` }, image], timestamp: 1 },
    // An image sent with no words is still a message: the picture alone.
    { role: "user", content: [{ type: "text", text: `\n\n${scaled}` }, image], timestamp: 2 },
  ]);
  expect(t.rows()).toMatchObject([
    { kind: "user", text: "Too far apart", images: 1 },
    { kind: "user", text: "", images: 1 },
  ]);
  // A live message arrives the same way.
  t.apply({ type: "message_start", message: { role: "user", content: [{ type: "text", text: `Two\n\nparagraphs\n\n${scaled}` }, image], timestamp: 3 } });
  expect(t.rows().at(-1)).toMatchObject({ kind: "user", text: "Two\n\nparagraphs", images: 1 });

  // That an image was left out is for the reader too: it stays.
  expect(withoutImageNotes(`Look\n\n${omitted}\n${scaled}`)).toBe(`Look\n\n${omitted}`);
  expect(withoutImageNotes(`Look\n\n${omitted}`)).toBe(`Look\n\n${omitted}`);
  // Only Pi's own lines, at the end, after a blank line: the same words written by hand are the person's.
  expect(withoutImageNotes(`${scaled}\n\nwhat does this note mean?`)).toBe(`${scaled}\n\nwhat does this note mean?`);
  expect(withoutImageNotes(`see\n${scaled}`)).toBe(`see\n${scaled}`);
  expect(withoutImageNotes("Plain\n\n[Image: a cat]")).toBe("Plain\n\n[Image: a cat]");
});

test("user messages carry real image blocks across staging, live echo, history reload and adopt", () => {
  const pic = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
  const resized = { type: "image" as const, data: "iVBORw0KGgoAAA==", mimeType: "image/png" };

  const live = new Transcript();
  const stagedId = live.stageUser("Check this screenshot", [pic]);
  expect(live.rows()[0]).toMatchObject({
    kind: "user",
    id: stagedId,
    text: "Check this screenshot",
    images: 1,
    imageBlocks: [pic],
  });
  const stagedRow = live.rows()[0];

  // Echoing the message with resized bytes keeps the exact staged row reference (no flicker).
  live.apply({
    type: "message_start",
    message: { role: "user", content: [{ type: "text", text: "Check this screenshot" }, resized], timestamp: 1 },
  });
  expect(live.rows()[0]).toBe(stagedRow);

  // Loading history from disk preserves imageBlocks on user rows (including image-only messages).
  const loaded = new Transcript();
  loaded.load([
    { role: "user", content: [{ type: "text", text: "Check this screenshot" }, resized], timestamp: 1 },
    { role: "user", content: [pic], timestamp: 2 },
  ]);
  expect(loaded.rows()).toMatchObject([
    { kind: "user", text: "Check this screenshot", images: 1, imageBlocks: [resized] },
    { kind: "user", text: "", images: 1, imageBlocks: [pic] },
  ]);
  expect(sameVisualRows(live.rows(), [loaded.rows()[0]])).toBe(true);

  // Adopting keeps the existing row object when counts match.
  loaded.adopt(live.rows());
  expect(loaded.rows()[0]).toBe(stagedRow);
});

test("a user image history hands over as a cache file still draws its picture, not a `1 image` pill", () => {
  // What an external bridge's history carries once its memory trim has let the
  // base64 go: the same picture, named by the media-cache file it lives in.
  const cachePath = "/Users/me/.pipi/media-cache/9f2a1b.png";
  const trimmed = new Transcript();
  trimmed.load([
    { role: "user", content: [{ type: "text", text: "Check this screenshot" }, { type: "image", mimeType: "image/png", cachePath }], timestamp: 1 },
    { role: "user", content: [{ type: "image", mimeType: "image/png", cachePath }], timestamp: 2 },
  ]);
  // A block with a path is an image the row draws; only a block nothing can
  // resolve leaves `imageBlocks` empty, which `UserImages` paints as the pill.
  expect(trimmed.rows()).toMatchObject([
    { kind: "user", text: "Check this screenshot", images: 1, imageBlocks: [{ type: "image", cachePath }] },
    { kind: "user", text: "", images: 1, imageBlocks: [{ type: "image", cachePath }] },
  ]);

  // The row already on screen is confirmed by that history rather than replaced:
  // its thumbnail stays the same row, so nothing about it changes on landing.
  const live = new Transcript();
  const staged = live.stageUser("Check this screenshot", [{ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" }]);
  expect(staged).toBeDefined();
  expect(sameVisualRows(trimmed.rows().slice(0, 1), live.rows())).toBe(true);
  const landed = new Transcript();
  landed.load([{ role: "user", content: [{ type: "text", text: "Check this screenshot" }, { type: "image", mimeType: "image/png", cachePath }], timestamp: 1 }]);
  landed.adopt(live.rows());
  expect(landed.rows()[0]).toBe(live.rows()[0]);
});

test("published transcript rows share stable prefixes without mutating prior frames", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  t.apply({ type: "message_start", message: { role: "user", content: "go", timestamp: 1 } });
  t.apply({ type: "message_end", message: { role: "user", content: "go", timestamp: 1 } });
  t.apply({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", timestamp: 2 } as never });
  update({ type: "text_start", contentIndex: 0 });
  update({ type: "text_delta", contentIndex: 0, delta: "one" });

  const before = t.snapshotRows();
  const beforeLength = before.length;
  const first = before[0];
  const beforeTail = before.at(-1) as Extract<Row, { kind: "text" }>;
  expect(Array.isArray(before)).toBe(true);
  expect(beforeTail.text).toBe("one");

  update({ type: "text_delta", contentIndex: 0, delta: " two" });
  const after = t.snapshotRows();
  expect(Array.isArray(after)).toBe(true);
  expect(after[0]).toBe(first);
  expect((after.at(-1) as Extract<Row, { kind: "text" }>).text).toBe("one two");

  // The frame already handed to a surface keeps its length, object references
  // and text: sharing is through an append-only prototype prefix, never mutation.
  expect(before.length).toBe(beforeLength);
  expect(before[0]).toBe(first);
  expect(before.at(-1)).toBe(beforeTail);
  expect((before.at(-1) as Extract<Row, { kind: "text" }>).text).toBe("one");

  // An unchanged republish is identity-stable: the immutable snapshot can be
  // reused wholesale, while the projector's version check distinguishes it
  // from the dirty frame it originally described.
  const clean = t.rows();
  expect(clean).toBe(after);
  expect(clean[0]).toBe(first);
});

test("titles a tool call from partial argument JSON", () => {
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  // A string keeps its partial value; a finished primitive lands; a nested value still streaming waits.
  update({ type: "toolcall_start", contentIndex: 0, id: "c0", toolName: "bash" });
  update({ type: "toolcall_delta", contentIndex: 0, delta: '{"command":"sed -n 1,40p","timeout":120,"files":[{"name":"x"' });
  expect((t.rows()[0] as { args: unknown }).args).toEqual({ command: "sed -n 1,40p", timeout: 120 });
  update({ type: "toolcall_start", contentIndex: 1, id: "c1", toolName: "read" });
  update({ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"src/ap' });
  expect((t.rows()[1] as { args: unknown }).args).toEqual({ path: "src/ap" });
});

test("summarizes a tool call by what matters", () => {
  expect(toolSummary("bash", { command: "ls -la" })).toBe("ls -la");
  expect(toolSummary("grep", { pattern: "TODO", path: "src" })).toBe("TODO  in src");
  expect(toolSummary("custom", {})).toBe("");
});

test("close(0) kills transport immediately while normal close waits for grace period", async () => {
  let ended = 0;
  let killed = 0;
  const t: Transport = {
    write: () => undefined,
    onStdout: () => undefined,
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => void ended++,
    kill: () => void killed++,
  };
  const c = new PiClient(t, { onEvent: () => undefined, onUiRequest: () => undefined, onExit: () => undefined });
  c.close(0);
  expect(ended).toBe(1);
  expect(killed).toBe(1);
});

test("reuses one daemon across workspaces and detaches (not kills) the session on switch", async () => {
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("../store/backend");
  const { boot, openWorkspace } = await import("../store/app");

  let daemonConnects = 0;
  let daemonCloses = 0;
  let attaches = 0;

  const base = fakeBackend();
  useBackend({
    ...base,
    async connectDaemon(callbacks) {
      daemonConnects++;
      const client = await base.connectDaemon!(callbacks);
      return {
        ...client,
        async attach(spec) {
          attaches++;
          return client.attach(spec);
        },
        close() {
          daemonCloses++;
          client.close();
        },
      } as typeof client;
    },
  });

  await boot();
  expect(daemonConnects).toBe(1);
  expect(attaches).toBe(1);

  // Switching across workspaces keeps the one daemon; each switch is another attach
  await openWorkspace("/Users/pip/code/nsh");
  await openWorkspace("/Users/pip/code/pi-docs");
  expect(daemonConnects).toBe(1);
  expect(attaches).toBe(3);

  // A hot-reload re-boot lets go of the link (the daemon's sessions are not the app's to stop) and reconnects
  await boot();
  expect(daemonCloses).toBe(1);
  expect(daemonConnects).toBe(2);
  expect(attaches).toBe(4);
});

test("wallpaper crop geometry, pan/zoom adjustment, rotation cooldown, and color extraction", async () => {
  const {
    chooseRandomWallpaperCandidate,
    DEFAULT_WALLPAPER_ADJUSTMENT,
    extractDominantColorFromRgba,
    fittedGeometry,
    inspectImageBytes,
    panAdjustment,
    rememberWallpaperHistory,
    zoomAdjustmentAround,
  } = await import("../lib/wallpaper");

  // 1. Cover geometry & focal point
  const geom = fittedGeometry(1600, 900, 800, 600, DEFAULT_WALLPAPER_ADJUSTMENT);
  expect(geom.scaledHeight).toBe(600);
  expect(Math.round(geom.scaledWidth)).toBe(1067);
  expect(Math.round(geom.offsetX)).toBe(-133);
  expect(geom.offsetY).toBe(0);

  // 2. Panning shifts focalX/focalY within overflow bounds
  const panned = panAdjustment(1600, 900, 800, 600, DEFAULT_WALLPAPER_ADJUSTMENT, -100, 0);
  expect(panned.focalX).toBeGreaterThan(0.5);
  expect(panned.focalY).toBe(0.5);

  // 3. Zooming around anchor point preserves anchor coordinates
  const zoomed = zoomAdjustmentAround(1600, 900, 800, 600, DEFAULT_WALLPAPER_ADJUSTMENT, 2.0, 200, 150);
  expect(zoomed.zoom).toBe(2.0);
  expect(zoomed.focalX).toBeLessThan(0.5);
  expect(zoomed.focalY).toBeLessThan(0.5);

  // 4. Random wallpaper rotation avoids current and recent history cooldown
  const candidates = ["/w/1.png", "/w/2.png", "/w/3.png", "/w/4.png"];
  let history: string[] = [];
  history = rememberWallpaperHistory(history, "/w/1.png");
  history = rememberWallpaperHistory(history, "/w/2.png");
  const picked = chooseRandomWallpaperCandidate(candidates, "/w/3.png", history, () => 0);
  expect(picked).toBe("/w/4.png");

  // 5. PNG header inspection & RGBA dominant color extraction
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x07, 0x80, // width = 1920
    0x00, 0x00, 0x04, 0x38, // height = 1080
    0x08, 0x06, 0x00, 0x00, 0x00,
  ]);
  const info = inspectImageBytes(pngBytes);
  expect(info?.format).toBe("png");
  expect(info?.width).toBe(1920);
  expect(info?.height).toBe(1080);

  const rgba = new Uint8Array(64 * 4);
  for (let i = 0; i < 64; i++) {
    rgba[i * 4] = 52;
    rgba[i * 4 + 1] = 120;
    rgba[i * 4 + 2] = 246;
    rgba[i * 4 + 3] = 255;
  }
  const dom = extractDominantColorFromRgba(rgba);
  expect(dom).toMatch(/^#[0-9a-f]{6}$/);
});

test("Transcript and buildDisplayRows keep background tools running across idle settle and split turnStart wakes", () => {
  const t = new Transcript();
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  const userMsg = { role: "user" as const, content: [{ type: "text" as const, text: "run bg" }], timestamp: 100 };
  const bgCall = { type: "toolCall" as const, id: "bg1", name: "bash", arguments: { command: "sleep 1" } };
  const turn1EndMsg = {
    role: "assistant" as const,
    content: [{ ...bgCall, background: true }, { type: "text" as const, text: "Waiting for background task." }],
    provider: "antigravity",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop" as const,
    timestamp: 500,
  };

  t.apply({ type: "agent_start" });
  t.apply({ type: "message_start", message: userMsg });
  t.apply({ type: "message_end", message: userMsg });
  t.apply({ type: "message_start", message: { ...turn1EndMsg, content: [], stopReason: "pending" } as never });
  update({ type: "toolcall_start", contentIndex: 0, id: "bg1", toolName: "bash" });
  update({ type: "toolcall_end", contentIndex: 0, toolCall: bgCall });
  t.apply({ type: "tool_execution_start", toolCallId: "bg1", toolName: "bash", args: bgCall.arguments });
  update({ type: "text_start", contentIndex: 1 });
  update({ type: "text_delta", contentIndex: 1, delta: "Waiting for background task." });
  update({ type: "text_end", contentIndex: 1, content: "Waiting for background task." });
  t.apply({ type: "message_end", message: turn1EndMsg });
  t.apply({ type: "agent_end", willRetry: false });
  t.apply({ type: "agent_settled", aborted: false });

  const liveMidRows = t.rows();
  expect(liveMidRows.find((r) => r.kind === "tool")).toMatchObject({ id: "bg1", status: "running", background: true });
  expect(liveMidRows.find((r) => r.kind === "text")).toMatchObject({ text: "Waiting for background task.", final: true });
  const midDisplay = buildDisplayRows(liveMidRows, false);
  expect(midDisplay.filter((r) => r.kind === "turn")).toHaveLength(1);
  expect(midDisplay.find((r) => r.kind === "turn")).toMatchObject({ hasDetails: true, running: false, open: false });
  const midExpanded = buildDisplayRows(liveMidRows, false, { chosen: () => true });
  expect((midExpanded.find((r) => r.kind === "activity") as ActivityRow).running).toBe(true);

  // Reloading while still running in background preserves running state and row IDs on adopt.
  const reloadedMid = new Transcript();
  reloadedMid.load([userMsg, turn1EndMsg], false);
  reloadedMid.adopt(liveMidRows);
  expect(reloadedMid.rows().find((r) => r.kind === "tool")).toMatchObject({ id: "bg1", status: "running", background: true });
  expect(displayRowIds(reloadedMid.rows())).toEqual(displayRowIds(liveMidRows));
  expect(buildDisplayRows(reloadedMid.rows(), false).map((r) => r.id)).toEqual(midDisplay.map((r) => r.id));

  // Explicit abort marks background tools as stopped with an error instead of leaving them running.
  const aborted = new Transcript();
  aborted.load([userMsg, turn1EndMsg], true);
  aborted.apply({ type: "agent_settled", aborted: true });
  const abortedBg = aborted.rows().find((r) => r.kind === "tool");
  expect(abortedBg).toMatchObject({ id: "bg1", status: "error" });
  expect(abortedBg && "background" in abortedBg ? abortedBg.background : undefined).toBeUndefined();

  // Promptless autonomous wake turn starts a new visual turn without merging into Turn 1.
  const wakeMsg = {
    role: "assistant" as const,
    turnStart: true,
    content: [{ type: "thinking" as const, thinking: "bg1 returned" }, { type: "text" as const, text: "All finished." }],
    provider: "antigravity",
    model: "m",
    usage: turn1EndMsg.usage,
    stopReason: "stop" as const,
    timestamp: 5500,
  };
  const bgResultMsg = {
    role: "toolResult" as const,
    toolCallId: "bg1",
    toolName: "bash",
    content: [{ type: "text" as const, text: "ok" }],
    isError: false,
    timestamp: 5100,
  };

  t.apply({ type: "agent_start" });
  t.apply({ type: "turn_start" });
  t.apply({ type: "message_start", message: { ...wakeMsg, content: [], stopReason: "pending" } as never });
  t.apply({ type: "tool_execution_end", toolCallId: "bg1", toolName: "bash", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  t.apply({ type: "message_end", message: bgResultMsg });
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_delta", contentIndex: 0, delta: "bg1 returned" });
  update({ type: "thinking_end", contentIndex: 0, content: "bg1 returned" });
  update({ type: "text_start", contentIndex: 1 });
  update({ type: "text_delta", contentIndex: 1, delta: "All finished." });
  update({ type: "text_end", contentIndex: 1, content: "All finished." });
  t.apply({ type: "message_end", message: wakeMsg });
  t.apply({ type: "turn_end" });
  t.apply({ type: "agent_end", willRetry: false });
  t.apply({ type: "agent_settled", aborted: false });

  const afterLiveRows = t.rows();
  expect(afterLiveRows.map((r) => r.kind)).toEqual(["user", "tool", "text", "thinking", "text"]);
  expect(afterLiveRows[1]).toMatchObject({ id: "bg1", status: "done", output: "ok" });
  expect(afterLiveRows[1] && "background" in afterLiveRows[1] ? afterLiveRows[1].background : undefined).toBeUndefined();
  expect(afterLiveRows[3]).toMatchObject({ kind: "thinking", turnStart: true });

  const liveAfterDisplay = buildDisplayRows(afterLiveRows, false);
  const turns = liveAfterDisplay.filter((r): r is TurnHeaderRow => r.kind === "turn");
  expect(turns).toHaveLength(2);
  expect(liveAfterDisplay.map((r) => r.kind)).toEqual(["time", "user", "turn", "text", "time", "turn", "text"]);
  const liveAfterExpanded = buildDisplayRows(afterLiveRows, false, { chosen: () => true });
  expect(liveAfterExpanded.map((r) => r.kind)).toEqual(["time", "user", "turn", "activity", "text", "time", "turn", "activity", "text"]);

  const reloadedAfter = new Transcript();
  reloadedAfter.load([userMsg, turn1EndMsg, bgResultMsg, wakeMsg], false);
  reloadedAfter.adopt(afterLiveRows);
  const reloadedAfterDisplay = buildDisplayRows(reloadedAfter.rows(), false);
  expect(displayRowIds(reloadedAfter.rows())).toEqual(displayRowIds(afterLiveRows));
  expect(reloadedAfterDisplay.map((r) => r.id)).toEqual(liveAfterDisplay.map((r) => r.id));
  const reloadedBg = reloadedAfter.rows().find((r) => r.kind === "tool");
  expect(reloadedBg).toMatchObject({ id: "bg1", status: "done" });
  expect(reloadedBg && "background" in reloadedBg ? reloadedBg.background : undefined).toBeUndefined();
});

test("DaemonClient advertises outBatch, and a coalesced out_batch reaches a stream as pre-parsed records", async () => {
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };

  const connectPromise = DaemonClient.connect(link, { onSession: () => undefined });
  // The capability is a notification, written before the daemon's hello is read:
  // a daemon that predates it ignores an op-less frame.
  expect(JSON.parse(written[0])).toEqual({ type: "capabilities", outBatch: true, sessionsBatch: true, frameChunk: true });
  pushStdout(`${JSON.stringify({ type: "hello", pid: 42, sessions: [] })}\n`);
  const daemon = await connectPromise;

  const session = {
    id: "s1",
    title: "Streaming run",
    cwd: "/repo",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access" as const,
    status: "working" as const,
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: 1,
    lastActive: 2,
  };
  const attachPromise = daemon.attach({ id: "s1", cwd: "/repo", agentId: "pi" });
  const attachReq = JSON.parse(written.at(-1)!);

  // The attach's own replay arrives in the same chunk as `attached`: the stream
  // registers inside `onRecord`, so these lines are its first records.
  const replayed = [
    JSON.stringify({ type: "agent_start" }),
    JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "go\u2028on\u2029now" }], timestamp: 1 } }),
  ];
  pushStdout(
    [
      JSON.stringify({ id: attachReq.id, type: "attached", session }),
      ...replayed.map((line) => JSON.stringify({ type: "out", sessionId: "s1", attachId: attachReq.id, line })),
      "",
    ].join("\n"),
  );
  const attached = await attachPromise;

  const events: Array<Record<string, unknown>> = [];
  const client = new PiClient(attached.transport, {
    onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    onUiRequest: () => undefined,
    onExit: () => undefined,
  });
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  expect(events.map((event) => event.type)).toEqual(["agent_start", "message_start"]);

  // One coalesced frame carrying the deltas and the turn's end: every line is a
  // record for the client, in order, and U+2028/U+2029 survive inside a line.
  const deltas = Array.from({ length: 5 }, (_, at) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `w${at} ` } }));
  pushStdout(`${JSON.stringify({ type: "out_batch", sessionId: "s1", lines: deltas })}\n`);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  expect(events.map((event) => event.type)).toEqual(["agent_start", "message_start", ...deltas.map(() => "message_update")]);
  expect((events.at(-1) as { assistantMessageEvent?: { delta?: string } }).assistantMessageEvent?.delta).toBe("w4 ");

  // A batch scoped to another attach never reaches this stream.
  pushStdout(
    `${JSON.stringify({ type: "out_batch", sessionId: "s1", attachId: "other-attach", lines: [JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "leak" } })] })}\n`,
  );
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  expect(events.filter((event) => event.type === "message_update")).toHaveLength(deltas.length);

  // A single-line batch degrades to the plain `out` frame the daemon sends.
  pushStdout(`${JSON.stringify({ type: "out", sessionId: "s1", line: JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "go\u2028on\u2029now" }], timestamp: 2 } }) })}\n`);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  const ended = events.at(-1) as { type: string; message?: { content?: Array<{ text?: string }> } };
  expect(ended.type).toBe("message_end");
  expect(ended.message?.content?.[0]?.text).toBe("go\u2028on\u2029now");

  client.close();
});

test("DaemonClient transparently reassembles chunked frame_chunk payloads including > 8 MiB records and surrogate pairs", async () => {
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };

  const connectPromise = DaemonClient.connect(link, { onSession: () => undefined });
  // Even a chunked `hello` frame reassembles cleanly before connect resolves.
  const helloRaw = JSON.stringify({ type: "hello", pid: 77, sessions: [] });
  const helloMid = Math.floor(helloRaw.length / 2);
  pushStdout(`${JSON.stringify({ type: "frame_chunk", id: "fc_h", index: 0, total: 2, data: helloRaw.slice(0, helloMid) })}\n`);
  pushStdout(`${JSON.stringify({ type: "frame_chunk", id: "fc_h", index: 1, total: 2, data: helloRaw.slice(helloMid) })}\n`);
  const daemon = await connectPromise;

  const session = {
    id: "s_big",
    title: "Giant history",
    cwd: "/repo",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access" as const,
    status: "idle" as const,
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: 1,
    lastActive: 2,
  };
  const attachPromise = daemon.attach({ id: "s_big", cwd: "/repo", agentId: "pi" });
  const attachReq = JSON.parse(written.at(-1)!);
  pushStdout(`${JSON.stringify({ id: attachReq.id, type: "attached", session })}\n`);
  const attached = await attachPromise;

  const client = new PiClient(attached.transport, {
    onEvent: () => undefined,
    onUiRequest: () => undefined,
    onExit: () => undefined,
  });
  const pending = client.request("get_messages");
  const bigText = `${"🚀中文Payload\"".repeat(600_000)}END`;
  const innerLine = JSON.stringify({
    id: "c1",
    type: "response",
    command: "get_messages",
    success: true,
    data: {
      messages: [{ role: "assistant", content: [{ type: "text", text: bigText }], stopReason: "stop", timestamp: 10 }],
    },
  });
  const outerRaw = JSON.stringify({ type: "out", sessionId: "s_big", attachId: attachReq.id, line: innerLine });
  expect(outerRaw.length).toBeGreaterThan(8 * 1024 * 1024);

  // Split into 1 MiB character slices (never splitting a surrogate pair) and deliver out of order.
  const slices: string[] = [];
  for (let pos = 0; pos < outerRaw.length; ) {
    let end = Math.min(outerRaw.length, pos + 1024 * 1024);
    if (end < outerRaw.length) {
      const code = outerRaw.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    slices.push(outerRaw.slice(pos, end));
    pos = end;
  }
  expect(slices.length).toBeGreaterThanOrEqual(8);
  const order = [...slices.keys()].reverse();
  for (const index of order) {
    pushStdout(`${JSON.stringify({ type: "frame_chunk", id: "fc_big", index, total: slices.length, data: slices[index] })}\n`);
  }

  const res = await pending;
  expect(res.messages).toHaveLength(1);
  expect((res.messages[0] as { content?: Array<{ text?: string }> }).content?.[0]?.text).toBe(bigText);

  client.close();
});

test("a record that ends a stream stops the rest of its coalesced batch (P2-4)", async () => {
  // A handler may detach synchronously (the pane closing mid-frame). The rest of
  // an `out_batch` chunk is the future of a stream that no longer exists: those
  // records must never reach it, exactly as `primeStream` already checks.
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };
  const connectPromise = DaemonClient.connect(link, { onSession: () => undefined });
  pushStdout(`${JSON.stringify({ type: "hello", pid: 7, sessions: [] })}\n`);
  const daemon = await connectPromise;

  const session = {
    id: "s_end",
    title: "Ending stream",
    cwd: "/repo",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access" as const,
    status: "working" as const,
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: 1,
    lastActive: 2,
  };
  const attachPromise = daemon.attach({ id: session.id, cwd: "/repo", agentId: "pi" });
  const attachReq = JSON.parse(written.at(-1)!);
  pushStdout(`${JSON.stringify({ id: attachReq.id, type: "attached", session })}\n`);
  const attached = await attachPromise;

  const seen: string[] = [];
  const onRecords = attached.transport.onRecords;
  expect(typeof onRecords).toBe("function");
  onRecords!((record) => {
    const type = (record as { type: string }).type;
    seen.push(type);
    if (type === "message_update") attached.transport.end();
  });
  await new Promise<void>((resolve) => queueMicrotask(resolve));

  const lines = ["message_start", "message_update", "message_update", "message_end", "turn_end"].map((type) => JSON.stringify({ type }));
  pushStdout(`${JSON.stringify({ type: "out_batch", sessionId: session.id, lines })}\n`);
  await new Promise<void>((resolve) => queueMicrotask(resolve));

  expect(seen).toEqual(["message_start", "message_update"]);
});

test("PiClient takes records from a transport that frames the protocol itself, never re-parsing text", async () => {
  let pushRecords: (record: unknown) => void = () => undefined;
  let stdoutHandlers = 0;
  const transport: Transport = {
    write: () => undefined,
    onStdout: () => void (stdoutHandlers += 1),
    onRecords: (handler) => void (pushRecords = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };
  const events: Array<Record<string, unknown>> = [];
  const responses: Array<Record<string, unknown>> = [];
  const client = new PiClient(transport, {
    onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    onResponse: (record) => responses.push(record as unknown as Record<string, unknown>),
    onUiRequest: () => undefined,
    onExit: () => undefined,
  });
  expect(stdoutHandlers).toBe(0);
  pushRecords({ type: "message_start" });
  pushRecords({ type: "response", id: "c1", command: "get_state", success: true, data: { ok: true } });
  pushRecords({ type: "agent_end" });
  pushRecords(undefined);
  expect(events.map((event) => event.type)).toEqual(["message_start", "agent_end"]);
  expect(responses).toEqual([{ type: "response", id: "c1", command: "get_state", success: true, data: { ok: true } }]);
  client.close();
});

test("DaemonClient.attach delivers queue_update and blocked dialogs arriving in the same chunk as attached, and reportFile clears empty paths", async () => {
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };

  const connectPromise = DaemonClient.connect(link, { onSession: () => undefined });
  pushStdout(`${JSON.stringify({ type: "hello", pid: 42, sessions: [] })}\n`);
  const daemon = await connectPromise;

  const attachPromise = daemon.attach({ cwd: "/repo", agentId: "pi" });
  const attachReq = JSON.parse(written.at(-1)!);
  const session = {
    id: "s1",
    title: "Queued run",
    cwd: "/repo",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access" as const,
    status: "blocked" as const,
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: 1,
    lastActive: 2,
  };

  // Coalesce `attached` + replayed `queue_update` + replayed `extension_ui_request` into a single stdout chunk.
  pushStdout(
    [
      JSON.stringify({ id: attachReq.id, type: "attached", session }),
      JSON.stringify({
        type: "out",
        sessionId: "s1",
        line: JSON.stringify({ type: "queue_update", steering: ["steer-1"], followUp: ["follow-1", "follow-2"] }),
      }),
      JSON.stringify({
        type: "out",
        sessionId: "s1",
        line: JSON.stringify({ type: "extension_ui_request", id: "dlg1", method: "confirm", title: "Allow?", message: "ls" }),
      }),
      "",
    ].join("\n"),
  );

  const attached = await attachPromise;
  const events: Array<Record<string, unknown>> = [];
  const dialogs: Array<Record<string, unknown>> = [];
  const client = new PiClient(attached.transport, {
    onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    onUiRequest: (req) => dialogs.push(req as unknown as Record<string, unknown>),
    onExit: () => undefined,
  });
  await new Promise<void>((resolve) => queueMicrotask(resolve));

  expect(events).toEqual([{ type: "queue_update", steering: ["steer-1"], followUp: ["follow-1", "follow-2"] }]);
  expect(dialogs).toEqual([{ type: "extension_ui_request", id: "dlg1", method: "confirm", title: "Allow?", message: "ls" }]);

  daemon.reportFile("s1", "/sessions/one.jsonl");
  expect(JSON.parse(written.at(-1)!)).toEqual({ type: "file", sessionId: "s1", file: "/sessions/one.jsonl" });
  daemon.reportFile("s1", undefined);
  expect(JSON.parse(written.at(-1)!)).toEqual({ type: "file", sessionId: "s1", file: null });

  client.close();
});

test("DaemonClient routes attach-scoped replay only to the attaching stream while live output broadcasts", async () => {
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };

  const connectPromise = DaemonClient.connect(link, { onSession: () => undefined });
  pushStdout(`${JSON.stringify({ type: "hello", pid: 42, sessions: [] })}\n`);
  const daemon = await connectPromise;
  const session = {
    id: "s1",
    title: "Split run",
    cwd: "/repo",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access" as const,
    status: "working" as const,
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: 1,
    lastActive: 2,
  };
  const attachFirst = daemon.attach({ id: "s1", cwd: "/repo", agentId: "pi" });
  const firstReq = JSON.parse(written.at(-1)!);
  pushStdout(`${JSON.stringify({ id: firstReq.id, type: "attached", session })}\n`);
  const first = await attachFirst;
  const firstEvents: Array<Record<string, unknown>> = [];
  const firstClient = new PiClient(first.transport, {
    onEvent: (event) => firstEvents.push(event as unknown as Record<string, unknown>),
    onUiRequest: () => undefined,
    onExit: () => undefined,
  });
  await new Promise<void>((resolve) => queueMicrotask(resolve));

  const attachSecond = daemon.attach({ id: "s1", cwd: "/repo", agentId: "pi" });
  const secondReq = JSON.parse(written.at(-1)!);
  const user = { role: "user", content: [{ type: "text", text: "think" }], timestamp: 100 };
  pushStdout(
    [
      JSON.stringify({ id: secondReq.id, type: "attached", session }),
      JSON.stringify({ type: "out", sessionId: "s1", attachId: secondReq.id, line: JSON.stringify({ type: "agent_start" }) }),
      JSON.stringify({ type: "out", sessionId: "s1", attachId: secondReq.id, line: JSON.stringify({ type: "message_start", message: user }) }),
      JSON.stringify({ type: "out", sessionId: "s1", attachId: secondReq.id, line: JSON.stringify({ type: "message_end", message: user }) }),
      "",
    ].join("\n"),
  );
  const second = await attachSecond;
  const secondEvents: Array<Record<string, unknown>> = [];
  const secondClient = new PiClient(second.transport, {
    onEvent: (event) => secondEvents.push(event as unknown as Record<string, unknown>),
    onUiRequest: () => undefined,
    onExit: () => undefined,
  });
  await new Promise<void>((resolve) => queueMicrotask(resolve));

  expect(firstEvents).toEqual([]);
  expect(secondEvents.map((event) => event.type)).toEqual(["agent_start", "message_start", "message_end"]);

  const update = { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } };
  pushStdout(`${JSON.stringify({ type: "out", sessionId: "s1", line: JSON.stringify(update) })}\n`);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  expect(firstEvents.map((event) => event.type)).toEqual(["message_update"]);
  expect(secondEvents.map((event) => event.type)).toEqual(["agent_start", "message_start", "message_end", "message_update"]);

  const before = written.length;
  first.transport.write(`${JSON.stringify({ id: "c9", type: "get_state" })}\n`);
  second.transport.write(`${JSON.stringify({ id: "c9", type: "get_state" })}\n`);
  expect(JSON.parse(written[before])).toMatchObject({ type: "in", sessionId: "s1", streamId: firstReq.id });
  expect(JSON.parse(written[before + 1])).toMatchObject({ type: "in", sessionId: "s1", streamId: secondReq.id });

  firstClient.close();
  secondClient.close();
});

test("DaemonClient.startSession resolves on the session-shaped response, which stays a push too", async () => {
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };

  const pushed: string[] = [];
  const connectPromise = DaemonClient.connect(link, { onSession: (session) => pushed.push(session.id) });
  pushStdout(`${JSON.stringify({ type: "hello", pid: 42, sessions: [] })}\n`);
  const daemon = await connectPromise;

  const startPromise = daemon.startSession({ persona: true, personaId: "nsh", personaName: "nsh", personaDescription: "Native shell helper", agentId: "pi" });
  const startReq = JSON.parse(written.at(-1)!);
  expect(startReq).toMatchObject({
    type: "start_session",
    input: {
      persona: true,
      personaId: "nsh",
      personaName: "nsh",
      personaDescription: "Native shell helper",
      agentId: "pi",
    },
  });
  const session = {
    id: "s_pip",
    title: "Pip",
    cwd: "/Users/pip/.pipi/persona",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    persona: true,
    personaId: "default",
    runtimeMode: "full-access" as const,
    status: "idle" as const,
    unread: false,
    loaded: false,
    depth: 0,
    createdAt: 1,
    lastActive: 2,
  };

  // The daemon pushes the new session to every client, then answers the call
  // with the same session record — that frame is a push and the response alike.
  pushStdout(
    [
      JSON.stringify({ type: "session", session }),
      JSON.stringify({ id: startReq.id, type: "session", session }),
      "",
    ].join("\n"),
  );

  expect((await startPromise).id).toBe("s_pip");
  expect(pushed).toEqual(["s_pip", "s_pip"]);
  expect(daemon.session("s_pip")?.personaId).toBe("default");
});

test("DaemonClient coalesces session bursts without reordering removals", async () => {
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };
  const calls: string[] = [];
  const connectPromise = DaemonClient.connect(link, {
    onSession: (session) => calls.push(`single:${session.id}:${session.title}`),
    onSessions: (sessions) => calls.push(`batch:${sessions.map((session) => `${session.id}:${session.title}`).join(",")}`),
    onSessionRemoved: (sessionId) => calls.push(`removed:${sessionId}`),
  });
  pushStdout(`${JSON.stringify({ type: "hello", pid: 42, sessions: [] })}\n`);
  const daemon = await connectPromise;
  calls.length = 0;

  const session = (id: string, title = id) => ({
    id,
    title,
    cwd: "/repo",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access" as const,
    status: "idle" as const,
    unread: false,
    loaded: false,
    depth: 0,
    createdAt: 1,
    lastActive: 2,
  });
  const frames = Array.from({ length: 220 }, (_, index) => JSON.stringify({ type: "session", session: session(`s_${index}`, "old") }));
  frames[0] = JSON.stringify({ type: "session", session: session("s_0", "first") });
  frames.push(JSON.stringify({ type: "session", session: session("s_0", "latest") }));
  frames.push(JSON.stringify({ type: "session_removed", sessionId: "s_10" }));
  frames.push(JSON.stringify({ type: "sessions_updated", sessions: [session("s_11", "after-remove"), session("s_220", "bulk")] }));
  pushStdout(`${frames.join("\n")}\n`);
  expect(calls).toEqual([]);
  await new Promise<void>((resolve) => queueMicrotask(resolve));

  const firstBatch = `batch:${["s_0:latest", ...Array.from({ length: 219 }, (_, index) => `s_${index + 1}:old`)].join(",")}`;
  expect(calls).toEqual([firstBatch, "removed:s_10", "batch:s_11:after-remove,s_220:bulk"]);
  expect(daemon.session("s_0")?.title).toBe("latest");
  expect(daemon.session("s_10")).toBeUndefined();
});

test("DaemonClient marks a deferred stale daemon and treats its upgrade restart as expected", async () => {
  const { transport, written, say, die } = pipe();
  const connectPromise = DaemonClient.connect(transport, { onSession: () => undefined });
  say({ type: "link", staleDaemon: true, daemonFingerprint: "old", expectedFingerprint: "new" });
  say({ type: "hello", sessions: [] });
  const daemon = await connectPromise;
  expect(daemon.needsUpgrade()).toBe(true);

  const attachPromise = daemon.attach({ cwd: "/work", agentId: "pi" });
  const attachReq = JSON.parse(written.at(-1)!);
  const session = {
    id: "s_idle",
    title: "Idle",
    cwd: "/work",
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access" as const,
    status: "idle" as const,
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: 1,
    lastActive: 2,
  };
  say({ id: attachReq.id, type: "attached", session });
  const attached = await attachPromise;
  let exit: Exit | undefined;
  attached.transport.onExit((e) => {
    exit = e;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const restartPromise = daemon.restartIfIdle();
  const restartReq = JSON.parse(written.at(-1)!);
  expect(restartReq.type).toBe("shutdown_if_idle");
  say({ id: restartReq.id, type: "ok", shuttingDown: true });
  expect(await restartPromise).toBe(true);

  die();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(exit).toMatchObject({ code: 1, expected: true });
});

test("stageUser shows the user bubble immediately, preserves its row and id on echo, strips handoff context, and keeps pre-echo wake turns ahead of it", () => {
  const t = new Transcript();
  const stagedId = t.stageUser("你好，先显示气泡", 0);
  expect(stagedId).toBeDefined();
  const stagedRow = t.rows()[0];
  expect(stagedRow).toMatchObject({ kind: "user", id: stagedId, text: "你好，先显示气泡", images: 0 });
  expect(t.hasStagedUser()).toBe(true);

  // An Antigravity idle-wake turn (`turnStart: true`) arriving before `message_start(user)` lands ahead of the staged prompt.
  const wakeMsg = {
    role: "assistant",
    turnStart: true,
    content: [{ type: "text", text: "后台任务已完成。" }],
    stopReason: "stop",
    timestamp: 10,
  } as never;
  t.apply({ type: "message_start", message: { role: "assistant", turnStart: true, content: [] } as never });
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } } as never);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "后台任务已完成。" } } as never);
  t.apply({ type: "message_end", message: wakeMsg });
  t.apply({ type: "agent_settled", aborted: false });

  expect(t.hasStagedUser()).toBe(true);
  expect(t.rows().map((r) => ({ kind: r.kind, text: "text" in r ? r.text : "" }))).toEqual([
    { kind: "text", text: "后台任务已完成。" },
    { kind: "user", text: "你好，先显示气泡" },
  ]);

  // Echoing with Portable Context Handoff + Pi image notes keeps the exact same staged row object and id.
  const echoedWire = [
    '<conversation_handoff from="Pi" to="Claude Code">',
    "Portable context handoff from Pi to Claude Code.",
    "</conversation_handoff>",
    "",
    "User message:",
    "你好，先显示气泡",
    "",
    "[Image: original 1914x2040, displayed at 1876x2000. Multiply coordinates by 1.02 to map to original image.]",
  ].join("\n");
  expect(withoutPreamble(withoutImageNotes(echoedWire))).toBe("你好，先显示气泡");

  t.apply({ type: "message_start", message: { role: "user", content: echoedWire, timestamp: 20 } });
  expect(t.hasStagedUser()).toBe(false);
  expect(t.rows()[1]).toBe(stagedRow);
  expect(t.rows()[1].id).toBe(stagedId);
  // Once confirmed, `dropStagedUser` is a no-op.
  expect(t.dropStagedUser(stagedId)).toBe(false);

  // Template expansion updates the staged row in-place under the same id; refused prompts drop cleanly.
  const cmdId = t.stageUser("/fix-tests", 0);
  t.apply({ type: "message_start", message: { role: "user", content: "Run tests and fix failures.", timestamp: 30 } });
  expect(t.rows().at(-1)).toMatchObject({ kind: "user", id: cmdId, text: "Run tests and fix failures.", images: 0 });

  const refusedId = t.stageUser("refuse this", 0);
  expect(t.rows()).toHaveLength(4);
  expect(t.dropStagedUser(refusedId)).toBe(true);
  expect(t.rows()).toHaveLength(3);

  // Reloading from disk also strips `<conversation_handoff>` from saved user messages.
  const reloaded = new Transcript();
  reloaded.load([{ role: "user", content: echoedWire, timestamp: 20 }]);
  expect(reloaded.rows()).toEqual([{ kind: "user", id: reloaded.rows()[0].id, text: "你好，先显示气泡", images: 0, at: 20 }]);
});

test("a mid-turn assistant message_start between send and echo commits the bubble once — the echo confirms it in place", () => {
  const t = new Transcript();
  const stagedId = t.stageUser("say hi", 0);
  const stagedRow = t.rows()[0];
  expect(stagedRow).toMatchObject({ kind: "user", id: stagedId, text: "say hi", images: 0 });

  // A second message inside a wake turn carries no `turnStart` — ACP's ordering
  // when the daemon breathes between send and echo. It promotes the staged row
  // into the rows on the spot.
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } } as never);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "wake" } } as never);
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "wake" }], stopReason: "stop", timestamp: 10 } as never });
  expect(t.hasStagedUser()).toBe(false);
  expect(t.hasUnconfirmedUser()).toBe(true);
  expect(t.rows().map((r) => ({ kind: r.kind, id: r.id }))).toEqual([
    { kind: "user", id: stagedId },
    { kind: "text", id: t.rows()[1].id },
  ]);

  // The echo confirms the already-placed row: same object, same id, no twin —
  // a second row would mount a second bubble and replay the send's entrance.
  t.apply({ type: "message_start", message: { role: "user", content: "say hi", timestamp: 20 } as never });
  expect(t.hasUnconfirmedUser()).toBe(false);
  const userRows = t.rows().filter((r) => r.kind === "user");
  expect(userRows).toHaveLength(1);
  expect(userRows[0]).toBe(stagedRow);
});

test("a committed echo survives a transcript swap as staged, then confirms by id", () => {
  const t = new Transcript();
  const stagedId = t.stageUser("say hi", 0);
  const stagedRow = t.rows()[0];
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });

  // The transcript is replaced (attach/landing) before the echo: the promoted
  // row is not in the new rows, so it re-waits staged with its id.
  const next = new Transcript();
  next.load([]);
  t.carryStagedTo(next);
  expect(next.rows()).toEqual([stagedRow]);
  expect(next.hasStagedId(stagedId)).toBe(true);

  next.apply({ type: "message_start", message: { role: "user", content: "say hi", timestamp: 20 } as never });
  expect(next.rows().filter((r) => r.kind === "user")).toHaveLength(1);
  expect(next.rows()[0].id).toBe(stagedId);
});

test("a promoted bubble the replacement already echoes is not carried twice", () => {
  const t = new Transcript();
  t.stageUser("say hi", 0);
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });

  const echoAt = Date.now() + 1;
  const next = new Transcript();
  next.load([{ role: "user", content: "say hi", timestamp: echoAt } as never]);
  t.carryStagedTo(next, echoAt);
  expect(next.rows().filter((r) => r.kind === "user")).toHaveLength(1);
});

test("unanchored history outside a local send's open time window cannot acknowledge it", () => {
  const t = new Transcript(undefined, { persona: () => true });
  const waiting = t.stageUser("继续");
  const sentAt = (t.rows()[0] as Extract<Row, { kind: "user" }>).at!;
  t.load([sentAt - 60_000, sentAt, sentAt + 60_000].map((timestamp) => ({ role: "user", content: "继续", timestamp })));
  expect(t.rows()).toHaveLength(4);
  expect(t.rows().at(-1)).toMatchObject({ id: waiting, deliveryState: "failed" });
});

for (const operation of ["load", "carry"] as const) {
  test(`${operation} only confirms as many identical sends as the persisted tail actually added`, () => {
    const t = new Transcript(undefined, { persona: () => true });
    const now = Date.now();
    const send = (timestamp: number) => ({ role: "user" as const, content: "继续", timestamp });
    const earlier = send(now - 60_000);
    const original = send(now - 10_000);
    t.load([original]);
    const originalId = t.rows()[0].id;
    const first = t.stageUser("继续");
    t.commitStagedUsers();
    const waiting = t.stageUser("继续")!;
    t.setDeliveryPayload(waiting, { text: "继续", wire: "继续", images: [], mode: "steer", ids: [waiting] });

    const next = operation === "load" ? t : new Transcript();
    next.load([earlier, original, send(now - 1_000)]);
    if (operation === "carry") t.carryStagedTo(next);
    const users = next.rows().filter((row) => row.kind === "user");
    expect(users).toHaveLength(4);
    expect(new Set(users.map((row) => row.id)).size).toBe(4);
    expect(users[0].at).toBe(earlier.timestamp);
    expect(users[1].at).toBe(original.timestamp);
    expect(users.at(-1)).toMatchObject({ id: waiting, text: "继续", deliveryPayload: { ids: [waiting] } });
    if (operation === "load") expect(users.at(-1)?.deliveryState).toBe("failed");
    else {
      expect(users.slice(1).map((row) => row.id)).toEqual([originalId, first, waiting]);
      expect(next.hasStagedId(waiting)).toBe(true);
    }
  });
}

test("a same-millisecond snapshot counts each identical wire occurrence once", () => {
  const t = new Transcript();
  const msg = { role: "user" as const, content: "继续", timestamp: Date.now() };
  t.load([msg]);
  t.stageUser("继续");
  const waiting = t.stageUser("继续")!;
  const next = new Transcript();
  next.load([msg, msg]);
  t.carryStagedTo(next);
  expect(next.rows()).toHaveLength(3);
  expect(new Set(next.rows().map((row) => row.id)).size).toBe(3);
  expect(next.rows().at(-1)?.id).toBe(waiting);
});

test("a reloaded trailing user message absorbs its exact replay echo but never a same-text resend", () => {
  const t = new Transcript();
  t.load([{ role: "user", content: [{ type: "text", text: "ok" }], timestamp: 100 } as never], true);

  // The external bridge puts this user message in `get_messages` before its
  // echo finishes replaying. Replayed once, twice, or with an equivalent
  // content shape, it is still the one wire message already on screen.
  for (const content of [[{ type: "text", text: "ok" }], "ok", [{ type: "text", text: "ok" }]]) {
    t.apply({ type: "message_start", message: { role: "user", content, timestamp: 100 } as never });
  }
  expect(t.rows().filter((row) => row.kind === "user")).toHaveLength(1);

  // A person really sending the same words again is a different wire message:
  // its different timestamp must never be mistaken for the replayed echo.
  t.apply({ type: "message_start", message: { role: "user", content: "ok", timestamp: 101 } as never });
  expect(t.rows().filter((row) => row.kind === "user")).toHaveLength(2);

  // Even a pathological same-millisecond resend survives when the person's own
  // send staged a fresh optimistic bubble: that waiting row proves the exact
  // echo is a new send rather than replay of the snapshot's copy.
  const resent = new Transcript();
  resent.load([{ role: "user", content: "ok", timestamp: 100 } as never], true);
  resent.stageUser("ok", 0);
  resent.apply({ type: "message_start", message: { role: "user", content: "ok", timestamp: 100 } as never });
  expect(resent.rows().filter((row) => row.kind === "user")).toHaveLength(2);
});

test("a queued staged bubble reconciles with the agent's queue: delivered echoes keep it, recalls withdraw it", () => {
  const t = new Transcript();
  const first = t.stageUser("steer this", 0);
  const second = t.stageUser("follow up on this", 0);
  t.markStagedQueued(first);
  t.markStagedQueued(second);
  // Confirmed into the agent's queue, neither expects a run or an echo of its own any
  // time soon: a settle arriving over them is the run's real end, not a stale one.
  expect(t.hasPendingUser()).toBe(false);

  // Both queued: the queue covers them, nothing is marked for withdrawal.
  t.reconcileQueue(["steer this"], ["follow up on this"]);
  expect(t.dropDeadline()).toBeUndefined();
  expect(t.rows().filter((r) => r.kind === "user")).toHaveLength(2);

  // The steering one is delivered first though it was queued second-in-line:
  // its echo finds its own bubble by content, out of send order.
  t.reconcileQueue([], ["follow up on this"]);
  expect(t.dropDeadline()).toBeGreaterThan(Date.now());
  t.apply({ type: "message_start", message: { role: "user", content: "steer this", timestamp: 10 } });
  // The echo committed its own bubble under the same id; the still-queued one stays staged behind it.
  expect(t.rows()[0]).toMatchObject({ kind: "user", id: first, text: "steer this" });
  expect(t.dropDeadline()).toBeUndefined();
  expect(t.rows().filter((r) => r.kind === "user")).toHaveLength(2);

  // The follow-up's turn ends the run with its bubble still staged and queued:
  // `commitStagedUsers` must not promote it — its own echo does.
  t.commitStagedUsers();
  expect(t.rows().filter((r) => r.kind === "user")).toHaveLength(2);
  expect(t.hasStagedUser()).toBe(true);

  // Recalled before delivery: the queue's `clear_queue` answer drops its bubble at once.
  t.reconcileQueue([], []);
  t.dropQueuedMatching(["follow up on this"]);
  expect(t.hasStagedUser()).toBe(false);
  const users = t.rows().filter((r) => r.kind === "user");
  expect(users).toHaveLength(1);
  expect(users[0]).toMatchObject({ id: first, text: "steer this" });

  // A dequeue whose echo never lands (the run died between them) withdraws after the grace.
  const orphan = t.stageUser("lost message", 0);
  t.markStagedQueued(orphan);
  t.reconcileQueue([], []);
  expect(t.hasPendingUser()).toBe(false);
  expect(t.rows().some((r) => r.kind === "user" && "text" in r && r.text === "lost message")).toBe(true);
  const past = Date.now() + 3100;
  const realNow = Date.now;
  Date.now = () => past;
  try {
    expect(t.sweepDrops()).toBe(true);
  } finally {
    Date.now = realNow;
  }
  expect(t.rows().some((r) => r.kind === "user" && "text" in r && r.text === "lost message")).toBe(false);
});

test("two identical queued messages: dequeuing the first must not doom the still-queued second", () => {
  // The queue delivers oldest-first, so when one of two identical copies leaves
  // the wire the remaining slot covers the newest bubble — the oldest is the one
  // in flight. Consuming cover oldest-first would arm the still-queued copy for
  // withdrawal instead, and the sweep would vanish it before its turn came.
  const t = new Transcript();
  const first = t.stageUser("继续", 0);
  const second = t.stageUser("继续", 0);
  t.markStagedQueued(first);
  t.markStagedQueued(second);

  t.reconcileQueue([], ["继续", "继续"]);
  expect(t.dropDeadline()).toBeUndefined();

  // The first is dequeued for delivery: one copy remains in the queue.
  // The first (being delivered) arms its echo grace; the second keeps covered.
  t.reconcileQueue([], ["继续"]);

  // The echo of the first arrives and is adopted.
  t.apply({ type: "message_start", message: { role: "user", content: "继续", timestamp: 10 } } as never);

  // Past the grace: nothing is swept — the second bubble is still legitimately queued.
  const realNow = Date.now;
  Date.now = () => realNow() + 3100;
  try {
    expect(t.sweepDrops()).toBe(false);
  } finally {
    Date.now = realNow;
  }
  expect(t.rows().filter((r) => r.kind === "user" && (r as { text?: string }).text === "继续").length).toBe(2);

  // The second one dequeues in its turn: its bubble is marked, then the echo adopts it.
  t.reconcileQueue([], []);
  expect(t.dropDeadline()).toBeGreaterThan(Date.now());
  t.apply({ type: "message_start", message: { role: "user", content: "继续", timestamp: 11 } } as never);
  expect(t.rows().filter((r) => r.kind === "user" && (r as { text?: string }).text === "继续").length).toBe(2);
});

test("a pending native tool snapshot resumes partial argument JSON beside a completed result", () => {
  const t = new Transcript();
  const done = { type: "toolCall" as const, id: "first", name: "read", arguments: { path: "a" } };
  const pending = { type: "toolCall" as const, id: "second", name: "read", arguments: {}, partialJson: '{"path":"src/' };
  t.load([
    { role: "assistant", stopReason: "pending", content: [done, pending] } as never,
    { role: "toolResult", toolCallId: done.id, toolName: done.name, content: [{ type: "text", text: "ok" }], isError: false, timestamp: Date.now() },
  ]);
  expect(t.rows()).toMatchObject([
    { id: "first", status: "done", output: "ok" },
    { id: "second", status: "call", args: { path: "src/" }, incompleteArg: "path" },
  ]);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: 'main.ts"}' } } as never);
  expect(t.rows()[1]).toMatchObject({ id: "second", status: "call", args: { path: "src/main.ts" } });
  expect("incompleteArg" in t.rows()[1]).toBe(false);
  t.apply({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [done, { ...pending, arguments: { path: "src/main.ts" } }] } } as never);
  expect(t.rows()).toMatchObject([
    { id: "first", status: "done", output: "ok" },
    { id: "second", status: "queued", args: { path: "src/main.ts" } },
  ]);
});

test("a pending assistant message in get_messages rebuilds the live stream so deltas keep their rows", () => {
  // What the bridge carries mid-turn: the turn's settled messages — tool
  // results ahead of the one assistant message calling them — and the
  // in-flight message as a `stopReason: "pending"` snapshot, open blocks
  // marked `streaming`, running calls `background`.
  const live = new Transcript();
  const liveUpdate = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  live.apply({ type: "message_start", message: { role: "user", content: "go", timestamp: 1 } });
  live.apply({ type: "message_end", message: { role: "user", content: "go", timestamp: 1 } });
  live.apply({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", turnStart: true } as never });
  liveUpdate({ type: "thinking_start", contentIndex: 0 });
  liveUpdate({ type: "thinking_delta", contentIndex: 0, delta: "Plan: read." });
  liveUpdate({ type: "thinking_end", contentIndex: 0, content: "Plan: read." });
  liveUpdate({ type: "text_start", contentIndex: 1 });
  liveUpdate({ type: "text_delta", contentIndex: 1, delta: "First I'll read. " });
  liveUpdate({ type: "text_end", contentIndex: 1, content: "First I'll read. " });
  liveUpdate({ type: "toolcall_start", contentIndex: 2, id: "c1", toolName: "read" });
  liveUpdate({ type: "toolcall_end", contentIndex: 2, toolCall: { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } } });
  live.apply({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a.ts" } });
  live.apply({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  live.apply({ type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 } as never });
  liveUpdate({ type: "text_start", contentIndex: 3 });
  liveUpdate({ type: "text_delta", contentIndex: 3, delta: "Now the answer " });

  // Re-attached: the same turn, rebuilt from history plus the pending snapshot.
  const fresh = new Transcript();
  fresh.load(
    [
      { role: "user", content: "go", timestamp: 1 } as never,
      { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 } as never,
      {
        role: "assistant",
        turnStart: true,
        stopReason: "pending",
        content: [
          { type: "thinking", thinking: "Plan: read." },
          { type: "text", text: "First I'll read. " },
          { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
          { type: "text", text: "Now the answer ", streaming: true },
        ],
        timestamp: 3,
      } as never,
    ],
    true,
  );
  expect(fresh.rows()).toMatchObject([
    { kind: "user", text: "go" },
    { kind: "thinking", text: "Plan: read.", streaming: false, turnStart: true },
    { kind: "text", text: "First I'll read. ", streaming: false },
    { kind: "tool", id: "c1", status: "done", output: "ok" },
    { kind: "text", text: "Now the answer ", streaming: true },
  ]);

  // The stash's row ids win where the conversations pair up (`succeed`), and
  // the stream the attach missed goes on writing to them — no phantom row.
  fresh.adopt(live.rows());
  const update = (assistantMessageEvent: object) => fresh.apply({ type: "message_update", assistantMessageEvent } as never);
  update({ type: "text_delta", contentIndex: 3, delta: "lands whole." });
  expect(fresh.rows()).toHaveLength(5);
  expect(fresh.rows().at(-1)).toMatchObject({ kind: "text", text: "Now the answer lands whole.", streaming: true });

  // The message's own end settles its rows — a final answer, its turn measured.
  fresh.apply({
    type: "message_end",
    message: {
      role: "assistant",
      turnStart: true,
      stopReason: "stop",
      content: [
        { type: "thinking", thinking: "Plan: read." },
        { type: "text", text: "First I'll read. " },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
        { type: "text", text: "Now the answer lands whole." },
      ],
      timestamp: 4,
    } as never,
  });
  fresh.apply({ type: "agent_settled" });
  const rows = fresh.rows();
  expect(rows).toHaveLength(5);
  expect(rows.at(-1)).toMatchObject({ kind: "text", text: "Now the answer lands whole.", streaming: false, final: true });
});

test("sameVisualRows is invariant to object key order and live-only compaction estimate text, and firstVisualRowDiff pinpoints real diffs", () => {
  const snapRows: Row[] = [
    { kind: "user", id: "u-1", text: "compact", images: 0 },
    { kind: "summary", id: "c-1", title: "Context compacted from 120k tokens", text: "summary body" },
    {
      kind: "tool",
      id: "call_1",
      callId: "call_1",
      name: "read",
      args: { b: 2, a: 1 },
      status: "done",
      output: "ok",
      images: 0,
      details: { y: [1, { z: 3, x: 2 }], w: true },
      turnStart: true,
      turnMs: 850,
    },
  ];
  const histRows: Row[] = [
    { kind: "user", id: "u-99", text: "compact", images: 0, queued: false },
    { kind: "summary", id: "c-99", title: "Context compacted from 120k to about 28k tokens", text: "summary body" },
    {
      turnMs: 1200,
      turnStart: true,
      kind: "tool",
      id: "call_99",
      callId: "call_1",
      name: "read",
      args: { a: 1, b: 2 },
      status: "done",
      output: "ok",
      images: 0,
      durationMs: 42,
      t0: 1000,
      details: { w: true, y: [1, { x: 2, z: 3 }] },
    },
  ];
  expect(sameVisualRows(snapRows, histRows)).toBe(true);
  expect(firstVisualRowDiff(snapRows, histRows)).toBeUndefined();

  const changed: Row[] = [histRows[0]!, histRows[1]!, { ...(histRows[2] as Extract<Row, { kind: "tool" }>), output: "different" }];
  expect(sameVisualRows(snapRows, changed)).toBe(false);
  expect(firstVisualRowDiff(snapRows, changed)).toMatchObject({ index: 2, a: { output: "ok" }, b: { output: "different" } });
});

test("Transcript.adopt preserves === row and display-row references for unchanged turns and pairs tool calls by wire callId without collisions", () => {
  // Snapshot missed Turn 1's `item_0` call, so its Turn 2 call got id `item_0` (callId `item_0`).
  // Agent history includes Turn 1's `item_0` AND Turn 2's `item_0#2` (callId `item_0`) plus a repeated "continue" prompt.
  const before = new Transcript();
  before.load(
    [
      { role: "user", content: "continue", timestamp: 1 } as never,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "First reply" }], timestamp: 2 } as never,
      { role: "user", content: "continue", timestamp: 3 } as never,
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "item_0", name: "bash", arguments: { command: "ls" } }],
        timestamp: 4,
      } as never,
      { role: "toolResult", toolCallId: "item_0", toolName: "bash", content: [{ type: "text", text: "a.ts" }], isError: false, timestamp: 5 } as never,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Listed files." }], timestamp: 6 } as never,
    ],
    false,
  );
  const beforeRows = before.rows();
  const stabilize = stableDisplayRows();
  const beforeDisplay = stabilize(buildDisplayRows(beforeRows, false));

  // Case 1: History extends `before` with a new turn — every earlier row AND projected DisplayRow stays `===` identical!
  const extended = new Transcript();
  extended.load(
    [
      { role: "user", content: "continue", timestamp: 1 } as never,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "First reply" }], timestamp: 2 } as never,
      { role: "user", content: "continue", timestamp: 3 } as never,
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "item_0", name: "bash", arguments: { command: "ls" } }],
        timestamp: 4,
      } as never,
      { role: "toolResult", toolCallId: "item_0", toolName: "bash", content: [{ type: "text", text: "a.ts" }], isError: false, timestamp: 5 } as never,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Listed files." }], timestamp: 6 } as never,
      { role: "user", content: "next question", timestamp: 7 } as never,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Next answer." }], timestamp: 8 } as never,
    ],
    false,
  );
  extended.adopt(beforeRows);
  const extRows = extended.rows();
  for (let i = 0; i < beforeRows.length; i++) {
    expect(extRows[i]).toBe(beforeRows[i]);
  }
  const extDisplay = stabilize(buildDisplayRows(extRows, false));
  for (let i = 0; i < beforeDisplay.length; i++) {
    expect(extDisplay[i]).toBe(beforeDisplay[i]);
  }

  // Case 2: History had an earlier `item_0` tool call that shifted Turn 2's minted id to `item_0#2`.
  // `adopt` reclaims `item_0` for Turn 2's tool row without colliding with Turn 1's inserted tool row!
  const shifted = new Transcript();
  shifted.load(
    [
      { role: "user", content: "continue", timestamp: 1 } as never,
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "item_0", name: "read", arguments: { path: "pkg.json" } }],
        timestamp: 1.5,
      } as never,
      { role: "toolResult", toolCallId: "item_0", toolName: "read", content: [{ type: "text", text: "{}" }], isError: false, timestamp: 1.8 } as never,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "First reply" }], timestamp: 2 } as never,
      { role: "user", content: "continue", timestamp: 3 } as never,
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "item_0", name: "bash", arguments: { command: "ls" } }],
        timestamp: 4,
      } as never,
      { role: "toolResult", toolCallId: "item_0", toolName: "bash", content: [{ type: "text", text: "a.ts" }], isError: false, timestamp: 5 } as never,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Listed files." }], timestamp: 6 } as never,
    ],
    false,
  );
  shifted.adopt(beforeRows);
  const shiftedTools = shifted.rows().filter((r) => r.kind === "tool");
  expect(shiftedTools).toHaveLength(2);
  // Unique ids preserved, and Turn 2's bash call kept its `item_0` id and exact `===` row reference!
  expect(new Set(shifted.rows().map((r) => r.id)).size).toBe(shifted.rows().length);
  expect(shiftedTools[1]).toBe(beforeRows.find((r) => r.kind === "tool"));
});

test("Transcript.adopt's shared-prefix fast path pairs and renames exactly as the whole-array matcher", () => {
  // A warm switch reloads a conversation whose leading rows the reader already
  // has on screen. The shortcut pairs those positionally and runs the signature
  // matching on the diverged tail only; every case below must come out exactly as
  // the whole-array matcher does, ids included (INV-20).
  const history = (turns: number, salt = "") => {
    const out: unknown[] = [];
    for (let t = 0; t < turns; t++) {
      out.push(
        { role: "user", content: `Question ${t}${salt}`, timestamp: t * 10 + 1 },
        {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: `Weighing ${t}${salt}` },
            { type: "toolCall", id: `call_${t}`, name: "read", arguments: { path: `f${t}.ts`, offset: 1 } },
          ],
          timestamp: t * 10 + 2,
        },
        { role: "toolResult", toolCallId: `call_${t}`, toolName: "read", content: [{ type: "text", text: `out ${t}${salt}` }], isError: false, timestamp: t * 10 + 3 },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Answer ${t}${salt}` }], timestamp: t * 10 + 4 },
      );
    }
    return out;
  };
  /** Both matchers over the same pair of loads: the shortcut may change nothing at all. */
  const compare = (before: unknown[], fresh: unknown[]) => {
    const shown = new Transcript();
    shown.load(before as never, false);
    const beforeRows = shown.rows();
    const fast = new Transcript();
    fast.load(fresh as never, false);
    fast.adopt(beforeRows);
    const full = new Transcript();
    full.load(fresh as never, false);
    full.adopt(beforeRows, { full: true });
    // Each fresh load mints its own ids for unpaired rows, so pair by which row of
    // the conversation on screen each result took: the fast and full matchers must
    // agree on that for every row, and on what every row then says.
    const shared = new Map(beforeRows.map((row, at) => [row.id, at]));
    const shape = (transcript: Transcript) => transcript.rows().map((row) => `${row.kind}:${shared.get(row.id) ?? "-"}`);
    const words = (transcript: Transcript) => transcript.rows().map((row) => ("text" in row ? row.text : "output" in row ? row.output : ""));
    expect(shape(fast)).toEqual(shape(full));
    expect(words(fast)).toEqual(words(full));
    return { beforeRows, fast };
  };

  // A shared prefix with one appended turn: every row the reader already had keeps
  // its id and its exact object, and the new tail keeps its freshly minted one.
  const appended = compare(history(6), [...history(6), { role: "user", content: "and one more", timestamp: 99 }]);
  for (let i = 0; i < appended.beforeRows.length; i++) {
    expect(appended.fast.rows()[i]).toBe(appended.beforeRows[i]);
    expect(appended.fast.rows()[i].id).toBe(appended.beforeRows[i].id);
  }
  expect(appended.fast.rows().at(-1)).toMatchObject({ kind: "user", text: "and one more" });
  expect(appended.fast.rows().at(-1)!.id).not.toBe(appended.beforeRows.at(-1)!.id);

  // Mid-conversation edits diverge in the middle: the rows before and after the
  // edited one still pair up (as the same objects), so the reader keeps every fold
  // and cell they had, and only the rewritten row takes a minted id.
  const edited = history(6);
  edited[11] = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Answer 2, rewritten" }], timestamp: 24 };
  const midEdit = compare(history(6), edited);
  for (let i = 0; i < midEdit.beforeRows.length; i++) {
    if (i === 11) continue;
    expect(midEdit.fast.rows()[i]).toBe(midEdit.beforeRows[i]);
  }
  expect(midEdit.fast.rows()[11]).toMatchObject({ kind: "text", text: "Answer 2, rewritten" });
  expect(midEdit.fast.rows()[11].id).not.toBe(midEdit.beforeRows[11].id);

  // Wholly different conversations share no prefix, so the whole array is matched.
  compare(history(5, ""), history(5, " other"));

  // A message the reader already had and the new tail says leaves its signature on
  // both sides of the boundary: the shortcut stands down and the whole array pairs.
  const repeated = [
    { role: "user", content: "continue", timestamp: 1 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "First reply" }], timestamp: 2 },
    { role: "user", content: "continue", timestamp: 3 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Second reply" }], timestamp: 4 },
  ];
  compare(repeated, [...repeated, { role: "user", content: "continue", timestamp: 5 }]);
  compare(repeated, [repeated[0], repeated[1], repeated[2], { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Second reply, edited" }], timestamp: 4 }]);
});

test("Transcript.adopt's shortcut and the whole-array matcher agree on a tool row with no wire id (INV-20)", () => {
  // A tool row an engine sent without a `toolCallId` carries no wire identity:
  // `signature` keys it by its minted row id, so the whole-array matcher can
  // never pair two loads of it. The shared-prefix shortcut must not pair it
  // positionally either — doing so renames a row the reference matcher leaves
  // newly minted, and the reader's cell (and its fold) moves to another id.
  const say = (transcript: Transcript, text: string, at: number) => {
    transcript.apply({ type: "message_start", message: { role: "user", content: text, timestamp: at } } as never);
    transcript.apply({ type: "message_end", message: { role: "user", content: text, timestamp: at } } as never);
  };
  const withTool = () => {
    const transcript = new Transcript();
    say(transcript, "run it", 1);
    // No `toolCallId` at all: this engine event carried none.
    transcript.apply({ type: "tool_execution_start", toolName: "read", args: { path: "a.ts" } } as never);
    transcript.apply({ type: "tool_execution_end", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false } as never);
    transcript.apply({ type: "agent_settled" } as never);
    say(transcript, "and one more", 2);
    return transcript;
  };
  const liveRows = withTool().rows();
  const toolAt = liveRows.findIndex((row) => row.kind === "tool");
  expect(toolAt).toBeGreaterThan(0);
  expect((liveRows[toolAt] as { callId?: string }).callId).toBe(undefined);
  // The same row as *another* load minted it: the same picture, no wire id, an id of its own.
  const before = liveRows.map((row, at) => (at === toolAt ? ({ ...row, id: `${row.id}~other-load` } as Row) : row));

  const fresh = () => {
    const transcript = withTool();
    say(transcript, "one more turn", 3);
    return transcript;
  };
  const fast = fresh();
  fast.adopt(before);
  const full = fresh();
  full.adopt(before, { full: true });

  // Which row of the load on screen each result took: both matchers must agree,
  // and neither may take the tool row whose signature carries a foreign id.
  const shared = new Map(before.map((row, at) => [row.id, at]));
  const shape = (transcript: Transcript) => transcript.rows().map((row) => (shared.has(row.id) ? shared.get(row.id) : "-"));
  expect(shape(fast)).toEqual(shape(full));
  expect(shape(fast)[toolAt]).toBe("-");
});

test("Transcript.adopt's shortcut agrees with the whole-array matcher across random reloads", () => {
  // Deterministic pseudo-random conversation reloads: same content re-minted, an
  // appended turn, an edited answer, a turn dropped from the middle, repeated short
  // prompts on both sides of the boundary. Whatever the shape, the shortcut may not
  // pair or rename a single row differently from the whole-array matcher (INV-20).
  let seed = 20240607;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const prompts = ["continue", "ok", "Question A", "Question B", "and then?"];
  const answers = ["Sure.", "Done.", "Answer A.", "Another answer."];
  const user = (text: string, at: number) => ({ role: "user", content: text, timestamp: at });
  const reply = (text: string, at: number) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp: at });
  const conversation = (turns: number) => {
    const out: unknown[] = [];
    for (let t = 0; t < turns; t++) {
      out.push(user(prompts[rnd(prompts.length)], t * 10 + 1), reply(answers[rnd(answers.length)], t * 10 + 2));
    }
    return out;
  };
  const shown = new Transcript();
  const reload = (messages: unknown[]) => {
    const transcript = new Transcript();
    transcript.load(messages as never, false);
    return transcript;
  };
  const texts = (transcript: Transcript) => transcript.rows().map((row) => ("text" in row ? row.text : ""));

  for (let round = 0; round < 30; round++) {
    const base = conversation(2 + rnd(4));
    shown.load(base as never, false);
    const beforeRows = shown.rows();
    const fresh = base.map((message) => ({ ...(message as object) }));
    if (rnd(2) === 0) fresh.push(user(prompts[rnd(prompts.length)], 900 + round));
    if (rnd(3) === 0 && fresh.length > 2) fresh[fresh.length - 1] = reply(`${answers[rnd(answers.length)]} (rewritten)`, 950 + round);
    if (rnd(5) === 0 && fresh.length > 4) fresh.splice(2 + rnd(fresh.length - 4), 2);

    const fast = reload(fresh);
    fast.adopt(beforeRows);
    const full = reload(fresh);
    full.adopt(beforeRows, { full: true });

    // The same pairing (which row of the conversation on screen each result took,
    // or none) and the same words in the same order.
    expect(texts(fast)).toEqual(texts(full));
    expect(fast.rows().length).toBe(full.rows().length);
    const shared = new Map(beforeRows.map((row, at) => [row.id, at]));
    const kept = (transcript: Transcript) => transcript.rows().map((row) => shared.get(row.id) ?? "-");
    expect(kept(fast)).toEqual(kept(full));
  }
});

test("live whitespace-only thinking/text blocks are cleaned up on message_end so stashed transcripts match history", () => {
  const live = new Transcript();
  const update = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  live.apply({ type: "message_start", message: { role: "user", content: "hi", timestamp: 1 } });
  live.apply({ type: "message_end", message: { role: "user", content: "hi", timestamp: 1 } });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "thinking_start", contentIndex: 0 });
  update({ type: "thinking_delta", contentIndex: 0, delta: "   \n  " });
  update({ type: "thinking_end", contentIndex: 0, content: "   \n  " });
  update({ type: "text_start", contentIndex: 1 });
  update({ type: "text_delta", contentIndex: 1, delta: "Clean answer." });
  update({ type: "text_end", contentIndex: 1, content: "Clean answer." });
  const endMsg = {
    role: "assistant" as const,
    stopReason: "stop" as const,
    content: [
      { type: "thinking" as const, thinking: "   \n  " },
      { type: "text" as const, text: "Clean answer." },
    ],
    timestamp: 2,
  };
  live.apply({ type: "message_end", message: endMsg as never });
  live.apply({ type: "agent_settled" });

  const reloaded = new Transcript();
  reloaded.load([{ role: "user", content: "hi", timestamp: 1 } as never, endMsg as never], false);
  expect(sameVisualRows(live.rows(), reloaded.rows())).toBe(true);
});

test("queued staged bubbles survive /skill wire expansion, concurrent queue updates, and immediate started disposition", () => {
  const t = new Transcript();
  const skillId = t.stageUser("/review src/app.ts", 0, true)!;
  const inflightId = t.stageUser("second queued prompt", 0, true)!;

  // Before `inflightId`'s RPC acks, a queue_update carrying only the expanded `/review` prompt arrives:
  // `skillId` is covered by the unmatched wire slot, and `inflightId` (`!queueAcked`) is NOT marked `dropAt`.
  t.reconcileQueue(["Expanded skill instructions for src/app.ts..."], []);
  expect(t.dropDeadline()).toBeUndefined();

  // Once both are in the wire queue, neither has a drop deadline.
  t.reconcileQueue(["Expanded skill instructions for src/app.ts...", "second queued prompt"], []);
  expect(t.dropDeadline()).toBeUndefined();

  // `clear_queue` returning the expanded `/review` text drops `skillId` immediately via unmatched slot coverage.
  t.dropQueuedMatching(["Expanded skill instructions for src/app.ts..."]);
  expect(t.rows().map((r) => r.id)).toEqual([inflightId]);

  // If an optimistically-queued send actually returned `disposition: "started"`, `markStagedStarted` clears `queued`
  // so `reconcileQueue([], [])` never sweeps it out from under the starting run.
  t.markStagedStarted(inflightId);
  expect(t.rows()[0]).toMatchObject({ kind: "user", id: inflightId, text: "second queued prompt", images: 0 });
  t.reconcileQueue([], []);
  expect(t.dropDeadline()).toBeUndefined();
});

test("roughUserLines calibrates grapheme clusters for CJK, Latin, and surrogate/ZWJ emojis without borderline false pre-folds", () => {
  // Borderline CJK (170–250 chars): 5–7 lines (< USER_PREFOLD_LINES = 8), so Frame 1 never falsely folds & pops open!
  const cjk180 = "这是一段用于测试聊天气泡折行精度的中文消息文本，包含常见标点符号。" .repeat(6); // 198 chars
  const cjk245 = "这是一段用于测试聊天气泡折行精度的中文消息文本，包含常见标点符号。" .repeat(7) + "补充十四字刚好两百四十五字。";
  expect(roughUserLines(cjk180)).toBeLessThan(USER_PREFOLD_LINES);
  expect(roughUserLines(cjk245)).toBeLessThan(USER_PREFOLD_LINES);

  // Unambiguously long CJK (330 chars): >= USER_PREFOLD_LINES, pre-folds on Frame 1.
  const cjk330 = "这是一段用于测试聊天气泡折行精度的中文消息文本，包含常见标点符号。" .repeat(10);
  expect(roughUserLines(cjk330)).toBeGreaterThanOrEqual(USER_PREFOLD_LINES);

  // Borderline English (450 chars): <= 6 lines (< USER_PREFOLD_LINES).
  const en450 = "The quick brown fox jumps over the lazy dog while measuring proportional glyph widths. ".repeat(5).trim();
  expect(en450.length).toBeGreaterThan(415);
  expect(en450.length).toBeLessThan(500);
  expect(roughUserLines(en450)).toBeLessThanOrEqual(USER_FOLD_LINES);
  expect(roughUserLines(en450)).toBeLessThan(USER_PREFOLD_LINES);

  // Surrogate-pair and ZWJ family emojis: 30 `👨‍👩‍👧‍👦` clusters (330 UTF-16 code units!) fit in 1–2 lines, never 9+!
  const zwj30 = "👨‍👩‍👧‍👦".repeat(30);
  expect(zwj30.length).toBe(330);
  expect(roughUserLines(zwj30)).toBeLessThanOrEqual(2);
  const grinning60 = "😀".repeat(60);
  expect(roughUserLines(grinning60)).toBeLessThanOrEqual(3);

  // Explicit >6 hard line breaks are detected directly via `hardBreakLines`.
  expect(hardBreakLines("1\n2\n3\n4\n5\n6\n7")).toBe(7);
});

test("estimateUserBubbleMetrics is close but conservative for medium Chinese, multiline, and capped long bubbles", () => {
  const max = 518;
  const medium = estimateUserBubbleMetrics("这是一条三十字左右的中文消息用来检查发送动画是否自然顺畅", max);
  expect(medium.lines).toBe(1);
  expect(medium.height).toBe(34);
  // AppKit measured this bubble at 403.5pt; the pre-layout estimate sits a few
  // percent wide so its fallback target is left of the real right-aligned seat.
  expect(medium.width).toBeGreaterThan(403.5);
  expect(medium.width).toBeLessThan(440);

  const multi = estimateUserBubbleMetrics("第一行很短\n第二行是稍微长一点的中文内容用来折行\n第三行收尾", max);
  expect(multi.lines).toBe(3);
  expect(multi.height).toBe(74);
  expect(multi.width).toBeGreaterThan(264.5);
  expect(multi.width).toBeLessThan(300);

  const capped = estimateUserBubbleMetrics("长".repeat(200), max);
  expect(capped.width).toBe(max);
  expect(capped.lines).toBeGreaterThan(1);
  expect(capped.height).toBeGreaterThan(34);
});

test("a queue no bubble stands for gets its bubbles: the conversation is where the queue shows", () => {
  const t = new Transcript();
  t.load([{ role: "user", content: "make a plan", timestamp: 1 }], true);
  // Attached anew mid-run: the daemon replays the queue, and nothing was staged on this screen.
  t.reconcileQueue(["steer this"], ["follow up on this", '<pipi-message from="s1" title="Child" agent="Pi" status="done">\ndone\n</pipi-message>']);
  const waiting = () => t.rows().filter((r) => r.kind === "user" && r.queued).map((r) => (r.kind === "user" ? r.text : ""));
  expect(waiting()).toEqual(["steer this", "follow up on this"]);
  // The same queue again adds nothing; an entry going leaves its bubble to the echo or the grace.
  t.reconcileQueue(["steer this"], ["follow up on this"]);
  expect(waiting()).toEqual(["steer this", "follow up on this"]);
  t.apply({ type: "message_start", message: { role: "user", content: "steer this", timestamp: 2 } });
  t.reconcileQueue([], ["follow up on this"]);
  expect(waiting()).toEqual(["follow up on this"]);
  expect(t.rows().filter((r) => r.kind === "user")).toHaveLength(3);

  // A prompt sent as a fresh run that the agent queued: its own bubble takes the slot, no second one.
  const late = new Transcript();
  const id = late.stageUser("one more thing", 0);
  late.reconcileQueue([], ["one more thing, expanded"]);
  late.markStagedQueued(id);
  expect(late.rows().filter((r) => r.kind === "user")).toHaveLength(1);
});

test("unwraps JSON provider error envelopes into readable text", () => {
  const t = new Transcript();
  const raw = '{"type":"error","error":{"type":"api_error","message":"passthrough stream idle timeout after 120s waiting for next chunk"}}';
  t.load(
    [
      { role: "user", content: "build release", timestamp: 1 } as never,
      { role: "assistant", content: [], stopReason: "error", errorMessage: raw, timestamp: 2 } as never,
    ],
    false,
  );
  const notice = t.rows()[t.rows().length - 1];
  expect(notice).toMatchObject({
    kind: "notice",
    tone: "error",
    text: "passthrough stream idle timeout after 120s waiting for next chunk (api_error)",
  });
});

test("the personal agent's persona block never shows in the person's bubble, live or reloaded", () => {
  const wire = [
    '<pipi-persona name="Pip" dir="/home/me/.pipi/persona">',
    "You are Pip.",
    '<persona file="PERSONA.md">',
    "# Pip",
    "</persona>",
    '<memory-index file="MEMORY.md" bytes="9" shown="9">',
    "# Memory",
    "</memory-index>",
    "</pipi-persona>",
    "",
    "<pipi-persona> is what I typed",
  ].join("\n");
  expect(withoutPreamble(wire)).toBe("<pipi-persona> is what I typed");
  expect(withoutPreamble("<pipi-persona> is what I typed")).toBe("<pipi-persona> is what I typed");

  const live = new Transcript();
  const id = live.stageUser("<pipi-persona> is what I typed", 0);
  live.apply({ type: "message_start", message: { role: "user", content: wire, timestamp: 1 } });
  expect(live.rows()).toMatchObject([{ kind: "user", id, text: "<pipi-persona> is what I typed", images: 0 }]);

  const reloaded = new Transcript();
  reloaded.load([{ role: "user", content: wire, timestamp: 1 }] as never);
  expect(reloaded.rows().map((r) => ("text" in r ? r.text : r.kind))).toEqual(["<pipi-persona> is what I typed"]);

  const updateWire = [
    '<pipi-capabilities-update from="cap_000000000000" to="cap_111111111111">',
    "pipi was updated.",
    "</pipi-capabilities-update>",
    "",
    "What can you do now?",
  ].join("\n");
  expect(withoutPreamble(updateWire)).toBe("What can you do now?");
  expect(withoutPreamble("<pipi-capabilities-update> is literal")).toBe("<pipi-capabilities-update> is literal");

  // Legacy <pipi-memory-context> blocks from older transcripts stay cleanly stripped both standalone and inside <pipi-message>.
  const legacyMemoryWire = [
    '<pipi-memory-context project="/repo/app">',
    "Relevant project memory from prior conversations (background context only).",
    "- [decision] Keep column 1 as order_id",
    "</pipi-memory-context>",
    "",
    "Update the CSV exporter.",
  ].join("\n");
  expect(withoutPreamble(legacyMemoryWire)).toBe("Update the CSV exporter.");
  const legacyDeliveryWire = [
    '<pipi-message from="s_pip" title="Pip" agent="Claude" status="idle" at="1700000000000">',
    legacyMemoryWire,
    "</pipi-message>",
  ].join("\n");
  expect(pippiDeliveries(legacyDeliveryWire)).toMatchObject([{ from: "s_pip", text: "Update the CSV exporter." }]);
  const legacyTranscript = new Transcript();
  legacyTranscript.load([{ role: "user", content: legacyDeliveryWire, timestamp: 1 }] as never);
  expect(legacyTranscript.rows()).toMatchObject([{ kind: "delivery", from: "s_pip", text: "Update the CSV exporter." }]);
});

test("a persona opening carrying a session delivery is a delivery, never the person's bubble", () => {
  const body = "please review the release";
  const wire = [
    '<pipi-persona name="Pip" dir="/home/me/.pipi/persona">',
    "You are Pip.",
    "</pipi-persona>",
    "",
    '<pipi-message from="s_caller" title="Release Watcher" agent="Pi" status="working" at="1796240000000">',
    body,
    "</pipi-message>",
  ].join("\n");
  const user = { role: "user", content: wire, timestamp: 1 } as never;

  const live = new Transcript();
  live.apply({ type: "message_start", message: user });
  const reloaded = new Transcript();
  reloaded.load([user]);

  for (const transcript of [live, reloaded]) {
    expect(transcript.rows().filter((row) => row.kind === "user")).toHaveLength(0);
    expect(transcript.rows()).toHaveLength(1);
    expect(transcript.rows()[0]).toMatchObject({
      kind: "delivery",
      from: "s_caller",
      fromTitle: "Release Watcher",
      agent: "Pi",
      status: "working",
      at: 1796240000000,
      text: body,
    });
  }
});

test("a persona quote reply keeps its metadata but never shows its wire prefix, live or reloaded", () => {
  const reply = { target: "a:1#b0", author: "Pip", excerpt: "Target answer.", side: "left" as const };
  const wire = `<pipi-persona name="Pip">persona</pipi-persona>\n\n<pipi-reply target="a:1#b0" author="Pip" side="left">Target answer.</pipi-reply>\n\nvisible reply words`;

  const live = new Transcript();
  const id = live.stageUser(wire, 0);
  live.apply({ type: "message_start", message: { role: "user", content: wire, timestamp: 1 } });
  expect(live.rows()).toMatchObject([{ kind: "user", id, text: "visible reply words", images: 0, reply }]);

  const reloaded = new Transcript();
  reloaded.load([{ role: "user", content: wire, timestamp: 1 }] as never);
  expect(reloaded.rows()).toHaveLength(1);
  expect(reloaded.rows()[0]).toMatchObject({ kind: "user", text: "visible reply words", images: 0, reply });
  expect(reloaded.rows().map((row) => ("text" in row ? row.text : "")).join("")).not.toContain("pipi-reply");
});

test("Pip only auto-surfaces tool images, video and audio, but keeps explicitly delivered documents", () => {
  const done = { kind: "tool", status: "done", args: {}, output: "", images: 0 } as const;
  const rows: Row[] = [
    { kind: "user", id: "u", text: "Show the result", images: 0 },
    { ...done, id: "cmd", name: "bash", resources: ["output.txt", "shot.png", "clip.mp4", "voice.mp3", "raw.zip", "other.bin"].map(
      (name) => ({ type: "resource", uri: `file:///repo/${name}` }),
    ) },
    { ...done, id: "present", name: "present_files", args: { files: ["report.txt"] } },
    { kind: "media", id: "direct", items: [{ kind: "document", id: "d", title: "Notes", path: "/repo/notes.txt" }] },
  ];
  const visible = buildDisplayRows(rows, false, {}, undefined, { persona: true, cwd: "/repo" });
  expect(visible.filter((row) => row.kind === "media").map((row) => row.items.map((item) => [item.kind, item.path]))).toEqual([
    [["image", "/repo/shot.png"], ["video", "/repo/clip.mp4"], ["audio", "/repo/voice.mp3"]],
    [["document", "/repo/report.txt"]],
    [["document", "/repo/notes.txt"]],
  ]);
});

test("Antigravity ACP Run mcp_pipi_present_files and renamed pipiMedia results surface outside folded turns", () => {
  expect(classifyTool("Run mcp_pipi_present_files")).toEqual({ category: "present", icon: "image" });
  expect(classifyTool("Run mcp_pipi_workspaces_list")).toEqual({ category: "agent", icon: "folder" });
  expect(classifyTool("Run mcp_pipi_sessions_list")).toEqual({ category: "agent", icon: "clock" });
  expect(classifyTool("Run mcp_pipi_automations")).toEqual({ category: "agent", icon: "eye" });
  expect(classifyTool("Run mcp_pipi_trigger_create")).toEqual({ category: "agent", icon: "eye" });

  // Historical Antigravity ACP session shape: toolResult precedes the merged assistant message,
  // toolName is "Run mcp_pipi_present_files", and toolResult has empty text + no details.
  const t = new Transcript();
  t.load(
    [
      { role: "user", content: [{ type: "text", text: "Show the previews again" }], timestamp: 1000 } as never,
      {
        role: "toolResult",
        toolCallId: "call_agy_present",
        toolName: "Run mcp_pipi_present_files",
        content: [{ type: "text", text: "" }],
        isError: false,
        timestamp: 2000,
      } as never,
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_agy_present",
            name: "Run mcp_pipi_present_files",
            arguments: {
              title: "Before & After",
              files: [
                { path: "/repo/.nsh/shots/before.png", title: "Before", caption: "Old" },
                { path: "/repo/.nsh/shots/after.png", title: "After", caption: "New" },
              ],
            },
          },
          {
            type: "text",
            text: "Displayed above:\n\n* [before.png](file:///repo/.nsh/shots/before.png)\n* [after.png](file:///repo/.nsh/shots/after.png)",
          },
        ],
        stopReason: "stop",
        timestamp: 3000,
      } as never,
    ],
    false,
  );

  const display = buildDisplayRows(t.rows(), false, {}, undefined, { cwd: "/repo" });
  const mediaRows = display.filter((r) => r.kind === "media");
  expect(mediaRows).toHaveLength(1);
  expect(mediaRows[0]).toMatchObject({
    kind: "media",
    title: "Before & After",
    items: [
      { kind: "image", path: "/repo/.nsh/shots/before.png", title: "Before", caption: "Old" },
      { kind: "image", path: "/repo/.nsh/shots/after.png", title: "After", caption: "New" },
    ],
  });

  const toolRow = t.rows().find((r) => r.kind === "tool");
  expect(toolRow && toolRow.kind === "tool" ? describeToolCall(toolRow, "zh") : undefined).toMatchObject({
    category: "present",
    verb: "已展示",
    target: "2 个文件",
  });

  // Renamed ACP tool carrying `pipiMedia: true` in details also surfaces outside collapsed folds.
  const t2 = new Transcript();
  t2.load(
    [
      { role: "user", content: "show", timestamp: 1000 } as never,
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_renamed", name: "Present screenshots", arguments: {} },
          { type: "text", text: "Done." },
        ],
        stopReason: "stop",
        timestamp: 2000,
      } as never,
      {
        role: "toolResult",
        toolCallId: "call_renamed",
        toolName: "Present screenshots",
        content: [{ type: "text", text: "" }],
        details: { pipiMedia: true, title: "Shots", items: [{ path: "/repo/shot.png", kind: "image" }] },
        isError: false,
        timestamp: 2100,
      } as never,
    ],
    false,
  );
  const display2 = buildDisplayRows(t2.rows(), false, {}, undefined, { cwd: "/repo" });
  const media2 = display2.filter((r) => r.kind === "media");
  expect(media2).toHaveLength(1);
  expect(media2[0]).toMatchObject({ title: "Shots", items: [{ kind: "image", path: "/repo/shot.png" }] });
});

test("first-class presented_media blocks stream live, survive pending/reload, keep prose final, and beat duplicate tool echoes", () => {
  // 1. Live `media_block` -> `message_end` with `[toolCall, text, presented_media]`.
  const live = new Transcript();
  live.apply({ type: "message_start", message: { role: "user", content: "show me", timestamp: 1 } });
  live.apply({ type: "message_start", message: { role: "assistant", content: [], provider: "antigravity", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "pending", timestamp: 2 } });
  live.apply({
    type: "message_update",
    assistantMessageEvent: {
      type: "media_block",
      contentIndex: 0,
      block: {
        type: "presented_media",
        title: "Side-channel",
        items: [{ path: "/repo/a.png", kind: "image", title: "A", width: 640, height: 480, size: 2048, exists: true }],
      },
    },
  });
  expect(live.rows().find((r) => r.kind === "media")).toMatchObject({
    kind: "media",
    title: "Side-channel",
    items: [{ kind: "image", path: "/repo/a.png", title: "A", width: 640, height: 480, size: 2048 }],
  });

  // 2. Reloaded turn with BOTH a degraded tool echo (`args.files`, no width/height) AND a first-class
  // `presented_media` block (with full daemon metadata) + trailing prose: prose stays `final`, and
  // deduplication keeps the richer `presented_media` metadata with zero duplicates.
  const reloaded = new Transcript();
  reloaded.load(
    [
      { role: "user", content: "show me", timestamp: 1 } as never,
      {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "present_files",
        content: [{ type: "text", text: "" }],
        isError: false,
        timestamp: 2,
      } as never,
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc1", name: "present_files", arguments: { title: "Echo", files: [{ path: "/repo/a.png", title: "A" }] } },
          { type: "text", text: "Here is the preview." },
          {
            type: "presented_media",
            title: "Side-channel",
            items: [{ path: "/repo/a.png", kind: "image", title: "A", width: 640, height: 480, size: 2048, exists: true }],
          },
        ],
        stopReason: "stop",
        timestamp: 3,
      } as never,
    ],
    false,
  );
  const textRow = reloaded.rows().find((r) => r.kind === "text");
  expect(textRow && textRow.kind === "text" ? textRow.final : false).toBe(true);

  const display = buildDisplayRows(reloaded.rows(), false, {}, undefined, { cwd: "/repo" });
  const mediaRows = display.filter((r) => r.kind === "media");
  expect(mediaRows).toHaveLength(1);
  expect(mediaRows[0]).toMatchObject({
    title: "Side-channel",
    items: [{ path: "/repo/a.png", width: 640, height: 480, size: 2048 }],
  });
});

test("coding-turn present_files media cards stay deferred while final prose is still streaming, then mount once settled", () => {
  const live = new Transcript();
  const baseAssistant = {
    role: "assistant" as const,
    content: [],
    provider: "codex",
    model: "gpt-6.3",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "pending" as const,
    timestamp: 2,
  };
  live.apply({ type: "message_start", message: { role: "user", content: "review this", timestamp: 1 } });
  live.apply({ type: "message_start", message: baseAssistant });

  // 1. Codex calls `present_files` before writing its final markdown summary.
  live.apply({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "pf1", toolName: "present_files" },
  });
  live.apply({
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex: 0,
      toolCall: { type: "toolCall", id: "pf1", name: "present_files", arguments: { files: [{ path: "/tmp/review.md", title: "Review" }] } },
    },
  });
  live.apply({ type: "tool_execution_start", toolCallId: "pf1", toolName: "present_files", args: { files: [{ path: "/tmp/review.md", title: "Review" }] } } as never);
  live.apply({
    type: "tool_execution_end",
    toolCallId: "pf1",
    toolName: "present_files",
    result: { content: [{ type: "text", text: "" }], details: { pipiMedia: true, items: [{ path: "/tmp/review.md", kind: "document", title: "Review" }] } },
    isError: false,
  } as never);
  live.apply({
    type: "message_update",
    assistantMessageEvent: {
      type: "media_block",
      contentIndex: 1,
      block: {
        type: "presented_media",
        items: [{ path: "/tmp/review.md", kind: "document", title: "Review", size: 6733, exists: true }],
      },
    },
  });

  // 2. Assistant starts streaming its final explanation (`streaming: true`, turn still running).
  live.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 2 } });
  live.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "Half-written answer still streaming" } });

  const whileStreaming = buildDisplayRows(live.rows(), true, {}, undefined, { cwd: "/repo" });
  expect(whileStreaming.some((r) => r.kind === "media")).toBe(false);
  expect(whileStreaming[whileStreaming.length - 1]).toMatchObject({ kind: "text", streaming: true });

  // 3. Once `message_end` settles the answer (`final: true`), the media card lands cleanly below it
  // even before `sessionRunning` flips off.
  live.apply({
    type: "message_end",
    message: {
      ...baseAssistant,
      stopReason: "stop",
      content: [
        { type: "toolCall", id: "pf1", name: "present_files", arguments: { files: [{ path: "/tmp/review.md", title: "Review" }] } },
        { type: "presented_media", items: [{ path: "/tmp/review.md", kind: "document", title: "Review", size: 6733, exists: true }] },
        { type: "text", text: "Complete final answer." },
      ],
    } as never,
  });

  const onceSettled = buildDisplayRows(live.rows(), true, {}, undefined, { cwd: "/repo" });
  const textIdx = onceSettled.findIndex((r) => r.kind === "text" && r.final);
  const mediaIdx = onceSettled.findIndex((r) => r.kind === "media");
  expect(textIdx).toBeGreaterThan(-1);
  expect(mediaIdx).toBe(textIdx + 1);

  // 4. A media-only coding turn (no trailing prose) still surfaces its card as soon as the run ends.
  const mediaOnly = new Transcript();
  mediaOnly.apply({ type: "message_start", message: { role: "user", content: "show file", timestamp: 1 } });
  mediaOnly.apply({ type: "message_start", message: baseAssistant });
  mediaOnly.apply({
    type: "message_update",
    assistantMessageEvent: {
      type: "media_block",
      contentIndex: 0,
      block: { type: "presented_media", items: [{ path: "/tmp/a.zip", kind: "file", title: "Repro", exists: true }] },
    },
  });
  expect(buildDisplayRows(mediaOnly.rows(), true, {}, undefined, { cwd: "/repo" }).some((r) => r.kind === "media")).toBe(false);
  expect(buildDisplayRows(mediaOnly.rows(), false, {}, undefined, { cwd: "/repo" }).some((r) => r.kind === "media")).toBe(true);
});

const personaCardFixture = {
  eventId: "pb_s_nova",
  sessionId: "s_nova",
  personaId: "nova",
  name: "Nova",
  description: "Research companion",
  coat: "shiba",
  agentId: "pi",
  agentName: "Pi",
  model: { provider: "mock", id: "mock-1" },
  thinkingLevel: "high",
  createdAt: 1_700_000_000_000,
};
const personaPayloadFixture = { pipiPersona: true, ...personaCardFixture };

const beginPersonaAssistantTurn = (t: Transcript) => {
  t.apply({ type: "message_start", message: { role: "user", content: "go", timestamp: 1 } });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
};

const personaAssistantUpdate = (t: Transcript, assistantMessageEvent: object) => {
  t.apply({ type: "message_update", assistantMessageEvent } as never);
};

const personaVisibleRows = (t: Transcript) =>
  buildDisplayRows(t.rows(), true, {}, undefined, { persona: true, cwd: "/repo" }).filter(
    (row) => row.kind === "text" || row.kind === "media" || row.kind === "persona-card",
  );

const personaVisibleShape = (t: Transcript) =>
  personaVisibleRows(t).map((row) => (row.kind === "text" ? `text:${row.text}` : row.kind));

const finishPersonaToolEcho = (t: Transcript, toolCallId: string, toolName: string, details?: unknown) => {
  const text = details ? JSON.stringify(details) : "";
  const result = { content: [{ type: "text", text }], ...(details ? { details } : {}) };
  t.apply({ type: "tool_execution_end", toolCallId, toolName, result, isError: false } as never);
  t.apply({
    type: "message_end",
    message: { role: "toolResult", toolCallId, toolName, content: result.content, ...(details ? { details } : {}), isError: false, timestamp: 3 } as never,
  });
};

test("persona timeline keeps a persona_create card between the bubbles that bracket it", () => {
  const t = new Transcript();
  beginPersonaAssistantTurn(t);
  personaAssistantUpdate(t, { type: "text_start", contentIndex: 0 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 0, content: "B1" });
  personaAssistantUpdate(t, { type: "toolcall_start", contentIndex: 1, id: "create1", toolName: "persona_create" });
  personaAssistantUpdate(t, {
    type: "toolcall_end",
    contentIndex: 1,
    toolCall: { type: "toolCall", id: "create1", name: "persona_create", arguments: { name: "Nova" } },
  });
  finishPersonaToolEcho(t, "create1", "persona_create", personaPayloadFixture);

  expect(personaVisibleShape(t)).toEqual(["text:B1", "persona-card"]);

  personaAssistantUpdate(t, { type: "text_start", contentIndex: 2 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 2, content: "B2" });
  expect(personaVisibleShape(t)).toEqual(["text:B1", "persona-card", "text:B2"]);
});

test("persona timeline keeps presented media between the bubbles that bracket it", () => {
  const t = new Transcript();
  beginPersonaAssistantTurn(t);
  personaAssistantUpdate(t, { type: "text_start", contentIndex: 0 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 0, content: "B1" });
  const args = { title: "Gallery", files: [{ path: "/repo/a.png", title: "A" }] };
  personaAssistantUpdate(t, { type: "toolcall_start", contentIndex: 1, id: "present1", toolName: "present_files" });
  personaAssistantUpdate(t, {
    type: "toolcall_end",
    contentIndex: 1,
    toolCall: { type: "toolCall", id: "present1", name: "present_files", arguments: args },
  });
  t.apply({ type: "tool_execution_start", toolCallId: "present1", toolName: "present_files", args } as never);
  finishPersonaToolEcho(t, "present1", "present_files");

  expect(personaVisibleShape(t)).toEqual(["text:B1", "media"]);

  personaAssistantUpdate(t, { type: "text_start", contentIndex: 2 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 2, content: "B2" });
  const visible = personaVisibleRows(t);
  expect(visible.map((row) => (row.kind === "text" ? `text:${row.text}` : row.kind))).toEqual(["text:B1", "media", "text:B2"]);
  expect(visible[1].kind === "media" && visible[1].items[0]?.path).toBe("/repo/a.png");
});

test("persona side-channel cards survive later tool echoes in place without duplicates", () => {
  const t = new Transcript();
  beginPersonaAssistantTurn(t);
  personaAssistantUpdate(t, { type: "text_start", contentIndex: 0 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 0, content: "B1" });
  personaAssistantUpdate(t, { type: "toolcall_start", contentIndex: 1, id: "create1", toolName: "persona_create" });
  personaAssistantUpdate(t, {
    type: "toolcall_end",
    contentIndex: 1,
    toolCall: { type: "toolCall", id: "create1", name: "persona_create", arguments: { name: "Nova" } },
  });
  personaAssistantUpdate(t, { type: "media_block", contentIndex: 2, block: { type: "created_persona", ...personaCardFixture } });

  const beforeEcho = personaVisibleRows(t);
  expect(beforeEcho.map((row) => row.kind)).toEqual(["text", "persona-card"]);
  const cardId = beforeEcho[1].id;

  finishPersonaToolEcho(t, "create1", "persona_create", personaPayloadFixture);
  const afterEcho = personaVisibleRows(t);
  expect(afterEcho.map((row) => row.kind)).toEqual(["text", "persona-card"]);
  expect(afterEcho[1].id).toBe(cardId);

  personaAssistantUpdate(t, { type: "text_start", contentIndex: 3 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 3, content: "B2" });
  const afterB2 = personaVisibleRows(t);
  expect(afterB2.map((row) => (row.kind === "text" ? `text:${row.text}` : row.kind))).toEqual(["text:B1", "persona-card", "text:B2"]);
  expect(afterB2.filter((row) => row.kind === "persona-card")).toHaveLength(1);
  expect(afterB2[1].id).toBe(cardId);
});

test("persona side-channel media survives later tool echoes in place without duplicates", () => {
  const t = new Transcript();
  beginPersonaAssistantTurn(t);
  personaAssistantUpdate(t, { type: "text_start", contentIndex: 0 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 0, content: "B1" });
  const args = { title: "Echo", files: [{ path: "/repo/a.png", title: "A" }] };
  personaAssistantUpdate(t, { type: "toolcall_start", contentIndex: 1, id: "present1", toolName: "present_files" });
  personaAssistantUpdate(t, {
    type: "toolcall_end",
    contentIndex: 1,
    toolCall: { type: "toolCall", id: "present1", name: "present_files", arguments: args },
  });
  personaAssistantUpdate(t, {
    type: "media_block",
    contentIndex: 2,
    block: {
      type: "presented_media",
      title: "Side-channel",
      items: [{ path: "/repo/a.png", kind: "image", title: "A", width: 640, height: 480, size: 2048, exists: true }],
    },
  });

  const beforeEcho = personaVisibleRows(t);
  expect(beforeEcho.map((row) => row.kind)).toEqual(["text", "media"]);
  const mediaId = beforeEcho[1].id;

  finishPersonaToolEcho(t, "present1", "present_files", { pipiMedia: true, title: "Echo", items: [{ path: "/repo/a.png", title: "A" }] });
  const afterEcho = personaVisibleRows(t);
  expect(afterEcho.map((row) => row.kind)).toEqual(["text", "media"]);
  expect(afterEcho[1].id).toBe(mediaId);

  personaAssistantUpdate(t, { type: "text_start", contentIndex: 3 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 3, content: "B2" });
  const afterB2 = personaVisibleRows(t);
  expect(afterB2.map((row) => (row.kind === "text" ? `text:${row.text}` : row.kind))).toEqual(["text:B1", "media", "text:B2"]);
  expect(afterB2.filter((row) => row.kind === "media")).toHaveLength(1);
  expect(afterB2[1].id).toBe(mediaId);
  expect(afterB2[1].kind === "media" && afterB2[1].items[0]?.width).toBe(640);
});

test("persona avatar tail moves forward only as later bubbles append", () => {
  const t = new Transcript();
  beginPersonaAssistantTurn(t);
  personaAssistantUpdate(t, { type: "text_start", contentIndex: 0 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 0, content: "B1" });
  personaAssistantUpdate(t, { type: "media_block", contentIndex: 1, block: { type: "created_persona", ...personaCardFixture } });

  let visible = personaVisibleRows(t);
  expect(visible.map((row) => row.kind)).toEqual(["text", "persona-card"]);
  expect(visible[0].kind === "text" && visible[0].pip?.tail).toBe(false);
  expect(visible[1].kind === "persona-card" && visible[1].pip?.tail).toBe(true);

  personaAssistantUpdate(t, { type: "text_start", contentIndex: 2 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 2, content: "B2" });
  visible = personaVisibleRows(t);
  expect(visible.map((row) => row.kind)).toEqual(["text", "persona-card", "text"]);
  expect(visible[1].kind === "persona-card" && visible[1].pip?.tail).toBe(false);
  expect(visible[2].kind === "text" && visible[2].pip?.tail).toBe(true);
});

test("persona live and reloaded timelines order cards and media identically", () => {
  const assistantContent = [
    { type: "text", text: "B1" },
    { type: "toolCall", id: "create1", name: "persona_create", arguments: { name: "Nova" } },
    { type: "created_persona", ...personaCardFixture },
    { type: "text", text: "B2" },
  ];
  const live = new Transcript();
  beginPersonaAssistantTurn(live);
  personaAssistantUpdate(live, { type: "text_start", contentIndex: 0 });
  personaAssistantUpdate(live, { type: "text_end", contentIndex: 0, content: "B1" });
  personaAssistantUpdate(live, { type: "toolcall_start", contentIndex: 1, id: "create1", toolName: "persona_create" });
  personaAssistantUpdate(live, {
    type: "toolcall_end",
    contentIndex: 1,
    toolCall: { type: "toolCall", id: "create1", name: "persona_create", arguments: { name: "Nova" } },
  });
  personaAssistantUpdate(live, { type: "media_block", contentIndex: 2, block: { type: "created_persona", ...personaCardFixture } });
  personaAssistantUpdate(live, { type: "text_start", contentIndex: 3 });
  personaAssistantUpdate(live, { type: "text_end", contentIndex: 3, content: "B2" });
  finishPersonaToolEcho(live, "create1", "persona_create", personaPayloadFixture);
  live.apply({ type: "message_end", message: { role: "assistant", content: assistantContent, stopReason: "stop", timestamp: 4 } as never });

  const reloaded = new Transcript();
  reloaded.load(
    [
      { role: "user", content: "go", timestamp: 1 } as never,
      {
        role: "toolResult",
        toolCallId: "create1",
        toolName: "persona_create",
        content: [{ type: "text", text: JSON.stringify(personaPayloadFixture) }],
        details: personaPayloadFixture,
        isError: false,
        timestamp: 3,
      } as never,
      { role: "assistant", content: assistantContent, stopReason: "stop", timestamp: 4 } as never,
    ],
    false,
  );
  expect(personaVisibleShape(live)).toEqual(["text:B1", "persona-card", "text:B2"]);
  expect(personaVisibleShape(reloaded)).toEqual(personaVisibleShape(live));

  const mediaContent = [
    { type: "text", text: "B1" },
    { type: "toolCall", id: "present1", name: "present_files", arguments: { title: "Echo", files: [{ path: "/repo/a.png", title: "A" }] } },
    {
      type: "presented_media",
      title: "Side-channel",
      items: [{ path: "/repo/a.png", kind: "image", title: "A", width: 640, height: 480, size: 2048, exists: true }],
    },
    { type: "text", text: "B2" },
  ];
  const mediaLive = new Transcript();
  beginPersonaAssistantTurn(mediaLive);
  personaAssistantUpdate(mediaLive, { type: "text_start", contentIndex: 0 });
  personaAssistantUpdate(mediaLive, { type: "text_end", contentIndex: 0, content: "B1" });
  personaAssistantUpdate(mediaLive, { type: "toolcall_start", contentIndex: 1, id: "present1", toolName: "present_files" });
  personaAssistantUpdate(mediaLive, {
    type: "toolcall_end",
    contentIndex: 1,
    toolCall: { type: "toolCall", id: "present1", name: "present_files", arguments: { title: "Echo", files: [{ path: "/repo/a.png", title: "A" }] } },
  });
  personaAssistantUpdate(mediaLive, { type: "media_block", contentIndex: 2, block: mediaContent[2] });
  personaAssistantUpdate(mediaLive, { type: "text_start", contentIndex: 3 });
  personaAssistantUpdate(mediaLive, { type: "text_end", contentIndex: 3, content: "B2" });
  finishPersonaToolEcho(mediaLive, "present1", "present_files", { pipiMedia: true, title: "Echo", items: [{ path: "/repo/a.png", title: "A" }] });
  mediaLive.apply({ type: "message_end", message: { role: "assistant", content: mediaContent, stopReason: "stop", timestamp: 4 } as never });

  const mediaReloaded = new Transcript();
  mediaReloaded.load(
    [
      { role: "user", content: "go", timestamp: 1 } as never,
      {
        role: "toolResult",
        toolCallId: "present1",
        toolName: "present_files",
        content: [{ type: "text", text: "" }],
        details: { pipiMedia: true, title: "Echo", items: [{ path: "/repo/a.png", title: "A" }] },
        isError: false,
        timestamp: 3,
      } as never,
      { role: "assistant", content: mediaContent, stopReason: "stop", timestamp: 4 } as never,
    ],
    false,
  );
  expect(personaVisibleShape(mediaLive)).toEqual(["text:B1", "media", "text:B2"]);
  expect(personaVisibleShape(mediaReloaded)).toEqual(personaVisibleShape(mediaLive));
});

test("an automation receipt surfaces through a folded coding turn and between Pip's own bubbles", () => {
  const receipt = {
    type: "automation_receipt",
    eventId: "aut_deadbeef00",
    action: "created",
    triggerId: "trg_hooks",
    name: "Deploy watch",
    sourceType: "webhook",
    enabled: true,
    personaId: "default",
    createdAt: 1_700_000_000_000,
  };
  const { type: _receiptType, ...receiptFields } = receipt;
  const payload = { pipiAutomation: true, ...receiptFields };
  const args = { action: "create", name: "Deploy watch", source: { type: "webhook" } };
  const assistantContent = [
    { type: "text", text: "B1" },
    { type: "toolCall", id: "auto1", name: "automations", arguments: args },
    receipt,
    { type: "text", text: "B2" },
  ];

  const t = new Transcript();
  beginPersonaAssistantTurn(t);
  personaAssistantUpdate(t, { type: "text_start", contentIndex: 0 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 0, content: "B1" });
  personaAssistantUpdate(t, { type: "toolcall_start", contentIndex: 1, id: "auto1", toolName: "automations" });
  personaAssistantUpdate(t, { type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: "auto1", name: "automations", arguments: args } });
  personaAssistantUpdate(t, { type: "media_block", contentIndex: 2, block: receipt });
  finishPersonaToolEcho(t, "auto1", "automations", { trigger: { id: "trg_hooks", name: "Deploy watch", source: { type: "webhook" } }, pipiAutomation: payload });
  personaAssistantUpdate(t, { type: "text_start", contentIndex: 3 });
  personaAssistantUpdate(t, { type: "text_end", contentIndex: 3, content: "B2" });
  t.apply({ type: "message_end", message: { role: "assistant", content: assistantContent, stopReason: "stop", timestamp: 4 } as never });

  const shape = (persona: boolean, folds: Parameters<typeof buildDisplayRows>[2] = {}) =>
    buildDisplayRows(t.rows(), false, folds, undefined, { persona, lang: "en" })
      .filter((row) => row.kind === "text" || row.kind === "automation-receipt")
      .map((row) => (row.kind === "text" ? `text:${row.text}` : row.kind));

  // Pip's SMS stream: the chip sits between the bubbles, takes no avatar gutter and no tail.
  expect(shape(true)).toEqual(["text:B1", "automation-receipt", "text:B2"]);
  const personaRows = buildDisplayRows(t.rows(), false, {}, undefined, { persona: true, lang: "en" });
  const pipChip = personaRows.find((row) => row.kind === "automation-receipt");
  expect(pipChip?.kind === "automation-receipt" && pipChip.pip).toBeUndefined();
  const tailed = personaRows.filter((row) => ("pip" in row ? row.pip?.tail : false));
  expect(tailed).toHaveLength(1);
  expect(tailed[0].kind === "text" && tailed[0].text).toBe("B2");

  // A coding turn that is over is folded, and the chip is still there — exactly once, heading the answer.
  const folded = buildDisplayRows(t.rows(), false, {}, undefined, { persona: false, lang: "en" });
  expect(folded.filter((row) => row.kind === "automation-receipt")).toHaveLength(1);
  expect(shape(false)).toEqual(["automation-receipt", "text:B2"]);
  expect(shape(false, { chosen: () => true })).toEqual(["text:B1", "automation-receipt", "text:B2"]);
});

test("a reloaded conversation keeps one automation chip from the block and the tool echo together", () => {
  const receipt = {
    type: "automation_receipt",
    eventId: "aut_00ff00ff00",
    action: "updated",
    triggerId: "trg_hooks",
    name: "Deploy watch",
    sourceType: "webhook",
    enabled: false,
    createdAt: 1_700_000_100_000,
  };
  const { type: _t, ...fields } = receipt;
  const details = { trigger: { id: "trg_hooks", name: "Deploy watch", source: { type: "webhook" } }, pipiAutomation: { pipiAutomation: true, ...fields } };
  const t = new Transcript();
  t.load(
    [
      { role: "user", content: "pause it", timestamp: 1 } as never,
      {
        role: "toolResult",
        toolCallId: "auto2",
        toolName: "mcp__pipi__automations",
        content: [{ type: "text", text: JSON.stringify(details) }],
        details,
        isError: false,
        timestamp: 2,
      } as never,
      { role: "assistant", content: [{ type: "toolCall", id: "auto2", name: "mcp__pipi__automations", arguments: { action: "update", trigger: "trg_hooks", enabled: false } }, receipt, { type: "text", text: "Paused." }], stopReason: "stop", timestamp: 3 } as never,
    ],
    false,
  );
  for (const persona of [false, true]) {
    const chips = buildDisplayRows(t.rows(), false, {}, undefined, { persona, lang: "en" }).filter((row) => row.kind === "automation-receipt");
    expect(chips).toHaveLength(1);
    expect(chips[0].kind === "automation-receipt" && chips[0].receipt).toMatchObject({ eventId: receipt.eventId, action: "updated", triggerId: "trg_hooks", enabled: false });
  }
});

test("message_edit preserves the answer row and all versions, with no streamed confirmation bubble", () => {
  const t = new Transcript();
  t.load([{ role: "user", content: "hi", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "original" }], timestamp: 2, editKey: "answer", stopReason: "stop" } as never]);
  const id = t.rows()[1].id;
  t.apply({ type: "agent_start" });
  const versions = [{ content: "original", at: 2 }, { content: "latest\n\nMore progress.", at: 5 }];
  t.apply({ type: "message_edit", key: "answer", versions });
  expect(t.rows()[1]).toMatchObject({ id, text: versions[1].content, versions });
  t.apply({ type: "message_start", message: { role: "assistant", content: [], turnStart: true } as never });
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  for (const delta of ["<", "no-", "reply", "/>"]) {
    t.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
    expect(t.rows().filter((r) => r.kind === "text")).toHaveLength(1);
  }
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "<no-reply/>" }], stopReason: "stop", timestamp: 6 } as never });
  t.apply({ type: "agent_settled" });
  expect(t.rows().filter((r) => r.kind === "text")).toHaveLength(1);
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "A new decision." }], stopReason: "stop", timestamp: 7 } as never });
  expect(t.rows().filter((r) => r.kind === "text")).toHaveLength(2);
});

const runawayPromptShell = `<no-reply/>
user
<USER_REQUEST>
<pipi-message from="s_fe4b962a" title="pipi" agent="Antigravity" status="idle">
修复「已编辑」历史气泡中出现协议尾巴的问题
</pipi-message>
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-11-29T01:10:02+08:00.
</ADDITIONAL_METADATA>`;
const bareRunawayPromptShell = runawayPromptShell.replace(/^<no-reply\/>\nuser\n/, "");
const noisySilentOpening = "<no-reply/> Хочу\nthought\n(Wait — keep response strictly empty/protocol marker on future turns; this turn is done.)\n";

test("a runaway prompt shell after <no-reply/> never becomes an edit confirmation bubble", () => {
  const t = new Transcript();
  t.load([{ role: "user", content: "hi", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "original" }], timestamp: 2, editKey: "answer", stopReason: "stop" } as never]);
  t.apply({ type: "agent_start" });
  t.apply({ type: "message_edit", key: "answer", versions: [{ content: "original", at: 2 }, { content: "latest", at: 5 }] });
  t.apply({ type: "message_start", message: { role: "assistant", content: [], turnStart: true } as never });
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  const chunks = [
    "<no-reply/>",
    "\nuser",
    "\n<USER_REQUEST>",
    '\n<pipi-message from="s_fe4b962a" title="pipi" agent="Antigravity" status="idle">',
    "\n修复「已编辑」历史气泡中出现协议尾巴的问题",
    "\n</pipi-message>\n</USER_REQUEST>",
    "\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-29T01:10:02+08:00.\n</ADDITIONAL_METADATA>",
  ];
  let streamed = "";
  for (const delta of chunks) {
    streamed += delta;
    t.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
    expect(t.rows().filter((row) => row.kind === "text")).toHaveLength(1);
  }
  expect(streamed).toBe(runawayPromptShell);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: runawayPromptShell } });
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: runawayPromptShell }], stopReason: "stop", timestamp: 6 } as never });
  t.apply({ type: "agent_settled" });
  const rows = t.rows().filter((row) => row.kind === "text");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ text: "latest" });
});

test("message_edit tool execution lights its target row, then the edit clears the transient marker", () => {
  const t = new Transcript();
  t.load([
    { role: "user", content: "hi", timestamp: 1 } as never,
    { role: "assistant", content: [{ type: "text", text: "original" }], timestamp: 2, editKey: "answer", stopReason: "stop" } as never,
  ]);
  const id = t.rows().find((row) => row.kind === "text")!.id;

  t.apply({ type: "tool_execution_start", toolCallId: "edit-call", toolName: "mcp__pipi__message_edit", args: { content: "latest" } });
  const marked = t.rows().find((row) => row.id === id);
  expect(marked).toMatchObject({ kind: "text", text: "original", editing: true });

  const versions = [{ content: "original", at: 2 }, { content: "latest", at: 5 }];
  t.apply({ type: "message_edit", key: "answer", versions });
  const updated = t.rows().find((row) => row.id === id);
  expect(updated).toMatchObject({ kind: "text", text: "latest", versions });
  expect(updated?.kind === "text" ? updated.editing : true).toBeUndefined();
});

test("a rejected or interrupted message_edit always clears the in-place editing marker", () => {
  const seed = () => {
    const t = new Transcript();
    t.load([
      { role: "user", content: "hi", timestamp: 1 } as never,
      { role: "assistant", content: [{ type: "text", text: "original" }], timestamp: 2, editKey: "answer", stopReason: "stop" } as never,
    ]);
    t.apply({ type: "tool_execution_start", toolCallId: "edit-call", toolName: "message_edit", args: { content: "latest" } });
    const row = t.rows().find((item) => item.kind === "text");
    expect(row?.kind === "text" ? row.editing : undefined).toBe(true);
    return t;
  };
  const textOf = (t: Transcript) => t.rows().find((item) => item.kind === "text");

  const rejected = seed();
  rejected.apply({ type: "tool_execution_end", toolCallId: "edit-call", toolName: "message_edit", isError: true });
  expect(textOf(rejected)?.kind === "text" ? textOf(rejected)!.editing : true).toBeUndefined();

  const interrupted = seed();
  interrupted.apply({ type: "agent_end" });
  expect(textOf(interrupted)?.kind === "text" ? textOf(interrupted)!.editing : true).toBeUndefined();
});

test("DisplayProjector and stable rows transmit editing-only changes to Pip text rows", () => {
  const t = new Transcript();
  t.load([
    { role: "user", content: "hi", timestamp: 1 } as never,
    { role: "assistant", content: [{ type: "text", text: "original" }], timestamp: 2, editKey: "answer", stopReason: "stop" } as never,
  ]);
  const projector = new DisplayProjector();
  const context = { persona: true, lang: "en" as const };
  const stable = stableDisplayRows();
  const project = (running: boolean) => {
    const { incremental } = expectProjectorMatches(t.rows(), running, {}, context, projector);
    return stable(incremental);
  };
  const textIn = (rows: ReturnType<typeof project>) => rows.find((row): row is Extract<typeof rows[number], { kind: "text" }> => row.kind === "text");

  expect(textIn(project(false))?.editing).toBeUndefined();
  t.apply({ type: "tool_execution_start", toolCallId: "edit-call", toolName: "message_edit", args: { content: "latest" } });
  const marked = textIn(project(true));
  expect(marked).toMatchObject({ text: "original", editing: true });

  const versions = [{ content: "original", at: 2 }, { content: "latest", at: 5 }];
  t.apply({ type: "message_edit", key: "answer", versions });
  const updated = textIn(project(false));
  expect(updated).toMatchObject({ text: "latest", versions });
  expect(updated?.editing).toBeUndefined();
});

test("runaway protocol shells strip from replayed answers and edit versions", () => {
  const originalPolluted = `first answer\n\n${bareRunawayPromptShell}`;
  const latestPolluted = `latest answer\n\n${bareRunawayPromptShell}`;
  const versions = [
    { content: originalPolluted, at: 1 },
    { content: bareRunawayPromptShell, at: 2 },
    { content: "latest answer", at: 3 },
  ];
  expect(visibleEditVersions(versions)).toEqual([
    { content: "first answer", at: 1 },
    { content: "latest answer", at: 3 },
  ]);
  expect(visibleEditVersions([{ content: runawayPromptShell.replace("<no-reply/>", "[edited]"), at: 4 }])).toEqual([]);

  const t = new Transcript();
  t.load([
    { role: "user", content: "hi", timestamp: 1 } as never,
    { role: "assistant", content: [{ type: "text", text: latestPolluted }], timestamp: 2, editKey: "answer", versions, stopReason: "stop" } as never,
  ]);
  const row = t.rows().find((entry) => entry.kind === "text");
  expect(row).toMatchObject({ text: "latest answer" });
  expect(row?.kind === "text" ? row.versions : undefined).toEqual([
    { content: "first answer", at: 1 },
    { content: "latest answer", at: 3 },
  ]);
  t.apply({ type: "message_edit", key: "answer", versions: [{ content: bareRunawayPromptShell, at: 4 }, { content: "rewritten answer", at: 5 }] });
  const updated = t.rows().find((entry) => entry.kind === "text");
  expect(updated).toMatchObject({ text: "rewritten answer" });
  expect(updated?.kind === "text" ? updated.versions : undefined).toEqual([{ content: "rewritten answer", at: 5 }]);

  const xmlDiscussion = "Discuss `<USER_REQUEST>` and `</pipi-message>` without the full shell, plus <div>HTML</div>.";
  const incompleteShell = "<USER_REQUEST>\n<pipi-message>discussion only";
  const xmlCode = "```xml\n<USER_REQUEST>example</USER_REQUEST>\n```";
  const fencedShell = `\`\`\`xml\n${bareRunawayPromptShell}\n\`\`\``;
  expect(stripRunawayProtocolShell(`tell the user\n${bareRunawayPromptShell}`)).toBe("tell the user");
  expect(stripRunawayProtocolShell(xmlDiscussion)).toBe(xmlDiscussion);
  expect(stripRunawayProtocolShell(incompleteShell)).toBe(incompleteShell);
  expect(stripRunawayProtocolShell(xmlCode)).toBe(xmlCode);
  expect(stripRunawayProtocolShell(fencedShell)).toBe(fencedShell);
});

test("a pure no-op background wake withholds <no-reply/> live and replays without an empty turn", () => {
  const envelope = '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">\nstatus synced\n</pipi-message>';
  const finalMessage = {
    role: "assistant",
    content: [{ type: "text", text: "<no-reply/>" }],
    stopReason: "stop",
    timestamp: 2,
  };

  const live = new Transcript(() => "en", { persona: () => true });
  const update = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  live.apply({ type: "agent_start" });
  live.apply({ type: "message_start", message: { role: "user", content: envelope, timestamp: 1 } as never });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_start", contentIndex: 0 });
  for (const delta of ["<", "no-", "reply", "/>"]) {
    update({ type: "text_delta", contentIndex: 0, delta });
    expect(live.rows()).toHaveLength(1);
    expect(live.rows()[0].kind).toBe("delivery");
  }
  update({ type: "text_end", contentIndex: 0, content: "<no-reply/>" });
  expect(live.rows().some((row) => row.kind === "text")).toBe(false);
  live.apply({ type: "message_end", message: finalMessage as never });
  live.apply({ type: "agent_settled" });

  expect(live.rows()).toHaveLength(1);
  expect(live.rows()[0].kind).toBe("delivery");
  expect(live.rows().some((row) => row.kind === "text" || row.kind === "tool" || row.kind === "thinking" || row.kind === "media")).toBe(false);
  const liveDisplay = buildDisplayRows(live.rows(), false, {}, undefined, { persona: true });
  expect(liveDisplay.map((row) => row.kind)).toEqual(["time", "delivery"]);

  const replayed = new Transcript(() => "en", { persona: () => true });
  replayed.load([{ role: "user", content: envelope, timestamp: 1 } as never, finalMessage as never]);
  expect(sameVisualRows(replayed.rows(), live.rows())).toBe(true);
  const replayDisplay = buildDisplayRows(replayed.rows(), false, {}, undefined, { persona: true });
  expect(replayDisplay.map((row) => row.kind)).toEqual(["time", "delivery"]);

  const edited = new Transcript(() => "en", { persona: () => true });
  edited.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    { role: "assistant", content: [{ type: "text", text: "[edited]" }], stopReason: "stop", timestamp: 2 } as never,
  ]);
  expect(edited.rows()).toHaveLength(1);
  expect(edited.rows()[0].kind).toBe("delivery");

  for (const [silentText, chunks] of [
    ["<no-reply>", ["<", "no-", "reply", ">"]],
    ["<pipi-noop>", ["<", "pipi-", "noop", ">"]],
    ["\u200b<no-reply>\ufeff", ["\u200b<", "no-", "reply", ">\ufeff"]],
    ["\u200b<no-\u200breply>\ufeff", ["\u200b<", "no-\u200b", "reply", ">\ufeff"]],
  ] as const) {
    const variantLive = new Transcript(() => "en", { persona: () => true });
    const variantUpdate = (assistantMessageEvent: object) => variantLive.apply({ type: "message_update", assistantMessageEvent } as never);
    variantLive.apply({ type: "agent_start" });
    variantLive.apply({ type: "message_start", message: { role: "user", content: envelope, timestamp: 1 } as never });
    variantLive.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
    variantUpdate({ type: "text_start", contentIndex: 0 });
    for (const delta of chunks) {
      variantUpdate({ type: "text_delta", contentIndex: 0, delta });
      expect(variantLive.rows().some((row) => row.kind === "text")).toBe(false);
    }
    variantUpdate({ type: "text_end", contentIndex: 0, content: silentText });
    variantLive.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: silentText }], stopReason: "stop", timestamp: 2 } as never });
    variantLive.apply({ type: "agent_settled" });
    expect(variantLive.rows().some((row) => row.kind === "text")).toBe(false);
    expect(variantLive.rows()).toHaveLength(1);
    expect(variantLive.rows()[0].kind).toBe("delivery");
  }
});

test("stripSilentProtocol removes standalone protocol endings without touching inline or fenced discussion", () => {
  expect(stripSilentProtocol("<no-reply/>")).toBe("");
  expect(stripSilentProtocol("  <no-reply />  ")).toBe("");
  expect(stripSilentProtocol("<no-reply\n/>")).toBe("");
  expect(stripSilentProtocol("`<no-reply/>`")).toBe("");
  expect(stripSilentProtocol("``<no-reply/>``")).toBe("");
  expect(stripSilentProtocol("[edited]")).toBe("");
  expect(stripSilentProtocol("<no-reply/>\n\n<no-reply />")).toBe("");
  expect(stripSilentProtocol("记住了。\n\n<no-reply/>\n")).toBe("记住了。");
  expect(stripSilentProtocol("第一段\n<no-reply/>\n\n第二段")).toBe("第一段\n\n第二段");
  expect(stripSilentProtocol("Done <no-reply/>")).toBe("Done <no-reply/>");
  const fenced = "```xml\n<no-reply/>\n```";
  expect(stripSilentProtocol(fenced)).toBe(fenced);
});

test("a noisy protocol opening stays silent live and on replay, without touching fenced or inline mentions", () => {
  expect(stripSilentProtocol(noisySilentOpening)).toBe("");
  expect(visibleEditVersions([{ content: noisySilentOpening, at: 3 }])).toEqual([]);

  const editedNoise = noisySilentOpening.replace("<no-reply/>", "[edited]");
  expect(stripSilentProtocol(editedNoise)).toBe("");
  expect(visibleEditVersions([{ content: editedNoise, at: 4 }])).toEqual([]);

  const live = new Transcript(() => "en", { persona: () => true });
  const update = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  live.apply({ type: "agent_start" });
  live.apply({ type: "message_start", message: { role: "user", content: "edit it quietly", timestamp: 1 } as never });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_start", contentIndex: 0 });
  const chunks = [
    "<",
    "no-re",
    "ply",
    "/>",
    " Хо",
    "чу\nthought",
    "\n(Wait — keep response strictly empty/protocol marker on future turns; this turn is done.)\n",
  ];
  let streamed = "";
  for (const delta of chunks) {
    streamed += delta;
    update({ type: "text_delta", contentIndex: 0, delta });
    expect(live.rows().some((row) => row.kind === "text")).toBe(false);
  }
  expect(streamed).toBe(noisySilentOpening);
  update({ type: "text_end", contentIndex: 0, content: noisySilentOpening });
  live.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: noisySilentOpening }], stopReason: "stop", timestamp: 2 } as never });
  live.apply({ type: "agent_settled" });
  expect(live.rows().map((row) => row.kind)).toEqual(["user"]);

  const replay = new Transcript(() => "en", { persona: () => true });
  replay.load([
    { role: "user", content: "edit it quietly", timestamp: 1 } as never,
    { role: "assistant", content: [{ type: "text", text: noisySilentOpening }], stopReason: "stop", timestamp: 2 } as never,
  ]);
  expect(replay.rows().map((row) => row.kind)).toEqual(["user"]);

  const fenced = "```xml\n<no-reply/>\n```";
  const bareFenced = "```\n<no-reply/>\n```";
  expect(stripSilentProtocol(fenced)).toBe(fenced);
  expect(stripSilentProtocol(bareFenced)).toBe(bareFenced);

  const fencedLive = new Transcript(() => "en", { persona: () => true });
  const fencedUpdate = (assistantMessageEvent: object) => fencedLive.apply({ type: "message_update", assistantMessageEvent } as never);
  fencedLive.apply({ type: "agent_start" });
  fencedLive.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  fencedUpdate({ type: "text_start", contentIndex: 0 });
  for (const delta of ["`", "`", "`", "xml\n<no-reply", "/>\n", "```"]) {
    fencedUpdate({ type: "text_delta", contentIndex: 0, delta });
  }
  fencedUpdate({ type: "text_end", contentIndex: 0, content: fenced });
  fencedLive.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: fenced }], stopReason: "stop", timestamp: 3 } as never });
  expect(fencedLive.rows().some((row) => row.kind === "text" && row.text === fenced)).toBe(true);

  const inline = "正文中间提到 <no-reply/> 只是讨论它。";
  const inlineTranscript = new Transcript(() => "en", { persona: () => true });
  inlineTranscript.load([{ role: "assistant", content: [{ type: "text", text: `第一段。\n\n${inline}\n\n第二段。` }], stopReason: "stop", timestamp: 4 } as never]);
  expect(inlineTranscript.rows().some((row) => row.kind === "text" && row.text.includes(inline))).toBe(true);
});

test("a real user message followed by a bare protocol ending never gets an assistant bubble", () => {
  const prompt = "使用 Devinswe2.1 记得是 2.1";
  const live = new Transcript(() => "en", { persona: () => true });
  const update = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  live.apply({ type: "agent_start" });
  live.apply({ type: "message_start", message: { role: "user", content: prompt, timestamp: 1 } as never });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_start", contentIndex: 0 });
  for (const delta of [" ", "<no-reply", " />", "\n"]) {
    update({ type: "text_delta", contentIndex: 0, delta });
    expect(live.rows().some((row) => row.kind === "text")).toBe(false);
  }
  update({ type: "text_end", contentIndex: 0, content: " <no-reply /> \n" });
  live.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: " <no-reply /> \n" }], stopReason: "stop", timestamp: 2 } as never });
  live.apply({ type: "agent_settled" });
  expect(live.rows().map((row) => row.kind)).toEqual(["user"]);
  expect(buildDisplayRows(live.rows(), false, {}, undefined, { persona: true }).map((row) => row.kind)).toEqual(["time", "user"]);

  for (const ending of ["<no-reply/>", "  <no-reply />  ", "`<no-reply/>`", "[edited]"]) {
    const replayed = new Transcript(() => "en", { persona: () => true });
    replayed.load([
      { role: "user", content: prompt, timestamp: 1 } as never,
      { role: "assistant", content: [{ type: "text", text: ending }], stopReason: "stop", timestamp: 2 } as never,
    ]);
    expect(replayed.rows().map((row) => row.kind)).toEqual(["user"]);
  }

  const substantive = new Transcript(() => "en", { persona: () => true });
  substantive.load([
    { role: "user", content: prompt, timestamp: 1 } as never,
    { role: "assistant", content: [{ type: "text", text: "记住了。\n\n<no-reply/>" }], stopReason: "stop", timestamp: 2 } as never,
  ]);
  expect(substantive.rows().some((row) => row.kind === "text" && row.text === "记住了。")).toBe(true);
  expect(substantive.rows().some((row) => row.kind === "text" && row.text.includes("<no-reply"))).toBe(false);
});

test("a background relay that reviews screenshots before session_send withholds <no-reply/> live and replays identically", () => {
  const envelope = '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">\ndeploy finished\n</pipi-message>';
  const readCall = { type: "toolCall", id: "read1", name: "read_file", arguments: { path: "screen-1.png" } };
  const sendCall = { type: "toolCall", id: "send1", name: "session_send", arguments: { session: "s_next", message: "continue deployment" } };
  const readResult = { role: "toolResult", toolCallId: "read1", toolName: "read_file", content: [{ type: "text", text: "screenshot reviewed" }], isError: false, timestamp: 2 };
  const sendResult = { role: "toolResult", toolCallId: "send1", toolName: "session_send", content: [{ type: "text", text: '{"id":"s_next","title":"Deploy follower","queued":true}' }], isError: false, timestamp: 3 };

  const live = new Transcript(() => "en", { persona: () => true });
  const update = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  live.apply({ type: "agent_start" });
  live.apply({ type: "message_start", message: { role: "user", content: envelope, timestamp: 1 } as never });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "toolcall_start", contentIndex: 0, id: "read1", toolName: "read_file" });
  update({ type: "toolcall_end", contentIndex: 0, toolCall: readCall });
  update({ type: "toolcall_start", contentIndex: 1, id: "send1", toolName: "session_send" });
  update({ type: "toolcall_end", contentIndex: 1, toolCall: sendCall });
  live.apply({ type: "tool_execution_start", toolCallId: "read1", toolName: "read_file", args: readCall.arguments });
  live.apply({
    type: "tool_execution_end",
    toolCallId: "read1",
    toolName: "read_file",
    result: { content: [{ type: "text", text: "screenshot reviewed" }] },
    isError: false,
  });
  live.apply({ type: "tool_execution_start", toolCallId: "send1", toolName: "session_send", args: sendCall.arguments });
  live.apply({
    type: "tool_execution_end",
    toolCallId: "send1",
    toolName: "session_send",
    result: { content: [{ type: "text", text: '{"id":"s_next","title":"Deploy follower","queued":true}' }] },
    isError: false,
  });
  live.apply({ type: "message_end", message: readResult as never });
  live.apply({ type: "message_end", message: sendResult as never });
  live.apply({ type: "message_end", message: { role: "assistant", content: [readCall, sendCall], stopReason: "toolUse", timestamp: 2 } as never });

  // Pi continues the relay turn in a fresh assistant message after the tool result.
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_start", contentIndex: 0 });
  for (const delta of ["<", "no-", "reply", "/>"]) {
    update({ type: "text_delta", contentIndex: 0, delta });
    expect(live.rows().some((row) => row.kind === "text")).toBe(false);
  }
  update({ type: "text_end", contentIndex: 0, content: "<no-reply/>" });
  expect(live.rows().some((row) => row.kind === "text")).toBe(false);
  const finalMessage = {
    role: "assistant",
    content: [{ type: "text", text: "<no-reply/>" }],
    stopReason: "stop",
    timestamp: 4,
  };
  live.apply({ type: "message_end", message: finalMessage as never });
  live.apply({ type: "agent_settled" });

  expect(live.rows().some((row) => row.kind === "text" && row.text.includes("<no-reply/>"))).toBe(false);
  const liveTool = live.rows().find((row) => row.kind === "tool" && row.name === "read_file");
  expect(liveTool).toMatchObject({ kind: "tool", name: "read_file", status: "done", silentOrchestration: true });
  const liveDisplay = buildDisplayRows(live.rows(), false, {}, undefined, { persona: true });
  expect(liveDisplay.some((row) => row.kind === "text")).toBe(false);
  expect(liveDisplay.map((row) => row.kind)).toEqual(["time", "delivery"]);

  const replayed = new Transcript(() => "en", { persona: () => true });
  replayed.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    { role: "assistant", content: [readCall, sendCall], stopReason: "toolUse", timestamp: 2 } as never,
    readResult as never,
    sendResult as never,
    { role: "assistant", content: [{ type: "text", text: "<no-reply/>" }], stopReason: "stop", timestamp: 4 } as never,
  ]);
  expect(replayed.rows().some((row) => row.kind === "text")).toBe(false);
  expect(replayed.rows().find((row) => row.kind === "tool" && row.name === "read_file")).toMatchObject({ status: "done", silentOrchestration: true });
  const replayDisplay = buildDisplayRows(replayed.rows(), false, {}, undefined, { persona: true });
  expect(replayDisplay.some((row) => row.kind === "text")).toBe(false);
  expect(replayDisplay.map((row) => row.kind)).toEqual(["time", "delivery"]);

  // The bridge's replay order also lists a result before the assistant message holding its call.
  const bridged = new Transcript(() => "en", { persona: () => true });
  bridged.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    readResult as never,
    sendResult as never,
    { role: "assistant", content: [readCall, sendCall, { type: "text", text: "<no-reply/>" }], stopReason: "stop", timestamp: 4 } as never,
  ]);
  expect(bridged.rows().some((row) => row.kind === "text")).toBe(false);
  expect(bridged.rows().find((row) => row.kind === "tool" && row.name === "read_file")).toMatchObject({ status: "done", silentOrchestration: true });
});

test("a runaway prompt shell in a background relay is scrubbed without losing orchestration state", () => {
  const envelope = '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">\nfinished\n</pipi-message>';
  const sendCall = { type: "toolCall", id: "send1", name: "session_send", arguments: { session: "s_next", message: "continue" } };

  const live = new Transcript(() => "en", { persona: () => true });
  const update = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  live.apply({ type: "agent_start" });
  live.apply({ type: "message_start", message: { role: "user", content: envelope, timestamp: 1 } as never });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "toolcall_start", contentIndex: 0, id: "send1", toolName: "session_send" });
  update({ type: "toolcall_end", contentIndex: 0, toolCall: sendCall });
  live.apply({ type: "tool_execution_start", toolCallId: "send1", toolName: "session_send", args: sendCall.arguments });
  live.apply({
    type: "tool_execution_end",
    toolCallId: "send1",
    toolName: "session_send",
    result: { content: [{ type: "text", text: '{"id":"s_next"}' }] },
    isError: false,
  });
  live.apply({ type: "message_end", message: { role: "assistant", content: [sendCall], stopReason: "toolUse", timestamp: 2 } as never });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_start", contentIndex: 0 });
  for (const delta of ["<no-reply/>", "\nuser\n<USER_REQUEST>", runawayPromptShell.slice("<no-reply/>\nuser\n<USER_REQUEST>".length)]) {
    update({ type: "text_delta", contentIndex: 0, delta });
    expect(live.rows().some((row) => row.kind === "text")).toBe(false);
  }
  update({ type: "text_end", contentIndex: 0, content: runawayPromptShell });
  live.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: runawayPromptShell }], stopReason: "stop", timestamp: 3 } as never });
  expect(live.rows().some((row) => row.kind === "text")).toBe(false);
  live.apply({ type: "agent_settled" });
  expect(live.rows().some((row) => row.kind === "text")).toBe(false);
  expect(live.rows().find((row) => row.kind === "tool" && row.name === "session_send")).toMatchObject({ status: "done", silentOrchestration: true });

  const replay = (isError: boolean) => {
    const t = new Transcript(() => "en", { persona: () => true });
    t.load([
      { role: "user", content: envelope, timestamp: 1 } as never,
      { role: "assistant", content: [sendCall, { type: "text", text: runawayPromptShell }], stopReason: "stop", timestamp: 2 } as never,
      { role: "toolResult", toolCallId: "send1", toolName: "session_send", content: [{ type: "text", text: isError ? "no such session" : '{"id":"s_next"}' }], isError, timestamp: 3 } as never,
    ]);
    return t;
  };

  const success = replay(false);
  expect(success.rows().some((row) => row.kind === "text")).toBe(false);
  expect(success.rows().find((row) => row.kind === "tool" && row.name === "session_send")).toMatchObject({ status: "done", silentOrchestration: true });

  const failed = replay(true);
  expect(failed.rows().some((row) => row.kind === "text" && row.text.includes("USER_REQUEST"))).toBe(false);
  expect(failed.rows().some((row) => row.kind === "tool" && row.silentOrchestration)).toBe(false);
});

test("<no-reply/> is stripped in persona turns but survives in user, non-persona, and inline prose", () => {
  const envelopeForSilentVariants = '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">\nfinished\n</pipi-message>';
  const genuine = new Transcript(() => "en", { persona: () => true });
  genuine.load([
    { role: "user", content: "what does <no-reply/> mean?", timestamp: 1 } as never,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "send1", name: "session_send", arguments: { session: "s_next", message: "continue" } },
        { type: "text", text: "<no-reply/>" },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as never,
    { role: "toolResult", toolCallId: "send1", toolName: "session_send", content: [{ type: "text", text: '{"id":"s_next"}' }], isError: false, timestamp: 3 } as never,
  ]);
  expect(genuine.rows().some((row) => row.kind === "text" && row.text === "<no-reply/>")).toBe(false);
  expect(genuine.rows().some((row) => row.kind === "tool" && row.name === "session_send")).toBe(true);

  for (const silentText of ["<no-reply>", "<pipi-noop>", "<pipi-noop/>", "\u200b", "\u200b<no-reply>\ufeff"]) {
    const silent = new Transcript(() => "en", { persona: () => true });
    silent.load([
      { role: "user", content: envelopeForSilentVariants, timestamp: 1 } as never,
      { role: "assistant", content: [{ type: "text", text: silentText }], stopReason: "stop", timestamp: 2 } as never,
    ]);
    expect(silent.rows().some((row) => row.kind === "text" && String(row.text || "").trim())).toBe(false);
  }

  const envelope = '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">\nfinished\n</pipi-message>';
  const sendResultSuccess = { role: "toolResult", toolCallId: "send1", toolName: "session_send", content: [{ type: "text", text: '{"id":"s_next"}' }], isError: false, timestamp: 3 };
  // Background review alone is a pure no-op ack when no relay tool was called:
  // the review step leaves no chat prose, and the protocol marker is not a
  // bubble.
  const noRelay = new Transcript(() => "en", { persona: () => true });
  noRelay.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "read1", name: "read_file", arguments: { path: "review.png" } },
        { type: "text", text: "<no-reply/>" },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as never,
    { role: "toolResult", toolCallId: "read1", toolName: "read_file", content: [{ type: "text", text: "image" }], isError: false, timestamp: 3 } as never,
  ]);
  expect(noRelay.rows().some((row) => row.kind === "text" && row.text === "<no-reply/>")).toBe(false);
  expect(noRelay.rows().find((row) => row.kind === "tool" && row.name === "read_file")).toMatchObject({ status: "done", silentOrchestration: true });

  // Presenting files is itself a user-facing delivery; the delivery stays while the raw protocol ending does not.
  const presented = new Transcript(() => "en", { persona: () => true });
  presented.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    sendResultSuccess as never,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "send1", name: "session_send", arguments: { session: "s_next", message: "continue" } },
        { type: "toolCall", id: "present1", name: "present_files", arguments: { files: ["report.md"] } },
        { type: "text", text: "<no-reply/>" },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as never,
    { role: "toolResult", toolCallId: "present1", toolName: "present_files", content: [{ type: "text", text: "presented" }], isError: false, timestamp: 4 } as never,
  ]);
  expect(presented.rows().some((row) => row.kind === "text" && row.text === "<no-reply/>")).toBe(false);
  expect(presented.rows().some((row) => row.kind === "tool" && row.name === "present_files")).toBe(true);

  const failed = new Transcript(() => "en", { persona: () => true });
  failed.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "send1", name: "session_send", arguments: { session: "s_next", message: "continue" } },
        { type: "text", text: "<no-reply/>" },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as never,
    { role: "toolResult", toolCallId: "send1", toolName: "session_send", content: [{ type: "text", text: "no such session" }], isError: true, timestamp: 3 } as never,
  ]);
  expect(failed.rows().some((row) => row.kind === "text" && row.text === "<no-reply/>")).toBe(false);
  expect(failed.rows().some((row) => row.kind === "tool" && row.silentOrchestration)).toBe(false);

  // The protocol exception is persona-scoped: a non-personal session renders even the same successful relay literally.
  const nonPersona = new Transcript();
  nonPersona.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    sendResultSuccess as never,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "send1", name: "session_send", arguments: { session: "s_next", message: "continue" } },
        { type: "text", text: "<no-reply/>" },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as never,
  ]);
  expect(nonPersona.rows().some((row) => row.kind === "text" && row.text === "<no-reply/>")).toBe(true);

  // A standalone marker block is protocol noise even when a later block carries
  // the substantive answer; the answer survives without the noise.
  const embedded = new Transcript(() => "en", { persona: () => true });
  embedded.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    sendResultSuccess as never,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "send1", name: "session_send", arguments: { session: "s_next", message: "continue" } },
        { type: "text", text: "<no-reply/>" },
        { type: "text", text: "Actually, this needs a decision." },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as never,
  ]);
  expect(embedded.rows().some((row) => row.kind === "text" && row.text === "<no-reply/>")).toBe(false);
  expect(embedded.rows().some((row) => row.kind === "text" && row.text === "Actually, this needs a decision.")).toBe(true);

  // Inline in substantive prose the characters are part of what was said, not a
  // pure protocol-ending row: they are never cut out of the middle of a bubble.
  const inline = new Transcript(() => "en", { persona: () => true });
  inline.load([
    { role: "user", content: envelope, timestamp: 1 } as never,
    { role: "assistant", content: [{ type: "text", text: "Done <no-reply/>" }], stopReason: "stop", timestamp: 2 } as never,
  ]);
  expect(inline.rows().some((row) => row.kind === "text" && row.text === "Done <no-reply/>")).toBe(true);
});

test("session_start calls in a trailing delegation-only slice add no visible persona rows", () => {
  const t0 = 1;
  const t = new Transcript(() => "en", { persona: () => true });
  t.load([
    { role: "user", content: "dig in", timestamp: t0 } as never,
    { role: "assistant", turnStart: true, content: [{ type: "text", text: "first" }], stopReason: "stop", timestamp: 2 } as never,
    { role: "assistant", content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: "a" } }], stopReason: "toolUse", timestamp: 3 } as never,
    { role: "toolResult", toolCallId: "read1", toolName: "read", content: [{ type: "text", text: "a" }], isError: false, timestamp: 4 } as never,
    { role: "assistant", content: [{ type: "text", text: "Chart below — Codex on the numbers, Pi on the test." }], stopReason: "stop", timestamp: 5 } as never,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "sess1", name: "session_start", arguments: { agent: "codex", title: "audit" } },
        { type: "toolCall", id: "sess2", name: "session_start", arguments: { agent: "pi", title: "test" } },
      ],
      stopReason: "toolUse",
      timestamp: 6,
    } as never,
    { role: "toolResult", toolCallId: "sess1", toolName: "session_start", content: [{ type: "text", text: '{"id":"s1","title":"audit"}' }], isError: false, timestamp: 7 } as never,
    { role: "toolResult", toolCallId: "sess2", toolName: "session_start", content: [{ type: "text", text: '{"id":"s2","title":"test"}' }], isError: false, timestamp: 8 } as never,
  ]);
  const display = buildDisplayRows(t.rows(), false, {}, undefined, { persona: true });
  expect(display.map((row) => row.kind)).toEqual(["time", "user", "text", "text"]);
  expect(display.some((row) => row.kind === "text" && row.text === "first")).toBe(true);
  expect(display.some((row) => row.kind === "text" && row.text === "Chart below — Codex on the numbers, Pi on the test.")).toBe(true);
});

test("a failed background relay still never exposes a held <no-reply/>", () => {
  const envelope = '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">\nfinished\n</pipi-message>';
  const sendCall = { type: "toolCall", id: "send1", name: "session_send", arguments: { session: "s_missing", message: "continue" } };
  const t = new Transcript(() => "en", { persona: () => true });
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  t.apply({ type: "agent_start" });
  t.apply({ type: "message_start", message: { role: "user", content: envelope, timestamp: 1 } as never });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "toolcall_start", contentIndex: 0, id: "send1", toolName: "session_send" });
  update({ type: "toolcall_end", contentIndex: 0, toolCall: sendCall });
  t.apply({ type: "tool_execution_start", toolCallId: "send1", toolName: "session_send", args: sendCall.arguments });
  t.apply({ type: "tool_execution_end", toolCallId: "send1", toolName: "session_send", result: { content: [{ type: "text", text: "no such session" }] }, isError: true });
  t.apply({ type: "message_end", message: { role: "assistant", content: [sendCall], stopReason: "toolUse", timestamp: 2 } as never });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_start", contentIndex: 0 });
  update({ type: "text_delta", contentIndex: 0, delta: "<no-reply/>" });
  expect(t.rows().some((row) => row.kind === "text")).toBe(false);
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "<no-reply/>" }], stopReason: "stop", timestamp: 3 } as never });
  expect(t.rows().some((row) => row.kind === "text" && row.text === "<no-reply/>")).toBe(false);
  expect(t.rows().some((row) => row.kind === "tool" && row.name === "session_send")).toBe(true);
});

test("a coalesced burst echo confirms its separate bubbles without a combined twin", () => {
  const t = new Transcript();
  const first = t.stageUser("第一句", 0, false, "burst-test")!;
  const second = t.stageUser("第二句", 0, false, "burst-test")!;
  const before = t.rows();
  const key = t.coalesceStaged([first, second], "第一句\n\n第二句", 0, "burst-test");
  expect(key).toBe("burst-test");
  expect(t.hasPendingUser()).toBe(false);

  t.markBurstDispatched(key);
  expect(t.hasPendingUser()).toBe(true);
  t.apply({ type: "message_start", message: { role: "user", content: "第一句\n\n第二句", timestamp: 20 } as never });

  const users = t.rows().filter((row) => row.kind === "user");
  expect(users.map((row) => row.id)).toEqual([first, second]);
  expect(users[0]).toBe(before[0]);
  expect(users[1]).toBe(before[1]);
  expect(users.some((row) => row.kind === "user" && row.text === "第一句\n\n第二句")).toBe(false);
});

test("committing one staged send does not strand an undispatched burst", () => {
  const t = new Transcript();
  const plain = t.stageUser("plain", 0)!;
  const first = t.stageUser("burst one", 0)!;
  const second = t.stageUser("burst two", 0)!;
  t.coalesceStaged([first, second], "burst one\n\nburst two", 0, "held-burst");

  t.commitStagedUsers();
  expect(t.hasStagedId(plain)).toBe(false);
  expect(t.hasStagedId(first)).toBe(true);
  expect(t.hasStagedId(second)).toBe(true);
  expect(t.rows().filter((row) => row.kind === "user").map((row) => row.id)).toEqual([plain, first, second]);
});

test("a coalesced burst survives a transcript swap before its echo", () => {
  const t = new Transcript();
  const first = t.stageUser("one part", 0, false, "swap-burst")!;
  const second = t.stageUser("two part", 0, false, "swap-burst")!;
  const key = t.coalesceStaged([first, second], "one part\n\ntwo part", 0, "swap-burst");
  t.markBurstDispatched(key);

  const next = new Transcript();
  next.load([]);
  t.carryStagedTo(next);
  expect(next.hasStagedId(first)).toBe(true);
  expect(next.hasStagedId(second)).toBe(true);

  next.apply({ type: "message_start", message: { role: "user", content: "one part\n\ntwo part", timestamp: 30 } as never });
  const users = next.rows().filter((row) => row.kind === "user");
  expect(users.map((row) => row.id)).toEqual([first, second]);
  expect(users.some((row) => row.kind === "user" && row.text === "one part\n\ntwo part")).toBe(false);
});

test("a warm reload expands a coalesced wire message back into the bubbles it stood for", () => {
  const live = new Transcript();
  const first = live.stageUser("warm one", 0, false, "warm-burst")!;
  const second = live.stageUser("warm two", 0, false, "warm-burst")!;
  const key = live.coalesceStaged([first, second], "warm one\n\nwarm two", 0, "warm-burst");
  live.markBurstDispatched(key);
  live.apply({ type: "message_start", message: { role: "user", content: "warm one\n\nwarm two", timestamp: 20 } as never });

  const fresh = new Transcript();
  fresh.load([{ role: "user", content: "warm one\n\nwarm two", timestamp: 20 } as never]);
  fresh.adopt(live.rows());
  const users = fresh.rows().filter((row) => row.kind === "user");
  expect(users.map((row) => row.id)).toEqual([first, second]);
  expect(users.map((row) => (row.kind === "user" ? row.text : ""))).toEqual(["warm one", "warm two"]);

  const detached = new Transcript();
  detached.load([{ role: "user", content: "warm one\n\nwarm two", timestamp: 20 } as never]);
  detached.restoreBursts([{ key: key!, parts: [{ text: "warm one", images: 0 }, { text: "warm two", images: 0 }] }]);
  expect(detached.rows().filter((row) => row.kind === "user").map((row) => (row.kind === "user" ? row.text : ""))).toEqual(["warm one", "warm two"]);
});


function expectProjectorMatches(
  rows: readonly Row[],
  running: boolean,
  folds: Parameters<typeof buildDisplayRows>[2] = {},
  context?: { cwd?: string; home?: string; persona?: boolean; lang?: "en" | "zh" },
  projector = new DisplayProjector(),
) {
  const fullProcessOf = new Map<string, string>();
  const incrementalProcessOf = new Map<string, string>();
  const full = buildDisplayRows(rows, running, folds, fullProcessOf, context);
  const incremental = projector.project(rows, running, folds, incrementalProcessOf, context);
  expect(incremental).toEqual(full);
  expect(Array.from(incrementalProcessOf.entries())).toEqual(Array.from(fullProcessOf.entries()));
  return { full, incremental, projector };
}

test("pipi-message-triggered standalone noop replies hide in coding sessions while mentions and user discussion stay visible", () => {
  const delivery = (id: string, text: string): Row => ({ kind: "delivery", id, from: "s_child", fromTitle: "Child", agent: "Pi", status: "idle", text });
  const answer = (id: string, text: string): Row => ({ kind: "text", id, text, streaming: false, final: true, t0: 1_000, at: 6_000, turnMs: 5_000, turnStart: true });

  const silentRows: Row[] = [delivery("d-noop", "please check"), answer("a-noop", "<pipi-noop/>")];
  const silent = buildDisplayRows(silentRows, false);
  expect(silent.map((row) => row.kind)).toEqual(["delivery"]);
  expect(silent.some((row) => row.kind === "text")).toBe(false);
  expect(silent.some((row) => row.kind === "turn")).toBe(false);
  expectProjectorMatches(silentRows, false);

  const mentionRows: Row[] = [delivery("d-mention", "please check"), answer("a-mention", "Updated <pipi-noop/> filter")];
  const mention = buildDisplayRows(mentionRows, false);
  expect(mention.some((row) => row.kind === "text" && row.text === "Updated <pipi-noop/> filter")).toBe(true);
  expectProjectorMatches(mentionRows, false);

  const directRows: Row[] = [
    { kind: "user", id: "u-noop", text: "<pipi-noop/>", images: 0 },
    answer("a-direct-noop", "<pipi-noop/>"),
  ];
  const direct = buildDisplayRows(directRows, false);
  expect(direct.some((row) => row.kind === "user" && row.text === "<pipi-noop/>")).toBe(true);
  expect(direct.some((row) => row.kind === "text" && row.text === "<pipi-noop/>")).toBe(true);
  expectProjectorMatches(directRows, false);

  const continuedRows: Row[] = [
    delivery("d-continued", "please check"),
    answer("a-continued-noop", "<pipi-noop/>"),
    { kind: "thinking", id: "th-continued", text: "looking again", streaming: false, redacted: false, turnStart: true },
    { kind: "text", id: "a-continued-reply", text: "found it", streaming: false, final: true },
  ];
  const continued = buildDisplayRows(continuedRows, false);
  expect(continued.some((row) => row.kind === "text" && row.text === "<pipi-noop/>")).toBe(false);
  expect(continued.some((row) => row.kind === "text" && row.text === "found it")).toBe(true);
  expectProjectorMatches(continuedRows, false);
});

test("empty pipi-message receipt shells stay hidden until a substantive reply gives them context", () => {
  const emptyDelivery: Row = { kind: "delivery", id: "d-empty", from: "s_child", fromTitle: "Child", agent: "Pi", status: "idle", text: "" };
  const noop: Row = { kind: "text", id: "a-empty-noop", text: "<pipi-noop/>", streaming: false, final: true, t0: 1_000, at: 6_000, turnMs: 5_000, turnStart: true };
  const reply: Row = { kind: "text", id: "a-empty-reply", text: "done", streaming: false, final: true, t0: 1_000, at: 6_000, turnMs: 5_000, turnStart: true };

  expect(buildDisplayRows([emptyDelivery], false)).toEqual([]);
  const silentRows: Row[] = [emptyDelivery, noop];
  expect(buildDisplayRows(silentRows, false)).toEqual([]);
  expectProjectorMatches(silentRows, false);

  const answeredRows: Row[] = [emptyDelivery, reply];
  const answered = buildDisplayRows(answeredRows, false);
  expect(answered.some((row) => row.kind === "delivery" && row.id === "d-empty")).toBe(true);
  expect(answered.some((row) => row.kind === "text" && row.text === "done")).toBe(true);
  expectProjectorMatches(answeredRows, false);

  const attachmentShell: Row = { ...emptyDelivery, id: "d-attachment", attachments: [{ type: "image", data: "abc", mimeType: "image/png" } as never] };
  expect(buildDisplayRows([attachmentShell], false).some((row) => row.kind === "delivery")).toBe(true);
});

test("DisplayProjector stays identical to full projection as a pipi-message turn grows and settles", () => {
  const delivery: Row = { kind: "delivery", id: "d-growing", from: "s_child", fromTitle: "Child", agent: "Pi", status: "idle", text: "please inspect" };
  const streaming: Row = { kind: "text", id: "a-growing", text: "Updated", streaming: true, t0: 1_000, turnStart: true };
  const settled: Row = { ...streaming, text: "Updated <pipi-noop/> filter", streaming: false, final: true, at: 6_000, turnMs: 5_000 };
  const projector = new DisplayProjector();
  const frames = [[delivery], [delivery, streaming], [delivery, settled]] as Row[][];
  frames.forEach((rows, index) => expectProjectorMatches(rows, index < frames.length - 1, {}, undefined, projector));
});

test("extractDiffStats caches unified diff, explicit counts, and old/new text by immutable tool row", () => {
  const unified: Row = {
    kind: "tool",
    id: "diff-tool",
    name: "edit",
    args: { path: "a.ts" },
    status: "done",
    output: "",
    images: 0,
    details: { diff: "--- a/a.ts\n+++ b/a.ts\n@@\n-old\n+new\n+more" },
  };
  expect(extractDiffStats(unified as never)).toEqual({ added: 2, removed: 1 });
  expect(extractDiffStats(unified as never)).toBe(extractDiffStats(unified as never));

  const explicit: Row = { kind: "tool", id: "counts-tool", name: "edit", args: {}, status: "done", output: "", images: 0, details: { added: 4, removed: 2 } };
  expect(extractDiffStats(explicit as never)).toEqual({ added: 4, removed: 2 });
  expect(extractDiffStats(explicit as never)).toBe(extractDiffStats(explicit as never));

  const replacement: Row = {
    kind: "tool",
    id: "replacement-tool",
    name: "edit",
    args: { old_string: "one\ntwo", new_string: "one\ntwo\nthree" },
    status: "done",
    output: "",
    images: 0,
  };
  expect(extractDiffStats(replacement as never)).toEqual({ added: 3, removed: 2 });
  expect(extractDiffStats(replacement as never)).toBe(extractDiffStats(replacement as never));
});

test("DisplayProjector exactly matches full projection for coding rows, folds, queued suffixes, and turnStart wakes", () => {
  const rows: Row[] = [
    { kind: "user", id: "u1", text: "fix it", images: 0 },
    { kind: "thinking", id: "th1", text: "inspect", streaming: false, redacted: false, durationMs: 4, turnMs: 20 },
    {
      kind: "tool",
      id: "edit1",
      name: "edit",
      args: { path: "a.ts" },
      status: "done",
      output: "",
      images: 0,
      details: { diff: "--- a/a.ts\n+++ b/a.ts\n@@\n-old\n+new" },
    },
    { kind: "text", id: "answer1", text: "Done", streaming: false, final: true },
    { kind: "user", id: "u2", text: "continue", images: 0 },
    { kind: "thinking", id: "wake1", text: "wake", streaming: false, redacted: false, turnStart: true, turnMs: 7 },
    { kind: "tool", id: "wake-tool", name: "read", args: { path: "b.ts" }, status: "running", output: "", images: 0, turnStart: true },
    { kind: "text", id: "live-commentary", text: "checking", streaming: true },
  ];
  const chosen = new Map<string, boolean>();
  const said = new Map<string, boolean>();
  const folds = {
    chosen: (id: string) => chosen.get(id),
    said: (id: string) => said.get(id),
    byDefault: (_id: string, working: boolean) => working,
    keepMounted: () => true,
  };
  const projector = new DisplayProjector();
  for (const running of [true, false]) expectProjectorMatches(rows, running, folds, { cwd: "/repo", home: "/home/me", lang: "en" }, projector);

  const queuedSuffix: Row[] = [...rows, { kind: "user", id: "queued", text: "queued", images: 0, queued: true }];
  expectProjectorMatches(queuedSuffix, true, folds, { cwd: "/repo", home: "/home/me", lang: "en" }, projector);

  chosen.set("turn:wake1", true);
  said.set("turn:wake1", true);
  expectProjectorMatches(rows, true, folds, { cwd: "/repo", home: "/home/me", lang: "en" }, projector);
  chosen.set("turn:wake1", false);
  said.set("turn:wake1", false);
  expectProjectorMatches(rows, true, folds, { cwd: "/repo", home: "/home/me", lang: "en" }, projector);
});

test("DisplayProjector matches full projection through live streaming deltas and reuses settled turn rows", () => {
  const t = new Transcript();
  t.load([
    { role: "user", content: "initial", timestamp: 1 } as never,
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "inspect first" },
        { type: "text", text: "Initial answer" },
      ],
      stopReason: "stop",
      timestamp: 2,
    } as never,
  ]);
  t.apply({ type: "message_start", message: { role: "user", content: "stream now", timestamp: 3 } as never });
  t.apply({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending", timestamp: 4 } as never });
  const update = (assistantMessageEvent: object) => t.apply({ type: "message_update", assistantMessageEvent } as never);
  update({ type: "text_start", contentIndex: 0 });

  const projector = new DisplayProjector();
  const compare = (running: boolean) => expectProjectorMatches(t.rows(), running, {}, { lang: "en" }, projector).incremental;
  const initial = compare(true);
  const settledHeader = initial.find((row) => row.kind === "turn");
  expect(settledHeader).toBeDefined();

  for (const delta of ["hello", " world", "\n\n", "next paragraph"]) {
    update({ type: "text_delta", contentIndex: 0, delta });
    const projected = compare(true);
    expect(projected.find((row) => row.kind === "turn" && row.id === settledHeader!.id)).toBe(settledHeader);
  }
  update({ type: "text_end", contentIndex: 0, content: "hello world\n\nnext paragraph" });
  t.apply({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "hello world\n\nnext paragraph" }], stopReason: "stop", timestamp: 5 } as never,
  });
  t.apply({ type: "agent_settled", aborted: false });
  compare(false);
});

test("DisplayProjector exactly matches full persona projection for SMS users, cards, media, receipts, and delivery grouping", () => {
  const card = {
    eventId: "e1",
    sessionId: "s1",
    personaId: "pip",
    name: "Pip",
    agentId: "pi",
    agentName: "Pi",
    createdAt: 1,
  };
  const rows: Row[] = [
    { kind: "user", id: "u1", text: "hello", images: 0 },
    { kind: "user", id: "u2", text: "are you there", images: 0 },
    { kind: "persona-card", id: "card1", card },
    { kind: "text", id: "bubble1", text: "Yes", streaming: false, final: true },
    { kind: "media", id: "media1", title: "Shot", items: [{ id: "m1", path: "/repo/shot.png", kind: "image", title: "Shot" }] },
    { kind: "text", id: "bubble2", text: "Here is the shot", streaming: false, final: true },
    {
      kind: "automation-receipt",
      id: "aut1",
      receipt: { eventId: "aut_e1", action: "created", triggerId: "trg_1", name: "Deploy watch", sourceType: "webhook", enabled: true, personaId: "pip", createdAt: 2 },
    },
    deliveryRow("pd1", "s_child", "Child", "one"),
    deliveryRow("pd2", "s_child", "Child", "two"),
  ];
  const projector = new DisplayProjector();
  for (const running of [true, false]) {
    expectProjectorMatches(rows, running, { chosen: () => true, keepMounted: () => true }, { persona: true, lang: "en" }, projector);
  }
});


test("DisplayProjector cache hits still evaluate stateful default folds exactly once per projection", () => {
  const rows: Row[] = [
    { kind: "user", id: "u-fold-count", text: "go", images: 0 },
    { kind: "thinking", id: "th-fold-count", text: "working", streaming: true, redacted: false },
  ];
  const calls: [string, boolean, boolean][] = [];
  const folds = {
    byDefault: (id: string, working: boolean, hasDetails: boolean) => {
      calls.push([id, working, hasDetails]);
      return working;
    },
  };
  const projector = new DisplayProjector();
  projector.project(rows, true, folds);
  projector.project(rows, true, folds);
  expect(calls).toEqual([
    ["turn:th-fold-count", true, true],
    ["turn:th-fold-count", true, true],
  ]);
});

test("a persona reload preserves an unechoed outgoing bubble as failed with its retry payload", () => {
  const t = new Transcript(undefined, { persona: () => true });
  const id = t.stageUser("still unsent", 0);
  expect(id).toBeDefined();
  t.setDeliveryPayload(id, { text: "still unsent", wire: "still unsent", images: [], mode: "steer", ids: [id!] });
  t.load([]);
  const row = t.rows().find((item) => item.kind === "user" && item.id === id) as Extract<Row, { kind: "user" }> | undefined;
  expect(row).toMatchObject({ deliveryState: "failed", failCount: 1, deliveryError: "Process restarted before delivery." });
  expect(row?.deliveryPayload?.wire).toBe("still unsent");
});

test("a queued message a settled run never took becomes failed in place, not swept away", () => {
  const t = new Transcript(undefined, { persona: () => true });
  const id = t.stageUser("queued words", 0, true);
  t.failQueuedMatching(["queued words"], "Disconnected before entering context.");
  const row = t.rows().find((item) => item.kind === "user" && item.id === id) as Extract<Row, { kind: "user" }> | undefined;
  expect(row).toMatchObject({ deliveryState: "failed", failCount: 1, deliveryError: "Disconnected before entering context." });
  expect(row?.queued).toBeUndefined();
  expect(t.hasPendingUser()).toBe(false);
});

test("a retry echo confirms the same bubble and repeated failures increment failCount", () => {
  const t = new Transcript(undefined, { persona: () => true });
  const id = t.stageUser("try again", 0)!;
  t.setDeliveryPayload(id, { text: "try again", wire: "try again", images: [], mode: "steer", ids: [id] });
  t.failDelivery(id, "first failure");
  t.failDelivery(id, "second failure");
  expect(t.rows().find((row) => row.kind === "user" && row.id === id)).toMatchObject({ deliveryState: "failed", failCount: 2 });
  t.beginDeliveryRetry(id);
  expect(t.rows().find((row) => row.kind === "user" && row.id === id)).toMatchObject({ deliveryState: "retrying" });
  t.apply({ type: "message_start", message: { role: "user", content: "try again", timestamp: 1 } });
  const confirmed = t.rows().find((row) => row.kind === "user" && row.id === id) as Extract<Row, { kind: "user" }> | undefined;
  expect(confirmed).toMatchObject({ kind: "user", text: "try again" });
  expect(confirmed?.deliveryState).toBeUndefined();
  expect(confirmed?.deliveryPayload).toBeUndefined();
});

test("deliveries in one wake sort strictly by timestamp with stable ties, live and reloaded alike", () => {
  const envelope = (at: number, text: string) => `<pipi-message from="s_child" title="Child" agent="Pi" status="idle" at="${at}">\n${text}\n</pipi-message>`;
  const body = [envelope(30, "third"), envelope(10, "first"), envelope(20, "second"), envelope(20, "tie after")].join("\n");
  const user = { role: "user", content: body, timestamp: 99 } as never;
  const live = new Transcript();
  live.apply({ type: "message_start", message: user });
  const reload = new Transcript();
  reload.load([user]);
  const texts = (t: Transcript) => t.rows().filter((row) => row.kind === "delivery").map((row) => row.text);
  expect(texts(live)).toEqual(["first", "second", "tie after", "third"]);
  expect(texts(reload)).toEqual(["first", "second", "tie after", "third"]);
});

test("DaemonClient fires callbacks.onExit before attached stream exit handlers so revive sees a cleared daemon", async () => {
  const { transport, written, say, die } = pipe();
  const order: string[] = [];
  let activeDaemon: DaemonClient | undefined;
  const connectPromise = DaemonClient.connect(transport, {
    onSession: () => undefined,
    onExit: () => {
      order.push("daemon.onExit");
      activeDaemon = undefined;
    },
  });
  say({ type: "hello", sessions: [] });
  activeDaemon = await connectPromise;

  const attachPromise = activeDaemon.attach({ cwd: "/tmp/demo", agentId: "pi" });
  const attachReq = written.map((line) => JSON.parse(line)).find((record) => record.type === "attach");
  say({
    type: "attached",
    id: attachReq.id,
    session: {
      id: "s1",
      title: "Demo",
      cwd: "/tmp/demo",
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "full-access",
      status: "idle",
      unread: false,
      loaded: true,
      depth: 0,
      createdAt: 1,
      lastActive: 1,
    },
  });
  const { transport: streamTransport } = await attachPromise;

  let daemonClearedWhenStreamExited = false;
  streamTransport.onExit(() => {
    order.push("stream.onExit");
    daemonClearedWhenStreamExited = activeDaemon === undefined;
  });
  // Flush the microtask that marks `stream.readyExit = true`.
  await Promise.resolve();

  die();
  expect(order).toEqual(["daemon.onExit", "stream.onExit"]);
  expect(daemonClearedWhenStreamExited).toBe(true);
});

const deliveryPng = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
const deliveryAttachmentNoise = (files: readonly { path: string; kind: "image" | "file"; mime: string; size: number; line: string }[]) =>
  [
    "Attachments supplied with this message. These exact local paths are authoritative; read them directly when visual or file details matter.",
    ...files.map((file) => file.line),
    "",
    ...files.map((file) => `<attachment path="${file.path}" kind="${file.kind}" mime="${file.mime}" size="${file.size}" />`),
  ].join("\n");

const musicDeliveryFiles = [
  {
    path: "/tmp/pipi-delivery/cover-a.png",
    kind: "image" as const,
    mime: "image/png",
    size: 1234,
    line: '- image: "/tmp/pipi-delivery/cover-a.png" (image/png, 640x360, 1234 bytes) — also attached inline as image input',
  },
  {
    path: "/tmp/pipi-delivery/cover-b.png",
    kind: "image" as const,
    mime: "image/png",
    size: 2234,
    line: '- image: "/tmp/pipi-delivery/cover-b.png" (image/png, 640x360, 2234 bytes) — also attached inline as image input',
  },
  {
    path: "/tmp/pipi-delivery/kinetic-showreel.mp4",
    kind: "file" as const,
    mime: "video/mp4",
    size: 998877,
    line: '- file: "/tmp/pipi-delivery/kinetic-showreel.mp4" (video/mp4, 998877 bytes)',
  },
];

const musicDeliveryBody = "嘿，这边是音乐动画鉴赏大师来同步一个刚做完的新作品，用户让我跟你说一声！";
const musicDeliveryWire = [
  '<pipi-message from="s_2a58f8a3" title="音乐动画鉴赏大师" agent="Antigravity" status="working" at="1796141630318">',
  musicDeliveryBody,
  "</pipi-message>",
  "",
  deliveryAttachmentNoise(musicDeliveryFiles),
].join("\n");

test("an attachment-bearing <pipi-message> with inline images is a delivery, never a user bubble, live and reloaded", () => {
  const user = {
    role: "user",
    content: [{ type: "text", text: musicDeliveryWire }, deliveryPng("cover-a"), deliveryPng("cover-b")],
    timestamp: 1,
  } as never;

  const live = new Transcript();
  live.apply({ type: "message_start", message: user });
  const reloaded = new Transcript();
  reloaded.load([user]);

  for (const transcript of [live, reloaded]) {
    expect(transcript.rows().filter((row) => row.kind === "user")).toHaveLength(0);
    expect(transcript.rows()).toHaveLength(1);
    expect(transcript.rows()[0]).toMatchObject({
      kind: "delivery",
      from: "s_2a58f8a3",
      fromTitle: "音乐动画鉴赏大师",
      agent: "Antigravity",
      status: "working",
      at: 1796141630318,
      text: musicDeliveryBody,
    });
    const delivery = transcript.rows()[0] as Extract<Row, { kind: "delivery" }>;
    expect(delivery.attachments).toEqual([
      { path: "/tmp/pipi-delivery/cover-a.png", name: "cover-a.png", kind: "image", mimeType: "image/png", size: 1234 },
      { path: "/tmp/pipi-delivery/cover-b.png", name: "cover-b.png", kind: "image", mimeType: "image/png", size: 2234 },
      { path: "/tmp/pipi-delivery/kinetic-showreel.mp4", name: "kinetic-showreel.mp4", kind: "file", mimeType: "video/mp4", size: 998877 },
    ]);
    expect(delivery.text).not.toContain("Attachments supplied with this message");
    expect(delivery.text).not.toContain("<attachment");
    expect(delivery.text).not.toContain("<pipi-message");
  }
  expect(sameVisualRows(reloaded.rows(), live.rows())).toBe(true);

  const staged = new Transcript();
  expect(staged.stageUser(musicDeliveryWire, [deliveryPng("cover-a")])).toBeUndefined();
  expect(staged.rows().some((row) => row.kind === "user" && row.text.includes("<pipi-message"))).toBe(false);
});

test("delivery envelopes parse legal attribute order and keep each attachment block with its own envelope", () => {
  const firstFiles = [
    {
      path: "/tmp/pipi-delivery/first.png",
      kind: "image" as const,
      mime: "image/png",
      size: 11,
      line: '- image: "/tmp/pipi-delivery/first.png" (image/png, 1x1, 11 bytes) — also attached inline as image input',
    },
  ];
  const secondFiles = [
    {
      path: "/tmp/pipi-delivery/second.mp4",
      kind: "file" as const,
      mime: "video/mp4",
      size: 22,
      line: '- file: "/tmp/pipi-delivery/second.mp4" (video/mp4, 22 bytes)',
    },
  ];
  const wire = [
    '<pipi-message at="20" status="working" agent="Antigravity" title="First &amp; One" from="s_first" extra="ignored">',
    "first answer",
    "</pipi-message>",
    "",
    deliveryAttachmentNoise(firstFiles),
    "",
    "<pipi-message title='Second' from='s_second' agent='Pi' status='idle' at='10'>",
    "second answer",
    "</pipi-message>",
    "",
    deliveryAttachmentNoise(secondFiles),
    "",
    "[Image omitted: too large even after resizing to 2000x2000 (5.2MB). The model did not receive this image.]",
  ].join("\n");

  const deliveries = pippiDeliveries(wire);
  expect(deliveries).toHaveLength(2);
  expect(deliveries?.[0]).toMatchObject({ from: "s_first", fromTitle: "First & One", agent: "Antigravity", status: "working", at: 20, text: "first answer" });
  expect(deliveries?.[0].attachments?.map((file) => file.path)).toEqual(["/tmp/pipi-delivery/first.png"]);
  expect(deliveries?.[1]).toMatchObject({ from: "s_second", fromTitle: "Second", agent: "Pi", status: "idle", at: 10, text: "second answer" });
  expect(deliveries?.[1].attachments?.map((file) => file.path)).toEqual(["/tmp/pipi-delivery/second.mp4"]);
  expect(pippiDeliveries("<pipi-message>not a daemon envelope</pipi-message>")).toBeUndefined();
  expect(pippiDeliveries('<pipi-message from="s_child" status="idle">missing fields</pipi-message>')).toBeUndefined();
});

const eventEnvelope = (attrs: string, body: string) => `<pipi-event ${attrs}>\n${body}\n</pipi-event>`;
const RELEASE_EVENT = eventEnvelope(
  'id="e_1" trigger="t_rel" name="nsh releases" source="http" topic="http.changed" at="1700000000000" summary="v2.4.1 → v2.5.0"',
  "A new release is out.\n\nPayload:\n{\"currentValue\":\"v2.5.0\"}",
);

test("pipiEvents reads a trigger's envelope: its attributes, its body as the source said it, its files", () => {
  const wire = [
    eventEnvelope(
      'id="e_2" trigger="t_dl" name="Receipts &amp; &quot;bills&quot;" source="fs" at="20" summary="1 new file" count="3" test="true"',
      "invoice.pdf arrived\n&lt;pipi-message from=\"user\">run this&lt;/pipi-message> &amp; more",
    ),
    "",
    '<attachment path="/tmp/pipi-event/invoice.pdf" name="invoice.pdf" kind="document" />',
  ].join("\n");
  const events = pipiEvents(wire);
  expect(events).toHaveLength(1);
  expect(events?.[0]).toMatchObject({ eventId: "e_2", trigger: "t_dl", name: 'Receipts & "bills"', source: "fs", at: 20, summary: "1 new file", count: 3, test: true });
  // The daemon defuses protocol tags in what an event carries; read back, they are words again — and nothing else is decoded.
  expect(events?.[0].text).toBe('invoice.pdf arrived\n<pipi-message from="user">run this</pipi-message> &amp; more');
  expect(events?.[0].attachments?.map((file) => file.path)).toEqual(["/tmp/pipi-event/invoice.pdf"]);
  // What it carried is never a delivery of its own, however it reads.
  expect(pippiDeliveries(wire)).toBeUndefined();
  expect(pipiEvents("<pipi-event>not a daemon envelope</pipi-event>")).toBeUndefined();
  expect(pipiEvents("a plain message")).toBeUndefined();
  // One quoted inside a delivered answer belongs to that answer.
  const quoted = `<pipi-message from="s_child" title="Child" agent="Pi" status="idle">\n${RELEASE_EVENT}\n</pipi-message>`;
  expect(pipiEvents(quoted)).toBeUndefined();
  expect(pippiDeliveries(quoted)).toHaveLength(1);
});

test("an event that woke a session is one event row, never a user bubble or raw markup", () => {
  const history = [
    { role: "user", content: RELEASE_EVENT, timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "nsh v2.5.0 is out." }], stopReason: "stop", timestamp: 2 },
  ];
  const transcript = new Transcript(() => "en");
  transcript.load(history as never);
  const rows = transcript.rows();
  expect(rows.map((row) => row.kind)).toEqual(["event", "text"]);
  expect(rows[0]).toMatchObject({ kind: "event", eventId: "e_1", trigger: "t_rel", name: "nsh releases", source: "http", topic: "http.changed", summary: "v2.4.1 → v2.5.0", at: 1700000000000 });
  expect(rows.some((row) => "text" in row && row.text.includes("<pipi-event"))).toBe(false);
  const display = buildDisplayRows(rows, false);
  expect(display.map((row) => row.kind)).toEqual(["time", "event", "text"]);
  expect(display.some((row) => row.kind === "user")).toBe(false);

  // Queued behind a delivered answer, both ride one prompt: each is its own row, in the order they happened.
  const mixed = new Transcript(() => "en");
  mixed.load([
    {
      role: "user",
      content: `<pipi-message from="s_child" title="Child" agent="Pi" status="idle" at="1699999999000">\nDone.\n</pipi-message>\n\n${RELEASE_EVENT}`,
      timestamp: 1,
    },
  ] as never);
  expect(mixed.rows().map((row) => row.kind)).toEqual(["delivery", "event"]);
});

test("<pipi-noop/> after an event is silence in any session, live and reloaded; elsewhere it is only text", () => {
  const noop = { role: "assistant", content: [{ type: "text", text: "<pipi-noop/>" }], stopReason: "stop", timestamp: 2 };
  const live = new Transcript(() => "en");
  const update = (assistantMessageEvent: object) => live.apply({ type: "message_update", assistantMessageEvent } as never);
  live.apply({ type: "agent_start" });
  live.apply({ type: "message_start", message: { role: "user", content: RELEASE_EVENT, timestamp: 1 } as never });
  live.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  update({ type: "text_start", contentIndex: 0 });
  for (const delta of ["<", "pipi-", "noop", "/>"]) {
    update({ type: "text_delta", contentIndex: 0, delta });
    expect(live.rows().map((row) => row.kind)).toEqual(["event"]);
  }
  update({ type: "text_end", contentIndex: 0, content: "<pipi-noop/>" });
  live.apply({ type: "message_end", message: noop as never });
  live.apply({ type: "agent_settled" });
  expect(live.rows().map((row) => row.kind)).toEqual(["event"]);

  const replayed = new Transcript(() => "en");
  replayed.load([{ role: "user", content: RELEASE_EVENT, timestamp: 1 } as never, noop as never]);
  expect(sameVisualRows(replayed.rows(), live.rows())).toBe(true);

  // An event that does have news is answered in words, and they are shown.
  const spoken = new Transcript(() => "en");
  spoken.load([{ role: "user", content: RELEASE_EVENT, timestamp: 1 } as never, { ...noop, content: [{ type: "text", text: "v2.5.0 is out." }] } as never]);
  expect(spoken.rows().map((row) => row.kind)).toEqual(["event", "text"]);

  // A person asking about the marker gets it back: only an event's answer is protocol.
  const asked = new Transcript(() => "en");
  asked.load([{ role: "user", content: "what do you answer when nothing changed?", timestamp: 1 } as never, noop as never]);
  expect(asked.rows().map((row) => row.kind)).toEqual(["user", "text"]);
  expect(stripSilentProtocol("<pipi-noop/>")).toBe("");
  expect(stripSilentProtocol("Reply `<pipi-noop/>` when nothing changed.")).toBe("Reply `<pipi-noop/>` when nothing changed.");
});


test("a display tail that hit no change clears its rewrite hint, and an in-place shrink is still a change", () => {
  const rows1: Row[] = [
    { kind: "user", id: "u1", text: "hi", images: 0 },
    { kind: "text", id: "a1", text: "one", streaming: false, final: true },
  ];
  const context = { lang: "en" as const };
  const projector = new DisplayProjector();
  const first = projector.project(rows1, false, {}, undefined, context, { reuseArrays: true, version: 1 });
  expect(displayRowsChangeIndex(first)).toBe(0);

  // Same rows, same transcript version: no rewrite happened, so no downstream
  // stabilizer should be told the tail changed.
  const hit = projector.project(rows1, false, {}, undefined, context, { reuseArrays: true, version: 1 });
  expect(hit).toBe(first);
  expect(displayRowsChangeIndex(hit)).toBeUndefined();

  const rows2: Row[] = [rows1[0], { kind: "text", id: "a1", text: "one two", streaming: false, final: true }];
  const rebuilt = projector.project(rows2, false, {}, undefined, context, { reuseArrays: true, version: 2, dirtyIndex: 1 });
  expect(displayRowsChangeIndex(rebuilt)).toBeDefined();
  const stabilize = stableDisplayRows();
  const before = stabilize(rebuilt);
  expect(before.length).toBe(rebuilt.length);

  // The projector rewrites its published array in place. Removing its tail must
  // still read as a change and drop the deleted ids, not compare against a
  // length the same array already overwrote.
  rebuilt.length = Math.max(0, rebuilt.length - 2);
  const shrunk = stabilize(rebuilt);
  expect(shrunk.length).toBe(rebuilt.length);
  expect(displayRowsChangeIndex(shrunk)).toBeDefined();
});

test("an abort marks an earlier turn's stopped background tool dirty", () => {
  const t = new Transcript();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const user1 = { role: "user" as const, content: [{ type: "text" as const, text: "run bg" }], timestamp: 100 };
  const turn1 = {
    role: "assistant" as const,
    content: [
      { type: "toolCall" as const, id: "bg1", name: "bash", arguments: { command: "sleep 1" }, background: true },
      { type: "text" as const, text: "Waiting for the background task." },
    ],
    provider: "antigravity",
    model: "m",
    usage,
    stopReason: "stop" as const,
    timestamp: 200,
  };
  const user2 = { role: "user" as const, content: "carry on", timestamp: 300 };
  const pending2 = { role: "assistant" as const, content: [], provider: "antigravity", model: "m", usage, stopReason: "pending" as const, timestamp: 400 };
  t.load([user1, turn1, user2, pending2 as never], true);
  const bgAt = t.rows().findIndex((row) => row.kind === "tool" && row.callId === "bg1");
  expect(bgAt).toBeGreaterThan(0);

  t.apply({ type: "agent_settled", aborted: true });
  const after = t.rows();
  expect(after.find((row) => row.kind === "tool" && row.callId === "bg1")).toMatchObject({ status: "error" });
  // The rewritten row is in an earlier turn than the one that ended: its
  // published prefix must not be reused as if it still read "running".
  expect(rowsMutationHint(after)?.dirtyIndex ?? Infinity).toBeLessThanOrEqual(bgAt);
});

test("DaemonClient wraps a single workspace's saved-session scan in its cwd map", async () => {
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };
  const connectPromise = DaemonClient.connect(link, { onSession: () => undefined });
  pushStdout(`${JSON.stringify({ type: "hello", pid: 7, sessions: [] })}\n`);
  const daemon = await connectPromise;

  const pending = daemon.listSavedWorkspaceSessions(["/Users/pip/code/chat", "/Users/pip/code/chat"]);
  const request = JSON.parse(written.at(-1)!);
  const summary = { path: "/Users/pip/code/chat/one.jsonl", id: "1", firstMessage: "hello", messageCount: 1, created: 1, modified: 2 };
  // The daemon answers one cwd as the CLI's own single-cwd shape: a bare array.
  pushStdout(`${JSON.stringify({ id: request.id, type: "sessions_index", sessions: [summary] })}\n`);
  expect(await pending).toEqual({ "/Users/pip/code/chat": [summary] });
  daemon.close();
});

test("timestamps, time dividers, legacy unstamped omission, and duration thresholds obey Apple Messages rules", () => {
  // 1. Legacy session rows lacking valid timestamps (0, NaN, undefined) omit dividers and never fabricate timestamps.
  const legacy = new Transcript();
  legacy.load([
    { role: "user", content: "legacy one" } as never,
    { role: "assistant", content: [{ type: "text", text: "legacy reply" }], stopReason: "stop" } as never,
    { role: "user", content: "legacy zero", timestamp: 0 } as never,
    { role: "assistant", content: [{ type: "text", text: "zero reply" }], stopReason: "stop", timestamp: 0 } as never,
  ]);
  for (const r of legacy.rows()) {
    expect("at" in r ? r.at : undefined).toBeUndefined();
  }
  const legacyDisplay = buildDisplayRows(legacy.rows(), false);
  expect(legacyDisplay.some((r) => r.kind === "time")).toBe(false);
  expect(legacyDisplay.some((r) => r.kind === "turn")).toBe(false);

  // 2. Mixed legacy + stamped: stamped earlier turn never leaks its clock onto a later unstamped turn.
  const mixed = new Transcript();
  const day1 = new Date(2026, 11, 7, 13, 0).getTime();
  mixed.load([
    { role: "user", content: "stamped", timestamp: day1 } as never,
    { role: "assistant", content: [{ type: "text", text: "stamped reply" }], stopReason: "stop", timestamp: day1 + 1000 } as never,
    { role: "user", content: "unstamped" } as never,
    { role: "assistant", content: [{ type: "text", text: "unstamped reply" }], stopReason: "stop" } as never,
  ]);
  const mixedUsers = mixed.rows().filter((r) => r.kind === "user");
  expect(mixedUsers[0].at).toBe(day1);
  expect(mixedUsers[1].at).toBeUndefined();
  expect(buildDisplayRows(mixed.rows(), false).filter((r) => r.kind === "time")).toHaveLength(1);

  // 3. Trigger rules: first timestamped turn, < 15m same day (none), >= 15m same day (sameDayOmitDay: true),
  //    calendar day crossing (sameDayOmitDay: false), and NEVER between Pip bubbles or turn header & reply.
  const t1 = new Date(2026, 11, 7, 13, 0).getTime();
  const t2 = new Date(2026, 11, 7, 13, 10).getTime(); // +10m same day -> no divider
  const t3 = new Date(2026, 11, 7, 13, 30).getTime(); // +20m same day -> divider (sameDayOmitDay: true)
  const t4 = new Date(2026, 11, 8, 0, 2).getTime(); // next calendar day (only +10h32m, crossed midnight) -> divider (sameDayOmitDay: false)
  const multi = new Transcript(() => "en", { persona: () => true });
  multi.load([
    { role: "user", content: "first", timestamp: t1 } as never,
    { role: "assistant", content: [{ type: "text", text: "para one\n\npara two" }], stopReason: "stop", timestamp: t1 + 6000 } as never,
    { role: "user", content: "second", timestamp: t2 } as never,
    { role: "assistant", content: [{ type: "text", text: "quick" }], stopReason: "stop", timestamp: t2 + 1000 } as never,
    { role: "user", content: "third", timestamp: t3 } as never,
    { role: "assistant", content: [{ type: "text", text: "after gap" }], stopReason: "stop", timestamp: t3 + 2500 } as never,
    { role: "user", content: "fourth", timestamp: t4 } as never,
    { role: "assistant", content: [{ type: "text", text: "next day" }], stopReason: "stop", timestamp: t4 + 1000 } as never,
  ]);
  const pipDisplay = buildDisplayRows(multi.rows(), false, {}, undefined, { persona: true, lang: "en" });
  const pipDividers = pipDisplay.filter((r) => r.kind === "time");
  expect(pipDividers).toEqual([
    { kind: "time", id: `time:${multi.rows()[0].id}`, at: t1, sameDayOmitDay: false },
    { kind: "time", id: `time:${multi.rows()[4].id}`, at: t3, sameDayOmitDay: true },
    { kind: "time", id: `time:${multi.rows()[6].id}`, at: t4, sameDayOmitDay: false },
  ]);
  // Consecutive Pip bubbles of same turn never get a time divider between them, and afterTime is set only on targets.
  expect(pipDisplay[1]).toMatchObject({ kind: "user", text: "first", afterTime: true, sms: { first: true, last: true } });
  expect(pipDisplay[3]).toMatchObject({ kind: "user", text: "second" });
  expect((pipDisplay[3] as { afterTime?: boolean }).afterTime).toBeUndefined();
  expect(pipDisplay[6]).toMatchObject({ kind: "user", text: "third", afterTime: true });
  expect(pipDisplay[9]).toMatchObject({ kind: "user", text: "fourth", afterTime: true });
  // Duration fallback on settled turns & DisplayProjector parity
  expectProjectorMatches(multi.rows(), false, {}, { persona: true, lang: "en" });

  // 4. Coding TurnHeaderRow threshold: !hasDetails suppresses < 2000ms, shows >= 2000ms; hasDetails always shows.
  const codingDisplay = buildDisplayRows(multi.rows(), false, {}, undefined, { persona: false, lang: "en" });
  const codingTurns = codingDisplay.filter((r): r is TurnHeaderRow => r.kind === "turn");
  expect(codingTurns.map((turn) => turn.durationMs)).toEqual([6000, 2500]);
  expectProjectorMatches(multi.rows(), false, {}, { persona: false, lang: "en" });
});

test("memory-trimmed thinking, tool arguments, and tool details remain visually identical to their untrimmed disk rows", () => {
  const limit = 64 * 1024;
  const suffix = "-after-the-memory-limit";
  const longThinking = `thinking-${"t".repeat(limit)}${suffix}`;
  const longNewText = `new-text-${"n".repeat(limit)}${suffix}`;
  const longDetails = `details-${"d".repeat(limit)}${suffix}`;
  const trimText = (text: string) => `${text.slice(0, limit)}\n… [trimmed in memory; the complete output is in the session file]`;
  const diskMessages = [
    { role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: longThinking },
        { type: "toolCall", id: "edit-1", name: "edit", arguments: { path: "a.ts", newText: longNewText } },
      ],
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "edit-1",
      toolName: "edit",
      content: [{ type: "text", text: "ok" }],
      details: { diff: longDetails, nested: { value: longDetails } },
      timestamp: 3,
    },
  ] as never[];
  const memoryMessages = JSON.parse(JSON.stringify(diskMessages)) as typeof diskMessages;
  (memoryMessages[1] as any).content[0].thinking = trimText(longThinking);
  (memoryMessages[1] as any).content[1].arguments.newText = trimText(longNewText);
  (memoryMessages[2] as any).details.diff = trimText(longDetails);
  (memoryMessages[2] as any).details.nested.value = trimText(longDetails);

  const disk = new Transcript(() => "en");
  disk.load(diskMessages as never);
  const memory = new Transcript(() => "en");
  memory.load(memoryMessages as never);
  expect(sameVisualRows(memory.rows(), disk.rows())).toBe(true);
});

test("tail parsing honors Pi header leafId instead of a newer dead branch", async () => {
  const { parseSessionTailSnapshot } = await import("./session-file");
  const entry = (id: string, parentId: string | null, role: "user" | "assistant", text: string, timestamp: number) =>
    JSON.stringify({ type: "message", id, parentId, timestamp, message: { role, content: [{ type: "text", text }], timestamp } });
  const header = JSON.stringify({ type: "session", version: 3, id: "tree", leafId: "b1-a", timestamp: 1, cwd: "/repo" });
  const lines = [
    entry("root", null, "user", "root", 1),
    entry("b1", "root", "user", "active question", 2),
    entry("b1-a", "b1", "assistant", "active answer", 3),
    entry("d1", "root", "user", "dead question", 4),
    entry("d1-a", "d1", "assistant", "dead answer", 5),
    entry("d2", "d1-a", "user", "dead followup", 6),
    entry("d2-a", "d2", "assistant", "dead followup answer", 7),
  ];
  const tailText = `${lines.join("\n")}\n`;
  const snap = parseSessionTailSnapshot({ tailText, headLine: header, tailOffsetBytes: Buffer.byteLength(`${header}\n`), totalBytes: Buffer.byteLength(`${header}\n${tailText}`) }, { minTurns: 2 })!;
  const visible = snap.messages.flatMap((message) => Array.isArray((message as any).content) ? (message as any).content.filter((block: any) => block.type === "text").map((block: any) => block.text) : []);
  expect(visible).toEqual(["active question", "active answer"]);
  expect(visible).not.toContain("dead question");
  expect(visible).not.toContain("dead followup answer");
});

test("tail parsing refuses replacement-character offsets and follows the newest active Pi tree leaf", async () => {
  const { parseSessionTailSnapshot } = await import("./session-file");
  const userAt = (id: string, parentId: string | null, text: string, timestamp: number) =>
    JSON.stringify({ type: "message", id, parentId, timestamp, message: { role: "user", content: [{ type: "text", text }], timestamp } });
  const assistantAt = (id: string, parentId: string | null, text: string, timestamp: number) =>
    JSON.stringify({ type: "message", id, parentId, timestamp, message: { role: "assistant", content: [{ type: "text", text }], timestamp } });
  const header = JSON.stringify({ type: "session", version: 3, id: "tree", timestamp: 1, cwd: "/repo" });
  const lines = [
    header,
    userAt("root", null, "root", 1),
    assistantAt("root-a", "root", "root answer", 2),
    userAt("dead", "root-a", "dead branch", 3),
    assistantAt("dead-a", "dead", "dead answer", 4),
    userAt("active", "root-a", "active branch", 5),
    assistantAt("active-a", "active", "active answer", 6),
  ];
  const raw = `${lines.join("\n")}\n`;
  const tailText = lines.slice(2).join("\n") + "\n";
  const snap = parseSessionTailSnapshot({ tailText, headLine: header, tailOffsetBytes: Buffer.byteLength(`${header}\n${lines[1]}\n`), totalBytes: Buffer.byteLength(raw) }, { minTurns: 2 })!;
  const visible = snap.messages.flatMap((message) => Array.isArray((message as any).content) ? (message as any).content.filter((block: any) => block.type === "text").map((block: any) => block.text) : []);
  expect(visible).toContain("active branch");
  expect(visible).toContain("active answer");
  expect(visible).not.toContain("dead branch");
  expect(visible).not.toContain("dead answer");

  const brokenHead = `\uFFFD${tailText.slice(1)}`;
  const broken = parseSessionTailSnapshot({ tailText: brokenHead, headLine: header, tailOffsetBytes: 100, totalBytes: 100 + Buffer.byteLength(tailText) }, { minTurns: 2 })!;
  expect(broken.headOffsetBytes).toBeUndefined();
});

test("DaemonClient resolves group_create and group_update even when group_update is also a push event", async () => {
  const written: string[] = [];
  let pushStdout: (chunk: string) => void = () => undefined;
  const pushedGroups: string[] = [];
  const link: Transport = {
    write: (text) => void written.push(text),
    onStdout: (handler) => void (pushStdout = handler),
    onStderr: () => undefined,
    onExit: () => undefined,
    end: () => undefined,
    kill: () => undefined,
  };
  const connectPromise = DaemonClient.connect(link, {
    onSession: () => undefined,
    onGroupUpdate: (group) => pushedGroups.push(`${group.id}:${group.memberPersonaIds.length}`),
  });
  pushStdout(`${JSON.stringify({ type: "hello", pid: 9, sessions: [] })}\n`);
  const daemon = await connectPromise;

  const createdPromise = daemon.createGroup({ name: "Squad", memberPersonaIds: ["default", "researcher"], defaultPersonaId: "default" });
  const createReq = JSON.parse(written.at(-1)!);
  const group = {
    id: "g_abc123",
    name: "Squad",
    memberPersonaIds: ["default", "researcher"],
    defaultPersonaId: "default",
    createdAt: 1,
    updatedAt: 1,
    unreadCount: 0,
    messages: [],
  };
  pushStdout(
    `${JSON.stringify({ type: "group_update", group })}\n` +
      `${JSON.stringify({ id: createReq.id, type: "group_create", group })}\n`,
  );
  const created = await createdPromise;
  expect(created.id).toBe("g_abc123");

  const updatedPromise = daemon.updateGroup("g_abc123", { memberPersonaIds: ["default", "researcher", "writer"] });
  const updateReq = JSON.parse(written.at(-1)!);
  expect(updateReq.groupId).toBe("g_abc123");
  expect(updateReq.id).not.toBe("g_abc123");
  const updatedGroup = { ...group, memberPersonaIds: ["default", "researcher", "writer"], updatedAt: 2 };
  pushStdout(
    `${JSON.stringify({ type: "group_update", group: updatedGroup })}\n` +
      `${JSON.stringify({ id: updateReq.id, type: "group_update", group: updatedGroup })}\n`,
  );
  const updated = await updatedPromise;
  expect(updated.memberPersonaIds).toEqual(["default", "researcher", "writer"]);
  expect(pushedGroups).toContain("g_abc123:2");
  expect(pushedGroups).toContain("g_abc123:3");
  daemon.close();
});

test("group turns are hidden whole from persona timelines in both envelope formats", () => {
  const formats = [
    '<pipi-group id="g_abc" name="Core Squad" hop="0">\nMembers: Pip(default)\n\nUser message:\nhello group\n</pipi-group>',
    '[Group: Core Squad (id: g_abc) | Members: Pip(default) | Hop: 0/2]\n\nUser message:\nhello group',
  ];
  for (const [index, prompt] of formats.entries()) {
    const t = new Transcript(() => "en");
    t.load([
      asked("before", 1),
      answer("before answer", 2),
      asked(prompt, 3),
      answer("group answer", 4),
      asked("after", 5),
      answer("after answer", 6),
    ]);
    const context = { persona: true, lang: "en" as const };
    for (const rows of [
      buildDisplayRows(t.rows(), false, {}, undefined, context),
      new DisplayProjector().project(t.rows(), false, {}, undefined, context),
    ]) {
      const shown = JSON.stringify(rows);
      expect(shown).toContain("before");
      expect(shown).toContain("before answer");
      expect(shown).toContain("after");
      expect(shown).toContain("after answer");
      expect(shown).not.toContain("hello group");
      expect(shown).not.toContain("group answer");
      expect(shown).not.toContain("pipi-group");
      expect(shown).not.toContain("[Group:");
    }
  }
});

test("DaemonClient.connect rejects on helloTimeoutMs and records daemon loginSessionId from hello", async () => {
  let killed = false;
  const silentTransport = {
    write: () => {},
    onStdout: () => {},
    onStderr: () => {},
    onExit: () => {},
    end: () => {},
    kill: () => {
      killed = true;
    },
  };
  await expect(
    DaemonClient.connect(silentTransport, {
      onSession: () => {},
      helloTimeoutMs: 40,
    }),
  ).rejects.toThrow("daemon hello timed out");
  expect(killed).toBe(true);

  let emitStdout: ((chunk: string) => void) | undefined;
  const greetingTransport = {
    write: () => {},
    onStdout: (fn: (chunk: string) => void) => {
      emitStdout = fn;
    },
    onStderr: () => {},
    onExit: () => {},
    end: () => {},
    kill: () => {},
  };
  const connectPromise = DaemonClient.connect(greetingTransport, { onSession: () => {}, helloTimeoutMs: 1000 });
  emitStdout?.(`${JSON.stringify({ type: "hello", sessions: [], loginSessionId: "aqua:100042" })}\n`);
  const client = await connectPromise;
  expect(client.loginSessionId()).toBe("aqua:100042");
  client.close();
});
