import { cleanup, effect, signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { tr } from "../lib/i18n";
import { normalizeGitHubRepo, normalizeRssUrl, type PresetDefinition, type PresetProbeResult } from "../lib/persona-presets";
import type { PersonaPresetAdoptInput } from "../pi/daemon";
import {
  activeAgentId,
  lastProject,
  pollWechatQr,
  probePersonalAgentPreset,
  startWechatQr,
} from "../store/app";
import { backend } from "../store/backend";
import { notesDir } from "../store/docs";
import { Icon } from "../ui/Icon";
import { QrCode } from "../ui/QrCode";
import { FIELD_SURFACE, FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { PersonaForm, type PersonaFormValue } from "./PersonaForm";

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

/**
 * The configure view for one preset: the shared form's name / look / engine,
 * then only the fields this preset cannot work without. The starter
 * automations are armed by default, exactly as the panel previews them.
 */
export function PresetConfig(props: {
  preset: PresetDefinition;
  busy: () => boolean;
  /** The panel's live preview reads this same value. */
  onFormValue: (value: PersonaFormValue) => void;
  /** The footer reads this: null tells it nothing can be created yet. */
  onPlan: (plan: PresetPlan) => void;
}) {
  const preset = props.preset;
  const form = signal<PersonaFormValue | undefined>(undefined);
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

  const effectiveRepo = () => normalizeGitHubRepo(githubRepo()) ?? probe()?.git.repo ?? "";
  const agentId = () => {
    const agents = probe()?.agents ?? [];
    const active = agents.find((agent) => agent.id === activeAgentId() && agent.available && agent.supportsTools);
    return (active ?? agents.find((agent) => agent.available && agent.supportsTools))?.id;
  };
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
    const result = await startWechatQr();
    if (generation !== qrPollGeneration) return;
    qrUrl.set(result.qrUrl);
    qrToken.set(result.qrToken);
    qrStatus.set("waiting");
    qrNotice.set("");
    void pollQrLoop(generation);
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

  const canCreate = () => {
    if (props.busy() || !form()?.name.trim()) return false;
    if (preset.id === "repo-auditor" && !workspace().trim()) return false;
    if (preset.id === "github-steward" && !effectiveRepo()) return false;
    if (preset.id === "tech-radar" && !topicPacks().length && !normalizeRssUrl(customRssUrl())) return false;
    return true;
  };

  const plan = (): PresetPlan => {
    const value = form();
    const input: PersonaPresetAdoptInput = {
      presetId: preset.id,
      name: value?.name.trim() || preset.shortName(),
      description: value?.description.trim() || preset.tagline(),
      ...(value ? { coat: value.coat } : {}),
      ...(value?.agentId ? { agentId: value.agentId } : {}),
      ...(value?.model ? { model: value.model } : {}),
      ...(value?.thinkingLevel ? { thinkingLevel: value.thinkingLevel } : {}),
      ...(value?.modelConfigs && Object.keys(value.modelConfigs).length ? { modelConfigs: value.modelConfigs } : {}),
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

  return (
    <View testID="preset-config" class="gap-3">
      <PersonaForm
        embedded
        active={() => true}
        initialName={preset.shortName()}
        initialDescription={preset.tagline()}
        initialCoat={preset.preferredCoat}
        initialEngine={agentId() ?? activeAgentId()}
        busy={props.busy}
        onChange={(value) => {
          form.set(value);
          props.onFormValue(value);
        }}
        testIDPrefix="persona"
      />

      {usesWorkspace(preset) ? (
        <View class="gap-1">
          <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>
            {preset.id === "github-steward" ? tr("Workspace (optional)", "工作目录（可选）") : tr("Workspace", "工作目录")}
          </Text>
          <View class="flex-row gap-1.5">
            <Input
              value={workspace()}
              placeholder="/path/to/repo"
              accessibilityLabel={tr("Preset workspace", "预设工作目录")}
              testID="preset-workspace-input"
              onChange={({ value }) => {
                workspace.set(value);
                scheduleProbe();
              }}
              class={`${uiHeight(30)} min-w-0 flex-1 rounded-lg corner-squircle px-2.5 ${uiType("sm")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
            />
            <BaseButton testID="preset-workspace-pick" onPress={() => void pickWorkspace()} class={`${uiHeight(30)} flex-row items-center rounded-lg px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
              <Icon name="folder" size={14} tone="muted-foreground" />
            </BaseButton>
          </View>
        </View>
      ) : null}

      {preset.id === "docs-notes" ? (
        <View class="gap-1">
          <View class="flex-row items-center justify-between gap-2">
            <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("Docs folder", "文档目录")}</Text>
            <BaseButton testID="preset-docs-folder-default" onPress={() => docsFolder.set(notesDir())} class={`rounded-full px-1.5 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
              <Text class={`${uiType("2xs")} text-subtle`}>{tr("Use pipi docs", "使用 pipi 文档目录")}</Text>
            </BaseButton>
          </View>
          <View class="flex-row gap-1.5">
            <Input
              value={docsFolder()}
              placeholder={notesDir()}
              accessibilityLabel={tr("Docs folder", "文档目录")}
              testID="preset-docs-folder-input"
              onChange={({ value }) => docsFolder.set(value)}
              class={`${uiHeight(30)} min-w-0 flex-1 rounded-lg corner-squircle px-2.5 ${uiType("sm")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
            />
            <BaseButton testID="preset-docs-folder-pick" onPress={() => void pickDocsFolder()} class={`${uiHeight(30)} flex-row items-center rounded-lg px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
              <Icon name="folder" size={14} tone="muted-foreground" />
            </BaseButton>
          </View>
        </View>
      ) : null}

      {preset.id === "tech-radar" ? (
        <View class="gap-2">
          <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("Radar topics", "情报主题")}</Text>
          <View class="gap-1.5">
            {(preset.topicPacks ?? []).map((pack) => {
              const enabled = () => topicEnabled(pack.id);
              return (
                <BaseButton
                  testID={`preset-topic-${pack.id}`}
                  role="checkbox"
                  selected={enabled()}
                  onPress={() => toggleTopic(pack.id)}
                  class={`flex-row items-center gap-2 rounded-lg border-[0.5px] px-2 py-1.5 text-left ${PRESS} ${FOCUS_RING} ${enabled() ? "border-primary/45 bg-brand-soft/40" : "border-hairline bg-card"}`}
                >
                  <Icon name={enabled() ? "check" : "minus"} size={12} tone={enabled() ? "brand" : "subtle"} />
                  <Text class={`${uiType("xs")} font-medium text-foreground`}>{pack.title()}</Text>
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
            class={`${uiHeight(30)} rounded-lg corner-squircle px-2.5 ${uiType("sm")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
          />
          {customRssUrl().trim() && !normalizeRssUrl(customRssUrl()) ? (
            <Text class={`${uiType("xs")} text-warning`}>{tr("Enter a valid http(s) RSS or Atom URL.", "请输入有效的 http(s) RSS 或 Atom URL。")}</Text>
          ) : null}
        </View>
      ) : null}

      {preset.id === "github-steward" ? (
        <View class="gap-1">
          <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("GitHub repository", "GitHub 仓库")}</Text>
          <Input
            value={githubRepo()}
            placeholder="owner/repo"
            accessibilityLabel={tr("GitHub repository", "GitHub 仓库")}
            testID="preset-github-repo-input"
            onChange={({ value }) => githubRepo.set(value)}
            class={`${uiHeight(30)} rounded-lg corner-squircle px-2.5 ${uiType("sm")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
          />
        </View>
      ) : null}

      {preset.id === "wechat-companion" ? (
        <View class="gap-2">
          <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("WeChat connection", "微信连接")}</Text>
          {qrStatus() === "connected" ? (
            <View class="items-center gap-1.5 rounded-lg border-[0.5px] border-success/30 bg-success/5 p-3">
              <Icon name="check" size={16} tone="success" />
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
              class={`w-full items-center gap-1 rounded-lg border-[0.5px] border-hairline bg-card p-3 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="qr" size={20} tone="muted-foreground" />
              <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Show QR code", "显示二维码")}</Text>
            </BaseButton>
          )}
        </View>
      ) : null}

      {qrNotice() ? <Text class={`${uiType("xs")} text-warning`}>{qrNotice()}</Text> : null}

      {blockingHint(preset, probe()) ? (
        <View class="flex-row items-start gap-1.5">
          <Icon name="info" size={12} tone="warning" class="mt-0.5" />
          <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>{blockingHint(preset, probe())}</Text>
        </View>
      ) : null}
    </View>
  );
}
