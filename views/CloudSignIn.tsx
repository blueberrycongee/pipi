import { cleanup, signal, Text, View } from "nsh";
import { Button as BaseButton, Input, OtpInput } from "nsh/base";
import { tr } from "../lib/i18n";
import { type AuthMode, defaultCloudUrl, fetchServerInfo, normalizeCloudUrl, type ServerInfo } from "../remote/cloud";
import { toast } from "../store/app";
import { Button } from "../ui/Button";
import { Segmented } from "../ui/Controls";
import { FIELD_SURFACE, FOCUS_RING, PRESS } from "../ui/styles";

/**
 * Signing in to pipi's cloud or a self-hosted relay: either a single Access
 * Secret (when `onSecretSignIn` is provided and supported) or an email address
 * followed by a six-digit code. Shared by the computer (Settings → Devices) and
 * the phone (`mobile/`): `request`, `complete`, and optional `onSecretSignIn`
 * are each side's own actions, and `describe` puts a refusal in words.
 *
 * A build with no cloud of its own (`BUILT_IN_CLOUD_URL` empty) asks for the
 * server as well; one with a cloud keeps that field behind "Use another server".
 */
export function CloudSignIn(props: {
  /** The server last used, or `""`. */
  server: string;
  request(server: string, email: string): Promise<string>;
  complete(url: string, email: string, code: string): Promise<void>;
  describe(error: unknown): string;
  /** Optional self-hosted Access Secret sign-in handler. */
  onSecretSignIn?: (url: string, secret: string) => Promise<void>;
  /** Phone-sized fields (44pt) instead of the desktop's (32pt). */
  large?: boolean;
  onDone?: () => void;
}) {
  const builtIn = defaultCloudUrl();
  const email = signal("");
  const secret = signal("");
  const server = signal(props.server || builtIn);
  const serverShown = signal(!builtIn || (props.server !== "" && props.server !== builtIn));
  const step = signal<"email" | "code">("email");
  const code = signal("");
  const busy = signal(false);
  const serverInfo = signal<ServerInfo | undefined>(undefined);
  const authMode = signal<AuthMode>("email");
  /** The server the code was asked of: where it is verified. */
  let url = "";
  let modeChosenByUser = false;
  let probedUrl = "";
  let probeSeq = 0;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;

  cleanup(() => clearTimeout(probeTimer));

  const field = () =>
    `w-full rounded-lg px-3 text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE} ${props.large ? "h-11 text-md" : "h-8 text-base"}`;

  const canUseSecret = () => Boolean(props.onSecretSignIn);

  const supportedModes = (): AuthMode[] => {
    if (!canUseSecret()) return ["email"];
    const info = serverInfo();
    return info?.ok ? info.authModes : ["secret", "email"];
  };

  const showModeToggle = () => {
    const modes = supportedModes();
    return modes.includes("secret") && modes.includes("email");
  };

  const probeServer = async (raw: string) => {
    if (!props.onSecretSignIn) return;
    const normalized = normalizeCloudUrl(raw);
    if (!normalized) {
      probedUrl = "";
      serverInfo.set(undefined);
      return;
    }
    if (normalized === probedUrl && serverInfo()?.ok) return;
    const mine = ++probeSeq;
    const info = await fetchServerInfo(normalized);
    if (mine !== probeSeq) return;
    probedUrl = normalized;
    serverInfo.set(info);
    if (!info.ok) return;
    if (info.authModes.includes("secret") && !modeChosenByUser) {
      authMode.set("secret");
      step.set("email");
    } else if (!info.authModes.includes("secret")) {
      authMode.set("email");
    } else if (!info.authModes.includes("email")) {
      authMode.set("secret");
      step.set("email");
    }
  };

  const scheduleProbe = (raw: string) => {
    if (!props.onSecretSignIn) return;
    clearTimeout(probeTimer);
    const normalized = normalizeCloudUrl(raw);
    if (normalized !== probedUrl) {
      modeChosenByUser = false;
      serverInfo.set(undefined);
    }
    if (!normalized) return;
    probeTimer = setTimeout(() => void probeServer(raw), 300);
  };

  if (props.onSecretSignIn && server().trim()) {
    void probeServer(server());
  }

  const send = async () => {
    if (busy()) return;
    if (!email().trim()) return;
    if (!server().trim()) return toast("error", tr("Enter the server to sign in to.", "请输入要登录的服务器。"));
    busy.set(true);
    try {
      url = await props.request(server(), email());
      code.set("");
      step.set("code");
    } catch (error) {
      toast("error", props.describe(error));
    } finally {
      busy.set(false);
    }
  };

  const verify = async (value: string) => {
    if (busy()) return;
    busy.set(true);
    try {
      await props.complete(url, email(), value);
      props.onDone?.();
    } catch (error) {
      code.set("");
      toast("error", props.describe(error));
    } finally {
      busy.set(false);
    }
  };

  const submitSecret = async () => {
    if (busy() || !props.onSecretSignIn) return;
    if (!secret().trim()) return;
    const normalized = normalizeCloudUrl(server());
    if (!normalized) return toast("error", tr("Enter the server to sign in to.", "请输入要登录的服务器。"));
    busy.set(true);
    try {
      await props.onSecretSignIn(normalized, secret().trim());
      secret.set("");
      props.onDone?.();
    } catch (error) {
      toast("error", props.describe(error));
    } finally {
      busy.set(false);
    }
  };

  const link = (label: string, onPress: () => void) => (
    <BaseButton onPress={onPress} disabled={busy()} class={`rounded-md px-1.5 py-1 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent disabled:opacity-50`}>
      <Text class={`${props.large ? "text-base" : "text-sm"} text-muted-foreground`}>{label}</Text>
    </BaseButton>
  );

  const serverField = () => (
    <If when={serverShown()}>
      <Input
        value={server()}
        onChange={({ value }) => {
          server.set(value);
          scheduleProbe(value);
        }}
        onBlur={() => {
          clearTimeout(probeTimer);
          if (server().trim()) void probeServer(server());
        }}
        onSubmit={() => {
          clearTimeout(probeTimer);
          if (authMode() === "secret" && canUseSecret()) {
            if (secret().trim()) void submitSecret();
            else void probeServer(server());
          } else if (email().trim()) {
            void send();
          } else {
            void probeServer(server());
          }
        }}
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={tr("Server, like cloud.example.com", "服务器，例如 cloud.example.com")}
        accessibilityLabel={tr("Server", "服务器")}
        class={`${field()} font-mono ${props.large ? "text-base" : "text-sm"}`}
      />
    </If>
  );

  const onCodeStep = () => !(authMode() === "secret" && canUseSecret()) && step() === "code";

  return (
    <View class={`w-full ${props.large ? "gap-4" : "gap-3"}`}>
      <If
        when={!onCodeStep()}
        else={
          <View class={`items-center ${props.large ? "gap-5" : "gap-4"}`}>
            <Text class={`text-center ${props.large ? "text-md" : "text-sm"} text-muted-foreground`}>
              {tr(`Enter the code sent to ${email().trim()}.`, `请输入发送到 ${email().trim()} 的验证码。`)}
            </Text>
            <OtpInput
              length={6}
              groups={2}
              value={code()}
              disabled={busy()}
              onChange={({ value }) => code.set(value)}
              onComplete={({ value }) => void verify(value)}
              accessibilityLabel={tr("Sign-in code, 6 digits", "登录验证码，6 位数字")}
              class={`flex-row disabled:opacity-50 ${props.large ? "gap-4" : "gap-3"}`}
              groupClass={`flex-row ${props.large ? "gap-2" : "gap-1.5"}`}
              cellClass={`items-center justify-center rounded-lg border border-input bg-muted/60 font-medium tabular-nums text-foreground focus:border-ring data-filled:bg-muted ${
                props.large ? "h-13 w-11 text-2xl" : "h-10 w-8 text-xl"
              }`}
              caretClass={`w-0.5 bg-brand ${props.large ? "h-6" : "h-5"}`}
            />
            <View class="flex-row flex-wrap items-center justify-center gap-2">
              {link(tr("Use another address", "换一个邮箱"), () => step.set("email"))}
              {link(tr("Send again", "重新发送"), () => void send())}
            </View>
          </View>
        }
      >
        <If when={canUseSecret()}>
          {serverField()}
          <If when={showModeToggle()}>
            <Segmented
              value={authMode()}
              options={[
                { value: "secret" as const, label: tr("Access Secret", "访问密钥") },
                { value: "email" as const, label: tr("Email Code", "邮箱验证码") },
              ]}
              onChange={(next) => {
                modeChosenByUser = true;
                authMode.set(next);
                step.set("email");
              }}
              label={tr("Sign-in method", "登录方式")}
              fullWidth
              large={props.large}
            />
          </If>
        </If>
        <If
          when={authMode() === "secret" && canUseSecret()}
          else={
            <>
              <Input
                value={email()}
                onChange={({ value }) => email.set(value)}
                onSubmit={() => void send()}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="email"
                returnKeyType="go"
                placeholder={tr("you@example.com", "you@example.com")}
                accessibilityLabel={tr("Email", "邮箱")}
                class={field()}
              />
              <If when={!canUseSecret()}>{serverField()}</If>
              <Button
                label={busy() ? tr("Sending…", "正在发送…") : tr("Send Code", "发送验证码")}
                variant="primary"
                size="lg"
                disabled={busy() || !email().trim()}
                onPress={() => void send()}
                class={props.large ? "h-11 w-full rounded-xl text-md" : "self-start"}
              />
            </>
          }
        >
          <Input
            value={secret()}
            onChange={({ value }) => secret.set(value)}
            onSubmit={() => void submitSecret()}
            masked
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="go"
            placeholder={tr("Access secret", "访问密钥")}
            accessibilityLabel={tr("Access secret", "访问密钥")}
            class={`${field()} font-mono ${props.large ? "text-base" : "text-sm"}`}
          />
          <Button
            label={busy() ? tr("Signing in…", "正在登录…") : tr("Sign In", "登录")}
            variant="primary"
            size="lg"
            disabled={busy() || !secret().trim() || !server().trim()}
            onPress={() => void submitSecret()}
            class={props.large ? "h-11 w-full rounded-xl text-md" : "self-start"}
          />
        </If>
        <If when={!serverShown()}>
          <View class={props.large ? "items-center" : "items-start"}>{link(tr("Use another server", "使用其他服务器"), () => serverShown.set(true))}</View>
        </If>
      </If>
    </View>
  );
}
