import { expect, test } from "nsh/test";
import type { DaemonSession } from "../pi/daemon";
import type { Row, ToolRow } from "../pi/transcript";
import { buildDisplayRows } from "../pi/turns";
import { derivePipLiveStatus, formatElapsedCompact, formatPipTurnSummary } from "./pip-status";

function makeDaemon(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    id: "s_child_1",
    title: "Fix login tests",
    cwd: "/Users/pip/code/pipi",
    agentId: "claude",
    agentName: "Claude Code",
    driver: "claude",
    runtimeMode: "full-access",
    status: "working",
    unread: false,
    loaded: true,
    depth: 1,
    createdAt: 1000,
    lastActive: 2000,
    ...overrides,
  };
}

function makeTool(overrides: Partial<ToolRow> = {}): ToolRow {
  return {
    kind: "tool",
    id: "t1",
    name: "read",
    args: { path: "MEMORY.md" },
    status: "running",
    output: "",
    images: 0,
    ...overrides,
  };
}

test("derivePipLiveStatus reflects thinking, concise active tools, and writing phases", () => {
  const t0 = 10_000;
  // 1. Thinking phase
  const thinking = derivePipLiveStatus({
    name: "Pip",
    lang: "en",
    rows: [
      { kind: "user", id: "u1", text: "Check my notes", images: 0 },
      { kind: "thinking", id: "th1", text: "Looking up notes", streaming: true, redacted: false, t0 },
    ],
    running: true,
    activity: { kind: "thinking" },
    childSessions: [],
  });
  expect(thinking.phase).toBe("thinking");
  expect(thinking.active).toBe(true);
  expect(thinking.headline).toBe("Thinking");
  expect(thinking.startedAt).toBe(t0);

  // 2. Active tool call (with a queued user message trailing)
  const working = derivePipLiveStatus({
    name: "Pip",
    lang: "zh",
    rows: [
      { kind: "user", id: "u1", text: "帮我查一下", images: 0 },
      makeTool({ id: "t1", name: "read", args: { path: "MEMORY.md" }, status: "done", t0 }),
      makeTool({ id: "t2", name: "session_start", args: { title: "重构登录模块", agent: "claude" }, status: "running" }),
      { kind: "user", id: "u2", text: "顺便跑下测试", images: 0, queued: true },
    ],
    running: true,
    activity: { kind: "tool", name: "session_start" },
    childSessions: [],
  });
  expect(working.phase).toBe("tool");
  expect(working.active).toBe(true);
  expect(working.headline).toBe("正在协调子会话");
  expect(working.detail).toBe("正在启动子会话 重构登录模块");
  expect(working.startedAt).toBe(t0);

  // 3. Writing reply phase
  const writing = derivePipLiveStatus({
    name: "Pip",
    lang: "zh",
    rows: [
      { kind: "user", id: "u1", text: "总结一下", images: 0 },
      makeTool({ id: "t1", name: "read", args: { path: "MEMORY.md" }, status: "done", t0 }),
      { kind: "text", id: "m1", text: "好的，我刚看了一下", streaming: true },
    ],
    running: true,
    activity: { kind: "writing" },
    childSessions: [],
  });
  expect(writing.phase).toBe("writing");
  expect(writing.headline).toBe("正在整理回复");
  expect(writing.detail).toBeUndefined();

  // 4. A long inline shell script is named by the program being run, never by a slab of source code.
  const longCommand = derivePipLiveStatus({
    name: "Pip",
    lang: "en",
    rows: [
      { kind: "user", id: "u1", text: "Inspect sessions", images: 0 },
      makeTool({
        id: "t1",
        name: "bash",
        args: {
          command:
            "node -e 'const data = JSON.parse(require(\"fs\").readFileSync(\"/very/long/path/to/session-output.json\", \"utf8\"));\\nconsole.log(data.sessions.filter((session) => session.persona).map((session) => session.title)))'",
        },
        status: "running",
        t0,
      }),
    ],
    running: true,
    activity: { kind: "tool", name: "bash" },
    childSessions: [],
  });
  expect(longCommand.detail).toBe("Running node");
});

