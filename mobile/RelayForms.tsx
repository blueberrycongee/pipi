import { Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input, OtpInput } from "nsh/base";
import type { MenuButtonItem } from "nsh/base";
import type { JSX } from "nsh";
import { tr } from "../lib/i18n";
import { hapticLight, hapticMedium, hapticSelection, isAccessibilityTextSize } from "../lib/layout";
import type { SavedHost } from "../remote/client";
import type { AuthMode, CloudHost, ServerInfo } from "../remote/cloud";
import { defaultCloudUrl } from "../remote/cloud";
import {
  accountHosts,
  activeConnection,
  checkServer,
  completeSignIn,
  connectedHostName,
  describeCloudError,
  normalizeAddressEntry,
  requestSignInCode,
  retryConnection,
  savedHosts,
  signInWithSecret,
  switchHost,
  updateHostAddresses,
} from "../remote/store";
import { toast } from "../store/app";
import { Segmented } from "../ui/Controls";
import { FIELD_SURFACE, FOCUS_RING, PRESS } from "../ui/styles";
import { BigButton, linkRouteText, Spinner } from "./kit";
import { ActionMenu } from "./ActionMenu";

const MOBILE_FIELD = `min-h-12 w-full rounded-xl px-3.5 py-2.5 text-lg text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`;

/** Other computers available to switch to without leaving the active session. */
export function otherComputers(): { id: string; name: string; target: SavedHost | CloudHost }[] {
  const currentId = activeConnection()?.hostId;
  const saved = savedHosts();
  const cloud = accountHosts();
  const out: { id: string; name: string; target: SavedHost | CloudHost }[] = [];
  const seen = new Set<string>();
  for (const host of cloud) {
    if (host.id === currentId) continue;
    seen.add(host.id);
    const local = saved.find((s) => s.id === host.id);
    const addrs = host.addresses.length ? host.addresses : (local?.addresses ?? []);
    out.push({
      id: host.id,
      name: host.name,
      target: local ? { ...local, name: host.name, addresses: addrs } : host,
    });
  }
  for (const host of saved) {
    if (host.id === currentId || seen.has(host.id)) continue;
    out.push({ id: host.id, name: host.name, target: host });
  }
  return out;
}

export function ComputerSwitcherMenu(props: { children: JSX.Element; onOpenSettings?: () => void }) {
  const actions = (): MenuButtonItem[] => [
    { label: tr("Reconnect Now", "立即重连"), id: "reconnect", icon: "arrow.clockwise" },
    ...otherComputers().map((item) => ({
      label: tr(`Switch to ${item.name}`, `切换到 ${item.name}`),
      id: `switch:${item.id}`,
      icon: "desktopcomputer",
    })),
    ...(props.onOpenSettings ? [{ label: tr("Settings", "设置"), id: "settings", icon: "gearshape" }] : []),
  ];
  const select = (action: string) => {
    if (action === "reconnect") {
      hapticLight();
      retryConnection();
    } else if (action === "settings") {
      hapticLight();
      props.onOpenSettings?.();
    } else if (action.startsWith("switch:")) {
      const id = action.slice("switch:".length);
      const hit = otherComputers().find((item) => item.id === id);
      if (hit) {
        hapticMedium();
        switchHost(hit.target);
      }
    }
  };
  return (
    <ActionMenu
      testID="settings-switch-computer"
      accessibilityLabel={tr("Switch computer", "切换电脑")}
      title={connectedHostName()}
      description={linkRouteText()}
      items={actions()}
      onSelect={select}
      class={`${PRESS} ${FOCUS_RING} active:bg-accent`}
    >
      {props.children}
    </ActionMenu>
  );
}

/**
 * Full-page editor for a paired computer's direct endpoints (LAN IP, Tailscale
 * `100.x.y.z`, MagicDNS `*.ts.net`, or custom `https://…`) hosted inside a
 * native `NavPage` instead of stacking a modal sheet over a pushed page.
 */
