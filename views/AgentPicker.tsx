import { cleanup, computed, effect, Keyboard, keymap, Overlay, platform, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import { runtimeModeRank } from "../agents/catalog";
import type { RuntimeMode, WorkspaceIsolation } from "../agents/types";
import { formatAgentMeta, runtimeModeIcon, runtimeModeText, tr, tf } from "../lib/i18n";
import { compactLayout, hapticSelection, paneTopInset, TITLE_BAR_HEIGHT, titleBarArea, titleBarRightPadding } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import { glassDuringResize } from "../lib/resize";
import {
  activeAgent,
  activeAgentId,
  availableAgents,
  changeRuntimeMode,
  composerDraft,
  currentRuntimeCeiling,
  focusComposer,
  gitWorkspaceInfo,
  isCompareOpen,
  launchCompareSessions,
  runtimeMode,
  setCompareOpen,
  setDraft,
  switchAgentHarness,
  wallpaper,
} from "../store/app";
import { backend } from "../store/backend";
import { sidebarOpen, worktreeIsolationDefault } from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { Button, Chip } from "../ui/Button";
import { Switch } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { MobileSheet } from "../ui/MobileSheet";
import { LayerActive, popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { stageCanvasClass, stageCanvasStyle } from "../ui/StageSurface";
import { FIELD_SURFACE, FOCUS_RING, POPUP, PRESS, WALLPAPER_FROST } from "../ui/styles";
import { uiHeight, uiMinHeight, uiType } from "../ui/typography";

const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];
const COMPARE_STAGE_FROST = { backdropFilter: "blur(36px) saturate(160%)" } as const;

/**
 * The composer's Agent Harness chip (`Pi`, `Claude Code`, `Codex`, `OpenCode`, `Cursor`, or custom ACP).
 * Opens a popover on desktop and a native swipeable bottom sheet on phones.
 */
export function AgentPicker(props: { onOpen?: () => void; iconOnly?: boolean; holdPresentation?: () => boolean; sheetContent?: () => void }) {
  const open = signal(false);
  let heldAgent = activeAgent();
  const current = () => {
    if (props.holdPresentation?.()) return heldAgent;
    return (heldAgent = activeAgent());
  };
  const pickerAgents = computed(() => {
    const all = availableAgents();
    const activeId = activeAgentId();
    const checking = (a: (typeof all)[number]) => (a.statusText ?? "").toLowerCase().includes("checking");
    return all.filter((a) => a.id === activeId || (a.enabled !== false && (a.available || checking(a))));
  });
  const close = () => {
    open.set(false);
    if (platform.desktop) focusComposer();
  };
  const agentList = (touch: boolean) => (
    <Scroll class={touch ? "max-h-96" : "max-h-80"} contentClass={touch ? "px-3 pb-3" : undefined} testID="agent-picker">
      <Each of={pickerAgents()} key={(a) => a.id}>
        {(agent) => {
          const meta = () => formatAgentMeta(agent(), backend().home());
          return (
            <BaseButton
              selected={agent().id === activeAgentId()}
              onPress={() => {
                hapticSelection();
                close();
                props.sheetContent?.();
                void switchAgentHarness(agent().id);
              }}
              class={`${
                touch ? "min-h-14 gap-3 rounded-xl px-3 py-2.5" : `${uiMinHeight(36)} gap-2.5 rounded-md px-2 py-1`
              } flex-row items-center corner-squircle ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent selected:bg-accent/60`}
            >
              <AgentLogo
                id={agent().id}
                size={touch ? 22 : 18}
                tone={agent().available ? "foreground" : "muted-foreground"}
                status={agent().available ? "ready" : "off"}
              />
              <View class="min-w-0 flex-1 gap-0.5">
                <View class="min-w-0 flex-row items-center gap-1.5">
                  <Text class={`shrink truncate ${touch ? "text-md font-medium" : uiType("base")} ${agent().available ? "text-foreground" : "text-muted-foreground"}`}>
                    {agent().name}
                  </Text>
                  <If when={meta().versionBadge}>
                    {(v) => <Text class={`shrink-0 font-mono ${uiType("2xs")} text-subtle`}>{v()}</Text>}
                  </If>
                </View>
                <Text class={`truncate ${touch ? "text-sm" : uiType("xs")} text-subtle`}>{meta().statusLabel}</Text>
              </View>
              <View class="w-5 shrink-0 items-center">
                {agent().id === activeAgentId() ? <Icon name="check" size={touch ? 16 : 14} tone="brand-text" /> : null}
              </View>
            </BaseButton>
          );
        }}
      </Each>
    </Scroll>
  );

  if (props.sheetContent) return agentList(true);
  return (
    <If
      when={compactLayout()}
      else={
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
          popupClass={`w-76 p-1 ${POPUP}`}
          popupStyle={popupStyle("top", "start")}
          popupStartingStyle={popupHiddenStyle("top", "start")}
          popupEndingStyle={popupLeavingStyle("top", "start")}
          trigger={<Chip testID="agent-chip" leading={<AgentLogo id={current().id} size={14} />} label={current().name} class="font-medium text-foreground" />}
        >
          {agentList(false)}
        </Popover>
      }
    >
      <Chip
        testID="agent-chip"
        iconOnly={props.iconOnly}
        leading={<AgentLogo id={current().id} size={16} />}
        label={current().name}
        onPress={() => {
          Keyboard.dismiss();
          props.onOpen?.();
          open.set(true);
        }}
      />
      <MobileSheet open={open()} onClose={close} title={tr("Agent", "智能体")}>
        {agentList(true)}
      </MobileSheet>
    </If>
  );
}

/** The composer's Runtime Permission Mode chip (`Supervised` / `Auto-edit` / `Full access`). */
export function PermissionPicker(props: { onOpen?: () => void; testID?: string; sheetContent?: () => void }) {
  const open = signal(false);
  const mode = () => runtimeMode();
  const ceiling = () => currentRuntimeCeiling();
  const supported = () => activeAgent().supportedRuntimeModes;
  const close = () => {
    open.set(false);
    if (platform.desktop) focusComposer();
  };

  const optionsList = (touch: boolean) => (
    <View class={touch ? "gap-1 px-3 pb-3" : undefined}>
      <Each of={RUNTIME_MODES}>
        {(option) => {
          const allowed = () =>
            (supported().length === 0 || supported().includes(option())) &&
            runtimeModeRank(option()) <= runtimeModeRank(ceiling());
          return (
            <BaseButton
              testID={`permission-option-${option()}`}
              disabled={!allowed()}
              selected={option() === mode()}
              onPress={() => {
                hapticSelection();
                open.set(false);
                props.sheetContent?.();
                void changeRuntimeMode(option());
                if (platform.desktop) focusComposer();
              }}
              class={`${
                touch ? "min-h-14 gap-3 rounded-xl px-3 py-2.5" : `${uiMinHeight(36)} gap-2 rounded-md px-2 py-1`
              } flex-row items-center corner-squircle ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent selected:bg-accent/60 disabled:opacity-45`}
            >
              <Icon name={runtimeModeIcon(option())} size={touch ? 19 : 15} tone={option() === mode() ? "foreground" : "muted-foreground"} />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class={`truncate ${touch ? "text-md font-medium" : uiType("base")} text-foreground`}>
                  {runtimeModeText(option()).label}
                </Text>
                <Text class={`${touch ? "text-sm leading-snug" : `truncate ${uiType("xs")}`} text-subtle`}>
                  {runtimeModeText(option()).hint}
                </Text>
              </View>
              <View class="w-5 shrink-0 items-center">
                {option() === mode() ? <Icon name="check" size={touch ? 16 : 14} tone="brand-text" /> : null}
              </View>
            </BaseButton>
          );
        }}
      </Each>
    </View>
  );

  const triggerLabel = () => `${runtimeModeText(mode()).label} — ${runtimeModeText(mode()).hint}`;

  if (props.sheetContent) return optionsList(true);
  return (
    <If
      when={compactLayout() && !platform.desktop}
      else={
        <Popover
          open={open()}
          onOpenChange={(e) => {
            if (e.open) props.onOpen?.();
            open.set(e.open);
          }}
          placement="top"
          align="end"
          offset={8}
          margin={12}
          popupClass={`w-64 p-1 ${POPUP}`}
          popupStyle={popupStyle("top", "end")}
          popupStartingStyle={popupHiddenStyle("top", "end")}
          popupEndingStyle={popupLeavingStyle("top", "end")}
          trigger={
            <Chip
              testID={props.testID}
              icon={runtimeModeIcon(mode())}
              iconTone={open() ? "foreground" : "subtle"}
              iconOnly
              class={platform.desktop ? "size-6 justify-center rounded-full px-0" : undefined}
              label={triggerLabel()}
              tipText={open() ? undefined : triggerLabel()}
              tipPlacement="top"
            />
          }
        >
          <Text class={`px-2 pb-1 pt-1.5 ${uiType("xs")} font-medium text-subtle`} role="header">
            {tr("Permissions", "运行权限")}
          </Text>
          {optionsList(false)}
        </Popover>
      }
    >
      <Chip
        testID={props.testID}
        icon={runtimeModeIcon(mode())}
        iconTone={open() ? "foreground" : "subtle"}
        iconOnly
        label={triggerLabel()}
        onPress={() => {
          Keyboard.dismiss();
          props.onOpen?.();
          open.set(true);
        }}
      />
      <MobileSheet open={open()} onClose={close} title={tr("Permissions", "运行权限")}>
        {optionsList(true)}
      </MobileSheet>
    </If>
  );
}

/**
 * The compare dialog (`CompareDialog`): run the same task in several sessions at
 * once — each its own agent, nested under the current one in the sidebar — and
 * weigh the answers side by side.
 */
export function CompareDialog() {
  const taskPrompt = signal("");
  /** An input method's marked text shows in the field while `taskPrompt` is still empty; the hint stays away for it. */
  const composing = signal(false);
  const parallelSelected = signal<Record<string, boolean>>({ pi: true, claude: true, codex: true });
  const useWorktree = signal(worktreeIsolationDefault());

  const installed = computed(() => availableAgents().filter((a) => a.available && a.enabled !== false));
  const effectiveTask = () => taskPrompt().trim() || composerDraft().trim();
  const close = () => setCompareOpen(false);

  const toggleParallel = (id: string) => {
    hapticSelection();
    parallelSelected.update((cur) => ({ ...cur, [id]: !cur[id] }));
  };

  const chosenIds = computed(() =>
    installed()
      .map((a) => a.id)
      .filter((id) => parallelSelected()[id]),
  );

  const run = async () => {
    const promptText = effectiveTask();
    if (!promptText) return;
    const isolation: WorkspaceIsolation = useWorktree() && gitWorkspaceInfo().isGitRepo ? "worktree" : "shared";
    if (!taskPrompt().trim() && composerDraft().trim()) setDraft("");
    taskPrompt.set("");
    close();
    const ids = chosenIds().length ? chosenIds() : installed().slice(0, 2).map((a) => a.id);
    await launchCompareSessions({ prompt: promptText, agentIds: ids, isolation });
  };

  const body = (touch: boolean) => (
    <View class="gap-4">
      <View class="relative">
        <Input
          multiline
          autoFocus={!touch}
          scrollbar={false}
          value={taskPrompt()}
          onChange={({ value }) => taskPrompt.set(value)}
          onCompositionChange={({ composing: now }) => composing.set(now)}
          accessibilityLabel={tr("Comparison task", "对比任务描述")}
          class={`${touch ? "min-h-24 p-3.5 text-md" : `min-h-22 p-3 ${uiType("base")}`} rounded-xl corner-squircle text-foreground caret-brand ${FIELD_SURFACE}`}
        />
        <If when={taskPrompt().length === 0 && !composing()}>
          <View class={`pointer-events-none absolute ${touch ? "left-3.5 right-3.5 top-3.5" : "left-3 right-3 top-3"}`}>
            <Text class={`${touch ? "text-md" : uiType("base")} text-subtle`}>
              {composerDraft().trim()
                ? tf("Using composer draft: \"{trim}…\"", "将使用输入框草稿：「{trim}…」", {"trim": composerDraft().trim().slice(0, 56)})
                : tr("Describe the task, files, and goal…", "描述要交给智能体执行的任务、目标与约束…")}
            </Text>
          </View>
        </If>
      </View>

      <View class="gap-2">
        <Text class={`${touch ? "text-xs" : uiType("xs")} font-medium text-subtle`}>{tr("Agents to run side by side", "并行运行的编码智能体")}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Each of={installed()} key={(a) => a.id}>
            {(agent) => {
              const on = () => !!parallelSelected()[agent().id];
              return (
                <BaseButton
                  selected={on()}
                  onPress={() => toggleParallel(agent().id)}
                  class={`${touch ? "h-10 rounded-xl px-3.5" : `${uiHeight(32)} rounded-lg px-3`} shrink-0 flex-row items-center gap-2 corner-squircle border ${PRESS} ${
                    on() ? "border-hairline-hover bg-accent" : "border-border bg-card hover:bg-accent/50"
                  }`}
                >
                  <Icon name={on() ? "check" : "agents"} size={14} tone={on() ? "brand-text" : "muted-foreground"} />
                  <Text class={`${touch ? "text-base" : uiType("sm")} font-medium text-foreground`}>{agent().name}</Text>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </View>

      <If when={gitWorkspaceInfo().isGitRepo}>
        <View class="flex-row items-center justify-between gap-3 rounded-xl corner-squircle border border-border bg-card px-3.5 py-2.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class={`${touch ? "text-sm" : uiType("sm")} font-medium text-foreground`}>{tr("Isolate in Git worktrees", "Git 工作树分支隔离")}</Text>
            <Text class={`${touch ? "text-xs" : uiType("xs")} text-subtle`}>
              {tr("Each agent works on its own pipi/* branch without touching your working tree.", "每个智能体在独立的 pipi/* 分支工作树上修改，互不干扰当前工作区。")}
            </Text>
          </View>
          <Switch label={tr("Isolate in Git worktrees", "Git 工作树隔离")} checked={useWorktree()} onChange={(on) => useWorktree.set(on)} />
        </View>
      </If>
    </View>
  );

  effect(() => {
    if (!isCompareOpen()) return;
    cleanup(keymap.bind("mod+enter", () => void run(), { when: "always" }));
  });

  const stageLeftInset = () => {
    if (!sidebarOpen() || compactLayout()) {
      const lights = titleBarArea().left;
      return lights ? lights + 12 : 12;
    }
    return 12;
  };
  const stageSurfaceClass = stageCanvasClass;
  const stageFrostStyle = stageCanvasStyle;
  const layerActive = () => isCompareOpen();

  const stageBody = () => (
    <>
      <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
        {tr(
          "Run the same task in several sessions at once — each its own agent — then compare the answers side by side.",
          "把同一个任务交给多个智能体分别开新会话并行处理，再对比各自的回答。",
        )}
      </Text>

      <View class="relative">
        <Input
          multiline
          autoFocus
          scrollbar={false}
          value={taskPrompt()}
          onChange={({ value }) => taskPrompt.set(value)}
          onCompositionChange={({ composing: now }) => composing.set(now)}
          accessibilityLabel={tr("Comparison task", "对比任务描述")}
          class={`min-h-[140px] p-3.5 ${uiType("base")} rounded-xl corner-squircle text-foreground caret-brand ${FIELD_SURFACE}`}
        />
        <If when={taskPrompt().length === 0 && !composing()}>
          <View class="pointer-events-none absolute left-3.5 right-3.5 top-3.5">
            <Text class={`${uiType("base")} text-subtle`}>
              {composerDraft().trim()
                ? tf("Using composer draft: \"{trim}…\"", "将使用输入框草稿：「{trim}…」", {"trim": composerDraft().trim().slice(0, 56)})
                : tr("Describe the task, files, and goal…", "描述要交给智能体执行的任务、目标与约束…")}
            </Text>
          </View>
        </If>
      </View>

      <View class="gap-2.5">
        <Text class={`${uiType("xs")} font-medium text-subtle`}>{tr("Agents to run side by side", "并行运行的编码智能体")}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Each of={installed()} key={(a) => a.id}>
            {(agent) => {
              const on = () => !!parallelSelected()[agent().id];
              return (
                <BaseButton
                  testID={`compare-agent-${agent().id}`}
                  role="checkbox"
                  selected={on()}
                  accessibilityLabel={agent().name}
                  onPress={() => toggleParallel(agent().id)}
                  class={`min-w-[176px] flex-1 flex-row items-center gap-2.5 rounded-xl corner-squircle border px-3 py-2.5 ${PRESS} ${
                    on() ? "border-hairline-hover bg-accent" : "border-border bg-card hover:bg-accent/50"
                  }`}
                >
                  <AgentLogo
                    id={agent().id}
                    size={16}
                    tone={agent().available ? "foreground" : "muted-foreground"}
                    status={agent().available ? "ready" : "off"}
                  />
                  <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} font-medium text-foreground`}>{agent().name}</Text>
                  <View class={`size-4 shrink-0 items-center justify-center rounded-full border ${on() ? "border-brand bg-brand-soft" : "border-border bg-card"}`}>
                    {on() ? <Icon name="check" size={10} tone="brand-text" /> : null}
                  </View>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </View>

      <If when={gitWorkspaceInfo().isGitRepo}>
        <View class="flex-row items-center justify-between gap-3 rounded-xl corner-squircle border border-border bg-card px-3.5 py-2.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Isolate in Git worktrees", "Git 工作树分支隔离")}</Text>
            <Text class={`${uiType("xs")} text-subtle`}>
              {tr("Each agent works on its own pipi/* branch without touching your working tree.", "每个智能体在独立的 pipi/* 分支工作树上修改，互不干扰当前工作区。")}
            </Text>
          </View>
          <Switch label={tr("Isolate in Git worktrees", "Git 工作树隔离")} checked={useWorktree()} onChange={(on) => useWorktree.set(on)} />
        </View>
      </If>

      <View class="flex-row items-center justify-end gap-2 pt-1">
        <Button label={tr("Cancel", "取消")} variant="ghost" size="lg" onPress={close} />
        <Button label={tr("Launch Comparison", "开始并行对比")} variant="primary" size="lg" icon="agents" disabled={!effectiveTask()} onPress={() => void run()} />
      </View>
    </>
  );

  const desktopStage = (
    <LayerActive.Provider value={layerActive}>
      <View
        testID="compare-stage"
        class={`absolute inset-0 z-20 flex-col ${stageSurfaceClass()}`}
        style={{
          ...(stageFrostStyle() ?? {}),
          ...(isCompareOpen() ? {} : { display: "none" as const }),
        }}
      >
        <If when={isCompareOpen()}>
          <Overlay onCancel={close} class="pointer-events-none" />
        </If>
        <View
          testID="compare-stage-header"
          desktop={{ windowDrag: true }}
          class="shrink-0 flex-row items-center gap-2 border-b-[0.5px] border-hairline"
          style={{
            height: Math.max(52, effectiveTitleBarBottom()),
            paddingTop: paneTopInset(),
            paddingBottom: Math.max(0, effectiveTitleBarBottom() - TITLE_BAR_HEIGHT - paneTopInset()),
            paddingLeft: stageLeftInset(),
            paddingRight: titleBarRightPadding(titleBarArea().right, 12),
          }}
        >
          <View desktop={{ windowDrag: false }} class="shrink-0">
            <BaseButton
              testID="compare-back"
              onPress={close}
              accessibilityLabel={tr("Back", "返回")}
              class={`${uiHeight(30)} flex-row items-center gap-1.5 rounded-full px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="arrowLeft" size={13} tone="muted-foreground" />
              <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Back", "返回")}</Text>
            </BaseButton>
          </View>
          <View class="min-w-0 flex-1">
            <Text role="header" class={`truncate ${uiType("lg")} font-semibold text-foreground`}>
              {tr("Compare Agents", "智能体并行对比")}
            </Text>
          </View>
        </View>

        <View testID="compare-stage-body" class="max-w-[640px] w-full flex-1 min-h-0 mx-auto px-8 py-8 gap-6">
          {stageBody()}
        </View>
      </View>
    </LayerActive.Provider>
  );

  const mobileSheet = (
    <MobileSheet
      open={isCompareOpen()}
      onClose={close}
      title={tr("Compare Agents", "智能体并行对比")}
      subtitle={tr("Run the same task in several sessions at once", "把同一任务交给多个智能体并行处理")}
      footer={
        <Button
          label={tr("Launch Comparison", "开始并行对比")}
          variant="primary"
          size="lg"
          icon="agents"
          disabled={!effectiveTask()}
          onPress={() => void run()}
          class="w-full"
        />
      }
    >
      <Scroll class="max-h-112" contentClass="px-4 pb-4 pt-1" keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled">
        {body(true)}
      </Scroll>
    </MobileSheet>
  );

  return (
    <If when={platform.desktop && !compactLayout()} else={mobileSheet}>
      {desktopStage}
    </If>
  );
}
