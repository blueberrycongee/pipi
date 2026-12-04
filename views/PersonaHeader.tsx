import { cleanup, createAnimatedValue, effect, platform, reduceMotion, Scroll, signal, Text, untracked, View, windowSize, type ViewStyle } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import { tr } from "../lib/i18n";
import { COAT_IDS, COATS } from "../mascot/geometry";
import { topBarHeight } from "../lib/layout";
import type { DaemonSession } from "../pi/daemon";

import {
  activePersonaSession,
  personaCoatOf,
  newPersonaConversation,
  openLocalFile,
  renamePersonalAgent,
  resetPersonalAgentAvatar,
  setPersonalAgentAvatar,
  setPersonalAgentCoat,
  toast,
} from "../store/app";
import { backend } from "../store/backend";
import { personaDrawerOpen, setPersonaDrawerOpen } from "../store/triggers";
import { Button } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { EASING, popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, GLASS_REGULAR, POPUP, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiRowHeight, uiType } from "../ui/typography";

import { PersonaAvatar } from "./PersonaAvatar";
import { confirmDeletePersonalAgent } from "./PersonaDelete";
import { defaultPersonaEngineAdapter, personaAdapterRunSummary, PersonaRunPanel, type PersonaEngineAdapter } from "./PersonaEnginePanel";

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

/** The capsule's glass as last mounted, exported for headless resize tests. */
export const personaCapsuleGlassProbe = { glassEffect: "", backdropFilter: "" };

function probePersonaCapsuleStyle(style: ViewStyle): ViewStyle {
  personaCapsuleGlassProbe.glassEffect = style.glassEffect ?? "";
  personaCapsuleGlassProbe.backdropFilter = style.backdropFilter ?? "";
  return style;
}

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

/** Compact summary of the active personal agent's engine, model, thinking depth, and model configs. */
export function personaRunSummary(): string {
  return personaAdapterRunSummary(defaultPersonaEngineAdapter());
}

const PANEL_EDGE_MARGIN = 24;
const PANEL_MAX_WIDTH = 620;
const PANEL_NARROW_MAX_WIDTH = 380;
const DUO_MIN_WIDTH = 272 + 248 + 1;
const DUO_LEFT_MAX = 320;
const DUO_LEFT_MIN = 272;
const DUO_RIGHT_TARGET = 300;
const PANEL_DIVIDER = 1;

type PersonaHeaderSession = Pick<DaemonSession, "id" | "title" | "cwd" | "persona" | "personaId" | "avatar" | "coat" | "description">;

/**
 * What a Super Agent's identity panel holds, wherever it stands: its face and
 * coat, its name, its engine wing, and the doors to PERSONA.md, MEMORY.md, a new
 * conversation and deletion — one body for the split header's popover and the
 * window's centered `PersonaSettingsModal`.
 *
 * `open` is the surface it stands in (a popover or the layer): the name field is
 * seeded once per opening, and a close applies the valid draft the field's own
 * blur applies — Escape, a press outside and the panel's own close alike.
 */
