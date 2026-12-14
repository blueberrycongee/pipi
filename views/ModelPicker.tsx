import { computed, effect, Keyboard, platform, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Command, type CommandItem, Input, Popover } from "nsh/base";
import { thinkingText, tr, tf } from "../lib/i18n";
import { compactLayout, hapticSelection } from "../lib/layout";
import type { Model, SessionModelConfig, ThinkingLevel } from "../pi/protocol";
import { providerName } from "../pi/providers";
import { activeAgent, availableModels, chooseModel, chooseModelConfig, chooseThinkingLevel, focusComposer, modelPickerTick, optimisticSessionModel, optimisticThinkingLevel, sessionState, showAgentSettings, sidecarPhase, thinkingLevels } from "../store/app";
import { Chip } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { MobileSheet } from "../ui/MobileSheet";
import { popupHiddenStyle, popupLeavingStyle, popupStyle, Presence } from "../ui/motion";
import { POPUP, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";

const modelKey = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

/** The searchable list of the models Pi can call, grouped by provider. */
export function ModelList(props: { onChosen: () => void; touch?: boolean; class?: string }) {
  const query = signal("");
  const touch = () => Boolean(props.touch);
  const current = () => {
    const model = optimisticSessionModel() ?? sessionState()?.model;
    return model ? modelKey(model) : "";
  };
  const items = computed<CommandItem[]>(() =>
    availableModels().map((model) => ({
      id: modelKey(model),
      label: model.name || model.id,
      group: model.group ?? providerName(model.provider),
      keywords: [model.id, model.provider],
      checked: modelKey(model) === current(),
    })),
  );
  const byKey = computed(() => new Map(availableModels().map((model) => [modelKey(model), model])));
  return (
    <Command
      items={items()}
      query={query()}
      onQueryChange={(event) => query.set(event.query)}
      placeholder={tr("Search models", "搜索模型")}
      accessibilityLabel={tr("Models", "模型")}
      autoFocus={!touch()}
      onCancel={props.onChosen}
      onSelect={({ id }) => {
        const model = byKey().get(id);
        hapticSelection();
        props.onChosen();
        if (model) void chooseModel(model);
      }}
      class={props.class}
      searchBarClass={
        touch()
          ? "mx-4 mb-2 h-11 flex-row items-center gap-2.5 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/85 px-3.5"
          : `${uiHeight(40)} flex-row items-center gap-2 border-b border-border px-3`
      }
      searchPrefix={<Icon name="search" size={touch() ? 16 : 14} tone="subtle" />}
      searchClass={`flex-1 ${touch() ? "text-md" : uiType("base")} text-foreground caret-brand placeholder:text-subtle`}
      listClass={touch() ? "flex-1 px-3 pb-2" : "max-h-80 p-1"}
      groupClass={touch() ? "px-2 pb-1.5 pt-3 text-xs font-medium text-subtle" : `px-2 pb-1 pt-2 ${uiType("xs")} font-medium text-subtle`}
      separatorClass="mx-1 my-1 h-px bg-border"
      itemClass={
        touch()
          ? `group min-h-12 w-full flex-row items-center rounded-xl corner-squircle px-3 py-2 ${PRESS} active:bg-accent focus:bg-accent`
          : `group ${uiHeight(32)} w-full flex-row items-center rounded-md corner-squircle px-2 ${PRESS} focus:bg-accent`
      }
      empty={
        <View class="items-center gap-3 px-6 py-8">
          <Text class={`text-center ${uiType("sm")} text-muted-foreground`}>
            {availableModels().length
              ? tf("No models match “{query}”.", "没有与“{query}”匹配的模型。", {"query": query()})
              : tr("Connect a provider to see its models here.", "连接服务商后即可在此查看其模型。")}
          </Text>
          <If when={platform.desktop && !availableModels().length}>
            <BaseButton
              onPress={() => (props.onChosen(), showAgentSettings())}
              class={`${uiHeight(28)} justify-center rounded-md corner-squircle bg-secondary px-2.5 ${PRESS} hover:bg-secondary/80`}
            >
              <Text class={`${uiType("base")} font-medium text-secondary-foreground`}>{tf("Configure {name}", "配置 {name}", {"name": activeAgent().name})}</Text>
            </BaseButton>
          </If>
        </View>
      }
      renderItem={(entry) => {
        const model = byKey().get(entry.id);
        const reasons = Boolean(model?.reasoning || model?.effortLevels?.some((lvl) => lvl !== "off" && lvl !== "none"));
        return (
          <View class="w-full flex-1 flex-row items-center gap-2">
            <Text class={`shrink truncate ${touch() ? "text-md" : uiType("base")} text-foreground`}>{entry.label}</Text>
            {reasons ? <Icon name="sparkle" size={touch() ? 14 : 12} tone="subtle" /> : null}
            <View class="flex-1" />
            <View class="w-5 shrink-0 items-center">{entry.checked ? <Icon name="check" size={touch() ? 16 : 14} tone="brand-text" /> : null}</View>
          </View>
        );
      }}
    />
  );
}


const THINKING_LEVEL_ORDER: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
};

