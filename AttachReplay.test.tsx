// Regression coverage for the primary pane's attach/history wire boundary:
// events that arrive after the authoritative history response — including in
// the same chunk — are new live arrivals, not history duplicates to heuristically skip.
import { expect, test } from "nsh/test";
import { fakeBackend } from "./dev/fake-pi";
import type { AgentMessage } from "./pi/protocol";
import { boot, openDaemonSession, transcriptRows } from "./store/app";
import { useBackend } from "./store/backend";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text: string, timestamp: number): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp }) as unknown as AgentMessage;
const assistant = (text: string, timestamp: number, stopReason = "stop", editKey?: string): AgentMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage,
    stopReason,
    timestamp,
    ...(editKey ? { editKey } : {}),
  }) as unknown as AgentMessage;
const pendingAssistant = (text: string, timestamp: number): AgentMessage =>
  ({ ...assistant(text, timestamp, "pending"), content: [{ type: "text", text, streaming: true }] }) as unknown as AgentMessage;
const startAssistant = (timestamp: number) => ({ type: "message_start", message: { ...assistant("", timestamp, "pending"), content: [] } });
const delta = (text: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
const endMessage = (message: AgentMessage) => ({ type: "message_end", message });
const startMessage = (message: AgentMessage) => ({ type: "message_start", message });
const wire = (records: unknown[]) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

const daemonSeed = (id: string, file: string, title: string, now: number) => ({
  id,
  title,
  titleLocked: true,
  persona: true,
  personaId: id.replace("s_", ""),
  cwd: "/Users/pip/.pipi/persona",
  file,
  agentId: "claude",
  agentName: "Claude Code",
  driver: "claude",
  runtimeMode: "full-access" as const,
  status: "idle" as const,
  unread: false,
  unreadCount: 0,
  loaded: true,
  depth: 0,
  createdAt: now - 80_000,
  lastActive: now - 1_000,
});

async function waitForRows(needle: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = transcriptRows().map((row) => JSON.stringify(row)).join("\n");
    if (rows.includes(needle)) return rows;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${needle}; rows: ${transcriptRows().map((row) => JSON.stringify(row)).join("\n")}`);
}

test("primary pane replays exact post-history events for pending, settled, and watermark baselines", async () => {
  const now = Date.now();
  const base = fakeBackend({
    daemonSessions: [
      daemonSeed("s_pending", "/sessions/pending.pipi-agent.jsonl", "Pending", now),
      daemonSeed("s_complete", "/sessions/complete.pipi-agent.jsonl", "Complete", now),
      daemonSeed("s_warm", "/sessions/warm.pipi-agent.jsonl", "Warm", now),
      daemonSeed("s_other", "/sessions/other.pipi-agent.jsonl", "Other", now),
    ],
    historyWatermark: true,
    startDelay: 0,
    snapshotDelay: 0,
  });

  const pendingBaseline = [user("run pending", 100), pendingAssistant("partial", 101)];
  const pendingPost = [
    delta(" continued"),
    endMessage(assistant("partial continued", 101, "stop", "edit-key-1")),
    startAssistant(102),
    delta("Second bubble"),
    endMessage(assistant("Second bubble", 102)),
    startMessage(user('<pipi-message from="s_child" title="Worker" agent="Claude Code" status="idle">\nworker report\n</pipi-message>', 103)),
    endMessage(user('<pipi-message from="s_child" title="Worker" agent="Claude Code" status="idle">\nworker report\n</pipi-message>', 103)),
    { type: "message_edit", key: "edit-key-1", versions: [{ content: "partial continued", at: 101 }, { content: "edited first bubble", at: 104 }] },
    { type: "agent_settled", aborted: false },
  ];

  const completeBaseline = [user("run complete", 200)];
  const completePost = [
    { type: "agent_start" },
    { type: "turn_start" },
    startAssistant(201),
    delta("complete post-history reply"),
    endMessage(assistant("complete post-history reply", 201)),
    { type: "turn_end" },
    { type: "agent_end", willRetry: false },
    { type: "agent_settled", aborted: false },
  ];

  const warmPost = [
    { type: "agent_start" },
    { type: "turn_start" },
    startMessage(user('<pipi-message from="s_child" title="Worker" agent="Claude Code" status="working">\nwarm wake\n</pipi-message>', 300)),
    endMessage(user('<pipi-message from="s_child" title="Worker" agent="Claude Code" status="working">\nwarm wake\n</pipi-message>', 300)),
    startAssistant(301),
    delta("warm post-watermark reply"),
    endMessage(assistant("warm post-watermark reply", 301)),
    { type: "turn_end" },
    { type: "agent_end", willRetry: false },
    { type: "agent_settled", aborted: false },
  ];

  const warmAttaches = new Map<string, number>();
  const warmInjected = new Set<string>();
  const originalConnect = base.connectDaemon!;
  base.connectDaemon = async (callbacks) => {
    const client = await originalConnect(callbacks);
    const originalAttach = client.attach.bind(client);
    client.attach = async (spec) => {
      const attached = await originalAttach(spec);
      const id = attached.session.id;
      if (!["s_pending", "s_complete", "s_warm"].includes(id)) return attached;
      warmAttaches.set(id, (warmAttaches.get(id) ?? 0) + 1);
      const attachNumber = warmAttaches.get(id)!;
      const originalOnStdout = attached.transport.onStdout.bind(attached.transport);
      attached.transport.onStdout = (handler) =>
        originalOnStdout((chunk) => {
          let rewritten = "";
          for (const line of chunk.split("\n")) {
            if (!line) continue;
            let record: { type?: string; command?: string; data?: { messages?: AgentMessage[] } } | undefined;
            try {
              record = JSON.parse(line) as typeof record;
            } catch {
              record = undefined;
            }
            if (record?.type === "response" && record.command === "get_messages" && record.data) {
              if (id === "s_pending") {
                record.data.messages = pendingBaseline;
                rewritten += `${JSON.stringify(record)}\n${wire(pendingPost)}`;
                continue;
              }
              if (id === "s_complete") {
                record.data.messages = completeBaseline;
                rewritten += `${JSON.stringify(record)}\n${wire(completePost)}`;
                continue;
              }
            }
            rewritten += `${line}\n`;
            if (
              id === "s_warm" &&
              attachNumber >= 2 &&
              !warmInjected.has(id) &&
              record?.type === "response" &&
              record.command === "get_state"
            ) {
              warmInjected.add(id);
              rewritten += wire(warmPost);
            }
          }
          handler(rewritten);
        });
      return attached;
    };
    return client;
  };

  useBackend(base);
  await boot();

  openDaemonSession("s_pending");
  let rows = await waitForRows("edited first bubble");
  expect(rows.includes("Second bubble")).toBe(true);
  expect(rows.includes("worker report")).toBe(true);

  openDaemonSession("s_complete");
  rows = await waitForRows("complete post-history reply");
  expect(rows.includes("run complete")).toBe(true);

  // Seed the warm transcript and watermark once, switch away, then return. The
  // second attach must skip `get_messages` entirely and still keep the wake/reply
  // that arrived after the first `get_state` response.
  openDaemonSession("s_warm");
  await waitForRows("Here is the plan.");
  openDaemonSession("s_other");
  await waitForRows("Here is the plan.");
  openDaemonSession("s_warm");
  rows = await waitForRows("warm post-watermark reply");
  expect(rows.includes("warm wake")).toBe(true);
}, 120000);

test("switching back after a long replay lost structural records never re-appends old assistant replies", async () => {
  const now = Date.now();
  const base = fakeBackend({
    daemonSessions: ["s_long", "s_away"].map((id) => daemonSeed(id, `/sessions/${id}.pipi-agent.jsonl`, id, now)),
  });
  const text = "x".repeat(1024 * 1024 + 1);
  const baseline = [user("first question", 1), assistant("first answer", 2), user("long question", 3)];
  let attaches = 0;
  const connect = base.connectDaemon!;
  base.connectDaemon = async (callbacks) => {
    const daemon = await connect(callbacks);
    const attach = daemon.attach.bind(daemon);
    daemon.attach = async (spec) => {
      const result = await attach(spec);
      if (result.session.id !== "s_long") return result;
      const returning = ++attaches > 1;
      const listen = result.transport.onStdout.bind(result.transport);
      result.transport.onStdout = (handler) => listen((chunk) => {
        for (const line of chunk.trimEnd().split("\n")) {
          const record = JSON.parse(line);
          if (record.command !== "get_messages" || record.type !== "response") {
            handler(`${line}\n`);
            continue;
          }
          record.data.messages = returning ? [...baseline, pendingAssistant(text, 4)] : baseline;
          const retained = returning ? [startAssistant(2), endMessage(baseline[1]), startAssistant(4)] : [];
          handler(wire([...retained, record, ...(returning ? [endMessage(assistant("long answer finished", 4))] : [])]));
        }
      });
      return { ...result, liveReplayOverflowed: returning };
    };
    return daemon;
  };
  useBackend(base);
  await boot();
  openDaemonSession("s_long");
  await waitForRows("long question");
  openDaemonSession("s_away");
  await waitForRows("Here is the plan.");
  openDaemonSession("s_long");
  await waitForRows("long answer finished");
  const conversation = transcriptRows().flatMap((r) => r.kind === "user" || r.kind === "text" ? [r.text] : []);
  expect(conversation).toEqual(["first question", "first answer", "long question", "long answer finished"]);
}, 120000);

test("agent_settled refreshes the transcript watermark so the next switch back stays warm", async () => {
  const now = Date.now();
  const base = fakeBackend({
    daemonSessions: [
      daemonSeed("s_settled", "/sessions/settled.pipi-agent.jsonl", "Settled", now),
      daemonSeed("s_elsewhere", "/sessions/elsewhere.pipi-agent.jsonl", "Elsewhere", now),
    ],
    historyWatermark: true,
    startDelay: 0,
    snapshotDelay: 0,
  });
  const baseline = [user("settled question", 400), assistant("settled answer", 401)];
  const post = [
    startMessage(user("wake while away", 402)),
    endMessage(user("wake while away", 402)),
    startAssistant(403),
    delta("settled post-turn reply"),
    endMessage(assistant("settled post-turn reply", 403)),
    { type: "agent_settled", aborted: false },
  ];
  let attaches = 0;
  let historyResponses = 0;
  const connect = base.connectDaemon!;
  base.connectDaemon = async (callbacks) => {
    const daemon = await connect(callbacks);
    const attach = daemon.attach.bind(daemon);
    daemon.attach = async (spec) => {
      const result = await attach(spec);
      if (result.session.id !== "s_settled") return result;
      const attachNumber = ++attaches;
      const listen = result.transport.onStdout.bind(result.transport);
      result.transport.onStdout = (handler) => listen((chunk) => {
        let rewritten = "";
        for (const line of chunk.split("\n")) {
          if (!line) continue;
          let record: { type?: string; command?: string; data?: { messages?: AgentMessage[]; historyWatermark?: unknown } } | undefined;
          try { record = JSON.parse(line) as typeof record; } catch {}
          if (attachNumber === 1 && record?.type === "response" && record.command === "get_messages" && record.data) {
            historyResponses++;
            delete record.data.historyWatermark;
            record.data.messages = baseline;
            rewritten += `${JSON.stringify(record)}\n${wire(post)}`;
            continue;
          }
          if (record?.type === "response" && record.command === "get_messages") historyResponses++;
          rewritten += `${line}\n`;
        }
        handler(rewritten);
      });
      return result;
    };
    return daemon;
  };

  useBackend(base);
  await boot();
  openDaemonSession("s_settled");
  await waitForRows("settled post-turn reply");
  openDaemonSession("s_elsewhere");
  await waitForRows("Here is the plan.");
  const before = historyResponses;
  openDaemonSession("s_settled");
  await waitForRows("settled post-turn reply");
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(historyResponses).toBe(before);
}, 120000);
