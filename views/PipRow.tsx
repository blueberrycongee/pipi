import { cleanup, computed, createAnimatedValue, effect, keymap, Overlay, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import type { ContextMenuEvent, InputRef, KeyEvent, MouseEvent, PressEvent, ViewRef } from "nsh";
import { Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { tr, tf } from "../lib/i18n";
import type { DaemonSession } from "../pi/daemon";
import {
  currentDaemonId,
  currentView,
  isStageView,
  daemonStatusOf,
  daemonUnreadCountOf,
  ensurePersonalAgent,
  groupIdFromBoardId,
  isRunning,
  leaveStage,
  listedPersonalAgentIds,
  pendingSession,
  personaCoatOf,
  personalAgentIds,
  personalAgents,
  pinPersonalAgent,
  pinnedPersonalAgentIds,
  renamePersonalAgent,
  unpinPersonalAgent,
  updateGroupAction,
  underlyingView,
} from "../store/app";
import { openDaemonSessionTab } from "../store/tabs";
import { endSplitDrag, openSplit, revealGroupChat, splitDrag, splitTarget, type SplitTarget } from "../store/split";
import { IconButton } from "../ui/Button";
import { EASING } from "../ui/motion";
import { incomingPersonaIds, landingPersonaIds, registerPersonaBirthRow } from "../ui/persona-birth";
import { uiHeight, uiRowHeight, uiScale, uiType } from "../ui/typography";
import { FOCUS_RING, HOVER_REVEAL, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { Presence, Reveal, keepLast } from "../ui/Reveal";
import { PersonaAvatar } from "./PersonaAvatar";
import { isMobile } from "../lib/layout";
import { openPersonaNotes } from "../store/persona-notes";
import { groups } from "../store/groups";
import type { GroupRecord } from "../pi/daemon";
import { openCreate } from "./create-sheet";
import { CreateMenuPopover } from "./CreateMenuPopover";
import { GroupAvatar, type GroupMemberRef } from "./GroupAvatar";
import { confirmDeleteGroup } from "./GroupDelete";
import { confirmDeletePersonalAgent } from "./PersonaDelete";
import {
  BOARD_LAYOUT_SPRING,
  TILE_HEIGHT,
  boardAct,
  boardArrives,
  boardDrag,
  boardGridBox,
  boardHides,
  boardLive,
  boardMoves,
  boardPressDown,
  boardPressTaken,
  boardPreview,
  boardWidth,
  createFlow,
  createStretch,
  listBoxHeight,
  previewLift,
  previewMorph,
  previewPresence,
  previewTileHeight,
  previewTileWidth,
  previewX,
  previewY,
  receivingSlot,
  registerBoard,
  registerPreviewTile,
  rowGrabY,
  rowTops,
  setBoardWidth,
  tileGrabX,
  tileGrabY,
  tileRect,
} from "./persona-board";
import {
  armMouseDrag,
  clearRowDragPress,
  disarmMouseDrag,
  endMouseDrag,
  finishDrag,
  pointerResting,
  rowDrag,
  startZonePanDrag,
  zoneDragTouches,
  type SplitDragInfo,
} from "./sidebar-drag";
import {
  RAIL_DRAG_LIST,
  createRailTileAnim,
  railLiftSpring,
  railPressDown,
  railPressTaken,
  railShiftSpring,
  railTileDragging,
  railTileLifted,
  railTileLive,
  railTileShiftTarget,
  registerRailTileAnim,
  registerRailTileRef,
  resetTileDragAndLift,
  unregisterRailTileAnim,
} from "./rail-drag";

const isModPress = (e?: { modifiers?: { platform?: boolean; control?: boolean } }) =>
  Boolean(platform.os === "macos" ? e?.modifiers?.platform : e?.modifiers?.control);

export type PersonaListEntry = {
  personaId: string;
  title: string;
  id?: DaemonSession["id"];
  file?: DaemonSession["file"];
  avatar?: string;
  coat?: string;
  cwd?: string;
  agentId?: string;
  groupId?: string;
  groupMembers?: GroupMemberRef[];
  groupUnreadCount?: number;
};

const DEFAULT_PIP_ENTRY: PersonaListEntry = { personaId: "default", title: "Pip" };
const sameGroupMembers = (a?: readonly GroupMemberRef[], b?: readonly GroupMemberRef[]) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.length === b.length &&
    a.every((m, i) => m.personaId === b[i].personaId && m.avatar === b[i].avatar && m.coat === b[i].coat));
const samePersonaEntry = (a: PersonaListEntry, b: PersonaListEntry) =>
  a.personaId === b.personaId &&
  a.title === b.title &&
  a.id === b.id &&
  a.file === b.file &&
  a.avatar === b.avatar &&
  a.coat === b.coat &&
  a.cwd === b.cwd &&
  a.agentId === b.agentId &&
  a.groupId === b.groupId &&
  a.groupUnreadCount === b.groupUnreadCount &&
  sameGroupMembers(a.groupMembers, b.groupMembers);

const samePersonaEntries = (a: readonly PersonaListEntry[], b: readonly PersonaListEntry[]) =>
  a === b || (a.length === b.length && a.every((entry, i) => entry === b[i]));

let prevPersonaEntries = new Map<string, PersonaListEntry>();

/** The default Pip exists even before its daemon session has ever been started; groups join the same board. */
const personaEntryMap = computed<Map<string, PersonaListEntry>>(() => {
  const sessions = new Map<string, DaemonSession>();
  for (const persona of personalAgents()) {
    sessions.set(persona.personaId ?? "default", persona);
  }
  const groupMap = new Map<string, GroupRecord>();
  for (const g of groups()) {
    groupMap.set(g.id, g);
  }
  const byId = new Map<string, PersonaListEntry>();
  for (const boardId of personalAgentIds()) {
    const groupId = groupIdFromBoardId(boardId);
    if (groupId) {
      const g = groupMap.get(groupId);
      if (!g) continue;
      const members: GroupMemberRef[] = g.memberPersonaIds.map((pid) => {
        const member = sessions.get(pid);
        return { personaId: pid, avatar: member?.avatar, coat: member?.coat };
      });
      const next: PersonaListEntry = {
        personaId: boardId,
        title: g.name,
        groupId: g.id,
        groupMembers: members,
        groupUnreadCount: g.unreadCount,
      };
      const prev = prevPersonaEntries.get(boardId);
      byId.set(boardId, prev && samePersonaEntry(prev, next) ? prev : next);
      continue;
    }
    const existing = sessions.get(boardId);
    if (existing) {
      const next: PersonaListEntry = {
        personaId: boardId,
        title: existing.title,
        id: existing.id,
        file: existing.file,
        avatar: existing.avatar,
        coat: existing.coat,
        cwd: existing.cwd,
        agentId: existing.agentId,
      };
      const prev = prevPersonaEntries.get(boardId);
      byId.set(boardId, prev && samePersonaEntry(prev, next) ? prev : next);
    } else if (boardId === "default") {
      byId.set(boardId, DEFAULT_PIP_ENTRY);
    }
  }
  prevPersonaEntries = byId;
  return byId;
});

/** The phone home surface consumes the same entries in sidebar order. */
export function personaEntries(): PersonaListEntry[] {
  const byId = personaEntryMap();
  const list: PersonaListEntry[] = [];
  for (const personaId of personalAgentIds()) {
    const existing = byId.get(personaId);
    if (existing) list.push(existing);
  }
  return list;
}

const entriesOf = (ids: readonly string[]) => {
  const byId = personaEntryMap();
  const out: PersonaListEntry[] = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (entry !== undefined) out.push(entry);
  }
  return out;
};

async function openPersonalAgent(personaId: string, newTab: boolean) {
  const id = await ensurePersonalAgent(personaId);
  if (id) openDaemonSessionTab(id, { newTab });
}

/** Whether this entry's own conversation is the one attached now. */
function personaEntryOpen(entry: PersonaListEntry) {
  const daemonId = entry.id;
  if (daemonId === undefined) return false;
  const heading = pendingSession();
  return (heading ? heading.daemonId : currentDaemonId()) === daemonId;
}

/** The resting selected state a tile wears in the conversation view. */
function personaEntrySelected(entry: PersonaListEntry) {
  const view = currentView();
  if (view.name === "automations") return false;
  const base = underlyingView();
  if (entry.groupId) return base.name === "group" && base.groupId === entry.groupId;
  if (!personaEntryOpen(entry)) return false;
  if (base.name === "chat") return true;
  return view.name === "agent-space" && view.personaId === entry.personaId;
}

/** Whether the entry's session or its attached conversation is at work. */
function personaEntryWorking(entry: PersonaListEntry) {
  if (entry.groupId) return Boolean(groups().find((group) => group.id === entry.groupId)?.respondingPersonaId);
  if (personaEntryOpen(entry) && isRunning()) return true;
  const status = daemonStatusOf(entry.id);
  return status === "working" || status === "blocked";
}

/**
 * What a Super Agent is in the sidebar whichever way it is shown — a tile on the
 * grid or a row in the list under it: its standing, its rename, its menu, and
 * the press that opens it or lifts it into a drag. `<Each>` keeps one by persona
 * id, so everything that changes stays an accessor.
 */
function usePersona(persona: () => PersonaListEntry) {
  const id = untracked(() => persona().personaId);
  const editing = signal(false);
  const name = signal("");
  const inputRef = signal<InputRef | undefined>(undefined);
  const menuOpen = signal(false);
  let menuSeq = 0;
  const open = () => personaEntryOpen(persona());
  const selected = () => personaEntrySelected(persona());
  const working = () => personaEntryWorking(persona());
  const unreadCount = () => (persona().groupId ? (persona().groupUnreadCount ?? 0) : daemonUnreadCountOf(persona().id));
  const splitViewing = () => {
    const current = persona();
    const target = splitTarget();
    if (isStageView()) return false;
    if (current.groupId) return target?.kind === "group" && target.groupId === current.groupId;
    const daemonId = current.id;
    if (!daemonId || target?.kind !== "chat") return false;
    return target.daemonId === daemonId || Boolean(target.file && current.file && target.file === current.file);
  };
  const viewing = () => (persona().groupId ? selected() : open() && currentView().name === "chat") || splitViewing();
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
  const title = () => persona().title || "Pip";
  const pinned = () => pinnedPersonalAgentIds().includes(id);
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
    const groupId = persona().groupId;
    if (groupId) {
      void updateGroupAction(groupId, { name: next });
      return;
    }
    void (async () => {
      const daemonId = persona().id ?? (await ensurePersonalAgent(id));
      if (daemonId) await renamePersonalAgent(daemonId, next);
    })();
  };
  effect(() => {
    if (!editing()) return;
    cleanup(keymap.bind("escape", cancelEdit, { when: "always" }));
  });
  const splitInfo = (): SplitDragInfo => {
    const current = persona();
    if (current.groupId) {
      const target: Extract<SplitTarget, { kind: "group" }> = {
        kind: "group",
        groupId: current.groupId,
        title: title(),
      };
      return { target, title: title() };
    }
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
  const openRow = (newTab: boolean) => {
    clearRowDragPress();
    const groupId = persona().groupId;
    if (groupId) {
      revealGroupChat(groupId);
      return;
    }
    const view = currentView();
    if (!newTab && view.name === "agent-space" && view.personaId === id) {
      leaveStage();
      return;
    }
    void openPersonalAgent(id, newTab);
  };
  const menuItems = (): MenuItem[] => {
    const current = persona();
    const target = splitInfo().target;
    if (current.groupId) {
      const gid = current.groupId;
      return [
        { label: tr("Open", "打开"), onSelect: () => openRow(false) },
        { label: tr("Split Right", "向右分屏"), onSelect: () => openSplit(target, "right") },
        { label: tr("Split Left", "向左分屏"), onSelect: () => openSplit(target, "left") },
        { type: "separator" },
        pinned()
          ? { label: tr("Remove from Grid", "移出置顶宫格"), onSelect: () => boardAct(id, () => unpinPersonalAgent(id)) }
          : { label: tr("Pin to Grid", "置顶到宫格"), onSelect: () => boardAct(id, () => pinPersonalAgent(id)) },
        { label: tr("Rename…", "重命名…"), onSelect: beginEdit },
        { type: "separator" },
        {
          label: tr("Disband Group…", "解散群聊…"),
          onSelect: () => void confirmDeleteGroup(gid, title()),
        },
      ];
    }
    const deletable = current.personaId !== "default";
    return [
      { label: tr("Open", "打开"), onSelect: () => openRow(false) },
      { label: tr("Open in New Tab", "在新标签页中打开"), onSelect: () => openRow(true) },
      { label: tr("Split Right", "向右分屏"), onSelect: () => openSplit(target, "right") },
      { label: tr("Split Left", "向左分屏"), onSelect: () => openSplit(target, "left") },
      { type: "separator" },
      ...(isMobile()
        ? [
            {
              label: tr("Notebook…", "笔记…"),
              onSelect: () => openPersonaNotes({ personaId: current.personaId, ...(current.id ? { sessionId: current.id } : {}), title: title() }),
            } as MenuItem,
          ]
        : []),
      pinned()
        ? { label: tr("Remove from Grid", "移出置顶宫格"), onSelect: () => boardAct(id, () => unpinPersonalAgent(id)) }
        : { label: tr("Pin to Grid", "置顶到宫格"), onSelect: () => boardAct(id, () => pinPersonalAgent(id)) },
      { label: tr("New Group With…", "拉入新群聊…"), onSelect: () => openCreate({ view: "group", chips: [current.personaId] }) },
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
  return {
    id,
    title,
    selected,
    working,
    unreadCount,
    showUnread,
    unreadText,
    unreadLabel,
    editing,
    name,
    inputRef,
    menuOpen,
    cancelEdit,
    commitEdit,
    splitInfo,
    openRow,
    openMenu,
    onPress: (e: PressEvent) => {
      // A press that carried it somewhere was a drop.
      if (boardPressTaken() || editing()) return;
      openRow(isModPress(e));
    },
    onPressDown: (e: PressEvent) => {
      boardPressDown(e.pagePosition.x, e.pagePosition.y);
      if (!editing() && !isModPress(e)) armMouseDrag({ list: "personas", id, split: splitInfo() }, e.pagePosition.y, e.pagePosition.x);
    },
    onMouseUp: (e: MouseEvent) => {
      if (!editing() && e.button === "middle") openRow(true);
    },
    touches: zoneDragTouches(() => ({ list: "personas", id, split: splitInfo() })),
  };
}

/** A tile or row put there by name fades in once; everything else is there on its first frame. */
function useArrival(id: string) {
  const arrives = boardArrives(id) && !untracked(reduceMotion);
  const appear = createAnimatedValue(arrives ? 0 : 1);
  if (arrives) void appear.timing(1, { duration: 180, easing: EASING.signature });
  cleanup(() => void appear.stop());
  return appear;
}

function RenameField(props: { persona: ReturnType<typeof usePersona> }) {
  const persona = props.persona;
  return (
    <>
      <Input
        ref={(ref) => {
          if (ref) persona.inputRef.set(ref);
        }}
        autoFocus
        value={persona.name()}
        onChange={({ value }) => persona.name.set(value)}
        onSubmit={persona.commitEdit}
        onBlur={persona.commitEdit}
        scrollbar={false}
        accessibilityLabel={tr("Super Agent name", "Super Agent 名称")}
        testID={`sidebar-persona-rename-${persona.id}`}
        class={`${uiHeight(24)} min-w-0 flex-1 rounded-md px-1.5 ${uiType("base")} text-sidebar-foreground caret-brand`}
      />
      <If when={persona.inputRef()}>
        {(field) => <Overlay anchor={field()} onPressOutside={persona.commitEdit} onCancel={persona.cancelEdit} />}
      </If>
    </>
  );
}

const NO_RECT = { x: 0, y: 0, width: 0, height: TILE_HEIGHT };

/**
 * A pinned Super Agent: a tile that is its avatar and nothing else — the name
 * and what it is doing are the tooltip's. The tile lies where a release now
 * would leave it and gets there on a spring from wherever it is.
 */
function PersonaTile(props: { persona: () => PersonaListEntry }) {
  const persona = usePersona(props.persona);
  const id = persona.id;
  const entry = () => props.persona();
  const heldRect = keepLast(() => tileRect(id) ?? undefined);
  const rect = () => heldRect() ?? NO_RECT;
  const x = createFlow();
  const y = createFlow();
  const stretch = createStretch();
  const appear = useArrival(id);
  const appearScale = appear.interpolate({ inputRange: [0, 1], outputRange: [0.86, 1] });
  let laidWidth = untracked(boardWidth);
  effect(() => {
    const at = rect();
    const width = boardWidth();
    const hidden = boardHides(id);
    untracked(() => {
      // A sidebar being resized is not a tile moving: it lands with its layout. A hidden dragged tile is the preview's responsibility, so its own springs settle at once for the handover.
      const animate = width === laidWidth && boardMoves() && !hidden;
      laidWidth = width;
      x.update(at.x + at.width / 2, at.x + at.width / 2, animate);
      y.update(at.y + at.height / 2, at.y + at.height / 2, animate);
      stretch.update(at.width, animate);
    });
  });
  cleanup(() => {
    x.stop();
    y.stop();
    stretch.stop();
  });
  const anchor = signal<ViewRef | undefined>(undefined);
  effect(() => {
    const node = anchor();
    if (!node) return;
    const unregister = registerPersonaBirthRow(id, node);
    if (unregister) cleanup(unregister);
  });
  const summary = () =>
    [
      persona.title(),
      persona.working() ? tr("Working", "正在处理") : "",
      persona.unreadCount() > 0 ? persona.unreadLabel() : "",
    ]
      .filter(Boolean)
      .join(" · ");
  const groupId = untracked(() => entry().groupId);
  const testID = groupId ? `sidebar-group-${groupId}` : id === "default" ? "sidebar-pip" : `sidebar-persona-${id}`;
  return (
    <View
      class={`absolute ${pointerResting() ? "" : "group"}`}
      style={{
        left: rect().x,
        top: rect().y,
        width: rect().width,
        height: rect().height,
        zIndex: persona.editing() ? 20 : undefined,
        opacity: boardHides(id) ? 0 : appear,
        transform: [{ translateX: x.value }, { translateY: y.value }, { scale: appearScale }],
      }}
      onContextMenu={(e: ContextMenuEvent) => persona.openMenu(e.pagePosition)}
      {...persona.touches}
    >
      <View
        role="button"
        testID={testID}
        accessibilityLabel={persona.title()}
        accessibilityState={{ selected: persona.selected() }}
        onPress={persona.onPress}
        onPressDown={persona.onPressDown}
        onPressUp={endMouseDrag}
        onMouseUp={persona.onMouseUp}
        tooltip={boardDrag() !== null || persona.editing() ? undefined : tip(summary(), undefined, "bottom")}
        class={`absolute inset-0 items-center justify-center rounded-xl corner-squircle ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
      >
        <View
          testID={persona.selected() ? `${testID}-selected` : undefined}
          class={`pointer-events-none absolute inset-0 rounded-xl corner-squircle border-[0.5px] transition-colors ${
            persona.selected()
              ? "border-hairline bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark"
              : "border-transparent bg-sidebar-accent/50 group-hover:bg-sidebar-accent"
          }`}
          style={{ transform: [{ scaleX: stretch.value }] }}
        />
        <Presence
          show={persona.working()}
          duration={160}
          scaleFrom={1}
          testID={`${testID}-running`}
          accessibilityLabel={tr("Working", "正在处理")}
          class="pointer-events-none absolute inset-0"
        >
          <View
            class="size-full rounded-xl corner-squircle bg-brand/[0.11] dark:bg-brand-text/[0.16]"
            style={{ transform: [{ scaleX: stretch.value }] }}
            accessibilityElementsHidden
          />
        </Presence>
        {/* Where a newborn Super Agent's flight ends: the avatar, as a row's would be. */}
        <View
          ref={(node: ViewRef | undefined) => anchor.set(node)}
          class="pointer-events-none absolute h-8 w-9 opacity-0"
        />
        <View class={`size-7 items-center justify-center overflow-hidden ${entry().groupId ? "rounded-[7px]" : "rounded-full"}`}>
          <If
            when={Boolean(entry().groupId)}
            else={
              <PersonaAvatar
                avatar={() => entry().avatar}
                coat={() => personaCoatOf(entry())}
                size={24}
                mood={persona.working() ? "work" : "idle"}
                still
              />
            }
          >
            <GroupAvatar members={entry().groupMembers ?? []} size={24} />
          </If>
        </View>
      </View>
      <View class="pointer-events-none absolute right-1 top-1 flex-row items-center justify-end">
        <Presence
          show={persona.showUnread() && !persona.editing()}
          duration={160}
          testID={`${testID}-unread`}
          accessibilityLabel={persona.unreadLabel()}
          class="h-[15px] min-w-[15px] shrink-0 items-center justify-center rounded-full bg-brand px-1"
        >
          <Text class={`${uiType("2xs")} font-semibold tabular-nums text-brand-foreground`}>{persona.unreadText()}</Text>
        </Presence>
      </View>
      <If when={persona.editing()}>
        {/* A tile has no room for a name: the field takes the board's width over the tile's line. */}
        <View
          class="absolute top-0 flex-row items-center gap-1.5 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card pl-2.5 pr-2 shadow-sidebar-row dark:shadow-sidebar-row-dark"
          style={{ left: -rect().x, width: boardWidth(), height: rect().height }}
        >
          <View class={`size-5 shrink-0 items-center justify-center overflow-hidden ${entry().groupId ? "rounded-[5px]" : "rounded-full"}`}>
            <If
              when={Boolean(entry().groupId)}
              else={<PersonaAvatar avatar={() => entry().avatar} coat={() => personaCoatOf(entry())} size={16} still />}
            >
              <GroupAvatar members={entry().groupMembers ?? []} size={18} />
            </If>
          </View>
          <RenameField persona={persona} />
        </View>
      </If>
    </View>
  );
}

/** A Super Agent in the list under the grid: the row it has always been. */
function PersonaRowItem(props: { persona: () => PersonaListEntry }) {
  const shared = usePersona(props.persona);
  const id = shared.id;
  const persona = () => props.persona();
  const { title, selected, working, showUnread, unreadText, unreadLabel, editing, menuOpen, openMenu } = shared;
  const birthIncoming = () => incomingPersonaIds().has(id);
  const birthLanding = () => landingPersonaIds().has(id);
  const initialIncoming = untracked(incomingPersonaIds).has(id);
  const birthOpen = signal(!initialIncoming);
  const birthOpacity = createAnimatedValue(initialIncoming ? 0 : 1);
  const avatarBirthScale = createAnimatedValue(1);
  const birthSweepX = createAnimatedValue(-44);
  const birthSweepOpacity = createAnimatedValue(0);
  const rowNode = signal<ViewRef | undefined>(undefined);
  const actionsRef = signal<ViewRef | undefined>(undefined);
  const flow = createFlow();
  const appear = useArrival(id);
  let birthOpenFrame: number | undefined;
  let birthLandingStarted = false;
  const cancelBirthOpenFrame = () => {
    if (birthOpenFrame !== undefined) cancelAnimationFrame(birthOpenFrame);
    birthOpenFrame = undefined;
  };
  const stopBirthAnimations = () => {
    void birthOpacity.stop();
    void avatarBirthScale.stop();
    void birthSweepX.stop();
    void birthSweepOpacity.stop();
  };
  cleanup(flow.stop);
  cleanup(() => {
    cancelBirthOpenFrame();
    stopBirthAnimations();
  });
  effect(() => {
    const tops = rowTops(id);
    const hidden = boardHides(id);
    if (!tops) return;
    untracked(() => flow.update(tops.natural, tops.shown, boardMoves() && !hidden));
  });
  effect(() => {
    const node = rowNode();
    if (!node) return;
    const unregister = registerPersonaBirthRow(id, node);
    if (unregister) cleanup(unregister);
  });
  effect(() => {
    const incoming = birthIncoming();
    const landing = birthLanding();
    if (incoming && !birthOpen()) {
      if (birthOpenFrame === undefined) {
        birthOpenFrame = requestAnimationFrame(() => {
          birthOpenFrame = undefined;
          if (birthIncoming()) birthOpen.set(true);
        });
      }
    } else {
      cancelBirthOpenFrame();
    }
    if (!landing) birthLandingStarted = false;
    if (landing) {
      if (birthLandingStarted) return;
      birthLandingStarted = true;
      stopBirthAnimations();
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
    } else if (!incoming) {
      stopBirthAnimations();
      birthOpacity.set(1);
      avatarBirthScale.set(1);
      birthSweepOpacity.set(0);
      birthSweepX.set(-44);
    }
  });
  const badgeSize = () => Math.max(15, Math.min(21, Math.round(18 * uiScale())));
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
  const groupId = untracked(() => persona().groupId);
  const testID = groupId ? `sidebar-group-${groupId}` : id === "default" ? "sidebar-pip" : `sidebar-persona-${id}`;
  const row = (
    <View class="group relative flex-1">
      <View
        role="button"
        testID={testID}
        accessibilityLabel={title()}
        accessibilityState={{ selected: selected() }}
        onPress={shared.onPress}
        onPressDown={shared.onPressDown}
        onPressUp={endMouseDrag}
        onMouseUp={shared.onMouseUp}
        class={`${uiHeight(32)} flex-row items-center gap-1.5 rounded-lg corner-squircle border-[0.5px] pl-2.5 ${rowPadding()} ${PRESS} ${FOCUS_RING} hover:bg-sidebar-accent active:bg-sidebar-accent ${
          selected() ? "border-hairline bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-transparent"
        } ${birthLanding() ? "bg-brand-soft" : ""}`}
      >
        <View class={`size-5 shrink-0 items-center justify-center overflow-hidden ${persona().groupId ? "rounded-[5px]" : "rounded-full"}`} style={{ transform: [{ scale: avatarBirthScale }] }}>
          <If
            when={Boolean(persona().groupId)}
            else={<PersonaAvatar avatar={() => persona().avatar} coat={() => personaCoatOf(persona())} size={16} mood={working() ? "work" : "idle"} still />}
          >
            <GroupAvatar members={persona().groupMembers ?? []} size={18} />
          </If>
        </View>
        {editing() ? (
          <RenameField persona={shared} />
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
          testID={`${testID}-unread`}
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
          label={groupId ? tr("Group actions", "群聊操作") : tr("Super Agent actions", "Super Agent 操作")}
          testID={groupId ? `sidebar-group-actions-${groupId}` : id === "default" ? "sidebar-pip-actions" : `sidebar-persona-actions-${id}`}
          tipPlacement="right"
          tooltip={menuOpen() ? false : undefined}
          hitSlop={{ top: 2, bottom: 2 }}
          class={isMobile() ? undefined : "size-6 rounded-md corner-squircle"}
          onPress={openActions}
        />
      </View>
    </View>
  );
  return (
    <View
      class="relative"
      style={{ opacity: boardHides(id) ? 0 : appear, transform: [{ translateY: flow.value }] }}
      onContextMenu={(e: ContextMenuEvent) => openMenu(e.pagePosition)}
      {...shared.touches}
    >
      <View ref={(node: ViewRef | undefined) => rowNode.set(node)} class={`pointer-events-none absolute left-0 top-0 ${uiHeight(32)} w-full opacity-0`} />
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
}

/**
 * What a drag carries: one preview with two faces — the row it is in the list
 * and the tile it is on the grid — dissolving into each other as the pointer
 * crosses between them. The row face keeps the list's column and follows only
 * the pointer's height; the tile face rides the pointer itself.
 */
function BoardPreview() {
  const entry = () => {
    const id = boardPreview();
    return id === null ? undefined : personaEntryMap().get(id);
  };
  const rowHeight = () => uiRowHeight(32);
  const rowFace = previewMorph.interpolate({ inputRange: [0, 1], outputRange: [1, 0] });
  const rowY = previewY.add(rowGrabY);
  const tileX = previewX.add(tileGrabX);
  const tileY = previewY.add(tileGrabY);
  return (
    <If when={entry()}>
      {(persona) => (
        <View
          testID={boardDrag() ? "sidebar-drag-lift" : undefined}
          class="pointer-events-none absolute inset-0"
          style={{ zIndex: 40, opacity: previewPresence }}
        >
          <View
            class="absolute left-0 right-0"
            style={{ top: -rowHeight() / 2, height: rowHeight(), opacity: rowFace, transform: [{ translateY: rowY }] }}
          >
            <View class="absolute inset-0 rounded-md corner-squircle bg-sidebar-accent shadow-raised" style={{ opacity: previewLift }} />
            <View class={`${uiHeight(32)} flex-row items-center gap-1.5 border-[0.5px] border-transparent pl-2.5 pr-2.5`}>
              <View class="size-5 shrink-0 items-center justify-center overflow-hidden rounded-full">
                <If
                  when={Boolean(persona().groupId)}
                  else={<PersonaAvatar avatar={() => persona().avatar} coat={() => personaCoatOf(persona())} size={16} still />}
                >
                  <GroupAvatar members={persona().groupMembers ?? []} size={18} />
                </If>
              </View>
              <Text class={`min-w-0 flex-1 truncate ${uiType("base")} text-sidebar-foreground`}>{persona().title || "Pip"}</Text>
            </View>
          </View>
          <View
            ref={(ref: ViewRef | undefined) => registerPreviewTile(ref)}
            testID="sidebar-drag-tile-face"
            class="absolute items-center justify-center"
            style={{
              left: -previewTileWidth() / 2,
              top: -previewTileHeight() / 2,
              width: previewTileWidth(),
              height: previewTileHeight(),
              opacity: previewMorph,
              transform: [{ translateX: tileX }, { translateY: tileY }],
            }}
          >
            <View
              class={`absolute inset-0 rounded-xl corner-squircle border-[0.5px] transition-colors ${
                personaEntrySelected(persona())
                  ? "border-hairline bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark"
                  : "border-transparent bg-sidebar-accent/50"
              }`}
            />
            <View class="absolute inset-0 rounded-xl corner-squircle bg-sidebar-accent shadow-raised" style={{ opacity: previewLift }} />
            <View class={`size-7 items-center justify-center overflow-hidden ${persona().groupId ? "rounded-[7px]" : "rounded-full"}`}>
              <If
                when={Boolean(persona().groupId)}
                else={
                  <PersonaAvatar
                    avatar={() => persona().avatar}
                    coat={() => personaCoatOf(persona())}
                    size={24}
                    mood={personaEntryWorking(persona()) ? "work" : "idle"}
                    still
                  />
                }
              >
                <GroupAvatar members={persona().groupMembers ?? []} size={26} />
              </If>
            </View>
          </View>
        </View>
      )}
    </If>
  );
}

/**
 * A Super Agent tile in the 92pt iMessage-style sidebar rail: 76×78pt vertical
 * centered squircle card with a 44pt circular avatar and 1-line `xs` name,
 * solid `bg-primary` active card, working wash, unread badge, keyboard
 * navigation, vertical drag-to-reorder, and horizontal drag-to-split.
 */
export function PersonaRailTile(props: {
  persona: () => PersonaListEntry;
  tileRef?: (ref: ViewRef | undefined) => void;
  onFocus?: () => void;
  onKeyDown?: (e: KeyEvent) => void;
  canReorder?: () => boolean;
}) {
  const persona = usePersona(props.persona);
  const id = persona.id;
  const entry = () => props.persona();
  const anchor = signal<ViewRef | undefined>(undefined);
  const panX = createAnimatedValue(0);
  const panY = createAnimatedValue(0);
  let panActive = false;
  let wrapperRef: ViewRef | null = null;
  const tileAnim = createRailTileAnim(id, () => {
    panActive = false;
  });
  registerRailTileAnim(tileAnim);

  const canReorder = () => props.canReorder?.() ?? true;
  const railSpec = () =>
    canReorder()
      ? { list: RAIL_DRAG_LIST, id, split: persona.splitInfo() }
      : { list: "__split__", id: `rail-persona:${id}`, split: persona.splitInfo() };
  const railTouches = zoneDragTouches(railSpec, { isPanActive: () => panActive });

  cleanup(() => {
    unregisterRailTileAnim(tileAnim);
    if (wrapperRef) {
      registerRailTileRef(id, null, wrapperRef);
      wrapperRef = null;
    }
    void tileAnim.shift.stop();
    void tileAnim.dragY.stop();
    void tileAnim.lift.stop();
  });

  effect(() => {
    const node = anchor();
    if (!node) return;
    const unregister = registerPersonaBirthRow(id, node);
    if (unregister) cleanup(unregister);
  });

  effect(() => {
    const target = railTileShiftTarget(id);
    untracked(() => void railShiftSpring(tileAnim, target));
  });

  effect(() => {
    const on = railTileDragging(id);
    const activeLift = railTileLifted(id);
    untracked(() => {
      if (on) void railLiftSpring(tileAnim, 1);
      else if (activeLift) void railLiftSpring(tileAnim, 0);
      else resetTileDragAndLift(tileAnim);
    });
  });

  const dragging = () => railTileDragging(id);
  const lifted = () => railTileLifted(id);
  const live = () => railTileLive(id);
  const liftScale = tileAnim.lift.interpolate({ inputRange: [0, 1], outputRange: [1, 1.04] });
  const liftOpacity = tileAnim.lift.interpolate({ inputRange: [0, 1], outputRange: [1, 0.96] });
  const liveStyle = () => {
    if (!live()) return undefined;
    return {
      zIndex: lifted() ? 30 : undefined,
      transform: [{ translateY: tileAnim.shift }, { translateY: tileAnim.dragY }, { scale: liftScale }],
      opacity: liftOpacity,
    };
  };

  const groupId = untracked(() => entry().groupId);
  const testID = groupId ? `rail-group-${groupId}` : id === "default" ? "sidebar-rail-pip" : `sidebar-rail-persona-${id}`;
  return (
    <View
      ref={(node: ViewRef | undefined) => {
        if (node) {
          wrapperRef = node;
          registerRailTileRef(id, node);
        } else if (wrapperRef) {
          registerRailTileRef(id, null, wrapperRef);
          wrapperRef = null;
        }
      }}
      class={`${pointerResting() ? "" : "group"} relative h-[78px] w-full max-w-[76px] shrink-0`}
      style={liveStyle()}
      onContextMenu={(e: ContextMenuEvent) => {
        disarmMouseDrag();
        persona.openMenu(e.pagePosition);
      }}
      pan={{ x: panX, y: panY }}
      panActivation={{ activeOffsetX: 6, activeOffsetY: 6 }}
      onPanStart={() => {
        if (splitDrag() || persona.editing()) return;
        const own = railSpec();
        const active = rowDrag();
        if (active && (active.list !== own.list || active.id !== own.id)) return;
        panActive = true;
        startZonePanDrag(own);
      }}
      onPanEnd={(e) => {
        panActive = false;
        panX.set(0);
        panY.set(0);
        if (splitDrag()) {
          endSplitDrag(!e.cancelled);
          return;
        }
        if (rowDrag()?.list === RAIL_DRAG_LIST && rowDrag()?.id === id) finishDrag(!e.cancelled);
        else if (!rowDrag()) disarmMouseDrag();
      }}
      {...railTouches}
    >
      <If when={live()}>
        <View
          testID={dragging() ? "sidebar-drag-lift" : undefined}
          class={`pointer-events-none absolute inset-0 rounded-[18px] corner-squircle shadow-raised ${
            persona.selected() ? "" : "bg-sidebar-accent"
          }`}
          style={{ opacity: tileAnim.lift }}
        />
      </If>
      <View
        ref={(node: ViewRef | undefined) => props.tileRef?.(node)}
        role="button"
        focusable
        captureKeys={["ArrowUp", "ArrowDown", "Enter"]}
        testID={testID}
        accessibilityLabel={persona.title()}
        accessibilityState={{ selected: persona.selected() }}
        onFocus={props.onFocus}
        onKeyDown={props.onKeyDown}
        onPress={(e: PressEvent) => {
          if (railPressTaken() || persona.editing()) return;
          persona.openRow(isModPress(e));
        }}
        onPressDown={(e: PressEvent) => {
          if (persona.editing() || isModPress(e) || (e.clickCount ?? 1) >= 2) {
            disarmMouseDrag();
            return;
          }
          railPressDown(e.pagePosition.x, e.pagePosition.y);
          armMouseDrag(railSpec(), e.pagePosition.y, e.pagePosition.x);
        }}
        onPressUp={endMouseDrag}
        onMouseUp={persona.onMouseUp}
        class={`size-full items-center justify-center gap-1 rounded-[18px] corner-squircle px-1.5 py-2 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
          persona.selected()
            ? "bg-primary"
            : "hover:bg-sidebar-accent active:bg-sidebar-accent"
        }`}
      >
        <Presence
          show={persona.working()}
          duration={160}
          scaleFrom={1}
          testID={`${testID}-running`}
          accessibilityLabel={tr("Working", "正在处理")}
          class="pointer-events-none absolute inset-0"
        >
          <View
            class={`size-full rounded-[18px] corner-squircle ${
              persona.selected() ? "bg-primary-foreground/15" : "bg-brand/[0.11] dark:bg-brand-text/[0.16]"
            }`}
            accessibilityElementsHidden
          />
        </Presence>
        <View
          ref={(node: ViewRef | undefined) => anchor.set(node)}
          class="pointer-events-none absolute size-11 opacity-0"
        />
        <View
          testID={`${testID}-avatar`}
          class={`size-11 shrink-0 items-center justify-center overflow-hidden ${
            entry().groupId
              ? "rounded-[12px]"
              : `rounded-full ${entry().avatar ? "" : persona.selected() ? "bg-card/90" : "bg-sidebar-accent/55"}`
          }`}
        >
          <If
            when={Boolean(entry().groupId)}
            else={
              <PersonaAvatar
                avatar={() => entry().avatar}
                coat={() => personaCoatOf(entry())}
                size={entry().avatar ? 44 : 36}
                mood={persona.working() ? "work" : "idle"}
                still
              />
            }
          >
            <GroupAvatar members={entry().groupMembers ?? []} size={44} onPrimary={persona.selected()} />
          </If>
        </View>
        {persona.editing() ? (
          <View class="w-full rounded bg-card px-1">
            <RenameField persona={persona} />
          </View>
        ) : (
          <Text
            class={`max-w-full truncate text-center ${uiType("xs")} font-medium ${
              persona.selected() ? "text-primary-foreground" : "text-muted-foreground group-hover:text-sidebar-foreground"
            }`}
          >
            {persona.title()}
          </Text>
        )}
      </View>
      <View class="pointer-events-none absolute right-1.5 top-1.5 flex-row items-center justify-end">
        <Presence
          show={persona.showUnread() && !persona.editing()}
          duration={160}
          testID={`${testID}-unread`}
          accessibilityLabel={persona.unreadLabel()}
          class="h-[16px] min-w-[16px] shrink-0 items-center justify-center rounded-full bg-brand px-1"
        >
          <Text class={`${uiType("2xs")} font-semibold tabular-nums text-brand-foreground`}>{persona.unreadText()}</Text>
        </Presence>
      </View>
    </View>
  );
}

/**
 * The Super Agents pinned above the sidebar's lists under one quiet section
 * heading: a grid of tiles for the ones kept closest, the rest listed under
 * it, and a drag that carries one within and between the two
 * (`persona-board.ts`). The `+` opens a small floating creation surface and
 * the new persona opens straight into conversation.
 */
export function PipRow() {
  const pinned = computed(() => entriesOf(pinnedPersonalAgentIds()), { equals: samePersonaEntries });
  const listed = computed(() => entriesOf(listedPersonalAgentIds()), { equals: samePersonaEntries });
  const heldSlot = keepLast(() => receivingSlot() ?? undefined);
  const slot = () => heldSlot() ?? NO_RECT;
  const px = (value: number) => `${Math.round(value * 100) / 100}px`;
  let spacer: ViewRef | undefined;
  let list: ViewRef | undefined;
  const listHeight = () => listBoxHeight() ?? listedPersonalAgentIds().length * uiRowHeight(32);
  let lastGrid = untracked(boardGridBox);
  let lastList = untracked(listHeight);
  // The grid and the list open and close on a layout spring scoped to them: the
  // conversation beside them is never part of it, whatever an agent is doing.
  effect(() => {
    const grid = boardGridBox();
    const rows = listHeight();
    untracked(() => {
      const animate = !reduceMotion() && boardMoves();
      if (animate && grid !== lastGrid) spacer?.animateLayout(BOARD_LAYOUT_SPRING);
      // Only a drag resizes the list around rows that stay put; rows that come and go land with it.
      if (animate && rows !== lastList && boardLive()) list?.animateLayout(BOARD_LAYOUT_SPRING);
      lastGrid = grid;
      lastList = rows;
    });
  });

  return (
    <View testID="sidebar-personas" class="shrink-0 px-2 pb-1" style={{ zIndex: boardPreview() === null ? undefined : 30 }}>
      <View class={`${uiHeight(24)} flex-row items-center justify-between gap-1 pl-2.5 pr-1`}>
        <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-subtle`}>{tr("Super Agents", "Super Agent")}</Text>
        <CreateMenuPopover
          testID="sidebar-create"
          placement="bottom"
          align="end"
          offset={6}
          tipPlacement="right"
          buttonClass={isMobile() ? undefined : "size-6 rounded-md corner-squircle"}
        />
      </View>
      <View ref={(ref: ViewRef | undefined) => registerBoard(ref)} class="relative" onLayout={(e) => setBoardWidth(e.bounds.size.width)}>
        <View ref={(ref: ViewRef | undefined) => (spacer = ref)} style={{ height: boardGridBox() }} />
        <View ref={(ref: ViewRef | undefined) => (list = ref)} testID="sidebar-persona-list" class="relative" style={{ height: listBoxHeight() }}>
          <Each of={listed()} key={(persona) => persona.personaId}>
            {(persona) => <PersonaRowItem persona={persona} />}
          </Each>
        </View>
        <View
          testID="sidebar-persona-grid"
          accessibilityLabel={tr("Pinned Super Agents", "置顶的 Super Agent")}
          class="absolute left-0 right-0 top-0"
          style={{ height: boardGridBox() }}
        >
          <If when={boardDrag() !== null}>
            <Presence
              show={receivingSlot() !== null}
              duration={140}
              scaleFrom={0.94}
              testID="sidebar-persona-slot"
              class={`pointer-events-none absolute left-[${px(slot().x)}] top-[${px(slot().y)}] h-[${px(slot().height)}] w-[${px(slot().width)}]`}
            >
              <View class="absolute inset-0 rounded-xl corner-squircle border border-brand/40 bg-brand/5" style={{ borderStyle: "dashed" }} />
            </Presence>
          </If>
          <Each of={pinned()} key={(persona) => persona.personaId}>
            {(persona) => <PersonaTile persona={persona} />}
          </Each>
        </View>
        <BoardPreview />
      </View>
    </View>
  );
}
