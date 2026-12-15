import { cleanup, computed, effect, keymap, Overlay, platform, reduceMotion, Scroll, signal, Text, untracked, View, type Signal } from "nsh";
import type { InputRef, ScrollEvent, ScrollRef, ViewRef, WheelEvent } from "nsh";
import * as fs from "fs/promises";
import { Button as BaseButton, Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { activeLanguage, tf, tr } from "../lib/i18n";
import { centeredBoxLeftInSafeSpan, chatStage, compactLayout, paneTopInset, pipBubbleCaps, SMS_USER_BUBBLE_CAPS, TITLE_BAR_HEIGHT, titleBarArea, titleBarRightPadding, topVeilHeight, type TopChromeSafeSpan } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import { findInGroupMessages, type FindMatchState, type GroupFindMatch } from "../lib/find-in-chat";
import { basename, conversationTime, isSameLocalDay, validTimestamp } from "../lib/format";
import { classifyMediaKind, fileUriToPath, mimeTypeForPath, resolveMediaTarget, type FileAttachment, type MediaItem } from "../lib/media";
import { glassDuringResize, resizeBurstActive } from "../lib/resize";
import { transcriptMask } from "../lib/scroll-mask";
import { hasUserMarkdown } from "../lib/user-markdown";
import type { DaemonSession, GroupMessage, GroupRecord } from "../pi/daemon";
import type { ImageContent } from "../pi/protocol";
import {
  cachedModelsForAgent,
  currentDaemonSession,
  currentView,
  daemonSessionOfId,
  daemonSessions,
  ensurePersonalAgent,
  isChatFolder,
  isCompareOpen,
  isPaletteOpen,
  isPersonaFolder,
  isStageView,
  markGroupReadAction,
  pendingDialog,
  personalAgents,
  sendGroupMessageAction,
  sessionState,
  stopDaemonSession,
  toast,
  updateGroupAction,
  wallpaper,
  type Attachment,
} from "../store/app";
import { backend } from "../store/backend";
import { groupById, loadGroupComposerDraft, saveGroupComposerDraft } from "../store/groups";
import { isOnboardingOpen } from "../store/onboarding";
import { appUpdateVisible } from "../store/update";
import { closeSplit, focusedPane, focusPane, focusPaneSurface, isSplitOpen, openSplit, registerPaneFocus, splitDrag, splitSide, toggleSplitView } from "../store/split";
import { setSidebarOpen, setSidebarRail, sidebarOpen, sidebarRail, storedPersonaAgentChoice, storedSessionChoice } from "../store/prefs";
import { appForeground, enableLiveRowEntrance, LayerActive, seedRowsSeen } from "../ui/motion";
import { AgentLogo } from "../ui/AgentLogo";
import { IconButton } from "../ui/Button";
import { DotMatrixSpinner } from "../ui/DotMatrixSpinner";
import { Icon, type IconName } from "../ui/Icon";
import { POPUP, PLATFORM_GLASS_REGULAR, GLASS_ISLAND_SURFACE, GLASS_ISLAND_STYLE, GLASS_ISLAND_INTERACTIVE, GLASS_REGULAR, WALLPAPER_FROST, PRESS, PRESS_SCALE, FOCUS_RING, SETTING_CARD_SURFACE } from "../ui/styles";
import { uiHeight, uiType, bubbleType, bubbleLeading } from "../ui/typography";
import { tip } from "../ui/Tip";
import { HEADER_BAND, HeaderBand, isWallpaperAdjustOpen } from "./Wallpaper";
import { createTailAnchorCounter, FOLLOW_THRESHOLD, footOf, ScrollToBottomPill } from "./chat-scroll";
import { Composer, type ComposerStore } from "./Composer";
import { createSheetOpen } from "./create-sheet";
import { createFindController, FindBar, findBarTop } from "./FindBar";
import { GroupAvatar, type GroupMemberRef } from "./GroupAvatar";
import { PersonaAvatar } from "./PersonaAvatar";
import { pickInitialModel } from "./PersonaEnginePanel";
import { isRightInspectorOverlayOpen, RightInspector, RightInspectorFrameContext } from "./RightInspector";
import { isZoomOpen } from "../ui/Zoom";
import { MediaGallery } from "./Media";
import { confirmDeleteGroup } from "./GroupDelete";
import { openDaemonSessionTab } from "../store/tabs";
import { SurfaceActiveContext } from "./PipAdornments";
import { PipAvatarBadge, PipBubbleView, PipTypingBubbleHandoff, SmsOutgoingBubble, type PipPresenceScope } from "./PipPresence";
import { PipThrowLayer } from "./PipThrowLayer";
import { allocateProseConversation, evictProseConversation, pipBubbleRows } from "./Prose";
import { UserMarkdown } from "./UserMarkdown";
import { pushWave, useBubbleLag } from "../ui/bubble-lag";
import { createSmsThrowSurface, launchSmsThrow, noteThrowFootEnd, noteThrowScrollMetrics, noteThrowScrollState, resetSmsThrows, setThrowPaneSize, smsThrowNetDisplacement } from "../ui/pip-throw";

const MENTION_RE = /@([^\s@]{1,48})/g;
const GROUP_CLUSTER_MS = 5 * 60_000;
const GROUP_STICKY_WINDOW_MS = 10 * 60_000;
const IMAGE_WIRE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_WIRE_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TRANSPORT_DRIVERS = new Set(["pi", "claude", "acp", "codex"]);

export const groupDrawerOpen = signal(false);
let splitGroupDrawerToggler: (() => void) | undefined;

export function toggleGroupDrawerHere() {
  if (currentView().name !== "group") return;
  groupDrawerOpen.set(!untracked(groupDrawerOpen));
}

export function toggleSplitGroupDrawerHere() {
  splitGroupDrawerToggler?.();
}

type PersonaLike = DaemonSession & { personaId: string };
type GroupMemberLike = Pick<DaemonSession, "title" | "avatar" | "coat"> & { personaId: string };

function personaList(): PersonaLike[] {
  return personalAgents().map((agent) => ({ ...agent, personaId: agent.personaId ?? "default" }));
}
function groupMembers(group: GroupRecord | undefined): PersonaLike[] {
  if (!group) return [];
  const byId = new Map(personaList().map((agent) => [agent.personaId, agent] as const));
  return group.memberPersonaIds.map((id) => byId.get(id)).filter((agent): agent is PersonaLike => Boolean(agent));
}
function groupAddableMembers(group: GroupRecord | undefined): PersonaLike[] {
  const current = new Set(group?.memberPersonaIds ?? []);
  return personaList().filter((agent) => !current.has(agent.personaId));
}
function personaProfile(personaId: string | undefined): PersonaLike | undefined {
  if (!personaId) return undefined;
  return personaList().find((agent) => agent.personaId === personaId);
}

/**
 * Resolves whether a group member's configured/live model accepts image input,
 * aligning with the daemon's `resolveImageSupport` metadata precedence.
 */
function personaVisionSupported(member: PersonaLike | undefined): boolean | undefined {
  if (!member) return undefined;
  const driver = String(member.driver || "");
  if (driver && !IMAGE_TRANSPORT_DRIVERS.has(driver)) return false;

  const active = currentDaemonSession();
  if (active?.id === member.id) {
    const liveModel = sessionState()?.model;
    if (Array.isArray(liveModel?.input)) return liveModel.input.includes("image");
  }

  const models = cachedModelsForAgent(member.agentId);
  const preferredModel =
    member.choice?.model ??
    storedPersonaAgentChoice(member.personaId, member.agentId)?.model ??
    storedSessionChoice(member.agentId)?.model;
  if (preferredModel && models.length > 0) {
    const matched =
      models.find((m) => m.id === preferredModel.id && (!preferredModel.provider || m.provider === preferredModel.provider)) ??
      models.find((m) => m.id === preferredModel.id);
    if (matched && Array.isArray(matched.input)) return matched.input.includes("image");
  }

  if (!preferredModel && active?.agentId === member.agentId) {
    const liveModel = sessionState()?.model;
    if (Array.isArray(liveModel?.input)) return liveModel.input.includes("image");
  }

  if (models.length > 0) {
    const picked = pickInitialModel(models, preferredModel);
    if (picked && Array.isArray(picked.input)) return picked.input.includes("image");
    return models.some((m) => Array.isArray(m.input) && m.input.includes("image"));
  }

  return driver === "acp" ? false : true;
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


function GlassCircle(props: { testID?: string; icon: IconName; label: string; shortcut?: string; tipAlign?: "start" | "center" | "end"; active?: boolean; onPress: () => void }) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      desktop={{ windowDrag: false }}
      class={`pointer-events-auto size-9 items-center justify-center overflow-hidden rounded-full ${GLASS_ISLAND_SURFACE} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${GLASS_ISLAND_INTERACTIVE}`}
      style={glassDuringResize(GLASS_ISLAND_STYLE)}
      tooltip={tip(props.label, props.shortcut, "bottom", props.tipAlign)}
      onPress={props.onPress}
    >
      <Icon name={props.icon} size={18} tone={props.active ? "brand-text" : "foreground"} />
    </View>
  );
}

