import { computed, signal, Text, View } from "nsh";
import { Tooltip } from "nsh/base";
import { glassDuringResize } from "../lib/resize";
import { splitKeystrokeTokens } from "./kbd";
import { PLATFORM_GLASS_REGULAR, TIP_SURFACE } from "./styles";
import { uiScale, uiType } from "./typography";

const suppressors = new Set<() => boolean>();
const suppressorVersion = signal(0);

/** Registers a transient interaction (a drag, a layout moving under the pointer) during which no tooltip may appear. */
export function registerTooltipSuppressor(suppressor: () => boolean): () => void {
  suppressors.add(suppressor);
  suppressorVersion.set(suppressorVersion() + 1);
  return () => {
    if (!suppressors.delete(suppressor)) return;
    suppressorVersion.set(suppressorVersion() + 1);
  };
}

/** Whether any registered interaction is suppressing tooltips right now. */
export const tooltipsSuppressed = computed(() => {
  suppressorVersion();
  for (const suppressor of suppressors) {
    if (suppressor()) return true;
  }
  return false;
});

/**
 * The app's tooltip: what a control does, and its shortcut when it has one.
 * Use it as the `tooltip` of icon-only controls, which also carry an
 * `accessibilityLabel`.
 */
export const TIP_MOTION_CLASS = "transition-[opacity,transform] duration-150 ease-out-quint motion-reduce:transition-none";

export function tipTransformOrigin(placement: "top" | "bottom" | "left" | "right"): string {
  return {
    top: "center bottom",
    bottom: "center top",
    left: "right center",
    right: "left center",
  }[placement];
}

export function tip(
  label: string,
  shortcut?: string,
  placement: "top" | "bottom" | "left" | "right" = "bottom",
  align?: "start" | "center" | "end",
) {
  const tokens = shortcut ? splitKeystrokeTokens(shortcut) : [];
  return (
    <Tooltip
      placement={placement}
      align={align}
      offset={6}
      margin={8}
      delay={420}
      disabled={tooltipsSuppressed()}
      style={{ ...glassDuringResize(PLATFORM_GLASS_REGULAR), transformOrigin: tipTransformOrigin(placement) }}
      class={`max-w-72 flex-row items-center gap-1.5 ${TIP_SURFACE} px-2 py-1 ${TIP_MOTION_CLASS}`}
      startingClass="opacity-0 scale-[0.97]"
      endingClass="opacity-0 scale-[0.97]"
    >
      <Text class={`min-w-0 shrink line-clamp-2 ${uiType("xs")} text-popover-foreground`}>{label}</Text>
      {tokens.length > 0 ? (
        <View class="shrink-0 flex-row items-center gap-0.5">
          {tokens.map((token) => (
            <View class={`${uiScale() > 1 ? "min-w-[18px]" : "min-w-[16px]"} items-center justify-center rounded-[4px] corner-squircle bg-foreground/8 px-1 py-[1px] dark:bg-foreground/12`}>
              <Text class={`${uiType("2xs")} font-medium text-muted-foreground whitespace-nowrap`}>{token}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </Tooltip>
  );
}
