import { fontScale, keyboardFrame, platform, safeArea, signal, windowSize } from "nsh";
import { focusedWindow, isAvailable, Window, windows, type TitleBarArea, type WindowRef } from "nsh/desktop";
import { Haptics } from "nsh/mobile";
import { wallpaper } from "../store/prefs";

const ZERO_TITLE_BAR: TitleBarArea = { height: 0, left: 0, right: 0 };
const boundWindow = signal<WindowRef | null>(null);

/**
 * Registers the `WindowRef` captured while rendering the window root (`Shell`).
 * All layout helpers read `win.titleBar()` through this ref rather than calling
 * the render-scoped global `titleBar()`, which throws outside a `<Window>`
 * render frame (event handlers, rAF, Promise callbacks, timers).
 */
export function bindWindow(win: WindowRef | null): () => void {
  boundWindow.set(win);
  return () => {
    if (boundWindow() === win) boundWindow.set(null);
  };
}

/**
 * Reactive title bar insets for the active window, safe to read from any
 * context (render, reactive props/effects, event handlers, async callbacks).
 */
export function titleBarArea(win?: WindowRef | null): TitleBarArea {
  const target =
    win ??
    boundWindow() ??
    (isAvailable ? (Window.get("main") ?? focusedWindow() ?? windows()[0] ?? null) : null);
  return target ? target.titleBar() : ZERO_TITLE_BAR;
}

/**
 * Right padding that keeps content clear of native caption buttons `right`
 * points wide at the window's edge. `frameInset` is how far the content's
 * containing panel already sits in from that edge; `base` is the padding the
 * layout wants when there are no buttons there.
 */
export function titleBarRightPadding(right: number, base = 12, frameInset = 0): number {
  return base + Math.max(0, right - frameInset);
}

/** Top padding that keeps a full-window layer below the hidden title bar, never less than its own inset. */
export function titleBarTopPadding(height: number, base: number): number {
  return Math.max(base, height);
}

/**
 * Under this width the sidebar stops taking a slice of the window and floats
 * over the pane as a drawer — a phone's width, or a desktop window dragged
 * that narrow.
 */
export const SIDEBAR_DRAWER_BELOW = 700;
/** Width of the collapsed Super Agent sidebar rail in points. */
export const SIDEBAR_RAIL_WIDTH = 92;
export const compactLayout = () => windowSize().width < SIDEBAR_DRAWER_BELOW;

export const MOBILE_COMPOSER_PILL_HEIGHT = 44;

export function shortChatKeyboardViewport() {
  if (platform.os !== "ios") return false;
  const { width, height } = windowSize();
  const keyboard = keyboardFrame().height;
  return width > height && keyboard > 0 && height - keyboard < 260;
}

/** True on phones and tablets (iOS, Android), never on desktop or narrow desktop windows. */
export const isMobile = () => !platform.desktop;

let touchLayoutOverride: boolean | undefined;

/** Test-only hook: lets headless unit tests (which default to a phone viewport) exercise desktop vs touch branches. */
export function _setTouchLayoutOverrideForTest(value: boolean | undefined) {
  touchLayoutOverride = value;
}

/** True whenever the layout should use thumb-sized targets and touch-first affordances. */
export const isTouchLayout = () => (touchLayoutOverride !== undefined ? touchLayoutOverride : !platform.desktop || compactLayout());

/** True at iOS/Android accessibility Dynamic Type sizes where dense horizontal rows should stack vertically. */
export const isAccessibilityTextSize = () => fontScale() >= 1.5;

/** System font scale clamped to `[1, max]` for chrome containers whose dimensions track Dynamic Type. */
export const cappedFontScale = (max: number) => Math.min(Math.max(fontScale(), 1), max);

/**
 * Without a wallpaper the main pane floats as a paper sheet inside the window
 * tray, this many points in from the window's edges (the `py-[7px]`/`p-[7px]`
 * in `SidebarSplit`). Over a wallpaper the surface runs full-bleed edge-to-edge,
 * while the title strip, onboarding header, sidebar header, and window controls
 * keep this exact same vertical inset so switching skins never shifts any top
 * control.
 */
export const SHEET_INSET = 7;

