import { expect, test } from "nsh/test";
import { BUILTIN_AGENTS, builtinAgentSpec, defaultAgentStatuses, installCommandFor, resolveRuntimeMode } from "./catalog";
import { buildPortableHandoff, prependHandoffToPrompt, utf8ByteLength } from "./handoff";
import {
  createTranslatorState,
  finalizeTurn,
  normalizeToolName,
  translateAcpSessionUpdate,
  translateClaudeStreamRecord,
  translateCodexExecRecord,
} from "./normalizer";
import { Transcript, type Row } from "../pi/transcript";

test("enforces non-escalating runtime permission ceiling on delegated sub-agents", () => {
  expect(resolveRuntimeMode("full-access", "inherit")).toBe("full-access");
  expect(resolveRuntimeMode("auto-accept-edits", undefined)).toBe("auto-accept-edits");
  expect(resolveRuntimeMode("full-access", "approval-required")).toBe("approval-required");

  // Clamps inherited mode to the highest mode supported by target agent (e.g. Cursor supports approval-required & full-access)
  expect(resolveRuntimeMode("auto-accept-edits", "inherit", ["approval-required", "full-access"])).toBe("approval-required");

  // Rejects explicit escalation above parent ceiling
  expect(() => resolveRuntimeMode("approval-required", "full-access")).toThrow();
  expect(() => resolveRuntimeMode("auto-accept-edits", "full-access")).toThrow();
});

test("lists custom ACP agents alongside the built-ins", () => {
  const list = defaultAgentStatuses([
    { id: "acp-goose", name: "Goose ACP", driver: "acp", command: "goose", args: ["acp"], defaultModel: "goose-v1" },
  ]);
  expect(list.some((a) => a.id === "claude")).toBe(true);
  expect(list.some((a) => a.id === "codex")).toBe(true);
  const custom = list.find((a) => a.id === "acp-goose");
  expect(custom?.available).toBe(true);
  expect(custom?.models[0]?.id).toBe("goose-v1");
});

test("POSIX-only install commands gain native PowerShell spellings on Windows", () => {
  const spec = (id: string) => {
    const found = builtinAgentSpec(id);
    expect(found).toBeTruthy();
    return found!;
  };

  expect(installCommandFor(spec("devin"), "windows")).toBe("irm https://static.devin.ai/cli/setup.ps1 | iex");
  expect(installCommandFor(spec("cursor"), "windows")).toBe("irm 'https://cursor.com/install?win32=true' | iex");
  expect(installCommandFor(spec("droid"), "windows")).toBe("irm https://app.factory.ai/cli/windows | iex");
  expect(installCommandFor(spec("qoder"), "windows")).toBe("irm https://qoder.com/install.ps1 | iex");
  expect(installCommandFor(spec("kimi"), "windows")).toBe("irm https://code.kimi.com/kimi-code/install.ps1 | iex");
  expect(installCommandFor(spec("goose"), "windows")).toBe(
    "Invoke-WebRequest -Uri \"https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1\" -OutFile \"download_cli.ps1\"; .\\download_cli.ps1",
  );

  // macOS/Linux keep the upstream shell spellings, and cross-platform npm commands need no variant.
  expect(installCommandFor(spec("devin"), "linux")).toBe("curl -fsSL https://cli.devin.ai/install.sh | sh");
  expect(installCommandFor(spec("cursor"), "macos")).toBe("curl https://cursor.com/install -fsS | bash");
  expect(installCommandFor(spec("qoder"), "linux")).toBe("curl -fsSL https://qoder.com/install | bash");
  expect(installCommandFor(spec("kimi"), "linux")).toBe("curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash");
  expect(installCommandFor(spec("claude"), "windows")).toBe("npm install -g @anthropic-ai/claude-code");
  expect(installCommandFor(spec("minimax"), "windows")).toBe("npm install -g @minimax-ai/code");
});

test("Codex exposes native app-server bilingual descriptions, resume, and runtime modes", () => {
  const codex = builtinAgentSpec("codex");
  expect(codex?.name).toBe("Codex");
  expect(codex?.driver).toBe("codex");
  expect(codex?.binary).toBe("codex");
  expect(codex?.supportsResume).toBe(true);
  expect(codex?.supportedRuntimeModes).toEqual(["approval-required", "auto-accept-edits", "full-access"]);
  expect(codex?.defaultModels[0]?.id).toBe("default");
  expect(codex?.envVar).toBe("OPENAI_API_KEY");
  expect(codex?.descriptionEn).toContain("codex app-server");
  expect(codex?.descriptionZh).toContain("codex app-server");
});

test("Kimi keeps its engine id while exposing the rewritten Kimi Code CLI", () => {
  const kimi = builtinAgentSpec("kimi");
  expect(kimi?.name).toBe("Kimi Code");
  expect(kimi?.binary).toBe("kimi");
  expect(kimi?.acpArgs).toEqual(["acp"]);
  expect(kimi?.supportsResume).toBe(true);
  expect(kimi?.defaultModels[0]?.name).toBe("Kimi Code Default");
  expect(kimi?.docsUrl).toBe("https://github.com/MoonshotAI/kimi-code");
});

