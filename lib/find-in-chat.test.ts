import { expect, test } from "nsh/test";
import type { GroupMessage } from "../pi/daemon";
import type { ToolRow } from "../pi/transcript";
import type { ChatRow } from "../views/Rows";
import { composeDocMessage } from "./doc-wire";
import { extractChatRowText, findInChatRows, findInGroupMessages } from "./find-in-chat";
import { composeFileMessage } from "./media";

const emptyChunks = new Map();

function toolRow(id: string, name: string, args: Record<string, unknown>, output = ""): ToolRow {
  return {
    kind: "tool",
    id,
    name,
    args,
    output,
    status: "done",
    images: 0,
  };
}

test("prose row extracts paragraph, heading, codeBlock, blockquote, list, table, math, and footnotes", () => {
  const rows: ChatRow[] = [
    {
      kind: "prose",
      id: "p1",
      rowId: "r1",
      index: 0,
      block: { type: "paragraph", content: [{ type: "text", text: "Hello " }, { type: "strong", content: [{ type: "text", text: "commit 9f4e2a1" }] }] },
      tail: false,
      chunks: emptyChunks,
    },
    {
      kind: "prose",
      id: "p2",
      rowId: "r1",
      index: 1,
      block: { type: "heading", level: 2, content: [{ type: "text", text: "Release Notes" }] },
      tail: false,
      chunks: emptyChunks,
    },
    {
      kind: "prose",
      id: "p3",
      rowId: "r1",
      index: 2,
      block: { type: "codeBlock", language: "ts", code: "const token = 'alpha_beta_42';" },
      tail: false,
      chunks: emptyChunks,
    },
    {
      kind: "prose",
      id: "p4",
      rowId: "r1",
      index: 3,
      block: {
        type: "blockquote",
        children: [{ type: "paragraph", content: [{ type: "text", text: "Quoted wisdom here" }] }],
      },
      tail: false,
      chunks: emptyChunks,
    },
    {
      kind: "prose",
      id: "p5",
      rowId: "r1",
      index: 4,
      block: {
        type: "list",
        items: [{ children: [{ type: "paragraph", content: [{ type: "text", text: "Bullet item gamma" }] }] }],
      },
      tail: false,
      chunks: emptyChunks,
    },
    {
      kind: "prose",
      id: "p6",
      rowId: "r1",
      index: 5,
      block: {
        type: "table",
        head: [{ content: [{ type: "text", text: "ColumnKey" }] }],
        rows: [[{ content: [{ type: "text", text: "CellValueDelta" }] }]],
      },
      tail: false,
      chunks: emptyChunks,
    },
    {
      kind: "prose",
      id: "p7",
      rowId: "r1",
      index: 6,
      block: { type: "math", tex: "E = mc^2" },
      tail: false,
      chunks: emptyChunks,
    },
    {
      kind: "prose",
      id: "p8",
      rowId: "r1",
      index: 7,
      footnotes: [
        {
          label: "1",
          index: 1,
          children: [{ type: "paragraph", content: [{ type: "text", text: "Footnote citation zeta" }] }],
        },
      ],
      tail: false,
      chunks: emptyChunks,
    },
  ];

  expect(findInChatRows(rows, "9F4E2A1")).toEqual([{ index: 0, rowId: "p1" }]);
  expect(findInChatRows(rows, "release notes")).toEqual([{ index: 1, rowId: "p2" }]);
  expect(findInChatRows(rows, "alpha_beta_42")).toEqual([{ index: 2, rowId: "p3" }]);
  expect(findInChatRows(rows, "quoted wisdom")).toEqual([{ index: 3, rowId: "p4" }]);
  expect(findInChatRows(rows, "bullet item gamma")).toEqual([{ index: 4, rowId: "p5" }]);
  expect(findInChatRows(rows, "cellvaluedelta")).toEqual([{ index: 5, rowId: "p6" }]);
  expect(findInChatRows(rows, "mc^2")).toEqual([{ index: 6, rowId: "p7" }]);
  expect(findInChatRows(rows, "footnote citation zeta")).toEqual([{ index: 7, rowId: "p8" }]);
});

test("pip-bubble searches copyText only and never duplicates hits from fullText", () => {
  const fullText = "First bubble hello\n\nSecond bubble needle-only\n\nThird bubble bye";
  const rows: ChatRow[] = [
    {
      kind: "pip-bubble",
      id: "b1",
      rowId: "t1",
      bubbleIndex: 0,
      first: true,
      last: false,
      blocks: [],
      copyText: "First bubble hello",
      fullText,
      wide: false,
      pip: { lead: true },
    },
    {
      kind: "pip-bubble",
      id: "b2",
      rowId: "t1",
      bubbleIndex: 1,
      first: false,
      last: false,
      blocks: [],
      copyText: "Second bubble needle-only",
      fullText,
      wide: false,
      pip: {},
    },
    {
      kind: "pip-bubble",
      id: "b3",
      rowId: "t1",
      bubbleIndex: 2,
      first: false,
      last: true,
      blocks: [],
      copyText: "Third bubble bye",
      fullText,
      wide: false,
      pip: { tail: true },
    },
  ];

  expect(findInChatRows(rows, "needle-only")).toEqual([{ index: 1, rowId: "b2" }]);
});

