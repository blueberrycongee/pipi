import { Animated, batch, cleanup, colorScheme, computed, createAnimatedValue, effect, reduceMotion, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { JSX } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { AgentHarnessStatus } from "../agents/types";
import { thinkingText, tr } from "../lib/i18n";
import { COAT_IDS, COATS, type CoatId } from "../mascot/geometry";
import type { Model, SessionModelConfig, ThinkingLevel } from "../pi/protocol";
import { providerName } from "../pi/providers";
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
import { dedupeModelLabel } from "./ModelPicker";
import { PersonaAvatar } from "./PersonaAvatar";

type Preset = { id: string; label: () => string; description: () => string };

const PRESETS: Preset[] = [
  { id: "general", label: () => tr("General", "全能"), description: () => tr("A warm all-round assistant who knows how I work.", "温暖全能的助手，懂我的工作方式。") },
  { id: "coding", label: () => tr("Coding", "编码"), description: () => tr("A pragmatic pair programmer who knows my projects.", "务实的结对程序员，熟悉我的项目。") },
  { id: "design", label: () => tr("Design", "设计"), description: () => tr("A restrained design critic with a sharp eye.", "克制敏锐的设计伙伴，注重细节。") },
  { id: "writing", label: () => tr("Writing", "写作"), description: () => tr("A careful writing companion for clear ideas.", "细心的写作伙伴，帮我表达清楚。") },
  { id: "research", label: () => tr("Research", "调研"), description: () => tr("A patient researcher who gathers and synthesizes.", "耐心的调研助手，擅长收集和归纳。") },
];

/** Cloud-hosted ACP engines whose prewarm intentionally stops at `initialize` to avoid remote billing. */
const CLOUD_NO_PREWARM_AGENTS = new Set(["devin"]);
/** Show an inline search bar above the right-wing model list once an engine lists more than this many models. */
const SEARCH_LIST_THRESHOLD = 8;
/** How long cold-cache skeleton rows wait for a local prewarm catalog before settling on the quiet fallback hint. */
const PREWARM_TIMEOUT_MS = 8_000;
const DEFAULT_PI_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const DEFAULT_CLAUDE_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high"];

/** Duo-style left/right wing dimensions and critically damped horizontal spring constants. */
const LEFT_WING_W = 420;
const RIGHT_WING_W = 300;
const MIN_RIGHT_WING_W = 248;
const LAYER_MARGIN_X = 48;
const WING_SPRING_K = 360;
const WING_SPRING_C = 38;
const WING_SPRING_M = 1;

const SKELETON_ROWS = [
  { main: "62%", meta: 44 },
  { main: "76%", meta: 36 },
  { main: "52%", meta: 48 },
  { main: "68%", meta: 40 },
  { main: "56%", meta: 34 },
] as const;

const modelKey = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

function isPlaceholderCatalog(list: readonly Model[]): boolean {
  return list.length === 0 || (list.length === 1 && list[0]!.id === "default" && !list[0]!.reasoning);
}

function canPrewarmCatalog(agent: AgentHarnessStatus | undefined): boolean {
  if (!agent) return false;
  if (CLOUD_NO_PREWARM_AGENTS.has(agent.id)) return false;
  return agent.driver === "pi" || agent.driver === "claude" || agent.driver === "acp";
}

function configChoices(config: SessionModelConfig): { value: string | boolean; name: string; description?: string }[] {
  if (config.type === "boolean") {
    return [
      { value: true, name: tr("On", "开启") },
      { value: false, name: tr("Off", "关闭") },
    ];
  }
  return config.options ?? [];
}

/** Resolves valid thinking/effort levels for `(agent, model)` from real engine metadata only. */
export function thinkingLevelsForSelection(
  agent: Pick<AgentHarnessStatus, "id" | "driver"> | undefined,
  model: Model | undefined,
  cachedLevels: readonly ThinkingLevel[],
): ThinkingLevel[] {
  if (!agent || !model || model.provider === "unknown" || (model.id === "default" && !model.reasoning)) return [];
  if (agent.driver === "acp") {
    if (model.effortLevels && model.effortLevels.length > 0) {
      return model.effortLevels.length > 1 ? ([...model.effortLevels] as ThinkingLevel[]) : [];
    }
    if (!model.reasoning) return [];
    return cachedLevels.length > 1 ? [...cachedLevels] : [];
  }
  if (agent.driver === "claude") {
    if (!model.reasoning) return [];
    if (model.effortLevels && model.effortLevels.length > 0) {
      return [...new Set(["off", ...model.effortLevels])] as ThinkingLevel[];
    }
    return cachedLevels.length > 1 ? [...cachedLevels] : DEFAULT_CLAUDE_LEVELS;
  }
  if (agent.driver === "pi") {
    if (!model.reasoning) return [];
    return cachedLevels.length > 1 ? [...cachedLevels] : DEFAULT_PI_LEVELS;
  }
  if (!model.reasoning) return [];
  if (model.effortLevels && model.effortLevels.length > 0) {
    return [...new Set(["off", ...model.effortLevels])] as ThinkingLevel[];
  }
  return cachedLevels.length > 1 ? [...cachedLevels] : [];
}

/** Keeps the current thinking choice if valid on the next model; otherwise converges smoothly to a supported level. */
export function reconcileThinkingLevel(
  current: ThinkingLevel | undefined,
  available: readonly ThinkingLevel[],
  preferred?: ThinkingLevel,
): ThinkingLevel | undefined {
  if (available.length <= 1) return undefined;
  if (current && available.includes(current)) return current;
  if (preferred && available.includes(preferred)) return preferred;
  if (available.includes("medium")) return "medium";
  if (available.includes("high")) return "high";
  return available[0];
}

function pickInitialModel(models: readonly Model[], preferred?: { provider: string; id: string }): Model | undefined {
  if (isPlaceholderCatalog(models)) return undefined;
  if (preferred) {
    const exact =
      models.find((m) => m.id === preferred.id && m.provider === preferred.provider) ??
      models.find((m) => m.id === preferred.id);
    if (exact) return exact;
  }
  return models[0];
}

function pickInitialModelConfigs(
  configs: readonly SessionModelConfig[],
  preferred?: Record<string, string | boolean>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const cfg of configs) {
    const choices = configChoices(cfg);
    if (choices.length < 2) continue;
    const prefVal = preferred?.[cfg.id];
    if (prefVal !== undefined && choices.some((c) => c.value === prefVal)) {
      out[cfg.id] = prefVal;
    } else if (choices.some((c) => c.value === cfg.currentValue)) {
      out[cfg.id] = cfg.currentValue;
    } else {
      out[cfg.id] = choices[0]!.value;
    }
  }
  return out;
}

