import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { compactPath, conversationTime, dayGroup, relativeTime, validTimestamp } from "./format";
import { formatAgentMeta, resolveLang, thinkingShortLabel, thinkingText } from "./i18n";
import { setLanguage } from "../store/prefs";
import { toolSummary, Transcript } from "../pi/transcript";

test("resolves BCP 47 locale tags to pipi's eight languages", () => {
  expect(resolveLang("en-US")).toBe("en");
  expect(resolveLang("fr-FR")).toBe("fr");
  expect(resolveLang("zh")).toBe("zh");
  expect(resolveLang("zh-Hans-CN")).toBe("zh");
  expect(resolveLang("zh-Hant-TW")).toBe("zh-Hant");
  expect(resolveLang("zh-HK")).toBe("zh-Hant");
  expect(resolveLang("zh_MO")).toBe("zh-Hant");
  expect(resolveLang("ja-JP")).toBe("ja");
  expect(resolveLang("ko_KR")).toBe("ko");
  expect(resolveLang("de-DE")).toBe("de");
  expect(resolveLang("es-ES")).toBe("es");
});

test("formats relative times and day groups in English and Chinese", () => {
  const now = new Date("2026-05-10T12:00:00Z").getTime();
  expect(relativeTime(now - 10_000, now, "en")).toBe("now");
  expect(relativeTime(now - 10_000, now, "zh")).toBe("刚刚");
  expect(relativeTime(now - 5 * 60_000, now, "zh")).toBe("5分钟");
  expect(relativeTime(now - 2 * 3_600_000, now, "zh")).toBe("2小时");
  expect(relativeTime(now - 3 * 86_400_000, now, "zh")).toBe("3天");

  expect(dayGroup(now - 60_000, now, "en")).toBe("Today");
  expect(dayGroup(now - 60_000, now, "zh")).toBe("今天");
  expect(dayGroup(now - 26 * 3_600_000, now, "zh")).toBe("昨天");
  expect(dayGroup(now - 4 * 86_400_000, now, "zh")).toBe("过去 7 天");
  expect(dayGroup(now - 12 * 86_400_000, now, "zh")).toBe("更早");
});

test("localizes transcript summaries and tool summaries reactively", () => {
  const lang = signal<"en" | "zh">("en");
  const t = new Transcript(() => lang());
  t.apply({ type: "compaction_end", reason: "manual", result: { tokensBefore: 12000, summary: "sum" }, aborted: false });
  expect(t.rows()[0]).toMatchObject({ kind: "summary", title: "Context compacted from 12k tokens" });

  lang.set("zh");
  const tZh = new Transcript(() => lang());
  tZh.apply({ type: "compaction_end", reason: "manual", result: { tokensBefore: 12000, summary: "sum" }, aborted: false });
  expect(tZh.rows()[0]).toMatchObject({ kind: "summary", title: "上下文已从 12k tokens 压缩" });

  expect(toolSummary("grep", { pattern: "TODO", path: "src" }, "en")).toBe("TODO  in src");
  expect(toolSummary("grep", { pattern: "TODO", path: "src" }, "zh")).toBe("TODO  于 src");
});

