// Floating Throw + Morph overlay for Personal Agent (Pip SMS) outgoing bubbles.
//
// Sits above both `<List>` and `<Composer>` (`pointer-events-none`) in the chat
// pane's shared coordinate space so multiple rapid-burst bubbles can fly
// simultaneously from the composer text field into their exact live `<List>`
// slots without being clipped by the composer chrome or transcript edge mask.

import { cleanup, effect, reduceMotion, Text, View } from "nsh";
import type { ViewRef } from "nsh";
import type { DisplayUserRow } from "../pi/turns";
import { measuredUserLineCount, USER_FOLD_LINES } from "../lib/user-lines";
import { readingSize } from "../store/prefs";
import { Icon } from "../ui/Icon";
import { traceMotion } from "../ui/motion-trace";
import {
  activeThrowFlights,
  cancelAllSmsThrows,
  registerThrowLayerRoot,
  smsThrowClipRadii,
  smsThrowClipTransition,
  type SmsThrowFlight,
  type SmsThrowSurface,
} from "../ui/pip-throw";
import { bubbleType } from "../ui/typography";
import { BubbleTail } from "./PipPresence";

type SmsSlot = NonNullable<DisplayUserRow["sms"]>;

function smsRadiusClass(slot: SmsSlot | undefined): string {
  if (!slot || (slot.first && slot.last)) return "rounded-[18px] rounded-br-[5px]";
  if (slot.first) return "rounded-[18px] rounded-br-[6px]";
  if (slot.last) return "rounded-[18px] rounded-tr-[6px] rounded-br-[5px]";
  return "rounded-[18px] rounded-r-[6px]";
}

