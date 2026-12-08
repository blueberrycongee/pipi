import { cleanup, computed, effect, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { thinkingText, tr, tf } from "../lib/i18n";
import { normalizeGitHubRepo, normalizeRssUrl, visiblePersonaPresets, type PresetDefinition, type PresetProbeResult } from "../lib/persona-presets";
import {
  activeAgentId,
  adoptPersonalAgentPreset,
  disconnectWechat,
  lastProject,
  pollWechatQr,
  probePersonalAgentPreset,
  sendPersonalAgentPresetKickoff,
  startWechatQr,
  toast,
} from "../store/app";
import { backend } from "../store/backend";
import { notesDir } from "../store/docs";
import { openDaemonSessionTab } from "../store/tabs";
import { Icon } from "../ui/Icon";
import { QrCode } from "../ui/QrCode";
import { FIELD_SURFACE, FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { PersonaAvatar } from "./PersonaAvatar";

/** Shared with the create dialog so Escape can step out of confirmation before closing the layer. */
export const presetGalleryStage = signal<"gallery" | "adopt">("gallery");

function ghReady(probe: PresetProbeResult | undefined): boolean {
  return Boolean(probe?.gh.installed && probe.gh.authenticated);
}

function usesWorkspace(preset: PresetDefinition | undefined): boolean {
  return preset?.configFields.includes("workspace") === true;
}

function triggerListFor(
  preset: PresetDefinition | undefined,
  probe: PresetProbeResult | undefined,
  topicPacks: readonly string[],
  customRssUrl: string,
) {
  const chosenPacks = new Set(topicPacks);
  const customFeed = normalizeRssUrl(customRssUrl);
  return (preset?.starterTriggers ?? [])
    .filter((trigger) => !trigger.ghOnly || ghReady(probe))
    .filter((trigger) => !trigger.topicPackId || chosenPacks.has(trigger.topicPackId))
    .filter((trigger) => !trigger.requiresCustomFeed || customFeed);
}

/** Human one-line dependency/downgrade guidance: informational, never a hard blocker unless the preset truly cannot bind. */
function dependencyNotes(preset: PresetDefinition | undefined, probe: PresetProbeResult | undefined, workspace: string, githubRepo: string): string[] {
  if (!preset) return [];
  const notes: string[] = [];
  if (preset.id === "repo-auditor" && !workspace.trim()) notes.push(tr("Choose a folder first.", "先选择一个工作目录。"));
  if (preset.id === "repo-auditor") {
    if (probe?.workspace && probe.git.installed && probe.git.isRepository === false) {
      notes.push(tr("This folder is not a Git repository; file watching will be used instead.", "该目录不是 Git 仓库，将降级为文件变更监听。"));
    }
    if (probe && !probe.git.installed) notes.push(tr("Git was not found; the commit-aware trigger cannot be armed.", "未找到 Git，无法启用提交感知触发器。"));
  }
  if (preset.id === "github-steward") {
    if (!normalizeGitHubRepo(githubRepo) && !probe?.git.repo) {
      notes.push(tr("Enter the repository as owner/repo, or choose a Git workspace with a GitHub origin.", "请输入 owner/repo，或选择 origin 指向 GitHub 的 Git 工作区。"));
    }
    if (probe?.gh.installed && !probe.gh.authenticated) {
      notes.push(tr("gh is installed but not signed in; public release monitoring will be used.", "gh 已安装但未登录，将使用公开 Release 只读监控。"));
    } else if (probe && !probe.gh.installed) {
      notes.push(tr("gh was not found; public release monitoring will be used.", "未找到 gh，将使用公开 Release 只读监控。"));
    }
  }
  return notes;
}

/**
 * Preset gallery and Zero-Form adoption card. Both stages deliberately
 * stay inside the same FloatingLayer surface.
 */
export function PresetGallery(props: { onCustom: () => void; onImport: () => void; onClose: () => void }) {
  const presets = visiblePersonaPresets();
  const stage = presetGalleryStage;
  const selectedId = signal(presets[0]?.id ?? "repo-auditor");
  const displayName = signal(presets[0]?.shortName() ?? "");
  const workspace = signal(lastProject() ?? "");
  const githubRepo = signal("");
  const docsFolder = signal(notesDir());
  const customRssUrl = signal("");
  const topicPacks = signal<string[]>(presets.find((candidate) => candidate.id === selectedId())?.topicPacks?.map((pack) => pack.id) ?? []);
  const probe = signal<PresetProbeResult | undefined>(undefined);
  const probing = signal(false);
  const adopting = signal(false);
  const errorText = signal("");
  const selectedKeys = signal<Record<string, boolean>>({});
  const qrUrl = signal("");
  const qrToken = signal("");
  const qrStatus = signal<"idle" | "waiting" | "connected">("idle");
  let probeSeq = 0;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let qrPollTimer: ReturnType<typeof setTimeout> | undefined;
  let qrPollGeneration = 0;
  let primedInitialProbe = false;

  const preset = computed(() => presets.find((candidate) => candidate.id === selectedId()) ?? presets[0]);
  const presetRows = computed(() => {
    const rows: PresetDefinition[][] = [];
    for (let index = 0; index < presets.length; index += 2) rows.push(presets.slice(index, index + 2));
    return rows;
  });
  const galleryWidth = () => Math.min(560, Math.max(240, windowSize().width - 48));
  const adoptWidth = () => Math.min(460, Math.max(240, windowSize().width - 48));
  const adoptMaxHeight = () => Math.max(280, windowSize().height - 48);
  const effectiveRepo = () => normalizeGitHubRepo(githubRepo()) ?? probe()?.git.repo ?? "";
  const context = computed(() => ({
    workspace: workspace(),
    githubRepo: effectiveRepo(),
    docsFolder: docsFolder(),
    topicPacks: topicPacks(),
    customRssUrl: customRssUrl(),
    probe: probe(),
  }));
  const starterList = computed(() => triggerListFor(preset(), probe(), topicPacks(), customRssUrl()));
  const canAdopt = computed(() => {
    const current = preset();
    if (adopting() || !displayName().trim()) return false;
    if (current?.id === "repo-auditor" && !workspace().trim()) return false;
    if (current?.id === "github-steward" && !effectiveRepo()) return false;
    if (current?.id === "tech-radar") {
      if (customRssUrl().trim() && !normalizeRssUrl(customRssUrl())) return false;
      if (!topicPacks().length && !normalizeRssUrl(customRssUrl())) return false;
    }
    return true;
  });
  const adoptedAgentId = () => {
    const agents = probe()?.agents ?? [];
    const active = agents.find((agent) => agent.id === activeAgentId() && agent.available && agent.supportsTools);
    return (active ?? agents.find((agent) => agent.available && agent.supportsTools))?.id;
  };

  const refreshProbe = async () => {
    const seq = ++probeSeq;
    const dir = workspace().trim();
    probing.set(true);
    try {
      const result = await probePersonalAgentPreset({ presetId: selectedId(), ...(dir ? { workspace: dir } : {}) });
      if (seq !== probeSeq) return;
      probe.set(result);
      if (!githubRepo().trim() && result.git.repo) githubRepo.set(result.git.repo);
    } catch {
      if (seq === probeSeq) probe.set(undefined);
    } finally {
      if (seq === probeSeq) probing.set(false);
    }
  };

  const scheduleProbe = () => {
    probeSeq += 1;
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = setTimeout(() => void refreshProbe(), 250);
  };

  const choosePreset = (next: PresetDefinition) => {
    selectedId.set(next.id);
    displayName.set(next.shortName());
    errorText.set("");
    selectedKeys.set({});
    topicPacks.set(next.topicPacks?.map((pack) => pack.id) ?? []);
    customRssUrl.set("");
    docsFolder.set(notesDir());
    probe.set(undefined);
    stage.set("adopt");
    void refreshProbe();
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

  const triggerEnabled = (key: string) => selectedKeys()[key] ?? preset()?.starterTriggers.find((trigger) => trigger.key === key)?.defaultEnabled ?? true;
  const toggleTrigger = (key: string) => selectedKeys.set({ ...selectedKeys(), [key]: !triggerEnabled(key) });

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
      void pollQrLoop(generation);
    } catch (error) {
      if (generation === qrPollGeneration) errorText.set(error instanceof Error ? error.message : String(error));
    }
  };

  const pollQrLoop = async (generation = qrPollGeneration) => {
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
        errorText.set(tr("QR code expired. Start again.", "二维码已过期，请重新开始。"));
        qrStatus.set("idle");
        qrUrl.set("");
        qrToken.set("");
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no active QR login session/i.test(message)) {
        errorText.set(message);
        qrStatus.set("idle");
        qrUrl.set("");
        qrToken.set("");
        return;
      }
    }
    if (generation !== qrPollGeneration) return;
    qrPollTimer = setTimeout(() => void pollQrLoop(generation), 2000);
  };

  const clearQrTimers = () => {
    if (qrPollTimer) {
      clearTimeout(qrPollTimer);
      qrPollTimer = undefined;
    }
  };
  cleanup(() => {
    qrPollGeneration += 1;
    clearQrTimers();
  });

  effect(() => {
    if (stage() !== "adopt" || preset()?.id !== "wechat-companion") {
      qrPollGeneration += 1;
      clearQrTimers();
      qrUrl.set("");
      qrToken.set("");
      qrStatus.set("idle");
    }
  });

  const adopt = async () => {
    const current = preset();
    if (!current || !canAdopt()) return;
    adopting.set(true);
    errorText.set("");
    try {
      const keys = starterList().filter((trigger) => triggerEnabled(trigger.key)).map((trigger) => trigger.key);
      const agentId = adoptedAgentId();
      const result = await adoptPersonalAgentPreset({
        presetId: current.id,
        name: displayName().trim(),
        description: current.tagline(),
        ...(agentId ? { agentId } : {}),
        runtimeMode: current.recommendedRuntimeMode,
        ...(current.recommendedThinking ? { thinking: current.recommendedThinking } : {}),
        config: {
          ...(usesWorkspace(current) && workspace().trim() ? { workspace: workspace().trim() } : {}),
          ...(current.id === "github-steward" && effectiveRepo() ? { githubRepo: effectiveRepo() } : {}),
          ...(current.id === "docs-notes" ? { docsFolder: docsFolder().trim() } : {}),
          ...(current.id === "tech-radar"
            ? { topicPacks: topicPacks(), ...(normalizeRssUrl(customRssUrl()) ? { customRssUrl: normalizeRssUrl(customRssUrl()) } : {}) }
            : {}),
          ...(current.id === "wechat-companion" ? { wechatQr: true } : {}),
        },
        selectedTriggerKeys: keys,
        triggerTitles: Object.fromEntries(starterList().map((trigger) => [trigger.key, trigger.title(context())])),
      });
      stage.set("gallery");
      props.onClose();
      openDaemonSessionTab(result.session.id);
      void sendPersonalAgentPresetKickoff(result.session.id, result.kickoffPrompt).catch(() => {
        toast("warning", tr("The preset was adopted, but its first run could not start.", "预设已领养，但首次启动失败。"));
      });
    } catch (error) {
      errorText.set(error instanceof Error ? error.message : String(error));
    } finally {
      adopting.set(false);
    }
  };

  cleanup(() => {
    if (probeTimer) clearTimeout(probeTimer);
    probeSeq += 1;
    stage.set("gallery");
  });

  // Prime the card with the current/last workspace once when the gallery appears.
  if (!primedInitialProbe) {
    primedInitialProbe = true;
    scheduleProbe();
  }

  const readiness = (candidate: PresetDefinition): { tone: "success" | "warning" | "muted"; text: string } => {
    if (candidate.id === "wechat-companion") {
      const wechat = probe()?.wechat;
      if (wechat?.status === "connected") return { tone: "success", text: tr("Connected", "已连接") };
      if (wechat?.status === "expired") return { tone: "warning", text: tr("Session expired", "会话已过期") };
      return { tone: "muted", text: tr("Scan to connect", "扫码连接") };
    }
    if (candidate.id === "tech-radar" || candidate.id === "docs-notes") return { tone: "success", text: tr("Ready out of the box", "开箱即用") };
    if (candidate.id === "repo-auditor") {
      if (!workspace().trim()) return { tone: "muted", text: tr("Needs workspace", "需选目录") };
      if (probe()?.workspace && probe()?.git.isRepository === false) return { tone: "warning", text: tr("File-watch mode", "文件巡检") };
      return { tone: "success", text: tr("Ready", "已就绪") };
    }
    if (!effectiveRepo()) return { tone: "muted", text: tr("Needs repository", "需选仓库") };
    if (ghReady(probe())) {
      const account = probe()?.gh.account;
      return { tone: "success", text: account ? tf("gh @{account}", "gh @{account}", { account }) : tr("gh connected", "gh 已连接") };
    }
    return { tone: "warning", text: tr("Public feed", "公开只读") };
  };

  const galleryCard = (candidate: PresetDefinition) => {
    const state = readiness(candidate);
    const toneClass = state.tone === "success" ? "bg-success/12 text-success" : state.tone === "warning" ? "bg-warning/12 text-warning" : "bg-muted text-subtle";
    return (
      <BaseButton
        testID={`preset-card-${candidate.id}`}
        onPress={() => choosePreset(candidate)}
        class={`min-w-0 flex-1 flex-col items-start gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card p-3 text-left ${PRESS} ${FOCUS_RING} hover:border-hairline-hover hover:bg-accent`}
      >
        <View class="flex-row items-center gap-2.5">
          <View class="size-9 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-sunken">
            <PersonaAvatar coat={candidate.preferredCoat} size={36} mood="happy" testID={`preset-avatar-${candidate.id}`} />
          </View>
          <View class="min-w-0 flex-1">
            <Text class={`${uiType("base")} font-medium text-foreground`}>{candidate.name()}</Text>
            <Text class={`${uiType("xs")} text-subtle`}>{candidate.shortName()}</Text>
          </View>
        </View>
        <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>{candidate.tagline()}</Text>
        <View class="w-full flex-row items-center justify-between gap-2 pt-0.5">
          <View class={`rounded-full px-2 py-0.5 ${toneClass}`}>
            <Text class={`${uiType("xs")} font-medium`}>{state.text}</Text>
          </View>
          <View class="flex-row items-center gap-0.5">
            <Text class={`${uiType("xs")} font-medium text-brand-text`}>{tr("Adopt", "领养")}</Text>
            <Icon name="arrowRight" size={12} tone="brand-text" />
          </View>
        </View>
      </BaseButton>
    );
  };

  const galleryView = () => (
    <View testID="preset-gallery" class="w-full gap-4 rounded-2xl corner-squircle border-[0.5px] border-hairline bg-popover p-4 shadow-popover" style={{ width: galleryWidth(), maxWidth: 560 }}>
      <View class="items-center gap-1">
        <Text class={`${uiType("lg")} font-semibold text-foreground`}>{tr("Choose a Super Agent", "领养专职 Super Agent")}</Text>
        <Text class={`max-w-105 text-center ${uiType("xs")} leading-relaxed text-muted-foreground`}>
          {tr("Start from a ready high-agency preset, or create one by hand.", "选一个开箱即用的专职伙伴，自带感知器与工作流；或手动从零新建。")}
        </Text>
      </View>
      <View class="gap-3">
        <Each of={presetRows()} key={(row) => row.map((candidate) => candidate.id).join(":")}>
          {(row) => (
            <View class="flex-row gap-3">
              <Each of={row()} key={(candidate) => candidate.id}>
                {(candidate) => galleryCard(candidate())}
              </Each>
            </View>
          )}
        </Each>
      </View>
      <View class="w-full flex-row items-center justify-between gap-2">
        <BaseButton testID="preset-open-import" onPress={props.onImport} class={`${uiHeight(26)} flex-row items-center gap-1 rounded-md px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
          <Icon name="sparkle" size={12} tone="subtle" />
          <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Import existing bots", "从本机导入已有 Bot")}</Text>
        </BaseButton>
        <BaseButton testID="preset-create-custom" onPress={props.onCustom} class={`${uiHeight(26)} flex-row items-center gap-1 rounded-md px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
          <Icon name="plus" size={12} tone="subtle" />
          <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Create by hand", "空白自定义创建")}</Text>
        </BaseButton>
      </View>
    </View>
  );

  const adoptView = () => {
    const current = preset();
    if (!current) return null;
    const agentId = adoptedAgentId();
    return (
      <View testID="preset-adopt-card" class="flex max-h-full w-full flex-col gap-3 rounded-2xl corner-squircle border-[0.5px] border-hairline bg-popover p-4 shadow-popover" style={{ width: adoptWidth(), maxWidth: 460, maxHeight: adoptMaxHeight() }}>
        <View class="flex-row items-center gap-2">
          <BaseButton testID="preset-adopt-back" onPress={() => stage.set("gallery")} class={`${uiHeight(26)} flex-row items-center rounded-md px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
            <Icon name="arrowLeft" size={13} tone="muted-foreground" />
          </BaseButton>
          <View class="size-10 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-sunken">
            <PersonaAvatar coat={current.preferredCoat} size={40} mood="happy" testID="preset-adopt-avatar" />
          </View>
          <View class="min-w-0 flex-1">
            <Input
              value={displayName()}
              placeholder={tr("Name", "名字")}
              accessibilityLabel={tr("Super Agent name", "Super Agent 名称")}
              testID="preset-name-input"
              onChange={({ value }) => displayName.set(value)}
              class={`${uiHeight(28)} w-full rounded-lg corner-squircle px-2 ${uiType("base")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
            />
            <Text class={`mt-0.5 ${uiType("xs")} leading-relaxed text-muted-foreground`}>{current.tagline()}</Text>
          </View>
        </View>

        <Scroll testID="preset-adopt-scroll" class="min-h-0 w-full shrink" contentClass="w-full gap-3">
        {usesWorkspace(current) ? (
          <View class="gap-1">
            <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{current.id === "github-steward" ? tr("Workspace (optional)", "工作目录（可选）") : tr("Workspace", "工作目录")}</Text>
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

        {current.id === "docs-notes" ? (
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

        {current.id === "tech-radar" ? (
          <View class="gap-2">
            <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("Radar topics", "情报主题")}</Text>
            <View class="gap-1.5">
              {(current.topicPacks ?? []).map((pack) => {
                const enabled = () => topicEnabled(pack.id);
                return (
                  <BaseButton
                    testID={`preset-topic-${pack.id}`}
                    role="checkbox"
                    selected={enabled()}
                    onPress={() => toggleTopic(pack.id)}
                    class={`flex-row items-start gap-2 rounded-lg border-[0.5px] p-2 text-left ${PRESS} ${FOCUS_RING} ${enabled() ? "border-primary/45 bg-brand-soft/40" : "border-hairline bg-card"}`}
                  >
                    <Icon name={enabled() ? "check" : "minus"} size={12} tone={enabled() ? "brand" : "subtle"} class="mt-0.5" />
                    <View class="min-w-0 flex-1">
                      <Text class={`${uiType("xs")} font-medium text-foreground`}>{pack.title()}</Text>
                      <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>{pack.detail()}</Text>
                    </View>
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

        {current.id === "github-steward" ? (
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

        {current.id === "wechat-companion" ? (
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
                class={`w-full items-center rounded-lg border-[0.5px] border-hairline bg-card p-3 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
              >
                <Icon name="qr" size={20} tone="muted-foreground" />
                <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Show QR code", "显示二维码")}</Text>
              </BaseButton>
            )}
          </View>
        ) : null}

        <View class="gap-1">
          {dependencyNotes(current, probe(), workspace(), githubRepo()).map((note) => (
            <View class="flex-row items-start gap-1.5">
              <Icon name="info" size={12} tone="warning" class="mt-0.5" />
              <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>{note}</Text>
            </View>
          ))}
          {probing() ? <Text class={`${uiType("xs")} text-subtle`}>{tr("Checking dependencies…", "正在检查依赖…")}</Text> : null}
        </View>

        <View class="gap-1.5">
          <Text class={`${uiType("xs")} font-medium text-muted-foreground`}>{tr("Starter automations", "初始自动化")}</Text>
          {starterList().map((trigger) => {
            const enabled = () => triggerEnabled(trigger.key);
            return (
              <BaseButton
                testID={`preset-trigger-${trigger.key}`}
                onPress={() => toggleTrigger(trigger.key)}
                class={`flex-row items-start gap-2 rounded-lg border-[0.5px] border-hairline bg-card p-2 text-left ${PRESS} ${FOCUS_RING}`}
              >
                <Icon name={enabled() ? "check" : "minus"} size={12} tone={enabled() ? "brand" : "subtle"} class="mt-0.5" />
                <View class="min-w-0 flex-1">
                  <Text class={`${uiType("xs")} font-medium text-foreground`}>{trigger.title(context())}</Text>
                  <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>{trigger.detail(context())}</Text>
                </View>
              </BaseButton>
            );
          })}
        </View>

        <View class="flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-sunken px-2 py-1">
          <Icon name="chip" size={12} tone="subtle" />
          <Text class={`${uiType("xs")} text-muted-foreground`}>
            {agentId ?? activeAgentId()}
            {current.recommendedThinking ? tf(" · {level} thinking", " · {level} 推理", { level: thinkingText(current.recommendedThinking).label }) : ""}
          </Text>
        </View>
        </Scroll>

        {errorText() ? <Text class={`${uiType("xs")} text-destructive`}>{errorText()}</Text> : null}
        <View class="flex-row items-center justify-end gap-2 pt-1">
          <BaseButton
            testID="preset-adopt-submit"
            disabled={!canAdopt()}
            onPress={() => void adopt()}
            class={`${uiHeight(30)} flex-row items-center gap-1.5 rounded-md corner-squircle bg-primary px-3 ${PRESS} ${FOCUS_RING} disabled:opacity-40 hover:bg-primary/90`}
          >
            <Text class={`${uiType("sm")} font-medium text-primary-foreground`}>
              {adopting() ? tr("Adopting…", "正在领养…") : tf("Adopt {name}", "领养 {name}", { name: displayName().trim() || current.shortName() })}
            </Text>
          </BaseButton>
        </View>
      </View>
    );
  };

  return (
    <If when={stage() === "adopt"} else={galleryView()}>
      {adoptView()}
    </If>
  );
}
