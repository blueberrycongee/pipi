import { computed, locale } from "nsh";
import type { AgentHarnessStatus, RuntimeMode } from "../agents/types";
import type { QueueMode, ThinkingLevel } from "../pi/protocol";
import type { ComposerCommand } from "./slash";
import { language } from "../store/prefs";
import type { IconName } from "../ui/Icon";
import { compactPath, tildePath } from "./format";
import { CATALOGS } from "./locales";
import { getLangMeta, isLang, isLanguage, SUPPORTED_LANGUAGES, type Language } from "./language";

export type { Lang, Language, LangMeta } from "./language";
export { getLangMeta, isLang, isLanguage, SUPPORTED_LANGUAGES } from "./language";
import type { Lang } from "./language";

/** Resolves a BCP 47 tag (`"zh-Hans-CN"`, `"en-US"`) to one of the app's languages. */
export function resolveLang(tag: string): Lang {
  const normalized = tag.trim().replace(/_/g, "-").toLowerCase();
  const [base, ...subtags] = normalized.split("-");
  if (base === "zh") {
    if (subtags.some((part) => part === "hant" || part === "tw" || part === "hk" || part === "mo" || part === "cht")) return "zh-Hant";
    return "zh";
  }
  if (base === "ja") return "ja";
  if (base === "ko") return "ko";
  if (base === "fr") return "fr";
  if (base === "de") return "de";
  if (base === "es") return "es";
  return "en";
}

/** The active UI language: the user's choice, else the system's locale. */
export const activeLanguage = computed<Lang>(() => {
  const pref = language();
  return pref === "system" ? resolveLang(locale()) : pref;
});

/** Picks the translated value for an explicit language. Non-English strings consult the language catalog and fall back safely to English. */
export function trFor<T>(lang: Lang, en: T, zh: T): T {
  if (lang === "en") return en;
  if (lang === "zh") return zh;
  if (typeof en === "string") {
    const translated = CATALOGS[lang]?.[en];
    if (translated) return translated as T;
  }
  return en;
}

/** Picks the English or Chinese value for the active language, consulting the active catalog for the other languages (reactive). */
export function tr<T>(en: T, zh: T): T {
  return trFor(activeLanguage(), en, zh);
}

/** Fills `{name}` holes in a message template, leaving unknown holes intact. */
export function interpolate(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{([A-Za-z_$][\w$]*)\}/g, (hole, name: string) => (name in params ? String(params[name]) : hole));
}

/** Translates a parameterized template for an explicit language, then fills its holes. */
export function tfFor(lang: Lang, en: string, zh: string, params: Record<string, string | number>): string {
  return interpolate(trFor(lang, en, zh), params);
}

/** Translates a parameterized template for the active language, then fills its holes. */
export function tf(en: string, zh: string, params: Record<string, string | number>): string {
  return tfFor(activeLanguage(), en, zh, params);
}

/** The count forms pipi needs for its languages: French treats zero and one as singular; CJK languages do not pluralize. */
export function isSingular(lang: Lang, count: number): boolean {
  const abs = Math.abs(count);
  if (lang === "fr") return abs === 0 || abs === 1;
  if (lang === "en" || lang === "de" || lang === "es") return count === 1;
  return false;
}

/** Chooses and translates a count-sensitive template for an explicit language. */
export function tpFor(lang: Lang, count: number, enOne: string, enOther: string, zh: string, params: Record<string, string | number> = {}): string {
  let template: string;
  if (lang === "en") template = count === 1 ? enOne : enOther;
  else if (lang === "zh") template = zh;
  else if (isSingular(lang, count)) template = CATALOGS[lang]?.[enOne] || CATALOGS[lang]?.[enOther] || enOne;
  else template = CATALOGS[lang]?.[enOther] || enOther;
  return interpolate(template, { count, ...params });
}

/** Chooses and translates a count-sensitive template for the active language. */
export function tp(count: number, enOne: string, enOther: string, zh: string, params: Record<string, string | number> = {}): string {
  return tpFor(activeLanguage(), count, enOne, enOther, zh, params);
}

/** Thinking level names stay English in every locale (they are the harness's own terms); hints localize. */
export function thinkingText(level: ThinkingLevel | (string & {})): { label: string; hint: string } {
  const normalized = String(level).toLowerCase();
  switch (normalized) {
    case "off":
    case "none":
      return { label: normalized === "none" ? "None" : "Off", hint: tr("Answer directly", "直接回答") };
    case "minimal":
      return { label: "Minimal", hint: tr("A moment's thought", "稍加思考") };
    case "low":
      return { label: "Low", hint: tr("Light reasoning", "轻度推理") };
    case "medium":
      return { label: "Medium", hint: tr("Balanced", "均衡推理") };
    case "high":
      return { label: "High", hint: tr("Careful reasoning", "深度推理") };
    case "xhigh":
      return { label: "Extra high", hint: tr("Long reasoning", "长考推理") };
    case "max":
      return { label: "Max", hint: tr("As much as the model allows", "尽模型所能") };
    case "ultra":
      return { label: "Ultra", hint: tr("Automatic task delegation", "自动任务委派") };
    case "persistent":
      return { label: "Persistent", hint: tr("Keep working on long-running tasks", "持续处理长周期任务") };
    default:
      // ACP harnesses advertise effort values outside pipi's union; show their own name.
      return { label: String(level), hint: "" };
  }
}

