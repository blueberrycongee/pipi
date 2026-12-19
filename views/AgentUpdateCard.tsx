import { batch, cleanup, computed, createAnimatedValue, effect, lifecycle, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { AgentCliUpdateInfo } from "../agents/types";
import { tf, tr } from "../lib/i18n";
import { compactLayout, topBarHeight } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import { glassDuringResize } from "../lib/resize";
import {
  activeToasts,
  copyText,
  currentView,
  isCompareOpen,
  isPaletteOpen,
  showSettings,
} from "../store/app";
import {
  anyCliUpgrading,
  availableCliUpdates,
  cliUpdateReminderVisible,
  cliUpgradeStateFor,
  remindLaterCliUpdates,
  setAgentCliUpdateIgnored,
  skipVisibleCliUpdates,
  upgradeAgentCli,
  upgradeAllAgentClis,
} from "../store/agent-updates";
import { isOnboardingOpen } from "../store/onboarding";
import { appUpdateVisible } from "../store/update";
import { AgentLogo } from "../ui/AgentLogo";
import { DotMatrixSpinner } from "../ui/DotMatrixSpinner";
import { Icon } from "../ui/Icon";
import { DURATION, EASING, keepLast } from "../ui/motion";
import { StableLabel } from "../ui/StableLabel";
import {
  FOCUS_RING,
  GLASS_ISLAND_STYLE,
  GLASS_ISLAND_SURFACE,
  GLASS_REGULAR,
  isMacos26OrNewer,
  PRESS,
  PRESS_SCALE,
} from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiType } from "../ui/typography";
import { createSheetOpen } from "./create-sheet";
import { isWallpaperAdjustOpen } from "./Wallpaper";
import { isZoomOpen } from "../ui/Zoom";

/**
 * Minimal, non-blocking Liquid Glass floating island for external agent CLI updates.
 *
 * - Aligns with TopChrome's floating glass islands (native `NSGlassEffectView` on
 *   macOS 26+, translucent blur on earlier macOS/Windows, clean card on Linux).
 * - Never renders a modal scrim or `<FloatingLayer>`, never steals composer focus,
 *   and stays hidden whenever Settings, pipi's UpdateCard, Onboarding, or any
 *   modal sheet is open.
 * - Shows only recognizable engine logos + target versions as compact pills; full
 *   details (`Name · vOld → vNew · Channel`) live in each chip's hover Tooltip,
 *   while detailed controls remain in Settings → Agents.
 */

const MAX_INLINE_CHIPS = 4;
const MAX_CHIPS_WITH_OVERFLOW = 3;

function channelLabelText(item: AgentCliUpdateInfo): string {
  switch (item.channel) {
    case "native":
      return tr("Native installer", "原生安装");
    case "unknown":
      return tr("Custom path", "自定义路径");
    default:
      return item.channelLabel;
  }
}

function islandGlassStyle() {
  return glassDuringResize(isMacos26OrNewer() ? GLASS_REGULAR : GLASS_ISLAND_STYLE);
}

