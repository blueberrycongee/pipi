import { mount, signal, Storage, Text, View } from "nsh";
import { _setDocSkeletonObserver, DocSkeleton, type DocSkeletonProbe } from "../views/DocOrb";

const shown = signal(false);
const probeText = signal("S:none");
let probe: DocSkeletonProbe | undefined;
let sampleSeq = 0;

_setDocSkeletonObserver((next) => {
  probe = next;
});

setInterval(() => {
  if (!probe) return;
  const seq = ++sampleSeq;
  void probe.opacity.getValue().then((value) => {
    if (seq === sampleSeq) probeText.set(`S:${value.toFixed(3)}`);
  });
}, 25);

void Storage.getItem("skeleton.sequence").then((sequence) => {
  setTimeout(() => shown.set(true), 700);
  if (sequence === "hide") setTimeout(() => shown.set(false), 950);
});

mount(() => (
  <View class="flex-1 bg-background">
    <View class="absolute left-2 top-2 z-10 flex-row gap-2">
      <View testID="show-skeleton" onPress={() => shown.set(true)}><Text>show</Text></View>
      <View testID="hide-skeleton" onPress={() => shown.set(false)}><Text>hide</Text></View>
    </View>
    <View class="flex-1 items-center justify-center">
      <DocSkeleton show={shown} />
    </View>
    <View class="absolute bottom-1 left-2">
      <Text>{probeText()}</Text>
    </View>
  </View>
));
