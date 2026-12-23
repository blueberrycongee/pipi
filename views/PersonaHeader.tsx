import { cleanup, computed, createAnimatedValue, effect, platform, reduceMotion, Scroll, signal, Text, untracked, View, windowSize, type ViewRef, type ViewStyle } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import { tr } from "../lib/i18n";
import type { CoatId } from "../mascot/geometry";
import { centeredBoxLeftInSafeSpan, hapticLight, paneTopInset, TITLE_BAR_HEIGHT, topChromeSafeSpans, VEIL_HEIGHT_PERSONA } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import type { DaemonSession } from "../pi/daemon";

import {
  activePersonaSession,
  currentView,
  daemonSessionOfId,
  personaCoatOf,
  openAgentSpace,
  renamePersonalAgent,
  resetPersonalAgentAvatar,
  setPersonalAgentAvatar,
  setPersonalAgentCoat,
  toast,
  togglePersonaInspector,
} from "../store/app";
import { backend } from "../store/backend";
import { pipListeningCompanion } from "../store/prefs";
import { isSplitOpen } from "../store/split";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { appForeground, EASING, LayerActive, popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, GLASS_ISLAND_INTERACTIVE, GLASS_ISLAND_STYLE, GLASS_ISLAND_SURFACE, LIQUID_GLASS_ANDROID, LIQUID_GLASS_IOS, LIQUID_GLASS_STYLE, LIQUID_GLASS_SURFACE, POPUP, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiRowHeight, uiType } from "../ui/typography";

import { ListeningNoteCanvas, PersonaAvatar, useListeningCompanion } from "./PersonaAvatar";
import { PersonaAvatarChoices } from "./PersonaAvatarChoices";
import { SurfaceActiveContext } from "./PipAdornments";
import { confirmDeletePersonalAgent } from "./PersonaDelete";
import {
  createPersonaRun,
  defaultPersonaEngineAdapter,
  PersonaRunPanel,
  type PersonaEngineAdapter,
} from "./PersonaEnginePanel";

const AVATAR_SIZE = 52;
const MASCOT_SIZE = 40;
const NAME_HEIGHT = 26;
const AVATAR_OVERLAP = -6;
const HEADER_TOP = platform.desktop ? 6 : 4;

const identityHeight = () => AVATAR_SIZE + AVATAR_OVERLAP + uiRowHeight(NAME_HEIGHT);

/**
 * On a phone the identity rides the conversation's own bar, between the way
 * back and the changes, at their height and on their glass — it is the bar's
 * title, as a contact is in Messages, not a second row under it.
 */
const ON_BAR = !platform.desktop;
const headerHeight = () => identityHeight();
const headerTop = (inset?: number) => (inset ?? paneTopInset()) + HEADER_TOP;

/** Room a persona conversation leaves below the phone bar, or below the desktop floating identity and top veil. */
export function personaHeaderClearance() {
  return ON_BAR ? 12 : VEIL_HEIGHT_PERSONA - TITLE_BAR_HEIGHT;
}

/** The main conversation's capsule, which toggles the drawer: a press on it is never a press outside the drawer. */
let drawerCapsule: ViewRef | undefined;
export const personaCapsuleRef = () => drawerCapsule;

/** The capsule's glass as last mounted, exported for headless resize tests. */
export const personaCapsuleGlassProbe = { glassEffect: "", backdropFilter: "" };

/** Primary `PersonaHeader` mount/unmount probe, exported for switch-stability regression tests. */
export const personaHeaderProbe = { mounts: 0, unmounts: 0, viewMounts: 0, viewUnmounts: 0, active: 0 };

function probePersonaCapsuleStyle(style: ViewStyle): ViewStyle {
  personaCapsuleGlassProbe.glassEffect = style.glassEffect ?? "";
  personaCapsuleGlassProbe.backdropFilter = style.backdropFilter ?? "";
  return style;
}

