import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  channelAttachmentPlan,
  createChannelRegistry,
  redactChannelStatus,
  sanitizeChannelReply,
} from "./channel-registry.mjs";

function makeMockAdapter(type, initial = {}) {
  let state = {
    channelType: type,
    status: "unlinked",
    boundPersonaId: null,
    accountId: null,
    pairedCount: 0,
    ...initial,
  };
  const calls = {
    loadState: 0,
    start: 0,
    stop: 0,
    shutdown: 0,
    disconnect: 0,
    bindPersona: [],
    unbindPersona: [],
    sendTurn: [],
    sendReply: [],
    sendMedia: [],
    actions: [],
  };
  let defaultPeer = initial.defaultPeer ?? null;

  const adapter = {
    type,
    displayName: initial.displayName ?? type,
    calls,
    setState(patch) {
      state = { ...state, ...patch };
    },
    setDefaultPeer(peerId) {
      defaultPeer = peerId;
    },
    async loadState() {
      calls.loadState += 1;
      if (initial.throwOnLoad) throw new Error(`${type} load failed`);
    },
    async start() {
      calls.start += 1;
    },
    async stop() {
      calls.stop += 1;
    },
    async shutdown() {
      calls.shutdown += 1;
      if (initial.throwOnShutdown) throw new Error(`${type} shutdown failed`);
    },
    async getStatus() {
      return { ...state };
    },
    redactStatus: initial.redactStatus,
    async bindPersona(personaId) {
      calls.bindPersona.push(personaId);
      state = { ...state, boundPersonaId: personaId };
    },
    async unbindPersona(personaId) {
      calls.unbindPersona.push(personaId);
      if (personaId && state.boundPersonaId !== personaId) return false;
      state = { ...state, boundPersonaId: null };
      return true;
    },
    getOutboundHook() {
      if (state.status !== "connected" || !state.boundPersonaId) return null;
      const hook = {
        channelType: type,
        personaId: state.boundPersonaId,
        defaultPeerId: () => defaultPeer,
        sendReply: async (peerId, text) => {
          calls.sendReply.push({ peerId, text });
        },
        sendMedia: async (peerId, media) => {
          calls.sendMedia.push({ peerId, media });
        },
      };
      if (initial.useSendTurn !== false) {
        hook.sendTurn = async (peerId, payload) => {
          calls.sendTurn.push({ peerId, ...payload });
        };
      }
      return hook;
    },
    async disconnect() {
      calls.disconnect += 1;
      state = { ...state, status: "unlinked", accountId: null };
    },
    async handleAction(action, params) {
      calls.actions.push({ action, params });
      if (initial.handleAction) return initial.handleAction(action, params, state, (next) => { state = { ...state, ...next }; });
      return { ok: true, action, params };
    },
  };
  return adapter;
}

test("ChannelRegistry validates adapter registration and rejects reserved or duplicate types", () => {
  const registry = createChannelRegistry();
  assert.throws(() => registry.register(null), /must be an object/);
  assert.throws(() => registry.register(makeMockAdapter("group")), /invalid channel adapter type/);
  assert.throws(() => registry.register(makeMockAdapter("user")), /invalid channel adapter type/);
  assert.throws(() => registry.register(makeMockAdapter("external")), /invalid channel adapter type/);
  assert.throws(() => registry.register(makeMockAdapter("Bad_Type")), /invalid channel adapter type/);
  assert.throws(() => registry.register({ type: "wechat" }), /missing required method/);

  const wechat = makeMockAdapter("wechat");
  registry.register(wechat);
  assert.deepEqual(registry.types(), ["wechat"]);
  assert.throws(() => registry.register(makeMockAdapter("wechat")), /already registered/);
});

