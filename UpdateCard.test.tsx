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

test("formatUpdateNotes truncates around 180 chars and mends unclosed Markdown", () => {
  const longNotes =
    "- Added **instant bilingual release highlights** for the compact update card so every user immediately reads what actually changed in this release, plus `auto-language-detection` and smoother markdown wrapping across lines.";
  const formatted = formatUpdateNotes(longNotes, "en");
  expect(formatted.endsWith("…") || formatted.endsWith("…`")).toBe(true);
  expect(formatted.length).toBeGreaterThan(150);
  expect(formatted.length).toBeLessThanOrEqual(200);

  // Cutting inside an open bold span is mended so raw `**` never leaks.
  const openBold = `- ${"a".repeat(165)} **unclosed bold phrase that runs past the limit**`;
  const mended = formatUpdateNotes(openBold, "en");
  expect(mended).toContain("**unclosed");
  expect(mended.endsWith("…**")).toBe(true);

  expect(formatUpdateNotes(null, "en")).toBe("");
  expect(formatUpdateNotes(undefined, "zh")).toBe("");
  expect(formatUpdateNotes("   \n  ", "en")).toBe("");
});

test("UpdateCard renders localized highlights in zh-CN and en-US and hides legacy boilerplate", async () => {
  const zhApp = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "zh-CN",
    storage: {
      "harness.update": JSON.stringify({
        version: "0.2.90",
        notes: BILINGUAL_NOTES,
        bytes: 480_000,
        rate: 200,
        package: true,
      }),
    },
  });
  await zhApp.waitFor("text:pipi 0.2.90 已发布", { timeout: 8000 });
  const zhTexts = zhApp.texts().join("\n");
  expect(zhTexts).toContain("更新卡片现在展示本版本真实亮点");
  expect(zhTexts).not.toContain("In-app update card now shows");

  const enApp = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.update": JSON.stringify({
        version: "0.2.90",
        notes: BILINGUAL_NOTES,
        bytes: 480_000,
        rate: 200,
        package: true,
      }),
    },
  });
  await enApp.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });
  const enTexts = enApp.texts().join("\n");
  expect(enTexts).toContain("In-app update card now shows real release highlights");
  expect(enTexts).not.toContain("更新卡片现在展示本版本真实亮点");

  const legacyApp = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.update": JSON.stringify({
        version: "0.2.90",
        notes: LEGACY_BOILERPLATE,
        bytes: 480_000,
        rate: 200,
        package: true,
      }),
    },
  });
  await legacyApp.waitFor("text:pipi 0.2.90 is available", { timeout: 8000 });
  const legacyTexts = legacyApp.texts().join("\n");
  expect(legacyTexts).not.toContain("Apple Developer ID");
  expect(legacyTexts).not.toContain("SmartScreen");
});
