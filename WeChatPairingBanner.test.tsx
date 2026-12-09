import { expect, open, test } from "nsh/test";

// The WeChat companion pairing banner: compact pairing card, one-step QR entry,
// automatic disappearance after pairing, and zero pixels for every other agent.
//
//   nsh test WeChatPairingBanner.test.tsx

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

const launchHarness = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("wechat", "WeChat", now - 60_000, { presetId: "wechat-companion" }),
      ]),
      ...storage,
    },
  });

const openStage = () =>
  open("./dev/WeChatPairingBannerStage.tsx", {
    width: 800,
    height: 600,
    platform: "macos",
    locale: "en-US",
  });

test("state A copies the pairing code and fades away completely when paired", async () => {
  const app = await openStage();
  await app.waitFor("id:wechat-pairing-banner");
  expect(app.count("id:wechat-pairing-banner >> text:654321")).toBe(1);
  expect(app.count("text:Send the code to the WeChat bot to finish linking")).toBe(1);
  expect(app.layout("id:wechat-pairing-banner")!.width).toBeLessThanOrEqual(460);
  expect(app.layout("id:wechat-pairing-banner")!.height).toBeLessThanOrEqual(84);

  await app.press("id:wechat-copy-pairing");
  await app.waitUntil(() => app.clipboard() === "654321");
  await app.waitUntil(() => app.count("id:wechat-copy-pairing >> text:✓ Copied") === 1);
  await app.waitUntil(() => app.count("id:wechat-copy-pairing >> text:Copy pairing code") === 1, { timeout: 3200 });

  await app.press("id:stage-wechat-paired");
  await app.waitFor("text:WeChat paired");
  await app.waitUntil(() => app.count("id:wechat-pairing-banner") === 0 && app.count("id:wechat-pairing-banner-layer") === 0, { timeout: 1200 });
});

test("state B is a compact 42px line for unlinked and expired WeChat sessions", async () => {
  const app = await openStage();
  await app.press("id:stage-wechat-unlinked");
  await app.waitFor("id:wechat-connect-banner");
  expect(app.count("text:WeChat is not connected yet")).toBe(1);
  expect(app.count("id:wechat-scan-connect")).toBe(1);
  expect(Math.round(app.layout("id:wechat-connect-banner")!.height)).toBe(42);

  await app.press("id:stage-wechat-expired");
  await app.waitFor("text:WeChat session expired");
  expect(app.count("text:WeChat is not connected yet")).toBe(0);
  expect(Math.round(app.layout("id:wechat-connect-banner")!.height)).toBe(42);
});

test("non-WeChat personas render zero pixels in every WeChat status", async () => {
  const app = await openStage();
  await app.waitFor("id:wechat-pairing-banner");
  await app.press("id:stage-preset-other");
  await app.waitUntil(() => app.count("id:wechat-pairing-banner-layer") === 0);

  await app.press("id:stage-wechat-unlinked");
  await app.wait(150);
  expect(app.count("id:wechat-connect-banner")).toBe(0);
  expect(app.count("id:wechat-pairing-banner-layer")).toBe(0);

  await app.press("id:stage-wechat-pairing");
  await app.wait(150);
  expect(app.count("id:wechat-pairing-banner")).toBe(0);
  expect(app.count("id:wechat-pairing-banner-layer")).toBe(0);

  await app.press("id:stage-preset-wechat");
  await app.waitFor("id:wechat-pairing-banner");
});

test("scan connect opens the drawer straight into QR login, then the pairing card works in welcome and transcript", async () => {
  const app = await launchHarness();
  await app.press("id:sidebar-persona-wechat");
  await app.waitFor("id:wechat-connect-banner");
  expect(app.count("text:WeChat is not connected yet")).toBe(1);

  await app.press("id:wechat-scan-connect");
  await app.waitFor("id:persona-info-drawer");
  await app.waitFor("text:Scan with WeChat to connect");

  await app.waitFor("id:wechat-pairing-banner", { timeout: 6000 });
  expect(app.count("id:wechat-pairing-banner >> text:654321")).toBe(1);

  await app.press("id:wechat-reset-pairing");
  await app.waitUntil(() => app.count("id:wechat-pairing-banner >> text:123456") === 1, { timeout: 5000 });
  await app.press("id:wechat-copy-pairing");
  await app.waitUntil(() => app.clipboard() === "123456");

  if (app.count("id:persona-drawer-close")) await app.press("id:persona-drawer-close");
  await app.type("id:composer-input", "Hello");
  await app.submit("id:composer-input");
  await app.waitFor("text:Hello");
  await app.waitFor("id:persona-header");
  await app.waitFor("id:wechat-pairing-banner");
  expect(app.count("id:wechat-pairing-banner >> text:123456")).toBe(1);
});

test("ordinary Super Agents and ordinary coding sessions never render the banner", async () => {
  const app = await launchHarness();
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  expect(app.count("id:wechat-pairing-banner-layer")).toBe(0);
  expect(app.count("id:wechat-connect-banner")).toBe(0);
  expect(app.count("id:wechat-pairing-banner")).toBe(0);
});
