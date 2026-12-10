import { expect, open, test } from "nsh/test";
import personaAvatarFixture from "./dev/persona-avatar-fixture.png";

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
        personaSeed("default", "Pip", "", { avatar: personaAvatarFixture.url, createdAt: now - 120_000 }),
        personaSeed("desktop-craft", "桌面交互工坊", "负责 pipi 桌面端信息架构、表面容器抽象、组件系统与交互规范。", { coat: "black", createdAt: now - 110_000 }),
        personaSeed("wechat", "微信助理", "手机微信 1:1 遥控桌面 pipi。", { presetId: "wechat-companion", coat: "shiba", createdAt: now - 100_000 }),
        personaSeed("designer", "屁屁设计师", "克制敏锐的设计伙伴，注重细节。", { coat: "cow", createdAt: now - 95_000 }),
        personaSeed("researcher", "推特调研", "", { avatar: personaAvatarFixture.url, createdAt: now - 90_000 }),
        personaSeed("mobile", "移动与多端", "专注负责 pipi 手机端（iOS-first）与多端云同步、跨设备协作。", { avatar: personaAvatarFixture.url, createdAt: now - 85_000 }),
        personaSeed("core-engine", "核心引擎与通道", "负责 pipi 后台守护进程、多引擎运行时（Pi/ACP/Codex）与消息通道。", { coat: "ginger", createdAt: now - 80_000 }),
        personaSeed("memory-arch", "记忆架构", "专注负责 pipi 的 Memory 记忆系统架构、SQLite/FTS5 索引与检索。", { coat: "border", createdAt: now - 75_000 }),
        personaSeed("wallpaper", "macOS 壁纸引擎", "专攻在 macOS 上完整移植 Wallpaper Engine 生态与渲染管线。", { coat: "golden", createdAt: now - 70_000 }),
        personaSeed("nsh-core", "nsh", "", { avatar: personaAvatarFixture.url, createdAt: now - 65_000 }),
        personaSeed("i18n-craft", "多语言工坊", "负责 pipi 多语言国际化（i18n）与首次引导（Onboarding）。", { avatar: personaAvatarFixture.url, createdAt: now - 60_000 }),
        personaSeed("nsh-capture", "nsh 截图", "基于 nsh 打造极致低内存的开源 macOS 原生截图工具。", { coat: "blue", createdAt: now - 55_000 }),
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
    await app.waitFor("id:agent-space");
    await app.waitFor("id:wechat-pairing-banner", { timeout: 6000 });
    // Close Agent Space so the banner sits cleanly over the conversation stage.
    await app.press("id:agent-space-back");
    await app.waitUntil(() => app.count("id:agent-space") === 0);
    await app.wait(320);
    await shot(app, `.nsh/shots/create-w6-5-wechat-banner-pairing-${colorScheme}.png`);

    // 3. CreateSheet — golden dimensions (816×760, 300px preview) + long list alignment check
    await app.press("id:sidebar-create");
    await app.waitFor("id:create-option-blank");
    await app.waitFor("id:create-option-agent-default");
    await app.wait(280);
    const panel = app.layout("id:create-sheet")!;
    const layer = app.layout("id:create-sheet-layer")!;
    expect(Math.round(panel.width)).toBe(816);
    expect(Math.round(panel.height)).toBe(Math.round(layer.height) - 100);
    expect(Math.round(app.layout("id:create-preview")!.width)).toBe(300);
    // Every visible list row keeps its full 36pt height (no flex compression inside Scroll).
    expect(Math.round(app.layout("id:create-option-blank")!.height)).toBe(36);
    expect(Math.round(app.layout("id:create-option-preset-repo-auditor")!.height)).toBe(36);
    expect(Math.round(app.layout("id:create-option-agent-default")!.height)).toBe(36);
    expect(Math.round(app.layout("id:create-option-agent-desktop-craft")!.height)).toBe(36);
    expect(app.layout("id:create-option-agent-default")!.y).toBeGreaterThan(
      app.layout("id:create-option-preset-wechat-companion")!.y + app.layout("id:create-option-preset-wechat-companion")!.height,
    );
    await shot(app, `.nsh/shots/create-w6-0-browse-list-${colorScheme}.png`);

    // 4. Blank Super Agent configure main page (0-scroll 2-row summary card, no role preset pills)
    await app.press("id:create-option-blank");
    await app.waitFor("id:persona-create-form");
    expect(app.count("id:persona-preset-quick-picks")).toBe(0);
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

    // Back to main, then into Engine & model sub-view with 10 engines in the left icon rail + fixed bottom Effort
    await app.press("id:create-submit");
    await app.waitFor("id:persona-configure-main");
    await app.press("id:persona-engine-row");
    await app.waitFor("id:persona-engine-subview");
    await app.waitFor("id:persona-engine-rail");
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
