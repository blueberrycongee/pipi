import { Keyboard, openUrl, safeArea, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tf, tr } from "../lib/i18n";
import { hapticLight, isAccessibilityTextSize } from "../lib/layout";
import type { LinkState, Route } from "../remote/client";
import { linkState } from "../remote/store";
import { classifyEndpoint } from "../sidecar/remote-protocol.mjs";
import { GlassButton, GlassPill } from "../ui/Glass";
import { Icon, type IconName, type Tone } from "../ui/Icon";
import { FOCUS_RING, PRESS } from "../ui/styles";

export { GlassButton, GlassPill };

/**
 * Pure mobile UI primitives (`DESIGN.md` → Phone). Kept free of remote/store
 * sheets and modals: native navigation uses `nsh/base`'s `NavStack`/`NavPage`,
 * confirmations and quick switchers use native `AlertDialog`, and status reads
 * as plain typography without LED indicator dots or colored pills.
 */

/** A full screen: the page's color to every edge, its content inside safe areas. */
export function Screen(props: { children?: JSX.Element; class?: string; topInset?: boolean; avoidKeyboard?: boolean }) {
  return (
    <View
      class={`flex-1 bg-background ${props.class ?? ""}`}
      style={{
        paddingTop: props.topInset === false ? 0 : safeArea().top,
        paddingBottom: props.avoidKeyboard ? "env(keyboard-inset-height)" : safeArea().bottom,
        paddingLeft: safeArea().left,
        paddingRight: safeArea().right,
      }}
    >
      {props.children}
    </View>
  );
}

/** A screen's main action, or the quieter one beside it: 48pt, the width of its column. */
export function BigButton(props: {
  label: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "ghost";
  icon?: IconName;
  disabled?: boolean;
  testID?: string;
}) {
  const variant = () => props.variant ?? "primary";
  const look = () =>
    variant() === "primary"
      ? "bg-primary active:bg-primary/85"
      : variant() === "secondary"
        ? "bg-secondary active:bg-secondary/70"
        : "active:bg-accent";
  const text = () =>
    variant() === "primary"
      ? "text-primary-foreground"
      : variant() === "secondary"
        ? "text-secondary-foreground"
        : "text-muted-foreground";
  const tone = (): Tone =>
    variant() === "primary" ? "brand-foreground" : variant() === "secondary" ? "foreground" : "muted-foreground";
  return (
    <BaseButton
      testID={props.testID}
      onPress={() => {
        hapticLight();
        props.onPress();
      }}
      disabled={props.disabled}
      class={`min-h-12 w-full flex-row items-center justify-center gap-2 rounded-xl corner-squircle px-4 py-2.5 ${PRESS} ${FOCUS_RING} active:scale-[0.98] motion-reduce:active:scale-100 disabled:opacity-40 ${look()}`}
    >
      {props.icon ? <Icon name={props.icon} size={18} tone={tone()} /> : null}
      <Text class={`min-w-0 shrink text-center text-lg font-medium ${text()}`}>{props.label}</Text>
    </BaseButton>
  );
}

/** An icon alone, on a 44pt target (for in-list or non-floating controls). */
export function BarButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  tone?: Tone;
  disabled?: boolean;
  testID?: string;
}) {
  return (
    <BaseButton
      testID={props.testID}
      disabled={props.disabled}
      onPress={() => {
        hapticLight();
        props.onPress();
      }}
      accessibilityLabel={props.label}
      class={`size-11 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:scale-[0.92] active:bg-accent disabled:opacity-40 motion-reduce:active:scale-100`}
    >
      <Icon name={props.icon} size={20} tone={props.tone ?? "foreground"} />
    </BaseButton>
  );
}

/**
 * Fallback header for `NavPage` on desktop/headless (where iOS/Android draw
 * the system navigation bar natively).
 */
export function PageBar(props: { title?: string; onBack?: () => void; backLabel?: string; backTestID?: string; trailing?: JSX.Element }) {
  return (
    <View class="min-h-14 shrink-0 flex-row items-center gap-2 px-4 py-1.5">
      <View class="w-11 items-start">
        {props.onBack ? (
          <GlassButton
            testID={props.backTestID}
            icon="arrowLeft"
            label={props.backLabel ?? tr("Back", "返回")}
            onPress={() => {
              Keyboard.dismiss();
              props.onBack?.();
            }}
          />
        ) : null}
      </View>
      <Text
        class="min-w-0 flex-1 line-clamp-2 text-center text-lg font-semibold text-foreground"
        maxFontSizeMultiplier={1.6}
        role="header"
      >
        {props.title ?? ""}
      </Text>
      <View class="min-w-11 items-end">{props.trailing}</View>
    </View>
  );
}

