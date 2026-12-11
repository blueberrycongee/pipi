// Engine switches on the main store: the portable handoff rebuilt from the
// daemon's persisted lineage after the in-memory signal is gone, and a coding
// session switch honoring the picker's explicit model/thinking/config picks.
//
//   nsh test store/engine-switch.test.ts
import { Storage } from "nsh";
import { expect, test } from "nsh/test";

const until = async (condition: () => boolean, what: string) => {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > 5000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("a session switch's lost in-memory handoff is rebuilt from persisted lineage on the next send", async () => {
  const { fakeBackend, sampleHistory } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const { flushPrefsNow, setPrefsPersistDebounceForTest } = await import("./prefs");
  const store = await import("./app");
  setPrefsPersistDebounceForTest(0);
  await flushPrefsNow();
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));

  const backend = fakeBackend({
    history: sampleHistory(),
    daemonSessions: [
      {
        id: "idle-other",
        title: "Idle session",
        cwd: "/Users/pip",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: false,
        depth: 0,
        createdAt: 0,
        lastActive: 0,
      },
    ],
  });
  useBackend(backend);
  const prompts = () => backend.sent.filter((command) => command.type === "prompt").map((command) => String(command.message));

  await store.boot();
  try {
    await until(() => store.sidecarPhase().name === "ready" && store.transcriptRows().length > 0, "Pi and its history");
    await until(() => store.availableAgents().some((agent) => agent.id === "claude" && agent.available), "the agents probe");

    await store.switchAgentHarness("claude");
    const claudeId = store.currentDaemonId()!;
    await until(() => store.currentDaemonId() === claudeId && store.sidecarPhase().name === "ready", "the claude session");

    // Leave, then return: every session switch drops the in-memory handoff
    // signal, while the daemon's persisted lineage on the claude session is
    // exactly what a restart would still hold.
    store.openDaemonSession("idle-other");
    await until(() => store.currentDaemonId() === "idle-other" && store.sidecarPhase().name === "ready", "the idle session");
    store.openDaemonSession(claudeId);
    await until(() => store.currentDaemonId() === claudeId && store.sidecarPhase().name === "ready", "the claude session again");

    store.setDraft("pick it up from here");
    await store.send();
    const wire = prompts().at(-1)!;
    expect(wire).toContain("<conversation_handoff");
    expect(wire).toContain('from="Pi"');
    expect(wire).toContain("Look around and tell me what this project is");
    expect(wire).toContain("User message:\npick it up from here");
    await until(() => !store.isRunning(), "the run");
  } finally {
    store.shutdownStore();
  }
});

test("a coding-session engine switch applies the picker's explicit model, thinking, and configs", async () => {
  const { fakeBackend, sampleHistory } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const { flushPrefsNow, setPrefsPersistDebounceForTest, storedSessionChoice } = await import("./prefs");
  const store = await import("./app");
  setPrefsPersistDebounceForTest(0);
  await flushPrefsNow();
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));

  const backend = fakeBackend({
    history: sampleHistory(),
    catalogs: {
      claude: {
        models: [
          {
            id: "default",
            name: "Claude Code Default",
            api: "claude-code",
            provider: "claude-code",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
          {
            id: "opus",
            name: "Claude Opus",
            api: "claude-code",
            provider: "claude-code",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
        thinkingLevels: ["off", "minimal", "low", "medium", "high"],
        modelConfigs: [
          {
            id: "effort",
            name: "Effort",
            type: "select",
            currentValue: "normal",
            options: [
              { value: "normal", name: "Normal" },
              { value: "max", name: "Max" },
            ],
          },
        ],
        updatedAt: 0,
      },
    },
  });
  useBackend(backend);

  await store.boot();
  try {
    await until(() => store.sidecarPhase().name === "ready" && store.transcriptRows().length > 0, "Pi and its history");
    await until(() => store.availableAgents().some((agent) => agent.id === "claude" && agent.available), "the agents probe");

    await store.switchAgentHarness("claude", {
      model: { provider: "claude-code", id: "opus" },
      thinkingLevel: "high",
      modelConfigs: { effort: "max" },
    });

    await until(
      () => backend.sent.some((command) => command.type === "set_model" && command.modelId === "opus"),
      "the explicit model pick on the wire",
    );
    await until(
      () => backend.sent.some((command) => command.type === "set_thinking_level" && command.level === "high"),
      "the explicit thinking level on the wire",
    );
    await until(
      () => backend.sent.some((command) => command.type === "set_model_config" && command.configId === "effort" && command.value === "max"),
      "the explicit model config on the wire",
    );

    const remembered = storedSessionChoice("claude");
    expect(remembered?.model).toEqual({ provider: "claude-code", id: "opus" });
    expect(remembered?.thinkingLevel).toBe("high");
    expect(remembered?.modelConfigs).toEqual({ effort: "max" });
  } finally {
    store.shutdownStore();
  }
});
