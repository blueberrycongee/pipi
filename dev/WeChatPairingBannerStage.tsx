import { mount, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { receiveWechatStatus } from "../store/app";
import { Toasts } from "../views/Toasts";
import { WeChatPairingBanner } from "../views/WeChatPairingBanner";

// Headless fixture for the banner's own state machine: the buttons impersonate
// the daemon's WeChat status pushes inside the same app engine, so the test can
// drive the exact `0 → 1` pairing transition a real webhook produces.

const presetId = signal<"wechat-companion" | "other-preset">("wechat-companion");

const push = (status: "unlinked" | "connected" | "expired", pairedCount = 0) => {
  receiveWechatStatus({
    status,
    ...(status === "connected" ? { pairingCode: "654321", pairedCount } : {}),
  });
};

function StageButton(props: { id: string; label: string; onPress: () => void }) {
  return (
    <BaseButton testID={props.id} accessibilityLabel={props.label} onPress={props.onPress} class="rounded-md bg-secondary px-2 py-1">
      <Text class="text-xs text-secondary-foreground">{props.label}</Text>
    </BaseButton>
  );
}

mount(() => (
  <View class="relative flex-1 bg-background">
    <WeChatPairingBanner persona={() => ({ presetId: presetId() })} />
    <View class="absolute bottom-3 left-3 flex-row flex-wrap gap-2">
      <StageButton id="stage-wechat-pairing" label="pairing" onPress={() => push("connected", 0)} />
      <StageButton id="stage-wechat-paired" label="paired" onPress={() => push("connected", 1)} />
      <StageButton id="stage-wechat-unlinked" label="unlinked" onPress={() => push("unlinked")} />
      <StageButton id="stage-wechat-expired" label="expired" onPress={() => push("expired")} />
      <StageButton id="stage-preset-wechat" label="wechat preset" onPress={() => presetId.set("wechat-companion")} />
      <StageButton id="stage-preset-other" label="other preset" onPress={() => presetId.set("other-preset")} />
    </View>
    <Toasts />
  </View>
));

push("connected", 0);