/** A titled card of rows, as Settings groups them on the desktop, at the phone's size. */
export function Group(props: { title?: string; children?: JSX.Element }) {
  return (
    <View class="gap-2">
      {props.title ? (
        <Text class="px-4 text-sm text-muted-foreground" role="header">
          {props.title}
        </Text>
      ) : null}
      <View class="overflow-hidden rounded-2xl corner-squircle bg-muted/60">{props.children}</View>
    </View>
  );
}

/** A row of a group: an icon, a title over a detail, and what trails them. Pressable when given `onPress`. */
export function Row(props: {
  icon?: IconName;
  iconTone?: Tone;
  title: string;
  detail?: string;
  /** `strong`: a state worth noticing (a computer that is online). Never a color: only failure has one. */
  detailTone?: "muted" | "strong";
  trailing?: JSX.Element;
  /** Stack wide trailing controls (such as a stepper) beneath the label at accessibility text sizes. */
  stackTrailingAtAccessibility?: boolean;
  onPress?: () => void;
  testID?: string;
}) {
  const stacked = () => Boolean(props.stackTrailingAtAccessibility && props.trailing && isAccessibilityTextSize());
  const content = (
    <View class={stacked() ? "min-h-14 gap-2.5 px-4 py-3" : "min-h-14 flex-row items-center gap-3 px-4 py-2.5"}>
      <View class={stacked() ? "flex-row items-center gap-3" : "min-w-0 flex-1 flex-row items-center gap-3"}>
        {props.icon ? <Icon name={props.icon} size={20} tone={props.iconTone ?? "muted-foreground"} /> : null}
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="min-w-0 text-lg text-foreground">{props.title}</Text>
          {props.detail ? (
            <Text class={`text-sm ${props.detailTone === "strong" ? "text-foreground" : "text-muted-foreground"}`}>
              {props.detail}
            </Text>
          ) : null}
        </View>
      </View>
      {props.trailing}
    </View>
  );
  if (!props.onPress) return content;
  return (
    <BaseButton
      testID={props.testID}
      onPress={() => {
        hapticLight();
        props.onPress?.();
      }}
      class={`${PRESS} ${FOCUS_RING} active:bg-accent`}
    >
      {content}
    </BaseButton>
  );
}

/** The hairline between two rows, inset to the text's edge. */
export function RowRule() {
  return <View class="ml-4 h-px bg-border" />;
}

/** A wait, spinning: the status mark the transcript's running rows carry, at a thumb's scale. */
export function Spinner(props: { size?: number; class?: string }) {
  const size = props.size ?? 16;
  return (
    <View
      class={`rounded-full border-[1.5px] border-input border-t-brand motion-safe:animate-spin ${props.class ?? ""}`}
      style={{ width: size, height: size }}
      accessibilityLabel="Loading"
    />
  );
}

/** Strips scheme and default port for readable endpoint summaries. */
export function cleanEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^(https?|wss?):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.host + (parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "");
    } catch {
      return trimmed;
    }
  }
  return trimmed.replace(/:47600$/, "");
}

/** Extracts a concise hostname (with port if non-default) from a relay server URL. */
export function formatHostUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return parsed.host;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  }
}

/** Infers distinct routes from a saved/cloud host's addresses (plus optional relay). */
export function inferAddressRoutes(addresses: readonly string[], hasRelay = false): Route[] {
  const seen = new Set<Route>();
  for (const addr of addresses) {
    const trimmed = addr.trim();
    if (!trimmed) continue;
    seen.add(classifyEndpoint(trimmed) as Route);
  }
  const order: Route[] = ["tailscale", "direct", "lan"];
  const out = order.filter((r) => seen.has(r));
  if (hasRelay) out.push("relay");
  return out;
}

/** Concise cleaned summary of the first direct address (preferring Tailscale / HTTPS over LAN). */
export function formatAddressSummary(addresses: readonly string[]): string {
  const list = addresses.map((a) => a.trim()).filter(Boolean);
  if (!list.length) return "";
  const preferred =
    list.find((a) => classifyEndpoint(a) === "tailscale") ??
    list.find((a) => classifyEndpoint(a) === "direct") ??
    list[0];
  const host = cleanEndpoint(preferred);
  return list.length > 1 ? `${host} +${list.length - 1}` : host;
}

/** A phone-facing connection state: healthy connections stay quiet, degraded states say exactly what they are. */
export function linkStateText(state: LinkState): string {
  switch (state.name) {
    case "online":
      return tr("Connected", "已连接");
    case "connecting":
      return tr("Connecting…", "正在连接…");
    case "approval":
      return tr("Waiting for computer confirmation", "待电脑确认");
    case "reconnecting":
      return tr("Reconnecting…", "正在重新连接…");
    case "failed":
      return tr("Connection failed", "连接失败");
    default:
      return tr("Not connected", "未连接");
  }
}

/**
 * How the phone reaches the computer now, in user terms. Details such as the
 * route and endpoint belong to diagnostics; headers only need the state.
 */
