import { cleanup, createAnimatedValue, effect, keymap, Overlay, platform, reduceMotion, signal, Text, token, View } from "nsh";
import type { InputRef } from "nsh";
import { AlertDialog, Button as BaseButton, Input, Popover } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { thinkingText, tr } from "../lib/i18n";
import { COAT_IDS, COATS } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import { topBarHeight } from "../lib/layout";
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
  wallpaper,
} from "../store/app";
import { backend } from "../store/backend";
import { Icon } from "../ui/Icon";
import { EASING, popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FOCUS_RING, GLASS_REGULAR, POPUP, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiRowHeight, uiType } from "../ui/typography";
import { dedupeModelLabel } from "./ModelPicker";
import { PersonaAvatar } from "./PersonaAvatar";

const AVATAR_SIZE = 48;
const NAMEPLATE_OVERLAP = 8;
const HEADER_TOP = 6;
const HEADER_BOTTOM_GAP = 16;

/** Room a persona conversation leaves under the title bar for the floating identity. */
export function personaHeaderClearance() {
  return HEADER_TOP + AVATAR_SIZE - NAMEPLATE_OVERLAP + uiRowHeight(28) + HEADER_BOTTOM_GAP;
}

/** Local cushion padding around the centered avatar + nameplate silhouette. */
const HALO_PAD_X = 36;
const HALO_PAD_TOP = 20;
const HALO_PAD_BOTTOM = 28;
const HALO_DEFAULT_WIDTH = 88;
const HALO_STEPS = 12;
/**
 * `radial-gradient` maps 100% to the box's farthest corner, so the nearest
 * straight edge sits at 1/sqrt(2) (~70.7%). Reaching exact alpha 0 by 66%
 * guarantees zero rectangular clipping on every edge and corner.
 */
const HALO_EDGE = 0.66;
/** `maskImage` (which also feathers `backdropFilter` without system tint) is supported on macOS. */
const SUPPORTS_RADIAL_BLUR_MASK = platform.os === "macos";

const smoothstep = (t: number) => t * t * (3 - 2 * t);
const alphaHex = (alpha: number) =>
  Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");

/**
 * Eased radial falloff from `peak` inside `core` down to exact 0 at `edge`
 * (strictly inside `1/sqrt(2)` so the cushion dissolves before any box edge).
 */
function radialStops(baseHex: string, peak: number, core: number, edge: number): string {
  const stops = [`${baseHex}${alphaHex(peak)} 0%`, `${baseHex}${alphaHex(peak)} ${Math.round(core * 1000) / 10}%`];
  for (let i = 1; i <= HALO_STEPS; i++) {
    const t = i / HALO_STEPS;
    const pos = Math.round((core + (edge - core) * t) * 1000) / 10;
    const falloff = 1 - smoothstep(t);
    const alpha = peak * falloff * Math.pow(falloff, 0.5);
    stops.push(`${baseHex}${alphaHex(alpha)} ${pos}%`);
  }
  stops.push(`${baseHex}00 100%`);
  return stops.join(", ");
}

/** Gentle inner page-colored mist tucked behind the avatar + nameplate core. */
function personaHaloWash(overWallpaper: boolean, badgeWidth: number): string {
  const base = String(token("background")).slice(0, 7);
  const haloWidth = badgeWidth + HALO_PAD_X * 2;
  const edge = SUPPORTS_RADIAL_BLUR_MASK ? 0.58 : HALO_EDGE;
  const core = Math.min(edge - 0.2, Math.max(0.16, ((badgeWidth - 28) / haloWidth) * Math.SQRT1_2));
  const peak = overWallpaper
    ? SUPPORTS_RADIAL_BLUR_MASK
      ? 0.24
      : 0.52
    : SUPPORTS_RADIAL_BLUR_MASK
      ? 0.4
      : 0.88;
  return `radial-gradient(ellipse at 50% 52%, ${radialStops(base, peak, core, edge)})`;
}

/** Radial alpha mask feathering the localized backdrop blur smoothly to zero inside its bounds. */
function personaHaloBlurMask(badgeWidth: number): string {
  const haloWidth = badgeWidth + HALO_PAD_X * 2;
  const core = Math.min(0.44, Math.max(0.22, ((badgeWidth - 16) / haloWidth) * Math.SQRT1_2));
  return `radial-gradient(ellipse at 50% 52%, ${radialStops("#000000", 1, core, HALO_EDGE)})`;
}

function capsuleSurface(active: boolean) {
  const tint = platform.os === "linux" ? "bg-popover" : active ? "bg-popover/96 dark:bg-popover/90" : "bg-popover/84 dark:bg-popover/78";
  return `rounded-full border-[0.5px] ${active ? "border-hairline-hover" : "border-hairline"} shadow-popover transition-colors duration-200 ease-out-quint motion-reduce:transition-none ${tint}`;
}

