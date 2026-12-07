import { expect, open, test } from "nsh/test";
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

function openUpdate(locale: string, notes: string) {
  return open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale,
    storage: {
      "harness.update": JSON.stringify({
        version: "0.2.90",
        notes,
        bytes: 480_000,
        rate: 200,
        package: true,
      }),
    },
  });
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

test("installer boilerplate has no scroll body and Escape cannot dismiss a download", async () => {
  const legacyApp = await openUpdate("en-US", LEGACY_BOILERPLATE);
  await legacyApp.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });
  const legacyTexts = legacyApp.texts().join("\n");
  expect(legacyTexts).not.toContain("Apple Developer ID");
  expect(legacyTexts).not.toContain("SmartScreen");
  expect(legacyApp.count("id:update-card-notes-scroll")).toBe(0);
  await legacyApp.press("id:update-card-action");
  await legacyApp.waitFor("text:Downloading pipi 0.2.90");
  expect(legacyApp.count("text:Later")).toBe(0);
  await legacyApp.keyboard.press("escape");
  await legacyApp.waitFor("text:pipi 0.2.90 is ready", { timeout: 8000 });
});
