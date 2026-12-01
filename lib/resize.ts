import { cleanup, effect, signal, untracked, windowSize } from "nsh";
import type { ViewStyle } from "nsh";

/** How long after the last resize input the glass materials come back. */
const RESIZE_QUIET_MS = 140;

const windowResizeBurst = signal(false);
const sashResizeBurst = signal(false);
let windowTimer: ReturnType<typeof setTimeout> | undefined;
let sashTimer: ReturnType<typeof setTimeout> | undefined;

/** Whether a window or split-sash resize is in flight, including its short trailing quiet window. */
export const resizeBurstActive = () => windowResizeBurst() || sashResizeBurst();

/**
 * A glass material while its surface is resizing repaints a blurred copy of
 * everything behind it on every frame. The glass surfaces already carry a
 * translucent tint of their own, so during the burst they keep that tint and
 * drop only the blur; the material returns after the input rests.
 */
export function glassDuringResize<T extends ViewStyle | undefined>(style: T): T | undefined {
  return resizeBurstActive() ? undefined : style;
}

/** Marks the split sash as dragging; the trailing debounce keeps the glass off between adjacent pointer steps. */
export function setSplitSashResizing(active: boolean) {
  clearTimeout(sashTimer);
  sashTimer = undefined;
  if (active) {
    sashResizeBurst.set(true);
    return;
  }
  sashTimer = setTimeout(() => {
    sashTimer = undefined;
    sashResizeBurst.set(false);
  }, RESIZE_QUIET_MS);
}

/**
 * Watches the surface size once at the shell root. The burst signal changes
 * only on the first size change and after the input has rested, never once per
 * resize frame, so subscribing glass surfaces flip materials exactly twice.
 */
export function observeWindowResizeBursts() {
  let width = untracked(windowSize).width;
  let height = untracked(windowSize).height;
  effect(() => {
    const size = windowSize();
    if (size.width === width && size.height === height) return;
    width = size.width;
    height = size.height;
    untracked(() => {
      clearTimeout(windowTimer);
      windowTimer = undefined;
      windowResizeBurst.set(true);
      windowTimer = setTimeout(() => {
        windowTimer = undefined;
        windowResizeBurst.set(false);
      }, RESIZE_QUIET_MS);
    });
  });
  cleanup(() => {
    clearTimeout(windowTimer);
    windowTimer = undefined;
    windowResizeBurst.set(false);
  });
}
