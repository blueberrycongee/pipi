import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChannelRegistry } from "./channel-registry.mjs";
import { connectDaemon } from "./daemon-client.mjs";
import {
  buildOsascriptSendFileArgs,
  buildOsascriptSendTextArgs,
  createIMessageChannel,
  extractAttributedBodyText,
  handleFromPeerId,
  IMESSAGE_FDA_SETTINGS_URL,
  normalizeAllowedHandles,
  normalizeHandle,
} from "./imessage-local.mjs";
import { channelTypeForPreset } from "./persona-presets.mjs";

const requireCore = createRequire(import.meta.url);
const { DatabaseSync } = requireCore("node:sqlite");

/**
 * Builds an authentic Apple `NSArchiver` / `streamtyped` `NSAttributedString` BLOB
 * matching macOS Ventura/Sonoma/Sequoia/Tahoe `chat.db` `message.attributedBody`.
 */
function encodeStreamTypedAttributedBody(text, { mutable = false } = {}) {
  const utf8 = Buffer.from(text, "utf8");
  let lenBuf;
  if (utf8.length < 0x80) {
    lenBuf = Buffer.from([utf8.length]);
  } else if (utf8.length <= 0xffff) {
    lenBuf = Buffer.alloc(3);
    lenBuf[0] = 0x81;
    lenBuf.writeUInt16LE(utf8.length, 1);
  } else {
    lenBuf = Buffer.alloc(5);
    lenBuf[0] = 0x82;
    lenBuf.writeUInt32LE(utf8.length, 1);
  }

  const header = Buffer.from([
    0x04, 0x0b, ...Buffer.from("streamtyped", "ascii"),
    0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84,
  ]);
  const rootClass = mutable ? "NSMutableAttributedString" : "NSAttributedString";
  const stringClass = mutable ? "NSMutableString" : "NSString";
  const classParts = [
    Buffer.from([rootClass.length]),
    Buffer.from(rootClass, "ascii"),
    Buffer.from([0x00, 0x84, 0x84, 0x08]),
    Buffer.from("NSObject", "ascii"),
    Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84]),
  ];
  if (mutable) {
    classParts.push(
      Buffer.from([stringClass.length]),
      Buffer.from(stringClass, "ascii"),
      Buffer.from([0x00, 0x84, 0x84, 0x08]),
      Buffer.from("NSString", "ascii"),
    );
  } else {
    classParts.push(Buffer.from([0x08]), Buffer.from("NSString", "ascii"));
  }
  const intro = Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]);
  const trailer = Buffer.from([
    0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x05, 0x92, 0x84, 0x84, 0x84, 0x0c,
    ...Buffer.from("NSDictionary", "ascii"),
    0x00, 0x94, 0x84, 0x01, 0x69, 0x01, 0x92, 0x84, 0x96, 0x96, 0x1d,
    ...Buffer.from("__kIMMessagePartAttributeName", "ascii"),
    0x86,
  ]);
  return Buffer.concat([header, ...classParts, intro, lenBuf, utf8, trailer]);
}