test("MiniMax Code exposes the mcode ACP preset and resume support", () => {
  const minimax = builtinAgentSpec("minimax");
  expect(minimax?.name).toBe("MiniMax Code");
  expect(minimax?.binary).toBe("mcode");
  expect(minimax?.fallbackBinaries).toEqual(["minimax-code"]);
  expect(minimax?.acpArgs).toEqual(["acp"]);
  expect(minimax?.supportsResume).toBe(true);
  expect(minimax?.envVar).toBe("MINIMAX_API_KEY");
  expect(minimax?.defaultModels[0]?.name).toBe("MiniMax Code Default");
  expect(minimax?.docsUrl).toBe("https://code.minimax.io/docs/cli/quick-start");
});

test("the 9 new native ACP built-in agents expose accurate binaries, ACP flags, and install snippets", () => {
  expect(BUILTIN_AGENTS).toHaveLength(29);
  const cases = [
    ["cline", "Cline", "cline", undefined, ["--acp"], "CLINE_API_KEY", "npm install -g cline", "npm install -g cline"],
    ["muse", "Muse Code", "muse", ["muse-acp"], ["acp"], "META_API_KEY", "curl -fsSL https://dev.meta.ai/install.sh | bash", "irm https://dev.meta.ai/install.ps1 | iex"],
    ["fx", "fx", "fx", undefined, ["acp"], "AI_GATEWAY_API_KEY", "curl -fsSL https://fx.sh/setup.sh | bash", "curl -fsSL https://fx.sh/setup.sh | bash"],
    ["omp", "Oh My Pi", "omp", undefined, ["acp"], undefined, "curl -fsSL https://omp.sh/install | sh", "irm https://omp.sh/install.ps1 | iex"],
    ["vibe", "Mistral Vibe", "vibe-acp", undefined, [], "MISTRAL_API_KEY", "curl -LsSf https://mistral.ai/vibe/install.sh | bash", "uv tool install mistral-vibe"],
    ["auggie", "Auggie", "auggie", undefined, ["--acp"], "AUGMENT_SESSION_AUTH", "npm install -g @augmentcode/auggie", "npm install -g @augmentcode/auggie"],
    ["junie", "JetBrains Junie", "junie", undefined, ["--acp=true"], "JUNIE_API_KEY", "curl -fsSL https://junie.jetbrains.com/install.sh | bash", "irm https://junie.jetbrains.com/install.ps1 | iex"],
    ["kilo", "Kilo Code", "kilo", ["kilocode"], ["acp"], "KILO_API_KEY", "npm install -g @kilocode/cli", "npm install -g @kilocode/cli"],
    ["openhands", "OpenHands", "openhands", undefined, ["acp"], "LLM_API_KEY", "uv tool install openhands --python 3.12", "uv tool install openhands --python 3.12"],
  ] as const;

  for (const [id, name, binary, fallbackBinaries, acpArgs, envVar, posixInstall, winInstall] of cases) {
    const spec = builtinAgentSpec(id);
    expect(spec).toBeTruthy();
    expect(spec?.name).toBe(name);
    expect(spec?.driver).toBe("acp");
    expect(spec?.protocol).toBe("acp");
    expect(spec?.category).toBe("acp");
    expect(spec?.binary).toBe(binary);
    expect(spec?.fallbackBinaries).toEqual(fallbackBinaries);
    expect(spec?.acpArgs).toEqual(acpArgs);
    expect(spec?.envVar).toBe(envVar);
    expect(installCommandFor(spec!, "linux")).toBe(posixInstall);
    expect(installCommandFor(spec!, "windows")).toBe(winInstall);
  }
});

test("budgets portable context handoffs by priority and omits private thinking", () => {
  expect(utf8ByteLength("hello")).toBe(5);
  expect(utf8ByteLength("中文")).toBe(6);

  const rows: Row[] = [
    { kind: "user", id: "r1", text: "Original goal: build multi-agent orchestration", images: 1 },
    { kind: "thinking", id: "r2", text: "Secret internal chain of thought", streaming: false, redacted: false },
    { kind: "text", id: "r3", text: "Middle filler ".repeat(200), streaming: false },
    { kind: "tool", id: "r4", name: "read", args: { path: "store/app.ts" }, output: "export function boot() {}", images: 0, status: "done" },
    { kind: "user", id: "r5", text: "Latest user question: switch to Claude Code and add tests", images: 0 },
    { kind: "text", id: "r6", text: "Latest assistant answer: ready to switch.", streaming: false },
  ];

  // Tight budget (~1.3 KB) keeps priority items (latest user, latest assistant, original user) and drops large middle filler
  const handoff = buildPortableHandoff({
    rows,
    fromAgentName: "Pi",
    toAgentName: "Claude Code",
    budgetBytes: 1400,
  });

  expect(handoff.formattedContext).toContain('<conversation_handoff from="Pi" to="Claude Code">');
  expect(handoff.formattedContext).toContain("Latest user question: switch to Claude Code and add tests");
  expect(handoff.formattedContext).toContain("Latest assistant answer: ready to switch.");
  expect(handoff.formattedContext).toContain("Original goal: build multi-agent orchestration");
  expect(handoff.formattedContext).not.toContain("Secret internal chain of thought");
  expect(handoff.omittedCount).toBeGreaterThan(0);

  const wire = prependHandoffToPrompt(handoff.formattedContext, "Now implement the reviewer step.");
  expect(wire.endsWith("User message:\nNow implement the reviewer step.")).toBe(true);
});