test("middle-shortens long paths and localizes probed agent metadata cleanly", () => {
  const shortened = compactPath("~/.nvm/versions/node/v24.13.0/bin/claude", 34);
  expect(shortened.startsWith("~/.nvm/…/")).toBe(true);
  expect(shortened.endsWith("/bin/claude")).toBe(true);
  expect(shortened.length).toBeLessThanOrEqual(34);

  setLanguage("zh");
  const piMeta = formatAgentMeta(
    {
      id: "pi",
      available: true,
      binaryPath: "/Users/pip/.nvm/versions/node/v24.13.0/bin/pi",
      version: "Pi 1.5.0",
      statusText: "Signed in (~/.pi/agent/auth.json) · Pi 1.5.0",
    },
    "/Users/pip",
  );
  expect(piMeta.versionBadge).toBe("v1.5.0");
  expect(piMeta.statusLabel).toBe("已登录");
  expect(piMeta.fullPath).toBe("~/.nvm/versions/node/v24.13.0/bin/pi");

  const codexMeta = formatAgentMeta(
    {
      id: "codex",
      available: true,
      binaryPath: "/Users/pip/.nvm/versions/node/v24.13.0/bin/codex",
      version: "codex-cli 0.166.0",
      statusText: "Signed in (~/.codex/auth.json) · codex-cli 0.166.0",
    },
    "/Users/pip",
  );
  expect(codexMeta.versionBadge).toBe("v0.166.0");
  expect(codexMeta.statusLabel).toBe("已登录");
  expect(codexMeta.fullPath).toBe("~/.nvm/versions/node/v24.13.0/bin/codex");
  expect(codexMeta.displayPath?.includes("…")).toBe(true);

  const missingMeta = formatAgentMeta(
    { id: "opencode", available: false, statusText: "Not installed (opencode not found on PATH)" },
    "/Users/pip",
  );
  expect(missingMeta.statusLabel).toBe("未检测到安装");

  const codexKeyMeta = formatAgentMeta(
    {
      id: "codex",
      available: true,
      binaryPath: "/usr/local/bin/codex",
      version: "codex-cli 0.171.0",
      statusText: "CODEX_API_KEY in env · codex-cli 0.171.0",
    },
    "/Users/pip",
  );
  expect(codexKeyMeta.statusLabel).toBe("环境变量密钥");

  const codexConfigMeta = formatAgentMeta(
    {
      id: "codex",
      available: true,
      binaryPath: "/usr/local/bin/codex",
      version: "codex-cli 0.171.0",
      statusText: "Configured (~/.codex/config.toml) · codex-cli 0.171.0",
    },
    "/Users/pip",
  );
  expect(codexConfigMeta.statusLabel).toBe("已就绪");
  setLanguage("system");
});

test("formats Apple Messages style conversationTime across all eight languages and handles invalid timestamps", () => {
  const now = new Date(2026, 11, 8, 14, 30).getTime(); // Dec 8, 2026 (Tue) 14:30 local
  const todayAt = new Date(2026, 11, 8, 13, 50).getTime();
  const sameDayLater = new Date(2026, 11, 8, 14, 25).getTime();
  const yesterdayAt = new Date(2026, 11, 7, 22, 14).getTime();
  const satAt = new Date(2026, 11, 5, 18, 20).getTime(); // Saturday (3 days ago)
  const earlierSameYear = new Date(2026, 10, 6, 18, 20).getTime(); // Nov 6, 2026
  const priorYear = new Date(2025, 11, 6, 18, 20).getTime(); // Dec 6, 2025

  expect(validTimestamp(undefined)).toBeUndefined();
  expect(validTimestamp(0)).toBeUndefined();
  expect(validTimestamp(-10)).toBeUndefined();
  expect(validTimestamp(Number.NaN)).toBeUndefined();
  expect(validTimestamp(todayAt)).toBe(todayAt);
  expect(conversationTime(0, now, "en")).toBe("");
  expect(conversationTime(Number.NaN, now, "zh")).toBe("");

  expect(conversationTime(todayAt, now, "en", false)).toBe("Today 13:50");
  expect(conversationTime(todayAt, now, "zh", false)).toBe("今天 13:50");
  expect(conversationTime(todayAt, now, "ja", false)).toBe("今日 13:50");
  expect(conversationTime(todayAt, now, "ko", false)).toBe("오늘 13:50");
  expect(conversationTime(todayAt, now, "fr", false)).toBe("Aujourd’hui 13:50");
  expect(conversationTime(todayAt, now, "de", false)).toBe("Heute 13:50");
  expect(conversationTime(todayAt, now, "es", false)).toBe("Hoy 13:50");
  expect(conversationTime(todayAt, now, "zh-Hant", false)).toBe("今天 13:50");

  expect(conversationTime(sameDayLater, now, "en", true)).toBe("14:25");
  expect(conversationTime(sameDayLater, now, "zh", true)).toBe("14:25");
  expect(conversationTime(yesterdayAt, now, "en", true)).toBe("22:14");

  expect(conversationTime(yesterdayAt, now, "en", false)).toBe("Yesterday 22:14");
  expect(conversationTime(yesterdayAt, now, "zh", false)).toBe("昨天 22:14");
  expect(conversationTime(satAt, now, "en", false)).toMatch(/18:20$/);
  expect(conversationTime(satAt, now, "zh", false)).toMatch(/18:20$/);
  expect(conversationTime(earlierSameYear, now, "en", false)).toContain("18:20");
  expect(conversationTime(earlierSameYear, now, "zh", false)).toContain("18:20");
  expect(conversationTime(priorYear, now, "en", false)).toContain("2025");
  expect(conversationTime(priorYear, now, "zh", false)).toContain("2025");
});