function AgentUpdateChip(props: { item: AgentCliUpdateInfo }) {
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  const state = () => cliUpgradeStateFor(props.item.agentId);
  const running = () => state()?.phase === "running";
  const failed = () => state()?.phase === "failed";
  const succeeded = () => state()?.phase === "succeeded";
  const manualOnly = () => !props.item.canAutoUpgrade;
  const command = () => state()?.fallbackCommand || props.item.upgradeCommand;

  const tipText = () => {
    const base = `${props.item.agentName} · v${props.item.currentVersion} → v${props.item.latestVersion} · ${channelLabelText(props.item)}`;
    if (failed() && state()?.error) return `${base} · ${state()!.error}`;
    if ((manualOnly() || failed()) && command()) {
      return `${base} · ${tr("Click to copy command", "点击复制更新命令")}`;
    }
    return base;
  };

  const chipSurface = () => {
    if (running()) return "bg-brand-soft";
    if (succeeded()) return "bg-success/10";
    if (failed()) return "bg-warning/12";
    return "bg-foreground/[0.05] dark:bg-foreground/[0.08]";
  };

  const chipPressHover = () => {
    if (running() || succeeded()) return "";
    if (failed()) return "hover:bg-warning/10 active:bg-warning/16";
    return "hover:bg-foreground/[0.06] active:bg-foreground/[0.1] dark:hover:bg-foreground/[0.08] dark:active:bg-foreground/[0.12]";
  };

  const skipEngineTip = () =>
    tf("Skip updates for {name}", "跳过 {name} 的更新检查", { name: props.item.agentName });

  const onPress = () => {
    if (running()) return;
    if ((manualOnly() || failed()) && command()) {
      void copyText(command()!);
      copied.set(true);
      if (copyTimer !== undefined) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = undefined;
        copied.set(false);
      }, 1600);
      return;
    }
    showSettings("agents");
  };

  return (
    <View class={`${uiHeight(24)} shrink-0 flex-row items-center rounded-full ${chipSurface()}`}>
      <BaseButton
        testID={`agent-update-chip-${props.item.agentId}`}
        accessibilityLabel={tipText()}
        tooltip={platform.desktop ? tip(tipText(), undefined, "bottom") : undefined}
        onPress={onPress}
        class={`h-full shrink-0 flex-row items-center gap-1.5 ${running() ? "rounded-full pl-1.5 pr-2" : "rounded-l-full pl-1.5 pr-1"} ${chipPressHover()} ${PRESS} ${FOCUS_RING}`}
      >
        <AgentLogo id={props.item.agentId} size={14} tone="foreground" />
        <Text class={`font-mono ${uiType("xs")} font-medium text-foreground`}>{props.item.latestVersion}</Text>
        <If when={copied()}>
          <Icon name="check" size={11} tone="success" />
        </If>
        <If when={!copied() && running()}>
          <DotMatrixSpinner size={10} />
        </If>
        <If when={!copied() && !running() && succeeded()}>
          <Icon name="check" size={11} tone="success" />
        </If>
        <If when={!copied() && !running() && failed()}>
          <Icon name="alert" size={11} tone="warning" />
        </If>
        <If when={!copied() && !running() && !succeeded() && !failed() && manualOnly() && Boolean(command())}>
          <Icon name="copy" size={10} tone="subtle" />
        </If>
      </BaseButton>
      <If when={!running()}>
        <BaseButton
          testID={`agent-update-chip-skip-${props.item.agentId}`}
          accessibilityLabel={skipEngineTip()}
          tooltip={platform.desktop ? tip(skipEngineTip(), undefined, "bottom") : undefined}
          onPress={() => setAgentCliUpdateIgnored(props.item.agentId, true)}
          class={`mr-0.5 size-4 shrink-0 items-center justify-center rounded-full ${PRESS} active:scale-[0.9] ${FOCUS_RING} hover:bg-foreground/[0.09] active:bg-foreground/[0.15] dark:hover:bg-foreground/[0.14] dark:active:bg-foreground/[0.2]`}
        >
          <Icon name="x" size={9} tone="subtle" />
        </BaseButton>
      </If>
    </View>
  );
}

export let cliReminderOpen: (() => boolean) | undefined;