/** Effective thinking levels for the composer: trusts live engine levels, falling back to model-advertised `effortLevels`. */
export function effectiveThinkingLevels(
  reported: readonly ThinkingLevel[],
  model?: Pick<Model, "effortLevels">,
  preferModel = false,
): ThinkingLevel[] {
  const advertised = model?.effortLevels?.filter((value): value is ThinkingLevel => typeof value === "string" && value.length > 0);
  const pick = () => {
    if (preferModel && advertised && advertised.length > 1) return [...new Set(advertised)];
    if (reported.length > 1) return [...reported];
    if (advertised && advertised.length > 1) return [...new Set(advertised)];
    return [...reported];
  };
  return pick().sort((a, b) => (THINKING_LEVEL_ORDER[a] ?? 99) - (THINKING_LEVEL_ORDER[b] ?? 99));
}

function activeComposerThinkingLevels(): ThinkingLevel[] {
  const optimistic = optimisticSessionModel();
  return effectiveThinkingLevels(thinkingLevels(), optimistic ?? sessionState()?.model, Boolean(optimistic && !sessionState()?.model));
}

function fallbackThinkingLevel(options: readonly ThinkingLevel[]): ThinkingLevel {
  return options.includes("off") ? "off" : (options[0] ?? "off");
}

/** Compact horizontal thinking-depth bar surfaced inside the mobile model sheet when the model reasons. */
export function MobileThinkingStrip() {
  const options = () => activeComposerThinkingLevels();
  const level = () => optimisticThinkingLevel() ?? sessionState()?.thinkingLevel ?? fallbackThinkingLevel(options());
  return (
    <If when={options().length > 1}>
      <View class="gap-1.5 px-4 pb-3">
        <Text class="text-xs font-medium text-subtle" role="header">
          {tr("Thinking", "思考深度")}
        </Text>
        <Scroll horizontal contentClass="flex-row gap-1.5">
          <Each of={options()} key={(option) => option}>
            {(option) => {
              const selected = () => option() === level();
              return (
                <BaseButton
                  selected={selected()}
                  onPress={() => {
                    hapticSelection();
                    void chooseThinkingLevel(option());
                  }}
                  class={`min-h-11 shrink-0 flex-row items-center gap-1.5 rounded-full border px-3.5 ${PRESS} ${
                    selected() ? "border-brand bg-brand-soft" : "border-border bg-card/70 active:bg-accent"
                  }`}
                >
                  <Text class={`text-sm font-medium ${selected() ? "text-brand-text" : "text-foreground"}`}>{thinkingText(option()).label}</Text>
                </BaseButton>
              );
            }}
          </Each>
        </Scroll>
      </View>
    </If>
  );
}

