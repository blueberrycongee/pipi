import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { runtimeModeText, tr } from "../lib/i18n";
import { activeAgent, draftModel, runtimeMode, sessionState } from "../store/app";
import { SEND_MODES, sendMode, setSendMode } from "../store/prefs";
import { Icon, type IconName } from "../ui/Icon";
import { MobileSheet } from "../ui/MobileSheet";
import { PRESS } from "../ui/styles";
import { uiType } from "../ui/typography";
import { AgentPicker, PermissionPicker } from "./AgentPicker";
import { dedupeModelLabel, MobileThinkingStrip, ModelConfigPickers, ModelList } from "./ModelPicker";

export type ComposerOptionsPage = "options" | "model" | "agent" | "permissions" | "mode";

function OptionRow(props: { testID?: string; icon: IconName; label: string; value?: string; selected?: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      selected={props.selected}
      onPress={props.onPress}
      class={`min-h-11 flex-row items-center gap-3 rounded-xl px-3 py-2 ${PRESS} active:bg-accent`}
    >
      <Icon name={props.icon} size={18} tone="muted-foreground" />
      <Text class={`min-w-0 flex-1 ${uiType("base")} font-medium text-foreground`}>{props.label}</Text>
      <If when={props.value}>
        <Text class={`max-w-[52%] shrink truncate ${uiType("sm")} text-muted-foreground`}>{props.value}</Text>
        <Icon name="chevronRight" size={14} tone="subtle" />
      </If>
      <If when={props.selected}><Icon name="check" size={16} tone="brand-text" /></If>
    </Button>
  );
}

const modeLabel = (mode: "steer" | "queue") =>
  mode === "steer" ? tr("Interrupt & send", "打断发送") : tr("Queue", "排队发送");

export function MobileComposerOptions(props: {
  page?: ComposerOptionsPage;
  onPage: (page: ComposerOptionsPage | undefined) => void;
  persona: boolean;
  onPhoto?: () => void;
  onFile: () => void;
  onVoice?: () => void;
  voiceActive?: boolean;
}) {
  const back = () => props.onPage("options");
  const close = () => props.onPage(undefined);
  const choose = (action: () => void) => {
    close();
    action();
  };
  const modelLabel = () => {
    const model = draftModel() ?? sessionState()?.model;
    return model && model.provider !== "unknown"
      ? dedupeModelLabel(model.name || model.id, activeAgent().name)
      : tr("No model", "无模型");
  };
  const title = () => {
    switch (props.page) {
      case "model": return tr("Model", "模型");
      case "agent": return tr("Agent", "智能体");
      case "permissions": return tr("Permissions", "运行权限");
      case "mode": return tr("Send mode", "发送方式");
      default: return tr("Composer options", "输入选项");
    }
  };
  return (
    <MobileSheet
      open={props.page !== undefined}
      onClose={close}
      title={title()}
      heightClass="h-[78%]"
      headerTrailing={
        <If when={!!props.page && props.page !== "options"}>
          <Button accessibilityLabel={tr("Back to composer options", "返回输入选项")} class="size-11 items-center justify-center rounded-full active:bg-accent" onPress={back}>
            <Icon name="chevronLeft" size={18} tone="foreground" />
          </Button>
        </If>
      }
    >
      <If when={props.page === "model"} else={
        <Scroll class="min-h-0 flex-1" contentClass="px-4 pb-3">
          <If when={props.page === "options"}>
            <View testID="composer-options-sheet" class="gap-2">
              <View class="gap-1 rounded-2xl bg-card/80 p-1">
                <If when={props.onPhoto}>{(action) => <OptionRow testID="attach-image" icon="image" label={tr("Add photo", "添加照片")} onPress={() => choose(action())} />}</If>
                <OptionRow testID="attach-file" icon="paperclip" label={tr("Add file", "添加文件")} onPress={() => choose(props.onFile)} />
                <If when={props.onVoice}>{(action) => <OptionRow testID="voice-dictation" icon="mic" label={props.voiceActive ? tr("Stop voice input", "停止语音输入") : tr("Start voice input", "开始语音输入")} onPress={() => choose(action())} />}</If>
              </View>
              <View class="gap-1 rounded-2xl bg-card/80 p-1">
                <If when={!props.persona}>
                  <OptionRow testID="composer-option-model" icon="sparkle" label={tr("Model", "模型")} value={modelLabel()} onPress={() => props.onPage("model")} />
                  <OptionRow testID="composer-option-agent" icon="sliders" label={tr("Agent", "智能体")} value={activeAgent().name} onPress={() => props.onPage("agent")} />
                  <OptionRow testID="composer-option-mode" icon={sendMode() === "queue" ? "queue" : "steer"} label={tr("Send mode", "发送方式")} value={modeLabel(sendMode())} onPress={() => props.onPage("mode")} />
                </If>
                <OptionRow testID="composer-option-permissions" icon="shield" label={tr("Permissions", "运行权限")} value={runtimeModeText(runtimeMode()).label} onPress={() => props.onPage("permissions")} />
              </View>
            </View>
          </If>
          <If when={props.page === "agent"}><AgentPicker sheetContent={back} /></If>
          <If when={props.page === "permissions"}><PermissionPicker sheetContent={back} /></If>
          <If when={props.page === "mode"}>
            <Each of={SEND_MODES}>
              {(mode) => <OptionRow
                testID={`composer-mode-${mode()}`}
                icon={mode() === "queue" ? "queue" : "steer"}
                label={modeLabel(mode())}
                selected={sendMode() === mode()}
                onPress={() => { setSendMode(mode()); back(); }}
              />}
            </Each>
          </If>
        </Scroll>
      }>
        <MobileThinkingStrip />
        <View class="px-4"><ModelConfigPickers /></View>
        <ModelList onChosen={back} touch class="min-h-0 flex-1" />
      </If>
    </MobileSheet>
  );
}
