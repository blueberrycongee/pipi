import { platform, signal, Text, View } from "nsh";
import { Button as BaseButton, Popover } from "nsh/base";
import { tr } from "../lib/i18n";
import { personalAgents } from "../store/app";
import { IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FOCUS_RING, POPUP, PRESS } from "../ui/styles";
import { uiMinHeight, uiType } from "../ui/typography";
import { openCreate } from "./create-sheet";
import { canCreateGroup } from "./create-sheet-model";

function CreateMenuItem(props: {
  testID: string;
  icon: IconName;
  label: string;
  hint?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <BaseButton
      testID={props.testID}
      role="menuitem"
      disabled={props.disabled}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`${uiMinHeight(32)} w-full flex-row items-center gap-2.5 rounded-lg corner-squircle px-2.5 py-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent focus-visible:bg-accent active:bg-accent disabled:opacity-45`}
    >
      <Icon name={props.icon} size={14} tone="muted-foreground" class="shrink-0" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`truncate ${uiType("sm")} text-foreground`}>{props.label}</Text>
        <If when={Boolean(props.hint)}>
          <Text class={`truncate ${uiType("2xs")} text-subtle`}>{props.hint}</Text>
        </If>
      </View>
    </BaseButton>
  );
}

/**
 * The restrained `+` entry popover shared by both the wide sidebar header and
 * the 92pt narrow rail footer: routes straight to New Super Agent, New Group,
 * or local bot import with zero intermediate browse screen.
 */
export function CreateMenuPopover(props: {
  testID: string;
  placement: "top" | "bottom";
  align?: "start" | "center" | "end";
  offset?: number;
  margin?: number;
  tipPlacement?: "top" | "bottom" | "left" | "right";
  buttonClass?: string;
}) {
  const open = signal(false);
  const align = () => props.align ?? "end";

  const agentCount = () => {
    const ids = new Set<string>(["default"]);
    for (const persona of personalAgents()) ids.add(persona.personaId ?? "default");
    return ids.size;
  };
  const groupAllowed = () => canCreateGroup(agentCount());

  const run = (fn: () => void) => {
    open.set(false);
    fn();
  };

  return (
    <Popover
      open={open()}
      onOpenChange={(event) => open.set(event.open)}
      placement={props.placement}
      align={align()}
      offset={props.offset ?? 6}
      margin={props.margin ?? 12}
      closeOnEscape
      closeOnPressOutside
      popupClass={`w-56 p-1 ${POPUP}`}
      popupStyle={popupStyle(props.placement, align())}
      popupStartingStyle={popupHiddenStyle(props.placement, align())}
      popupEndingStyle={popupLeavingStyle(props.placement, align())}
      trigger={
        <IconButton
          testID={props.testID}
          icon="plus"
          size="sm"
          label={tr("New Super Agent or Group", "新建 Super Agent 或群聊")}
          tipPlacement={props.tipPlacement}
          selected={open()}
          tooltip={open() ? false : undefined}
          class={props.buttonClass}
        />
      }
    >
      <View testID="create-menu" role="menu" class="gap-0.5">
        <CreateMenuItem
          testID="create-menu-agent"
          icon="plus"
          label={tr("New Super Agent", "新建 Super Agent")}
          onPress={() => run(() => openCreate({ view: "agent" }))}
        />
        <CreateMenuItem
          testID="create-menu-group"
          icon="agents"
          label={tr("New Group", "发起群聊")}
          hint={groupAllowed() ? undefined : tr("Needs at least 2 Super Agents", "至少需要 2 位 Super Agent")}
          disabled={!groupAllowed()}
          onPress={() => run(() => openCreate({ view: "group" }))}
        />
        <View class="mx-2 my-1 h-px bg-border" />
        <CreateMenuItem
          testID="create-menu-import"
          icon="sparkle"
          label={
            platform.os === "macos"
              ? tr("Import from this Mac…", "从本机导入…")
              : tr("Import from this computer…", "从本机导入…")
          }
          onPress={() => run(() => openCreate({ view: "import" }))}
        />
      </View>
    </Popover>
  );
}
