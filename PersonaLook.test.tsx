// The persona creation card as it sits in the transcript.
//
//   nsh test PersonaLook.test.tsx --target macos   # writes .nsh/shots/persona-card-*.png
import { open, test } from "nsh/test";

const createdAt = Date.now() - 60_000;
const daemonSession = (id: string, personaId: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  title,
  titleLocked: true,
  cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  initiator: "user",
  upstreamInitiator: "user",
  persona: true,
  personaId,
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  loaded: false,
  depth: 0,
  createdAt,
  lastActive: createdAt,
  ...extra,
});

const history = [
  { role: "user", content: "Create a research companion named Nova", timestamp: 1 },
  {
    role: "assistant",
    content: [
      {
        type: "created_persona",
        eventId: "pb_s_nova",
        sessionId: "s_nova",
        personaId: "nova",
        name: "Nova",
        description: "A careful research companion who gathers, compares, and remembers what matters.",
        coat: "shiba",
        agentId: "pi",
        agentName: "Pi",
        model: { provider: "mock", id: "mock-1" },
        thinkingLevel: "high",
        createdAt,
      },
      { type: "text", text: "Nova is ready." },
    ],
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    stopReason: "stop",
    timestamp: 2,
  },
];

test("persona creation card in light and dark", async () => {
  for (const colorScheme of ["light", "dark"] as const) {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      colorScheme,
      storage: {
        "harness.scenario": "history",
        "harness.history": JSON.stringify(history),
        "harness.daemonSessions": JSON.stringify([
          daemonSession("s_pip", "default", "Pip", { coat: "ghost" }),
          daemonSession("s_nova", "nova", "Nova", {
            coat: "shiba",
            description: "A careful research companion who gathers, compares, and remembers what matters.",
            createdBy: "s_pip",
            choice: { model: { provider: "mock", id: "mock-1" }, thinkingLevel: "high" },
          }),
        ]),
      },
    });
    await app.waitFor("text:Nova", { timeout: 20000 });
    await app.waitFor("text:Start chat →");
    await app.screenshot(`.nsh/shots/persona-card-${colorScheme}.png`);
  }
}, 60000);
