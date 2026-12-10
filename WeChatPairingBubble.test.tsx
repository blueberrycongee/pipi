import { expect, open, test, type App } from "nsh/test";

// Conversational-first WeChat pairing bubble: inline QR login inside native
// incoming gray bubbles, one-click pairing code capsule, natural confirmation
// without Hero bounce or toasts, Keep-Alive poll cancellation, split-pane
// fit down to 280px, and zero pixels for every other agent.
//
//   nsh test WeChatPairingBubble.test.tsx

const now = Date.now();

const personaSeed = (personaId: string, title: string, createdAt: number, extra: Record<string, unknown> = {}) => ({
  id: `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  unreadCount: 0,
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
  ...extra,
});

const launchHarness = (storage: Record<string, string> = {}, width = 1180, height = 920) =>
  open("./Harness.tsx", {
    width,
    height,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("wechat-companion", "WeChat", now - 60_000, { presetId: "wechat-companion" }),
      ]),
      ...storage,
    },
  });

const openStage = () =>
  open("./dev/WeChatPairingBubbleStage.tsx", {
    width: 800,
    height: 600,
    platform: "macos",
    locale: "en-US",
  });

const wechatProbe = (app: App) =>
  JSON.parse(app.storage()["harness.wechatProbe"] ?? "{}") as {
    status?: { status?: string; boundPersonaId?: string; pairedCount?: number; pairingCode?: string };
    bindCalls?: string[];
    pollCalls?: number;
  };

test("pairing bubble copies the code, transitions to a toast-free confirmation bubble, and exits on the next real row", async () => {
  const app = await openStage();
  await app.waitFor("id:wechat-pairing-bubble");
  expect(app.count("id:wechat-pairing-bubble >> text:654321")).toBe(1);
  expect(app.count("id:wechat-pairing-code")).toBe(1);
  expect(app.count("text:WeChat is connected. Send this code to the WeChat bot to finish pairing.")).toBe(1);

  await app.press("id:wechat-copy-pairing");
  await app.waitUntil(() => app.clipboard() === "654321");
  await app.waitUntil(() => app.count("id:wechat-copy-pairing >> text:Copied") === 1);
  await app.waitUntil(() => app.count("id:wechat-copy-pairing >> text:Copy") === 1, { timeout: 3200 });

  // 0 → 1 pairing transition shows the pure-text confirmation bubble with zero Toast.
  await app.press("id:stage-wechat-paired");
  await app.waitFor("id:wechat-paired-bubble");
  expect(app.count("text:Connected. You can message me directly from WeChat now.")).toBe(1);
  expect(app.count("text:WeChat paired")).toBe(0);
  expect(app.count("id:wechat-pairing-bubble")).toBe(0);

  // When the next real message arrives, the confirmation bubble exits naturally.
  await app.press("id:stage-row-inc");
  await app.waitUntil(() => app.count("id:wechat-paired-bubble") === 0 && app.count("id:wechat-bubble-row") === 0);
});

test("connect bubble covers unlinked and expired copy, read-only strips empty pairing codes, and non-WeChat personas render zero pixels", async () => {
  const app = await openStage();
  await app.press("id:stage-wechat-unlinked");
  await app.waitFor("id:wechat-connect-bubble");
  expect(app.count("text:WeChat isn't connected yet. Scan a QR code and you can message me there anytime.")).toBe(1);
  expect(app.count("id:wechat-scan-connect >> text:Scan QR code")).toBe(1);

  await app.press("id:stage-wechat-expired");
  await app.waitFor("text:Your WeChat session expired. Scan again to reconnect.");
  expect(app.count("id:wechat-scan-connect >> text:Scan to reconnect")).toBe(1);

  // Read-only client (connected, pairedCount 0, no pairingCode) renders nothing.
  await app.press("id:stage-wechat-readonly");
  await app.waitUntil(() => app.count("id:wechat-bubble-row") === 0);

  // Non-WeChat persona renders zero pixels in every WeChat status.
  await app.press("id:stage-wechat-pairing");
  await app.waitFor("id:wechat-pairing-bubble");
  await app.press("id:stage-preset-other");
  await app.waitUntil(() => app.count("id:wechat-bubble-row") === 0);

  await app.press("id:stage-wechat-unlinked");
  await app.wait(120);
  expect(app.count("id:wechat-bubble-row")).toBe(0);

  await app.press("id:stage-preset-wechat");
  await app.waitFor("id:wechat-connect-bubble");
});

test("0-row WeChat companion enters transcript directly, expands QR inline, pairs without Hero bounce, and dismisses confirmation on first message", async () => {
  const app = await launchHarness({
    "harness.wechatQrScript": JSON.stringify(["scanned", "connected"]),
    "harness.wechatPairAfterMs": "1200",
  });
  await app.press("id:sidebar-persona-wechat-companion");
  await app.waitFor("id:wechat-connect-bubble");
  expect(app.count("id:persona-header")).toBe(1);
  expect(app.count("id:composer-docked")).toBe(1);
  expect(app.count("id:persona-welcome-avatar")).toBe(0);
  expect(app.count("id:agent-space")).toBe(0);

  // Inline QR expansion stays in the conversation — never jumps to Agent Space.
  await app.press("id:wechat-scan-connect");
  await app.waitFor("id:wechat-qr-bubble");
  expect(app.count("id:agent-space")).toBe(0);
  await app.waitFor("text:Scanned — confirm on your phone", { timeout: 4000 });

  // Scanning finishes into the pairing double-bubble and binds personaId once.
  await app.waitFor("id:wechat-pairing-bubble", { timeout: 6000 });
  expect(app.count("id:wechat-pairing-bubble >> text:654321")).toBe(1);
  expect(app.count("id:wechat-pairing-code")).toBe(1);
  await app.waitUntil(
    () => wechatProbe(app).status?.boundPersonaId === "wechat-companion" && wechatProbe(app).bindCalls?.includes("wechat-companion") === true,
    { timeout: 5000 },
  );
  expect(wechatProbe(app).bindCalls).toEqual(["wechat-companion"]);

  // One-click copy and pairing code reset right inside the bubble.
  await app.press("id:wechat-copy-pairing");
  await app.waitUntil(() => app.clipboard() === "654321");
  await app.press("id:wechat-reset-pairing");
  await app.waitUntil(() => app.count("id:wechat-pairing-bubble >> text:123456") === 1, { timeout: 5000 });

  // 0 → 1 pairing transition shows confirmation bubble with zero toast and zero bounce to HeroStage.
  await app.waitFor("id:wechat-paired-bubble", { timeout: 5000 });
  expect(app.count("text:Connected. You can message me directly from WeChat now.")).toBe(1);
  expect(app.count("text:WeChat paired")).toBe(0);
  expect(app.count("id:persona-welcome-avatar")).toBe(0);
  expect(app.count("id:composer-docked")).toBe(1);
  expect(app.count("id:persona-header")).toBe(1);

  // Sending the first real message keeps the docked composer in place and retires the confirmation bubble.
  await app.type("id:composer-input", "Hello");
  await app.submit("id:composer-input");
  await app.waitFor("text:Hello");
  await app.waitUntil(() => app.count("id:wechat-paired-bubble") === 0, { timeout: 4000 });
  expect(app.count("id:composer-docked")).toBe(1);
  expect(app.count("id:persona-header")).toBe(1);
}, 60000);

test("switching away from an active QR stops Keep-Alive background polling immediately and collapses on return", async () => {
  const app = await launchHarness({
    "harness.wechatQrScript": JSON.stringify(["waiting", "waiting", "waiting", "waiting", "waiting"]),
  });
  await app.press("id:sidebar-persona-wechat-companion");
  await app.waitFor("id:wechat-connect-bubble");

  await app.press("id:wechat-scan-connect");
  await app.waitFor("id:wechat-qr-bubble");
  await app.waitUntil(() => (wechatProbe(app).pollCalls ?? 0) >= 1, { timeout: 5000 });

  // Switch away to Pip: WeChat surface stays alive in the Keep-Alive pool, but polling must stop immediately.
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-welcome-avatar");
  const pollsAfterLeave = wechatProbe(app).pollCalls ?? 0;
  await app.wait(2600);
  expect(wechatProbe(app).pollCalls ?? 0).toBe(pollsAfterLeave);

  // Returning shows the clean collapsed connect bubble instead of a stale QR code.
  await app.press("id:sidebar-persona-wechat-companion");
  await app.waitFor("id:wechat-connect-bubble");
  expect(app.count("id:wechat-qr-bubble")).toBe(0);
}, 45000);

test("QR expired and error phases render in-bubble recovery actions and allow collapsing", async () => {
  const expiredApp = await launchHarness({
    "harness.wechatQrScript": JSON.stringify(["expired"]),
  });
  await expiredApp.press("id:sidebar-persona-wechat-companion");
  await expiredApp.waitFor("id:wechat-connect-bubble");
  await expiredApp.press("id:wechat-scan-connect");
  await expiredApp.waitFor("id:wechat-qr-refresh", { timeout: 5000 });
  expect(expiredApp.count("text:QR code expired.")).toBe(1);
  await expiredApp.press("id:wechat-qr-cancel");
  await expiredApp.waitFor("id:wechat-connect-bubble");

  const errorApp = await launchHarness({
    "harness.wechatQrScript": JSON.stringify(["error"]),
  });
  await errorApp.press("id:sidebar-persona-wechat-companion");
  await errorApp.waitFor("id:wechat-connect-bubble");
  await errorApp.press("id:wechat-scan-connect");
  await errorApp.waitFor("id:wechat-qr-retry", { timeout: 5000 });
  expect(errorApp.count("text:Could not load QR code. Try again shortly.")).toBe(1);
}, 45000);

test("startup already-paired status never falsely triggers confirmation, yet still heals missing persona binding once", async () => {
  const app = await launchHarness({
    "harness.wechat": JSON.stringify({ status: "connected", accountId: "fake-wechat-bot", pairedCount: 1 }),
  });
  await app.press("id:sidebar-persona-wechat-companion");
  await app.waitFor("id:persona-welcome-avatar");
  expect(app.count("id:wechat-paired-bubble")).toBe(0);
  expect(app.count("id:wechat-bubble-row")).toBe(0);
  await app.waitUntil(() => wechatProbe(app).status?.boundPersonaId === "wechat-companion", { timeout: 5000 });
  expect(wechatProbe(app).bindCalls).toEqual(["wechat-companion"]);
}, 30000);

test("reconnecting an expired already-paired session transitions straight to the confirmation bubble", async () => {
  const app = await launchHarness({
    "harness.wechat": JSON.stringify({
      status: "expired",
      accountId: "fake-wechat-bot",
      pairedCount: 1,
      boundPersonaId: "wechat-companion",
    }),
  });
  await app.press("id:sidebar-persona-wechat-companion");
  await app.waitFor("id:wechat-connect-bubble");
  expect(app.count("text:Your WeChat session expired. Scan again to reconnect.")).toBe(1);
  expect(app.count("id:wechat-scan-connect >> text:Scan to reconnect")).toBe(1);

  await app.press("id:wechat-scan-connect");
  await app.waitFor("id:wechat-qr-bubble");
  await app.waitFor("id:wechat-paired-bubble", { timeout: 6000 });
  expect(app.count("id:wechat-pairing-bubble")).toBe(0);
  expect(app.count("text:Connected. You can message me directly from WeChat now.")).toBe(1);
}, 45000);

test("existing transcript keeps the WeChat bubble at the end and shows QR inside the viewport", async () => {
  const app = await launchHarness({
    "harness.scenario": "stream",
    "harness.wechat": JSON.stringify({ status: "expired", pairedCount: 1, boundPersonaId: "wechat-companion" }),
    "harness.wechatQrScript": JSON.stringify(["waiting", "waiting", "waiting"]),
  });
  await app.press("id:sidebar-persona-wechat-companion");
  await app.waitFor("id:wechat-connect-bubble");
  await app.type("id:composer-input", "Ping before reconnect");
  await app.submit("id:composer-input");
  await app.waitFor("text:Ping before reconnect");
  await app.waitFor("text:Here is the plan.");
  await app.waitFor("id:wechat-connect-bubble");

  await app.press("id:wechat-scan-connect");
  await app.waitFor("id:wechat-qr-bubble");
  const qrBox = app.layout("id:wechat-qr-bubble")!;
  const composerBox = app.layout("id:composer-docked")!;
  expect(qrBox.height).toBeGreaterThan(150);
  expect(qrBox.y + qrBox.height).toBeLessThanOrEqual(composerBox.y + 40);
}, 45000);

test("split pane renders WeChat bubbles cleanly down to 280px narrow width, and isolates ordinary agents", async () => {
  const app = await launchHarness(
    {
      "harness.wechat": JSON.stringify({
        status: "connected",
        accountId: "fake-wechat-bot",
        pairingCode: "654321",
        pairedCount: 0,
        boundPersonaId: "wechat-companion",
      }),
    },
    900,
    780,
  );
  // Ordinary Super Agents never render WeChat bubbles.
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  expect(app.count("id:wechat-bubble-row")).toBe(0);
  expect(app.count("id:persona-welcome-engine")).toBe(0);

  // Drag Researcher into split first to verify clean localized welcome without internal `Pi · persona` fallback.
  await app.dragAndHold("id:sidebar-persona-researcher", { x: 760, y: 180 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Hey, I'm Researcher.");
  expect(app.count("id:split-persona-welcome-engine")).toBe(0);
  expect(app.count("id:split-composer-engine")).toBe(1);
  expect(app.count("id:split-pane >> text:Pi · researcher")).toBe(0);

  // Now drag WeChat companion into split and squeeze the split pane down to its 280px floor.
  await app.dragAndHold("id:sidebar-persona-wechat-companion", { x: 760, y: 180 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> id:wechat-pairing-bubble");
  await app.drag("id:split-resize-sash-hit", { x: 300 });
  await app.wait(220);

  const splitBox = app.layout("id:split-pane")!;
  const bubbleBox = app.layout("id:split-pane >> id:wechat-pairing-bubble")!;
  expect(Math.round(splitBox.width)).toBeLessThanOrEqual(285);
  expect(bubbleBox.x).toBeGreaterThanOrEqual(splitBox.x);
  expect(bubbleBox.x + bubbleBox.width).toBeLessThanOrEqual(splitBox.x + splitBox.width + 1);
}, 60000);

test("280px narrow split pane fits inline QR bubble cleanly without clipping", async () => {
  const app = await launchHarness(
    {
      "harness.wechatQrScript": JSON.stringify(["waiting", "waiting", "waiting"]),
    },
    900,
    780,
  );
  await app.dragAndHold("id:sidebar-persona-wechat-companion", { x: 760, y: 180 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor("id:split-pane >> id:wechat-connect-bubble");
  await app.drag("id:split-resize-sash-hit", { x: 300 });
  await app.wait(220);

  await app.press("id:split-pane >> id:wechat-scan-connect");
  await app.waitFor("id:split-pane >> id:wechat-qr-bubble");
  await app.wait(150);
  const splitBox = app.layout("id:split-pane")!;
  const qrBox = app.layout("id:split-pane >> id:wechat-qr-bubble")!;
  expect(Math.round(splitBox.width)).toBeLessThanOrEqual(285);
  expect(qrBox.x).toBeGreaterThanOrEqual(splitBox.x);
  expect(qrBox.x + qrBox.width).toBeLessThanOrEqual(splitBox.x + splitBox.width + 1);
}, 60000);

test("creating a WeChat companion preset sends zero LLM kickoff and lands straight on the connect bubble", async () => {
  const app = await launchHarness({
    "harness.presetKickoffFail": "1",
  });
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:create-template-wechat-companion");
  await app.press("id:create-template-wechat-companion");
  await app.waitFor("id:preset-wechat-qr-start");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0, { timeout: 8000 });
  await app.waitFor("id:wechat-connect-bubble", { timeout: 5000 });
  await app.wait(300);
  expect(app.count("text:The preset was created, but its first run could not start.")).toBe(0);
}, 60000);
