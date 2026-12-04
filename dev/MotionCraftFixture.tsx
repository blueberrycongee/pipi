import { mount, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { RollingText } from "../ui/RollingText";

const LONG_STATUS = "Reading a deliberately long status line";
const SHORT_STATUS = "Done";
const rollingText = signal(LONG_STATUS);

function CraftButton(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <BaseButton testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress} class="rounded-md bg-secondary px-2 py-1">
      <Text class="text-xs text-secondary-foreground">{props.label}</Text>
    </BaseButton>
  );
}

mount(() => (
  <View class="flex-1 bg-background p-6">
    <View class="flex-row gap-2">
      <CraftButton testID="motion-long" label="Use long status" onPress={() => rollingText.set(LONG_STATUS)} />
      <CraftButton testID="motion-short" label="Use short status" onPress={() => rollingText.set(SHORT_STATUS)} />
    </View>
    <View class="pt-6">
      <RollingText pace text={() => rollingText()} style={{ height: 56 }} />
    </View>
  </View>
));