test("user row strips <pipi-doc> and <pipi-file> protocol tags before matching", () => {
  const docWire = composeDocMessage("Check the staging logs please", [
    { path: "/tmp/secret-protocol-doc.md", text: "HIDDEN_DOC_CONTENT_XYZ" },
  ]);
  const combinedWire = composeFileMessage(docWire, [
    { path: "/tmp/attached-artifact.pdf", name: "attached-artifact.pdf", kind: "document", size: 42 },
  ]);
  const rows: ChatRow[] = [{ kind: "user", id: "u1", text: combinedWire, images: 0 }];

  expect(extractChatRowText(rows[0])).toBe("Check the staging logs please");
  expect(findInChatRows(rows, "staging logs")).toEqual([{ index: 0, rowId: "u1" }]);
  expect(findInChatRows(rows, "pipi-doc")).toEqual([]);
  expect(findInChatRows(rows, "pipi-file")).toEqual([]);
  expect(findInChatRows(rows, "HIDDEN_DOC_CONTENT_XYZ")).toEqual([]);
});

test("covers all remaining content, collapsible, and skipped ChatRow kinds", () => {
  const hiddenTool = toolRow("tool1", "read", { path: "views/Shell.tsx" }, "SECRET_COLLAPSED_TOOL_OUTPUT");
  const rows: ChatRow[] = [
    { kind: "earlier", id: "earlier-1" },
    { kind: "time", id: "time-1", at: Date.now(), sameDayOmitDay: false },
    { kind: "actions", id: "act-1", rowId: "r1", text: "Copied reply text should be skipped" },
    { kind: "bash", id: "bash-1", command: "git rev-parse HEAD", output: "deadbeef1234", running: false, cancelled: false, truncated: false },
    { kind: "notice", id: "notice-1", tone: "warning", title: "Rate limit", text: "Retry in 30s" },
    { kind: "summary", id: "sum-1", title: "Context compacted", text: "Summarized prior 40 turns" },
    { kind: "delivery", id: "del-1", from: "s_child", fromTitle: "QA Worker", agent: "Pi", status: "idle", text: "All smoke checks passed" },
    { kind: "event", id: "evt-1", eventId: "e1", trigger: "trg_1", name: "Nightly CI", source: "cron", summary: "Build #412 green", text: "Artifacts uploaded" },
    {
      kind: "automation-receipt",
      id: "auto-1",
      receipt: { eventId: "evt_auto_1", action: "created", triggerId: "trg_2", name: "Deploy Watcher", sourceType: "webhook", enabled: true, createdAt: 1000 },
    },
    {
      kind: "persona-card",
      id: "pcard-1",
      card: { eventId: "evt_card_1", createdAt: 1000, personaId: "p_design", sessionId: "s_design", name: "Design Critic", description: "Reviews visual craft", agentId: "pi", agentName: "Pi" },
    },
    {
      kind: "media",
      id: "med-1",
      title: "Release Screenshots",
      items: [{ id: "m1", kind: "image", title: "dark-mode-hero.png" }],
    },
    {
      kind: "turn",
      id: "turn-1",
      running: false,
      durationMs: 12_000,
      open: false,
      hasDetails: true,
      summaryTools: [hiddenTool],
    },
    {
      kind: "activity",
      id: "activity-1",
      steps: [hiddenTool],
      tools: [hiddenTool],
      running: false,
      hasError: false,
    },
    {
      kind: "thinking",
      id: "think-1",
      text: "Internal hidden reasoning clue",
      streaming: false,
      redacted: false,
    },
    {
      kind: "delivery-group",
      id: "dgrp-1",
      items: [
        { kind: "delivery", id: "d1", from: "s_qa", fromTitle: "Release QA", agent: "Pi", status: "idle", text: "HIDDEN_DELIVERY_BODY" },
        { kind: "delivery", id: "d2", from: "s_qa", fromTitle: "Release QA", agent: "Pi", status: "idle", text: "HIDDEN_DELIVERY_BODY_2" },
      ],
    },
    {
      kind: "event-group",
      id: "egrp-1",
      items: [
        { kind: "event", id: "ev1", eventId: "ev1", trigger: "trg_watch", name: "Sentry Watch", source: "webhook", text: "HIDDEN_EVENT_PAYLOAD" },
        { kind: "event", id: "ev2", eventId: "ev2", trigger: "trg_watch", name: "Sentry Watch", source: "webhook", text: "HIDDEN_EVENT_PAYLOAD_2" },
      ],
    },
  ];

  // Skipped kinds
  expect(findInChatRows(rows, "Copied reply text")).toEqual([]);

  // Content kinds
  expect(findInChatRows(rows, "deadbeef1234")).toEqual([{ index: 3, rowId: "bash-1" }]);
  expect(findInChatRows(rows, "rate limit")).toEqual([{ index: 4, rowId: "notice-1" }]);
  expect(findInChatRows(rows, "prior 40 turns")).toEqual([{ index: 5, rowId: "sum-1" }]);
  expect(findInChatRows(rows, "QA Worker")).toEqual([{ index: 6, rowId: "del-1" }]);
  expect(findInChatRows(rows, "Build #412")).toEqual([{ index: 7, rowId: "evt-1" }]);
  expect(findInChatRows(rows, "Deploy Watcher")).toEqual([{ index: 8, rowId: "auto-1" }]);
  expect(findInChatRows(rows, "visual craft")).toEqual([{ index: 9, rowId: "pcard-1" }]);
  expect(findInChatRows(rows, "dark-mode-hero")).toEqual([{ index: 10, rowId: "med-1" }]);

  // Collapsible rows: top-level summary matches, collapsed internals do not
  expect(findInChatRows(rows, "Finished in 12 seconds")).toEqual([{ index: 11, rowId: "turn-1" }]);
  expect(findInChatRows(rows, "Shell.tsx")).toEqual([
    { index: 11, rowId: "turn-1" },
    { index: 12, rowId: "activity-1" },
  ]);
  expect(findInChatRows(rows, "SECRET_COLLAPSED_TOOL_OUTPUT")).toEqual([]);

  // Collapsed thinking searches label only; expanded thinking searches body too
  expect(findInChatRows(rows, "Internal hidden reasoning")).toEqual([]);
  expect(findInChatRows(rows, "View reasoning")).toEqual([{ index: 13, rowId: "think-1" }]);
  expect(
    findInChatRows(rows, "Internal hidden reasoning", {
      isExpanded: (id) => id === "think-1",
    }),
  ).toEqual([{ index: 13, rowId: "think-1" }]);

  // Delivery-group & event-group: top-level capsule summary matches, hidden payloads do not
  expect(findInChatRows(rows, "Release QA")).toEqual([{ index: 14, rowId: "dgrp-1" }]);
  expect(findInChatRows(rows, "HIDDEN_DELIVERY_BODY")).toEqual([]);
  expect(findInChatRows(rows, "Sentry Watch")).toEqual([{ index: 15, rowId: "egrp-1" }]);
  expect(findInChatRows(rows, "HIDDEN_EVENT_PAYLOAD")).toEqual([]);

  // Chinese localized summary matching
  expect(findInChatRows(rows, "查看思考过程", { lang: "zh" })).toEqual([{ index: 13, rowId: "think-1" }]);
  expect(findInChatRows(rows, "2 条回答", { lang: "zh" })).toEqual([{ index: 14, rowId: "dgrp-1" }]);
  expect(findInChatRows(rows, "2 次触发", { lang: "zh" })).toEqual([{ index: 15, rowId: "egrp-1" }]);
});

