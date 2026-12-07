import type { ViewRef } from "nsh";
import {
  beginPipLongPressFocus,
  beginPipReply,
  coverPipReplyOriginal,
  type PipLongPressTarget,
  type PipMessageSnapshot,
  type PipReplyFocusFrame,
  type PipReplyTarget,
} from "../store/pip-interactions";
import { pipMessageNode } from "./PipAdornments";

export type PipFocusLayerMode = "reply" | "longPress";

const roots: Partial<Record<PipFocusLayerMode, ViewRef>> = {};

/** The focus layer owns the coordinate system; each mode registers its own full-pane root. */
export function registerPipFocusRoot(mode: PipFocusLayerMode, node: ViewRef | undefined) {
  if (node) roots[mode] = node;
  else delete roots[mode];
}

/** Measure the pane and the original in the same native batch, so their coordinates never straddle a scroll frame. */
export async function measurePipFocusFrame(target: PipMessageSnapshot, mode: PipFocusLayerMode): Promise<PipReplyFocusFrame | undefined> {
  const node = roots[mode];
  const bubble = pipMessageNode(target.displayId);
  if (!node || !bubble) return undefined;
  const measured = await Promise.all([node.measure(), bubble.measure()]).catch(() => undefined);
  const rootBox = measured?.[0];
  const bubbleBox = measured?.[1];
  if (!rootBox || !bubbleBox) return undefined;
  return {
    x: bubbleBox.pagePosition.x - rootBox.pagePosition.x,
    y: bubbleBox.pagePosition.y - rootBox.pagePosition.y,
    width: bubbleBox.bounds.size.width,
    height: bubbleBox.bounds.size.height,
    paneWidth: rootBox.bounds.size.width,
    paneHeight: rootBox.bounds.size.height,
  };
}

const preparedMeasure = new Map<string, Promise<PipReplyFocusFrame | undefined>>();
const preparedKey = (target: PipMessageSnapshot, mode: PipFocusLayerMode) => `${mode}:${target.displayId}`;

/** Measurement starts when the opening affordance appears, so choosing the action normally awaits an already-finished read. */
export function primePipFocusMeasurement(target: PipMessageSnapshot, mode: PipFocusLayerMode) {
  const key = preparedKey(target, mode);
  const existing = preparedMeasure.get(key);
  if (existing) return existing;
  const promise = measurePipFocusFrame(target, mode);
  preparedMeasure.set(key, promise);
  return promise;
}

async function takePrimedMeasurement(target: PipMessageSnapshot, mode: PipFocusLayerMode) {
  const key = preparedKey(target, mode);
  const promise = primePipFocusMeasurement(target, mode);
  const frame = await promise;
  if (preparedMeasure.get(key) === promise) preparedMeasure.delete(key);
  return frame;
}

/** Replicas that cannot faithfully reproduce the original (notably attachment-only cards) never veil it. */
export function faithfulFocusReplica(target: PipMessageSnapshot) {
  if (target.side === "left") return true;
  if ((target.imageBlocks?.length ?? 0) > 0) return true;
  return Boolean(target.text) && (target.copyText ?? target.text) === target.text;
}

export async function beginMeasuredPipReply(target: PipReplyTarget) {
  const frame = await takePrimedMeasurement(target, "reply");
  if (frame && faithfulFocusReplica(target)) coverPipReplyOriginal(target.displayId);
  beginPipReply(target, frame ? { initialFrame: frame } : undefined);
}

export async function beginMeasuredPipLongPressFocus(target: PipLongPressTarget) {
  const frame = await takePrimedMeasurement(target, "longPress");
  if (frame && faithfulFocusReplica(target)) coverPipReplyOriginal(target.displayId);
  beginPipLongPressFocus(target, frame ? { initialFrame: frame } : undefined);
}
