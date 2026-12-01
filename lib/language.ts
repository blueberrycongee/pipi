/** Language metadata shared by the preference store and the reactive translation engine. */

export type Lang = "en" | "zh" | "zh-Hant" | "ja" | "ko" | "fr" | "de" | "es";
export type Language = "system" | Lang;

export interface LangMeta {
  id: Lang;
  nativeName: string;
  bcp47: string;
  greeting: string;
}

/** The languages pipi speaks, in the order the language pickers present them. */
export const SUPPORTED_LANGUAGES: readonly LangMeta[] = [
  { id: "en", nativeName: "English", bcp47: "en-US", greeting: "Hello" },
  { id: "zh", nativeName: "简体中文", bcp47: "zh-CN", greeting: "你好" },
  { id: "zh-Hant", nativeName: "繁體中文", bcp47: "zh-TW", greeting: "哈囉" },
  { id: "ja", nativeName: "日本語", bcp47: "ja-JP", greeting: "こんにちは" },
  { id: "ko", nativeName: "한국어", bcp47: "ko-KR", greeting: "안녕하세요" },
  { id: "fr", nativeName: "Français", bcp47: "fr-FR", greeting: "Bonjour" },
  { id: "de", nativeName: "Deutsch", bcp47: "de-DE", greeting: "Hallo" },
  { id: "es", nativeName: "Español", bcp47: "es-ES", greeting: "¡Hola!" },
] as const;

const BY_ID = new Map(SUPPORTED_LANGUAGES.map((meta) => [meta.id, meta]));

export function getLangMeta(lang: Lang): LangMeta {
  return BY_ID.get(lang) ?? BY_ID.get("en")!;
}

export function isLang(value: unknown): value is Lang {
  return typeof value === "string" && BY_ID.has(value as Lang);
}

export function isLanguage(value: unknown): value is Language {
  return value === "system" || isLang(value);
}