function ThrowClone(props: { flight: SmsThrowFlight; smsSlot: () => SmsSlot | undefined }) {
  const f = props.flight;
  const radius = () => smsRadiusClass(props.smsSlot());
  const showTail = () => props.smsSlot()?.last ?? true;
  const inputPadX = (f.inputCapsuleWidth - f.origin.width) / 2;
  const inputLeft = f.unitWidth - f.inputCapsuleWidth + inputPadX;
  const clipped = () => f.unclippedWidth() === undefined;
  const folded = () => {
    const measured = measuredUserLineCount(f.text, readingSize());
    return measured !== undefined ? measured > USER_FOLD_LINES : f.folded;
  };

  // Report morph opacity under `f.id` for burst monotonicity checks and full
  // coordinates under `throw:${f.id}` for trajectory/handoff tests.
  traceMotion(() => f.id, { eo: f.bgOpacity });
  let capsuleNode: ViewRef | undefined;
  traceMotion(() => `throw:${f.id}`, {
    x: f.tx,
    y: f.ty,
    sx: f.textSlideX,
    bg: f.bgOpacity,
    dk: f.darkTextOpacity,
    wt: f.whiteTextOpacity,
    tail: f.tailOpacity,
    s: f.scale,
  });
  traceMotion(() => `throwshell:${f.id}`, {}, () => capsuleNode);

  return (
    <View
      class="pointer-events-none absolute left-0 top-0"
      style={{
        width: f.unitWidth,
        height: 0,
        transformOrigin: "right bottom",
        transform: [{ translateX: f.tx }, { translateY: f.ty }, { scale: f.scale }],
      }}
    >
      <View testID="pip-throw-clone" class="absolute left-0 top-0 h-px w-px" />
      <View class="absolute bottom-0 right-0"
        style={{ width: f.unclippedWidth() ?? f.unitWidth }}
      >
        {/* The capsule clips its own contents only while its width morphs. Once
            that transition is done the shell takes the same width the clip was
            already showing, so the clipping layer comes off with no pixel move. */}
        <View
          ref={(node: ViewRef | undefined) => {
            capsuleNode = node;
          }}
          class={`relative w-full items-end ${clipped() ? "overflow-hidden" : "bg-brand"} ${radius()} corner-squircle`}
          selectable
          style={clipped() ? {
            clipPath: `inset(0px 0px 0px ${Math.max(0, f.clipInset()).toFixed(2)}px round ${smsThrowClipRadii(props.smsSlot())})`,
            ...smsThrowClipTransition,
          } : undefined}
        >
          <If when={clipped()}>
            {/* Solid brand SMS fill blooming behind the text — no stroke, no halo. */}
            <View class={`pointer-events-none absolute inset-0 ${radius()} corner-squircle bg-brand`} style={{ opacity: f.bgOpacity }} />
          </If>
          {/* White SMS text is pre-laid out at the target bubble width, exactly
              as UserRow will set it, so the morph never re-wraps a line. When
              the draft fits without reflowing (`sharedInk`), both ink colors
              share this single layout and glide rightward on `textSlideX` in
              lockstep with the shrinking left clip edge. */}
          <View
            class="max-w-full self-end gap-1.5 px-3.5 py-[7px]"
            style={f.sharedInk ? { maxWidth: f.maxWidth, transform: [{ translateX: f.textSlideX }] } : { maxWidth: f.maxWidth }}
          >
            <View class="relative">
              <Text
                class={`${bubbleType()} text-brand-foreground ${folded() ? "line-clamp-6" : ""}`}
                style={{
                  opacity: f.whiteTextOpacity,
                  maskImage: folded() ? "linear-gradient(to bottom, black 64%, transparent 94%)" : undefined,
                }}
              >
                {f.text}
              </Text>
              <If when={clipped() && f.sharedInk}>
                <Text class={`pointer-events-none absolute inset-0 ${bubbleType()} text-foreground`} style={{ opacity: f.darkTextOpacity }}>
                  {f.text}
                </Text>
              </If>
            </View>
            <If when={folded()}>
              {/* Matches UserRow's expand chevron foot seat and 6pt gap exactly. */}
              <View class="-mx-1 -mb-1 h-5 select-none items-center justify-center rounded-md corner-squircle" style={{ opacity: f.whiteTextOpacity }}>
                <Icon name="chevronDown" size={12} tone="brand-foreground" />
              </View>
            </If>
          </View>
          <If when={clipped() && !f.sharedInk}>
            {/* Composer ink keeps the input's own width and line breaks, bottom-
                aligned with the field, and leaves in the first crossfade window. */}
            <View
              class="absolute bottom-0 pl-0.5"
              style={{ left: inputLeft, width: f.origin.width, opacity: f.darkTextOpacity, paddingTop: f.inputVerticalPadding, paddingBottom: f.inputVerticalPadding }}
            >
              <Text class={`${bubbleType()} text-foreground ${folded() ? "line-clamp-6" : ""}`}>{f.text}</Text>
            </View>
          </If>
        </View>
        <If when={showTail()}>
          <View class="pointer-events-none absolute inset-0" style={{ opacity: f.tailOpacity }}>
            <BubbleTail side="right" tone="brand" />
          </View>
        </If>
      </View>
    </View>
  );
}

export function PipThrowLayer(props: { smsSlotOf: (rowId: string) => SmsSlot | undefined; surface?: SmsThrowSurface }) {
  const surface = props.surface;
  let rootNode: ViewRef | undefined;
  traceMotion(() => "throw-root", {}, () => rootNode);
  effect(() => {
    if (reduceMotion()) cancelAllSmsThrows(surface);
  });
  cleanup(() => {
    rootNode = undefined;
    registerThrowLayerRoot(undefined, surface);
  });

  return (
    <View
      ref={(node: ViewRef | undefined) => {
        rootNode = node;
        registerThrowLayerRoot(node, surface);
      }}
      testID="pip-throw-layer"
      class="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      <Each of={activeThrowFlights(surface)} key={(flight) => flight.id}>
        {(flight) => <ThrowClone flight={flight()} smsSlot={() => props.smsSlotOf(flight().id)} />}
      </Each>
    </View>
  );
}
