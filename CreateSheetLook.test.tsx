import { expect, open, test } from "nsh/test";

// macOS visual acceptance for the unified create panel:
//
//   nsh test CreateSheetLook.test.tsx --target macos

type Scheme = "light" | "dark";

async function shot(app: any, path: string) {
  try {
    await app.screenshot(path);
  } catch {
  }
}

const now = Date.now();

const personaSeed = (personaId: string, title: string, description: string) => ({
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
});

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
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", "主对话"),
        personaSeed("researcher", "研究员", "查资料，并逐条给出来源"),
        personaSeed("writer", "文档助手", "把改动写成能读的说明"),
      ]),
      "pipi.prefs.v1": JSON.stringify({ appearance: colorScheme, language: "zh" }),
    },
  });

for (const colorScheme of ["light", "dark"] as const) {
  test(`the create panel in browse, group, blank and preset states ${colorScheme}`, async () => {
    const app = await launch(colorScheme);
    await app.waitFor("id:sidebar-personas");
    await app.press("id:sidebar-create");
    await app.waitFor("id:create-option-blank");
    await app.wait(320);
    const panel = app.layout("id:create-sheet")!;
    expect(Math.round(panel.width)).toBe(720);
    expect(Math.round(panel.height)).toBe(548);
    expect(Math.round(app.layout("id:create-preview")!.width)).toBe(264);
    await shot(app, `.nsh/shots/create-panel-browse-${colorScheme}.png`);

    await app.press("id:create-option-agent-default");
    await app.press("id:create-option-agent-researcher");
    await app.waitFor("id:create-group-name-row");
    expect(await app.value("id:create-group-name")).toBe("Pip 和 研究员");
    await app.wait(320);
    await shot(app, `.nsh/shots/create-panel-group-${colorScheme}.png`);

    await app.press("id:create-close");
    await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
    await app.press("id:sidebar-create");
    await app.waitFor("id:create-option-blank");
    await app.press("id:create-option-blank");
    await app.waitFor("id:persona-create-form");
    await app.type("id:persona-name-input", "暗坑猎手");
    await app.waitFor("id:create-preview-name");
    expect(app.texts()).toContain("暗坑猎手");
    await app.press("id:persona-create-coat-shiba");
    await app.wait(320);
    await shot(app, `.nsh/shots/create-panel-blank-${colorScheme}.png`);

    await app.press("id:create-back");
    await app.waitFor("id:create-option-blank");
    await app.press("id:create-option-preset-repo-auditor");
    await app.waitFor("id:preset-workspace-input");
    await app.wait(320);
    await shot(app, `.nsh/shots/create-panel-preset-${colorScheme}.png`);
  }, 180000);
}