test("derivePipLiveStatus handles child sessions, confirmations, retries, errors, and idle", () => {
  const childWorking = makeDaemon({ id: "s_1", title: "Refactor auth", status: "working" });
  const childBlocked = makeDaemon({ id: "s_2", title: "Run migrations", status: "blocked" });
  const childIdle = makeDaemon({ id: "s_3", title: "Old task", status: "idle" });

  // Waiting on child sessions while Pip itself is idle
  const waiting = derivePipLiveStatus({
    name: "Pip",
    lang: "en",
    rows: [],
    running: false,
    activity: { kind: "idle" },
    childSessions: [childWorking, childIdle],
  });
  expect(waiting.phase).toBe("waiting_sessions");
  expect(waiting.active).toBe(true);
  expect(waiting.headline).toBe("Waiting on 1 session");

  // Blocked child takes priority in headline
  const waitingBlocked = derivePipLiveStatus({
    name: "Pip",
    lang: "zh",
    rows: [],
    running: false,
    activity: { kind: "idle" },
    childSessions: [childWorking, childBlocked],
  });
  expect(waitingBlocked.phase).toBe("waiting_sessions");
  expect(waitingBlocked.headline).toBe("有子会话等待确认");

  // Direct pending confirmation dialog
  const confirm = derivePipLiveStatus({
    name: "Pip",
    lang: "en",
    rows: [],
    running: true,
    activity: { kind: "tool", name: "bash" },
    pendingDialog: { method: "confirm", title: "Allow bash?" },
    childSessions: [],
  });
  expect(confirm.phase).toBe("waiting_user");
  expect(confirm.headline).toBe("Waiting for confirmation");
  expect(confirm.detail).toBe("Allow bash?");

  // Retrying
  const retrying = derivePipLiveStatus({
    name: "Pip",
    lang: "en",
    rows: [],
    running: true,
    activity: { kind: "retrying", attempt: 2, maxAttempts: 3, reason: "529 overloaded" },
    childSessions: [],
  });
  expect(retrying.phase).toBe("retrying");
  expect(retrying.headline).toBe("Retrying (2/3)");
  expect(retrying.detail).toBe("529 overloaded");

  // Idle with engine label. Lifecycle-only process starts and finished/failed children are not work.
  const idle = derivePipLiveStatus({
    name: "Pip",
    lang: "en",
    rows: [],
    running: false,
    activity: { kind: "idle" },
    daemonSession: makeDaemon({ id: "s_pip", status: "idle", starting: true }),
    childSessions: [
      childIdle,
      makeDaemon({ id: "s_failed", status: "failed" }),
      makeDaemon({ id: "s_interrupted", status: "interrupted" }),
      makeDaemon({ id: "s_starting", status: "idle", starting: true }),
    ],
    engineLabel: "Pi · Claude Sonnet 4.5",
  });
  expect(idle.phase).toBe("idle");
  expect(idle.active).toBe(false);
  expect(idle.headline).toBe("Ready");
  expect(idle.engineLabel).toBe("Pi · Claude Sonnet 4.5");

  // A reattaching daemon session reports real work before the stream replay catches up.
  const reattaching = derivePipLiveStatus({
    name: "Pip",
    lang: "en",
    rows: [],
    running: false,
    activity: { kind: "idle" },
    daemonSession: makeDaemon({ id: "s_pip", status: "working", activity: "writing" }),
    childSessions: [],
  });
  expect(reattaching.phase).toBe("writing");
  expect(reattaching.active).toBe(true);
  expect(reattaching.headline).toBe("Writing reply");

  const stopping = derivePipLiveStatus({
    name: "Pip",
    lang: "en",
    rows: [],
    running: false,
    activity: { kind: "idle" },
    daemonSession: makeDaemon({ id: "s_pip", status: "idle", stopping: true }),
    childSessions: [],
  });
  expect(stopping.phase).toBe("stopping");
  expect(stopping.active).toBe(true);

  expect(formatElapsedCompact(8400)).toBe("8s");
  expect(formatElapsedCompact(74_000)).toBe("1m 14s");
  expect(formatElapsedCompact(3_720_000)).toBe("1h 2m");
});

