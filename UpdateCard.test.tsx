import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { formatUpdateNotes, shortNotes } from "./views/UpdateCard";

const LEGACY_BOILERPLATE = [
  "**macOS**: signed with an Apple Developer ID certificate and notarized by Apple; both the disk image and `pipi.app` inside it carry stapled notarization tickets and passed Gatekeeper assessment before upload.",
  "",
  "**Windows**: unpack `pipi-*-windows-x64.zip` and run `pipi.exe` (or run the setup installer if present). The build is unsigned, so SmartScreen may ask for confirmation on first launch.",
  "",
  "**Linux**: unpack `pipi-*-linux-x64.tar.gz` and run `pipi`. Needs GTK 4.14 or newer (Ubuntu 24.04 and later).",
].join("\n");

const BILINGUAL_NOTES = [
  "# pipi v0.2.90",
  "",
  "## 中文",
  "- 更新卡片现在展示本版本真实亮点",
  "- 按界面语言自动匹配中英文更新说明",
  "",
  "## English",
  "- In-app update card now shows real release highlights",
  "- Automatically matches release notes to the active UI language",
].join("\n");

test("formatUpdateNotes selects Chinese vs English sections by active language", () => {
  const zh = formatUpdateNotes(BILINGUAL_NOTES, "zh");
  expect(zh).toContain("更新卡片现在展示本版本真实亮点");
  expect(zh).toContain("按界面语言自动匹配中英文更新说明");
  expect(zh).not.toContain("In-app update card");
  expect(zh).not.toContain("pipi v0.2.90");

  const en = formatUpdateNotes(BILINGUAL_NOTES, "en");
  expect(en).toContain("In-app update card now shows real release highlights");
  expect(en).toContain("Automatically matches release notes to the active UI language");
  expect(en).not.toContain("更新卡片现在展示");
  expect(en).not.toContain("pipi v0.2.90");

  // Non-Chinese locales fall back to the English section.
  expect(formatUpdateNotes(BILINGUAL_NOTES, "ja")).toBe(en);
  expect(shortNotes(BILINGUAL_NOTES, "zh-CN")).toBe(zh);
});

test("formatUpdateNotes handles ### 简体中文 / ### 繁體中文 / ### English with horizontal dividers", () => {
  const divided = [
    "## v0.2.90",
    "",
    "### 简体中文",
    "- 简体亮点",
    "",
    "---",
    "",
    "### 繁體中文",
    "- 繁體亮點",
    "",
    "---",
    "",
    "### English",
    "- English highlight",
  ].join("\n");

  expect(formatUpdateNotes(divided, "zh")).toBe("- 简体亮点");
  expect(formatUpdateNotes(divided, "zh-Hant")).toBe("- 繁體亮點");
  expect(formatUpdateNotes(divided, "en")).toBe("- English highlight");
});

test("formatUpdateNotes strips duplicate version and generic section headings", () => {
  expect(formatUpdateNotes("## v0.2.90\n\n## What's New\n\n- Faster startup", "en")).toBe("- Faster startup");
  expect(formatUpdateNotes("# pipi v0.2.90\n\n### 更新内容\n- 启动更快", "zh")).toBe("- 启动更快");
  expect(formatUpdateNotes("pipi v0.2.90", "en")).toBe("");
});

test("formatUpdateNotes filters legacy platform signing boilerplate cleanly", () => {
  expect(formatUpdateNotes(LEGACY_BOILERPLATE, "en")).toBe("");
  expect(formatUpdateNotes(LEGACY_BOILERPLATE, "zh")).toBe("");

  const combined = `${BILINGUAL_NOTES}\n\n---\n\n${LEGACY_BOILERPLATE}`;
  const zh = formatUpdateNotes(combined, "zh");
  expect(zh).toContain("更新卡片现在展示本版本真实亮点");
  expect(zh).not.toContain("Apple Developer ID");
  expect(zh).not.toContain("SmartScreen");

  const en = formatUpdateNotes(combined, "en");
  expect(en).toContain("In-app update card now shows real release highlights");
  expect(en).not.toContain("Apple Developer ID");

  // Genuine release highlights mentioning macOS are preserved.
  const realMacHighlight = "- **macOS**: refine window titlebar spacing";
  expect(formatUpdateNotes(realMacHighlight, "en")).toBe(realMacHighlight);
});

const longNotes = Array.from({ length: 24 }, (_, i) => `- Improvement ${i + 1}: **release highlights** and \`inline code\`.`).join("\n");
const boldNotes = `**中文**\n- 更新卡片现在展示本版本真实亮点\n\n**English**:\n${longNotes}`;