export function AgentUpdateCard() {
  const suppressed = computed(() =>
    Boolean(
      currentView().name === "settings" ||
        appUpdateVisible() ||
        isOnboardingOpen() ||
        isPaletteOpen() ||
        isCompareOpen() ||
        createSheetOpen() ||
        isZoomOpen() ||
        isWallpaperAdjustOpen(),
    ),
  );

  const open = computed(() => cliUpdateReminderVisible() && !suppressed());
  const updates = availableCliUpdates;
  const displayedUpdates = keepLast(() => (updates().length > 0 ? updates() : undefined), updates());
  const items = () => displayedUpdates() ?? [];
  const initiallyOpen = untracked(open);
  const mounted = signal(initiallyOpen);
  cliReminderOpen = () => mounted() && open() && items().length > 0;
  cleanup(() => { cliReminderOpen = undefined; });
  const opacity = createAnimatedValue(initiallyOpen ? 1 : 0);
  const translateY = createAnimatedValue(initiallyOpen ? 0 : -6);
  const scale = createAnimatedValue(initiallyOpen ? 1 : 0.96);
  let wasOpen = initiallyOpen;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;

  effect(() => {
    const now = open();
    if (now === wasOpen) return;
    wasOpen = now;
    const mySeq = ++seq;
    const instant = untracked(reduceMotion) || untracked(lifecycle) !== "active";
    untracked(() => {
      if (exitTimer !== undefined) {
        clearTimeout(exitTimer);
        exitTimer = undefined;
      }
      void opacity.stop();
      void translateY.stop();
      void scale.stop();
      if (now) {
        if (instant) {
          batch(() => {
            opacity.set(1);
            translateY.set(0);
            scale.set(1);
            mounted.set(true);
          });
          return;
        }
        if (!mounted()) {
          batch(() => {
            opacity.set(0);
            translateY.set(-6);
            scale.set(0.96);
            mounted.set(true);
          });
        }
        void opacity.timing(1, { duration: DURATION.fast, easing: EASING.entrance });
        void translateY.timing(0, { duration: DURATION.base, easing: EASING.signature });
        void scale.timing(1, { duration: DURATION.base, easing: EASING.signature });
      } else if (mounted()) {
        if (instant) {
          batch(() => {
            opacity.set(0);
            mounted.set(false);
          });
          return;
        }
        const ms = 140;
        void opacity.timing(0, { duration: ms, easing: EASING.exit });
        void translateY.timing(-4, { duration: ms, easing: EASING.exit });
        void scale.timing(0.97, { duration: ms, easing: EASING.exit });
        exitTimer = setTimeout(() => {
          exitTimer = undefined;
          if (seq === mySeq) mounted.set(false);
        }, ms + 16);
      }
    });
  });

  cleanup(() => {
    if (exitTimer !== undefined) clearTimeout(exitTimer);
    void opacity.stop();
    void translateY.stop();
    void scale.stop();
  });

  const visibleChips = computed(() => {
    const list = items();
    return list.length > MAX_INLINE_CHIPS ? list.slice(0, MAX_CHIPS_WITH_OVERFLOW) : list;
  });
  const extraCount = computed(() => Math.max(0, items().length - visibleChips().length));
  const autoUpgradable = computed(() => items().filter((item) => item.canAutoUpgrade));
  const upgrading = anyCliUpgrading;

  const hasFailed = computed(() => items().some((item) => cliUpgradeStateFor(item.agentId)?.phase === "failed"));
  const allSucceeded = computed(
    () => items().length > 0 && items().every((item) => cliUpgradeStateFor(item.agentId)?.phase === "succeeded"),
  );
  const hasAutoFailed = computed(() =>
    autoUpgradable().some((item) => cliUpgradeStateFor(item.agentId)?.phase === "failed"),
  );

  const headerTitle = () => {
    if (upgrading()) return tr("Updating…", "更新中…");
    if (hasFailed()) return tr("Update failed", "更新未完成");
    return items().length === 1 ? tr("CLI update", "CLI 更新") : tr("CLI updates", "CLI 更新");
  };

  const dotClass = () => {
    if (hasFailed()) return "bg-warning";
    if (allSucceeded()) return "bg-success";
    return "bg-brand";
  };

  const topOffset = () => {
    const base = (compactLayout() ? topBarHeight() : effectiveTitleBarBottom()) + 10;
    const toastShift = activeToasts().length > 0 ? 52 : 0;
    return base + toastShift;
  };

  const runPrimary = () => {
    if (!open() || upgrading()) return;
    const live = updates();
    if (live.length === 0) return;
    const targets = live.filter((item) => item.canAutoUpgrade);
    if (targets.length === 1) {
      void upgradeAgentCli(targets[0].agentId);
      return;
    }
    if (targets.length > 1) {
      void upgradeAllAgentClis();
      return;
    }
    showSettings("agents");
  };

  const autoPrimaryLabel = () => {
    if (upgrading()) return tr("Updating…", "更新中…");
    if (hasAutoFailed()) return tr("Retry", "重试");
    return autoUpgradable().length > 1 ? tr("Update all", "全部更新") : tr("Update", "更新");
  };

  return (
    <View
      class={`pointer-events-none absolute z-30 ${compactLayout() ? "inset-x-3 items-stretch" : "right-3 items-end"}`}
      style={{ top: topOffset() }}
    >
      <If when={mounted() && items().length > 0}>
        <View
          class={open() ? "pointer-events-auto" : "pointer-events-none"}
          style={{
            opacity,
            transformOrigin: "right top",
            transform: [{ translateY }, { scale }],
          }}
        >
          <View
            testID="agent-update-card"
            class={`gap-2 rounded-[20px] px-3 py-2.5 ${GLASS_ISLAND_SURFACE} ${
              compactLayout()
                ? "w-full"
                : items().length === 1 && !upgrading()
                  ? "min-w-[180px] max-w-[264px]"
                  : "min-w-[214px] max-w-[268px]"
            }`}
            style={islandGlassStyle()}
          >
            {/* Compact header: status dot + short title + delicate × */}
            <View class="flex-row items-center justify-between gap-2">
              <View class="min-w-0 flex-row items-center gap-1.5">
                <If when={upgrading()} else={<View class={`size-1.5 shrink-0 rounded-full ${dotClass()}`} />}>
                  <DotMatrixSpinner size={10} />
                </If>
                <Text testID="agent-update-card-title" class={`truncate ${uiType("xs")} font-medium text-muted-foreground`}>
                  {headerTitle()}
                </Text>
              </View>
              <BaseButton
                testID="agent-update-card-close"
                accessibilityLabel={tr("Remind me later", "稍后提醒")}
                tooltip={platform.desktop ? tip(tr("Remind me later", "稍后提醒"), undefined, "bottom") : undefined}
                onPress={remindLaterCliUpdates}
                class={`-mr-0.5 size-5 shrink-0 items-center justify-center rounded-full ${PRESS} active:scale-[0.92] ${FOCUS_RING} hover:bg-foreground/8 active:bg-foreground/12`}
              >
                <Icon name="x" size={11} tone="subtle" />
              </BaseButton>
            </View>

            {/* Icon-only engine chips: logo + target version, full details in hover Tooltip */}
            <View testID="agent-update-card-chips" class="flex-row flex-wrap items-center gap-1.5">
              <Each of={visibleChips()} key={(item) => item.agentId}>
                {(item) => <AgentUpdateChip item={item()} />}
              </Each>
              <If when={extraCount() > 0}>
                <BaseButton
                  testID="agent-update-card-more"
                  accessibilityLabel={tf("View {count} more in Settings", "在设置中查看其余 {count} 个", {
                    count: extraCount(),
                  })}
                  tooltip={
                    platform.desktop
                      ? tip(
                          tf("View {count} more in Settings", "在设置中查看其余 {count} 个", { count: extraCount() }),
                          undefined,
                          "bottom",
                        )
                      : undefined
                  }
                  onPress={() => showSettings("agents")}
                  class={`${uiHeight(24)} shrink-0 flex-row items-center justify-center rounded-full bg-foreground/[0.05] px-2 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-foreground/[0.09] active:bg-foreground/[0.12] dark:bg-foreground/[0.08] dark:hover:bg-foreground/[0.13]`}
                >
                  <Text class={`font-mono ${uiType("xs")} font-medium text-muted-foreground`}>{`+${extraCount()}`}</Text>
                </BaseButton>
              </If>
            </View>

            {/* Restrained action row: quiet Skip + tinted glass Update pill */}
            <View class="mt-0.5 flex-row items-center justify-between gap-2">
              <BaseButton
                testID="agent-update-card-skip"
                disabled={upgrading()}
                accessibilityLabel={tr("Skip version", "跳过此版本")}
                tooltip={platform.desktop && !upgrading() ? tip(tr("Skip version", "跳过此版本"), undefined, "bottom") : undefined}
                onPress={skipVisibleCliUpdates}
                class={`-ml-2 ${uiHeight(24)} shrink-0 flex-row items-center justify-center rounded-full px-2 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-foreground/[0.06] active:bg-foreground/[0.1] disabled:opacity-40`}
              >
                <Text class={`${uiType("xs")} font-medium text-subtle`}>{tr("Skip", "跳过")}</Text>
              </BaseButton>

              <If
                when={autoUpgradable().length > 0}
                else={
                  <BaseButton
                    testID="agent-update-card-primary"
                    onPress={runPrimary}
                    class={`${uiHeight(24)} shrink-0 flex-row items-center justify-center rounded-full bg-foreground/[0.07] px-2.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-foreground/[0.11] active:bg-foreground/[0.15] dark:bg-foreground/[0.1] dark:hover:bg-foreground/[0.15]`}
                  >
                    <Text class={`${uiType("xs")} font-medium text-foreground`}>{tr("Open Settings", "打开设置")}</Text>
                  </BaseButton>
                }
              >
                <BaseButton
                  testID="agent-update-card-primary"
                  disabled={upgrading()}
                  onPress={runPrimary}
                  class={`${uiHeight(24)} shrink-0 flex-row items-center justify-center rounded-full bg-brand-soft px-2.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-brand/16 active:bg-brand/22 disabled:opacity-70 dark:hover:bg-brand/22 dark:active:bg-brand/28`}
                >
                  <If
                    when={autoUpgradable().length > 1}
                    else={
                      <StableLabel
                        text={autoPrimaryLabel()}
                        states={[tr("Update", "更新"), tr("Updating…", "更新中…"), tr("Retry", "重试")]}
                        textClass={`${uiType("xs")} font-medium text-brand-text`}
                      />
                    }
                  >
                    <StableLabel
                      text={autoPrimaryLabel()}
                      states={[tr("Update all", "全部更新"), tr("Updating…", "更新中…"), tr("Retry", "重试")]}
                      textClass={`${uiType("xs")} font-medium text-brand-text`}
                    />
                  </If>
                </BaseButton>
              </If>
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}
