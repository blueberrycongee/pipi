import { effect, mount, signal, Text, View } from "nsh";
import { Button } from "../ui/Button";
import { runSilentCatchup, transcriptReconcileSilent } from "../store/app";

// A probe for the one-frame silent reconciliation window the transcript list
// reads while hydrated rows land.
const sawSilent = signal(false);

mount(() => {
  effect(() => {
    if (transcriptReconcileSilent()) sawSilent.set(true);
  });
  return (
    <View class="flex-1 bg-background">
      <Button label="reconcile" testID="reconcile-trigger" onPress={() => runSilentCatchup(() => {})} />
      <Text testID="reconcile-silent-probe">{sawSilent() ? "saw silent reconcile" : "never silent"}</Text>
    </View>
  );
});
