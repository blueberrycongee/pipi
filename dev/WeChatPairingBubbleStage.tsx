import { mount, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { receiveWechatStatus } from "../store/app";
import { Toasts } from "../views/Toasts";
import { WeChatPairingBubble } from "../views/WeChatPairingBubble";

// Headless fixture for WeChatPairingBubble's conversational state machine:
// buttons impersonate daemon status pushes and transcript row arrival inside
// the same engine so tests can verify `0 → 1` pairing confirmation (zero toast)
// and natural dismissal when the next real message lands.

const presetId = signal<"wechat-companion" | "other-preset">("wechat-companion");
const rowCount = signal(0);
const active = signal(true);

const push = (status: "unlinked" | "connected" | "expired", pairedCount = 0, extra: Record<string, unknown> = {}) => {
  receiveWechatStatus({
    status,
    ...(status === "connected" ? { pairingCode: "654321", pairedCount, boundPersonaId: "wechat-companion" } : {}),
    ...(status === "expired" && pairedCount > 0 ? { pairedCount, boundPersonaId: "wechat-companion" } : {}),
    ...extra,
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
  <View class="relative flex-1 bg-background px-6 pt-6">
    <WeChatPairingBubble
      persona={() => ({ presetId: presetId(), personaId: "wechat-companion" })}
      active={active}
      rowCount={rowCount}
    />
    <View class="absolute bottom-3 left-3 flex-row flex-wrap gap-2">
      <StageButton id="stage-wechat-pairing" label="pairing" onPress={() => push("connected", 0)} />
      <StageButton id="stage-wechat-paired" label="paired" onPress={() => push("connected", 1)} />
      <StageButton id="stage-wechat-unlinked" label="unlinked" onPress={() => push("unlinked")} />
      <StageButton id="stage-wechat-expired" label="expired" onPress={() => push("expired")} />
      <StageButton id="stage-wechat-readonly" label="readonly" onPress={() => receiveWechatStatus({ status: "connected", pairedCount: 0 })} />
      <StageButton id="stage-row-inc" label="add row" onPress={() => rowCount.update((n) => n + 1)} />
      <StageButton id="stage-preset-wechat" label="wechat preset" onPress={() => presetId.set("wechat-companion")} />
      <StageButton id="stage-preset-other" label="other preset" onPress={() => presetId.set("other-preset")} />
      <StageButton id="stage-active-toggle" label="toggle active" onPress={() => active.set(!active())} />
    </View>
    <Toasts />
  </View>
));

push("connected", 0);