/**
 * The app title bar's height in points — nsh.json's `window.titleBar.height`.
 * The strips and the content below them size themselves from this constant
 * rather than `titleBarArea().height`: on macOS the runtime keeps the traffic
 * lights centered in the height it reports, and raising `controlsOffset.y` to
 * drop them onto the strip's line inflates that report (twice the offset
 * center) — a number nothing in the layout may follow, or the strip grows
 * under the pills and undoes the alignment.
 */
export const TITLE_BAR_HEIGHT = 44;

/** Mobile top bar clearance under the system safe area for floating Liquid Glass chrome. */
export const MOBILE_TOP_BAR_HEIGHT = 56;

/** The visible radius of macOS's traffic lights: their center rests this far below `controlsOffset.y`. */
const TRAFFIC_LIGHT_RADIUS = 6.5;

/**
 * The horizontal line the title strip's contents sit on, measured from the
 * window's top edge: the sheet's margin plus half the strip (`29pt`).
 * Everything at the window's top — tab pills, the sidebar's hide button, the
 * onboarding header, the traffic lights — centers on this one constant line
 * regardless of wallpaper. Pure on purpose: the strip's height is the app's
 * own (`TITLE_BAR_HEIGHT`), and the window's `titleBar` signal must not be
 * read where writing it back would loop.
 */
export const stripLine = (sheetInset = SHEET_INSET) => sheetInset + TITLE_BAR_HEIGHT / 2;

/**
 * The `controlsOffset` that centers macOS's traffic lights on the strip's
 * constant line (`{ x: 16, y: 22.5 }` for `SHEET_INSET`). `x` is nsh.json's 16
 * — the runtime takes the pair whole, so it is repeated here.
 */
export const trafficLightsOffset = (sheetInset = SHEET_INSET) => ({
  x: 16,
  y: stripLine(sheetInset) - TRAFFIC_LIGHT_RADIUS,
});

/**
 * The title bar height the window asks the runtime for. macOS and Windows keep
 * the app's own; Linux's GTK window controls ignore `controlsOffset` and sit
 * centered in this height, so there it is twice the strip's line, which puts
 * them on that line beside the tab pills.
 */
export const nativeTitleBarHeight = (os: string, sheetInset = SHEET_INSET) =>
  os === "linux" ? 2 * stripLine(sheetInset) : TITLE_BAR_HEIGHT;

/**
 * Top offset of the title strip inside the main pane container. Without a
 * wallpaper the main pane container already sits `SHEET_INSET` below the
 * window's top edge (`py-[7px]` / `p-[7px]`), so the strip starts at `0`; over
 * a wallpaper the main pane runs full-bleed from `y = 0`, so the strip carries
 * `SHEET_INSET` to keep its controls on the exact same `stripLine`.
 */
export const paneTopInset = () => (wallpaper() ? SHEET_INSET : 0);

/**
 * The pane's top bar height measured from the top of the main pane container:
 * `TITLE_BAR_HEIGHT` plus `paneTopInset()` on desktop (so content clears the
 * constant `stripLine` over full-bleed wallpapers too), or the system safe-area
 * top inset plus thumb-sized floating chrome clearance on mobile.
 */
export const topBarHeight = () => {
  if (!platform.desktop) return safeArea().top + MOBILE_TOP_BAR_HEIGHT;
  return TITLE_BAR_HEIGHT + paneTopInset();
};

/** Top scroll-veil height above coding and persona transcripts (before pane inset / safe area). */
export const VEIL_HEIGHT_CODING = 56;
export const VEIL_HEIGHT_PERSONA = 84;

/** Total height of the top scroll veil in points, including desktop pane inset or mobile safe area. */
export const topVeilHeight = (persona: boolean) =>
  (persona ? VEIL_HEIGHT_PERSONA : VEIL_HEIGHT_CODING) + (platform.desktop ? paneTopInset() : safeArea().top);

/**
 * What a bottom-docked element rises by: the home indicator's inset, and the
 * software keyboard while it is up — both zero on a desktop.
 */
export const bottomInset = () => Math.max(safeArea().bottom, keyboardFrame().height);

/**
 * A document's column: a 720pt measure, a step
 * narrower than a reply's 760pt prose, on the conversation's 24pt margin.
 */
