import fs from "fs/promises";
import os from "os";
import { effect } from "nsh";
import { expect, open, test } from "nsh/test";
import { fakeBackend } from "./dev/fake-pi";
import { countOpacityValleys, KEEP_ALIVE_PERSONA_LIMIT } from "./lib/session-switch";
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

type PersonaHeaderProbe = { mounts: number; unmounts: number; viewMounts: number; viewUnmounts: number; active: number };
type MotionSample = { t: number; id: string; v: Record<string, number> };

function makePersonaFixture(index: number, opts: { withFile?: boolean; status?: "idle" | "working"; agentId?: string } = {}) {
  const now = Date.now();
  const id = `s_p${index}`;
  const personaId = `p${index}`;
  const title = `Agent ${index}`;
  const file = opts.withFile === false ? undefined : `/sessions/persona-${index}.pipi-agent.jsonl`;
  const agentId = opts.agentId ?? "pi";
  return {
    daemon: {
      id,
      title,
      titleLocked: true,
      persona: true,
      personaId,
      cwd: `/Users/pip/.pipi/personas/${personaId}`,
      ...(file ? { file } : {}),
      agentId,
      agentName: agentId === "claude" ? "Claude Code" : "Pi",
      driver: agentId === "claude" ? "claude" : "pi",
      runtimeMode: "full-access" as const,
      status: opts.status ?? ("idle" as const),
      unread: false,
      loaded: true,
      depth: 0,
      createdAt: now - (20 - index) * 60_000,
      lastActive: now - (20 - index) * 10_000,
    },
    session: file
      ? {
          path: file,
          id: personaId,
          name: `Persona ${index} topic`,
          firstMessage: `Persona ${index} topic`,
          messageCount: 2,
          created: now - (20 - index) * 60_000,
          modified: now - (20 - index) * 10_000,
          agentId,
        }
      : undefined,
  };
}

function readHeaderProbe(app: Awaited<ReturnType<typeof open>>): PersonaHeaderProbe {
  return JSON.parse(app.storage()["harness.personaHeaderProbe"] ?? '{"mounts":0,"unmounts":0,"viewMounts":0,"viewUnmounts":0,"active":0}') as PersonaHeaderProbe;
}

