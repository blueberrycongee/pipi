import { cleanup, computed, effect, keymap, Overlay, platform, Scroll, signal, Text, untracked, View, type Signal } from "nsh";
import type { InputRef, ScrollEvent, ScrollRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { activeLanguage, tf, tr } from "../lib/i18n";
import { chatStage, compactLayout, paneTopInset, pipBubbleCaps, SMS_USER_BUBBLE_CAPS, TITLE_BAR_HEIGHT, titleBarArea, titleBarRightPadding, topVeilHeight } from "../lib/layout";
import { basename, conversationTime, isSameLocalDay, validTimestamp } from "../lib/format";
import { resolveMediaTarget, type FileAttachment, type MediaItem } from "../lib/media";
import { glassDuringResize, resizeBurstActive } from "../lib/resize";
import { transcriptMask } from "../lib/scroll-mask";
import type { DaemonSession, GroupMessage, GroupRecord } from "../pi/daemon";
import {
  currentView,
  daemonSessionOfId,
  ensurePersonalAgent,
  isStageView,
  markGroupReadAction,
  personalAgents,
  sendGroupMessageAction,
  stopDaemonSession,
  updateGroupAction,
  wallpaper,
} from "../store/app";
import { backend } from "../store/backend";
import { groupById, loadGroupComposerDraft, saveGroupComposerDraft } from "../store/groups";
import { closeSplit, focusedPane, isSplitOpen, splitSide, toggleSplitView } from "../store/split";
import { setSidebarOpen, setSidebarRail, sidebarOpen, sidebarRail } from "../store/prefs";
import { appForeground, enableLiveRowEntrance, LayerActive, seedRowsSeen } from "../ui/motion";
import { IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { POPUP, PLATFORM_GLASS_REGULAR, GLASS_ISLAND_SURFACE, GLASS_ISLAND_STYLE, GLASS_ISLAND_INTERACTIVE, GLASS_REGULAR, WALLPAPER_FROST, PRESS, PRESS_SCALE, FOCUS_RING, SETTING_CARD_SURFACE } from "../ui/styles";
import { uiHeight, uiType, bubbleType, bubbleLeading } from "../ui/typography";
import { tip } from "../ui/Tip";
import { HEADER_BAND, HeaderBand } from "./Wallpaper";
import { footOf, ScrollToBottomPill } from "./chat-scroll";
import { Composer, type ComposerStore } from "./Composer";
import { GroupAvatar, type GroupMemberRef } from "./GroupAvatar";
import { PersonaAvatar } from "./PersonaAvatar";
import { RightInspector } from "./RightInspector";
import { MediaGallery } from "./Media";
import { confirmDeleteGroup } from "./GroupDelete";
import { openDaemonSessionTab } from "../store/tabs";
import { SurfaceActiveContext } from "./PipAdornments";
import { PipAvatarBadge, PipBubbleView, PipTypingBubbleHandoff, SmsOutgoingBubble, type PipPresenceScope } from "./PipPresence";
import { PipThrowLayer } from "./PipThrowLayer";
import { allocateProseConversation, evictProseConversation, pipBubbleRows } from "./Prose";
import { pushWave, useBubbleLag } from "../ui/bubble-lag";
import { createSmsThrowSurface, launchSmsThrow, noteThrowFootEnd, noteThrowScrollMetrics, resetSmsThrows, setThrowPaneSize, smsThrowNetDisplacement } from "../ui/pip-throw";

const MENTION_RE = /@([^\s@]{1,48})/g;
const GROUP_CLUSTER_MS = 5 * 60_000;

export const groupDrawerOpen = signal(false);

export function toggleGroupDrawerHere() {
  if (currentView().name !== "group") return;
  groupDrawerOpen.set(!untracked(groupDrawerOpen));
}

type PersonaLike = DaemonSession & { personaId: string };
type GroupMemberLike = Pick<DaemonSession, "title" | "avatar" | "coat"> & { personaId: string };

function personaList(): PersonaLike[] {
  return personalAgents().map((agent) => ({ ...agent, personaId: agent.personaId ?? "default" }));
}
function groupMembers(group: GroupRecord | undefined): GroupMemberLike[] {
  if (!group) return [];
  const byId = new Map(personaList().map((agent) => [agent.personaId, agent] as const));
  return group.memberPersonaIds.map((id) => byId.get(id)).filter((agent): agent is PersonaLike => Boolean(agent));
}
function groupAddableMembers(group: GroupRecord | undefined): GroupMemberLike[] {
  const current = new Set(group?.memberPersonaIds ?? []);
  return personaList().filter((agent) => !current.has(agent.personaId));
}
function personaProfile(personaId: string | undefined): GroupMemberLike | undefined {
  if (!personaId) return undefined;
  return personaList().find((agent) => agent.personaId === personaId);
}

function parseMentions(text: string, members: GroupMemberLike[]): string[] {
  const hits = new Set<string>();
  for (const match of text.matchAll(MENTION_RE)) {
    const query = (match[1] ?? "").toLowerCase();
    const exact = members.find((member) => member.title.toLowerCase() === query || member.personaId.toLowerCase() === query);
    if (exact) hits.add(exact.personaId);
  }
  return [...hits];
}

function memberRefs(members: GroupMemberLike[] | undefined): GroupMemberRef[] {
  return (members ?? []).map((member) => ({ personaId: member.personaId, avatar: member.avatar, coat: member.coat as GroupMemberRef["coat"] }));
}

function attachmentItems(message: GroupMessage): MediaItem[] {
  if (!Array.isArray(message.attachments)) return [];
  return message.attachments.flatMap((raw, index) => {
    if (typeof raw !== "string" || !raw.trim()) return [];
    const resolved = resolveMediaTarget(raw, undefined, backend().home());
    return [{
      id: `${message.id}:attachment:${index}`,
      kind: resolved?.kind ?? "file",
      title: resolved?.title ?? basename(raw),
      path: resolved?.path,
      src: resolved?.src,
      remoteUrl: resolved?.remoteUrl,
      mimeType: resolved?.mimeType,
      data: resolved?.data,
      isMarkdown: resolved?.isMarkdown,
    }];
  });
}

function sameCluster(a: GroupMessage | undefined, b: GroupMessage | undefined) {
  if (!a || !b) return false;
  const aSender = a.role === "user" ? "user" : a.senderPersonaId || a.senderName || "assistant";
  const bSender = b.role === "user" ? "user" : b.senderPersonaId || b.senderName || "assistant";
  return aSender === bSender && Math.abs((validTimestamp(b.at) ?? 0) - (validTimestamp(a.at) ?? 0)) <= GROUP_CLUSTER_MS;
}


function GlassCircle(props: { testID?: string; icon: IconName; label: string; shortcut?: string; active?: boolean; onPress: () => void }) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      desktop={{ windowDrag: false }}
      class={`pointer-events-auto size-9 items-center justify-center overflow-hidden rounded-full ${GLASS_ISLAND_SURFACE} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${GLASS_ISLAND_INTERACTIVE}`}
      style={glassDuringResize(GLASS_ISLAND_STYLE)}
      tooltip={tip(props.label, props.shortcut, "bottom")}
      onPress={props.onPress}
    >
      <Icon name={props.icon} size={18} tone={props.active ? "brand-text" : "foreground"} />
    </View>
  );
}

