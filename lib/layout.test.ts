import { platform } from "nsh";
import { expect, test } from "nsh/test";
import { setTranscriptWidth, setWallpaperPref } from "../store/prefs";
import {
  CHAT_PROSE_MEASURE,
  CHAT_STAGE,
  CHAT_STAGE_MAX_WIDTH,
  chatProseMeasure,
  chatStage,
  chatStageMaxWidth,
  chatStagePadding,
  chatStageWidth,
  centeredBoxLeftInSafeSpan,
  CODING_USER_BUBBLE_CAPS,
  DOC_COLUMN,
  isTranscriptWidth,
  MOBILE_TOP_BAR_HEIGHT,
  mobileUserBubbleCaps,
  nativeTitleBarHeight,
  paneTopInset,
  pipBubbleCaps,
  SHEET_INSET,
  SIDEBAR_RAIL_WIDTH,
  smsUserBubbleCaps,
  smsUserBubbleMaxWidth,
  SPLIT_USER_BUBBLE_CAPS,
  stripLine,
  TITLE_BAR_HEIGHT,
  titleBarRightPadding,
  titleBarTopPadding,
  topBarHeight,
  trafficLightsOffset,
  TRANSCRIPT_WIDTHS,
  TRANSCRIPT_WIDTH_SPECS,
} from "./layout";

// The hidden title bar's safe-area arithmetic: Windows/Linux caption buttons
// reserve real width at the window edge, and full-window layers stay below
// the bar's height.
//
//   nsh test lib/layout.test.ts

test("right padding reserves the caption buttons' width plus the layout's own gap", () => {
  expect(titleBarRightPadding(0)).toBe(12);
  expect(titleBarRightPadding(138)).toBe(150);
  // A panel already inset from the window edge only reserves the overlap that remains.
  expect(titleBarRightPadding(138, 10, 12)).toBe(136);
  expect(titleBarRightPadding(100, 10, 120)).toBe(10);
});

test("centered boxes keep exact pane centering when clear and clamp into the safe span when narrow", () => {
  expect(centeredBoxLeftInSafeSpan(1000, 300, 100, 900)).toBe(350);
  expect(centeredBoxLeftInSafeSpan(1000, 300, 420, 900)).toBe(420);
  expect(centeredBoxLeftInSafeSpan(1000, 300, 100, 600)).toBe(300);
  expect(centeredBoxLeftInSafeSpan(1000, 20, 700, 720)).toBe(700);
});

test("top padding keeps a layer below the title bar without growing past zero-height reports", () => {
  expect(titleBarTopPadding(0, 24)).toBe(24);
  expect(titleBarTopPadding(32, 24)).toBe(32);
  expect(titleBarTopPadding(44, 12)).toBe(44);
  expect(titleBarTopPadding(28, 24)).toBe(28);
});

test("Linux asks for a bar twice the strip's line so its centered controls sit on it", () => {
  expect(nativeTitleBarHeight("linux", SHEET_INSET) / 2).toBe(stripLine(SHEET_INSET));
  expect(nativeTitleBarHeight("linux", SHEET_INSET)).toBe(58);
  expect(nativeTitleBarHeight("linux", 0)).toBe(TITLE_BAR_HEIGHT);
  for (const os of ["macos", "windows"]) {
    expect(nativeTitleBarHeight(os, SHEET_INSET)).toBe(TITLE_BAR_HEIGHT);
    expect(nativeTitleBarHeight(os, 0)).toBe(TITLE_BAR_HEIGHT);
  }
});

test("default strip line, traffic lights, and top bar height keep a constant 29pt center with or without wallpaper", () => {
  expect(stripLine()).toBe(29);
  expect(trafficLightsOffset()).toEqual({ x: 16, y: 22.5 });
  expect(nativeTitleBarHeight("macos")).toBe(TITLE_BAR_HEIGHT);
  expect(nativeTitleBarHeight("linux")).toBe(58);

  setWallpaperPref(null);
  expect(paneTopInset()).toBe(SHEET_INSET);
  expect(topBarHeight()).toBe(platform.desktop ? TITLE_BAR_HEIGHT + SHEET_INSET : MOBILE_TOP_BAR_HEIGHT);

  setWallpaperPref({
    path: "/Users/pip/Pictures/wallpaper.png",
    name: "wallpaper.png",
    kind: "image",
    width: 1920,
    height: 1080,
    adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
    dominantColor: "#2d6ea3",
  });
  try {
    expect(paneTopInset()).toBe(SHEET_INSET);
    expect(topBarHeight()).toBe(platform.desktop ? TITLE_BAR_HEIGHT + SHEET_INSET : MOBILE_TOP_BAR_HEIGHT);
  } finally {
    setWallpaperPref(null);
  }
});