/** Creates a realistic macOS `chat.db` SQLite fixture with helper insertion methods. */
function createChatDbFixture(dir) {
  const dbPath = path.join(dir, "chat.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE handle (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      service TEXT DEFAULT 'iMessage'
    );
    CREATE TABLE chat (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT NOT NULL,
      chat_identifier TEXT NOT NULL,
      service_name TEXT DEFAULT 'iMessage',
      display_name TEXT DEFAULT ''
    );
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT NOT NULL,
      text TEXT,
      attributedBody BLOB,
      handle_id INTEGER DEFAULT 0,
      is_from_me INTEGER DEFAULT 0,
      date INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0,
      item_type INTEGER DEFAULT 0,
      cache_has_attachments INTEGER DEFAULT 0,
      date_retracted INTEGER DEFAULT 0
    );
    CREATE TABLE chat_message_join (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL
    );
    CREATE TABLE attachment (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT,
      mime_type TEXT,
      transfer_name TEXT,
      total_bytes INTEGER DEFAULT 0
    );
    CREATE TABLE message_attachment_join (
      message_id INTEGER NOT NULL,
      attachment_id INTEGER NOT NULL
    );
  `);

  const handles = new Map();
  const chats = new Map();
  let msgSeq = 0;

  function ensureHandle(id, service = "iMessage") {
    if (handles.has(id)) return handles.get(id);
    const res = db.prepare("INSERT INTO handle (id, service) VALUES (?, ?)").run(id, service);
    const rowId = Number(res.lastInsertRowid);
    handles.set(id, rowId);
    return rowId;
  }

  function ensureChat(guid, identifier, displayName = "") {
    if (chats.has(guid)) return chats.get(guid);
    const res = db
      .prepare("INSERT INTO chat (guid, chat_identifier, display_name) VALUES (?, ?, ?)")
      .run(guid, identifier, displayName);
    const rowId = Number(res.lastInsertRowid);
    chats.set(guid, rowId);
    return rowId;
  }

  function insertMessage({
    handle = "+15551234567",
    chatGuid = `iMessage;-;${handle}`,
    chatDisplayName = "",
    text = null,
    attributedBody = null,
    isFromMe = 0,
    associatedMessageType = 0,
    itemType = 0,
    dateRetracted = 0,
    attachments = [],
  } = {}) {
    const handleId = ensureHandle(handle);
    const chatId = ensureChat(chatGuid, handle, chatDisplayName);
    const res = db
      .prepare(
        `INSERT INTO message
         (guid, text, attributedBody, handle_id, is_from_me, date, associated_message_type, item_type, cache_has_attachments, date_retracted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `msg-${++msgSeq}`,
        text,
        attributedBody,
        handleId,
        isFromMe ? 1 : 0,
        Date.now(),
        associatedMessageType,
        itemType,
        attachments.length ? 1 : 0,
        dateRetracted,
      );
    const messageId = Number(res.lastInsertRowid);
    db.prepare("INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)").run(chatId, messageId);
    for (const att of attachments) {
      const attRes = db
        .prepare("INSERT INTO attachment (filename, mime_type, transfer_name, total_bytes) VALUES (?, ?, ?, ?)")
        .run(att.filename, att.mimeType ?? null, att.transferName ?? null, att.totalBytes ?? 0);
      db.prepare("INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)").run(
        messageId,
        Number(attRes.lastInsertRowid),
      );
    }
    return messageId;
  }

  return {
    dbPath,
    insertMessage,
    close() {
      db.close();
    },
  };
}

function makeMockSender(extra = {}) {
  const sentTexts = [];
  const sentFiles = [];
  return {
    mode: "custom",
    ready: true,
    sentTexts,
    sentFiles,
    async sendText(peerId, text, meta) {
      if (extra.onSendText) await extra.onSendText(peerId, text, meta);
      sentTexts.push({ peerId, text, meta });
    },
    async sendFile(peerId, filePath, meta) {
      if (extra.onSendFile) await extra.onSendFile(peerId, filePath, meta);
      sentFiles.push({ peerId, filePath, meta });
    },
    ...extra,
  };
}

test("extractAttributedBodyText decodes short, CJK/UTF-8 (including 0x86 byte), medium (0x81), long (0x82), mutable, and U+FFFC blobs", () => {
  assert.equal(extractAttributedBodyText(null), "");
  assert.equal(extractAttributedBodyText(Buffer.alloc(0)), "");
  assert.equal(extractAttributedBodyText(Buffer.from("random garbage bytes")), "");

  // Short ASCII (< 128 bytes)
  assert.equal(
    extractAttributedBodyText(encodeStreamTypedAttributedBody("Hello from macOS Ventura")),
    "Hello from macOS Ventura",
  );

  // Multi-byte UTF-8 Chinese + emoji, specifically including `了` (UTF-8 bytes E4 BA 86, containing 0x86!)
  const cjk = "你好！我收到了这个消息，准备开始测试 🚀✨";
  assert.equal(Buffer.from(cjk, "utf8").includes(0x86), true, "fixture contains literal 0x86 byte inside UTF-8");
  assert.equal(extractAttributedBodyText(encodeStreamTypedAttributedBody(cjk)), cjk);

  // Medium text (> 127 bytes -> 0x81 uint16LE length)
  const medium = "这是一段超过 128 字节的中文测试消息，用来验证 typedstream 的 0x81 双字节小端长度编码能否完整还原正文内容。".repeat(4);
  assert.ok(Buffer.byteLength(medium, "utf8") > 256);
  assert.equal(extractAttributedBodyText(encodeStreamTypedAttributedBody(medium)), medium);

  // Long text (> 65535 bytes -> 0x82 uint32LE length)
  const longText = "Long message block — 中文测试 — ".repeat(2400);
  assert.ok(Buffer.byteLength(longText, "utf8") > 65535);
  assert.equal(extractAttributedBodyText(encodeStreamTypedAttributedBody(longText)), longText.trim());

  // NSMutableAttributedString + U+FFFC attachment placeholder stripping
  const withPlaceholder = "\uFFFCCheck this screenshot\uFFFC";
  assert.equal(
    extractAttributedBodyText(encodeStreamTypedAttributedBody(withPlaceholder, { mutable: true })),
    "Check this screenshot",
  );

  // Pure attachment placeholder produces empty string
  assert.equal(extractAttributedBodyText(encodeStreamTypedAttributedBody("\uFFFC")), "");
});

