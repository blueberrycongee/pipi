import { cleanup, Clipboard, platform, Scroll, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import type { MenuButtonItem } from "nsh/base";
import type { RuntimeMode } from "../agents/types";
import { runtimeModeText, tr } from "../lib/i18n";
import { hapticLight } from "../lib/layout";
import pkg from "../package.json";
import type { SavedHost } from "../remote/client";
import { configuredCloudEndpoints } from "../remote/cloud";
import { keychainStorageTier } from "../remote/keychain";
import { onPushRegistrationState, pushRegistrationState, syncPushRegistration } from "../remote/push";
import {
  accountHosts,
  activeConnection,
  activeEndpoint,
  cloudAccount,
  connectedHostName,
  forgetHost,
  leaveComputer,
  refreshAccountHosts,
  removeAccountHost,
  retryConnection,
  savedHosts,
  signOutAccount,
} from "../remote/store";
import { changeRuntimeMode, runtimeMode, toast } from "../store/app";
import {
  type Appearance,
  appearance,
  FONT_SIZES,
  type Language,
  language,
  readingSize,
  setAppearance,
  setFontSize,
  setLanguage,
} from "../store/prefs";
import { Segmented, Switch } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { ActionMenu } from "./ActionMenu";
import { attentionAlertsOn, attentionPermission, setAttentionAlerts } from "./attention";
import { hostItems, hostOnline, hostStateText, chooseHost, type HostItem } from "./hosts";
import { ComputerSwitcherMenu } from "./RelayForms";
import { cleanEndpoint, formatHostUrl, Group, linkRouteDiagnosticText, linkRouteText, Row, RowRule } from "./kit";

const APPEARANCES: readonly Appearance[] = ["system", "light", "dark"];
const LANGUAGES: readonly Language[] = ["system", "en", "zh"];
const MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];

const appearanceLabel = (value: Appearance) => (value === "system" ? tr("System", "跟随系统") : value === "light" ? tr("Light", "浅色") : tr("Dark", "深色"));
const languageLabel = (value: Language) => (value === "system" ? tr("System", "跟随系统") : value === "en" ? "English" : "中文");

/** A pushed page's scroller: the page's own colors to every edge, its content inside the safe areas. */
function PageScroll(props: { testID?: string; refreshing?: boolean; onRefresh?: () => void; children?: JSX.Element }) {
  return (
    <Scroll
      testID={props.testID}
      class="flex-1"
      contentClass="gap-7 px-4 pb-10 pt-3"
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      refreshing={props.refreshing}
      onRefresh={props.onRefresh}
    >
      {props.children}
    </Scroll>
  );
}

/** A setting whose control is a few options, all visible, under its name. */
function Choice<T extends string>(props: { title: string; detail?: string; value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void }) {
  return (
    <View class="gap-2.5 px-4 py-3">
      <View class="gap-0.5">
        <Text class="text-lg text-foreground">{props.title}</Text>
        {props.detail ? <Text class="text-sm leading-relaxed text-muted-foreground">{props.detail}</Text> : null}
      </View>
      <Segmented fullWidth large value={props.value} options={props.options} onChange={props.onChange} label={props.title} />
    </View>
  );
}

/** A phone-sized stepper row for the reading text size (>= 44pt targets). */
function TextSizeRow() {
  const size = readingSize;
  const limits = FONT_SIZES.reading;
  return (
    <Row
      title={tr("Text size", "正文字号")}
      detail={tr("Messages and composer", "消息与输入框")}
      stackTrailingAtAccessibility
      trailing={
        <View class="flex-row items-center self-start gap-0.5 rounded-xl bg-card p-0.5">
          <BaseButton
            disabled={size() <= limits.min}
            accessibilityLabel={tr("Decrease body text size", "减小正文字号")}
            onPress={() => {
              hapticLight();
              setFontSize("reading", size() - 1);
            }}
            class={`size-11 items-center justify-center rounded-lg ${PRESS} ${FOCUS_RING} active:bg-accent disabled:opacity-35`}
          >
            <Icon name="minus" size={16} tone="foreground" />
          </BaseButton>
          <Text maxFontSizeMultiplier={1.6} class="min-w-11 px-1.5 text-center text-sm font-medium tabular-nums text-foreground">
            {`${size()} pt`}
          </Text>
          <BaseButton
            disabled={size() >= limits.max}
            accessibilityLabel={tr("Increase body text size", "增大正文字号")}
            onPress={() => {
              hapticLight();
              setFontSize("reading", size() + 1);
            }}
            class={`size-11 items-center justify-center rounded-lg ${PRESS} ${FOCUS_RING} active:bg-accent disabled:opacity-35`}
          >
            <Icon name="plus" size={16} tone="foreground" />
          </BaseButton>
        </View>
      }
    />
  );
}

