// Split chat reattachment against a live external-agent turn, on the scripted
// backend (`dev/fake-pi.ts`), no UI.
//
//   nsh test store/split-chat.test.ts
import { Storage } from "nsh";
import { expect, test } from "nsh/test";

const until = async (condition: () => boolean, what: string) => {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > 5000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("a split pane attaching mid-run reconciles an ACP turn's pending snapshot with its final merged message", async () => {
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const { createSplitChatController } = await import("./split-chat");

  useBackend(fakeBackend({ pace: 120 }));
  await store.boot();
  try {
    await until(() => store.sidecarPhase().name === "ready", "Pi");

    store.setDraft("acp whole");
    await store.send();
    await until(() => store.isRunning() && Boolean(store.currentDaemonId()), "the ACP run");
    const daemonId = store.currentDaemonId()!;

    // Attach after the run has begun. The early thinking/tool blocks arrive only
    // through the bridge's pending `get_messages` snapshot; the final prose and
    // merged `message_end` arrive live afterwards.
    const split = createSplitChatController({ kind: "chat", ref: `daemon:${daemonId}`, daemonId });
    try {
      await until(() => split.rows().some((row) => row.kind === "thinking") && split.rows().some((row) => row.kind === "tool"), "the split's pending snapshot");
      expect(split.running()).toBe(true);
      await until(() => split.rows().some((row) => row.kind === "text" && row.final), "the split's final answer");

      const rows = split.rows();
      expect(rows.map((row) => row.kind)).toEqual(["user", "thinking", "tool", "tool", "text"]);
      expect(rows.filter((row) => row.kind === "tool")).toMatchObject([
        { id: "acp_1", status: "done" },
        { id: "acp_2", status: "done" },
      ]);
      expect(rows.at(-1)).toMatchObject({ kind: "text", streaming: false, final: true });
      expect(rows.some((row) => row.kind === "tool" && row.status === "error")).toBe(false);
    } finally {
      split.dispose();
    }
  } finally {
    store.shutdownStore();
  }
});

test("a coding pane keeps a repeated send staged while its initial history loads", async () => {
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const { createSplitChatController } = await import("./split-chat");
  useBackend(fakeBackend({ history: [{ role: "user", content: "继续", timestamp: 1 }], runDelay: 500 }));
  await store.boot();
  try {
    const daemonId = store.currentDaemonId()!;
    const split = createSplitChatController({ kind: "chat", ref: `daemon:${daemonId}`, daemonId });
    try {
      split.setDraft("继续");
      const sent = split.send();
      const id = split.stagedUser()!.id;
      await until(() => !split.loading(), "split history");
      const copies = split.rows().filter((row) => row.kind === "user" && row.text === "继续");
      expect(copies).toHaveLength(2);
      expect(copies[1].id).toBe(id);
      await sent;
    } finally {
      split.dispose();
    }
  } finally {
    store.shutdownStore();
  }
});

test("a failed send drops the staged bubble and restores the draft and attachments", async () => {
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const { flushPrefsNow, setPrefsPersistDebounceForTest } = await import("./prefs");
  const { createSplitChatController } = await import("./split-chat");
  setPrefsPersistDebounceForTest(0);
  await flushPrefsNow();
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));
  useBackend(fakeBackend({}));
  await store.boot();
  try {
    await until(() => store.sidecarPhase().name === "ready", "Pi");
    const split = createSplitChatController({ kind: "chat", ref: "split-new:rollback", cwd: "/Users/pip", agentId: "pi" });
    try {
      await until(() => !split.loading() && Boolean(split.daemonId()), "the split's session");
      split.setDraft("refuse this send");
      split.addAttachment({ type: "image", data: "aW1hZ2U=", mimeType: "image/png", name: "a.png" });
      // The fake Pi turns any prompt containing "refuse" down before a run starts.
      await split.send();
      expect(split.rows().some((row) => row.kind === "user" && row.text.includes("refuse"))).toBe(false);
      expect(split.stagedUser()).toBeUndefined();
      expect(split.draft()).toBe("refuse this send");
      expect(split.attachments()).toHaveLength(1);
      expect(split.attachments()[0].name).toBe("a.png");
      expect(split.running()).toBe(false);
    } finally {
      split.dispose();
    }
  } finally {
    store.shutdownStore();
  }
});

