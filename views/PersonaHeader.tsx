import { cleanup, createAnimatedValue, effect, keymap, Overlay, platform, reduceMotion, signal, Text, View } from "nsh";
import type { InputRef, ViewRef } from "nsh";
import { AlertDialog, Button as BaseButton, Input, Popover } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { thinkingText, tr } from "../lib/i18n";
import { COAT_IDS, COATS } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import { topBarHeight } from "../lib/layout";
import type { DaemonSession } from "../pi/daemon";
import type { SessionModelConfig } from "../pi/protocol";
import {
  activeAgent,
  activeAgentId,
  activePersonaSession,
  availableAgents,
  availableModels,
  chooseModel,
  chooseModelConfig,
  chooseThinkingLevel,
  deletePersonalAgent,
  draftModel,
  draftThinkingLevel,
  personaCoatOf,
  newPersonaConversation,
  openLocalFile,
  renamePersonalAgent,
  resetPersonalAgentAvatar,
  sessionState,
  setPersonalAgentAvatar,
  setPersonalAgentCoat,
  switchAgentHarness,
  thinkingLevels,
  toast,
} from "../store/app";
import { backend } from "../store/backend";
import { Icon } from "../ui/Icon";
import { EASING, popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FOCUS_RING, GLASS_REGULAR, POPUP, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiRowHeight, uiType } from "../ui/typography";
import { dedupeModelLabel } from "./ModelPicker";
import { PersonaAvatar } from "./PersonaAvatar";

const PILL_HEIGHT = 36;
const AVATAR_SIZE = 28;
const HEADER_TOP = 8;
const HEADER_BOTTOM_GAP = 14;

/** Room a persona conversation leaves under the title bar for the floating identity. */
export function personaHeaderClearance() {
  return HEADER_TOP + uiRowHeight(PILL_HEIGHT) + HEADER_BOTTOM_GAP;
}

/** Native Liquid Glass on macOS, a frosted fallback on Windows, and a solid surface on Linux. */
const PILL_GLASS =
  platform.os === "macos" ? GLASS_REGULAR : platform.os === "windows" ? { backdropFilter: "blur(24px) saturate(170%)" } : undefined;

function capsuleSurface(active: boolean) {
  const tint =
    platform.os === "linux"
      ? "bg-popover"
      : platform.os === "windows"
        ? active
          ? "bg-popover/88 dark:bg-popover/84"
          : "bg-popover/76 dark:bg-popover/72"
        : active
          ? "bg-popover/82 dark:bg-popover/78"
          : "bg-popover/66 dark:bg-popover/64";
  return `rounded-full border-[0.5px] ${active ? "border-hairline-hover" : "border-hairline"} shadow-field transition-colors duration-200 ease-out-quint motion-reduce:transition-none dark:shadow-field-dark ${tint}`;
}

function runModel() {
  return draftModel() ?? sessionState()?.model;
}

function modelKey() {
  const model = runModel();
  return model ? `${model.provider}/${model.id}` : "";
}

function engineMenuItems(): MenuItem[] {
  return availableAgents()
    .filter((agent) => agent.id === activeAgentId() || (agent.enabled !== false && agent.available))
    .map((agent) => ({ label: agent.name, checked: agent.id === activeAgentId(), onSelect: () => void switchAgentHarness(agent.id) }));
}

function modelMenuItems(): MenuItem[] {
  const agentName = activeAgent().name;
  const current = modelKey();
  return availableModels().map((model) => ({
    label: dedupeModelLabel(model.name || model.id, agentName),
    checked: `${model.provider}/${model.id}` === current,
    onSelect: () => void chooseModel(model),
  }));
}

function thinkingMenuItems(): MenuItem[] {
  const level = draftThinkingLevel() ?? sessionState()?.thinkingLevel;
  return thinkingLevels().map((option) => ({
    label: thinkingText(option).label,
    checked: option === level,
    onSelect: () => void chooseThinkingLevel(option),
  }));
}

function configChoices(config: SessionModelConfig) {
  return config.type === "boolean"
    ? [{ value: true, name: tr("On", "开启") }, { value: false, name: tr("Off", "关闭") }]
    : (config.options ?? []);
}

function configMenuItems(config: SessionModelConfig): MenuItem[] {
  return configChoices(config).map((choice) => ({
    label: choice.name,
    checked: choice.value === config.currentValue,
    onSelect: () => void chooseModelConfig(config.id, choice.value),
  }));
}

/**
 * How the conversation runs — the engine, the model, how deep it thinks, and
 * whatever model-adjacent selector that engine reports — as native submenus
 * checked at the value in use. Shared between `PersonaHeader` and the empty
 * persona welcome stage.
 */
