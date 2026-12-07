import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { compactPath, dayGroup, relativeTime } from "./format";
import { formatAgentMeta, resolveLang, thinkingText } from "./i18n";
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

  setLanguage("zh");
  expect(thinkingText("none")).toEqual({ label: "None", hint: "直接回答" });
  expect(thinkingText("minimal")).toEqual({ label: "Minimal", hint: "稍加思考" });
  expect(thinkingText("low")).toEqual({ label: "Low", hint: "轻度推理" });
  expect(thinkingText("medium")).toEqual({ label: "Medium", hint: "均衡推理" });
  expect(thinkingText("high")).toEqual({ label: "High", hint: "深度推理" });
  expect(thinkingText("xhigh")).toEqual({ label: "Extra high", hint: "长考推理" });
  setLanguage("system");
});
