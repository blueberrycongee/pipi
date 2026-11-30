import { cleanup, effect, reduceMotion, View } from "nsh";
import type { ViewRef } from "nsh";
import { traceMotion } from "../ui/motion-trace";
import { activePersonaBirthFlights, cancelPersonaBirths, notePersonaSidebarOpen, registerPersonaBirthLayerRoot, type PersonaBirthFlight } from "../ui/persona-birth";
import { sidebarOpen } from "../store/prefs";
import { PersonaAvatar } from "./PersonaAvatar";
import type { CoatId } from "../mascot/geometry";

function BirthClone(props: { flight: PersonaBirthFlight }) {
  const f = props.flight;
  traceMotion(() => `persona-birth:${f.eventId}`, { x: f.tx, y: f.ty, s: f.scale, o: f.opacity, g: f.glow });
  return (
    <View
      testID="persona-birth-clone"
      class="pointer-events-none absolute left-0 top-0 size-8 items-center justify-center rounded-full bg-card/90 border-[0.5px] border-hairline shadow-popover"
      style={{ transform: [{ translateX: f.tx }, { translateY: f.ty }, { scale: f.scale }], opacity: f.opacity }}
    >
      <View class="absolute inset-0 rounded-full bg-brand/15" style={{ opacity: f.glow }} />
      <View class="size-6 overflow-hidden rounded-full">
        <PersonaAvatar avatar={f.card.avatar} coat={() => f.card.coat as CoatId | undefined} size={24} still />
      </View>
    </View>
  );
}

export function PersonaBirthLayer() {
  let rootNode: ViewRef | undefined;
  traceMotion(() => "persona-birth-root", {}, () => rootNode);
  effect(() => {
    if (reduceMotion()) cancelPersonaBirths();
    if (sidebarOpen()) notePersonaSidebarOpen();
  });
  cleanup(() => {
    rootNode = undefined;
    registerPersonaBirthLayerRoot(undefined);
  });
  return (
    <View
      ref={(node: ViewRef | undefined) => {
        rootNode = node;
        registerPersonaBirthLayerRoot(node);
      }}
      testID="persona-birth-layer"
      class="pointer-events-none absolute inset-0 z-30 overflow-hidden"
    >
      <Each of={activePersonaBirthFlights()} key={(flight) => flight.eventId}>
        {(flight) => <BirthClone flight={flight()} />}
      </Each>
    </View>
  );
}
