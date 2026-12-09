import { cleanup, createAnimatedValue, createMotion, effect, keymap, PanResponder, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import { compactLayout, hapticLight, topBarHeight } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import { Button as BaseButton } from "nsh/base";
import { tr } from "../lib/i18n";
import { flushUndoableActions, hasPendingUndoableAction, undoLatestPending } from "../lib/undoable";
import { activeToasts, dismissToast, pauseToast, resumeToast, type Toast } from "../store/app";
import { IconButton } from "../ui/Button";
import { Icon, type IconName, type Tone } from "../ui/Icon";
import { EASING, Reveal } from "../ui/motion";
import { FOCUS_RING, LIQUID_GLASS_IOS, LIQUID_GLASS_STYLE, POPUP_TOAST, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";

const LOOK: Record<Toast["tone"], { icon: IconName; tone: Tone }> = {
  info: { icon: "info", tone: "muted-foreground" },
  success: { icon: "check", tone: "success" },
  warning: { icon: "alert", tone: "warning" },
  error: { icon: "alert", tone: "destructive" },
};

const TOAST_EXIT_MS = 270;
const TOAST_GLASS = "overflow-hidden rounded-xl corner-squircle border-[0.5px] border-hairline bg-popover/65 shadow-toast dark:bg-popover/70";
export const TOAST_EXIT_TRANSFORM_ORIGIN = "right top";

function ToastCard(props: { toast: Toast; leaving: boolean }) {
  const ios = platform.os === "ios";
  const enter = createMotion({
    enter: {
      keyframes: { opacity: [0, 1], translateY: [-12, 0], scale: [0.95, 1] },
      duration: 220,
      easing: EASING.signature,
    },
  });
  const exitScale = createAnimatedValue(1);
  let wasLeaving = false;
  effect(() => {
    const leaving = props.leaving;
    if (leaving === wasLeaving) return;
    wasLeaving = leaving;
    untracked(() => {
      void exitScale.stop();
      if (reduceMotion()) {
        exitScale.set(1);
        return;
      }
      if (!leaving) {
        void exitScale.timing(1, { duration: 140, easing: EASING.entrance });
        return;
      }
      void exitScale.timing(0.95, { duration: 150, easing: EASING.exit });
    });
  });
  cleanup(() => void exitScale.stop());

  const icon = () => props.toast.icon ?? LOOK[props.toast.tone].icon;
  const swipe = PanResponder.create({
    onMoveShouldSetPanResponder: (_e, g) => compactLayout() && g.dy < -10 && Math.abs(g.dy) > Math.abs(g.dx) * 1.2,
    onPanResponderRelease: (_e, g) => {
      if (g.dy < -16 || g.vy < -280) {
        hapticLight();
        dismissToast(props.toast.id);
      }
    },
  });
  return (
    <Reveal open={!props.leaving} offset={-6}>
      <View testID="toast-scale" class={`${compactLayout() ? "items-stretch" : "items-end"} pb-2`} style={{ transform: [{ scale: exitScale }], transformOrigin: TOAST_EXIT_TRANSFORM_ORIGIN }}>
        <View
          {...(compactLayout() ? swipe.panHandlers : undefined)}
          class={`${props.leaving ? "pointer-events-none" : "pointer-events-auto"} ${compactLayout() ? "w-full py-2.5 pl-3.5 pr-2" : "max-w-120 py-2 pl-3 pr-1.5"} flex-row items-center gap-2.5 ${ios ? TOAST_GLASS : POPUP_TOAST}`}
          ios={ios ? LIQUID_GLASS_IOS : undefined}
          style={ios ? [LIQUID_GLASS_STYLE, enter.style] : enter.style}
          role="alert"
          onMouseEnter={() => pauseToast(props.toast.id)}
          onMouseLeave={() => resumeToast(props.toast.id)}
        >
          <View class="shrink-0">
            <Icon name={icon()} tone={LOOK[props.toast.tone].tone} />
          </View>
          <Text class={`min-w-0 ${compactLayout() ? "flex-1 text-base" : `shrink truncate ${uiType("sm")}`} text-popover-foreground`}>{props.toast.text}</Text>
          <If when={props.toast.action}>
            {(act) => (
              <BaseButton
                onPress={() => {
                  const fn = act().onPress;
                  fn();
                  dismissToast(props.toast.id);
                }}
                class={`${uiHeight(24)} shrink-0 flex-row items-center rounded-md corner-squircle bg-secondary px-2 ${PRESS} ${FOCUS_RING} hover:bg-secondary/80 active:bg-secondary/70`}
              >
                <Text class={`${uiType("xs")} font-medium text-secondary-foreground`}>{act().label}</Text>
              </BaseButton>
            )}
          </If>
          <IconButton icon="x" size="sm" label={tr("Dismiss", "关闭")} tooltip={false} onPress={() => dismissToast(props.toast.id)} />
        </View>
      </View>
    </Reveal>
  );
}

/** pipi's single error/notice channel: brief messages stacked under the top-right corner. */
export function Toasts() {
  const shown = signal<{ toast: Toast; leaving: boolean }[]>([]);
  const timers = new Map<number, ReturnType<typeof setTimeout>>();

  effect(() => {
    if (!hasPendingUndoableAction()) return;
    cleanup(keymap.bind("mod+z", () => undoLatestPending(), { when: "notEditing" }));
  });

  effect(() => {
    const live = activeToasts();
    const reduced = reduceMotion();
    untracked(() => {
      if (reduced) {
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
        shown.set(live.map((toast) => ({ toast, leaving: false })));
        return;
      }
      const liveById = new Map(live.map((t) => [t.id, t]));
      const prev = shown();
      const seen = new Set<number>();
      const next: { toast: Toast; leaving: boolean }[] = [];
      for (const entry of prev) {
        const id = entry.toast.id;
        seen.add(id);
        const fresh = liveById.get(id);
        if (fresh) {
          const timer = timers.get(id);
          if (timer) {
            clearTimeout(timer);
            timers.delete(id);
          }
          next.push({ toast: fresh, leaving: false });
        } else {
          next.push({ toast: entry.toast, leaving: true });
          if (!timers.has(id)) {
            timers.set(
              id,
              setTimeout(() => {
                timers.delete(id);
                shown.update((items) => items.filter((item) => item.toast.id !== id));
              }, TOAST_EXIT_MS),
            );
          }
        }
      }
      for (const toast of live) {
        if (!seen.has(toast.id)) next.push({ toast, leaving: false });
      }
      shown.set(next);
    });
  });

  cleanup(() => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    void flushUndoableActions();
  });

  return (
    <View
      testID="toasts-container"
      class={`pointer-events-none absolute z-40 ${compactLayout() ? "inset-x-3 items-stretch" : "right-8 items-end"}`}
      style={{ top: (compactLayout() ? topBarHeight() : effectiveTitleBarBottom()) + 8 }}
    >
      <Each of={shown()} key={(entry) => entry.toast.id}>
        {(entry) => <ToastCard toast={entry().toast} leaving={entry().leaving} />}
      </Each>
    </View>
  );
}