test("bold language labels bound complete Markdown sections at any heading depth", () => {
  expect(formatUpdateNotes(boldNotes, "en")).toBe(longNotes);
  expect(shortNotes(boldNotes, "zh")).toBe("- 更新卡片现在展示本版本真实亮点");
  const mixed = "**简体中文**：\n- 简体\n#### English\n- English\n**繁體中文**\n- 繁體";
  expect(formatUpdateNotes(mixed, "zh")).toBe("- 简体");
  expect(formatUpdateNotes(mixed, "zh-HK")).toBe("- 繁體");
  expect(formatUpdateNotes(mixed, "de")).toBe("- English");
  expect(formatUpdateNotes(null, "en")).toBe("");
  expect(formatUpdateNotes(undefined, "zh")).toBe("");
  expect(formatUpdateNotes("   \n  ", "en")).toBe("");
});

function openUpdate(
  locale: string,
  notes: string,
  options: { settings?: boolean; update?: Record<string, unknown>; autoDownload?: boolean; installOnQuit?: boolean } = {},
) {
  return open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale,
    storage: {
      "pipi.prefs.v1": JSON.stringify({
        autoDownloadUpdates: options.autoDownload ?? false,
        installUpdatesOnQuit: options.installOnQuit ?? false,
      }),
      ...(options.settings ? { "harness.settings": "about" } : {}),
      "harness.update": JSON.stringify({
        version: "0.2.90",
        notes,
        bytes: 480_000,
        rate: 200,
        package: true,
        ...options.update,
      }),
    },
  });
}

const updateCardGone = (app: App) => app.waitUntil(() => app.count("id:update-card-layer") === 0);

async function reopenAvailableUpdate(app: App) {
  await app.press("id:about-update-check");
  await app.waitFor("id:update-card");
}

async function reopenInFlightUpdate(app: App) {
  await app.press("id:about-update-view");
  await app.waitFor("id:update-card");
}

async function exerciseUpdateEscapeHatches(app: App, reopen: () => Promise<void>) {
  for (const way of ["escape", "backdrop", "close"] as const) {
    expect(app.count("id:update-card-close")).toBe(1);
    if (way === "escape") await app.keyboard.press("escape");
    else if (way === "backdrop") await app.press("id:update-card-layer-scrim", { position: { x: 8, y: 8 } });
    else await app.press("id:update-card-close");
    await updateCardGone(app);
    await reopen();
  }
  expect(app.count("id:update-card-close")).toBe(1);
}

test("short Chinese notes have no language label and Escape dismisses the available update", async () => {
  const zhApp = await openUpdate("zh-CN", boldNotes);
  await zhApp.waitFor("text:pipi 0.2.90 已发布", { timeout: 8000 });
  expect(zhApp.layout("id:update-card-notes-scroll")!.height).toBeGreaterThan(20);
  const zhTexts = zhApp.texts().join("\n");
  expect(zhTexts).toContain("更新卡片现在展示本版本真实亮点");
  expect(zhTexts).not.toContain("Improvement 1:");
  expect(zhApp.texts()).not.toContain("中文");
  await zhApp.keyboard.press("escape");
  await zhApp.waitUntil(() => zhApp.count("id:update-card") === 0);
});

test("the centered modal contains the complete English changelog and Later dismisses it", async () => {
  const enApp = await openUpdate("en-US", boldNotes);
  await enApp.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });
  const enTexts = enApp.texts().join("\n");
  expect(enTexts).toContain("Improvement 24:");
  expect(enApp.texts()).not.toContain("English");
  expect(enTexts).not.toContain("更新卡片现在展示本版本真实亮点");
  const layer = enApp.layout("id:update-card-layer")!;
  const card = enApp.layout("id:update-card")!;
  expect(Math.abs(card.x + card.width / 2 - layer.x - layer.width / 2)).toBeLessThan(2);
  expect(Math.abs(card.y + card.height / 2 - layer.y - layer.height / 2)).toBeLessThan(2);
  expect(card.width).toBe(480);
  expect(card.height).toBeLessThanOrEqual(Math.round(780 * 0.78));
  expect(enApp.layout("id:update-card-notes-scroll")!.height).toBeGreaterThan(100);
  const actionY = enApp.layout("id:update-card-action")!.y;
  await enApp.scroll("id:update-card-notes-scroll", 600);
  expect(enApp.layout("id:update-card-action")!.y).toBe(actionY);
  await enApp.press("text:Later");
  await enApp.waitUntil(() => enApp.count("id:update-card-layer") === 0);
});

