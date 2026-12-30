import { Animated, cleanup, colorScheme, computed, createAnimatedValue, effect, keymap, platform, reduceMotion, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { JSX } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { AgentHarnessStatus } from "../agents/types";
import { thinkingShortLabel, thinkingText, tr, tf } from "../lib/i18n";
import type { Model, SessionModelConfig, ThinkingLevel } from "../pi/protocol";
import { providerName } from "../pi/providers";
import {
  activeAgentId,
  activePersonaSession,
  availableAgents,
  availableModels,
  cachedModelConfigsForAgent,
  cachedModelsForAgent,
  cachedThinkingLevelsForAgent,
  chooseModel,
  chooseModelConfig,
  chooseThinkingLevel,
  optimisticSessionModel,
  optimisticThinkingLevel,
  prewarmAgentCatalog,
  sessionState,
  showAgentSettings,
  switchAgentHarness,
  thinkingLevels,
} from "../store/app";
import { storedPersonaAgentChoice, storedSessionChoice, type AgentSessionChoice } from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { EffortFader, isOffThinkingLevel } from "../ui/EffortFader";
import { Icon, type IconName } from "../ui/Icon";
import { appForeground } from "../ui/motion";
import { FOCUS_RING, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiScale, uiType } from "../ui/typography";
import { dedupeModelLabel } from "./ModelPicker";

/** Cloud-hosted ACP engines whose prewarm intentionally stops at `initialize` to avoid remote billing. */
const CLOUD_NO_PREWARM_AGENTS = new Set(["devin"]);
/** Show an inline search bar above the model list once an engine lists more than this many models. */
const SEARCH_LIST_THRESHOLD = 8;
/** Constant standalone popover heights so switching engines never changes height or flips placement. */
const DEFAULT_RAIL_POPUP_HEIGHT = 452;
const DEFAULT_SINGLE_POPUP_HEIGHT = 396;
/** Right-pane width threshold for single-row inline parameter dock; narrower surfaces fall back to compact two-row layout. */
const INLINE_DOCK_MIN_WIDTH = 312;
/** Cap for inline dock labels so verbose config names never crush the right-side control. */
const MAX_DOCK_LABEL_WIDTH = 96;
const CJK_CHAR_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
/** How long cold-cache skeleton rows wait for a local prewarm catalog before settling on the quiet fallback hint. */
const PREWARM_TIMEOUT_MS = 8_000;
const DEFAULT_PI_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const DEFAULT_CLAUDE_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high"];
const DEFAULT_COLD_EFFORT_LEVELS: ThinkingLevel[] = ["low", "medium", "high"];

/** Engines whose cold catalogs may expose a temporary effort ladder until their real one arrives. */
const COLD_EFFORT_AGENT_IDS = new Set(["codex", "antigravity", "gemini", "devin", "cursor"]);
/** ACP harnesses explicitly documented as having no reasoning/effort control; empty until one is. */
const COLD_NO_EFFORT_ACP_AGENT_IDS = new Set<string>([]);

const SKELETON_ROWS = [
  { main: "62%", meta: 44 },
  { main: "76%", meta: 36 },
  { main: "52%", meta: 48 },
  { main: "68%", meta: 40 },
  { main: "56%", meta: 34 },
] as const;

export type Read<T> = T | (() => T);
const readProp = <T,>(value: Read<T> | undefined, fallback: T): T =>
  typeof value === "function" ? (value as () => T)() : value ?? fallback;
const readOptional = <T,>(value: Read<T | undefined>): T | undefined =>
  typeof value === "function" ? (value as () => T | undefined)() : value;

export const modelKey = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

export function isPlaceholderCatalog(list: readonly Model[]): boolean {
  return list.length === 0 || (list.length === 1 && list[0]!.id === "default" && !list[0]!.reasoning);
}

/** Deterministic pixel width estimate for `2xs` (10pt) segment text scaled by the current UI size. */
export function estimateSegmentTextPx(text: string, scale = uiScale()): number {
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) cjkCount++;
    else otherCount++;
  }
  return (cjkCount * 1.05 + otherCount * 0.62) * 10 * scale;
}

/** Net text width available inside one equal-width segment (`px-1.5`, `gap-0.5`, outer `p-0.5` + border). */
export function segmentSlotTextPx(controlW: number, count: number): number {
  if (count <= 0) return 0;
  return Math.floor((controlW - 6 - 2 * (count - 1)) / count) - 12;
}

/** True only when the option count stays within `maxCount` and every short label fits without truncation. */
export function fitsSegmentedControl(labels: readonly string[], maxCount: number, controlW: number, scale = uiScale()): boolean {
  const n = labels.length;
  if (n < 2 || n > maxCount) return false;
  const slotPx = segmentSlotTextPx(controlW, n);
  if (slotPx <= 0) return false;
  return labels.every((label) => estimateSegmentTextPx(label, scale) <= slotPx);
}

function isSpeedConfig(cfg: Pick<SessionModelConfig, "id">): boolean {
  return cfg.id === "speed" || cfg.id === "serviceTier";
}

function canPrewarmCatalog(agent: AgentHarnessStatus | undefined): boolean {
  if (!agent) return false;
  if (CLOUD_NO_PREWARM_AGENTS.has(agent.id)) return false;
  return agent.driver === "pi" || agent.driver === "claude" || agent.driver === "codex" || agent.driver === "acp";
}

export function configChoices(config: SessionModelConfig): { value: string | boolean; name: string; description?: string }[] {
  if (config.type === "boolean") {
    return [
      { value: true, name: tr("On", "开启") },
      { value: false, name: tr("Off", "关闭") },
    ];
  }
  return config.options ?? [];
}