export function linkRouteText(route?: Route, endpoint?: string): string {
  void endpoint;
  if (route !== undefined) return tr("Connected", "已连接");
  return linkStateText(linkState());
}

/** Route detail for the diagnostics page: precise, but still in user terms. */
export function linkRouteDiagnosticText(route?: Route, endpoint?: string): string {
  const clean = endpoint ? cleanEndpoint(endpoint) : "";
  if (route) {
    switch (route) {
      case "lan":
        return tr("Local network", "本地网络");
      case "tailscale":
        return clean
          ? tf("Remote connection via Tailscale ({endpoint})", "远程连接（Tailscale：{endpoint}）", { endpoint: clean })
          : tr("Remote connection via Tailscale", "远程连接（Tailscale）");
      case "direct":
        return clean
          ? tf("Direct connection ({endpoint})", "直接连接（{endpoint}）", { endpoint: clean })
          : tr("Direct connection", "直接连接");
      case "relay":
        return tr("Remote connection", "远程连接");
    }
  }
  const state = linkState();
  if (state.name === "online") return linkRouteDiagnosticText(state.route, state.endpoint);
  return linkStateText(state);
}

export interface ReconnectStatusText {
  label: string;
  reason?: string;
  showRetry: boolean;
}

export const TAILSCALE_APP_URL = "tailscale://";
export const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";
/** Reconnecting duration before surfacing remote Tailscale/private-network guidance. */
export const TAILSCALE_RECONNECT_HINT_MS = 4_000;

const REACHABILITY_FAILURE_CODES = new Set(["unreachable", "offline", "timeout", "closed"]);

/** Whether a computer's known direct endpoints include at least one Tailscale IP (`100.x` / `fd7a:...`) or MagicDNS (`*.ts.net`). */
export function hasTailscaleAddress(addresses: readonly string[] | undefined): boolean {
  if (!addresses?.length) return false;
  return addresses.some((entry) => {
    const trimmed = String(entry ?? "").trim();
    return Boolean(trimmed) && classifyEndpoint(trimmed) === "tailscale";
  });
}

/**
 * Smart remote reconnect guidance detector. Stays completely hidden in healthy
 * states, during brief handoffs, for non-Tailscale computers, and for
 * auth/version/revoked errors. Surfaces only when the target computer has a
 * recorded Tailscale address and direct reachability fails or stalls past `delayMs`.
 */
export function shouldShowTailscaleReconnectHint(input: {
  state: LinkState;
  addresses?: readonly string[];
  now?: number;
  delayMs?: number;
}): boolean {
  if (!hasTailscaleAddress(input.addresses)) return false;
  const state = input.state;
  if (state.name === "failed") {
    return REACHABILITY_FAILURE_CODES.has(state.code);
  }
  if (state.name === "reconnecting") {
    if (state.code === "unauthorized" || state.code === "cloud_unreachable") return false;
    const now = input.now ?? Date.now();
    const delayMs = input.delayMs ?? TAILSCALE_RECONNECT_HINT_MS;
    return Math.max(0, now - state.since) >= delayMs;
  }
  return false;
}

/** Attempts to launch the local Tailscale app via `tailscale://`, falling back to its download page. */
export async function openTailscaleApp(launch: (url: string) => Promise<unknown> = openUrl): Promise<"app" | "download"> {
  try {
    await launch(TAILSCALE_APP_URL);
    return "app";
  } catch {
    await launch(TAILSCALE_DOWNLOAD_URL).catch(() => undefined);
    return "download";
  }
}

/**
 * Concise reconnection status for the floating `LinkStatus` pill: explains
 * meaningful failure reasons and surfaces `"Tap to retry"` once reconnecting
 * has lasted over 4 seconds.
 */
export function formatReconnectStatus(state: LinkState, hostName?: string, now = Date.now(), addresses?: readonly string[]): ReconnectStatusText {
  void hostName;
  if (state.name !== "reconnecting") return { label: "", showRetry: false };
  const elapsed = Math.max(0, now - state.since);
  const showRetry = elapsed >= 4_000;
  const reason =
    state.code === "offline"
      ? tr("Computer offline", "电脑离线")
      : state.code === "cloud_unreachable"
        ? tr("Remote service unavailable", "远程服务不可用")
        : undefined;
  if (showRetry) {
    if (shouldShowTailscaleReconnectHint({ state, addresses, now })) {
      return {
        label: tr("Away from Wi-Fi? Check Tailscale · Tap for options", "离开局域网？请确认已开启 Tailscale · 轻点处理"),
        reason,
        showRetry: true,
      };
    }
    return {
      label: reason
        ? tf("{reason} · Tap to retry", "{reason} · 轻点重试", { reason })
        : tr("Still unable to connect · Tap to retry", "仍无法连接 · 轻点重试"),
      reason,
      showRetry: true,
    };
  }
  return { label: tr("Reconnecting…", "正在重新连接…"), reason, showRetry: false };
}
