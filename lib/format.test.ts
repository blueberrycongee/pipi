import { expect, test } from "nsh/test";
import { compactNumber, formatInteger, money } from "./format";

test("compactNumber formats small numbers, thousands (k), millions (M), and billions (B)", () => {
  expect(compactNumber(0)).toBe("0");
  expect(compactNumber(42)).toBe("42");
  expect(compactNumber(1234)).toBe("1.2k");
  expect(compactNumber(12_000)).toBe("12k");
  expect(compactNumber(27_438)).toBe("27k");
  expect(compactNumber(135_056)).toBe("135k");
  expect(compactNumber(1_500_000)).toBe("1.5M");
  expect(compactNumber(38_300_000)).toBe("38.3M");
  expect(compactNumber(1_000_000_000)).toBe("1B");
  expect(compactNumber(1_250_000_000)).toBe("1.3B");
  expect(compactNumber(13_927_800_000)).toBe("13.9B");
});

test("formatInteger and money format large counts and USD cleanly", () => {
  expect(formatInteger(1234567)).toBe("1,234,567");
  expect(money(0)).toBe("$0");
  expect(money(0.004)).toBe("$0.0040");
  expect(money(1.27)).toBe("$1.27");
  expect(money(1240.5)).toBe("$1,240.50");
});