test("handle normalization and peer extraction handle phone formatting and emails cleanly", () => {
  assert.equal(normalizeHandle("+1 (555) 123-4567"), "+15551234567");
  assert.equal(normalizeHandle("  Alice@iCloud.COM "), "alice@icloud.com");
  assert.equal(handleFromPeerId("iMessage;-;+15551234567"), "+15551234567");
  assert.equal(handleFromPeerId("SMS;-;alice@icloud.com"), "alice@icloud.com");
  assert.deepEqual(normalizeAllowedHandles("+1 (555) 123-4567, Alice@iCloud.com\n+15551234567"), [
    "+15551234567",
    "alice@icloud.com",
  ]);
});

test("non-macOS platforms degrade gracefully without errors or polling", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-imsg-nonmac-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const delivered = [];
  const adapter = createIMessageChannel({
    home,
    platform: "linux",
    dbPath: path.join(home, "nonexistent-chat.db"),
    deliver: async (msg) => delivered.push(msg),
  });

  await adapter.loadState();
  const status = await adapter.getStatus();
  assert.equal(status.status, "unlinked");
  assert.equal(status.meta.platformSupported, false);
  assert.equal(status.meta.fullDiskAccess, false);
  assert.equal(status.meta.helperReady, false);
  assert.equal(adapter.getOutboundHook(), null);

  adapter.start(); // safe no-op
  const connectRes = await adapter.handleAction("connect");
  assert.equal(connectRes.ok, false);
  assert.equal(connectRes.status, "unlinked");
  assert.equal(delivered.length, 0);
  await adapter.shutdown();
});

test("first connect anchors MAX(ROWID) to prevent history replay, then delivers text and attributedBody messages", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-imsg-anchor-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fixture = createChatDbFixture(home);
  t.after(() => fixture.close());

  // Seed historical messages BEFORE connecting.
  fixture.insertMessage({ handle: "+15551234567", text: "Old message from 2022" });
  fixture.insertMessage({ handle: "+15551234567", text: "Old message from 2023" });

  const delivered = [];
  const sender = makeMockSender();
  const adapter = createIMessageChannel({
    home,
    platform: "darwin",
    dbPath: fixture.dbPath,
    sender,
    pollIntervalMs: 60_000,
    deliver: async (msg) => delivered.push(msg),
  });
  t.after(() => adapter.shutdown());

  await adapter.loadState();
  await adapter.bindPersona("imessage-companion");
  const connected = await adapter.handleAction("connect", { allowedHandles: ["+1 (555) 123-4567"] });
  assert.equal(connected.ok, true);
  assert.equal(connected.status, "connected");
  assert.equal(connected.meta.fullDiskAccess, true);
  assert.equal(connected.meta.helperReady, true);

  // State file must be owner-only (0o600).
  const statePath = path.join(home, "channels", "imessage.json");
  assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);

  // Poll immediately: historical rows must NOT be replayed.
  await adapter.pollOnce();
  assert.equal(delivered.length, 0);

  // Insert new messages (plain text + attributedBody-only Chinese message).
  fixture.insertMessage({ handle: "+15551234567", text: "Check build status" });
  fixture.insertMessage({
    handle: "+15551234567",
    text: null,
    attributedBody: encodeStreamTypedAttributedBody("帮我看一下刚刚的提交了没有"),
  });

  // Noise rows that must be skipped: Tapback, item_type != 0, retracted, empty, is_from_me=1, unauthorized handle.
  fixture.insertMessage({ handle: "+15551234567", text: 'Loved "Check build status"', associatedMessageType: 2000 });
  fixture.insertMessage({ handle: "+15551234567", text: "Group renamed", itemType: 2 });
  fixture.insertMessage({ handle: "+15551234567", text: "Retracted", dateRetracted: 123456 });
  fixture.insertMessage({ handle: "+15551234567", text: "\uFFFC" });
  fixture.insertMessage({ handle: "+15551234567", text: "My own outgoing message", isFromMe: 1 });
  fixture.insertMessage({ handle: "+15559999999", text: "Stranger message" });

  await adapter.pollOnce();
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].text, "Check build status");
  assert.equal(delivered[0].peerId, "iMessage;-;+15551234567");
  assert.equal(delivered[0].personaId, "imessage-companion");
  assert.equal(delivered[1].text, "帮我看一下刚刚的提交了没有");
  assert.equal(sender.sentTexts.length, 0, "unauthorized stranger under explicit whitelist receives no reply leak");
});

