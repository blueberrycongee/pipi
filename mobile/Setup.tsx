import { cleanup, Clipboard, computed, effect, safeArea, Scroll, signal, untracked, View, Text } from "nsh";
import { createNavStack, Input, NavPage, NavStack } from "nsh/base";
import type { MenuButtonItem } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { relativeTime } from "../lib/format";
import { activeLanguage, tr } from "../lib/i18n";
import { isAccessibilityTextSize } from "../lib/layout";
import { Pip } from "../mascot/Pip";
import type { Route, SavedHost } from "../remote/client";
import type { CloudHost } from "../remote/cloud";
import {
  accountHosts,
  activeConnection,
  activeHostAddresses,
  activeSavedHost,
  cloudAccount,
  connectAccountHost,
  connectedHostName,
  connectSaved,
  describeFailure,
  forgetHost,
  isEnteringSession,
  isRedeemingInvite,
  lastCloudUrl,
  leaveComputer,
  linkState,
  pairManually,
  pairWithLink,
  removeAccountHost,
  retryConnection,
  savedHosts,
  sessionEnterFailure,
} from "../remote/store";
import { toast } from "../store/app";
import { Icon } from "../ui/Icon";
import { enterStagger } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, PRESS } from "../ui/styles";
import { spacedCode } from "../views/Devices";
import { ActionMenu } from "./ActionMenu";
import {
  BigButton,
  Group,
  inferAddressRoutes,
  openTailscaleApp,
  PageBar,
  Row,
  RowRule,
  Screen,
  shouldShowTailscaleReconnectHint,
  TAILSCALE_RECONNECT_HINT_MS,
} from "./kit";
import { EditAddressesPage, MobileRelaySignIn } from "./RelayForms";
import { probeScanner, scanPairingLink, scannerAvailable } from "./scanner";

/**
 * Before there is a computer to drive: finding it with a QR code, a pairing
 * link, or an account. Uses `nsh/base`'s native `NavStack` + `NavPage` for
 * platform-native transitions, headers, swipe-back, and predictive back.
 */

type SetupRoute = "home" | "pair" | "account" | { page: "edit-addresses"; host: SavedHost };

/** A computer this phone can try: one it is paired with, one on the account, or both. */
interface Computer {
  id: string;
  name: string;
  /** On the account: whether it is connected to the relay now. Not on it: unknown until tried. */
  online?: boolean;
  paired: boolean;
  saved?: SavedHost;
  account?: CloudHost;
  addresses: string[];
  routes: Route[];
  lastConnectedAt?: number;
}

const computers = computed<Computer[]>(() => {
  const saved = savedHosts();
  const listed = accountHosts();
  const out: Computer[] = listed.map((host) => {
    const local = saved.find((entry) => entry.id === host.id);
    const addresses = host.addresses.length ? host.addresses : (local?.addresses ?? []);
    return {
      id: host.id,
      name: host.name,
      online: host.online,
      paired: Boolean(local),
      saved: local,
      account: host,
      addresses,
      routes: inferAddressRoutes(addresses, true),
      lastConnectedAt: local?.lastConnectedAt,
    };
  });
  for (const host of saved) {
    if (!listed.some((entry) => entry.id === host.id)) {
      out.push({
        id: host.id,
        name: host.name,
        paired: true,
        saved: host,
        addresses: host.addresses,
        routes: inferAddressRoutes(host.addresses, false),
        lastConnectedAt: host.lastConnectedAt,
      });
    }
  }
  return out;
});

function computerDetail(computer: Computer) {
  if (computer.online === true) {
    return computer.paired ? tr("Online", "在线") : tr("Online · confirm on the computer to connect", "在线 · 待电脑确认");
  }
  if (computer.online === false) return tr("Offline", "离线");
  if (computer.lastConnectedAt) {
    const ago = relativeTime(computer.lastConnectedAt, Date.now(), activeLanguage());
    return tr(`Last connected ${ago} ago`, `${ago}前连接`);
  }
  return computer.paired ? tr("Paired", "已配对") : tr("Available", "可用");
}

function connect(computer: Computer) {
  if (computer.account) connectAccountHost(computer.account);
  else connectSaved(computer.id);
}

function computerActions(computer: Computer): MenuButtonItem[] {
  return [
    ...(computer.saved ? [
      { label: tr("Edit Addresses", "编辑地址"), id: "edit-addresses", icon: "pencil" },
      { label: tr("Forget This Computer", "忘记这台电脑"), id: "forget", icon: "trash", destructive: true },
    ] : []),
    ...(computer.account ? [{ label: tr("Remove from Account", "从账号移除"), id: "remove", icon: "trash", destructive: true }] : []),
  ];
}