function GroupHeaderIdentity(props: { groupId: string; isSplit?: boolean; onPress: () => void; onHoverChange?: (hovered: boolean) => void }) {
  const group = () => groupById(props.groupId);
  const focused = () => focusedPane() === "split";
  return (
    <View class="pointer-events-none absolute inset-x-0 z-40 items-center" style={{ top: paneTopInset() + 4 }}>
      <View
        class="pointer-events-auto items-center gap-1.5"
        desktop={{ windowDrag: false }}
        onMouseEnter={() => props.onHoverChange?.(true)}
        onMouseLeave={() => props.onHoverChange?.(false)}
      >
        <View class="size-[52px] items-center justify-center overflow-hidden">
          <GroupAvatar testID="group-avatar" members={memberRefs(groupMembers(group()))} size={52} />
        </View>
        <View
          testID="group-manage-button"
          role="button"
          accessibilityLabel={tr("Group info", "群聊信息")}
          class={`h-[26px] flex-row items-center gap-1 rounded-full px-2.5 ${GLASS_ISLAND_SURFACE} ${PRESS} ${FOCUS_RING} ${GLASS_ISLAND_INTERACTIVE}`}
          style={glassDuringResize(GLASS_ISLAND_STYLE)}
          onPress={props.onPress}
        >
          <If when={props.isSplit && focused()}>
            <View testID="group-split-focus-dot" class="size-1.5 rounded-full bg-brand" />
          </If>
          <Text testID="group-title" class={`max-w-56 truncate ${uiType("sm")} font-medium text-foreground`}>{group()?.name ?? tr("Group", "群聊")}</Text>
          <Icon name="chevronRight" size={10} tone="muted-foreground" />
        </View>
      </View>
    </View>
  );
}

function GroupUserBubble(props: {
  message: GroupMessage;
  first: () => boolean;
  last: () => boolean;
  throwSurface: ReturnType<typeof createSmsThrowSurface>;
}) {
  const [outer, inner] = SMS_USER_BUBBLE_CAPS;
  return (
    <View class={`${outer} justify-end`}>
      <View class={`${inner} items-end`}>
        <SmsOutgoingBubble
          testID="group-user-bubble"
          rowId={() => props.message.id}
          first={props.first}
          last={props.last}
          surface={props.throwSurface}
          selectable
        >
          <View>
            <Text class={`${bubbleType()} text-brand-foreground`}>{props.message.text}</Text>
          </View>
        </SmsOutgoingBubble>
      </View>
    </View>
  );
}

