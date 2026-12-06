import { mount, signal, Text, View } from "nsh";
import { openZoom, peekRetainedZoomContent, ZoomLayer } from "../ui/Zoom";

// The phone's full-stage zoom surface: a function-valued title and badge, a
// body that must own the whole stage, and the same retention probe as the
// desktop zoom stage.
const tick = signal(0);
setInterval(() => tick.update((n) => n + 1), 16);
openZoom({
  layout: "stage",
  badge: () => "2 / 5",
  title: () => "function caption",
  subtitle: () => "1200 × 800",
  render: () => <View testID="zoom-stage-body" class="size-full bg-sunken" />,
});

mount(() => (
  <View class="flex-1 bg-background">
    <Text testID="zoom-retention">{tick() >= 0 && peekRetainedZoomContent() ? "retained" : "released"}</Text>
    <ZoomLayer />
  </View>
));
