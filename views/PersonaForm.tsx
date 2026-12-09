import { batch, cleanup, createAnimatedValue, effect, platform, reduceMotion, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { JSX } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { thinkingText, tr } from "../lib/i18n";
import type { CoatId } from "../mascot/geometry";
import type { Model, ThinkingLevel } from "../pi/protocol";
import {
  activeAgentId,
  availableAgents,
  cachedModelConfigsForAgent,
  cachedModelsForAgent,
  cachedThinkingLevelsForAgent,
  nextUnusedPersonaCoat,
  prewarmAgentCatalog,
} from "../store/app";
import { backend } from "../store/backend";
import { storedSessionChoice, type AgentSessionChoice } from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { DURATION, EASING, Reveal } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiType } from "../ui/typography";
import type { CreateConfigSubView } from "./create-sheet";
import { CreateLookGrid, CreateSummaryCard } from "./CreateSubViews";
import { dedupeModelLabel } from "./ModelPicker";
import { PersonaAvatar } from "./PersonaAvatar";
import { PersonaAvatarChoices } from "./PersonaAvatarChoices";
import {
  configChoices,
  isPlaceholderCatalog,
  modelKey,
  PersonaEnginePanel,
  pickInitialModel,
  pickInitialModelConfigs,
  reconcileThinkingLevel,
  effectiveThinkingLevelsForSelection,
} from "./PersonaEnginePanel";
export { reconcileThinkingLevel, thinkingLevelsForSelection } from "./PersonaEnginePanel";

type Preset = { id: string; label: () => string; description: () => string };

const PRESETS: Preset[] = [
  { id: "general", label: () => tr("General", "全能"), description: () => tr("A warm all-round assistant who knows how I work.", "温暖全能的助手，懂我的工作方式。") },
  { id: "coding", label: () => tr("Coding", "编码"), description: () => tr("A pragmatic pair programmer who knows my projects.", "务实的结对程序员，熟悉我的项目。") },
  { id: "design", label: () => tr("Design", "设计"), description: () => tr("A restrained design critic with a sharp eye.", "克制敏锐的设计伙伴，注重细节。") },
  { id: "writing", label: () => tr("Writing", "写作"), description: () => tr("A careful writing companion for clear ideas.", "细心的写作伙伴，帮我表达清楚。") },
  { id: "research", label: () => tr("Research", "调研"), description: () => tr("A patient researcher who gathers and synthesizes.", "耐心的调研助手，擅长收集和归纳。") },
];

/** Duo-style left/right wing dimensions and critically damped horizontal spring constants. */
const LEFT_WING_W = 420;
const RIGHT_WING_W = 300;
const MIN_RIGHT_WING_W = 248;
const LAYER_MARGIN_X = 48;
const WING_SPRING_K = 360;
const WING_SPRING_C = 38;
const WING_SPRING_M = 1;

/** The persona creation/editing selection the form reports live through `onChange`/`onSubmit`. */
export interface PersonaFormValue {
  name: string;
  description: string;
  coat: CoatId;
  /** Custom avatar image path the user picked (`undefined` → the mascot coat renders). */
  image?: string;
  agentId: string;
  /** Only present when a real (non-placeholder, non-unknown-provider) model is selected. */
  model?: { provider: string; id: string };
  /** Only present when the selected model actually supports a thinking choice. */
  thinkingLevel?: ThinkingLevel;
  /** Only present when the engine advertises configurable model options for the selection. */
  modelConfigs?: Record<string, string | boolean>;
}

/**
 * The Duo-style dual-wing persona form — one compact creation panel that
 * unfolds horizontally into a balanced engine/model inspector.
 *
 * Shared by the unified create panel's configure view (`embedded`: no title,
 * no avatar block, no second wing — the panel's own preview shows the look),
 * `OnboardingPersonaStep` (embedded: `hideTitle` + `hideFooter`,
 * `leftFooterSlot` for its workspace row, `onInputFocusChange` to suppress
 * onboarding's Enter/Space page-advance while a field is focused), and any
 * host reading the live `PersonaFormValue` through `onChange`/`onSubmit`.
 *
 * The unfolded pair is `LEFT_WING_W + RIGHT_WING_W = 720pt` wide — an embedder
 * must not clamp the row to a 640pt column; a `max-w-192`/`max-w-full` outer
 * container keeps both wings centered.
 */