test("Super Agent warm & hot switches keep PersonaHeader mount count at 1, TopChrome rock-solid, composer docked, and canvas flicker-free", async () => {
  const a = makePersonaFixture(1);
  const b = makePersonaFixture(2);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.startDelay": "260",
      "harness.snapshotDelay": "35",
      "harness.trace": "3400:3500",
      "harness.traceFilter": "^chat-pane$",
      "harness.sessions": JSON.stringify([a.session!, b.session!]),
      "harness.daemonSessions": JSON.stringify([a.daemon, b.daemon]),
      // Boot -> settle on Agent 1 at 1500ms -> warm cold switch to Agent 2 at 3500ms -> hot switch back to Agent 1 at 5200ms.
      "harness.then": "1500:daemon:s_p1;3500:daemon:s_p2;5200:daemon:s_p1",
    },
  });

  await app.waitUntil(
    () => app.count("id:persona-header") === 1 && app.count("label:Conversation >> text:Persona 1 topic") > 0,
    { timeout: 10_000 },
  );
  await app.wait(400);

  const probeBefore = readHeaderProbe(app);
  expect(probeBefore.active).toBe(1);
  const splitBoxBefore = app.layout("id:top-chrome-split")!;
  const infoBoxBefore = app.layout("id:top-chrome-persona-panel")!;
  expect(splitBoxBefore).toBeTruthy();
  expect(infoBoxBefore).toBeTruthy();

  let headerMissing = 0;
  let heroFlashes = 0;
  let blankCanvasFrames = 0;
  let crossPersonaMismatches = 0;
  let chromeJumps = 0;
  let sawAgent2 = false;
  let sawReturnAgent1 = false;

  for (let elapsed = 0; elapsed < 4200; elapsed += 16) {
    await app.wait(16);
    if (app.count("id:persona-header") !== 1) headerMissing++;
    if (app.count("id:composer-hero") > 0 || app.count("id:composer-docked") !== 1) heroFlashes++;

    const splitNow = app.layout("id:top-chrome-split");
    const infoNow = app.layout("id:top-chrome-persona-panel");
    const splitOp = app.viewStyle("id:top-chrome-split")?.opacity;
    const infoOp = app.viewStyle("id:top-chrome-persona-panel")?.opacity;
    if (
      !splitNow ||
      !infoNow ||
      Math.abs(splitNow.x - splitBoxBefore.x) > 0.5 ||
      Math.abs(splitNow.y - splitBoxBefore.y) > 0.5 ||
      Math.abs(infoNow.x - infoBoxBefore.x) > 0.5 ||
      Math.abs(infoNow.y - infoBoxBefore.y) > 0.5 ||
      (splitOp !== undefined && splitOp < 0.99) ||
      (infoOp !== undefined && infoOp < 0.99)
    ) {
      chromeJumps++;
    }

    const hasA = app.count("label:Conversation >> text:Persona 1 topic") > 0;
    const hasB = app.count("label:Conversation >> text:Persona 2 topic") > 0;
    if (!hasA && !hasB) blankCanvasFrames++;
    if (hasA && hasB) crossPersonaMismatches++;

    const headerSaysA = app.count("id:persona-header-name >> text:Agent 1") > 0;
    const headerSaysB = app.count("id:persona-header-name >> text:Agent 2") > 0;
    const placeholderA = app.shows("text:Message Agent 1…");
    const placeholderB = app.shows("text:Message Agent 2…");
    if (hasA && (headerSaysB || placeholderB)) crossPersonaMismatches++;
    if (hasB && (headerSaysA || placeholderA)) crossPersonaMismatches++;

    if (hasB && headerSaysB && placeholderB) sawAgent2 = true;
    if (sawAgent2 && hasA && headerSaysA && placeholderA) sawReturnAgent1 = true;
  }

  const probeAfter = readHeaderProbe(app);
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10_000 });
  const paneSamples = (JSON.parse(app.storage()["harness.traceOut"]!) as MotionSample[])
    .filter((sample) => sample.id === "chat-pane")
    .map((sample) => sample.v.opacity);

  expect(sawAgent2).toBe(true);
  expect(sawReturnAgent1).toBe(true);
  expect(headerMissing).toBe(0);
  expect(probeAfter.mounts - probeBefore.mounts).toBe(0);
  expect(probeAfter.unmounts - probeBefore.unmounts).toBe(0);
  expect(probeAfter.viewUnmounts - probeBefore.viewUnmounts).toBe(0);
  expect(heroFlashes).toBe(0);
  expect(blankCanvasFrames).toBe(0);
  expect(crossPersonaMismatches).toBe(0);
  expect(chromeJumps).toBe(0);
  expect(paneSamples.length).toBeGreaterThan(20);
  expect(Math.min(...paneSamples)).toBeGreaterThanOrEqual(0.99);
  expect(countOpacityValleys(paneSamples)).toBe(0);
}, 120000);

test("slow Super Agent switch (>250ms) produces a single monotonic curtain valley without double-flash or PersonaHeader unmount", async () => {
  const a = makePersonaFixture(1);
  const b = makePersonaFixture(2);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.startDelay": "900",
      "harness.snapshotDelay": "550",
      "harness.trace": "3400:2200",
      "harness.traceFilter": "^chat-pane$",
      "harness.sessions": JSON.stringify([a.session!, b.session!]),
      "harness.daemonSessions": JSON.stringify([a.daemon, b.daemon]),
      "harness.then": "1200:daemon:s_p1;3500:daemon:s_p2",
    },
  });

  await app.waitUntil(
    () => app.count("id:persona-header") === 1 && app.count("label:Conversation >> text:Persona 1 topic") > 0,
    { timeout: 10_000 },
  );
  await app.wait(400);
  const probeBefore = readHeaderProbe(app);

  let headerMissing = 0;
  let heroFlashes = 0;
  let landedB = false;
  for (let elapsed = 0; elapsed < 2600; elapsed += 16) {
    await app.wait(16);
    if (app.count("id:persona-header") !== 1) headerMissing++;
    if (app.count("id:composer-hero") > 0 || app.count("id:composer-docked") !== 1) heroFlashes++;
    if (app.count("label:Conversation >> text:Persona 2 topic") > 0 && app.count("id:persona-header-name >> text:Agent 2") > 0) {
      landedB = true;
    }
  }

  const probeAfter = readHeaderProbe(app);
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10_000 });
  const paneSamples = (JSON.parse(app.storage()["harness.traceOut"]!) as MotionSample[])
    .filter((sample) => sample.id === "chat-pane")
    .map((sample) => sample.v.opacity);

  expect(landedB).toBe(true);
  expect(headerMissing).toBe(0);
  expect(probeAfter.mounts - probeBefore.mounts).toBe(0);
  expect(probeAfter.unmounts - probeBefore.unmounts).toBe(0);
  expect(heroFlashes).toBe(0);
  expect(paneSamples.length).toBeGreaterThan(20);
  expect(Math.min(...paneSamples)).toBeLessThan(0.2);
  expect(paneSamples.at(-1)).toBeGreaterThanOrEqual(0.99);
  expect(countOpacityValleys(paneSamples)).toBe(1);
}, 120000);

