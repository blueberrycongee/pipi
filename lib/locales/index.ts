import type { Lang } from "../language";
import { messages as de } from "./de";
import { messages as es } from "./es";
import { messages as fr } from "./fr";
import { messages as ja } from "./ja";
import { messages as ko } from "./ko";
import { messages as zhHant } from "./zh-Hant";

/** Translation catalogs keyed by the exact English source string. */
export const CATALOGS: Partial<Record<Lang, Record<string, string>>> = {
  "zh-Hant": zhHant,
  ja,
  ko,
  fr,
  de,
  es,
};
