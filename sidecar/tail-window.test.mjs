import assert from "node:assert/strict";
import test from "node:test";
import { tailMessagesAtTurnBoundary } from "./external-agent.mjs";

// A bridge snapshots a long external session for a first screen. Slicing the
// last N messages can cut a multi-tool turn in half: the first screen would
// open on an orphan tool result. The window always starts at a user prompt (or
// a declared turn start), even when that means keeping a few more messages.

const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text, extra = {}) => ({ role: "assistant", content: [{ type: "text", text }], ...extra });
const toolResult = (id) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: "ok" }] });

test("a tail window is pulled back to the user prompt that opens its first turn", () => {
  const messages = [
    user("one"),
    assistant("calling"),
    toolResult("c1"),
    user("two"),
    assistant("calling"),
    toolResult("c2"),
    assistant("done"),
  ];
  // The naive last 3 would start at a tool result.
  const window = tailMessagesAtTurnBoundary(messages, 3);
  assert.equal(window.truncatedHead, true);
  assert.deepEqual(window.messages, messages.slice(3));
});

test("a tail window beginning on a user prompt is kept as is", () => {
  const messages = [user("one"), assistant("a"), user("two"), assistant("b")];
  const window = tailMessagesAtTurnBoundary(messages, 2);
  assert.deepEqual(window.messages, messages.slice(2));
});

test("a turn start may open the window for engines that send no user echo", () => {
  const messages = [assistant("earlier"), assistant("wake", { turnStart: true }), assistant("more"), assistant("done")];
  const window = tailMessagesAtTurnBoundary(messages, 2);
  assert.deepEqual(window.messages, messages.slice(1));
  assert.equal(window.truncatedHead, true);
});

test("a single turn larger than the window is not cut in its middle", () => {
  const messages = [user("long turn"), assistant("a"), toolResult("c1"), assistant("b"), toolResult("c2")];
  const window = tailMessagesAtTurnBoundary(messages, 2);
  assert.deepEqual(window.messages, messages, "a whole oversized turn beats a truncated one");
  assert.equal(window.truncatedHead, undefined);
});

test("a short history needs no truncation at all", () => {
  const messages = [user("one"), assistant("a")];
  assert.deepEqual(tailMessagesAtTurnBoundary(messages, 60), { messages });
  assert.deepEqual(tailMessagesAtTurnBoundary(messages, undefined), { messages });
});
