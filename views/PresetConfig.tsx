import { batch, cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { thinkingText, tr } from "../lib/i18n";
import { normalizeGitHubRepo, normalizeRssUrl, type PresetDefinition, type PresetProbeResult } from "../lib/persona-presets";
import { COAT_IDS, type CoatId } from "../mascot/geometry";
import { coatName as coatLabel } from "./persona-coat";
import type { PersonaPresetAdoptInput } from "../pi/daemon";
import type { Model, ThinkingLevel } from "../pi/protocol";
import {
  activeAgentId,
  availableAgents,
  cachedModelConfigsForAgent,
  cachedModelsForAgent,
  cachedThinkingLevelsForAgent,
  hasProbedAgents,
  lastProject,
  pollWechatQr,
  probePersonalAgentPreset,
  startWechatQr,
} from "../store/app";
import { backend } from "../store/backend";
import { notesDir } from "../store/docs";
import { storedSessionChoice } from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { Icon } from "../ui/Icon";
import { Reveal } from "../ui/motion";
import { QrCode } from "../ui/QrCode";
import { FIELD_SURFACE, FOCUS_RING, PRESS, PRESS_SCALE } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { dedupeModelLabel } from "./ModelPicker";
import type { PersonaFormValue } from "./PersonaForm";
import { PersonaAvatar } from "./PersonaAvatar";
import {
  configChoices,
  isPlaceholderCatalog,
  modelKey,
  PersonaEnginePanel,
  pickInitialModel,
  pickInitialModelConfigs,
  reconcileThinkingLevel,
  thinkingLevelsForSelection,
} from "./PersonaEnginePanel";

/** Everything the panel's footer needs to create one preset Super Agent. */
export interface PresetPlan {
  input: PersonaPresetAdoptInput;
  ready: boolean;
  /** At most one line, and only while something really blocks the create. */
  hint?: string;
}

function usesWorkspace(preset: PresetDefinition): boolean {
  return preset.configFields.includes("workspace");
}

function ghReady(probe: PresetProbeResult | undefined): boolean {
  return Boolean(probe?.gh.installed && probe.gh.authenticated);
}

function blockingHint(preset: PresetDefinition, probe: PresetProbeResult | undefined): string | undefined {
  if (preset.id === "repo-auditor" && probe && !probe.git.installed) {
    return tr("Git was not found, so commit watching cannot be armed.", "未找到 Git，无法启用提交感知触发器。");
  }
  if (preset.id === "github-steward" && probe?.gh.installed && !probe.gh.authenticated) {
    return tr("gh is installed but not signed in; public release monitoring will be used.", "gh 已安装但未登录，将使用公开 Release 只读监控。");
  }
  return undefined;
}

/** Preset automations need an engine that can orchestrate tools; stream-only CLIs cannot. */
function canOrchestrate(agent: { available: boolean; enabled?: boolean; driver: string }): boolean {
  return agent.available && agent.enabled !== false && agent.driver !== "opencode" && agent.driver !== "cursor";
}

/**
 * A preset's own lightweight confirmation view: its name, the one or two
 * bindings the preset truly needs, and one collapsed look/engine row. The
 * preset's prepared role is never editable here — the generic persona presets
 * that used to overwrite it are gone for good.
 */
export function PresetConfig(props: {
  preset: PresetDefinition;
  busy: () => boolean;
  /** The panel's live preview reads this same value. */
  onFormValue: (value: PersonaFormValue) => void;
  /** The footer reads this: null tells it nothing can be created yet. */
  onPlan: (plan: PresetPlan) => void;
  /** Enter inside the single-line name field means the same thing as the footer. */
  onSubmit?: () => void;
}) {
  const preset = props.preset;
  const name = signal(preset.shortName());
  const coat = signal<CoatId>(preset.preferredCoat);
  const engine = signal(activeAgentId());
  const lookEngineOpen = signal(false);
  const selectedModel = signal<Model | undefined>(undefined);
  const selectedThinking = signal<ThinkingLevel | undefined>(undefined);
  const selectedConfigs = signal<Record<string, string | boolean>>({});

  const workspace = signal(lastProject() ?? "");
  const githubRepo = signal("");
  const docsFolder = signal(notesDir());
  const customRssUrl = signal("");
  const topicPacks = signal<string[]>(preset.topicPacks?.map((pack) => pack.id) ?? []);
  const probe = signal<PresetProbeResult | undefined>(undefined);
  const qrUrl = signal("");
  const qrToken = signal("");
  const qrStatus = signal<"idle" | "waiting" | "connected">("idle");
  const qrNotice = signal("");
  let probeSeq = 0;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let qrPollTimer: ReturnType<typeof setTimeout> | undefined;
  let qrPollGeneration = 0;
  let engineSeeded = false;

  const engines = () => availableAgents().filter(canOrchestrate);
  const currentEngine = () => engines().find((agent) => agent.id === engine()) ?? engines()[0];
  const engineModels = () => cachedModelsForAgent(engine());
  const coldCatalog = () => isPlaceholderCatalog(engineModels());
  const availableThinking = () => thinkingLevelsForSelection(currentEngine(), selectedModel(), cachedThinkingLevelsForAgent(engine()));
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
    const levels = thinkingLevelsForSelection(agent, model, cachedLevels);
    const thinking = reconcileThinkingLevel(undefined, levels, pref?.thinkingLevel);
    const configs = isPlaceholderCatalog(models) ? {} : pickInitialModelConfigs(cachedConfigs, pref?.modelConfigs);
    batch(() => {
      selectedModel.set(model);
      selectedThinking.set(thinking);
      selectedConfigs.set(configs);
    });
  };

  // Pick the active engine when it can orchestrate, otherwise the first one that can.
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

  // Hydrate or reconcile when a background prewarm pushes a real catalog into the store.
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

  const chooseEngine = (agentId: string) => {
    if (engine() === agentId) return;
    engine.set(agentId);
    hydrateForEngine(agentId);
  };

  const chooseModel = (model: Model) => {
    const agent = currentEngine();
    const levels = thinkingLevelsForSelection(agent, model, cachedThinkingLevelsForAgent(engine()));
    const nextThinking = reconcileThinkingLevel(selectedThinking(), levels, storedSessionChoice(engine())?.thinkingLevel);
    batch(() => {
      selectedModel.set(model);
      selectedThinking.set(nextThinking);
    });
  };

  const chooseConfig = (configId: string, value: string | boolean) => {
    selectedConfigs.update((prev) => ({ ...prev, [configId]: value }));
  };

  const modelSummary = () => {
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

  const effectiveRepo = () => normalizeGitHubRepo(githubRepo()) ?? probe()?.git.repo ?? "";
  const starterList = () => {
    const chosen = new Set(topicPacks());
    const customFeed = normalizeRssUrl(customRssUrl());
    return preset.starterTriggers
      .filter((trigger) => !trigger.ghOnly || ghReady(probe()))
      .filter((trigger) => !trigger.topicPackId || chosen.has(trigger.topicPackId))
      .filter((trigger) => !trigger.requiresCustomFeed || customFeed);
  };

  const refreshProbe = async () => {
    const seq = ++probeSeq;
    const dir = workspace().trim();
    try {
      const result = await probePersonalAgentPreset({ presetId: preset.id, ...(dir ? { workspace: dir } : {}) });
      if (seq !== probeSeq) return;
      probe.set(result);
      if (!githubRepo().trim() && result.git.repo) githubRepo.set(result.git.repo);
    } catch {
      if (seq === probeSeq) probe.set(undefined);
    }
  };

  const scheduleProbe = () => {
    probeSeq += 1;
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = setTimeout(() => void refreshProbe(), 250);
  };

  const pickWorkspace = async () => {
    const picked = await backend().pickFolder(tr("Choose a workspace", "选择工作目录"));
    if (!picked) return;
    workspace.set(picked);
    scheduleProbe();
  };

  const pickDocsFolder = async () => {
    const picked = await backend().pickFolder(tr("Choose a docs folder", "选择文档目录"));
    if (picked) docsFolder.set(picked);
  };

  const topicEnabled = (id: string) => topicPacks().includes(id);
  const toggleTopic = (id: string) => {
    topicPacks.set(topicEnabled(id) ? topicPacks().filter((pack) => pack !== id) : [...topicPacks(), id]);
  };

  const clearQrTimers = () => {
    if (qrPollTimer) {
      clearTimeout(qrPollTimer);
      qrPollTimer = undefined;
    }
  };

  const pollQrLoop = async (generation: number) => {
    const token = qrToken();
    if (!token || qrStatus() === "connected" || generation !== qrPollGeneration) return;
    try {
      const result = await pollWechatQr(token);
      if (generation !== qrPollGeneration) return;
      if (result.status === "connected") {
        qrStatus.set("connected");
        return;
      }
      if (result.status === "expired") {
        qrStatus.set("idle");
        qrUrl.set("");
        qrNotice.set(tr("QR code expired. Start again.", "二维码已过期，请重新开始。"));
        return;
      }
    } catch {
      // A QR poll that cannot reach the daemon simply waits for the next tick.
    }
    qrPollTimer = setTimeout(() => void pollQrLoop(generation), 2000);
  };

  const startQrLogin = async () => {
    qrPollGeneration += 1;
    const generation = qrPollGeneration;
    clearQrTimers();
    try {
      const result = await startWechatQr();
      if (generation !== qrPollGeneration) return;
      qrUrl.set(result.qrUrl);
      qrToken.set(result.qrToken);
      qrStatus.set("waiting");
      qrNotice.set("");
      void pollQrLoop(generation);
    } catch {
      if (generation !== qrPollGeneration) return;
      qrStatus.set("idle");
      qrUrl.set("");
      qrToken.set("");
      qrNotice.set(tr("WeChat QR login could not start. Check the session daemon and try again.", "无法启动微信扫码登录。请检查会话守护进程后重试。"));
    }
  };

  cleanup(() => {
    qrPollGeneration += 1;
    clearQrTimers();
    if (probeTimer) clearTimeout(probeTimer);
    probeSeq += 1;
  });

  if (preset.configFields.some((field) => field === "workspace" || field === "githubRepo")) {
    scheduleProbe();
  }

  const selectedAgentCanUseTools = () => engines().some((agent) => agent.id === engine());
  const noOrchestrationEngine = () => hasProbedAgents() && engines().length === 0;

  const canCreate = () => {
    if (props.busy() || !name().trim() || !selectedAgentCanUseTools()) return false;
    if (preset.id === "repo-auditor" && !workspace().trim()) return false;
    if (preset.id === "github-steward" && !effectiveRepo()) return false;
    if (preset.id === "tech-radar" && !topicPacks().length && !normalizeRssUrl(customRssUrl())) return false;
    return true;
  };

  const currentValue = (): PersonaFormValue => {
    const model = selectedModel();
    const hasRealModel = Boolean(model && !coldCatalog() && model.provider !== "unknown");
    const levels = availableThinking();
    const thinking = hasRealModel && levels.length > 1 ? selectedThinking() : undefined;
    const configs = hasRealModel && visibleModelConfigs().length > 0 ? selectedConfigs() : undefined;
    return {
      name: name(),
      description: preset.tagline(),
      coat: coat(),
      agentId: engine(),
      ...(hasRealModel && model ? { model: { provider: model.provider, id: model.id } } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      ...(configs && Object.keys(configs).length ? { modelConfigs: configs } : {}),
    };
  };

  const plan = (): PresetPlan => {
    const value = currentValue();
    const input: PersonaPresetAdoptInput = {
      presetId: preset.id,
      name: value.name.trim() || preset.shortName(),
      description: preset.tagline(),
      coat: value.coat,
      ...(value.agentId ? { agentId: value.agentId } : {}),
      ...(value.model ? { model: value.model } : {}),
      ...(value.thinkingLevel ? { thinkingLevel: value.thinkingLevel } : {}),
      ...(value.modelConfigs && Object.keys(value.modelConfigs).length ? { modelConfigs: value.modelConfigs } : {}),
      runtimeMode: preset.recommendedRuntimeMode,
      config: {
        ...(usesWorkspace(preset) && workspace().trim() ? { workspace: workspace().trim() } : {}),
        ...(preset.id === "github-steward" && effectiveRepo() ? { githubRepo: effectiveRepo() } : {}),
        ...(preset.id === "docs-notes" ? { docsFolder: docsFolder().trim() } : {}),
        ...(preset.id === "tech-radar"
          ? { topicPacks: topicPacks(), ...(normalizeRssUrl(customRssUrl()) ? { customRssUrl: normalizeRssUrl(customRssUrl()) } : {}) }
          : {}),
        ...(preset.id === "wechat-companion" ? { wechatQr: true } : {}),
      },
      selectedTriggerKeys: starterList().map((trigger) => trigger.key),
      triggerTitles: Object.fromEntries(starterList().map((trigger) => [trigger.key, trigger.title()])),
    };
    const hint = canCreate() ? undefined : blockingHint(preset, probe());
    return { input, ready: canCreate(), ...(hint ? { hint } : {}) };
  };

  effect(() => props.onFormValue(currentValue()));
  effect(() => props.onPlan(plan()));

  const submitIfReady = () => {
    if (canCreate()) props.onSubmit?.();
  };

  const coatName = () => coatLabel(coat());

  const folderRow = (
    value: () => string,
    setValue: (value: string) => void,
    pick: () => void,
    testID: string,
    label: string | undefined,
    placeholder: string,
    onChange?: () => void,
    accessibility?: string,
  ) => (
    <View class="gap-1">
      {label ? <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{label}</Text> : null}
      <View class="flex-row gap-1.5">
        <Input
          value={value()}
          placeholder={placeholder}
          accessibilityLabel={accessibility ?? label}
          testID={`${testID}-input`}
          onChange={({ value: next }) => {
            setValue(next);
            onChange?.();
          }}
          onSubmit={submitIfReady}
          class={`${uiHeight(30)} min-w-0 flex-1 rounded-lg corner-squircle px-2.5 ${uiType("sm")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />
        <BaseButton
          testID={`${testID}-pick`}
          onPress={pick}
          accessibilityLabel={tr("Choose folder", "选择文件夹")}
          class={`${uiHeight(30)} w-[30px] shrink-0 items-center justify-center rounded-lg corner-squircle ${FIELD_SURFACE} ${PRESS} ${FOCUS_RING} hover:bg-accent`}
        >
          <Icon name="folder" size={14} tone="muted-foreground" />
        </BaseButton>
      </View>
    </View>
  );

  return (
    <View testID="preset-config" class="gap-3">
      <View class="gap-1.5">
        <Input
          autoFocus
          value={name()}
          placeholder={tr("Name", "名字")}
          accessibilityLabel={tr("Super Agent name", "Super Agent 名称")}
          testID="preset-name-input"
          onChange={({ value }) => name.set(value)}
          onSubmit={submitIfReady}
          class={`${uiHeight(32)} w-full rounded-lg corner-squircle px-3 ${uiType("base")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />
      </View>

      {preset.id === "github-steward" ? (
        <View class="gap-1">
          <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("GitHub repository", "GitHub 仓库")}</Text>
          <Input
            value={githubRepo()}
            placeholder="owner/repo"
            accessibilityLabel={tr("GitHub repository", "GitHub 仓库")}
            testID="preset-github-repo-input"
            onChange={({ value }) => githubRepo.set(value)}
            onSubmit={submitIfReady}
            class={`${uiHeight(30)} rounded-lg corner-squircle px-2.5 ${uiType("sm")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
          />
        </View>
      ) : null}

      {usesWorkspace(preset)
        ? folderRow(
            workspace,
            (value) => workspace.set(value),
            () => void pickWorkspace(),
            "preset-workspace",
            preset.id === "github-steward" ? tr("Workspace (optional)", "工作目录（可选）") : tr("Workspace", "工作目录"),
            "/path/to/repo",
            scheduleProbe,
          )
        : null}

      {preset.id === "docs-notes" ? (
        <View class="gap-1">
          <View class="flex-row items-center justify-between gap-2">
            <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("Docs folder", "文档目录")}</Text>
            <BaseButton testID="preset-docs-folder-default" onPress={() => docsFolder.set(notesDir())} class={`rounded-full px-1.5 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
              <Text class={`${uiType("2xs")} text-subtle`}>{tr("Use pipi docs", "使用 pipi 文档目录")}</Text>
            </BaseButton>
          </View>
          {folderRow(docsFolder, (value) => docsFolder.set(value), () => void pickDocsFolder(), "preset-docs-folder", undefined, notesDir(), undefined, tr("Docs folder", "文档目录"))}
        </View>
      ) : null}

      {preset.id === "tech-radar" ? (
        <View class="gap-1.5">
          <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("Radar topics", "情报主题")}</Text>
          <View class="flex-row flex-wrap gap-1.5">
            {(preset.topicPacks ?? []).map((pack) => {
              const enabled = () => topicEnabled(pack.id);
              return (
                <BaseButton
                  testID={`preset-topic-${pack.id}`}
                  role="checkbox"
                  selected={enabled()}
                  onPress={() => toggleTopic(pack.id)}
                  class={`${uiHeight(26)} flex-row items-center gap-1 rounded-full border-[0.5px] px-2 ${PRESS} ${FOCUS_RING} ${
                    enabled() ? "border-primary/45 bg-brand-soft/40" : "border-hairline bg-card hover:bg-accent"
                  }`}
                >
                  <Icon name={enabled() ? "check" : "minus"} size={10} tone={enabled() ? "brand" : "subtle"} />
                  <Text class={`${uiType("xs")} ${enabled() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{pack.title()}</Text>
                </BaseButton>
              );
            })}
          </View>
          <Input
            value={customRssUrl()}
            placeholder="https://example.com/feed.xml"
            accessibilityLabel={tr("Custom RSS feed", "自定义 RSS 订阅源")}
            testID="preset-custom-rss-input"
            onChange={({ value }) => customRssUrl.set(value)}
            onSubmit={submitIfReady}
            class={`${uiHeight(30)} rounded-lg corner-squircle px-2.5 ${uiType("sm")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
          />
          {customRssUrl().trim() && !normalizeRssUrl(customRssUrl()) ? (
            <Text class={`${uiType("xs")} text-warning`}>{tr("Enter a valid http(s) RSS or Atom URL.", "请输入有效的 http(s) RSS 或 Atom URL。")}</Text>
          ) : null}
        </View>
      ) : null}

      {preset.id === "wechat-companion" ? (
        <View class="gap-1.5">
          <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("WeChat connection", "微信连接")}</Text>
          {qrStatus() === "connected" ? (
            <View class="flex-row items-center gap-2 rounded-lg border-[0.5px] border-success/30 bg-success/5 px-3 py-2">
              <Icon name="check" size={14} tone="success" />
              <Text class={`${uiType("xs")} font-medium text-success`}>{tr("Connected to WeChat", "已连接微信")}</Text>
            </View>
          ) : qrUrl() ? (
            <View class="items-center gap-2 rounded-lg border-[0.5px] border-hairline bg-card p-3">
              <QrCode value={qrUrl()} size={160} label={tr("WeChat QR code", "微信二维码")} />
              <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Scan with WeChat", "请用手机微信扫一扫")}</Text>
            </View>
          ) : (
            <BaseButton
              testID="preset-wechat-qr-start"
              onPress={() => void startQrLogin()}
              class={`${uiHeight(36)} w-full flex-row items-center justify-center gap-1.5 rounded-lg border-[0.5px] border-hairline bg-card ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="qr" size={15} tone="muted-foreground" />
              <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Show QR code", "显示二维码")}</Text>
            </BaseButton>
          )}
        </View>
      ) : null}

      {qrNotice() ? <Text class={`${uiType("xs")} text-warning`}>{qrNotice()}</Text> : null}

      <If when={noOrchestrationEngine()}>
        <View testID="preset-no-orchestration-engine" class="flex-row items-start gap-1.5 rounded-lg border-[0.5px] border-warning/30 bg-warning/5 px-2.5 py-2">
          <Icon name="info" size={12} tone="warning" class="mt-0.5" />
          <Text class={`min-w-0 flex-1 ${uiType("xs")} leading-relaxed text-muted-foreground`}>
            {tr("No engine with agent-tool orchestration is available. Enable Pi, Claude Code, Codex, or an ACP agent first.", "没有支持智能体工具编排的引擎。请先启用 Pi、Claude Code、Codex 或任一 ACP 智能体。")}
          </Text>
        </View>
      </If>

      {engines().length >= 1 ? (
        <View class="overflow-hidden rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/70">
          <BaseButton
            testID="preset-look-engine-toggle"
            accessibilityLabel={lookEngineOpen() ? tr("Collapse look and engine", "收起外观与引擎") : tr("Expand look and engine", "展开外观与引擎")}
            onPress={() => lookEngineOpen.set(!lookEngineOpen())}
            class={`${uiHeight(36)} w-full flex-row items-center gap-2 px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <View class="size-6 shrink-0 items-center justify-center overflow-hidden rounded-full bg-sunken">
              <PersonaAvatar coat={coat()} size={20} still />
            </View>
            <Text class={`shrink-0 ${uiType("xs")} font-medium text-foreground`}>{tr("Look & engine", "外观与引擎")}</Text>
            <View class="min-w-0 flex-1 flex-row items-center justify-end gap-1">
              <Text class={`truncate ${uiType("xs")} text-muted-foreground`}>{`${coatName()} · ${currentEngine()?.name ?? ""} · ${modelSummary()}`}</Text>
              <Icon name={lookEngineOpen() ? "chevronDown" : "chevronRight"} size={11} tone="subtle" />
            </View>
          </BaseButton>
          <Reveal open={lookEngineOpen()} offset={-4}>
            <View class="gap-2.5 border-t-[0.5px] border-hairline px-2.5 py-2.5">
              <View testID="preset-coat-picker" class="flex-row flex-wrap gap-1">
                {COAT_IDS.map((id) => {
                  const selected = () => coat() === id;
                  const label = () => coatLabel(id);
                  return (
                    <BaseButton
                      testID={`preset-coat-${id}`}
                      role="radio"
                      selected={selected()}
                      accessibilityLabel={label()}
                      onPress={() => coat.set(id)}
                      class={`size-8 items-center justify-center rounded-xl corner-squircle border ${PRESS} ${FOCUS_RING} ${
                        selected() ? "border-hairline-hover bg-card shadow-raised" : "border-transparent hover:bg-accent"
                      }`}
                    >
                      <PersonaAvatar size={23} coat={id} mood={selected() ? "happy" : "idle"} still={!selected()} accessibilityLabel={label()} />
                    </BaseButton>
                  );
                })}
              </View>
              <Scroll horizontal class="w-full" contentClass="flex-row gap-1 pb-1">
                {engines().map((agent) => {
                  const selected = () => engine() === agent.id;
                  return (
                    <BaseButton
                      testID={`preset-engine-${agent.id}`}
                      role="radio"
                      selected={selected()}
                      accessibilityLabel={agent.name}
                      onPress={() => chooseEngine(agent.id)}
                      class={`${uiHeight(26)} shrink-0 flex-row items-center gap-1.5 rounded-full border-[0.5px] px-2.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
                        selected() ? "border-hairline-hover bg-card shadow-field dark:bg-card" : "border-transparent hover:bg-accent"
                      }`}
                    >
                      <AgentLogo id={agent.id} size={13} />
                      <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{agent.name}</Text>
                    </BaseButton>
                  );
                })}
              </Scroll>
              <PersonaEnginePanel
                headerMode="compact"
                active={() => lookEngineOpen()}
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
                testIDPrefix="preset"
              />
            </View>
          </Reveal>
        </View>
      ) : null}

      {blockingHint(preset, probe()) ? (
        <View class="flex-row items-start gap-1.5">
          <Icon name="info" size={12} tone="warning" class="mt-0.5" />
          <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>{blockingHint(preset, probe())}</Text>
        </View>
      ) : null}
    </View>
  );
}