export function PersonaPanelContent(props: {
  persona?: () => PersonaHeaderSession | undefined;
  open: () => boolean;
  topInset?: number;
  engineAdapter?: PersonaEngineAdapter | null;
  engineTestIDPrefix?: string;
  showNewConversation?: boolean;
  /** Width of the surface the panel belongs to (a split pane passes its own narrower measure). */
  availableWidth?: () => number;
  /** The panel's own ways out (`PERSONA.md`, a new conversation, deletion) hand the surface back. */
  onRequestClose: () => void;
}) {
  const name = signal("");
  const renaming = signal(false);
  const persona = () => props.persona?.() ?? activePersonaSession();
  const title = () => persona()?.title || "Pip";
  const engineAdapter = () => (props.engineAdapter === undefined ? defaultPersonaEngineAdapter() : props.engineAdapter);

  const normalizedName = () => name().replace(/\s+/g, " ").trim();
  const canSaveName = () => Boolean(normalizedName() && normalizedName() !== title() && !renaming());
  const commitName = () => {
    const current = persona();
    const next = normalizedName();
    if (!current?.id || !next || next === current.title || renaming()) return;
    renaming.set(true);
    void renamePersonalAgent(current.id, next).finally(() => renaming.set(false));
  };
  const commitNameOnBlur = () => commitName();

  // Seed the editor once per panel opening (and again if the panel now fronts
  // another persona) so a close never carries a stale draft into the next open.
  let wasOpen = false;
  let seededFor: string | undefined;
  effect(() => {
    const open = props.open();
    const id = persona()?.id;
    if (!open) {
      if (wasOpen) untracked(commitName);
      wasOpen = false;
      seededFor = undefined;
      return;
    }
    if (!wasOpen || seededFor !== id) {
      name.set(title());
      seededFor = id;
    }
    wasOpen = true;
  });

  const chooseAvatar = async () => {
    const id = persona()?.id;
    if (!id) return;
    try {
      const picked = backend().pickImage
        ? await backend().pickImage!(tr("Choose avatar", "选择头像"))
        : await backend().pickFile?.(tr("Choose avatar", "选择头像"), ["png", "jpg", "jpeg", "webp", "gif"]);
      if (picked) await setPersonalAgentAvatar(id, picked);
    } catch {
      toast("warning", tr("No image picker is available on this system.", "此系统没有可用的图片选择器。"));
    }
  };

  const coat = () => personaCoatOf(persona());
  const chooseCoat = (next: (typeof COAT_IDS)[number]) => {
    const current = persona();
    if (!current?.id) return;
    if (current.coat || coat() !== next) void setPersonalAgentCoat(current.id, next);
  };

  const availablePanelWidth = () => Math.max(240, Math.floor(props.availableWidth?.() ?? windowSize().width) - PANEL_EDGE_MARGIN);
  const hasEnginePanel = () => Boolean(engineAdapter());
  const duo = () => hasEnginePanel() && availablePanelWidth() >= DUO_MIN_WIDTH;
  const panelWidth = () => Math.min(duo() ? PANEL_MAX_WIDTH : PANEL_NARROW_MAX_WIDTH, availablePanelWidth());
  const leftWidth = () => {
    if (!duo()) return panelWidth();
    return Math.min(DUO_LEFT_MAX, Math.max(DUO_LEFT_MIN, panelWidth() - DUO_RIGHT_TARGET - PANEL_DIVIDER));
  };
  const engineWidth = () => (duo() ? panelWidth() - leftWidth() - PANEL_DIVIDER : panelWidth());
  const panelMaxHeight = () =>
    Math.max(420, windowSize().height - (props.topInset ?? topBarHeight()) - HEADER_TOP - uiRowHeight(PILL_HEIGHT) - 28);
  const runListMaxHeight = () => {
    const narrow = !duo();
    const cap = narrow ? 144 : 216;
    const floor = narrow ? 88 : 132;
    const reserve = narrow ? 560 : 360;
    return Math.max(floor, Math.min(cap, windowSize().height - reserve));
  };

  const openPersonaFile = (file: "PERSONA.md" | "MEMORY.md") => {
    const current = persona();
    if (!current?.id) return;
    props.onRequestClose();
    void openLocalFile(`${current.cwd.replace(/\/$/, "")}/${file}`);
  };
  const startNewConversation = () => {
    props.onRequestClose();
    void newPersonaConversation();
  };
  const removePersona = async () => {
    const current = persona();
    if (!current?.id) return;
    const deleted = await confirmDeletePersonalAgent(current.id, current.title || title());
    if (deleted) props.onRequestClose();
  };

  const footerAction = (testID: string, icon: IconName, label: string, onPress: () => void) => (
    <BaseButton
      testID={testID}
      accessibilityLabel={label}
      onPress={onPress}
      class={`${uiHeight(28)} shrink-0 flex-row items-center gap-1.5 rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
    >
      <Icon name={icon} size={12} tone="muted-foreground" />
      <Text class={`${uiType("xs")} text-muted-foreground`}>{label}</Text>
    </BaseButton>
  );

  const renderIdentityWing = () => (
    <View testID="persona-avatar-picker" class="items-center p-4" style={{ width: leftWidth() }}>
      <View class="size-18 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card shadow-raised">
        <PersonaAvatar avatar={() => persona()?.avatar} coat={coat} size={52} mood="happy" testID="persona-avatar-preview" />
      </View>

      <View testID="persona-coat-picker" class="mt-3 flex-row flex-wrap justify-center gap-1">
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
              class={`size-9 items-center justify-center rounded-xl corner-squircle border ${PRESS} ${FOCUS_RING} ${
                selected() ? "border-hairline-hover bg-accent" : "border-transparent hover:bg-accent"
              }`}
            >
              <PersonaAvatar size={25} coat={id} mood={selected() ? "happy" : "idle"} still={!selected()} accessibilityLabel={label()} />
            </BaseButton>
          );
        })}
      </View>

      <View class="mt-2 flex-row items-center justify-center gap-1.5">
        <BaseButton
          testID="persona-avatar-choose-image"
          onPress={() => void chooseAvatar()}
          class={`${uiHeight(24)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
        >
          <Icon name="image" size={11} tone="muted-foreground" />
          <Text class={`${uiType("xs")} text-muted-foreground`}>
            {persona()?.avatar ? tr("Change Image…", "更换图片…") : tr("Upload Image…", "上传图片…")}
          </Text>
        </BaseButton>
        <If when={Boolean(persona()?.avatar)}>
          <BaseButton
            testID="persona-avatar-reset"
            onPress={() => {
              const current = persona();
              if (current) void resetPersonalAgentAvatar(current.id);
            }}
            class={`${uiHeight(24)} flex-row items-center justify-center rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
          >
            <Text class={`${uiType("xs")} text-subtle`}>{tr("Reset", "恢复默认")}</Text>
          </BaseButton>
        </If>
      </View>

      <View class="mt-3 w-full flex-row items-center gap-1.5">
        <Input
          value={name()}
          placeholder={tr("Name", "名字")}
          accessibilityLabel={tr("Super Agent name", "Super Agent 名称")}
          testID="persona-name-input"
          onChange={({ value }) => name.set(value)}
          onSubmit={commitName}
          onBlur={commitNameOnBlur}
          class={`${uiHeight(32)} min-w-0 flex-1 rounded-lg corner-squircle px-3 text-center ${uiType("base")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />
        <Button
          size="sm"
          variant="secondary"
          testID="persona-name-save"
          disabled={!canSaveName()}
          label={tr("Save", "保存")}
          onPress={commitName}
        />
      </View>

      <If when={Boolean(persona()?.description?.trim())}>
        <Text testID="persona-description" class={`mt-2 line-clamp-3 text-center ${uiType("xs")} leading-relaxed text-muted-foreground`}>
          {persona()?.description}
        </Text>
      </If>
    </View>
  );

  const renderRunPanel = () => {
    const adapter = engineAdapter();
    if (!adapter) return null;
    return (
      <PersonaRunPanel
        testIDPrefix={props.engineTestIDPrefix ?? "persona-run"}
        adapter={adapter}
        active={() => props.open()}
        onClose={props.onRequestClose}
        panelWidth={engineWidth}
        listMaxHeight={runListMaxHeight}
      />
    );
  };

  const personaId = () => persona()?.personaId ?? "default";
  const deletable = () => personaId() !== "default";

  return (
    <View testID="persona-panel" class="flex-col" style={{ width: panelWidth(), maxHeight: panelMaxHeight() }}>
      <View testID="persona-edit-duo" class={duo() ? "flex-row items-stretch" : "w-full"}>
        {renderIdentityWing()}
        <If when={duo()}>
          <View class="w-px shrink-0 self-stretch bg-border/80" />
        </If>
        <If when={!duo() && hasEnginePanel()}>
          <View class="h-px bg-border/80" />
        </If>
        <If when={hasEnginePanel()}>
          <View testID="persona-engine-panel-host" class="shrink-0 bg-muted/28 dark:bg-muted/22" style={{ width: engineWidth() }}>
            {renderRunPanel()}
          </View>
        </If>
      </View>

      <View testID="persona-panel-footer" class="h-11 shrink-0 flex-row items-center justify-between gap-2 border-t border-border/80 px-2.5">
        <Scroll horizontal class="min-w-0 flex-1" contentClass="flex-row items-center gap-1 pr-1">
          {footerAction("persona-open-persona-md", "file", "PERSONA.md", () => openPersonaFile("PERSONA.md"))}
          {footerAction("persona-open-memory-md", "file", "MEMORY.md", () => openPersonaFile("MEMORY.md"))}
          <If when={props.showNewConversation !== false}>
            {footerAction("persona-new-conversation", "message", tr("New Conversation", "新建对话"), startNewConversation)}
          </If>
        </Scroll>
        <If when={deletable()}>
          <Button
            size="sm"
            variant="danger"
            icon="trash"
            testID="persona-delete-button"
            label={tr("Delete Super Agent…", "删除 Super Agent…")}
            onPress={() => void removePersona()}
          />
        </If>
      </View>
    </View>
  );
}

/**
 * The personal agent's identity floating over its conversation: one slim,
 * concentric Liquid Glass capsule. In the main conversation (`drawer`) it opens
 * and closes the Super Agent's side drawer — the identity panel itself stands in
 * the window's own layer (`PersonaSettingsModal`), opened by the drawer's gear
 * and engine row. In a split pane (`!drawer`) the capsule carries its panel in
 * a popover, as before.
 */
export function PersonaHeader(props: {
  reading?: boolean;
  persona?: () => PersonaHeaderSession | undefined;
  topInset?: number;
  engineAdapter?: PersonaEngineAdapter | null;
  engineTestIDPrefix?: string;
  showNewConversation?: boolean;
  /** Width of the surface the capsule belongs to (a split pane passes its own narrower measure). */
  availableWidth?: () => number;
  /**
   * The main conversation's header: a press on the capsule opens and closes the
   * Super Agent's drawer (as ⌘⇧I does); the identity panel opens from the drawer,
   * over the whole window.
   */
  drawer?: boolean;
}) {
  const panelOpen = signal(false);
  const hovered = signal(false);
  const hoverAmount = createAnimatedValue(0);
  const chevronProgress = createAnimatedValue(0);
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
  cleanup(() => {
    void hoverAmount.stop();
    void chevronProgress.stop();
  });

  // The capsule's chevron is a pure-transform 180° rotation: 180ms ease-out,
  // with reduced motion landing immediately on the settled state.
  effect(() => {
    const open = panelOpen();
    void chevronProgress.stop();
    if (reduceMotion()) {
      chevronProgress.set(open ? 1 : 0);
      return;
    }
    void chevronProgress.timing(open ? 1 : 0, { duration: 180, easing: EASING.out });
  });

  const active = () => hovered() || (!props.drawer && panelOpen());
  const mascot = () => !persona()?.avatar;
  const playful = () => hovered() && mascot();
  const coat = () => personaCoatOf(persona());

  const capsuleLift = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [0, -0.75] });
  const avatarLift = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [0, -0.75] });
  const avatarScale = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [1, 1.04] });
  const chevronRotate = chevronProgress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "180deg"] });

  /** The capsule itself: the avatar and the name, and in a split the panel's chevron. */
  const renderCapsule = () => (
    <BaseButton
      testID="persona-header-capsule"
      accessibilityLabel={props.drawer ? tr("Super Agent Panel", "Super Agent 面板") : tr("Edit Super Agent", "编辑 Super Agent")}
      tooltip={props.drawer ? tip(tr("Super Agent Panel", "Super Agent 面板"), "mod+shift+i", "bottom") : undefined}
      onPress={props.drawer ? () => setPersonaDrawerOpen(!personaDrawerOpen()) : undefined}
      class={`pointer-events-auto ${uiHeight(PILL_HEIGHT)} max-w-72 flex-row items-center pl-1 pr-1.5 ${capsuleSurface(active())}`}
      style={probePersonaCapsuleStyle({ ...(PILL_GLASS ?? {}), transform: [{ translateY: capsuleLift }] })}
    >
      <View
        testID="persona-header-avatar-frame"
        class="size-7 shrink-0 overflow-hidden rounded-full border-[0.5px] border-hairline/70 bg-card/80 dark:bg-card/72"
        style={{ transform: [{ translateY: avatarLift }, { scale: avatarScale }] }}
      >
        <PersonaAvatar
          avatar={() => persona()?.avatar}
          coat={coat}
          size={persona()?.avatar ? AVATAR_SIZE : 22}
          mood={playful() ? "happy" : "idle"}
          still={!playful()}
          testID="persona-header-avatar"
        />
      </View>
      <Text class={`max-w-44 truncate pl-2 pr-1.5 text-center ${uiType("sm")} font-medium text-foreground`}>{title()}</Text>
      <If when={!props.drawer}>
        <View testID="persona-header-chevron" class="size-4 shrink-0 items-center justify-center" style={{ transform: [{ rotate: chevronRotate }] }}>
          <Icon name="chevronDown" size={11} tone="subtle" />
        </View>
      </If>
    </BaseButton>
  );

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
          <If
            when={props.drawer}
            else={
              <Popover
                open={panelOpen()}
                onOpenChange={(e) => panelOpen.set(e.open)}
                placement="bottom"
                align="center"
                offset={10}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                popupClass={`overflow-hidden ${POPUP}`}
                popupStyle={popupStyle("bottom", "center")}
                popupStartingStyle={popupHiddenStyle("bottom", "center")}
                popupEndingStyle={popupLeavingStyle("bottom", "center")}
                trigger={renderCapsule()}
              >
                <PersonaPanelContent
                  persona={props.persona}
                  open={() => panelOpen()}
                  topInset={props.topInset}
                  engineAdapter={props.engineAdapter}
                  engineTestIDPrefix={props.engineTestIDPrefix}
                  showNewConversation={props.showNewConversation}
                  availableWidth={props.availableWidth}
                  onRequestClose={() => panelOpen.set(false)}
                />
              </Popover>
            }
          >
            {renderCapsule()}
          </If>
        </View>
      </View>
    </If>
  );
}