export function personaRunMenuItems(): MenuItem[] {
  return [
    { label: tr("Engine", "引擎"), submenu: engineMenuItems() },
    { label: tr("Model", "模型"), submenu: modelMenuItems() },
    ...(thinkingLevels().length > 1 ? [{ label: tr("Thinking", "思考深度"), submenu: thinkingMenuItems() }] : []),
    ...(sessionState()?.modelConfigs ?? []).map((config) => ({ label: config.name, submenu: configMenuItems(config) })),
  ];
}

/** Compact summary of the active personal agent's engine, model, thinking depth, and model configs. */
export function personaRunSummary(): string {
  const agentName = activeAgent().name;
  const parts = [agentName];
  const model = runModel();
  if (model && model.provider !== "unknown") {
    parts.push(dedupeModelLabel(model.name || model.id, agentName));
  }
  const level = draftThinkingLevel() ?? sessionState()?.thinkingLevel;
  if (thinkingLevels().length > 1 && level && level !== "off") {
    parts.push(thinkingText(level).label);
  }
  for (const config of sessionState()?.modelConfigs ?? []) {
    if (config.type === "boolean") {
      if (config.currentValue) parts.push(config.name);
    } else {
      const choice = configChoices(config).find((item) => item.value === config.currentValue);
      if (choice?.name) parts.push(choice.name);
    }
  }
  return parts.join(" · ");
}

