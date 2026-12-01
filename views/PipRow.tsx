import { cleanup, createAnimatedValue, effect, keymap, Overlay, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import type { ContextMenuEvent, InputRef, MouseEvent, PressEvent, ViewRef } from "nsh";
import { Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { tr, tf } from "../lib/i18n";
import type { DaemonSession } from "../pi/daemon";
import { currentDaemonId, currentView, ensurePersonalAgent, isRunning, pendingSession, personaCoatOf, personalAgentIds, personalAgents, renamePersonalAgent } from "../store/app";
import { openDaemonSessionTab } from "../store/tabs";
import { openSplit, splitTarget, type SplitTarget } from "../store/split";
import { IconButton } from "../ui/Button";
import { EASING } from "../ui/motion";
import { incomingPersonaIds, landingPersonaIds, registerPersonaBirthRow } from "../ui/persona-birth";
import { uiHeight, uiScale, uiType } from "../ui/typography";
import { FOCUS_RING, HOVER_REVEAL, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { Presence, Reveal, keepLast } from "../ui/Reveal";
import { PersonaAvatar } from "./PersonaAvatar";
import { openPersonaCreate } from "./PersonaCreateDialog";
import { confirmDeletePersonalAgent } from "./PersonaDelete";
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
function PersonaRowItem(props: { persona: () => PersonaListEntry; draggable: () => boolean }) {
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
  const editing = signal(false);
  const name = signal("");
  const inputRef = signal<InputRef | undefined>(undefined);
  const actionsRef = signal<ViewRef | undefined>(undefined);
  const menuOpen = signal(false);
  let menuSeq = 0;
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
      : tf("{badgeCount} unread messages", "{badgeCount} 条未读消息", {"badgeCount": badgeCount()});
  const badgeSize = () => Math.max(15, Math.min(21, Math.round(18 * uiScale())));
  const title = () => persona().title || "Pip";
  const beginEdit = () => {
    clearRowDragPress();
    name.set(title());
    editing.set(true);
  };
  const cancelEdit = () => {
    name.set(title());
    editing.set(false);
  };
  const commitEdit = () => {
    if (!editing()) return;
    const next = name().replace(/\s+/g, " ").trim();
    editing.set(false);
    if (!next || next === title()) return;
    void (async () => {
      const id = persona().id ?? (await ensurePersonalAgent(persona().personaId));
      if (id) await renamePersonalAgent(id, next);
    })();
  };
  effect(() => {
    if (!editing()) return;
    cleanup(keymap.bind("escape", cancelEdit, { when: "always" }));
  });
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
  const openRow = (newTab: boolean) => {
    clearRowDragPress();
    void openPersonalAgent(persona().personaId, newTab);
  };
  const menuItems = (): MenuItem[] => {
    const current = persona();
    const target = splitInfo().target;
    const deletable = current.personaId !== "default";
    return [
      { label: tr("Open", "打开"), onSelect: () => openRow(false) },
      { label: tr("Open in New Tab", "在新标签页中打开"), onSelect: () => openRow(true) },
      { label: tr("Split Right", "向右分屏"), onSelect: () => openSplit(target, "right") },
      { label: tr("Split Left", "向左分屏"), onSelect: () => openSplit(target, "left") },
      { type: "separator" },
      { label: tr("Rename…", "重命名…"), onSelect: beginEdit },
      ...(deletable
        ? [
            { type: "separator" } as MenuItem,
            {
              label: tr("Delete Super Agent…", "删除 Super Agent…"),
              disabled: !current.id,
              onSelect: () => {
                if (current.id) void confirmDeletePersonalAgent(current.id, title());
              },
            },
          ]
        : []),
    ];
  };
  const openMenu = (at?: { x: number; y: number }) => {
    const seq = ++menuSeq;
    menuOpen.set(true);
    void Menu.popup(menuItems(), at).finally(() => {
      if (seq === menuSeq) menuOpen.set(false);
    });
  };
  const openActions = () => {
    const button = actionsRef();
    if (!button) {
      openMenu();
      return;
    }
    void button.measure().then(
      (placement) => {
        if (!placement) {
          openMenu();
          return;
        }
        openMenu({
          x: placement.pagePosition.x + placement.bounds.size.width / 2 - 12,
          y: placement.pagePosition.y + placement.bounds.size.height + 6,
        });
      },
      () => openMenu(),
    );
  };
  const rowPadding = () => (editing() || showUnread() ? "pr-10" : "pr-2.5");
  const row = (
    <View class="group relative flex-1">
      <View
        role="button"
        testID={persona().personaId === "default" ? "sidebar-pip" : `sidebar-persona-${persona().personaId}`}
        accessibilityLabel={title()}
        accessibilityState={{ selected: selected() }}
        onPress={(e: PressEvent) => {
          if (!editing()) openRow(isModPress(e));
        }}
        onPressDown={(e: PressEvent) => {
          if (!editing() && !isModPress(e)) armMouseDrag(dragSpec(), e.pagePosition.y, e.pagePosition.x);
        }}
        onPressUp={endMouseDrag}
        onMouseUp={(e: MouseEvent) => {
          if (!editing() && e.button === "middle") openRow(true);
        }}
        tooltip={tip(tf("{title}, your Super Agent", "{title}，你的 Super Agent", {"title": title()}), undefined, "right")}
        class={`${uiHeight(32)} flex-row items-center gap-1.5 rounded-lg corner-squircle border-[0.5px] pl-2.5 ${rowPadding()} ${PRESS} ${FOCUS_RING} hover:bg-sidebar-accent active:bg-sidebar-accent ${
          selected() ? "border-hairline bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-transparent"
        } ${birthLanding() ? "bg-brand-soft" : ""}`}
      >
        <View class="size-5 shrink-0 items-center justify-center overflow-hidden rounded-full" style={{ transform: [{ scale: avatarBirthScale }] }}>
          <PersonaAvatar avatar={() => persona().avatar} coat={() => personaCoatOf(persona())} size={16} mood={working() ? "work" : "idle"} still={!working()} />
        </View>
        {editing() ? (
          <>
            <Input
              ref={(ref) => {
                if (ref) inputRef.set(ref);
              }}
              autoFocus
              value={name()}
              onChange={({ value }) => name.set(value)}
              onSubmit={commitEdit}
              onBlur={commitEdit}
              scrollbar={false}
              accessibilityLabel={tr("Super Agent name", "Super Agent 名称")}
              testID={`sidebar-persona-rename-${persona().personaId}`}
              class={`${uiHeight(24)} min-w-0 flex-1 rounded-md px-1.5 ${uiType("base")} text-sidebar-foreground caret-brand`}
            />
            <If when={inputRef()}>
              {(field) => <Overlay anchor={field()} onPressOutside={commitEdit} onCancel={cancelEdit} />}
            </If>
          </>
        ) : (
          <Text class={`min-w-0 flex-1 truncate ${uiType("base")} text-sidebar-foreground ${selected() ? "font-medium" : ""}`}>{title()}</Text>
        )}
      </View>
      <View
        class={`pointer-events-none absolute right-1 top-1/2 min-w-6 -translate-y-1/2 flex-row items-center justify-end transition-opacity ${
          menuOpen() ? "opacity-0" : "group-hover:opacity-0"
        }`}
      >
        <Presence
          show={showUnread() && !editing()}
          duration={160}
          testID={persona().personaId === "default" ? "sidebar-pip-unread" : `sidebar-persona-${persona().personaId}-unread`}
          accessibilityLabel={unreadLabel()}
          class={`h-[${badgeSize()}px] min-w-[${badgeSize()}px] shrink-0 items-center justify-center rounded-full bg-brand px-1.5`}
        >
          <Text class={`${uiType("2xs")} font-semibold tabular-nums text-brand-foreground`}>{unreadText()}</Text>
        </Presence>
      </View>
      <View
        ref={(ref) => {
          if (ref) actionsRef.set(ref);
        }}
        class={`absolute right-1 top-1/2 -translate-y-1/2 transition-opacity ${menuOpen() ? "opacity-100" : HOVER_REVEAL} focus-within:opacity-100`}
      >
        <IconButton
          icon="more"
          size="sm"
          label={tr("Super Agent actions", "Super Agent 操作")}
          testID={persona().personaId === "default" ? "sidebar-pip-actions" : `sidebar-persona-actions-${persona().personaId}`}
          tipPlacement="right"
          hitSlop={{ top: 2, bottom: 2 }}
          onPress={openActions}
        />
      </View>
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
        <DropRow list="__split__" id={persona().personaId} split={splitInfo} onContextMenu={(e: ContextMenuEvent) => openMenu(e.pagePosition)}>
          {birthRow}
        </DropRow>
      }
    >
      <DropRow list="personas" id={persona().personaId} split={splitInfo} onContextMenu={(e: ContextMenuEvent) => openMenu(e.pagePosition)}>
        {birthRow}
      </DropRow>
    </If>
  );
}

/**
 * The personal agents pinned above the sidebar's lists under one quiet section
 * heading. The `+` opens a small floating creation surface and the new persona
 * opens straight into conversation.
 */
export function PipRow() {
  const entries = () => personaEntries();
  const many = () => entries().length > 1;

  const addButton = (className = "") => (
    <IconButton
      icon="plus"
      size="sm"
      label={tr("New Super Agent", "新建 Super Agent")}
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
      <View class={`relative ${uiHeight(24)} flex-row items-center pl-2.5 pr-8`}>
        <Text class={`shrink-0 truncate ${uiType("sm")} text-subtle`}>{tr("Super Agents", "Super Agent")}</Text>
        <View class="absolute right-1 top-1/2 -translate-y-1/2">{addButton()}</View>
      </View>
      <Each of={entries()} key={(persona) => persona.personaId}>
        {(persona) => <PersonaRowItem persona={persona} draggable={many} />}
      </Each>
    </View>
  );
}