/** Dedicated short "Off" labels for compact segmented controls across all 8 locales without colliding with global "Off" ("Désactivé" / "Desactivado"). */
const THINKING_OFF_SHORT: Record<Lang, string> = {
  en: "Off",
  zh: "关",
  "zh-Hant": "關",
  ja: "オフ",
  ko: "끔",
  fr: "Non",
  de: "Aus",
  es: "No",
};

/** Short thinking level labels for narrow segmented controls (fits 2–4 options cleanly across all 8 locales without xhigh/max collisions). */
export function thinkingShortLabel(level: ThinkingLevel | (string & {})): string {
  const normalized = String(level).toLowerCase();
  switch (normalized) {
    case "off":
    case "none":
      return THINKING_OFF_SHORT[activeLanguage()];
    case "minimal":
      return tr("Min", "极低");
    case "low":
      return tr("Low", "低");
    case "medium":
      return tr("Med", "中");
    case "high":
      return tr("High", "高");
    case "xhigh":
      return tr("X-High", "超高");
    case "max":
      return tr("Max", "极高");
    case "ultra":
      return tr("Ultra", "极致");
    case "persistent":
      return tr("Persist", "持久");
    default:
      return String(level);
  }
}

/** Queue mode label in the active language. */
export function queueModeLabel(mode: QueueMode): string {
  return mode === "all" ? tr("All at once", "一次全部") : tr("One at a time", "逐条发送");
}

/** Whose slash command it is, in the active language: the app's, the agent's own (by its name), or one of Pi's kinds. */
export function commandSourceLabel(source: ComposerCommand["source"], agentName: string): string {
  switch (source) {
    case "app":
      return "pipi";
    case "agent":
      return agentName;
    case "extension":
      return tr("Extension", "扩展");
    case "prompt":
      return tr("Prompt", "提示词");
    case "skill":
      return tr("Skill", "技能");
  }
}

/** Runtime permission mode labels and descriptions in the active language. */
export function runtimeModeText(mode: RuntimeMode): { label: string; short: string; hint: string } {
  switch (mode) {
    case "approval-required":
      return {
        label: tr("Supervised", "需确认"),
        short: tr("Supervised", "确认"),
        hint: tr("Ask before shell commands or edits", "执行命令或修改前先询问"),
      };
    case "auto-accept-edits":
      return {
        label: tr("Auto-accept edits", "自动编辑"),
        short: tr("Auto-edit", "自动编辑"),
        hint: tr("Allow file edits; ask before shell commands", "自动允许改文件，命令需确认"),
      };
    case "full-access":
      return {
        label: tr("Full access", "完全权限"),
        short: tr("Full", "完全"),
        hint: tr("Run commands and edit files without asking", "无需询问即可改文件与跑命令"),
      };
  }
}

/** Icon for each runtime permission mode: locked shield, half shield, bolt shield. */
export function runtimeModeIcon(mode: RuntimeMode): IconName {
  switch (mode) {
    case "approval-required":
      return "shieldLock";
    case "auto-accept-edits":
      return "shieldHalf";
    case "full-access":
      return "shieldBolt";
  }
}

/**
 * Formats a probed agent's metadata into clean, localized, non-redundant pieces
 * so UI rows never show mixed-language jargon, duplicate version strings, or
 * multi-line wrapped CLI paths.
 */
export function formatAgentMeta(
  agent: Pick<AgentHarnessStatus, "id" | "available" | "binaryPath" | "version" | "statusText" | "isCustom">,
  home = "",
): {
  versionBadge?: string;
  statusLabel: string;
  displayPath?: string;
  fullPath?: string;
} {
  const raw = `${agent.version ?? ""} ${agent.statusText ?? ""}`;
  const semverMatch = raw.match(/\bv?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)\b/);
  const versionBadge = semverMatch ? `v${semverMatch[1]}` : undefined;

  const hasBinaryPath = !!agent.binaryPath;
  const fullPath = hasBinaryPath ? tildePath(agent.binaryPath!, home) : undefined;
  const displayPath = fullPath ? compactPath(fullPath, 26) : undefined;

  const note = (agent.statusText ?? "").toLowerCase();

  if (!agent.available) {
    if (note.includes("checking")) {
      return { versionBadge, statusLabel: tr("Checking…", "检测中…") };
    }
    if (note.includes("api key saved")) {
      return { versionBadge, statusLabel: tr("Key saved · CLI not installed", "已保存密钥 · 待安装 CLI") };
    }
    if (agent.isCustom) {
      return { versionBadge, statusLabel: tr("Command not found", "未找到可执行命令"), displayPath, fullPath };
    }
    return { versionBadge, statusLabel: tr("Not installed", "未检测到安装") };
  }

  if (agent.isCustom) {
    return {
      versionBadge,
      statusLabel: tr("Stdio ACP", "本地 ACP"),
      displayPath,
      fullPath,
    };
  }

  let statusLabel: string;
  if (note.includes("signed in")) {
    statusLabel = tr("Signed in", "已登录");
  } else if (note.includes("api key saved")) {
    statusLabel = tr("API key configured", "已配置 API 密钥");
  } else if (note.includes("api key") || note.includes("_key") || note.includes("token in env")) {
    statusLabel = tr("API key in env", "环境变量密钥");
  } else if (note.includes("to sign in")) {
    statusLabel = tr("Sign in via terminal", "需在终端登录");
  } else if (note.includes("acp ready")) {
    statusLabel = tr("ACP ready", "ACP 已就绪");
  } else {
    statusLabel = tr("Ready", "已就绪");
  }

  return { versionBadge, statusLabel, displayPath, fullPath };
}
