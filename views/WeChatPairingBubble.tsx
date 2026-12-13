import { cleanup, createAnimatedValue, effect, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tr } from "../lib/i18n";
import { chatStage, isTouchLayout } from "../lib/layout";
import { channelTypeForPreset } from "../lib/persona-presets";
import { copyText, resetWechatPairing, wechatStatus } from "../store/app";
import {
  clearJustPaired,
  healWechatPersonaBinding,
  justPairedEntryFor,
  latchJustPairedRowCount,
  nextQrOwnerId,
  startQr,
  stopQr,
  weChatBubbleMode,
  wechatQrState,
  type WeChatBubbleMode,
} from "../store/wechat-qr";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { EASING } from "../ui/motion";
import { QrCode } from "../ui/QrCode";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { bubbleType, uiType } from "../ui/typography";
import { BubbleTail, PipAvatarBadge, smsIncomingRadius, type PipPresenceScope } from "./PipPresence";

export { weChatBubbleMode, type WeChatBubbleMode };

const NARROW_PANE_WIDTH = 340;
const COPY_RESET_MS = 1800;

export function WeChatPairingBubble(props: {
  persona: () => { presetId?: string; personaId?: string } | undefined;
  presence?: PipPresenceScope;
  active: () => boolean;
  rowCount: () => number;
  availableWidth?: () => number;
  onHeightChange?: () => void;
}) {
  const ownerId = nextQrOwnerId("wechat-bubble");
  const rowWidth = signal(0);
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let lastMeasuredHeight = 0;

  const isWechatCompanion = () => channelTypeForPreset(props.persona()?.presetId) === "wechat";
  const personaId = () => props.persona()?.personaId;
  const mode = () => weChatBubbleMode(wechatStatus(), props.persona(), props.rowCount());
  const ownQr = () => {
    const state = wechatQrState();
    return state.ownerId === ownerId && state.phase !== "idle" ? state : undefined;
  };
  const narrow = () => {
    const measured = props.availableWidth?.() ?? rowWidth();
    return measured > 0 && measured <= NARROW_PANE_WIDTH;
  };
  const qrSize = () => (narrow() ? 152 : 168);
  const textCap = () => (narrow() ? "max-w-full" : "max-w-[360px]");

  // Heal missing persona binding when connected (including already-paired companions).
  effect(() => {
    if (!isWechatCompanion() || !props.active()) return;
    healWechatPersonaBinding(personaId());
  });

  // Stop any live QR polling immediately when this surface hides, switches persona, or unmounts.
  effect(() => {
    const active = props.active();
    const pid = personaId() ?? "";
    const state = wechatQrState();
    if (!active || !isWechatCompanion() || (state.ownerId === ownerId && state.personaId && pid && state.personaId !== pid)) {
      stopQr(ownerId);
    }
  });

  // Latch the baseline row count for the transient paired confirmation and clear once new messages arrive.
  effect(() => {
    if (!isWechatCompanion()) return;
    const pid = personaId();
    const entry = justPairedEntryFor(pid);
    if (!entry) return;
    const count = props.rowCount();
    if (entry.atRowCount === null) {
      untracked(() => latchJustPairedRowCount(pid, count));
    } else if (count > entry.atRowCount) {
      untracked(() => clearJustPaired(pid));
    }
  });

  // Gentle opacity + vertical nudge on state transitions (never animates width/maxWidth).
  const resting = untracked(reduceMotion);
  const opacity = createAnimatedValue(resting ? 1 : 0);
  const translateY = createAnimatedValue(resting ? 0 : 6);
  let playedStage = "";

  const stageKey = () => {
    const current = mode();
    if (!current) return "";
    if (current === "connect") return ownQr() ? "connect-qr" : "connect";
    return current;
  };

  effect(() => {
    const next = stageKey();
    if (!next) {
      playedStage = "";
      lastMeasuredHeight = 0;
      return;
    }
    if (next === playedStage) return;
    playedStage = next;
    untracked(() => {
      void opacity.stop();
      void translateY.stop();
      if (reduceMotion()) {
        opacity.set(1);
        translateY.set(0);
        return;
      }
      opacity.set(0);
      translateY.set(6);
      const timing = { duration: 180, easing: EASING.out } as const;
      void opacity.timing(1, timing);
      void translateY.timing(0, timing);
    });
  });

  cleanup(() => {
    disposed = true;
    clearTimeout(copyTimer);
    stopQr(ownerId);
    void opacity.stop();
    void translateY.stop();
  });

  const openQr = () => {
    const pid = personaId() ?? "default";
    void startQr(pid, ownerId, { active: props.active });
  };

  const copyCode = () => {
    const code = wechatStatus().pairingCode;
    if (!code) return;
    void copyText(code).then(() => {
      if (disposed) return;
      copied.set(true);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = undefined;
        if (!disposed) copied.set(false);
      }, COPY_RESET_MS);
    });
  };

  const entrance = { opacity, transform: [{ translateY }] };

  const connectBubble = () => {
    const expired = () => wechatStatus().status === "expired";
    const actionLabel = () => (expired() ? tr("Scan to reconnect", "重新扫码") : tr("Scan QR code", "扫码连接"));
    return (
      <View
        testID="wechat-connect-bubble"
        class={`relative self-start ${textCap()} ${smsIncomingRadius(true, true)} corner-squircle bg-sms-incoming px-3.5 py-2.5`}
      >
        <BubbleTail side="left" tone="sms-incoming" />
        <Text class={`${bubbleType("md")} text-foreground`}>
          {expired()
            ? tr("Your WeChat session expired. Scan again to reconnect.", "微信登录已过期，重新扫一下码就能恢复连接。")
            : tr("WeChat isn't connected yet. Scan a QR code and you can message me there anytime.", "我还没连上微信，扫码后就能在微信里随时找我。")}
        </Text>
        <View class="mt-2.5 flex-row items-center gap-2">
          <BaseButton
            testID="wechat-scan-connect"
            accessibilityLabel={actionLabel()}
            onPress={openQr}
            class={`${isTouchLayout() ? "h-9 px-3.5" : "h-7 px-3"} flex-row items-center gap-1.5 rounded-full bg-foreground ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85`}
          >
            <Icon name="qr" size={13} tone="background" />
            <Text class={`${uiType("xs")} font-medium text-background`}>{actionLabel()}</Text>
          </BaseButton>
        </View>
      </View>
    );
  };

  const qrBubble = () => {
    const phase = () => ownQr()?.phase ?? "loading";
    const qrUrl = () => ownQr()?.qrUrl ?? "";
    return (
      <View testID="wechat-qr-bubble" class="max-w-full items-start gap-[3px]">
        <View
          class={`relative self-start ${textCap()} ${smsIncomingRadius(true, false)} corner-squircle bg-sms-incoming px-3.5 py-[7px]`}
        >
          <Text class={`${bubbleType("md")} text-foreground`}>
            {tr("Scan this QR code with WeChat on your phone.", "用手机微信扫一下这个二维码就行。")}
          </Text>
        </View>
        <View
          class={`relative self-start max-w-full ${smsIncomingRadius(false, true)} corner-squircle bg-sms-incoming p-2.5`}
        >
          <BubbleTail side="left" tone="sms-incoming" />
          <View class="items-center gap-2">
            <If when={phase() === "loading"}>
              <>
                <View
                  testID="wechat-qr-loading"
                  class="items-center justify-center rounded-xl bg-sms-incoming-code"
                  style={{ width: qrSize(), height: qrSize() }}
                >
                  <Icon name="qr" size={28} tone="subtle" />
                </View>
                <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Loading QR code…", "正在获取二维码…")}</Text>
              </>
            </If>
            <If when={(phase() === "waiting" || phase() === "scanned") && Boolean(qrUrl())}>
              <>
                <QrCode value={qrUrl()} size={qrSize()} label={tr("WeChat login QR code", "微信登录二维码")} />
                <View class="flex-row items-center gap-1.5">
                  <If
                    when={phase() === "scanned"}
                    else={<Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Waiting for scan", "等待扫码")}</Text>}
                  >
                    <>
                      <Icon name="check" size={12} tone="success" />
                      <Text class={`${uiType("xs")} font-medium text-success`}>
                        {tr("Scanned — confirm on your phone", "已扫码，请在手机微信上确认")}
                      </Text>
                    </>
                  </If>
                </View>
              </>
            </If>
            <If when={phase() === "expired"}>
              <View class="items-center gap-2 px-2 py-2">
                <Text class={`max-w-[220px] text-center ${uiType("xs")} text-warning`}>{tr("QR code expired.", "二维码已过期。")}</Text>
                <BaseButton
                  testID="wechat-qr-refresh"
                  accessibilityLabel={tr("Refresh QR code", "刷新二维码")}
                  onPress={openQr}
                  class={`${isTouchLayout() ? "h-9 px-3.5" : "h-7 px-3"} flex-row items-center gap-1.5 rounded-full bg-foreground ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85`}
                >
                  <Icon name="refresh" size={12} tone="background" />
                  <Text class={`${uiType("xs")} font-medium text-background`}>{tr("Refresh QR code", "刷新二维码")}</Text>
                </BaseButton>
              </View>
            </If>
            <If when={phase() === "error"}>
              <View class="items-center gap-2 px-2 py-2">
                <Text class={`max-w-[220px] text-center ${uiType("xs")} text-destructive`}>
                  {tr("Could not load QR code. Try again shortly.", "无法获取二维码，请稍后重试。")}
                </Text>
                <BaseButton
                  testID="wechat-qr-retry"
                  accessibilityLabel={tr("Retry", "重试")}
                  onPress={openQr}
                  class={`${isTouchLayout() ? "h-9 px-3.5" : "h-7 px-3"} flex-row items-center gap-1.5 rounded-full bg-foreground ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85`}
                >
                  <Icon name="refresh" size={12} tone="background" />
                  <Text class={`${uiType("xs")} font-medium text-background`}>{tr("Retry", "重试")}</Text>
                </BaseButton>
              </View>
            </If>
            <BaseButton
              testID="wechat-qr-cancel"
              accessibilityLabel={tr("Collapse", "收起")}
              onPress={() => stopQr(ownerId)}
              class={`group rounded-full px-2 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Text class={`${uiType("xs")} text-subtle group-hover:text-foreground`}>{tr("Collapse", "收起")}</Text>
            </BaseButton>
          </View>
        </View>
      </View>
    );
  };

  const pairingBubble = () => {
    const code = () => wechatStatus().pairingCode ?? "";
    const compact = () => narrow();
    return (
      <View testID="wechat-pairing-bubble" class="max-w-full items-start gap-[3px]">
        <View
          class={`relative self-start ${textCap()} ${smsIncomingRadius(true, false)} corner-squircle bg-sms-incoming px-3.5 py-[7px]`}
        >
          <Text class={`${bubbleType("md")} text-foreground`}>
            {tr(
              "WeChat is connected. Send this code to the WeChat bot to finish pairing.",
              "微信已经连上了。把下面这个配对码发给微信机器人，就能完成配对。",
            )}
          </Text>
        </View>
        <View
          class={`relative self-start max-w-full ${smsIncomingRadius(false, true)} corner-squircle bg-sms-incoming px-2.5 py-2`}
        >
          <BubbleTail side="left" tone="sms-incoming" />
          <View class="max-w-full flex-row items-center gap-1.5">
            <BaseButton
              testID="wechat-copy-pairing"
              accessibilityLabel={copied() ? tr("Copied", "已复制") : tr("Copy pairing code", "复制配对码")}
              onPress={copyCode}
              class={`${
                isTouchLayout()
                  ? "min-h-11 gap-3 px-3.5"
                  : compact()
                    ? "h-9 gap-2 px-2.5"
                    : "h-10 gap-3 px-3.5"
              } min-w-0 shrink flex-row items-center rounded-xl border-[0.5px] border-hairline bg-sms-incoming-code hover:border-hairline-hover ${PRESS} ${FOCUS_RING}`}
            >
              <Text
                testID="wechat-pairing-code"
                class={`font-mono ${
                  compact() ? "text-[16px] leading-[20px] tracking-[0.12em]" : "text-[19px] leading-[24px] tracking-[0.2em]"
                } font-semibold tabular-nums text-foreground`}
              >
                {code()}
              </Text>
              <View class="shrink-0 flex-row items-center gap-1">
                <Icon name={copied() ? "check" : "copy"} size={13} tone={copied() ? "success" : "muted-foreground"} />
                <Text class={`${uiType("xs")} font-medium ${copied() ? "text-success" : "text-muted-foreground"}`}>
                  {copied() ? tr("Copied", "已复制") : tr("Copy", "复制")}
                </Text>
              </View>
            </BaseButton>
            <IconButton
              testID="wechat-reset-pairing"
              icon="refresh"
              size="sm"
              label={tr("Reset pairing code", "重置配对码")}
              onPress={() => void resetWechatPairing()}
            />
          </View>
        </View>
      </View>
    );
  };

  const pairedBubble = () => (
    <View
      testID="wechat-paired-bubble"
      class={`relative self-start ${textCap()} ${smsIncomingRadius(true, true)} corner-squircle bg-sms-incoming px-3.5 py-[7px]`}
    >
      <BubbleTail side="left" tone="sms-incoming" />
      <Text class={`${bubbleType("md")} text-foreground`}>
        {tr("Connected. You can message me directly from WeChat now.", "连上了，现在可以直接在微信里找我聊啦。")}
      </Text>
    </View>
  );

  return (
    <If when={mode() !== undefined}>
      <View
        testID="wechat-bubble-row"
        class={`${chatStage(true)} select-none pb-[1.5px] pt-3.5`}
        onLayout={(e) => {
          const width = Math.round(e.bounds.size.width);
          const height = Math.round(e.bounds.size.height);
          if (width > 0 && width !== untracked(rowWidth)) rowWidth.set(width);
          if (height > lastMeasuredHeight && height > 0 && untracked(props.active)) {
            props.onHeightChange?.();
          }
          lastMeasuredHeight = height;
        }}
      >
        <View class={`flex-row items-end ${isTouchLayout() ? "" : "gap-3"}`} style={entrance}>
          <If when={!isTouchLayout()}>
            <View class="w-7 shrink-0 pb-0.5">
              <PipAvatarBadge presence={props.presence} rowId={() => "wechat-setup"} testID="wechat-bubble-avatar" />
            </View>
          </If>
          <View class="min-w-0 flex-1 items-start">
            <If when={mode() === "connect"}>
              <If when={ownQr() !== undefined} else={connectBubble()}>
                {qrBubble()}
              </If>
            </If>
            <If when={mode() === "pairing"}>{pairingBubble()}</If>
            <If when={mode() === "paired"}>{pairedBubble()}</If>
          </View>
        </View>
      </View>
    </If>
  );
}
