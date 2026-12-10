import { Overlay, Text, View } from "nsh";
import { tp, tr } from "../lib/i18n";
import { currentView, leaveStage } from "../store/app";
import { activeAutomationCount, automationsPaused } from "../store/triggers";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { keepLast } from "../ui/motion";
import { StageCanvas, StageHeader } from "../ui/StageSurface";
import { uiType } from "../ui/typography";
import { AgentAutomationsTab, type AgentAutomationsHandle } from "./AgentAutomationsTab";

type AutomationsRoute = Extract<ReturnType<typeof currentView>, { name: "automations" }>;

/**
 * Global top-level live Automations watchboard: covers every Super Agent in one
 * calm, read-first master-detail stage over the live workspace.
 */
export function AutomationsStage() {
  const open = () => currentView().name === "automations";
  const route = keepLast<AutomationsRoute>(() => {
    const view = currentView();
    return view.name === "automations" ? view : undefined;
  });

  let handle: AgentAutomationsHandle | undefined;
  const handleBack = () => {
    if (handle?.handleBack()) return;
    leaveStage();
  };

  const watchingCount = () => activeAutomationCount();

  const left = (
    <View class="min-w-0 flex-row items-center gap-2">
      <Icon name="bolt" size={14} tone="muted-foreground" />
      <Text class="text-[14px] font-semibold text-foreground">{tr("Automations", "自动化")}</Text>
      <If when={watchingCount() > 0}>
        <Text testID="automations-stage-count" class={`${uiType("xs")} tabular-nums text-subtle`}>
          {automationsPaused()
            ? tr("Paused", "已暂停")
            : tp(watchingCount(), "{count} watching", "{count} watching", "{count} 项值守中")}
        </Text>
      </If>
    </View>
  );

  const right = (
    <View class="h-8 min-w-8 flex-row items-center justify-end">
      <IconButton
        testID="automations-stage-new"
        icon="plus"
        label={tr("New automation", "新建自动化")}
        onPress={() => handle?.startCreate()}
      />
    </View>
  );

  return (
    <StageCanvas open={open} testID="automations-stage" zClass="z-20" class="flex-col">
      <If when={open()}>
        <Overlay onCancel={handleBack} class="pointer-events-none" />
      </If>
      <StageHeader
        testID="automations-stage-header"
        backTestID="automations-stage-back"
        onBack={handleBack}
        left={left}
        right={right}
      />
      <AgentAutomationsTab
        initialTriggerId={() => route()?.triggerId}
        initialFilterPersonaId={() => route()?.filterPersonaId}
        initialCreatePreset={() => route()?.createAutomation?.preset}
        initialCreatePersonaId={() => route()?.createAutomation?.personaId}
        initialEditTriggerId={() => route()?.editTriggerId}
        handleRef={(next) => {
          handle = next;
        }}
      />
    </StageCanvas>
  );
}
