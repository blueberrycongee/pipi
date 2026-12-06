import { keyboardFrame, safeArea, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Sheet } from "nsh/base";
import { tr } from "../lib/i18n";
import { GlassButton } from "./Glass";
import { GLASS_REGULAR, SCRIM } from "./styles";

export function mobileSheetBottomPadding(safeBottom: number, keyboardHeight: number) {
  return keyboardHeight > 0 ? 8 : safeBottom + 8;
}

/**
 * Native swipeable bottom sheet for mobile pickers and dialogs (model picker,
 * agent picker, permission mode, workspace switcher, compare, folder browser).
 * Uses `nsh/base`'s native `Sheet` grabber and swipe-to-dismiss physics so
 * choices stay thumb-reachable and keyboard-safe without custom modal layers.
 */
export function MobileSheet(props: {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  heightClass?: string;
  headerTrailing?: JSX.Element;
  footer?: JSX.Element;
  closeLabel?: string;
  accessibilityLabel?: string;
  children?: JSX.Element;
}) {
  const fixedHeight = () => Boolean(props.heightClass);
  return (
    <Sheet
      open={props.open}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      closeOnSwipe
      backdropClass={SCRIM}
      accessibilityLabel={props.accessibilityLabel ?? props.title}
      popupClass={`${props.heightClass ?? "max-h-[84%]"} overflow-hidden rounded-t-3xl corner-squircle border-t-[0.5px] border-hairline bg-popover/95 dark:bg-popover/92`}
      popupStyle={GLASS_REGULAR}
    >
      <View
        class={fixedHeight() ? "flex-1" : undefined}
        style={{
          paddingBottom: mobileSheetBottomPadding(safeArea().bottom, keyboardFrame().height),
          paddingLeft: safeArea().left,
          paddingRight: safeArea().right,
        }}
      >
        <View class="items-center pb-1.5 pt-2.5">
          <View class="h-1 w-9 rounded-full bg-input" />
        </View>
        <If when={Boolean(props.title || props.headerTrailing)}>
          <View class="flex-row items-center justify-between gap-3 px-4 pb-2.5 pt-1">
            <View class="min-w-0 flex-1">
              <If when={Boolean(props.title)}>
                <Text class="line-clamp-2 text-lg font-semibold text-foreground" maxFontSizeMultiplier={1.6} role="header">
                  {props.title ?? ""}
                </Text>
              </If>
              <If when={Boolean(props.subtitle)}>
                <Text class="line-clamp-2 text-sm text-muted-foreground" maxFontSizeMultiplier={1.5}>
                  {props.subtitle ?? ""}
                </Text>
              </If>
            </View>
            {props.headerTrailing}
            <GlassButton
              icon="x"
              size="sm"
              tone="muted-foreground"
              label={props.closeLabel ?? tr("Close", "关闭")}
              onPress={props.onClose}
            />
          </View>
        </If>
        <View class={fixedHeight() ? "min-h-0 flex-1" : "shrink"}>{props.children}</View>
        <If when={Boolean(props.footer)}>
          <View class="border-t border-border px-4 pt-3">{props.footer}</View>
        </If>
      </View>
    </Sheet>
  );
}
