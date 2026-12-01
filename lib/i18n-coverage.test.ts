import { expect, test } from "nsh/test";
import sourceMessages from "./locales/source-messages.json";
import { CATALOGS } from "./locales";
import { interpolate, isSingular, tfFor, tpFor, trFor } from "./i18n";
import { SUPPORTED_LANGUAGES } from "./language";

const holes = (template: string) => [...template.matchAll(/\{([A-Za-z_$][\w$]*)\}/g)].map((match) => match[1]).sort();

test("source message baseline is complete, normalized, and internally consistent", () => {
  expect(sourceMessages.count).toBe(Object.keys(sourceMessages.messages).length);
  expect(sourceMessages.count).toBeGreaterThan(1000);
  for (const [en, zh] of Object.entries(sourceMessages.messages)) {
    expect(en.length).toBeGreaterThan(0);
    expect(zh.length).toBeGreaterThan(0);
    expect(holes(en)).toEqual(holes(zh));
  }
});

test("translation catalogs cover every extracted source message with matching placeholders", () => {
  const source = sourceMessages.messages as Record<string, string>;
  for (const meta of SUPPORTED_LANGUAGES) {
    if (meta.id === "en" || meta.id === "zh") continue;
    const catalog = CATALOGS[meta.id] ?? {};
    const missing = Object.keys(source).filter((key) => !(key in catalog));
    const extra = Object.keys(catalog).filter((key) => !(key in source));
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
    for (const [key, translated] of Object.entries(catalog)) {
      expect(source[key]).toBeDefined();
      expect(translated.length).toBeGreaterThan(0);
      expect(holes(translated)).toEqual(holes(key));
    }
  }
});

test("translation engine interpolates, pluralizes, and falls back safely across all eight languages", () => {
  expect(interpolate("Hello {name}, {count}", { name: "Pip", count: 2 })).toBe("Hello Pip, 2");
  expect(interpolate("Hello {missing}", {})).toBe("Hello {missing}");
  expect(trFor("fr", "Untranslated source", "中文")).toBe("Untranslated source");
  expect(tfFor("ja", "Synthetic missing {name}", "合成 {name}", { name: "Pip" })).toBe("Synthetic missing Pip");
  expect(isSingular("fr", 0)).toBe(true);
  expect(isSingular("fr", 1)).toBe(true);
  expect(isSingular("fr", 2)).toBe(false);
  expect(isSingular("de", 1)).toBe(true);
  expect(isSingular("ja", 1)).toBe(false);
  expect(tpFor("en", 1, "{count} file", "{count} files", "{count} 个文件")).toBe("1 file");
  expect(tpFor("en", 2, "{count} file", "{count} files", "{count} 个文件")).toBe("2 files");
  expect(tpFor("zh", 2, "{count} file", "{count} files", "{count} 个文件")).toBe("2 个文件");
  expect(tpFor("fr", 0, "Synthetic {count} file", "Synthetic {count} files", "合成 {count}")).toBe("Synthetic 0 file");
  expect(tpFor("fr", 0, "{count} word", "{count} words", "{count} 字")).toBe("0 mot");
  expect(tpFor("fr", 1, "{count} word", "{count} words", "{count} 字")).toBe("1 mot");
  expect(tpFor("fr", 2, "{count} word", "{count} words", "{count} 字")).toBe("2 mots");
});
