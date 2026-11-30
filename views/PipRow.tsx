import { cleanup, createAnimatedValue, effect, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import type { JSX, MouseEvent, PressEvent, ViewRef } from "nsh";
import { tr } from "../lib/i18n";
import type { DaemonSession } from "../pi/daemon";
import { currentDaemonId, currentView, ensurePersonalAgent, isRunning, pendingSession, personaCoatOf, personalAgentIds, personalAgents } from "../store/app";
import { openDaemonSessionTab } from "../store/tabs";
import { splitTarget, type SplitTarget } from "../store/split";
import { IconButton } from "../ui/Button";
import { EASING } from "../ui/motion";
import { incomingPersonaIds, landingPersonaIds, registerPersonaBirthRow } from "../ui/persona-birth";
import { uiHeight, uiScale, uiType } from "../ui/typography";
import { FOCUS_RING, HOVER_REVEAL, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { Presence, Reveal, keepLast } from "../ui/Reveal";
import { PersonaAvatar } from "./PersonaAvatar";
import { openPersonaCreate } from "./PersonaCreateDialog";
import { armMouseDrag, clearRowDragPress, DropRow, endMouseDrag, registerDropList, type SplitDragInfo } from "./sidebar-drag";

const isModPress = (e?: { modifiers?: { platform?: boolean; control?: boolean } }) =>
  Boolean(platform.os === "macos" ? e?.modifiers?.platform : e?.modifiers?.control);

type PersonaListEntry = {
  personaId: string;
  title: string;
  id?: DaemonSession["id"];
  file?: DaemonSession["file"];
  status?: DaemonSession["status"];
  unread?: boolean;
  unreadCount?: number;
  avatar?: string;
  coat?: string;
  cwd?: string;
  agentId?: string;
};

/** The default Pip exists even before its daemon session has ever been started. */
function personaEntries(): PersonaListEntry[] {
  const byId = new Map<string, PersonaListEntry>();
  for (const persona of personalAgents()) {
    const personaId = persona.personaId ?? "default";
    byId.set(personaId, { ...persona, personaId });
  }
  const list: PersonaListEntry[] = [];
  for (const personaId of personalAgentIds()) {
    const existing = byId.get(personaId);
    if (existing) list.push(existing);
    else if (personaId === "default") list.push({ personaId: "default", title: "Pip", status: "idle", unread: false });
  }
  return list;
}

async function openPersonalAgent(personaId: string, newTab: boolean) {
  const id = await ensurePersonalAgent(personaId);
  if (id) openDaemonSessionTab(id, { newTab });
}

// `<Each>` keeps a row by persona id, so every changing input stays an accessor:
// reading `many` or the item once would freeze the first single Pip row without its drag wrapper.
function PersonaRowItem(props: { persona: () => PersonaListEntry; draggable: () => boolean; trailing?: () => JSX.Element }) {
  const persona = () => props.persona();
  const birthIncoming = () => incomingPersonaIds().has(persona().personaId);
  const birthLanding = () => landingPersonaIds().has(persona().personaId);
  const initialIncoming = untracked(incomingPersonaIds).has(persona().personaId);
  const birthOpen = signal(!initialIncoming);
  const birthOpacity = createAnimatedValue(initialIncoming ? 0 : 1);
  const avatarBirthScale = createAnimatedValue(1);
  const birthSweepX = createAnimatedValue(-44);
  const birthSweepOpacity = createAnimatedValue(0);
  const rowNode = signal<ViewRef | undefined>(undefined);
  effect(() => {
    const node = rowNode();
    if (!node) return;
    const unregister = registerPersonaBirthRow(persona().personaId, node);
    if (unregister) cleanup(unregister);
  });
  effect(() => {
    if (birthIncoming() && !birthOpen()) {
      requestAnimationFrame(() => {
        if (birthIncoming()) birthOpen.set(true);
      });
    }
    if (!birthIncoming() && !birthLanding()) birthOpacity.set(1);
    if (birthLanding()) {
      void birthOpacity.timing(1, { duration: reduceMotion() ? 0 : 140, easing: EASING.signature });
      avatarBirthScale.set(0.86);
      void avatarBirthScale.spring(1, { stiffness: 420, damping: 22, mass: 0.9 });
      if (!reduceMotion()) {
        birthSweepX.set(-44);
        birthSweepOpacity.set(0);
        void birthSweepX.timing(300, { duration: 420, easing: EASING.signature });
        void birthSweepOpacity.keyframes(
          [
            { offset: 0, value: 0 },
            { offset: 0.18, value: 0.85 },
            { offset: 1, value: 0 },
          ],
          { duration: 420, easing: EASING.signature },
        );
      }
    } else if (!birthIncoming()) {
      avatarBirthScale.set(1);
      birthSweepOpacity.set(0);
      birthSweepX.set(-44);
    }
  });
  const open = () => {
    const id = persona().id;
    if (id === undefined) return false;
    const heading = pendingSession();
    return (heading ? heading.daemonId : currentDaemonId()) === id;
  };
  const selected = () => open() && currentView().name === "chat";
  const working = () => (open() && isRunning()) || persona().status === "working" || persona().status === "blocked";
  const unreadCount = () => {
    const raw = persona().unreadCount;
    const count = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : persona().unread ? 1 : 0;
    return Math.max(0, count);
  };
  const splitViewing = () => {
    const id = persona().id;
    const target = splitTarget();
    if (!id || target?.kind !== "chat" || currentView().name === "settings") return false;
    return target.daemonId === id || Boolean(target.file && persona().file && target.file === persona().file);
  };
  const viewing = () => (open() && currentView().name === "chat") || splitViewing();
  const showUnread = () => unreadCount() > 0 && !viewing();
  const heldBadgeCount = keepLast(() => {
    const count = unreadCount();
    return count > 0 ? count : undefined;
  });
  const badgeCount = () => heldBadgeCount() ?? 0;
  const unreadText = () => (badgeCount() > 99 ? "99+" : `${badgeCount()}`);
  const unreadLabel = () =>
    badgeCount() === 1
      ? tr("1 unread message", "1 条未读消息")
      : tr(`${badgeCount()} unread messages`, `${badgeCount()} 条未读消息`);
  const badgeSize = () => Math.max(15, Math.min(21, Math.round(18 * uiScale())));
  const title = () => persona().title || "Pip";
  const splitInfo = (): SplitDragInfo => {
    const current = persona();
    const target: Extract<SplitTarget, { kind: "chat" }> = {
      kind: "chat",
      ref: current.file ?? (current.id ? `daemon:${current.id}` : `persona:${current.personaId}`),
      ...(current.file ? { file: current.file } : {}),
      ...(current.id ? { daemonId: current.id } : {}),
      personaId: current.personaId,
      ...(current.cwd ? { cwd: current.cwd } : {}),
      ...(current.agentId ? { agentId: current.agentId } : {}),
      title: title(),
    };
    return { target, title: title(), ...(current.agentId ? { agentId: current.agentId } : {}) };
  };
  const dragSpec = () => ({
    list: props.draggable() ? "personas" : "__split__",
    id: persona().personaId,
    split: splitInfo(),
  });
  const trailing = () => props.trailing?.();
  const openRow = (newTab: boolean) => {
    clearRowDragPress();
    void openPersonalAgent(persona().personaId, newTab);
  };
  const row = (
    <View class="group relative flex-1">
      <View
        role="button"
        testID={persona().personaId === "default" ? "sidebar-pip" : `sidebar-persona-${persona().personaId}`}
        accessibilityLabel={title()}
        accessibilityState={{ selected: selected() }}
        onPress={(e: PressEvent) => openRow(isModPress(e))}
        onPressDown={(e: PressEvent) => {
          if (!isModPress(e)) armMouseDrag(dragSpec(), e.pagePosition.y, e.pagePosition.x);
        }}
        onPressUp={endMouseDrag}
        onMouseUp={(e: MouseEvent) => {
          if (e.button === "middle") openRow(true);
        }}
        tooltip={tip(tr(`${title()}, your personal agent`, `${title()}，你的私人助理`), undefined, "right")}
        class={`${uiHeight(32)} flex-row items-center gap-1.5 rounded-lg corner-squircle border-[0.5px] px-2.5 ${trailing() ? "pr-8" : ""} ${PRESS} ${FOCUS_RING} hover:bg-sidebar-accent active:bg-sidebar-accent ${
          selected() ? "border-hairline bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-transparent"
        } ${birthLanding() ? "bg-brand-soft" : ""}`}
      >
        <View class="size-5 shrink-0 items-center justify-center overflow-hidden rounded-full" style={{ transform: [{ scale: avatarBirthScale }] }}>
          <PersonaAvatar avatar={() => persona().avatar} coat={() => personaCoatOf(persona())} size={16} mood={working() ? "work" : "idle"} still={!working()} />
        </View>
        <Text class={`min-w-0 flex-1 truncate ${uiType("base")} text-sidebar-foreground ${selected() ? "font-medium" : ""}`}>{title()}</Text>
        <Presence
          show={showUnread()}
          duration={160}
          testID={persona().personaId === "default" ? "sidebar-pip-unread" : `sidebar-persona-${persona().personaId}-unread`}
          accessibilityLabel={unreadLabel()}
          class={`h-[${badgeSize()}px] min-w-[${badgeSize()}px] shrink-0 items-center justify-center rounded-full bg-brand px-1.5`}
        >
          <Text class={`${uiType("2xs")} font-semibold tabular-nums text-brand-foreground`}>{unreadText()}</Text>
        </Presence>
      </View>
      {trailing()}
    </View>
  );
  const birthRow = (
    <View class="relative flex-1">
      <View ref={(node: ViewRef | undefined) => rowNode.set(node)} class="pointer-events-none absolute left-0 top-0 h-8 w-full opacity-0" />
      <Reveal open={birthOpen()}>
        <View class="flex-1" style={{ opacity: birthOpacity }}>
          {row}
        </View>
      </Reveal>
      <If when={birthLanding()}>
        <View class="pointer-events-none absolute inset-0 overflow-hidden rounded-lg">
          <View
            testID="persona-birth-sweep"
            class="absolute inset-y-1 w-10 rounded-full bg-brand/10"
            style={{ transform: [{ translateX: birthSweepX }], opacity: birthSweepOpacity }}
          />
        </View>
      </If>
    </View>
  );
  return (
    <If
      when={props.draggable()}
      else={
        <DropRow list="__split__" id={persona().personaId} split={splitInfo}>
          {birthRow}
        </DropRow>
      }
    >
      <DropRow list="personas" id={persona().personaId} split={splitInfo}>
        {birthRow}
      </DropRow>
    </If>
  );
}

/**
 * The personal agents pinned above the sidebar's lists. One persona stays a
 * single compact row; more get a quiet section heading. The `+` opens a small
 * floating creation surface and the new persona opens straight into conversation.
 */
export function PipRow() {
  const entries = () => personaEntries();
  const many = () => entries().length > 1;

  const addButton = (className = "") => (
    <IconButton
      icon="plus"
      size="sm"
      label={tr("New personal agent", "新建个人智能体")}
      testID="sidebar-persona-add"
      class={className}
      onPress={() => {
        openPersonaCreate();
      }}
    />
  );

  return (
    <View
      testID="sidebar-personas"
      ref={(ref) => registerDropList("personas", ref, { fixed: true })}
      class="shrink-0 px-2 pb-1"
    >
      {many() ? (
        <View class="flex-row items-center justify-between pl-2.5 pr-1 pt-1">
          <Text class={`${uiType("2xs")} font-medium tracking-wide text-subtle`}>{tr("Personal", "个人智能体")}</Text>
          {addButton()}
        </View>
      ) : null}
      <Each of={entries()} key={(persona) => persona.personaId}>
        {(persona, index) => (
          <PersonaRowItem
            persona={persona}
            draggable={many}
            trailing={() =>
              !many() && index() === 0 ? (
                <View class={`absolute right-1 top-1/2 -translate-y-1/2 ${HOVER_REVEAL}`}>{addButton()}</View>
              ) : undefined
            }
          />
        )}
      </Each>
    </View>
  );
}
