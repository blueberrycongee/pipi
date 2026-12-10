import { cleanup, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Popover } from "nsh/base";
import { runsSummary, standing, triggersForPersona } from "../lib/automation";
import { thinkingText, tr, tf } from "../lib/i18n";
import type { CoatId } from "../mascot/geometry";
import type { ThinkingLevel } from "../pi/protocol";
import {
  activePersonaSession,
  availableAgents,
  bindWechatPersona,
  cachedModelConfigsForAgent,
  cachedModelsForAgent,
  cachedThinkingLevelsForAgent,
  copyText,
  disconnectWechat,
  openAgentSpace,
  personalAgents,
  personaCoatOf,
  pollWechatQr,
  renamePersonalAgent,
  resetPersonalAgentAvatar,
  resetWechatPairing,
  setPersonalAgentAvatar,
  setPersonalAgentCoat,
  startWechatQr,
  toast,
  wechatStatus,
} from "../store/app";
import { backend } from "../store/backend";
import { storedPersonaAgentChoice } from "../store/prefs";
import {
  automations,
  automationsPaused,
  automationsReady,
  loadAutomations,
  openAutomationDetail,
  setAutomationEnabled,
} from "../store/triggers";
import { AgentLogo } from "../ui/AgentLogo";
import { Button, IconButton } from "../ui/Button";
import { Rule, Segmented, SettingGroup, SettingRow, Switch, TextField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { QrCode } from "../ui/QrCode";
import { FOCUS_RING, POPUP, PRESS } from "../ui/styles";
import { uiHeight, uiMinHeight, uiType } from "../ui/typography";
import { dedupeModelLabel } from "./ModelPicker";
import { coatName } from "./persona-coat";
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
} from "./PersonaEnginePanel";

const wechatBindingJobs = new Map<string, Promise<void>>();

export function bindWechatPersonaDeduped(personaId: string): Promise<void> {
  const status = wechatStatus();
  if (status.boundPersonaId === personaId) return Promise.resolve();
  const key = `${status.accountId ?? "unknown"}:${personaId}`;
  const existing = wechatBindingJobs.get(key);
  if (existing) return existing;
  const job = bindWechatPersona(personaId);
  wechatBindingJobs.set(key, job);
  const forget = () => {
    if (wechatBindingJobs.get(key) === job) wechatBindingJobs.delete(key);
  };
  void job.then(forget, forget);
  return job;
}


const wechatQrLaunchTick = signal(0);
let wechatQrLaunchPending = false;
let wechatQrLaunchPersonaId = "";

/** Opens the WeChat companion's details and asks the channel card to begin QR login once visible. */
export function openAgentSpaceForWechatQr(personaId: string) {
  wechatQrLaunchPending = true;
  wechatQrLaunchPersonaId = personaId;
  openAgentSpace(personaId);
  wechatQrLaunchTick.update((n) => n + 1);
}

