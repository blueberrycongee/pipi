import { platform } from "nsh";
import { expect, test } from "nsh/test";
import { FONT_SIZES, resetFontSizes, setFontSize } from "../store/prefs";
import {
  bubbleLeading,
  bubbleLineHeight,
  bubbleType,
  inlineCodeSize,
  readingLeading,
  readingLineHeight,
  readingType,
  uiHeight,
  uiIconSize,
  uiMinHeight,
  uiRowHeight,
  uiType,
} from "./typography";

test("default 13pt interface size emits original Tailwind tokens verbatim", () => {
  resetFontSizes();
  expect(uiType("2xs")).toBe("text-2xs");
  expect(uiType("xs")).toBe("text-xs");
  expect(uiType("sm")).toBe("text-sm");
  expect(uiType("base")).toBe("text-base");
  expect(uiType("xl")).toBe("text-xl");
  expect(uiHeight(24)).toBe("h-6");
  expect(uiHeight(26)).toBe("h-6.5");
  expect(uiHeight(28)).toBe("h-7");
  expect(uiHeight(32)).toBe("h-8");
  expect(uiMinHeight(44)).toBe("min-h-11");
  expect(uiIconSize(14)).toBe(14);
});

test("interface scale preserves type ladder, row heights, and title bar ceiling across 11–16pt", () => {
  try {
    setFontSize("ui", FONT_SIZES.ui.min);
    expect(uiType("base")).toBe("text-[11px]/[1.54]");
    expect(uiType("sm")).toBe("text-[10px]/[1.5]");
    expect(uiType("2xs")).toBe("text-[9px]/[1.4]");
    expect(uiRowHeight(24)).toBe(24);
    expect(uiRowHeight(28)).toBe(26);
    expect(uiRowHeight(32)).toBe(28);
    expect(uiHeight(28)).toBe("h-[26px]");

    setFontSize("ui", FONT_SIZES.ui.max);
    expect(uiType("base")).toBe("text-[16px]/[1.54]");
    expect(uiType("sm")).toBe("text-[15px]/[1.5]");
    expect(uiRowHeight(24)).toBe(30);
    expect(uiRowHeight(28)).toBe(34);
    expect(uiRowHeight(32)).toBe(38);
    // Tab pills stay well inside the 44pt window title bar even at 16pt.
    expect(uiRowHeight(28, { max: 34 })).toBe(34);
    expect(uiRowHeight(24, { max: 28 })).toBe(28);
    expect(uiHeight(28, { max: 34 })).toBe("h-[34px]");
    expect(uiIconSize(14)).toBe(16);
  } finally {
    resetFontSizes();
  }
});

test("reading body line height is explicit integer points and follows the reading scale", () => {
  resetFontSizes();
  expect(readingType()).toBe("text-md");
  expect(readingLineHeight()).toBe(23);
  expect(readingLeading()).toBe("leading-[23px]");
  expect(readingLeading("sm")).toBe("leading-[20px]");

  try {
    setFontSize("reading", 18);
    expect(readingType()).toBe("text-[18px]/[1.57]");
    expect(readingLineHeight()).toBe(29);
    expect(readingLeading()).toBe("leading-[29px]");
    expect(readingLeading("sm")).toBe("leading-[24px]");
  } finally {
    resetFontSizes();
  }
});

test("bubble typography uses the platform's compact integer chat grid across the reading scale", () => {
  resetFontSizes();
  const desktop = platform.desktop;
  expect(bubbleLineHeight()).toBe(desktop ? 20 : 22);
  expect(bubbleLeading()).toBe(desktop ? "leading-[20px]" : "leading-[22px]");
  expect(bubbleType()).toBe(desktop ? "text-md leading-[20px]" : "text-[16px]/[22px]");
  expect(inlineCodeSize()).toBe(12);

  const expected: Record<number, { bubble: number; reading: number; code: number }> = desktop
    ? {
        12: { bubble: 17, reading: 20, code: 10 },
        13: { bubble: 19, reading: 21, code: 11 },
        14: { bubble: 20, reading: 23, code: 12 },
        15: { bubble: 21, reading: 24, code: 13 },
        16: { bubble: 23, reading: 26, code: 14 },
        18: { bubble: 26, reading: 29, code: 15 },
        20: { bubble: 29, reading: 33, code: 17 },
        22: { bubble: 31, reading: 36, code: 19 },
      }
    : {
        12: { bubble: 19, reading: 20, code: 10 },
        13: { bubble: 21, reading: 21, code: 11 },
        14: { bubble: 22, reading: 23, code: 12 },
        15: { bubble: 23, reading: 24, code: 13 },
        16: { bubble: 25, reading: 26, code: 14 },
        18: { bubble: 29, reading: 29, code: 15 },
        20: { bubble: 32, reading: 33, code: 17 },
        22: { bubble: 34, reading: 36, code: 19 },
      };
  try {
    for (const [size, want] of Object.entries(expected).map(([size, want]) => [Number(size), want] as const)) {
      setFontSize("reading", size);
      expect(bubbleLineHeight()).toBe(want.bubble);
      expect(readingLineHeight()).toBe(want.reading);
      expect(inlineCodeSize()).toBe(want.code);
      expect(Number.isInteger(bubbleLineHeight())).toBe(true);
      expect(Number.isInteger(readingLineHeight())).toBe(true);
    }
    expect(bubbleType()).toBe(desktop ? "text-[22px]/[1.57] leading-[31px]" : "text-[25px]/[34px]");
  } finally {
    resetFontSizes();
  }
});