test("findInGroupMessages matches Chinese and English case-insensitively and strips user wire tags", () => {
  const messages: GroupMessage[] = [
    {
      id: "g1",
      role: "user",
      text: composeDocMessage("大家同步一下发版时间表", [{ path: "/tmp/plan.md", text: "PRIVATE_WIRE_TEXT" }]),
      at: 1000,
    },
    {
      id: "g2",
      role: "assistant",
      senderPersonaId: "design",
      senderName: "屁屁设计师",
      text: "收到，下午 3 点完成 FindBar 视觉签收。",
      at: 2000,
    },
    {
      id: "g3",
      role: "assistant",
      senderPersonaId: "default",
      senderName: "Pip",
      text: "Confirmed: findbar passes all checks.",
      at: 3000,
    },
  ];

  expect(findInGroupMessages(messages, "")).toEqual([]);
  expect(findInGroupMessages(messages, "   ")).toEqual([]);
  expect(findInGroupMessages(messages, "发版时间表")).toEqual([{ rowId: "g1" }]);
  expect(findInGroupMessages(messages, "PRIVATE_WIRE_TEXT")).toEqual([]);
  expect(findInGroupMessages(messages, "FINDBAR")).toEqual([{ rowId: "g2" }, { rowId: "g3" }]);
});