const GROUP_IDENTITY_HEIGHT = 84;
const GROUP_IDENTITY_MAX_WIDTH = 268;
const GROUP_HEADER_SAFE_GAP = 8;

function GroupHeaderIdentity(props: {
  groupId: string;
  isSplit?: boolean;
  safeSpan: () => TopChromeSafeSpan;
  onPress: () => void;
  onHoverChange?: (hovered: boolean) => void;
}) {
  const group = () => groupById(props.groupId);
  const focused = () => focusedPane() === (props.isSplit ? "split" : "primary");
  const hitWidth = signal(0);
  const paneWidth = computed(() => props.safeSpan().width);
  const clearWidth = computed(() => Math.max(0, props.safeSpan().right - props.safeSpan().left));
  const maxIdentityWidth = computed(() => {
    const span = props.safeSpan();
    if (!span.width) return GROUP_IDENTITY_MAX_WIDTH;
    return Math.min(GROUP_IDENTITY_MAX_WIDTH, clearWidth());
  });
  const identityWidth = computed(() => {
    const max = maxIdentityWidth();
    if (max <= 0) return 0;
    const measured = hitWidth();
    return Math.min(measured > 0 ? measured : 52, max);
  });
  const clamped = computed(() => {
    const span = props.safeSpan();
    const width = identityWidth();
    if (!span.width || span.right <= span.left || width <= 0) return false;
    const idealLeft = (span.width - width) / 2;
    const idealRight = idealLeft + width;
    return idealLeft < span.left || idealRight > span.right;
  });
  const headerLeft = computed(() => {
    const span = props.safeSpan();
    const width = identityWidth();
    if (!span.width || span.right <= span.left) return (paneWidth() - width) / 2;
    return centeredBoxLeftInSafeSpan(paneWidth(), width, span.left, span.right);
  });

  return (
    <View class="pointer-events-none absolute inset-x-0 z-40" style={{ top: paneTopInset() + 4, height: GROUP_IDENTITY_HEIGHT }}>
      <View
        class={clamped() ? "pointer-events-none absolute top-0" : "pointer-events-none absolute inset-x-0 top-0 items-center"}
        style={clamped() ? { left: headerLeft() } : undefined}
      >
        <View
          testID="group-header-hitarea"
          class={`pointer-events-auto items-center gap-1.5 transition-opacity duration-150 motion-reduce:transition-none ${isSplitOpen() && !focused() ? "opacity-65" : "opacity-100"}`}
          style={{ maxWidth: maxIdentityWidth() }}
          desktop={{ windowDrag: false }}
          onLayout={(e) => {
            const next = Math.round(e.bounds.size.width);
            if (next !== untracked(hitWidth)) hitWidth.set(next);
          }}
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
            class={`h-[26px] max-w-full min-w-0 flex-row items-center gap-1 rounded-full px-2.5 ${GLASS_ISLAND_SURFACE} ${PRESS} ${FOCUS_RING} ${GLASS_ISLAND_INTERACTIVE}`}
            style={glassDuringResize(GLASS_ISLAND_STYLE)}
            onPress={props.onPress}
          >
            <If when={isSplitOpen() && focused()}>
              <View testID="group-split-focus-dot" class="size-1.5 shrink-0 rounded-full bg-brand" />
            </If>
            <Text testID="group-title" class={`min-w-0 shrink max-w-56 truncate ${uiType("sm")} font-medium text-foreground`}>{group()?.name ?? tr("Group", "群聊")}</Text>
            <Icon name="chevronRight" size={10} tone="muted-foreground" class="shrink-0" />
          </View>
        </View>
      </View>
    </View>
  );
}

