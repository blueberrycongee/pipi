import { mount, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { activeToasts, dismissToast, toast } from "../store/app";
import { Toasts } from "../views/Toasts";

const TEXT = "Motion craft toast";

mount(() => (
  <View class="relative flex-1 bg-background">
    <View class="flex-row gap-2 p-4">
      <BaseButton testID="toast-create" accessibilityLabel="Create toast" onPress={() => toast("info", TEXT, { durationMs: 60_000 })}>
        <Text>Create toast</Text>
      </BaseButton>
      <BaseButton
        testID="toast-dismiss-later"
        accessibilityLabel="Dismiss toast later"
        onPress={() => setTimeout(() => {
          const id = activeToasts().find((item) => item.text === TEXT)?.id;
          if (id !== undefined) dismissToast(id);
        }, 500)}
      >
        <Text>Dismiss later</Text>
      </BaseButton>
    </View>
    <Toasts />
  </View>
));
