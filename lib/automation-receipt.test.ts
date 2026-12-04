import { expect, test } from "nsh/test";
import { Transcript } from "../pi/transcript";
import { buildDisplayRows, describeToolCall } from "../pi/turns";
import {
  automationReceiptFromProtocolBlock,
  automationReceiptKeys,
  extractAutomationReceipt,
  isAutomationTool,
  type AutomationReceipt,
} from "./automation-receipt";

const receipt: AutomationReceipt = {
  eventId: "aut_0123456789",
  action: "created",
  triggerId: "trg_abc",
  name: "Deploy watch",
  sourceType: "webhook",
  enabled: true,
  personaId: "default",
  createdAt: 1_700_000_000_000,
};

/** What the daemon hands back: the receipt beside the trigger, as the tool result's `pipiAutomation`. */
const payload = { pipiAutomation: true, ...receipt };
const toolResult = { trigger: { id: receipt.triggerId, name: receipt.name, source: { type: "webhook" }, target: { type: "persona" }, enabled: true }, pipiAutomation: payload };

test("automations and its legacy aliases are recognized across MCP namespaces and ACP verbal forms", () => {
  expect(isAutomationTool("automations")).toBe(true);
  expect(isAutomationTool("mcp__pipi__automations")).toBe(true);
  expect(isAutomationTool("Run mcp_pipi_automations")).toBe(true);
  expect(isAutomationTool("Calling pipi:trigger_create?")).toBe(true);
  expect(isAutomationTool("trigger_update")).toBe(true);
  expect(isAutomationTool("present_files")).toBe(false);
  expect(isAutomationTool("session_start")).toBe(false);
});

test("extractAutomationReceipt reads the daemon payload from details and from the JSON text", () => {
  expect(extractAutomationReceipt({ id: "call1", name: "automations", args: {}, output: "", details: toolResult })).toMatchObject(receipt);
  expect(
    extractAutomationReceipt({ id: "call1", name: "mcp__pipi__automations", args: {}, output: JSON.stringify(toolResult), details: undefined }),
  ).toMatchObject({ eventId: receipt.eventId, triggerId: receipt.triggerId, action: "created" });
  // A foreign tool's result never becomes a chip, whatever it says.
  expect(extractAutomationReceipt({ id: "call2", name: "write", args: {}, output: "", details: toolResult })).toBeUndefined();
  expect(extractAutomationReceipt({ id: "call2b", name: "write", args: {}, output: JSON.stringify(receipt), details: undefined })).toBeUndefined();
  // A malformed receipt is no receipt.
  expect(
    extractAutomationReceipt({ id: "call3", name: "automations", args: {}, output: "", details: { pipiAutomation: { ...payload, triggerId: "" } } }),
  ).toBeUndefined();
});

test("a webhook receipt never carries the signing key or a ready-made curl", () => {
  const hook = { trigger: { id: "trg_hook", name: "Deploys", source: { type: "webhook" }, target: { type: "persona" } }, webhook: { url: "http://127.0.0.1:1/hooks/trg_hook", authHeader: "Authorization: Bearer <secret>", secretStoredInApp: true }, pipiAutomation: { pipiAutomation: true, eventId: "aut_hook", action: "created", triggerId: "trg_hook", name: "Deploys", sourceType: "webhook", enabled: true, createdAt: 1 } };
  const parsed = extractAutomationReceipt({ id: "call4", name: "automations", args: { action: "create" }, output: JSON.stringify(hook), details: hook });
  expect(parsed).toBeDefined();
  const shown = JSON.stringify({ ...parsed, ...hook.pipiAutomation });
  expect(shown).not.toMatch(/whsec_/);
  expect(shown).not.toMatch(/curl/);
});

test("a conversation recorded before receipts existed still yields one, from the trigger its result carries", () => {
  const legacy = { trigger: { id: "trg_old", name: "Old watch", source: { type: "http" }, target: { type: "persona", personaId: "nova" }, enabled: false, createdAt: 42 } };
  const created = extractAutomationReceipt({ id: "row7", name: "trigger_create", args: { name: "Old watch" }, output: JSON.stringify(legacy), details: legacy });
  expect(created).toEqual({
    eventId: "legacy:row7",
    action: "created",
    triggerId: "trg_old",
    name: "Old watch",
    sourceType: "http",
    enabled: false,
    personaId: "nova",
    createdAt: 42,
  });
  const updated = extractAutomationReceipt({ id: "row8", name: "mcp__pipi__automations", args: { action: "update" }, output: JSON.stringify(legacy), details: undefined });
  expect(updated).toMatchObject({ eventId: "legacy:row8", action: "updated", triggerId: "trg_old" });
  // A read-only action leaves nothing to show, and neither does a result without a trigger.
  expect(extractAutomationReceipt({ id: "row9", name: "automations", args: { action: "list" }, output: JSON.stringify({ triggers: [legacy.trigger] }), details: undefined })).toBeUndefined();
  expect(extractAutomationReceipt({ id: "row10", name: "automations", args: { action: "create" }, output: "{}", details: undefined })).toBeUndefined();
});