function GroupTopChrome(props: {
  groupId: string;
  splitPane: boolean;
  drawerOpen: () => boolean;
  expandSidebar: () => void;
  toggleDrawer: () => void;
}) {
  const inspectorFrame = RightInspectorFrameContext();
  const isLeftmostPane = computed(() => {
    if (!isSplitOpen()) return !props.splitPane;
    return splitSide() === "left" ? props.splitPane : !props.splitPane;
  });
  const isRightmostPane = computed(() => {
    if (!isSplitOpen()) return !props.splitPane;
    return splitSide() === "right" ? props.splitPane : !props.splitPane;
  });
  const leftInset = computed(() => {
    if (!isLeftmostPane()) return 12;
    if (!sidebarOpen() || compactLayout()) {
      const lights = titleBarArea().left;
      return lights ? lights + 12 : 12;
    }
    return 12;
  });
  const rightInset = computed(() =>
    isRightmostPane() ? titleBarRightPadding(titleBarArea().right, 12, inspectorFrame.dockedRightInset()) : 12,
  );

  const stripWidth = signal(0);
  const leftClusterWidth = signal(0);
  const rightClusterWidth = signal(0);
  const safeLeft = computed(() => {
    const width = stripWidth();
    if (!width) return 0;
    return Math.min(width, leftClusterWidth() + GROUP_HEADER_SAFE_GAP);
  });
  const safeRight = computed(() => {
    const width = stripWidth();
    if (!width) return 0;
    return Math.max(safeLeft(), width - rightClusterWidth() - GROUP_HEADER_SAFE_GAP);
  });
  const safeSpan = computed<TopChromeSafeSpan>(() => ({
    width: stripWidth(),
    left: safeLeft(),
    right: safeRight(),
  }));

  const stripHovered = signal(false);
  const identityHovered = signal(false);
  const chromeHovered = computed(() => stripHovered() || identityHovered());
  const framedByHeaderBand = computed(() => HEADER_BAND && Boolean(wallpaper()));
  const hoverBarSurface = computed(() => {
    if (!wallpaper()) return "bg-background/72 dark:bg-background/68";
    return WALLPAPER_FROST ? "bg-background/52 dark:bg-background/46" : "bg-background";
  });

  return (
    <View testID="group-top-chrome" desktop={{ windowDrag: true }} class="pointer-events-none absolute inset-x-0 top-0 z-40" style={{ height: topVeilHeight(true) }}>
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
      <HeaderBand show={Boolean(wallpaper())} height={topVeilHeight(true)} />
      <View
        testID="group-top-chrome-strip"
        desktop={{ windowDrag: true }}
        class="pointer-events-auto relative inset-x-0 top-0"
        style={{ height: TITLE_BAR_HEIGHT + paneTopInset() }}
        onLayout={(e) => {
          const next = Math.round(e.bounds.size.width);
          if (next !== untracked(stripWidth)) stripWidth.set(next);
        }}
        onMouseEnter={() => stripHovered.set(true)}
        onMouseLeave={() => stripHovered.set(false)}
      >
        <View
          class="pointer-events-none absolute bottom-0 left-0 top-0 z-10 flex-row items-center gap-2"
          style={{ paddingTop: paneTopInset(), paddingLeft: leftInset() }}
          onLayout={(e) => {
            const next = Math.round(e.bounds.size.width);
            if (next !== untracked(leftClusterWidth)) leftClusterWidth.set(next);
          }}
        >
          <If when={!props.splitPane && isLeftmostPane() && (!sidebarOpen() || sidebarRail() || compactLayout())}>
            <GlassCircle testID="group-sidebar-open" icon="sidebar" label={tr("Show Sidebar", "显示侧边栏")} shortcut="mod+b" onPress={props.expandSidebar} />
          </If>
        </View>
        <View
          class="pointer-events-none absolute bottom-0 right-0 top-0 z-10 flex-row items-center gap-2"
          style={{ paddingTop: paneTopInset(), paddingRight: rightInset() }}
          onLayout={(e) => {
            const next = Math.round(e.bounds.size.width);
            if (next !== untracked(rightClusterWidth)) rightClusterWidth.set(next);
          }}
        >
          <If when={!props.splitPane}>
            <GlassCircle
              testID="group-split-toggle"
              icon="split"
              label={isSplitOpen() ? tr("Close Split View", "关闭分屏") : tr("Split View", "分屏对话")}
              shortcut={"mod+\\"}
              active={isSplitOpen()}
              onPress={() => toggleSplitView("right")}
            />
          </If>
          <GlassCircle testID="group-info-button" icon="info" label={tr("Group info", "群聊信息")} shortcut="mod+shift+i" tipAlign="end" active={props.drawerOpen()} onPress={props.toggleDrawer} />
          <If when={props.splitPane}>
            <GlassCircle testID="group-split-close" icon="x" label={tr("Close Split", "关闭分屏")} tipAlign="end" onPress={() => closeSplit()} />
          </If>
        </View>
      </View>
      <GroupHeaderIdentity groupId={props.groupId} isSplit={props.splitPane} safeSpan={safeSpan} onPress={props.toggleDrawer} onHoverChange={(hovered) => identityHovered.set(hovered)} />
    </View>
  );
}

function knownMentionNames(members: readonly GroupMemberLike[], mentions?: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const member of members) {
    if (member.title.trim()) names.add(member.title.trim().toLowerCase());
    if (member.personaId.trim()) names.add(member.personaId.trim().toLowerCase());
  }
  for (const id of mentions ?? []) {
    if (typeof id === "string" && id.trim()) names.add(id.trim().toLowerCase());
  }
  return names;
}