const PANEL_EDGE_MARGIN = 24;
const PANEL_NARROW_MAX_WIDTH = 380;
const PANEL_DIVIDER = 1;
const DUO_LEFT_WIDTH = 320;
const DUO_RIGHT_WIDTH = 368;
const PANEL_MAX_WIDTH = DUO_LEFT_WIDTH + PANEL_DIVIDER + DUO_RIGHT_WIDTH;
const DUO_MIN_WIDTH = PANEL_MAX_WIDTH;

type PersonaHeaderSession = Pick<DaemonSession, "id" | "title" | "cwd" | "persona" | "personaId" | "avatar" | "coat" | "description"> &
  Partial<Pick<DaemonSession, "status" | "starting" | "stopping">>;

/**
 * What a Super Agent's identity panel holds, wherever it stands: its face and
 * coat, its name on the left, the running engine and its models on the right,
 * and deletion — one body for the split header's popover and the window's centered
 * Agent Space. Only the popover carries quick engine switching
 * before the person opens the full space.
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
  /** Width of the surface the panel belongs to (a split pane passes its own narrower measure). */
  availableWidth?: () => number;
  /** It stands in the window's layer: a close button of its own, and no file doors (the drawer behind holds them). */
  inModal?: boolean;
  /** Optional custom handler for "Open Details" (SplitPane opens its own overlay inspector). */
  onOpenDetails?: (personaId: string) => void;
  /** The panel's own ways out (`PERSONA.md`, deletion, an engine switch) hand the surface back. */
  onRequestClose: () => void;
}) {
  const name = signal("");
  const renaming = signal(false);
  const leftHeight = signal(0);
  const persona = () => props.persona?.() ?? activePersonaSession();
  const title = () => persona()?.title || "Pip";
  const engineAdapter = () => (props.engineAdapter === undefined ? defaultPersonaEngineAdapter() : props.engineAdapter);
  const engineTestIDPrefix = props.engineTestIDPrefix ?? "persona-run";
  // The adaptive engine strip and the model wing on the right browse one engine together.
  const initialAdapter = untracked(engineAdapter);
  const run = initialAdapter ? createPersonaRun({ adapter: initialAdapter, active: () => props.open(), onClose: props.onRequestClose }) : undefined;
  const personaId = () => persona()?.personaId ?? "default";
  const deletable = () => personaId() !== "default";

  const normalizedName = () => name().replace(/\s+/g, " ").trim();
  const commitName = () => {
    const current = persona();
    const next = normalizedName();
    if (!current?.id || !next || next === current.title || renaming()) return;
    renaming.set(true);
    void renamePersonalAgent(current.id, next).finally(() => renaming.set(false));
  };

  // Seed the editor once per panel opening (and again if the panel now fronts
  // another persona) so a close never carries a stale draft into the next open.
  let wasOpen = false;
  let seededFor: string | undefined;
  effect(() => {
    const open = props.open();
    const id = persona()?.id;
    if (!open) {
      leftHeight.set(0);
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
  // A preset is a whole avatar choice, so picking one while a photograph is the face clears it.
  const chooseCoat = async (next: CoatId) => {
    const current = persona();
    if (!current?.id) return;
    if (current.avatar && !(await resetPersonalAgentAvatar(current.id))) return;
    if (current.coat || coat() !== next) await setPersonalAgentCoat(current.id, next);
  };

  const availablePanelWidth = () => Math.max(240, Math.floor(props.availableWidth?.() ?? windowSize().width) - PANEL_EDGE_MARGIN);
  const hasEnginePanel = () => Boolean(engineAdapter());
  const duo = () => hasEnginePanel() && availablePanelWidth() >= DUO_MIN_WIDTH;
  const panelWidth = () => Math.min(duo() ? PANEL_MAX_WIDTH : PANEL_NARROW_MAX_WIDTH, availablePanelWidth());
  const leftWidth = () => (duo() ? DUO_LEFT_WIDTH : panelWidth());
  const engineWidth = () => (duo() ? DUO_RIGHT_WIDTH : panelWidth());
  const footerHeight = () => (props.inModal ? 0 : 44);
  const panelMaxHeight = () =>
    Math.max(420, windowSize().height - headerTop(props.topInset) - headerHeight() - 28);
  const narrowRunPanelHeight = () =>
    Math.min(340, Math.max(180, panelMaxHeight() - Math.max(260, leftHeight()) - footerHeight() - 4));
  const runPanelHeight = () => Math.min(panelMaxHeight() - footerHeight(), Math.min(480, Math.max(leftHeight(), 420)));

  const removePersona = async () => {
    const current = persona();
    if (!current?.id) return;
    const deleted = await confirmDeletePersonalAgent(current.id, current.title || title());
    if (deleted) props.onRequestClose();
  };

  const closeButton = () => (
    <IconButton testID="persona-panel-close" icon="x" size="sm" label={tr("Close", "关闭")} tooltip={false} onPress={props.onRequestClose} />
  );
  const deleteButton = () => (
    <Button
      size="sm"
      variant="danger"
      icon="trash"
      testID="persona-delete-button"
      label={tr("Delete Super Agent…", "删除 Super Agent…")}
      onPress={() => void removePersona()}
    />
  );

  const renderIdentityWing = () => (
    <View
      testID="persona-avatar-picker"
      class={`relative items-center p-4 ${duo() ? "self-stretch" : "self-start"}`}
      style={{ width: leftWidth() }}
      onLayout={(e) => {
        const h = Math.round(e.bounds.size.height);
        if (h > 0 && h !== untracked(leftHeight)) leftHeight.set(h);
      }}
    >
      <If when={props.inModal && !duo()}>
        <View class="absolute right-3 top-3 z-10">{closeButton()}</View>
      </If>
      <View class="size-18 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card shadow-raised">
        <PersonaAvatar avatar={() => persona()?.avatar} coat={coat} size={52} mood="happy" testID="persona-avatar-preview" />
      </View>

      <View class="mt-3">
        <PersonaAvatarChoices
          testID="persona-coat-picker"
          coatTestID={(id) => `persona-coat-${id}`}
          imageTestID="persona-avatar-choose-image"
          coat={coat}
          image={() => persona()?.avatar}
          onChooseCoat={(id) => void chooseCoat(id)}
          onChooseImage={() => void chooseAvatar()}
        />
      </View>

      <Input
        value={name()}
        placeholder={tr("Name", "名字")}
        accessibilityLabel={tr("Super Agent name", "Super Agent 名称")}
        testID="persona-name-input"
        autoCorrect={false}
        onChange={({ value }) => name.set(value)}
        onSubmit={commitName}
        onBlur={commitName}
        class={`mt-3 ${uiHeight(32)} w-full rounded-lg corner-squircle px-3 text-center ${uiType("base")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
      />

      <If when={props.inModal && deletable()}>
        <View class={`${duo() ? "mt-auto pt-4" : "mt-4"} w-full items-center`}>{deleteButton()}</View>
      </If>
    </View>
  );

  const renderRunPanel = () => {
    const adapter = engineAdapter();
    if (!adapter || !run) return null;
    return (
      <PersonaRunPanel
        testIDPrefix={engineTestIDPrefix}
        adapter={adapter}
        run={run}
        headerMode="tabs"
        fillHeight={duo}
        headerAccessory={props.inModal && duo() ? closeButton() : undefined}
        active={() => props.open()}
        onClose={props.onRequestClose}
        panelWidth={engineWidth}
        panelHeight={() => (duo() ? undefined : narrowRunPanelHeight())}
      />
    );
  };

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
          <View
            testID="persona-engine-panel-host"
            class={`shrink-0 ${duo() ? "flex-col" : ""} bg-muted/28 dark:bg-muted/22`}
            style={{ width: engineWidth(), ...(duo() ? { height: runPanelHeight() } : {}) }}
          >
            {renderRunPanel()}
          </View>
        </If>
      </View>

      <If when={!props.inModal}>
        <View testID="persona-panel-footer" class="h-11 shrink-0 flex-row items-center justify-end border-t border-border/80 px-2.5">
          <BaseButton
            testID="persona-open-space"
            accessibilityLabel={tr("Open Details", "查看详情")}
            onPress={() => {
              props.onRequestClose();
              if (props.onOpenDetails) props.onOpenDetails(personaId());
              else openAgentSpace(personaId());
            }}
            class={`${uiHeight(30)} flex-row items-center gap-1.5 rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Open Details", "查看详情")}</Text>
            <Icon name="arrowRight" size={12} tone="muted-foreground" />
          </BaseButton>
        </View>
      </If>
    </View>
  );
}

/**
 * The phone bar's Super Agent identity: one embeddable Liquid Glass capsule,
 * constrained by the flex slot `ConversationBar` gives it rather than by its
 * own absolute position. A press is the direct door to Memory & Persona; the
 * quiet dot says the agent is running without spending a word or shifting width.
 */
export function MobilePersonaCapsule(props: {
  persona?: () => PersonaHeaderSession | undefined;
  working?: () => boolean;
  listening?: boolean | (() => boolean);
  onPress?: () => void;
}) {
  const persona = () => props.persona?.() ?? activePersonaSession();
  const title = () => persona()?.title || "Pip";
  const layerActive = LayerActive();
  const surfaceActive = SurfaceActiveContext().active;
  const listeningAllowed = () => (props.listening === undefined ? true : typeof props.listening === "function" ? props.listening() : props.listening);
  const working = () => {
    if (props.working?.()) return true;
    const current = persona();
    const live = current?.id ? daemonSessionOfId(current.id) : undefined;
    const status = live?.status ?? current?.status;
    return (
      status === "working" ||
      status === "blocked" ||
      live?.starting === true ||
      live?.stopping === true ||
      current?.starting === true ||
      current?.stopping === true
    );
  };
  const silenced = () =>
    !Boolean(persona()) ||
    reduceMotion() ||
    !appForeground() ||
    !layerActive() ||
    !surfaceActive() ||
    currentView().name === "settings" ||
    !listeningAllowed();
  const canListen = computed(() => !silenced() && !working() && pipListeningCompanion());
  const listening = useListeningCompanion({
    canListen,
    hardStop: () => silenced() || !pipListeningCompanion(),
    working,
    compact: true,
    probeLabel: "persona-header-listening",
    noteSize: () => 10,
    noteRise: () => -8,
    noteAnchor: () => ({ left: 34, top: -3 }),
  });

  const press = props.onPress
    ? () => {
        hapticLight();
        props.onPress?.();
      }
    : undefined;
  const actionLabel = () => `${title()} — ${tr("Memory & Persona", "记忆与设定")}`;
  const runningLabel = () => (working() ? tr("Working", "正在处理") : undefined);

  return (
    <If when={Boolean(persona())}>
      <View testID="persona-header" class="pointer-events-none min-w-0 max-w-full shrink items-center">
        <View testID="persona-header-hitarea" class="pointer-events-auto min-w-0 max-w-full shrink rounded-full">
          <View
            testID="persona-header-capsule"
            role={press ? "button" : undefined}
            accessibilityLabel={press ? actionLabel() : title()}
            accessibilityState={{ busy: working() }}
            onPress={press}
            hitSlop={4}
            ios={LIQUID_GLASS_IOS}
            android={LIQUID_GLASS_ANDROID}
            class={`h-11 min-w-0 max-w-full shrink flex-row items-center gap-2 overflow-hidden rounded-full pl-1.5 pr-3 ${LIQUID_GLASS_SURFACE} ${PRESS} ${FOCUS_RING} ${
              press ? "active:scale-[0.96] motion-reduce:active:scale-100" : ""
            }`}
            style={LIQUID_GLASS_STYLE}
          >
            <View testID="persona-header-avatar-frame" class="relative size-8 shrink-0 overflow-hidden rounded-full">
              <View class="size-full items-center justify-center" style={listening.swayStyle()}>
                <PersonaAvatar
                  avatar={() => persona()?.avatar}
                  coat={() => personaCoatOf(persona())}
                  size={persona()?.avatar ? 32 : 25}
                  mood={working() ? "work" : "idle"}
                  still
                  testID="persona-header-avatar"
                />
              </View>
              <If when={listening.mounted()}>
                <ListeningNoteCanvas testID="persona-header-listening-note" size={10} style={listening.noteStyle()} />
              </If>
            </View>
            <Text
              maxFontSizeMultiplier={1.4}
              adjustsFontSizeToFit
              minimumFontScale={0.78}
              class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}
            >
              {title()}
            </Text>
            <View
              testID={working() ? "persona-header-working" : undefined}
              accessibilityLabel={runningLabel()}
              class="size-1.5 shrink-0 rounded-full bg-brand"
              style={{ opacity: working() ? 1 : 0 }}
            />
          </View>
        </View>
      </View>
    </If>
  );
}

/**
 * The personal agent's identity floating over its conversation: its avatar
 * standing over a slim Liquid Glass name plate. In the main conversation
 * (`drawer`) it enters Agent Space directly. In a split pane (`!drawer`) it
 * keeps the light engine popover with one door into the full space.
 */
export function PersonaHeader(props: {
  reading?: boolean;
  persona?: () => PersonaHeaderSession | undefined;
  /** Whether this Super Agent is currently working/busy (suppresses the idle listening cue). */
  working?: () => boolean;
  /** Whether this pane owns the window's listening-along companion (defaults to true). */
  listening?: boolean | (() => boolean);
  topInset?: number;
  engineAdapter?: PersonaEngineAdapter | null;
  engineTestIDPrefix?: string;
  /** Width of the surface the capsule belongs to (a split pane passes its own narrower measure). */
  availableWidth?: () => number;
  /**
   * The main conversation's header: a press on the capsule opens and closes the
   * Super Agent's drawer (as ⌘⇧I does); the identity panel opens from the drawer,
   * over the whole window.
   */
  drawer?: boolean;
  /** Subtle focus dot shown on the name plate when split view is open and this pane is focused. */
  focused?: () => boolean;
  /** Notifies the enclosing `TopChrome` when the pointer enters or leaves the floating identity. */
  onHoverChange?: (hovered: boolean) => void;
  /** Split-pane details handler passed through to the quick popover's "Open Details" action. */
  onOpenDetails?: (personaId: string) => void;
}) {
  // A phone's identity is inline in `ConversationBar` (`MobilePersonaCapsule`),
  // never this second absolutely positioned layer under it.
  if (ON_BAR) return null;

  if (props.drawer) {
    personaHeaderProbe.mounts++;
    personaHeaderProbe.active++;
    cleanup(() => {
      personaHeaderProbe.unmounts++;
      personaHeaderProbe.active = Math.max(0, personaHeaderProbe.active - 1);
    });
  }

  const panelOpen = signal(false);
  const hovered = signal(false);
  const hoverAmount = createAnimatedValue(0);
  const chevronProgress = createAnimatedValue(0);
  const persona = () => props.persona?.() ?? activePersonaSession();
  const title = () => persona()?.title || "Pip";
  const layerActive = LayerActive();
  const surfaceActive = SurfaceActiveContext().active;
  const listeningAllowed = () => (props.listening === undefined ? true : typeof props.listening === "function" ? props.listening() : props.listening);
  const working = () => {
    if (props.working?.()) return true;
    const current = persona();
    const live = current?.id ? daemonSessionOfId(current.id) : undefined;
    const status = live?.status ?? current?.status;
    return (
      status === "working" ||
      status === "blocked" ||
      live?.starting === true ||
      live?.stopping === true ||
      current?.starting === true ||
      current?.stopping === true
    );
  };
  const headerSilenced = () =>
    !Boolean(persona()) ||
    props.reading === false ||
    reduceMotion() ||
    !appForeground() ||
    !layerActive() ||
    !surfaceActive() ||
    currentView().name === "settings" ||
    !listeningAllowed() ||
    (!props.drawer && panelOpen());
  const canListenHeader = computed(() => !headerSilenced() && !working() && pipListeningCompanion());
  const headerListening = useListeningCompanion({
    canListen: canListenHeader,
    hardStop: () => headerSilenced() || !pipListeningCompanion(),
    working,
    compact: true,
    probeLabel: "persona-header-listening",
    noteSize: () => 10,
    noteRise: () => -8,
    noteAnchor: () => ({ left: AVATAR_SIZE - 10, top: -3 }),
  });

  const driveHover = (on: boolean) => {
    if (hovered() === on) return;
    hovered.set(on);
    props.onHoverChange?.(on);
    void hoverAmount.stop();
    if (reduceMotion()) {
      hoverAmount.set(on ? 1 : 0);
      return;
    }
    void hoverAmount.timing(on ? 1 : 0, { duration: 180, easing: EASING.entrance });
  };
  cleanup(() => {
    if (untracked(hovered)) props.onHoverChange?.(false);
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

  const photo = () => Boolean(persona()?.avatar);
  const playful = () => hovered() && !photo();
  const coat = () => personaCoatOf(persona());
  const islandStyle = () => glassDuringResize(GLASS_ISLAND_STYLE);

  const capsuleLift = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [0, -0.75] });
  const avatarLift = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [0, -1.5] });
  const avatarScale = hoverAmount.interpolate({ inputRange: [0, 1], outputRange: [1, 1.05] });
  const chevronRotate = chevronProgress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "180deg"] });

  const hitWidth = signal(0);
  const chromeSpan = computed(() => topChromeSafeSpans[props.drawer ? "primary" : "split"]());
  const paneWidth = computed(() => chromeSpan().width || props.availableWidth?.() || windowSize().width);
  const clearWidth = computed(() => Math.max(0, chromeSpan().right - chromeSpan().left));
  const maxHeaderWidth = computed(() => Math.min(240, clearWidth() || 240));
  const headerWidth = computed(() => {
    const max = maxHeaderWidth();
    if (max <= 0) return 0;
    const measured = hitWidth();
    return Math.min(measured > 0 ? measured : AVATAR_SIZE, max);
  });
  const clamped = computed(() => {
    const span = chromeSpan();
    const width = headerWidth();
    if (!span.width || span.right <= span.left || width <= 0) return false;
    const idealLeft = (span.width - width) / 2;
    const idealRight = idealLeft + width;
    return idealLeft < span.left || idealRight > span.right;
  });
  const headerLeft = computed(() => {
    const span = chromeSpan();
    const width = headerWidth();
    if (!span.width || span.right <= span.left) return (paneWidth() - width) / 2;
    return centeredBoxLeftInSafeSpan(paneWidth(), width, span.left, span.right);
  });

  /** The identity itself: on mobile a bar-riding glass pill; on desktop the avatar standing over its name plate, and in a split the panel's chevron beside the name. */

  const renderCapsule = () => {
    const dimmed = () => isSplitOpen() && props.focused !== undefined && !props.focused();
    return (
      <BaseButton
        testID="persona-header-capsule"
        accessibilityLabel={props.drawer ? tr("Super Agent Details", "Super Agent 详情") : tr("Edit Super Agent", "编辑 Super Agent")}
        tooltip={props.drawer ? tip(tr("Super Agent Details", "Super Agent 详情"), "mod+shift+i", "bottom") : undefined}
        onPress={props.drawer ? () => togglePersonaInspector(persona()?.personaId ?? "default", "primary") : undefined}
        class={`pointer-events-auto items-center transition-opacity duration-150 motion-reduce:transition-none ${dimmed() ? "opacity-65" : "opacity-100"}`}
      >
        <View
          testID="persona-header-avatar-frame"
          class={`pointer-events-none relative z-10 rounded-full ${GLASS_ISLAND_SURFACE}`}
          style={{ ...(islandStyle() ?? {}), width: AVATAR_SIZE, height: AVATAR_SIZE, transform: [{ translateY: avatarLift }, { scale: avatarScale }] }}
        >
          <View class="size-full items-center justify-center overflow-hidden rounded-full">
            <View class="size-full items-center justify-center" style={playful() ? undefined : headerListening.swayStyle()}>
              <PersonaAvatar
                avatar={() => persona()?.avatar}
                coat={coat}
                size={photo() ? AVATAR_SIZE : MASCOT_SIZE}
                mood={playful() ? "happy" : "idle"}
                still={!playful()}
                testID="persona-header-avatar"
              />
            </View>
          </View>
          <If when={headerListening.mounted()}>
            <ListeningNoteCanvas testID="persona-header-listening-note" size={10} style={headerListening.noteStyle()} />
          </If>
        </View>
        <View
          testID="persona-header-name"
          class={`${uiHeight(NAME_HEIGHT)} min-w-0 max-w-60 flex-row items-center rounded-full pl-3 pr-2 transition-colors duration-200 ease-out-quint motion-reduce:transition-none ${GLASS_ISLAND_SURFACE} ${GLASS_ISLAND_INTERACTIVE}`}
          style={probePersonaCapsuleStyle({ ...(islandStyle() ?? {}), marginTop: AVATAR_OVERLAP, transform: [{ translateY: capsuleLift }] })}
        >
          <If when={props.focused?.()}>
            <View testID="persona-header-focus-dot" class="mr-1.5 size-1.5 shrink-0 rounded-full bg-brand" />
          </If>
          <Text class={`min-w-0 max-w-48 shrink truncate text-center ${uiType("sm")} font-medium text-foreground`}>{title()}</Text>
          <If
            when={!props.drawer}
            else={<Icon name="chevronRight" size={10} tone="subtle" class="ml-0.5 shrink-0" />}
          >
            <View testID="persona-header-chevron" class="ml-1 size-4 shrink-0 items-center justify-center" style={{ transform: [{ rotate: chevronRotate }] }}>
              <Icon name="chevronDown" size={11} tone="subtle" />
            </View>
          </If>
        </View>
      </BaseButton>
    );
  };

  const renderHitarea = () => (
    <View
      testID="persona-header-hitarea"
      desktop={{ windowDrag: false }}
      ref={(node: ViewRef | undefined) => {
        if (props.drawer) drawerCapsule = node;
      }}
      class="relative group pointer-events-auto rounded-2xl"
      style={ON_BAR ? undefined : { maxWidth: maxHeaderWidth() }}
      onLayout={(e) => hitWidth.set(e.bounds.size.width)}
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
              availableWidth={props.availableWidth}
              onOpenDetails={props.onOpenDetails}
              onRequestClose={() => panelOpen.set(false)}
            />
          </Popover>
        }
      >
        {renderCapsule()}
      </If>
    </View>
  );

  let viewNodeMounted = false;
  return (
    <If when={Boolean(persona()) && props.reading !== false}>
      <View
        testID="persona-header"
        ref={(node: ViewRef | undefined) => {
          if (!props.drawer) return;
          if (node && !viewNodeMounted) {
            viewNodeMounted = true;
            personaHeaderProbe.viewMounts++;
          } else if (!node && viewNodeMounted) {
            viewNodeMounted = false;
            personaHeaderProbe.viewUnmounts++;
          }
        }}
        class={`pointer-events-none absolute inset-x-0 ${ON_BAR ? "z-20" : "z-30"} items-center`}
        style={{ top: headerTop(props.topInset), ...(ON_BAR ? {} : { height: identityHeight() }) }}
      >
        {ON_BAR ? (
          renderHitarea()
        ) : (
          <View
            class={clamped() ? "pointer-events-none absolute top-0" : "pointer-events-none absolute inset-x-0 top-0 items-center"}
            style={clamped() ? { left: headerLeft() } : undefined}
          >
            {renderHitarea()}
          </View>
        )}
      </View>
    </If>
  );
}