test("ChannelRegistry parses canonical and composite peer initiators with strict namespace isolation", () => {
  const registry = createChannelRegistry();
  registry.register(makeMockAdapter("wechat"));
  registry.register(makeMockAdapter("mock-slack"));

  assert.deepEqual(registry.parseInitiator("wechat:wxid_123"), {
    channelType: "wechat",
    peerId: "wxid_123",
  });
  assert.deepEqual(registry.parseInitiator("mock-slack:thread:C0123:1730000.123"), {
    channelType: "mock-slack",
    peerId: "thread:C0123:1730000.123",
  });
  assert.equal(registry.routeKeyForInitiator("mock-slack:thread:C0123:1730000.123"), "mock-slack:thread:C0123:1730000.123");

  // Unregistered channels, groups, ordinary sessions, and empty peer IDs never match.
  assert.equal(registry.parseInitiator("group:grp_1"), undefined);
  assert.equal(registry.parseInitiator("s_abc123"), undefined);
  assert.equal(registry.parseInitiator("user"), undefined);
  assert.equal(registry.parseInitiator("telegram:12345"), undefined);
  assert.equal(registry.parseInitiator("wechat:"), undefined);
  assert.equal(registry.routeKeyForInitiator("group:grp_1"), undefined);
});

test("ChannelRegistry lifecycle: bootAll self-heals unique companion, starts ready adapters, and shutdownAll isolates errors", async () => {
  const broadcasts = [];
  const wechat = makeMockAdapter("wechat", { status: "connected", accountId: "wx_1", boundPersonaId: null });
  const slack = makeMockAdapter("mock-slack", {
    status: "connected",
    accountId: "T_1",
    boundPersonaId: null,
    throwOnShutdown: true,
  });
  const errors = [];
  const registry = createChannelRegistry({
    findUniqueCompanionPersonaId: (channelType) => (channelType === "wechat" ? "wx-companion" : null),
    onStatusChange: (channelType, status) => broadcasts.push({ channelType, status }),
    logger: { error: (...args) => errors.push(args) },
  });
  registry.register(wechat);
  registry.register(slack);

  await registry.bootAll();

  assert.equal(wechat.calls.loadState, 1);
  assert.equal(slack.calls.loadState, 1);
  assert.deepEqual(wechat.calls.bindPersona, ["wx-companion"]);
  assert.equal(wechat.calls.start, 1);
  // Ambiguous / no unique companion for mock-slack: stays unbound and does not start polling/socket.
  assert.deepEqual(slack.calls.bindPersona, []);
  assert.equal(slack.calls.start, 0);
  assert.equal(broadcasts.length, 2);
  assert.equal(registry.cachedStatus("wechat").boundPersonaId, "wx-companion");
  assert.equal(registry.cachedStatus("mock-slack").boundPersonaId, null);

  await registry.shutdownAll();
  assert.equal(wechat.calls.shutdown, 1);
  assert.equal(slack.calls.shutdown, 1);
  assert.equal(errors.length, 1);
});

