import { mount, signal, Text, View } from "nsh";
import { openZoom, peekRetainedZoomContent, ZoomLayer } from "../ui/Zoom";

// The real zoom layer on a minimal stage: it opens one content object whose
// retention state is exposed as text for the headless close-transition test.
const tick = signal(0);
setInterval(() => tick.update((n) => n + 1), 16);
openZoom({ title: "retention probe", render: () => <Text>retained zoom content</Text> });

mount(() => (
  <View class="flex-1 bg-background">
    <Text testID="zoom-retention">{tick() >= 0 && peekRetainedZoomContent() ? "retained" : "released"}</Text>
    <ZoomLayer />
  </View>
));