async function selectComputerAction(computer: Computer, action: string, onEditAddresses: (host: SavedHost) => void) {
  if (action === "edit-addresses" && computer.saved) onEditAddresses(computer.saved);
  else if (action === "forget") forgetHost(computer.id);
  else if (action === "remove") {
    try {
      await removeAccountHost(computer.id);
    } catch (error) {
      toast("error", error instanceof Error ? error.message : String(error));
    }
  }
}

/**
 * The first page: Pip, one line about what pipi is for, the computers already
 * known — and one way in. Everything else is a quiet text button under it.
 */
function SetupHome(props: {
  onOpenPair: () => void;
  onOpenAccount: () => void;
  onEditAddresses: (host: SavedHost) => void;
}) {
  effect(() => {
    void probeScanner();
  });
  const empty = () => computers().length === 0;
  /** Only a scanner that has answered yes may take the press straight to its camera. */
  const scanReady = () => scannerAvailable() === true;
  const primaryLabel = () =>
    scanReady() ? tr("Scan Computer QR Code", "扫描电脑二维码") : tr("Pair with a Computer", "配对电脑");
  const primary = () => {
    if (scanReady()) {
      void scanPairingLink();
      return;
    }
    props.onOpenPair();
  };
  return (
    <Scroll
      class="flex-1"
      contentClass="grow px-5 pb-10"
      style={{
        paddingTop: safeArea().top,
        paddingBottom: safeArea().bottom,
        paddingLeft: safeArea().left,
        paddingRight: safeArea().right,
      }}
      keyboardShouldPersistTaps="handled"
    >
      <View class={isAccessibilityTextSize() ? "items-center gap-3 pb-4 pt-4" : "items-center gap-4 pb-10 pt-24"} style={enterStagger(0)}>
        <Pip size={isAccessibilityTextSize() ? 56 : 84} mood="idle" />
        <View class="items-center gap-2">
          <Text maxFontSizeMultiplier={1.8} class="text-center text-3xl font-semibold tracking-tight text-foreground" role="header">
            pipi
          </Text>
          <Text maxFontSizeMultiplier={1.8} class="max-w-72 text-center text-base leading-relaxed text-muted-foreground">
            {tr("Talk to your Super Agents from anywhere.", "随时随地与你的 Super Agent 对话。")}
          </Text>
        </View>
      </View>

      <View class="gap-7" style={enterStagger(1)}>
        <If when={!empty()}>
          <Group title={tr("Computers", "电脑")}>
            <Each of={computers()} key={(computer) => computer.id}>
              {(computer, index) => (
                <View>
                  {index() > 0 ? <RowRule /> : null}
                  <Row
                    testID={`computer-name-${computer().name}`}
                    icon="laptop"
                    iconTone={computer().online === false && !computer().paired ? "subtle" : "foreground"}
                    title={computer().name}
                    detail={computerDetail(computer())}
                    detailTone={computer().online ? "strong" : "muted"}
                    onPress={() => connect(computer())}
                    trailing={
                      <ActionMenu
                        title={computer().name}
                        accessibilityLabel={tr(`More for ${computer().name}`, `${computer().name} 的更多操作`)}
                        items={computerActions(computer())}
                        onSelect={(id) => void selectComputerAction(computer(), id, props.onEditAddresses)}
                        class={`size-11 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:bg-accent`}
                      >
                        <Icon name="more" size={20} tone="muted-foreground" />
                      </ActionMenu>
                    }
                  />
                </View>
              )}
            </Each>
          </Group>
        </If>

        <View class="gap-1">
          <BigButton testID="setup-pair" label={primaryLabel()} icon="qr" onPress={primary} />
          <View class="h-1" />
          <BigButton
            testID="setup-signin"
            label={tr("Sign in with Account", "登录统一账户")}
            variant="ghost"
            onPress={props.onOpenAccount}
          />
          <BigButton
            testID="setup-manual"
            label={tr("Enter link or address manually", "手动输入或粘贴配对链接")}
            variant="ghost"
            onPress={props.onOpenPair}
          />
        </View>
      </View>
    </Scroll>
  );
}

/** A phone-sized text field: >=48pt tall, reading size, full width. */
const FIELD = `min-h-12 w-full rounded-xl px-3.5 py-2.5 text-lg text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`;