test("normalizes Claude Code stream-json events into Transcript rows", () => {
  const state = createTranslatorState("claude-code", "claude-sonnet-4-6");
  const transcript = new Transcript();
  const feed = (record: Record<string, unknown>) => {
    for (const ev of translateClaudeStreamRecord(state, record)) transcript.apply(ev);
  };

  feed({ type: "system", subtype: "init", session_id: "claude-sess-42" });
  feed({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Inspecting repo..." } } });
  feed({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Checking files." } } });
  feed({
    type: "assistant",
    message: {
      model: "claude-sonnet-4-6",
      content: [{ type: "tool_use", id: "toolu_1", name: "mcp__pipi__delegate_task", input: { agent: "codex", task: "Run tests" } }],
    },
  });
  feed({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Codex passed all tests", is_error: false }],
    },
  });
  feed({ type: "result", is_error: false, total_cost_usd: 0.012 });
  transcript.apply({ type: "agent_settled", aborted: false });

  expect(state.sessionId).toBe("claude-sess-42");
  expect(normalizeToolName("mcp__pipi__delegate_task")).toBe("delegate_task");
  expect(transcript.rows().map((r) => r.kind)).toEqual(["thinking", "text", "tool"]);
  expect(transcript.rows()[2]).toMatchObject({
    kind: "tool",
    name: "delegate_task",
    output: "Codex passed all tests",
    status: "done",
  });
});

test("normalizes Codex exec --json and ACP session/update streams into Transcript rows", () => {
  const codexState = createTranslatorState("codex", "gpt-5.3-codex");
  const codexTranscript = new Transcript();
  const feedCodex = (record: Record<string, unknown>) => {
    for (const ev of translateCodexExecRecord(codexState, record)) codexTranscript.apply(ev);
  };

  feedCodex({ type: "thread.started", thread_id: "th_99" });
  feedCodex({ type: "turn.started" });
  feedCodex({ type: "item.completed", item: { id: "rs_1", type: "reasoning", text: "Planning patch" } });
  feedCodex({ type: "item.started", item: { id: "cmd_1", type: "command_execution", command: "npm test" } });
  feedCodex({ type: "item.completed", item: { id: "cmd_1", type: "command_execution", command: "npm test", aggregated_output: "ok", exit_code: 0 } });
  feedCodex({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: "All green." } });
  feedCodex({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 80 } });
  codexTranscript.apply({ type: "agent_settled", aborted: false });

  expect(codexState.sessionId).toBe("th_99");
  expect(codexTranscript.rows().map((r) => r.kind)).toEqual(["thinking", "tool", "text"]);
  expect(codexTranscript.rows()[1]).toMatchObject({ kind: "tool", name: "bash", output: "ok", status: "done" });

  // ACP session/update stream
  const acpState = createTranslatorState("acp-custom", "default");
  const acpTranscript = new Transcript();
  for (const ev of translateAcpSessionUpdate(acpState, { sessionUpdate: "agent_thought_chunk", content: { text: "ACP thinking" } })) {
    acpTranscript.apply(ev);
  }
  for (const ev of translateAcpSessionUpdate(acpState, { sessionUpdate: "tool_call", toolCallId: "tc_1", kind: "Read", rawInput: { path: "README.md" } })) {
    acpTranscript.apply(ev);
  }
  for (const ev of translateAcpSessionUpdate(acpState, { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed", rawOutput: "# pipi" })) {
    acpTranscript.apply(ev);
  }
  for (const ev of translateAcpSessionUpdate(acpState, { sessionUpdate: "agent_message_chunk", content: { text: "Read complete." } })) {
    acpTranscript.apply(ev);
  }
  const endEvents: Parameters<Transcript["apply"]>[0][] = [];
  finalizeTurn(acpState, "stop", endEvents);
  for (const ev of endEvents) acpTranscript.apply(ev);
  acpTranscript.apply({ type: "agent_settled", aborted: false });

  expect(acpTranscript.rows().map((r) => r.kind)).toEqual(["thinking", "tool", "text"]);
  expect(acpTranscript.rows()[1]).toMatchObject({ kind: "tool", name: "read", output: "# pipi", status: "done" });
});