/** The account's own line: signed in it opens a small menu, signed out it leads to sign-in. */
function AccountRow(props: { onOpenAccount: () => void }) {
  const account = () => cloudAccount();
  const select = (action: string) => {
    if (action === "refresh") void refreshAccountHosts();
    else if (action === "signout") signOutAccount();
  };
  return (
    <If
      when={account()}
      else={
        <Row
          testID="settings-sign-in"
          icon="cloud"
          title={tr("Sign in to unify devices", "登录账户以统一多设备")}
          detail={tr("Find your Super Agents on every phone", "在任何手机上找到你的 Super Agent")}
          trailing={<Icon name="chevronRight" size={15} tone="subtle" />}
          onPress={props.onOpenAccount}
        />
      }
    >
      {(current) => (
        <ActionMenu
          testID="settings-account"
          accessibilityLabel={current().email}
          title={current().email}
          items={[
            { label: tr("Refresh devices", "刷新设备"), id: "refresh", icon: "arrow.clockwise" },
            { label: tr("Sign out", "退出登录"), id: "signout", icon: "rectangle.portrait.and.arrow.right", destructive: true },
          ]}
          onSelect={select}
          class={`${PRESS} ${FOCUS_RING} active:bg-accent`}
        >
          <Row
            icon="cloud"
            title={current().email}
            detail={tr("Signed in · Syncing your Super Agents", "已登录 · 跨设备同步中")}
            trailing={<Icon name="chevronRight" size={15} tone="subtle" />}
          />
        </ActionMenu>
      )}
    </If>
  );
}

/** The computers at a glance, in one line; the page behind it holds them all. */
function ComputersRow(props: { onOpenComputers: () => void }) {
  const detail = () => {
    const computers = hostItems();
    if (computers.length === 0) return tr("No computers yet", "还没有电脑");
    if (computers.length > 1) return tr(`${computers.length} computers connected`, `已连接 ${computers.length} 台电脑`);
    const only = computers[0];
    return `${only.name} · ${hostStateText(only)}`;
  };
  return (
    <Row
      testID="settings-computers"
      icon="laptop"
      iconTone="foreground"
      title={tr("My computers", "我的电脑")}
      detail={detail()}
      trailing={<Icon name="chevronRight" size={15} tone="subtle" />}
      onPress={props.onOpenComputers}
    />
  );
}

/**
 * The phone's settings, at a glance: account and computers, notifications and
 * permissions, how it looks — and one door to the diagnostics an insider needs.
 * Nothing below this page says endpoint, route, keychain or daemon.
 */