/** The pairing page: one quiet line about where the code lives, then scan, paste, or type. */
export function PairPage(props: { onDone: () => void }) {
  effect(() => {
    void probeScanner();
  });
  const address = signal("");
  const code = signal("");

  const isLink = () => /^(pipi:\/\/|https:\/\/[^\s]+\/pair(?:\/|\?))/i.test(address().trim());
  const canSubmit = () => isLink() || (Boolean(address().trim()) && Boolean(code().trim()));

  const submit = () => {
    const problem = pairManually(address(), code());
    if (problem) toast("error", problem);
    else props.onDone();
  };

  const pasteLink = async () => {
    let raw = "";
    try {
      raw = (await Clipboard.readText()) ?? "";
    } catch {
      toast("info", tr("Clipboard access was denied. Paste the link into the address field below.", "未获得剪贴板权限，请直接粘贴到下方地址栏。"));
      return;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      toast("info", tr("Clipboard empty", "剪贴板为空"));
      return;
    }
    if (/^(pipi:\/\/|https:\/\/[^\s]+\/pair(?:\/|\?))/i.test(trimmed)) {
      if (pairWithLink(trimmed)) {
        props.onDone();
      } else {
        toast("error", tr("That pairing link is not valid. Copy a fresh one from your computer.", "配对链接无效，请从电脑重新复制。"));
      }
      return;
    }
    address.set(trimmed);
    toast("info", tr("Pasted", "已粘贴"));
  };

  return (
    <Scroll class="flex-1" contentClass="gap-5 px-5 pb-8 pt-2" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
      <Text class="px-1 text-sm leading-relaxed text-muted-foreground">
        {tr(
          "Open pipi on your computer → Settings → Devices to get a code or link.",
          "在电脑端 pipi「设置 → 设备」获取二维码或配对链接。",
        )}
      </Text>

      <If when={scannerAvailable() !== false}>
        <BigButton
          testID="pair-scan"
          variant="secondary"
          icon="qr"
          label={tr("Scan QR Code", "扫描二维码")}
          onPress={() => {
            void scanPairingLink().then((paired) => {
              if (paired) props.onDone();
            });
          }}
        />
      </If>

      <BigButton
        testID="pair-paste"
        variant="secondary"
        icon="copy"
        label={tr("Paste Pairing Link", "粘贴配对链接")}
        onPress={() => void pasteLink()}
      />

      <View class="gap-3">
        <Text class="px-1 text-sm text-muted-foreground">{tr("Or enter what the computer shows", "或手动输入电脑上显示的内容")}</Text>
        <Input
          testID="pair-address"
          value={address()}
          onChange={({ value }) => address.set(value)}
          onSubmit={() => {
            if (isLink()) submit();
          }}
          keyboardType="url"
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType={isLink() ? "go" : "next"}
          placeholder={tr("192.168.1.5, 100.x.y.z, *.ts.net, https://, or pipi://", "192.168.1.5、100.x.y.z、*.ts.net、https:// 或配对链接")}
          accessibilityLabel={tr("Computer address", "电脑地址")}
          class={`${FIELD} font-mono text-base`}
        />
        <If when={!isLink()}>
          <Input
            testID="pair-code"
            value={code()}
            onChange={({ value }) => code.set(value)}
            onSubmit={submit}
            autoCapitalize="characters"
            autoCorrect={false}
            returnKeyType="go"
            placeholder={tr("Code, like 7K2Q-9XM4-TB1R", "配对码，例如 7K2Q-9XM4-TB1R")}
            accessibilityLabel={tr("Pairing code", "配对码")}
            class={`${FIELD} font-mono`}
          />
        </If>
        <BigButton testID="pair-connect" label={tr("Connect", "连接")} disabled={!canSubmit()} onPress={submit} />
      </View>
    </Scroll>
  );
}

/** The account's sign-in, the same form on Setup and in Settings. */
export function AccountPage(props: { onDone: () => void }) {
  return (
    <Scroll testID="mobile-account" class="flex-1" contentClass="px-5 pb-8 pt-3" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
      <MobileRelaySignIn server={lastCloudUrl()} onDone={props.onDone} />
    </Scroll>
  );
}

/** Codes a second try cannot mend: the way on is back, to pair or sign in again. */
const NO_RETRY = new Set(["auth_failed", "unknown_device", "not_found", "unauthorized", "not_allowed", "version"]);

/**
 * The screen between pressing a computer and landing in its conversation:
 * dialing it, waiting for the computer's user to compare the code and click
 * Allow, or explaining why it did not work with the next step.
 */
