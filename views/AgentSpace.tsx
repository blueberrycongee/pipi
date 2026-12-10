import { effect, Overlay, Text, View } from "nsh";
import type { JSX } from "nsh";
import { tr } from "../lib/i18n";
import {
  activePersonaId,
  currentView,
  ensurePersonalAgent,
  leaveStage,
  openAgentSpace,
  personalAgents,
  setAgentSpaceSubview,
} from "../store/app";
import { ensureDoc, revealDoc } from "../store/docs";
import { IconButton } from "../ui/Button";
import { keepLast } from "../ui/motion";
import { StageCanvas, StageHeader } from "../ui/StageSurface";
import { uiType } from "../ui/typography";
import { AgentSettingsTab } from "./AgentSettingsTab";
import { DocEditor } from "./DocEditor";
import { toggleGroupDrawerHere } from "./GroupChat";
import { OwnerAvatar, personaOf } from "./persona-meta";

type SpaceRoute = Extract<ReturnType<typeof currentView>, { name: "agent-space" }>;

/** Toggles the binary Chat ↔ Super Agent Details surface for the Super Agent in front. */
export function toggleAgentSpaceHere() {
  const view = currentView();
  if (view.name === "agent-space") {
    leaveStage();
    return;
  }
  if (view.name === "group") {
    toggleGroupDrawerHere();
    return;
  }
  openAgentSpace(activePersonaId() ?? "default");
}

/**
 * The Super Agent's single-page profile over the live chat: zero secondary tabs.
 * Shows conditional live automations, identity (avatar / name / PERSONA.md),
 * engine & model, and WeChat / delete controls, with an inline drill-down into
 * the native document editor for `PERSONA.md`.
 */
export function AgentSpace() {
  const open = () => currentView().name === "agent-space";
  const route = keepLast<SpaceRoute>(() => {
    const view = currentView();
    return view.name === "agent-space" ? view : undefined;
  });
  const personaId = () => route()?.personaId ?? activePersonaId() ?? "default";
  const editingPersona = () => route()?.subview === "persona";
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
    if (editingPersona()) {
      setAgentSpaceSubview(undefined);
      return;
    }
    leaveStage();
  };

  effect(() => {
    if (!open()) return;
    const id = personaId();
    if (!personaSession()) void ensurePersonalAgent(id);
  });

  // A deleted non-default Super Agent has no profile to stand in; leave before the route points nowhere.
  effect(() => {
    if (!open()) return;
    const id = personaId();
    if (id === "default") return;
    const known = personalAgents();
    if (known.length > 0 && !known.some((entry) => (entry.personaId ?? "default") === id)) leaveStage();
  });

  const profileLeft = (
    <View class="min-w-0 flex-row items-center gap-2">
      <OwnerAvatar personaId={personaId()} size={22} />
      <Text class="max-w-[200px] truncate text-[14px] font-semibold text-foreground">{persona().name}</Text>
    </View>
  );

  const personaTitle = (
    <Text testID="agent-space-persona-title" class="font-mono text-[13px] font-medium text-foreground">
      PERSONA.md
    </Text>
  );

  const personaStatus = (): JSX.Element => {
    const path = personaMdPath();
    const doc = path ? ensureDoc(path) : undefined;
    return (
      <View class="flex-row items-center gap-2">
        <Text testID="agent-space-persona-save-state" class={`${uiType("xs")} tabular-nums text-subtle`}>
          {doc?.dirty() || doc?.saving() ? tr("Saving…", "正在保存…") : tr("Saved", "已保存")}
        </Text>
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
        backLabel={editingPersona() ? persona().name : undefined}
        onBack={handleBack}
        left={editingPersona() ? undefined : profileLeft}
        center={editingPersona() ? personaTitle : undefined}
        right={editingPersona() ? personaStatus() : undefined}
      />
      <If
        when={editingPersona()}
        else={
          <AgentSettingsTab
            personaId={personaId}
            active={() => open() && !editingPersona()}
            onOpenPersonaRules={() => setAgentSpaceSubview("persona")}
            onDeleted={() => leaveStage()}
          />
        }
      >
        <If when={personaMdPath()} else={<View class="min-h-0 flex-1" testID="agent-space-persona-loading" />}>
          {(path) => <DocEditor path={path()} embedded />}
        </If>
      </If>
    </StageCanvas>
  );
}