export const DOC_COLUMN = "mx-auto w-full max-w-192 px-6";

/**
 * The conversation's stage: one rail every row, the
 * working footer and the composer share, Super Agent and coding session
 * alike — 24pt off the pane's edges (20 in a split) and at most 960pt wide —
 * so a session change never moves the composer's edges. What stands on it
 * keeps its own measure below.
 */
export const CHAT_STAGE_MAX_WIDTH = 960;
export const CHAT_STAGE = "w-full max-w-240 self-center";
/** Stage class for a conversation rail: full pane width for Super Agent (SMS), centered 960pt cap for coding sessions. */
export const chatStage = (sms = false) => (sms ? "w-full" : CHAT_STAGE);
/** Horizontal padding class for a conversation stage: 16pt (`px-4`) for Super Agent (SMS), 24pt (`px-6`) for coding sessions. */
export const chatStagePadding = (sms = false) => (sms ? "px-4" : "px-6");
/** A coding reply's prose (paragraphs, headings, lists, quotes, reasoning): 760pt; code, tables and tool output take the stage. */
export const CHAT_PROSE_MEASURE = "max-w-190";

/**
 * Two caps on one bubble — a share of its rail, then a measure — are two
 * nested views (`[outer, inner]`): one view cannot hold two `max-w-*`. The
 * outer is a row the inner shrinks in, so content that measures wider than
 * it is offered (a code block, an image) still keeps to the share.
 */
const caps = (share: string, measure: string) => [`flex-row ${share}`, `shrink ${measure}`] as const;
export const SMS_USER_BUBBLE_CAPS = caps("max-w-[62.5%]", "max-w-[720px]");
export const CODING_USER_BUBBLE_CAPS = caps("max-w-[70%]", "max-w-[580px]");
export const SPLIT_USER_BUBBLE_CAPS = caps("max-w-[82%]", "max-w-[580px]");
const PIP_TEXT_CAPS = caps("max-w-[62.5%]", "max-w-[720px]");
const PIP_WIDE_CAPS = caps("max-w-[80%]", "max-w-[960px]");
/** Pip's bubble, past its 40pt avatar slot: text to 62.5%/720pt, code, tables and media to 80%/960pt. */
export const pipBubbleCaps = (wide: boolean) => (wide ? PIP_WIDE_CAPS : PIP_TEXT_CAPS);

/** The stage's width on a pane `paneWidth` wide with `horizontalPadding` each side. */
export const chatStageWidth = (paneWidth: number, horizontalPadding: number, sms = false) => {
  const inner = Math.max(200, paneWidth - 2 * horizontalPadding);
  return sms ? inner : Math.min(inner, CHAT_STAGE_MAX_WIDTH);
};

/** The widest a sent SMS bubble stands on a stage `stageWidth` wide: `SMS_USER_BUBBLE_CAPS`, as a number. */
export const smsUserBubbleMaxWidth = (stageWidth: number) => Math.min(stageWidth * 0.625, 720);

/**
 * Gesture coordination between horizontal scroll views (code blocks, tables,
 * attachment strips) and the root swipe-to-open sidebar drawer: a touch that
 * began inside a horizontal scrollable yields mid-screen horizontal pans to it,
 * while a drag starting from the left edge still opens the drawer.
 */
let lastHorizontalTouchAt = 0;
export function markHorizontalScrollTouch() {
  lastHorizontalTouchAt = Date.now();
}
export function wasRecentHorizontalScrollTouch(windowMs = 600): boolean {
  return Date.now() - lastHorizontalTouchAt < windowMs;
}

/** Safe haptic helpers: crisp tactile feedback on iOS/Android, silent no-op elsewhere. */
export function hapticSelection() {
  if (platform.desktop) return;
  try {
    Haptics.selection();
  } catch {}
}

export function hapticLight() {
  if (platform.desktop) return;
  try {
    Haptics.impact("light");
  } catch {}
}

export function hapticMedium() {
  if (platform.desktop) return;
  try {
    Haptics.impact("medium");
  } catch {}
}

export function hapticNotification(kind: "success" | "warning" | "error") {
  if (platform.desktop) return;
  try {
    Haptics.notification(kind);
  } catch {}
}
