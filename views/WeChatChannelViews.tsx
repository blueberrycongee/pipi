import { cleanup, effect, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tf, tr } from "../lib/i18n";
import { copyText, disconnectWechat, resetWechatPairing, wechatStatus } from "../store/app";
import {
  healWechatPersonaBinding,
  nextQrOwnerId,
  startQr,
  stopQr,
  weChatBubbleMode,
  wechatQrState,
} from "../store/wechat-qr";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { QrCode } from "../ui/QrCode";
import { FOCUS_RING, PRESS, SETTING_CARD_SURFACE } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import type {
  ChannelPresetSetupProps,
  ChannelSettingsCardProps,
  ChannelSetupBubbleProps,
  ChannelUiAdapter,
} from "./ChannelRegistry";
import { WeChatPairingBubble } from "./WeChatPairingBubble";

export function WechatChannelCard(props: { personaId: () => string; active: () => boolean }) {
  const ownerId = nextQrOwnerId("agent-settings-wechat");
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const ownQr = () => {
    const state = wechatQrState();
    return state.ownerId === ownerId && state.phase !== "idle" ? state : undefined;
  };

  cleanup(() => {
    stopQr(ownerId);
    clearTimeout(copyTimer);
  });

  effect(() => {
    const active = props.active();
    const pid = props.personaId();
    const state = wechatQrState();
    if (!active || (state.ownerId === ownerId && state.personaId && state.personaId !== pid)) {
      stopQr(ownerId);
    }
  });

  effect(() => {
    if (!props.active()) return;
    healWechatPersonaBinding(props.personaId());
  });

  const startQrLogin = () => {
    void startQr(props.personaId(), ownerId, { active: props.active });
  };

  const copyPairingCode = async (code: string) => {
    await copyText(code);
    copied.set(true);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copied.set(false), 1500);
  };

  const statusPill = () => {
    const status = wechatStatus().status;
    if (status === "connected") return { text: tr("Connected", "已连接"), tone: "text-success bg-success/10" };
    if (status === "expired") return { text: tr("Session expired", "会话已过期"), tone: "text-warning bg-warning/10" };
    return { text: tr("Unlinked", "未连接"), tone: "text-subtle bg-muted" };
  };

  return (
    <View testID="agent-settings-wechat" class="gap-1.5">
      <View class="flex-row items-center justify-between gap-2 px-1.5">
        <Text class="text-[12px] font-medium text-muted-foreground" role="header">
          {tr("WeChat channel", "微信通道")}
        </Text>
        <View class={`rounded-full px-2 py-0.5 ${statusPill().tone}`}>
          <Text testID="agent-settings-wechat-status" class={`${uiType("2xs")} font-medium`}>
            {statusPill().text}
          </Text>
        </View>
      </View>

      <View class={`gap-3 px-3.5 py-3 ${SETTING_CARD_SURFACE}`}>
        <If when={wechatStatus().status === "connected"}>
          <View class="gap-2">
            <If when={wechatStatus().pairingCode}>
              {(code) => (
                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-[12px] text-muted-foreground">{tr("Pairing code", "配对码")}</Text>
                    <View class="flex-row items-center gap-1">
                      <BaseButton
                        testID="agent-settings-wechat-copy-pairing"
                        accessibilityLabel={copied() ? tr("Copied", "已复制") : tr("Copy pairing code", "复制配对码")}
                        onPress={() => void copyPairingCode(code())}
                        class={`${uiHeight(24)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                      >
                        <Icon name={copied() ? "check" : "copy"} size={11} tone={copied() ? "success" : "muted-foreground"} />
                        <Text class={`text-[11px] ${copied() ? "text-success" : "text-muted-foreground"}`}>
                          {copied() ? tr("Copied", "已复制") : tr("Copy", "复制")}
                        </Text>
                      </BaseButton>
                      <IconButton
                        testID="agent-settings-wechat-reset-pairing"
                        icon="refresh"
                        size="sm"
                        label={tr("Reset pairing code", "重置配对码")}
                        onPress={() => void resetWechatPairing()}
                      />
                    </View>
                  </View>
                  <Text
                    testID="agent-settings-wechat-pairing-code"
                    class="font-mono text-[18px] font-semibold tracking-[0.14em] text-foreground"
                  >
                    {code()}
                  </Text>
                </View>
              )}
            </If>
            <If when={wechatStatus().pairedCount !== undefined}>
              <Text class="text-[12px] text-muted-foreground">
                {tf("{count} paired account", "{count} 个已配对账户", { count: wechatStatus().pairedCount ?? 0 })}
              </Text>
            </If>
          </View>
        </If>

        <If when={Boolean(ownQr()?.qrUrl) && (ownQr()?.phase === "waiting" || ownQr()?.phase === "scanned")}>
          <View class="items-center gap-2 py-1">
            <QrCode value={ownQr()?.qrUrl ?? ""} size={168} label={tr("WeChat login QR code", "微信登录二维码")} />
            <If
              when={ownQr()?.phase === "scanned"}
              else={<Text class="text-center text-[11px] text-muted-foreground">{tr("Scan with WeChat to connect", "用微信扫码连接")}</Text>}
            >
              <View class="flex-row items-center gap-1.5">
                <Icon name="check" size={12} tone="success" />
                <Text class="text-[11px] font-medium text-success">{tr("Scanned — confirm on your phone", "已扫码，请在手机微信上确认")}</Text>
              </View>
            </If>
          </View>
        </If>

        <If when={ownQr()?.phase === "expired"}>
          <Text class="text-[12px] text-warning">{tr("QR code expired. Scan again.", "二维码已过期，请重新扫码。")}</Text>
        </If>
        <If when={ownQr()?.phase === "error" && Boolean(ownQr()?.error)}>
          <Text class="text-[12px] text-destructive">{ownQr()?.error ?? ""}</Text>
        </If>

        <If when={wechatStatus().status !== "connected"}>
          <BaseButton
            testID="agent-settings-wechat-scan"
            accessibilityLabel={tr("Scan QR code to connect", "扫码连接")}
            onPress={startQrLogin}
            class={`${uiHeight(32)} w-full flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle bg-foreground px-3 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90`}
          >
            <Icon name="qr" size={13} tone="background" />
            <Text class="text-[12px] font-medium text-background">{tr("Scan QR code to connect", "扫码连接")}</Text>
          </BaseButton>
        </If>
        <If when={wechatStatus().status === "connected"}>
          <BaseButton
            testID="agent-settings-wechat-disconnect"
            accessibilityLabel={tr("Disconnect", "断开连接")}
            onPress={() => void disconnectWechat()}
            class={`${uiHeight(32)} w-full flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline px-3 ${PRESS} ${FOCUS_RING} hover:bg-destructive/8`}
          >
            <Icon name="x" size={13} tone="destructive" />
            <Text class="text-[12px] font-medium text-destructive">{tr("Disconnect", "断开连接")}</Text>
          </BaseButton>
        </If>
      </View>
    </View>
  );
}

export function WeChatPresetSetup() {
  const qrOwnerId = nextQrOwnerId("preset-config");
  const qrConnected = signal(false);

  const ownQr = () => {
    const state = wechatQrState();
    return state.ownerId === qrOwnerId && state.phase !== "idle" ? state : undefined;
  };
  const qrNotice = () => {
    const phase = ownQr()?.phase;
    if (phase === "expired") return tr("QR code expired. Start again.", "二维码已过期，请重新开始。");
    if (phase === "error") {
      return tr(
        "WeChat QR login could not start. Check the session daemon and try again.",
        "无法启动微信扫码登录。请检查会话守护进程后重试。",
      );
    }
    return "";
  };

  const startQrLogin = () => {
    void startQr(undefined, qrOwnerId, { onConnected: () => qrConnected.set(true) });
  };

  cleanup(() => {
    stopQr(qrOwnerId);
  });

  return (
    <View class="gap-1.5">
      <View class="gap-1.5">
        <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("WeChat connection", "微信连接")}</Text>
        {qrConnected() ? (
          <View testID="preset-wechat-connected" class="gap-1 rounded-xl corner-squircle border-[0.5px] border-success/30 bg-success/8 px-3 py-2.5">
            <View class="flex-row items-center gap-1.5">
              <Icon name="check" size={13} tone="success" />
              <Text class={`${uiType("xs")} font-medium text-success`}>{tr("Connected to WeChat", "已连接微信")}</Text>
            </View>
            <Text class={`${uiType("2xs")} leading-relaxed text-muted-foreground`}>
              {tr("After you create it, copy the pairing code on the conversation page and send it to the WeChat bot.", "点击下方「创建」后，在对话页直接复制配对码发给微信机器人即可。")}
            </Text>
          </View>
        ) : ownQr()?.qrUrl && (ownQr()?.phase === "waiting" || ownQr()?.phase === "scanned") ? (
          <View class="items-center gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card p-3">
            <QrCode value={ownQr()?.qrUrl ?? ""} size={160} label={tr("WeChat QR code", "微信二维码")} />
            {ownQr()?.phase === "scanned" ? (
              <View class="flex-row items-center gap-1.5">
                <Icon name="check" size={12} tone="success" />
                <Text class={`${uiType("xs")} font-medium text-success`}>{tr("Scanned — confirm on your phone", "已扫码，请在手机微信上确认")}</Text>
              </View>
            ) : (
              <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Scan with WeChat on your phone", "用手机微信扫一扫")}</Text>
            )}
          </View>
        ) : (
          <View class="gap-1">
            <BaseButton
              testID="preset-wechat-qr-start"
              onPress={startQrLogin}
              class={`${uiHeight(34)} w-full flex-row items-center justify-center gap-1.5 rounded-lg border-[0.5px] border-hairline bg-card ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="qr" size={14} tone="muted-foreground" />
              <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Show WeChat QR code", "显示微信二维码")}</Text>
            </BaseButton>
            <Text class={`${uiType("2xs")} text-subtle`}>{tr("You can also create first and scan later in the conversation", "也可先创建，进入对话后再扫码")}</Text>
          </View>
        )}
      </View>
      {qrNotice() ? <Text class={`${uiType("xs")} text-warning`}>{qrNotice()}</Text> : null}
    </View>
  );
}

export const wechatChannelUiAdapter: ChannelUiAdapter = {
  type: "wechat",
  hasSetupBubble(persona, rowCount) {
    return weChatBubbleMode(wechatStatus(), persona, rowCount) !== undefined;
  },
  renderSetupBubble(props: ChannelSetupBubbleProps) {
    return <WeChatPairingBubble {...props} />;
  },
  renderSettingsCard(props: ChannelSettingsCardProps) {
    return <WechatChannelCard personaId={props.personaId} active={props.active} />;
  },
  renderPresetSetup(_props: ChannelPresetSetupProps) {
    return <WeChatPresetSetup />;
  },
  defaultPresetConfig() {
    return { wechatQr: true };
  },
};
