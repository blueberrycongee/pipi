import {
  cleanup,
  createAnimatedValue,
  effect,
  platform,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { ChannelStatus, IMessageChannelMeta } from "../lib/channels";
import { tf, tr } from "../lib/i18n";
import { chatStage, isTouchLayout } from "../lib/layout";
import { channelTypeForPreset } from "../lib/persona-presets";
import {
  channelStatus,
  copyText,
  disconnectChannel,
  invokeChannelAction,
  receiveChannelStatus,
} from "../store/app";
import { healChannelPersonaBinding } from "../store/channels";
import { IconButton } from "../ui/Button";
import { Switch, TextField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { EASING } from "../ui/motion";
import { FOCUS_RING, PRESS, SETTING_CARD_SURFACE } from "../ui/styles";
import { bubbleType, uiHeight, uiType } from "../ui/typography";
import type {
  ChannelPersonaRef,
  ChannelPresetSetupProps,
  ChannelSettingsCardProps,
  ChannelSetupBubbleProps,
  ChannelUiAdapter,
} from "./ChannelRegistry";
import { BubbleTail, PipAvatarBadge, smsIncomingRadius } from "./PipPresence";

export type IMessageBubbleMode = "unsupported" | "permissions" | "connect" | "pairing" | undefined;

const NARROW_PANE_WIDTH = 340;
const COPY_RESET_MS = 1800;

function readIMessageMeta(status: ChannelStatus): Required<
  Pick<
    IMessageChannelMeta,
    | "platformSupported"
    | "fullDiskAccess"
    | "helperReady"
    | "senderMode"
    | "allowSelfChat"
    | "allowedHandlesCount"
  >
> & {
  allowedHandles: string[];
  lastError: string | null;
  probed: boolean;
} {
  const raw = (status.meta ?? {}) as IMessageChannelMeta;
  const probed = typeof raw.platformSupported === "boolean";
  const platformSupported = probed ? Boolean(raw.platformSupported) : platform.os === "macos";
  const allowedHandles = Array.isArray(raw.allowedHandles)
    ? raw.allowedHandles.filter((value): value is string => typeof value === "string" && value.length > 0)
    : [];
  const allowedHandlesCount =
    typeof raw.allowedHandlesCount === "number" ? raw.allowedHandlesCount : allowedHandles.length;
  return {
    probed,
    platformSupported,
    fullDiskAccess: Boolean(raw.fullDiskAccess),
    helperReady: Boolean(raw.helperReady),
    senderMode: typeof raw.senderMode === "string" ? raw.senderMode : "none",
    allowSelfChat: Boolean(raw.allowSelfChat),
    allowedHandles,
    allowedHandlesCount,
    lastError: typeof raw.lastError === "string" && raw.lastError ? raw.lastError : status.error ?? null,
  };
}

/** Pure decision helper for when the in-chat iMessage guidance bubble should appear. */
export function imessageBubbleMode(
  status: ChannelStatus,
  persona: ChannelPersonaRef | undefined,
): IMessageBubbleMode {
  if (channelTypeForPreset(persona?.presetId) !== "imessage") return undefined;
  const meta = readIMessageMeta(status);
  if (!meta.platformSupported) return "unsupported";
  if (status.status !== "connected") {
    return meta.fullDiskAccess && meta.helperReady ? "connect" : "permissions";
  }
  if (meta.allowedHandlesCount === 0 && (status.pairedCount ?? 0) === 0 && Boolean(status.pairingCode)) {
    return "pairing";
  }
  return undefined;
}

function applyActionStatus(result: Record<string, unknown> | undefined) {
  if (!result || typeof result !== "object") return;
  const nextStatus = result.status;
  if (nextStatus !== "unlinked" && nextStatus !== "connected" && nextStatus !== "expired" && nextStatus !== "error") {
    return;
  }
  receiveChannelStatus("imessage", {
    channelType: "imessage",
    status: nextStatus,
    ...(typeof result.accountId === "string" ? { accountId: result.accountId } : {}),
    ...(typeof result.boundPersonaId === "string" ? { boundPersonaId: result.boundPersonaId } : {}),
    ...(typeof result.pairingCode === "string" ? { pairingCode: result.pairingCode } : {}),
    ...(typeof result.pairingExpiresAt === "number" ? { pairingExpiresAt: result.pairingExpiresAt } : {}),
    ...(typeof result.pairingRotation === "number" ? { pairingRotation: result.pairingRotation } : {}),
    ...(typeof result.pairedCount === "number" ? { pairedCount: result.pairedCount } : {}),
    ...(typeof result.error === "string" ? { error: result.error } : {}),
    ...(result.meta && typeof result.meta === "object" && !Array.isArray(result.meta)
      ? { meta: result.meta as Record<string, unknown> }
      : {}),
  });
}

function parseHandlesDraft(draft: string): string[] {
  return draft
    .split(/[\n,;]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function senderLabel(senderMode: string): string {
  if (senderMode === "imsg") return tr("Messages sender (imsg CLI)", "发送能力（imsg CLI）");
  if (senderMode === "osascript") return tr("Messages automation (Messages.app)", "Messages 自动化发送就绪");
  if (senderMode === "custom") return tr("Messages sender ready", "消息发送桥接已就绪");
  return tr("Messages automation", "Messages 自动化发送");
}

function PermissionChecklistRow(props: {
  testID: string;
  ok: () => boolean;
  label: () => string;
  detail?: () => string;
}) {
  return (
    <View testID={props.testID} class="flex-row items-start gap-2">
      <View class="mt-0.5 shrink-0">
        <Icon name={props.ok() ? "check" : "alert"} size={12} tone={props.ok() ? "success" : "warning"} />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`${uiType("xs")} font-medium text-foreground`}>{props.label()}</Text>
        <If when={Boolean(props.detail?.())}>
          <Text class={`${uiType("2xs")} leading-snug text-subtle`}>{props.detail?.() ?? ""}</Text>
        </If>
      </View>
    </View>
  );
}

export function IMessageChannelCard(props: ChannelSettingsCardProps) {
  const status = () => channelStatus("imessage");
  const meta = () => readIMessageMeta(status());
  const busy = signal(false);
  const actionError = signal("");
  const copied = signal(false);
  const handlesDraft = signal(untracked(() => meta().allowedHandles.join(", ")));
  const handlesDirty = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let probedOnOpen = false;

  cleanup(() => {
    clearTimeout(copyTimer);
  });

  // Sync draft with daemon state when not actively editing.
  effect(() => {
    const joined = meta().allowedHandles.join(", ");
    if (!untracked(handlesDirty) && untracked(handlesDraft) !== joined) {
      handlesDraft.set(joined);
    }
  });

  effect(() => {
    if (!props.active()) {
      probedOnOpen = false;
      return;
    }
    healChannelPersonaBinding("imessage", props.personaId());
    if (!probedOnOpen && !untracked(() => meta().probed)) {
      probedOnOpen = true;
      void invokeChannelAction("imessage", "check_permissions")
        .then((res) => applyActionStatus(res))
        .catch(() => undefined);
    }
  });

  const recheckPermissions = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set("");
    try {
      const res = await invokeChannelAction("imessage", "check_permissions");
      applyActionStatus(res);
    } catch (error) {
      actionError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };

  const openFdaSettings = async () => {
    actionError.set("");
    try {
      await invokeChannelAction("imessage", "open_fda_settings");
    } catch (error) {
      actionError.set(error instanceof Error ? error.message : String(error));
    }
  };

  const connectIMessage = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set("");
    try {
      const res = await invokeChannelAction("imessage", "connect", {
        personaId: props.personaId(),
        ...(handlesDirty() ? { allowedHandles: parseHandlesDraft(handlesDraft()) } : {}),
      });
      handlesDirty.set(false);
      applyActionStatus(res);
      if (res?.ok === false && typeof res.error === "string") {
        actionError.set(res.error);
      }
    } catch (error) {
      actionError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };

  const disconnectIMessage = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set("");
    try {
      await disconnectChannel("imessage");
      handlesDirty.set(false);
      const res = await invokeChannelAction("imessage", "check_permissions").catch(() => undefined);
      applyActionStatus(res);
    } catch (error) {
      actionError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };

  const saveHandles = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set("");
    try {
      const res = await invokeChannelAction("imessage", "update_config", {
        allowedHandles: parseHandlesDraft(handlesDraft()),
      });
      handlesDirty.set(false);
      applyActionStatus(res);
    } catch (error) {
      actionError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };

  const toggleSelfChat = async (enabled: boolean) => {
    if (busy()) return;
    busy.set(true);
    actionError.set("");
    try {
      const res = await invokeChannelAction("imessage", "update_config", {
        allowSelfChat: enabled,
      });
      applyActionStatus(res);
    } catch (error) {
      actionError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };

  const resetPairing = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set("");
    try {
      const res = await invokeChannelAction<{ pairingCode?: string; expiresAt?: number; rotation?: number }>(
        "imessage",
        "pair_reset",
      );
      if (typeof res?.pairingCode === "string") {
        receiveChannelStatus("imessage", {
          ...untracked(status),
          pairingCode: res.pairingCode,
          ...(typeof res.expiresAt === "number" ? { pairingExpiresAt: res.expiresAt } : {}),
          ...(typeof res.rotation === "number" ? { pairingRotation: res.rotation } : {}),
        });
      }
    } catch (error) {
      actionError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };

  const copyPairingCode = async (code: string) => {
    await copyText(code);
    copied.set(true);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copied.set(false), COPY_RESET_MS);
  };

  const statusPill = () => {
    if (!meta().platformSupported) return { text: tr("macOS only", "仅支持 macOS"), tone: "text-subtle bg-muted" };
    const current = status().status;
    if (current === "connected") return { text: tr("Connected", "已连接"), tone: "text-success bg-success/10" };
    if (current === "error") return { text: tr("Error", "异常"), tone: "text-destructive bg-destructive/10" };
    return { text: tr("Unlinked", "未连接"), tone: "text-subtle bg-muted" };
  };

  const displayError = () => actionError() || meta().lastError || "";

  return (
    <View testID="agent-settings-imessage" class="gap-1.5">
      <View class="flex-row items-center justify-between gap-2 px-1.5">
        <Text class="text-[12px] font-medium text-muted-foreground" role="header">
          {tr("iMessage channel", "iMessage 通道")}
        </Text>
        <View class={`rounded-full px-2 py-0.5 ${statusPill().tone}`}>
          <Text testID="agent-settings-imessage-status" class={`${uiType("2xs")} font-medium`}>
            {statusPill().text}
          </Text>
        </View>
      </View>

      <View class={`gap-3 px-3.5 py-3 ${SETTING_CARD_SURFACE}`}>
        <If
          when={meta().platformSupported}
          else={
            <Text testID="agent-settings-imessage-unsupported" class="text-[12px] leading-relaxed text-muted-foreground">
              {tr("iMessage is only available on macOS.", "iMessage 通道仅支持 macOS。")}
            </Text>
          }
        >
          <>
            {/* macOS permission checklist */}
            <View class="gap-2">
              <PermissionChecklistRow
                testID="agent-settings-imessage-fda"
                ok={() => meta().fullDiskAccess}
                label={() =>
                  meta().fullDiskAccess
                    ? tr("Full Disk Access granted", "完全磁盘访问权限已授权")
                    : tr("Full Disk Access required", "需要完全磁盘访问权限")
                }
                detail={() =>
                  meta().fullDiskAccess
                    ? tr("Can read local Messages database", "可只读访问本机信息数据库")
                    : tr("Grant pipi access to read ~/Library/Messages/chat.db", "在系统设置中为 pipi 开启完全磁盘访问权限以读取信息记录")
                }
              />
              <PermissionChecklistRow
                testID="agent-settings-imessage-helper"
                ok={() => meta().helperReady}
                label={() => senderLabel(meta().senderMode)}
                detail={() =>
                  meta().helperReady
                    ? tr("Ready to send replies via Messages", "已就绪，可通过信息应用发送回复")
                    : tr("macOS Messages automation helper not found", "未检测到 macOS 信息发送工具")
                }
              />
              <View class="flex-row items-center gap-1.5 pt-0.5">
                <If when={!meta().fullDiskAccess}>
                  <BaseButton
                    testID="agent-settings-imessage-open-fda"
                    accessibilityLabel={tr("Open System Settings", "打开系统设置")}
                    onPress={() => void openFdaSettings()}
                    class={`${uiHeight(26)} flex-row items-center gap-1 rounded-md corner-squircle border-[0.5px] border-hairline px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <Icon name="external" size={11} tone="muted-foreground" />
                    <Text class={`${uiType("2xs")} font-medium text-foreground`}>{tr("Open System Settings", "打开系统设置")}</Text>
                  </BaseButton>
                </If>
                <BaseButton
                  testID="agent-settings-imessage-recheck"
                  accessibilityLabel={tr("Re-check permissions", "重新检测")}
                  disabled={busy()}
                  onPress={() => void recheckPermissions()}
                  class={`${uiHeight(26)} flex-row items-center gap-1 rounded-md corner-squircle border-[0.5px] border-hairline px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent disabled:opacity-45`}
                >
                  <Icon name="refresh" size={11} tone="muted-foreground" />
                  <Text class={`${uiType("2xs")} font-medium text-muted-foreground`}>{tr("Re-check", "重新检测")}</Text>
                </BaseButton>
              </View>
            </View>

            {/* Pairing code & contact summary when connected */}
            <If when={status().status === "connected"}>
              <View class="gap-2 border-t-[0.5px] border-hairline pt-2.5">
                <If when={meta().allowedHandlesCount === 0 && Boolean(status().pairingCode)}>
                  <View class="gap-1.5">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-[12px] text-muted-foreground">{tr("Pairing code", "配对码")}</Text>
                      <View class="flex-row items-center gap-1">
                        <BaseButton
                          testID="agent-settings-imessage-copy-pairing"
                          accessibilityLabel={copied() ? tr("Copied", "已复制") : tr("Copy pairing code", "复制配对码")}
                          onPress={() => void copyPairingCode(status().pairingCode ?? "")}
                          class={`${uiHeight(24)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                        >
                          <Icon name={copied() ? "check" : "copy"} size={11} tone={copied() ? "success" : "muted-foreground"} />
                          <Text class={`text-[11px] ${copied() ? "text-success" : "text-muted-foreground"}`}>
                            {copied() ? tr("Copied", "已复制") : tr("Copy", "复制")}
                          </Text>
                        </BaseButton>
                        <IconButton
                          testID="agent-settings-imessage-reset-pairing"
                          icon="refresh"
                          size="sm"
                          label={tr("Reset pairing code", "重置配对码")}
                          onPress={() => void resetPairing()}
                        />
                      </View>
                    </View>
                    <Text
                      testID="agent-settings-imessage-pairing-code"
                      class="font-mono text-[18px] font-semibold tracking-[0.14em] text-foreground"
                    >
                      {status().pairingCode ?? ""}
                    </Text>
                  </View>
                </If>
                <Text testID="agent-settings-imessage-summary" class="text-[12px] text-muted-foreground">
                  {meta().allowedHandlesCount > 0
                    ? tf("{count} allowed contact", "{count} 个白名单联系人", { count: meta().allowedHandlesCount })
                    : tf("{count} paired contact", "{count} 个已配对联系人", { count: status().pairedCount ?? 0 })}
                </Text>
              </View>
            </If>

            {/* Contact allowlist */}
            <View class="gap-1.5 border-t-[0.5px] border-hairline pt-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[12px] text-muted-foreground">{tr("Allowed contacts", "联系人白名单")}</Text>
                <If when={handlesDirty()}>
                  <BaseButton
                    testID="agent-settings-imessage-save-handles"
                    accessibilityLabel={tr("Save allowed contacts", "保存白名单")}
                    disabled={busy()}
                    onPress={() => void saveHandles()}
                    class={`${uiHeight(22)} flex-row items-center rounded-full bg-foreground px-2 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 disabled:opacity-45`}
                  >
                    <Text class={`${uiType("2xs")} font-medium text-background`}>{tr("Save", "保存")}</Text>
                  </BaseButton>
                </If>
              </View>
              <TextField
                testID="agent-settings-imessage-handles-input"
                value={handlesDraft()}
                placeholder={tr("+15551234567, name@icloud.com", "+8613800138000, name@icloud.com")}
                label={tr("Allowed contacts", "联系人白名单")}
                onChange={(value) => {
                  handlesDraft.set(value);
                  handlesDirty.set(true);
                }}
                onSubmit={() => void saveHandles()}
                class="w-full"
                inputClass="h-8 text-xs"
              />
              <Text class={`${uiType("2xs")} leading-snug text-subtle`}>
                {tr(
                  "Comma-separated phone numbers or Apple IDs. Leave blank to require the 6-digit pairing code.",
                  "用逗号分隔手机号或 Apple ID。留空则默认启用 6 位配对码门控。",
                )}
              </Text>
            </View>

            {/* Self-chat toggle */}
            <View class="flex-row items-center justify-between gap-2 border-t-[0.5px] border-hairline pt-2.5">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-[12px] font-medium text-foreground">{tr("Allow self-chat", "允许同账号自聊")}</Text>
                <Text class={`${uiType("2xs")} leading-snug text-subtle`}>
                  {tr(
                    "Accept messages sent to your own Apple ID with loop protection.",
                    "接收发给自己 Apple ID 的消息，已内置防回环保护。",
                  )}
                </Text>
              </View>
              <Switch
                testID="agent-settings-imessage-self-chat"
                checked={meta().allowSelfChat}
                disabled={busy()}
                onChange={(checked) => void toggleSelfChat(checked)}
                label={tr("Allow self-chat", "允许同账号自聊")}
              />
            </View>

            <If when={Boolean(displayError())}>
              <Text testID="agent-settings-imessage-error" class="text-[12px] text-destructive">
                {displayError()}
              </Text>
            </If>

            {/* Connect / Disconnect CTA */}
            <If when={status().status !== "connected"}>
              <BaseButton
                testID="agent-settings-imessage-connect"
                accessibilityLabel={tr("Connect iMessage", "连接 iMessage")}
                disabled={busy() || !meta().fullDiskAccess || !meta().helperReady}
                onPress={() => void connectIMessage()}
                class={`${uiHeight(32)} w-full flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle bg-foreground px-3 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 disabled:opacity-45`}
              >
                <Icon name="message" size={13} tone="background" />
                <Text class="text-[12px] font-medium text-background">{tr("Connect iMessage", "连接 iMessage")}</Text>
              </BaseButton>
            </If>
            <If when={status().status === "connected"}>
              <BaseButton
                testID="agent-settings-imessage-disconnect"
                accessibilityLabel={tr("Disconnect", "断开连接")}
                disabled={busy()}
                onPress={() => void disconnectIMessage()}
                class={`${uiHeight(32)} w-full flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline px-3 ${PRESS} ${FOCUS_RING} hover:bg-destructive/8 disabled:opacity-45`}
              >
                <Icon name="x" size={13} tone="destructive" />
                <Text class="text-[12px] font-medium text-destructive">{tr("Disconnect", "断开连接")}</Text>
              </BaseButton>
            </If>
          </>
        </If>
      </View>
    </View>
  );
}

export function IMessageSetupBubble(props: ChannelSetupBubbleProps) {
  const rowWidth = signal(0);
  const busy = signal(false);
  const copied = signal(false);
  const bubbleError = signal("");
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let lastMeasuredHeight = 0;
  let probed = false;

  const isIMessageCompanion = () => channelTypeForPreset(props.persona()?.presetId) === "imessage";
  const personaId = () => props.persona()?.personaId;
  const status = () => channelStatus("imessage");
  const meta = () => readIMessageMeta(status());
  const mode = () => imessageBubbleMode(status(), props.persona());

  const narrow = () => {
    const measured = props.availableWidth?.() ?? rowWidth();
    return measured > 0 && measured <= NARROW_PANE_WIDTH;
  };
  const textCap = () => (narrow() ? "max-w-full" : "max-w-[360px]");

  effect(() => {
    if (!isIMessageCompanion() || !props.active()) return;
    healChannelPersonaBinding("imessage", personaId());
    if (!probed && !untracked(() => meta().probed)) {
      probed = true;
      void invokeChannelAction("imessage", "check_permissions")
        .then((res) => applyActionStatus(res))
        .catch(() => undefined);
    }
  });

  // Gentle opacity + vertical nudge on state transitions (INV-10: never animates width/maxWidth).
  const resting = untracked(reduceMotion);
  const opacity = createAnimatedValue(resting ? 1 : 0);
  const translateY = createAnimatedValue(resting ? 0 : 6);
  let playedStage = "";

  effect(() => {
    const next = mode() ?? "";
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
    void opacity.stop();
    void translateY.stop();
  });

  const openFda = () => {
    bubbleError.set("");
    void invokeChannelAction("imessage", "open_fda_settings").catch((error) => {
      if (!disposed) bubbleError.set(error instanceof Error ? error.message : String(error));
    });
  };

  const recheck = async () => {
    if (busy()) return;
    busy.set(true);
    bubbleError.set("");
    try {
      const res = await invokeChannelAction("imessage", "check_permissions");
      if (!disposed) applyActionStatus(res);
    } catch (error) {
      if (!disposed) bubbleError.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const connect = async () => {
    if (busy()) return;
    busy.set(true);
    bubbleError.set("");
    try {
      const res = await invokeChannelAction("imessage", "connect", {
        ...(personaId() ? { personaId: personaId() } : {}),
      });
      if (!disposed) {
        applyActionStatus(res);
        if (res?.ok === false && typeof res.error === "string") bubbleError.set(res.error);
      }
    } catch (error) {
      if (!disposed) bubbleError.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const resetPairing = async () => {
    if (busy()) return;
    busy.set(true);
    try {
      const res = await invokeChannelAction<{ pairingCode?: string; expiresAt?: number; rotation?: number }>(
        "imessage",
        "pair_reset",
      );
      if (!disposed && typeof res?.pairingCode === "string") {
        receiveChannelStatus("imessage", {
          ...untracked(status),
          pairingCode: res.pairingCode,
          ...(typeof res.expiresAt === "number" ? { pairingExpiresAt: res.expiresAt } : {}),
          ...(typeof res.rotation === "number" ? { pairingRotation: res.rotation } : {}),
        });
      }
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const copyCode = () => {
    const code = status().pairingCode;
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

  const unsupportedBubble = () => (
    <View
      testID="imessage-unsupported-bubble"
      class={`relative self-start ${textCap()} ${smsIncomingRadius(true, true)} corner-squircle bg-sms-incoming px-3.5 py-2.5`}
    >
      <BubbleTail side="left" tone="sms-incoming" />
      <Text class={`${bubbleType("md")} text-foreground`}>
        {tr(
          "iMessage channel requires macOS because it reads the local Messages database directly.",
          "iMessage 通道需要 macOS 环境，因为它会直接读取本机信息数据库。",
        )}
      </Text>
    </View>
  );

  const permissionsBubble = () => (
    <View
      testID="imessage-permissions-bubble"
      class={`relative self-start ${textCap()} ${smsIncomingRadius(true, true)} corner-squircle bg-sms-incoming px-3.5 py-2.5`}
    >
      <BubbleTail side="left" tone="sms-incoming" />
      <Text class={`${bubbleType("md")} text-foreground`}>
        {!meta().fullDiskAccess
          ? tr(
              "To connect iMessage locally, grant pipi Full Disk Access in System Settings, then re-check.",
              "要连接本机 iMessage，请先在系统设置中为 pipi 开启完全磁盘访问权限，然后点击重新检测。",
            )
          : tr(
              "Full Disk Access is ready, but no macOS Messages sender was found.",
              "完全磁盘访问权限已就绪，但未检测到可用的 macOS 信息发送工具。",
            )}
      </Text>
      <If when={Boolean(bubbleError())}>
        <Text class={`mt-1.5 ${uiType("xs")} text-destructive`}>{bubbleError()}</Text>
      </If>
      <View class="mt-2.5 flex-row flex-wrap items-center gap-2">
        <If when={!meta().fullDiskAccess}>
          <BaseButton
            testID="imessage-open-fda"
            accessibilityLabel={tr("Open System Settings", "打开系统设置")}
            onPress={openFda}
            class={`${isTouchLayout() ? "h-9 px-3.5" : "h-7 px-3"} flex-row items-center gap-1.5 rounded-full bg-foreground ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85`}
          >
            <Icon name="external" size={12} tone="background" />
            <Text class={`${uiType("xs")} font-medium text-background`}>{tr("Open System Settings", "打开系统设置")}</Text>
          </BaseButton>
        </If>
        <BaseButton
          testID="imessage-recheck"
          accessibilityLabel={tr("Re-check permissions", "重新检测")}
          disabled={busy()}
          onPress={() => void recheck()}
          class={`${isTouchLayout() ? "h-9 px-3.5" : "h-7 px-3"} flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-card ${PRESS} ${FOCUS_RING} hover:bg-accent disabled:opacity-45`}
        >
          <Icon name="refresh" size={12} tone="muted-foreground" />
          <Text class={`${uiType("xs")} font-medium text-foreground`}>{tr("Re-check", "重新检测")}</Text>
        </BaseButton>
      </View>
    </View>
  );

  const connectBubble = () => (
    <View
      testID="imessage-connect-bubble"
      class={`relative self-start ${textCap()} ${smsIncomingRadius(true, true)} corner-squircle bg-sms-incoming px-3.5 py-2.5`}
    >
      <BubbleTail side="left" tone="sms-incoming" />
      <Text class={`${bubbleType("md")} text-foreground`}>
        {tr(
          "macOS permissions are ready. Connect iMessage to start receiving messages locally.",
          "macOS 权限已就绪。点击连接即可开始在本地收发 iMessage。",
        )}
      </Text>
      <If when={Boolean(bubbleError())}>
        <Text class={`mt-1.5 ${uiType("xs")} text-destructive`}>{bubbleError()}</Text>
      </If>
      <View class="mt-2.5 flex-row items-center gap-2">
        <BaseButton
          testID="imessage-connect"
          accessibilityLabel={tr("Connect iMessage", "连接 iMessage")}
          disabled={busy()}
          onPress={() => void connect()}
          class={`${isTouchLayout() ? "h-9 px-3.5" : "h-7 px-3"} flex-row items-center gap-1.5 rounded-full bg-foreground ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85 disabled:opacity-45`}
        >
          <Icon name="message" size={13} tone="background" />
          <Text class={`${uiType("xs")} font-medium text-background`}>{tr("Connect iMessage", "连接 iMessage")}</Text>
        </BaseButton>
      </View>
    </View>
  );

  const pairingBubble = () => {
    const code = () => status().pairingCode ?? "";
    const compact = () => narrow();
    return (
      <View testID="imessage-pairing-bubble" class="max-w-full items-start gap-[3px]">
        <View
          class={`relative self-start ${textCap()} ${smsIncomingRadius(true, false)} corner-squircle bg-sms-incoming px-3.5 py-[7px]`}
        >
          <Text class={`${bubbleType("md")} text-foreground`}>
            {tr(
              "iMessage is connected. Send this 6-digit code in Messages to pair a contact, or add allowed contacts in the side panel.",
              "iMessage 已连接。在信息中发送下面这个 6 位配对码即可完成配对，也可以在右侧详情栏直接填写联系人白名单。",
            )}
          </Text>
        </View>
        <View
          class={`relative self-start max-w-full ${smsIncomingRadius(false, true)} corner-squircle bg-sms-incoming px-2.5 py-2`}
        >
          <BubbleTail side="left" tone="sms-incoming" />
          <View class="max-w-full flex-row items-center gap-1.5">
            <BaseButton
              testID="imessage-copy-pairing"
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
                testID="imessage-pairing-code"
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
              testID="imessage-reset-pairing"
              icon="refresh"
              size="sm"
              label={tr("Reset pairing code", "重置配对码")}
              onPress={() => void resetPairing()}
            />
          </View>
        </View>
      </View>
    );
  };

  return (
    <If when={mode() !== undefined}>
      <View
        testID="imessage-bubble-row"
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
              <PipAvatarBadge presence={props.presence} rowId={() => "imessage-setup"} testID="imessage-bubble-avatar" />
            </View>
          </If>
          <View class="min-w-0 flex-1 items-start">
            <If when={mode() === "unsupported"}>{unsupportedBubble()}</If>
            <If when={mode() === "permissions"}>{permissionsBubble()}</If>
            <If when={mode() === "connect"}>{connectBubble()}</If>
            <If when={mode() === "pairing"}>{pairingBubble()}</If>
          </View>
        </View>
      </View>
    </If>
  );
}

export function IMessagePresetSetup(props: ChannelPresetSetupProps) {
  const status = () => channelStatus("imessage");
  const meta = () => readIMessageMeta(status());
  const handlesDraft = signal(untracked(() => meta().allowedHandles.join(", ")));
  const handlesDirty = signal(false);
  const checking = signal(false);

  const flushHandles = () => {
    if (!untracked(handlesDirty)) return;
    const handles = parseHandlesDraft(untracked(handlesDraft));
    handlesDirty.set(false);
    props.onConfigChange?.({ allowedHandles: handles });
    void invokeChannelAction("imessage", "update_config", { allowedHandles: handles })
      .then((res) => applyActionStatus(res))
      .catch(() => undefined);
  };

  const recheck = async () => {
    if (checking()) return;
    checking.set(true);
    try {
      const res = await invokeChannelAction("imessage", "check_permissions");
      applyActionStatus(res);
    } catch {
      // Daemon might be unavailable in isolated preview stages.
    } finally {
      checking.set(false);
    }
  };

  if (!untracked(() => meta().probed) && platform.os === "macos") {
    void recheck();
  }

  cleanup(() => {
    flushHandles();
  });

  return (
    <View testID="preset-imessage-setup" class="gap-2">
      <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>
        {tr("macOS Messages setup", "macOS 信息通道配置")}
      </Text>
      <If
        when={meta().platformSupported}
        else={
          <View testID="preset-imessage-unsupported" class="rounded-xl corner-squircle border-[0.5px] border-warning/30 bg-warning/8 px-3 py-2.5">
            <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>
              {tr("iMessage is only available on macOS.", "iMessage 通道仅支持 macOS。")}
            </Text>
          </View>
        }
      >
        <View class="gap-2.5 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card px-3 py-2.5">
          <PermissionChecklistRow
            testID="preset-imessage-fda"
            ok={() => meta().fullDiskAccess}
            label={() =>
              meta().fullDiskAccess
                ? tr("Full Disk Access granted", "完全磁盘访问权限已授权")
                : tr("Full Disk Access required", "需要完全磁盘访问权限")
            }
          />
          <PermissionChecklistRow
            testID="preset-imessage-helper"
            ok={() => meta().helperReady}
            label={() => senderLabel(meta().senderMode)}
          />
          <If when={!meta().fullDiskAccess}>
            <View class="flex-row items-center gap-1.5">
              <BaseButton
                testID="preset-imessage-open-fda"
                onPress={() => void invokeChannelAction("imessage", "open_fda_settings").catch(() => undefined)}
                class={`${uiHeight(26)} flex-row items-center gap-1 rounded-md border-[0.5px] border-hairline px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Icon name="external" size={11} tone="muted-foreground" />
                <Text class={`${uiType("2xs")} font-medium text-foreground`}>{tr("Open System Settings", "打开系统设置")}</Text>
              </BaseButton>
              <BaseButton
                testID="preset-imessage-recheck"
                disabled={checking()}
                onPress={() => void recheck()}
                class={`${uiHeight(26)} flex-row items-center gap-1 rounded-md border-[0.5px] border-hairline px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent disabled:opacity-45`}
              >
                <Icon name="refresh" size={11} tone="muted-foreground" />
                <Text class={`${uiType("2xs")} font-medium text-muted-foreground`}>{tr("Re-check", "重新检测")}</Text>
              </BaseButton>
            </View>
          </If>
          <View class="gap-1 border-t-[0.5px] border-hairline pt-2">
            <Text class={`${uiType("2xs")} font-medium text-muted-foreground`}>
              {tr("Allowed contacts (optional)", "联系人白名单（可选）")}
            </Text>
            <TextField
              testID="preset-imessage-handles-input"
              value={handlesDraft()}
              placeholder={tr("+15551234567, name@icloud.com", "+8613800138000, name@icloud.com")}
              label={tr("Allowed contacts (optional)", "联系人白名单（可选）")}
              onChange={(value) => {
                handlesDraft.set(value);
                handlesDirty.set(true);
                props.onConfigChange?.({ allowedHandles: parseHandlesDraft(value) });
              }}
              onBlur={flushHandles}
              class="w-full"
              inputClass="h-8 text-xs"
            />
            <Text class={`${uiType("2xs")} text-subtle`}>
              {tr(
                "Leave blank to pair via 6-digit code in the conversation after creation.",
                "留空可先创建，进入对话后通过 6 位配对码完成配对。",
              )}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}

export const imessageChannelUiAdapter: ChannelUiAdapter = {
  type: "imessage",
  hasSetupBubble(persona) {
    return imessageBubbleMode(channelStatus("imessage"), persona) !== undefined;
  },
  renderSetupBubble(props: ChannelSetupBubbleProps) {
    return <IMessageSetupBubble {...props} />;
  },
  renderSettingsCard(props: ChannelSettingsCardProps) {
    return <IMessageChannelCard personaId={props.personaId} active={props.active} />;
  },
  renderPresetSetup(props: ChannelPresetSetupProps) {
    return <IMessagePresetSetup {...props} />;
  },
  defaultPresetConfig() {
    return {};
  },
};