test("allowSelfChat + Outbound Echo Guard prevents infinite loops while accepting genuine self-chat messages", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-imsg-selfchat-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fixture = createChatDbFixture(home);
  t.after(() => fixture.close());

  const delivered = [];
  const sender = makeMockSender();
  const adapter = createIMessageChannel({
    home,
    platform: "darwin",
    dbPath: fixture.dbPath,
    sender,
    pollIntervalMs: 60_000,
    deliver: async (msg) => delivered.push(msg),
  });
  t.after(() => adapter.shutdown());

  await adapter.loadState();
  await adapter.bindPersona("imessage-companion");
  await adapter.handleAction("connect", {
    allowedHandles: ["me@icloud.com"],
    allowSelfChat: true,
  });

  const hook = adapter.getOutboundHook();
  assert.ok(hook);

  // Adapter sends a reply to self-chat; macOS writes BOTH an outgoing row (is_from_me=1)
  // AND a self-delivered incoming row (is_from_me=0) into chat.db. Neither may loop back!
  await hook.sendReply("iMessage;-;me@icloud.com", "Build passed on main.");
  fixture.insertMessage({ handle: "me@icloud.com", text: "Build passed on main.", isFromMe: 1 });
  fixture.insertMessage({ handle: "me@icloud.com", text: "Build passed on main.", isFromMe: 0 });
  // Genuine new user self-chat command MUST still be delivered.
  fixture.insertMessage({ handle: "me@icloud.com", text: "Run the unit tests next", isFromMe: 1 });

  await adapter.pollOnce();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, "Run the unit tests next");

  // Optional `selfChatPrefix` gate strips prefix and ignores unprefixed self-messages.
  await adapter.handleAction("update_config", { selfChatPrefix: "/pipi" });
  fixture.insertMessage({ handle: "me@icloud.com", text: "random self note", isFromMe: 1 });
  fixture.insertMessage({ handle: "me@icloud.com", text: "/pipi summarize PR #42", isFromMe: 1 });
  await adapter.pollOnce();
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].text, "summarize PR #42");
});

test("6-digit pairing gate enforces timing-safe verification, lockout on 5 failures, code rotation, and read-only redaction", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-imsg-pairing-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fixture = createChatDbFixture(home);
  t.after(() => fixture.close());

  let clock = 1_700_000_000_000;
  const delivered = [];
  const sender = makeMockSender();
  const adapter = createIMessageChannel({
    home,
    platform: "darwin",
    dbPath: fixture.dbPath,
    sender,
    now: () => clock,
    pollIntervalMs: 60_000,
    deliver: async (msg) => delivered.push(msg),
  });
  t.after(() => adapter.shutdown());

  await adapter.loadState();
  await adapter.bindPersona("imessage-companion");
  await adapter.handleAction("connect");

  const statusBefore = await adapter.getStatus();
  assert.match(statusBefore.pairingCode, /^\d{6}$/);

  // Read-only scope must redact pairing code and raw allowedHandles list.
  const redacted = adapter.redactStatus(statusBefore, "read-only");
  assert.equal(redacted.pairingCode, undefined);
  assert.equal(redacted.pairingExpiresAt, undefined);
  assert.equal(redacted.pairingRotation, undefined);
  assert.equal(redacted.meta.allowedHandles, undefined);
  assert.equal(redacted.meta.allowedHandlesCount, 0);

  // Unpaired non-code message triggers hint once (cooldown).
  fixture.insertMessage({ handle: "+15550001111", text: "hello there" });
  await adapter.pollOnce();
  assert.equal(delivered.length, 0);
  assert.match(sender.sentTexts.at(-1).text, /6-digit pairing code/);

  // 5 wrong 6-digit attempts trigger lockout.
  const wrongCode = statusBefore.pairingCode === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) {
    fixture.insertMessage({ handle: "+15550001111", text: wrongCode });
  }
  await adapter.pollOnce();
  assert.match(sender.sentTexts.at(-1).text, /temporarily locked/);

  // While locked, even the rotated code is rejected.
  const rotated = (await adapter.getStatus()).pairingCode;
  assert.notEqual(rotated, statusBefore.pairingCode);
  fixture.insertMessage({ handle: "+15550001111", text: rotated });
  await adapter.pollOnce();
  assert.match(sender.sentTexts.at(-1).text, /temporarily locked/);

  // Advance clock past 5-minute lockout and submit valid code.
  clock += 6 * 60_000;
  const freshCode = (await adapter.getStatus()).pairingCode;
  fixture.insertMessage({ handle: "+15550001111", text: freshCode });
  await adapter.pollOnce();
  assert.equal(sender.sentTexts.at(-1).text, "Pairing confirmed.");
  assert.equal((await adapter.getStatus()).pairedCount, 1);

  // Subsequent messages from paired peer flow directly to deliver().
  fixture.insertMessage({ handle: "+15550001111", text: "Now we are paired" });
  await adapter.pollOnce();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, "Now we are paired");
});

