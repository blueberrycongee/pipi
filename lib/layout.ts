import { keyboardFrame, platform, safeArea, signal, windowSize } from "nsh";
import { focusedWindow, isAvailable, Window, windows, type TitleBarArea, type WindowRef } from "nsh/desktop";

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
export const compactLayout = () => windowSize().width < SIDEBAR_DRAWER_BELOW;

/**
 * Without a wallpaper the main pane floats as a paper sheet inside the window
 * tray, this many points in from the window's edges (the `py-[7px]`/`p-[7px]`
 * in `SidebarSplit`). The sheet's title strip — and everything centered in it,
 * the tab pills — sits this far below the window's top edge, so the window
 * controls and the sidebar's header button aim at the same line rather than at
 * the strip's geometric center.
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

/** The visible radius of macOS's traffic lights: their center rests this far below `controlsOffset.y`. */
const TRAFFIC_LIGHT_RADIUS = 6.5;

/**
 * The horizontal line the title strip's contents sit on, measured from the
 * window's top edge: the sheet's margin plus half the strip. Everything at the
 * window's top — tab pills, the sidebar's hide button, the traffic lights —
 * centers on this one line. Pure on purpose: the strip's height is the app's
 * own (`TITLE_BAR_HEIGHT`), and the window's `titleBar` signal must not be
 * read where writing it back would loop (`Shell`'s controls effect).
 */
export const stripLine = (sheetInset: number) => sheetInset + TITLE_BAR_HEIGHT / 2;

/**
 * The `controlsOffset` that centers macOS's traffic lights on the strip's
 * line: the sheet inset's line, or the window top's own over a wallpaper (the
 * sheet runs edge-to-edge there). `x` is nsh.json's 16 — the runtime takes the
 * pair whole, so it is repeated here.
 */
export const trafficLightsOffset = (sheetInset: number) => ({
  x: 16,
  y: stripLine(sheetInset) - TRAFFIC_LIGHT_RADIUS,
});

/**
 * The title bar height the window asks the runtime for. macOS and Windows keep
 * the app's own; Linux's GTK window controls ignore `controlsOffset` and sit
 * centered in this height, so there it is twice the strip's line, which puts
 * them on that line beside the tab pills.
 */
export const nativeTitleBarHeight = (os: string, sheetInset: number) =>
  os === "linux" ? 2 * stripLine(sheetInset) : TITLE_BAR_HEIGHT;

/**
 * The pane's top bar: the app's title bar height, plus where system UI sits
 * over the surface (a phone's notch and status bar) its inset — on a desktop
 * the title bar's own.
 */
export const topBarHeight = () => TITLE_BAR_HEIGHT + (platform.desktop ? 0 : safeArea().top);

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
/** A coding reply's prose (paragraphs, headings, lists, quotes, reasoning): 760pt; code, tables and tool output take the stage. */
export const CHAT_PROSE_MEASURE = "max-w-190";

/**
 * Two caps on one bubble — a share of its rail, then a measure — are two
 * nested views (`[outer, inner]`): one view cannot hold two `max-w-*`. The
 * outer is a row the inner shrinks in, so content that measures wider than
 * it is offered (a code block, an image) still keeps to the share.
 */
const caps = (share: string, measure: string) => [`flex-row ${share}`, `shrink ${measure}`] as const;
export const SMS_USER_BUBBLE_CAPS = caps("max-w-[72%]", "max-w-130");
export const CODING_USER_BUBBLE_CAPS = caps("max-w-[70%]", "max-w-[580px]");
export const SPLIT_USER_BUBBLE_CAPS = caps("max-w-[82%]", "max-w-[580px]");
const PIP_TEXT_CAPS = caps("max-w-[74%]", "max-w-[540px]");
const PIP_WIDE_CAPS = caps("max-w-[84%]", "max-w-180");
/** Pip's bubble, past its 40pt avatar slot: text to 540pt, code, tables and media to 720pt. */
export const pipBubbleCaps = (wide: boolean) => (wide ? PIP_WIDE_CAPS : PIP_TEXT_CAPS);

/** The stage's width on a pane `paneWidth` wide with `horizontalPadding` each side. */
export const chatStageWidth = (paneWidth: number, horizontalPadding: number) =>
  Math.min(Math.max(200, paneWidth - 2 * horizontalPadding), CHAT_STAGE_MAX_WIDTH);

/** The widest a sent SMS bubble stands on a stage `stageWidth` wide: `SMS_USER_BUBBLE_CAPS`, as a number. */
export const smsUserBubbleMaxWidth = (stageWidth: number) => Math.min(stageWidth * 0.72, 520);
