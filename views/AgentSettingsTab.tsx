import { batch, cleanup, computed, effect, Overlay, platform, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { MouseEvent, PressEvent, ViewRef } from "nsh";
import { Button as BaseButton, Popover } from "nsh/base";
import { runsSummary, standing, triggersForPersona } from "../lib/automation";
import { basename } from "../lib/format";
import { thinkingText, tr, tf } from "../lib/i18n";
import { paneTopInset, TITLE_BAR_HEIGHT, titleBarArea, titleBarRightPadding } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import type { CoatId } from "../mascot/geometry";
import { daemonSessionHasLiveWork, type DaemonSession } from "../pi/daemon";
import type { ThinkingLevel } from "../pi/protocol";
import {
  activePersonaSession,
  availableAgents,
  cachedModelConfigsForAgent,
  cachedModelsForAgent,
  cachedThinkingLevelsForAgent,
  closePersonaInspector,
  daemonSessionTitle,
  descendantSessionsOf,
  openAutomationsStage,
  personalAgents,
  personaCoatOf,
  projectCwdOf,
  renamePersonalAgent,
  resetPersonalAgentAvatar,
  setPersonalAgentAvatar,
  setPersonalAgentCoat,
  toast,
} from "../store/app";
import { backend } from "../store/backend";
import { storedPersonaAgentChoice } from "../store/prefs";
import { openSplit } from "../store/split";
import { openDaemonSessionTab } from "../store/tabs";
import {
  automations,
  automationsPaused,
  automationsReady,
  loadAutomations,
  openAutomationDetail,
  setAutomationEnabled,
} from "../store/triggers";
import { AgentLogo } from "../ui/AgentLogo";
import { IconButton } from "../ui/Button";
import { Segmented, Switch, TextField } from "../ui/Controls";
import { DotMatrixSpinner } from "../ui/DotMatrixSpinner";
import { EffortFader } from "../ui/EffortFader";
import { Icon } from "../ui/Icon";
import { tip } from "../ui/Tip";
import { popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FOCUS_RING, POPUP, PRESS, PRESS_SCALE, SETTING_CARD_SURFACE } from "../ui/styles";
import { ChannelSettingsCard, channelUiForPreset } from "./ChannelRegistry";
import { uiHeight, uiMinHeight, uiType } from "../ui/typography";
import { dedupeModelLabel } from "./ModelPicker";
import { personaOf } from "./persona-meta";
import { PersonaAvatar } from "./PersonaAvatar";
import { PersonaAvatarChoices } from "./PersonaAvatarChoices";
import { confirmDeletePersonalAgent } from "./PersonaDelete";
import {
  configChoices,
  createPersonaRun,
  defaultPersonaEngineAdapter,
  PersonaRunPanel,
  pickInitialModel,
  reconcileThinkingLevel,
  thinkingLevelsForSelection,
  type PersonaEngineAdapter,
} from "./PersonaEnginePanel";

const editingInspectorCount = signal(0);
const SUB_SESSIONS_COLLAPSED_LIMIT = 6;

const isModPress = (e?: { modifiers?: { platform?: boolean; control?: boolean } }) =>
  Boolean(platform.os === "macos" ? e?.modifiers?.platform : e?.modifiers?.control);

/** Orders a Super Agent's sub-sessions with live work first, then most recently active. */
export function sortPersonaSubSessions(sessions: readonly DaemonSession[]): DaemonSession[] {
  return [...sessions].sort((a, b) => {
    const aLive = daemonSessionHasLiveWork(a) ? 0 : 1;
    const bLive = daemonSessionHasLiveWork(b) ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    const aTime = a.lastActive || a.createdAt || 0;
    const bTime = b.lastActive || b.createdAt || 0;
    if (aTime !== bTime) return bTime - aTime;
    const aCreated = a.createdAt || 0;
    const bCreated = b.createdAt || 0;
    if (aCreated !== bCreated) return bCreated - aCreated;
    return a.id.localeCompare(b.id);
  });
}

/** True while any active Super Agent right inspector is inline-renaming its name. */
export const isAgentInspectorEditing = () => editingInspectorCount() > 0;
export let channelCard: ((id: string, channel: string) => ViewRef | undefined) | undefined;

function sameConfigOptions(
  a: readonly { value: string; label: string }[],
  b: readonly { value: string; label: string }[],
): boolean {
  return a.length === b.length && a.every((item, i) => item.value === b[i]!.value && item.label === b[i]!.label);
}

/** Compact full-width dropdown fallback when an inspector control has > 4 options. */
function CompactInspectorSelect<T extends string>(props: {
  value: T;
  options: readonly { value: T; label: string; detail?: string }[];
  onChange: (value: T) => void;
  label: string;
  resetTick: () => number;
  testID?: string;
  optionTestID?: (value: T) => string;
}) {
  const open = signal(false);
  effect(() => {
    void props.resetTick();
    open.set(false);
  });
  const current = () => props.options.find((opt) => opt.value === props.value) ?? props.options[0];
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => open.set(event.open)}
      placement="bottom"
      align="end"
      offset={6}
      margin={12}
      closeOnEscape
      closeOnPressOutside
      popupClass={`w-[256px] p-1 ${POPUP}`}
      popupStyle={popupStyle("bottom", "end")}
      popupStartingStyle={popupHiddenStyle("bottom", "end")}
      popupEndingStyle={popupLeavingStyle("bottom", "end")}
      trigger={
        <BaseButton
          testID={props.testID}
          accessibilityLabel={`${props.label}: ${current()?.label ?? ""}`}
          class={`${uiHeight(30)} w-full flex-row items-center justify-between gap-2 rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/80 px-2.5 dark:bg-sunken/65 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
        >
          <Text class="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground">{current()?.label ?? ""}</Text>
          <Icon name="chevronDown" size={12} tone="muted-foreground" />
        </BaseButton>
      }
    >
      <Scroll class="max-h-64">
        {props.options.map((opt) => {
          const selected = () => props.value === opt.value;
          return (
            <BaseButton
              testID={props.optionTestID?.(opt.value)}
              role="radio"
              selected={selected()}
              accessibilityLabel={opt.label}
              onPress={() => {
                props.onChange(opt.value);
                open.set(false);
              }}
              class={`${uiMinHeight(30)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
            >
              <View class="min-w-0 flex-1">
                <Text class={`truncate text-[12px] ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{opt.label}</Text>
                {opt.detail ? <Text class="truncate text-[11px] text-subtle">{opt.detail}</Text> : null}
              </View>
              <View class="w-4 shrink-0 items-center">{selected() ? <Icon name="check" size={13} tone="brand-text" /> : null}</View>
            </BaseButton>
          );
        })}
      </Scroll>
    </Popover>
  );
}

/**
 * Super Agent right inspector body (308px outer · 256px inner card width).
 * Shared by the primary docked/overlay inspector and split-pane overlay inspector.
 */
export function AgentSettingsTab(props: {
  personaId: () => string;
  active?: () => boolean;
  /** Split-pane engine adapter override; defaults to the primary conversation's adapter. */
  engineAdapter?: PersonaEngineAdapter;
  onClose?: () => void;
  onOpenPersonaRules?: () => void;
  onDeleted?: () => void;
}) {
  const name = signal("");
  const editing = signal(false);
  const renaming = signal(false);
  const avatarHovered = signal(false);
  const avatarPopoverOpen = signal(false);
  const enginePopoverOpen = signal(false);
  const sessionsExpanded = signal(false);
  const resetTick = signal(0);

  const isActive = () => props.active?.() ?? true;
  const info = () => personaOf(props.personaId());
  let card: ViewRef | undefined;
  effect(() => {
    if (!isActive()) return;
    const target = (id: string, channel: string) =>
      isActive() && props.personaId() === id && channelUiForPreset(info().presetId)?.type === channel ? card : undefined;
    channelCard = target;
    cleanup(() => { if (channelCard === target) channelCard = undefined; });
  });
  const personaTriggers = () => triggersForPersona(automations(), props.personaId());

  effect(() => {
    if (isActive() && !automationsReady()) void loadAutomations();
  });

  const session = () => {
    const id = props.personaId() || "default";
    const listed = personalAgents().find((persona) => (persona.personaId ?? "default") === id);
    if (listed) return listed;
    const active = activePersonaSession();
    return (active?.personaId ?? "default") === id ? active : undefined;
  };
  const title = () => session()?.title || info().name;
  const coat = () => personaCoatOf(session() ?? { personaId: props.personaId() });
  const deletable = () => (props.personaId() || "default") !== "default" && Boolean(session()?.id);

  const personaSessions = computed(() => {
    const rootId = session()?.id;
    if (!rootId) return [];
    const children = descendantSessionsOf(rootId, true).filter((item) => !item.persona);
    return sortPersonaSubSessions(children);
  });
  const liveSessionCount = computed(() => personaSessions().filter((item) => daemonSessionHasLiveWork(item)).length);
  const hasWorkingSession = computed(() => personaSessions().some((item) => item.status === "working" || item.stopping === true));
  const visibleSessions = computed(() => {
    const all = personaSessions();
    return sessionsExpanded() || all.length <= SUB_SESSIONS_COLLAPSED_LIMIT
      ? all
      : all.slice(0, SUB_SESSIONS_COLLAPSED_LIMIT);
  });

  const dismissInspector = () => {
    if (props.onClose) props.onClose();
    else closePersonaInspector();
  };

  const openSubSession = (child: DaemonSession, newTab: boolean) => {
    batch(() => {
      dismissInspector();
      openDaemonSessionTab(child.id, { newTab });
    });
  };

  const openSubSessionInSplit = (child: DaemonSession) => {
    batch(() => {
      dismissInspector();
      openSplit(
        {
          kind: "chat",
          ref: child.file ?? `daemon:${child.id}`,
          daemonId: child.id,
          file: child.file,
          cwd: child.cwd,
          agentId: child.agentId,
          title: daemonSessionTitle(child),
        },
        "right",
      );
    });
  };

  const adapter = props.engineAdapter ?? defaultPersonaEngineAdapter();
  const run = createPersonaRun({
    adapter,
    active: () => isActive() && enginePopoverOpen(),
    onClose: () => enginePopoverOpen.set(false),
  });

  const activeEngineId = () => adapter.activeAgentId();
  const activeEngine = () => availableAgents().find((agent) => agent.id === activeEngineId());
  const activeEngineName = () => activeEngine()?.name ?? activeEngineId();
  const activeModels = () => {
    const live = adapter.models?.() ?? [];
    return live.length > 0 ? live : cachedModelsForAgent(activeEngineId());
  };
  const activeModel = () =>
    adapter.currentModel?.() ??
    pickInitialModel(activeModels(), storedPersonaAgentChoice(props.personaId() || "default", activeEngineId())?.model);
  const currentModelLabel = () => {
    const model = activeModel();
    if (!model || model.provider === "unknown" || (model.id === "default" && !model.name)) {
      return tr("Default model", "默认模型");
    }
    const label = dedupeModelLabel(model.name || model.id, activeEngineName());
    return label || tr("Default model", "默认模型");
  };
  const activeLevelsCache = () => {
    const live = adapter.thinkingLevels?.() ?? [];
    return live.length > 0 ? live : cachedThinkingLevelsForAgent(activeEngineId());
  };
  const activeThinkingLevels = () => thinkingLevelsForSelection(activeEngine(), activeModel(), activeLevelsCache());
  const thinkingPreview = signal<ThinkingLevel | undefined>(undefined);
  const currentThinking = (): ThinkingLevel | undefined => {
    const levels = activeThinkingLevels();
    const raw = adapter.currentThinkingLevel?.();
    if (raw && levels.includes(raw)) return raw;
    return reconcileThinkingLevel(
      raw,
      levels,
      storedPersonaAgentChoice(props.personaId() || "default", activeEngineId())?.thinkingLevel,
    );
  };
  const displayedThinking = () => thinkingPreview() ?? currentThinking() ?? activeThinkingLevels()[0];
  const displayedThinkingInfo = () => (displayedThinking() ? thinkingText(displayedThinking()!) : undefined);
  const visibleModelConfigs = computed(() => {
    const live = adapter.modelConfigs?.() ?? [];
    const list = live.length > 0 ? live : cachedModelConfigsForAgent(activeEngineId());
    return list.filter((cfg) => configChoices(cfg).length >= 2);
  });
  const activeSelectedConfigs = () => adapter.selectedConfigs?.() ?? {};

  const normalizedName = () => name().replace(/\s+/g, " ").trim();
  const commitName = () => {
    const current = session();
    const next = normalizedName();
    if (!current?.id || !next || next === current.title || renaming()) return;
    renaming.set(true);
    void renamePersonalAgent(current.id, next).finally(() => renaming.set(false));
  };

  const startEditing = () => {
    name.set(title());
    editing.set(true);
  };

  const finishEditing = () => {
    commitName();
    editing.set(false);
  };

  const cancelEditing = () => {
    batch(() => {
      name.set(title());
      editing.set(false);
    });
  };

  let registeredEditing = false;
  effect(() => {
    const activeEdit = isActive() && editing();
    untracked(() => {
      if (activeEdit === registeredEditing) return;
      registeredEditing = activeEdit;
      editingInspectorCount.update((n) => Math.max(0, n + (activeEdit ? 1 : -1)));
    });
  });
  cleanup(() => {
    if (registeredEditing) {
      registeredEditing = false;
      editingInspectorCount.update((n) => Math.max(0, n - 1));
    }
  });

  let wasActive = false;
  let seededFor: string | undefined;
  effect(() => {
    const active = isActive();
    const key = session()?.id ?? props.personaId();
    untracked(() => {
      if (!active) {
        if (wasActive && editing()) commitName();
        editing.set(false);
        avatarPopoverOpen.set(false);
        enginePopoverOpen.set(false);
        sessionsExpanded.set(false);
        thinkingPreview.set(undefined);
        resetTick.update((n) => n + 1);
        wasActive = false;
        seededFor = undefined;
        return;
      }
      if (!wasActive || seededFor !== key) {
        // Switching to another Super Agent resets the rename draft and collapses open popovers in place.
        name.set(title());
        editing.set(false);
        avatarPopoverOpen.set(false);
        enginePopoverOpen.set(false);
        sessionsExpanded.set(false);
        thinkingPreview.set(undefined);
        resetTick.update((n) => n + 1);
        seededFor = key;
      }
      wasActive = true;
    });
  });
  cleanup(() => {
    if (untracked(editing)) commitName();
  });

  const chooseAvatar = async () => {
    const id = session()?.id;
    if (!id) return;
    const pickImage = backend().pickImage;
    const pickFile = backend().pickFile;
    if (!pickImage && !pickFile) {
      toast("warning", tr("No image picker is available on this system.", "此系统没有可用的图片选择器。"));
      return;
    }
    try {
      const picked = pickImage
        ? await pickImage(tr("Choose avatar", "选择头像"))
        : await pickFile!(tr("Choose avatar", "选择头像"), ["png", "jpg", "jpeg", "webp", "gif"]);
      if (picked) {
        await setPersonalAgentAvatar(id, picked);
        avatarPopoverOpen.set(false);
      }
    } catch {
      toast("warning", tr("No image picker is available on this system.", "此系统没有可用的图片选择器。"));
    }
  };

  const chooseCoat = async (next: CoatId) => {
    const current = session();
    if (!current?.id) return;
    if (current.avatar && !(await resetPersonalAgentAvatar(current.id))) return;
    if (current.coat || coat() !== next) await setPersonalAgentCoat(current.id, next);
  };

  const removePersona = async () => {
    const current = session();
    if (!current?.id) return;
    const deleted = await confirmDeletePersonalAgent(current.id, current.title || title());
    if (deleted) props.onDeleted?.();
  };

  const showEditBadge = () => avatarHovered() || editing() || avatarPopoverOpen();
  const rightCaptions = () => (platform.desktop ? titleBarArea().right : 0);
  const compactRightChrome = () => rightCaptions() > 0;
  const headerHeight = () => (platform.desktop ? effectiveTitleBarBottom() : 44);
  const headerPaddingTop = () => (platform.desktop ? paneTopInset() : 0);
  const headerPaddingBottom = () => (platform.desktop ? Math.max(0, effectiveTitleBarBottom() - TITLE_BAR_HEIGHT - paneTopInset()) : 0);

  return (
    <View testID="persona-inspector" class="min-h-0 flex-1 flex-col">
      <If when={isActive() && editing()}>
        <Overlay onCancel={cancelEditing} class="pointer-events-none" />
      </If>
      {/* Top chrome row: symmetric × / Edit on macOS & SSD, left-clustered × + Edit clearing native − □ × on Win11 & Linux CSD right, aligned to stripLine (29pt). */}
      <View
        testID="persona-inspector-header"
        desktop={{ windowDrag: true }}
        class={`shrink-0 flex-row items-center ${compactRightChrome() ? "justify-start gap-2" : "justify-between"}`}
        style={{
          height: headerHeight(),
          paddingTop: headerPaddingTop(),
          paddingBottom: headerPaddingBottom(),
          paddingLeft: 12,
          paddingRight: compactRightChrome() ? titleBarRightPadding(rightCaptions(), 8) : 12,
        }}
      >
        <View desktop={{ windowDrag: false }} class="shrink-0">
          <BaseButton
            testID="persona-inspector-close"
            accessibilityLabel={tr("Close", "关闭")}
            tooltip={platform.desktop ? tip(tr("Close", "关闭"), "escape", "bottom") : undefined}
            onPress={() => props.onClose?.()}
            class={`size-[30px] items-center justify-center rounded-full border-[0.5px] border-hairline bg-card/85 shadow-sidebar-row dark:bg-card/80 dark:shadow-none ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-card`}
          >
            <Icon name="x" size={14} tone="muted-foreground" />
          </BaseButton>
        </View>
        <View desktop={{ windowDrag: false }} class="min-w-0 shrink">
          <BaseButton
            testID="agent-settings-edit-toggle"
            accessibilityLabel={editing() ? tr("Done", "完成") : tr("Edit", "编辑")}
            onPress={() => {
              if (editing()) finishEditing();
              else startEditing();
            }}
            class={`h-[30px] max-w-full items-center justify-center rounded-full border-[0.5px] border-hairline bg-card/85 px-3 shadow-sidebar-row dark:bg-card/80 dark:shadow-none ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-card`}
          >
            <Text class="truncate text-[13px] font-medium text-foreground">
              {editing() ? tr("Done", "完成") : tr("Edit", "编辑")}
            </Text>
          </BaseButton>
        </View>
      </View>

      <Scroll testID="agent-settings-scroll" class="min-h-0 flex-1" contentClass="w-full">
        <View testID="agent-settings-tab" class="w-full gap-3.5 px-3 pb-8 pt-1.5">
          {/* Living Identity Hero */}
          <View testID="agent-settings-identity" class="items-center px-1 pb-1 pt-0.5">
            <Popover
              open={avatarPopoverOpen()}
              onOpenChange={(event) => avatarPopoverOpen.set(event.open)}
              placement="bottom"
              align="center"
              offset={8}
              margin={12}
              closeOnEscape
              closeOnPressOutside
              popupClass={`overflow-hidden ${POPUP}`}
              popupStyle={popupStyle("bottom", "center")}
              popupStartingStyle={popupHiddenStyle("bottom", "center")}
              popupEndingStyle={popupLeavingStyle("bottom", "center")}
              trigger={
                <BaseButton
                  testID="agent-settings-avatar"
                  accessibilityLabel={tr("Choose avatar", "选择头像")}
                  onMouseEnter={() => avatarHovered.set(true)}
                  onMouseLeave={() => avatarHovered.set(false)}
                  class={`relative size-[76px] items-center justify-center rounded-full border-[0.5px] border-hairline bg-card shadow-raised ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
                >
                  <View class="size-full items-center justify-center overflow-hidden rounded-full">
                    <PersonaAvatar
                      avatar={() => info().avatar}
                      coat={() => info().coat}
                      mood={avatarHovered() || editing() ? "happy" : "idle"}
                      size={info().avatar ? 76 : 58}
                    />
                  </View>
                  <View
                    testID="agent-settings-avatar-badge"
                    class="pointer-events-none absolute -bottom-0.5 -right-0.5 size-[22px] items-center justify-center rounded-full border-[0.5px] border-hairline bg-card shadow-sm transition-opacity duration-150 dark:shadow-none"
                    style={{ opacity: showEditBadge() ? 1 : 0 }}
                  >
                    <Icon name="pencil" size={11} tone="muted-foreground" />
                  </View>
                </BaseButton>
              }
            >
              <PersonaAvatarChoices
                frameless
                tile="sm"
                testID="agent-settings-coat-picker"
                coatTestID={(id) => `agent-settings-coat-${id}`}
                imageTestID="agent-settings-avatar-choose-image"
                coat={coat}
                image={() => session()?.avatar}
                onChooseCoat={(id) => void chooseCoat(id)}
                onChooseImage={() => void chooseAvatar()}
              />
            </Popover>

            <View class="mt-2.5 w-full items-center">
              <If
                when={editing()}
                else={
                  <BaseButton
                    testID="agent-settings-name-button"
                    accessibilityLabel={tf("Edit {name}", "编辑 {name}", { name: title() })}
                    onPress={startEditing}
                    class={`max-w-full rounded-lg px-2 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-foreground/5`}
                  >
                    <Text testID="agent-settings-name" class="max-w-full truncate text-center text-[18px] font-semibold text-foreground">
                      {title()}
                    </Text>
                  </BaseButton>
                }
              >
                <TextField
                  testID="agent-settings-name-input"
                  autoFocus
                  value={name()}
                  onChange={(value) => name.set(value)}
                  onSubmit={finishEditing}
                  onBlur={() => {
                    if (untracked(editing)) commitName();
                  }}
                  placeholder={tr("Name", "名称")}
                  label={tr("Super Agent name", "Super Agent 名称")}
                  class="w-full max-w-[232px]"
                  inputClass="text-center font-semibold"
                />
              </If>
            </View>

            <If when={Boolean(session()?.description?.trim())}>
              <Text
                testID="agent-settings-description"
                class="mt-1 line-clamp-2 px-3 text-center text-[12px] leading-relaxed text-muted-foreground"
              >
                {session()?.description?.trim() ?? ""}
              </Text>
            </If>
          </View>

          {/* Card 1 · Engine & Model */}
          <View testID="agent-settings-engine" class={`px-3.5 py-3 ${SETTING_CARD_SURFACE}`}>
            <View class="gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[13px] font-medium text-foreground">{tr("Model", "模型")}</Text>
                <Text class="truncate text-[11px] text-subtle">{activeEngineName()}</Text>
              </View>
              <Popover
                open={enginePopoverOpen()}
                onOpenChange={(event) => enginePopoverOpen.set(event.open)}
                placement="left"
                align="start"
                offset={10}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                popupClass={`overflow-hidden ${POPUP}`}
                popupStyle={popupStyle("left", "start")}
                popupStartingStyle={popupHiddenStyle("left", "start")}
                popupEndingStyle={popupLeavingStyle("left", "start")}
                trigger={
                  <BaseButton
                    testID="agent-settings-engine-trigger"
                    accessibilityLabel={`${tr("Engine & Model", "运行引擎与模型")}: ${activeEngineName()} · ${currentModelLabel()}`}
                    class={`${uiHeight(32)} w-full flex-row items-center gap-2 rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/80 px-2.5 dark:bg-sunken/65 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
                  >
                    <AgentLogo id={activeEngineId()} size={14} />
                    <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{currentModelLabel()}</Text>
                    <Icon name="chevronDown" size={12} tone="muted-foreground" />
                  </BaseButton>
                }
              >
                <PersonaRunPanel
                  testIDPrefix="agent-settings-run"
                  adapter={adapter}
                  run={run}
                  headerMode="tabs"
                  active={() => isActive() && enginePopoverOpen()}
                  onClose={() => enginePopoverOpen.set(false)}
                  panelWidth={() => Math.min(run.agents().length >= 2 ? 420 : 348, Math.max(280, windowSize().width - 332))}
                />
              </Popover>
            </View>

            <If when={activeThinkingLevels().length > 1}>
              <>
                <View class="my-3 h-[0.5px] bg-border/80" />
                <View class="gap-2">
                  <View
                    class="flex-row items-center justify-between gap-2"
                    tooltip={
                      displayedThinkingInfo()?.hint
                        ? tip(`${displayedThinkingInfo()!.label} · ${displayedThinkingInfo()!.hint}`, undefined, "top")
                        : undefined
                    }
                  >
                    <Text class="text-[13px] font-medium text-muted-foreground">{tr("Reasoning", "思考深度")}</Text>
                    <Text testID="agent-settings-thinking-value" class="truncate text-[13px] font-medium text-foreground">
                      {displayedThinkingInfo()?.label ?? ""}
                    </Text>
                  </View>
                  <EffortFader
                    orientation="horizontal"
                    levels={activeThinkingLevels}
                    value={currentThinking}
                    onSelect={(level) => void adapter.chooseThinkingLevel(level)}
                    onPreviewChange={(level) => thinkingPreview.set(level)}
                    testIDPrefix="agent-settings-thinking"
                  />
                </View>
              </>
            </If>

            <Each of={visibleModelConfigs()} key={(cfg) => cfg.id}>
              {(cfg) => {
                const choices = computed(() => configChoices(cfg()));
                const options = computed(
                  () => choices().map((choice) => ({ value: String(choice.value), label: choice.name })),
                  { equals: sameConfigOptions },
                );
                const currentVal = () => {
                  const list = choices();
                  const item = cfg();
                  const raw = activeSelectedConfigs()[item.id] ?? item.currentValue;
                  return list.some((choice) => choice.value === raw) ? raw : list[0]!.value;
                };
                const onSelect = (value: string) => {
                  const matched = choices().find((choice) => String(choice.value) === value);
                  if (matched) void adapter.chooseModelConfig(cfg().id, matched.value);
                };
                return (
                  <View>
                    <View class="my-3 h-[0.5px] bg-border/80" />
                    <View class="gap-2">
                      <Text class="text-[13px] font-medium text-foreground">{cfg().name}</Text>
                      <If
                        when={choices().length <= 4}
                        else={
                          <CompactInspectorSelect<string>
                            testID={`agent-settings-config-${cfg().id}`}
                            optionTestID={(value) => `agent-settings-config-${cfg().id}-${value}`}
                            label={cfg().name}
                            value={String(currentVal())}
                            options={options()}
                            resetTick={resetTick}
                            onChange={onSelect}
                          />
                        }
                      >
                        <Segmented<string>
                          compact
                          fullWidth
                          testID={`agent-settings-config-${cfg().id}`}
                          optionTestID={(value) => `agent-settings-config-${cfg().id}-${value}`}
                          label={cfg().name}
                          value={String(currentVal())}
                          options={options()}
                          onChange={onSelect}
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>

          {/* Card 2 · Persona & Rules */}
          <If when={Boolean(props.onOpenPersonaRules)}>
            <BaseButton
              testID="agent-settings-persona-rules"
              accessibilityLabel={tr("Persona & Rules", "人设与规则")}
              onPress={() => props.onOpenPersonaRules?.()}
              class={`w-full flex-row items-center gap-2.5 px-3.5 py-3 ${SETTING_CARD_SURFACE} ${PRESS} ${FOCUS_RING} hover:bg-accent/40`}
            >
              <Icon name="fileText" size={15} tone="muted-foreground" />
              <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{tr("Persona & Rules", "人设与规则")}</Text>
              <Text class="shrink-0 font-mono text-[11px] text-subtle">PERSONA.md</Text>
              <Icon name="chevronRight" size={12} tone="subtle" />
            </BaseButton>
          </If>

          {/* Card 3 · Watching (only when this persona owns automations) */}
          <If when={personaTriggers().length > 0}>
            <View testID="agent-settings-watching" class="gap-1.5">
              <View class="flex-row items-center justify-between gap-2 px-1.5">
                <Text class="text-[12px] font-medium text-muted-foreground" role="header">
                  {tr("Watching", "正在值守")}
                </Text>
                <BaseButton
                  testID="agent-settings-watching-all"
                  accessibilityLabel={tr("All automations", "全部自动化")}
                  onPress={() => {
                    closePersonaInspector();
                    openAutomationsStage({ filterPersonaId: props.personaId() });
                  }}
                  class={`flex-row items-center gap-0.5 rounded px-1 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Text class="text-[11px] text-subtle">{tr("All", "全部")}</Text>
                  <Icon name="chevronRight" size={10} tone="subtle" />
                </BaseButton>
              </View>
              <View class={`px-3.5 ${SETTING_CARD_SURFACE}`}>
                <Each of={personaTriggers()} key={(trigger) => trigger.id}>
                  {(trigger, index) => {
                    const t = () => trigger();
                    const state = () => standing(t(), automationsPaused());
                    const off = () => state() === "paused" || state() === "completed";
                    return (
                      <View>
                        <If when={index() > 0}>
                          <View class="h-[0.5px] bg-border/80" />
                        </If>
                        <View testID={`agent-settings-watching-row-${t().id}`} class="flex-row items-center gap-2.5 py-2.5">
                          <BaseButton
                            testID={`agent-settings-watching-open-${t().id}`}
                            accessibilityLabel={t().name}
                            onPress={() => {
                              closePersonaInspector();
                              openAutomationDetail(t().id);
                            }}
                            class={`-mx-1.5 min-w-0 flex-1 flex-col gap-0.5 rounded-lg corner-squircle px-1.5 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/60`}
                          >
                            <Text class={`truncate text-[13px] font-medium ${off() ? "text-muted-foreground" : "text-foreground"}`}>
                              {t().name}
                            </Text>
                            <Text class={`truncate text-[11px] ${state() === "error" || state() === "stopped" ? "text-destructive" : "text-subtle"}`}>
                              {state() === "paused"
                                ? t().enabled
                                  ? tr("Paused (all)", "已暂停（全局）")
                                  : tr("Paused", "已暂停")
                                : state() === "completed"
                                  ? tr("Completed", "已完成")
                                  : runsSummary(t(), backend().home())}
                            </Text>
                          </BaseButton>
                          <Switch
                            testID={`agent-settings-watching-switch-${t().id}`}
                            checked={t().enabled}
                            onChange={(on) => void setAutomationEnabled(t().id, on)}
                            label={tf("Enable {name}", "启用 {name}", { name: t().name })}
                          />
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>

          {/* Card 3.5 · Sub-sessions (only when this persona owns non-persona coding sessions) */}
          <If when={personaSessions().length > 0}>
            <View testID="agent-settings-sessions" class="gap-1.5">
              <View class="flex-row items-center justify-between gap-2 px-1.5">
                <Text class="text-[12px] font-medium text-muted-foreground" role="header">
                  {tr("Sub-sessions", "子会话")}
                </Text>
                <Text
                  testID="agent-settings-sessions-count"
                  class={`text-[11px] ${
                    liveSessionCount() > 0
                      ? hasWorkingSession()
                        ? "font-medium text-brand-text"
                        : "font-medium text-warning"
                      : "text-subtle"
                  }`}
                >
                  {liveSessionCount() > 0
                    ? tf("{count} running", "{count} 个运行中", { count: liveSessionCount() })
                    : String(personaSessions().length)}
                </Text>
              </View>
              <View class={`px-3.5 ${SETTING_CARD_SURFACE}`}>
                <Each of={visibleSessions()} key={(item) => item.id}>
                  {(item, index) => {
                    const s = () => item();
                    const working = () => s().status === "working" || s().stopping === true;
                    const blocked = () => s().status === "blocked" && !s().stopping;
                    const failed = () => s().status === "failed";
                    const interrupted = () => s().status === "interrupted";
                    const sessionTitle = () => daemonSessionTitle(s());
                    const statusText = () => {
                      if (working()) return tr("Running", "运行中");
                      if (blocked()) return tr("Waiting for confirmation", "等待确认");
                      if (failed()) return tr("Failed", "失败");
                      if (interrupted()) return tr("Interrupted", "已中断");
                      return tr("Completed", "已完成");
                    };
                    const workspaceName = () => {
                      const cwd = projectCwdOf(s().cwd, s());
                      if (!cwd) return "";
                      const folder = basename(cwd);
                      return folder && folder !== "/" ? folder : "";
                    };
                    const subtitle = () => {
                      const folder = workspaceName();
                      return folder ? `${statusText()} · ${folder}` : statusText();
                    };
                    const dotClass = () => {
                      if (working()) return "bg-brand";
                      if (blocked()) return "bg-warning";
                      if (failed()) return "bg-destructive";
                      return "bg-subtle/60";
                    };
                    const subtitleToneClass = () => {
                      if (blocked()) return "text-warning";
                      if (failed()) return "text-destructive";
                      return "text-muted-foreground";
                    };
                    return (
                      <View>
                        <If when={index() > 0}>
                          <View class="h-[0.5px] bg-border/80" />
                        </If>
                        <View testID={`agent-settings-session-row-${s().id}`} class="group flex-row items-center gap-1.5 py-2.5">
                          <View
                            role="button"
                            focusable
                            testID={`agent-settings-session-open-${s().id}`}
                            accessibilityLabel={`${sessionTitle()} · ${subtitle()}`}
                            onPress={(e: PressEvent) => openSubSession(s(), isModPress(e))}
                            onMouseUp={(e: MouseEvent) => {
                              if (e.button === "middle") openSubSession(s(), true);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") openSubSession(s(), false);
                            }}
                            class={`-ml-1.5 min-w-0 flex-1 flex-row items-center gap-2.5 rounded-lg corner-squircle px-1.5 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/60 active:bg-accent/80`}
                          >
                            <View class="relative size-[22px] shrink-0 items-center justify-center">
                              <AgentLogo id={s().agentId} size={16} />
                              <View
                                testID={`agent-settings-session-dot-${s().id}`}
                                class={`pointer-events-none absolute -bottom-0.5 -right-0.5 size-[7px] rounded-full border-[1.5px] border-card ${dotClass()}`}
                              />
                            </View>
                            <View class="min-w-0 flex-1 gap-0.5">
                              <Text class="truncate text-[13px] font-medium text-foreground">
                                {sessionTitle()}
                              </Text>
                              <View class="min-w-0 flex-row items-center gap-1.5">
                                <If when={working()}>
                                  <DotMatrixSpinner size={10} class="shrink-0" />
                                </If>
                                <Text class={`min-w-0 flex-1 truncate text-[11px] ${subtitleToneClass()}`}>
                                  {subtitle()}
                                </Text>
                              </View>
                            </View>
                          </View>
                          <If when={platform.desktop}>
                            <IconButton
                              testID={`agent-settings-session-split-${s().id}`}
                              icon="split"
                              size="sm"
                              tone="subtle"
                              label={tr("Open in Split", "在分屏中打开")}
                              tipPlacement="left"
                              onPress={() => openSubSessionInSplit(s())}
                              class="-mr-1 opacity-70 group-hover:opacity-100 hover:opacity-100"
                            />
                          </If>
                        </View>
                      </View>
                    );
                  }}
                </Each>
                <If when={personaSessions().length > SUB_SESSIONS_COLLAPSED_LIMIT}>
                  <View class="h-[0.5px] bg-border/80" />
                  <BaseButton
                    testID="agent-settings-sessions-toggle"
                    accessibilityLabel={
                      sessionsExpanded()
                        ? tr("Show less", "收起")
                        : tf("Show all ({count})", "展开全部 ({count})", { count: personaSessions().length })
                    }
                    onPress={() => sessionsExpanded.update((v) => !v)}
                    class={`-mx-1.5 my-1 flex-row items-center justify-center gap-1 rounded-lg corner-squircle px-1.5 py-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/60`}
                  >
                    <Text class="text-[12px] font-medium text-muted-foreground">
                      {sessionsExpanded()
                        ? tr("Show less", "收起")
                        : tf("Show all ({count})", "展开全部 ({count})", { count: personaSessions().length })}
                    </Text>
                    <Icon name={sessionsExpanded() ? "chevronUp" : "chevronDown"} size={11} tone="muted-foreground" />
                  </BaseButton>
                </If>
              </View>
            </View>
          </If>

          {/* Card 4 · External Channel (driven by preset channelType via ChannelRegistry) */}
          <If when={channelUiForPreset(info().presetId)}>
            <View ref={(node) => { card = node; }}>
              <ChannelSettingsCard presetId={() => info().presetId} personaId={props.personaId} active={isActive} />
            </View>
          </If>

          {/* Card 5 · Quiet Destructive Action (only for deletable personas) */}
          <If when={deletable()}>
            <View testID="agent-settings-danger" class={`overflow-hidden ${SETTING_CARD_SURFACE}`}>
              <BaseButton
                testID="agent-settings-delete"
                accessibilityLabel={tf("Delete {name}…", "删除 {name}…", { name: title() })}
                onPress={() => void removePersona()}
                class={`w-full flex-row items-center px-3.5 py-3 ${PRESS} ${FOCUS_RING} hover:bg-destructive/8 active:bg-destructive/12`}
              >
                <Text class="truncate text-[13px] font-medium text-destructive">
                  {tf("Delete {name}…", "删除 {name}…", { name: title() })}
                </Text>
              </BaseButton>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