function Connecting() {
  const state = linkState;
  const now = signal(Date.now());
  const editingAddresses = signal(false);

  // One-shot timer so reconnecting beyond the patience threshold surfaces Tailscale guidance without polling.
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  const clearHintTimer = () => {
    if (hintTimer !== undefined) {
      clearTimeout(hintTimer);
      hintTimer = undefined;
    }
  };
  effect(() => {
    const current = state();
    untracked(() => {
      clearHintTimer();
      now.set(Date.now());
      if (current.name !== "reconnecting") return;
      const remaining = Math.max(0, current.since + TAILSCALE_RECONNECT_HINT_MS - Date.now());
      if (remaining === 0) return;
      hintTimer = setTimeout(() => {
        hintTimer = undefined;
        now.set(Date.now());
      }, remaining);
    });
  });
  cleanup(clearHintTimer);

  const failure = () => {
    const current = state();
    if (current.name === "failed") return { title: tr("Could not connect", "无法连接"), detail: describeFailure(current.code), retry: !NO_RETRY.has(current.code) };
    const entering = sessionEnterFailure();
    if (entering) return { title: tr("Could not open the session", "无法打开会话"), detail: entering, retry: true };
    return undefined;
  };
  const approval = () => {
    const current = state();
    return current.name === "approval" ? current.sas : undefined;
  };
  const showTailscaleHint = () =>
    shouldShowTailscaleReconnectHint({
      state: state(),
      addresses: activeHostAddresses(),
      now: now(),
    });
  const dialHint = () => {
    if (isRedeemingInvite()) return tr("Preparing the remote connection…", "正在准备远程连接…");
    if (isEnteringSession()) return tr("Opening your Super Agents…", "正在打开你的 Super Agent…");
    if (cloudAccount()) return tr("Trying local and remote connections…", "正在尝试本地与远程连接…");
    return tr("Looking for the computer…", "正在寻找电脑…");
  };
  return (
    <If
      when={editingAddresses() ? activeSavedHost() : undefined}
      else={
        <Screen avoidKeyboard>
          <Scroll class="flex-1" contentClass="grow items-center justify-center gap-7 px-8 py-10" keyboardShouldPersistTaps="handled">
            <If
              when={failure()}
              else={
                <If
                  when={approval()}
                  else={
                    <View class="items-center gap-5">
                      <Pip size={88} mood="think" />
                      <View class="items-center gap-2">
                        <Text class="text-center text-2xl font-semibold tracking-tight text-foreground" role="header">
                          {isEnteringSession()
                            ? tr(`Opening ${connectedHostName()}…`, `正在打开 ${connectedHostName()}…`)
                            : tr(`Connecting to ${connectedHostName()}…`, `正在连接 ${connectedHostName()}…`)}
                        </Text>
                        <Text class="max-w-72 text-center text-sm leading-relaxed text-muted-foreground">{dialHint()}</Text>
                      </View>
                    </View>
                  }
                >
                  {(sas) => (
                    <View class="items-center gap-6">
                      <Icon name="laptop" size={40} tone="foreground" />
                      <View class="items-center gap-2">
                        <Text class="text-center text-2xl font-semibold tracking-tight text-foreground" role="header">
                          {tr("Confirm on your computer", "请在电脑上确认")}
                        </Text>
                        <Text class="max-w-72 text-center text-lg leading-relaxed text-muted-foreground">
                          {tr(
                            `pipi on ${connectedHostName()} is asking to let this phone in. Allow it there if it shows this code:`,
                            `${connectedHostName()} 上的 pipi 正在询问是否允许这台手机连接。若那里显示相同的验证码，请选择「允许」：`,
                          )}
                        </Text>
                      </View>
                      <View class="rounded-2xl bg-sunken px-8 py-4">
                        <Text testID="approval-code" class="font-mono text-3xl font-semibold tabular-nums tracking-wide text-foreground">
                          {spacedCode(sas())}
                        </Text>
                      </View>
                    </View>
                  )}
                </If>
              }
            >
              {(problem) => (
                <View class="items-center gap-6">
                  <Pip size={88} mood="error" />
                  <View class="items-center gap-2">
                    <Text class="text-center text-2xl font-semibold tracking-tight text-foreground" role="header">
                      {problem().title}
                    </Text>
                    <Text class="max-w-80 text-center text-lg leading-relaxed text-muted-foreground">{problem().detail}</Text>
                  </View>
                </View>
              )}
            </If>
            <If when={showTailscaleHint()}>
              <View testID="tailscale-reconnect-hint" class="w-full max-w-80 gap-3 rounded-2xl corner-squircle bg-muted/60 px-4 py-3.5">
                <Text class="text-center text-sm leading-relaxed text-foreground">
                  {tr(
                    "Away from Wi-Fi? Make sure Tailscale or your private network is turned on on this phone.",
                    "离开局域网？请确认手机已开启 Tailscale 或私有网络。",
                  )}
                </Text>
                <View class="gap-2">
                  <BigButton
                    testID="connect-open-tailscale"
                    label={tr("Open Tailscale", "打开 Tailscale")}
                    variant="secondary"
                    icon="external"
                    onPress={() => void openTailscaleApp()}
                  />
                  <If when={Boolean(activeSavedHost())}>
                    <BigButton
                      testID="connect-edit-addresses"
                      label={tr("Edit Custom Address", "编辑自定义地址")}
                      variant="ghost"
                      icon="pencil"
                      onPress={() => editingAddresses.set(true)}
                    />
                  </If>
                </View>
              </View>
            </If>
            <View class="w-full max-w-80 gap-3">
              <If when={failure()?.retry}>
                <BigButton testID="connect-retry" label={tr("Try Again", "重试")} icon="refresh" onPress={retryConnection} />
              </If>
              <BigButton testID="connect-cancel" label={failure() ? tr("Back", "返回") : tr("Cancel", "取消")} variant="secondary" onPress={leaveComputer} />
            </View>
          </Scroll>
        </Screen>
      }
    >
      {(host) => (
        <Screen avoidKeyboard>
          <PageBar title={tr("Edit Addresses", "编辑地址")} backTestID="connect-edit-back" onBack={() => editingAddresses.set(false)} />
          <EditAddressesPage host={host()} onDone={() => editingAddresses.set(false)} />
        </Screen>
      )}
    </If>
  );
}