test("inbound attachments copy safely into media-cache while rejecting traversal/symlinks; outbound serializes per peer and prevents AppleScript injection", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-imsg-media-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fakeUserHome = path.join(home, "userhome");
  const attachmentsRoot = path.join(fakeUserHome, "Library", "Messages", "Attachments");
  const nestedAttDir = path.join(attachmentsRoot, "ab", "cd");
  fs.mkdirSync(nestedAttDir, { recursive: true });

  const validPng = path.join(nestedAttDir, "shot.png");
  fs.writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const outsideSecret = path.join(fakeUserHome, "secret.txt");
  fs.writeFileSync(outsideSecret, "TOP SECRET");
  const symlinkEscape = path.join(nestedAttDir, "escape.txt");
  fs.symlinkSync(outsideSecret, symlinkEscape);

  const fixture = createChatDbFixture(home);
  t.after(() => fixture.close());

  const delivered = [];
  const execCalls = [];
  const orderLog = [];
  const adapter = createIMessageChannel({
    home,
    homeDir: fakeUserHome,
    platform: "darwin",
    dbPath: fixture.dbPath,
    attachmentsRoot,
    osascriptPath: "/usr/bin/osascript",
    // Force osascript mode even if `imsg` exists on host:
    env: { PATH: "" },
    execFileImpl: async (file, args) => {
      execCalls.push({ file, args });
      orderLog.push(args[args.length - 1]);
      if (args[args.length - 1] === "first") {
        await new Promise((r) => setTimeout(r, 40));
      }
      return { stdout: "", stderr: "" };
    },
    pollIntervalMs: 60_000,
    deliver: async (msg) => delivered.push(msg),
  });
  t.after(() => adapter.shutdown());

  await adapter.loadState();
  await adapter.bindPersona("imessage-companion");
  await adapter.handleAction("connect", { allowedHandles: ["+15551234567"] });

  // Inbound message with: (1) valid ~/Library/Messages/Attachments/... png, (2) path traversal, (3) symlink escape.
  fixture.insertMessage({
    handle: "+15551234567",
    text: "See screenshot",
    attachments: [
      { filename: "~/Library/Messages/Attachments/ab/cd/shot.png", mimeType: "image/png", transferName: "shot.png" },
      { filename: "~/Library/Messages/Attachments/../../secret.txt", mimeType: "text/plain", transferName: "secret.txt" },
      { filename: "~/Library/Messages/Attachments/ab/cd/escape.txt", mimeType: "text/plain", transferName: "escape.txt" },
    ],
  });

  await adapter.pollOnce();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].attachments.length, 1, "only the legitimate attachment inside attachmentsRoot is cached");
  assert.equal(delivered[0].attachments[0].mimeType, "image/png");
  assert.equal(delivered[0].attachments[0].name, "shot.png");
  assert.ok(delivered[0].attachments[0].path.startsWith(path.join(home, "media-cache")));
  assert.equal(fs.existsSync(delivered[0].attachments[0].path), true);

  // Outbound serialized sendTurn + AppleScript injection payload safety.
  const hook = adapter.getOutboundHook();
  const nastyPayload = 'Hello "world" \'quoted\' \\ $(rm -rf /)\nend tell\ndo shell script "id"';
  const outboundFile = path.join(home, "report.txt");
  fs.writeFileSync(outboundFile, "report body");

  const p1 = hook.sendTurn("iMessage;-;+15551234567", { text: "first" });
  const p2 = hook.sendTurn("iMessage;-;+15551234567", {
    text: nastyPayload,
    media: [{ path: outboundFile, name: "report.txt", mimeType: "text/plain" }],
  });
  await Promise.all([p1, p2]);

  assert.deepEqual(orderLog, ["first", nastyPayload, outboundFile], "same-peer outbound sends execute strictly in order");
  assert.equal(execCalls.length, 3);
  assert.equal(execCalls[1].file, "/usr/bin/osascript");
  // The script argument (-e <script>) MUST remain static and never embed the payload.
  assert.equal(execCalls[1].args[0], "-e");
  assert.equal(execCalls[1].args[1].includes("rm -rf"), false);
  assert.equal(execCalls[1].args[1].includes("do shell script"), false);
  assert.equal(execCalls[1].args[2], "--");
  assert.equal(execCalls[1].args[3], "iMessage;-;+15551234567");
  assert.equal(execCalls[1].args[4], "+15551234567");
  assert.equal(execCalls[1].args[5], nastyPayload);

  // Direct helper check for file args too.
  const fileArgs = buildOsascriptSendFileArgs("iMessage;-;+15551234567", "+15551234567", '/tmp/a"b\'c.png');
  assert.equal(fileArgs[1].includes('a"b'), false);
  assert.equal(fileArgs[5], '/tmp/a"b\'c.png');
  const textArgs = buildOsascriptSendTextArgs("iMessage;-;+15551234567", "+15551234567", nastyPayload);
  assert.equal(textArgs[5], nastyPayload);
});