export function MobileSettings(props: { onOpenComputers: () => void; onOpenDiagnostics: () => void; onOpenAccount: () => void }) {
  return (
    <PageScroll testID="mobile-settings">
      <Group title={tr("Account & Devices", "账户与设备")}>
        <AccountRow onOpenAccount={props.onOpenAccount} />
        <RowRule />
        <ComputersRow onOpenComputers={props.onOpenComputers} />
      </Group>

      <Group title={tr("Notifications & Permissions", "通知与权限")}>
        <Row
          testID="settings-alerts"
          icon="message"
          title={tr("Session alerts", "会话提醒")}
          detail={
            attentionPermission() === "denied"
              ? tr("Notifications are off in the system settings", "系统已关闭通知，请在系统设置中允许 pipi")
              : attentionAlertsOn()
                ? tr("On — a banner while pipi is away", "开启 — pipi 在后台时以横幅提醒")
                : tr("A banner when a Super Agent needs you", "Super Agent 需要你时以横幅提醒")
          }
          onPress={() => void setAttentionAlerts(!attentionAlertsOn())}
          trailing={<Switch checked={attentionAlertsOn()} onChange={(on) => void setAttentionAlerts(on)} label={tr("Session alerts", "会话提醒")} />}
        />
        <RowRule />
        <Choice
          title={tr("Permissions", "执行权限")}
          detail={runtimeModeText(runtimeMode()).hint}
          value={runtimeMode()}
          options={MODES.map((mode) => ({ value: mode, label: runtimeModeText(mode).short }))}
          onChange={(mode) => void changeRuntimeMode(mode)}
        />
      </Group>

      <Group title={tr("Display", "显示")}>
        <Choice
          title={tr("Appearance", "外观")}
          value={appearance()}
          options={APPEARANCES.map((value) => ({ value, label: appearanceLabel(value) }))}
          onChange={setAppearance}
        />
        <RowRule />
        <Choice
          title={tr("Language", "语言")}
          value={language()}
          options={LANGUAGES.map((value) => ({ value, label: languageLabel(value) }))}
          onChange={setLanguage}
        />
        <RowRule />
        <TextSizeRow />
      </Group>

      <Group>
        <Row
          testID="settings-diagnostics"
          icon="gear"
          title={tr("Advanced & Diagnostics", "高级与诊断")}
          trailing={<Icon name="chevronRight" size={15} tone="subtle" />}
          onPress={props.onOpenDiagnostics}
        />
      </Group>

      <Text class="text-center text-xs text-subtle">{`pipi ${pkg.version}`}</Text>
    </PageScroll>
  );
}

/** One computer's menu: its addresses, or the way to forget it. */
function computerActions(item: HostItem): MenuButtonItem[] {
  return [
    ...(item.saved ? [
      { label: tr("Edit addresses", "编辑地址"), id: "edit-addresses", icon: "pencil" },
      { label: tr("Forget this computer", "忘记这台电脑"), id: "forget", icon: "trash", destructive: true },
    ] : []),
    ...(item.account && !item.saved ? [{ label: tr("Remove from account", "从账号移除"), id: "remove", icon: "trash", destructive: true }] : []),
  ];
}

async function selectComputerAction(item: HostItem, action: string, onEditAddresses: (host: SavedHost) => void) {
  if (action === "edit-addresses" && item.saved) onEditAddresses(item.saved);
  else if (action === "forget") await forgetHost(item.id);
  else if (action === "remove") {
    await removeAccountHost(item.id).catch((error: unknown) => toast("error", error instanceof Error ? error.message : String(error)));
  }
}

/** The second-level page: every computer the phone can reach, one press from being the one in hand. */
export function ComputersPage(props: { onOpenPair: () => void; onEditAddresses: (host: SavedHost) => void }) {
  const computers = () => hostItems();
  const refreshing = signal(false);
  const refresh = async () => {
    if (!cloudAccount() || refreshing()) return;
    refreshing.set(true);
    try {
      await refreshAccountHosts();
    } finally {
      refreshing.set(false);
    }
  };
  return (
    <View class="flex-1 bg-background">
      <PageScroll
        testID="mobile-computers"
        refreshing={refreshing()}
        onRefresh={platform.os === "ios" && cloudAccount() ? refresh : undefined}
      >
        <If
          when={computers().length > 0}
          else={
            <Text class="px-1 py-6 text-center text-sm text-muted-foreground">
              {tr("No computers yet. Add the one running pipi.", "还没有电脑。添加那台运行 pipi 的电脑。")}
            </Text>
          }
        >
          <Group>
            <Each of={computers()} key={(item) => item.id}>
              {(item, index) => (
                <View>
                  {index() > 0 ? <RowRule /> : null}
                  <Row
                    testID={`computer-name-${item().name}`}
                    icon="laptop"
                    iconTone={hostOnline(item()) ? "foreground" : "subtle"}
                    title={item().name}
                    detail={hostStateText(item())}
                    detailTone={hostOnline(item()) ? "strong" : "muted"}
                    onPress={() => {
                      // Another computer becomes the one in hand; pressing this one changes nothing.
                      if (item().id === activeConnection()?.hostId) return;
                      chooseHost(item());
                    }}
                    trailing={
                      <ActionMenu
                        testID={`computer-more-${item().name}`}
                        accessibilityLabel={tr(`More for ${item().name}`, `${item().name} 的更多操作`)}
                        title={item().name}
                        items={computerActions(item())}
                        onSelect={(id) => void selectComputerAction(item(), id, props.onEditAddresses)}
                        class={`size-11 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:bg-accent`}
                      >
                        <Icon name="more" size={18} tone="muted-foreground" />
                      </ActionMenu>
                    }
                  />
                </View>
              )}
            </Each>
          </Group>
        </If>
        <View class="pt-1">
          <BigAddComputer onPress={props.onOpenPair} />
        </View>
      </PageScroll>
    </View>
  );
}

