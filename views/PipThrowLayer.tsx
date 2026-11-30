// Floating Throw + Morph overlay for Personal Agent (Pip SMS) outgoing bubbles.
//
// Sits above both `<List>` and `<Composer>` (`pointer-events-none`) in the chat
// pane's shared coordinate space so multiple rapid-burst bubbles can fly
// simultaneously from the composer text field into their exact live `<List>`
// slots without being clipped by the composer chrome or transcript edge mask.

import { cleanup, effect, reduceMotion, Text, View } from "nsh";
import type { ViewRef } from "nsh";
import type { DisplayUserRow } from "../pi/turns";
import { traceMotion } from "../ui/motion-trace";
import {
  activeThrowFlights,
  cancelAllSmsThrows,
  registerThrowLayerRoot,
  smsThrowClipRadii,
  smsThrowClipTransition,
  type SmsThrowFlight,
} from "../ui/pip-throw";
import { readingType } from "../ui/typography";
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

  // Report morph opacity under `f.id` for burst monotonicity checks and full
  // coordinates under `throw:${f.id}` for trajectory/handoff tests.
  traceMotion(() => f.id, { eo: f.bgOpacity });
  traceMotion(() => `throw:${f.id}`, {
    x: f.tx,
    y: f.ty,
    bg: f.bgOpacity,
    dk: f.darkTextOpacity,
    wt: f.whiteTextOpacity,
    tail: f.tailOpacity,
    s: f.scale,
  });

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
        style={{ width: f.unitWidth }}
      >
        {/* The capsule clips its own contents as it contracts. The tail stays
            outside it so the rounded clip never cuts the tail off. */}
        <View
          class={`relative w-full items-end overflow-hidden ${radius()} corner-squircle`}
          style={{
            clipPath: `inset(0px 0px 0px ${Math.max(0, f.clipInset()).toFixed(2)}px round ${smsThrowClipRadii(props.smsSlot())})`,
            ...smsThrowClipTransition,
          }}
        >
          {/* Solid brand SMS fill blooming behind the text — no stroke, no halo. */}
          <View class={`pointer-events-none absolute inset-0 ${radius()} corner-squircle bg-brand`} style={{ opacity: f.bgOpacity }} />
          {/* White SMS text is pre-laid out at the target bubble width, exactly
              as UserRow will set it, so the crossfade never re-wraps a line. */}
          <View class="self-end px-3.5 py-2" style={{ maxWidth: f.maxWidth, opacity: f.whiteTextOpacity }}>
            <Text class={`${readingType()} text-brand-foreground ${f.folded ? "line-clamp-6" : ""}`}>{f.text}</Text>
            <If when={f.folded}>
              {/* Matches UserRow's expand chevron foot seat so folded multi-line bubbles match height. */}
              <View class="-mb-1 h-5" />
            </If>
          </View>
          {/* Composer ink keeps the input's own width and line breaks, bottom-
              aligned with the field, and leaves in the first crossfade window. */}
          <View
            class="absolute bottom-0 py-2"
            style={{ left: inputLeft, width: f.origin.width, opacity: f.darkTextOpacity }}
          >
            <Text class={`${readingType()} text-foreground ${f.folded ? "line-clamp-6" : ""}`}>{f.text}</Text>
          </View>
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

export function PipThrowLayer(props: { smsSlotOf: (rowId: string) => SmsSlot | undefined }) {
  let rootNode: ViewRef | undefined;
  traceMotion(() => "throw-root", {}, () => rootNode);
  effect(() => {
    if (reduceMotion()) cancelAllSmsThrows();
  });
  cleanup(() => {
    rootNode = undefined;
    registerThrowLayerRoot(undefined);
  });

  return (
    <View
      ref={(node: ViewRef | undefined) => {
        rootNode = node;
        registerThrowLayerRoot(node);
      }}
      testID="pip-throw-layer"
      class="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      <Each of={activeThrowFlights()} key={(flight) => flight.id}>
        {(flight) => <ThrowClone flight={flight()} smsSlot={() => props.smsSlotOf(flight().id)} />}
      </Each>
    </View>
  );
}