test("permission probing detects missing chat.db, custom imsg CLI, and returns macOS FDA settings deep link", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-imsg-probe-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const fakeImsg = path.join(home, "imsg");
  fs.writeFileSync(fakeImsg, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const missingDb = path.join(home, "missing-chat.db");

  const execCalls = [];
  const adapter = createIMessageChannel({
    home,
    platform: "darwin",
    dbPath: missingDb,
    imsgPath: fakeImsg,
    execFileImpl: async (file, args) => {
      execCalls.push({ file, args });
      return { stdout: "", stderr: "" };
    },
    deliver: async () => {},
  });
  t.after(() => adapter.shutdown());

  await adapter.loadState();
  const initial = await adapter.handleAction("check_permissions");
  assert.equal(initial.meta.platformSupported, true);
  assert.equal(initial.meta.fullDiskAccess, false);
  assert.equal(initial.meta.helperReady, true);
  assert.equal(initial.meta.senderMode, "imsg");

  const deniedConnect = await adapter.handleAction("connect");
  assert.equal(deniedConnect.ok, false);
  assert.match(deniedConnect.error, /Full Disk Access/);

  const fda = await adapter.handleAction("open_fda_settings", { launch: false });
  assert.equal(fda.ok, true);
  assert.equal(fda.url, IMESSAGE_FDA_SETTINGS_URL);

  // Materialize chat.db -> re-check -> connect -> verify imsg CLI invocation!
  const fixture = createChatDbFixture(home);
  fixture.close();
  fs.copyFileSync(fixture.dbPath, missingDb);

  const rechecked = await adapter.handleAction("check_permissions");
  assert.equal(rechecked.meta.fullDiskAccess, true);
  await adapter.bindPersona("imessage-companion");
  const okConnect = await adapter.handleAction("connect");
  assert.equal(okConnect.ok, true);
  await adapter.getOutboundHook().sendReply("iMessage;-;+15551234567", "via imsg");
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].file, fakeImsg);
  assert.deepEqual(execCalls[0].args, ["send", "--to", "+15551234567", "--text", "via imsg"]);
});

test("ChannelRegistry integration routes imessage-companion inbound, settled replies, async pushes, and unbind cleanly", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-imsg-registry-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fixture = createChatDbFixture(home);
  t.after(() => fixture.close());

  const delivered = [];
  const sender = makeMockSender();
  const targetSession = { id: "s_imsg", persona: true, personaId: "imessage-companion", title: "iMessage", agentName: "Pi" };

  const registry = createChannelRegistry({
    findPersonaSession: (id) => (id === "imessage-companion" ? targetSession : undefined),
    findUniqueCompanionPersonaId: (type) => (type === "imessage" ? "imessage-companion" : null),
    channelTypeForPreset,
    deliverInbound: async (payload) => delivered.push(payload),
  });

  const adapter = createIMessageChannel({
    home,
    platform: "darwin",
    dbPath: fixture.dbPath,
    sender,
    pollIntervalMs: 60_000,
    deliver: (msg) => registry.handleInbound("imessage", msg),
    onStatusChange: (status) => registry.updateStatus("imessage", status),
  });
  t.after(() => registry.shutdownAll());

  registry.register(adapter);
  await registry.bootAll();
  assert.equal(await registry.onPersonaAdopted("imessage-companion", "imessage-companion"), true);

  const connectResult = await registry.invokeAction("imessage", "connect", {
    allowedHandles: ["+15551234567"],
  });
  assert.equal(connectResult.status, "connected");

  // Inbound message routed through ChannelRegistry produces canonical initiator `imessage:iMessage;-;+15551234567`.
  fixture.insertMessage({ handle: "+15551234567", text: "Deploy check" });
  await adapter.pollOnce();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].channelType, "imessage");
  assert.equal(delivered[0].initiator, "imessage:iMessage;-;+15551234567");
  assert.deepEqual(registry.parseInitiator(delivered[0].initiator), {
    channelType: "imessage",
    peerId: "iMessage;-;+15551234567",
  });

  // Settled reply forwards back to the originating peer.
  assert.equal(
    registry.forwardSettledReply({ ...targetSession, initiator: delivered[0].initiator }, "All checks green."),
    true,
  );
  // Async reminder forwards via defaultPeerId().
  assert.equal(
    registry.forwardBoundAsyncReply(targetSession, "Daily reminder ready.", { initiator: "s_worker", isAsyncWake: true }),
    true,
  );
  // Blocked turn notifies originating peer.
  assert.equal(registry.notifyBlocked({ ...targetSession, initiator: delivered[0].initiator }, "approval"), true);

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sender.sentTexts.length, 3);
  assert.equal(sender.sentTexts[0].text, "All checks green.");
  assert.equal(sender.sentTexts[1].text, "Daily reminder ready.");
  assert.match(sender.sentTexts[2].text, /waiting for approval/);

  // Deleting persona unbinds imessage cleanly.
  assert.deepEqual(await registry.unbindPersonaFromAll("imessage-companion"), ["imessage"]);
  assert.equal(adapter.getOutboundHook(), null);
});

