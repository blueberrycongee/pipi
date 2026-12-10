import { expect, open, test } from "nsh/test";
import personaAvatarFixture from "./dev/persona-avatar-fixture.png";

// macOS visual acceptance for the refactored IM creation flow and conversational WeChat pairing bubble:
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
  test(`IM create flow (menu, compact 480px agent & group modals) and WeChat pairing bubble ${colorScheme}`, async () => {
    const app = await launch(colorScheme);
    await app.waitFor("id:sidebar-personas");

    // 1. WeChat companion conversation — unlinked conversational bubble straight into transcript
    await app.press("id:sidebar-persona-wechat");
    await app.waitFor("id:wechat-connect-bubble");
    await app.waitFor("id:persona-header");
    expect(app.count("id:composer-docked")).toBe(1);
    expect(app.count("id:persona-welcome-avatar")).toBe(0);
    await app.wait(280);
    await shot(app, `.nsh/shots/create-w6-6-wechat-bubble-unlinked-${colorScheme}.png`);

    // 2. WeChat companion conversation — inline QR expansion, then connected pairing code bubble cluster
    await app.press("id:wechat-scan-connect");
    await app.waitFor("id:wechat-qr-bubble");
    expect(app.count("id:agent-space")).toBe(0);
    await app.waitFor("id:wechat-pairing-bubble", { timeout: 6000 });
    await app.wait(320);
    await shot(app, `.nsh/shots/create-w6-5-wechat-bubble-pairing-${colorScheme}.png`);

    // 3. Lightweight `+` split menu popover
    await app.press("id:sidebar-create");
    await app.waitFor("id:create-menu");
    await app.wait(260);
    if (colorScheme === "light") await shot(app, "/tmp/create-menu.png");
    await shot(app, `.nsh/shots/create-menu-${colorScheme}.png`);

    // 4. Compact 480px New Super Agent modal (top 32px template strip, 56px avatar, 1 engine row, single × exit)
    await app.press("id:create-menu-agent");
    await app.waitFor("id:persona-create-form");
    expect(app.count("id:create-back")).toBe(0);
    expect(app.count("id:create-close")).toBe(1);
    expect(app.count("id:create-preview")).toBe(0);
    expect(Math.round(app.layout("id:create-sheet-layer-panel")!.width)).toBe(480);
    expect(Math.round(app.layout("id:create-stage-header")!.height)).toBe(48);
    expect(Math.round(app.layout("id:create-template-strip")!.height)).toBe(32);
    await app.type("id:persona-name-input", "发布管家");
    await app.type("id:persona-description-input", "负责发版巡检、CI 状态追踪与更新日志整理");
    await app.wait(280);
    if (colorScheme === "light") await shot(app, "/tmp/create-agent-clean.png");
    await shot(app, `.nsh/shots/create-agent-clean-${colorScheme}.png`);

    // 5. Engine & Model 48px icon-rail popover with 10 engines
    await app.press("id:persona-engine-trigger");
    await app.waitFor("id:persona-engine-rail");
    await app.wait(280);
    await shot(app, `.nsh/shots/create-engine-popover-${colorScheme}.png`);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:persona-engine-panel") === 0);

    // 6. In-place WeChat preset tab
    await app.press("id:create-template-wechat-companion");
    await app.waitFor("id:preset-wechat-qr-start");
    await app.press("id:preset-wechat-qr-start");
    await app.waitFor("id:preset-wechat-connected", { timeout: 6000 });
    await app.wait(280);
    await shot(app, `.nsh/shots/create-preset-wechat-${colorScheme}.png`);

    // Close modal, then open New Group modal and select 2 members
    await app.press("id:create-close");
    await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
    await app.press("id:sidebar-create");
    await app.waitFor("id:create-menu-group");
    await app.press("id:create-menu-group");
    await app.waitFor("id:create-group-view");
    expect(Math.round(app.layout("id:create-sheet-layer-panel")!.width)).toBe(480);
    expect(Math.round(app.layout("id:create-option-agent-default")!.height)).toBe(44);
    await app.press("id:create-option-agent-desktop-craft");
    await app.press("id:create-option-agent-designer");
    await app.waitFor("id:create-group-name-row");
    await app.wait(280);
    if (colorScheme === "light") await shot(app, "/tmp/create-group-clean.png");
    await shot(app, `.nsh/shots/create-group-clean-${colorScheme}.png`);
  }, 180000);
}