test("Super Agent (SMS) and Coding share the same centered stage and 24pt padding by default", () => {
  expect(chatStage()).toBe(CHAT_STAGE);
  expect(chatStage(false)).toBe(CHAT_STAGE);
  expect(chatStage(true)).toBe(CHAT_STAGE);

  expect(chatStagePadding()).toBe("px-6");
  expect(chatStagePadding(false)).toBe("px-6");
  expect(chatStagePadding(true)).toBe("px-6");

  expect(chatStageWidth(1200, 24)).toBe(CHAT_STAGE_MAX_WIDTH);
  expect(chatStageWidth(1200, 24, false)).toBe(CHAT_STAGE_MAX_WIDTH);
  expect(chatStageWidth(1200, 16, true)).toBe(CHAT_STAGE_MAX_WIDTH);
  expect(chatStageWidth(1200, 24, true)).toBe(CHAT_STAGE_MAX_WIDTH);
  expect(chatStageWidth(180, 16, true)).toBe(200);
});

test("Super Agent bubbles fit the desktop column and leave room for actions without changing coding or split caps", () => {
  expect(smsUserBubbleCaps(true)).toEqual(["flex-row max-w-[84%]", "shrink max-w-[540px]"]);
  expect(pipBubbleCaps(false, true)).toEqual(["flex-row max-w-[84%]", "shrink max-w-[576px]"]);
  expect(pipBubbleCaps(true, true)).toEqual(["flex-row max-w-[90%] pr-3", "shrink max-w-[960px]"]);
  expect(CODING_USER_BUBBLE_CAPS).toEqual(["flex-row max-w-[70%]", "shrink max-w-[580px]"]);
  expect(SPLIT_USER_BUBBLE_CAPS).toEqual(["flex-row max-w-[82%]", "shrink max-w-[580px]"]);

  expect(smsUserBubbleMaxWidth(500, true)).toBe(420);
  expect(smsUserBubbleMaxWidth(800, true)).toBe(540);
  expect(smsUserBubbleMaxWidth(1152, true)).toBe(540);
  expect(smsUserBubbleMaxWidth(1600, true)).toBe(540);

  expect(pipBubbleCaps(false, false)).toEqual(["flex-row max-w-[82%]", "shrink max-w-[720px]"]);
  expect(pipBubbleCaps(true, false)).toEqual(["flex-row max-w-[90%]", "shrink max-w-[960px]"]);
  expect(mobileUserBubbleCaps(false)).toEqual(["flex-row max-w-[82%]", "shrink max-w-[720px]"]);
  expect(mobileUserBubbleCaps(true)).toEqual(["flex-row max-w-[90%]", "shrink max-w-[720px]"]);
  expect(Math.abs(smsUserBubbleMaxWidth(390, false) - 319.8)).toBeLessThan(0.001);
  expect(smsUserBubbleMaxWidth(1152, false)).toBe(720);
});

test("collapsed sidebar rail width matches the 92pt symmetric rail contract", () => {
  expect(SIDEBAR_RAIL_WIDTH).toBe(92);
});

test("transcript width presets resize all conversation stages and coding prose without changing Docs", () => {
  expect(TRANSCRIPT_WIDTHS).toEqual(["narrow", "medium", "wide", "full"]);
  expect(isTranscriptWidth("full")).toBe(true);
  expect(isTranscriptWidth("max")).toBe(false);
  try {
    setTranscriptWidth("narrow");
    expect(chatStageMaxWidth()).toBe(720);
    expect(chatStage(false)).toBe(TRANSCRIPT_WIDTH_SPECS.narrow.stageClass);
    expect(chatStage(true)).toBe(TRANSCRIPT_WIDTH_SPECS.narrow.stageClass);
    expect(chatProseMeasure()).toBe("max-w-[720px]");
    expect(chatStageWidth(1400, 24, false)).toBe(720);
    expect(chatStageWidth(1400, 24, true)).toBe(720);
    expect(DOC_COLUMN).toBe("mx-auto w-full max-w-192 px-6");

    setTranscriptWidth("wide");
    expect(chatStageMaxWidth()).toBe(1160);
    expect(chatStage(false)).toBe(TRANSCRIPT_WIDTH_SPECS.wide.stageClass);
    expect(chatStage(true)).toBe(TRANSCRIPT_WIDTH_SPECS.wide.stageClass);
    expect(chatProseMeasure()).toBe("max-w-[920px]");
    expect(chatStageWidth(1400, 24, false)).toBe(1160);
    expect(chatStageWidth(1400, 24, true)).toBe(1160);

    setTranscriptWidth("full");
    expect(TRANSCRIPT_WIDTH_SPECS.full.stageMaxWidth).toBeUndefined();
    expect(chatStageMaxWidth()).toBeUndefined();
    expect(chatStage(false)).toBe("w-full");
    expect(chatStage(true)).toBe("w-full");
    expect(chatProseMeasure()).toBe("max-w-[1040px]");
    expect(chatStageWidth(1400, 24, false)).toBe(1352);
    expect(chatStageWidth(1400, 24, true)).toBe(1352);
    expect(chatStageWidth(180, 24, true)).toBe(200);
    expect(DOC_COLUMN).toBe("mx-auto w-full max-w-192 px-6");

    setTranscriptWidth("medium");
    expect(chatStageMaxWidth()).toBe(CHAT_STAGE_MAX_WIDTH);
    expect(chatStage(false)).toBe(CHAT_STAGE);
    expect(chatStage(true)).toBe(CHAT_STAGE);
    expect(chatProseMeasure()).toBe(CHAT_PROSE_MEASURE);
  } finally {
    setTranscriptWidth("medium");
  }
});
