import { cleanup, computed, effect, keymap, platform, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { tr, tf } from "../lib/i18n";
import { visiblePersonaPresets, type PresetId, type PresetDefinition } from "../lib/persona-presets";
import type { CoatId } from "../mascot/geometry";
import type { PersonaPresetAdoptInput } from "../pi/daemon";
import {
  adoptPersonalAgentPreset,
  createGroupAction,
  createPersonalAgent,
  ensurePersonalAgent,
  openGroupChat,
  personalAgents,
  sendPersonalAgentPresetKickoff,
  setPersonalAgentAvatar,
  toast,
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
import { openDaemonSessionTab } from "../store/tabs";
import { Icon } from "../ui/Icon";
import { FloatingLayer } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { BotImportEmpty, BotImportList } from "./BotImportList";
import {
  backToBrowse,
  chooseBlank,
  choosePreset,
  closeCreate,
  createChips,
  createDraft,
  createQuery,
  createSheetOpen,
  createSheetView,
  removeChip,
  showImport,
  toggleChip,
} from "./create-sheet";
import { autoGroupName, filterOptions, MAX_GROUP_MEMBERS, primaryAction, type CreateRow } from "./create-sheet-model";
import { GroupAvatar, type GroupMemberRef } from "./GroupAvatar";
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

const PANEL_W = 720;
const PANEL_H = 548;
const PREVIEW_W = 264;

const caretColor = "text-foreground caret-brand";

/** The panel's own preview: who is on the line, or the draft as it is being typed. */
interface Preview {
  name: string;
  line: string;
  meta?: string;
  coat?: CoatId;
  avatar?: string;
  members?: GroupMemberRef[];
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

  const typedName = () => query().trim();
  const typedRow = computed<Row | undefined>(() => {
    const name = typedName();
    if (!name) return undefined;
    const collision = [...presets(), ...agents()].some((row) => row.name.toLowerCase() === name.toLowerCase());
    return collision ? undefined : { id: "__typed", kind: "blank", name, blurb: tr("New Super Agent", "新建 Super Agent") };
  });

  const visibleRows = computed(() => {
    const list: Row[] = [];
    if (chips().length === 0) {
      const typed = typedRow();
      if (typed) list.push(typed);
      else list.push({ id: "blank", kind: "blank", name: tr("Blank Super Agent", "空白 Super Agent"), blurb: tr("Start from scratch", "从零开始") });
      list.push(...filtered().presets);
    }
    list.push(...filtered().agents);
    return list;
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
        meta: preset ? tr("Prompts and settings are pre-filled", "已预置提示词与设置") : tr("Blank start", "空白起点"),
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
    return { name: row.name, line: row.blurb, coat: row.coat, avatar: row.avatar };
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

  const escape = () => {
    if (state() === "browse") close();
    else backToBrowse();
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
        openGroupChat(groupId);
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
    if (state() === "configure") {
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
    if (state() === "configure") return tr("Create", "创建");
    if (action() === "chat") return tr("Start chat", "开始聊天");
    if (action() === "group") return tr("Create group", "创建群组");
    return tr("Continue", "继续");
  };
  const primaryEnabled = () => {
    if (busy()) return false;
    if (state() === "configure") {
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
    <View class={`mx-5 rounded-lg corner-squircle px-1.5 py-1 ${FIELD_SURFACE} ${FOCUS_RING}`}>
      <View class="flex-row flex-wrap items-center gap-1" onKeyDown={onKeyDown}>
        <View class="items-center justify-center px-1">
          <Icon name="agents" size={14} tone="subtle" />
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
          placeholder={chips().length ? tr("Add another", "再加一位…") : tr("Name or search", "输入名字，或搜索")}
          accessibilityLabel={tr("To", "参与者")}
          onChange={({ value }) => {
            query.set(value);
            focus.set("__first");
          }}
          onSubmit={() => {
            const typed = typedRow();
            const row = typed ?? focusedRow();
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
    <View testID="create-group-name-row" class="mx-5 mt-2 flex-row items-center gap-2">
      <Text class={`${uiType("xs")} shrink-0 text-subtle`}>{tr("Group name", "群组名称")}</Text>
      <Input
        testID="create-group-name"
        value={groupTitle()}
        accessibilityLabel={tr("Group name", "群组名称")}
        onChange={({ value }) => {
          groupNameTouched.set(true);
          groupName.set(value);
        }}
        onSubmit={() => void createGroup()}
        autoCorrect={false}
        autoCapitalize="none"
        class={`min-w-0 flex-1 border-b-[0.5px] border-hairline ${uiHeight(26)} px-1 ${uiType("sm")} ${caretColor}`}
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
        class={`${uiHeight(42)} w-full flex-row items-center gap-2.5 rounded-lg px-2.5 ${PRESS} ${FOCUS_RING} ${highlighted() ? "bg-accent" : "hover:bg-accent"} disabled:opacity-40`}
      >
        <View class={`size-6 shrink-0 items-center justify-center overflow-hidden ${row.kind === "agent" ? "rounded-full" : "rounded-lg bg-sunken"}`}>
          {row.kind === "blank" ? (
            <Icon name="plus" size={13} tone="subtle" />
          ) : (
            <PersonaAvatar avatar={row.avatar} coat={row.coat} size={26} still />
          )}
        </View>
        <View class="min-w-0 flex-1 flex-row items-baseline gap-2 overflow-hidden">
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
    const list = visibleRows();
    const showBlankGroup = chips().length === 0;
    return (
      <Scroll testID="create-list" class="min-h-0 flex-1" contentClass="gap-0.5 px-3 py-2">
        <If when={showBlankGroup}>
          <Text class={`px-2.5 pb-1 pt-1.5 ${uiType("xs")} text-subtle`}>{typedRow() ? tr("New", "新建") : tr("Start blank", "从零开始")}</Text>
          {rowLabel(list[0]!)}
          <If when={filtered().presets.length > 0}>
            <Text class={`px-2.5 pb-1 pt-1.5 ${uiType("xs")} text-subtle`}>{tr("Presets", "预设")}</Text>
            <Each of={filtered().presets} key={(row) => row.id}>
              {(row) => rowLabel(row())}
            </Each>
          </If>
          <Text class={`px-2.5 pb-1 pt-1.5 ${uiType("xs")} text-subtle`}>{tr("Super Agent", "Super Agent")}</Text>
        </If>
        <If when={!showBlankGroup}>
          <Text class={`px-2.5 pb-1 pt-1.5 ${uiType("xs")} text-subtle`}>{tr("Add members", "添加成员")}</Text>
        </If>
        <Each of={filtered().agents} key={(row) => row.id}>
          {(row) => rowLabel(row())}
        </Each>
        {showBlankGroup ? null : (
          <If when={filtered().agents.length === 0}>
            <Text class={`px-2.5 py-5 ${uiType("sm")} text-subtle`}>{tr("No matching Super Agent.", "没有匹配的 Super Agent。")}</Text>
          </If>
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
          onChange={(value) => blankValue.set(value)}
          onSubmit={() => void createBlank()}
          testIDPrefix="persona"
        />
      );
    }
    return (
      <PresetConfig
        preset={preset}
        busy={busy}
        onFormValue={(value) => blankValue.set(value)}
        onPlan={(plan) => presetPlan.set(plan)}
      />
    );
  };

  const importView = () => {
    const selectedBots = () => {
      const chosen = new Set(importSelection());
      return unimportedBots().filter((bot) => chosen.has(bot.key));
    };
    const runImport = async () => {
      if (importing() || busy()) return;
      const chosen = selectedBots();
      if (!chosen.length) {
        backToBrowse();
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
    return (
      <View testID="persona-import-form" class="min-h-0 flex-1 gap-3 px-5 py-3">
        <If
          when={discoveredBots().length > 0}
          else={
            <If
              when={!botsScanned()}
              else={<BotImportEmpty onBack={backToBrowse} testIDPrefix="persona-import" />}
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
        <View class="flex-row items-center justify-between gap-2">
          <BaseButton
            testID="persona-import-create-by-hand"
            onPress={() => chooseBlank("")}
            class={`${uiHeight(28)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <Icon name="arrowLeft" size={13} tone="muted-foreground" />
            <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Create one by hand", "手动新建")}</Text>
          </BaseButton>
          <BaseButton
            testID="persona-import-submit"
            disabled={importing() || selectedBots().length === 0}
            onPress={() => void runImport()}
            class={`${uiHeight(28)} flex-row items-center gap-1.5 rounded-md corner-squircle bg-primary px-3 ${PRESS} ${FOCUS_RING} disabled:opacity-40 hover:bg-primary/90`}
          >
            <Text class={`${uiType("sm")} font-medium text-primary-foreground`}>
              {selectedBots().length > 0 ? tf("Import {count}", "导入 {count} 个", { count: selectedBots().length }) : tr("Import", "导入")}
            </Text>
          </BaseButton>
        </View>
      </View>
    );
  };

  const width = () => Math.min(PANEL_W, Math.max(320, windowSize().width - 32));
  const height = () => Math.min(PANEL_H, Math.max(360, windowSize().height - 32));
  const previewWidth = () => (windowSize().width < 760 ? 200 : PREVIEW_W);

  const previewPane = () => (
    <View testID="create-preview" class="items-center justify-center gap-3.5 bg-sunken px-5 py-7" style={{ width: previewWidth() }}>
      <View class="size-28 items-center justify-center overflow-hidden rounded-[30px]">
        <If
          when={!preview().members}
          else={<GroupAvatar members={preview().members ?? []} size={112} testID="create-preview-group" />}
        >
          <PersonaAvatar avatar={preview().avatar} coat={preview().coat} size={112} mood="happy" testID="create-preview-avatar" />
        </If>
      </View>
      {preview().name ? (
        <Text testID="create-preview-name" class={`text-center ${uiType("xl")} font-semibold text-foreground`}>
          {preview().name}
        </Text>
      ) : null}
      {preview().line ? <Text class={`max-w-52 text-center ${uiType("sm")} leading-relaxed text-muted-foreground`}>{preview().line}</Text> : null}
      {preview().meta ? <Text class={`text-center ${uiType("xs")} text-subtle`}>{preview().meta}</Text> : null}
    </View>
  );

  return (
    <FloatingLayer open={createSheetOpen()} onClose={close} onEscape={escape} closeLabel={tr("Close", "关闭")} panelClass="max-h-full max-w-full" testID="create-sheet-layer">
      <View testID="create-sheet" class="flex-row items-stretch" style={{ width: width(), height: height() }}>
        <If when={windowSize().width >= 620}>{previewPane()}</If>
        <View class="min-w-0 flex-1 flex-col">
          <View class="flex-row items-start gap-2.5 px-5 pb-3 pt-5">
            <If when={state() !== "browse"}>
              <BaseButton
                testID="create-back"
                onPress={backToBrowse}
                accessibilityLabel={tr("Back", "返回")}
                class={`size-6 items-center justify-center rounded-md ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Icon name="arrowLeft" size={14} tone="muted-foreground" />
              </BaseButton>
            </If>
            <View class="min-w-0 flex-1">
              <Text class={`text-[16px] font-semibold text-foreground`}>
                {state() === "browse" ? tr("New", "新建") : state() === "import" ? tr("Bring your bots along", "发现你电脑上的已有 Bot") : tr("New Super Agent", "新建 Super Agent")}
              </Text>
              <Text class={`mt-0.5 ${uiType("xs")} leading-relaxed text-muted-foreground`}>{subtitle()}</Text>
            </View>
            <BaseButton
              testID="create-close"
              onPress={close}
              accessibilityLabel={tr("Close", "关闭")}
              class={`size-6 items-center justify-center rounded-md ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="x" size={12} tone="muted-foreground" />
            </BaseButton>
          </View>

          <If when={state() === "browse"}>
            {recipientField()}
            <If when={chips().length >= 2}>{groupNameRow()}</If>
            {browseList()}
          </If>
          <If when={state() === "configure"}>
            <Scroll testID="create-configure-scroll" class="min-h-0 flex-1" contentClass="gap-3 px-5 py-2">
              {configureContent()}
            </Scroll>
          </If>
          <If when={state() === "import"}>{importView()}</If>

          {error() ? <Text class={`px-5 pb-1 ${uiType("xs")} text-destructive`}>{error()}</Text> : null}
          <View class="flex-row items-center gap-2.5 border-t-[0.5px] border-hairline px-5 pb-3.5 pt-2.5">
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
            <If when={chips().length >= MAX_GROUP_MEMBERS}>
              <Text class={`${uiType("xs")} text-subtle`}>{tf("A group holds {count} people at most", "群组最多 {count} 人", { count: MAX_GROUP_MEMBERS })}</Text>
            </If>
            <View class="flex-1" />
            <BaseButton
              testID="create-submit"
              disabled={!primaryEnabled()}
              onPress={submit}
              class={`${uiHeight(30)} flex-row items-center gap-1.5 rounded-md corner-squircle bg-primary px-3 ${PRESS} ${FOCUS_RING} disabled:opacity-40 hover:bg-primary/90`}
            >
              <Text class={`${uiType("sm")} font-medium text-primary-foreground`}>{primaryLabel()}</Text>
            </BaseButton>
          </View>
        </View>
      </View>
    </FloatingLayer>
  );
}

function subtitle(): string {
  const state = createSheetView();
  if (state === "import") {
    return tr("They join as Super Agents of their own. Your Pip stays exactly as it is.", "它们会作为新的 Super Agent 加入侧边栏，你的默认 Pip 保持不变。");
  }
  if (state === "configure") {
    return createDraft()?.kind === "preset"
      ? tr("Prompts and settings are pre-filled. Change anything.", "已预置提示词与设置，可再改。")
      : tr("Name it, pick a look.", "给它起个名字，选个形象。");
  }
  return createChips().length > 0
    ? tr("Tap names to add. Two or more make a group.", "点名字添加成员，两人以上即成群组。")
    : tr("Start from a preset, or name a Super Agent you have.", "选一个预设，或点名已有的 Super Agent。");
}
