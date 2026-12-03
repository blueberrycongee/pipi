import { Animated, createAnimatedValue, mount, signal, Text, View } from "nsh";
import type { AnimatedValue } from "nsh";
import { DotMatrixSpinner, _setDotMatrixSpinnerProbe } from "../ui/DotMatrixSpinner";
import { _breathValueForProbe, useBreathingOpacity } from "../ui/motion";
import { PersonaWorkArc, _setPersonaWorkArcProbe } from "../views/PipRow";

// The foreground-gating probe stage: one of each running loop the window gates
// on `appForeground()`, each handing its animated value over so the test can
// read motion as numbers (`AnimatedValue.getValue`, the compositor's truth) —
// a screenshot needs a real platform, which headless tests never launch.

const sampleText = signal("S:");
const channels = new Map<string, AnimatedValue>();

_setDotMatrixSpinnerProbe((phase) => channels.set("spinner", phase));
_setPersonaWorkArcProbe((turn) => channels.set("arc", turn));

function BreathLane() {
  const opacity = useBreathingOpacity(() => true);
  return (
    <View class="flex-row items-center justify-center">
      <Text style={{ opacity }}>Breathing while the window is in use</Text>
    </View>
  );
}

// The control: an ungated loop on the same compositor. It must keep moving while
// the window is away — otherwise a frozen reading proves nothing about the gates.
const control = createAnimatedValue(0);
void Animated.keyframes(control, { keyframes: [0, 1], duration: 1250, easing: "linear", iterations: "infinite" }).start();
channels.set("control", control);

let sampleSeq = 0;
setInterval(() => {
  const breath = _breathValueForProbe();
  if (breath) channels.set("breath", breath);
  if (!channels.size) return;
  const seq = ++sampleSeq;
  const names = [...channels.keys()].sort();
  void Promise.all(names.map((name) => channels.get(name)!.getValue())).then((readings) => {
    if (seq !== sampleSeq) return;
    sampleText.set(`S:${names.map((name, i) => `${name}=${readings[i]!.toFixed(3)}`).join(",")}`);
  });
}, 50);

mount(() => (
  <View class="flex-1 bg-background">
    <View class="flex-1 items-center justify-center gap-6">
      <DotMatrixSpinner size={14} />
      <PersonaWorkArc />
      <BreathLane />
    </View>
    <View class="absolute bottom-1 left-2">
      <Text>{sampleText()}</Text>
    </View>
  </View>
));
