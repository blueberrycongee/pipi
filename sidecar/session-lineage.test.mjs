import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import { connectDaemon } from "./daemon-client.mjs";
import { CLIENT_SCOPE_FULL_CONTROL, CLIENT_SCOPE_READ_ONLY } from "./remote-scope.mjs";
import { extendSessionLineage, MAX_LINEAGE_SEGMENTS, sanitizeSessionLineage } from "./session-lineage-core.mjs";

function writePiTranscript(file, cwd, turns) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [JSON.stringify({ type: "session", version: 3, id: path.basename(file, ".jsonl"), timestamp: "2026-01-01T00:00:00.000Z", cwd })];
  let parentId = null;
  for (let i = 0; i < turns; i++) {
    const uId = `u_${i}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id: uId,
        parentId,
        message: { role: "user", content: [{ type: "text", text: `pi user ${i}` }], timestamp: 1000 + i * 10 },
      }),
    );
    const aId = `a_${i}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id: aId,
        parentId: uId,
        message: {
          role: "assistant",
          content: [{ type: "text", text: `pi answer ${i}` }],
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          stopReason: "stop",
          timestamp: 1001 + i * 10,
        },
      }),
    );
    parentId = aId;
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

function writeExternalTranscript(file, cwd, agentId, turns) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    JSON.stringify({
      type: "pipi_external_session",
      version: 2,
      id: path.basename(file, ".pipi-agent.jsonl"),
      agentId,
      driver: agentId,
      cwd,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  ];
  for (let i = 0; i < turns; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: `${agentId} user ${i}` }], timestamp: 2000 + i * 10 },
      }),
    );
    lines.push(
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `${agentId} answer ${i}` }],
          provider: agentId,
          model: `${agentId}-model`,
          stopReason: "stop",
          timestamp: 2001 + i * 10,
        },
      }),
    );
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

function writeHeaderOnlyPiFile(file, cwd) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "empty-pi", timestamp: "2026-01-01T00:00:00.000Z", cwd }),
    JSON.stringify({ type: "model_change", id: "mc1", parentId: null, provider: "anthropic", modelId: "claude-sonnet-4-5" }),
  ];
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

