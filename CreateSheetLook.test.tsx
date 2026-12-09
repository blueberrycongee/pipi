import { expect, open, test } from "nsh/test";

// macOS visual acceptance for the unified create panel and WeChat pairing banner:
//
//   nsh test CreateSheetLook.test.tsx --target macos

type Scheme = "light" | "dark";

async function shot(app: any, path: string) {
  try {
    await app.screenshot(path);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "a screenshot needs a real platform, which draws the app: run the test with `--target`") throw error;
  }
}

const now = Date.now();

const personaSeed = (personaId: string, title: string, description: string, extra: Record<string, unknown> = {}) => ({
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
  createdAt: now - 80_000,
  lastActive: now - 10_000,
  description,
  ...extra,
});

const TEN_ENGINES = ["pi", "claude", "codex", "devin", "cursor", "opencode", "gemini", "copilot", "grok", "goose"];

const launch = (colorScheme: Scheme) =>
  open("./Harness.tsx", {
    width: 1280,
    height: 860,
    platform: "macos",
    locale: "zh-CN",
    colorScheme,
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "harness.agents": JSON.stringify(TEN_ENGINES),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", "主对话"),
        personaSeed("researcher", "研究员", "查资料，并逐条给出来源"),
        personaSeed("wechat", "微信助理", "通过微信收发消息", { presetId: "wechat-companion", coat: "shiba" }),
      ]),
      "pipi.prefs.v1": JSON.stringify({ appearance: colorScheme, language: "zh" }),
    },
  });

for (const colorScheme of ["light", "dark"] as const) {
  test(`Wave 6 create flow progressive disclosure & WeChat pairing banner ${colorScheme}`, async () => {
    const app = await launch(colorScheme);
    await app.waitFor("id:sidebar-personas");

    // 1. WeChat companion conversation — State B (unlinked 42px compact bar)
    await app.press("id:sidebar-persona-wechat");
    await app.waitFor("id:wechat-connect-banner");
    await app.wait(280);
    await shot(app, `.nsh/shots/create-w6-6-wechat-banner-unlinked-${colorScheme}.png`);

    // 2. WeChat companion conversation — State A (connected, pairing code floating banner)
    await app.press("id:wechat-scan-connect");
    await app.waitFor("id:persona-info-drawer");
    await app.waitFor("id:wechat-pairing-banner", { timeout: 6000 });
    // Close drawer so the banner sits cleanly over the full conversation stage.
    await app.press("id:persona-drawer-close");
    await app.waitUntil(() => app.count("id:persona-info-drawer") === 0);
    await app.wait(320);
    await shot(app, `.nsh/shots/create-w6-5-wechat-banner-pairing-${colorScheme}.png`);

    // 3. CreateSheet — golden dimensions (780×560, 268px preview)
    await app.press("id:sidebar-create");
    await app.waitFor("id:create-option-blank");
    await app.wait(280);
    const panel = app.layout("id:create-sheet")!;
    expect(Math.round(panel.width)).toBe(780);
    expect(Math.round(panel.height)).toBe(560);
    expect(Math.round(app.layout("id:create-preview")!.width)).toBe(268);

    // 4. Blank Super Agent configure main page (0-scroll 2-row summary card)
    await app.press("id:create-option-blank");
    await app.waitFor("id:persona-create-form");
    await app.type("id:persona-name-input", "暗坑猎手");
    await app.waitFor("id:create-preview-name");
    await app.wait(280);
    await shot(app, `.nsh/shots/create-w6-2-blank-main-${colorScheme}.png`);

    // 5. Look sub-view (5-column large coat grid + live left preview sync)
    await app.press("id:persona-look-row");
    await app.waitFor("id:persona-look-subview");
    await app.press("id:persona-create-coat-shiba");
    await app.wait(280);
    await shot(app, `.nsh/shots/create-w6-3-look-subview-${colorScheme}.png`);

    // Back to main, then into Engine & model sub-view with 10 engines expanded + fixed bottom Effort
    await app.press("id:create-submit");
    await app.waitFor("id:persona-configure-main");
    await app.press("id:persona-engine-row");
    await app.waitFor("id:persona-engine-subview");
    await app.waitFor("id:persona-engine-picker-toggle");
    await app.press("id:persona-engine-picker-toggle");
    await app.waitFor("id:persona-engine-picker-grid");
    await app.wait(280);
    await shot(app, `.nsh/shots/create-w6-4-engine-10-open-${colorScheme}.png`);

    // 6. WeChat preset configure main page (post-scan connected green card)
    await app.press("id:create-back");
    await app.waitFor("id:persona-configure-main");
    await app.press("id:create-back");
    await app.waitFor("id:create-option-preset-wechat-companion");
    await app.press("id:create-option-preset-wechat-companion");
    await app.waitFor("id:preset-wechat-qr-start");
    await app.press("id:preset-wechat-qr-start");
    await app.waitFor("id:preset-wechat-connected", { timeout: 6000 });
    await app.wait(280);
    await shot(app, `.nsh/shots/create-w6-1-wechat-main-${colorScheme}.png`);
  }, 180000);
}