function readyThinkingLevelsForSelection(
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

function coldCatalogInfersEffort(agent: Pick<AgentHarnessStatus, "id" | "driver">): boolean {
  if (agent.driver === "codex" || agent.driver === "cursor") return true;
  if (COLD_EFFORT_AGENT_IDS.has(agent.id)) return true;
  return agent.driver === "acp" && !COLD_NO_EFFORT_ACP_AGENT_IDS.has(agent.id);
}

/**
 * Resolves effective thinking/effort levels for `(agent, model)`. Ready models use only real
 * engine metadata; cold catalogs receive a truthful temporary ladder from cached levels or the
 * engine family so the control is usable immediately, then reconciles when prewarm lands.
 */
export function effectiveThinkingLevelsForSelection(
  agent: Pick<AgentHarnessStatus, "id" | "driver"> | undefined,
  model: Model | undefined,
  cachedLevels: readonly ThinkingLevel[],
): ThinkingLevel[] {
  if (!agent) return [];
  const cold = !model || model.provider === "unknown" || (model.id === "default" && !model.reasoning);
  if (!cold) return readyThinkingLevelsForSelection(agent, model, cachedLevels);
  if (cachedLevels.length > 1) return [...cachedLevels];
  if (agent.driver === "pi") return [...DEFAULT_PI_LEVELS];
  if (agent.driver === "claude") return [...DEFAULT_CLAUDE_LEVELS];
  if (coldCatalogInfersEffort(agent)) return [...DEFAULT_COLD_EFFORT_LEVELS];
  return [];
}

/** Back-compatible name kept for existing callers; now includes the cold-catalog inference. */
export function thinkingLevelsForSelection(
  agent: Pick<AgentHarnessStatus, "id" | "driver"> | undefined,
  model: Model | undefined,
  cachedLevels: readonly ThinkingLevel[],
): ThinkingLevel[] {
  return effectiveThinkingLevelsForSelection(agent, model, cachedLevels);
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

export function pickInitialModel(models: readonly Model[], preferred?: { provider: string; id: string }): Model | undefined {
  if (isPlaceholderCatalog(models)) return undefined;
  if (preferred) {
    const exact =
      models.find((m) => m.id === preferred.id && m.provider === preferred.provider) ??
      models.find((m) => m.id === preferred.id);
    if (exact) return exact;
  }
  return models[0];
}

export function pickInitialModelConfigs(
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
    if (!on || reduceMotion() || !appForeground()) {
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
      frameRate: 24,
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
            class={`${uiHeight(32)} w-full flex-row items-center justify-between gap-3 rounded-lg corner-squircle px-2.5`}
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

/** One engine as a selectable pill: its logo and name, the picked one raised on a card. */
function engineChip(tid: string, agent: AgentHarnessStatus, selected: () => boolean, onPress: () => void, height = 26) {
  return (
    <BaseButton
      testID={`${tid}-engine-${agent.id}`}
      role="radio"
      selected={selected()}
      accessibilityLabel={agent.name}
      onPress={onPress}
      class={`${uiHeight(height)} shrink-0 flex-row items-center gap-1.5 rounded-full border-[0.5px] px-2.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
        selected() ? "border-hairline-hover bg-card shadow-field dark:bg-card" : "border-transparent hover:bg-accent"
      }`}
    >
      <AgentLogo id={agent.id} size={13} />
      <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{agent.name}</Text>
    </BaseButton>
  );
}

/**
 * The shared engine/model/thinking inspector: creation form wing, compact
 * single-column reveal, and live-session rail+detail popup all render the same
 * catalog body while their callers own the selection.
 */
export function PersonaEnginePanel(props: {
  /** `title`: the engine is picked elsewhere (`PersonaEngineChips`); the panel heads its models with the engine's name. */
  headerMode: "wing" | "compact" | "tabs" | "title";
  fillHeight?: Read<boolean>;
  active?: Read<boolean>;
  agents: Read<AgentHarnessStatus[]>;
  agentId: Read<string>;
  /** Currently running live-session engine id; omitted by creation forms so no "Current" badge or rail bar appears. */
  activeAgentId?: Read<string | undefined>;
  models: Read<Model[]>;
  selectedModel: Read<Model | undefined>;
  thinkingLevels: Read<ThinkingLevel[]>;
  selectedThinking: Read<ThinkingLevel | undefined>;
  modelConfigs: Read<SessionModelConfig[]>;
  selectedConfigs: Read<Record<string, string | boolean>>;
  fallbackText?: Read<string | undefined>;
  /** Live sessions can legitimately sit on an engine's `default` model; only previews treat it as a cold catalog. */
  placeholderAsList?: Read<boolean>;
  onSelectEngine?: (agentId: string) => void;
  onSelectModel?: (model: Model) => void;
  onSelectThinking?: (level: ThinkingLevel) => void;
  onSelectConfig?: (configId: string, value: string | boolean) => void;
  onCollapse?: () => void;
  /** Close the hosting popover/layer before following the empty state into engine settings. */
  onClose?: () => void;
  onInputFocusChange?: (focused: boolean) => void;
  footerSlot?: JSX.Element;
  /** `title` or `tabs`: what stands at the end of the engine's top row (a layer's close button). */
  headerAccessory?: JSX.Element;
  /** Host-controlled exact width for anchored dual-wing panels; omitted keeps the popup's window-derived measure. */
  panelWidth?: Read<number | undefined>;
  /** Host-controlled exact height for standalone popups; omitted uses a constant window-clamped height so switching engines never jumps or flips placement. */
  panelHeight?: Read<number | undefined>;
  maxPanelHeight?: Read<number | undefined>;
  testIDPrefix?: string;
}) {
  const tid = props.testIDPrefix ?? "persona";
  const modelQuery = signal("");
  const timedOutAgents = signal<Record<string, boolean>>({});
  type DockPickerState = { kind: "config"; configId: string } | null;
  const activePicker = signal<DockPickerState>(null);
  const effortPreview = signal<ThinkingLevel | undefined>(undefined);
  const measuredPaneWidth = signal(0);
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  const prewarmedAgents = new Set<string>();

  const active = () => readProp(props.active, true);
  const agents = () => readProp(props.agents, [] as AgentHarnessStatus[]);
  const engine = () => readProp(props.agentId, "");
  const activeEngineId = () => readOptional(props.activeAgentId);
  const isActiveEngine = () => Boolean(activeEngineId() && activeEngineId() === engine());
  const isActiveAgent = (id: string) => Boolean(activeEngineId() && activeEngineId() === id);
  const currentEngine = () => agents().find((agent) => agent.id === engine()) ?? agents()[0];
  const engineModels = () => readProp(props.models, [] as Model[]);
  const coldCatalog = () => isPlaceholderCatalog(engineModels()) && !readProp(props.placeholderAsList, false);
  const selectedModel = () => readProp(props.selectedModel, undefined as Model | undefined);
  const selectedThinking = () => readProp(props.selectedThinking, undefined as ThinkingLevel | undefined);
  const availableThinking = () => readProp(props.thinkingLevels, [] as ThinkingLevel[]);
  const selectedConfigs = () => readProp(props.selectedConfigs, {} as Record<string, string | boolean>);
  const visibleModelConfigs = () => {
    if (coldCatalog()) return [];
    return readProp(props.modelConfigs, [] as SessionModelConfig[]).filter((cfg) => configChoices(cfg).length >= 2);
  };
  const retryCatalogProbe = () => {
    const agentId = engine();
    if (!agentId) return;
    prewarmedAgents.delete(agentId);
    timedOutAgents.update((prev) => {
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
  };

  let lastEngine: string | undefined;
  effect(() => {
    const id = engine();
    if (lastEngine === undefined) {
      lastEngine = id;
      return;
    }
    if (id !== lastEngine) {
      lastEngine = id;
      modelQuery.set("");
      activePicker.set(null);
      effortPreview.set(undefined);
    }
  });

  effect(() => {
    if (!active()) {
      activePicker.set(null);
      effortPreview.set(undefined);
    }
  });

  effect(() => {
    const picker = activePicker();
    if (!picker) return;
    if (picker.kind === "config" && !visibleModelConfigs().some((cfg) => cfg.id === picker.configId)) activePicker.set(null);
  });

  effect(() => {
    if (!active() || !activePicker()) return;
    cleanup(keymap.bind("escape", () => activePicker.set(null), { when: "always", overFocused: true }));
  });

  // Cold-cache prewarm trigger for local engines while the panel is actually open.
  effect(() => {
    const isActive = active();
    const agentId = engine();
    const cold = coldCatalog();
    const timedOut = Boolean(timedOutAgents()[agentId]);
    clearTimeout(probeTimer);
    probeTimer = undefined;
    if (!isActive) {
      prewarmedAgents.delete("codex");
      return;
    }
    // Keep a live Codex fallback selectable while checking for a newer CLI.
    if (!cold && !(agentId === "codex" && isPlaceholderCatalog(engineModels()))) return;
    const agent = untracked(currentEngine);
    if (!canPrewarmCatalog(agent) || (timedOut && agentId !== "codex")) return;
    if (!prewarmedAgents.has(agentId)) {
      prewarmedAgents.add(agentId);
      void prewarmAgentCatalog(agentId);
    }
    if (!cold || timedOut) return;
    probeTimer = setTimeout(() => {
      probeTimer = undefined;
      timedOutAgents.update((prev) => ({ ...prev, [agentId]: true }));
    }, PREWARM_TIMEOUT_MS);
  });

  cleanup(() => clearTimeout(probeTimer));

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

  const compact = props.headerMode === "compact";
  const tabs = props.headerMode === "tabs";
  const titled = props.headerMode === "title";
  const popup = tabs || titled;
  const hasEngineRail = () => tabs && agents().length >= 2;
  const fill = () => readProp(props.fillHeight, false);
  const fillsParent = () => (!compact && !popup) || fill();
  const fixedPopupHeight = () => popup && !fill();
  const stretches = () => fillsParent() || fixedPopupHeight();
  const popupWidth = () =>
    readOptional(props.panelWidth) ?? Math.max(240, Math.min(hasEngineRail() ? 420 : 348, windowSize().width - 24));
  const effectivePopupWidth = () => Math.min(popupWidth(), Math.max(240, windowSize().width - 24));
  const popupHeight = () => {
    const explicit = readOptional(props.panelHeight);
    if (explicit !== undefined) return explicit;
    const target = hasEngineRail() ? DEFAULT_RAIL_POPUP_HEIGHT : DEFAULT_SINGLE_POPUP_HEIGHT;
    const floor = hasEngineRail() ? 260 : 240;
    return Math.min(target, readOptional(props.maxPanelHeight) ?? target, Math.max(floor, windowSize().height - 140));
  };
  const hasEffortRail = () =>
    popup &&
    hasEngineRail() &&
    effectivePopupWidth() >= 396 &&
    popupHeight() >= 260 &&
    !props.headerAccessory;
  const effortDisabled = () => availableThinking().length <= 1;
  const displayedThinking = () => effortPreview() ?? selectedThinking() ?? availableThinking()[0];
  const showDockThinking = () => !hasEffortRail() && availableThinking().length > 1;
  const initialPaneWidth = () =>
    popup ? effectivePopupWidth() - (hasEngineRail() ? 48 : 0) - (hasEffortRail() ? 48 : 0) : 300;
  const paneWidth = () => (measuredPaneWidth() > 0 ? measuredPaneWidth() : initialPaneWidth());
  const inlineDock = () => paneWidth() >= INLINE_DOCK_MIN_WIDTH;
  const reasoningLabel = () => tr("Reasoning", "思考深度");
  const searchPlaceholder = () => {
    const name = currentEngine()?.name;
    return name ? tf("Search {name} models…", "搜索 {name} 模型…", { name }) : tr("Search models", "搜索模型");
  };
  const dockLabelWidth = () => {
    const scale = uiScale();
    const estimateLabel = (text: string, hasIcon: boolean) =>
      Math.ceil(estimateSegmentTextPx(text, scale) * 1.1) + (hasIcon ? 18 : 0) + 4;
    let maxW = 0;
    for (const cfg of visibleModelConfigs()) {
      maxW = Math.max(maxW, estimateLabel(cfg.name, isSpeedConfig(cfg)));
    }
    return Math.min(MAX_DOCK_LABEL_WIDTH, maxW);
  };
  const dockControlWidth = () =>
    inlineDock() ? Math.max(0, paneWidth() - 28 - dockLabelWidth() - 8) : Math.max(0, paneWidth() - 28);
  const configUsesSegmented = (cfg: SessionModelConfig) =>
    fitsSegmentedControl(
      configChoices(cfg).map((choice) => choice.name),
      3,
      dockControlWidth(),
    );
  const fallbackText = () =>
    readProp(props.fallbackText, undefined as string | undefined) ??
    tr("Starts with the default model. Switch anytime from the top menu.", "默认模型启动，创建后可在顶部菜单切换");

  const engineRail = () => (
    <View
      testID={`${tid}-engine-rail`}
      class="relative w-[48px] shrink-0 overflow-hidden border-r-[0.5px] border-border/80 bg-muted/32 dark:bg-muted/24"
    >
      <Scroll
        testID={`${tid}-engine-rail-scroll`}
        class="absolute inset-0"
        contentClass="items-center gap-1 py-2.5"
      >
        {agents().map((agent) => {
          const selected = () => engine() === agent.id;
          const running = () => isActiveAgent(agent.id);
          return (
            <View class="relative w-full items-center">
              <If when={running()}>
                <View
                  testID={`${tid}-engine-active-indicator`}
                  class="pointer-events-none absolute left-0.5 top-1/2 h-[14px] w-[2px] -translate-y-1/2 rounded-full bg-brand"
                />
              </If>
              <BaseButton
                testID={`${tid}-engine-${agent.id}`}
                role="radio"
                selected={selected()}
                accessibilityLabel={agent.name}
                tooltip={tip(agent.name, undefined, "right")}
                onPress={() => props.onSelectEngine?.(agent.id)}
                class={`size-9 shrink-0 items-center justify-center rounded-lg corner-squircle border-[0.5px] ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
                  selected()
                    ? "border-hairline-hover bg-card shadow-field dark:bg-card"
                    : "border-transparent opacity-65 hover:opacity-100 hover:bg-accent/80"
                }`}
              >
                <AgentLogo id={agent.id} size={18} />
              </BaseButton>
            </View>
          );
        })}
      </Scroll>
    </View>
  );

  const effortRailTooltip = () => {
    if (effortDisabled() || !displayedThinking()) {
      return tip(tr("This model does not support reasoning", "当前模型不支持思考深度"), undefined, "left");
    }
    const info = thinkingText(displayedThinking()!);
    const text = info.hint
      ? tf("{title} · {label} ({hint})", "{title} · {label}（{hint}）", {
          title: reasoningLabel(),
          label: info.label,
          hint: info.hint,
        })
      : `${reasoningLabel()} · ${info.label}`;
    return tip(text, undefined, "left");
  };

  const effortRail = () => (
    <View
      testID={`${tid}-thinking-rail`}
      tooltip={effortRailTooltip()}
      class="w-[48px] shrink-0 flex-col items-center border-l-[0.5px] border-border/80 bg-muted/24 dark:bg-muted/18"
    >
      <View
        class={`min-h-0 flex-1 w-full flex-col items-center ${
          effortDisabled() ? "opacity-35 pointer-events-none" : ""
        }`}
      >
        <View class="w-full shrink-0 items-center px-1 pb-1.5 pt-2.5">
          <Text
            testID={`${tid}-thinking-rail-label`}
            style={{ numberOfLines: 1 }}
            adjustsFontSizeToFit
            minimumFontScale={0.75}
            class={`w-full truncate text-center ${uiType("2xs")} font-medium ${
              effortDisabled() || isOffThinkingLevel(displayedThinking()) ? "text-subtle" : "text-foreground"
            }`}
          >
            {effortDisabled() || !displayedThinking() ? "—" : thinkingShortLabel(displayedThinking()!)}
          </Text>
        </View>
        <EffortFader
          orientation="vertical"
          levels={availableThinking}
          value={selectedThinking}
          disabled={effortDisabled}
          onSelect={(level) => props.onSelectThinking?.(level)}
          onPreviewChange={(level) => effortPreview.set(level)}
          testIDPrefix={`${tid}-thinking`}
        />
        <View class="shrink-0 items-center pb-2.5 pt-1.5">
          <Icon
            name="thinking"
            size={13}
            tone={!effortDisabled() && Boolean(displayedThinking()) && !isOffThinkingLevel(displayedThinking()) ? "brand-text" : "subtle"}
          />
        </View>
      </View>
    </View>
  );

  const activePickerConfig = () => {
    const picker = activePicker();
    if (!picker || picker.kind !== "config") return undefined;
    return visibleModelConfigs().find((cfg) => cfg.id === picker.configId);
  };
  const pickerHeaderTitle = () => {
    const picker = activePicker();
    if (!picker) return "";
    return activePickerConfig()?.name ?? "";
  };
  const pickerHeaderIcon = (): IconName | undefined => {
    const picker = activePicker();
    if (!picker) return undefined;
    const cfg = activePickerConfig();
    return cfg && isSpeedConfig(cfg) ? "bolt" : undefined;
  };

  const body = (
    <View
      testID={`${tid}-engine-panel`}
      class={
        hasEngineRail()
          ? fillsParent()
            ? "min-h-0 flex-1 flex-row items-stretch w-full"
            : "flex-row items-stretch w-full"
          : fillsParent()
            ? "min-h-0 flex-1 flex-col w-full"
            : fixedPopupHeight()
              ? "flex-col w-full"
              : "w-full"
      }
      style={
        popup
          ? {
              width: popupWidth(),
              maxWidth: windowSize().width - 24,
              ...(fixedPopupHeight() ? { height: popupHeight() } : {}),
            }
          : undefined
      }
    >
      <If when={hasEngineRail()}>{engineRail()}</If>

      <View
        class={`relative overflow-hidden ${
          hasEngineRail()
            ? stretches()
              ? "min-h-0 min-w-0 flex-1 flex-col"
              : "min-w-0 flex-1 flex-col"
            : stretches()
              ? "min-h-0 flex-1 flex-col w-full"
              : `w-full ${activePicker() ? "min-h-[220px]" : ""}`
        }`}
        onLayout={(e) => {
          const w = Math.round(e.bounds.size.width);
          if (w > 0 && w !== untracked(measuredPaneWidth)) measuredPaneWidth.set(w);
        }}
      >
        <If when={props.headerMode === "wing"}>
          <View class="shrink-0 flex-row items-center justify-between gap-2 px-4 pb-2.5 pt-4">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <AgentLogo id={engine()} size={15} />
              <Text class={`truncate ${uiType("sm")} font-medium text-foreground`}>{currentEngine()?.name ?? ""}</Text>
            </View>
            <BaseButton
              testID={`${tid}-wing-close`}
              accessibilityLabel={tr("Collapse model panel", "收起模型面板")}
              tooltip={tip(tr("Collapse", "收起"))}
              onPress={() => props.onCollapse?.()}
              class={`size-6 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
            >
              <Icon name="chevronLeft" size={13} tone="subtle" />
            </BaseButton>
          </View>
        </If>

        <If when={hasEngineRail() && !showSearch()}>
          <View
            testID={`${tid}-engine-header`}
            class="shrink-0 flex-row items-center justify-between gap-2 px-3.5 pb-1 pt-2.5"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Text class={`min-w-0 shrink truncate ${uiType("xs")} font-medium text-foreground`}>
                {currentEngine()?.name ?? ""}
              </Text>
              <If when={isActiveEngine()}>
                <View
                  testID={`${tid}-current-engine`}
                  class="shrink-0 rounded-full bg-muted/75 px-1.5 py-0.5"
                >
                  <Text class={`${uiType("2xs")} text-subtle`}>{tr("Current", "当前")}</Text>
                </View>
              </If>
            </View>
            <If when={Boolean(props.headerAccessory)}>{props.headerAccessory}</If>
          </View>
        </If>

        <If when={tabs && !hasEngineRail()}>
          <View
            testID={`${tid}-engine-header`}
            class="shrink-0 flex-row items-center justify-between gap-2 px-3.5 pb-1.5 pt-3"
          >
            <View testID={`${tid}-engine-single`} class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <AgentLogo id={currentEngine()?.id ?? ""} size={14} />
              <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} font-semibold text-foreground`}>
                {currentEngine()?.name ?? ""}
              </Text>
            </View>
            <If when={Boolean(props.headerAccessory)}>{props.headerAccessory}</If>
          </View>
        </If>

        <If when={titled}>
          <View testID={`${tid}-engine-title`} class="shrink-0 flex-row items-center justify-between gap-2 pb-2 pl-4 pr-3 pt-3">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <AgentLogo id={engine()} size={15} />
              <Text class={`truncate ${uiType("sm")} font-medium text-foreground`}>{currentEngine()?.name ?? ""}</Text>
            </View>
            {props.headerAccessory}
          </View>
        </If>

        <If when={showSearch()}>
          <View class={`shrink-0 mx-3 mb-1.5 ${hasEngineRail() || compact ? "mt-2.5" : ""} flex-row items-center gap-1.5`}>
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-card/85 px-2.5 shadow-field dark:bg-card/70">
              <Icon name="search" size={12} tone="subtle" />
              <Input
                testID={`${tid}-model-search`}
                value={modelQuery()}
                placeholder={searchPlaceholder()}
                accessibilityLabel={searchPlaceholder()}
                autoCorrect={false}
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
            <If when={hasEngineRail() && Boolean(props.headerAccessory)}>{props.headerAccessory}</If>
          </View>
        </If>

        <If when={modelMode() === "skeleton"}>
          <View class={stretches() ? "min-h-0 flex-1 overflow-hidden justify-start pt-0.5" : "w-full py-1"}>
            <SkeletonModelRows active={() => active() && showSkeleton()} testIDPrefix={tid} />
          </View>
        </If>
        <If when={modelMode() === "fallback"}>
          <View class={stretches() ? "min-h-0 flex-1 items-center justify-center px-6" : "w-full px-4 py-4"}>
            <View class="items-center gap-2">
              <Text testID={`${tid}-model-fallback`} class={`text-center ${uiType("xs")} leading-relaxed text-subtle`}>
                {fallbackText()}
              </Text>
              <If when={coldCatalog() && canPrewarmCatalog(currentEngine()) && Boolean(timedOutAgents()[engine()])}>
                <BaseButton
                  testID={`${tid}-model-reload`}
                  accessibilityLabel={tr("Reload", "重新读取")}
                  onPress={retryCatalogProbe}
                  class={`${uiHeight(24)} flex-row items-center gap-1 rounded-full border-[0.5px] border-hairline bg-card/75 px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="refresh" size={10} tone="subtle" />
                  <Text class={`${uiType("2xs")} text-muted-foreground`}>{tr("Reload", "重新读取")}</Text>
                </BaseButton>
              </If>
            </View>
          </View>
        </If>
        <If when={modelMode() === "list"}>
          <Scroll
            testID={`${tid}-model-list`}
            class={stretches() ? "min-h-0 flex-1 w-full" : "max-h-52 w-full"}
            contentClass="px-2.5 pb-2.5 pt-0.5 gap-0.5"
          >
            <If when={groupedModels().length === 0}>
              <View class="items-center gap-3 px-4 py-8">
                <Text class={`text-center ${uiType("xs")} text-muted-foreground`}>
                  {engineModels().length
                    ? tf("No models match “{modelQuery}”.", "没有与“{modelQuery}”匹配的模型。", {"modelQuery": modelQuery()})
                    : tr("Connect a provider to see its models here.", "连接服务商后即可在此查看其模型。")}
                </Text>
                <If when={platform.desktop && engineModels().length === 0}>
                  <BaseButton
                    testID={`${tid}-model-configure`}
                    accessibilityLabel={tf("Configure {name}", "配置 {name}", {"name": currentEngine()?.name ?? ""})}
                    onPress={() => {
                      props.onClose?.();
                      showAgentSettings(engine());
                    }}
                    class={`${uiHeight(28)} justify-center rounded-md corner-squircle bg-secondary px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-secondary/80`}
                  >
                    <Text class={`${uiType("base")} font-medium text-secondary-foreground`}>{tf("Configure {name}", "配置 {name}", {"name": currentEngine()?.name ?? ""})}</Text>
                  </BaseButton>
                </If>
              </View>
            </If>
            {groupedModels().map((section, sectionIdx) => (
              <View class={section.group && sectionIdx > 0 ? "mt-2" : undefined}>
                {section.group ? <Text class={`px-2.5 pb-1 pt-1 ${uiType("2xs")} font-medium text-subtle`}>{section.group}</Text> : null}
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
                        onPress={() => props.onSelectModel?.(model)}
                        class={`${uiHeight(32)} w-full flex-row items-center gap-2 rounded-lg corner-squircle border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
                          selected() ? "border-hairline-hover bg-card shadow-field dark:bg-card/95" : "border-transparent hover:bg-accent/80"
                        }`}
                      >
                        <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-foreground/85"}`}>
                          {label()}
                        </Text>
                        {model.reasoning ? <Icon name="sparkle" size={11} tone="subtle" class="shrink-0 opacity-60" /> : null}
                        <View class="w-4 shrink-0 items-center">{selected() ? <Icon name="check" size={13} tone="brand-text" /> : null}</View>
                      </BaseButton>
                    );
                  })}
                </View>
              </View>
            ))}
          </Scroll>
        </If>

        <If when={showDockThinking() || visibleModelConfigs().length > 0}>
          <View
            testID={`${tid}-model-controls`}
            class="w-full shrink-0 gap-2 border-t-[0.5px] border-border/80 bg-muted/28 px-3.5 py-2.5 dark:bg-muted/18"
          >
            <If when={showDockThinking()}>
              {(() => {
                const shownInfo = () => (displayedThinking() ? thinkingText(displayedThinking()!) : undefined);
                const labelTooltip = () => {
                  const info = shownInfo();
                  if (!info || !info.hint) return undefined;
                  return tip(`${info.label} · ${info.hint}`, undefined, "top");
                };
                return (
                  <View class="w-full gap-1.5">
                    <View class="flex-row items-center justify-between gap-2 px-0.5" tooltip={labelTooltip()}>
                      <View class="flex-row items-center gap-1.5">
                        <Icon name="thinking" size={12} tone="subtle" class="shrink-0" />
                        <Text class={`truncate ${uiType("xs")} text-muted-foreground`}>{reasoningLabel()}</Text>
                      </View>
                      <Text testID={`${tid}-thinking-value`} class={`truncate ${uiType("xs")} font-medium text-foreground`}>
                        {shownInfo()?.label ?? ""}
                      </Text>
                    </View>
                    <EffortFader
                      orientation="horizontal"
                      levels={availableThinking}
                      value={selectedThinking}
                      onSelect={(level) => props.onSelectThinking?.(level)}
                      onPreviewChange={(level) => effortPreview.set(level)}
                      testIDPrefix={`${tid}-thinking`}
                    />
                  </View>
                );
              })()}
            </If>

            {visibleModelConfigs().map((cfg) => {
              const choices = configChoices(cfg);
              const currentVal = () => selectedConfigs()[cfg.id] ?? cfg.currentValue;
              const currentChoice = () => choices.find((c) => c.value === currentVal()) ?? choices[0];
              const speedIcon = isSpeedConfig(cfg);
              const labelTooltip = () => {
                const choice = currentChoice();
                if (!choice) return undefined;
                const desc = choice.description && choice.description !== choice.name ? `${choice.name} · ${choice.description}` : choice.name;
                return tip(desc, undefined, "top");
              };
              const configControl = () => (
                <If
                  when={configUsesSegmented(cfg)}
                  else={
                    <BaseButton
                      testID={`${tid}-config-${cfg.id}-trigger`}
                      accessibilityLabel={`${cfg.name}: ${currentChoice()?.name ?? ""}`}
                      onPress={() => activePicker.set({ kind: "config", configId: cfg.id })}
                      class={`${uiHeight(28)} ${inlineDock() ? "min-w-0 flex-1" : "w-full"} flex-row items-center justify-between gap-2 rounded-lg corner-squircle border-[0.5px] border-hairline bg-card/85 px-2.5 shadow-field dark:bg-card/70 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
                    >
                      <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} font-medium text-foreground`}>
                        {currentChoice()?.name ?? ""}
                      </Text>
                      <Icon name="chevronRight" size={12} tone="subtle" class="shrink-0" />
                    </BaseButton>
                  }
                >
                  <View
                    testID={`${tid}-config-${cfg.id}`}
                    class={`${uiHeight(26)} ${inlineDock() ? "min-w-0 flex-1" : "w-full"} flex-row items-center gap-0.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/70 p-0.5 dark:bg-background/40`}
                  >
                    {choices.map((choice) => {
                      const selected = () => currentVal() === choice.value;
                      return (
                        <BaseButton
                          testID={`${tid}-config-${cfg.id}-${String(choice.value)}`}
                          role="radio"
                          selected={selected()}
                          tooltip={choice.description && choice.description !== choice.name ? tip(choice.description, undefined, "top") : undefined}
                          accessibilityLabel={`${cfg.name}: ${choice.name}`}
                          onPress={() => props.onSelectConfig?.(cfg.id, choice.value)}
                          class={`h-full min-w-0 flex-1 items-center justify-center rounded-md corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} ${
                            selected() ? "bg-card shadow-field dark:bg-card" : "hover:bg-accent/70"
                          }`}
                        >
                          <Text class={`truncate ${uiType("2xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{choice.name}</Text>
                        </BaseButton>
                      );
                    })}
                  </View>
                </If>
              );

              return (
                <If
                  when={inlineDock()}
                  else={
                    <View class="w-full gap-1.5">
                      <View class="flex-row items-center justify-between gap-2 px-0.5">
                        <View class="flex-row items-center gap-1.5">
                          {speedIcon ? <Icon name="bolt" size={12} tone="subtle" class="shrink-0" /> : null}
                          <Text class={`truncate ${uiType("xs")} text-muted-foreground`}>{cfg.name}</Text>
                        </View>
                        {currentChoice()?.description && currentChoice()!.description !== currentChoice()!.name ? (
                          <Text class={`truncate ${uiType("2xs")} text-subtle`}>{currentChoice()!.description}</Text>
                        ) : null}
                      </View>
                      {configControl()}
                    </View>
                  }
                >
                  <View class={`${uiHeight(28)} w-full flex-row items-center gap-2`}>
                    <View
                      class="shrink-0 max-w-[96px] flex-row items-center gap-1.5"
                      style={{ width: dockLabelWidth() }}
                      tooltip={labelTooltip()}
                    >
                      {speedIcon ? <Icon name="bolt" size={12} tone="subtle" class="shrink-0" /> : null}
                      <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-muted-foreground`}>{cfg.name}</Text>
                    </View>
                    {configControl()}
                  </View>
                </If>
              );
            })}
          </View>
        </If>
        {props.footerSlot}

        <If when={Boolean(activePicker())}>
          <View
            testID={`${tid}-picker-overlay`}
            class="absolute inset-0 z-10 flex-col bg-popover"
          >
            <View
              testID={`${tid}-picker-header`}
              class="h-9 shrink-0 flex-row items-center gap-1.5 border-b-[0.5px] border-border/80 px-2.5"
            >
              <BaseButton
                testID={`${tid}-picker-back`}
                accessibilityLabel={tr("Back", "返回")}
                tooltip={tip(tr("Back", "返回"), undefined, "bottom")}
                onPress={() => activePicker.set(null)}
                class={`size-6 shrink-0 items-center justify-center rounded-md corner-squircle ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
              >
                <Icon name="arrowLeft" size={13} tone="muted-foreground" />
              </BaseButton>
              <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                {pickerHeaderIcon() ? <Icon name={pickerHeaderIcon()!} size={12} tone="subtle" class="shrink-0" /> : null}
                <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} font-semibold text-foreground`}>
                  {pickerHeaderTitle()}
                </Text>
              </View>
            </View>
            <Scroll
              testID={`${tid}-picker-list`}
              class="min-h-0 flex-1 w-full"
              contentClass="p-2 gap-0.5"
            >
              <If when={activePicker()?.kind === "config" && Boolean(activePickerConfig())}>
                {(() => {
                  const cfg = activePickerConfig();
                  if (!cfg) return null;
                  const choices = configChoices(cfg);
                  const currentVal = () => selectedConfigs()[cfg.id] ?? cfg.currentValue;
                  return choices.map((choice) => {
                    const selected = () => currentVal() === choice.value;
                    return (
                      <BaseButton
                        testID={`${tid}-config-${cfg.id}-${String(choice.value)}`}
                        role="radio"
                        selected={selected()}
                        accessibilityLabel={choice.description ? `${cfg.name}: ${choice.name}, ${choice.description}` : `${cfg.name}: ${choice.name}`}
                        onPress={() => {
                          props.onSelectConfig?.(cfg.id, choice.value);
                          activePicker.set(null);
                        }}
                        class={`w-full flex-row items-center gap-2 rounded-lg corner-squircle border-[0.5px] px-2.5 py-1.5 ${PRESS} ${FOCUS_RING} ${
                          selected() ? "border-hairline-hover bg-card shadow-field dark:bg-card/95" : "border-transparent hover:bg-accent/80"
                        }`}
                      >
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class={`truncate ${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-foreground/85"}`}>
                            {choice.name}
                          </Text>
                          {choice.description && choice.description !== choice.name ? (
                            <Text class={`truncate ${uiType("2xs")} text-subtle`}>{choice.description}</Text>
                          ) : null}
                        </View>
                        <View class="w-4 shrink-0 items-center">
                          {selected() ? <Icon name="check" size={13} tone="brand-text" /> : null}
                        </View>
                      </BaseButton>
                    );
                  });
                })()}
              </If>
            </Scroll>
          </View>
        </If>
      </View>

      <If when={hasEffortRail()}>{effortRail()}</If>
    </View>
  );

  return body;
}

/** Short model name for the compact composer capsule pill (`Claude Sonnet 4.5` → `Sonnet 4.5`). */
export function compactModelLabel(label: string, agentName: string): string {
  const clean = dedupeModelLabel(label, agentName).trim();
  const shortClaude = clean.replace(/^Claude\s+(?=(?:Sonnet|Opus|Haiku)\b)/i, "");
  return shortClaude || clean;
}

/** Live session operations the run panel needs; the main window and split panes each bind their own. */
export interface PersonaEngineAdapter {
  activeAgentId: () => string;
  personaId?: () => string | undefined;
  preferredChoice?: (agentId: string) => AgentSessionChoice | undefined;
  models?: () => Model[];
  currentModel?: () => Model | undefined;
  thinkingLevels?: () => ThinkingLevel[];
  currentThinkingLevel?: () => ThinkingLevel | undefined;
  modelConfigs?: () => SessionModelConfig[];
  selectedConfigs?: () => Record<string, string | boolean>;
  chooseModel: (model: Model) => void | Promise<void>;
  chooseThinkingLevel: (level: ThinkingLevel) => void | Promise<void>;
  chooseModelConfig: (configId: string, value: string | boolean) => void | Promise<void>;
  switchEngine: (nextAgentId: string, explicitChoice?: AgentSessionChoice) => void | Promise<void>;
}

/** Compact summary for one adapter's active engine, model, thinking depth, and engine-specific selectors. */
export function personaAdapterRunSummary(adapter: PersonaEngineAdapter): string {
  const agent = availableAgents().find((a) => a.id === adapter.activeAgentId());
  const agentName = agent?.name ?? adapter.activeAgentId();
  const parts = [agentName];
  const model = adapter.currentModel?.();
  if (model && model.provider !== "unknown") {
    parts.push(dedupeModelLabel(model.name || model.id, agentName));
  }
  const level = adapter.currentThinkingLevel?.();
  const levels = adapter.thinkingLevels?.() ?? [];
  if (levels.length > 1 && level && level !== "off") parts.push(thinkingText(level).label);
  const selected = adapter.selectedConfigs?.() ?? {};
  for (const config of adapter.modelConfigs?.() ?? []) {
    const value = selected[config.id] ?? config.currentValue;
    if (config.type === "boolean") {
      if (value) parts.push(config.name);
    } else {
      const choice = configChoices(config).find((item) => item.value === value);
      if (choice?.name) parts.push(choice.name);
    }
  }
  return parts.join(" · ");
}

/**
 * A live session's engine choice: same-engine picks apply immediately; browsing
 * another engine is a zero-side-effect draft until the Apply bar makes engine +
 * model + thinking + modelConfigs one atomic switch. One per panel opening's
 * host, shared by its engine chips and its model wing.
 */
export function createPersonaRun(props: { adapter: PersonaEngineAdapter; active?: Read<boolean>; onClose?: () => void }) {
  const adapter = props.adapter;
  const activeAgent = () => adapter.activeAgentId();
  const preferredFor = (agentId: string): AgentSessionChoice | undefined => {
    if (adapter.preferredChoice) return adapter.preferredChoice(agentId);
    const pid = adapter.personaId?.();
    return pid ? storedPersonaAgentChoice(pid, agentId) : storedSessionChoice(agentId);
  };
  const agents = () =>
    availableAgents().filter((agent) => agent.id === activeAgent() || (agent.enabled !== false && agent.available));
  const browsing = signal(untracked(activeAgent));
  const draftModel = signal<Model | undefined>(undefined);
  const draftThinking = signal<ThinkingLevel | undefined>(undefined);
  const draftConfigs = signal<Record<string, string | boolean>>({});

  const modelsFor = (agentId: string): Model[] => {
    if (agentId === activeAgent()) {
      const live = adapter.models?.() ?? [];
      if (live.length > 0) return live;
    }
    return cachedModelsForAgent(agentId);
  };
  const levelsFor = (agentId: string): ThinkingLevel[] => {
    if (agentId === activeAgent()) {
      const live = adapter.thinkingLevels?.() ?? [];
      if (live.length > 0) return live;
    }
    return cachedThinkingLevelsForAgent(agentId);
  };
  const configsFor = (agentId: string): SessionModelConfig[] => {
    if (agentId === activeAgent()) {
      const live = adapter.modelConfigs?.() ?? [];
      if (live.length > 0) return live;
    }
    return cachedModelConfigsForAgent(agentId);
  };

  const hydrateDraft = (agentId: string, preserveThinking = false) => {
    const agent = agents().find((a) => a.id === agentId);
    const models = modelsFor(agentId);
    const pref = preferredFor(agentId);
    const model = pickInitialModel(models, pref?.model);
    const levels = thinkingLevelsForSelection(agent, model, levelsFor(agentId));
    const thinking = reconcileThinkingLevel(preserveThinking ? untracked(draftThinking) : undefined, levels, pref?.thinkingLevel);
    const configs = isPlaceholderCatalog(models) ? {} : pickInitialModelConfigs(configsFor(agentId), pref?.modelConfigs);
    draftModel.set(model);
    draftThinking.set(thinking);
    draftConfigs.set(configs);
  };

  hydrateDraft(browsing());

  let lastActiveEngine = untracked(activeAgent);
  effect(() => {
    const next = activeAgent();
    if (next === lastActiveEngine) return;
    lastActiveEngine = next;
    browsing.set(next);
    hydrateDraft(next);
  });

  // A cold local catalog can arrive after the draft first rendered skeleton
  // rows; hydrate the preview then, without disturbing a pick already made.
  let lastCatalogKey = "";
  effect(() => {
    if (sameEngine()) return;
    const list = panelModels();
    const key = `${browsing()}:${list.map((model) => modelKey(model)).join("|")}`;
    if (key === lastCatalogKey) return;
    const hadKey = lastCatalogKey;
    lastCatalogKey = key;
    if (hadKey && !isPlaceholderCatalog(list) && !untracked(draftModel)) hydrateDraft(browsing(), true);
  });

  let wasActive = untracked(() => readProp(props.active, true));
  effect(() => {
    const now = readProp(props.active, true);
    if (now && !wasActive) {
      const current = untracked(activeAgent);
      if (untracked(browsing) !== current) browsing.set(current);
      hydrateDraft(current);
    }
    wasActive = now;
  });

  const sameEngine = () => browsing() === activeAgent();
  const browsingAgent = () => agents().find((agent) => agent.id === browsing()) ?? agents()[0];
  const panelModels = () => modelsFor(browsing());
  const panelModel = () => {
    if (!sameEngine()) return draftModel();
    return adapter.currentModel?.() ?? pickInitialModel(panelModels(), preferredFor(browsing())?.model);
  };
  const panelThinking = () => {
    if (!sameEngine()) return draftThinking();
    return adapter.currentThinkingLevel?.();
  };
  const panelThinkingLevels = () =>
    thinkingLevelsForSelection(browsingAgent(), panelModel(), levelsFor(browsing()));
  const panelConfigs = () => configsFor(browsing());
  const panelSelectedConfigs = () => (sameEngine() ? (adapter.selectedConfigs?.() ?? {}) : draftConfigs());

  const pressEngine = (agentId: string) => {
    browsing.set(agentId);
    hydrateDraft(agentId);
  };
  const pressModel = (model: Model) => {
    if (sameEngine()) {
      void adapter.chooseModel(model);
      return;
    }
    const levels = thinkingLevelsForSelection(browsingAgent(), model, levelsFor(browsing()));
    draftModel.set(model);
    draftThinking.set(reconcileThinkingLevel(draftThinking(), levels, preferredFor(browsing())?.thinkingLevel));
  };
  const pressThinking = (level: ThinkingLevel) => {
    if (sameEngine()) void adapter.chooseThinkingLevel(level);
    else draftThinking.set(level);
  };
  const pressConfig = (configId: string, value: string | boolean) => {
    if (sameEngine()) void adapter.chooseModelConfig(configId, value);
    else draftConfigs.update((prev) => ({ ...prev, [configId]: value }));
  };

  const fallbackText = () => {
    const agent = browsingAgent();
    if (agent && CLOUD_NO_PREWARM_AGENTS.has(agent.id) && isPlaceholderCatalog(panelModels())) {
      return tf("Models load once you switch to {name}.", "切换到 {name} 后将自动加载可用模型", {"name": agent.name});
    }
    return tr("Starts with the default model. Switch anytime after the engine starts.", "默认模型启动，切换引擎后可继续调整");
  };

  const apply = () => {
    if (sameEngine()) return;
    const nextAgentId = browsing();
    const explicit: AgentSessionChoice = {
      ...(draftModel() ? { model: { provider: draftModel()!.provider, id: draftModel()!.id } } : {}),
      ...(draftThinking() ? { thinkingLevel: draftThinking()! } : {}),
      ...(Object.keys(draftConfigs()).length ? { modelConfigs: draftConfigs() } : {}),
    };
    props.onClose?.();
    void adapter.switchEngine(nextAgentId, Object.keys(explicit).length ? explicit : undefined);
  };

  return {
    agents,
    browsing,
    browsingAgent,
    sameEngine,
    panelModels,
    panelModel,
    panelThinkingLevels,
    panelThinking,
    panelConfigs,
    panelSelectedConfigs,
    fallbackText,
    pressEngine,
    pressModel,
    pressThinking,
    pressConfig,
    apply,
  };
}

export type PersonaRun = ReturnType<typeof createPersonaRun>;

/** Every engine a live session can run on, wrapped so all of them show at once with the browsed one raised. */
export function PersonaEngineChips(props: { run: PersonaRun; testIDPrefix?: string }) {
  const tid = props.testIDPrefix ?? "persona-run";
  return (
    <View testID={`${tid}-engine-chips`} class="w-full flex-row flex-wrap justify-center gap-1">
      {props.run.agents().map((agent) => engineChip(tid, agent, () => props.run.browsing() === agent.id, () => props.run.pressEngine(agent.id)))}
    </View>
  );
}

/**
 * Live-session engine panel. `tabs` (the composer's popups) picks the engine in
 * its own strip; `title` takes a `run` whose engine is picked by
 * `PersonaEngineChips` beside it, and heads the models with the engine's name.
 */
export function PersonaRunPanel(props: {
  adapter: PersonaEngineAdapter;
  run?: PersonaRun;
  headerMode?: "tabs" | "title";
  fillHeight?: Read<boolean>;
  headerAccessory?: JSX.Element;
  active?: Read<boolean>;
  onClose?: () => void;
  footerSlot?: JSX.Element;
  panelWidth?: Read<number | undefined>;
  panelHeight?: Read<number | undefined>;
  maxPanelHeight?: Read<number | undefined>;
  testIDPrefix?: string;
}) {
  const tid = props.testIDPrefix ?? "persona-run";
  const run = props.run ?? createPersonaRun(props);

  const confirmation = (
    <If when={run.agents().length >= 2 && !run.sameEngine()}>
      <View class="w-full shrink-0 border-t-[0.5px] border-border/80 px-3 py-2.5">
        <BaseButton
          testID={`${tid}-apply`}
          onPress={run.apply}
          accessibilityLabel={tf("Switch to {name}", "切换到 {name}", { name: run.browsingAgent()?.name ?? "" })}
          class={`${uiHeight(30)} w-full items-center justify-center rounded-full bg-primary px-3 ${PRESS} ${FOCUS_RING}`}
        >
          <Text class={`truncate ${uiType("sm")} font-medium text-primary-foreground`}>
            {tf("Switch to {name}", "切换到 {name}", { name: run.browsingAgent()?.name ?? "" })}
          </Text>
        </BaseButton>
      </View>
    </If>
  );

  return (
    <PersonaEnginePanel
      headerMode={props.headerMode ?? "tabs"}
      fillHeight={props.fillHeight}
      headerAccessory={props.headerAccessory}
      active={() => readProp(props.active, true)}
      agents={run.agents}
      agentId={run.browsing}
      activeAgentId={props.adapter.activeAgentId}
      models={run.panelModels}
      selectedModel={run.panelModel}
      thinkingLevels={run.panelThinkingLevels}
      selectedThinking={run.panelThinking}
      modelConfigs={run.panelConfigs}
      selectedConfigs={run.panelSelectedConfigs}
      fallbackText={run.fallbackText}
      placeholderAsList={() => run.sameEngine()}
      onSelectEngine={run.pressEngine}
      onSelectModel={run.pressModel}
      onSelectThinking={run.pressThinking}
      onSelectConfig={run.pressConfig}
      onClose={props.onClose}
      footerSlot={
        <View class="w-full shrink-0">
          {props.footerSlot}
          {confirmation}
        </View>
      }
      panelWidth={props.panelWidth}
      panelHeight={props.panelHeight}
      maxPanelHeight={props.maxPanelHeight}
      testIDPrefix={tid}
    />
  );
}

const mainAdapter: PersonaEngineAdapter = {
  activeAgentId,
  personaId: () => {
    const persona = activePersonaSession();
    return persona ? (persona.personaId ?? "default") : undefined;
  },
  preferredChoice: (agentId) => {
    const persona = activePersonaSession();
    return persona ? storedPersonaAgentChoice(persona.personaId ?? "default", agentId) : storedSessionChoice(agentId);
  },
  models: () => availableModels(),
  currentModel: () => optimisticSessionModel() ?? sessionState()?.model,
  thinkingLevels,
  currentThinkingLevel: () => optimisticThinkingLevel() ?? sessionState()?.thinkingLevel,
  modelConfigs: () => sessionState()?.modelConfigs ?? cachedModelConfigsForAgent(activeAgentId()),
  selectedConfigs: () => {
    const persona = activePersonaSession();
    const id = activeAgentId();
    return (persona ? storedPersonaAgentChoice(persona.personaId ?? "default", id) : storedSessionChoice(id))?.modelConfigs ?? {};
  },
  chooseModel,
  chooseThinkingLevel,
  chooseModelConfig,
  switchEngine: (nextAgentId, explicitChoice) => switchAgentHarness(nextAgentId, explicitChoice),
};

/** The primary persona conversation's live adapter. */
export function defaultPersonaEngineAdapter(): PersonaEngineAdapter {
  return mainAdapter;
}
