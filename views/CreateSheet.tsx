import { batch, cleanup, computed, effect, keymap, platform, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { InputRef } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import { thinkingText, tf, tr } from "../lib/i18n";
import { visiblePersonaPresets, type PresetDefinition, type PresetId } from "../lib/persona-presets";
import type { CoatId } from "../mascot/geometry";
import type { Model, ThinkingLevel } from "../pi/protocol";
import {
  activeAgentId,
  adoptPersonalAgentPreset,
  availableAgents,
  cachedModelConfigsForAgent,
  cachedModelsForAgent,
  cachedThinkingLevelsForAgent,
  createGroupAction,
  createPersonalAgent,
  currentView,
  hasProbedAgents,
  nextUnusedPersonaCoat,
  personalAgents,
  prewarmAgentCatalog,
  sendPersonalAgentPresetKickoff,
  setPersonalAgentAvatar,
  toast,
} from "../store/app";
import { backend } from "../store/backend";
import {
  botsScanned,
  botsScanning,
  coatsForBots,
  defaultSelectionFor,
  discoverBots,
  discoveredBots,
  importDiscoveredBots,
  importedBotIds,
  unimportedBots,
} from "../store/bot-import";
import { pipCoat, storedSessionChoice } from "../store/prefs";
import { revealGroupChat } from "../store/split";
import { openDaemonSessionTab } from "../store/tabs";
import { AgentLogo } from "../ui/AgentLogo";
import { Button } from "../ui/Button";
import { SettingGroup, SettingRow, TextField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { FloatingLayer, popupHiddenStyle, popupLeavingStyle, popupStyle, Reveal } from "../ui/motion";
import { FOCUS_RING, GLASS_SURFACE_WASH, POPUP, PRESS, PRESS_SCALE, surfaceForOs } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { BotImportEmpty, BotImportList } from "./BotImportList";
import {
  chooseBlank,
  choosePreset,
  closeCreate,
  createChips,
  createDraft,
  createSheetOpen,
  createSheetView,
  removeChip,
  toggleChip,
} from "./create-sheet";
import { autoGroupName, canCreateGroup, filterAgents, MAX_GROUP_MEMBERS, type CreateRow } from "./create-sheet-model";
import { GroupAvatar, type GroupMemberRef } from "./GroupAvatar";
import { PersonaAvatar } from "./PersonaAvatar";
import { PersonaAvatarChoices } from "./PersonaAvatarChoices";
import {
  compactModelLabel,
  configChoices,
  effectiveThinkingLevelsForSelection,
  isPlaceholderCatalog,
  modelKey,
  PersonaEnginePanel,
  pickInitialModel,
  pickInitialModelConfigs,
  reconcileThinkingLevel,
} from "./PersonaEnginePanel";
import { type PersonaFormValue } from "./PersonaForm";
import { PresetConfig, type PresetPlan } from "./PresetConfig";

interface AgentRow extends CreateRow {
  personaId: string;
  coat?: CoatId;
  avatar?: string;
}

function agentRows(): AgentRow[] {
  const seen = new Set<string>();
  const rows: AgentRow[] = [];
  for (const agent of personalAgents()) {
    const personaId = agent.personaId ?? "default";
    if (seen.has(personaId)) continue;
    seen.add(personaId);
    rows.push({
      id: personaId,
      personaId,
      name: agent.title,
      blurb: agent.description ?? "",
      ...(agent.coat ? { coat: agent.coat } : {}),
      ...(agent.avatar ? { avatar: agent.avatar } : {}),
    });
  }
  if (!seen.has("default")) {
    rows.unshift({
      id: "default",
      personaId: "default",
      name: "Pip",
      blurb: "",
      coat: pipCoat(),
    });
  }
  return rows;
}

function presetById(id: PresetId | undefined): PresetDefinition | undefined {
  return visiblePersonaPresets().find((preset) => preset.id === id);
}

/**
 * Blank Super Agent creation form inside the compact 480px modal:
 * 56px clickable circular avatar + 2-row full-width Name / Description header,
 * plus a single Engine & Model capsule row that opens the 48px icon-rail popover.
 */
function BlankAgentBody(props: {
  open: () => boolean;
  initialName: () => string;
  onChange: (value: PersonaFormValue) => void;
  onSubmit: () => void;
}) {
  const name = signal(untracked(props.initialName));
  const description = signal("");
  const coat = signal<CoatId>(nextUnusedPersonaCoat());
  const image = signal<string | undefined>(undefined);
  const avatarHovered = signal(false);
  const avatarPopoverOpen = signal(false);
  const enginePopoverOpen = signal(false);
  const engine = signal(activeAgentId());
  const selectedModel = signal<Model | undefined>(undefined);
  const selectedThinking = signal<ThinkingLevel | undefined>(undefined);
  const selectedConfigs = signal<Record<string, string | boolean>>({});
  let engineSeeded = false;
  let wasOpen = untracked(props.open);

  const engines = () => availableAgents().filter((agent) => agent.available && agent.enabled !== false);
  const currentEngine = () => engines().find((agent) => agent.id === engine()) ?? engines()[0];
  const engineModels = () => cachedModelsForAgent(engine());
  const coldCatalog = () => isPlaceholderCatalog(engineModels());
  const availableThinking = () =>
    effectiveThinkingLevelsForSelection(currentEngine(), selectedModel(), cachedThinkingLevelsForAgent(engine()));
  const visibleModelConfigs = () => {
    if (coldCatalog()) return [];
    return cachedModelConfigsForAgent(engine()).filter((cfg) => configChoices(cfg).length >= 2);
  };

  const hydrateForEngine = (agentId: string) => {
    const agent = engines().find((a) => a.id === agentId);
    const models = cachedModelsForAgent(agentId);
    const cachedLevels = cachedThinkingLevelsForAgent(agentId);
    const cachedConfigs = cachedModelConfigsForAgent(agentId);
    const pref = storedSessionChoice(agentId);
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

  effect(() => {
    const isOpen = props.open();
    if (!isOpen) {
      avatarPopoverOpen.set(false);
      enginePopoverOpen.set(false);
    } else if (!wasOpen) {
      const list = engines();
      const requested = activeAgentId();
      const initialEngine = list.some((agent) => agent.id === requested) ? requested : (list[0]?.id ?? requested);
      batch(() => {
        name.set(untracked(props.initialName));
        description.set("");
        coat.set(nextUnusedPersonaCoat());
        image.set(undefined);
        engine.set(initialEngine);
      });
      hydrateForEngine(initialEngine);
    }
    wasOpen = isOpen;
  });

  effect(() => {
    const list = engines();
    if (!list.length) return;
    const requested = activeAgentId();
    if (!engineSeeded) {
      engineSeeded = true;
      const initial = list.some((agent) => agent.id === requested) ? requested : list[0]!.id;
      if (engine() !== initial) engine.set(initial);
      hydrateForEngine(initial);
      return;
    }
    if (!list.some((agent) => agent.id === engine())) {
      const next = list.find((agent) => agent.id === requested) ?? list[0]!;
      engine.set(next.id);
      hydrateForEngine(next.id);
    }
  });

  effect(() => {
    if (!enginePopoverOpen()) return;
    const agentId = engine();
    if (agentId) void prewarmAgentCatalog(agentId);
  });

  effect(() => {
    const agentId = engine();
    const agent = engines().find((a) => a.id === agentId);
    const models = cachedModelsForAgent(agentId);
    const cachedLevels = cachedThinkingLevelsForAgent(agentId);
    const cachedConfigs = cachedModelConfigsForAgent(agentId);
    if (isPlaceholderCatalog(models)) return;
    untracked(() => {
      const pref = storedSessionChoice(agentId);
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

  const chooseEngine = (agentId: string) => {
    if (engine() === agentId) return;
    engine.set(agentId);
    hydrateForEngine(agentId);
  };

  const chooseModel = (model: Model) => {
    const agent = currentEngine();
    const levels = effectiveThinkingLevelsForSelection(agent, model, cachedThinkingLevelsForAgent(engine()));
    const nextThinking = reconcileThinkingLevel(selectedThinking(), levels, storedSessionChoice(engine())?.thinkingLevel);
    batch(() => {
      selectedModel.set(model);
      selectedThinking.set(nextThinking);
    });
  };

  const chooseConfig = (configId: string, value: string | boolean) => {
    selectedConfigs.update((prev) => ({ ...prev, [configId]: value }));
  };

  const pickImage = async () => {
    try {
      const picked = backend().pickImage
        ? await backend().pickImage!(tr("Choose avatar", "选择头像"))
        : await backend().pickFile?.(tr("Choose avatar", "选择头像"), ["png", "jpg", "jpeg", "webp", "gif"]);
      if (picked) {
        image.set(picked);
        avatarPopoverOpen.set(false);
      }
    } catch {
      // Cancelled or unavailable system file picker simply keeps the current look.
    }
  };

  const capsuleSummary = () => {
    const agent = currentEngine();
    if (!agent) return tr("No engine available", "没有可用引擎");
    const model = selectedModel();
    const parts: string[] = [];
    if (model && !coldCatalog() && model.provider !== "unknown") {
      parts.push(compactModelLabel(model.name || model.id, agent.name));
    } else {
      parts.push(tr("Default model", "默认模型"));
    }
    const levels = availableThinking();
    const thinking = selectedThinking();
    if (levels.length > 1 && thinking && thinking !== "off") parts.push(thinkingText(thinking).label);
    for (const cfg of visibleModelConfigs()) {
      const val = selectedConfigs()[cfg.id] ?? cfg.currentValue;
      const choice = configChoices(cfg).find((c) => c.value === val);
      if (choice?.name) parts.push(choice.name);
    }
    return parts.join(" · ");
  };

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

  effect(() => {
    props.onChange(currentValue());
  });

  const enginesProbed = () => hasProbedAgents();
  const hasUsableEngine = () => engines().length > 0;

  return (
    <View testID="persona-create-form" class="w-full gap-4">
      {/* Compact IM contact identity header: 56px avatar + 2-row full-width inputs */}
      <View testID="persona-identity-header" class="flex-row items-center gap-3.5">
        <Popover
          open={avatarPopoverOpen()}
          onOpenChange={(event) => avatarPopoverOpen.set(event.open)}
          placement="bottom"
          align="start"
          offset={6}
          margin={12}
          closeOnEscape
          closeOnPressOutside
          popupClass={`overflow-hidden ${POPUP}`}
          popupStyle={popupStyle("bottom", "start")}
          popupStartingStyle={popupHiddenStyle("bottom", "start")}
          popupEndingStyle={popupLeavingStyle("bottom", "start")}
          trigger={
            <BaseButton
              testID="persona-avatar-trigger"
              accessibilityLabel={tr("Choose avatar", "选择头像")}
              onMouseEnter={() => avatarHovered.set(true)}
              onMouseLeave={() => avatarHovered.set(false)}
              class={`group relative size-14 shrink-0 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card shadow-raised ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
            >
              <View class="size-full items-center justify-center overflow-hidden rounded-full">
                <PersonaAvatar
                  avatar={() => image()}
                  coat={() => coat()}
                  mood={avatarHovered() ? "happy" : "idle"}
                  size={image() ? 56 : 42}
                  testID="persona-avatar-preview"
                />
              </View>
              <View
                class={`pointer-events-none absolute -bottom-0.5 -right-0.5 size-5 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card shadow-sm transition-opacity duration-150 ${
                  avatarPopoverOpen() ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                }`}
              >
                <Icon name="pencil" size={10} tone="muted-foreground" />
              </View>
            </BaseButton>
          }
        >
          <PersonaAvatarChoices
            frameless
            testID="persona-create-coat-picker"
            coatTestID={(id) => `persona-create-coat-${id}`}
            imageTestID="persona-create-upload-image"
            coat={coat}
            image={image}
            onChooseCoat={(id) => {
              coat.set(id);
              image.set(undefined);
            }}
            onChooseImage={() => void pickImage()}
            tile="md"
          />
        </Popover>

        <View class="min-w-0 flex-1 gap-2">
          <TextField
            testID="persona-name-input"
            autoFocus
            value={name()}
            onChange={(value) => name.set(value)}
            onSubmit={props.onSubmit}
            placeholder={tr("Name", "名字")}
            label={tr("Super Agent name", "Super Agent 名称")}
            class="w-full"
            inputClass="h-9 font-medium"
          />
          <TextField
            testID="persona-description-input"
            value={description()}
            onChange={(value) => description.set(value)}
            onSubmit={props.onSubmit}
            placeholder={tr("Role or personality (optional)", "角色或简介（可选）")}
            label={tr("Super Agent description", "Super Agent 描述")}
            class="w-full"
            inputClass="h-8 text-sm"
          />
        </View>
      </View>

      <If when={enginesProbed() && !hasUsableEngine()}>
        <Text testID="create-no-engine" class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
          {tr("No coding engine is available. Install or sign in to one first.", "没有可用的编码引擎。请先安装或登录一个引擎。")}
        </Text>
      </If>
      <If when={!enginesProbed()}>
        <Text testID="create-engine-probe" class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
          {tr("Checking which coding engines are available…", "正在检查可用的编码引擎…")}
        </Text>
      </If>

      {/* Single Engine & Model row opening the 48px icon-rail popover */}
      <SettingGroup testID="persona-engine-group">
        <SettingRow title={tr("Engine & Model", "运行引擎与模型")}>
          <Popover
            open={enginePopoverOpen()}
            onOpenChange={(event) => enginePopoverOpen.set(event.open)}
            placement="bottom"
            align="end"
            offset={6}
            margin={12}
            closeOnEscape
            closeOnPressOutside
            popupClass={`overflow-hidden ${POPUP}`}
            popupStyle={popupStyle("bottom", "end")}
            popupStartingStyle={popupHiddenStyle("bottom", "end")}
            popupEndingStyle={popupLeavingStyle("bottom", "end")}
            trigger={
              <BaseButton
                testID="persona-engine-trigger"
                disabled={!hasUsableEngine()}
                accessibilityLabel={`${tr("Engine & Model", "运行引擎与模型")}: ${currentEngine()?.name ?? ""} · ${capsuleSummary()}`}
                class={`${uiHeight(30)} max-w-[240px] shrink-0 flex-row items-center gap-1.5 rounded-md corner-squircle border-[0.5px] border-hairline bg-input px-2.5 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover disabled:opacity-45`}
              >
                <AgentLogo id={currentEngine()?.id ?? engine()} size={14} />
                <Text testID="persona-engine-summary-text" class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}>
                  {capsuleSummary()}
                </Text>
                <Icon name="chevronDown" size={12} tone="muted-foreground" />
              </BaseButton>
            }
          >
            <PersonaEnginePanel
              headerMode="tabs"
              active={() => enginePopoverOpen()}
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
              panelWidth={() => (engines().length >= 2 ? 420 : 348)}
              panelHeight={() => Math.min(436, Math.max(260, Math.min(windowSize().height - 180, Math.floor(windowSize().height * 0.53))))}
              testIDPrefix="persona"
            />
          </Popover>
        </SettingRow>
      </SettingGroup>
    </View>
  );
}

export let currentSetupPreset: (() => string | undefined) | undefined;
export let importSelectionForReview: ((selection?: "all" | "none" | "default") => number | undefined) | undefined;

/**
 * Centered FloatingLayer modal hosting the three clear creation flows:
 * - New Super Agent (`480px`): top 32px template strip (Blank + presets in place),
 *   compact 56px avatar + Name/Description header, single Engine & Model row,
 *   and right-aligned Cancel / Create footer.
 * - New Group (`480px`): combined token/search bar, 44px contact rows with
 *   right 18px circular checkmarks, on-demand live GroupAvatar
 *   + placeholder-driven group name bar, and `Create group (N)` footer.
 * - Import (`520px`): discovered local bots grid with clean import footer.
 */
export function CreateSheet() {
  const state = createSheetView;
  const chips = createChips;
  const draft = createDraft;

  const groupQuery = signal("");
  const groupName = signal("");
  const searchFocused = signal(false);
  // IME marked text: while a composition is in flight the placeholder hides and
  // backspace/Enter must not touch chips or trigger group creation.
  const searchComposing = signal(false);
  let searchInputRef: InputRef | undefined;
  const busy = signal(false);
  const error = signal("");
  const blankValue = signal<PersonaFormValue | undefined>(undefined);
  const presetPlan = signal<PresetPlan | undefined>(undefined);
  const importSelection = signal<string[]>([]);
  const importing = signal(false);

  const presets = computed(() => visiblePersonaPresets());
  const selectedPresetId = computed<PresetId | undefined>(() =>
    draft()?.kind === "preset" ? draft()?.presetId : undefined,
  );
  const activePreset = computed(() => presetById(selectedPresetId()));

  const agents = computed(() => agentRows());
  const filteredAgents = computed(() => filterAgents(groupQuery(), agents()));
  const selected = computed(() => {
    const byId = new Map(agents().map((row) => [row.personaId, row] as const));
    return chips().map((id) => byId.get(id)).filter((row): row is AgentRow => Boolean(row));
  });
  const selectedNames = computed(() => selected().map((row) => row.name));
  const selectedMembers = computed<GroupMemberRef[]>(() =>
    selected().map((row) => ({ personaId: row.personaId, coat: row.coat, avatar: row.avatar })),
  );

  // Desktop stage router stays in sync when a route opens `create` directly.
  effect(() => {
    if (!platform.desktop) return;
    const route = currentView();
    if (route.name === "create") {
      if (createSheetOpen()) return;
      const initialChips = route.chips ? [...route.chips] : [];
      createChips.set(initialChips);
      if (route.presetId) {
        createDraft.set({ kind: "preset", presetId: route.presetId, name: "" });
        createSheetView.set("agent");
      } else if (route.intent === "group" || route.view === "group" || initialChips.length > 0) {
        createDraft.set(undefined);
        createSheetView.set("group");
      } else if (route.view === "import") {
        createDraft.set(undefined);
        createSheetView.set("import");
      } else {
        createDraft.set({ kind: "blank", name: route.nameDraft ?? "" });
        createSheetView.set("agent");
      }
      createSheetOpen.set(true);
      return;
    }
    if (createSheetOpen()) closeCreate();
  });

  const resetLocalState = () => {
    busy.set(false);
    error.set("");
    blankValue.set(undefined);
    presetPlan.set(undefined);
    groupQuery.set("");
    groupName.set("");
    importSelection.set([]);
    importing.set(false);
  };

  const close = () => {
    closeCreate();
    resetLocalState();
  };

  const selectTemplate = (presetId: PresetId | undefined) => {
    error.set("");
    if (presetId === selectedPresetId()) return;
    blankValue.set(undefined);
    presetPlan.set(undefined);
    if (presetId) choosePreset(presetId);
    else chooseBlank("");
  };

  const toggleMember = (row: AgentRow) => {
    if (chips().length >= MAX_GROUP_MEMBERS && !chips().includes(row.personaId)) return;
    toggleChip(row.personaId);
    if (chips().length < 2) groupName.set("");
    searchInputRef?.focus();
  };

  const onTokenSubmit = () => {
    // Enter that only confirms an IME composition must not pick a member or create the group.
    if (untracked(searchComposing)) return;
    if (groupQuery().trim()) {
      const first = filteredAgents()[0];
      if (first) {
        toggleMember(first);
        groupQuery.set("");
      }
      return;
    }
    if (chips().length >= 2) void createGroup();
  };

  const createGroup = async () => {
    if (busy() || chips().length < 2) return;
    const ids = chips();
    const name = groupName().trim() || autoGroupName(selectedNames());
    busy.set(true);
    error.set("");
    try {
      const groupId = await createGroupAction(name, ids, ids[0]!);
      if (groupId) {
        close();
        revealGroupChat(groupId);
      } else {
        error.set(tr("The session daemon is not available", "会话守护进程不可用"));
      }
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      busy.set(false);
    }
  };

  const createBlank = async () => {
    const value = blankValue();
    if (busy() || !value?.name.trim()) return;
    busy.set(true);
    error.set("");
    try {
      const id = await createPersonalAgent(value.name, value.description, {
        coat: value.coat,
        agentId: value.agentId,
        ...(value.model ? { model: value.model } : {}),
        ...(value.thinkingLevel ? { thinkingLevel: value.thinkingLevel } : {}),
        ...(value.modelConfigs && Object.keys(value.modelConfigs).length ? { modelConfigs: value.modelConfigs } : {}),
      });
      if (id) {
        if (value.image) await setPersonalAgentAvatar(id, value.image);
        close();
        openDaemonSessionTab(id);
        if (!platform.desktop) toast("success", tf("Created {name}", "已创建「{name}」", { name: value.name.trim() }));
      }
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      busy.set(false);
    }
  };

  const adoptPreset = async () => {
    const plan = presetPlan();
    if (busy() || !plan?.ready) return;
    busy.set(true);
    error.set("");
    try {
      const result = await adoptPersonalAgentPreset(plan.input);
      close();
      openDaemonSessionTab(result.session.id);
      if (result.kickoffPrompt?.trim()) {
        void sendPersonalAgentPresetKickoff(result.session.id, result.kickoffPrompt).catch(() => {
          toast("warning", tr("The preset was created, but its first run could not start.", "预设已创建，但首次启动失败。"));
        });
      }
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      busy.set(false);
    }
  };

  const selectedImportBots = () => {
    const chosen = new Set(importSelection());
    return unimportedBots().filter((bot) => chosen.has(bot.key));
  };

  currentSetupPreset = () => createSheetOpen() && state() === "agent" && !busy() ? presetPlan()?.input.presetId : undefined;
  importSelectionForReview = (selection) => {
    if (!createSheetOpen() || state() !== "import" || busy() || importing() || botsScanning() || !botsScanned()) return;
    const list = unimportedBots();
    if (selection) importSelection.set(selection === "none" ? [] : selection === "all" ? list.map((bot) => bot.key) : defaultSelectionFor(list));
    return selectedImportBots().length;
  };
  cleanup(() => {
    currentSetupPreset = undefined;
    importSelectionForReview = undefined;
  });

  const runImport = async () => {
    if (importing() || busy()) return;
    const chosen = selectedImportBots();
    if (!chosen.length) return;
    importing.set(true);
    try {
      const { imported } = await importDiscoveredBots(chosen);
      if (!imported.length) return;
      const keys = new Set(imported.map((bot) => `${bot.source}:${bot.sourceId}`));
      const landed = personalAgents().find((persona) => {
        const origin = persona.importedFrom;
        return origin ? keys.has(`${origin.source}:${origin.sourceId}`) : false;
      });
      close();
      if (landed) openDaemonSessionTab(landed.id);
    } finally {
      importing.set(false);
    }
  };

  const enginesProbed = () => hasProbedAgents();
  const hasUsableEngine = () => availableAgents().some((agent) => agent.available === true && agent.enabled !== false);

  const primaryEnabled = () => {
    if (busy()) return false;
    if (state() === "import") return !importing() && selectedImportBots().length > 0;
    if (state() === "group") return chips().length >= 2;
    if (!enginesProbed() || !hasUsableEngine()) return false;
    return activePreset() ? Boolean(presetPlan()?.ready) : Boolean(blankValue()?.name.trim());
  };

  const submit = () => {
    if (!primaryEnabled()) return;
    if (state() === "import") {
      void runImport();
      return;
    }
    if (state() === "group") {
      void createGroup();
      return;
    }
    if (activePreset()) void adoptPreset();
    else void createBlank();
  };

  effect(() => {
    if (!createSheetOpen()) return;
    cleanup(keymap.bind("mod+enter", submit, { when: "always" }));
  });

  // Backspace removes the last selected chip only when the token search input is focused and empty.
  effect(() => {
    if (!createSheetOpen() || state() !== "group" || !searchFocused() || searchComposing() || groupQuery().length > 0 || chips().length === 0) return;
    cleanup(
      keymap.bind(
        "backspace",
        () => {
          if (searchComposing() || groupQuery().length > 0 || chips().length === 0) return;
          removeChip(chips()[chips().length - 1]!);
          if (chips().length < 2) groupName.set("");
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  // Reset per-view transient state whenever the view switches while open.
  let lastView = untracked(state);
  effect(() => {
    const next = state();
    if (next === lastView) return;
    lastView = next;
    untracked(() => {
      error.set("");
      if (next !== "group") {
        groupQuery.set("");
        groupName.set("");
      }
      if (next !== "agent") {
        blankValue.set(undefined);
        presetPlan.set(undefined);
      }
    });
  });

  // The import view owns its scan: every arrival starts a fresh one with quiet defaults.
  let importScanned = false;
  effect(() => {
    if (state() !== "import" || !createSheetOpen()) {
      importScanned = false;
      return;
    }
    if (importScanned) return;
    importScanned = true;
    importSelection.set([]);
    void discoverBots({ refresh: true }).then((found) => {
      const stillThere = found.filter((bot) => !importedBotIds().has(bot.key));
      if (stillThere.length) importSelection.set(defaultSelectionFor(stillThere));
    });
  });

  const modalTitle = () => {
    if (state() === "group") return tr("New Group", "发起群聊");
    if (state() === "import") return platform.os === "macos" ? tr("Import from this Mac", "从本机导入") : tr("Import from this computer", "从本机导入");
    return tr("New Super Agent", "新建 Super Agent");
  };

  const panelClass = () =>
    state() === "import"
      ? `w-full max-w-[520px] max-h-[80%] rounded-2xl ${surfaceForOs(GLASS_SURFACE_WASH.panel)}`
      : `w-full max-w-[480px] max-h-[82%] rounded-2xl ${surfaceForOs(GLASS_SURFACE_WASH.panel)}`;

  const agentBodyMaxHeight = () => Math.max(220, Math.round(windowSize().height * 0.82) - 148);
  const groupListMaxHeight = () => Math.max(176, Math.min(320, Math.round(windowSize().height * 0.82) - 248));
  const importBodyMaxHeight = () => Math.max(200, Math.round(windowSize().height * 0.8) - 116);

  return (
    <FloatingLayer
      testID="create-sheet-layer"
      open={createSheetOpen()}
      onClose={close}
      closeLabel={tr("Close", "关闭")}
      panelClass={panelClass()}
    >
      <View testID="create-sheet" class="w-full flex-col overflow-hidden">
        {/* Clean 48px single-exit header: quiet title on the left, single × on the right */}
        <View testID="create-stage-header" class="h-12 shrink-0 flex-row items-center justify-between gap-2 border-b-[0.5px] border-hairline px-4">
          <Text role="header" class={`min-w-0 flex-1 truncate ${uiType("md")} font-semibold text-foreground`}>
            {modalTitle()}
          </Text>
          <BaseButton
            testID="create-close"
            onPress={close}
            accessibilityLabel={tr("Close", "关闭")}
            class={`size-7 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <Icon name="x" size={13} tone="muted-foreground" />
          </BaseButton>
        </View>

        {/* ── View 1: New Super Agent (with top 32px in-place template strip) ── */}
        <If when={state() === "agent"}>
          <View testID="create-agent-view" class="w-full flex-col">
            <Scroll
              testID="create-template-strip"
              horizontal
              scrollbar={false}
              class="h-8 w-full shrink-0 border-b-[0.5px] border-hairline/70"
              contentClass="flex-row items-center gap-1 px-3.5 py-1"
            >
              <BaseButton
                testID="create-template-blank"
                role="tab"
                selected={selectedPresetId() === undefined}
                accessibilityLabel={tr("Blank", "空白")}
                onPress={() => selectTemplate(undefined)}
                class={`h-6 shrink-0 flex-row items-center rounded-full border-[0.5px] px-2.5 transition-colors duration-150 ${FOCUS_RING} ${
                  selectedPresetId() === undefined
                    ? "border-hairline-hover bg-card shadow-field"
                    : "border-transparent hover:bg-accent/70"
                }`}
              >
                <Text class={`${uiType("xs")} font-medium ${selectedPresetId() === undefined ? "text-foreground" : "text-muted-foreground"}`}>
                  {tr("Blank", "空白")}
                </Text>
              </BaseButton>
              <Each of={presets()} key={(preset) => preset.id}>
                {(preset) => {
                  const id = () => preset().id;
                  const active = () => selectedPresetId() === id();
                  return (
                    <BaseButton
                      testID={`create-template-${id()}`}
                      role="tab"
                      selected={active()}
                      accessibilityLabel={preset().shortName()}
                      onPress={() => selectTemplate(id())}
                      class={`h-6 shrink-0 flex-row items-center rounded-full border-[0.5px] px-2.5 transition-colors duration-150 ${FOCUS_RING} ${
                        active()
                          ? "border-hairline-hover bg-card shadow-field"
                          : "border-transparent hover:bg-accent/70"
                      }`}
                    >
                      <Text class={`${uiType("xs")} font-medium ${active() ? "text-foreground" : "text-muted-foreground"}`}>
                        {preset().shortName()}
                      </Text>
                    </BaseButton>
                  );
                }}
              </Each>
            </Scroll>

            <Scroll class="w-full" style={{ maxHeight: agentBodyMaxHeight() }}>
              <View class="w-full px-5 py-4">
                <If
                  when={!activePreset()}
                  else={
                    <Each of={activePreset() ? [activePreset()!] : []} key={(preset) => preset.id}>
                      {(preset) => (
                        <PresetConfig
                          preset={preset()}
                          busy={busy}
                          onPlan={(plan) => presetPlan.set(plan)}
                          onSubmit={submit}
                        />
                      )}
                    </Each>
                  }
                >
                  <BlankAgentBody
                    open={createSheetOpen}
                    initialName={() => (draft()?.kind === "blank" ? (draft()?.name ?? "") : "")}
                    onChange={(value) => blankValue.set(value)}
                    onSubmit={submit}
                  />
                </If>
              </View>
            </Scroll>

            {error() ? <Text class={`px-5 pb-2 ${uiType("xs")} text-destructive`}>{error()}</Text> : null}

            <View testID="create-agent-footer" class="shrink-0 flex-row items-center justify-end gap-2 border-t-[0.5px] border-hairline px-4 py-3">
              <Button size="md" variant="ghost" testID="create-cancel" label={tr("Cancel", "取消")} onPress={close} />
              <BaseButton
                testID="create-submit"
                disabled={!primaryEnabled()}
                onPress={submit}
                class={`${uiHeight(32)} shrink-0 flex-row items-center justify-center rounded-full bg-primary px-4 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-primary/90 active:bg-primary/80 disabled:opacity-40`}
              >
                <Text class={`${uiType("sm")} font-medium text-primary-foreground`}>{tr("Create", "创建")}</Text>
              </BaseButton>
            </View>
          </View>
        </If>

        {/* ── View 2: New Group (WeChat / Telegram checklist) ── */}
        <If when={state() === "group"}>
          <View testID="create-group-view" class="w-full flex-col">
            <If
              when={canCreateGroup(agents().length)}
              else={
                <View testID="create-group-empty" class="w-full items-center gap-3 px-6 py-10">
                  <View class="size-11 items-center justify-center rounded-full bg-muted/70">
                    <Icon name="agents" size={20} tone="subtle" />
                  </View>
                  <Text class={`text-center ${uiType("sm")} text-muted-foreground`}>
                    {tr("A group chat needs at least 2 Super Agents.", "群聊需要至少 2 位 Super Agent。")}
                  </Text>
                  <Button
                    size="md"
                    variant="primary"
                    testID="create-group-empty-new-agent"
                    label={tr("Create a Super Agent", "新建一位 Super Agent")}
                    onPress={() => chooseBlank("")}
                  />
                </View>
              }
            >
              {/* Combined Token + Search bar (min-h 40px, up to 2 rows scroll) */}
              <View class="shrink-0 flex-row items-center gap-2 border-b-[0.5px] border-hairline px-3.5 py-2">
                <Icon name="search" size={14} tone="subtle" class="shrink-0" />
                <Scroll class="min-w-0 flex-1 max-h-[60px]" scrollbar={false}>
                  <View testID="create-group-token-bar" class="min-h-[26px] flex-row flex-wrap items-center gap-1.5">
                    <Each of={selected()} key={(row) => row.personaId}>
                      {(row) => (
                        <View
                          testID={`create-chip-${row().personaId}`}
                          class="h-[26px] shrink-0 flex-row items-center gap-1 rounded-full border-[0.5px] border-hairline bg-card py-0.5 pl-1 pr-1.5 shadow-field"
                        >
                          <View class="size-[18px] shrink-0 items-center justify-center overflow-hidden rounded-full bg-sunken">
                            <PersonaAvatar avatar={row().avatar} coat={row().coat} size={row().avatar ? 18 : 15} still />
                          </View>
                          <Text class={`max-w-[110px] truncate ${uiType("xs")} font-medium text-foreground`}>{row().name}</Text>
                          <BaseButton
                            testID={`create-chip-remove-${row().personaId}`}
                            onPress={() => toggleMember(row())}
                            accessibilityLabel={tr("Remove", "移除")}
                            class={`size-4 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                          >
                            <Icon name="x" size={9} tone="subtle" />
                          </BaseButton>
                        </View>
                      )}
                    </Each>
                    <View class="relative min-w-[96px] flex-1 justify-center">
                      <Input
                        ref={(el) => {
                          searchInputRef = el ?? undefined;
                        }}
                        testID="create-group-search"
                        autoFocus
                        value={groupQuery()}
                        accessibilityLabel={tr("Search Super Agents", "搜索 Super Agent")}
                        onChange={({ value }) => groupQuery.set(value)}
                        onFocus={() => searchFocused.set(true)}
                        onBlur={() => {
                          searchFocused.set(false);
                          searchComposing.set(false);
                        }}
                        onCompositionChange={({ composing: now }) => searchComposing.set(now)}
                        onSubmit={onTokenSubmit}
                        scrollbar={false}
                        autoCorrect={false}
                        autoCapitalize="none"
                        class={`h-[26px] w-full px-1 ${uiType("sm")} text-foreground caret-brand`}
                      />
                      <If when={groupQuery().length === 0 && !searchComposing()}>
                        <View class="pointer-events-none absolute inset-y-0 left-1 right-1 justify-center">
                          <Text class={`truncate ${uiType("sm")} text-subtle`}>
                            {chips().length > 0
                              ? tr("Add another…", "再添加一位…")
                              : tr("Search Super Agents…", "搜索 Super Agent…")}
                          </Text>
                        </View>
                      </If>
                    </View>
                  </View>
                </Scroll>
              </View>

              {/* Contact checklist: 44px rows with 32px avatar + Name/Blurb + right 18px circular checkbox */}
              <Scroll testID="create-list" class="w-full" style={{ maxHeight: groupListMaxHeight() }} contentClass="px-2 py-1.5">
                <If when={filteredAgents().length === 0}>
                  <Text class={`py-8 text-center ${uiType("sm")} text-subtle`}>
                    {tr("No matching Super Agent.", "没有匹配的 Super Agent。")}
                  </Text>
                </If>
                <Each of={filteredAgents()} key={(row) => row.personaId}>
                  {(row) => {
                    const picked = () => chips().includes(row().personaId);
                    const maxed = () => chips().length >= MAX_GROUP_MEMBERS && !picked();
                    return (
                      <BaseButton
                        testID={`create-option-agent-${row().personaId}`}
                        disabled={maxed()}
                        role="checkbox"
                        selected={picked()}
                        accessibilityLabel={row().name}
                        onPress={() => toggleMember(row())}
                        class={`h-[44px] w-full shrink-0 flex-row items-center gap-3 rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/70 disabled:opacity-40`}
                      >
                        <View class="size-8 shrink-0 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card">
                          <PersonaAvatar avatar={row().avatar} coat={row().coat} size={row().avatar ? 32 : 24} still />
                        </View>
                        <View class="min-w-0 flex-1 gap-px">
                          <Text class={`truncate ${uiType("base")} font-medium text-foreground`}>{row().name}</Text>
                          <If when={Boolean(row().blurb)}>
                            <Text class={`truncate ${uiType("xs")} text-muted-foreground`}>{row().blurb}</Text>
                          </If>
                        </View>
                        <View
                          testID={`create-option-check-${row().personaId}`}
                          class={`size-[18px] shrink-0 items-center justify-center rounded-full border transition-colors duration-150 ${
                            picked() ? "border-primary bg-primary" : "border-hairline-hover bg-card/80"
                          }`}
                        >
                          <If when={picked()}>
                            <Icon name="check" size={10} tone="brand-foreground" />
                          </If>
                        </View>
                      </BaseButton>
                    );
                  }}
                </Each>
              </Scroll>

              {/* On-demand group name row: 32px live GroupAvatar + placeholder-driven name input */}
              <Reveal open={chips().length >= 2} offset={-4}>
                <View testID="create-group-name-row" class="flex-row items-center gap-2.5 border-t-[0.5px] border-hairline px-4 py-2.5">
                  <View class="size-8 shrink-0 items-center justify-center overflow-hidden rounded-[8px]">
                    <GroupAvatar members={selectedMembers()} size={32} testID="create-preview-group" />
                  </View>
                  <TextField
                    testID="create-group-name"
                    value={groupName()}
                    onChange={(value) => groupName.set(value)}
                    onSubmit={submit}
                    placeholder={autoGroupName(selectedNames())}
                    label={tr("Group name", "群聊名称")}
                    class="min-w-0 flex-1"
                  />
                </View>
              </Reveal>

              {error() ? <Text class={`px-4 pb-2 ${uiType("xs")} text-destructive`}>{error()}</Text> : null}

              <View testID="create-group-footer" class="shrink-0 flex-row items-center justify-between gap-3 border-t-[0.5px] border-hairline px-4 py-3">
                <If when={chips().length < 2} else={<View />}>
                  <Text testID="create-group-hint" class={`min-w-0 flex-1 truncate ${uiType("xs")} text-subtle`}>
                    {tr("Select at least 2 members", "至少选择 2 位成员")}
                  </Text>
                </If>
                <View class="shrink-0 flex-row items-center gap-2">
                  <Button size="md" variant="ghost" testID="create-cancel" label={tr("Cancel", "取消")} onPress={close} />
                  <BaseButton
                    testID="create-submit"
                    disabled={!primaryEnabled()}
                    onPress={submit}
                    class={`${uiHeight(32)} shrink-0 flex-row items-center justify-center rounded-full bg-primary px-4 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-primary/90 active:bg-primary/80 disabled:opacity-40`}
                  >
                    <Text class={`${uiType("sm")} font-medium text-primary-foreground`}>
                      {chips().length >= 2
                        ? tf("Create group ({count})", "创建群聊 ({count})", { count: chips().length })
                        : tr("Create group", "创建群聊")}
                    </Text>
                  </BaseButton>
                </View>
              </View>
            </If>
          </View>
        </If>

        {/* ── View 3: Import from this Mac / computer ── */}
        <If when={state() === "import"}>
          <View testID="create-import-view" class="w-full flex-col">
            <Scroll class="w-full" style={{ maxHeight: importBodyMaxHeight() }}>
              <View testID="persona-import-form" class="w-full gap-3 px-5 py-4">
                <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>
                  {tr("They join as Super Agents of their own. Your Pip stays exactly as it is.", "它们会作为新的 Super Agent 加入侧边栏，你的默认 Pip 保持不变。")}
                </Text>
                <If
                  when={discoveredBots().length > 0}
                  else={
                    <If when={!botsScanned()} else={<BotImportEmpty testIDPrefix="persona-import" />}>
                      <View class="items-center gap-1.5 rounded-xl corner-squircle border-[0.5px] border-hairline bg-sunken px-5 py-6">
                        <Text class={`${uiType("xs")} text-subtle`}>
                          {platform.os === "macos" ? tr("Looking around this Mac…", "正在查看这台电脑…") : tr("Looking around this computer…", "正在查看这台电脑…")}
                        </Text>
                      </View>
                    </If>
                  }
                >
                  <BotImportList
                    bots={discoveredBots}
                    imported={importedBotIds}
                    selected={importSelection}
                    onSelectionChange={(keys) => importSelection.set(keys)}
                    scanning={botsScanning}
                    scanned={botsScanned}
                    coats={() => coatsForBots(discoveredBots())}
                    testIDPrefix="persona-import"
                    variant="dialog"
                  />
                </If>
              </View>
            </Scroll>

            {error() ? <Text class={`px-5 pb-2 ${uiType("xs")} text-destructive`}>{error()}</Text> : null}

            <View testID="create-import-footer" class="shrink-0 flex-row items-center justify-between gap-2 border-t-[0.5px] border-hairline px-4 py-3">
              <BaseButton
                testID="persona-import-create-by-hand"
                onPress={() => chooseBlank("")}
                class={`${uiHeight(30)} flex-row items-center gap-1.5 rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Icon name="plus" size={12} tone="muted-foreground" />
                <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Start blank", "从零开始")}</Text>
              </BaseButton>
              <View class="shrink-0 flex-row items-center gap-2">
                <Button size="md" variant="ghost" testID="create-cancel" label={tr("Cancel", "取消")} onPress={close} />
                <BaseButton
                  testID="persona-import-submit"
                  disabled={!primaryEnabled()}
                  onPress={submit}
                  class={`${uiHeight(32)} shrink-0 flex-row items-center justify-center rounded-full bg-primary px-4 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-primary/90 active:bg-primary/80 disabled:opacity-40`}
                >
                  <Text class={`${uiType("sm")} font-medium text-primary-foreground`}>
                    {selectedImportBots().length > 0
                      ? tf("Import {count}", "导入 {count} 个", { count: selectedImportBots().length })
                      : tr("Import", "导入")}
                  </Text>
                </BaseButton>
              </View>
            </View>
          </View>
        </If>
      </View>
    </FloatingLayer>
  );
}