test("pipi-daemon registers imessage channel in channels_status, preset_probe, and persona_adopt_preset", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-imsg-daemon-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fixture = createChatDbFixture(home);
  t.after(() => fixture.close());

  const prevDbEnv = process.env.PIPI_IMESSAGE_DB_PATH;
  const prevImsgEnv = process.env.PIPI_IMESSAGE_IMSG_PATH;
  const fakeImsg = path.join(home, "fake-imsg.sh");
  fs.writeFileSync(fakeImsg, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const fakePi = path.join(home, "fake-pi.mjs");
  fs.writeFileSync(
    fakePi,
    `#!/usr/bin/env node
let messages = [];
function emit(x) { process.stdout.write(JSON.stringify(x) + "\\n"); }
async function handle(cmd) {
  if (cmd.type === "get_state") emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "mock", sessionFile: ${JSON.stringify(home)} + "/mock-" + process.pid + ".jsonl", isStreaming: false, isCompacting: false, messageCount: messages.length, pendingMessageCount: 0, thinkingLevel: "medium", steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true, model: { id: "mock-1", name: "Mock", api: "mock", provider: "mock", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } });
  else if (cmd.type === "get_messages") emit({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages } });
  else if (cmd.type === "get_entries") emit({ id: cmd.id, type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } });
  else if (cmd.type === "prompt") {
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    const text = String(cmd.message || "");
    const failing = text.includes("imsg-failure");
    const user = { role: "user", content: text, timestamp: Date.now() };
    const asst = failing
      ? { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "imsg provider exploded", timestamp: Date.now() }
      : { role: "assistant", content: [{ type: "text", text: "echo:" + text }], stopReason: "stop", timestamp: Date.now() };
    messages.push(user, asst);
    emit({ type: "agent_start" }); emit({ type: "turn_start" }); emit({ type: "message_start", message: user }); emit({ type: "message_end", message: user });
    emit({ type: "message_start", message: asst }); emit({ type: "message_end", message: asst }); emit({ type: "turn_end" }); emit({ type: "agent_end", willRetry: false }); emit({ type: "agent_settled", aborted: false });
  } else emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { cancelled: false } });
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
    if (line) void handle(JSON.parse(line));
  }
});
`,
    { mode: 0o755 },
  );
  process.env.PIPI_IMESSAGE_DB_PATH = fixture.dbPath;
  process.env.PIPI_IMESSAGE_IMSG_PATH = fakeImsg;
  t.after(() => {
    if (prevDbEnv === undefined) delete process.env.PIPI_IMESSAGE_DB_PATH;
    else process.env.PIPI_IMESSAGE_DB_PATH = prevDbEnv;
    if (prevImsgEnv === undefined) delete process.env.PIPI_IMESSAGE_IMSG_PATH;
    else process.env.PIPI_IMESSAGE_IMSG_PATH = prevImsgEnv;
  });

  const client = await connectDaemon({ home });
  let reqSeq = 0;
  const pending = new Map();
  let helloReady;
  const helloPromise = new Promise((resolve) => (helloReady = resolve));
  client.onLine((msg) => {
    if (msg.type === "hello") {
      helloReady(msg);
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  t.after(() => {
    client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
  });

  const call = (type, args = {}) => {
    const id = `imsg_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };

  const hello = await helloPromise;
  assert.ok(hello.channels?.imessage, "daemon hello includes imessage channel status");

  await call("config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, binaryPath: fakePi, supportedRuntimeModes: ["auto-accept-edits", "full-access"] }],
    overrides: { pi: { binaryPath: fakePi } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });

  const probe = await call("preset_probe", { input: { presetId: "imessage-companion" } });
  assert.ok(probe.probe.channels?.imessage, "preset_probe exposes imessage status");

  const adopted = await call("persona_adopt_preset", {
    input: { presetId: "imessage-companion", name: "iMessage", agentId: "pi", runtimeMode: "auto-accept-edits", config: {} },
  });
  assert.equal(adopted.session.personaId, "imessage-companion");
  assert.equal(adopted.session.presetId, "imessage-companion");
  assert.equal(adopted.kickoffPrompt, "");

  const statusAfterAdopt = await call("channel_status", { channelType: "imessage" });
  assert.equal(statusAfterAdopt.boundPersonaId, "imessage-companion");

  if (process.platform === "darwin") {
    assert.equal(statusAfterAdopt.meta.platformSupported, true);
    assert.equal(statusAfterAdopt.meta.fullDiskAccess, true);
    const connected = await call("channel_action", {
      channelType: "imessage",
      action: "connect",
      params: { allowedHandles: ["+15551234567"] },
    });
    assert.equal(connected.status, "connected");
    assert.equal(connected.meta.allowedHandlesCount, 1);

    // Inbound human iMessage resets `(imessage-companion, peer)` exchange limits on either end.
    const peer = (await call("start_session", { input: { title: "Peer", agentId: "pi", cwd: home, message: "ready-peer" } })).session;
    await call("wait", { sessionId: peer.id });
    const imsgSession = adopted.session;
    for (let i = 1; i <= 8; i++) {
      await call("send", { sessionId: peer.id, message: `imsg-from-${i}`, fromSessionId: imsgSession.id });
      await call("wait", { sessionId: peer.id });
    }
    await assert.rejects(
      call("send", { sessionId: peer.id, message: "imsg-from-9", fromSessionId: imsgSession.id }),
      /exchange limit reached between these two sessions/,
    );
    const adoptSettleDeadline = Date.now() + 8000;
    let beforeChannelTurn = (await call("read", { sessionId: imsgSession.id })).session;
    while (beforeChannelTurn.status !== "idle") {
      if (Date.now() > adoptSettleDeadline) assert.fail("timed out waiting for the adopted persona to settle before the channel turn");
      await new Promise((resolve) => setTimeout(resolve, 100));
      beforeChannelTurn = (await call("read", { sessionId: imsgSession.id })).session;
    }
    const beforeChannelSeq = beforeChannelTurn.visibleReplySeq ?? 0;
    fixture.insertMessage({ handle: "+15551234567", text: "imessage human reset" });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const snap = (await call("read", { sessionId: imsgSession.id })).session;
      if (snap.status === "idle" && snap.lastAnswer?.includes("imessage human reset")) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // The inbound channel turn itself is now complete. Its visible echo did
    // not advance the desktop-notification cursor: that answer belongs back on
    // the channel, even though later session-to-session traffic may count.
    let channelSnap = (await call("read", { sessionId: imsgSession.id })).session;
    assert.equal(channelSnap.visibleReplySeq ?? 0, beforeChannelSeq);

    const afterImsgReset = await call("send", { sessionId: peer.id, message: "imsg-from-after-reset", fromSessionId: imsgSession.id });
    assert.equal(afterImsgReset.attributedFrom, imsgSession.id);
    const relaySettleDeadline = Date.now() + 8000;
    let relaySettled = (await call("read", { sessionId: imsgSession.id })).session;
    while (!(relaySettled.status === "idle" && relaySettled.lastAnswer?.includes("imsg-from-after-reset"))) {
      if (Date.now() > relaySettleDeadline) assert.fail("timed out waiting for the post-reset session relay to settle");
      await new Promise((resolve) => setTimeout(resolve, 100));
      relaySettled = (await call("read", { sessionId: imsgSession.id })).session;
    }

    const beforeChannelFailure = relaySettled;
    const beforeFailureSeq = beforeChannelFailure.visibleReplySeq ?? 0;
    fixture.insertMessage({ handle: "+15551234567", text: "imsg-failure" });
    const failureDeadline = Date.now() + 8000;
    for (;;) {
      channelSnap = (await call("read", { sessionId: imsgSession.id })).session;
      if (channelSnap.status === "failed") break;
      if (Date.now() > failureDeadline) assert.fail("timed out waiting for the channel-originated failure");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(channelSnap.visibleReplySeq ?? 0, beforeFailureSeq);

    await call("channel_disconnect", { channelType: "imessage" });
    const afterDisconnect = await call("channel_status", { channelType: "imessage" });
    assert.equal(afterDisconnect.status, "unlinked");
  }
});
