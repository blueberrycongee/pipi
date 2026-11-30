import { expect, test } from "nsh/test";
import { Transcript, type Row } from "../pi/transcript";
import { buildDisplayRows, classifyTool } from "../pi/turns";
import { extractCreatedPersona, isPersonaCreateTool, personaCardFromProtocolBlock, type CreatedPersonaCard } from "./persona-card";

const card: CreatedPersonaCard = {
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
  modelConfigs: { speed: "fast", strict: true },
  createdAt: 1_700_000_000_000,
};

const payload = { pipiPersona: true, ...card };

test("persona_create tool names normalize across Pi, MCP namespaces, and ACP verbal forms", () => {
  expect(isPersonaCreateTool("persona_create")).toBe(true);
  expect(isPersonaCreateTool("mcp__pipi__persona_create")).toBe(true);
  expect(isPersonaCreateTool("Run mcp_pipi_persona_create")).toBe(true);
  expect(isPersonaCreateTool("Calling pipi:persona_create?")).toBe(true);
  expect(isPersonaCreateTool("session_start")).toBe(false);
  expect(classifyTool("Run mcp_pipi_persona_create")).toEqual({ category: "present", icon: "sparkle" });
});

test("extractCreatedPersona reads structured details and JSON text output without accepting foreign payloads", () => {
  expect(extractCreatedPersona({ name: "persona_create", output: "", details: payload })).toMatchObject(card);
  expect(extractCreatedPersona({ name: "mcp__pipi__persona_create", output: JSON.stringify(payload), details: undefined })).toMatchObject({ eventId: card.eventId, personaId: "nova" });
  expect(extractCreatedPersona({ name: "write", output: JSON.stringify({ ...card }), details: undefined })).toBeUndefined();
  expect(extractCreatedPersona({ name: "persona_create", output: JSON.stringify({ pipiPersona: true, name: "Broken" }), details: undefined })).toBeUndefined();
});

test("personaCardFromProtocolBlock validates first-class created_persona media blocks", () => {
  expect(personaCardFromProtocolBlock({ type: "created_persona", ...card })).toMatchObject(card);
  expect(personaCardFromProtocolBlock({ type: "created_persona", ...card, sessionId: "" } as never)).toBeUndefined();
  expect(personaCardFromProtocolBlock({ type: "presented_media", items: [] } as never)).toBeUndefined();
});

test("transcript keeps created_persona blocks as first-class rows and projections surface them outside folds", () => {
  const t = new Transcript();
  t.load(
    [
      { role: "user", content: "make Nova", timestamp: 1000 } as never,
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_create", name: "persona_create", arguments: { name: "Nova" } },
          { type: "created_persona", ...card },
          { type: "text", text: "Nova is ready." },
        ],
        stopReason: "stop",
        timestamp: 2000,
      } as never,
    ],
    false,
  );
  expect(t.rows().some((row) => row.kind === "persona-card" && row.card.eventId === card.eventId)).toBe(true);
  const display = buildDisplayRows(t.rows(), false, {}, undefined, { persona: false });
  const cards = display.filter((row) => row.kind === "persona-card");
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ kind: "persona-card", card: { eventId: card.eventId, sessionId: card.sessionId } });
});

test("toolResult structuredContent surfaces the card for Pi and side-channel blocks win eventId dedupe in both layouts", () => {
  const messages = [
    { role: "user", content: "make Nova", timestamp: 1000 } as never,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call_create", name: "mcp__pipi__persona_create", arguments: { name: "Nova" } },
        { type: "created_persona", ...card },
        { type: "text", text: "Nova is ready." },
      ],
      stopReason: "stop",
      timestamp: 2000,
    } as never,
    {
      role: "toolResult",
      toolCallId: "call_create",
      toolName: "mcp__pipi__persona_create",
      content: [{ type: "text", text: JSON.stringify(payload) }],
      details: payload,
      isError: false,
      timestamp: 2100,
    } as never,
  ];
  for (const persona of [false, true]) {
    const t = new Transcript();
    t.load(messages as never, false);
    const display = buildDisplayRows(t.rows(), false, {}, undefined, { persona, lang: "en" });
    const cards = display.filter((row) => row.kind === "persona-card");
    expect(cards).toHaveLength(1);
    expect(cards[0].kind === "persona-card" && cards[0].id).toBe(t.rows().find((row) => row.kind === "persona-card")?.id);
    if (persona) expect(cards[0].kind === "persona-card" && cards[0].pip?.indent).toBe(true);
  }
});

test("persona_create counts as user delivery rather than silent orchestration", () => {
  const rows: Row[] = [
    {
      kind: "tool",
      id: "create1",
      name: "persona_create",
      args: { name: "Nova" },
      status: "done",
      output: JSON.stringify(payload),
      details: payload,
      images: 0,
    },
  ];
  const display = buildDisplayRows(rows, false, {}, undefined, { persona: true, lang: "en" });
  expect(display.map((row) => row.kind)).toEqual(["persona-card"]);
});
