import { platform, type Point } from "nsh";
import { AlertDialog, type AlertDialogRole } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { tr } from "../lib/i18n";
import { hapticMedium } from "../lib/layout";

const DESTRUCTIVE_RE = /^(delete|remove|stop|disconnect|sign out|revoke|forget|删除|移除|停止|断开|退出|忘记)/i;

/**
 * The app's action list where the user asked for it: the desktops' popup
 * menu at the pointer (`onContextMenu`), a native bottom action sheet under a
 * held finger on touch screens (`onLongPress`), preserving destructive styling
 * and haptic feedback.
 */
export function popupMenu(items: readonly (MenuItem | null | undefined | false)[], at?: Point): void {
  if (platform.desktop) {
    void Menu.popup(items, at);
    return;
  }
  const choices: { label: string; role?: AlertDialogRole; onSelect?: () => void }[] = [];
  const collect = (list: readonly (MenuItem | null | undefined | false)[]) => {
    for (const item of list) {
      if (!item || ("type" in item && item.type === "separator") || !("label" in item) || !item.label || item.disabled) continue;
      if (item.submenu) collect(item.submenu);
      else {
        const destructive = ("destructive" in item && Boolean((item as { destructive?: boolean }).destructive)) || DESTRUCTIVE_RE.test(item.label);
        choices.push({ label: item.label, role: destructive ? "destructive" : undefined, onSelect: item.onSelect });
      }
    }
  };
  collect(items);
  if (!choices.length) return;
  hapticMedium();
  void AlertDialog.show({
    presentation: "actionSheet",
    actions: [
      ...choices.map((c, i) => ({ label: c.label, role: c.role, id: `a${i}` })),
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
    ],
  }).then(({ action }) => {
    if (action && action !== "cancel") choices[Number(action.slice(1))]?.onSelect?.();
  });
}