test("hot persona pool retains 6 Super Agents at 0ms, evicts on 7th, and re-settles cleanly after window resize", async () => {
  const fixtures = Array.from({ length: KEEP_ALIVE_PERSONA_LIMIT + 1 }, (_, i) => makePersonaFixture(i + 1));
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.resizeDebug": "1",
      "harness.startDelay": "80",
      "harness.sessions": JSON.stringify(fixtures.map((f) => f.session!)),
      "harness.daemonSessions": JSON.stringify(fixtures.map((f) => f.daemon)),
    },
  });
  await app.waitFor("text:What are we building?");

  // Open 6 Super Agents — all 6 remain in the hot Keep-Alive pool.
  for (let i = 0; i < KEEP_ALIVE_PERSONA_LIMIT; i++) {
    await app.press(`id:sidebar-persona-p${i + 1}`);
    await app.waitFor(`label:Conversation >> text:Persona ${i + 1} topic`);
    await app.wait(60);
  }
  const parkingAt6 = Object.values(JSON.parse(app.storage()["harness.surfaceParking"] ?? "{}") as Record<string, { live: boolean; hidden: boolean }>);
  expect(parkingAt6.length).toBe(KEEP_ALIVE_PERSONA_LIMIT);
  expect(parkingAt6.filter((p) => p.live).length).toBe(1);
  expect(parkingAt6.filter((p) => p.hidden).length).toBe(KEEP_ALIVE_PERSONA_LIMIT - 1);

  // Returning to Agent 1 hits the hot pool immediately without losing PersonaHeader.
  const probeBeforeHot = readHeaderProbe(app);
  await app.press("id:sidebar-persona-p1");
  expect(app.count("label:Conversation >> text:Persona 1 topic")).toBeGreaterThan(0);
  expect(app.count("id:persona-header-name >> text:Agent 1")).toBe(1);
  expect(readHeaderProbe(app).unmounts - probeBeforeHot.unmounts).toBe(0);

  // Resize window while Agent 2 is parked, then switch back to Agent 2: zero blank frame, zero unmount, geometry matches new viewport.
  await app.setViewport(920, 720);
  await app.wait(80);
  const probeBeforeResizeReturn = readHeaderProbe(app);
  await app.press("id:sidebar-persona-p2");
  await app.waitFor("label:Conversation >> text:Persona 2 topic");
  expect(readHeaderProbe(app).unmounts - probeBeforeResizeReturn.unmounts).toBe(0);
  expect(app.count("id:persona-header")).toBe(1);
  expect(app.count("id:composer-docked")).toBe(1);

  // Opening 7th Super Agent stays strictly bounded at KEEP_ALIVE_PERSONA_LIMIT (6).
  await app.press(`id:sidebar-persona-p${KEEP_ALIVE_PERSONA_LIMIT + 1}`);
  await app.waitFor(`label:Conversation >> text:Persona ${KEEP_ALIVE_PERSONA_LIMIT + 1} topic`);
  await app.wait(80);
  const parkingAt7 = Object.values(JSON.parse(app.storage()["harness.surfaceParking"] ?? "{}") as Record<string, { live: boolean; hidden: boolean }>);
  expect(parkingAt7.length).toBe(KEEP_ALIVE_PERSONA_LIMIT);
}, 120000);