/** The one action the computers page offers. */
function BigAddComputer(props: { onPress: () => void }) {
  return (
    <BaseButton
      testID="computers-add"
      onPress={() => {
        hapticLight();
        props.onPress();
      }}
      class={`h-12 w-full flex-row items-center justify-center gap-2 rounded-xl corner-squircle bg-primary px-4 ${PRESS} ${FOCUS_RING} active:bg-primary/85`}
    >
      <Icon name="plus" size={18} tone="brand-foreground" />
      <Text class="text-lg font-medium text-primary-foreground">{tr("Add a Computer", "添加电脑")}</Text>
    </BaseButton>
  );
}

/**
 * Everything an insider needs when something is wrong: the route, the endpoint,
 * the remote service, the secret store and push — kept off the settings page
 * people use every day.
 */
export function DiagnosticsPage(props: { onEditAddresses: (host: SavedHost) => void; onOpenSettings: () => void }) {
  const pushDiag = signal(pushRegistrationState());
  cleanup(onPushRegistrationState((next) => pushDiag.set(next)));

  const currentSavedHost = (): SavedHost | undefined => {
    const id = activeConnection()?.hostId;
    return id ? savedHosts().find((host) => host.id === id) : undefined;
  };
  const hasOtherComputers = () => {
    const id = activeConnection()?.hostId;
    return savedHosts().some((host) => host.id !== id) || accountHosts().some((host) => host.id !== id);
  };
  const keychainTierLabel = () =>
    keychainStorageTier() === "keychain" ? tr("iOS Keychain", "iOS 钥匙串") : tr("Fallback secret storage", "降级安全存储");
  const pushStateLabel = () => {
    const state = pushDiag();
    if (state.name === "registered") return tr("Push notifications are on", "推送已开启");
    if (state.name === "registering") return tr("Turning on…", "正在开启…");
    if (state.name === "failed") return tr("Push registration failed — tap retry", "推送注册失败，轻点重试");
    if (state.name === "unavailable") return tr("Push notifications unavailable", "推送不可用");
    return tr("Push notifications are off", "推送未开启");
  };
  const relayDiagnostics = () => {
    const account = cloudAccount();
    if (!account) return tr("Remote connection is not signed in", "远程连接未登录");
    const endpoints = configuredCloudEndpoints();
    const regions =
      endpoints.length > 1
        ? tr(`${endpoints.length} remote endpoints configured`, `已配置 ${endpoints.length} 个远程节点`)
        : tr("single remote endpoint", "单个远程节点");
    const hosts =
      accountHosts().length > 0
        ? tr(`${accountHosts().length} computers available`, `可用电脑 ${accountHosts().length} 台`)
        : tr("no computers listed yet", "尚未列出电脑");
    return `${formatHostUrl(account.url)} · ${regions} · ${hosts}`;
  };
  const diagnosticSummary = () =>
    [
      `pipi ${pkg.version}`,
      `host: ${connectedHostName()}`,
      `route: ${linkRouteDiagnosticText()}`,
      `endpoint: ${activeEndpoint() ? cleanEndpoint(activeEndpoint()!) : "none"}`,
      `relay: ${relayDiagnostics()}`,
      `keychain: ${keychainStorageTier()}`,
      `push: ${pushStateLabel()}`,
    ].join("\n");
  const copyDiagnostics = async () => {
    await Clipboard.writeText(diagnosticSummary());
    toast("success", tr("Copied", "已复制"));
  };
  const retryPushRegistration = () => {
    const account = cloudAccount();
    if (!account) return;
    void syncPushRegistration(account, savedHosts(), { force: true });
  };

  return (
    <PageScroll testID="mobile-diagnostics">
      <Group title={tr("Connection", "连接")}>
        <Row icon="laptop" iconTone="foreground" title={connectedHostName()} detail={linkRouteText()} />
        <If when={Boolean(activeEndpoint())}>
          <RowRule />
          <Row icon="globe" title={tr("Active endpoint", "当前端点")} detail={cleanEndpoint(activeEndpoint()!)} />
        </If>
        <RowRule />
        <Row
          testID="settings-reconnect"
          icon="refresh"
          title={tr("Reconnect now", "立即重连")}
          detail={tr("Verify or re-dial the fastest route", "检测连接或重新选择最快线路")}
          onPress={() => {
            hapticLight();
            retryConnection();
          }}
        />
        <If when={Boolean(currentSavedHost())}>
          <RowRule />
          <Row
            testID="settings-edit-addresses"
            icon="pencil"
            title={tr("Edit addresses", "编辑地址")}
            detail={tr("Add the computer's network addresses", "添加电脑的网络地址")}
            trailing={<Icon name="chevronRight" size={15} tone="subtle" />}
            onPress={() => {
              const host = currentSavedHost();
              if (host) props.onEditAddresses(host);
            }}
          />
        </If>
        <If when={hasOtherComputers()}>
          <RowRule />
          <ComputerSwitcherMenu onOpenSettings={props.onOpenSettings}>
            <Row
              icon="shuffle"
              title={tr("Switch computer", "切换电脑")}
              detail={tr("Connect to another computer without disconnecting first", "无需先断开，直接切换到其他电脑")}
              trailing={<Icon name="chevronRight" size={15} tone="subtle" />}
            />
          </ComputerSwitcherMenu>
        </If>
        <RowRule />
        <Row
          testID="settings-disconnect"
          icon="signOut"
          title={tr("Disconnect", "断开连接")}
          detail={tr("Return to the computer list", "返回电脑列表")}
          onPress={() => {
            void AlertDialog.show({
              title: tr(`Disconnect from ${connectedHostName()}?`, `断开与 ${connectedHostName()} 的连接？`),
              description: tr("Your Super Agents keep running on the computer, and you can reconnect anytime.", "Super Agent 会继续在电脑上运行，你可以随时重新连接。"),
              actions: [
                { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
                { label: tr("Disconnect", "断开连接"), role: "destructive", id: "disconnect" },
              ],
            }).then(({ action }) => {
              if (action === "disconnect") leaveComputer();
            });
          }}
        />
      </Group>

      <Group title={tr("Connection diagnostics", "连接诊断")}>
        <Row icon="wifi" title={tr("Route", "连接路由")} detail={linkRouteDiagnosticText()} />
        <RowRule />
        <Row icon="cloud" title={tr("Remote connection", "远程连接")} detail={relayDiagnostics()} />
        <RowRule />
        <Row icon="shieldLock" title={tr("Secret storage", "密钥存储")} detail={keychainTierLabel()} />
        <RowRule />
        <Row
          testID="settings-push-state"
          icon="message"
          title={tr("Push notifications", "推送通知")}
          detail={pushStateLabel()}
          trailing={
            <BaseButton
              accessibilityLabel={tr("Register push again", "重新注册推送")}
              onPress={retryPushRegistration}
              class={`size-11 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:bg-accent`}
            >
              <Icon name="refresh" size={17} tone="muted-foreground" />
            </BaseButton>
          }
        />
        <RowRule />
        <Row
          testID="settings-copy-diagnostics"
          icon="copy"
          title={tr("Copy diagnostics", "复制诊断摘要")}
          detail={tr("Connection, remote service, secret store, and push state — never secrets", "连接、远程服务、密钥层级与推送状态，不包含任何密钥")}
          onPress={() => void copyDiagnostics()}
        />
      </Group>
    </PageScroll>
  );
}
