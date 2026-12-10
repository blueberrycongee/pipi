import { batch, cleanup, effect, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Popover } from "nsh/base";
import { thinkingText, tr } from "../lib/i18n";
import { normalizeGitHubRepo, normalizeRssUrl, type PresetDefinition, type PresetProbeResult } from "../lib/persona-presets";
import type { CoatId } from "../mascot/geometry";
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
  prewarmAgentCatalog,
  probePersonalAgentPreset,
  startWechatQr,
} from "../store/app";
import { backend } from "../store/backend";
import { notesDir } from "../store/docs";
import { storedSessionChoice } from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { SettingGroup, SettingRow, TextField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { QrCode } from "../ui/QrCode";
import { FIELD_SURFACE, FOCUS_RING, POPUP, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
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
 * In-place preset configuration inside the compact New Super Agent modal:
 * 56px clickable avatar + name/tagline header, the preset's own minimal
 * bindings, and the single Engine & Model capsule row with the 48px icon-rail
 * popover.
 */
export function PresetConfig(props: {
  preset: PresetDefinition;
  busy: () => boolean;
  onPlan: (plan: PresetPlan) => void;
  onSubmit?: () => void;
}) {
  const preset = props.preset;
  const name = signal(preset.shortName());
  const coat = signal<CoatId>(preset.preferredCoat);
  const avatarHovered = signal(false);
  const avatarPopoverOpen = signal(false);
  const enginePopoverOpen = signal(false);
  const engine = signal(activeAgentId());
  const selectedModel = signal<Model | undefined>(undefined);
  const selectedThinking = signal<ThinkingLevel | undefined>(undefined);
  const selectedConfigs = signal<Record<string, string | boolean>>({});

  effect(() => {
    if (!enginePopoverOpen()) return;
    const agentId = engine();
    if (agentId) void prewarmAgentCatalog(agentId);
  });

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
  const availableThinking = () => effectiveThinkingLevelsForSelection(currentEngine(), selectedModel(), cachedThinkingLevelsForAgent(engine()));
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

  const plan = (): PresetPlan => {
    const model = selectedModel();
    const hasRealModel = Boolean(model && !coldCatalog() && model.provider !== "unknown");
    const levels = availableThinking();
    const thinking = levels.length > 1 ? selectedThinking() : undefined;
    const configs = hasRealModel && visibleModelConfigs().length > 0 ? selectedConfigs() : undefined;
    const input: PersonaPresetAdoptInput = {
      presetId: preset.id,
      name: name().trim() || preset.shortName(),
      description: preset.tagline(),
      coat: coat(),
      ...(engine() ? { agentId: engine() } : {}),
      ...(hasRealModel && model ? { model: { provider: model.provider, id: model.id } } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      ...(configs && Object.keys(configs).length ? { modelConfigs: configs } : {}),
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

  effect(() => props.onPlan(plan()));

  const submitIfReady = () => {
    if (canCreate()) props.onSubmit?.();
  };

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
        <TextField
          testID={`${testID}-input`}
          value={value()}
          placeholder={placeholder}
          label={accessibility ?? label ?? placeholder}
          onChange={(next) => {
            setValue(next);
            onChange?.();
          }}
          onSubmit={submitIfReady}
          class="min-w-0 flex-1"
          inputClass="h-8 text-sm"
        />
        <BaseButton
          testID={`${testID}-pick`}
          onPress={pick}
          accessibilityLabel={tr("Choose folder", "选择文件夹")}
          class={`size-8 shrink-0 items-center justify-center rounded-lg corner-squircle ${FIELD_SURFACE} ${PRESS} ${FOCUS_RING} hover:bg-accent`}
        >
          <Icon name="folder" size={14} tone="muted-foreground" />
        </BaseButton>
      </View>
    </View>
  );

  return (
    <View testID="preset-config" class="w-full gap-4">
      {/* Compact IM contact identity header */}
      <View testID="preset-identity-header" class="flex-row items-center gap-3.5">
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
              testID="preset-avatar-trigger"
              accessibilityLabel={tr("Choose avatar", "选择头像")}
              onMouseEnter={() => avatarHovered.set(true)}
              onMouseLeave={() => avatarHovered.set(false)}
              class={`group relative size-14 shrink-0 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card shadow-raised ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
            >
              <View class="size-full items-center justify-center overflow-hidden rounded-full">
                <PersonaAvatar coat={coat} mood={avatarHovered() ? "happy" : "idle"} size={42} />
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
            testID="preset-coat-picker"
            coatTestID={(id) => `preset-coat-${id}`}
            coat={coat}
            onChooseCoat={(id) => coat.set(id)}
            tile="md"
          />
        </Popover>

        <View class="min-w-0 flex-1 gap-1.5">
          <TextField
            testID="preset-name-input"
            autoFocus
            value={name()}
            placeholder={tr("Name", "名字")}
            label={tr("Super Agent name", "Super Agent 名称")}
            onChange={(value) => name.set(value)}
            onSubmit={submitIfReady}
            class="w-full"
            inputClass="h-9 font-medium"
          />
          <Text class={`px-0.5 ${uiType("xs")} leading-snug text-muted-foreground`}>{preset.tagline()}</Text>
        </View>
      </View>

      {/* Preset-specific minimal bindings */}
      <View class="gap-2.5">
        {preset.id === "github-steward" ? (
          <View class="gap-1">
            <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("GitHub repository", "GitHub 仓库")}</Text>
            <TextField
              testID="preset-github-repo-input"
              value={githubRepo()}
              placeholder="owner/repo"
              label={tr("GitHub repository", "GitHub 仓库")}
              onChange={(value) => githubRepo.set(value)}
              onSubmit={submitIfReady}
              class="w-full"
              inputClass="h-8 text-sm"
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
                    class={`${uiHeight(26)} flex-row items-center gap-1 rounded-full border-[0.5px] px-2 transition-colors duration-150 ${FOCUS_RING} ${
                      enabled() ? "border-primary/45 bg-brand-soft/40" : "border-hairline bg-card hover:bg-accent"
                    }`}
                  >
                    <Icon name={enabled() ? "check" : "minus"} size={10} tone={enabled() ? "brand" : "subtle"} />
                    <Text class={`${uiType("xs")} ${enabled() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{pack.title()}</Text>
                  </BaseButton>
                );
              })}
            </View>
            <TextField
              testID="preset-custom-rss-input"
              value={customRssUrl()}
              placeholder="https://example.com/feed.xml"
              label={tr("Custom RSS feed", "自定义 RSS 订阅源")}
              onChange={(value) => customRssUrl.set(value)}
              onSubmit={submitIfReady}
              class="w-full"
              inputClass="h-8 text-sm"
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
              <View testID="preset-wechat-connected" class="gap-1 rounded-xl corner-squircle border-[0.5px] border-success/30 bg-success/8 px-3 py-2.5">
                <View class="flex-row items-center gap-1.5">
                  <Icon name="check" size={13} tone="success" />
                  <Text class={`${uiType("xs")} font-medium text-success`}>{tr("Connected to WeChat", "已连接微信")}</Text>
                </View>
                <Text class={`${uiType("2xs")} leading-relaxed text-muted-foreground`}>
                  {tr("After you create it, copy the pairing code on the conversation page and send it to the WeChat bot.", "点击下方「创建」后，在对话页直接复制配对码发给微信机器人即可。")}
                </Text>
              </View>
            ) : qrUrl() ? (
              <View class="items-center gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card p-3">
                <QrCode value={qrUrl()} size={160} label={tr("WeChat QR code", "微信二维码")} />
                <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Scan with WeChat on your phone", "用手机微信扫一扫")}</Text>
              </View>
            ) : (
              <View class="gap-1">
                <BaseButton
                  testID="preset-wechat-qr-start"
                  onPress={() => void startQrLogin()}
                  class={`${uiHeight(34)} w-full flex-row items-center justify-center gap-1.5 rounded-lg border-[0.5px] border-hairline bg-card ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="qr" size={14} tone="muted-foreground" />
                  <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Show WeChat QR code", "显示微信二维码")}</Text>
                </BaseButton>
                <Text class={`${uiType("2xs")} text-subtle`}>{tr("You can also create first and scan later in the conversation", "也可先创建，进入对话后再扫码")}</Text>
              </View>
            )}
          </View>
        ) : null}

        {qrNotice() ? <Text class={`${uiType("xs")} text-warning`}>{qrNotice()}</Text> : null}
      </View>

      <If when={noOrchestrationEngine()}>
        <View testID="preset-no-orchestration-engine" class="flex-row items-start gap-1.5 rounded-lg border-[0.5px] border-warning/30 bg-warning/5 px-2.5 py-2">
          <Icon name="info" size={12} tone="warning" class="mt-0.5" />
          <Text class={`min-w-0 flex-1 ${uiType("xs")} leading-relaxed text-muted-foreground`}>
            {tr("No engine with agent-tool orchestration is available. Enable Pi, Claude Code, Codex, or an ACP agent first.", "没有支持智能体工具编排的引擎。请先启用 Pi、Claude Code、Codex 或任一 ACP 智能体。")}
          </Text>
        </View>
      </If>

      {/* Single Engine & Model row with 48px icon-rail popover */}
      <SettingGroup testID="preset-engine-group">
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
                testID="preset-engine-trigger"
                disabled={engines().length === 0}
                accessibilityLabel={`${tr("Engine & Model", "运行引擎与模型")}: ${currentEngine()?.name ?? ""} · ${capsuleSummary()}`}
                class={`${uiHeight(30)} max-w-[240px] shrink-0 flex-row items-center gap-1.5 rounded-md corner-squircle border-[0.5px] border-hairline bg-input px-2.5 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover disabled:opacity-45`}
              >
                <AgentLogo id={currentEngine()?.id ?? engine()} size={14} />
                <Text testID="preset-engine-summary-text" class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}>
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
              panelWidth={() => (engines().length >= 2 ? 396 : 348)}
              listMaxHeight={() => 280}
              testIDPrefix="preset"
            />
          </Popover>
        </SettingRow>
      </SettingGroup>

      {blockingHint(preset, probe()) ? (
        <View class="flex-row items-start gap-1.5 px-0.5">
          <Icon name="info" size={12} tone="warning" class="mt-0.5" />
          <Text class={`min-w-0 flex-1 ${uiType("xs")} leading-relaxed text-muted-foreground`}>{blockingHint(preset, probe())}</Text>
        </View>
      ) : null}
    </View>
  );
}
