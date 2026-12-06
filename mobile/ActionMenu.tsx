import { platform } from "nsh";
import type { JSX } from "nsh";
import { AlertDialog, Button, MenuButton } from "nsh/base";
import type { MenuButtonItem } from "nsh/base";
import { tr } from "../lib/i18n";
import { hapticLight } from "../lib/layout";

export async function chooseActionSheet(title: string, items: MenuButtonItem[], description?: string) {
  const { action } = await AlertDialog.show({
    title,
    description,
    presentation: "actionSheet",
    actions: [
      ...items.map(({ id, label, destructive }) => ({ id, label, role: destructive ? "destructive" as const : "default" as const })),
      { id: "cancel", label: tr("Cancel", "取消"), role: "cancel" },
    ],
  });
  return action === "cancel" ? undefined : action ?? undefined;
}

export function ActionMenu(props: {
  title: string;
  description?: string;
  items: MenuButtonItem[];
  accessibilityLabel: string;
  testID?: string;
  class?: string;
  onSelect: (id: string) => void;
  children?: JSX.Element;
}) {
  if (platform.os === "ios") {
    return (
      <MenuButton
        title={props.title}
        items={props.items}
        accessibilityLabel={props.accessibilityLabel}
        testID={props.testID}
        class={props.class}
        onSelect={({ id }) => props.onSelect(id)}
      >
        {props.children}
      </MenuButton>
    );
  }
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      class={props.class}
      onPress={async () => {
        hapticLight();
        const id = await chooseActionSheet(props.title, props.items, props.description);
        if (id) props.onSelect(id);
      }}
    >
      {props.children}
    </Button>
  );
}
