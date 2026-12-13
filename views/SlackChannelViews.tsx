import { cleanup, createAnimatedValue, effect, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { ChannelStatus } from "../lib/channels";
import { tf, tp, tr } from "../lib/i18n";
import { chatStage, isTouchLayout } from "../lib/layout";
import { channelTypeForPreset } from "../lib/persona-presets";
import {
  channelStatus,
  copyText,
  disconnectChannel,
  invokeChannelAction,
} from "../store/app";
import { healChannelPersonaBinding } from "../store/channels";
import { IconButton } from "../ui/Button";
import { TextField } from "../ui/Controls";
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

const NARROW_PANE_WIDTH = 340;
const COPY_RESET_MS = 1800;

const FALLBACK_SLACK_MANIFEST_JSON = JSON.stringify(
  {
    display_information: {
      name: "pipi",
      description: "Personal AI assistant connected to pipi on your desktop",
    },
    features: {
      app_home: {
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: {
        display_name: "pipi",
        always_online: true,
      },
    },
    oauth_config: {
      scopes: {
        bot: [
          "app_mentions:read",
          "chat:write",
          "im:history",
          "im:read",
          "im:write",
          "channels:history",
          "groups:history",
          "files:read",
          "files:write",
        ],
      },
    },
    settings: {
      event_subscriptions: {
        bot_events: ["app_mention", "message.im", "message.channels", "message.groups"],
      },
      interactivity: {
        is_enabled: false,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  },
  null,
  2,
);

interface SlackMeta {
  teamName?: string;
  botUserId?: string;
  botName?: string;
  allowedUserCount: number;
  allowedChannelCount: number;
  allowedUsers: string[];
  allowedChannels: string[];
}

function readSlackMeta(status: ChannelStatus): SlackMeta {
  const raw = status.meta ?? {};
  const allowedUsers = Array.isArray(raw.allowedUsers)
    ? raw.allowedUsers.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const allowedChannels = Array.isArray(raw.allowedChannels)
    ? raw.allowedChannels.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const allowedUserCount =
    typeof raw.allowedUserCount === "number" ? raw.allowedUserCount : status.pairedCount ?? allowedUsers.length;
  const allowedChannelCount =
    typeof raw.allowedChannelCount === "number" ? raw.allowedChannelCount : allowedChannels.length;
  return {
    teamName: typeof raw.teamName === "string" && raw.teamName ? raw.teamName : undefined,
    botUserId: typeof raw.botUserId === "string" && raw.botUserId ? raw.botUserId : undefined,
    botName: typeof raw.botName === "string" && raw.botName ? raw.botName : undefined,
    allowedUserCount,
    allowedChannelCount,
    allowedUsers,
    allowedChannels,
  };
}

function slackStatus(): ChannelStatus {
  return channelStatus("slack");
}

function parseIdInput(raw: string): string[] {
  return [...new Set(raw.split(/[\s,;]+/).map((item) => item.trim()).filter(Boolean))];
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || tr("Could not connect to Slack.", "无法连接到 Slack。"));
}

async function copySlackManifestToClipboard(): Promise<void> {
  let json = FALLBACK_SLACK_MANIFEST_JSON;
  try {
    const result = await invokeChannelAction<{ json?: string; manifest?: unknown }>("slack", "manifest");
    if (typeof result?.json === "string" && result.json.trim()) {
      json = result.json;
    } else if (result?.manifest && typeof result.manifest === "object") {
      json = JSON.stringify(result.manifest, null, 2);
    }
  } catch {
    // Fallback to the bundled canonical Slack App Manifest if the daemon is temporarily unreachable.
  }
  await copyText(json);
}

/** True when a Slack companion conversation should display the inline setup guide bubble. */
export function shouldShowSlackSetupBubble(
  status: ChannelStatus,
  persona: ChannelPersonaRef | undefined,
  rowCount: number,
): boolean {
  if (channelTypeForPreset(persona?.presetId) !== "slack") return false;
  return status.status !== "connected" && rowCount === 0;
}

export function SlackChannelCard(props: ChannelSettingsCardProps) {
  const appToken = signal("");
  const botToken = signal("");
  const allowedUsersInput = signal("");
  const allowedChannelsInput = signal("");
  const allowlistDirty = signal(false);
  const busy = signal(false);
  const savingAllowlist = signal(false);
  const allowlistSaved = signal(false);
  const errorMsg = signal("");
  const manifestCopied = signal(false);
  const pairingCopied = signal(false);
  let manifestTimer: ReturnType<typeof setTimeout> | undefined;
  let pairingTimer: ReturnType<typeof setTimeout> | undefined;
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  cleanup(() => {
    disposed = true;
    clearTimeout(manifestTimer);
    clearTimeout(pairingTimer);
    clearTimeout(savedTimer);
  });

  effect(() => {
    if (!props.active()) return;
    healChannelPersonaBinding("slack", props.personaId());
  });

  // Sync allowlist input fields from daemon status when not actively edited.
  effect(() => {
    const status = slackStatus();
    if (status.status !== "connected" || untracked(allowlistDirty)) return;
    const meta = readSlackMeta(status);
    allowedUsersInput.set(meta.allowedUsers.join(", "));
    allowedChannelsInput.set(meta.allowedChannels.join(", "));
  });

  const statusPill = () => {
    const status = slackStatus().status;
    if (status === "connected") return { text: tr("Connected", "已连接"), tone: "text-success bg-success/10" };
    if (status === "error") return { text: tr("Connection error", "连接异常"), tone: "text-destructive bg-destructive/10" };
    return { text: tr("Unlinked", "未连接"), tone: "text-subtle bg-muted" };
  };

  const copyManifest = () => {
    void copySlackManifestToClipboard().then(() => {
      if (disposed) return;
      manifestCopied.set(true);
      clearTimeout(manifestTimer);
      manifestTimer = setTimeout(() => {
        if (!disposed) manifestCopied.set(false);
      }, COPY_RESET_MS);
    });
  };

  const copyPairingCode = (code: string) => {
    void copyText(code).then(() => {
      if (disposed) return;
      pairingCopied.set(true);
      clearTimeout(pairingTimer);
      pairingTimer = setTimeout(() => {
        if (!disposed) pairingCopied.set(false);
      }, COPY_RESET_MS);
    });
  };

  const connect = async () => {
    const app = appToken().trim();
    const bot = botToken().trim();
    if (!app || !bot || busy()) return;
    busy.set(true);
    errorMsg.set("");
    try {
      await invokeChannelAction("slack", "configure", {
        appToken: app,
        botToken: bot,
        personaId: props.personaId(),
      });
      if (!disposed) {
        appToken.set("");
        botToken.set("");
        allowlistDirty.set(false);
      }
    } catch (error) {
      if (!disposed) errorMsg.set(errorText(error));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const saveAllowlist = async () => {
    if (savingAllowlist()) return;
    savingAllowlist.set(true);
    errorMsg.set("");
    try {
      await invokeChannelAction("slack", "update_allowlist", {
        allowedUsers: parseIdInput(allowedUsersInput()),
        allowedChannels: parseIdInput(allowedChannelsInput()),
      });
      if (!disposed) {
        allowlistDirty.set(false);
        allowlistSaved.set(true);
        clearTimeout(savedTimer);
        savedTimer = setTimeout(() => {
          if (!disposed) allowlistSaved.set(false);
        }, COPY_RESET_MS);
      }
    } catch (error) {
      if (!disposed) errorMsg.set(errorText(error));
    } finally {
      if (!disposed) savingAllowlist.set(false);
    }
  };

  const canConnect = () => Boolean(appToken().trim() && botToken().trim() && !busy());

  return (
    <View testID="agent-settings-slack" class="gap-1.5">
      <View class="flex-row items-center justify-between gap-2 px-1.5">
        <Text class="text-[12px] font-medium text-muted-foreground" role="header">
          {tr("Slack channel", "Slack 通道")}
        </Text>
        <View class={`rounded-full px-2 py-0.5 ${statusPill().tone}`}>
          <Text testID="agent-settings-slack-status" class={`${uiType("2xs")} font-medium`}>
            {statusPill().text}
          </Text>
        </View>
      </View>

      <View class={`gap-3 px-3.5 py-3 ${SETTING_CARD_SURFACE}`}>
        <If when={slackStatus().status === "connected"}>
          {() => {
            const meta = () => readSlackMeta(slackStatus());
            const workspaceLabel = () => meta().teamName || slackStatus().accountId || tr("Slack workspace", "Slack 工作区");
            const botLabel = () => meta().botName || meta().botUserId || "";
            return (
              <View class="gap-3">
                <View class="gap-1">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-[12px] text-muted-foreground">{tr("Workspace", "工作区")}</Text>
                    <Text testID="agent-settings-slack-workspace" class="min-w-0 shrink truncate text-[12px] font-medium text-foreground">
                      {workspaceLabel()}
                    </Text>
                  </View>
                  <If when={Boolean(botLabel())}>
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-[12px] text-muted-foreground">{tr("Bot", "机器人")}</Text>
                      <Text testID="agent-settings-slack-bot" class="min-w-0 shrink truncate font-mono text-[11px] text-foreground">
                        {botLabel()}
                      </Text>
                    </View>
                  </If>
                  <Text testID="agent-settings-slack-authorized" class="text-[12px] text-muted-foreground">
                    {tp(
                      meta().allowedUserCount,
                      "{count} authorized user",
                      "{count} authorized users",
                      "{count} 位已授权用户",
                    )}
                  </Text>
                </View>

                <If when={slackStatus().pairingCode}>
                  {(code) => (
                    <View class="gap-1.5">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-[12px] text-muted-foreground">{tr("Pairing code", "配对码")}</Text>
                        <View class="flex-row items-center gap-1">
                          <BaseButton
                            testID="agent-settings-slack-copy-pairing"
                            accessibilityLabel={pairingCopied() ? tr("Copied", "已复制") : tr("Copy pairing code", "复制配对码")}
                            onPress={() => copyPairingCode(code())}
                            class={`${uiHeight(24)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                          >
                            <Icon name={pairingCopied() ? "check" : "copy"} size={11} tone={pairingCopied() ? "success" : "muted-foreground"} />
                            <Text class={`text-[11px] ${pairingCopied() ? "text-success" : "text-muted-foreground"}`}>
                              {pairingCopied() ? tr("Copied", "已复制") : tr("Copy", "复制")}
                            </Text>
                          </BaseButton>
                          <IconButton
                            testID="agent-settings-slack-reset-pairing"
                            icon="refresh"
                            size="sm"
                            label={tr("Reset pairing code", "重置配对码")}
                            onPress={() => void invokeChannelAction("slack", "pair_reset")}
                          />
                        </View>
                      </View>
                      <Text
                        testID="agent-settings-slack-pairing-code"
                        class="font-mono text-[18px] font-semibold tracking-[0.14em] text-foreground"
                      >
                        {code()}
                      </Text>
                    </View>
                  )}
                </If>

                <View class="gap-2">
                  <View class="gap-1">
                    <Text class={`${uiType("2xs")} font-medium text-muted-foreground`}>{tr("Allowed user IDs", "用户白名单 ID")}</Text>
                    <TextField
                      testID="agent-settings-slack-allowed-users"
                      value={allowedUsersInput()}
                      placeholder="U012345, U067890"
                      mono
                      label={tr("Allowed user IDs", "用户白名单 ID")}
                      onChange={(value) => {
                        allowedUsersInput.set(value);
                        allowlistDirty.set(true);
                      }}
                      onSubmit={() => void saveAllowlist()}
                      class="w-full"
                      inputClass="h-8 text-xs"
                    />
                  </View>
                  <View class="gap-1">
                    <Text class={`${uiType("2xs")} font-medium text-muted-foreground`}>{tr("Allowed channel IDs", "频道白名单 ID")}</Text>
                    <TextField
                      testID="agent-settings-slack-allowed-channels"
                      value={allowedChannelsInput()}
                      placeholder="C012345, C067890"
                      mono
                      label={tr("Allowed channel IDs", "频道白名单 ID")}
                      onChange={(value) => {
                        allowedChannelsInput.set(value);
                        allowlistDirty.set(true);
                      }}
                      onSubmit={() => void saveAllowlist()}
                      class="w-full"
                      inputClass="h-8 text-xs"
                    />
                  </View>
                  <BaseButton
                    testID="agent-settings-slack-save-allowlist"
                    disabled={savingAllowlist()}
                    accessibilityLabel={tr("Save allowlist", "保存白名单")}
                    onPress={() => void saveAllowlist()}
                    class={`${uiHeight(28)} w-full flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-card px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent disabled:opacity-45`}
                  >
                    <Icon name={allowlistSaved() ? "check" : "shield"} size={12} tone={allowlistSaved() ? "success" : "muted-foreground"} />
                    <Text class={`text-[12px] font-medium ${allowlistSaved() ? "text-success" : "text-foreground"}`}>
                      {allowlistSaved() ? tr("Saved", "已保存") : tr("Save allowlist", "保存白名单")}
                    </Text>
                  </BaseButton>
                </View>

                <BaseButton
                  testID="agent-settings-slack-disconnect"
                  accessibilityLabel={tr("Disconnect", "断开连接")}
                  onPress={() => void disconnectChannel("slack")}
                  class={`${uiHeight(32)} w-full flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline px-3 ${PRESS} ${FOCUS_RING} hover:bg-destructive/8`}
                >
                  <Icon name="x" size={13} tone="destructive" />
                  <Text class="text-[12px] font-medium text-destructive">{tr("Disconnect", "断开连接")}</Text>
                </BaseButton>
              </View>
            );
          }}
        </If>

        <If when={slackStatus().status !== "connected"}>
          <View class="gap-2.5">
            <BaseButton
              testID="agent-settings-slack-copy-manifest"
              accessibilityLabel={tr("Copy Slack App Manifest", "复制 Slack App Manifest")}
              onPress={copyManifest}
              class={`${uiHeight(30)} w-full flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-card px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name={manifestCopied() ? "check" : "copy"} size={12} tone={manifestCopied() ? "success" : "muted-foreground"} />
              <Text class={`text-[12px] font-medium ${manifestCopied() ? "text-success" : "text-muted-foreground"}`}>
                {manifestCopied() ? tr("Manifest copied", "已复制 Manifest") : tr("Copy Slack App Manifest", "复制 Slack App Manifest")}
              </Text>
            </BaseButton>

            <View class="gap-1">
              <Text class={`${uiType("2xs")} font-medium text-muted-foreground`}>{tr("App-Level Token", "App-Level Token")}</Text>
              <TextField
                testID="agent-settings-slack-app-token"
                value={appToken()}
                placeholder="xapp-..."
                masked
                mono
                label={tr("App-Level Token", "App-Level Token")}
                onChange={(value) => appToken.set(value)}
                onSubmit={() => void connect()}
                class="w-full"
                inputClass="h-8 text-xs"
              />
            </View>

            <View class="gap-1">
              <Text class={`${uiType("2xs")} font-medium text-muted-foreground`}>{tr("Bot Token", "Bot Token")}</Text>
              <TextField
                testID="agent-settings-slack-bot-token"
                value={botToken()}
                placeholder="xoxb-..."
                masked
                mono
                label={tr("Bot Token", "Bot Token")}
                onChange={(value) => botToken.set(value)}
                onSubmit={() => void connect()}
                class="w-full"
                inputClass="h-8 text-xs"
              />
            </View>

            <If when={Boolean(errorMsg() || slackStatus().error)}>
              <Text testID="agent-settings-slack-error" class="text-[12px] text-destructive">
                {errorMsg() || slackStatus().error || ""}
              </Text>
            </If>

            <BaseButton
              testID="agent-settings-slack-connect"
              disabled={!canConnect()}
              accessibilityLabel={busy() ? tr("Connecting…", "正在连接…") : tr("Connect Slack", "连接 Slack")}
              onPress={() => void connect()}
              class={`${uiHeight(32)} w-full flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle bg-foreground px-3 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 disabled:opacity-45`}
            >
              <Icon name="plug" size={13} tone="background" />
              <Text class="text-[12px] font-medium text-background">
                {busy() ? tr("Connecting…", "正在连接…") : tr("Connect Slack", "连接 Slack")}
              </Text>
            </BaseButton>
          </View>
        </If>
      </View>
    </View>
  );
}

export function SlackSetupBubble(props: ChannelSetupBubbleProps) {
  const rowWidth = signal(0);
  const expanded = signal(false);
  const appToken = signal("");
  const botToken = signal("");
  const busy = signal(false);
  const errorMsg = signal("");
  const manifestCopied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let lastMeasuredHeight = 0;

  const isSlackCompanion = () => channelTypeForPreset(props.persona()?.presetId) === "slack";
  const personaId = () => props.persona()?.personaId;
  const visible = () => shouldShowSlackSetupBubble(slackStatus(), props.persona(), props.rowCount());
  const narrow = () => {
    const measured = props.availableWidth?.() ?? rowWidth();
    return measured > 0 && measured <= NARROW_PANE_WIDTH;
  };
  const textCap = () => (narrow() ? "max-w-full" : "max-w-[380px]");

  effect(() => {
    if (!isSlackCompanion() || !props.active()) return;
    healChannelPersonaBinding("slack", personaId());
  });

  const resting = untracked(reduceMotion);
  const opacity = createAnimatedValue(resting ? 1 : 0);
  const translateY = createAnimatedValue(resting ? 0 : 6);
  let played = false;

  effect(() => {
    if (!visible()) {
      played = false;
      lastMeasuredHeight = 0;
      expanded.set(false);
      return;
    }
    if (played) return;
    played = true;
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

  const copyManifest = () => {
    void copySlackManifestToClipboard().then(() => {
      if (disposed) return;
      manifestCopied.set(true);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        if (!disposed) manifestCopied.set(false);
      }, COPY_RESET_MS);
    });
  };

  const connect = async () => {
    const app = appToken().trim();
    const bot = botToken().trim();
    if (!app || !bot || busy()) return;
    busy.set(true);
    errorMsg.set("");
    try {
      await invokeChannelAction("slack", "configure", {
        appToken: app,
        botToken: bot,
        ...(personaId() ? { personaId: personaId() } : {}),
      });
      if (!disposed) {
        appToken.set("");
        botToken.set("");
        expanded.set(false);
      }
    } catch (error) {
      if (!disposed) errorMsg.set(errorText(error));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const canConnect = () => Boolean(appToken().trim() && botToken().trim() && !busy());
  const entrance = { opacity, transform: [{ translateY }] };

  return (
    <If when={visible()}>
      <View
        testID="slack-bubble-row"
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
              <PipAvatarBadge presence={props.presence} rowId={() => "slack-setup"} testID="slack-bubble-avatar" />
            </View>
          </If>
          <View class="min-w-0 flex-1 items-start">
            <View
              testID="slack-setup-bubble"
              class={`relative self-start ${textCap()} ${smsIncomingRadius(true, true)} corner-squircle bg-sms-incoming px-3.5 py-2.5`}
            >
              <BubbleTail side="left" tone="sms-incoming" />
              <Text class={`${bubbleType("md")} text-foreground`}>
                {tr(
                  "Slack isn't connected yet. Copy the App Manifest to create a Socket Mode app, then paste your tokens here.",
                  "我还没连上 Slack。先复制 App Manifest 创建 Socket Mode 应用，再把 Token 粘贴到这里就能连接。",
                )}
              </Text>

              <If when={!expanded()}>
                <View class="mt-2.5 flex-row flex-wrap items-center gap-2">
                  <BaseButton
                    testID="slack-bubble-configure"
                    accessibilityLabel={tr("Configure tokens", "配置 Token")}
                    onPress={() => expanded.set(true)}
                    class={`${isTouchLayout() ? "h-9 px-3.5" : "h-7 px-3"} flex-row items-center gap-1.5 rounded-full bg-foreground ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85`}
                  >
                    <Icon name="plug" size={13} tone="background" />
                    <Text class={`${uiType("xs")} font-medium text-background`}>{tr("Configure tokens", "配置 Token")}</Text>
                  </BaseButton>
                  <BaseButton
                    testID="slack-bubble-copy-manifest"
                    accessibilityLabel={tr("Copy App Manifest", "复制 App Manifest")}
                    onPress={copyManifest}
                    class={`${isTouchLayout() ? "h-9 px-3" : "h-7 px-2.5"} flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-sms-incoming-code ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
                  >
                    <Icon name={manifestCopied() ? "check" : "copy"} size={12} tone={manifestCopied() ? "success" : "muted-foreground"} />
                    <Text class={`${uiType("xs")} font-medium ${manifestCopied() ? "text-success" : "text-muted-foreground"}`}>
                      {manifestCopied() ? tr("Manifest copied", "已复制 Manifest") : tr("Copy App Manifest", "复制 App Manifest")}
                    </Text>
                  </BaseButton>
                </View>
              </If>

              <If when={expanded()}>
                <View testID="slack-bubble-form" class="mt-3 w-full gap-2">
                  <TextField
                    testID="slack-bubble-app-token"
                    value={appToken()}
                    placeholder="xapp-..."
                    masked
                    mono
                    label={tr("App-Level Token", "App-Level Token")}
                    onChange={(value) => appToken.set(value)}
                    onSubmit={() => void connect()}
                    class="w-full"
                    inputClass="h-8 text-xs"
                  />
                  <TextField
                    testID="slack-bubble-bot-token"
                    value={botToken()}
                    placeholder="xoxb-..."
                    masked
                    mono
                    label={tr("Bot Token", "Bot Token")}
                    onChange={(value) => botToken.set(value)}
                    onSubmit={() => void connect()}
                    class="w-full"
                    inputClass="h-8 text-xs"
                  />
                  <If when={Boolean(errorMsg() || slackStatus().error)}>
                    <Text testID="slack-bubble-error" class={`${uiType("xs")} text-destructive`}>
                      {errorMsg() || slackStatus().error || ""}
                    </Text>
                  </If>
                  <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
                    <BaseButton
                      testID="slack-bubble-connect"
                      disabled={!canConnect()}
                      accessibilityLabel={busy() ? tr("Connecting…", "正在连接…") : tr("Connect Slack", "连接 Slack")}
                      onPress={() => void connect()}
                      class={`${isTouchLayout() ? "h-9 px-3.5" : "h-7 px-3"} flex-row items-center gap-1.5 rounded-full bg-foreground ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 disabled:opacity-45`}
                    >
                      <Icon name="plug" size={12} tone="background" />
                      <Text class={`${uiType("xs")} font-medium text-background`}>
                        {busy() ? tr("Connecting…", "正在连接…") : tr("Connect Slack", "连接 Slack")}
                      </Text>
                    </BaseButton>
                    <BaseButton
                      testID="slack-bubble-copy-manifest"
                      accessibilityLabel={tr("Copy App Manifest", "复制 App Manifest")}
                      onPress={copyManifest}
                      class={`${isTouchLayout() ? "h-9 px-3" : "h-7 px-2.5"} flex-row items-center gap-1 rounded-full border-[0.5px] border-hairline bg-sms-incoming-code ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
                    >
                      <Icon name={manifestCopied() ? "check" : "copy"} size={12} tone={manifestCopied() ? "success" : "muted-foreground"} />
                      <Text class={`${uiType("xs")} ${manifestCopied() ? "text-success" : "text-muted-foreground"}`}>
                        {manifestCopied() ? tr("Manifest copied", "已复制 Manifest") : tr("Manifest", "Manifest")}
                      </Text>
                    </BaseButton>
                    <BaseButton
                      testID="slack-bubble-collapse"
                      accessibilityLabel={tr("Collapse", "收起")}
                      onPress={() => expanded.set(false)}
                      class={`rounded-full px-2 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                    >
                      <Text class={`${uiType("xs")} text-subtle`}>{tr("Collapse", "收起")}</Text>
                    </BaseButton>
                  </View>
                </View>
              </If>
            </View>
          </View>
        </View>
      </View>
    </If>
  );
}

export function SlackPresetSetup(_props: ChannelPresetSetupProps) {
  const showTokens = signal(false);
  const appToken = signal("");
  const botToken = signal("");
  const busy = signal(false);
  const errorMsg = signal("");
  const manifestCopied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  cleanup(() => {
    disposed = true;
    clearTimeout(copyTimer);
  });

  const copyManifest = () => {
    void copySlackManifestToClipboard().then(() => {
      if (disposed) return;
      manifestCopied.set(true);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        if (!disposed) manifestCopied.set(false);
      }, COPY_RESET_MS);
    });
  };

  const connect = async () => {
    const app = appToken().trim();
    const bot = botToken().trim();
    if (!app || !bot || busy()) return;
    busy.set(true);
    errorMsg.set("");
    try {
      await invokeChannelAction("slack", "configure", { appToken: app, botToken: bot });
      if (!disposed) {
        appToken.set("");
        botToken.set("");
        showTokens.set(false);
      }
    } catch (error) {
      if (!disposed) errorMsg.set(errorText(error));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const canConnect = () => Boolean(appToken().trim() && botToken().trim() && !busy());

  return (
    <View testID="preset-slack-setup" class="gap-1.5">
      <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("Slack connection", "Slack 连接")}</Text>

      <If when={slackStatus().status === "connected"}>
        {() => {
          const meta = () => readSlackMeta(slackStatus());
          const workspace = () => meta().teamName || slackStatus().accountId || tr("Slack workspace", "Slack 工作区");
          return (
            <View testID="preset-slack-connected" class="gap-1 rounded-xl corner-squircle border-[0.5px] border-success/30 bg-success/8 px-3 py-2.5">
              <View class="flex-row items-center gap-1.5">
                <Icon name="check" size={13} tone="success" />
                <Text class={`${uiType("xs")} font-medium text-success`}>
                  {tf("Connected to {workspace}", "已连接到 {workspace}", { workspace: workspace() })}
                </Text>
              </View>
              <Text class={`${uiType("2xs")} leading-relaxed text-muted-foreground`}>
                {tr(
                  "This companion will bind to your connected Slack workspace as soon as you create it.",
                  "创建后将自动绑定到已连接的 Slack 工作区。",
                )}
              </Text>
            </View>
          );
        }}
      </If>

      <If when={slackStatus().status !== "connected"}>
        <If
          when={showTokens()}
          else={
            <View class="gap-1.5">
              <View class="flex-row gap-1.5">
                <BaseButton
                  testID="preset-slack-open-form"
                  onPress={() => showTokens.set(true)}
                  class={`${uiHeight(34)} min-w-0 flex-1 flex-row items-center justify-center gap-1.5 rounded-lg border-[0.5px] border-hairline bg-card px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="plug" size={13} tone="muted-foreground" />
                  <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Enter Slack tokens", "填入 Slack Token")}</Text>
                </BaseButton>
                <BaseButton
                  testID="preset-slack-copy-manifest"
                  onPress={copyManifest}
                  class={`${uiHeight(34)} shrink-0 flex-row items-center justify-center gap-1.5 rounded-lg border-[0.5px] border-hairline bg-card px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name={manifestCopied() ? "check" : "copy"} size={13} tone={manifestCopied() ? "success" : "muted-foreground"} />
                  <Text class={`${uiType("xs")} ${manifestCopied() ? "text-success" : "text-muted-foreground"}`}>
                    {manifestCopied() ? tr("Copied", "已复制") : tr("Manifest", "Manifest")}
                  </Text>
                </BaseButton>
              </View>
              <Text class={`${uiType("2xs")} text-subtle`}>
                {tr(
                  "You can also create first and configure tokens later in the conversation",
                  "也可先创建，进入对话后再配置 Token",
                )}
              </Text>
            </View>
          }
        >
          <View testID="preset-slack-token-form" class="gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card p-3">
            <TextField
              testID="preset-slack-app-token"
              value={appToken()}
              placeholder="xapp-..."
              masked
              mono
              label={tr("App-Level Token", "App-Level Token")}
              onChange={(value) => appToken.set(value)}
              onSubmit={() => void connect()}
              class="w-full"
              inputClass="h-8 text-xs"
            />
            <TextField
              testID="preset-slack-bot-token"
              value={botToken()}
              placeholder="xoxb-..."
              masked
              mono
              label={tr("Bot Token", "Bot Token")}
              onChange={(value) => botToken.set(value)}
              onSubmit={() => void connect()}
              class="w-full"
              inputClass="h-8 text-xs"
            />
            <If when={Boolean(errorMsg())}>
              <Text testID="preset-slack-error" class={`${uiType("xs")} text-destructive`}>
                {errorMsg()}
              </Text>
            </If>
            <View class="flex-row items-center gap-1.5">
              <BaseButton
                testID="preset-slack-connect"
                disabled={!canConnect()}
                onPress={() => void connect()}
                class={`${uiHeight(30)} min-w-0 flex-1 flex-row items-center justify-center gap-1.5 rounded-lg bg-foreground px-3 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 disabled:opacity-45`}
              >
                <Icon name="plug" size={12} tone="background" />
                <Text class={`${uiType("xs")} font-medium text-background`}>
                  {busy() ? tr("Connecting…", "正在连接…") : tr("Connect Slack", "连接 Slack")}
                </Text>
              </BaseButton>
              <BaseButton
                testID="preset-slack-copy-manifest"
                onPress={copyManifest}
                class={`${uiHeight(30)} shrink-0 flex-row items-center justify-center gap-1 rounded-lg border-[0.5px] border-hairline px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Icon name={manifestCopied() ? "check" : "copy"} size={12} tone={manifestCopied() ? "success" : "muted-foreground"} />
                <Text class={`${uiType("xs")} ${manifestCopied() ? "text-success" : "text-muted-foreground"}`}>
                  {manifestCopied() ? tr("Copied", "已复制") : tr("Manifest", "Manifest")}
                </Text>
              </BaseButton>
            </View>
          </View>
        </If>
      </If>
    </View>
  );
}

export const slackChannelUiAdapter: ChannelUiAdapter = {
  type: "slack",
  hasSetupBubble(persona, rowCount) {
    return shouldShowSlackSetupBubble(slackStatus(), persona, rowCount);
  },
  renderSetupBubble(props: ChannelSetupBubbleProps) {
    return <SlackSetupBubble {...props} />;
  },
  renderSettingsCard(props: ChannelSettingsCardProps) {
    return <SlackChannelCard personaId={props.personaId} active={props.active} />;
  },
  renderPresetSetup(props: ChannelPresetSetupProps) {
    return <SlackPresetSetup {...props} />;
  },
};