function WechatChannel(props: { personaId: () => string; active: () => boolean }) {
  const qrUrl = signal("");
  const qrStatus = signal<"idle" | "waiting" | "connected" | "expired" | "error">("idle");
  const qrError = signal("");
  const copied = signal(false);
  let qrToken = "";
  let qrPersonaId = "";
  let qrTimer: ReturnType<typeof setTimeout> | undefined;
  let qrGeneration = 0;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const clearQrTimer = () => {
    if (qrTimer) clearTimeout(qrTimer);
    qrTimer = undefined;
  };
  cleanup(() => {
    qrGeneration += 1;
    clearQrTimer();
    clearTimeout(copyTimer);
  });
  const clearQrPresentation = () => {
    clearQrTimer();
    qrUrl.set("");
    if (qrStatus() === "waiting") qrStatus.set("idle");
  };
  const cancelQr = () => {
    qrGeneration += 1;
    clearQrPresentation();
    qrToken = "";
    qrPersonaId = "";
  };

  effect(() => {
    if (!props.active()) {
      cancelQr();
      return;
    }
    if (wechatStatus().status === "connected") clearQrPresentation();
  });
  effect(() => {
    if (qrToken && qrPersonaId && props.personaId() !== qrPersonaId) cancelQr();
  });
  effect(() => {
    if (!props.active()) return;
    const personaId = props.personaId();
    const status = wechatStatus();
    if (status.status === "connected" && !status.boundPersonaId) void bindWechatPersonaDeduped(personaId).catch(() => undefined);
  });

  const pollQr = async (generation: number) => {
    if (!qrToken || generation !== qrGeneration) return;
    const targetPersonaId = qrPersonaId || props.personaId();
    try {
      const result = await pollWechatQr(qrToken);
      if (generation !== qrGeneration) return;
      if (result.status === "connected") {
        if (targetPersonaId !== props.personaId()) return;
        qrStatus.set("connected");
        await bindWechatPersonaDeduped(targetPersonaId);
        qrUrl.set("");
        qrToken = "";
        qrPersonaId = "";
        return;
      }
      if (result.status === "expired") {
        qrStatus.set("expired");
        qrUrl.set("");
        qrToken = "";
        qrPersonaId = "";
        return;
      }
    } catch (error) {
      if (generation !== qrGeneration) return;
      const message = error instanceof Error ? error.message : String(error);
      qrError.set(message);
      if (/no active QR login session/i.test(message)) {
        qrStatus.set("error");
        qrUrl.set("");
        qrToken = "";
        qrPersonaId = "";
        return;
      }
    }
    if (wechatStatus().status === "connected") return;
    qrTimer = setTimeout(() => void pollQr(generation), 2000);
  };

  const startQrLogin = async () => {
    qrGeneration += 1;
    const generation = qrGeneration;
    clearQrTimer();
    qrError.set("");
    qrStatus.set("waiting");
    qrUrl.set("");
    try {
      const result = await startWechatQr();
      if (generation !== qrGeneration) return;
      qrUrl.set(result.qrUrl);
      qrToken = result.qrToken;
      qrPersonaId = props.personaId();
      void pollQr(generation);
    } catch (error) {
      if (generation !== qrGeneration) return;
      qrStatus.set("error");
      qrError.set(error instanceof Error ? error.message : String(error));
    }
  };

  let consumedWechatQrLaunchTick = 0;
  effect(() => {
    const tick = wechatQrLaunchTick();
    if (!wechatQrLaunchPending || tick === consumedWechatQrLaunchTick || !props.active()) return;
    consumedWechatQrLaunchTick = tick;
    const requestedPersonaId = wechatQrLaunchPersonaId;
    wechatQrLaunchPending = false;
    wechatQrLaunchPersonaId = "";
    if (requestedPersonaId !== props.personaId()) return;
    if (wechatStatus().status !== "connected") void startQrLogin();
  });

  const copyPairingCode = async (code: string) => {
    await copyText(code);
    copied.set(true);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copied.set(false), 1500);
  };

  const statusPill = () => {
    const status = wechatStatus().status;
    if (status === "connected") return { text: tr("Connected", "已连接"), tone: "text-success bg-success/10" };
    if (status === "expired") return { text: tr("Session expired", "会话已过期"), tone: "text-warning bg-warning/10" };
    return { text: tr("Unlinked", "未连接"), tone: "text-subtle bg-muted" };
  };

  return (
    <SettingGroup
      testID="agent-settings-wechat"
      title={tr("WeChat channel", "微信通道")}
      headerAccessory={
        <View class={`rounded-full px-2 py-0.5 ${statusPill().tone}`}>
          <Text testID="agent-settings-wechat-status" class={`${uiType("2xs")} font-medium`}>{statusPill().text}</Text>
        </View>
      }
    >
      <View class="gap-4 py-4">
        <If when={wechatStatus().status === "connected"}>
          <View class="gap-3">
            <If when={wechatStatus().pairingCode}>
              {(code) => (
                <View class="flex-row flex-wrap items-center gap-2">
                  <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Pairing code", "配对码")}</Text>
                  <Text testID="agent-settings-wechat-pairing-code" class={`font-mono text-[17px] font-medium tracking-[0.12em] text-foreground`}>
                    {code()}
                  </Text>
                  <BaseButton
                    testID="agent-settings-wechat-copy-pairing"
                    accessibilityLabel={copied() ? tr("Copied", "已复制") : tr("Copy pairing code", "复制配对码")}
                    onPress={() => void copyPairingCode(code())}
                    class={`${uiHeight(26)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <Icon name={copied() ? "check" : "copy"} size={11} tone={copied() ? "success" : "muted-foreground"} />
                    <Text class={`${uiType("xs")} ${copied() ? "text-success" : "text-muted-foreground"}`}>{copied() ? tr("Copied", "已复制") : tr("Copy pairing code", "复制配对码")}</Text>
                  </BaseButton>
                  <IconButton
                    testID="agent-settings-wechat-reset-pairing"
                    icon="refresh"
                    size="sm"
                    label={tr("Reset pairing code", "重置配对码")}
                    onPress={() => void resetWechatPairing()}
                  />
                </View>
              )}
            </If>
            <If when={wechatStatus().pairedCount !== undefined}>
              <Text class={`${uiType("sm")} text-muted-foreground`}>
                {tf("{count} paired account", "{count} 个已配对账户", { count: wechatStatus().pairedCount ?? 0 })}
              </Text>
            </If>
          </View>
        </If>
        <If when={qrUrl() && qrStatus() === "waiting"}>
          <View class="items-center gap-2 py-1">
            <QrCode value={qrUrl()} size={180} label={tr("WeChat login QR code", "微信登录二维码")} />
            <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Scan with WeChat to connect", "用微信扫码连接")}</Text>
          </View>
        </If>
        <If when={qrStatus() === "expired"}>
          <Text class={`${uiType("sm")} text-warning`}>{tr("QR code expired. Scan again.", "二维码已过期，请重新扫码。")}</Text>
        </If>
        <If when={qrError()}>
          <Text class={`${uiType("sm")} text-destructive`}>{qrError()}</Text>
        </If>
        <View class="flex-row gap-2">
          <If when={wechatStatus().status !== "connected"}>
            <BaseButton
              testID="agent-settings-wechat-scan"
              accessibilityLabel={tr("Scan QR code to connect", "扫码连接")}
              onPress={() => void startQrLogin()}
              class={`${uiHeight(30)} flex-row items-center justify-center gap-1.5 rounded-full bg-foreground px-3.5 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90`}
            >
              <Icon name="qr" size={13} tone="background" />
              <Text class={`${uiType("xs")} font-medium text-background`}>{tr("Scan QR code to connect", "扫码连接")}</Text>
            </BaseButton>
          </If>
          <If when={wechatStatus().status === "connected"}>
            <BaseButton
              testID="agent-settings-wechat-disconnect"
              accessibilityLabel={tr("Disconnect", "断开连接")}
              onPress={() => void disconnectWechat()}
              class={`${uiHeight(30)} flex-row items-center justify-center gap-1.5 rounded-full px-3.5 ${PRESS} ${FOCUS_RING} hover:bg-destructive/10`}
            >
              <Icon name="x" size={13} tone="destructive" />
              <Text class={`${uiType("xs")} font-medium text-destructive`}>{tr("Disconnect", "断开连接")}</Text>
            </BaseButton>
          </If>
        </View>
      </View>
    </SettingGroup>
  );
}

export function AgentSettingsTab(props: {
  personaId: () => string;
  active?: () => boolean;
  onOpenPersonaRules?: () => void;
  onDeleted?: () => void;
}) {
  const name = signal("");
  const renaming = signal(false);
  const avatarHovered = signal(false);
  const avatarPopoverOpen = signal(false);
  const enginePopoverOpen = signal(false);
  let avatarClosedAt = 0;
  const isActive = () => props.active?.() ?? true;
  const info = () => personaOf(props.personaId());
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

  const adapter = defaultPersonaEngineAdapter();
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
  const visibleModelConfigs = () => {
    const live = adapter.modelConfigs?.() ?? [];
    const list = live.length > 0 ? live : cachedModelConfigsForAgent(activeEngineId());
    return list.filter((cfg) => configChoices(cfg).length >= 2);
  };
  const activeSelectedConfigs = () => adapter.selectedConfigs?.() ?? {};

  const normalizedName = () => name().replace(/\s+/g, " ").trim();
  const commitName = () => {
    const current = session();
    const next = normalizedName();
    if (!current?.id || !next || next === current.title || renaming()) return;
    renaming.set(true);
    void renamePersonalAgent(current.id, next).finally(() => renaming.set(false));
  };

  let wasActive = false;
  let seededFor: string | undefined;
  effect(() => {
    const active = isActive();
    const key = session()?.id ?? props.personaId();
    if (!active) {
      if (wasActive) untracked(commitName);
      avatarPopoverOpen.set(false);
      enginePopoverOpen.set(false);
      wasActive = false;
      seededFor = undefined;
      return;
    }
    if (!wasActive || seededFor !== key) {
      name.set(title());
      seededFor = key;
    }
    wasActive = true;
  });
  cleanup(() => commitName());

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

  return (
    <Scroll testID="agent-settings-scroll" class="min-h-0 flex-1" contentClass="w-full">
      <View testID="agent-settings-tab" class="mx-auto w-full max-w-[640px] gap-6 px-8 pb-14 pt-6">
        <If when={personaTriggers().length > 0}>
          <SettingGroup testID="agent-settings-watching" title={tr("Watching", "正在值守")}>
            <Each of={personaTriggers()} key={(trigger) => trigger.id}>
              {(trigger, index) => {
                const t = () => trigger();
                const state = () => standing(t(), automationsPaused());
                const off = () => state() === "paused" || state() === "completed";
                return (
                  <View>
                    <If when={index() > 0}>
                      <Rule />
                    </If>
                    <View testID={`agent-settings-watching-row-${t().id}`} class="flex-row items-center gap-3 py-2.5">
                      <BaseButton
                        testID={`agent-settings-watching-open-${t().id}`}
                        accessibilityLabel={t().name}
                        onPress={() => openAutomationDetail(t().id)}
                        class={`-mx-2 min-w-0 flex-1 flex-col gap-0.5 rounded-lg corner-squircle px-2 py-1 ${PRESS} ${FOCUS_RING} hover:bg-accent/60`}
                      >
                        <Text class={`truncate ${uiType("base")} font-medium ${off() ? "text-muted-foreground" : "text-foreground"}`}>
                          {t().name}
                        </Text>
                        <Text class={`truncate ${uiType("xs")} ${state() === "error" || state() === "stopped" ? "text-destructive" : "text-subtle"}`}>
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
          </SettingGroup>
        </If>

        <SettingGroup testID="agent-settings-identity" title={tr("Identity", "身份")}>
          <View class={`${uiMinHeight(44)} flex-row items-center justify-between gap-4 py-3`}>
            <View class="min-w-0 flex-1 flex-row items-center gap-3.5">
              <BaseButton
                testID="agent-settings-avatar"
                accessibilityLabel={tr("Choose avatar", "选择头像")}
                onMouseEnter={() => avatarHovered.set(true)}
                onMouseLeave={() => avatarHovered.set(false)}
                onPress={() => {
                  if (Date.now() - avatarClosedAt < 250) return;
                  avatarPopoverOpen.set(!avatarPopoverOpen());
                }}
                class={`size-11 shrink-0 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card shadow-raised ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
              >
                <PersonaAvatar
                  avatar={() => info().avatar}
                  coat={() => info().coat}
                  mood={avatarHovered() ? "happy" : "idle"}
                  size={info().avatar ? 44 : 34}
                />
              </BaseButton>
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class={`${uiType("base")} text-foreground`}>{tr("Avatar", "头像")}</Text>
                <Text testID="agent-settings-avatar-subtitle" class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
                  {session()?.avatar ? tr("Custom image", "自定义图片") : coatName(coat())}
                </Text>
              </View>
            </View>
            <Popover
              open={avatarPopoverOpen()}
              onOpenChange={(event) => {
                if (!event.open) avatarClosedAt = Date.now();
                avatarPopoverOpen.set(event.open);
              }}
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
                  testID="agent-settings-avatar-trigger"
                  accessibilityLabel={tr("Choose avatar", "选择头像")}
                  class={`${uiHeight(30)} shrink-0 flex-row items-center gap-1.5 rounded-md corner-squircle border-[0.5px] border-hairline bg-input px-2.5 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
                >
                  <Text class={`${uiType("sm")} text-foreground`}>{tr("Change…", "更换…")}</Text>
                  <Icon name="chevronDown" size={12} tone="muted-foreground" />
                </BaseButton>
              }
            >
              <PersonaAvatarChoices
                frameless
                testID="agent-settings-coat-picker"
                coatTestID={(id) => `agent-settings-coat-${id}`}
                imageTestID="agent-settings-avatar-choose-image"
                coat={coat}
                image={() => session()?.avatar}
                onChooseCoat={(id) => void chooseCoat(id)}
                onChooseImage={() => void chooseAvatar()}
                tile="md"
              />
            </Popover>
          </View>

          <Rule />

          <SettingRow title={tr("Name", "名称")} description={session()?.description?.trim() || undefined}>
            <TextField
              value={name()}
              onChange={(value) => name.set(value)}
              onSubmit={commitName}
              onBlur={commitName}
              placeholder={tr("Name", "名称")}
              label={tr("Super Agent name", "Super Agent 名称")}
              class="w-[240px] shrink-0"
            />
          </SettingRow>

          <If when={Boolean(props.onOpenPersonaRules)}>
            <>
              <Rule />
              <SettingRow title={tr("Persona & Rules", "人设与规则")}>
                <BaseButton
                  testID="agent-settings-persona-rules"
                  accessibilityLabel={tr("Persona & Rules", "人设与规则")}
                  onPress={() => props.onOpenPersonaRules?.()}
                  class={`${uiHeight(30)} shrink-0 flex-row items-center gap-1.5 rounded-md corner-squircle border-[0.5px] border-hairline bg-input px-2.5 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
                >
                  <Text class={`font-mono ${uiType("xs")} text-muted-foreground`}>PERSONA.md</Text>
                  <Icon name="chevronRight" size={12} tone="subtle" />
                </BaseButton>
              </SettingRow>
            </>
          </If>
        </SettingGroup>

        <SettingGroup testID="agent-settings-engine" title={tr("Engine & Model", "运行引擎与模型")}>
          <SettingRow title={tr("Model", "模型")} description={activeEngineName()}>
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
                  testID="agent-settings-engine-trigger"
                  accessibilityLabel={`${tr("Engine & Model", "运行引擎与模型")}: ${activeEngineName()} · ${currentModelLabel()}`}
                  class={`${uiHeight(32)} max-w-[260px] shrink-0 flex-row items-center gap-2 rounded-md corner-squircle border-[0.5px] border-hairline bg-input px-2.5 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
                >
                  <AgentLogo id={activeEngineId()} size={14} />
                  <Text class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}>{currentModelLabel()}</Text>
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
                panelWidth={() => (run.agents().length >= 2 ? 396 : 348)}
                listMaxHeight={() => 300}
              />
            </Popover>
          </SettingRow>

          <If when={activeThinkingLevels().length > 1}>
            <>
              <Rule />
              <SettingRow
                title={tr("Thinking", "思考深度")}
                description={currentThinking() ? thinkingText(currentThinking()!).hint : undefined}
              >
                <Segmented<ThinkingLevel>
                  testID="agent-settings-thinking-segmented"
                  optionTestID={(level) => `agent-settings-thinking-${level}`}
                  label={tr("Thinking", "思考深度")}
                  value={currentThinking() ?? activeThinkingLevels()[0]!}
                  options={activeThinkingLevels().map((level) => ({ value: level, label: thinkingText(level).label }))}
                  onChange={(level) => void adapter.chooseThinkingLevel(level)}
                />
              </SettingRow>
            </>
          </If>

          {visibleModelConfigs().map((cfg) => {
            const choices = configChoices(cfg);
            const raw = activeSelectedConfigs()[cfg.id] ?? cfg.currentValue;
            const currentVal = choices.some((choice) => choice.value === raw) ? raw : choices[0]!.value;
            return (
              <>
                <Rule />
                <SettingRow title={cfg.name}>
                  <Segmented<string>
                    testID={`agent-settings-config-${cfg.id}`}
                    optionTestID={(value) => `agent-settings-config-${cfg.id}-${value}`}
                    label={cfg.name}
                    value={String(currentVal)}
                    options={choices.map((choice) => ({ value: String(choice.value), label: choice.name }))}
                    onChange={(value) => {
                      const matched = choices.find((choice) => String(choice.value) === value);
                      if (matched) void adapter.chooseModelConfig(cfg.id, matched.value);
                    }}
                  />
                </SettingRow>
              </>
            );
          })}
        </SettingGroup>

        <If when={info().presetId === "wechat-companion"}>
          <WechatChannel personaId={props.personaId} active={isActive} />
        </If>

        <If when={deletable()}>
          <SettingGroup testID="agent-settings-danger">
            <SettingRow
              title={tf("Delete {name}", "删除 {name}", { name: title() })}
              description={tr(
                "Removes this Super Agent and its independent configuration. Its past conversations can be handled in the confirmation options.",
                "移除此 Super Agent 及其独立配置，历史会话记录可按确认选项处理。",
              )}
            >
              <Button
                size="sm"
                variant="danger"
                icon="trash"
                testID="agent-settings-delete"
                label={tr("Delete Super Agent…", "删除 Super Agent…")}
                onPress={() => void removePersona()}
              />
            </SettingRow>
          </SettingGroup>
        </If>
      </View>
    </Scroll>
  );
}