test("boundary switches: populated Persona <-> empty Welcome, Persona <-> Coding, wallpaper, per-session drafts, and rapid A->B->C preemption", async () => {
  const a = makePersonaFixture(1);
  const b = makePersonaFixture(2);
  const c = makePersonaFixture(3);
  const emptyPersona = makePersonaFixture(4, { withFile: false });
  const codingSessions = [
    { path: "/sessions/code-1.jsonl", id: "c1", name: "Coding Alpha", firstMessage: "Coding Alpha", messageCount: 2, created: Date.now() - 40_000, modified: Date.now() - 40_000 },
  ];
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.wallpaper": "{}",
      "harness.startDelay": "220",
      "harness.snapshotDelay": "30",
      "harness.sessions": JSON.stringify([...codingSessions, a.session!, b.session!, c.session!]),
      "harness.daemonSessions": JSON.stringify([a.daemon, b.daemon, c.daemon, emptyPersona.daemon]),
    },
  });
  await app.waitFor("text:What are we building?");

  // 1) Per-session drafts across Super Agent 1 <-> Super Agent 2 (with wallpaper active).
  await app.press("id:sidebar-persona-p1");
  await app.waitFor("label:Conversation >> text:Persona 1 topic");
  await app.type("label:Message", "draft for agent 1");
  expect(app.value("label:Message")).toBe("draft for agent 1");

  const probeBeforeDraftSwitch = readHeaderProbe(app);
  await app.press("id:sidebar-persona-p2");
  await app.waitFor("label:Conversation >> text:Persona 2 topic");
  expect(app.value("label:Message") ?? "").toBe("");
  expect(readHeaderProbe(app).unmounts - probeBeforeDraftSwitch.unmounts).toBe(0);
  await app.type("label:Message", "draft for agent 2");

  await app.press("id:sidebar-persona-p1");
  await app.waitFor("label:Conversation >> text:Persona 1 topic");
  expect(app.value("label:Message")).toBe("draft for agent 1");
  await app.press("id:sidebar-persona-p2");
  await app.waitFor("label:Conversation >> text:Persona 2 topic");
  expect(app.value("label:Message")).toBe("draft for agent 2");

  // 2) Populated Super Agent -> Brand New Empty Super Agent (Welcome): collapses capsule once & enters hero cleanly.
  await app.press("id:sidebar-persona-p4");
  await app.waitFor("text:Hey, I'm Agent 4.");
  expect(app.count("id:persona-header")).toBe(0);
  expect(app.count("id:composer-hero")).toBe(1);
  expect(app.count("id:persona-welcome-avatar")).toBe(1);

  // 3) Empty Welcome -> Cold Populated Super Agent 3: never flashes "Hey, I'm Agent 3." welcome hero before transcript lands.
  await app.press("id:sidebar-persona-p3");
  let flashedWelcome3 = false;
  for (let elapsed = 0; elapsed < 500; elapsed += 16) {
    if (app.texts().includes("Hey, I'm Agent 3.")) flashedWelcome3 = true;
    if (app.count("label:Conversation >> text:Persona 3 topic") > 0) break;
    await app.wait(16);
  }
  expect(flashedWelcome3).toBe(false);
  expect(app.count("label:Conversation >> text:Persona 3 topic")).toBeGreaterThan(0);
  expect(app.count("id:persona-header-name >> text:Agent 3")).toBe(1);
  expect(app.count("id:composer-docked")).toBe(1);

  // 4) Super Agent <-> Coding Session: single clean chrome swap (never overlapping PersonaHeader + SessionPill, never neither).
  const splitBoxBefore = app.layout("id:top-chrome-split")!;
  await app.press("id:sidebar-recents >> text:Coding Alpha");
  let overlapOrGap = 0;
  let splitMoved = 0;
  for (let elapsed = 0; elapsed < 500; elapsed += 16) {
    const hasPersonaHeader = app.count("id:persona-header") > 0;
    const hasSessionPill = app.count("id:session-pill") > 0;
    if (hasPersonaHeader === hasSessionPill) overlapOrGap++;
    const box = app.layout("id:top-chrome-split");
    if (!box || Math.abs(box.x - splitBoxBefore.x) > 0.5 || Math.abs(box.y - splitBoxBefore.y) > 0.5) splitMoved++;
    if (app.count("label:Conversation >> text:Coding Alpha") > 0 && hasSessionPill) break;
    await app.wait(16);
  }
  expect(overlapOrGap).toBe(0);
  expect(splitMoved).toBe(0);
  expect(app.count("id:session-pill")).toBe(1);
  expect(app.count("id:composer-docked")).toBe(1);
}, 120000);

