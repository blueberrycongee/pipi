import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATHS_URL = `file://${path.join(__dirname, "env-paths.mjs")}`;
const SYNC_LOG_URL = `file://${path.join(__dirname, "sync-log.mjs")}`;
const EXTERNAL_AGENT_URL = `file://${path.join(__dirname, "external-agent.mjs")}`;
const SESSION_INDEX_URL = `file://${path.join(__dirname, "session-index.mjs")}`;

function runGcProbe(script, env = {}) {
  const res = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 30_000,
  });
  assert.equal(res.status, 0, `GC probe failed (status=${res.status}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const lines = res.stdout.trim().split("\n").filter(Boolean);
  return JSON.parse(lines.at(-1));
}

test("detachString / truncateUtf8 + SyncLog releases 15 x 12MB parent strings under GC (< 15 MB delta)", () => {
  const result = runGcProbe(`
    import { detachString } from ${JSON.stringify(ENV_PATHS_URL)};
    import { SyncLog } from ${JSON.stringify(SYNC_LOG_URL)};

    function truncateUtf8(text, maxBytes) {
      if (typeof text !== "string" || !text) return { text: text ?? "", truncated: false };
      if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
      const suffix = "\\n… [truncated]";
      const target = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
      let lo = 0;
      let hi = text.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (Buffer.byteLength(text.slice(0, mid), "utf8") <= target) lo = mid;
        else hi = mid - 1;
      }
      if (lo > 0 && lo < text.length) {
        const code = text.charCodeAt(lo - 1);
        if (code >= 0xd800 && code <= 0xdbff) lo--;
      }
      return { text: detachString(text.slice(0, lo)) + suffix, truncated: true };
    }

    const syncLog = new SyncLog({ capacity: 64 });
    const liveReplay = [];

    function ingestOversizedChunk(i) {
      const payload = "A".repeat(12 * 1024 * 1024 - 64) + String(i).padStart(16, "0");
      const shortLine = '{"type":"message_update","seq":' + i + '}';
      const chunk = payload + "\\n" + shortLine + "\\n";
      const firstNl = chunk.indexOf("\\n");
      const bigLine = chunk.slice(0, firstNl);
      const secondNl = chunk.indexOf("\\n", firstNl + 1);
      const smallLine = chunk.slice(firstNl + 1, secondNl);

      const preview = truncateUtf8(bigLine, 4096);
      syncLog.append("out", { sessionId: "s1", truncated: preview.truncated, preview: preview.text });
      syncLog.append("out", { sessionId: "s1", line: detachString(smallLine) });
      liveReplay.push(detachString(smallLine));
    }

    global.gc();
    global.gc();
    const baseHeap = process.memoryUsage().heapUsed;

    for (let i = 0; i < 15; i++) ingestOversizedChunk(i);

    global.gc();
    global.gc();
    const afterHeap = process.memoryUsage().heapUsed;

    console.log(JSON.stringify({
      events: syncLog.events.length,
      replayCount: liveReplay.length,
      deltaBytes: afterHeap - baseHeap,
      deltaMB: Number(((afterHeap - baseHeap) / (1024 * 1024)).toFixed(2)),
    }));
  `);

  assert.equal(result.events, 30);
  assert.equal(result.replayCount, 15);
  assert.ok(result.deltaMB < 15, `expected heapUsed delta < 15 MB after 15 x 12MB chunks, got ${result.deltaMB} MB`);
});

test("outBuf / detachRemainder from 15 x 10MB chunks releases parent chunks completely under GC", () => {
  const result = runGcProbe(`
    import { detachRemainder, detachSlice } from ${JSON.stringify(ENV_PATHS_URL)};

    const remainders = [];
    const slices = [];

    function pushChunk(i) {
      const big = "B".repeat(10 * 1024 * 1024) + "\\n" + "tail-" + String(i).padStart(48, "0");
      const nl = big.indexOf("\\n");
      remainders.push(detachRemainder(big, nl + 1));
      slices.push(detachSlice(big, 0, 120));
    }

    // Small strings (< 4096) keep exact content without error
    const small = "hello\\nworld";
    const smallRem = detachRemainder(small, 6);
    const smallSlice = detachSlice(small, 0, 5);

    global.gc();
    global.gc();
    const baseHeap = process.memoryUsage().heapUsed;

    for (let i = 0; i < 15; i++) pushChunk(i);

    global.gc();
    global.gc();
    const afterHeap = process.memoryUsage().heapUsed;

    console.log(JSON.stringify({
      smallRem,
      smallSlice,
      remainders: remainders.length,
      sampleRem: remainders[0].slice(0, 12),
      sampleSliceLen: slices[0].length,
      deltaMB: Number(((afterHeap - baseHeap) / (1024 * 1024)).toFixed(2)),
    }));
  `);

  assert.equal(result.smallRem, "world");
  assert.equal(result.smallSlice, "hello");
  assert.equal(result.remainders, 15);
  assert.equal(result.sampleRem, "tail-0000000");
  assert.equal(result.sampleSliceLen, 120);
  assert.ok(result.deltaMB < 10, `expected heapUsed delta < 10 MB after 15 x 10MB remainders, got ${result.deltaMB} MB`);
});

test("external-agent.mjs trims 10 x 8MB tool outputs and oversized toolCall arguments without pinning parent strings", () => {
  const home = tempDir("pipi-sliced-ext-mem-");
  const sessionFile = path.join(home, "big-session.pipi-agent.jsonl");
  const now = Date.now();

  // Write a real 10 x 8MB toolResult + 1 x 4MB toolCall.arguments transcript to disk.
  const fd = fs.openSync(sessionFile, "w", 0o600);
  try {
    fs.writeSync(
      fd,
      `${JSON.stringify({
        type: "pipi_external_session",
        version: 2,
        id: "mem-gc-1",
        driver: "claude",
        agentId: "claude",
        cwd: home,
        created: now,
        modified: now,
      })}\n`,
    );
    fs.writeSync(
      fd,
      `${JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "inspect huge outputs" }], timestamp: now },
      })}\n`,
    );
    const bigWriteContent = "W".repeat(4 * 1024 * 1024);
    fs.writeSync(
      fd,
      `${JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "T".repeat(2 * 1024 * 1024) },
            { type: "toolCall", id: "call-big-write", name: "write", arguments: { path: "/tmp/out.txt", content: bigWriteContent } },
          ],
          timestamp: now + 1,
        },
      })}\n`,
    );
    for (let i = 0; i < 10; i++) {
      const payload = String.fromCharCode(65 + i).repeat(8 * 1024 * 1024);
      fs.writeSync(
        fd,
        `${JSON.stringify({
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: `tc-${i}`,
            toolName: "read",
            content: [{ type: "text", text: payload }],
            details: { raw: `raw-${i}-` + "D".repeat(256 * 1024) },
            isError: false,
            timestamp: now + 10 + i,
          },
        })}\n`,
      );
    }
  } finally {
    fs.closeSync(fd);
  }

  const result = runGcProbe(
    `
    import { createExternalAgentSession } from ${JSON.stringify(EXTERNAL_AGENT_URL)};

    const responses = new Map();
    const session = createExternalAgentSession(
      { cwd: ${JSON.stringify(home)}, agentId: "claude", driver: "claude", runtimeMode: "full-access" },
      {
        emit(record) {
          if (record.type === "response" && record.id && responses.has(record.id)) {
            const resolve = responses.get(record.id);
            responses.delete(record.id);
            resolve(record);
          }
        },
      },
    );

    const req = (id, payload) =>
      new Promise((resolve) => {
        responses.set(id, resolve);
        session.handleLine(JSON.stringify({ id, ...payload }));
      });

    global.gc();
    global.gc();
    const baseHeap = process.memoryUsage().heapUsed;

    const switched = await req("r1", { type: "switch_session", sessionPath: ${JSON.stringify(sessionFile)} });
    // Let deferred scheduleTrimPersistedMessages finish trimming every loaded message.
    await new Promise((r) => setTimeout(r, 250));

    global.gc();
    global.gc();
    const afterTrimHeap = process.memoryUsage().heapUsed;

    const snap = await req("r2", { type: "get_messages" });
    const msgs = snap.data.messages;
    const toolMsgs = msgs.filter((m) => m.role === "toolResult");
    const assistantMsg = msgs.find((m) => m.role === "assistant");
    const thinkingLen = assistantMsg?.content?.find((b) => b.type === "thinking")?.thinking?.length ?? 0;
    const toolCallArgLen = assistantMsg?.content?.find((b) => b.type === "toolCall")?.arguments?.content?.length ?? 0;
    const maxToolTextLen = Math.max(...toolMsgs.map((m) => m.content?.[0]?.text?.length ?? 0));
    const maxDetailsLen = Math.max(...toolMsgs.map((m) => m.details?.raw?.length ?? 0));

    // Structural rename triggers full rewrite: verify original disk payloads survive intact.
    await req("r3", { type: "set_session_name", name: "preserved-after-trim" });
    session.close();

    console.log(JSON.stringify({
      switchedOk: switched.success,
      toolCount: toolMsgs.length,
      maxToolTextLen,
      maxDetailsLen,
      thinkingLen,
      toolCallArgLen,
      deltaMB: Number(((afterTrimHeap - baseHeap) / (1024 * 1024)).toFixed(2)),
    }));
  `,
    { HOME: home, PIPI_HOME: path.join(home, ".pipi"), PI_CODING_AGENT_DIR: path.join(home, "agent") },
  );

  assert.equal(result.switchedOk, true);
  assert.equal(result.toolCount, 10);
  assert.ok(result.maxToolTextLen < 70_000, `expected trimmed tool text < 70 KB, got ${result.maxToolTextLen}`);
  assert.ok(result.maxDetailsLen < 70_000, `expected trimmed details < 70 KB, got ${result.maxDetailsLen}`);
  assert.ok(result.thinkingLen < 70_000, `expected trimmed thinking < 70 KB, got ${result.thinkingLen}`);
  assert.ok(result.toolCallArgLen < 70_000, `expected trimmed toolCall.arguments < 70 KB, got ${result.toolCallArgLen}`);
  // 10 x 8MB + 4MB + 2MB + 2.5MB (~88.5 MB of raw strings) must GC down to < 20 MB retained heap!
  assert.ok(result.deltaMB < 20, `expected heapUsed delta < 20 MB after trimming ~88 MB transcript, got ${result.deltaMB} MB`);

  // Verify full rewrite kept every byte of the original 8 MB tool outputs and 4 MB write argument on disk.
  const rewrittenStat = fs.statSync(sessionFile);
  assert.ok(rewrittenStat.size > 85 * 1024 * 1024, `expected full disk transcript > 85 MB after rename, got ${rewrittenStat.size}`);
});

test("session-index titleWords / clip helpers do not pin multi-MB user prompts in heap", () => {
  const result = runGcProbe(`
    import { titleWords } from ${JSON.stringify(SESSION_INDEX_URL)};
    import { detachSlice } from ${JSON.stringify(ENV_PATHS_URL)};

    const kept = [];
    function extract(i) {
      const huge = "Short task " + i + "\\n\\n<attachment path=\\"/tmp/f" + i + ".txt\\" />\\n\\n" + "Z".repeat(6 * 1024 * 1024);
      const cleaned = titleWords(huge);
      kept.push(detachSlice(cleaned, 0, 120));
    }

    global.gc();
    global.gc();
    const baseHeap = process.memoryUsage().heapUsed;

    for (let i = 0; i < 12; i++) extract(i);

    global.gc();
    global.gc();
    const afterHeap = process.memoryUsage().heapUsed;

    console.log(JSON.stringify({
      count: kept.length,
      deltaMB: Number(((afterHeap - baseHeap) / (1024 * 1024)).toFixed(2)),
    }));
  `);

  assert.equal(result.count, 12);
  assert.ok(result.deltaMB < 10, `expected heapUsed delta < 10 MB for 12 x 6MB prompts, got ${result.deltaMB} MB`);
});