async function confirmDeletePersona(sessionId: string, title: string) {
  const { action } = await AlertDialog.show({
    title: tr("Delete this personal agent?", "删除此个人智能体？"),
    description: tr(
      `“${title}”, its PERSONA.md, MEMORY.md and avatar will be removed from this Mac. Sessions it started are kept. This cannot be undone.`,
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
 * The personal agent's identity floating over its conversation: a prominent
 * circular avatar with a small frosted nameplate tucked onto its lower edge.
 * The avatar chooses a picture; the name edits inline. At rest the badge is
 * just those two shapes — its `…` arrives with the pointer, keyboard focus, or
 * its own open menu.
 */
export function PersonaHeader(props: { reading?: boolean }) {
  const editing = signal(false);
  const name = signal("");
  const nameWidth = signal(0);
  const badgeWidth = signal(HALO_DEFAULT_WIDTH);
  const inputRef = signal<InputRef | undefined>(undefined);
  const hovered = signal(false);
  const menuOpen = signal(false);
  const avatarOpen = signal(false);
  const hoverAmount = createAnimatedValue(0);
  const persona = () => activePersonaSession();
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
      ...runMenuItems(),
      { type: "separator" },
      { label: tr("Open PERSONA.md", "打开 PERSONA.md"), onSelect: () => void openLocalFile(`${dir}/PERSONA.md`) },
      { label: tr("Open MEMORY.md", "打开 MEMORY.md"), onSelect: () => void openLocalFile(`${dir}/MEMORY.md`) },
      { type: "separator" },
      { label: tr("New Conversation", "新建对话"), onSelect: () => void newPersonaConversation() },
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
    void Menu.popup(menuItems()).then(
      () => {
        if (ticket === menuTicket) menuOpen.set(false);
      },
      () => {
        if (ticket === menuTicket) menuOpen.set(false);
      },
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
  /**
   * How the conversation runs — the engine, the model, how deep it thinks, and
   * whatever model-adjacent selector that engine reports — lives on the
   * identity. These were chips on the composer's toolbar; a personal agent's
   * composer is now a message bar with no toolbar, so the avatar, the one
   * thing on screen that already says who this conversation is with, is where
   * they are chosen. Each one opens the platform's own menu, checked at the
   * value in use.
   */
  const runModel = () => draftModel() ?? sessionState()?.model;
  const modelKey = () => {
    const model = runModel();
    return model ? `${model.provider}/${model.id}` : "";
  };
  const engineMenuItems = (): MenuItem[] =>
    availableAgents()
      .filter((agent) => agent.id === activeAgentId() || (agent.enabled !== false && agent.available))
      .map((agent) => ({ label: agent.name, checked: agent.id === activeAgentId(), onSelect: () => void switchAgentHarness(agent.id) }));
  const modelMenuItems = (): MenuItem[] =>
    availableModels().map((model) => ({
      label: dedupeModelLabel(model.name || model.id, activeAgent().name),
      checked: `${model.provider}/${model.id}` === modelKey(),
      onSelect: () => void chooseModel(model),
    }));
  const thinkingMenuItems = (): MenuItem[] => {
    const level = draftThinkingLevel() ?? sessionState()?.thinkingLevel;
    return thinkingLevels().map((option) => ({ label: thinkingText(option).label, checked: option === level, onSelect: () => void chooseThinkingLevel(option) }));
  };
  const configChoices = (config: SessionModelConfig) =>
    config.type === "boolean"
      ? [{ value: true, name: tr("On", "开启") }, { value: false, name: tr("Off", "关闭") }]
      : (config.options ?? []);
  const configMenuItems = (config: SessionModelConfig): MenuItem[] =>
    configChoices(config).map((choice) => ({
      label: choice.name,
      checked: choice.value === config.currentValue,
      onSelect: () => void chooseModelConfig(config.id, choice.value),
    }));
  /** The run controls as the identity's own menu rows, each a submenu checked at the value in use. */
  const runMenuItems = (): MenuItem[] => [
    { type: "separator" },
    { label: tr("Engine", "引擎"), submenu: engineMenuItems() },
    { label: tr("Model", "模型"), submenu: modelMenuItems() },
    ...(thinkingLevels().length > 1 ? [{ label: tr("Thinking", "思考深度"), submenu: thinkingMenuItems() }] : []),
    ...(sessionState()?.modelConfigs ?? []).map((config) => ({ label: config.name, submenu: configMenuItems(config) })),
  ];
  const avatarLift = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [0, -1.5] });
  const avatarScale = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [1, 1.045] });
  const badgeHeight = () => AVATAR_SIZE - NAMEPLATE_OVERLAP + uiRowHeight(28);
  const haloWidth = () => Math.max(HALO_DEFAULT_WIDTH, badgeWidth()) + HALO_PAD_X * 2;
  const haloHeight = () => badgeHeight() + HALO_PAD_TOP + HALO_PAD_BOTTOM;
  const overWallpaper = () => Boolean(wallpaper());

  return (
    <>
      <If when={Boolean(persona()) && props.reading}>
        <View
          class="pointer-events-none absolute inset-x-0 z-10 items-center"
          style={{ top: Math.max(0, topBarHeight() + HEADER_TOP - HALO_PAD_TOP) }}
        >
          <View
            testID="persona-header-scrim"
            class="pointer-events-none relative"
            style={{ width: haloWidth(), height: haloHeight() }}
          >
            <If when={SUPPORTS_RADIAL_BLUR_MASK}>
              <View
                class="pointer-events-none absolute inset-0"
                style={{
                  backdropFilter: "blur(16px) saturate(130%)",
                  maskImage: personaHaloBlurMask(Math.max(HALO_DEFAULT_WIDTH, badgeWidth())),
                }}
              />
            </If>
            <View
              class="pointer-events-none absolute inset-0"
              style={{
                backgroundImage: personaHaloWash(overWallpaper(), Math.max(HALO_DEFAULT_WIDTH, badgeWidth())),
              }}
            />
          </View>
        </View>
      </If>
      <If when={Boolean(persona())}>
        <View
          testID="persona-header"
          class="pointer-events-none absolute inset-x-0 z-20 items-center"
          style={{ top: topBarHeight() + HEADER_TOP }}
        >
          <View
            testID="persona-header-hitarea"
            class="group pointer-events-auto items-center"
            onLayout={(e) => {
              const width = Math.ceil(e.bounds.size.width);
              if (width > 0 && width !== badgeWidth()) badgeWidth.set(width);
            }}
            onMouseEnter={() => driveHover(true)}
            onMouseLeave={() => driveHover(false)}
          >
            <Popover
              open={avatarOpen()}
              onOpenChange={(e) => avatarOpen.set(e.open)}
              placement="bottom"
              align="center"
              offset={22}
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
                  class={`size-12 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING}`}
                  style={{ transform: [{ translateY: avatarLift }, { scale: avatarScale }] }}
                >
                  <View class="size-12 overflow-hidden rounded-full border-[0.5px] border-hairline bg-card shadow-raised">
                    <PersonaAvatar
                      avatar={() => persona()?.avatar}
                      coat={coat}
                      size={34}
                      mood={playful() ? "happy" : "idle"}
                      still={!playful()}
                      testID="persona-header-avatar"
                    />
                  </View>
                  <View
                    testID="persona-avatar-edit-hint"
                    class="pointer-events-none absolute -right-0.5 -top-0.5 size-4 items-center justify-center rounded-full border-[0.5px] border-hairline bg-popover shadow-raised"
                    style={{ opacity: hoverAmount }}
                  >
                    <Icon name="image" size={9} tone="muted-foreground" />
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
            <View
              testID="persona-header-capsule"
              class={`pointer-events-auto -mt-2 ${uiHeight(28)} min-w-20 max-w-60 flex-row items-center px-1 ${capsuleSurface(active())}`}
              style={GLASS_REGULAR}
            >
              <View class="w-5 shrink-0" />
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
                    class={`${uiHeight(24)} rounded-full px-1 text-center ${uiType("sm")} font-medium text-foreground caret-brand`}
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
                  class={`${uiHeight(24)} max-w-44 items-center justify-center rounded-full px-1 ${PRESS} ${FOCUS_RING}`}
                >
                  <Text class={`truncate text-center ${uiType("sm")} font-medium text-foreground`}>{title()}</Text>
                </BaseButton>
              )}
              <View class="w-5 shrink-0 items-center justify-center">
                <BaseButton
                  testID="persona-actions-button"
                  onPress={openActions}
                  accessibilityLabel={tr("Personal agent actions", "个人智能体操作")}
                  tooltip={tip(tr("Personal agent actions", "个人智能体操作"))}
                  hitSlop={4}
                  class={`size-5 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent transition-opacity duration-200 ease-out-quint motion-reduce:transition-none`}
                  style={{ opacity: editing() || menuOpen() ? 1 : hoverAmount }}
                  focusVisibleStyle={{ opacity: 1 }}
                >
                  <Icon name="more" size={12} tone="muted-foreground" />
                </BaseButton>
              </View>
            </View>
          </View>
        </View>
      </If>
    </>
  );
}
