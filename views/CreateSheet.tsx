import { cleanup, computed, effect, keymap, Overlay, platform, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { thinkingText, tr, tf } from "../lib/i18n";
import { compactLayout, paneTopInset, titleBarArea } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import { visiblePersonaPresets, type PresetId, type PresetDefinition } from "../lib/persona-presets";
import type { CoatId } from "../mascot/geometry";
import type { PersonaPresetAdoptInput } from "../pi/daemon";
import {
  adoptPersonalAgentPreset,
  activeAgentId,
  availableAgents,
  cachedModelsForAgent,
  createGroupAction,
  createPersonalAgent,
  currentView,
  ensurePersonalAgent,
  hasProbedAgents,
  personalAgents,
  sendPersonalAgentPresetKickoff,
  setPersonalAgentAvatar,
  toast,
  wallpaper,
} from "../store/app";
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
import { sidebarOpen } from "../store/prefs";
import { revealGroupChat } from "../store/split";
import { openDaemonSessionTab } from "../store/tabs";
import { AgentLogo } from "../ui/AgentLogo";
import { Icon } from "../ui/Icon";
import { InkTag } from "../ui/InkTag";
import { LayerActive } from "../ui/motion";
import { StudioMat } from "../ui/StudioMat";
import { stageCanvasClass, stageCanvasStyle } from "../ui/StageSurface";
import { FOCUS_RING, PRESS, WALLPAPER_FROST } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { BotImportEmpty, BotImportList } from "./BotImportList";
import {
  backToBrowse,
  chooseBlank,
  choosePreset,
  closeCreate,
  createChips,
  createConfigSubView,
  createDraft,
  createQuery,
  createSheetIntent,
  createSheetOpen,
  createSheetView,
  removeChip,
  showImport,
  toggleChip,
} from "./create-sheet";
import { autoGroupName, filterOptions, MAX_GROUP_MEMBERS, primaryAction, type CreateRow } from "./create-sheet-model";
import { GroupAvatar, type GroupMemberRef } from "./GroupAvatar";
import { dedupeModelLabel } from "./ModelPicker";
import { PersonaAvatar } from "./PersonaAvatar";
import { PersonaForm, type PersonaFormValue } from "./PersonaForm";
import { PresetConfig, type PresetPlan } from "./PresetConfig";

/** One list row: the blank start, a preset, or an existing Super Agent. */
interface Row extends CreateRow {
  kind: "blank" | "preset" | "agent";
  presetId?: PresetId;
  personaId?: string;
  coat?: CoatId;
  avatar?: string;
}

const PREVIEW_W = 300;
const STAGE_FROST = { backdropFilter: "blur(36px) saturate(160%)" } as const;
const BLANK_SATELLITE_COATS: CoatId[] = ["shiba", "black", "border", "calico"];

const caretColor = "text-foreground caret-brand";

/** The panel's own preview: who is on the line, or the draft as it is being typed. */
interface Preview {
  name: string;
  line: string;
  meta?: string;
  coat?: CoatId;
  avatar?: string;
  members?: GroupMemberRef[];
  presetId?: PresetId;
}

function agentRows(): Row[] {
  return personalAgents().map((agent) => {
    const personaId = agent.personaId ?? "default";
    return {
      id: personaId,
      kind: "agent" as const,
      name: agent.title,
      blurb: agent.description ?? "",
      personaId,
      ...(agent.coat ? { coat: agent.coat } : {}),
      ...(agent.avatar ? { avatar: agent.avatar } : {}),
    };
  });
}

function presetRows(): Row[] {
  return visiblePersonaPresets().map((preset) => ({
    id: preset.id,
    kind: "preset" as const,
    name: preset.shortName(),
    blurb: preset.blurb(),
    presetId: preset.id,
    coat: preset.preferredCoat,
  }));
}

function presetById(id: PresetId | undefined): PresetDefinition | undefined {
  return visiblePersonaPresets().find((preset) => preset.id === id);
}

function presetKindLabel(id: PresetId): string {
  switch (id) {
    case "repo-auditor":
      return tr("Code", "编码");
    case "github-steward":
      return "GitHub";
    case "tech-radar":
      return tr("Radar", "情报");
    case "docs-notes":
      return tr("Writing", "写作");
    case "wechat-companion":
      return tr("WeChat", "微信");
  }
}

/**
 * The one creation surface: a preview on the left and a `To:` line on the
 * right. Adding one Super Agent starts a chat, adding two makes a group, and a
 * preset or blank start opens a small form on the same surface.
 */
export function CreateSheet() {
  const state = createSheetView;
  const chips = createChips;
  const query = createQuery;
  const draft = createDraft;

  const focus = signal("blank");
  const groupName = signal("");
  const groupNameTouched = signal(false);
  const busy = signal(false);
  const error = signal("");
  const blankValue = signal<PersonaFormValue | undefined>(undefined);
  const presetPlan = signal<PresetPlan | undefined>(undefined);
  const presetting = computed(() => presetById(draft()?.presetId));

  const importSelection = signal<string[]>([]);
  const importing = signal(false);
  const rightPaneWidth = signal(0);

  const presets = computed(() => presetRows());
  const agents = computed(() => agentRows());
  const filtered = computed(() => filterOptions(query(), presets(), agents()));
  const selected = computed(() => {
    const byId = new Map(agents().map((row) => [row.personaId!, row] as const));
    return chips().map((id) => byId.get(id)).filter((row): row is Row => Boolean(row));
  });
  const selectedNames = computed(() => selected().map((row) => row.name));
  const groupTitle = () => (groupNameTouched() ? groupName() : autoGroupName(selectedNames()));
  const action = computed(() => primaryAction(chips()));

  const draftEngine = () => {
    const wanted = blankValue()?.agentId ?? activeAgentId();
    return availableAgents().find((agent) => agent.id === wanted) ?? availableAgents().find((agent) => agent.available === true && agent.enabled !== false);
  };

  const draftEngineSummary = () => {
    const agent = draftEngine();
    if (!agent) return tr("No engine available", "没有可用引擎");
    const value = blankValue();
    const parts = [agent.name];
    const ref = value?.model;
    const model = ref ? cachedModelsForAgent(agent.id).find((candidate) => candidate.provider === ref.provider && candidate.id === ref.id) : undefined;
    parts.push(ref ? (model ? dedupeModelLabel(model.name || model.id, agent.name) : ref.id) : tr("Default model", "默认模型"));
    if (value?.thinkingLevel) parts.push(thinkingText(value.thinkingLevel).label);
    return parts.join(" · ");
  };

  const typedName = () => query().trim();
  const typedRow = computed<Row | undefined>(() => {
    const name = typedName();
    if (!name) return undefined;
    const collision = [...presets(), ...agents()].some((row) => row.name.toLowerCase() === name.toLowerCase());
    return collision ? undefined : { id: "__typed", kind: "blank", name, blurb: tr("New Super Agent", "新建 Super Agent") };
  });

  const groupIntent = () => createSheetIntent() === "group";
  const startRow = computed<Row>(() =>
    typedRow() ?? { id: "blank", kind: "blank", name: tr("Blank Super Agent", "空白 Super Agent"), blurb: tr("Start from scratch", "从零开始") },
  );
  const creationRows = computed<Row[]>(() => (chips().length === 0 ? [startRow(), ...filtered().presets] : []));
  const visibleRows = computed(() => {
    const creations = creationRows();
    const agentList = filtered().agents;
    return groupIntent() ? [...agentList, ...creations] : [...creations, ...agentList];
  });
  const focusedRow = computed(() => {
    const list = visibleRows();
    return list.find((row) => row.id === focus()) ?? list[0];
  });

  const clampFocus = () => {
    const list = visibleRows();
    if (!list.some((row) => row.id === focus())) focus.set(list[0]?.id ?? "blank");
  };

  const step = (delta: number) => {
    const list = visibleRows();
    if (!list.length) return;
    const index = Math.max(0, list.findIndex((row) => row.id === focus()));
    const next = (index + delta + list.length) % list.length;
    focus.set(list[next]!.id);
  };

  const preview = computed<Preview>(() => {
    if (state() === "configure") {
      const preset = presetting();
      const value = blankValue();
      const name = (value?.name ?? draft()?.name ?? preset?.shortName() ?? "").trim();
      return {
        name: name || tr("Untitled", "未命名"),
        line: (value?.description ?? preset?.tagline() ?? "").trim() || tr("Pick a look and an engine.", "挑一个形象和引擎。"),
        coat: value?.coat ?? preset?.preferredCoat ?? "ginger",
        ...(value?.image ? { avatar: value.image } : {}),
        ...(preset ? { presetId: preset.id } : {}),
      };
    }
    if (chips().length >= 2) {
      return {
        name: groupTitle() || autoGroupName(selectedNames()),
        line: "",
        meta: tf("{count} members", "{count} 位成员", { count: chips().length }),
        members: selected().map((row) => ({ personaId: row.personaId!, coat: row.coat, avatar: row.avatar })),
      };
    }
    if (chips().length === 1) {
      const row = selected()[0];
      if (row) return { name: row.name, line: row.blurb, coat: row.coat, avatar: row.avatar };
    }
    const row = focusedRow();
    if (!row) {
      return { name: "", line: tr("Start blank or from a preset, or name a Super Agent you have.", "先从空白或预设开始，也可以直接点名已有的 Super Agent。") };
    }
    return {
      name: row.name,
      line: row.blurb,
      coat: row.coat,
      avatar: row.avatar,
      ...(row.kind === "preset" && row.presetId ? { presetId: row.presetId } : {}),
    };
  });


  // Desktop routing owns the stage's open lifetime: a direct `openCreateStage`
  // hydrates this sheet, while clicking any sidebar destination closes the sheet
  // state as the router leaves `create` (without overwriting the return target).
  effect(() => {
    if (!platform.desktop) return;
    const route = currentView();
    if (route.name === "create") {
      if (createSheetOpen()) return;
      createSheetIntent.set(route.intent);
      createChips.set(route.chips ? [...route.chips] : []);
      createQuery.set("");
      createConfigSubView.set("main");
      if (route.presetId) createDraft.set({ kind: "preset", presetId: route.presetId, name: "" });
      else if (route.view === "configure") createDraft.set({ kind: "blank", name: route.nameDraft ?? "" });
      else createDraft.set(undefined);
      createSheetView.set(route.view ?? (route.presetId || route.view === "configure" ? "configure" : "browse"));
      createSheetOpen.set(true);
      return;
    }
    if (createSheetOpen()) closeCreate();
  });

  const close = () => {
    closeCreate();
    busy.set(false);
    error.set("");
    blankValue.set(undefined);
    presetPlan.set(undefined);
    focus.set("blank");
    groupName.set("");
    groupNameTouched.set(false);
    importSelection.set([]);
    importing.set(false);
  };

  const back = () => {
    if (state() === "configure" && createConfigSubView() !== "main") {
      createConfigSubView.set("main");
      error.set("");
      return;
    }
    backToBrowse();
    error.set("");
    blankValue.set(undefined);
    presetPlan.set(undefined);
  };

  const escape = () => {
    if (state() === "browse") close();
    else back();
  };

  const open = (row: Row) => {
    error.set("");
    if (row.kind === "agent") {
      toggleMember(row);
      query.set("");
      clampFocus();
      return;
    }
    if (row.kind === "preset") choosePreset(row.presetId!);
    else chooseBlank(row.id === "__typed" ? row.name : "");
  };

  const startChat = async () => {
    const row = selected()[0];
    if (!row?.personaId) return;
    close();
    const id = await ensurePersonalAgent(row.personaId);
    if (id) openDaemonSessionTab(id);
  };

  const createGroup = async () => {
    if (busy() || chips().length < 2) return;
    const ids = chips();
    const name = groupTitle().trim() || autoGroupName(selectedNames());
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
        const name = value.name.trim();
        close();
        openDaemonSessionTab(id);
        toast("success", tf("Created {name}", "已创建「{name}」", { name }));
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
      void sendPersonalAgentPresetKickoff(result.session.id, result.kickoffPrompt).catch(() => {
        toast("warning", tr("The preset was created, but its first run could not start.", "预设已创建，但首次启动失败。"));
      });
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      busy.set(false);
    }
  };

  const submit = () => {
    if (state() === "import") {
      void runImport();
      return;
    }
    if (state() === "configure") {
      if (createConfigSubView() !== "main") {
        createConfigSubView.set("main");
        return;
      }
      if (draft()?.kind === "preset") void adoptPreset();
      else void createBlank();
      return;
    }
    if (action() === "chat") void startChat();
    else if (action() === "group") void createGroup();
    else {
      const row = focusedRow();
      if (row) open(row);
    }
  };

  const primaryLabel = () => {
    if (state() === "import") {
      const count = selectedImportBots().length;
      return count > 0 ? tf("Import {count}", "导入 {count} 个", { count }) : tr("Import", "导入");
    }
    if (state() === "configure") return createConfigSubView() === "main" ? tr("Create", "创建") : tr("Done", "完成");
    if (action() === "chat") return tr("Start chat", "开始聊天");
    if (action() === "group") return tr("Create group", "创建群聊");
    return tr("Continue", "继续");
  };
  const enginesProbed = () => hasProbedAgents();
  const hasUsableEngine = () => availableAgents().some((agent) => agent.available === true && agent.enabled !== false);
  const primaryEnabled = () => {
    if (busy()) return false;
    if (state() === "import") return !importing() && selectedImportBots().length > 0;
    if (state() === "configure") {
      if (createConfigSubView() !== "main") return true;
      if (!enginesProbed() || !hasUsableEngine()) return false;
      return draft()?.kind === "preset" ? Boolean(presetPlan()?.ready) : Boolean(blankValue()?.name.trim());
    }
    if (action() === "group") return Boolean(groupTitle().trim());
    return Boolean(focusedRow());
  };

  effect(() => {
    if (!createSheetOpen()) return;
    cleanup(keymap.bind("mod+enter", submit, { when: "always" }));
  });

  // The import view owns its scan: every arrival starts a fresh one and its own quiet defaults.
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

  const toggleMember = (row: Row) => {
    if (chips().length >= MAX_GROUP_MEMBERS && !chips().includes(row.personaId!)) return;
    toggleChip(row.personaId!);
    if (chips().length >= 2) {
      if (!groupNameTouched()) groupName.set(autoGroupName(selectedNames()));
    } else {
      groupNameTouched.set(false);
      groupName.set("");
    }
  };

  const selectedImportBots = () => {
    const chosen = new Set(importSelection());
    return unimportedBots().filter((bot) => chosen.has(bot.key));
  };

  const runImport = async () => {
    if (importing() || busy()) return;
    const chosen = selectedImportBots();
    if (!chosen.length) {
      back();
      return;
    }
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

  const onKeyDown = (e: { key: string }) => {
    const key = e.key.toLowerCase();
    if (state() === "browse") {
      if (key === "arrowdown") step(1);
      else if (key === "arrowup") step(-1);
      else if (key === "backspace" && !query() && chips().length > 0) {
        removeChip(chips()[chips().length - 1]!);
        if (chips().length < 2) {
          groupNameTouched.set(false);
          groupName.set("");
        }
      }
    }
  };

  const recipientField = () => (
    <View class="px-3 py-2">
      <View class="flex-row flex-wrap items-center gap-1" onKeyDown={onKeyDown}>
        <View class="items-center justify-center px-1">
          <Icon name={chips().length > 0 ? "agents" : "search"} size={14} tone="subtle" />
        </View>
        {chips().map((id) => {
          const row = agents().find((candidate) => candidate.personaId === id);
          if (!row) return null;
          return (
            <View testID={`create-chip-${id}`} class="flex-row items-center gap-1 rounded-full bg-accent py-0.5 pl-1 pr-1.5">
              <View class="size-[18px] overflow-hidden rounded-full">
                <PersonaAvatar avatar={row.avatar} coat={row.coat} size={18} still />
              </View>
              <Text class={`max-w-[140px] truncate ${uiType("xs")} text-foreground`}>{row.name}</Text>
              <BaseButton testID={`create-chip-remove-${id}`} onPress={() => toggleMember(row)} accessibilityLabel={tr("Remove", "移除")} class={`size-4 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
                <Icon name="x" size={9} tone="subtle" />
              </BaseButton>
            </View>
          );
        })}
        <Input
          testID="create-recipient-input"
          autoFocus
          value={query()}
          placeholder={
            chips().length
              ? tr("Add another", "再加一位…")
              : groupIntent()
                ? tr("Pick 2+ members to start a group…", "选择 2 位以上成员创建群聊…")
                : tr("Name or search", "输入名字，或搜索")
          }
          accessibilityLabel={tr("To", "参与者")}
          onChange={({ value }) => {
            query.set(value);
            focus.set("__first");
          }}
          onSubmit={() => {
            if (chips().length >= 1 && !query().trim()) {
              submit();
              return;
            }
            const row = focusedRow();
            if (row) open(row);
          }}
          autoCorrect={false}
          autoCapitalize="none"
          class={`min-w-24 flex-1 ${uiHeight(28)} px-1 ${uiType("sm")} ${caretColor} placeholder:text-subtle`}
        />
      </View>
    </View>
  );

  const groupNameRow = () => (
    <View testID="create-group-name-row" class="flex-row items-center gap-2 px-3 pb-2 pt-1">
      <Text class={`${uiType("xs")} shrink-0 text-subtle`}>{tr("Group name", "群聊名称")}</Text>
      <Input
        testID="create-group-name"
        value={groupTitle()}
        accessibilityLabel={tr("Group name", "群聊名称")}
        onChange={({ value }) => {
          groupNameTouched.set(true);
          groupName.set(value);
        }}
        onSubmit={() => void createGroup()}
        autoCorrect={false}
        autoCapitalize="none"
        class={`min-w-0 flex-1 ${uiHeight(26)} px-1 ${uiType("sm")} ${caretColor}`}
      />
    </View>
  );

  const rowLabel = (row: Row) => {
    const testID = row.kind === "preset" ? `create-option-preset-${row.presetId}` : row.kind === "agent" ? `create-option-agent-${row.personaId}` : "create-option-blank";
    const picked = () => row.kind === "agent" && chips().includes(row.personaId!);
    const maxed = () => chips().length >= MAX_GROUP_MEMBERS && !picked();
    const highlighted = () => focusedRow()?.id === row.id;
    return (
      <BaseButton
        testID={testID}
        disabled={maxed()}
        role="option"
        selected={highlighted()}
        accessibilityLabel={row.name}
        onPress={() => open(row)}
        onMouseEnter={() => focus.set(row.id)}
        class={`${uiHeight(36)} w-full shrink-0 flex-row items-center gap-2.5 rounded-lg px-2.5 ${PRESS} ${FOCUS_RING} ${highlighted() ? "bg-accent" : "hover:bg-accent"} disabled:opacity-40`}
      >
        <View class={`size-6 shrink-0 items-center justify-center overflow-hidden ${row.kind === "agent" ? "rounded-full" : "rounded-lg bg-sunken"}`}>
          {row.kind === "blank" ? (
            <Icon name="plus" size={13} tone="subtle" />
          ) : (
            <PersonaAvatar avatar={row.avatar} coat={row.coat} size={22} still />
          )}
        </View>
        <View class="min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden">
          <Text class={`max-w-[60%] shrink-0 truncate ${uiType("base")} font-medium text-foreground`}>{row.name}</Text>
          {row.blurb ? <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-muted-foreground`}>{row.blurb}</Text> : null}
        </View>
        <View class="shrink-0 items-center justify-center">
          {picked() ? <Icon name="check" size={13} tone="brand" /> : row.kind === "preset" && chips().length === 0 ? <Icon name="chevronRight" size={12} tone="subtle" /> : null}
        </View>
      </BaseButton>
    );
  };

  const browseList = () => {
    const showBlankGroup = chips().length === 0;
    const creationSection = () => (
      <>
        <If when={Boolean(typedRow())}>
          <Text class={`shrink-0 px-2.5 pb-1 pt-1.5 ${uiType("xs")} text-subtle`}>{tr("New", "新建")}</Text>
        </If>
        {rowLabel(startRow())}
        <If when={filtered().presets.length > 0}>
          <Text class={`shrink-0 px-2.5 pb-1 pt-1.5 ${uiType("xs")} text-subtle`}>{tr("Presets", "预设")}</Text>
          <Each of={filtered().presets} key={(row) => row.id}>
            {(row) => rowLabel(row())}
          </Each>
        </If>
      </>
    );
    const agentsSection = () => (
      <>
        <Each of={filtered().agents} key={(row) => row.id}>
          {(row) => rowLabel(row())}
        </Each>
        {showBlankGroup ? null : (
          <If when={filtered().agents.length === 0}>
            <Text class={`shrink-0 px-2.5 py-5 ${uiType("sm")} text-subtle`}>{tr("No matching Super Agent.", "没有匹配的 Super Agent。")}</Text>
          </If>
        )}
      </>
    );
    const membersHeader = () => (
      <Text class={`shrink-0 px-2.5 pb-1 pt-1.5 ${uiType("xs")} text-subtle`}>
        {showBlankGroup ? tr("Super Agents · pick 2+ for a group", "已有 Super Agent · 选 2 位以上即建群") : tr("Add members", "添加成员")}
      </Text>
    );
    return (
      <Scroll testID="create-list" class="min-h-0 flex-1" contentClass="gap-0.5 px-2 py-1.5">
        {groupIntent() ? (
          <>
            {membersHeader()}
            {agentsSection()}
            {showBlankGroup ? creationSection() : null}
          </>
        ) : (
          <>
            {showBlankGroup ? creationSection() : null}
            {membersHeader()}
            {agentsSection()}
          </>
        )}
      </Scroll>
    );
  };

  const configureContent = () => {
    const preset = presetting();
    if (!preset) {
      return (
        <PersonaForm
          embedded
          active={() => true}
          initialName={draft()?.name ?? ""}
          busy={busy}
          configSubView={createConfigSubView}
          onConfigSubViewChange={(view) => createConfigSubView.set(view)}
          enginePanelWidth={rightContentWidth}
          onChange={(value) => blankValue.set(value)}
          onSubmit={() => {
            if (primaryEnabled()) void createBlank();
          }}
          testIDPrefix="persona"
        />
      );
    }
    return (
      <PresetConfig
        preset={preset}
        busy={busy}
        configSubView={createConfigSubView}
        onConfigSubViewChange={(view) => createConfigSubView.set(view)}
        enginePanelWidth={rightContentWidth}
        onFormValue={(value) => blankValue.set(value)}
        onPlan={(plan) => presetPlan.set(plan)}
        onSubmit={() => void adoptPreset()}
      />
    );
  };

  const importView = () => (
    <View testID="persona-import-form" class="min-h-0 flex-1 gap-3 px-5 py-3">
      <If
        when={discoveredBots().length > 0}
        else={
          <If
            when={!botsScanned()}
            else={<BotImportEmpty testIDPrefix="persona-import" />}
          >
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
  );

  const previewVisible = () => windowSize().width >= 700;
  const previewWidth = () => PREVIEW_W;
  const rightContentWidth = () => Math.max(240, (rightPaneWidth() || 512) - 16);
  const stageLeftInset = () => {
    if (!sidebarOpen() || compactLayout()) {
      const lights = titleBarArea().left;
      return lights ? lights + 12 : 12;
    }
    return 12;
  };
  const stageSurfaceClass = stageCanvasClass;
  const stageFrostStyle = stageCanvasStyle;

  const previewPane = () => {
    const blankCluster = () => state() === "browse" && chips().length === 0 && focusedRow()?.id === "blank" && !preview().members;
    const satellitePositions = [
      { left: 8, top: 8 },
      { right: 8, top: 8 },
      { left: 8, bottom: 8 },
      { right: 8, bottom: 8 },
    ] as const;
    return (
      <View testID="create-preview" class="p-3" style={{ width: previewWidth() }}>
        <View class={`relative min-h-0 flex-1 items-center justify-center gap-3.5 overflow-hidden rounded-2xl corner-squircle border-[0.5px] border-hairline/70 bg-sunken px-4 dark:bg-sunken/80 ${state() === "configure" ? "pb-12 pt-5" : "py-5"}`}>
          <StudioMat testID="create-preview-studio-mat" />
          <View class="relative size-[108px] items-center justify-center overflow-hidden rounded-[30px] corner-squircle border-[0.5px] border-hairline bg-card shadow-raised">
            <If
              when={!blankCluster()}
              else={
                <View testID="create-preview-blank-cluster" class="absolute inset-0">
                  {BLANK_SATELLITE_COATS.map((coat, index) => (
                    <View class="absolute size-7 items-center justify-center" style={satellitePositions[index]}>
                      <PersonaAvatar coat={coat} size={23} still />
                    </View>
                  ))}
                  <View class="absolute inset-0 items-center justify-center">
                    <PersonaAvatar coat={preview().coat} size={54} mood="happy" testID="create-preview-avatar" />
                  </View>
                </View>
              }
            >
              <If
                when={!preview().members}
                else={<GroupAvatar members={preview().members ?? []} size={92} testID="create-preview-group" />}
              >
                <PersonaAvatar
                  avatar={preview().avatar}
                  coat={preview().coat}
                  size={preview().avatar ? 108 : 78}
                  mood="happy"
                  framed={Boolean(preview().avatar)}
                  testID="create-preview-avatar"
                />
              </If>
            </If>
            <If when={state() === "configure"}>
              <BaseButton
                testID="create-preview-look-button"
                accessibilityLabel={tr("Change look", "更换外观")}
                onPress={() => createConfigSubView.set("look")}
                class={`group absolute inset-0 z-10 rounded-[30px] ${PRESS} ${FOCUS_RING}`}
              >
                <View class="absolute inset-x-2 bottom-1.5 h-5 items-center justify-center rounded-full bg-popover/88 opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                  <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Change look", "更换外观")}</Text>
                </View>
              </BaseButton>
            </If>
          </View>
          {preview().name ? (
            <Text testID="create-preview-name" class={`text-center ${preview().name.length > 10 ? uiType("lg") : uiType("xl")} font-semibold text-foreground`}>
              {preview().name}
            </Text>
          ) : null}
          {preview().presetId ? (
            <View class="items-center">
              <InkTag testID="create-preview-preset-kind" label={presetKindLabel(preview().presetId!)} />
            </View>
          ) : null}
          {preview().line ? <Text class={`max-w-52 text-center ${uiType("sm")} leading-relaxed text-muted-foreground`}>{preview().line}</Text> : null}
          {preview().meta ? <Text class={`text-center ${uiType("xs")} text-subtle`}>{preview().meta}</Text> : null}
          <If when={state() === "configure"}>
            <BaseButton
              testID="create-preview-engine-summary"
              disabled={!hasUsableEngine()}
              accessibilityLabel={tr("Customize engine and model", "选择引擎与模型")}
              onPress={() => createConfigSubView.set("engine")}
              class={`absolute inset-x-3 bottom-3 ${uiHeight(28)} flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-card/75 px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/70 disabled:opacity-45`}
            >
              <AgentLogo id={draftEngine()?.id ?? ""} size={12} />
              <Text class={`min-w-0 flex-1 truncate text-left ${uiType("xs")} text-muted-foreground`}>{draftEngineSummary()}</Text>
              <Icon name="chevronRight" size={10} tone="subtle" />
            </BaseButton>
          </If>
        </View>
      </View>
    );
  };

  const layerActive = () => createSheetOpen();
  const stageBack = () => {
    if (state() === "browse") close();
    else back();
  };
  const bodyTitle = () => {
    if (state() === "browse") return tr("What would you like to create?", "想创建什么？");
    if (state() === "import") return tr("Bring your bots along", "发现你电脑上的已有 Bot");
    return "";
  };

  return (
    <LayerActive.Provider value={layerActive}>
      <View
        testID="create-sheet-layer"
        class={`absolute inset-0 z-20 flex-col ${stageSurfaceClass()}`}
        style={{
          ...(stageFrostStyle() ?? {}),
          ...(createSheetOpen() ? {} : { display: "none" as const }),
        }}
      >
        <If when={createSheetOpen()}>
          <Overlay onCancel={escape} class="pointer-events-none" />
        </If>
        <View
          testID="create-stage-header"
          desktop={{ windowDrag: true }}
          class="h-[52px] shrink-0 flex-row items-center gap-2 border-b-[0.5px] border-hairline pr-3"
          style={{ paddingTop: paneTopInset(), paddingLeft: stageLeftInset() }}
        >
          <View desktop={{ windowDrag: false }} class="shrink-0">
            <BaseButton
              testID="create-back"
              onPress={stageBack}
              accessibilityLabel={tr("Back", "返回")}
              class={`${uiHeight(30)} flex-row items-center gap-1.5 rounded-full px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="arrowLeft" size={13} tone="muted-foreground" />
              <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Back", "返回")}</Text>
            </BaseButton>
          </View>
          <View class="min-w-0 flex-1">
            <Text role="header" class={`truncate ${uiType("lg")} font-semibold text-foreground`}>
              {sheetTitle()}
            </Text>
          </View>
          <View desktop={{ windowDrag: false }} class="shrink-0">
            <BaseButton
              testID="create-close"
              onPress={close}
              accessibilityLabel={tr("Close", "关闭")}
              class={`size-7 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="x" size={12} tone="muted-foreground" />
            </BaseButton>
          </View>
        </View>

        <View testID="create-stage-body" class="max-w-[880px] w-full flex-1 min-h-0 mx-auto px-8 py-6">
          <View testID="create-sheet" class="min-h-0 flex-1 flex-row items-stretch gap-4">
            <If when={previewVisible()}>{previewPane()}</If>
            <View
              class="min-w-0 flex-1 flex-col"
              onLayout={(e) => {
                const width = Math.round(e.bounds.size.width);
                if (width > 0 && width !== rightPaneWidth()) rightPaneWidth.set(width);
              }}
            >
              <View class="px-5 pb-3 pt-1">
                <If when={state() === "browse" || state() === "import"}>
                  <Text class={`${uiType("xl")} font-semibold text-foreground`}>{bodyTitle()}</Text>
                </If>
                <Text class={`mt-0.5 ${uiType("xs")} leading-relaxed text-muted-foreground`}>{subtitle()}</Text>
              </View>

              <If when={state() === "browse"}>
                <View class="mx-5 mb-3 min-h-0 flex-1 overflow-hidden rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/85">
                  {recipientField()}
                  <If when={chips().length >= 2}>
                    <View class="mx-3 h-[0.5px] bg-hairline" />
                    {groupNameRow()}
                  </If>
                  <View class="h-[0.5px] bg-hairline" />
                  {browseList()}
                </View>
              </If>
              <If when={state() === "configure"}>
                <View testID="create-configure-stage" class={`min-h-0 flex-1 pb-2 pt-1 ${createConfigSubView() === "engine" ? "px-2" : "px-5"}`}>
                  <If when={createConfigSubView() === "main" && enginesProbed() && !hasUsableEngine()}>
                    <Text testID="create-no-engine" class={`mb-2 ${uiType("sm")} leading-relaxed text-muted-foreground`}>
                      {tr("No coding engine is available. Install or sign in to one first.", "没有可用的编码引擎。请先安装或登录一个引擎。")}
                    </Text>
                  </If>
                  <If when={createConfigSubView() === "main" && !enginesProbed()}>
                    <Text testID="create-engine-probe" class={`mb-2 ${uiType("sm")} leading-relaxed text-muted-foreground`}>
                      {tr("Checking which coding engines are available…", "正在检查可用的编码引擎…")}
                    </Text>
                  </If>
                  {configureContent()}
                </View>
              </If>
              <If when={state() === "import"}>{importView()}</If>

              {error() ? <Text class={`px-5 pb-1 ${uiType("xs")} text-destructive`}>{error()}</Text> : null}
              <View class="flex-row items-center gap-2.5 border-t-[0.5px] border-hairline px-5 pt-2.5">
                <If when={state() === "browse" && chips().length === 0}>
                  <BaseButton
                    testID="create-import"
                    onPress={showImport}
                    class={`${uiHeight(24)} flex-row items-center gap-1 rounded-md px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <Icon name="sparkle" size={12} tone="subtle" />
                    <Text class={`${uiType("sm")} text-muted-foreground`}>
                      {platform.os === "macos" ? tr("Import from this Mac…", "从本机导入…") : tr("Import from this computer…", "从本机导入…")}
                    </Text>
                  </BaseButton>
                </If>
                <If when={state() === "import"}>
                  <BaseButton
                    testID="persona-import-create-by-hand"
                    onPress={() => chooseBlank("")}
                    class={`${uiHeight(30)} flex-row items-center gap-1.5 rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <Icon name="plus" size={12} tone="muted-foreground" />
                    <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Start blank", "从零开始")}</Text>
                  </BaseButton>
                </If>
                <If when={chips().length >= MAX_GROUP_MEMBERS}>
                  <Text class={`${uiType("xs")} text-subtle`}>{tf("A group holds {count} people at most", "群聊最多 {count} 人", { count: MAX_GROUP_MEMBERS })}</Text>
                </If>
                <View class="flex-1" />
                <BaseButton
                  testID={state() === "import" ? "persona-import-submit" : "create-submit"}
                  disabled={!primaryEnabled()}
                  onPress={submit}
                  class={`${uiHeight(34)} flex-row items-center gap-1.5 rounded-full bg-foreground px-5 ${PRESS} ${FOCUS_RING} disabled:opacity-40 hover:bg-foreground/90`}
                >
                  <Text class={`${uiType("sm")} font-medium text-background`}>{primaryLabel()}</Text>
                </BaseButton>
              </View>
            </View>
          </View>
        </View>
      </View>
    </LayerActive.Provider>
  );
}

function sheetTitle(): string {
  const state = createSheetView();
  if (state === "browse") return tr("New", "新建");
  if (state === "import") return platform.os === "macos" ? tr("Import from this Mac", "从本机导入") : tr("Import from this computer", "从本机导入");
  if (createConfigSubView() === "look") return tr("Choose a look", "选择外观");
  if (createConfigSubView() === "engine") return tr("Engine and model", "引擎与模型");
  const preset = presetById(createDraft()?.presetId);
  if (preset) return preset.shortName();
  return tr("Configure Super Agent", "配置 Super Agent");
}

function subtitle(): string {
  const state = createSheetView();
  if (state === "import") {
    return tr("They join as Super Agents of their own. Your Pip stays exactly as it is.", "它们会作为新的 Super Agent 加入侧边栏，你的默认 Pip 保持不变。");
  }
  if (state === "configure") {
    if (createConfigSubView() === "look") return tr("Pick a cat or dog, or upload a custom avatar", "挑一只猫狗形象，或上传自定义头像");
    if (createConfigSubView() === "engine") return tr("Choose the engine, default model, and thinking depth", "选择运行引擎、默认模型与思考深度");
    return createDraft()?.kind === "preset"
      ? tr("Prompts and settings are pre-filled. Change anything.", "已预置提示词与设置，可再改。")
      : tr("Name it, pick a look.", "给它起个名字，选个形象。");
  }
  return createChips().length > 0
    ? tr("Tap names to add. Two or more make a group.", "点名字添加成员，两人以上即成群聊。")
    : tr("Start from a preset, or name a Super Agent you have.", "选一个预设，或点名已有的 Super Agent。");
}