/** Everything before the session: the computers, pairing, the account, and the way in. */
export function Setup() {
  const stack = createNavStack<SetupRoute>(["home"]);

  // Android back button cancels an in-flight connection; NavStack handles pushed pages natively.
  const offBack = BackHandler.on("press", () => {
    if (untracked(activeConnection) || untracked(isRedeemingInvite)) {
      leaveComputer();
      return true;
    }
  });
  cleanup(offBack);

  return (
    <View class="flex-1 bg-background">
      <If
        when={Boolean(activeConnection()) || isRedeemingInvite()}
        else={
          <NavStack state={stack} class="flex-1 bg-background">
            {(route) => {
              if (route === "home") {
                return (
                  <NavPage headerVisible={false} class="flex-1 bg-background">
                    <SetupHome
                      onOpenPair={() => stack.push("pair")}
                      onOpenAccount={() => stack.push("account")}
                      onEditAddresses={(host) => stack.push({ page: "edit-addresses", host })}
                    />
                  </NavPage>
                );
              }
              if (route === "pair") {
                return (
                  <NavPage
                    title={tr("Pair with a Computer", "配对电脑")}
                    headerShadowVisible={false}
                    headerClass="bg-background text-foreground"
                    header={<PageBar title={tr("Pair with a Computer", "配对电脑")} backTestID="setup-pair-back" onBack={() => stack.pop()} />}
                    class="flex-1 bg-background"
                  >
                    <View class="flex-1" style={{ paddingBottom: "env(keyboard-inset-height)" }}>
                      <PairPage onDone={() => stack.popToRoot()} />
                    </View>
                  </NavPage>
                );
              }
              if (route === "account") {
                return (
                  <NavPage
                    title={tr("Account", "账户")}
                    headerShadowVisible={false}
                    headerClass="bg-background text-foreground"
                    header={<PageBar title={tr("Account", "账户")} backTestID="setup-account-back" onBack={() => stack.pop()} />}
                    class="flex-1 bg-background"
                  >
                    <View class="flex-1" style={{ paddingBottom: "env(keyboard-inset-height)" }}>
                      <AccountPage onDone={() => stack.popToRoot()} />
                    </View>
                  </NavPage>
                );
              }
              return (
                <NavPage
                  title={tr("Edit Addresses", "编辑地址")}
                  headerShadowVisible={false}
                  headerClass="bg-background text-foreground"
                  header={<PageBar title={tr("Edit Addresses", "编辑地址")} backTestID="setup-edit-back" onBack={() => stack.pop()} />}
                  class="flex-1 bg-background"
                >
                  <View class="flex-1" style={{ paddingBottom: "env(keyboard-inset-height)" }}>
                    <EditAddressesPage host={route.host} onDone={() => stack.pop()} />
                  </View>
                </NavPage>
              );
            }}
          </NavStack>
        }
      >
        <Connecting />
      </If>
    </View>
  );
}
