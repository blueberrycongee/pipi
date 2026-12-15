import { effect, Overlay, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tf, tr } from "../lib/i18n";
import {
  activePersonaId,
  closePersonaInspector,
  currentView,
  ensurePersonalAgent,
  isPersonaSession,
  isStageView,
  leaveStage,
  openPersonaInspector,
  personaInspector,
  personalAgents,
} from "../store/app";
import { ensureDoc, revealDoc } from "../store/docs";
import { focusedPane, isSplitOpen, openSplit, splitTarget } from "../store/split";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { keepLast } from "../ui/motion";
import { StageCanvas, StageHeader } from "../ui/StageSurface";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { DocEditor } from "./DocEditor";
import { toggleGroupDrawerHere, toggleSplitGroupDrawerHere } from "./GroupChat";
import { activeSplitPersonaId } from "./SplitPane";
import { OwnerAvatar, personaOf } from "./persona-meta";

type SpaceRoute = Extract<ReturnType<typeof currentView>, { name: "agent-space" }>;

/** Toggles the Super Agent right inspector (or GroupChat info drawer) for the active conversation. */
export function toggleAgentSpaceHere() {
  const view = currentView();
  if (view.name === "agent-space") {
    leaveStage();
    return;
  }
  if (isStageView()) return;
  const insp = personaInspector();
  if (isSplitOpen() && focusedPane() === "split") {
    if (splitTarget()?.kind === "group") {
      toggleSplitGroupDrawerHere();
      return;
    }
    const splitPid = activeSplitPersonaId();
    if (splitPid) {
      if (insp.open && insp.targetPane === "split") closePersonaInspector();
      else openPersonaInspector(splitPid, "split");
    } else if (insp.open && insp.targetPane === "split") {
      closePersonaInspector();
    }
    return;
  }
  if (view.name === "group") {
    toggleGroupDrawerHere();
    return;
  }
  if (view.name === "chat" && isPersonaSession()) {
    if (insp.open && insp.targetPane === "primary") {
      closePersonaInspector();
      return;
    }
    openPersonaInspector(activePersonaId() ?? "default", "primary");
    return;
  }
  if (insp.open && insp.targetPane === "primary") {
    closePersonaInspector();
  }
}

/**
 * Slim single-responsibility stage for editing one Super Agent's `PERSONA.md`.
 * Does not pollute the open document tab bar (`openDocTab`); offers a one-click
 * side-by-side split button (`openSplit({ kind: "doc", path }, "right")`) and
 * returns straight to the conversation (keeping the right inspector open) on Back / Escape.
 */
export function PersonaRulesStage() {
  const open = () => currentView().name === "agent-space";
  const route = keepLast<SpaceRoute>(() => {
    const view = currentView();
    return view.name === "agent-space" ? view : undefined;
  });
  const personaId = () => route()?.personaId ?? activePersonaId() ?? "default";
  const persona = () => personaOf(personaId());
  const personaSession = () => {
    const id = personaId();
    return personalAgents().find((entry) => (entry.personaId ?? "default") === id);
  };
  const personaMdPath = () => {
    const cwd = personaSession()?.cwd;
    return cwd ? `${cwd.replace(/\/$/, "")}/PERSONA.md` : undefined;
  };

  const handleBack = () => {
    leaveStage();
  };

  effect(() => {
    if (!open()) return;
    const id = personaId();
    if (!personaSession()) void ensurePersonalAgent(id);
  });

  // A deleted non-default Super Agent has no rules file to stand in; leave before the route points nowhere.
  effect(() => {
    if (!open()) return;
    const id = personaId();
    if (id === "default") return;
    const known = personalAgents();
    if (known.length > 0 && !known.some((entry) => (entry.personaId ?? "default") === id)) leaveStage();
  });

  const personaTitle = (
    <View testID="agent-space-persona-title" class="min-w-0 flex-row items-center gap-2">
      <View class="shrink-0">
        <OwnerAvatar personaId={personaId()} size={20} />
      </View>
      <Text class="min-w-0 shrink max-w-[160px] truncate text-[13px] font-medium text-foreground">{persona().name}</Text>
      <Text class="shrink-0 text-[13px] text-subtle">·</Text>
      <Text class="min-w-0 shrink truncate font-mono text-[13px] font-medium text-muted-foreground">PERSONA.md</Text>
    </View>
  );

  const personaStatus = (): JSX.Element => {
    const path = personaMdPath();
    const doc = path ? ensureDoc(path) : undefined;
    return (
      <View class="flex-row items-center gap-2">
        <Text testID="agent-space-persona-save-state" class={`${uiType("xs")} tabular-nums text-subtle`}>
          {doc?.dirty() || doc?.saving() ? tr("Saving…", "正在保存…") : tr("Saved", "已保存")}
        </Text>
        <BaseButton
          testID="agent-space-persona-split"
          accessibilityLabel={tr("Side by side", "分屏对照")}
          disabled={!path}
          onPress={() => {
            if (!path) return;
            openSplit({ kind: "doc", path }, "right");
            closePersonaInspector();
            leaveStage();
          }}
          class={`${uiHeight(28)} flex-row items-center gap-1.5 rounded-lg border-[0.5px] border-hairline bg-card/85 px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent disabled:opacity-40`}
        >
          <Icon name="splitRight" size={13} tone="muted-foreground" />
          <Text class={`${uiType("xs")} font-medium text-foreground`}>{tr("Side by side", "分屏对照")}</Text>
        </BaseButton>
        <IconButton
          testID="agent-space-persona-reveal"
          icon="folderOpen"
          size="sm"
          label={tr("Show in Finder", "在访达中显示")}
          disabled={!path}
          onPress={() => {
            if (path) void revealDoc(path);
          }}
        />
      </View>
    );
  };

  return (
    <StageCanvas open={open} testID="agent-space" zClass="z-20" class="flex-col">
      <If when={open()}>
        <Overlay onCancel={handleBack} class="pointer-events-none" />
      </If>
      <StageHeader
        testID="agent-space-header"
        backTestID="agent-space-back"
        backLabel={tf("Back to {name}", "返回 {name}", { name: persona().name })}
        onBack={handleBack}
        center={personaTitle}
        right={personaStatus()}
      />
      <If when={personaMdPath()} else={<View class="min-h-0 flex-1" testID="agent-space-persona-loading" />}>
        {(path) => <DocEditor path={path()} embedded />}
      </If>
    </StageCanvas>
  );
}

export { PersonaRulesStage as AgentSpace };
