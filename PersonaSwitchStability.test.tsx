import fs from "fs/promises";
import os from "os";
import { effect } from "nsh";
import { expect, open, test } from "nsh/test";
import { fakeBackend } from "./dev/fake-pi";
import type { AgentMessage } from "./pi/protocol";
import { readSessionSnapshot, type SessionSnapshotOptions } from "./pi/session-file";
import { type Row, sameVisualRows } from "./pi/transcript";
import {
  boot,
  canStop,
  conversationKey,
  hydrateEarlierRows,
  isSnapshotPending,
  openDaemonSession,
  refreshSessions,
  transcriptRows,
  visitedTranscriptCacheStats,
} from "./store/app";
import { useBackend } from "./store/backend";

const tmpdir = (name: string) =>
  `${os.homedir().replace(/[\\/]+$/, "")}/.pipi-switch-stability-${name}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

async function removeTree(target: string) {
  const stat = await fs.stat(target).catch(() => undefined);
  if (!stat) return;
  if (!stat.isDirectory()) {
    await fs.unlink(target).catch(() => undefined);
    return;
  }
  for (const name of await fs.readdir(target).catch(() => [] as string[])) {
    await removeTree(`${target}/${name}`);
  }
  await fs.rmdir(target).catch(() => undefined);
}

test("returning to an idle persona with settled background:true tool calls hits visited cache instead of dropping to snapPending", async () => {
  const now = Date.now();
  const pipFile = "/sessions/pip-bg-tool.pipi-agent.jsonl";
  const researcherFile = "/sessions/researcher.pipi-agent.jsonl";
  const pipMessages: AgentMessage[] = [
    { role: "user", content: [{ type: "text", text: "Kick off the worker" }], timestamp: 1000 } as unknown as AgentMessage,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "bg_call_1", name: "session_start", arguments: { title: "Worker" }, background: true },
        { type: "text", text: "Started background worker." },
      ],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 1001,
    } as unknown as AgentMessage,
  ];
  const researcherMessages: AgentMessage[] = [
    { role: "user", content: [{ type: "text", text: "Researcher check" }], timestamp: 2000 } as unknown as AgentMessage,
    {
      role: "assistant",
      content: [{ type: "text", text: "Researcher ready." }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2001,
    } as unknown as AgentMessage,
  ];

  const base = fakeBackend({
    sessions: [
      { path: pipFile, id: "pip", name: "Pip", firstMessage: "Kick off the worker", messageCount: 2, created: now - 60_000, modified: now - 60_000, agentId: "claude" },
      { path: researcherFile, id: "res", name: "Researcher", firstMessage: "Researcher check", messageCount: 2, created: now - 30_000, modified: now - 30_000, agentId: "claude" },
    ],
    daemonSessions: [
      {
        id: "s_pip",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: "/Users/pip/.pipi/persona",
        file: pipFile,
        agentId: "claude",
        agentName: "Claude Code",
        driver: "claude",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: now - 60_000,
        lastActive: now - 10_000,
      },
      {
        id: "s_researcher",
        title: "Researcher",
        titleLocked: true,
        persona: true,
        personaId: "researcher",
        cwd: "/Users/pip/.pipi/personas/researcher",
        file: researcherFile,
        agentId: "claude",
        agentName: "Claude Code",
        driver: "claude",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: now - 30_000,
        lastActive: now - 5_000,
      },
    ],
    historyWatermark: true,
    startDelay: 120,
    snapshotDelay: 60,
  });

  const wrappedConnect = base.connectDaemon!;
  base.connectDaemon = async (callbacks) => {
    const client = await wrappedConnect(callbacks);
    const wrappedAttach = client.attach.bind(client);
    client.attach = async (spec) => {
      const attached = await wrappedAttach(spec);
      const custom = attached.session.id === "s_pip" ? pipMessages : attached.session.id === "s_researcher" ? researcherMessages : undefined;
      if (custom) {
        const origOnStdout = attached.transport.onStdout.bind(attached.transport);
        attached.transport.onStdout = (handler) =>
          origOnStdout((chunk) => {
            const rewritten = chunk
              .split("\n")
              .map((line) => {
                if (!line) return line;
                try {
                  const rec = JSON.parse(line) as { type?: string; command?: string; data?: { messages?: unknown[] } };
                  if (rec.type === "response" && rec.command === "get_messages" && rec.data) {
                    rec.data.messages = custom;
                    return JSON.stringify(rec);
                  }
                } catch {}
                return line;
              })
              .join("\n");
            handler(rewritten);
          });
      }
      return attached;
    };
    return client;
  };
  base.readSessionSnapshot = async (path) => {
    if (path === pipFile) return { kind: "external", agentId: "claude", driver: "claude", messages: pipMessages };
    if (path === researcherFile) return { kind: "external", agentId: "claude", driver: "claude", messages: researcherMessages };
    return undefined;
  };

  useBackend(base);
  await boot();

  await new Promise<void>((resolve) => {
    openDaemonSession("s_pip");
    const check = setInterval(() => {
      if (transcriptRows().some((r) => r.kind === "text" && r.text.includes("Started background worker."))) {
        clearInterval(check);
        resolve();
      }
    }, 10);
  });
  const keyPip = conversationKey();
  expect(transcriptRows().some((r) => r.kind === "tool" && r.background === true && r.status === "running")).toBe(true);

  await new Promise<void>((resolve) => {
    openDaemonSession("s_researcher");
    const check = setInterval(() => {
      if (transcriptRows().some((r) => r.kind === "text" && r.text.includes("Researcher ready."))) {
        clearInterval(check);
        resolve();
      }
    }, 10);
  });
  expect(visitedTranscriptCacheStats().byFile).toBeGreaterThanOrEqual(1);

  // Also ensure a background workspace session list refresh does not evict Pip's visited transcript.
  await refreshSessions("/Users/pip/.pipi/persona");
  expect(visitedTranscriptCacheStats().byFile).toBeGreaterThanOrEqual(1);

  let watching = true;
  let sawSnapPending = false;
  effect(() => {
    if (watching && isSnapshotPending()) sawSnapPending = true;
  });

  try {
    openDaemonSession("s_pip");
    // Frame 0 synchronously hits `visited`: keeps exact conversationKey and shows Pip immediately without snapPending.
    expect(isSnapshotPending()).toBe(false);
    expect(conversationKey()).toBe(keyPip);
    expect(transcriptRows().some((r) => r.kind === "text" && r.text.includes("Started background worker."))).toBe(true);

    await new Promise((r) => setTimeout(r, 250));
    expect(sawSnapPending).toBe(false);
    expect(conversationKey()).toBe(keyPip);
  } finally {
    watching = false;
  }
});

test("cold switch into persona session with .pipi-edits.jsonl renders edited bubbles on landSnapshot without double-paint jump", async () => {
  const dir = tmpdir("cold-edits");
  await fs.mkdir(dir, { recursive: true });
  try {
    const pipFile = `${dir}/pip.pipi-agent.jsonl`;
    const header = { type: "pipi_external_session", version: 2, id: "p_edit_1", agentId: "claude", driver: "claude", cwd: dir };
    const u1 = { role: "user", content: [{ type: "text", text: "Coordinate two tasks" }], timestamp: 1000 };
    const a1 = {
      role: "assistant",
      content: [{ type: "text", text: "Original two-line summary.\n\nWait for workers." }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      stopReason: "stop",
      timestamp: 1001,
    };
    const uBg = {
      role: "user",
      content: [{ type: "text", text: '<pipi-message from="s_child" title="Worker" agent="Claude Code" status="idle">\nDone\n</pipi-message>' }],
      timestamp: 2000,
    };
    const aSilent = {
      role: "assistant",
      content: [{ type: "text", text: "[edited]" }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      stopReason: "stop",
      timestamp: 2001,
    };
    await fs.writeFile(
      pipFile,
      [header, ...[u1, a1, uBg, aSilent].map((message) => ({ type: "message", message }))].map((line) => JSON.stringify(line)).join("\n") + "\n",
    );

    const updatedText = "Edited paragraph 1.\n\nEdited paragraph 2.\n\nEdited paragraph 3.\n\nAll tasks settled cleanly.";
    const editEntry = {
      type: "message_edit",
      key: JSON.stringify([1001, "Original two-line summary.\n\nWait for workers."]),
      original: "Original two-line summary.\n\nWait for workers.",
      originalAt: 1001,
      content: updatedText,
      at: 2001,
      turnAt: 2000,
      userAt: 2000,
    };
    await fs.writeFile(`${pipFile}.pipi-edits.jsonl`, `${JSON.stringify(editEntry)}\n`);

    const daemonOverlaidMessages: AgentMessage[] = [
      u1 as unknown as AgentMessage,
      {
        ...a1,
        content: [{ type: "text", text: updatedText }],
        editKey: editEntry.key,
        versions: [
          { content: editEntry.original, at: 1001 },
          { content: updatedText, at: 2001 },
        ],
      } as unknown as AgentMessage,
      uBg as unknown as AgentMessage,
      { ...aSilent, content: [{ type: "text", text: "" }], silentEdit: true } as unknown as AgentMessage,
    ];

    const base = fakeBackend({
      daemonSessions: [
        {
          id: "s_pip_edit",
          title: "Pip",
          titleLocked: true,
          persona: true,
          personaId: "default",
          cwd: dir,
          file: pipFile,
          agentId: "claude",
          agentName: "Claude Code",
          driver: "claude",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: false,
          depth: 0,
          createdAt: 1000,
          lastActive: 2001,
        },
      ],
      startDelay: 180,
    });
    const origRead = base.readSessionSnapshot;
    base.readSessionSnapshot = async (path: string, options?: SessionSnapshotOptions) => {
      if (path === pipFile) {
        await new Promise((r) => setTimeout(r, 15));
        return readSessionSnapshot(path, { ...options, persona: true });
      }
      return origRead(path, options);
    };
    const wrappedConnect = base.connectDaemon!;
    base.connectDaemon = async (callbacks) => {
      const client = await wrappedConnect(callbacks);
      const wrappedAttach = client.attach.bind(client);
      client.attach = async (spec) => {
        const attached = await wrappedAttach(spec);
        if (attached.session.id === "s_pip_edit") {
          const origOnStdout = attached.transport.onStdout.bind(attached.transport);
          attached.transport.onStdout = (handler) =>
            origOnStdout((chunk) => {
              const rewritten = chunk
                .split("\n")
                .map((line) => {
                  if (!line) return line;
                  try {
                    const rec = JSON.parse(line) as { type?: string; command?: string; data?: { messages?: unknown[] } };
                    if (rec.type === "response" && rec.command === "get_messages" && rec.data) {
                      rec.data.messages = daemonOverlaidMessages;
                      return JSON.stringify(rec);
                    }
                  } catch {}
                  return line;
                })
                .join("\n");
              handler(rewritten);
            });
        }
        return attached;
      };
      return client;
    };

    useBackend(base);
    await boot();

    let watching = true;
    const rowStates: Array<readonly Row[]> = [];
    effect(() => {
      if (!watching) return;
      const r = transcriptRows();
      if (r.some((row) => row.kind === "user" && row.text.includes("Coordinate two tasks"))) {
        rowStates.push(r);
      }
    });

    try {
      openDaemonSession("s_pip_edit");
      await new Promise((r) => setTimeout(r, 320));
    } finally {
      watching = false;
    }

    expect(rowStates.length).toBeGreaterThanOrEqual(1);
    const snapRows = rowStates[0];
    const snapTexts = snapRows.filter((r): r is Extract<Row, { kind: "text" }> => r.kind === "text");
    expect(snapTexts.some((r) => r.text.includes("All tasks settled cleanly."))).toBe(true);
    expect(snapTexts.some((r) => r.text.includes("Original two-line summary"))).toBe(false);
    expect(snapTexts.some((r) => r.text.includes("[edited]"))).toBe(false);
    expect(snapTexts.find((r) => r.versions)?.versions?.length).toBe(2);

    const finalRows = rowStates[rowStates.length - 1];
    expect(sameVisualRows(finalRows, snapRows)).toBe(true);
  } finally {
    await removeTree(dir);
  }
});

test("large persona file tail snapshot and hydrateEarlierRows both preserve .pipi-edits.jsonl overlays", async () => {
  const dir = tmpdir("large-tail-edits");
  await fs.mkdir(dir, { recursive: true });
  try {
    const pipFile = `${dir}/large.pipi-agent.jsonl`;
    const header = { type: "pipi_external_session", version: 2, id: "p_large", agentId: "claude", driver: "claude", cwd: dir };
    const entries: string[] = [JSON.stringify(header)];
    const edits: unknown[] = [];

    // Turn 0 (older batch, far before the 256KB tail) with an edit
    const oldUser = { role: "user", content: [{ type: "text", text: "Older edited question" }], timestamp: 100 };
    const oldAsst = {
      role: "assistant",
      content: [{ type: "text", text: "Older original answer." }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      stopReason: "stop",
      timestamp: 101,
    };
    entries.push(JSON.stringify({ type: "message", message: oldUser }), JSON.stringify({ type: "message", message: oldAsst }));
    edits.push({
      type: "message_edit",
      key: JSON.stringify([101, "Older original answer."]),
      original: "Older original answer.",
      originalAt: 101,
      content: "Older EDITED answer.",
      at: 105,
    });

    // Filler turns exceeding TAIL_SNAPSHOT_BYTES (256KB)
    const pad = "x".repeat(4000);
    for (let i = 1; i <= 75; i++) {
      entries.push(
        JSON.stringify({ role: "user", content: [{ type: "text", text: `Filler Q${i}` }], timestamp: 1000 + i * 2 } as unknown as never),
      );
      entries.pop();
      entries.push(
        JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: `Filler Q${i}` }], timestamp: 1000 + i * 2 } }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: `Filler A${i} ${pad}` }],
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            stopReason: "stop",
            timestamp: 1000 + i * 2 + 1,
          },
        }),
      );
    }

    // Latest turn in tail with an edit
    const lateUser = { role: "user", content: [{ type: "text", text: "Latest edited question" }], timestamp: 9000 };
    const lateAsst = {
      role: "assistant",
      content: [{ type: "text", text: "Latest original answer." }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      stopReason: "stop",
      timestamp: 9001,
    };
    entries.push(JSON.stringify({ type: "message", message: lateUser }), JSON.stringify({ type: "message", message: lateAsst }));
    edits.push({
      type: "message_edit",
      key: JSON.stringify([9001, "Latest original answer."]),
      original: "Latest original answer.",
      originalAt: 9001,
      content: "Latest EDITED answer.",
      at: 9005,
    });

    const rawFile = `${entries.join("\n")}\n`;
    await fs.writeFile(pipFile, rawFile);
    await fs.writeFile(`${pipFile}.pipi-edits.jsonl`, `${edits.map((e) => JSON.stringify(e)).join("\n")}\n`);

    const rawBytes = new TextEncoder().encode(rawFile);
    expect(rawBytes.length).toBeGreaterThan(256 * 1024);

    const base = fakeBackend({
      daemonSessions: [
        {
          id: "s_pip_large",
          title: "Pip",
          titleLocked: true,
          persona: true,
          personaId: "default",
          cwd: dir,
          file: pipFile,
          agentId: "claude",
          agentName: "Claude Code",
          driver: "claude",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: false,
          depth: 0,
          createdAt: 100,
          lastActive: 9005,
        },
      ],
      startDelay: 400,
    });

    const wrappedConnect = base.connectDaemon!;
    base.connectDaemon = async (callbacks) => {
      const client = await wrappedConnect(callbacks);
      client.readFileTail = async (filePath, maxBytes, endOffsetBytes) => {
        const content = await fs.readFile(filePath, "utf8");
        const buf = new TextEncoder().encode(content);
        const nl = buf.indexOf(10);
        const headLine = new TextDecoder().decode(buf.subarray(0, nl));
        const headEndBytes = nl + 1;
        const end = typeof endOffsetBytes === "number" ? Math.max(0, Math.min(endOffsetBytes, buf.length)) : buf.length;
        const tailBytes = Math.min(maxBytes ?? 256 * 1024, Math.max(0, end - headEndBytes));
        const tailOffsetBytes = end - tailBytes;
        const slice = buf.subarray(tailOffsetBytes, end);
        const startsAtLine = tailOffsetBytes === 0 || tailOffsetBytes === headEndBytes || buf[tailOffsetBytes - 1] === 10;
        const firstNl = slice.indexOf(10);
        const lineStartBytes = startsAtLine ? tailOffsetBytes : firstNl >= 0 ? tailOffsetBytes + firstNl + 1 : end;
        return {
          headLine,
          tailText: new TextDecoder().decode(slice),
          tailOffsetBytes,
          totalBytes: buf.length,
          endOffsetBytes: end,
          headEndBytes,
          lineStartBytes,
        };
      };
      return client;
    };

    useBackend(base);
    await boot();
    openDaemonSession("s_pip_large");

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (transcriptRows().some((r) => r.kind === "user" && r.text.includes("Latest edited question"))) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });

    expect(transcriptRows().some((r) => r.kind === "text" && r.text.includes("Latest EDITED answer."))).toBe(true);
    expect(transcriptRows().some((r) => r.kind === "text" && r.text.includes("Latest original answer."))).toBe(false);

    // Page back until Older edited question lands, verifying edit overlay on older turns.
    for (let page = 0; page < 10; page++) {
      if (transcriptRows().some((r) => r.kind === "user" && r.text.includes("Older edited question"))) break;
      const more = await hydrateEarlierRows(20);
      if (!more) break;
    }
    expect(transcriptRows().some((r) => r.kind === "text" && r.text.includes("Older EDITED answer."))).toBe(true);
    expect(transcriptRows().some((r) => r.kind === "text" && r.text.includes("Older original answer."))).toBe(false);
  } finally {
    await removeTree(dir);
  }
});

test("outgoing idle surface never flashes Stop during snapPending when switching to a persona with working children", async () => {
  const now = Date.now();
  const pipFile = "/sessions/pip-switch.pipi-agent.jsonl";
  const researcherFile = "/sessions/researcher-switch.pipi-agent.jsonl";
  useBackend(
    fakeBackend({
      sessions: [
        { path: pipFile, id: "pip-switch", name: "Pip check", firstMessage: "Pip check", messageCount: 2, created: now - 60_000, modified: now - 60_000, agentId: "pi" },
        { path: researcherFile, id: "researcher-switch", name: "Researcher check", firstMessage: "Researcher check", messageCount: 2, created: now - 30_000, modified: now - 30_000, agentId: "pi" },
      ],
      daemonSessions: [
        {
          id: "s_researcher",
          title: "Researcher",
          titleLocked: true,
          persona: true,
          personaId: "researcher",
          cwd: "/Users/pip/.pipi/personas/researcher",
          file: researcherFile,
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: true,
          depth: 0,
          createdAt: now - 60_000,
          lastActive: now - 10_000,
        },
        {
          id: "s_pip",
          title: "Pip",
          titleLocked: true,
          persona: true,
          personaId: "default",
          cwd: "/Users/pip/.pipi/persona",
          file: pipFile,
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: true,
          depth: 0,
          createdAt: now - 90_000,
          lastActive: now - 5_000,
        },
        {
          id: "s_pip_child",
          title: "Child task",
          titleLocked: true,
          parentId: "s_pip",
          cwd: "/Users/pip/code/pipi",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "working",
          unread: false,
          loaded: true,
          depth: 1,
          createdAt: now - 30_000,
          lastActive: now - 1_000,
        },
      ],
      distinctHistories: true,
      startDelay: 800,
      snapshotDelay: 400,
    }),
  );
  await boot();

  const waitFor = async (condition: () => boolean, timeout = 4000) => {
    const started = Date.now();
    while (!condition()) {
      if (Date.now() - started > timeout) throw new Error("condition timeout");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  openDaemonSession("s_researcher");
  await waitFor(() => transcriptRows().some((row) => row.kind === "user" && row.text.includes("Researcher check")));
  expect(canStop()).toBe(false);

  openDaemonSession("s_pip");
  await waitFor(() => isSnapshotPending(), 500);
  let heldFrames = 0;
  let flashedStop = false;
  for (let frame = 0; frame < 30 && isSnapshotPending(); frame++) {
    heldFrames++;
    if (!transcriptRows().some((row) => row.kind === "user" && row.text.includes("Researcher check"))) {
      throw new Error("outgoing Researcher surface disappeared during snapPending");
    }
    if (canStop()) flashedStop = true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  expect(heldFrames).toBeGreaterThanOrEqual(5);
  expect(flashedStop).toBe(false);
  await waitFor(() => transcriptRows().some((row) => row.kind === "user" && row.text.includes("Pip check")));
  expect(canStop()).toBe(true);
}, 30000);

test("in-place sidebar session switch keeps the SessionPill mounted and fully visible", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "pipi.prefs.v1": "{}",
      "harness.then": "1500:/sessions/two.jsonl;6000:/sessions/four.jsonl",
    },
  });

  await app.waitUntil(() => app.accessibility("id:session-pill")?.label === "Refactor the transcript reducer", { timeout: 5000 });
  const before = app.layout("id:session-pill")!;
  expect(before).toBeTruthy();
  const centerBefore = before.x + before.width / 2;

  // Sample through the scripted in-place replacement. TopChrome owns one persistent
  // SessionPill now: it may retitle and resize around its center, but it must
  // neither unmount, blink, nor move its center or vertical position.
  let missing = 0;
  let dimmed = 0;
  let moved = 0;
  let landed = false;
  for (let step = 0; step < 320; step++) {
    await app.wait(16);
    const box = app.layout("id:session-pill");
    if (!box) {
      missing++;
      continue;
    }
    const opacity = app.viewStyle("id:session-pill")?.opacity;
    if (opacity !== undefined && opacity < 0.99) dimmed++;
    if (Math.abs(box.x + box.width / 2 - centerBefore) > 1 || Math.abs(box.y - before.y) > 1) moved++;
    if (app.accessibility("id:session-pill")?.label === "Release notes for 0.1") {
      landed = true;
      break;
    }
  }

  expect(missing).toBe(0);
  expect(dimmed).toBe(0);
  expect(moved).toBe(0);
  expect(landed).toBe(true);
  expect(app.count("id:session-pill")).toBe(1);
}, 120000);
