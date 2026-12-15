import { mount, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Chip, IconButton } from "../ui/Button";
import { registerTooltipSuppressor } from "../ui/Tip";

const suppressed = signal(false);
registerTooltipSuppressor(() => suppressed());

mount(() => (
  <View class="flex-1 bg-background p-8">
    <View class="flex-row items-center gap-2">
      <IconButton testID="tooltip-fixture-action" icon="plus" label="Fixture action" />
      <IconButton testID="tooltip-fixture-shortcut" icon="split" label="Fixture shortcut" shortcut="mod+shift+i" />
      <IconButton testID="tooltip-fixture-off" icon="x" label="Fixture close" tooltip={false} />
      <IconButton testID="tooltip-fixture-disabled" icon="minus" label="Fixture disabled" disabled />
      <IconButton testID="tooltip-fixture-disabled-explained" icon="minus" label="Fixture locked" disabled disabledTooltip="Locked while busy" />
      <Chip testID="tooltip-fixture-chip-disabled" label="Chip quiet" tipText="Normal chip tip" disabled />
      <Chip testID="tooltip-fixture-chip-disabled-explained" label="Chip locked" tipText="Normal chip tip" disabled disabledTooltip="Chip locked reason" />
      <BaseButton
        testID="tooltip-fixture-toggle"
        onPress={() => suppressed.set(!suppressed())}
        accessibilityLabel="Toggle tooltip suppression"
        class="rounded-md corner-squircle bg-secondary px-2 py-1"
      >
        <Text class="text-xs text-secondary-foreground">{suppressed() ? "Tooltips suppressed" : "Tooltips allowed"}</Text>
      </BaseButton>
    </View>
  </View>
));
