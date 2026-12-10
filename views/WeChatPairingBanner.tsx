import { cleanup, effect, platform, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tr } from "../lib/i18n";
import { topVeilHeight } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import type { WechatStatus } from "../lib/persona-presets";
import { activePersonaSession, copyText, resetWechatPairing, toast, wechatStatus } from "../store/app";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { keepLast, Presence } from "../ui/motion";
import { FOCUS_RING, GLASS_REGULAR, PRESS } from "../ui/styles";
import { uiIconSize, uiType } from "../ui/typography";
import { bindWechatPersonaDeduped, openAgentSpaceForWechatQr } from "./AgentSettingsTab";


function healWechatPersonaBinding(personaId: string | undefined) {
  const status = wechatStatus();
  if (!personaId || status.status !== "connected" || status.boundPersonaId) return;
  void bindWechatPersonaDeduped(personaId).catch(() => undefined);
}

export type WeChatPairingBannerMode = "pairing" | "connect";

export function weChatPairingBannerMode(status: WechatStatus, isWechatCompanion: boolean): WeChatPairingBannerMode | undefined {
  if (!isWechatCompanion) return undefined;
  if (status.status !== "connected") return "connect";
  if ((status.pairedCount ?? 0) >= 1) return undefined;
  if ((status.pairedCount ?? 0) === 0 && Boolean(status.pairingCode)) return "pairing";
  return undefined;
}

/** Extra top clearance so the first transcript message rests cleanly below the floating pairing banner. */
export function weChatPairingBannerClearance(status: WechatStatus, isWechatCompanion: boolean): number {
  const mode = weChatPairingBannerMode(status, isWechatCompanion);
  if (mode === "pairing") return 96;
  if (mode === "connect") return 60;
  return 0;
}

const bannerGlass = () => (platform.os === "linux" ? undefined : glassDuringResize(GLASS_REGULAR));

export function WeChatPairingBanner(props: {
  persona?: () => { presetId?: string; personaId?: string } | undefined;
  topInset?: number;
}) {
  const persona = () => (props.persona ? props.persona() : activePersonaSession());
  const liveMode = () => weChatPairingBannerMode(wechatStatus(), persona()?.presetId === "wechat-companion");
  const shownMode = keepLast(liveMode);

  effect(() => {
    const current = persona();
    if (current?.presetId !== "wechat-companion") return;
    healWechatPersonaBinding(current.personaId);
  });

  let wasAwaitingPairing = untracked(() => liveMode() === "pairing");
  let lastPairedCount = untracked(() => wechatStatus().pairedCount ?? 0);
  effect(() => {
    const count = wechatStatus().pairedCount ?? 0;
    const completed = wasAwaitingPairing && lastPairedCount === 0 && count >= 1;
    const modeNow = liveMode();
    lastPairedCount = count;
    wasAwaitingPairing = modeNow === "pairing";
    if (completed) toast("success", tr("WeChat paired", "微信配对成功"));
  });

  const exiting = signal(false);
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let wasVisible = untracked(() => liveMode() !== undefined);
  effect(() => {
    const visible = liveMode() !== undefined;
    if (visible === wasVisible) return;
    wasVisible = visible;
    clearTimeout(exitTimer);
    exitTimer = undefined;
    if (visible) {
      exiting.set(false);
      return;
    }
    exiting.set(true);
    exitTimer = setTimeout(() => {
      exitTimer = undefined;
      exiting.set(false);
    }, 196);
  });
  cleanup(() => clearTimeout(exitTimer));

  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  cleanup(() => {
    disposed = true;
    clearTimeout(copyTimer);
  });
  const copyCode = () => {
    const code = wechatStatus().pairingCode;
    if (!code) return;
    void copyText(code).then(() => {
      if (disposed) return;
      copied.set(true);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => copied.set(false), 1800);
    });
  };

  const pairingCard = () => {
    const code = wechatStatus().pairingCode ?? "";
    return (
      <View
        testID="wechat-pairing-banner"
        class="pointer-events-auto gap-1.5 overflow-hidden rounded-2xl border-[0.5px] border-hairline bg-card/92 px-3 py-2 shadow-popover dark:bg-popover/88"
        style={bannerGlass()}
      >
        <View class="h-6 flex-row items-center gap-2">
          <Icon name="key" size={uiIconSize(14)} tone="success" />
          <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} font-semibold text-foreground`}>{tr("Send the code to the WeChat bot to finish linking", "发给微信机器人完成绑定")}</Text>
          <IconButton
            testID="wechat-reset-pairing"
            icon="refresh"
            size="sm"
            label={tr("Reset pairing code", "重置配对码")}
            onPress={() => void resetWechatPairing()}
          />
        </View>
        <View class="flex-row items-center gap-2">
          <View selectable class="h-8 min-w-0 flex-1 flex-row items-center rounded-lg border-[0.5px] border-hairline bg-sunken px-3">
            <Text testID="wechat-pairing-code" class={`font-mono text-[15px] font-semibold tracking-[0.18em] text-foreground`}>{code}</Text>
          </View>
          <BaseButton
            testID="wechat-copy-pairing"
            accessibilityLabel={copied() ? tr("Copied", "已复制") : tr("Copy pairing code", "复制配对码")}
            onPress={copyCode}
            class={`h-8 shrink-0 flex-row items-center justify-center gap-1.5 rounded-full bg-foreground px-3.5 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85`}
          >
            <Text class={`${uiType("xs")} font-medium text-background`}>{copied() ? `✓ ${tr("Copied", "已复制")}` : tr("Copy pairing code", "复制配对码")}</Text>
          </BaseButton>
        </View>
      </View>
    );
  };

  const connectCard = () => {
    const expired = wechatStatus().status === "expired";
    return (
      <View
        testID="wechat-connect-banner"
        class="pointer-events-auto h-[42px] flex-row items-center gap-2.5 rounded-full border-[0.5px] border-hairline bg-card/92 pl-3 pr-1 shadow-popover dark:bg-popover/88"
        style={bannerGlass()}
      >
        <View class={`size-2 shrink-0 rounded-full ${expired ? "bg-warning" : "bg-muted-foreground"}`} />
        <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} font-medium text-foreground`}>
          {expired ? tr("WeChat session expired", "微信会话已过期") : tr("WeChat is not connected yet", "尚未连接微信")}
        </Text>
        <BaseButton
          testID="wechat-scan-connect"
          accessibilityLabel={tr("Scan QR code to connect", "扫码连接")}
          onPress={() => openAgentSpaceForWechatQr(persona()?.personaId ?? "default")}
          class={`h-8 shrink-0 flex-row items-center justify-center gap-1.5 rounded-full bg-foreground px-3 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85`}
        >
          <Text class={`${uiType("xs")} font-medium text-background`}>{tr("Scan QR code to connect", "扫码连接")}</Text>
        </BaseButton>
      </View>
    );
  };

  return (
    <If when={persona()?.presetId === "wechat-companion" && (liveMode() !== undefined || exiting())}>
      <View
        testID="wechat-pairing-banner-layer"
        class="pointer-events-none absolute inset-x-0 z-[15] items-center px-4"
        style={{ top: topVeilHeight(true) + 6 + (props.topInset ?? 0) }}
      >
        <Presence show={liveMode() !== undefined} duration={180} scaleFrom={1} class="w-full max-w-[460px]">
          <If when={shownMode() === "pairing"} else={connectCard()}>
            {pairingCard()}
          </If>
        </Presence>
      </View>
    </If>
  );
}