test("ChannelRegistry inbound delivery builds attachment plan and routes to bound persona session", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-channel-reg-"));
  const imgPath = path.join(tmpDir, "photo.png");
  const docPath = path.join(tmpDir, "notes.pdf");
  fs.writeFileSync(imgPath, Buffer.from([1, 2, 3, 4]));
  fs.writeFileSync(docPath, Buffer.from("hello world"));

  try {
    const plan = channelAttachmentPlan([
      { path: imgPath, name: "photo.png", mimeType: "image/png" },
      { path: docPath, name: "notes.pdf", mimeType: "application/pdf" },
    ]);
    assert.equal(plan.images.length, 1);
    assert.equal(plan.images[0].bytes, 4);
    assert.equal(plan.images[0].kind, "image");
    assert.equal(plan.files.length, 1);
    assert.equal(plan.files[0].bytes, 11);
    assert.equal(plan.files[0].kind, "file");

    const delivered = [];
    const targetSession = { id: "s_p1", persona: true, personaId: "p1" };
    const registry = createChannelRegistry({
      findPersonaSession: (id) => (id === "p1" ? targetSession : undefined),
      deliverInbound: async (payload) => { delivered.push(payload); },
    });
    registry.register(makeMockAdapter("wechat"));

    const ok = await registry.handleInbound("wechat", {
      personaId: "p1",
      peerId: "wx_user_1",
      text: "check this photo",
      attachments: [{ path: imgPath, name: "photo.png", mimeType: "image/png" }],
    });
    assert.equal(ok, true);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].channelType, "wechat");
    assert.equal(delivered[0].target, targetSession);
    assert.equal(delivered[0].initiator, "wechat:wx_user_1");
    assert.equal(delivered[0].attachments.images.length, 1);

    const missing = await registry.handleInbound("wechat", {
      personaId: "nonexistent",
      peerId: "wx_user_1",
      text: "ignored",
    });
    assert.equal(missing, false);
    assert.equal(delivered.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ChannelRegistry sanitizes replies and isolates multi-channel outbound hooks without cross-talk", async () => {
  assert.equal(sanitizeChannelReply("<pipi-noop/>"), "");
  assert.equal(sanitizeChannelReply("<pipi-noop>"), "");
  assert.equal(sanitizeChannelReply("\u200b<pipi-noop>\ufeff"), "");
  assert.equal(sanitizeChannelReply("<pipi-message>internal</pipi-message>"), "");
  assert.equal(sanitizeChannelReply("<USER_REQUEST>foo</USER_REQUEST>"), "");
  assert.equal(sanitizeChannelReply("<pipi-event>bar</pipi-event>"), "");
  assert.equal(sanitizeChannelReply("  Hello from Pip!  "), "Hello from Pip!");

  const wechat = makeMockAdapter("wechat", {
    status: "connected",
    boundPersonaId: "p-wx",
    defaultPeer: "wx_peer_default",
  });
  const slack = makeMockAdapter("mock-slack", {
    status: "connected",
    boundPersonaId: "p-slack",
    defaultPeer: "dm:D999",
    useSendTurn: false,
  });

  const registry = createChannelRegistry();
  registry.register(wechat);
  registry.register(slack);

  // 1. Direct settled reply to WeChat never touches Slack.
  const handledWx = registry.forwardSettledReply(
    { persona: true, personaId: "p-wx", initiator: "wechat:wx_peer_a" },
    "WeChat answer",
    false,
    [{ path: "/tmp/a.png", kind: "image" }],
  );
  assert.equal(handledWx, true);

  // 2. Direct settled reply to Slack (fallback sendReply + sendMedia) never touches WeChat.
  const handledSlack = registry.forwardSettledReply(
    { persona: true, personaId: "p-slack", initiator: "mock-slack:thread:C123:1730000.123" },
    "Slack thread answer",
    false,
    [{ path: "/tmp/b.pdf", kind: "file" }],
  );
  assert.equal(handledSlack, true);

  // 3. Ordinary desktop turn returns false so desktop handles unread normally.
  assert.equal(
    registry.forwardSettledReply({ persona: true, personaId: "p-wx", initiator: "user" }, "Desktop reply"),
    false,
  );

  // 4. Async wake for p-wx pushes ONLY to WeChat defaultPeerId, never to Slack.
  const asyncWx = registry.forwardBoundAsyncReply(
    { persona: true, personaId: "p-wx" },
    "Reminder fired",
    { initiator: "s_worker_1", isAsyncWake: true },
  );
  assert.equal(asyncWx, true);

  // 5. Async wake when persona is bound to BOTH adapters fans out to both cleanly.
  await slack.bindPersona("p-wx");
  const asyncBoth = registry.forwardBoundAsyncReply(
    { persona: true, personaId: "p-wx" },
    "Shared reminder",
    { initiator: "s_worker_2", isAsyncWake: true },
  );
  assert.equal(asyncBoth, true);

  // 6. Blocked turn notifies only the originating channel peer.
  const blocked = registry.notifyBlocked(
    { title: "Slack Bot", agentName: "Claude", personaId: "p-wx", initiator: "mock-slack:dm:D111" },
    "approval",
  );
  assert.equal(blocked, true);

  await new Promise((r) => setTimeout(r, 10));

  assert.equal(wechat.calls.sendTurn.length, 3);
  assert.equal(wechat.calls.sendTurn[0].peerId, "wx_peer_a");
  assert.equal(wechat.calls.sendTurn[0].text, "WeChat answer");
  assert.equal(wechat.calls.sendTurn[1].peerId, "wx_peer_default");
  assert.equal(wechat.calls.sendTurn[1].text, "Reminder fired");
  assert.equal(wechat.calls.sendTurn[2].peerId, "wx_peer_default");
  assert.equal(wechat.calls.sendTurn[2].text, "Shared reminder");

  assert.equal(slack.calls.sendReply.length, 3);
  assert.equal(slack.calls.sendReply[0].peerId, "thread:C123:1730000.123");
  assert.equal(slack.calls.sendReply[0].text, "Slack thread answer");
  assert.equal(slack.calls.sendMedia.length, 1);
  assert.equal(slack.calls.sendReply[1].peerId, "dm:D999");
  assert.equal(slack.calls.sendReply[1].text, "Shared reminder");
  assert.equal(slack.calls.sendReply[2].peerId, "dm:D111");
  assert.match(slack.calls.sendReply[2].text, /waiting for approval/);
});

