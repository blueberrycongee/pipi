/** The pause macOS users recognize as a deliberate press-and-hold. */
export const PIP_LONG_PRESS_MS = 400;
/** Movement past this many points is a drag, never a long press. */
export const PIP_LONG_PRESS_CANCEL_SLOP = 5;

export interface PipLongPressPoint {
  x: number;
  y: number;
}

export type PipLongPressState =
  | { phase: "idle" }
  | { phase: "armed"; token: number; start: PipLongPressPoint }
  | { phase: "fired"; token: number };

export type PipLongPressEvent =
  | { type: "down"; token: number; at: PipLongPressPoint }
  | { type: "move"; at: PipLongPressPoint }
  | { type: "up" }
  | { type: "timeout"; token: number };

export interface PipLongPressTransition {
  state: PipLongPressState;
  fire?: PipLongPressPoint;
}

const idle: PipLongPressState = { phase: "idle" };

/** The press-and-hold gesture as data: every cancellation is decided here, with no timers or platform events involved. */
export function reducePipLongPress(
  state: PipLongPressState,
  event: PipLongPressEvent,
  slop = PIP_LONG_PRESS_CANCEL_SLOP,
): PipLongPressTransition {
  if (event.type === "down") {
    return { state: { phase: "armed", token: event.token, start: event.at } };
  }
  if (event.type === "up") return { state: idle };
  if (state.phase === "armed" && event.type === "move") {
    const dx = event.at.x - state.start.x;
    const dy = event.at.y - state.start.y;
    return dx * dx + dy * dy > slop * slop ? { state: idle } : { state };
  }
  if (state.phase === "armed" && event.type === "timeout" && event.token === state.token) {
    return { state: { phase: "fired", token: state.token }, fire: state.start };
  }
  return { state };
}

interface PointEvent {
  pagePosition: PipLongPressPoint;
}

interface MoveEvent extends PointEvent {
  pressedButton: unknown;
}

/** Wires the pure gesture to timers. Movement and release cancel it; only the armed token's own timeout may fire. */
export function createPipLongPress(fire: (at: PipLongPressPoint) => void) {
  let state: PipLongPressState = idle;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextToken = 0;

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const apply = (event: PipLongPressEvent) => {
    const before = state;
    const transition = reducePipLongPress(before, event);
    state = transition.state;
    if (before.phase === "armed" && state.phase !== "armed") clear();
    if (transition.fire) fire(transition.fire);
  };

  return {
    down(e: PointEvent) {
      clear();
      const token = ++nextToken;
      apply({ type: "down", token, at: e.pagePosition });
      timer = setTimeout(() => {
        timer = undefined;
        apply({ type: "timeout", token });
      }, PIP_LONG_PRESS_MS);
    },
    move(e: MoveEvent) {
      if (e.pressedButton) apply({ type: "move", at: e.pagePosition });
    },
    up() {
      apply({ type: "up" });
    },
    cancel() {
      apply({ type: "up" });
    },
    dispose() {
      clear();
      state = idle;
    },
  };
}