test("formats Codex and Pi thinking effort levels cleanly in English and Chinese", () => {
  setLanguage("en");
  expect(thinkingText("none")).toEqual({ label: "None", hint: "Answer directly" });
  expect(thinkingText("off")).toEqual({ label: "Off", hint: "Answer directly" });
  expect(thinkingText("minimal")).toEqual({ label: "Minimal", hint: "A moment's thought" });
  expect(thinkingText("low")).toEqual({ label: "Low", hint: "Light reasoning" });
  expect(thinkingText("medium")).toEqual({ label: "Medium", hint: "Balanced" });
  expect(thinkingText("high")).toEqual({ label: "High", hint: "Careful reasoning" });
  expect(thinkingText("xhigh")).toEqual({ label: "Extra high", hint: "Long reasoning" });
  expect(thinkingText("max")).toEqual({ label: "Max", hint: "As much as the model allows" });
  expect(thinkingText("ultra")).toEqual({ label: "Ultra", hint: "Automatic task delegation" });
  expect(thinkingText("persistent")).toEqual({ label: "Persistent", hint: "Keep working on long-running tasks" });

  setLanguage("zh");
  expect(thinkingText("none")).toEqual({ label: "None", hint: "直接回答" });
  expect(thinkingText("minimal")).toEqual({ label: "Minimal", hint: "稍加思考" });
  expect(thinkingText("low")).toEqual({ label: "Low", hint: "轻度推理" });
  expect(thinkingText("medium")).toEqual({ label: "Medium", hint: "均衡推理" });
  expect(thinkingText("high")).toEqual({ label: "High", hint: "深度推理" });
  expect(thinkingText("xhigh")).toEqual({ label: "Extra high", hint: "长考推理" });
  expect(thinkingText("ultra")).toEqual({ label: "Ultra", hint: "自动任务委派" });
  expect(thinkingText("persistent")).toEqual({ label: "Persistent", hint: "持续处理长周期任务" });
  setLanguage("system");
});

test("thinkingShortLabel keeps compact non-colliding off/xhigh/max labels across all 8 locales", () => {
  const expected: Record<string, { off: string; xhigh: string; max: string }> = {
    en: { off: "Off", xhigh: "X-High", max: "Max" },
    zh: { off: "关", xhigh: "超高", max: "极高" },
    "zh-Hant": { off: "關", xhigh: "超高", max: "極高" },
    ja: { off: "オフ", xhigh: "特高", max: "最大" },
    ko: { off: "끔", xhigh: "초고", max: "최대" },
    fr: { off: "Non", xhigh: "T.haut", max: "Max" },
    de: { off: "Aus", xhigh: "S.hoch", max: "Max" },
    es: { off: "No", xhigh: "M.alto", max: "Máx" },
  };
  for (const [lang, want] of Object.entries(expected)) {
    setLanguage(lang as any);
    expect(thinkingShortLabel("off")).toBe(want.off);
    expect(thinkingShortLabel("none")).toBe(want.off);
    expect(thinkingShortLabel("xhigh")).toBe(want.xhigh);
    expect(thinkingShortLabel("max")).toBe(want.max);
    expect(thinkingShortLabel("xhigh")).not.toBe(thinkingShortLabel("max"));
  }
  setLanguage("system");
});