/** Equal-height warm neutral skeleton rows with a gentle linear sheen sweep for cold local engines. */
function SkeletonModelRows(props: { active: () => boolean; testIDPrefix: string }) {
  const sweep = createAnimatedValue(-1);
  effect(() => {
    const on = props.active();
    if (!on || reduceMotion()) {
      void sweep.stop();
      sweep.set(-1);
      return;
    }
    sweep.set(-1);
    const anim = Animated.keyframes(sweep, {
      keyframes: [
        { offset: 0, value: -1, easing: "easeInOut" },
        { offset: 0.72, value: 1.6, easing: "easeInOut" },
        { offset: 1, value: 1.6 },
      ],
      duration: 1950,
      iterations: "infinite",
    });
    void anim.start();
    cleanup(() => anim.stop());
  });
  cleanup(() => void sweep.stop());

  const sheenGradient = () =>
    colorScheme() === "dark"
      ? "linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.12) 50%, rgba(255,255,255,0) 100%)"
      : "linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.75) 50%, rgba(255,255,255,0) 100%)";

  return (
    <View
      testID={`${props.testIDPrefix}-model-skeleton`}
      accessibilityLabel={tr("Loading available models…", "正在读取可用模型…")}
      class="w-full gap-1 px-2.5 py-1"
    >
      {SKELETON_ROWS.map((row, index) => {
        const translateX = sweep.interpolate({
          inputRange: [-1, 1.6],
          outputRange: [-72 - index * 18, 220],
        });
        return (
          <View
            testID={`${props.testIDPrefix}-model-skeleton-${index}`}
            class={`${uiHeight(34)} w-full flex-row items-center justify-between gap-3 rounded-lg corner-squircle px-2.5`}
          >
            <View
              class="relative h-3 overflow-hidden rounded-full bg-foreground/[0.065] dark:bg-foreground/[0.09]"
              style={{ width: row.main }}
            >
              <View
                class="pointer-events-none absolute inset-y-0 w-16"
                style={{
                  backgroundImage: sheenGradient(),
                  transform: [{ translateX }],
                }}
              />
            </View>
            <View
              class="relative h-2.5 shrink-0 overflow-hidden rounded-full bg-foreground/[0.045] dark:bg-foreground/[0.065]"
              style={{ width: row.meta }}
            />
          </View>
        );
      })}
    </View>
  );
}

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
 * Shared by `PersonaCreateDialog` (floating layer, built-in title +
 * Cancel/Create footer) and `OnboardingPersonaStep` (embedded: `hideTitle` +
 * `hideFooter`, `leftFooterSlot` for its workspace row, `onInputFocusChange`
 * to suppress onboarding's Enter/Space page-advance while a field is focused,
 * and `onChange`/`onSubmit` handing the live `PersonaFormValue` outward).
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
  const modelQuery = signal("");
  const timedOutAgents = signal<Record<string, boolean>>({});
  const leftHeight = signal(0);

  const isActive = () => props.active?.() ?? true;
  const busyNow = () => Boolean(props.busy?.());
  const tid = props.testIDPrefix ?? "persona";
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
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  const prewarmedAgents = new Set<string>();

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

  const engines = () => availableAgents().filter((agent) => agent.available);
  const currentEngine = () => engines().find((agent) => agent.id === engine()) ?? engines()[0];
  const engineModels = () => cachedModelsForAgent(engine());
  const coldCatalog = () => isPlaceholderCatalog(engineModels());
  const availableThinking = () =>
    thinkingLevelsForSelection(currentEngine(), selectedModel(), cachedThinkingLevelsForAgent(engine()));
  const visibleModelConfigs = () => {
    if (coldCatalog()) return [];
    return cachedModelConfigsForAgent(engine()).filter((cfg) => configChoices(cfg).length >= 2);
  };

  const leftWidth = () => Math.min(LEFT_WING_W, Math.max(280, windowSize().width - LAYER_MARGIN_X));
  const canUnfoldSide = () => windowSize().width >= LEFT_WING_W + MIN_RIGHT_WING_W + LAYER_MARGIN_X + 1;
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
    const levels = thinkingLevelsForSelection(agent, model, cachedLevels);
    const thinking = reconcileThinkingLevel(undefined, levels, pref?.thinkingLevel);
    const configs = isPlaceholderCatalog(models) ? {} : pickInitialModelConfigs(cachedConfigs, pref?.modelConfigs);
    batch(() => {
      selectedModel.set(model);
      selectedThinking.set(thinking);
      selectedConfigs.set(configs);
      modelQuery.set("");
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
      modelQuery.set("");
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
      clearTimeout(probeTimer);
      probeTimer = undefined;
      prewarmedAgents.clear();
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
        timedOutAgents.set({});
      });
      wingOpacity.set(0);
      wingSlideX.set(-12);
      chevronProgress.set(0);
      hydrateForEngine(initialEngine);
    } else if (!active && wasActive) {
      snapWingShut();
      clearTimeout(probeTimer);
      probeTimer = undefined;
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
      clearTimeout(probeTimer);
      probeTimer = undefined;
      const pref = preferredChoice(agentId);
      const current = selectedModel();
      const validCurrent = current && models.find((m) => modelKey(m) === modelKey(current));
      const nextModel = validCurrent ?? pickInitialModel(models, pref?.model);
      const levels = thinkingLevelsForSelection(agent, nextModel, cachedLevels);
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

  // Cold-cache prewarm trigger for local engines when the user unfolds the right wing.
  effect(() => {
    const active = isActive();
    const isExpanded = expanded();
    const agentId = engine();
    const cold = coldCatalog();
    const timedOut = Boolean(timedOutAgents()[agentId]);
    clearTimeout(probeTimer);
    probeTimer = undefined;
    if (!active || !isExpanded || !cold) return;
    const agent = untracked(currentEngine);
    if (!canPrewarmCatalog(agent) || timedOut) return;
    if (!prewarmedAgents.has(agentId)) {
      prewarmedAgents.add(agentId);
      void prewarmAgentCatalog(agentId);
    }
    probeTimer = setTimeout(() => {
      probeTimer = undefined;
      timedOutAgents.update((prev) => ({ ...prev, [agentId]: true }));
    }, PREWARM_TIMEOUT_MS);
  });

  cleanup(() => {
    clearTimeout(probeTimer);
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

  const pressEngine = (agentId: string) => {
    if (engine() === agentId) {
      expanded.set(!expanded());
      return;
    }
    engine.set(agentId);
    hydrateForEngine(agentId);
    expanded.set(true);
  };

  const chooseModel = (model: Model) => {
    const agent = currentEngine();
    const levels = thinkingLevelsForSelection(agent, model, cachedThinkingLevelsForAgent(engine()));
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

  const showSkeleton = () => {
    const agent = currentEngine();
    return coldCatalog() && canPrewarmCatalog(agent) && !timedOutAgents()[engine()];
  };

  const modelMode = () => {
    if (coldCatalog()) return showSkeleton() ? "skeleton" : "fallback";
    return "list";
  };

  const showSearch = () => !coldCatalog() && engineModels().length > SEARCH_LIST_THRESHOLD;

  const filteredModels = computed<Model[]>(() => {
    const list = engineModels();
    const q = modelQuery().trim().toLowerCase();
    if (!q) return list;
    const agentName = currentEngine()?.name ?? "";
    return list.filter((m) => {
      const label = dedupeModelLabel(m.name || m.id, agentName).toLowerCase();
      const group = (m.group ?? providerName(m.provider)).toLowerCase();
      return label.includes(q) || m.id.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q) || group.includes(q);
    });
  });

  const groupedModels = computed<{ group: string; models: Model[] }[]>(() => {
    const list = filteredModels();
    if (engineModels().length <= SEARCH_LIST_THRESHOLD) {
      return list.length ? [{ group: "", models: list }] : [];
    }
    const groups = new Map<string, Model[]>();
    for (const model of list) {
      const g = model.group ?? providerName(model.provider);
      const arr = groups.get(g);
      if (arr) arr.push(model);
      else groups.set(g, [model]);
    }
    return [...groups.entries()].map(([group, models]) => ({ group, models }));
  });

  /** The submit-ready selection: placeholder catalogs and unsupported controls are already filtered out. */
  const currentValue = (): PersonaFormValue => {
    const model = selectedModel();
    const hasRealModel = Boolean(model && !coldCatalog() && model.provider !== "unknown");
    const levels = availableThinking();
    const thinking = hasRealModel && levels.length > 1 ? selectedThinking() : undefined;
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

  const coatButton = (id: CoatId) => {
    const selected = () => coat() === id;
    const label = () => tr(COATS[id].name.en, COATS[id].name.zh);
    return (
      <BaseButton
        testID={`${tid}-create-coat-${id}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={label()}
        onPress={() => {
          coat.set(id);
          coatTouched.set(true);
        }}
        class={`size-10 items-center justify-center rounded-xl corner-squircle border ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-hairline-hover bg-accent" : "border-transparent hover:bg-accent"
        }`}
      >
        <PersonaAvatar size={29} coat={id} mood={selected() ? "happy" : "idle"} still={!selected()} accessibilityLabel={label()} />
      </BaseButton>
    );
  };

  const chevronRotate = chevronProgress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "180deg"] });

  /** Right-wing inspector contents (zero top-level reactive reads so `<Input>` & `<Scroll>` stay mounted). */
  const renderInspectorBody = (compact = false) => {
    const hasThinking = () => !coldCatalog() && availableThinking().length > 1;
    const hasConfigs = () => visibleModelConfigs().length > 0;
    const activeThinkingHint = () => {
      const level = selectedThinking();
      return level ? thinkingText(level).hint : "";
    };

    return (
      <View class={compact ? "w-full" : "min-h-0 flex-1 w-full"}>
        {/* Top bar: engine mark + name + minimalist collapse button */}
        <If when={!compact}>
          <View class="flex-row items-center justify-between gap-2 px-4 pb-2.5 pt-4">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <AgentLogo id={engine()} size={15} />
              <Text class={`truncate ${uiType("sm")} font-medium text-foreground`}>{currentEngine()?.name ?? ""}</Text>
            </View>
            <BaseButton
              testID={`${tid}-wing-close`}
              accessibilityLabel={tr("Collapse model panel", "收起模型面板")}
              tooltip={tip(tr("Collapse", "收起"))}
              onPress={() => expanded.set(false)}
              class={`size-6 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
            >
              <Icon name="chevronLeft" size={13} tone="subtle" />
            </BaseButton>
          </View>
        </If>

        {/* Inline search bar for multi-model engines (> 8 models) */}
        <If when={showSearch()}>
          <View class="mx-3 mb-1.5 flex-row items-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-card/85 px-2.5 shadow-field dark:bg-card/70">
            <Icon name="search" size={12} tone="subtle" />
            <Input
              testID={`${tid}-model-search`}
              value={modelQuery()}
              placeholder={tr("Search models", "搜索模型")}
              accessibilityLabel={tr("Search models", "搜索模型")}
              onChange={({ value }) => modelQuery.set(value)}
              onFocus={() => props.onInputFocusChange?.(true)}
              onBlur={() => props.onInputFocusChange?.(false)}
              class={`${uiHeight(28)} min-w-0 flex-1 ${uiType("xs")} text-foreground caret-brand placeholder:text-subtle`}
            />
            <If when={Boolean(modelQuery())}>
              <BaseButton
                testID={`${tid}-model-search-clear`}
                accessibilityLabel={tr("Clear search", "清空搜索")}
                onPress={() => modelQuery.set("")}
                class={`size-4 items-center justify-center rounded-full ${PRESS} hover:bg-accent`}
              >
                <Icon name="x" size={10} tone="subtle" />
              </BaseButton>
            </If>
          </View>
        </If>

        {/* Middle main region: vertical model list, cold skeleton rows, or calm cloud fallback */}
        <If when={modelMode() === "skeleton"}>
          <View class={compact ? "w-full py-1" : "min-h-0 flex-1 justify-start pt-0.5"}>
            <SkeletonModelRows active={() => isActive() && expanded() && showSkeleton()} testIDPrefix={tid} />
          </View>
        </If>
        <If when={modelMode() === "fallback"}>
          <View class={compact ? "w-full px-4 py-4" : "min-h-0 flex-1 items-center justify-center px-6"}>
            <Text testID={`${tid}-model-fallback`} class={`text-center ${uiType("xs")} leading-relaxed text-subtle`}>
              {tr("Starts with the default model. Switch anytime from the top menu.", "默认模型启动，创建后可在顶部菜单切换")}
            </Text>
          </View>
        </If>
        <If when={modelMode() === "list"}>
          <Scroll
            testID={`${tid}-model-list`}
            class={compact ? "max-h-52 w-full" : "min-h-0 flex-1 w-full"}
            contentClass="px-2.5 pb-2.5 pt-0.5 gap-0.5"
          >
            <If when={groupedModels().length === 0}>
              <View class="items-center px-4 py-8">
                <Text class={`text-center ${uiType("xs")} text-muted-foreground`}>
                  {tr(`No models match “${modelQuery()}”.`, `没有与“${modelQuery()}”匹配的模型。`)}
                </Text>
              </View>
            </If>
            {groupedModels().map((section, sectionIdx) => (
              <View class={section.group && sectionIdx > 0 ? "mt-2" : undefined}>
                {section.group ? (
                  <Text class={`px-2.5 pb-1 pt-1 ${uiType("2xs")} font-medium text-subtle`}>{section.group}</Text>
                ) : null}
                <View class="gap-0.5">
                  {section.models.map((model) => {
                    const key = modelKey(model);
                    const selected = () => Boolean(selectedModel() && modelKey(selectedModel()!) === key);
                    const label = () => dedupeModelLabel(model.name || model.id, currentEngine()?.name ?? "");
                    return (
                      <BaseButton
                        testID={`${tid}-model-${model.id}`}
                        role="radio"
                        selected={selected()}
                        accessibilityLabel={label()}
                        onPress={() => chooseModel(model)}
                        class={`${uiHeight(34)} w-full flex-row items-center gap-2 rounded-lg corner-squircle border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
                          selected()
                            ? "border-hairline-hover bg-card shadow-field dark:bg-card/95"
                            : "border-transparent hover:bg-accent/80"
                        }`}
                      >
                        <Text
                          class={`min-w-0 flex-1 truncate ${uiType("sm")} ${
                            selected() ? "font-medium text-foreground" : "text-foreground/85"
                          }`}
                        >
                          {label()}
                        </Text>
                        {model.reasoning ? <Icon name="sparkle" size={11} tone="subtle" class="shrink-0 opacity-60" /> : null}
                        <View class="w-4 shrink-0 items-center">
                          {selected() ? <Icon name="check" size={13} tone="brand-text" /> : null}
                        </View>
                      </BaseButton>
                    );
                  })}
                </View>
              </View>
            ))}
          </Scroll>
        </If>

        {/* Bottom anchored controls: Thinking + modelConfigs (only shown when supported) */}
        <If when={hasThinking() || hasConfigs()}>
          <View class="w-full shrink-0">
            <View class="mx-3 h-[0.5px] bg-border/80" />
            <View testID={`${tid}-model-controls`} class="w-full gap-2.5 px-4 pb-4 pt-3">
              <If when={hasThinking()}>
                <View class="w-full gap-1.5">
                  <View class="flex-row items-center justify-between gap-2 px-0.5">
                    <View class="flex-row items-center gap-1.5">
                      <Icon name="thinking" size={12} tone="subtle" />
                      <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Thinking", "思考深度")}</Text>
                    </View>
                    {activeThinkingHint() ? (
                      <Text class={`truncate ${uiType("2xs")} text-subtle`}>{activeThinkingHint()}</Text>
                    ) : null}
                  </View>
                  <View
                    testID={`${tid}-thinking-segmented`}
                    class="w-full flex-row items-center gap-0.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/70 p-0.5 dark:bg-background/40"
                  >
                    {availableThinking().map((level) => {
                      const selected = () => selectedThinking() === level;
                      const info = thinkingText(level);
                      return (
                        <BaseButton
                          testID={`${tid}-thinking-${level}`}
                          role="radio"
                          selected={selected()}
                          tooltip={info.hint ? tip(info.hint) : undefined}
                          accessibilityLabel={`${tr("Thinking", "思考深度")}: ${info.label}`}
                          onPress={() => selectedThinking.set(level)}
                          class={`${uiHeight(24)} min-w-0 flex-1 items-center justify-center rounded-md corner-squircle px-1 ${PRESS} ${FOCUS_RING} ${
                            selected() ? "bg-card shadow-field dark:bg-card" : "hover:bg-accent/70"
                          }`}
                        >
                          <Text class={`truncate ${uiType("2xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                            {info.label}
                          </Text>
                        </BaseButton>
                      );
                    })}
                  </View>
                </View>
              </If>

              {visibleModelConfigs().map((cfg) => {
                const choices = configChoices(cfg);
                const currentVal = () => selectedConfigs()[cfg.id] ?? cfg.currentValue;
                return (
                  <View class="w-full gap-1.5">
                    <View class="flex-row items-center gap-1.5 px-0.5">
                      {cfg.id === "speed" ? <Icon name="bolt" size={12} tone="subtle" /> : null}
                      <Text class={`${uiType("xs")} text-muted-foreground`}>{cfg.name}</Text>
                    </View>
                    <View
                      testID={`${tid}-config-${cfg.id}`}
                      class="w-full flex-row items-center gap-0.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/70 p-0.5 dark:bg-background/40"
                    >
                      {choices.map((choice) => {
                        const selected = () => currentVal() === choice.value;
                        return (
                          <BaseButton
                            testID={`${tid}-config-${cfg.id}-${String(choice.value)}`}
                            role="radio"
                            selected={selected()}
                            tooltip={choice.description ? tip(choice.description) : undefined}
                            accessibilityLabel={`${cfg.name}: ${choice.name}`}
                            onPress={() => chooseConfig(cfg.id, choice.value)}
                            class={`${uiHeight(24)} min-w-0 flex-1 items-center justify-center rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} ${
                              selected() ? "bg-card shadow-field dark:bg-card" : "hover:bg-accent/70"
                            }`}
                          >
                            <Text class={`truncate ${uiType("2xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                              {choice.name}
                            </Text>
                          </BaseButton>
                        );
                      })}
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        </If>
      </View>
    );
  };

  return (
    <View testID={`${tid}-create-duo`} class="flex-row items-stretch">
      {/* Left Wing: Original compact creation panel — height never jumps on horizontal unfold */}
      <View
        testID={`${tid}-create-form`}
        class="items-center p-5"
        style={{ width: leftWidth() }}
        onLayout={(e) => {
          const h = Math.round(e.bounds.size.height);
          if (h > 0 && h !== untracked(leftHeight)) leftHeight.set(h);
        }}
      >
        <If when={!props.hideTitle}>
          <Text class={`${uiType("base")} font-medium text-foreground`}>{tr("New personal agent", "新建个人智能体")}</Text>
        </If>

        <View class={`${props.hideTitle ? "" : "mt-3"} size-18 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card shadow-raised`}>
          <PersonaAvatar avatar={() => image()} coat={() => coat()} size={52} mood="happy" testID={`${tid}-create-avatar-preview`} />
        </View>

        <View testID={`${tid}-create-coat-picker`} class="mt-3 flex-row flex-wrap justify-center gap-1">
          {COAT_IDS.map((id) => coatButton(id))}
        </View>
        <View class="mt-1.5 flex-row items-center gap-2">
          <BaseButton
            testID={`${tid}-create-upload-image`}
            onPress={() => void pickImage()}
            class={`${uiHeight(24)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
          >
            <Icon name="image" size={11} tone="muted-foreground" />
            <Text class={`${uiType("xs")} text-muted-foreground`}>{image() ? tr("Change Image…", "更换图片…") : tr("Upload Image…", "上传图片…")}</Text>
          </BaseButton>
          {image() ? (
            <BaseButton
              testID={`${tid}-create-remove-image`}
              onPress={() => image.set(undefined)}
              class={`${uiHeight(24)} items-center rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
            >
              <Text class={`${uiType("xs")} text-subtle`}>{tr("Remove", "移除")}</Text>
            </BaseButton>
          ) : null}
        </View>

        <Input
          autoFocus={props.autoFocus ?? true}
          value={name()}
          placeholder={tr("Name", "名字")}
          accessibilityLabel={tr("Personal agent name", "个人智能体名字")}
          testID={`${tid}-name-input`}
          onChange={({ value }) => name.set(value)}
          onSubmit={requestSubmit}
          onFocus={() => props.onInputFocusChange?.(true)}
          onBlur={() => props.onInputFocusChange?.(false)}
          class={`${uiHeight(32)} mt-4 w-full rounded-lg corner-squircle px-3 text-center ${uiType("base")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />

        <Scroll horizontal class="mt-2.5 w-full" contentClass="flex-row justify-center gap-1.5 px-1">
          {PRESETS.map((preset) => {
            const selected = () => description() === preset.description();
            return (
              <BaseButton
                testID={`${tid}-preset-${preset.id}`}
                onPress={() => choosePreset(preset)}
                class={`${uiHeight(24)} shrink-0 items-center rounded-full border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
                  selected() ? "border-hairline-hover bg-accent" : "border-hairline hover:bg-accent"
                }`}
              >
                <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{preset.label()}</Text>
              </BaseButton>
            );
          })}
        </Scroll>

        <Input
          value={description()}
          placeholder={tr("Role or personality (optional)", "角色或性格（可选）")}
          accessibilityLabel={tr("Personal agent description", "个人智能体描述")}
          testID={`${tid}-description-input`}
          onChange={({ value }) => description.set(value)}
          onSubmit={requestSubmit}
          onFocus={() => props.onInputFocusChange?.(true)}
          onBlur={() => props.onInputFocusChange?.(false)}
          class={`${uiHeight(32)} mt-2.5 w-full rounded-lg corner-squircle px-3 ${uiType("base")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />

        {engines().length >= 1 ? (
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
                  {renderInspectorBody(true)}
                </View>
              </Reveal>
            </If>
          </View>
        ) : null}

        <If when={Boolean(props.leftFooterSlot)}>
          <View class="mt-2.5 w-full">{props.leftFooterSlot}</View>
        </If>

        <If when={!props.hideFooter}>
          <View class="mt-4 w-full flex-row justify-end gap-2">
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
            {renderInspectorBody(false)}
          </View>
        </View>
      </If>
    </View>
  );
}