function GroupTimelineMessage(props: {
  message: GroupMessage;
  messages: () => readonly GroupMessage[];
  prose: number;
  throwSurface: ReturnType<typeof createSmsThrowSurface>;
  surfaceActive: () => boolean;
}) {
  const msg = props.message;
  const index = computed(() => props.messages().findIndex((row) => row.id === msg.id));
  const previous = computed(() => {
    const at = index();
    return at > 0 ? props.messages()[at - 1] : undefined;
  });
  const next = computed(() => {
    const at = index();
    const rows = props.messages();
    return at >= 0 && at + 1 < rows.length ? rows[at + 1] : undefined;
  });
  const first = computed(() => !sameCluster(previous(), msg));
  const last = computed(() => !sameCluster(msg, next()));
  const media = attachmentItems(msg);
  const sender = () => msg.senderName || msg.senderPersonaId || tr("Member", "成员");
  const openSender = () => {
    if (!msg.senderPersonaId) return;
    void ensurePersonalAgent(msg.senderPersonaId).then((daemonId) => {
      if (daemonId) openDaemonSessionTab(daemonId, { newTab: false });
    });
  };
  const senderProfile = () => personaProfile(msg.senderPersonaId);
  const incoming = msg.role !== "user";
  const lag = useBubbleLag(() => msg.id, props.throwSurface, props.surfaceActive);

  const presence: PipPresenceScope = {
    personaId: () => msg.senderPersonaId,
    isPersona: () => true,
    personaName: sender,
    avatar: () => senderProfile()?.avatar,
    coat: () => senderProfile()?.coat as never,
    mood: () => "idle",
    active: () => false,
    hasRows: () => true,
    interactive: () => false,
    throwSurface: props.throwSurface,
    onAvatarPress: openSender,
    avatarAccessibilityLabel: () => tf("Open {name}", "打开{name}", { name: sender() }),
  };

  const bubbleRows = computed(() =>
    pipBubbleRows({ id: msg.id, text: msg.text, at: msg.at }, props.prose).map((row) => ({
      ...row,
      first: row.first && first(),
      last: row.last && last(),
      pip: {
        ...row.pip,
        lead: row.pip.lead && first(),
        tail: row.pip.tail && last(),
      },
    })),
  );

  return (
    <View
      testID={`group-message-${msg.id}`}
      class={`${first() ? "pt-3.5" : "pt-[3px]"} ${incoming ? "" : "items-end"}`}
      style={{ transform: [{ translateY: lag }] }}
    >
      <If when={media.length > 0}>
        <View class={`${incoming ? "pl-10" : ""} pb-1.5`}>
          <MediaGallery items={media} compact align={incoming ? "start" : "end"} />
        </View>
      </If>
      <If
        when={incoming}
        else={<GroupUserBubble message={msg} first={first} last={last} throwSurface={props.throwSurface} />}
      >
        <View class="min-w-0 flex-1 items-start">
          <If when={first()}>
            <Text class={`pb-[3px] pl-11 ${uiType("xs")} text-muted-foreground`}>{sender()}</Text>
          </If>
          <Each of={bubbleRows()} key={(row) => row.id}>
            {(rowRef) => (
              <View class="py-[1.5px]">
                <PipBubbleView row={rowRef()} presence={presence} />
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function GroupTypingRow(props: { groupId: string; surfaceActive: () => boolean }) {
  const group = () => groupById(props.groupId);
  const responder = computed(() => personaProfile(group()?.respondingPersonaId));
  const name = () => responder()?.title ?? group()?.respondingPersonaId ?? tr("Member", "成员");
  const openResponder = () => {
    const personaId = group()?.respondingPersonaId;
    if (!personaId) return;
    void ensurePersonalAgent(personaId).then((daemonId) => {
      if (daemonId) openDaemonSessionTab(daemonId, { newTab: false });
    });
  };
  const presence: PipPresenceScope = {
    personaId: () => group()?.respondingPersonaId,
    isPersona: () => true,
    personaName: name,
    avatar: () => responder()?.avatar,
    coat: () => responder()?.coat as never,
    mood: () => "idle",
    active: props.surfaceActive,
    hasRows: () => true,
    interactive: () => false,
    onAvatarPress: openResponder,
    avatarAccessibilityLabel: () => tf("Open {name}", "打开{name}", { name: name() }),
  };
  return (
    <View testID="group-typing" class={`flex-row items-end gap-3 pt-[3px] ${group()?.respondingState === "queued" ? "opacity-70" : ""}`} accessibilityLabel={`${name()}: ${tr("Typing", "正在输入")}`}>
      <View class="w-7 shrink-0 pb-0.5">
        <PipAvatarBadge presence={presence} rowId={() => `group-typing:${props.groupId}`} />
      </View>
      <View class="min-w-0 flex-1 items-start">
        <Text class={`pb-[3px] pl-1 ${uiType("xs")} text-muted-foreground`}>{name()}</Text>
        <PipTypingBubbleHandoff show={() => true} />
      </View>
    </View>
  );
}

function GroupDrawerContent(props: { groupId: string; close: () => void; renameFocusTick: Signal<number> }) {
  const group = () => groupById(props.groupId);
  const agents = computed(() => groupMembers(group()));
  const defaultPersonaId = computed(() => group()?.defaultPersonaId ?? group()?.memberPersonaIds[0] ?? "");
  const addCandidates = computed(() => groupAddableMembers(group()));
  const draft = signal(group()?.name ?? "");
  const adding = signal(false);
  const removeMode = signal(false);
  const mutating = signal<string | undefined>(undefined);
  const error = signal("");
  const nameInput = signal<InputRef | undefined>(undefined);

  effect(() => {
    if (agents().length <= 2 && removeMode()) removeMode.set(false);
  });

  effect(() => {
    const tick = props.renameFocusTick();
    if (!tick) return;
    const timer = setTimeout(() => {
      nameInput()?.focus();
      if (props.renameFocusTick() === tick) props.renameFocusTick.set(0);
    }, 0);
    cleanup(() => clearTimeout(timer));
  });

  const commitRename = async () => {
    const next = untracked(draft).trim();
    const current = untracked(group)?.name ?? "";
    error.set("");
    if (!next) {
      draft.set(current);
      return;
    }
    if (next === current) return;
    const ok = await updateGroupAction(props.groupId, { name: next });
    if (!ok) {
      draft.set(current);
      error.set(tr("Could not rename the group", "无法重命名群聊"));
    }
  };

  const mutateMembers = async (label: string, mutate: (ids: string[]) => string[]) => {
    const currentGroup = untracked(group);
    if (!currentGroup) return;
    error.set("");
    mutating.set(label);
    const next = mutate([...currentGroup.memberPersonaIds]);
    if (!next.length) {
      mutating.set(undefined);
      error.set(tr("A group needs at least one member", "群聊至少需要一名成员"));
      return;
    }
    const nextDefault = next.includes(untracked(defaultPersonaId)) ? untracked(defaultPersonaId) : next[0];
    const ok = await updateGroupAction(props.groupId, { memberPersonaIds: next, defaultPersonaId: nextDefault });
    mutating.set(undefined);
    if (!ok) error.set(tr("Could not update the group", "无法更新群聊"));
  };

  return (
    <View testID="group-member-manager" class="min-h-0 flex-1 flex-col">
      <View
        desktop={{ windowDrag: true }}
        class="shrink-0 flex-row items-center justify-between px-3"
        style={{
          height: 44 + (platform.desktop ? paneTopInset() : 0),
          paddingTop: platform.desktop ? paneTopInset() : 0,
        }}
      >
        <View desktop={{ windowDrag: false }}>
          <BaseButton
            testID="group-drawer-close"
            accessibilityLabel={tr("Close Panel", "关闭面板")}
            onPress={props.close}
            class={`size-[30px] items-center justify-center rounded-full border-[0.5px] border-hairline bg-card/85 shadow-sidebar-row dark:bg-card/80 dark:shadow-none ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-card`}
          >
            <Icon name="x" size={14} tone="muted-foreground" />
          </BaseButton>
        </View>
        <Text class="text-[12px] font-medium text-muted-foreground">{tr("Group info", "群聊信息")}</Text>
        <View class="size-[30px]" />
      </View>

      <Scroll class="min-h-0 flex-1" contentClass="gap-3.5 px-3 pb-8 pt-1.5">
        {/* Hero */}
        <View class="items-center px-1 pb-1 pt-0.5">
          <GroupAvatar members={memberRefs(groupMembers(group()))} size={72} />
          <Text class="mt-2.5 max-w-full truncate text-center text-[18px] font-semibold text-foreground">{group()?.name}</Text>
          <Text class="mt-0.5 text-[12px] text-muted-foreground">{tf("{count} members", "{count} 名成员", { count: agents().length })}</Text>
        </View>

        {/* Group name card */}
        <View class={`gap-2 px-3.5 py-3 ${SETTING_CARD_SURFACE}`}>
          <Text class="text-[13px] font-medium text-foreground">{tr("Group name", "群聊名称")}</Text>
          <Input
            ref={(node: InputRef | undefined) => nameInput.set(node)}
            testID="group-rename-input"
            value={draft()}
            placeholder={tr("Group name", "群聊名称")}
            class={`${uiHeight(32)} rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/80 px-2.5 text-[13px] text-foreground dark:bg-sunken/65`}
            onChange={(e) => draft.set(e.value)}
            onSubmit={() => void commitRename()}
            onBlur={() => void commitRename()}
          />
          <If when={error()}>
            <Text testID="group-error-text" class={`px-0.5 ${uiType("xs")} text-destructive`}>{error()}</Text>
          </If>
        </View>

        {/* Members card */}
        <View class={`gap-2.5 px-3.5 py-3 ${SETTING_CARD_SURFACE}`}>
          <Text class="text-[13px] font-medium text-foreground">{tr("Members", "成员")}</Text>
          <View class="flex-row flex-wrap gap-x-2.5 gap-y-3">
            <Each of={agents()} key={(member) => member.personaId}>
              {(memberRef) => {
                const member = memberRef();
                return (
                  <View testID={`group-member-${member.personaId}`} class="w-[56px] items-center gap-1">
                    <View class="relative size-10">
                      <View
                        testID={`group-open-persona-${member.personaId}`}
                        role="button"
                        onPress={() => {
                          if (removeMode()) return;
                          void ensurePersonalAgent(member.personaId).then((daemonId) => {
                            if (daemonId) openDaemonSessionTab(daemonId, { newTab: false });
                          });
                        }}
                        class={`size-10 items-center justify-center overflow-hidden rounded-full bg-sunken ${PRESS} ${FOCUS_RING}`}
                      >
                        <PersonaAvatar avatar={() => member.avatar} coat={() => member.coat as never} size={member.avatar ? 40 : 30} framed={Boolean(member.avatar)} />
                      </View>
                      <If when={removeMode() && agents().length > 2}>
                        <View
                          role="button"
                          testID={`group-member-remove-${member.personaId}`}
                          accessibilityLabel={tf("Remove {name}", "移除 {name}", { name: member.title })}
                          class={`absolute -right-1 -top-1 size-4 items-center justify-center rounded-full bg-destructive ${PRESS} ${FOCUS_RING}`}
                          onPress={() => void mutateMembers(`remove:${member.personaId}`, (ids) => ids.filter((id) => id !== member.personaId))}
                        >
                          <Icon name="x" size={9} tone="brand-foreground" />
                        </View>
                      </If>
                    </View>
                    <Text class={`max-w-full truncate text-center ${uiType("xs")} text-muted-foreground`}>{member.title}</Text>
                  </View>
                );
              }}
            </Each>
            <If when={addCandidates().length > 0}>
              <View class="w-[56px] items-center gap-1">
                <View
                  testID="group-member-add"
                  role="button"
                  class={`size-10 items-center justify-center rounded-full border-[0.5px] border-dashed border-hairline bg-sunken ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  onPress={() => {
                    removeMode.set(false);
                    adding.update((on) => !on);
                  }}
                  accessibilityLabel={tr("Add member", "添加成员")}
                >
                  <Icon name="plus" size={15} tone="muted-foreground" />
                </View>
                <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Add", "添加")}</Text>
              </View>
            </If>
            <If when={agents().length > 2}>
              <View class="w-[56px] items-center gap-1">
                <View
                  testID="group-remove-mode-button"
                  role="button"
                  class={`size-10 items-center justify-center rounded-full border-[0.5px] border-dashed ${removeMode() ? "border-destructive/45 bg-destructive/10" : "border-hairline bg-sunken hover:bg-accent"} ${PRESS} ${FOCUS_RING}`}
                  onPress={() => {
                    adding.set(false);
                    removeMode.update((on) => !on);
                  }}
                  accessibilityLabel={removeMode() ? tr("Done", "完成") : tr("Remove", "移除")}
                >
                  <Icon name="minus" size={15} tone={removeMode() ? "destructive" : "muted-foreground"} />
                </View>
                <Text class={`${uiType("xs")} ${removeMode() ? "text-destructive" : "text-muted-foreground"}`}>
                  {removeMode() ? tr("Done", "完成") : tr("Remove", "移除")}
                </Text>
              </View>
            </If>
          </View>
          <If when={adding() && addCandidates().length > 0}>
            <View testID="group-member-add-list" class="gap-1 rounded-xl corner-squircle border-[0.5px] border-hairline bg-sunken/60 p-1">
              <Each of={addCandidates()} key={(persona) => persona.personaId}>
                {(personaRef) => {
                  const persona = personaRef();
                  return (
                    <View
                      testID={`group-member-add-${persona.personaId}`}
                      role="button"
                      class={`flex-row items-center gap-2 rounded-lg corner-squircle px-2 py-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                      onPress={() => {
                        adding.set(false);
                        void mutateMembers(`add:${persona.personaId}`, (ids) => [...ids, persona.personaId]);
                      }}
                    >
                      <PersonaAvatar avatar={() => persona.avatar} coat={() => persona.coat as never} size={persona.avatar ? 22 : 17} framed={Boolean(persona.avatar)} />
                      <Text class={`${uiType("sm")} text-foreground`}>{persona.title}</Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>

        {/* Quiet destructive card */}
        <View class={`overflow-hidden ${SETTING_CARD_SURFACE}`}>
          <BaseButton
            testID="group-disband-button"
            accessibilityLabel={tr("Delete Group…", "删除群聊…")}
            class={`w-full flex-row items-center px-3.5 py-3 ${PRESS} ${FOCUS_RING} hover:bg-destructive/8 active:bg-destructive/12`}
            onPress={() => {
              const current = untracked(group);
              if (!current) return;
              void confirmDeleteGroup(current.id, current.name).then((deleted) => {
                if (deleted) props.close();
              });
            }}
          >
            <Text class="text-[13px] font-medium text-destructive">{tr("Delete Group…", "删除群聊…")}</Text>
          </BaseButton>
        </View>
      </Scroll>
    </View>
  );
}

/**
 * Remounts per group: the composer draft, mention state, and drawer locals are
 * all scoped to one groupId, so switching groups never leaks A's state into B.
 * The outgoing group's draft is stashed on cleanup and restored on return.
 */
export function GroupChat(props: { groupId: string; pane?: "primary" | "split"; isSplit?: boolean }) {
  return (
    <Each of={[props.groupId]} key={(id) => id}>
      {(idRef) => <GroupChatInner groupId={idRef()} pane={props.pane} isSplit={props.isSplit} />}
    </Each>
  );
}

function GroupChatInner(props: { groupId: string; pane?: "primary" | "split"; isSplit?: boolean }) {
  const splitPane = props.isSplit ?? props.pane === "split";
  const group = () => groupById(props.groupId);
  const visibleMessages = computed(() => (group()?.messages ?? []).filter((message) => message.role === "user" || message.role === "assistant"));
  const surfaceVisible = () =>
    !isStageView() &&
    (splitPane || (currentView().name === "group" && (currentView() as { groupId?: string }).groupId === props.groupId));
  let frozenMessages = untracked(visibleMessages);
  const renderedMessages = computed(() => {
    const live = visibleMessages();
    if (!surfaceVisible()) return frozenMessages;
    frozenMessages = live;
    return live;
  });
  const splitDrawerOpen = signal(false);
  const drawerOpen = splitPane ? splitDrawerOpen : groupDrawerOpen;
  const paneWidth = signal(0);
  const paneHeight = signal(0);
  const innerPaneWidth = signal(0);
  const innerPaneHeight = signal(0);
  let layoutWidth = 0;
  let layoutHeight = 0;
  let innerLayoutWidth = 0;
  let innerLayoutHeight = 0;
  const syncPaneSize = () => {
    const width = Math.round(layoutWidth);
    if (untracked(paneWidth) !== width) paneWidth.set(width);
    if (untracked(paneHeight) !== layoutHeight) paneHeight.set(layoutHeight);
  };
  const syncInnerPaneSize = () => {
    const width = Math.round(innerLayoutWidth);
    if (untracked(innerPaneWidth) !== width) innerPaneWidth.set(width);
    if (untracked(innerPaneHeight) !== innerLayoutHeight) innerPaneHeight.set(innerLayoutHeight);
  };
  effect(() => {
    if (!resizeBurstActive()) {
      syncPaneSize();
      syncInnerPaneSize();
    }
  });
  const composerHeight = signal(0);
  const mentionIndex = signal(0);
  const error = signal("");
  const nearBottom = signal(true);
  const distanceFromEnd = signal(0);
  const renameFocusTick = signal(0);
  const prose = allocateProseConversation();
  const throwSurface = createSmsThrowSurface(`group:${props.groupId}:${splitPane ? "split" : "primary"}`);
  cleanup(() => {
    evictProseConversation(prose);
    resetSmsThrows(throwSurface);
  });
  seedRowsSeen(untracked(visibleMessages).flatMap((message) =>
    message.role === "user" ? [message.id] : [message.id, ...pipBubbleRows({ id: message.id, text: message.text, at: message.at }, prose).map((row) => row.id)],
  ));
  let scroller: ScrollRef | undefined;
  let followAfterSend = false;

  effect(() => {
    const current = group();
    // Only a group the user can actually see counts as read: not one sitting
    // behind a stage view, and never while the window itself is unfocused.
    if (current && current.unreadCount > 0 && surfaceVisible() && appForeground()) {
      void markGroupReadAction(props.groupId).catch(() => {});
    }
  });

  const sendError = computed(() => {
    void group();
    void renderedMessages();
    return error();
  });
  const responding = computed(() => Boolean(group()?.respondingPersonaId));
  // The member whose turn is running — its 1:1 daemon session owns the actual
  // stop button. A persona with no session yet can't be stopped.
  const respondingMember = computed(() => {
    const personaId = group()?.respondingPersonaId;
    if (!personaId) return undefined;
    return personalAgents().find((agent) => (agent.personaId ?? "default") === personaId);
  });
  const respondingMemberStopping = computed(() => {
    const id = respondingMember()?.id;
    return Boolean(id && daemonSessionOfId(id)?.stopping);
  });
  const foot = computed(() => footOf(composerHeight(), true), { equals: (a, b) => a.end === b.end && a.edge === b.edge });
  let settledHeight = 0;
  const settledPaneHeight = computed(
    () => {
      const height = paneHeight();
      if (height <= 0) return settledHeight;
      if (!resizeBurstActive() || settledHeight <= 0) settledHeight = height;
      return settledHeight;
    },
    { equals: (a, b) => a === b },
  );
  const transcriptMaskImage = computed(() => transcriptMask(settledPaneHeight(), topVeilHeight(true), foot().edge, !HEADER_BAND));

  effect(() => {
    setThrowPaneSize(innerPaneWidth(), innerPaneHeight(), throwSurface, splitPane ? 20 : 24);
  });
  effect(() => {
    noteThrowFootEnd(composerHeight() + 12, throwSurface);
  });

  const scrollEnd = (animated = true) => {
    queueMicrotask(() => scroller?.scrollToEnd({ animated }));
  };
  let waveRows = untracked(visibleMessages);
  effect(() => {
    const rows = renderedMessages();
    void responding();
    void composerHeight();
    untracked(() => {
      if (surfaceVisible()) {
        const known = new Set(waveRows.map((row) => row.id));
        for (const message of rows) {
          if (known.has(message.id)) continue;
          const index = rows.findIndex((row) => row.id === message.id);
          const above = rows.slice(Math.max(0, index - 25), index).map((row) => row.id).reverse();
          const gap = message.role === "user" ? (smsThrowNetDisplacement(message.id, throwSurface) ?? 56) : 64;
          pushWave(above, gap, throwSurface);
        }
      }
      waveRows = rows;
    });
    const shouldFollow = untracked(nearBottom) || followAfterSend;
    followAfterSend = false;
    if (shouldFollow) scrollEnd(true);
  });

  const savedDraft = loadGroupComposerDraft(props.groupId);
  const composerText = signal(savedDraft?.text ?? "");
  const composerFiles = signal<FileAttachment[]>(savedDraft?.files ?? []);
  const focusTick = signal(0);
  const sending = signal(false);
  const removeFileAttachmentLocal = (path: string) => composerFiles.update((list) => list.filter((file) => file.path !== path));
  const attachLocalPathLocal = async (filePath: string): Promise<boolean> => {
    const clean = filePath.trim();
    if (!clean) return false;
    const name = clean.split(/[\\/]/).pop() || clean;
    composerFiles.update((list) => (list.some((file) => file.path === clean) ? list : [...list, { path: clean, name, kind: "file" }]));
    return true;
  };
  const pickFile = async () => {
    const picked = await backend().pickFile?.(tr("Attach file", "添加文件")).catch(() => undefined);
    if (picked) await attachLocalPathLocal(picked);
  };
  const clearComposer = () => {
    composerText.set("");
    composerFiles.set([]);
  };

  const doSend = async (text: string) => {
    const body = text.trim();
    const files = composerFiles();
    const attachments = files.map((file) => file.path);
    if (!body && !attachments.length) return;
    if (sending()) return;
    error.set("");
    sending.set(true);
    followAfterSend = true;
    const mentions = parseMentions(body, groupMembers(untracked(group)));
    const before = new Set(untracked(visibleMessages).map((message) => message.id));
    try {
      await sendGroupMessageAction(props.groupId, body, mentions.length ? mentions : undefined, attachments.length ? attachments : undefined);
      const after = untracked(visibleMessages);
      const landed =
        [...after].reverse().find((message) => !before.has(message.id) && message.role === "user" && message.text === body) ??
        [...after].reverse().find((message) => message.role === "user" && message.text === body);
      if (landed && body && attachments.length === 0) {
        enableLiveRowEntrance();
        launchSmsThrow(landed.id, body, { surface: throwSurface });
      }
      clearComposer();
      scrollEnd(true);
    } catch (cause) {
      followAfterSend = false;
      error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      sending.set(false);
    }
  };
  const handleSend = async () => {
    // A open @-menu owns Enter: it completes the highlighted member instead of
    // sending a half-typed "@Res" into the group.
    if (mentionOpen()) {
      const candidate = untracked(mentionCandidates)[untracked(mentionIndex)];
      if (candidate) insertMention(candidate.personaId);
      return;
    }
    return doSend(composerText());
  };

  const composerStore: ComposerStore = {
    isActive: surfaceVisible,
    isFocused: surfaceVisible,
    draft: composerText,
    setDraft: (value) => composerText.set(value),
    attachments: () => [],
    addAttachment: () => undefined,
    removeAttachment: () => undefined,
    files: composerFiles,
    attachLocalPath: attachLocalPathLocal,
    removeFileAttachment: removeFileAttachmentLocal,
    pickFile,
    docs: () => [],
    attachDocPath: async () => undefined,
    detachDoc: () => undefined,
    focusTick,
    requestFocus: () => focusTick.update((n) => n + 1),
    ready: () => true,
    canSend: () => !sending(),
    failed: () => false,
    hasModel: () => true,
    visionSupported: () => false,
    running: sending,
    working: () => Boolean(respondingMember()),
    stopping: respondingMemberStopping,
    agentName: () => group()?.name ?? "",
    personaName: () => group()?.name,
    placeholder: () => tr("Message group", "给群聊发消息"),
    disableDocMention: true,
    slashCommands: () => [],
    pendingDialog: () => undefined,
    answerDialog: () => undefined,
    renderPermissionPicker: () => null,
    send: handleSend,
    stop: async () => {
      const member = untracked(respondingMember);
      if (member?.id) await stopDaemonSession(member.id);
    },
    inputTestID: "group-composer-input",
    inputLabel: tr("Message group", "给群聊发消息"),
    sendTestID: "group-send",
    autoFocus: true,
    throwSurface,
  };

  const mentionQuery = computed(() => {
    const match = composerText().match(/@([^\s@]*)$/);
    return match ? (match[1] ?? "") : null;
  });
  const mentionCandidates = computed(() => {
    const query = mentionQuery();
    if (query === null) return [];
    const lower = query.toLowerCase();
    return groupMembers(group()).filter((member) => !lower || member.title.toLowerCase().includes(lower) || member.personaId.toLowerCase().includes(lower)).slice(0, 6);
  });
  // Esc dismisses without deleting the partial "@xxx" — the dismissed query is
  // remembered so the menu stays closed until the text changes.
  const mentionDismissed = signal<string | undefined>(undefined);
  const mentionOpen = computed(() => mentionQuery() !== null && mentionQuery() !== mentionDismissed() && mentionCandidates().length > 0);
  effect(() => {
    if (mentionQuery() !== mentionDismissed()) mentionDismissed.set(undefined);
  });
  const dismissMention = () => mentionDismissed.set(untracked(mentionQuery) ?? "");
  effect(() => {
    if (!mentionOpen()) mentionIndex.set(0);
    else if (mentionIndex() >= mentionCandidates().length) mentionIndex.set(0);
  });
  const insertMention = (personaId: string) => {
    const member = groupMembers(untracked(group)).find((candidate) => candidate.personaId === personaId);
    if (!member) return;
    composerText.update((text) => text.replace(/@([^\s@]*)$/, `@${member.title} `));
    composerStore.requestFocus();
  };
  // The native Input swallows key events, so the menu's keys are bound like the
  // Composer's own menus: arrows cycle, Tab completes, Esc dismisses. Enter is
  // intercepted in handleSend before it can send a partial "@xxx".
  effect(() => {
    if (!mentionOpen()) return;
    cleanup(keymap.bind("escape", dismissMention, { when: "always" }));
    const move = (by: number) => {
      const count = untracked(mentionCandidates).length;
      if (!count) return;
      mentionIndex.update((index) => (index + by + count) % count);
    };
    cleanup(keymap.bind({ up: () => move(-1), down: () => move(1) }, { when: "always", repeat: true }));
    cleanup(keymap.bind("tab", () => {
      const candidate = untracked(mentionCandidates)[untracked(mentionIndex)];
      if (candidate) insertMention(candidate.personaId);
    }, { when: "always" }));
  });

  const toggleDrawer = () => {
    if (splitPane) drawerOpen.set(!untracked(drawerOpen));
    else toggleGroupDrawerHere();
  };
  effect(() => {
    cleanup(keymap.bind("mod+shift+i", toggleDrawer));
  });

  // Escape stops the member's turn, like the composer's stop button advertises.
  effect(() => {
    if (!respondingMember() || !surfaceVisible()) return;
    cleanup(keymap.bind("escape", () => void composerStore.stop(), { when: "always" }));
  });

  // Same left control as TopChrome: full mode, or the drawer in compact layout.
  const expandSidebar = () => {
    if (compactLayout()) {
      setSidebarOpen(true);
      return;
    }
    setSidebarOpen(true);
    setSidebarRail(false);
  };
  cleanup(() => {
    // Stash, don't clear: switching groups or leaving the view keeps the draft.
    saveGroupComposerDraft(props.groupId, { text: untracked(composerText), files: untracked(composerFiles) });
    if (!splitPane) groupDrawerOpen.set(false);
  });

  const openMenu = (position: { x: number; y: number }) => {
    const current = untracked(group);
    if (!current) return;
    const items: MenuItem[] = [
      {
        label: tr("Rename…", "重命名…"),
        onSelect: () => {
          drawerOpen.set(true);
          renameFocusTick.update((tick) => tick + 1);
        },
      },
      { type: "separator" },
      {
        label: tr("Delete Group…", "删除群聊…"),
        destructive: true,
        onSelect: () => {
          // confirmDeleteGroup runs the delete itself — calling it again here
          // fired a second delete against an already-gone group.
          void confirmDeleteGroup(current.id, current.name);
        },
      },
    ];
    void Menu.popup(items, position);
  };

  const messageRows = () => {
    const rows: Array<{ type: "time"; id: string; at: number } | { type: "message"; id: string; message: GroupMessage }> = [];
    let previous: GroupMessage | undefined;
    for (const message of renderedMessages()) {
      const at = validTimestamp(message.at) ?? Date.now();
      const priorAt = previous ? validTimestamp(previous.at) : undefined;
      const sameDay = priorAt !== undefined && isSameLocalDay(priorAt, at);
      if (!previous || at - (priorAt ?? 0) >= GROUP_CLUSTER_MS || !sameDay) {
        rows.push({ type: "time", id: `time:${message.id}`, at });
      }
      rows.push({ type: "message", id: message.id, message });
      previous = message;
    }
    return rows;
  };

  const smsSlotOf = (rowId: string) => {
    const rows = renderedMessages();
    const index = rows.findIndex((message) => message.id === rowId && message.role === "user");
    if (index < 0) return undefined;
    const message = rows[index];
    return {
      first: !sameCluster(index > 0 ? rows[index - 1] : undefined, message),
      last: !sameCluster(message, index + 1 < rows.length ? rows[index + 1] : undefined),
    };
  };

  const transcript = (
    <Scroll
      ref={(node: ScrollRef | undefined) => {
        scroller = node;
      }}
      testID="group-transcript"
      class="min-h-0 flex-1"
      style={{ maskImage: transcriptMaskImage() }}
      scrollEventThrottle={16}
      onScroll={(e: ScrollEvent) => {
        noteThrowScrollMetrics(e.offset.y, e.contentSize.height, e.size.height, throwSurface);
        const distance = Math.max(0, e.contentSize.height - (e.offset.y + e.size.height));
        distanceFromEnd.set(distance);
        nearBottom.set(distance <= 80);
      }}
      contentClass="grow"
      contentStyle={{
        paddingTop: topVeilHeight(true) + paneTopInset(),
        paddingBottom: Math.max(96, composerHeight() + 28),
        paddingHorizontal: splitPane ? 20 : 24,
      }}
    >
      <View class={chatStage(true)}>
        <Each of={messageRows()} key={(row) => row.id}>
          {(rowRef) => {
            const row = rowRef();
            if (row.type === "time") {
              const now = Date.now();
              const lang = activeLanguage();
              const idx = messageRows().findIndex((candidate) => candidate.id === row.id);
              const priorTime = idx > 0 ? messageRows().slice(0, idx).reverse().find((candidate) => candidate.type === "time") : undefined;
              const sameDayOmit = priorTime?.type === "time" && isSameLocalDay(priorTime.at, row.at);
              return (
                <View class="items-center pb-2 pt-4">
                  <Text class={`text-center ${uiType("xs")} font-medium text-subtle`}>{conversationTime(row.at, now, lang, sameDayOmit)}</Text>
                </View>
              );
            }
            return <GroupTimelineMessage message={row.message} messages={renderedMessages} prose={prose} throwSurface={throwSurface} surfaceActive={surfaceVisible} />;
          }}
        </Each>
        <If when={responding() && surfaceVisible()}>
          <GroupTypingRow groupId={props.groupId} surfaceActive={surfaceVisible} />
        </If>
      </View>
      <View class="h-2" />
    </Scroll>
  );

  const isLeftmostPane = computed(() => {
    if (!isSplitOpen()) return !splitPane;
    return splitSide() === "left" ? splitPane : !splitPane;
  });
  const isRightmostPane = computed(() => {
    if (!isSplitOpen()) return !splitPane;
    return splitSide() === "right" ? splitPane : !splitPane;
  });
  const leftInset = computed(() => {
    if (!isLeftmostPane()) return 12;
    if (!sidebarOpen() || compactLayout()) {
      const lights = titleBarArea().left;
      return lights ? lights + 12 : 12;
    }
    return 12;
  });
  const rightInset = computed(() => (isRightmostPane() ? titleBarRightPadding(titleBarArea().right, 12, 0) : 12));
  const stripHovered = signal(false);
  const identityHovered = signal(false);
  const chromeHovered = computed(() => stripHovered() || identityHovered());
  const framedByHeaderBand = computed(() => HEADER_BAND && Boolean(wallpaper()));
  const hoverBarSurface = computed(() => {
    if (!wallpaper()) return "bg-background/72 dark:bg-background/68";
    return WALLPAPER_FROST ? "bg-background/52 dark:bg-background/46" : "bg-background";
  });

  const header = (
    <View testID="group-top-chrome" desktop={{ windowDrag: true }} class="pointer-events-none absolute inset-x-0 top-0 z-40" style={{ height: topVeilHeight(true) + paneTopInset() }}>
      <If when={!framedByHeaderBand()}>
        <View
          testID={chromeHovered() ? "group-top-chrome-hover-bar-active" : "group-top-chrome-hover-bar"}
          class={`pointer-events-none absolute inset-x-0 top-0 border-b-[0.5px] border-hairline transition-opacity duration-180 ease-out-quint motion-reduce:transition-none ${hoverBarSurface()}`}
          style={{
            height: TITLE_BAR_HEIGHT + paneTopInset(),
            opacity: chromeHovered() ? 1 : 0,
            ...(wallpaper() && WALLPAPER_FROST ? glassDuringResize(GLASS_REGULAR) : undefined),
          }}
        />
      </If>
      <HeaderBand show={Boolean(wallpaper())} height={topVeilHeight(true) + paneTopInset()} />
      <View
        testID="group-top-chrome-strip"
        desktop={{ windowDrag: true }}
        class="pointer-events-auto absolute inset-x-0 top-0"
        style={{ height: TITLE_BAR_HEIGHT + paneTopInset() }}
        onMouseEnter={() => stripHovered.set(true)}
        onMouseLeave={() => stripHovered.set(false)}
      >
        <View
          class="absolute inset-x-0 top-0 flex-row items-start justify-between"
          style={{ paddingTop: paneTopInset() + 4, paddingLeft: leftInset(), paddingRight: rightInset() }}
        >
          <View class="w-20 items-start">
            <If when={!splitPane && isLeftmostPane() && (!sidebarOpen() || sidebarRail() || compactLayout())}>
              <GlassCircle testID="group-sidebar-open" icon="sidebar" label={tr("Show Sidebar", "显示侧边栏")} shortcut="mod+b" onPress={expandSidebar} />
            </If>
          </View>
          <View class="flex-row items-center gap-2">
            <If when={!splitPane}>
              <GlassCircle
                testID="group-split-toggle"
                icon="split"
                label={isSplitOpen() ? tr("Close Split View", "关闭分屏") : tr("Split View", "分屏对话")}
                shortcut={"mod+\\"}
                active={isSplitOpen()}
                onPress={() => toggleSplitView("right")}
              />
            </If>
            <GlassCircle testID="group-info-button" icon="info" label={tr("Group info", "群聊信息")} shortcut="mod+shift+i" active={drawerOpen()} onPress={toggleDrawer} />
            <If when={splitPane}>
              <GlassCircle testID="group-split-close" icon="x" label={tr("Close Split", "关闭分屏")} onPress={() => closeSplit()} />
            </If>
          </View>
        </View>
      </View>
      <GroupHeaderIdentity groupId={props.groupId} isSplit={splitPane} onPress={toggleDrawer} onHoverChange={(hovered) => identityHovered.set(hovered)} />
    </View>
  );

  const mentionPopup = (
    <If when={mentionOpen()}>
      <Overlay onCancel={dismissMention} class="pointer-events-none" />
      <View class={`pointer-events-none absolute inset-x-0 bottom-full z-30 mb-2 ${splitPane ? "px-5" : compactLayout() ? "px-3" : "px-6"}`}>
        <View
          testID="group-mention-popup"
          class={`pointer-events-auto overflow-hidden rounded-xl corner-squircle ${chatStage(true)} ${POPUP}`}
          style={glassDuringResize(PLATFORM_GLASS_REGULAR)}
        >
          <Each of={mentionCandidates()} key={(member) => member.personaId}>
            {(memberRef, index) => {
              const member = memberRef();
              const selected = () => mentionIndex() === index();
              return (
                <View
                  testID={`group-mention-${member.personaId}`}
                  role="button"
                  class={`flex-row items-center gap-2 px-3 py-2 ${PRESS} ${selected() ? "bg-accent" : "hover:bg-accent/60"}`}
                  onPress={() => insertMention(member.personaId)}
                >
                  <PersonaAvatar avatar={() => member.avatar} coat={() => member.coat as never} size={member.avatar ? 22 : 17} framed={Boolean(member.avatar)} />
                  <Text class={`${uiType("sm")} text-foreground`}>{member.title}</Text>
                  <Text class={`${uiType("xs")} text-subtle`}>@{member.personaId}</Text>
                </View>
              );
            }}
          </Each>
        </View>
      </View>
    </If>
  );

  const composerLayer = (
    <View class="pointer-events-none absolute inset-x-0 bottom-0 z-30">
      <View class="relative px-0">
        {mentionPopup}
        <View
          class="pointer-events-auto relative"
          onLayout={(e) => composerHeight.set(e.bounds.size.height)}
        >
          <Composer store={composerStore} edgePadding={splitPane ? "px-5" : undefined} />
          <If when={sendError()}>
            <View class={`${splitPane ? "px-5" : compactLayout() ? "px-3" : "px-6"} pt-1.5`}>
              <View class={chatStage(true)}>
                <Text testID="group-send-error" class={`${uiType("xs")} text-destructive`}>{sendError()}</Text>
              </View>
            </View>
          </If>
        </View>
      </View>
    </View>
  );

  const drawerBody = () => <GroupDrawerContent groupId={props.groupId} close={() => drawerOpen.set(false)} renameFocusTick={renameFocusTick} />;

  return (
    <LayerActive.Provider value={surfaceVisible}>
      <SurfaceActiveContext.Provider value={{ key: prose, active: surfaceVisible }}>
        <View
          testID="group-chat"
          class={`flex-1 flex-row ${wallpaper() && WALLPAPER_FROST ? "bg-background/88 dark:bg-background/82" : "bg-background"}`}
          onLayout={(e) => {
            layoutWidth = e.bounds.size.width;
            layoutHeight = e.bounds.size.height;
            if (!resizeBurstActive()) syncPaneSize();
          }}
          onContextMenu={(e) => openMenu(e.pagePosition)}
        >
          <RightInspector
            open={drawerOpen}
            onClose={() => drawerOpen.set(false)}
            paneWidth={paneWidth}
            forceOverlay={splitPane}
            allowOverlay={() => currentView().name === "group" || (splitPane && (currentView().name === "chat" || currentView().name === "doc"))}
            dockedTestID="group-info-drawer-docked"
            overlayTestID="group-info-drawer"
            backdropTestID="group-drawer-backdrop"
            mobileTitle={() => tr("Group info", "群聊信息")}
            inspector={drawerBody}
          >
            <View
              class="relative min-h-0 min-w-0 flex-1"
              onLayout={(e) => {
                innerLayoutWidth = e.bounds.size.width;
                innerLayoutHeight = e.bounds.size.height;
                if (!resizeBurstActive()) syncInnerPaneSize();
              }}
            >
              {transcript}
              <ScrollToBottomPill
                visible={renderedMessages().length > 0 && distanceFromEnd() > 200}
                bottom={foot().end}
                onPress={() => {
                  nearBottom.set(true);
                  scrollEnd(true);
                }}
              />
              {header}
              <PipThrowLayer surface={throwSurface} smsSlotOf={smsSlotOf} />
              {composerLayer}
            </View>
          </RightInspector>
        </View>
      </SurfaceActiveContext.Provider>
    </LayerActive.Provider>
  );
}
