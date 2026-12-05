import { mount, signal, Text, View } from "nsh";
import wallpaperPicture from "../assets/brand/dmg-background@2x.png";
import type { Mood } from "../mascot/geometry";
import { backend, useBackend } from "../store/backend";
import { pipListeningCompanion, setPipListeningCompanion } from "../store/prefs";
import { LayerActive } from "../ui/motion";
import { _lazyAnimatedAllocationsForProbe } from "../ui/Reveal";
import { _setPersonaListeningObserver, PersonaAvatar, type PersonaListeningProbe } from "../views/PersonaAvatar";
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

useBackend({
  ...backend(),
  probeSystemAudio: async () => {
    probes.set(probes() + 1);
    return { playing: music() };
  },
});

const sampleText = signal("S:none");
const eventText = signal("E:");
const allocText = signal("A:0");
const events: string[] = [];
let probe: PersonaListeningProbe | undefined;
let sampleSeq = 0;

_setPersonaListeningObserver((event) => {
  if (event.type === "start") {
    probe = event.probe;
    events.push(`start:${event.label}`);
  } else {
    events.push(`rest:${event.label}`);
  }
  eventText.set(`E:${events.join("|")}`);
  allocText.set(`A:${_lazyAnimatedAllocationsForProbe("persona-listening")}`);
});

setInterval(() => {
  allocText.set(`A:${_lazyAnimatedAllocationsForProbe("persona-listening")}`);
  if (!probe) return;
  const seq = ++sampleSeq;
  const values = [probe.swayPhase, probe.notePhase, probe.noteGate];
  void Promise.all(values.map((value) => value.getValue())).then((readings) => {
    if (seq === sampleSeq) sampleText.set(`S:${readings.map((value) => value.toFixed(3)).join(",")}`);
  });
}, 50);

mount(() => (
  <View class="flex-1 bg-background">
    <View class="absolute left-2 right-2 top-2 z-10 flex-row flex-wrap gap-2">
      <View testID="mood-idle" onPress={() => mood.set("idle")}><Text>idle</Text></View>
      <View testID="mood-work" onPress={() => mood.set("work")}><Text>work</Text></View>
      <View testID="toggle-still" onPress={() => still.set(!still())}><Text>still</Text></View>
      <View testID="toggle-mounted" onPress={() => mounted.set(!mounted())}><Text>mounted</Text></View>
      <View testID="toggle-layer" onPress={() => layerOn.set(!layerOn())}><Text>layer</Text></View>
      <View testID="toggle-surface" onPress={() => surfaceOn.set(!surfaceOn())}><Text>surface</Text></View>
      <View testID="toggle-listening" onPress={() => listening.set(!listening())}><Text>listen</Text></View>
      <View testID="toggle-music" onPress={() => music.set(!music())}><Text>music</Text></View>
      <View testID="toggle-pref" onPress={() => setPipListeningCompanion(!pipListeningCompanion())}><Text>pref</Text></View>
      <View testID="toggle-small" onPress={() => small.set(!small())}><Text>small</Text></View>
    </View>
    <LayerActive.Provider value={layerOn}>
      <SurfaceActiveContext.Provider value={{ key: 11, active: surfaceOn }}>
        <View class="flex-1 items-center justify-center">
          {mounted() ? (
            <PersonaAvatar
              avatar={wallpaperPicture.url}
              size={small() ? 24 : 80}
              mood={mood()}
              still={still()}
              listening={listening()}
              framed
              testID="custom-avatar-stage"
            />
          ) : null}
        </View>
      </SurfaceActiveContext.Provider>
    </LayerActive.Provider>
    <View class="absolute bottom-1 left-2">
      <Text>{sampleText()}</Text>
      <Text>{eventText()}</Text>
      <Text>{`P:${probes()}`}</Text>
      <Text>{allocText()}</Text>
    </View>
  </View>
));