/** The chip drops the agent's own name off the model's front — a "DeepSeek Harness Default" model on DeepSeek Harness reads "Default", not the agent's name twice over. */
export function dedupeModelLabel(label: string, agentName: string): string {
  if (!label.startsWith(agentName)) return label;
  const rest = label.slice(agentName.length);
  if (!/^[\s\-–—·:/]/.test(rest)) return label;
  const stripped = rest.replace(/^[\s\-–—·:/]+/, "");
  return stripped || label;
}

/** The composer's model chip: shows the model in use, opens the list to change it. */
export function ModelPicker(props: { onOpen?: () => void; agentName?: string; holdPresentation?: () => boolean }) {
  const open = signal(false);
  let held = "";
  const label = () => {
    if (props.holdPresentation?.() && held) return held;
    const model = optimisticSessionModel() ?? sessionState()?.model;
    // While the agent starts (a session switch), the chip keeps its words rather than passing through "No model".
    if (!model && held && sidecarPhase().name === "starting") return held;
    const raw = model && model.provider !== "unknown" ? model.name || model.id : tr("No model", "无模型");
    return (held = dedupeModelLabel(raw, props.agentName ?? activeAgent().name));
  };
  const close = () => {
    open.set(false);
    if (platform.desktop) focusComposer();
  };
  // `/model` opens the list as a press on the chip does.
  let asked = false;
  effect(() => {
    modelPickerTick();
    if (asked) {
      untracked(() => {
        if (compactLayout()) Keyboard.dismiss();
        open.set(true);
      });
    }
    asked = true;
  });
  return (
    <If
      when={compactLayout()}
      else={
        <Popover
          open={open()}
          onOpenChange={(e) => {
            if (e.open) props?.onOpen?.();
            open.set(e.open);
          }}
          placement="top"
          align="start"
          offset={8}
          margin={12}
          popupClass={`w-80 overflow-hidden ${POPUP}`}
          popupStyle={popupStyle("top", "start")}
          popupStartingStyle={popupHiddenStyle("top", "start")}
          popupEndingStyle={popupLeavingStyle("top", "start")}
          trigger={<Chip label={label()} />}
        >
          <ModelList onChosen={close} />
        </Popover>
      }
    >
      <Chip
        label={label()}
        onPress={() => {
          Keyboard.dismiss();
          props?.onOpen?.();
          open.set(true);
        }}
      />
      <MobileSheet
        open={open()}
        onClose={close}
        title={tr("Model", "模型")}
        heightClass="h-[78%]"
      >
        <MobileThinkingStrip />
        <ModelList onChosen={close} touch class="min-h-0 flex-1" />
      </MobileSheet>
    </If>
  );
}