async function openControl(homeDir, opts = {}) {
  const client = await connectDaemon({ home: homeDir, ...opts });
  let seq = 0;
  const pending = new Map();
  client.onLine((msg) => {
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  const call = (type, args = {}) => {
    const id = `lin_${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  return { client, call };
}

function killDaemonAt(homeDir) {
  try {
    const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
    process.kill(inst.pid, "SIGTERM");
  } catch {}
}

test("session-lineage-core handles chaining, empty middle skip, cycle dedupe, and legacy inputs", () => {
  assert.deepEqual(sanitizeSessionLineage(undefined), []);
  assert.deepEqual(sanitizeSessionLineage([{ file: "/tmp/not-jsonl.txt" }, { file: "/tmp/a.jsonl.pipi-edits.jsonl" }]), []);

  // A -> B (A has messages)
  const afterAB = extendSessionLineage({
    previousLineage: [],
    previous: { sessionId: "sA", file: "/tmp/a.jsonl", agentId: "pi", agentName: "Pi" },
    next: { agentId: "antigravity", agentName: "Antigravity" },
    now: 100,
    hasMessages: true,
  });
  assert.deepEqual(afterAB, [
    { sessionId: "sA", file: "/tmp/a.jsonl", agentId: "pi", agentName: "Pi", toAgentId: "antigravity", toAgentName: "Antigravity", switchedAt: 100 },
  ]);

  // Rapid B -> C where B has NO messages: B is NOT inserted, A is NOT lost, transition target updates to C.
  const afterABC = extendSessionLineage({
    previousLineage: afterAB,
    previous: { sessionId: "sB", file: "/tmp/b.pipi-agent.jsonl", agentId: "antigravity", agentName: "Antigravity" },
    next: { agentId: "claude", agentName: "Claude Code" },
    now: 200,
    hasMessages: false,
  });
  assert.deepEqual(afterABC, [
    { sessionId: "sA", file: "/tmp/a.jsonl", agentId: "pi", agentName: "Pi", toAgentId: "claude", toAgentName: "Claude Code", switchedAt: 200 },
  ]);

  // Empty A -> B -> A where B never wrote: the round-trip is cancelled — the
  // trailing hop is removed rather than persisting a fake "pi -> pi" switch.
  const afterABA = extendSessionLineage({
    previousLineage: afterAB,
    previous: { sessionId: "sB", file: "/tmp/b.pipi-agent.jsonl", agentId: "antigravity", agentName: "Antigravity" },
    next: { agentId: "pi", agentName: "Pi" },
    now: 250,
    hasMessages: false,
  });
  assert.deepEqual(afterABA, []);

  // A cancelled hop only drops the hop itself: X -> A -> B -> A keeps exactly
  // the lineage the A session already carried (the X -> A segment untouched).
  const afterXABA = extendSessionLineage({
    previousLineage: [
      { sessionId: "sX", file: "/tmp/x.jsonl", agentId: "claude", agentName: "Claude Code", toAgentId: "pi", toAgentName: "Pi", switchedAt: 50 },
      ...afterAB,
    ],
    previous: { sessionId: "sB", file: "/tmp/b.pipi-agent.jsonl", agentId: "antigravity", agentName: "Antigravity" },
    next: { agentId: "pi", agentName: "Pi" },
    now: 300,
    hasMessages: false,
  });
  assert.deepEqual(afterXABA, [
    { sessionId: "sX", file: "/tmp/x.jsonl", agentId: "claude", agentName: "Claude Code", toAgentId: "pi", toAgentName: "Pi", switchedAt: 50 },
  ]);

  // Deduplication & cycle guard when same file is passed again
  const deduped = extendSessionLineage({
    previousLineage: afterABC,
    previous: { sessionId: "sA2", file: "/tmp/a.jsonl", agentId: "pi", agentName: "Pi" },
    next: { agentId: "devin", agentName: "Devin" },
    now: 300,
    hasMessages: true,
  });
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].file, "/tmp/a.jsonl");
  assert.equal(deduped[0].toAgentId, "devin");

  // Excluding current next file prevents self-cycle
  assert.deepEqual(sanitizeSessionLineage(deduped, "/tmp/a.jsonl"), []);

  // Hard cap MAX_LINEAGE_SEGMENTS = 32 retains only the newest 32 pointers and strips any non-metadata fields
  assert.equal(MAX_LINEAGE_SEGMENTS, 32);
  let chain = [];
  for (let i = 0; i < 40; i++) {
    chain = extendSessionLineage({
      previousLineage: chain,
      previous: {
        sessionId: `s_${i}`,
        file: `/tmp/seg-${i}.jsonl`,
        agentId: i % 2 === 0 ? "pi" : "antigravity",
        agentName: i % 2 === 0 ? "Pi" : "Antigravity",
        preview: "should never persist",
        messages: [{ role: "user", content: "secret body" }],
      },
      next: { agentId: "claude", agentName: "Claude Code" },
      now: 1000 + i,
      hasMessages: true,
    });
  }
  assert.equal(chain.length, 32);
  assert.equal(chain[0].file, "/tmp/seg-8.jsonl");
  assert.equal(chain[31].file, "/tmp/seg-39.jsonl");
  const allowedKeys = ["agentId", "agentName", "file", "sessionId", "switchedAt", "toAgentId", "toAgentName"];
  for (const seg of chain) {
    assert.deepEqual(Object.keys(seg).sort(), allowedKeys);
  }
});

test("daemon replacePersona persists lineage across single switch, empty-middle A->B->C, multi-hop, and restart", async (t) => {
  const tmp = tempDir("pipi-lineage-daemon-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const fileA = path.join(workDir, "seg-a.jsonl");
  const fileBEmpty = path.join(workDir, "seg-b-empty.jsonl");
  const fileC = path.join(workDir, "seg-c.pipi-agent.jsonl");
  writePiTranscript(fileA, workDir, 2);
  writeHeaderOnlyPiFile(fileBEmpty, workDir);
  writeExternalTranscript(fileC, workDir, "claude", 2);

  let ctrl = await openControl(homeDir);
  t.after(() => {
    ctrl.client.close();
    killDaemonAt(homeDir);
  });

  // Start initial Super Agent (A: Pi) and give it a saved transcript with real messages.
  const { session: segA } = await ctrl.call("start_session", {
    input: { persona: true, agentId: "pi" },
  });
  ctrl.client.send({ type: "file", sessionId: segA.id, file: fileA });
  await new Promise((r) => setTimeout(r, 80));

  // Switch A -> B (Antigravity)
  const { session: segB } = await ctrl.call("start_session", {
    input: { persona: true, replacePersona: segA.id, agentId: "antigravity" },
  });
  assert.equal(segB.lineage?.length, 1);
  assert.equal(segB.lineage[0].sessionId, segA.id);
  assert.equal(segB.lineage[0].file, fileA);
  assert.equal(segB.lineage[0].agentId, "pi");
  assert.equal(segB.lineage[0].toAgentId, "antigravity");

  // Give B a header-only file (zero messages!) and immediately switch B -> C (Claude)
  ctrl.client.send({ type: "file", sessionId: segB.id, file: fileBEmpty });
  await new Promise((r) => setTimeout(r, 80));
  const { session: segC } = await ctrl.call("start_session", {
    input: { persona: true, replacePersona: segB.id, agentId: "claude" },
  });
  // B must NOT be inserted; A must be preserved with transition updated to Claude!
  assert.equal(segC.lineage?.length, 1);
  assert.equal(segC.lineage[0].file, fileA);
  assert.equal(segC.lineage[0].agentId, "pi");
  assert.equal(segC.lineage[0].toAgentId, "claude");

  // Now C writes real messages, and we switch C -> D (Devin)
  ctrl.client.send({ type: "file", sessionId: segC.id, file: fileC });
  await new Promise((r) => setTimeout(r, 80));
  const { session: segD } = await ctrl.call("start_session", {
    input: { persona: true, replacePersona: segC.id, agentId: "devin" },
  });
  assert.equal(segD.lineage?.length, 2);
  assert.equal(segD.lineage[0].file, fileA);
  assert.equal(segD.lineage[0].toAgentId, "claude");
  assert.equal(segD.lineage[1].file, fileC);
  assert.equal(segD.lineage[1].agentId, "claude");
  assert.equal(segD.lineage[1].toAgentId, "devin");

  // Verify persona.json manifest also persisted lineage
  const manifest = JSON.parse(fs.readFileSync(path.join(homeDir, "persona", "persona.json"), "utf8"));
  assert.equal(manifest.lineage?.length, 2);
  assert.equal(manifest.lineage[0].file, fileA);
  assert.equal(manifest.lineage[1].file, fileC);

  // Restart the daemon cleanly and confirm lineage survives from sessions.jsonl
  await ctrl.call("shutdown_now", {}).catch(() => {});
  ctrl.client.close();
  await new Promise((r) => setTimeout(r, 250));

  ctrl = await openControl(homeDir);
  const listed = await ctrl.call("list", {});
  const restored = listed.sessions.find((s) => s.id === segD.id);
  assert.ok(restored, "replaced Super Agent should survive daemon restart");
  assert.equal(restored.lineage?.length, 2);
  assert.equal(restored.lineage[0].file, fileA);
  assert.equal(restored.lineage[1].file, fileC);
});

test("empty persona switchback A -> B -> A persists no self-switch lineage on the returned session", async (t) => {
  const tmp = tempDir("pipi-lineage-roundtrip-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const fileA = path.join(workDir, "seg-a.jsonl");
  writePiTranscript(fileA, workDir, 2);

  const ctrl = await openControl(homeDir);
  t.after(() => {
    ctrl.client.close();
    killDaemonAt(homeDir);
  });

  const { session: segA } = await ctrl.call("start_session", {
    input: { persona: true, agentId: "pi" },
  });
  ctrl.client.send({ type: "file", sessionId: segA.id, file: fileA });
  await new Promise((r) => setTimeout(r, 80));

  const { session: segB } = await ctrl.call("start_session", {
    input: { persona: true, replacePersona: segA.id, agentId: "antigravity" },
  });
  assert.equal(segB.lineage?.length, 1);
  assert.equal(segB.lineage[0].file, fileA);
  assert.equal(segB.lineage[0].toAgentId, "antigravity");

  // B never writes a file: folding back onto pi must not persist "pi -> pi".
  const { session: segA2 } = await ctrl.call("start_session", {
    input: { persona: true, replacePersona: segB.id, agentId: "pi" },
  });
  assert.equal(segA2.agentId, "pi");
  assert.equal(segA2.lineage?.length ?? 0, 0, "the empty A -> B -> A round-trip leaves no lineage");
});

test("coding session attach with continueFrom persists lineage and is not reaped as an empty draft on restart", async (t) => {
  const tmp = tempDir("pipi-lineage-coding-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const prevFile = path.join(workDir, "coding-pi.jsonl");
  writePiTranscript(prevFile, workDir, 2);

  let ctrl = await openControl(homeDir);
  t.after(() => {
    ctrl.client.close();
    killDaemonAt(homeDir);
  });

  const { session: next } = await ctrl.call("start_session", {
    input: {
      cwd: workDir,
      agentId: "claude",
      continueFrom: { sessionId: "s_prev_coding", file: prevFile, agentId: "pi", agentName: "Pi" },
    },
  });
  assert.equal(next.lineage?.length, 1);
  assert.equal(next.lineage[0].file, prevFile);
  assert.equal(next.lineage[0].agentId, "pi");
  assert.equal(next.lineage[0].toAgentId, "claude");

  // Even without a file on `next`, restart must NOT sweep it as an untouched draft!
  await ctrl.call("shutdown_now", {}).catch(() => {});
  ctrl.client.close();
  await new Promise((r) => setTimeout(r, 250));

  ctrl = await openControl(homeDir);
  const listed = await ctrl.call("list", {});
  const restored = listed.sessions.find((s) => s.id === next.id);
  assert.ok(restored, "coding session with lineage should not be reaped as an empty draft");
  assert.equal(restored.lineage?.length, 1);
  assert.equal(restored.lineage[0].file, prevFile);
});

test("read_file_tail enforces remote device security boundary while allowing registered Pi & external lineage files plus edits", async (t) => {
  const tmp = tempDir("pipi-lineage-remote-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const piLineageFile = path.join(workDir, "lineage-pi.jsonl");
  const extLineageFile = path.join(workDir, "lineage-ext.pipi-agent.jsonl");
  const forbiddenFile = path.join(outsideDir, "secret.jsonl");
  writePiTranscript(piLineageFile, workDir, 2);
  writeExternalTranscript(extLineageFile, workDir, "claude", 2);
  fs.writeFileSync(forbiddenFile, `${JSON.stringify({ secret: "do-not-leak" })}\n`);
  fs.writeFileSync(
    `${extLineageFile}.pipi-edits.jsonl`,
    `${JSON.stringify({ type: "message_edit", key: "k1", original: "claude answer 1", originalAt: 2011, content: "edited answer 1", at: 3000 })}\n`,
  );

  // Start daemon and register a session holding both lineage files
  const uiCtrl = await openControl(homeDir);
  t.after(() => {
    uiCtrl.client.close();
    killDaemonAt(homeDir);
  });

  const { session } = await uiCtrl.call("start_session", {
    input: {
      cwd: workDir,
      agentId: "devin",
      lineage: [
        { sessionId: "s1", file: piLineageFile, agentId: "pi", agentName: "Pi", toAgentId: "claude", toAgentName: "Claude Code", switchedAt: 100 },
        { sessionId: "s2", file: extLineageFile, agentId: "claude", agentName: "Claude Code", toAgentId: "devin", toAgentName: "Devin", switchedAt: 200 },
      ],
    },
  });
  assert.equal(session.lineage?.length, 2);

  // Connect as a remote read-only device (the phone/remote client boundary!)
  const roDevice = await openControl(homeDir, { kind: "device", clientScope: CLIENT_SCOPE_READ_ONLY });
  t.after(() => roDevice.client.close());

  // Both Pi and external lineage files are safely readable, including edits overlay!
  const piTail = await roDevice.call("read_file_tail", { path: piLineageFile, maxBytes: 64 * 1024 });
  assert.ok(piTail.tailText.includes("pi answer 1"));

  const extTail = await roDevice.call("read_file_tail", { path: extLineageFile, maxBytes: 64 * 1024, includeEdits: true });
  assert.ok(extTail.tailText.includes("claude answer 1"));
  assert.equal(extTail.edits?.length, 1);
  assert.equal(extTail.edits[0].content, "edited answer 1");

  // Arbitrary outside .jsonl MUST be rejected for device connections!
  await assert.rejects(
    roDevice.call("read_file_tail", { path: forbiddenFile, maxBytes: 64 * 1024 }),
    /not an allowed session file/,
  );

  // Daemon's own sessions.jsonl registry MUST be rejected even for full-control device!
  const fcDevice = await openControl(homeDir, { kind: "device", clientScope: CLIENT_SCOPE_FULL_CONTROL });
  t.after(() => fcDevice.client.close());
  await assert.rejects(
    fcDevice.call("read_file_tail", { path: path.join(homeDir, "sessions.jsonl"), maxBytes: 64 * 1024 }),
    /not a session file/,
  );
  await assert.rejects(
    fcDevice.call("read_file_tail", { path: forbiddenFile, maxBytes: 64 * 1024 }),
    /not an allowed session file/,
  );
});

test("Super Agent new_session is response-gated, preserves state on cancel, blocks stale attach, and survives incremental replay + disaster recovery", async (t) => {
  const tmp = tempDir("pipi-lineage-new-session-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const fileA = path.join(workDir, "seg-a.jsonl");
  const fileB = path.join(workDir, "seg-b.jsonl");
  writePiTranscript(fileA, workDir, 2);
  writePiTranscript(fileB, workDir, 2);

  // Minimal fake Pi RPC binary whose `new_session` disposition is driven by a flag file.
  const modeFile = path.join(tmp, "new-session-mode.txt");
  const fakePi = path.join(tmp, "fake-pi.mjs");
  fs.writeFileSync(
    fakePi,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const modeFile = ${JSON.stringify(modeFile)};
const sessIdx = process.argv.indexOf("--session");
let currentFile = sessIdx >= 0 ? process.argv[sessIdx + 1] : undefined;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  if (cmd.type === "get_state") {
    emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "fake", sessionFile: currentFile, isStreaming: false, isCompacting: false, messageCount: 0 } });
  } else if (cmd.type === "new_session") {
    const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8").trim() : "ok";
    if (mode === "cancel") {
      emit({ id: cmd.id, type: "response", command: "new_session", success: true, data: { cancelled: true } });
    } else if (mode === "fail") {
      emit({ id: cmd.id, type: "response", command: "new_session", success: false, error: "busy" });
    } else {
      currentFile = undefined;
      emit({ id: cmd.id, type: "response", command: "new_session", success: true, data: { cancelled: false } });
    }
  } else {
    emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
  }
});
`,
    { mode: 0o755 },
  );

  let ctrl = await openControl(homeDir);
  const responses = [];
  const wireListener = (msg) => {
    if (msg.type === "out" && typeof msg.line === "string") {
      try {
        const rec = JSON.parse(msg.line);
        if (rec.type === "response") responses.push({ sessionId: msg.sessionId, rec });
      } catch {}
    }
  };
  ctrl.client.onLine(wireListener);
  t.after(() => {
    ctrl.client.close();
    killDaemonAt(homeDir);
  });

  // 1. Create Super Agent on Claude with transcript fileA, then switch to Pi (running fakePi) to build lineage.
  const { session: segA } = await ctrl.call("start_session", {
    input: { persona: true, agentId: "claude" },
  });
  ctrl.client.send({ type: "file", sessionId: segA.id, file: fileA });
  await new Promise((r) => setTimeout(r, 80));

  const { session: segB } = await ctrl.call("start_session", {
    input: { persona: true, replacePersona: segA.id, agentId: "pi", binaryPath: fakePi },
  });
  ctrl.client.send({ type: "file", sessionId: segB.id, file: fileB });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(segB.lineage?.length, 1);
  assert.equal(segB.lineage[0].file, fileA);

  // Attach so the fake-pi process is live and ready to answer `new_session`.
  await ctrl.call("attach", { session: { id: segB.id, agentId: "pi", binaryPath: fakePi } });

  // 2. Cancelled `new_session` MUST preserve file, lineage, and persona.json untouched.
  fs.writeFileSync(modeFile, "cancel");
  ctrl.client.send({ type: "in", sessionId: segB.id, line: JSON.stringify({ id: "ns_cancel", type: "new_session" }) });
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const poll = setInterval(() => {
      if (responses.some((r) => r.rec.id === "ns_cancel")) {
        clearInterval(poll);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(poll);
        reject(new Error("timed out waiting for cancelled new_session response"));
      }
    }, 20);
  });
  const afterCancel = (await ctrl.call("list", {})).sessions.find((s) => s.id === segB.id);
  assert.equal(afterCancel.file, fileB, "cancelled new_session must preserve file");
  assert.equal(afterCancel.lineage?.length, 1, "cancelled new_session must preserve lineage");
  assert.equal(afterCancel.resetSeq ?? 0, 0, "cancelled new_session must not advance resetSeq");

  // 3. Confirmed `new_session` (`cancelled: false`) atomically clears file, lineage, preview, advances resetSeq, and marks persona.json `file: null`.
  fs.writeFileSync(modeFile, "ok");
  ctrl.client.send({ type: "in", sessionId: segB.id, line: JSON.stringify({ id: "ns_ok", type: "new_session" }) });
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const poll = setInterval(() => {
      if (responses.some((r) => r.rec.id === "ns_ok")) {
        clearInterval(poll);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(poll);
        reject(new Error("timed out waiting for confirmed new_session response"));
      }
    }, 20);
  });
  const afterOk = (await ctrl.call("list", {})).sessions.find((s) => s.id === segB.id);
  assert.equal(afterOk.file, undefined);
  assert.equal(afterOk.lineage, undefined);
  assert.equal(afterOk.lastPreview, undefined);
  assert.equal(afterOk.resetSeq, 1);

  const manifestAfterNew = JSON.parse(fs.readFileSync(path.join(homeDir, "persona", "persona.json"), "utf8"));
  assert.equal(manifestAfterNew.file, null, "persona.json must record explicit file: null on confirmed new_session");
  assert.equal(manifestAfterNew.lineage, undefined, "persona.json must drop stale lineage on confirmed new_session");

  // 4. Stale second client trying `attach(oldFile, oldLineage)` or `file: oldFile` MUST NOT resurrect old history.
  const staleClient = await openControl(homeDir);
  t.after(() => staleClient.client.close());
  const staleAttach = await staleClient.call("attach", {
    session: { id: segB.id, file: fileB, lineage: segB.lineage, driver: "pi", binaryPath: fakePi },
  });
  assert.equal(staleAttach.session.file, undefined, "stale attach(oldFile) must not resurrect cleared file");
  assert.equal(staleAttach.session.lineage, undefined, "stale attach(oldLineage) must not resurrect cleared lineage");
  staleClient.client.send({ type: "file", sessionId: segB.id, file: fileB });
  await new Promise((r) => setTimeout(r, 80));
  const afterStaleFile = (await ctrl.call("list", {})).sessions.find((s) => s.id === segB.id);
  assert.equal(afterStaleFile.file, undefined, "stale file report for cleared file must be ignored");

  // 5. Pure incremental `sessions.jsonl` replay (hard SIGKILL, no clean snapshot rewrite) preserves cleared lineage + resetSeq + clearedFiles.
  const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  staleClient.client.close();
  process.kill(inst.pid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 250));

  ctrl = await openControl(homeDir);
  const restored = (await ctrl.call("list", {})).sessions.find((s) => s.id === segB.id);
  assert.ok(restored, "Super Agent survives SIGKILL incremental sessions.jsonl replay");
  assert.equal(restored.file, undefined);
  assert.equal(restored.lineage, undefined);
  assert.equal(restored.resetSeq, 1);

  // 5b. Even after restart AND after a new transcript fileC is bound, late stale `{ type: "file", file: fileB }`
  // and stale `attach(oldLineage)` MUST NOT overwrite fileC or re-inject cleared lineage!
  const fileC = path.join(workDir, "seg-c-fresh.jsonl");
  writePiTranscript(fileC, workDir, 1);
  ctrl.client.send({ type: "file", sessionId: segB.id, file: fileC });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await ctrl.call("list", {})).sessions.find((s) => s.id === segB.id)?.file, fileC);

  ctrl.client.send({ type: "file", sessionId: segB.id, file: fileB });
  await new Promise((r) => setTimeout(r, 80));
  const afterLateStaleFile = (await ctrl.call("list", {})).sessions.find((s) => s.id === segB.id);
  assert.equal(afterLateStaleFile.file, fileC, "late stale file report for cleared fileB must never overwrite new fileC");

  const staleLineageAttach = await ctrl.call("attach", {
    session: { id: segB.id, file: fileB, lineage: segB.lineage, agentId: "pi", binaryPath: fakePi },
  });
  assert.equal(staleLineageAttach.session.file, fileC, "stale attach after reset must keep fileC");
  assert.equal(staleLineageAttach.session.lineage, undefined, "stale attach after reset must not re-inject old lineage");

  // Re-reset once so disaster recovery step tests explicit `file: null` in persona.json.
  fs.writeFileSync(modeFile, "ok");
  const resetDone = new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const stop = ctrl.client.onLine((msg) => {
      if (msg.type === "out" && typeof msg.line === "string" && msg.line.includes('"ns_ok_2"')) {
        resolve();
      }
    });
    const timer = setInterval(() => {
      if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error("timed out waiting for ns_ok_2"));
      }
    }, 30);
    timer.unref?.();
    void stop;
  });
  ctrl.client.send({ type: "in", sessionId: segB.id, line: JSON.stringify({ id: "ns_ok_2", type: "new_session" }) });
  await resetDone;

  // 6. Disaster recovery (`rediscoverPersonasFromDisk` after sessions.jsonl wipe) respects `persona.json` `file: null`.
  const inst2 = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  process.kill(inst2.pid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 250));
  // Put a real saved transcript inside the persona folder itself so disk scan would normally pick it up!
  writePiTranscript(path.join(homeDir, "persona", "old-persona-transcript.jsonl"), path.join(homeDir, "persona"), 2);
  fs.writeFileSync(path.join(homeDir, "sessions.jsonl"), "");
  fs.rmSync(path.join(homeDir, "sessions.jsonl.bak"), { force: true });

  ctrl = await openControl(homeDir);
  const recovered = (await ctrl.call("list", {})).sessions.find((s) => s.persona === true);
  assert.ok(recovered, "Super Agent rediscovered from persona.json");
  assert.equal(recovered.file, undefined, "rediscoverPersonasFromDisk must respect explicit file: null and not resurrect old transcripts");
  assert.equal(recovered.lineage, undefined);
});