function splitMentionSegments(text: string, members: readonly GroupMemberLike[], mentions?: readonly string[]): Array<{ text: string; mention: boolean }> {
  if (!text.includes("@")) return [{ text, mention: false }];
  const names = knownMentionNames(members, mentions);
  if (names.size === 0) return [{ text, mention: false }];
  const segments: Array<{ text: string; mention: boolean }> = [];
  let cursor = 0;
  for (const match of text.matchAll(MENTION_RE)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const token = (match[1] ?? "").replace(/[,:;，：；.!?！？]+$/, "");
    const prev = start > 0 ? text[start - 1] : "";
    if ((prev && /[\w]/.test(prev)) || !names.has(token.toLowerCase())) continue;
    const mentionText = `@${token}`;
    if (start > cursor) segments.push({ text: text.slice(cursor, start), mention: false });
    segments.push({ text: mentionText, mention: true });
    cursor = start + mentionText.length;
    if (raw.length > mentionText.length) {
      segments.push({ text: raw.slice(mentionText.length), mention: false });
      cursor = start + raw.length;
    }
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), mention: false });
  return segments.length ? segments : [{ text, mention: false }];
}

function formatIncomingGroupBubbleText(message: GroupMessage, members: readonly GroupMemberLike[]): string {
  const text = message.text;
  if (!text || !text.startsWith("@")) return text;
  const match = /^@([^\s@,:;，：；.!?！？]{1,48})(?=$|[\s,:;，：；.!?！？\-—])/.exec(text);
  if (!match) return text;
  const names = knownMentionNames(members, message.mentions);
  if (!names.has((match[1] ?? "").toLowerCase())) return text;
  return `**@${match[1]}**${text.slice(match[0].length)}`;
}

function GroupUserBubble(props: {
  message: GroupMessage;
  members: () => readonly GroupMemberLike[];
  first: () => boolean;
  last: () => boolean;
  throwSurface: ReturnType<typeof createSmsThrowSurface>;
}) {
  const [outer, inner] = SMS_USER_BUBBLE_CAPS;
  const rich = computed(() => hasUserMarkdown(props.message.text));
  const splitMentions = (text: string) => splitMentionSegments(text, props.members(), props.message.mentions);
  const segments = computed(() => (rich() ? [] : splitMentionSegments(props.message.text, props.members(), props.message.mentions)));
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
            <If
              when={rich()}
              else={
                <If
                  when={segments().some((part) => part.mention)}
                  else={<Text class={`${bubbleType()} text-brand-foreground`}>{props.message.text}</Text>}
                >
                  <Text class={`${bubbleType()} text-brand-foreground`}>
                    {segments().map((part) => (part.mention ? <Text class="font-semibold">{part.text}</Text> : part.text))}
                  </Text>
                </If>
              }
            >
              <UserMarkdown
                text={props.message.text}
                tone="brand"
                rowId={props.message.id}
                splitMentions={splitMentions}
              />
            </If>
          </View>
        </SmsOutgoingBubble>
      </View>
    </View>
  );
}