/** One engine-reported model-adjacent selector (ACP `model_config` — Devin's speed, for example). */
function ModelConfigPicker(props: { config: SessionModelConfig; onOpen?: () => void }) {
  const open = signal(false);
  const bool = props.config.type === "boolean";
  const choices: { value: string | boolean; name: string; description?: string }[] = bool
    ? [
        { value: true, name: tr("On", "开启") },
        { value: false, name: tr("Off", "关闭") },
      ]
    : (props.config.options ?? []);
  const current = () => choices.find((choice) => choice.value === props.config.currentValue);
  if (choices.length < 2) return null;
  return (
    <Popover
      open={open()}
      onOpenChange={(e) => {
        if (e.open) props.onOpen?.();
        open.set(e.open);
      }}
      placement="top"
      align="start"
      offset={8}
      margin={12}
      popupClass={`w-56 p-1 ${POPUP}`}
      popupStyle={popupStyle("top", "start")}
      popupStartingStyle={popupHiddenStyle("top", "start")}
      popupEndingStyle={popupLeavingStyle("top", "start")}
      trigger={<Chip label={current()?.name ?? String(props.config.currentValue)} class="text-subtle" />}
    >
      <Text class={`px-2 pb-1 pt-1.5 ${uiType("xs")} font-medium text-subtle`} role="header">
        {props.config.name}
      </Text>
      <Each of={choices} key={(choice) => String(choice.value)}>
        {(choice) => (
          <BaseButton
            selected={choice().value === props.config.currentValue}
            onPress={() => {
              open.set(false);
              void chooseModelConfig(props.config.id, choice().value);
              if (platform.desktop) focusComposer();
            }}
            class={`${uiHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
          >
            <Text class={`${uiType("base")} text-foreground`}>{choice().name}</Text>
            <Text class={`flex-1 truncate ${uiType("xs")} text-subtle`}>{choice().description ?? ""}</Text>
            <View class="w-4 items-center">{choice().value === props.config.currentValue ? <Icon name="check" size={14} tone="brand-text" /> : null}</View>
          </BaseButton>
        )}
      </Each>
    </Popover>
  );
}

/** Every model-adjacent selector the active engine reported, beside the model itself as ACP asks. */
export function ModelConfigPickers(props: { onOpen?: () => void; holdPresentation?: () => boolean }) {
  let held: SessionModelConfig[] = [];
  const configs = () => {
    if (props.holdPresentation?.()) return held;
    const now = sessionState()?.modelConfigs;
    // As the model and thinking chips do: hold reported chips while an agent starts on a switch.
    if (!now && held.length > 0 && sidecarPhase().name === "starting") return held;
    return (held = now ?? []);
  };
  return (
    <Each of={configs()} key={(config) => config.id}>
      {(config) => <ModelConfigPicker config={config()} onOpen={props.onOpen} />}
    </Each>
  );
}

/** The composer's thinking chip, shown for models that reason. */
export function ThinkingPicker(props: { onOpen?: () => void; holdPresentation?: () => boolean }) {
  const open = signal(false);
  let held: ThinkingLevel | undefined;
  let heldOptions: ThinkingLevel[] = [];
  const options = () => {
    if (props.holdPresentation?.() && heldOptions.length > 0) return heldOptions;
    return (heldOptions = activeComposerThinkingLevels());
  };
  const level = () => {
    if (props.holdPresentation?.() && held) return held;
    const now = optimisticThinkingLevel() ?? sessionState()?.thinkingLevel;
    // As the model chip does: an agent that is starting has not said otherwise.
    if (!now && held && sidecarPhase().name === "starting") return held;
    return (held = now ?? fallbackThinkingLevel(options()));
  };
  return (
    <Presence show={options().length > 1} scaleFrom={0.92}>
      <Popover
        open={open()}
        onOpenChange={(e) => {
          if (e.open) props?.onOpen?.();
          open.set(e.open);
        }}
        placement="top"
        align="start"
        offset={8}
        margin={12}
        popupClass={`w-60 p-1 ${POPUP}`}
        popupStyle={popupStyle("top", "start")}
        popupStartingStyle={popupHiddenStyle("top", "start")}
        popupEndingStyle={popupLeavingStyle("top", "start")}
        trigger={<Chip label={thinkingText(level()).label} class="text-subtle" />}
      >
        <Text class={`px-2 pb-1 pt-1.5 ${uiType("xs")} font-medium text-subtle`} role="header">
          {tr("Thinking", "思考深度")}
        </Text>
        <Each of={options()} key={(option) => option}>
          {(option) => (
            <BaseButton
              selected={option() === level()}
              onPress={() => {
                open.set(false);
                void chooseThinkingLevel(option());
                if (platform.desktop) focusComposer();
              }}
              class={`${uiHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
            >
              <Text class={`shrink-0 ${uiType("base")} text-foreground`}>{thinkingText(option()).label}</Text>
              <Text class={`flex-1 truncate ${uiType("xs")} text-subtle`}>{thinkingText(option()).hint}</Text>
              <View class="w-4 shrink-0 items-center">{option() === level() ? <Icon name="check" size={14} tone="brand-text" /> : null}</View>
            </BaseButton>
          )}
        </Each>
      </Popover>
    </Presence>
  );
}