test("ChannelRegistry persona adoption, heal-on-connect, unbindPersonaFromAll, and read-only redaction", async () => {
  const sessions = new Map([
    ["p-wx", { persona: true, personaId: "p-wx" }],
    ["p-slack", { persona: true, personaId: "p-slack" }],
  ]);
  const wechat = makeMockAdapter("wechat", {
    status: "connected",
    pairingCode: "654321",
    pairingExpiresAt: 999999,
    pairingRotation: 2,
    accountId: "wx_bot",
  });
  const slack = makeMockAdapter("mock-slack", {
    status: "connected",
    botToken: "xoxb-secret",
    appToken: "xapp-secret",
    customSecret: "top-secret",
    accountId: "T_123",
    redactStatus: (status) => {
      const next = { ...status };
      delete next.customSecret;
      return next;
    },
  });

  const registry = createChannelRegistry({
    findPersonaSession: (id) => sessions.get(id),
    channelTypeForPreset: (presetId) => {
      if (presetId === "wechat-companion") return "wechat";
      if (presetId === "slack-companion") return "mock-slack";
      return undefined;
    },
  });
  registry.register(wechat);
  registry.register(slack);

  // Preset adoption binds only the matching channel.
  assert.equal(await registry.onPersonaAdopted("wechat-companion", "p-wx"), true);
  assert.equal(await registry.onPersonaAdopted("repo-auditor", "p-other"), false);
  assert.equal((await registry.getStatus("wechat")).boundPersonaId, "p-wx");
  assert.equal((await registry.getStatus("mock-slack")).boundPersonaId, null);

  // Connect self-heal binds requested persona when unbound.
  const healed = await registry.healPersonaBindingAfterConnect("mock-slack", "p-slack");
  assert.equal(healed.boundPersonaId, "p-slack");

  // Read-only redaction strips default secrets + adapter-custom secrets.
  const roWechat = await registry.getStatus("wechat", "read-only");
  assert.equal(roWechat.pairingCode, undefined);
  assert.equal(roWechat.pairingExpiresAt, undefined);
  assert.equal(roWechat.pairingRotation, undefined);
  assert.equal(roWechat.accountId, "wx_bot");

  const roSlack = await registry.getStatus("mock-slack", "read-only");
  assert.equal(roSlack.botToken, undefined);
  assert.equal(roSlack.appToken, undefined);
  assert.equal(roSlack.customSecret, undefined);
  assert.equal(roSlack.accountId, "T_123");

  // Full-control preserves pairing code for operator UI.
  const fcWechat = redactChannelStatus("wechat", await wechat.getStatus(), "full-control", wechat);
  assert.equal(fcWechat.pairingCode, "654321");

  // Deleting a persona unbinds only adapters bound to that persona.
  const unbound = await registry.unbindPersonaFromAll("p-wx");
  assert.deepEqual(unbound, ["wechat"]);
  assert.equal((await registry.getStatus("wechat")).boundPersonaId, null);
  assert.equal((await registry.getStatus("mock-slack")).boundPersonaId, "p-slack");
});