export function EditAddressesPage(props: { host: SavedHost; onDone: () => void }) {
  const draft = signal(props.host.addresses.join("\n"));

  const save = () => {
    const rawEntries = draft()
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const entries: string[] = [];
    for (const raw of rawEntries) {
      const normalized = normalizeAddressEntry(raw);
      if (!normalized) {
        toast("error", tr(`Invalid address: ${raw}`, `地址格式无效：${raw}`));
        return;
      }
      entries.push(normalized);
    }
    updateHostAddresses(props.host.id, entries);
    toast("success", tr("Updated", "已更新"));
    props.onDone();
  };

  return (
    <Scroll class="flex-1" contentClass="gap-5 px-5 pb-10 pt-4" keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled">
      <View class="gap-1.5">
        <Text class="text-base font-medium text-foreground">{props.host.name}</Text>
        <Text class="text-sm leading-relaxed text-muted-foreground">
          {tr(
            "One address per line: Tailscale, private IP (WireGuard / ZeroTier / LAN), or custom direct URL.",
            "每行输入一个地址：支持 Tailscale 地址、私有 IP（WireGuard / ZeroTier / 内网）或自定义直连地址。",
          )}
        </Text>
      </View>
      <Input
        testID="edit-address-input"
        multiline
        value={draft()}
        onChange={({ value }) => draft.set(value)}
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={"100.64.0.10\nmy-mac.tailnet.ts.net\n10.8.0.2:47600\nhttps://mac.example.com"}
        accessibilityLabel={tr("Computer addresses", "电脑地址")}
        class={`min-h-32 w-full rounded-xl px-3.5 py-2.5 font-mono text-base text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
      />
      <BigButton testID="edit-address-save" label={tr("Save Addresses", "保存地址")} onPress={save} />
    </Scroll>
  );
}

/**
 * Thumb-friendly mobile sign-in form for Self-Hosted Relay servers: supports
 * auto-probing `/healthz`, 1-step Access Secret sign-in, and Email Code OTP.
 */
export function MobileRelaySignIn(props: { server: string; onDone?: () => void }) {
  const builtIn = defaultCloudUrl();
  const server = signal(props.server || builtIn);
  const mode = signal<AuthMode>("email");
  const info = signal<ServerInfo | undefined>(undefined);
  const checking = signal(false);
  const secret = signal("");
  const email = signal("");
  const step = signal<"email" | "code">("email");
  const code = signal("");
  const busy = signal(false);
  let verifiedUrl = "";
  let modeChosenByUser = false;

  const probe = async () => {
    const target = server().trim();
    if (!target || checking()) return;
    checking.set(true);
    try {
      const result = await checkServer(target);
      info.set(result);
      if (result.ok) {
        if (result.authModes.includes("secret") && !modeChosenByUser) {
          mode.set("secret");
        } else if (!result.authModes.includes("secret")) {
          mode.set("email");
        } else if (!result.authModes.includes("email")) {
          mode.set("secret");
        }
      }
    } finally {
      checking.set(false);
    }
  };

  const submitSecret = async () => {
    if (busy()) return;
    if (!server().trim()) return toast("error", tr("Enter the remote connection server URL.", "请输入远程连接服务器地址。"));
    if (!secret().trim()) return toast("error", tr("Enter the access secret.", "请输入访问密钥。"));
    busy.set(true);
    try {
      await signInWithSecret(server(), secret().trim());
      secret.set("");
      props.onDone?.();
    } catch (error) {
      toast("error", describeCloudError(error));
    } finally {
      busy.set(false);
    }
  };

  const sendCode = async () => {
    if (busy()) return;
    if (!email().trim()) return;
    if (!server().trim()) return toast("error", tr("Enter the server to sign in to.", "请输入要登录的服务器。"));
    busy.set(true);
    try {
      verifiedUrl = await requestSignInCode(server(), email());
      code.set("");
      step.set("code");
    } catch (error) {
      toast("error", describeCloudError(error));
    } finally {
      busy.set(false);
    }
  };

  const verifyCode = async (value: string) => {
    if (busy()) return;
    busy.set(true);
    try {
      await completeSignIn(verifiedUrl, email(), value);
      props.onDone?.();
    } catch (error) {
      code.set("");
      toast("error", describeCloudError(error));
    } finally {
      busy.set(false);
    }
  };

  const statusText = () => {
    const current = info();
    if (!current) return "";
    if (!current.ok) return current.error || tr("Server could not be reached", "无法连接到服务器");
    const modes = current.authModes
      .map((m) => (m === "secret" ? tr("Access Secret", "访问密钥") : tr("Email Code", "邮箱验证码")))
      .join(" · ");
    return tr(`Reachable · ${modes}`, `可连接 · ${modes}`);
  };

  return (
    <View class="w-full gap-4">
      <View class="gap-2">
        <Text class="px-1 text-sm text-muted-foreground">{tr("Remote connection server", "远程连接服务器")}</Text>
        <View class={isAccessibilityTextSize() ? "gap-2" : "flex-row items-center gap-2"}>
          <View class={isAccessibilityTextSize() ? "w-full" : "min-w-0 flex-1"}>
            <Input
              testID="relay-server"
              value={server()}
              onChange={({ value }) => {
                server.set(value);
                info.set(undefined);
                modeChosenByUser = false;
              }}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={tr("https://relay.example.com", "https://relay.example.com")}
              accessibilityLabel={tr("Server", "服务器")}
              class={`${MOBILE_FIELD} font-mono text-base`}
            />
          </View>
          <BaseButton
            testID="relay-check"
            disabled={checking() || !server().trim()}
            onPress={() => {
              hapticLight();
              void probe();
            }}
            accessibilityLabel={tr("Check server", "检查服务器")}
            class={`min-h-12 shrink-0 flex-row items-center justify-center rounded-xl corner-squircle bg-secondary px-3.5 py-2.5 ${PRESS} ${FOCUS_RING} active:bg-secondary/70 disabled:opacity-40`}
          >
            <If when={checking()} else={<Text class="text-base font-medium text-secondary-foreground">{tr("Check", "检测")}</Text>}>
              <Spinner size={16} />
            </If>
          </BaseButton>
        </View>
        <If when={Boolean(statusText())}>
          <Text class={`px-1 text-xs ${info()?.ok ? "text-muted-foreground" : "text-destructive"}`}>{statusText()}</Text>
        </If>
      </View>

      <Segmented
        fullWidth
        large
        value={mode()}
        options={[
          { value: "email" as const, label: tr("Email Code", "邮箱验证码") },
          { value: "secret" as const, label: tr("Access Secret", "访问密钥") },
        ]}
        onChange={(next) => {
          hapticSelection();
          modeChosenByUser = true;
          mode.set(next);
        }}
        label={tr("Sign-in method", "登录方式")}
      />

      <If
        when={mode() === "secret"}
        else={
          <If
            when={step() === "email"}
            else={
              <View class="items-center gap-5 pt-1">
                <Text class="text-center text-md text-muted-foreground">
                  {tr(`Enter the code sent to ${email().trim()}.`, `请输入发送到 ${email().trim()} 的验证码。`)}
                </Text>
                <OtpInput
                  length={6}
                  groups={2}
                  value={code()}
                  disabled={busy()}
                  onChange={({ value }) => code.set(value)}
                  onComplete={({ value }) => void verifyCode(value)}
                  accessibilityLabel={tr("Sign-in code, 6 digits", "登录验证码，6 位数字")}
                  class="flex-row gap-4 disabled:opacity-50"
                  groupClass="flex-row gap-2"
                  cellClass="h-13 w-11 items-center justify-center rounded-lg border border-input bg-muted/60 text-2xl font-medium tabular-nums text-foreground focus:border-ring data-filled:bg-muted"
                  caretClass="h-6 w-0.5 bg-brand"
                />
                <View class="flex-row flex-wrap items-center justify-center gap-3">
                  <BaseButton
                    onPress={() => step.set("email")}
                    disabled={busy()}
                    class={`min-h-11 items-center justify-center rounded-xl px-3 ${PRESS} ${FOCUS_RING} active:bg-accent disabled:opacity-50`}
                  >
                    <Text class="text-base text-muted-foreground">{tr("Use another address", "换一个邮箱")}</Text>
                  </BaseButton>
                  <BaseButton
                    onPress={() => void sendCode()}
                    disabled={busy()}
                    class={`min-h-11 items-center justify-center rounded-xl px-3 ${PRESS} ${FOCUS_RING} active:bg-accent disabled:opacity-50`}
                  >
                    <Text class="text-base text-muted-foreground">{tr("Send again", "重新发送")}</Text>
                  </BaseButton>
                </View>
              </View>
            }
          >
            <View class="gap-3">
              <Input
                testID="relay-email"
                value={email()}
                onChange={({ value }) => email.set(value)}
                onSubmit={() => void sendCode()}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="email"
                returnKeyType="go"
                placeholder="you@example.com"
                accessibilityLabel={tr("Email", "邮箱")}
                class={MOBILE_FIELD}
              />
              <BigButton
                testID="relay-send-code"
                label={busy() ? tr("Sending…", "正在发送…") : tr("Send Code", "发送验证码")}
                disabled={busy() || !email().trim()}
                onPress={() => void sendCode()}
              />
            </View>
          </If>
        }
      >
        <View class="gap-3">
          <Input
            testID="relay-secret"
            value={secret()}
            onChange={({ value }) => secret.set(value)}
            onSubmit={() => void submitSecret()}
            masked
            autoComplete="current-password"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="go"
            placeholder={tr("Access secret (PIPI_CLOUD_SECRET)", "访问密钥（PIPI_CLOUD_SECRET）")}
            accessibilityLabel={tr("Access secret", "访问密钥")}
            class={`${MOBILE_FIELD} font-mono text-base`}
          />
          <BigButton
            testID="relay-secret-submit"
            label={busy() ? tr("Signing in…", "正在登录…") : tr("Sign In with Secret", "使用密钥登录")}
            icon="key"
            disabled={busy() || !server().trim() || !secret().trim()}
            onPress={() => void submitSecret()}
          />
        </View>
      </If>
    </View>
  );
}