test("installer boilerplate has no scroll body and Escape dismisses a download without stopping it", async () => {
  const legacyApp = await openUpdate("en-US", LEGACY_BOILERPLATE);
  await legacyApp.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });
  const legacyTexts = legacyApp.texts().join("\n");
  expect(legacyTexts).not.toContain("Apple Developer ID");
  expect(legacyTexts).not.toContain("SmartScreen");
  expect(legacyApp.count("id:update-card-notes-scroll")).toBe(0);
  await legacyApp.press("id:update-card-action");
  await legacyApp.waitFor("text:Downloading pipi 0.2.90");
  expect(legacyApp.count("id:update-card-close")).toBe(1);
  expect(legacyApp.count("text:Hide")).toBe(1);
  await legacyApp.keyboard.press("escape");
  await legacyApp.waitUntil(() => legacyApp.count("id:update-card-layer") === 0);
  await legacyApp.waitUntil(() => legacyApp.texts().includes("pipi 0.2.90 is ready"), { timeout: 8000 });
  expect(legacyApp.count("id:update-card-layer")).toBe(0);
});

test("the update card keeps ×, backdrop click, and Escape available through available and downloading", async () => {
  const app = await openUpdate("en-US", "Bug fixes", { settings: true, update: { rate: 10 } });
  await app.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });

  await exerciseUpdateEscapeHatches(app, () => reopenAvailableUpdate(app));

  await app.press("id:update-card-action");
  await app.waitFor("text:Downloading pipi 0.2.90");
  expect(app.count("text:Hide")).toBe(1);

  await exerciseUpdateEscapeHatches(app, () => reopenInFlightUpdate(app));
  expect(app.texts()).toContain("Downloading pipi 0.2.90");
});

test("a hidden download reaches ready with a toast, and ready/installing keep every escape hatch", async () => {
  const app = await openUpdate("en-US", "Bug fixes", { settings: true, update: { rate: 200 } });
  await app.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });

  await app.press("id:update-card-action");
  await app.waitFor("text:Downloading pipi 0.2.90");
  await app.keyboard.press("escape");
  await updateCardGone(app);

  await app.waitUntil(() => app.texts().includes("pipi 0.2.90 is ready"), { timeout: 8000 });
  expect(app.count("id:update-card-layer")).toBe(0);
  expect(app.count("id:about-update-view")).toBe(1);
  expect(app.count("id:about-update-restart")).toBe(1);

  await reopenInFlightUpdate(app);
  await exerciseUpdateEscapeHatches(app, () => reopenInFlightUpdate(app));

  await app.waitUntil(() => app.texts().filter((text) => text === "Restart").length >= 2, { timeout: 3000 });
  await app.press("id:update-card-action");
  await app.waitFor("text:Restarting pipi 0.2.90");
  expect(app.count("text:Hide")).toBe(1);

  await exerciseUpdateEscapeHatches(app, () => reopenInFlightUpdate(app));
  expect(app.texts()).toContain("Restarting pipi 0.2.90");
});

test("silent auto-download + install-on-quit keeps UpdateCard closed until opened manually, then shows staged-on-quit copy", async () => {
  const app = await openUpdate("en-US", boldNotes, {
    settings: true,
    autoDownload: true,
    installOnQuit: true,
    update: { package: false, bytes: 12_000, rate: 400 },
  });
  await app.waitFor("text:Version 0.2.90 will install when pipi quits", { timeout: 8000 });
  expect(app.count("id:update-card-layer")).toBe(0);

  await app.press("id:about-update-view");
  await app.waitFor("id:update-card");
  expect(app.texts()).toContain("pipi 0.2.90 is ready");
  expect(app.texts()).toContain("Installs when pipi quits, or restart now");
});

test("UpdateCard guides macOS App Translocation users to Applications and keeps default copy otherwise", async () => {
  const enTranslocated = await openUpdate("en-US", boldNotes, {
    update: { package: false, canInstall: false, appTranslocated: true },
  });
  await enTranslocated.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });
  expect(enTranslocated.texts()).toContain("Move pipi.app to Applications and reopen for in-app updates.");
  expect(enTranslocated.shows("id:update-card-action >> text:Download")).toBe(true);

  const zhTranslocated = await openUpdate("zh-CN", boldNotes, {
    update: { package: false, canInstall: false, appTranslocated: true },
  });
  await zhTranslocated.waitFor("text:pipi 0.2.90 已发布", { timeout: 8000 });
  expect(zhTranslocated.texts()).toContain("将 pipi.app 移入「应用程序」文件夹并重新打开，即可恢复应用内自动更新。");
  expect(zhTranslocated.shows("id:update-card-action >> text:下载")).toBe(true);

  const nonTranslocated = await openUpdate("en-US", boldNotes, {
    update: { package: false, canInstall: false, appTranslocated: false },
  });
  await nonTranslocated.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });
  expect(nonTranslocated.texts().some((text) => text.startsWith("A new version is out"))).toBe(true);
  expect(nonTranslocated.texts()).not.toContain("Move pipi.app to Applications and reopen for in-app updates.");
  expect(nonTranslocated.shows("id:update-card-action >> text:Download")).toBe(true);
});