function GroupTimelineMessage(props: {
  message: GroupMessage;
  messages: () => readonly GroupMessage[];
  members: () => readonly GroupMemberLike[];
  prose: number;
  throwSurface: ReturnType<typeof createSmsThrowSurface>;
  surfaceActive: () => boolean;
  registerNode?: (id: string, node: ViewRef | undefined) => void;
  findMatchOf?: (rowId: string) => FindMatchState;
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
    showBubbleAvatar: true,
  };

  const bubbleRows = computed(() => {
    const formatted = incoming ? formatIncomingGroupBubbleText(msg, props.members()) : msg.text;
    return pipBubbleRows({ id: msg.id, text: formatted, at: msg.at }, props.prose).map((row) => ({
      ...row,
      first: row.first && first(),
      last: row.last && last(),
      pip: {
        ...row.pip,
        lead: row.pip.lead && first(),
        tail: row.pip.tail && last(),
      },
    }));
  });

  const findMatch = (): FindMatchState => props.findMatchOf?.(msg.id) ?? "none";
  const findHighlightClass = () => {
    const match = findMatch();
    if (match === "current") return "rounded-xl bg-brand/[0.08] inset-ring-1 inset-ring-brand/30";
    if (match === "match") return "rounded-xl bg-brand/[0.03]";
    return "";
  };
  cleanup(() => props.registerNode?.(msg.id, undefined));

  return (
    <View
      ref={(node: ViewRef | undefined) => props.registerNode?.(msg.id, node)}
      testID={`group-message-${msg.id}`}
      class={`${first() ? "pt-3.5" : "pt-[3px]"}`}
      style={{ transform: [{ translateY: lag }] }}
    >
      <View
        testID={props.surfaceActive() && findMatch() === "current" ? "find-current-match" : undefined}
        class={`w-full ${incoming ? "" : "items-end"}${findHighlightClass() ? ` ${findHighlightClass()}` : ""}`}
      >
        <If when={!incoming && media.length > 0}>
          <View class="w-full pb-1.5">
            <MediaGallery items={media} compact={media.length > 1} align="end" />
          </View>
        </If>
        <If
          when={incoming}
          else={
            <If when={Boolean(msg.text.trim()) || media.length === 0}>
              <GroupUserBubble message={msg} members={props.members} first={first} last={last} throwSurface={props.throwSurface} />
            </If>
          }
        >
          <View class="w-full">
            <If when={first()}>
              <Text class={`pb-[3px] pl-11 ${uiType("xs")} text-muted-foreground`}>{sender()}</Text>
            </If>
            <Each of={bubbleRows()} key={(row) => row.id}>
              {(rowRef) => (
                <View class="w-full py-[1.5px]">
                  <PipBubbleView row={rowRef()} presence={presence} />
                </View>
              )}
            </Each>
            <If when={media.length > 0}>
              <View class={`pl-10 ${bubbleRows().length > 0 ? "pt-1.5" : "pt-0.5"}`}>
                <MediaGallery items={media} compact={media.length > 1} align="start" />
              </View>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

function GroupTypingRow(props: { groupId: string; personaId: string; state: "working" | "queued"; primary?: boolean; surfaceActive: () => boolean }) {
  const responder = computed(() => personaProfile(props.personaId));
  const name = () => responder()?.title ?? props.personaId ?? tr("Member", "成员");
  const openResponder = () => {
    if (!props.personaId) return;
    void ensurePersonalAgent(props.personaId).then((daemonId) => {
      if (daemonId) openDaemonSessionTab(daemonId, { newTab: false });
    });
  };
  const presence: PipPresenceScope = {
    personaId: () => props.personaId,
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
    <View
      testID={props.primary ? "group-typing" : `group-typing-${props.personaId}`}
      class={`flex-row items-end gap-3 pt-[3px] ${props.state === "queued" ? "opacity-70" : ""}`}
      accessibilityLabel={`${name()}: ${tr("Typing", "正在输入")}`}
    >
      <View class="w-7 shrink-0 pb-0.5">
        <PipAvatarBadge presence={presence} rowId={() => `group-typing:${props.groupId}:${props.personaId}`} />
      </View>
      <View class="min-w-0 flex-1 items-start">
        <Text class={`pb-[3px] pl-1 ${uiType("xs")} text-muted-foreground`}>{name()}</Text>
        <PipTypingBubbleHandoff show={() => true} />
      </View>
    </View>
  );
}

function GroupSubtaskStrip(props: { subtasks: () => readonly DaemonSession[] }) {
  const openSubtask = (session: DaemonSession) => {
    openSplit(
      {
        kind: "chat",
        ref: session.file ?? `daemon:${session.id}`,
        file: session.file,
        daemonId: session.id,
        cwd: session.cwd,
        agentId: session.agentId,
        title: session.title,
      },
      "right",
    );
  };
  return (
    <View testID="group-subtask-strip" class="flex-row flex-wrap items-center gap-1.5 pl-10 pt-2">
      <Each of={props.subtasks()} key={(session) => session.id}>
        {(sessionRef) => {
          const session = () => sessionRef();
          const folder = () => {
            const cwd = session().cwd;
            return cwd && !isChatFolder(cwd) && !isPersonaFolder(cwd) ? basename(cwd) : "";
          };
          const label = () => [folder(), session().title].filter(Boolean).join(" · ") || session().agentName || session().agentId;
          const blocked = () => session().status === "blocked";
          const statusText = () => (blocked() ? tr("waiting", "等待确认") : tr("running", "运行中"));
          return (
            <View
              testID={`group-subtask-chip-${session().id}`}
              role="button"
              accessibilityLabel={`${label()} · ${statusText()}`}
              tooltip={tip(tr("Open in Split", "在分屏中打开"), undefined, "top")}
              onPress={() => openSubtask(session())}
              class={`max-w-full flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-card/85 px-2.5 py-1 dark:bg-card/75 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent/70`}
            >
              <AgentLogo id={session().agentId} size={12} tone="muted-foreground" />
              <Text class={`max-w-64 truncate ${uiType("xs")} text-foreground`}>{label()}</Text>
              <Text class={`shrink-0 ${uiType("xs")} ${blocked() ? "text-warning" : "text-muted-foreground"}`}>{statusText()}</Text>
              <If when={!blocked()}>
                <DotMatrixSpinner size={10} />
              </If>
            </View>
          );
        }}
      </Each>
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

  const rightCaptions = () => (platform.desktop ? titleBarArea().right : 0);
  const compactRightChrome = () => rightCaptions() > 0;
  const headerHeight = () => (platform.desktop ? effectiveTitleBarBottom() : 44);
  const headerPaddingTop = () => (platform.desktop ? paneTopInset() : 0);
  const headerPaddingBottom = () => (platform.desktop ? Math.max(0, effectiveTitleBarBottom() - TITLE_BAR_HEIGHT - paneTopInset()) : 0);

  return (
    <View testID="group-member-manager" class="min-h-0 flex-1 flex-col">
      <View
        testID="group-drawer-header"
        desktop={{ windowDrag: true }}
        class={`shrink-0 flex-row items-center ${compactRightChrome() ? "justify-start gap-2.5" : "justify-between"}`}
        style={{
          height: headerHeight(),
          paddingTop: headerPaddingTop(),
          paddingBottom: headerPaddingBottom(),
          paddingLeft: 12,
          paddingRight: compactRightChrome() ? titleBarRightPadding(rightCaptions(), 8) : 12,
        }}
      >
        <View desktop={{ windowDrag: false }} class="shrink-0">
          <BaseButton
            testID="group-drawer-close"
            accessibilityLabel={tr("Close Panel", "关闭面板")}
            tooltip={platform.desktop ? tip(tr("Close Panel", "关闭面板"), "escape", "bottom") : undefined}
            onPress={props.close}
            class={`size-[30px] items-center justify-center rounded-full border-[0.5px] border-hairline bg-card/85 shadow-sidebar-row dark:bg-card/80 dark:shadow-none ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-card`}
          >
            <Icon name="x" size={14} tone="muted-foreground" />
          </BaseButton>
        </View>
        <Text
          testID="group-drawer-title"
          class={compactRightChrome() ? "min-w-0 flex-1 truncate text-[12px] font-medium text-muted-foreground" : "text-[12px] font-medium text-muted-foreground"}
        >
          {tr("Group info", "群聊信息")}
        </Text>
        <If when={!compactRightChrome()}>
          <View class="size-[30px]" />
        </If>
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
  const newMessageCount = signal(0);
  const tailCounter = createTailAnchorCounter<GroupMessage>((message) => message.role === "assistant");
  let trackedGroupScrollId = props.groupId;
  effect(() => {
    const gid = props.groupId;
    const rows = renderedMessages();
    const away = !nearBottom();
    const resetting = gid !== trackedGroupScrollId;
    trackedGroupScrollId = gid;
    const next = resetting ? tailCounter.reset(rows) : tailCounter.sync(rows, away);
    if (untracked(newMessageCount) !== next) newMessageCount.set(next);
  });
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
  const messageNodes = new Map<string, ViewRef>();
  const registerMessageNode = (id: string, node: ViewRef | undefined) => {
    if (node) messageNodes.set(id, node);
    else messageNodes.delete(id);
  };
  cleanup(() => messageNodes.clear());
  let followAfterSend = false;
  let lastScrollY: number | undefined;
  let lastComposerHeight = 0;
  let composerGrowthFollowing = false;
  let initialScrollPending = true;
  let followRaf: number | undefined;
  const cancelFollowRaf = () => {
    if (followRaf !== undefined) {
      cancelAnimationFrame(followRaf);
      followRaf = undefined;
    }
    composerGrowthFollowing = false;
  };
  cleanup(cancelFollowRaf);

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
  const currentMembers = computed(() => groupMembers(group()));
  const respondingEntries = computed<Array<{ personaId: string; state: "working" | "queued" }>>(() => {
    const current = group();
    if (!current) return [];
    const ids =
      Array.isArray(current.respondingPersonaIds) && current.respondingPersonaIds.length > 0
        ? current.respondingPersonaIds
        : current.respondingPersonaId
          ? [current.respondingPersonaId]
          : [];
    return ids.map((personaId) => ({
      personaId,
      state:
        current.respondingStates?.[personaId] ??
        (personaId === current.respondingPersonaId ? current.respondingState : undefined) ??
        "working",
    }));
  });
  const activeGroupSubtasks = computed(
    () =>
      daemonSessions()
        .filter((session) => !session.persona && session.originGroupId === props.groupId && (session.status === "working" || session.status === "blocked"))
        .sort((a, b) => a.createdAt - b.createdAt),
    {
      equals: (a, b) =>
        a.length === b.length &&
        a.every((item, i) => item.id === b[i]?.id && item.status === b[i]?.status && item.title === b[i]?.title),
    },
  );
  // Only members whose turns are actively running for this group — never a member
  // that merely has a queued group message behind an unrelated 1:1 or other-group run.
  const respondingMembers = computed(() => {
    const ids = new Set(
      respondingEntries()
        .filter((entry) => entry.state === "working")
        .map((entry) => entry.personaId),
    );
    if (ids.size === 0) return [];
    return personalAgents().filter((agent) => ids.has(agent.personaId ?? "default"));
  });
  const respondingMemberStopping = computed(() =>
    respondingMembers().some((member) => Boolean(daemonSessionOfId(member.id)?.stopping)),
  );
  const foot = computed(() => footOf(composerHeight(), true), { equals: (a, b) => a.end === b.end && a.edge === b.edge });
  const bottomClearance = computed(() => Math.max(96, foot().end + 28, composerHeight() + 28));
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
  effect(() => {
    noteThrowScrollState(nearBottom(), distanceFromEnd(), throwSurface);
  });

  const scrollEnd = (animated = true) => {
    queueMicrotask(() => scroller?.scrollToEnd({ animated }));
    if (followRaf !== undefined) cancelAnimationFrame(followRaf);
    followRaf = requestAnimationFrame(() => {
      followRaf = undefined;
      const shouldPin = untracked(nearBottom) || followAfterSend || composerGrowthFollowing;
      composerGrowthFollowing = false;
      if (shouldPin) scroller?.scrollToEnd({ animated });
    });
  };
  let waveRows = untracked(visibleMessages);
  effect(() => {
    const rows = renderedMessages();
    void respondingEntries();
    void activeGroupSubtasks();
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
    const shouldFollow = untracked(nearBottom) || followAfterSend || composerGrowthFollowing;
    const initial = initialScrollPending;
    initialScrollPending = false;
    followAfterSend = false;
    if (shouldFollow) scrollEnd(!initial && !composerGrowthFollowing);
  });

  const savedDraft = loadGroupComposerDraft(props.groupId);
  const composerText = signal(savedDraft?.text ?? "");
  const composerAttachments = signal<Attachment[]>(savedDraft?.attachments ?? []);
  const composerFiles = signal<FileAttachment[]>(savedDraft?.files ?? []);
  const focusTick = signal(0);
  const sending = signal(false);
  const attachmentReads = new Set<Promise<unknown>>();
  const trackAttachmentReadLocal = (read: Promise<unknown>) => {
    attachmentReads.add(read);
    void read.then(
      () => attachmentReads.delete(read),
      () => attachmentReads.delete(read),
    );
  };
  const addAttachmentLocal = (att: Attachment) => composerAttachments.update((list) => [...list, att]);
  const removeAttachmentLocal = (index: number) => composerAttachments.update((list) => list.filter((_, i) => i !== index));
  const removeFileAttachmentLocal = (path: string) => composerFiles.update((list) => list.filter((file) => file.path !== path));

  const routeTargetMember = computed((): PersonaLike | undefined => {
    const current = group();
    if (!current) return undefined;
    const members = groupMembers(current);
    if (members.length === 0) return undefined;
    const byId = new Map(members.map((member) => [member.personaId, member] as const));
    const mentioned = parseMentions(composerText(), members);
    for (const personaId of mentioned) {
      const hit = byId.get(personaId);
      if (hit) return hit;
    }
    if (current.lastActivePersonaId && current.lastActiveAt && Date.now() - current.lastActiveAt <= GROUP_STICKY_WINDOW_MS) {
      const sticky = byId.get(current.lastActivePersonaId);
      if (sticky) return sticky;
    }
    return byId.get(current.defaultPersonaId) ?? members[0];
  });

  const groupVisionSupported = computed(() => {
    const current = group();
    const members = groupMembers(current);
    const target = routeTargetMember();
    const targetSupport = personaVisionSupported(target);
    if (targetSupport === true) return true;
    const explicitMentions = parseMentions(composerText(), members);
    if (explicitMentions.length > 0) return false;
    return members.some((member) => personaVisionSupported(member) === true);
  });

  const attachLocalPathLocal = async (filePath: string): Promise<boolean> => {
    const clean = filePath.trim();
    if (!clean) return false;
    const st = await fs.stat(clean).catch(() => undefined);
    if (!st) {
      toast("warning", tr("That file could not be read.", "无法读取该文件。"));
      return false;
    }
    if (st.isDirectory()) {
      toast("warning", tr("Folders cannot be attached directly.", "无法直接将文件夹作为附件。"));
      return false;
    }
    const kind = classifyMediaKind(clean);
    const name = basename(clean) || clean;
    const mimeType = mimeTypeForPath(clean);
    const vision = untracked(groupVisionSupported);
    if (kind === "image" && mimeType && IMAGE_WIRE_MIMES.has(mimeType) && vision && st.size <= MAX_WIRE_IMAGE_BYTES) {
      try {
        const bytes = await fs.readFile(clean);
        addAttachmentLocal({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType, name });
        return true;
      } catch {
        // Fall through to path attachment when raw byte read is unavailable.
      }
    }
    composerFiles.update((list) =>
      list.some((file) => file.path === clean)
        ? list
        : [...list, { path: clean, name, kind, ...(mimeType ? { mimeType } : {}), size: st.size }],
    );
    return true;
  };
  const onDroppedFiles = (uris: readonly string[]) => {
    for (const raw of uris) {
      const clean = raw.trim();
      const decoded = fileUriToPath(clean) ?? (/^file:/i.test(clean) ? undefined : clean);
      if (decoded) void attachLocalPathLocal(decoded);
    }
  };
  const pickFile = async () => {
    const picked = await backend().pickFile?.(tr("Attach file", "添加文件")).catch(() => undefined);
    if (picked) await attachLocalPathLocal(picked);
  };
  const clearComposer = () => {
    composerText.set("");
    composerAttachments.set([]);
    composerFiles.set([]);
  };

  const doSend = async (text: string) => {
    if (sending()) return;
    while (attachmentReads.size > 0) await Promise.all([...attachmentReads]);
    const body = text.trim();
    const files = untracked(composerFiles);
    const pastedImages = untracked(composerAttachments);
    const attachments = files.map((file) => file.path);
    const images: ImageContent[] = pastedImages.map(({ type, data, mimeType }) => ({ type, data, mimeType }));
    if (!body && !attachments.length && !images.length) return;
    error.set("");
    sending.set(true);
    followAfterSend = true;
    const mentions = parseMentions(body, groupMembers(untracked(group)));
    const before = new Set(untracked(visibleMessages).map((message) => message.id));
    try {
      await sendGroupMessageAction(
        props.groupId,
        body,
        mentions.length ? mentions : undefined,
        attachments.length ? attachments : undefined,
        images.length ? images : undefined,
      );
      const after = untracked(visibleMessages);
      const landed =
        [...after].reverse().find((message) => !before.has(message.id) && message.role === "user" && message.text === body) ??
        [...after].reverse().find((message) => message.role === "user" && message.text === body);
      if (landed && body && attachments.length === 0 && images.length === 0) {
        enableLiveRowEntrance();
        launchSmsThrow(landed.id, body, { surface: throwSurface });
      }
      nearBottom.set(true);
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

  const pane = splitPane ? "split" : "primary";
  const composerStore: ComposerStore = {
    isActive: surfaceVisible,
    isFocused: () => surfaceVisible() && (!isSplitOpen() || focusedPane() === pane),
    onFocusPane: () => {
      if (isSplitOpen()) focusPane(pane);
    },
    draft: composerText,
    setDraft: (value) => composerText.set(value),
    attachments: composerAttachments,
    addAttachment: addAttachmentLocal,
    removeAttachment: removeAttachmentLocal,
    files: composerFiles,
    attachLocalPath: attachLocalPathLocal,
    removeFileAttachment: removeFileAttachmentLocal,
    pickFile,
    docs: () => [],
    attachDocPath: async () => undefined,
    detachDoc: () => undefined,
    trackAttachmentRead: trackAttachmentReadLocal,
    focusTick,
    requestFocus: () => focusTick.update((n) => n + 1),
    ready: () => true,
    canSend: () => !sending(),
    failed: () => false,
    hasModel: () => true,
    visionSupported: groupVisionSupported,
    running: sending,
    working: () => respondingMembers().length > 0,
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
      for (const member of untracked(respondingMembers)) {
        if (member.id) await stopDaemonSession(member.id, { groupId: props.groupId });
      }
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

  cleanup(registerPaneFocus(splitPane ? "split" : "primary", () => composerStore.requestFocus()));

  const toggleDrawer = () => {
    if (splitPane) drawerOpen.set(!untracked(drawerOpen));
    else toggleGroupDrawerHere();
  };
  if (splitPane) {
    splitGroupDrawerToggler = toggleDrawer;
    cleanup(() => {
      if (splitGroupDrawerToggler === toggleDrawer) splitGroupDrawerToggler = undefined;
    });
  }

  const find = createFindController<GroupFindMatch>({
    target: splitPane ? "split-group" : "primary-group",
    search: (query) => findInGroupMessages(renderedMessages(), query),
    onJump: (match) => {
      nearBottom.set(false);
      cancelFollowRaf();
      messageNodes.get(match.rowId)?.reveal({ vertical: "center", animated: !untracked(reduceMotion) });
    },
    onRestoreFocus: () => composerStore.requestFocus(),
  });

  effect(() => {
    if (!surfaceVisible() && untracked(find.open)) {
      find.close(false);
    }
  });

  const stopShortcutsBlocked = () =>
    isPaletteOpen() ||
    isCompareOpen() ||
    createSheetOpen() ||
    Boolean(pendingDialog()) ||
    isZoomOpen() ||
    isWallpaperAdjustOpen() ||
    appUpdateVisible() ||
    isOnboardingOpen() ||
    splitDrag() ||
    isRightInspectorOverlayOpen();

  // Mod+. and Escape stop the active member turns, matching the composer's stop button and Session menu,
  // only while this group pane owns focus and no FindBar or modal overlay preempts keyboard shortcuts.
  effect(() => {
    if (respondingMembers().length === 0 || !composerStore.isFocused() || find.open() || stopShortcutsBlocked()) return;
    const stopTurn = () => void composerStore.stop();
    cleanup(keymap.bind("mod+.", stopTurn, { when: "always" }));
    if (!mentionOpen()) cleanup(keymap.bind("escape", stopTurn, { when: "always" }));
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
    saveGroupComposerDraft(props.groupId, {
      text: untracked(composerText),
      files: untracked(composerFiles),
      attachments: untracked(composerAttachments),
    });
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
    <View class="min-h-0 flex-1" style={{ maskImage: transcriptMaskImage() }}>
      <Scroll
        ref={(node: ScrollRef | undefined) => {
          scroller = node;
        }}
        testID="group-transcript"
        class="min-h-0 flex-1"
        scrollEventThrottle={16}
        onWheel={(e: WheelEvent) => {
          if (e.delta.y < -0.1) {
            nearBottom.set(false);
            if (!followAfterSend) cancelFollowRaf();
          }
        }}
        onScroll={(e: ScrollEvent) => {
          noteThrowScrollMetrics(e.offset.y, e.contentSize.height, e.size.height, throwSurface);
          const y = e.offset.y;
          const prevY = lastScrollY;
          lastScrollY = y;
          const distance = Math.max(0, e.contentSize.height - (y + e.size.height));
          distanceFromEnd.set(distance);
          if (composerGrowthFollowing) return;
          if (prevY !== undefined && y < prevY - 0.5 && distance > 1) {
            nearBottom.set(false);
            if (!followAfterSend) cancelFollowRaf();
            return;
          }
          if (distance <= 24) {
            nearBottom.set(true);
          } else if (prevY === undefined || distance > 80) {
            nearBottom.set(false);
            if (!followAfterSend) cancelFollowRaf();
          }
        }}
        contentClass="grow"
        contentStyle={{
          paddingTop: topVeilHeight(true),
          paddingBottom: bottomClearance(),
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
              return (
                <GroupTimelineMessage
                  message={row.message}
                  messages={renderedMessages}
                  members={currentMembers}
                  prose={prose}
                  throwSurface={throwSurface}
                  surfaceActive={surfaceVisible}
                  registerNode={registerMessageNode}
                  findMatchOf={find.matchOf}
                />
              );
            }}
          </Each>
          <If when={respondingEntries().length > 0 && surfaceVisible()}>
            <Each of={respondingEntries()} key={(entry) => entry.personaId}>
              {(entryRef, index) => (
                <GroupTypingRow
                  groupId={props.groupId}
                  personaId={entryRef().personaId}
                  state={entryRef().state}
                  primary={index() === 0}
                  surfaceActive={surfaceVisible}
                />
              )}
            </Each>
          </If>
          <If when={activeGroupSubtasks().length > 0 && surfaceVisible()}>
            <GroupSubtaskStrip subtasks={activeGroupSubtasks} />
          </If>
        </View>
        <View class="h-2" />
      </Scroll>
    </View>
  );

  const mentionPopup = (
    <If when={mentionOpen()}>
      <Overlay onCancel={dismissMention} class="pointer-events-none" />
      <View class={`pointer-events-none absolute inset-x-0 bottom-full z-30 mb-2 ${splitPane ? "px-5" : compactLayout() ? "px-3" : "px-6"}`}>
        <View
          testID="group-mention-popup"
          role="listbox"
          accessibilityLabel={tr("Mention member", "提及成员")}
          class={`pointer-events-auto overflow-hidden rounded-xl corner-squircle ${chatStage(true)} ${POPUP}`}
          style={glassDuringResize(PLATFORM_GLASS_REGULAR)}
        >
          <Each of={mentionCandidates()} key={(member) => member.personaId}>
            {(memberRef, index) => {
              const member = memberRef();
              const selected = () => mentionIndex() === index();
              return (
                <BaseButton
                  testID={`group-mention-${member.personaId}`}
                  role="option"
                  selected={selected()}
                  accessibilityLabel={`${member.title} @${member.personaId}`}
                  class={`flex-row items-center gap-2 px-3 py-2 ${PRESS} ${FOCUS_RING} selected:bg-accent hover:bg-accent/60`}
                  onPress={() => insertMention(member.personaId)}
                >
                  <PersonaAvatar avatar={() => member.avatar} coat={() => member.coat as never} size={member.avatar ? 22 : 17} framed={Boolean(member.avatar)} />
                  <Text class={`${uiType("sm")} text-foreground`}>{member.title}</Text>
                  <Text class={`${uiType("xs")} text-subtle`}>@{member.personaId}</Text>
                </BaseButton>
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
          onLayout={(e) => {
            const next = Math.round(e.bounds.size.height);
            if (next <= 0 || next === untracked(composerHeight)) return;
            const grew = next > lastComposerHeight;
            lastComposerHeight = next;
            if (grew && untracked(nearBottom)) composerGrowthFollowing = true;
            composerHeight.set(next);
          }}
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
          onFileDrop={(e) => onDroppedFiles(e.uris)}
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
            forceOverlay={() => splitPane || isSplitOpen()}
            allowOverlay={() => currentView().name === "group" || (splitPane && (currentView().name === "chat" || currentView().name === "doc"))}
            closeOnEscape
            escapeBlocked={() => mentionOpen() || respondingMembers().length > 0 || isPaletteOpen() || Boolean(pendingDialog())}
            accessibilityLabel={tr("Group info", "群聊信息")}
            suppressInitialFocus={() => renameFocusTick() > 0}
            onRestoreFocus={() => {
              if (isStageView() || isPaletteOpen() || isCompareOpen() || createSheetOpen() || pendingDialog()) return;
              if (splitPane && !isSplitOpen()) return;
              focusPaneSurface(splitPane ? "split" : "primary");
            }}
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
                visible={renderedMessages().length > 0 && !nearBottom() && (distanceFromEnd() > FOLLOW_THRESHOLD || newMessageCount() > 0)}
                bottom={foot().end}
                waiting={activeGroupSubtasks().some((s) => s.status === "blocked")}
                streaming={respondingEntries().length > 0}
                newCount={newMessageCount()}
                onPress={() => {
                  newMessageCount.set(tailCounter.reset(untracked(renderedMessages)));
                  nearBottom.set(true);
                  scrollEnd(true);
                }}
              />
              <GroupTopChrome
                groupId={props.groupId}
                splitPane={splitPane}
                drawerOpen={drawerOpen}
                expandSidebar={expandSidebar}
                toggleDrawer={toggleDrawer}
              />
              <FindBar
                open={find.open}
                focusTick={find.focusTick}
                top={() => findBarTop(true)}
                query={find.query}
                hasSettledQuery={find.hasSettledQuery}
                activeIndex={find.activeIndex}
                total={find.total}
                onQueryChange={find.setQuery}
                onNext={find.stepNext}
                onPrev={find.stepPrev}
                onClose={() => find.close(true)}
              />
              <PipThrowLayer surface={throwSurface} smsSlotOf={smsSlotOf} />
              {composerLayer}
            </View>
          </RightInspector>
        </View>
      </SurfaceActiveContext.Provider>
    </LayerActive.Provider>
  );
}