async function confirmDeletePersona(sessionId: string, title: string) {
  const { action } = await AlertDialog.show({
    title: tr("Delete this personal agent?", "删除此个人智能体？"),
    description: tr(
      `“${title}”, its PERSONA.md, MEMORY.md and avatar will be removed from this device. Sessions it started are kept. This cannot be undone.`,
      `“${title}”及其 PERSONA.md、MEMORY.md 和头像将从此设备移除；它发起的编码会话会保留。该操作无法撤销。`,
    ),
    actions: [
      { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      { label: tr("Delete", "删除"), role: "destructive", id: "delete" },
    ],
  });
  if (action === "delete") await deletePersonalAgent(sessionId);
}

/**
 * The personal agent's identity floating over its conversation: one slim,
 * concentric Liquid Glass pill. The avatar chooses a picture or coat, the name
 * edits inline, and the quiet `…` holds how the conversation runs — brightening
 * with the pointer, keyboard focus, or its own open menu without ever moving
 * the pill's geometry.
 */
type PersonaHeaderSession = Pick<DaemonSession, "id" | "title" | "cwd" | "persona" | "personaId" | "avatar" | "coat" | "description">;

export function PersonaHeader(props: { reading?: boolean; persona?: () => PersonaHeaderSession | undefined; topInset?: number; runMenuItems?: () => MenuItem[]; showNewConversation?: boolean }) {
  const editing = signal(false);
  const name = signal("");
  const nameWidth = signal(0);
  const inputRef = signal<InputRef | undefined>(undefined);
  const actionsRef = signal<ViewRef | undefined>(undefined);
  const hovered = signal(false);
  const menuOpen = signal(false);
  const avatarOpen = signal(false);
  const hoverAmount = createAnimatedValue(0);
  const persona = () => props.persona?.() ?? activePersonaSession();
  const title = () => persona()?.title || "Pip";

  const driveHover = (on: boolean) => {
    if (hovered() === on) return;
    hovered.set(on);
    void hoverAmount.stop();
    if (reduceMotion()) {
      hoverAmount.set(on ? 1 : 0);
      return;
    }
    void hoverAmount.timing(on ? 1 : 0, { duration: 180, easing: EASING.entrance });
  };
  let menuTicket = 0;
  cleanup(() => {
    menuTicket++;
    void hoverAmount.stop();
  });

  const beginEdit = () => {
    name.set(title());
    editing.set(true);
  };
  const cancelEdit = () => {
    name.set(title());
    editing.set(false);
  };
  const commitEdit = () => {
    if (!editing()) return;
    const id = persona()?.id;
    const next = name().trim();
    editing.set(false);
    if (id && next && next !== title()) void renamePersonalAgent(id, next);
  };
  effect(() => {
    if (!editing()) return;
    cleanup(keymap.bind("escape", cancelEdit, { when: "always" }));
  });

  const chooseAvatar = async () => {
    const id = persona()?.id;
    if (!id) return;
    avatarOpen.set(false);
    try {
      const picked = backend().pickImage
        ? await backend().pickImage!(tr("Choose avatar", "选择头像"))
        : await backend().pickFile?.(tr("Choose avatar", "选择头像"), ["png", "jpg", "jpeg", "webp", "gif"]);
      if (picked) await setPersonalAgentAvatar(id, picked);
    } catch {
      toast("warning", tr("No image picker is available on this system.", "此系统没有可用的图片选择器。"));
    }
  };

  const menuItems = (): MenuItem[] => {
    const current = persona();
    if (!current) return [];
    const dir = current.cwd.replace(/\/$/, "");
    const personaId = current.personaId ?? "default";
    const deletable = personaId !== "default";
    return [
      { label: tr("Rename…", "重命名…"), onSelect: beginEdit },
      { label: tr("Change Avatar…", "更换头像…"), onSelect: () => avatarOpen.set(true) },
      { label: tr("Reset Avatar", "恢复默认头像"), disabled: !current.avatar, onSelect: () => void resetPersonalAgentAvatar(current.id) },
      { type: "separator" },
      ...(props.runMenuItems?.() ?? personaRunMenuItems()),
      { type: "separator" },
      { label: tr("Open PERSONA.md", "打开 PERSONA.md"), onSelect: () => void openLocalFile(`${dir}/PERSONA.md`) },
      { label: tr("Open MEMORY.md", "打开 MEMORY.md"), onSelect: () => void openLocalFile(`${dir}/MEMORY.md`) },
      { type: "separator" },
      ...(props.showNewConversation === false ? [] : [{ label: tr("New Conversation", "新建对话"), onSelect: () => void newPersonaConversation() }]),
      ...(deletable
        ? [
            { type: "separator" } as MenuItem,
            { label: tr("Delete Personal Agent…", "删除个人智能体…"), onSelect: () => void confirmDeletePersona(current.id, title()) },
          ]
        : []),
    ];
  };

  const openActions = () => {
    const ticket = ++menuTicket;
    menuOpen.set(true);
    const show = (at?: { x: number; y: number }) => {
      void Menu.popup(menuItems(), at).then(
        () => {
          if (ticket === menuTicket) menuOpen.set(false);
        },
        () => {
          if (ticket === menuTicket) menuOpen.set(false);
        },
      );
    };
    const button = actionsRef();
    if (!button) {
      show();
      return;
    }
    void button.measure().then(
      (placement) => {
        if (!placement) {
          show();
          return;
        }
        show({
          x: placement.pagePosition.x + placement.bounds.size.width / 2 - 12,
          y: placement.pagePosition.y + placement.bounds.size.height + 6,
        });
      },
      () => show(),
    );
  };

  const active = () => hovered() || editing() || menuOpen() || avatarOpen();
  const mascot = () => !persona()?.avatar;
  const playful = () => hovered() && mascot();
  const coat = () => personaCoatOf(persona());
  const chooseCoat = (next: (typeof COAT_IDS)[number]) => {
    const current = persona();
    if (!current) return;
    avatarOpen.set(false);
    if (current.coat || coat() !== next) void setPersonalAgentCoat(current.id, next);
  };
  const capsuleLift = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [0, -0.75] });
  const avatarLift = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [0, -0.75] });
  const avatarScale = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [1, 1.04] });
  const actionOpacity = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] });

  return (
    <If when={Boolean(persona()) && props.reading !== false}>
      <View
        testID="persona-header"
        class="pointer-events-none absolute inset-x-0 z-20 items-center"
        style={{ top: (props.topInset ?? topBarHeight()) + HEADER_TOP }}
      >
        <View
          testID="persona-header-hitarea"
          class="group pointer-events-auto rounded-full"
          onMouseEnter={() => driveHover(true)}
          onMouseLeave={() => driveHover(false)}
        >
          <View
            testID="persona-header-capsule"
            class={`pointer-events-auto ${uiHeight(PILL_HEIGHT)} max-w-72 flex-row items-center pl-1 pr-1.5 ${capsuleSurface(active())}`}
            style={{ ...(PILL_GLASS ?? {}), transform: [{ translateY: capsuleLift }] }}
          >
            <Popover
              open={avatarOpen()}
              onOpenChange={(e) => avatarOpen.set(e.open)}
              placement="bottom"
              align="center"
              offset={10}
              margin={12}
              closeOnEscape
              closeOnPressOutside
              popupClass={`${POPUP}`}
              popupStyle={popupStyle("bottom", "center")}
              popupStartingStyle={popupHiddenStyle("bottom", "center")}
              popupEndingStyle={popupLeavingStyle("bottom", "center")}
              trigger={
                <BaseButton
                  testID="persona-avatar-button"
                  accessibilityLabel={tr("Change avatar", "更换头像")}
                  tooltip={tip(tr("Change avatar", "更换头像"))}
                  hitSlop={4}
                  class={`relative size-7 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING}`}
                  style={{ transform: [{ translateY: avatarLift }, { scale: avatarScale }] }}
                >
                  <View class="size-7 overflow-hidden rounded-full border-[0.5px] border-hairline/70 bg-card/80 dark:bg-card/72">
                    <PersonaAvatar
                      avatar={() => persona()?.avatar}
                      coat={coat}
                      size={persona()?.avatar ? AVATAR_SIZE : 22}
                      mood={playful() ? "happy" : "idle"}
                      still={!playful()}
                      testID="persona-header-avatar"
                    />
                  </View>
                </BaseButton>
              }
            >
              <View testID="persona-avatar-picker" class="w-68 gap-2 p-2">
                <View class="flex-row flex-wrap justify-center gap-1">
                  {COAT_IDS.map((id) => {
                    const selected = () => coat() === id;
                    const label = () => tr(COATS[id].name.en, COATS[id].name.zh);
                    return (
                      <BaseButton
                        testID={`persona-coat-${id}`}
                        role="radio"
                        selected={selected()}
                        accessibilityLabel={label()}
                        tooltip={tip(label())}
                        onPress={() => chooseCoat(id)}
                        class={`size-11 items-center justify-center rounded-xl corner-squircle border ${PRESS} ${FOCUS_RING} ${
                          selected() ? "border-hairline-hover bg-accent" : "border-transparent hover:bg-accent"
                        }`}
                      >
                        <Pip size={30} coat={id} mood={selected() ? "happy" : "idle"} still={!selected()} />
                      </BaseButton>
                    );
                  })}
                </View>
                <View class="h-px bg-border" />
                <View class="flex-row items-center justify-center gap-1.5 pb-0.5">
                  <BaseButton
                    testID="persona-avatar-choose-image"
                    onPress={() => void chooseAvatar()}
                    class={`${uiHeight(28)} flex-row items-center gap-1.5 rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
                  >
                    <Icon name="image" size={12} tone="muted-foreground" />
                    <Text class={`${uiType("sm")} text-foreground`}>{tr("Choose Image…", "选择图片…")}</Text>
                  </BaseButton>
                  <If when={Boolean(persona()?.avatar)}>
                    <BaseButton
                      testID="persona-avatar-reset"
                      onPress={() => {
                        const current = persona();
                        avatarOpen.set(false);
                        if (current) void resetPersonalAgentAvatar(current.id);
                      }}
                      class={`${uiHeight(28)} items-center rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
                    >
                      <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Reset", "恢复默认")}</Text>
                    </BaseButton>
                  </If>
                </View>
              </View>
            </Popover>
            {editing() ? (
              <>
                <Input
                  ref={(ref) => {
                    if (ref) inputRef.set(ref);
                  }}
                  autoFocus
                  value={name()}
                  onChange={({ value }) => name.set(value)}
                  onSubmit={commitEdit}
                  onBlur={commitEdit}
                  scrollbar={false}
                  accessibilityLabel={tr("Personal agent name", "个人智能体名字")}
                  testID="persona-name-input"
                  class={`${uiHeight(28)} rounded-full px-2 text-center ${uiType("sm")} font-medium text-foreground caret-brand`}
                  style={{ width: Math.max(72, nameWidth() + 8) }}
                />
                <If when={inputRef()}>
                  {(field) => <Overlay anchor={field()} onPressOutside={commitEdit} onCancel={cancelEdit} />}
                </If>
              </>
            ) : (
              <BaseButton
                testID="persona-name-button"
                onPress={beginEdit}
                onLayout={(e) => {
                  const width = Math.ceil(e.bounds.size.width);
                  if (!editing() && width > 0 && width !== nameWidth()) nameWidth.set(width);
                }}
                accessibilityLabel={tr("Rename personal agent", "重命名个人智能体")}
                tooltip={tip(tr("Rename", "重命名"))}
                class={`${uiHeight(28)} max-w-44 items-center justify-center rounded-full pl-2 pr-2.5 ${PRESS} ${FOCUS_RING}`}
              >
                <Text class={`truncate text-center ${uiType("sm")} font-medium text-foreground`}>{title()}</Text>
              </BaseButton>
            )}
            <BaseButton
              ref={(ref) => {
                if (ref) actionsRef.set(ref);
              }}
              testID="persona-actions-button"
              onPress={openActions}
              accessibilityLabel={tr("Personal agent actions", "个人智能体操作")}
              tooltip={tip(tr("Personal agent actions", "个人智能体操作"))}
              hitSlop={4}
              class={`size-6 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent transition-opacity duration-200 ease-out-quint motion-reduce:transition-none`}
              style={{ opacity: editing() || menuOpen() || avatarOpen() ? 1 : actionOpacity }}
              focusVisibleStyle={{ opacity: 1 }}
            >
              <Icon name="more" size={12} tone="muted-foreground" />
            </BaseButton>
          </View>
        </View>
      </View>
    </If>
  );
}