test("automationReceiptFromProtocolBlock validates the daemon's first-class block", () => {
  expect(automationReceiptFromProtocolBlock({ type: "automation_receipt", ...receipt })).toMatchObject(receipt);
  expect(automationReceiptFromProtocolBlock({ type: "automation_receipt", ...receipt, sourceType: "nonsense" } as never)).toBeUndefined();
  expect(automationReceiptFromProtocolBlock({ type: "automation_receipt", ...receipt, triggerId: "" } as never)).toBeUndefined();
  expect(automationReceiptFromProtocolBlock({ type: "created_persona", ...receipt } as never)).toBeUndefined();
});

test("the dedupe keys of a receipt are its event id and the change it names", () => {
  expect(automationReceiptKeys(receipt)).toEqual(["aut_0123456789", "trg_abc:created"]);
});

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args }) as never;

test("a receipt rides in the transcript as its own row and surfaces outside a folded turn", () => {
  const t = new Transcript();
  t.load(
    [
      { role: "user", content: "watch deploys", timestamp: 1000 } as never,
      {
        role: "assistant",
        content: [toolCall("call_create", "mcp__pipi__automations", { action: "create", name: "Deploy watch" }), { type: "automation_receipt", ...receipt }],
        stopReason: "stop",
        timestamp: 2000,
      } as never,
      { role: "toolResult", toolCallId: "call_create", toolName: "mcp__pipi__automations", content: [{ type: "text", text: JSON.stringify(toolResult) }], details: toolResult, isError: false, timestamp: 2100 } as never,
    ],
    false,
  );
  expect(t.rows().some((row) => row.kind === "automation-receipt" && row.receipt.eventId === receipt.eventId)).toBe(true);
  for (const persona of [false, true]) {
    const display = buildDisplayRows(t.rows(), false, {}, undefined, { persona, lang: "en" });
    const chips = display.filter((row) => row.kind === "automation-receipt");
    expect(chips).toHaveLength(1);
    expect(chips[0].kind === "automation-receipt" && chips[0].receipt.triggerId).toBe(receipt.triggerId);
    // Never a bubble of Pip's: no avatar gutter and no tail.
    if (persona) expect(chips[0].kind === "automation-receipt" && chips[0].pip).toBeUndefined();
  }
});

test("the block and the tool echo are one chip, and a turn reads prose, chip, prose in order", () => {
  const t = new Transcript();
  t.apply({ type: "message_start", message: { role: "user", content: "watch deploys", timestamp: 1 } });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } as never });
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } } as never);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Setting it up." } } as never);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "call_create", toolName: "automations" } } as never);
  t.apply({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: "call_create", name: "automations", arguments: { action: "create", name: "Deploy watch" } } },
  } as never);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "media_block", contentIndex: 2, block: { type: "automation_receipt", ...receipt } } } as never);
  t.apply({
    type: "message_end",
    message: { role: "toolResult", toolCallId: "call_create", toolName: "automations", content: [{ type: "text", text: JSON.stringify(toolResult) }], details: toolResult, isError: false, timestamp: 3 } as never,
  });
  const directRow = t.rows().find((row) => row.kind === "automation-receipt");
  expect(directRow?.kind === "automation-receipt" && directRow.receipt.eventId).toBe(receipt.eventId);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 3 } } as never);
  t.apply({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 3, content: "It is watching now." } } as never);

  // Pip's SMS stream keeps the exact time order between the bubbles; a coding turn's process
  // folds, so its surfaced chip lands with the answer at the turn's end — never inside the fold.
  const order = (persona: boolean) =>
    buildDisplayRows(t.rows(), false, { chosen: () => true }, undefined, { persona, lang: "en" })
      .filter((row) => row.kind === "text" || row.kind === "automation-receipt")
      .map((row) => (row.kind === "text" ? `text:${row.text}` : row.kind));
  expect(order(true)).toEqual(["text:Setting it up.", "automation-receipt", "text:It is watching now."]);
  expect(order(false)).toEqual(["text:Setting it up.", "text:It is watching now.", "automation-receipt"]);

  for (const persona of [false, true]) {
    const display = buildDisplayRows(t.rows(), false, { chosen: () => true }, undefined, { persona, lang: "en" });
    const chips = display.filter((row) => row.kind === "automation-receipt");
    expect(chips).toHaveLength(1);
    expect(chips[0].id).toBe(directRow?.id);
    expect(chips[0].kind === "automation-receipt" && chips[0].receipt.eventId).toBe(receipt.eventId);
  }
});

test("an automation tool row is said as the automation it made, not as a nameless tool", () => {
  const row = { kind: "tool" as const, id: "t1", callId: "c1", name: "mcp__pipi__automations", args: { action: "create", name: "Deploy watch" }, status: "done" as const, output: JSON.stringify(toolResult), details: toolResult, images: 0 };
  expect(describeToolCall(row, "en").verb).toBe("Set up automation");
  expect(describeToolCall(row, "en").target).toBe("Deploy watch");
  expect(describeToolCall({ ...row, status: "running" }, "en").verb).toBe("Setting up automation");
  expect(describeToolCall({ ...row, status: "error" }, "zh").verb).toBe("创建自动化失败");
  expect(describeToolCall({ ...row, args: { action: "update", trigger: "trg_abc" }, details: undefined, output: "" }, "en")).toMatchObject({ verb: "Updated automation", target: "trg_abc" });
  expect(describeToolCall({ ...row, name: "trigger_delete", args: { trigger: "trg_abc" }, details: undefined, output: "" }, "en").verb).toBe("Removed automation");
  expect(describeToolCall({ ...row, args: { action: "list" }, details: undefined, output: "" }, "en").verb).toBe("Read automations");
});
