export type PipMenuPlacement = "top" | "bottom" | "left" | "right";
export type PipMenuBubbleSide = "left" | "right";

export interface PipMenuFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PipMenuSize {
  width: number;
  height: number;
}

/** The same quiet breathing room every anchored surface keeps from the window. */
export const PIP_MENU_MARGIN = 12;
/** The gap between a message bubble and its action menu. */
export const PIP_MENU_GAP = 8;

/**
 * The seat needs the sticker panel's width so switching panels never moves
 * horizontally, but only the action menu's height: constrained vertical room
 * is handled by scrolling inside the sticker panel rather than choosing a
 * worse seat for the menu.
 */
export const PIP_MENU_ENVELOPE: PipMenuSize = { width: 285, height: 161 };

const fitsRight = (bubble: PipMenuFrame, pane: PipMenuFrame, size: PipMenuSize, gap: number, margin: number) =>
  bubble.x + bubble.width + gap + size.width + margin <= pane.x + pane.width;

const fitsLeft = (bubble: PipMenuFrame, pane: PipMenuFrame, size: PipMenuSize, gap: number, margin: number) =>
  bubble.x - gap - size.width - margin >= pane.x;

/**
 * Chooses the menu's relation to its bubble. Side seats win while the whole
 * panel can sit there without touching the pane's edge; when neither side is
 * honest room, the menu goes above the bubble as Messages does, or below when
 * that is the side with room. The returned placement is a preference: nsh's
 * Overlay still owns the final measurement, flipping and viewport clamping.
 */
export function choosePipMenuPlacement(input: {
  bubble: PipMenuFrame;
  pane: PipMenuFrame;
  side: PipMenuBubbleSide;
  size?: PipMenuSize;
  gap?: number;
  margin?: number;
}): PipMenuPlacement {
  const size = input.size ?? PIP_MENU_ENVELOPE;
  const gap = input.gap ?? PIP_MENU_GAP;
  const margin = input.margin ?? PIP_MENU_MARGIN;
  const { bubble, pane } = input;
  const primary: PipMenuPlacement = input.side === "left" ? "right" : "left";
  const secondary: PipMenuPlacement = primary === "right" ? "left" : "right";
  const sideFits = {
    right: fitsRight(bubble, pane, size, gap, margin),
    left: fitsLeft(bubble, pane, size, gap, margin),
  };
  if (sideFits[primary]) return primary;
  if (sideFits[secondary]) return secondary;

  const topFits = bubble.y - gap - size.height >= pane.y + margin;
  const bottomFits = bubble.y + bubble.height + gap + size.height <= pane.y + pane.height - margin;
  if (topFits) return "top";
  if (bottomFits) return "bottom";

  const topRoom = bubble.y - pane.y;
  const bottomRoom = pane.y + pane.height - (bubble.y + bubble.height);
  return topRoom >= bottomRoom ? "top" : "bottom";
}