test("mid-dim arrival (310ms) and rapid A->B->C UI multi-click never double-flash, unmount PersonaHeader, or leak intermediate target", async () => {
  const a = makePersonaFixture(1);
  const b = makePersonaFixture(2);
  const c = makePersonaFixture(3);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.startDelay": "700",
      "harness.snapshotDelay": "310",
      "harness.trace": "3400:2600",
      "harness.traceFilter": "^chat-pane$",
      "harness.sessions": JSON.stringify([a.session!, b.session!, c.session!]),
      "harness.daemonSessions": JSON.stringify([a.daemon, b.daemon, c.daemon]),
      // Settle on Agent 1 -> at 3500ms click Agent 2 -> 60ms later (at 3560ms, before B loads) click Agent 3.
      // Agent 3's snapshot arrives at 3560 + 310 = 3870ms, right mid-dim (250..370ms after 3560ms)!
      "harness.then": "1200:daemon:s_p1;3500:daemon:s_p2;3560:daemon:s_p3",
    },
  });

  await app.waitUntil(
    () => app.count("id:persona-header") === 1 && app.count("label:Conversation >> text:Persona 1 topic") > 0,
    { timeout: 10_000 },
  );
  await app.wait(400);
  const probeBefore = readHeaderProbe(app);

  let headerMissing = 0;
  let heroFlashes = 0;
  let leakedB = false;
  let landedC = false;
  for (let elapsed = 0; elapsed < 2600; elapsed += 16) {
    await app.wait(16);
    if (app.count("id:persona-header") !== 1) headerMissing++;
    if (app.count("id:composer-hero") > 0 || app.count("id:composer-docked") !== 1) heroFlashes++;
    if (app.count("label:Conversation >> text:Persona 2 topic") > 0) leakedB = true;
    if (
      app.count("label:Conversation >> text:Persona 3 topic") > 0 &&
      app.count("id:persona-header-name >> text:Agent 3") > 0 &&
      app.shows("text:Message Agent 3…")
    ) {
      landedC = true;
    }
  }

  const probeAfter = readHeaderProbe(app);
  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10_000 });
  const paneSamples = (JSON.parse(app.storage()["harness.traceOut"]!) as MotionSample[])
    .filter((sample) => sample.id === "chat-pane")
    .map((sample) => sample.v.opacity);

  expect(landedC).toBe(true);
  expect(leakedB).toBe(false);
  expect(headerMissing).toBe(0);
  expect(probeAfter.mounts - probeBefore.mounts).toBe(0);
  expect(probeAfter.unmounts - probeBefore.unmounts).toBe(0);
  expect(heroFlashes).toBe(0);
  expect(paneSamples.length).toBeGreaterThan(20);
  expect(paneSamples.at(-1)).toBeGreaterThanOrEqual(0.99);
  expect(countOpacityValleys(paneSamples)).toBeLessThanOrEqual(1);
}, 120000);

test("SplitPane switching between Super Agents keeps chrome mounted and never flashes Welcome hero while loading", async () => {
  const a = makePersonaFixture(1);
  const b = makePersonaFixture(2);
  const app = await open("./Harness.tsx", {
    width: 1280,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.startDelay": "200",
      "harness.sessions": JSON.stringify([a.session!, b.session!]),
      "harness.daemonSessions": JSON.stringify([a.daemon, b.daemon]),
    },
  });
  await app.waitFor("text:What are we building?");

  await app.rightClick("id:sidebar-persona-p1");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane >> text:Persona 1 topic");
  expect(app.count("id:split-pane >> id:persona-header")).toBe(1);

  // Switch split pane to cold Agent 2: must NEVER flash "Hey, I'm Agent 2." Welcome hero while Agent 2 loads.
  await app.rightClick("id:sidebar-persona-p2");
  await app.chooseMenuItem("Split Right");
  let flashedWelcome = false;
  let missingSplitChrome = 0;
  for (let elapsed = 0; elapsed < 600; elapsed += 16) {
    if (app.count("id:split-pane >> id:split-persona-welcome-avatar") > 0 || app.texts().includes("Hey, I'm Agent 2.")) {
      flashedWelcome = true;
    }
    if (app.count("id:split-top-chrome") !== 1) missingSplitChrome++;
    if (app.count("id:split-pane >> text:Persona 2 topic") > 0) break;
    await app.wait(16);
  }
  expect(flashedWelcome).toBe(false);
  expect(missingSplitChrome).toBe(0);
  expect(app.count("id:split-pane >> text:Persona 2 topic")).toBeGreaterThan(0);
  expect(app.count("id:split-pane >> id:persona-header")).toBe(1);
}, 120000);

