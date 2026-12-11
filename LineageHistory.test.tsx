import * as fs from "fs/promises";
import os from "os";
import { expect, test } from "nsh/test";
import { fakeBackend } from "./dev/fake-pi";
import {
  activeAgentId,
  activeTranscriptHasEarlier,
  boot,
  daemonSessions,
  hydrateEarlierRows,
  isSwitching,
  openAgentSpace,
  openDaemonSession,
  openSession,
  send,
  setDraft,
  switchAgentHarness,
  transcriptRows,
  visitedTranscriptCacheStats,
} from "./store/app";
import { useBackend } from "./store/backend";
import { createSplitChatController } from "./store/split-chat";
import type { SessionLineageSegment } from "./pi/daemon";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = `${os.homedir().replace(/[\\/]+$/, "")}/.${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function sendText(text: string): Promise<void> {
  setDraft(text);
  await send();
}

async function removeTree(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) await removeTree(full);
    else await fs.unlink(full).catch(() => undefined);
  }
  await fs.rmdir(dir).catch(() => undefined);
}

async function waitUntil(pred: () => boolean, timeoutMs = 6000, label = "condition", debug?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}${debug ? ` (${debug()})` : ""}`);
}

function createDiskTailReader() {
  return async (
    filePath: string,
    maxBytes = 256 * 1024,
    endOffsetBytes?: number,
    _minTurns?: number,
    options?: { includeEdits?: boolean },
  ) => {
    const content = await fs.readFile(filePath, "utf8");
    const buf = new TextEncoder().encode(content);
    const nl = buf.indexOf(10);
    const headLine = new TextDecoder().decode(buf.subarray(0, nl));
    const headEndBytes = nl + 1;
    const end = typeof endOffsetBytes === "number" ? Math.max(0, Math.min(endOffsetBytes, buf.length)) : buf.length;
    const tailBytes = Math.min(maxBytes, Math.max(0, end - headEndBytes));
    const tailOffsetBytes = end - tailBytes;
    const slice = buf.subarray(tailOffsetBytes, end);
    const startsAtLine = tailOffsetBytes === 0 || tailOffsetBytes === headEndBytes || buf[tailOffsetBytes - 1] === 10;
    const firstNl = slice.indexOf(10);
    const lineStartBytes = startsAtLine ? tailOffsetBytes : firstNl >= 0 ? tailOffsetBytes + firstNl + 1 : end;
    let edits;
    if (options?.includeEdits) {
      const rawEdits = await fs.readFile(`${filePath}.pipi-edits.jsonl`, "utf8").catch(() => "");
      edits = rawEdits
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
    }
    return {
      headLine,
      tailText: new TextDecoder().decode(slice),
      tailOffsetBytes,
      totalBytes: buf.length,
      mtimeMs: 1000,
      endOffsetBytes: end,
      headEndBytes,
      lineStartBytes,
      ...(edits ? { edits } : {}),
    };
  };
}