test("a split pane's first send after a cold attach rebuilds the handoff from persisted lineage", async () => {
  const { fakeBackend, sampleHistory } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const { flushPrefsNow, setPrefsPersistDebounceForTest } = await import("./prefs");
  const { createSplitChatController } = await import("./split-chat");
  setPrefsPersistDebounceForTest(0);
  await flushPrefsNow();
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));
  const backend = fakeBackend({ history: sampleHistory() });
  useBackend(backend);
  const prompts = () => backend.sent.filter((command) => command.type === "prompt").map((command) => String(command.message));
  await store.boot();
  try {
    await until(() => store.sidecarPhase().name === "ready" && store.transcriptRows().length > 0, "Pi and its history");
    await until(() => store.availableAgents().some((agent) => agent.id === "claude" && agent.available), "the agents probe");
    await store.switchAgentHarness("claude");
    const daemonId = store.currentDaemonId()!;
    await until(() => store.sidecarPhase().name === "ready", "the claude session");

    // A controller created after the switch has no memory of the switch-time
    // `pendingHandoff`; the daemon's persisted lineage is all it has.
    const split = createSplitChatController({ kind: "chat", ref: `daemon:${daemonId}`, daemonId });
    try {
      await until(() => !split.loading() && split.rows().length > 0, "the split's stitched history");
      split.setDraft("continue from here");
      await split.send();
      const wire = prompts().at(-1)!;
      expect(wire).toContain("<conversation_handoff");
      expect(wire).toContain("Look around and tell me what this project is");
      expect(wire).toContain("User message:\ncontinue from here");
    } finally {
      split.dispose();
    }
  } finally {
    store.shutdownStore();
  }
});

test("a split pane stitches the predecessor chain even when the new engine filled the display tail", async () => {
  const { fakeBackend, sampleHistory } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const { flushPrefsNow, setPrefsPersistDebounceForTest } = await import("./prefs");
  const { createSplitChatController } = await import("./split-chat");
  setPrefsPersistDebounceForTest(0);
  await flushPrefsNow();
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));
  const backend = fakeBackend({ history: sampleHistory() });
  useBackend(backend);
  await store.boot();
  try {
    await until(() => store.sidecarPhase().name === "ready" && store.transcriptRows().length > 0, "Pi and its history");
    await until(() => store.availableAgents().some((agent) => agent.id === "claude" && agent.available), "the agents probe");
    await store.switchAgentHarness("claude");
    const daemonId = store.currentDaemonId()!;
    await until(() => store.sidecarPhase().name === "ready", "the claude session");
    // Past DEFAULT_TAIL_TURNS of the new engine's own turns, the tail budget the
    // old loader applied left nothing for the chain — the switch divider and the
    // Pi history behind it must still appear.
    for (let i = 0; i < 14; i++) {
      store.setDraft(`turn ${i}`);
      await store.send();
      await until(() => !store.isRunning(), `turn ${i} to finish`);
    }
    const split = createSplitChatController({ kind: "chat", ref: `daemon:${daemonId}`, daemonId });
    try {
      // Warm rows from the main pane's paint answer `loading` early; the real
      // stitched land is what carries `lin:`-prefixed predecessor rows.
      await until(() => split.rows().some((row) => String(row.id).startsWith("lin:")), "the split's stitched history");
      expect(split.rows().some((row) => row.kind === "summary" && String(row.id).startsWith("lin-div:"))).toBe(true);
      expect(split.rows().some((row) => row.kind === "user" && String(row.id).startsWith("lin:") && row.text.includes("Look around"))).toBe(true);
    } finally {
      split.dispose();
    }
  } finally {
    store.shutdownStore();
  }
});

test("a split pane's engine pick applies the dialog's explicit model, thinking, and configs", async () => {
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const { flushPrefsNow, setPrefsPersistDebounceForTest, storedSessionChoice } = await import("./prefs");
  const store = await import("./app");
  const { createSplitChatController } = await import("./split-chat");
  setPrefsPersistDebounceForTest(0);
  await flushPrefsNow();
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));
  const backend = fakeBackend({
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
    await until(() => store.sidecarPhase().name === "ready", "Pi");
    await until(() => store.availableAgents().some((agent) => agent.id === "claude" && agent.available), "the agents probe");
    const split = createSplitChatController({ kind: "chat", ref: "split-new:choice", cwd: "/Users/pip", agentId: "pi" });
    try {
      await until(() => !split.loading() && split.agentId() === "pi", "the split's session");
      await split.chooseAgent("claude", {
        model: { provider: "claude-code", id: "opus" },
        thinkingLevel: "high",
        modelConfigs: { effort: "max" },
      });
      expect(backend.sent.some((command) => command.type === "set_model" && command.modelId === "opus")).toBe(true);
      expect(backend.sent.some((command) => command.type === "set_thinking_level" && command.level === "high")).toBe(true);
      expect(backend.sent.some((command) => command.type === "set_model_config" && command.configId === "effort" && command.value === "max")).toBe(true);
      const remembered = storedSessionChoice("claude");
      expect(remembered?.model).toEqual({ provider: "claude-code", id: "opus" });
      expect(remembered?.thinkingLevel).toBe("high");
      expect(remembered?.modelConfigs).toEqual({ effort: "max" });
    } finally {
      split.dispose();
    }
  } finally {
    store.shutdownStore();
  }
});
