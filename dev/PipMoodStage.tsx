import { mount, signal, Text, View } from "nsh";
import type { Mood } from "../mascot/geometry";
import { _setPipMotionObserver, Pip, type PipMotionProbe } from "../mascot/Pip";
import { backend, useBackend } from "../store/backend";
import { LayerActive } from "../ui/motion";
import { SurfaceActiveContext } from "../views/PipAdornments";

const mood = signal<Mood>("idle");
const still = signal(false);
const mounted = signal(true);
const layerOn = signal(true);
const surfaceOn = signal(true);
const listening = signal(false);
const small = signal(false);
const music = signal(false);
const probes = signal(0);
const failing = signal(false);
// The Mac's music, scripted: every probe is counted, so a test sees when nothing polls.
useBackend({
  ...backend(),
  probeSystemAudio: async () => {
    probes.set(probes() + 1);
    if (failing()) throw new Error("pmset: not permitted");
    return { playing: music() };
  },
});
const probeText = signal("S:none");
const eventText = signal("E:");
const events: string[] = [];
let probe: PipMotionProbe | undefined;
let sampleSeq = 0;

const choose = (next: Mood) => {
  still.set(false);
  mood.set(next);
};

_setPipMotionObserver((event) => {
  if (event.type === "probe") probe = event.probe;
  events.push(event.type === "start" ? `start:${event.listening ? "listening" : event.mood}` : event.type);
  eventText.set(`E:${events.join("|")}`);
});

setInterval(() => {
  if (!probe) return;
  const seq = ++sampleSeq;
  const values = [probe.lids, probe.tail, probe.body.translateY, probe.body.scaleY, probe.body.rotate];
  void Promise.all(values.map((value) => value.getValue())).then((readings) => {
    if (seq === sampleSeq) probeText.set(`S:${readings.map((value) => value.toFixed(3)).join(",")}`);
  });
}, 50);

mount(() => (
  <View class="flex-1 bg-background">
    <View class="absolute left-2 right-2 top-2 z-10 flex-row flex-wrap gap-2">
      <View testID="mood-idle" onPress={() => choose("idle")}><Text>idle</Text></View>
      <View testID="mood-sleep" onPress={() => choose("sleep")}><Text>sleep</Text></View>
      <View testID="mood-think" onPress={() => choose("think")}><Text>think</Text></View>
      <View testID="mood-work" onPress={() => choose("work")}><Text>work</Text></View>
      <View testID="toggle-still" onPress={() => still.set(!still())}><Text>still</Text></View>
      <View testID="toggle-mounted" onPress={() => mounted.set(!mounted())}><Text>mounted</Text></View>
      <View testID="toggle-layer" onPress={() => layerOn.set(!layerOn())}><Text>layer</Text></View>
      <View testID="toggle-surface" onPress={() => surfaceOn.set(!surfaceOn())}><Text>surface</Text></View>
      <View testID="toggle-listening" onPress={() => listening.set(!listening())}><Text>listen</Text></View>
      <View testID="toggle-music" onPress={() => music.set(!music())}><Text>music</Text></View>
      <View testID="toggle-failing" onPress={() => failing.set(!failing())}><Text>fail</Text></View>
      <View testID="toggle-small" onPress={() => small.set(!small())}><Text>small</Text></View>
    </View>
    <LayerActive.Provider value={layerOn}>
      <SurfaceActiveContext.Provider value={{ key: 7, active: surfaceOn }}>
        <View class="flex-1 items-center justify-center">
          {mounted() ? <Pip size={small() ? 24 : 96} mood={mood()} still={still()} listening={listening()} /> : null}
        </View>
      </SurfaceActiveContext.Provider>
    </LayerActive.Provider>
    <View class="absolute bottom-1 left-2">
      <Text>{probeText()}</Text>
      <Text>{eventText()}</Text>
      <Text>{`P:${probes()}`}</Text>
    </View>
  </View>
));