export function PersonaForm(props: {
  /**
   * Reactive gate the form watches: every `false → true` edge re-seeds the
   * fields from the `initial*` props and folds the wing back; `true → false`
   * snaps the wing shut without animating. Defaults to always-on.
   */
  active?: () => boolean;
  initialName?: string | (() => string | undefined);
  initialDescription?: string | (() => string | undefined);
  initialCoat?: CoatId | (() => CoatId | undefined);
  initialCoatTouched?: boolean | (() => boolean | undefined);
  initialImage?: string | (() => string | undefined);
  /** Falls back to the first available engine, then the requested id itself. */
  initialEngine?: string | (() => string | undefined);
  /** Preferred per-engine picks for seeding; falls back to `storedSessionChoice`. */
  preferredChoice?: (agentId: string) => AgentSessionChoice | undefined;
  hideTitle?: boolean;
  hideFooter?: boolean;
  /** Whether the name input claims keyboard focus on mount (defaults to true for dialogs). */
  autoFocus?: boolean;
  /** Extra content at the foot of the left wing (the onboarding workspace row). */
  leftFooterSlot?: JSX.Element;
  /** A quiet action at the far left of the footer row, opposite Cancel / Create (the import entry). */
  footerStartSlot?: JSX.Element;
  /** Reports inner text-field focus so the host can suspend page-level keys. */
  onInputFocusChange?: (focused: boolean) => void;
  /** Live full selection, emitted on every change (and once at activation). */
  onChange?: (value: PersonaFormValue) => void;
  /** Enter inside a field — the outer surface decides what submit means. */
  onSubmit?: (value: PersonaFormValue) => void;
  onCancel?: () => void;
  /** Host-owned submitting flag: dims the footer button and guards re-entry. */
  busy?: () => boolean;
  cancelLabel?: string;
  submitLabel?: string;
  /** testID prefix — `"persona"` reproduces the creation dialog's historical ids. */
  testIDPrefix?: string;
  /** A single-column fit for a host pane that shows its own preview: no title, no avatar block, no unfolded wing. */
  embedded?: boolean;
  /** Create-sheet-only progressive disclosure state; ignored by the dual-wing and mobile forms. */
  configSubView?: () => CreateConfigSubView;
  onConfigSubViewChange?: (view: CreateConfigSubView) => void;
  /** Exact right-workspace width the create sheet grants the engine panel. */
  enginePanelWidth?: () => number;
  requiresAgentTools?: boolean;
}) {
  const name = signal("");
  const description = signal("");
  const coat = signal<CoatId>("ginger");
  const image = signal<string | undefined>(undefined);
  const engine = signal(activeAgentId());
  const coatTouched = signal(false);
  const expanded = signal(false);
  const selectedModel = signal<Model | undefined>(undefined);
  const selectedThinking = signal<ThinkingLevel | undefined>(undefined);
  const selectedConfigs = signal<Record<string, string | boolean>>({});
  const leftHeight = signal(0);

  const isActive = () => props.active?.() ?? true;
  const busyNow = () => Boolean(props.busy?.());
  const tid = props.testIDPrefix ?? "persona";
  const subView = (): CreateConfigSubView => props.configSubView?.() ?? "main";
  const openSubView = (view: CreateConfigSubView) => props.onConfigSubViewChange?.(view);

  effect(() => {
    if (!props.embedded || subView() !== "engine") return;
    const agentId = engine();
    if (agentId) void prewarmAgentCatalog(agentId);
  });
  const readInit = <T,>(v: T | (() => T | undefined) | undefined): T | undefined =>
    typeof v === "function" ? (v as () => T | undefined)() : v;
  const preferredChoice = (agentId: string): AgentSessionChoice | undefined =>
    props.preferredChoice?.(agentId) ?? storedSessionChoice(agentId);

  // Horizontal Duo unfold spring (`0` folded single-wing → `1` unfolded dual-wing).
  const wingMorph = signal(0);
  const wingOpacity = createAnimatedValue(0);
  const wingSlideX = createAnimatedValue(-12);
  const chevronProgress = createAnimatedValue(0);

  let springPos = 0;
  let springVel = 0;
  let springTarget: 0 | 1 = 0;
  let springLastAt = 0;
  let springFrame: ReturnType<typeof requestAnimationFrame> | undefined;

  let wasActive = false;
  let wasExpanded = false;

  const stopWingSpring = () => {
    if (springFrame !== undefined) {
      cancelAnimationFrame(springFrame);
      springFrame = undefined;
    }
  };

  const stepWingSpring = () => {
    const now = Date.now();
    const dt = Math.min(0.032, Math.max(0.004, (now - springLastAt) / 1000));
    springLastAt = now;
    const force = -WING_SPRING_K * (springPos - springTarget) - WING_SPRING_C * springVel;
    springVel += (force / WING_SPRING_M) * dt;
    springPos += springVel * dt;
    if (springPos < 0) {
      springPos = 0;
      if (springVel < 0) springVel = 0;
    } else if (springPos > 1) {
      springPos = 1;
      if (springVel > 0) springVel = 0;
    }
    if (Math.abs(springPos - springTarget) < 0.001 && Math.abs(springVel) < 0.004) {
      springPos = springTarget;
      springVel = 0;
      springFrame = undefined;
      wingMorph.set(springTarget);
      return;
    }
    wingMorph.set(Math.round(springPos * 1000) / 1000);
    springFrame = requestAnimationFrame(stepWingSpring);
  };

  const animateWingTo = (target: 0 | 1) => {
    springTarget = target;
    if (untracked(reduceMotion)) {
      stopWingSpring();
      springPos = target;
      springVel = 0;
      wingMorph.set(target);
      return;
    }
    if (Math.abs(springPos - target) < 0.001 && Math.abs(springVel) < 0.004) {
      stopWingSpring();
      springPos = target;
      springVel = 0;
      wingMorph.set(target);
      return;
    }
    if (springFrame === undefined) {
      springLastAt = Date.now();
      springFrame = requestAnimationFrame(stepWingSpring);
    }
  };

  const engines = () =>
    availableAgents().filter(
      (agent) => agent.available && agent.enabled !== false && (!props.requiresAgentTools || (agent.driver !== "opencode" && agent.driver !== "cursor")),
    );
  const currentEngine = () => engines().find((agent) => agent.id === engine()) ?? engines()[0];
  const engineModels = () => cachedModelsForAgent(engine());
  const coldCatalog = () => isPlaceholderCatalog(engineModels());
  const availableThinking = () =>
    effectiveThinkingLevelsForSelection(currentEngine(), selectedModel(), cachedThinkingLevelsForAgent(engine()));
  const visibleModelConfigs = () => {
    if (coldCatalog()) return [];
    return cachedModelConfigsForAgent(engine()).filter((cfg) => configChoices(cfg).length >= 2);
  };

  // A phone's sheet is the window's width and the form fills it: a desktop layer's margins there would leave it off-centre.
  const leftWidth = () => (platform.desktop ? Math.min(LEFT_WING_W, Math.max(280, windowSize().width - LAYER_MARGIN_X)) : windowSize().width);
  const leftPaneWidth = () => (props.embedded ? "100%" : leftWidth());
  const canUnfoldSide = () => !props.embedded && windowSize().width >= LEFT_WING_W + MIN_RIGHT_WING_W + LAYER_MARGIN_X + 1;
  const rightWingWidth = () =>
    Math.min(RIGHT_WING_W, Math.max(MIN_RIGHT_WING_W, windowSize().width - leftWidth() - LAYER_MARGIN_X - 1));
  const wingClipWidth = () => Math.round((rightWingWidth() + 1) * wingMorph() * 10) / 10;
  const wingMounted = () => canUnfoldSide() && (expanded() || wingMorph() > 0.001);

  const hydrateForEngine = (agentId: string) => {
    const agent = engines().find((a) => a.id === agentId);
    const models = cachedModelsForAgent(agentId);
    const cachedLevels = cachedThinkingLevelsForAgent(agentId);
    const cachedConfigs = cachedModelConfigsForAgent(agentId);
    const pref = preferredChoice(agentId);
    const model = pickInitialModel(models, pref?.model);
    const levels = effectiveThinkingLevelsForSelection(agent, model, cachedLevels);
    const thinking = reconcileThinkingLevel(undefined, levels, pref?.thinkingLevel);
    const configs = isPlaceholderCatalog(models) ? {} : pickInitialModelConfigs(cachedConfigs, pref?.modelConfigs);
    batch(() => {
      selectedModel.set(model);
      selectedThinking.set(thinking);
      selectedConfigs.set(configs);
    });
  };

  const snapWingShut = () => {
    stopWingSpring();
    springPos = 0;
    springVel = 0;
    springTarget = 0;
    wasExpanded = false;
    batch(() => {
      expanded.set(false);
      wingMorph.set(0);
    });
    wingOpacity.set(0);
    wingSlideX.set(-12);
    chevronProgress.set(0);
  };

  // Activation edges: `false → true` re-seeds the panel from the `initial*`
  // props; `true → false` folds the wing instantly so the leaving frame never
  // flashes an open inspector.
  effect(() => {
    const active = isActive();
    if (active && !wasActive) {
      const list = engines();
      const requested = readInit(props.initialEngine) ?? activeAgentId();
      const initialEngine = list.some((a) => a.id === requested) ? requested : (list[0]?.id ?? requested);
      stopWingSpring();
      springPos = 0;
      springVel = 0;
      springTarget = 0;
      wasExpanded = false;
      batch(() => {
        name.set(readInit(props.initialName) ?? "");
        description.set(readInit(props.initialDescription) ?? "");
        coat.set(readInit(props.initialCoat) ?? nextUnusedPersonaCoat());
        coatTouched.set(Boolean(readInit(props.initialCoatTouched)));
        image.set(readInit(props.initialImage));
        engine.set(initialEngine);
        expanded.set(false);
        wingMorph.set(0);
      });
      wingOpacity.set(0);
      wingSlideX.set(-12);
      chevronProgress.set(0);
      hydrateForEngine(initialEngine);
    } else if (!active && wasActive) {
      snapWingShut();
    }
    wasActive = active;
  });

  // Synchronize horizontal Duo spring, inner opacity/glide, and summary chevron rotation.
  effect(() => {
    const isExpanded = expanded();
    const side = canUnfoldSide();
    if (isExpanded === wasExpanded) return;
    wasExpanded = isExpanded;
    if (side) animateWingTo(isExpanded ? 1 : 0);
    else {
      stopWingSpring();
      springPos = 0;
      springVel = 0;
      springTarget = 0;
      wingMorph.set(0);
    }
    const reduced = untracked(reduceMotion);
    void wingOpacity.stop();
    void wingSlideX.stop();
    void chevronProgress.stop();
    if (reduced) {
      wingOpacity.set(isExpanded ? 1 : 0);
      wingSlideX.set(isExpanded ? 0 : -12);
      chevronProgress.set(isExpanded ? 1 : 0);
      return;
    }
    if (isExpanded) {
      void wingOpacity.timing(1, { duration: DURATION.fast, easing: EASING.entrance });
      void wingSlideX.timing(0, { duration: DURATION.base, easing: EASING.signature });
      void chevronProgress.timing(1, { duration: DURATION.base, easing: EASING.smoothOut });
    } else {
      void wingOpacity.timing(0, { duration: 140, easing: EASING.exit });
      void wingSlideX.timing(-10, { duration: DURATION.fast, easing: EASING.exit });
      void chevronProgress.timing(0, { duration: DURATION.base, easing: EASING.smoothOut });
    }
  });

  // Hydrate or reconcile reactively when a background prewarm pushes a real catalog into `store/app.ts`.
  effect(() => {
    if (!isActive()) return;
    const agentId = engine();
    const agent = engines().find((a) => a.id === agentId);
    const models = cachedModelsForAgent(agentId);
    const cachedLevels = cachedThinkingLevelsForAgent(agentId);
    const cachedConfigs = cachedModelConfigsForAgent(agentId);
    if (isPlaceholderCatalog(models)) return;
    untracked(() => {
      const pref = preferredChoice(agentId);
      const current = selectedModel();
      const validCurrent = current && models.find((m) => modelKey(m) === modelKey(current));
      const nextModel = validCurrent ?? pickInitialModel(models, pref?.model);
      const levels = effectiveThinkingLevelsForSelection(agent, nextModel, cachedLevels);
      const nextThinking = reconcileThinkingLevel(selectedThinking(), levels, pref?.thinkingLevel);
      const prevConfigs = selectedConfigs();
      const defaults = pickInitialModelConfigs(cachedConfigs, pref?.modelConfigs);
      const mergedConfigs: Record<string, string | boolean> = {};
      for (const cfg of cachedConfigs) {
        const choices = configChoices(cfg);
        if (choices.length < 2) continue;
        const held = prevConfigs[cfg.id];
        if (held !== undefined && choices.some((c) => c.value === held)) mergedConfigs[cfg.id] = held;
        else if (defaults[cfg.id] !== undefined) mergedConfigs[cfg.id] = defaults[cfg.id]!;
      }
      batch(() => {
        if (!validCurrent || validCurrent !== current) selectedModel.set(nextModel);
        if (nextThinking !== selectedThinking()) selectedThinking.set(nextThinking);
        if (JSON.stringify(mergedConfigs) !== JSON.stringify(prevConfigs)) selectedConfigs.set(mergedConfigs);
      });
    });
  });

  effect(() => {
    const list = engines();
    if (!list.length || list.some((agent) => agent.id === engine())) return;
    const next = list.find((agent) => agent.id === activeAgentId()) ?? list[0];
    engine.set(next.id);
    hydrateForEngine(next.id);
  });

  cleanup(() => {
    stopWingSpring();
    void wingOpacity.stop();
    void wingSlideX.stop();
    void chevronProgress.stop();
  });

  const pickImage = async () => {
    try {
      const picked = backend().pickImage
        ? await backend().pickImage!(tr("Choose avatar", "选择头像"))
        : await backend().pickFile?.(tr("Choose avatar", "选择头像"), ["png", "jpg", "jpeg", "webp", "gif"]);
      if (picked) image.set(picked);
    } catch {
      // The system picker simply answers nothing when unavailable or cancelled.
    }
  };

  const choosePreset = (preset: Preset) => {
    const next = preset.description();
    description.set(next);
    if (!coatTouched()) coat.set(nextUnusedPersonaCoat(preset.id));
  };

  const chooseEngine = (agentId: string) => {
    if (engine() === agentId) return;
    engine.set(agentId);
    hydrateForEngine(agentId);
  };

  const pressEngine = (agentId: string) => {
    if (engine() === agentId) {
      expanded.set(!expanded());
      return;
    }
    chooseEngine(agentId);
    expanded.set(true);
  };

  const chooseModel = (model: Model) => {
    const agent = currentEngine();
    const levels = effectiveThinkingLevelsForSelection(agent, model, cachedThinkingLevelsForAgent(engine()));
    const nextThinking = reconcileThinkingLevel(selectedThinking(), levels, preferredChoice(engine())?.thinkingLevel);
    batch(() => {
      selectedModel.set(model);
      selectedThinking.set(nextThinking);
    });
  };

  const chooseConfig = (configId: string, value: string | boolean) => {
    selectedConfigs.update((prev) => ({ ...prev, [configId]: value }));
  };

  const summaryText = () => {
    const model = selectedModel();
    const agent = currentEngine();
    if (!model || coldCatalog()) return tr("Default model", "默认模型");
    const parts = [dedupeModelLabel(model.name || model.id, agent?.name ?? "")];
    const levels = availableThinking();
    const thinking = selectedThinking();
    if (levels.length > 1 && thinking) parts.push(thinkingText(thinking).label);
    for (const cfg of visibleModelConfigs()) {
      const val = selectedConfigs()[cfg.id] ?? cfg.currentValue;
      const choice = configChoices(cfg).find((c) => c.value === val);
      if (choice?.name) parts.push(choice.name);
    }
    return parts.join(" · ");
  };

  /** The submit-ready selection: placeholder catalogs and unsupported controls are already filtered out. */
  const currentValue = (): PersonaFormValue => {
    const model = selectedModel();
    const hasRealModel = Boolean(model && !coldCatalog() && model.provider !== "unknown");
    const levels = availableThinking();
    const thinking = levels.length > 1 ? selectedThinking() : undefined;
    const configs = hasRealModel && visibleModelConfigs().length > 0 ? selectedConfigs() : undefined;
    return {
      name: name(),
      description: description(),
      coat: coat(),
      image: image(),
      agentId: engine(),
      ...(hasRealModel && model ? { model: { provider: model.provider, id: model.id } } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      ...(configs && Object.keys(configs).length ? { modelConfigs: configs } : {}),
    };
  };

  // The host reads the whole selection live, so its own footer can submit it.
  effect(() => {
    props.onChange?.(currentValue());
  });

  const requestSubmit = () => {
    if (busyNow()) return;
    props.onSubmit?.(currentValue());
  };

  const chevronRotate = chevronProgress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "180deg"] });

  return (
    <View testID={`${tid}-create-duo`} class={props.embedded ? "min-h-0 flex-1 flex-row items-stretch" : "flex-row items-stretch"}>
      {/* Left Wing: Original compact creation panel — height never jumps on horizontal unfold */}
      <View
        testID={`${tid}-create-form`}
        class={props.embedded ? "min-h-0 flex-1 items-stretch" : "items-center p-5"}
        style={{ width: leftPaneWidth() }}
        onLayout={(e) => {
          const h = Math.round(e.bounds.size.height);
          if (h > 0 && h !== untracked(leftHeight)) leftHeight.set(h);
        }}
      >
        <If when={!props.hideTitle && !props.embedded}>
          <Text class={`${uiType("base")} font-medium text-foreground`}>{tr("New Super Agent", "新建 Super Agent")}</Text>
        </If>

        <If when={props.embedded}>
          <If when={subView() === "main"}>
            <View testID={`${tid}-configure-main`} class="w-full gap-2.5">
              <Input
                autoFocus={props.autoFocus ?? true}
                value={name()}
                placeholder={tr("Name", "名字")}
                accessibilityLabel={tr("Super Agent name", "Super Agent 名称")}
                testID={`${tid}-name-input`}
                onChange={({ value }) => name.set(value)}
                onSubmit={requestSubmit}
                onFocus={() => props.onInputFocusChange?.(true)}
                onBlur={() => props.onInputFocusChange?.(false)}
                class={`${uiHeight(36)} w-full rounded-lg corner-squircle px-3 ${uiType("base")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
              />
              <View class="w-full gap-1.5">
                <Input
                  value={description()}
                  placeholder={tr("Role or personality (optional)", "角色或性格（可选）")}
                  accessibilityLabel={tr("Super Agent description", "Super Agent 描述")}
                  testID={`${tid}-description-input`}
                  onChange={({ value }) => description.set(value)}
                  onSubmit={requestSubmit}
                  onFocus={() => props.onInputFocusChange?.(true)}
                  onBlur={() => props.onInputFocusChange?.(false)}
                  class={`${uiHeight(36)} w-full rounded-lg corner-squircle px-3 ${uiType("base")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
                />
                <View testID={`${tid}-preset-quick-picks`} class="w-full flex-row flex-wrap gap-1.5">
                  {PRESETS.map((preset) => {
                    const selected = () => description() === preset.description();
                    return (
                      <BaseButton
                        testID={`${tid}-preset-${preset.id}`}
                        onPress={() => choosePreset(preset)}
                        class={`${uiHeight(24)} shrink-0 flex-row items-center justify-center rounded-full border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
                          selected() ? "border-hairline-hover bg-accent" : "border-hairline hover:bg-accent"
                        }`}
                      >
                        <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{preset.label()}</Text>
                      </BaseButton>
                    );
                  })}
                </View>
              </View>
              <CreateSummaryCard
                testIDPrefix={tid}
                coat={coat}
                image={image}
                engineId={() => currentEngine()?.id ?? engine()}
                engineName={() => currentEngine()?.name ?? ""}
                modelSummary={summaryText}
                engineAvailable={() => engines().length > 0}
                onOpenLook={() => openSubView("look")}
                onOpenEngine={() => openSubView("engine")}
              />
            </View>
          </If>

          <If when={subView() === "look"}>
            <View testID={`${tid}-look-subview`} class="min-h-0 flex-1 flex-col">
              <CreateLookGrid
                testID={`${tid}-create-coat-picker`}
                testIDPrefix={tid}
                coatTestID={(id) => `${tid}-create-coat-${id}`}
                imageTestID={`${tid}-create-upload-image`}
                coat={coat}
                image={image}
                allowUpload
                onChooseCoat={(id) => {
                  coat.set(id);
                  coatTouched.set(true);
                  image.set(undefined);
                }}
                onChooseImage={() => void pickImage()}
                onClearImage={() => image.set(undefined)}
              />
            </View>
          </If>

          <If when={subView() === "engine"}>
            <View testID={`${tid}-engine-subview`} class="min-h-0 flex-1 flex-col">
              <PersonaEnginePanel
                headerMode="tabs"
                fillHeight={true}
                panelWidth={() => props.enginePanelWidth?.() ?? 472}
                active={() => isActive() && subView() === "engine"}
                agents={engines}
                agentId={engine}
                models={engineModels}
                selectedModel={selectedModel}
                thinkingLevels={availableThinking}
                selectedThinking={selectedThinking}
                modelConfigs={() => cachedModelConfigsForAgent(engine())}
                selectedConfigs={selectedConfigs}
                onSelectEngine={chooseEngine}
                onSelectModel={chooseModel}
                onSelectThinking={(level) => selectedThinking.set(level)}
                onSelectConfig={chooseConfig}
                onInputFocusChange={props.onInputFocusChange}
                testIDPrefix={tid}
              />
            </View>
          </If>
        </If>

        <If when={!props.embedded}>
          <View class={`${props.hideTitle ? "" : "mt-3"} size-18 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card shadow-raised`}>
            <PersonaAvatar avatar={() => image()} coat={() => coat()} size={52} mood="happy" testID={`${tid}-create-avatar-preview`} />
          </View>
        </If>

        <If when={!props.embedded}>
          <View class="mt-3">
            <PersonaAvatarChoices
              testID={`${tid}-create-coat-picker`}
              coatTestID={(id) => `${tid}-create-coat-${id}`}
              imageTestID={`${tid}-create-upload-image`}
              tile="md"
              coat={coat}
              image={image}
              onChooseCoat={(id) => {
                coat.set(id);
                coatTouched.set(true);
                image.set(undefined);
              }}
              onChooseImage={() => void pickImage()}
            />
          </View>
        </If>

        <If when={!props.embedded}>
        <Input
          autoFocus={props.autoFocus ?? true}
          value={name()}
          placeholder={tr("Name", "名字")}
          accessibilityLabel={tr("Super Agent name", "Super Agent 名称")}
          testID={`${tid}-name-input`}
          onChange={({ value }) => name.set(value)}
          onSubmit={requestSubmit}
          onFocus={() => props.onInputFocusChange?.(true)}
          onBlur={() => props.onInputFocusChange?.(false)}
          class={`${uiHeight(32)} ${props.embedded ? "mt-1" : "mt-4"} w-full rounded-lg corner-squircle px-3 ${props.embedded ? "" : "text-center"} ${uiType("base")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />
        </If>

        <If when={!props.embedded}>
        <Scroll horizontal class="mt-2.5 w-full" contentClass="flex-row justify-center gap-1.5 px-1">
          {PRESETS.map((preset) => {
            const selected = () => description() === preset.description();
            return (
              <BaseButton
                testID={`${tid}-preset-${preset.id}`}
                onPress={() => choosePreset(preset)}
                class={`${uiHeight(24)} shrink-0 flex-row items-center justify-center rounded-full border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
                  selected() ? "border-hairline-hover bg-accent" : "border-hairline hover:bg-accent"
                }`}
              >
                <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{preset.label()}</Text>
              </BaseButton>
            );
          })}
        </Scroll>
        </If>

        <If when={!props.embedded}>
        <Input
          value={description()}
          placeholder={tr("Role or personality (optional)", "角色或性格（可选）")}
          accessibilityLabel={tr("Super Agent description", "Super Agent 描述")}
          testID={`${tid}-description-input`}
          onChange={({ value }) => description.set(value)}
          onSubmit={requestSubmit}
          onFocus={() => props.onInputFocusChange?.(true)}
          onBlur={() => props.onInputFocusChange?.(false)}
          class={`${uiHeight(32)} mt-2.5 w-full rounded-lg corner-squircle px-3 ${uiType("base")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />
        </If>

        {!props.embedded && engines().length >= 1 ? (
          <View
            testID={`${tid}-engine-island`}
            class={`mt-2.5 w-full overflow-hidden rounded-2xl corner-squircle border-[0.5px] transition-colors duration-200 ease-out-quint ${
              expanded()
                ? "border-hairline-hover bg-muted/55 dark:bg-muted/40"
                : "border-hairline bg-muted/45 dark:bg-muted/32"
            }`}
          >
            <Scroll horizontal class="w-full" contentClass="flex-row justify-center gap-1 px-2 pt-2 pb-1">
              {engines().map((agent) => {
                const selected = () => engine() === agent.id;
                return (
                  <BaseButton
                    testID={`${tid}-engine-${agent.id}`}
                    role="radio"
                    selected={selected()}
                    accessibilityLabel={agent.name}
                    onPress={() => pressEngine(agent.id)}
                    class={`${uiHeight(26)} shrink-0 flex-row items-center gap-1.5 rounded-full border-[0.5px] px-2.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
                      selected()
                        ? "border-hairline-hover bg-card shadow-field dark:bg-card"
                        : "border-transparent hover:bg-accent"
                    }`}
                  >
                    <AgentLogo id={agent.id} size={13} />
                    <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{agent.name}</Text>
                  </BaseButton>
                );
              })}
            </Scroll>

            <BaseButton
              testID={`${tid}-engine-summary`}
              accessibilityLabel={expanded() ? tr("Collapse model panel", "收起模型面板") : tr("Expand model panel", "展开模型面板")}
              onPress={() => expanded.set(!expanded())}
              class={`group w-full flex-row items-center justify-center gap-1 px-3 pb-1.5 pt-0.5 ${PRESS} ${FOCUS_RING}`}
            >
              <Text class={`truncate ${uiType("xs")} text-muted-foreground group-hover:text-foreground`}>{summaryText()}</Text>
              <View style={{ transform: [{ rotate: chevronRotate }] }}>
                <Icon name="chevronRight" size={11} tone="subtle" />
              </View>
            </BaseButton>

            {/* Narrow viewport (< 708pt) responsive fallback: vertical reveal inside the single wing */}
            <If when={!canUnfoldSide()}>
              <Reveal open={expanded()} offset={-6}>
                <View class="w-full">
                  <View class="mx-2.5 h-[0.5px] bg-border/80" />
                  <PersonaEnginePanel
                    headerMode="compact"
                    active={() => isActive() && expanded()}
                    agents={engines}
                    agentId={engine}
                    models={engineModels}
                    selectedModel={selectedModel}
                    thinkingLevels={availableThinking}
                    selectedThinking={selectedThinking}
                    modelConfigs={() => cachedModelConfigsForAgent(engine())}
                    selectedConfigs={selectedConfigs}
                    onSelectModel={chooseModel}
                    onSelectThinking={(level) => selectedThinking.set(level)}
                    onSelectConfig={chooseConfig}
                    onInputFocusChange={props.onInputFocusChange}
                    testIDPrefix={tid}
                  />
                </View>
              </Reveal>
            </If>
          </View>
        ) : null}

        <If when={Boolean(props.leftFooterSlot)}>
          <View class="mt-2.5 w-full">{props.leftFooterSlot}</View>
        </If>

        <If when={!props.hideFooter && !props.embedded}>
          <View class="mt-4 w-full flex-row items-center justify-end gap-2">
            <If when={Boolean(props.footerStartSlot)}>
              <View class="mr-auto">{props.footerStartSlot}</View>
            </If>
            <Button size="sm" variant="ghost" testID={`${tid}-create-cancel`} label={props.cancelLabel ?? tr("Cancel", "取消")} onPress={() => props.onCancel?.()} />
            <Button size="sm" variant="primary" testID={`${tid}-create-submit`} disabled={!name().trim() || busyNow()} label={props.submitLabel ?? tr("Create", "创建")} onPress={requestSubmit} />
          </View>
        </If>
      </View>

      {/* Right Wing: Duo-style side folio unfolding smoothly from the center spine */}
      <If when={wingMounted()}>
        <View
          class={`flex-row items-stretch overflow-hidden ${expanded() ? "" : "pointer-events-none"}`}
          style={{ width: wingClipWidth() }}
        >
          <View class="w-px shrink-0 self-stretch bg-border/80" />
          <View
            testID={`${tid}-engine-wing`}
            class="shrink-0 bg-muted/28 dark:bg-muted/22"
            style={{
              width: rightWingWidth(),
              ...(leftHeight() > 0 ? { height: leftHeight() } : {}),
              opacity: wingOpacity,
              transform: [{ translateX: wingSlideX }],
            }}
          >
            <PersonaEnginePanel
              headerMode="wing"
              active={() => isActive() && expanded()}
              agents={engines}
              agentId={engine}
              models={engineModels}
              selectedModel={selectedModel}
              thinkingLevels={availableThinking}
              selectedThinking={selectedThinking}
              modelConfigs={() => cachedModelConfigsForAgent(engine())}
              selectedConfigs={selectedConfigs}
              onSelectModel={chooseModel}
              onSelectThinking={(level) => selectedThinking.set(level)}
              onSelectConfig={chooseConfig}
              onCollapse={() => expanded.set(false)}
              onInputFocusChange={props.onInputFocusChange}
              testIDPrefix={tid}
            />
          </View>
        </View>
      </If>
    </View>
  );
}