test("buildDisplayRows in persona mode hides in-flight streaming/tools and delivers complete IM turns cleanly", () => {
  const liveRows: Row[] = [
    { kind: "user", id: "u1", text: "Look at the repo", images: 0 },
    { kind: "thinking", id: "th1", text: "Let me check", streaming: false, redacted: false, t0: 1000 },
    { kind: "text", id: "m1", text: "Checking package.json first.", streaming: false, final: false },
    makeTool({ id: "t1", name: "read", args: { path: "package.json" }, status: "done" }),
    { kind: "text", id: "m2", text: "Halfway through typing...", streaming: true },
  ];

  // While running in Pip persona mode: completed commentary lands whole, while streaming text and the tool log wall stay hidden.
  const pipRunning = buildDisplayRows(liveRows, true, {}, undefined, { persona: true, lang: "en" });
  expect(pipRunning.map((r) => r.kind)).toEqual(["user", "text"]);
  expect(pipRunning.some((r) => r.kind === "text" && r.text === "Checking package.json first.")).toBe(true);
  expect(pipRunning.some((r) => r.kind === "text" && r.text === "Halfway through typing...")).toBe(false);

  // In normal coding mode (persona omitted/false): turn header, process, and streaming text show as usual.
  const codingRunning = buildDisplayRows(liveRows, true, {}, undefined, { persona: false, lang: "en" });
  expect(codingRunning.some((r) => r.kind === "turn")).toBe(true);
  expect(codingRunning.some((r) => r.kind === "activity")).toBe(true);
  expect(codingRunning.some((r) => r.kind === "text" && r.text === "Halfway through typing...")).toBe(true);

  // Once the turn finishes in Pip persona mode: final messages land whole with Pip avatar slots and no footer row.
  const settledRows: Row[] = [
    { kind: "user", id: "u1", text: "Look at the repo", images: 0 },
    { kind: "thinking", id: "th1", text: "Let me check", streaming: false, redacted: false, t0: 1000, turnMs: 4200 },
    { kind: "text", id: "m1", text: "Checking package.json first.", streaming: false, final: false },
    makeTool({ id: "t1", name: "read", args: { path: "package.json" }, status: "done" }),
    makeTool({
      id: "t2",
      name: "session_start",
      args: { title: "Fix login tests", agent: "claude" },
      status: "done",
      output: JSON.stringify({ id: "s_child_9", title: "Fix login tests" }),
    }),
    { kind: "text", id: "m2", text: "All set! I started a session to fix the login tests.", streaming: false, final: true },
  ];

  const pipSettled = buildDisplayRows(settledRows, false, {}, undefined, { persona: true, lang: "en" });
  expect(pipSettled.map((r) => r.kind)).toEqual(["user", "text", "text"]);
  const reply = pipSettled[1];
  expect(reply.kind === "text" && reply.pip?.lead).toBe(true);
  const finalReply = pipSettled[2];
  expect(finalReply.kind === "text" && finalReply.pip?.lead).toBe(false);
  expect(finalReply.kind === "text" && finalReply.pip?.tail).toBe(true);
  expect(finalReply.kind === "text" && finalReply.pip?.fullText).toBe("Checking package.json first.\n\nAll set! I started a session to fix the login tests.");
  // The turn's metadata rides on the avatar's slot: the status card reads it, the stream carries no pill of it.
  expect(finalReply.kind === "text" && finalReply.pip?.meta?.hasDetails).toBe(true);
  expect(finalReply.kind === "text" && finalReply.pip?.meta?.durationMs).toBe(4200);

  // Explicitly opening the turn's process details reveals the underlying steps cleanly.
  const turnId = finalReply.kind === "text" ? (finalReply.pip?.meta?.turnId ?? "") : "";
  const processOf = new Map<string, string>();
  const pipExpanded = buildDisplayRows(
    settledRows,
    false,
    { chosen: (id) => (id === turnId ? true : undefined) },
    processOf,
    { persona: true, lang: "en" },
  );
  expect(pipExpanded.some((r) => r.kind === "activity")).toBe(true);
  expect(processOf.size).toBeGreaterThan(0);
});

test("buildDisplayRows in persona mode never drops interrupted fallback text, notices, or deliveries", () => {
  const rows: Row[] = [
    { kind: "user", id: "u1", text: "Start work", images: 0 },
    { kind: "text", id: "m1", text: "I kicked off the build check.", streaming: false, final: false, t0: 1000, turnMs: 2000 },
    makeTool({ id: "t1", name: "bash", args: { command: "npm test" }, status: "error", output: "Stopped before it finished." }),
    { kind: "notice", id: "n1", tone: "error", title: "The model returned an error", text: "529 overloaded" },
    { kind: "delivery", id: "d1", from: "s_child_1", fromTitle: "Fix login tests", agent: "claude", status: "idle", text: "Done." },
  ];

  const projected = buildDisplayRows(rows, false, {}, undefined, { persona: true, lang: "en" });
  expect(projected.some((r) => r.kind === "user" && r.text === "Start work")).toBe(true);
  // Fallback surfaces completed pre-tool prose when no final answer existed in the settled turn.
  expect(projected.some((r) => r.kind === "text" && r.text === "I kicked off the build check.")).toBe(true);
  expect(projected.some((r) => r.kind === "notice" && r.text === "529 overloaded")).toBe(true);
  expect(projected.some((r) => r.kind === "delivery" && r.from === "s_child_1")).toBe(true);
});

test("formatPipTurnSummary formats duration and summary across languages without cyclic imports", () => {
  expect(formatPipTurnSummary(undefined, "en")).toBe("");
  expect(formatPipTurnSummary({ turnId: "t1", hasDetails: false }, "en")).toBe("");
  expect(formatPipTurnSummary({ turnId: "t1", durationMs: 400, hasDetails: false }, "en")).toBe("Under 1s");
  expect(formatPipTurnSummary({ turnId: "t1", durationMs: 400, hasDetails: false }, "zh")).toBe("不到 1 秒");
  expect(formatPipTurnSummary({ turnId: "t1", durationMs: 12_000, summary: "Read package.json", hasDetails: true }, "en")).toBe(
    "Finished in 12 seconds · Read package.json",
  );
  expect(formatPipTurnSummary({ turnId: "t1", durationMs: 12_000, hasDetails: false }, "zh")).toBe("用时 12 秒");
  expect(formatPipTurnSummary({ turnId: "t1", durationMs: 400, hasDetails: false }, "ja")).toBe("1 秒未満");
});