test("Super Agent switch preserves history across switching away & back, new messages, cold reload, and AgentSpace", async () => {
  const otherFile = "/sessions/coding-other.jsonl";
  const base = fakeBackend({
    distinctHistories: true,
    sessions: [
      { path: otherFile, id: "coding-other", name: "Other coding question", firstMessage: "Other coding question", messageCount: 2, created: 100, modified: 100, agentId: "pi" },
    ],
    daemonSessions: [
      {
        id: "s_pip_1",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: "/Users/dev/pipi/persona",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: false,
        depth: 0,
        createdAt: 100,
        lastActive: 100,
      },
    ],
  });

  useBackend(base);
  await boot();
  await openDaemonSession("s_pip_1");
  await waitUntil(() => daemonSessions().some((s) => s.id === "s_pip_1"), 4000, "pip opened");

  // 1. Exchange a message on Pi
  await sendText("hello from Pi era");
  await waitUntil(() => transcriptRows().some((r) => r.kind === "text" && r.text.includes("Here is the plan.")), 5000, "Pi reply");

  // 2. Open AgentSpace (Super Agent detail page) and switch engine Pi -> Claude Code
  openAgentSpace("default");
  await switchAgentHarness("claude");
  await waitUntil(
    () => transcriptRows().some((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Claude Code")),
    5000,
    "engine switch divider",
  );
  const replacedPip = daemonSessions().find((s) => s.persona && (s.personaId ?? "default") === "default");
  expect(replacedPip).toBeTruthy();
  expect(replacedPip!.agentId).toBe("claude");
  expect(replacedPip!.lineage?.length).toBe(1);

  // 3. Switch away to another session and switch BACK to Pip (before sending anything in Claude!)
  await openSession(otherFile);
  await waitUntil(() => transcriptRows().some((r) => r.kind === "user" && r.text.includes("Other coding question")), 5000, "other session");
  // Stitched lineage transcript is accounted for in the bounded visited cache (10 sessions / 8 MiB)
  const parkedStats = visitedTranscriptCacheStats();
  expect(parkedStats.count).toBeGreaterThanOrEqual(1);
  expect(parkedStats.bytes).toBeGreaterThan(0);
  await openDaemonSession(replacedPip!.id);
  await waitUntil(() => transcriptRows().some((r) => r.kind === "user" && r.text.includes("hello from Pi era")), 5000, "returned to Pip");
  expect(transcriptRows().filter((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Claude Code"))).toHaveLength(1);

  // 4. Send a new message in Claude Code, then switch away & back
  await waitUntil(() => !isSwitching(), 3000, "settled return to Pip");
  await sendText("hello from Claude era");
  await waitUntil(
    () => transcriptRows().filter((r) => r.kind === "text" && r.text.includes("Here is the plan.")).length >= 2,
    5000,
    "Claude reply",
    () => JSON.stringify({ agent: activeAgentId(), rows: transcriptRows().map((r) => ({ kind: r.kind, id: r.id, text: "text" in r ? r.text.slice(0, 40) : "title" in r ? r.title : "" })) }),
  );
  await openSession(otherFile);
  await waitUntil(() => transcriptRows().some((r) => r.kind === "user" && r.text.includes("Other coding question")), 5000, "other session 2");
  await openDaemonSession(replacedPip!.id);
  await waitUntil(() => transcriptRows().some((r) => r.kind === "user" && r.text.includes("hello from Claude era")), 5000, "returned to Pip after Claude msg");
  expect(transcriptRows().some((r) => r.kind === "user" && r.text.includes("hello from Pi era"))).toBe(true);
  expect(transcriptRows().filter((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Claude Code"))).toHaveLength(1);

  // 5. Cold reload: wipe frontend in-memory caches (visited, transcripts) and re-boot against the same daemon!
  const pipIdAfter = replacedPip!.id;
  useBackend(base);
  await boot();
  await openDaemonSession(pipIdAfter);
  await waitUntil(() => transcriptRows().some((r) => r.kind === "user" && r.text.includes("hello from Claude era")), 5000, "cold reload Claude rows");
  expect(transcriptRows().some((r) => r.kind === "user" && r.text.includes("hello from Pi era"))).toBe(true);
  expect(transcriptRows().filter((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Claude Code"))).toHaveLength(1);
  // Global ID uniqueness after cold reload
  const ids = transcriptRows().map((r) => r.id);
  expect(new Set(ids).size).toBe(ids.length);

  // 6. SplitPane opening the same session also renders cross-engine history!
  const split = createSplitChatController({ kind: "chat", ref: pipIdAfter, daemonId: pipIdAfter, personaId: "default" });
  try {
    await waitUntil(() => split.rows().some((r) => r.kind === "user" && r.text.includes("hello from Claude era")), 5000, "split pane Claude rows");
    expect(split.rows().some((r) => r.kind === "user" && r.text.includes("hello from Pi era"))).toBe(true);
    expect(split.rows().filter((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Claude Code"))).toHaveLength(1);
  } finally {
    split.dispose();
  }
});

test("coding session engine switch persists lineage across switching away, back, and cold reload", async () => {
  const otherFile = "/sessions/coding-other-2.jsonl";
  const base = fakeBackend({
    distinctHistories: true,
    sessions: [
      { path: otherFile, id: "coding-other-2", name: "Side chat", firstMessage: "Side chat", messageCount: 2, created: 100, modified: 100, agentId: "pi" },
    ],
  });

  useBackend(base);
  await boot();
  await sendText("coding turn on Pi");
  await waitUntil(() => transcriptRows().some((r) => r.kind === "text" && r.text.includes("Here is the plan.")), 5000, "coding Pi reply");

  // Switch coding session from Pi -> Claude Code
  await switchAgentHarness("claude");
  await waitUntil(
    () => transcriptRows().some((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Claude Code")),
    5000,
    "coding switch divider",
  );
  const codingClaude = daemonSessions().find((s) => !s.persona && s.agentId === "claude" && (s.lineage?.length ?? 0) > 0);
  expect(codingClaude).toBeTruthy();
  expect(codingClaude!.lineage!.length).toBe(1);

  await sendText("coding turn on Claude");
  await waitUntil(
    () => transcriptRows().filter((r) => r.kind === "text" && r.text.includes("Here is the plan.")).length >= 2,
    5000,
    "coding Claude reply",
  );

  // Cold reload & reopen coding session
  const targetId = codingClaude!.id;
  useBackend(base);
  await boot();
  await openDaemonSession(targetId);
  await waitUntil(() => transcriptRows().some((r) => r.kind === "user" && r.text.includes("coding turn on Claude")), 5000, "reloaded coding session");
  expect(transcriptRows().some((r) => r.kind === "user" && r.text.includes("coding turn on Pi"))).toBe(true);
  expect(transcriptRows().filter((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Claude Code"))).toHaveLength(1);
});

test("heterogeneous Pi -> external lineage auto-stitches first screen and pages upward via hydrateEarlierRows to byte 0", async () => {
  const dir = await makeTempDir("pipi-lineage-e2e");
  try {
    const piFile = `${dir}/seg-pi.jsonl`;
    const extFile = `${dir}/seg-ext.pipi-agent.jsonl`;

    // 18 Pi turns (with colliding toolCallId "item_0" on turn 17)
    const piLines = [JSON.stringify({ type: "session", version: 3, id: "pi-seg", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir })];
    let parentId: string | null = null;
    for (let i = 0; i < 18; i++) {
      const uId = `u${i}`;
      piLines.push(
        JSON.stringify({
          type: "message",
          id: uId,
          parentId,
          message: { role: "user", content: [{ type: "text", text: `Pi question #${i}` }], timestamp: 1_000 + i * 10 },
        }),
      );
      let last = uId;
      if (i === 17) {
        const cId = "c17";
        piLines.push(
          JSON.stringify({
            type: "message",
            id: cId,
            parentId: last,
            message: {
              role: "assistant",
              content: [{ type: "toolCall", id: "item_0", name: "read", arguments: { path: "pi.ts" } }],
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              stopReason: "toolUse",
              timestamp: 1_001 + i * 10,
            },
          }),
        );
        const rId = "r17";
        piLines.push(
          JSON.stringify({
            type: "message",
            id: rId,
            parentId: cId,
            message: {
              role: "toolResult",
              toolCallId: "item_0",
              toolName: "read",
              content: [{ type: "text", text: "pi file" }],
              isError: false,
              timestamp: 1_002 + i * 10,
            },
          }),
        );
        last = rId;
      }
      const aId = `a${i}`;
      piLines.push(
        JSON.stringify({
          type: "message",
          id: aId,
          parentId: last,
          message: {
            role: "assistant",
            content: [{ type: "text", text: `Pi answer #${i}` }],
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            timestamp: 1_003 + i * 10,
          },
        }),
      );
      parentId = aId;
    }
    await fs.writeFile(piFile, `${piLines.join("\n")}\n`);

    // 2 external (Antigravity) turns + colliding toolCallId "item_0" + .pipi-edits.jsonl overlay on Pi turn 17
    const extMessages = [
      { role: "user", content: [{ type: "text", text: "AG question #0" }], timestamp: 5_000 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "item_0", name: "read", arguments: { path: "ag.ts" } }],
        provider: "antigravity",
        model: "ag-pro",
        stopReason: "toolUse",
        timestamp: 5_001,
      },
      { role: "toolResult", toolCallId: "item_0", toolName: "read", content: [{ type: "text", text: "ag file" }], isError: false, timestamp: 5_002 },
      { role: "assistant", content: [{ type: "text", text: "AG answer #0" }], provider: "antigravity", model: "ag-pro", stopReason: "stop", timestamp: 5_003 },
      { role: "user", content: [{ type: "text", text: "AG question #1" }], timestamp: 5_010 },
      { role: "assistant", content: [{ type: "text", text: "AG answer #1" }], provider: "antigravity", model: "ag-pro", stopReason: "stop", timestamp: 5_011 },
    ];
    const extLines = [
      JSON.stringify({ type: "pipi_external_session", version: 2, id: "ag-seg", agentId: "antigravity", driver: "acp", cwd: dir, createdAt: "2026-01-01T00:00:00.000Z" }),
      ...extMessages.map((m) => JSON.stringify({ type: "message", message: m })),
    ];
    await fs.writeFile(extFile, `${extLines.join("\n")}\n`);
    await fs.writeFile(
      `${piFile}.pipi-edits.jsonl`,
      `${JSON.stringify({ type: "message_edit", key: JSON.stringify([1_003 + 17 * 10, "Pi answer #17"]), original: "Pi answer #17", originalAt: 1_003 + 17 * 10, content: "Pi EDITED answer #17", at: 9_000 })}\n`,
    );

    const lineage: SessionLineageSegment[] = [
      { sessionId: "s_pi_prev", file: piFile, agentId: "pi", agentName: "Pi", toAgentId: "antigravity", toAgentName: "Antigravity", switchedAt: 4_000 },
    ];
    const base = fakeBackend({
      startDelay: 400,
      daemonSessions: [
        {
          id: "s_pip_ag",
          title: "Pip",
          titleLocked: true,
          persona: true,
          personaId: "default",
          cwd: dir,
          file: extFile,
          lineage,
          agentId: "antigravity",
          agentName: "Antigravity",
          driver: "acp",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: false,
          depth: 0,
          createdAt: 4_000,
          lastActive: 5_020,
        },
      ],
    });
    const wrappedConnect = base.connectDaemon!;
    base.connectDaemon = async (callbacks) => {
      const client = await wrappedConnect(callbacks);
      client.readFileTail = createDiskTailReader();
      return client;
    };

    useBackend(base);
    await boot();
    await openDaemonSession("s_pip_ag");
    await waitUntil(() => transcriptRows().some((r) => r.kind === "user" && r.text.includes("AG question #1")), 5000, "AG rows landed");

    // First screen should auto-stitch 10 Pi turns + divider + 2 AG turns (12 total), with Pi edit applied!
    expect(transcriptRows().some((r) => r.kind === "text" && r.text.includes("Pi EDITED answer #17"))).toBe(true);
    expect(transcriptRows().some((r) => r.kind === "text" && r.text.includes("Pi answer #17"))).toBe(false);
    expect(transcriptRows().filter((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Antigravity"))).toHaveLength(1);
    expect(transcriptRows().some((r) => r.kind === "user" && r.text === "Pi question #8")).toBe(true);
    expect(transcriptRows().some((r) => r.kind === "user" && r.text === "Pi question #0")).toBe(false);
    expect(activeTranscriptHasEarlier()).toBe(true);

    // Every row ID unique even with two colliding "item_0" tool calls
    const firstIds = transcriptRows().map((r) => r.id);
    expect(new Set(firstIds).size).toBe(firstIds.length);

    // Scroll up (hydrateEarlierRows) until byte 0 of Pi file
    for (let i = 0; i < 6 && activeTranscriptHasEarlier(); i++) {
      await hydrateEarlierRows(5);
    }
    expect(activeTranscriptHasEarlier()).toBe(false);
    expect(transcriptRows().some((r) => r.kind === "user" && r.text === "Pi question #0")).toBe(true);
    expect(transcriptRows().filter((r) => r.kind === "user" && r.text === "Pi question #0")).toHaveLength(1);
    expect(transcriptRows().filter((r) => r.kind === "summary" && r.title.includes("Switched agent from Pi to Antigravity"))).toHaveLength(1);

    const finalIds = transcriptRows().map((r) => r.id);
    expect(new Set(finalIds).size).toBe(finalIds.length);
  } finally {
    await removeTree(dir);
  }
});
