import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectDaemon } from "./daemon-client.mjs";
import { createSlackChannel, parseSlackPeerId, slackAppManifest } from "./slack-socket.mjs";
import { acceptWebSocket } from "./ws.mjs";

async function waitFor(fn, timeoutMs = 5000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (lastError) throw lastError;
  throw new Error(`timed out waiting for ${label}`);
}

/** Local loopback mock Slack Web API + Socket Mode WebSocket server. */
async function startMockSlackServer(options = {}) {
  const state = {
    botToken: options.botToken ?? "xoxb-test-bot-token",
    appToken: options.appToken ?? "xapp-test-app-token",
    teamId: options.teamId ?? "T_TEST",
    teamName: options.teamName ?? "Test Workspace",
    botUserId: options.botUserId ?? "U_BOT",
    botName: options.botName ?? "pipi-bot",
    authTestCalls: 0,
    connectionsOpenCalls: 0,
    postMessages: [],
    uploadRequests: [],
    uploadedFiles: new Map(),
    completedUploads: [],
    downloadedFiles: [],
    fileFixtures: new Map(),
    sockets: [],
    acks: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const auth = req.headers.authorization || "";

    const json = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === "/api/auth.test") {
      state.authTestCalls += 1;
      if (auth !== `Bearer ${state.botToken}`) {
        json(200, { ok: false, error: "invalid_auth" });
        return;
      }
      json(200, {
        ok: true,
        team_id: state.teamId,
        team: state.teamName,
        user_id: state.botUserId,
        user: state.botName,
      });
      return;
    }

    if (url.pathname === "/api/apps.connections.open") {
      state.connectionsOpenCalls += 1;
      if (auth !== `Bearer ${state.appToken}`) {
        json(200, { ok: false, error: "invalid_auth" });
        return;
      }
      const address = server.address();
      json(200, {
        ok: true,
        url: `ws://127.0.0.1:${address.port}/socket?conn=${state.connectionsOpenCalls}`,
      });
      return;
    }

    if (url.pathname === "/api/chat.postMessage") {
      if (auth !== `Bearer ${state.botToken}`) {
        json(200, { ok: false, error: "invalid_auth" });
        return;
      }
      const body = JSON.parse(rawBody.toString("utf8") || "{}");
      state.postMessages.push(body);
      json(200, { ok: true, channel: body.channel, ts: `1700000.${state.postMessages.length}` });
      return;
    }

    if (url.pathname === "/api/files.getUploadURLExternal") {
      if (auth !== `Bearer ${state.botToken}`) {
        json(200, { ok: false, error: "invalid_auth" });
        return;
      }
      const params = new URLSearchParams(rawBody.toString("utf8"));
      const fileId = `F_UPLOAD_${state.uploadRequests.length + 1}`;
      const filename = params.get("filename") || "file.bin";
      const length = Number(params.get("length") || "0");
      state.uploadRequests.push({ fileId, filename, length });
      const address = server.address();
      json(200, {
        ok: true,
        file_id: fileId,
        upload_url: `http://127.0.0.1:${address.port}/upload/${fileId}`,
      });
      return;
    }

    if (url.pathname.startsWith("/upload/")) {
      const fileId = url.pathname.slice("/upload/".length);
      state.uploadedFiles.set(fileId, {
        bytes: rawBody,
        contentType: req.headers["content-type"] || "",
      });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("OK");
      return;
    }

    if (url.pathname === "/api/files.completeUploadExternal") {
      if (auth !== `Bearer ${state.botToken}`) {
        json(200, { ok: false, error: "invalid_auth" });
        return;
      }
      const body = JSON.parse(rawBody.toString("utf8") || "{}");
      state.completedUploads.push(body);
      json(200, { ok: true, files: body.files || [] });
      return;
    }

    if (url.pathname.startsWith("/files/")) {
      const fileKey = url.pathname.slice("/files/".length);
      state.downloadedFiles.push({ fileKey, auth });
      if (auth !== `Bearer ${state.botToken}`) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      const fixture = state.fileFixtures.get(fileKey);
      if (!fixture) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": fixture.contentType || "application/octet-stream" });
      res.end(fixture.bytes);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  server.on("upgrade", (req, socket, head) => {
    const ws = acceptWebSocket(req, socket, head, { pingIntervalMs: 0 });
    if (!ws) return;
    state.sockets.push(ws);
    ws.on("message", (data) => {
      try {
        const parsed = JSON.parse(String(data));
        if (parsed.envelope_id) state.acks.push(parsed.envelope_id);
      } catch {}
    });
    ws.send(JSON.stringify({ type: "hello", num_connections: state.sockets.length }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  return {
    state,
    apiBaseUrl: `http://127.0.0.1:${port}/api`,
    fileUrl: (key) => `http://127.0.0.1:${port}/files/${key}`,
    latestSocket() {
      return state.sockets[state.sockets.length - 1];
    },
    sendFrame(frame, ws = state.sockets[state.sockets.length - 1]) {
      assert.ok(ws && !ws.closed, "expected an active mock WebSocket connection");
      ws.send(JSON.stringify(frame));
    },
    async close() {
      for (const ws of state.sockets) ws.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeTempHome(prefix = "pipi-slack-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("parseSlackPeerId handles DM and composite thread peerIds losslessly", () => {
  assert.deepEqual(parseSlackPeerId("dm:D012345"), { kind: "dm", channel: "D012345" });
  assert.deepEqual(parseSlackPeerId("thread:C012345:1730000123.456789"), {
    kind: "thread",
    channel: "C012345",
    threadTs: "1730000123.456789",
  });
  assert.equal(parseSlackPeerId("invalid"), null);
  assert.equal(parseSlackPeerId("thread:C012345"), null);
  assert.equal(parseSlackPeerId("dm:"), null);
});

test("configure validates tokens via auth.test + apps.connections.open, persists 0o600 state, and redacts secrets", async (t) => {
  const mock = await startMockSlackServer();
  const home = makeTempHome();
  t.after(async () => {
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const channel = createSlackChannel({
    home,
    apiBaseUrl: mock.apiBaseUrl,
    deliver: async () => {},
  });
  t.after(() => channel.shutdown());

  // Rejects bad token prefixes and invalid auth without writing state.
  await assert.rejects(() => channel.handleAction("configure", { botToken: "bad", appToken: "xapp-test-app-token" }), /xoxb-/);
  await assert.rejects(() => channel.handleAction("configure", { botToken: "xoxb-test-bot-token", appToken: "bad" }), /xapp-/);
  await assert.rejects(() => channel.handleAction("configure", { botToken: "xoxb-wrong", appToken: "xapp-test-app-token" }), /invalid_auth/);
  assert.equal(fs.existsSync(path.join(home, "channels", "slack.json")), false);

  // Valid configure persists 0o600 state and opens Socket Mode.
  const res = await channel.handleAction("configure", {
    botToken: mock.state.botToken,
    appToken: mock.state.appToken,
    allowedUsers: ["U_ALICE"],
    allowedChannels: ["C_ENG"],
  });
  assert.equal(res.status, "connected");
  assert.equal(res.accountId, "T_TEST");
  assert.equal(res.teamName, "Test Workspace");
  assert.equal(res.botUserId, "U_BOT");
  assert.equal(mock.state.authTestCalls, 2);
  assert.equal(mock.state.connectionsOpenCalls, 1);

  await waitFor(() => mock.state.sockets.length === 1, 3000, "initial Socket Mode connection");

  const stateFile = path.join(home, "channels", "slack.json");
  const stat = fs.statSync(stateFile);
  assert.equal(stat.mode & 0o777, 0o600, "slack.json must be written 0o600");
  const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(persisted.botToken, mock.state.botToken);
  assert.equal(persisted.appToken, mock.state.appToken);
  assert.deepEqual(persisted.allowedUsers, ["U_ALICE"]);
  assert.deepEqual(persisted.allowedChannels, ["C_ENG"]);

  // Status snapshot never exposes tokens; read-only redaction also strips pairing code and allowlist arrays.
  const fullStatus = await channel.getStatus();
  assert.equal("botToken" in fullStatus, false);
  assert.equal("appToken" in fullStatus, false);
  assert.equal(fullStatus.status, "connected");
  assert.equal(fullStatus.meta.teamName, "Test Workspace");
  assert.equal(fullStatus.meta.botUserId, "U_BOT");
  assert.equal(fullStatus.meta.allowedUserCount, 1);
  assert.equal(fullStatus.meta.allowedChannelCount, 1);
  assert.match(fullStatus.pairingCode, /^\d{6}$/);

  const redacted = channel.redactStatus({ ...fullStatus, botToken: "xoxb-leak", appToken: "xapp-leak" }, "read-only");
  assert.equal("botToken" in redacted, false);
  assert.equal("appToken" in redacted, false);
  assert.equal("pairingCode" in redacted, false);
  assert.equal("pairingExpiresAt" in redacted, false);
  assert.equal("pairingRotation" in redacted, false);
  assert.equal("allowedUsers" in redacted.meta, false);
  assert.equal("allowedChannels" in redacted.meta, false);
  assert.equal(redacted.meta.teamName, "Test Workspace");
  assert.equal(redacted.meta.botUserId, "U_BOT");
  assert.equal(redacted.meta.allowedUserCount, 1);
  assert.equal(redacted.meta.allowedChannelCount, 1);

  // Manifest action returns valid Socket Mode manifest JSON.
  const manifestRes = await channel.handleAction("manifest");
  assert.equal(manifestRes.manifest.settings.socket_mode_enabled, true);
  assert.deepEqual(JSON.parse(manifestRes.json), slackAppManifest());
});

test("Socket Mode ACKs envelopes, routes DM and composite thread peerIds, strips mentions, deduplicates, and ignores bot self-messages", async (t) => {
  const mock = await startMockSlackServer();
  const home = makeTempHome();
  const delivered = [];
  t.after(async () => {
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const channel = createSlackChannel({
    home,
    apiBaseUrl: mock.apiBaseUrl,
    deliver: async (msg) => {
      delivered.push(msg);
    },
  });
  t.after(() => channel.shutdown());

  await channel.bindPersona("slack-companion");
  await channel.handleAction("configure", {
    botToken: mock.state.botToken,
    appToken: mock.state.appToken,
    allowedUsers: ["U_ALICE"],
  });
  await waitFor(() => mock.state.sockets.length === 1, 3000, "socket connect");

  // 1. DM inbound -> peerId = dm:D_ALICE
  mock.sendFrame({
    envelope_id: "env-dm-1",
    type: "events_api",
    payload: {
      event_id: "EvDM1",
      event: {
        type: "message",
        channel_type: "im",
        channel: "D_ALICE",
        user: "U_ALICE",
        text: "check build status",
        ts: "1700001.0001",
      },
    },
  });

  await waitFor(() => delivered.length === 1, 3000, "DM delivered");
  assert.ok(mock.state.acks.includes("env-dm-1"));
  assert.equal(delivered[0].peerId, "dm:D_ALICE");
  assert.equal(delivered[0].personaId, "slack-companion");
  assert.equal(delivered[0].text, "check build status");

  // 2. Duplicate event_id is ignored
  mock.sendFrame({
    envelope_id: "env-dm-dup",
    type: "events_api",
    payload: {
      event_id: "EvDM1",
      event: {
        type: "message",
        channel_type: "im",
        channel: "D_ALICE",
        user: "U_ALICE",
        text: "check build status",
        ts: "1700001.0001",
      },
    },
  });
  await waitFor(() => mock.state.acks.includes("env-dm-dup"), 2000, "dup ACK");

  // 3. Own bot messages (bot_id, bot_message subtype, user === botUserId) are ignored to prevent loops
  mock.sendFrame({
    envelope_id: "env-bot-1",
    type: "events_api",
    payload: {
      event_id: "EvBot1",
      event: { type: "message", channel_type: "im", channel: "D_ALICE", user: "U_ALICE", bot_id: "B123", text: "echo", ts: "1700002.0001" },
    },
  });
  mock.sendFrame({
    envelope_id: "env-bot-2",
    type: "events_api",
    payload: {
      event_id: "EvBot2",
      event: { type: "message", channel_type: "im", channel: "D_ALICE", user: "U_BOT", text: "self", ts: "1700002.0002" },
    },
  });
  mock.sendFrame({
    envelope_id: "env-bot-3",
    type: "events_api",
    payload: {
      event_id: "EvBot3",
      event: { type: "message", channel_type: "im", channel: "D_ALICE", subtype: "bot_message", text: "bot sub", ts: "1700002.0003" },
    },
  });

  // 4. Channel @mention sends both app_mention and message with same ts -> delivered ONCE with stripped prefix and thread peerId
  mock.sendFrame({
    envelope_id: "env-mention-1",
    type: "events_api",
    payload: {
      event_id: "EvMention1",
      event: {
        type: "app_mention",
        channel: "C_ENG",
        user: "U_ALICE",
        text: "<@U_BOT> triage PR #42",
        ts: "1700003.1000",
      },
    },
  });
  mock.sendFrame({
    envelope_id: "env-mention-dup-msg",
    type: "events_api",
    payload: {
      event_id: "EvMentionMsg1",
      event: {
        type: "message",
        channel_type: "channel",
        channel: "C_ENG",
        user: "U_ALICE",
        text: "<@U_BOT> triage PR #42",
        ts: "1700003.1000",
      },
    },
  });

  await waitFor(() => delivered.length === 2, 3000, "mention delivered");
  await waitFor(() => mock.state.acks.includes("env-mention-dup-msg"), 2000, "mention dup ACK");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(delivered.length, 2, "duplicates and bot messages must not be delivered");
  assert.equal(delivered[1].peerId, "thread:C_ENG:1700003.1000");
  assert.equal(delivered[1].text, "triage PR #42");

  // 5. Outbound sendReply routes DM without thread_ts and thread with thread_ts
  const hook = channel.getOutboundHook();
  assert.ok(hook);
  await hook.sendReply("dm:D_ALICE", "All checks green.");
  await hook.sendReply("thread:C_ENG:1700003.1000", "PR #42 looks clean.");
  assert.equal(mock.state.postMessages.length, 2);
  assert.deepEqual(mock.state.postMessages[0], { channel: "D_ALICE", text: "All checks green." });
  assert.deepEqual(mock.state.postMessages[1], {
    channel: "C_ENG",
    text: "PR #42 looks clean.",
    thread_ts: "1700003.1000",
  });
});

test("empty allowlist enforces 6-digit pairing gate with timing-safe verification and 5-failure lockout", async (t) => {
  const mock = await startMockSlackServer();
  const home = makeTempHome();
  let fakeNow = 1_700_000_000_000;
  const delivered = [];
  t.after(async () => {
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const channel = createSlackChannel({
    home,
    now: () => fakeNow,
    apiBaseUrl: mock.apiBaseUrl,
    deliver: async (msg) => {
      delivered.push(msg);
    },
  });
  t.after(() => channel.shutdown());

  await channel.bindPersona("slack-companion");
  await channel.handleAction("configure", {
    botToken: mock.state.botToken,
    appToken: mock.state.appToken,
  });
  await waitFor(() => mock.state.sockets.length === 1, 3000, "socket connect");

  const statusBefore = await channel.getStatus();
  const wrongCode = statusBefore.pairingCode === "000000" ? "111111" : "000000";

  // 5 wrong 6-digit attempts lock pairing
  for (let i = 1; i <= 5; i++) {
    mock.sendFrame({
      envelope_id: `env-wrong-${i}`,
      type: "events_api",
      payload: {
        event_id: `EvWrong${i}`,
        event: { type: "message", channel_type: "im", channel: "D_NEW", user: "U_NEW", text: wrongCode, ts: `1700010.000${i}` },
      },
    });
    await waitFor(() => mock.state.postMessages.length === i, 3000, `wrong code reply ${i}`);
  }
  assert.match(mock.state.postMessages[4].text, /temporarily locked/i);
  assert.equal(delivered.length, 0);

  // Even a valid code is rejected while locked
  const rotatedCode = (await channel.getStatus()).pairingCode;
  assert.notEqual(rotatedCode, statusBefore.pairingCode, "code rotates on lockout");
  mock.sendFrame({
    envelope_id: "env-during-lock",
    type: "events_api",
    payload: {
      event_id: "EvDuringLock",
      event: { type: "message", channel_type: "im", channel: "D_NEW", user: "U_NEW", text: rotatedCode, ts: "1700010.0006" },
    },
  });
  await waitFor(() => mock.state.postMessages.length === 6, 3000, "locked reply");
  assert.match(mock.state.postMessages[5].text, /temporarily locked/i);

  // Advance clock past 5-minute lock and pair with fresh code
  fakeNow += 6 * 60_000;
  const fresh = await channel.handleAction("pair_reset");
  mock.sendFrame({
    envelope_id: "env-pair-ok",
    type: "events_api",
    payload: {
      event_id: "EvPairOk",
      event: { type: "message", channel_type: "im", channel: "D_NEW", user: "U_NEW", text: fresh.pairingCode, ts: "1700010.0007" },
    },
  });
  await waitFor(() => mock.state.postMessages.length === 7, 3000, "pairing confirmed");
  assert.equal(mock.state.postMessages[6].text, "Pairing confirmed.");
  assert.equal((await channel.getStatus()).pairedCount, 1);

  // Next DM from paired user is delivered; unauthorized user is blocked
  mock.sendFrame({
    envelope_id: "env-after-pair",
    type: "events_api",
    payload: {
      event_id: "EvAfterPair",
      event: { type: "message", channel_type: "im", channel: "D_NEW", user: "U_NEW", text: "now paired", ts: "1700010.0008" },
    },
  });
  mock.sendFrame({
    envelope_id: "env-stranger",
    type: "events_api",
    payload: {
      event_id: "EvStranger",
      event: { type: "message", channel_type: "im", channel: "D_STRANGER", user: "U_STRANGER", text: "blocked", ts: "1700010.0009" },
    },
  });
  await waitFor(() => delivered.length === 1, 3000, "post-pairing DM delivered");
  await waitFor(() => mock.state.acks.includes("env-stranger"), 2000, "stranger ACK");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, "now paired");
});

test("inbound file download uses Bearer token into media-cache, and outbound sendTurn chunks long text and uses files.uploadV2", async (t) => {
  const mock = await startMockSlackServer();
  const home = makeTempHome();
  const delivered = [];
  t.after(async () => {
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1x1 PNG bytes
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  mock.state.fileFixtures.set("shot.png", { bytes: pngBytes, contentType: "image/png" });

  const channel = createSlackChannel({
    home,
    apiBaseUrl: mock.apiBaseUrl,
    deliver: async (msg) => {
      delivered.push(msg);
    },
  });
  t.after(() => channel.shutdown());

  await channel.bindPersona("slack-companion");
  await channel.handleAction("configure", {
    botToken: mock.state.botToken,
    appToken: mock.state.appToken,
    allowedUsers: ["U_ALICE"],
  });
  await waitFor(() => mock.state.sockets.length === 1, 3000, "socket connect");

  mock.sendFrame({
    envelope_id: "env-file-1",
    type: "events_api",
    payload: {
      event_id: "EvFile1",
      event: {
        type: "message",
        subtype: "file_share",
        channel_type: "im",
        channel: "D_ALICE",
        user: "U_ALICE",
        text: "see error",
        ts: "1700020.0001",
        files: [
          {
            id: "F_IN_1",
            name: "shot.png",
            mimetype: "image/png",
            size: pngBytes.length,
            url_private_download: mock.fileUrl("shot.png"),
          },
        ],
      },
    },
  });

  await waitFor(() => delivered.length === 1, 3000, "file message delivered");
  assert.equal(mock.state.downloadedFiles.length, 1);
  assert.equal(mock.state.downloadedFiles[0].auth, `Bearer ${mock.state.botToken}`);
  assert.equal(delivered[0].attachments.length, 1);
  assert.equal(delivered[0].attachments[0].mimeType, "image/png");
  assert.equal(delivered[0].attachments[0].name, "shot.png");
  assert.deepEqual(fs.readFileSync(delivered[0].attachments[0].path), pngBytes);

  // Outbound sendTurn with >3800 chars + media file via files.uploadV2
  const outboundPath = path.join(home, "report.txt");
  await fsp.writeFile(outboundPath, "diagnostic report body", "utf8");
  const longText = `${"alpha ".repeat(700)}\n\n${"beta ".repeat(400)}`;
  const hook = channel.getOutboundHook();
  await hook.sendTurn("thread:C_ENG:1700020.9999", {
    text: longText,
    media: [{ path: outboundPath, name: "report.txt", mimeType: "text/plain" }],
  });

  assert.ok(mock.state.postMessages.length >= 2, "long text is chunked into multiple chat.postMessage calls");
  for (const msg of mock.state.postMessages) {
    assert.ok(msg.text.length <= 3800);
    assert.equal(msg.channel, "C_ENG");
    assert.equal(msg.thread_ts, "1700020.9999");
  }
  assert.equal(mock.state.uploadRequests.length, 1);
  assert.equal(mock.state.uploadRequests[0].filename, "report.txt");
  const fileId = mock.state.uploadRequests[0].fileId;
  assert.equal(mock.state.uploadedFiles.get(fileId).bytes.toString("utf8"), "diagnostic report body");
  assert.equal(mock.state.completedUploads.length, 1);
  assert.deepEqual(mock.state.completedUploads[0], {
    files: [{ id: fileId, title: "report.txt" }],
    channel_id: "C_ENG",
    thread_ts: "1700020.9999",
  });
});

test("reconnects seamlessly on Slack disconnect frame and after unexpected WebSocket drops", async (t) => {
  const mock = await startMockSlackServer();
  const home = makeTempHome();
  t.after(async () => {
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const channel = createSlackChannel({
    home,
    apiBaseUrl: mock.apiBaseUrl,
    reconnectBaseDelayMs: 30,
    reconnectMaxDelayMs: 120,
    deliver: async () => {},
  });
  t.after(() => channel.shutdown());

  await channel.handleAction("configure", {
    botToken: mock.state.botToken,
    appToken: mock.state.appToken,
  });
  await waitFor(() => mock.state.sockets.length === 1, 3000, "socket 1");

  // Graceful Slack disconnect frame triggers immediate refresh reconnect
  mock.sendFrame({ type: "disconnect", reason: "refresh_requested" });
  await waitFor(() => mock.state.sockets.length === 2, 3000, "socket 2 after disconnect frame");
  assert.equal((await channel.getStatus()).status, "connected");

  // Unexpected socket drop triggers exponential backoff reconnect
  mock.latestSocket().terminate();
  await waitFor(() => mock.state.sockets.length === 3, 3000, "socket 3 after drop");
  assert.equal((await channel.getStatus()).status, "connected");
});

test("end-to-end integration with pipi-daemon ChannelRegistry, slack-companion preset, and read-only scope redaction", async (t) => {
  const mock = await startMockSlackServer();
  const home = makeTempHome("pipi-slack-daemon-");
  const fakePi = path.join(home, "fake-pi.mjs");
  fs.writeFileSync(
    fakePi,
    `#!/usr/bin/env node
let messages = [];
let streaming = false;
function emit(x) { process.stdout.write(JSON.stringify(x) + "\\n"); }
function reply(text) {
  const user = { role: "user", content: text, timestamp: Date.now() };
  messages.push(user);
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: user });
  emit({ type: "message_end", message: user });
  const asst = { role: "assistant", content: [{ type: "text", text: "Echo: " + text.slice(-40) }], stopReason: "stop", timestamp: Date.now() };
  messages.push(asst);
  emit({ type: "message_start", message: asst });
  emit({ type: "message_end", message: asst });
  emit({ type: "turn_end" });
  emit({ type: "agent_end", willRetry: false });
  streaming = false;
  emit({ type: "agent_settled", aborted: false });
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const at = buf.indexOf("\\n");
    if (at < 0) break;
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "get_state") emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "mock", sessionFile: "${home.replace(/\\/g, "\\\\")}/mock.jsonl", isStreaming: streaming, isCompacting: false, messageCount: messages.length, pendingMessageCount: 0, thinkingLevel: "medium", steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true, model: { id: "mock-1", name: "Mock", api: "mock", provider: "mock", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } });
    else if (cmd.type === "get_messages") emit({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages } });
    else if (cmd.type === "get_entries") emit({ id: cmd.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
    else if (cmd.type === "prompt") { streaming = true; emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }); reply(String(cmd.message || "")); }
    else emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { cancelled: false } });
  }
});
`,
    { mode: 0o755 },
  );

  const openClient = async (clientScope) => {
    const conn = await connectDaemon({ home, timeoutMs: 8000, ...(clientScope ? { clientScope } : {}) });
    let seq = 0;
    const pending = new Map();
    const events = [];
    let helloResolve;
    const hello = new Promise((resolve) => (helloResolve = resolve));
    conn.onLine((msg) => {
      events.push(msg);
      if (msg.type === "hello") helloResolve(msg);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
        else resolve(msg);
      }
    });
    const helloFrame = await hello;
    const call = (type, args = {}) => {
      const id = `req_${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        conn.send({ id, type, ...args });
      });
    };
    return { conn, call, events, helloFrame };
  };

  const oldBase = process.env.PIPI_SLACK_API_BASE_URL;
  const oldIdle = process.env.PIPI_DAEMON_IDLE_EXIT_MS;
  const oldWatchdog = process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
  process.env.PIPI_SLACK_API_BASE_URL = mock.apiBaseUrl;
  process.env.PIPI_DAEMON_IDLE_EXIT_MS = "5000";
  process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = "1000";
  let full;
  let readOnly;
  try {
    full = await openClient();
    readOnly = await openClient("read-only");
  } finally {
    if (oldBase === undefined) delete process.env.PIPI_SLACK_API_BASE_URL;
    else process.env.PIPI_SLACK_API_BASE_URL = oldBase;
    if (oldIdle === undefined) delete process.env.PIPI_DAEMON_IDLE_EXIT_MS;
    else process.env.PIPI_DAEMON_IDLE_EXIT_MS = oldIdle;
    if (oldWatchdog === undefined) delete process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
    else process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = oldWatchdog;
  }

  t.after(async () => {
    full?.conn.close();
    readOnly?.conn.close();
    try {
      const info = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(info.pid, "SIGTERM");
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  // Configure fake pi agent in daemon
  await full.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: fakePi,
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      },
    ],
    overrides: {},
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });

  // Adopt slack-companion preset
  const adopted = await full.call("persona_adopt_preset", {
    input: { presetId: "slack-companion", name: "Slack Bot", agentId: "pi", runtimeMode: "full-access" },
  });
  assert.equal(adopted.session.personaId, "slack-companion");
  assert.equal(adopted.kickoffPrompt, "");

  // Read-only client cannot invoke mutating channel_action (INV-23)
  await assert.rejects(
    () => readOnly.call("channel_action", { channelType: "slack", action: "configure", params: {} }),
    /requires full-control/,
  );

  // Full-control client configures Slack
  const configured = await full.call("channel_action", {
    channelType: "slack",
    action: "configure",
    params: {
      botToken: mock.state.botToken,
      appToken: mock.state.appToken,
      allowedUsers: ["U_ALICE"],
    },
  });
  assert.equal(configured.status, "connected");
  assert.equal(configured.boundPersonaId, "slack-companion");

  // Read-only channel_status is redacted (no tokens, no pairingCode)
  const roStatus = await readOnly.call("channel_status", { channelType: "slack" });
  assert.equal(roStatus.status, "connected");
  assert.equal("botToken" in roStatus, false);
  assert.equal("appToken" in roStatus, false);
  assert.equal("pairingCode" in roStatus, false);
  assert.equal(roStatus.meta.teamName, "Test Workspace");
  assert.equal(roStatus.meta.allowedUserCount, 1);

  await waitFor(() => mock.state.sockets.length === 1, 4000, "daemon Socket Mode connected");

  // Send a Slack channel @mention -> daemon routes through ChannelRegistry -> fake-pi replies -> chat.postMessage with thread_ts
  mock.sendFrame({
    envelope_id: "env-e2e-thread",
    type: "events_api",
    payload: {
      event_id: "EvE2EThread",
      event: {
        type: "app_mention",
        channel: "C_ENG",
        user: "U_ALICE",
        text: "<@U_BOT> run health check",
        ts: "1700099.4242",
      },
    },
  });

  await waitFor(() => mock.state.postMessages.length >= 1, 8000, "daemon outbound Slack thread reply");
  assert.equal(mock.state.postMessages[0].channel, "C_ENG");
  assert.equal(mock.state.postMessages[0].thread_ts, "1700099.4242");
  assert.match(mock.state.postMessages[0].text, /Echo:/);

  // Send a Slack DM -> daemon routes cleanly to dm:D_ALICE without thread_ts
  mock.sendFrame({
    envelope_id: "env-e2e-dm",
    type: "events_api",
    payload: {
      event_id: "EvE2EDM",
      event: {
        type: "message",
        channel_type: "im",
        channel: "D_ALICE",
        user: "U_ALICE",
        text: "ping via dm",
        ts: "1700099.5555",
      },
    },
  });

  await waitFor(() => mock.state.postMessages.length >= 2, 8000, "daemon outbound Slack DM reply");
  assert.equal(mock.state.postMessages[1].channel, "D_ALICE");
  assert.equal(mock.state.postMessages[1].thread_ts, undefined);
  assert.match(mock.state.postMessages[1].text, /Echo:/);

  // Slack human messages reset session_send exchange limits whether Slack companion is `from` or `to`,
  // while Slack bot messages do not.
  const peer = (await full.call("start_session", { input: { title: "Peer", agentId: "pi", cwd: home, message: "ready-peer" } })).session;
  await full.call("wait", { sessionId: peer.id });
  const slackSession = adopted.session;

  // Exhaust `slackSession -> peer` (8 sends -> 9th trips exchange limit).
  for (let i = 1; i <= 8; i++) {
    await full.call("send", { sessionId: peer.id, message: `slack-from-${i}`, fromSessionId: slackSession.id });
    await full.call("wait", { sessionId: peer.id });
  }
  await assert.rejects(
    full.call("send", { sessionId: peer.id, message: "slack-from-9", fromSessionId: slackSession.id }),
    /exchange limit reached between these two sessions/,
  );

  // Bot message on Slack is dropped and must NOT reset `(slackSession, peer)`.
  mock.sendFrame({
    envelope_id: "env-e2e-bot-no-reset",
    type: "events_api",
    payload: {
      event_id: "EvE2EBotNoReset",
      event: {
        type: "message",
        channel_type: "im",
        channel: "D_ALICE",
        user: "U_ALICE",
        bot_id: "B_OTHER",
        text: "automated bot alert",
        ts: "1700099.6001",
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  await assert.rejects(
    full.call("send", { sessionId: peer.id, message: "slack-from-after-bot", fromSessionId: slackSession.id }),
    /exchange limit reached between these two sessions/,
  );

  // Real human Slack DM to `slackSession` (`from`) resets `(slackSession, peer)`.
  const beforeFromResetPosts = mock.state.postMessages.length;
  mock.sendFrame({
    envelope_id: "env-e2e-human-from-reset",
    type: "events_api",
    payload: {
      event_id: "EvE2EHumanFromReset",
      event: {
        type: "message",
        channel_type: "im",
        channel: "D_ALICE",
        user: "U_ALICE",
        text: "human resets sender",
        ts: "1700099.6002",
      },
    },
  });
  await waitFor(() => mock.state.postMessages.length > beforeFromResetPosts, 8000, "Slack human reset on sender");
  const afterSlackFromReset = await full.call("send", { sessionId: peer.id, message: "slack-from-after-human", fromSessionId: slackSession.id });
  assert.equal(afterSlackFromReset.attributedFrom, slackSession.id);
  await full.call("wait", { sessionId: peer.id });

  // Exhaust `peer -> slackSession` to MAX_PAIR_DEPTH (8): `peer`'s settled reply to `slack-from-after-human`
  // already counted as edge #1 on `peer -> slackSession`, so 7 more sends reach 8 and the 9th trips the limit.
  for (let i = 2; i <= 8; i++) {
    await full.call("send", { sessionId: slackSession.id, message: `slack-to-${i}`, fromSessionId: peer.id });
    await full.call("wait", { sessionId: slackSession.id });
  }
  await assert.rejects(
    full.call("send", { sessionId: slackSession.id, message: "slack-to-9", fromSessionId: peer.id }),
    /exchange limit reached between these two sessions/,
  );
  const beforeToResetPosts = mock.state.postMessages.length;
  mock.sendFrame({
    envelope_id: "env-e2e-human-to-reset",
    type: "events_api",
    payload: {
      event_id: "EvE2EHumanToReset",
      event: {
        type: "message",
        channel_type: "im",
        channel: "D_ALICE",
        user: "U_ALICE",
        text: "human resets receiver",
        ts: "1700099.6003",
      },
    },
  });
  await waitFor(() => mock.state.postMessages.length > beforeToResetPosts, 8000, "Slack human reset on receiver");
  const afterSlackToReset = await full.call("send", { sessionId: slackSession.id, message: "slack-to-after-human", fromSessionId: peer.id });
  assert.equal(afterSlackToReset.attributedFrom, peer.id);

  // Disconnect cleans up state and transitions to unlinked
  await full.call("channel_disconnect", { channelType: "slack" });
  const afterDisconnect = await full.call("channel_status", { channelType: "slack" });
  assert.equal(afterDisconnect.status, "unlinked");
  assert.equal(fs.existsSync(path.join(home, "channels", "slack.json")), false);
});
