import { Animated, cleanup, colorScheme, computed, createAnimatedValue, effect, reduceMotion, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { JSX } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { AgentHarnessStatus } from "../agents/types";
import { thinkingText, tr, tf } from "../lib/i18n";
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
  draftModel,
  draftThinkingLevel,
  prewarmAgentCatalog,
  sessionState,
  switchAgentHarness,
  thinkingLevels,
} from "../store/app";
import { storedPersonaAgentChoice, type AgentSessionChoice } from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { Icon } from "../ui/Icon";
import { appForeground, Reveal } from "../ui/motion";
import { FOCUS_RING, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiRowHeight, uiType } from "../ui/typography";
import { dedupeModelLabel } from "./ModelPicker";

/** Cloud-hosted ACP engines whose prewarm intentionally stops at `initialize` to avoid remote billing. */
const CLOUD_NO_PREWARM_AGENTS = new Set(["devin"]);
/** Show an inline search bar above the model list once an engine lists more than this many models. */
const SEARCH_LIST_THRESHOLD = 8;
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

function canPrewarmCatalog(agent: AgentHarnessStatus | undefined): boolean {
  if (!agent) return false;
  if (CLOUD_NO_PREWARM_AGENTS.has(agent.id)) return false;
  return agent.driver === "pi" || agent.driver === "claude" || agent.driver === "acp";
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

export interface EngineSelectorBarProps {
  /** Engines already filtered by the host to the ones the person may pick. */
  agents: Read<AgentHarnessStatus[]>;
  /** The engine currently being shown (browsing state, not necessarily the live session engine). */
  agentId: Read<string>;
  /** Direct engine pick for the 2–6 pill mode. */
  onSelectAgent: (agentId: string) => void;
  /** Controlled expansion state for the fixed single-row 7+ engine switcher. */
  pickerOpen?: Read<boolean>;
  /** Host toggle callback for the 7+ mode; the host owns where `EnginePickerGrid` is rendered. */
  onTogglePicker?: () => void;
  testIDPrefix?: string;
}

/**
 * Adaptive engine selector that mathematically cannot overflow: one quiet badge for a single
 * engine, direct wrap pills for a handful, and a constant-height picker button for large catalogs.
 */
export function EngineSelectorBar(props: EngineSelectorBarProps) {
  const tid = props.testIDPrefix ?? "engine";
  const agents = () => readProp(props.agents, [] as AgentHarnessStatus[]);
  const count = () => agents().length;
  const agentId = () => readProp(props.agentId, "");
  const current = () => agents().find((agent) => agent.id === agentId()) ?? agents()[0];
  const open = () => readProp(props.pickerOpen, false);

  return (
    <View testID={`${tid}-engine-selector`} class="w-full">
      <If when={count() === 1}>
        <View testID={`${tid}-engine-single`} class={`${uiHeight(32)} w-full flex-row items-center gap-1.5 px-1`}>
          <AgentLogo id={current()?.id ?? ""} size={14} />
          <Text class={`truncate ${uiType("sm")} font-medium text-foreground`}>{current()?.name ?? ""}</Text>
        </View>
      </If>

      <If when={count() > 1 && count() <= 6}>
        <View
          testID={`${tid}-engine-pills`}
          class="w-full flex-row flex-wrap items-center gap-1"
        >
          {agents().map((agent) => engineChip(tid, agent, () => agentId() === agent.id, () => props.onSelectAgent(agent.id), 28))}
        </View>
      </If>

      <If when={count() >= 7}>
        <BaseButton
          testID={`${tid}-engine-picker-toggle`}
          accessibilityLabel={tf("Choose engine ({count} available)", "选择引擎（共 {count} 个）", { count: count() })}
          onPress={() => props.onTogglePicker?.()}
          class={`${uiHeight(36)} w-full flex-row items-center gap-2 rounded-xl corner-squircle border-[0.5px] px-2.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
            open() ? "border-hairline-hover bg-card shadow-field dark:bg-card" : "border-hairline bg-card/70 hover:bg-accent/70 dark:bg-card/45"
          }`}
        >
          <AgentLogo id={current()?.id ?? ""} size={15} />
          <Text class={`min-w-0 flex-1 truncate text-left ${uiType("sm")} font-medium text-foreground`}>{current()?.name ?? ""}</Text>
          <View class="h-5 shrink-0 flex-row items-center gap-0.5 rounded-full bg-muted/70 px-2 dark:bg-muted/55">
            <Text class={`${uiType("2xs")} text-muted-foreground`}>{tf("{count} engines", "共 {count} 个引擎", { count: count() })}</Text>
            <Icon name={open() ? "chevronUp" : "chevronDown"} size={10} tone="subtle" />
          </View>
        </BaseButton>
      </If>
    </View>
  );
}

export interface EnginePickerGridProps {
  /** Engines shown in the expanded two-column grid. */
  agents: Read<AgentHarnessStatus[]>;
  /** The engine currently being shown; selecting another calls `onSelectAgent` exactly once. */
  agentId: Read<string>;
  /** Pick callback. The host controls navigation/collapse after receiving it. */
  onSelectAgent: (agentId: string) => void;
  /** Fill the host's flexible middle zone; leave false inside intrinsic popups. */
  fillHeight?: Read<boolean>;
  /** Optional maximum height for intrinsic surfaces. */
  maxHeight?: Read<number | undefined>;
  /** Mirrors search-focus transitions so hosts can suspend outside-click dismissal while typing. */
  onInputFocusChange?: (focused: boolean) => void;
  testIDPrefix?: string;
}

function rowsOf<T>(list: readonly T[], columns: number): T[][] {
  const rows: T[][] = [];
  for (let index = 0; index < list.length; index += columns) rows.push(list.slice(index, index + columns));
  return rows;
}

/** Searchable two-column engine grid for the 7+ mode, scrollable inside the host's middle zone. */
export function EnginePickerGrid(props: EnginePickerGridProps) {
  const tid = props.testIDPrefix ?? "engine";
  const query = signal("");
  const agents = () => readProp(props.agents, [] as AgentHarnessStatus[]);
  const agentId = () => readProp(props.agentId, "");
  const fill = () => readProp(props.fillHeight, false);
  const gridMaxHeight = () => readOptional(props.maxHeight);
  const filtered = computed<AgentHarnessStatus[]>(() => {
    const q = query().trim().toLowerCase();
    if (!q) return agents();
    return agents().filter((agent) =>
      [agent.name, agent.id, agent.driver, agent.statusText, agent.description].some((text) => text.toLowerCase().includes(q)),
    );
  });
  const rows = computed(() => rowsOf(filtered(), 2));

  return (
    <View
      testID={`${tid}-engine-picker-grid`}
      class={fill() ? "min-h-0 w-full flex-1 flex-col gap-2" : "w-full flex-col gap-2"}
      style={gridMaxHeight() !== undefined ? { maxHeight: gridMaxHeight()! } : undefined}
    >
      <View class="w-full shrink-0 flex-row items-center gap-1.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-card/85 px-2.5 shadow-field dark:bg-card/70">
        <Icon name="search" size={12} tone="subtle" />
        <Input
          testID={`${tid}-engine-search`}
          value={query()}
          placeholder={tr("Search engines", "搜索引擎")}
          accessibilityLabel={tr("Search engines", "搜索引擎")}
          autoFocus
          onChange={({ value }) => query.set(value)}
          onFocus={() => props.onInputFocusChange?.(true)}
          onBlur={() => props.onInputFocusChange?.(false)}
          class={`${uiHeight(28)} min-w-0 flex-1 ${uiType("xs")} text-foreground caret-brand placeholder:text-subtle`}
        />
        <If when={Boolean(query())}>
          <BaseButton
            testID={`${tid}-engine-search-clear`}
            accessibilityLabel={tr("Clear search", "清空搜索")}
            onPress={() => query.set("")}
            class={`size-4 items-center justify-center rounded-full ${PRESS} hover:bg-accent`}
          >
            <Icon name="x" size={10} tone="subtle" />
          </BaseButton>
        </If>
      </View>

      <Scroll
        testID={`${tid}-engine-grid-scroll`}
        class={fill() || gridMaxHeight() !== undefined ? "min-h-0 w-full flex-1" : "max-h-64 w-full"}
        contentClass="gap-1.5 pb-1"
      >
        <If when={filtered().length === 0}>
          <View class="items-center px-4 py-8">
            <Text testID={`${tid}-engine-grid-empty`} class={`text-center ${uiType("xs")} text-muted-foreground`}>
              {tf("No engines match “{engineQuery}”.", "没有与“{engineQuery}”匹配的引擎。", { engineQuery: query() })}
            </Text>
          </View>
        </If>
        {rows().map((row) => (
          <View class="w-full flex-row gap-1.5">
            {row.map((agent) => {
              const selected = () => agentId() === agent.id;
              return (
                <View class="min-w-0 flex-1">
                  <BaseButton
                    testID={`${tid}-engine-option-${agent.id}`}
                    role="radio"
                    selected={selected()}
                    accessibilityLabel={agent.name}
                    onPress={() => props.onSelectAgent(agent.id)}
                    class={`${uiHeight(40)} w-full flex-row items-center gap-2 rounded-xl corner-squircle border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
                      selected() ? "border-hairline-hover bg-card shadow-field dark:bg-card/95" : "border-transparent hover:bg-accent/80"
                    }`}
                  >
                    <AgentLogo id={agent.id} size={16} />
                    <Text class={`min-w-0 flex-1 truncate text-left ${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-foreground/85"}`}>
                      {agent.name}
                    </Text>
                    <View class="w-4 shrink-0 items-center">{selected() ? <Icon name="check" size={13} tone="brand-text" /> : null}</View>
                  </BaseButton>
                </View>
              );
            })}
            {row.length === 1 ? <View class="min-w-0 flex-1" /> : null}
          </View>
        ))}
      </Scroll>
    </View>
  );
}

/**
 * The shared engine/model/thinking inspector: creation form wing, compact
 * single-column reveal, and live-session tabbed popup all render the same
 * catalog body while their callers own the selection.
 */
export function PersonaEnginePanel(props: {
  /** `title`: the engine is picked elsewhere (`PersonaEngineChips`); the panel heads its models with the engine's name. */
  headerMode: "wing" | "compact" | "tabs" | "title";
  fillHeight?: Read<boolean>;
  active?: Read<boolean>;
  agents: Read<AgentHarnessStatus[]>;
  agentId: Read<string>;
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
  onInputFocusChange?: (focused: boolean) => void;
  footerSlot?: JSX.Element;
  /** `title` or `tabs`: what stands at the end of the engine's top row (a layer's close button). */
  headerAccessory?: JSX.Element;
  /** Host-controlled exact width for anchored dual-wing panels; omitted keeps the popup's window-derived measure. */
  panelWidth?: Read<number | undefined>;
  /** Host-controlled cap on the model list's height for vertically stacked narrow panels. */
  listMaxHeight?: Read<number | undefined>;
  testIDPrefix?: string;
}) {
  const tid = props.testIDPrefix ?? "persona";
  const modelQuery = signal("");
  const enginePickerOpen = signal(false);
  const timedOutAgents = signal<Record<string, boolean>>({});
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  const prewarmedAgents = new Set<string>();

  const active = () => readProp(props.active, true);
  const agents = () => readProp(props.agents, [] as AgentHarnessStatus[]);
  const engine = () => readProp(props.agentId, "");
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
  const enginePickerActive = () => props.headerMode === "tabs" && agents().length >= 7 && enginePickerOpen();
  const pickEngineFromGrid = (agentId: string) => {
    props.onSelectEngine?.(agentId);
    enginePickerOpen.set(false);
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
      enginePickerOpen.set(false);
    }
  });

  effect(() => {
    if (!active()) enginePickerOpen.set(false);
  });

  // Cold-cache prewarm trigger for local engines while the panel is actually open.
  effect(() => {
    const isActive = active();
    const agentId = engine();
    const cold = coldCatalog();
    const timedOut = Boolean(timedOutAgents()[agentId]);
    clearTimeout(probeTimer);
    probeTimer = undefined;
    if (!isActive || !cold) return;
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

  cleanup(() => clearTimeout(probeTimer));

  const showSkeleton = () => {
    const agent = currentEngine();
    return coldCatalog() && canPrewarmCatalog(agent) && !timedOutAgents()[engine()];
  };
  const modelMode = () => {
    if (coldCatalog()) return showSkeleton() ? "skeleton" : "fallback";
    return "list";
  };
  const showSearch = () => !enginePickerActive() && !coldCatalog() && engineModels().length > SEARCH_LIST_THRESHOLD;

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
  const fill = () => readProp(props.fillHeight, false);
  const stretches = () => (!compact && !popup) || fill();
  const popupWidth = () => readOptional(props.panelWidth) ?? Math.max(240, Math.min(300, windowSize().width - 24));
  const popupListHeight = () => readOptional(props.listMaxHeight) ?? Math.max(132, Math.min(272, windowSize().height - 260));
  const fallbackText = () =>
    readProp(props.fallbackText, undefined as string | undefined) ??
    tr("Starts with the default model. Switch anytime from the top menu.", "默认模型启动，创建后可在顶部菜单切换");

  const engineTabs = () => (
    <View class="flex-row items-start gap-1.5 px-3 pb-2 pt-3">
      <View class="min-w-0 flex-1">
        <EngineSelectorBar
          agents={agents}
          agentId={engine}
          onSelectAgent={(agentId) => props.onSelectEngine?.(agentId)}
          pickerOpen={enginePickerOpen}
          onTogglePicker={() => enginePickerOpen.set(!enginePickerOpen())}
          testIDPrefix={tid}
        />
      </View>
      <If when={Boolean(props.headerAccessory)}>
        <View
          class="shrink-0 items-center justify-center"
          style={{ height: uiRowHeight(agents().length >= 7 ? 36 : agents().length === 1 ? 32 : 28) }}
        >
          {props.headerAccessory}
        </View>
      </If>
    </View>
  );

  const body = (
    <View
      testID={`${tid}-engine-panel`}
      class={stretches() ? "min-h-0 flex-1 flex-col w-full" : "w-full"}
      style={popup ? { width: popupWidth(), maxWidth: windowSize().width - 24 } : undefined}
    >
      <If when={props.headerMode === "wing"}>
        <View class="flex-row items-center justify-between gap-2 px-4 pb-2.5 pt-4">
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

      <If when={tabs}>{engineTabs()}</If>
      <If when={titled}>
        <View testID={`${tid}-engine-title`} class="flex-row items-center justify-between gap-2 pb-2 pl-4 pr-3 pt-3">
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <AgentLogo id={engine()} size={15} />
            <Text class={`truncate ${uiType("sm")} font-medium text-foreground`}>{currentEngine()?.name ?? ""}</Text>
          </View>
          {props.headerAccessory}
        </View>
      </If>

      <If when={enginePickerActive()}>
        <View class={stretches() ? "min-h-0 w-full flex-1 px-3 pb-2" : "w-full px-3 pb-2"}>
          <EnginePickerGrid
            agents={agents}
            agentId={engine}
            onSelectAgent={pickEngineFromGrid}
            fillHeight={stretches}
            maxHeight={() => (stretches() ? undefined : popupListHeight())}
            onInputFocusChange={props.onInputFocusChange}
            testIDPrefix={tid}
          />
        </View>
      </If>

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

      <If when={!enginePickerActive() && modelMode() === "skeleton"}>
        <View class={stretches() ? "min-h-0 flex-1 justify-start pt-0.5" : "w-full py-1"}>
          <SkeletonModelRows active={() => active() && showSkeleton()} testIDPrefix={tid} />
        </View>
      </If>
      <If when={!enginePickerActive() && modelMode() === "fallback"}>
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
      <If when={!enginePickerActive() && modelMode() === "list"}>
        <Scroll
          testID={`${tid}-model-list`}
          class={stretches() ? "min-h-0 flex-1 w-full" : compact ? "max-h-52 w-full" : "w-full"}
          style={popup && !stretches() ? { maxHeight: popupListHeight() } : undefined}
          contentClass="px-2.5 pb-2.5 pt-0.5 gap-0.5"
        >
          <If when={groupedModels().length === 0}>
            <View class="items-center px-4 py-8">
              <Text class={`text-center ${uiType("xs")} text-muted-foreground`}>
                {tf("No models match “{modelQuery}”.", "没有与“{modelQuery}”匹配的模型。", {"modelQuery": modelQuery()})}
              </Text>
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
                      class={`${uiHeight(34)} w-full flex-row items-center gap-2 rounded-lg corner-squircle border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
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

      <If when={availableThinking().length > 1 || visibleModelConfigs().length > 0}>
        <View class="w-full shrink-0">
          <View class="mx-3 h-[0.5px] bg-border/80" />
          <View testID={`${tid}-model-controls`} class="w-full gap-2.5 px-4 pb-4 pt-3">
            <If when={availableThinking().length > 1}>
              <View class="w-full gap-1.5">
                <View class="flex-row items-center justify-between gap-2 px-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Icon name="thinking" size={12} tone="subtle" />
                    <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Thinking", "思考深度")}</Text>
                  </View>
                  {selectedThinking() ? <Text class={`truncate ${uiType("2xs")} text-subtle`}>{thinkingText(selectedThinking()!).hint}</Text> : null}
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
                        tooltip={!selected() && info.hint ? tip(info.hint, undefined, "top") : undefined}
                        accessibilityLabel={`${tr("Thinking", "思考深度")}: ${info.label}`}
                        onPress={() => props.onSelectThinking?.(level)}
                        class={`${uiHeight(24)} min-w-0 flex-1 items-center justify-center rounded-md corner-squircle px-1 ${PRESS} ${FOCUS_RING} ${
                          selected() ? "bg-card shadow-field dark:bg-card" : "hover:bg-accent/70"
                        }`}
                      >
                        <Text class={`truncate ${uiType("2xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{info.label}</Text>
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
                          tooltip={choice.description && choice.description !== choice.name ? tip(choice.description, undefined, "top") : undefined}
                          accessibilityLabel={`${cfg.name}: ${choice.name}`}
                          onPress={() => props.onSelectConfig?.(cfg.id, choice.value)}
                          class={`${uiHeight(24)} min-w-0 flex-1 items-center justify-center rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} ${
                            selected() ? "bg-card shadow-field dark:bg-card" : "hover:bg-accent/70"
                          }`}
                        >
                          <Text class={`truncate ${uiType("2xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{choice.name}</Text>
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
      {props.footerSlot}
    </View>
  );

  return body;
}

/** Live personal-agent session operations the run panel needs; the main window and split panes each bind their own. */
export interface PersonaEngineAdapter {
  activeAgentId: () => string;
  personaId?: () => string;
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
  const personaId = () => adapter.personaId?.() ?? "default";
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
    const pref = storedPersonaAgentChoice(personaId(), agentId);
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
    return adapter.currentModel?.() ?? pickInitialModel(panelModels(), storedPersonaAgentChoice(personaId(), browsing())?.model);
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
    draftThinking.set(reconcileThinkingLevel(draftThinking(), levels, storedPersonaAgentChoice(personaId(), browsing())?.thinkingLevel));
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
  listMaxHeight?: Read<number | undefined>;
  testIDPrefix?: string;
}) {
  const tid = props.testIDPrefix ?? "persona-run";
  const run = props.run ?? createPersonaRun(props);

  const confirmation = (
    <Reveal open={!run.sameEngine()} offset={4}>
      <View class="w-full shrink-0">
        <View class="mx-3 h-[0.5px] bg-border/80" />
        <View class="w-full px-3 pb-3 pt-2.5">
          <BaseButton
            testID={`${tid}-apply`}
            onPress={run.apply}
            accessibilityLabel={tf("Switch to {name}", "切换到 {name}", {"name": run.browsingAgent()?.name ?? ""})}
            class={`${uiHeight(30)} w-full items-center justify-center rounded-full bg-primary ${PRESS} ${FOCUS_RING}`}
          >
            <Text class={`${uiType("sm")} font-medium text-primary-foreground`}>
              {tf("Switch to {name}", "切换到 {name}", {"name": run.browsingAgent()?.name ?? ""})}
            </Text>
          </BaseButton>
        </View>
      </View>
    </Reveal>
  );

  return (
    <PersonaEnginePanel
      headerMode={props.headerMode ?? "tabs"}
      fillHeight={props.fillHeight}
      headerAccessory={props.headerAccessory}
      active={() => readProp(props.active, true)}
      agents={run.agents}
      agentId={run.browsing}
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
      footerSlot={
        <View class="w-full shrink-0">
          {props.footerSlot}
          {confirmation}
        </View>
      }
      panelWidth={props.panelWidth}
      listMaxHeight={props.listMaxHeight}
      testIDPrefix={tid}
    />
  );
}

const mainAdapter: PersonaEngineAdapter = {
  activeAgentId,
  personaId: () => activePersonaSession()?.personaId ?? "default",
  models: () => availableModels(),
  currentModel: () => draftModel() ?? sessionState()?.model,
  thinkingLevels,
  currentThinkingLevel: () => draftThinkingLevel() ?? sessionState()?.thinkingLevel,
  modelConfigs: () => sessionState()?.modelConfigs ?? cachedModelConfigsForAgent(activeAgentId()),
  selectedConfigs: () => storedPersonaAgentChoice(activePersonaSession()?.personaId ?? "default", activeAgentId())?.modelConfigs ?? {},
  chooseModel,
  chooseThinkingLevel,
  chooseModelConfig,
  switchEngine: (nextAgentId, explicitChoice) => switchAgentHarness(nextAgentId, explicitChoice),
};

/** The primary persona conversation's live adapter. */
export function defaultPersonaEngineAdapter(): PersonaEngineAdapter {
  return mainAdapter;
}
