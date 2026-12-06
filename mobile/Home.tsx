import { computed, platform, safeArea, Scroll, Text, untracked, View } from "nsh";
import { ContextMenu } from "nsh/base";
import type { MenuButtonItem } from "nsh/base";
import { relativeTime } from "../lib/format";
import { activeLanguage, tf, tr } from "../lib/i18n";
import { hapticLight, hapticMedium, isAccessibilityTextSize } from "../lib/layout";
import { isCoat } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import type { DaemonSession } from "../pi/daemon";
import { activeHostId, globalAttentionItems, hostLinkState, hostSessionSummaries, linkState, retryConnection } from "../remote/store";
import {
  childSessionsOfDaemon,
  currentDaemonId,
  daemonSessionOfId,
  daemonStatusOf,
  daemonUnreadCountOf,
  ensurePersonalAgent,
  isRunning,
  personaCoatOf,
  personalAgents,
  sidecarPhase,
} from "../store/app";
import { openPersonaNotes } from "../store/persona-notes";
import { openDaemonSessionTab } from "../store/tabs";
import { GlassButton } from "../ui/Glass";
import { Icon } from "../ui/Icon";
import { FOCUS_RING } from "../ui/styles";
import { confirmDeletePersonalAgent } from "../views/PersonaDelete";
import { PersonaAvatar } from "../views/PersonaAvatar";
import { openPersonaCreate } from "../views/PersonaCreateDialog";
import { personaEntries, type PersonaListEntry } from "../views/PipRow";
import { chooseActionSheet } from "./ActionMenu";
import { agentKind, agentNeedsReader, agentSubtitle, orderAgents, type AgentRowSummary } from "./home-rows";
import { hostItems } from "./hosts";
import { linkStateText, BigButton } from "./kit";
import { openConversation, openOnHost } from "./nav";
import { CountBadge, RootHeader, rootHeaderHeight } from "./shell";

/** One Super Agent on the list: its standing, its one quiet line, and the press that opens it. */
interface AgentRow extends AgentRowSummary {
  /** The local persona session and its avatar; absent for one that lives on another computer. */
  id?: string;
  /** The computer it lives on, for a Super Agent that is not this one's own. */
  hostId?: string;
  avatar?: string;
  coat?: ReturnType<typeof personaCoatOf>;
  open: () => void;
  persona?: PersonaListEntry;
}

const unreadOf = (session: DaemonSession | undefined) =>
  !session ? 0 : typeof session.unreadCount === "number" && session.unreadCount > 0 ? Math.floor(session.unreadCount) : session.unread ? 1 : 0;

/** The persona description it was made with, as the quiet line for a Super Agent at rest. */
function descriptionOf(entry: PersonaListEntry, own: DaemonSession | undefined): string | undefined {
  const written = own?.description?.trim();
  if (written) return written;
  const persona = personalAgents().find((agent) => (agent.personaId ?? "default") === entry.personaId);
  return persona?.description?.trim() || undefined;
}

/** The Super Agents of the computer in hand, with what their own background sessions are doing folded in. */
const localRows = computed<AgentRow[]>(() => {
  return personaEntries().map((entry) => {
    const own = entry.id ? daemonSessionOfId(entry.id) : undefined;
    const ownStatus = entry.id ? daemonStatusOf(entry.id) : undefined;
    const ownUnread = entry.id ? daemonUnreadCountOf(entry.id) : 0;
    const children = entry.id ? childSessionsOfDaemon(entry.id) : [];
    const open = entry.id !== undefined && entry.id === currentDaemonId();
    const running = open && isRunning();
    const unread = Math.max(unreadOf(own), ownUnread) + children.reduce((sum, child) => sum + unreadOf(child), 0);
    const blocked = own?.status === "blocked" || ownStatus === "blocked" || children.some((child) => child.status === "blocked");
    const failed =
      own?.status === "failed" ||
      own?.status === "interrupted" ||
      ownStatus === "failed" ||
      ownStatus === "interrupted" ||
      children.some((child) => child.status === "failed" || child.status === "interrupted");
    const working =
      running ||
      own?.status === "working" ||
      ownStatus === "working" ||
      children.some((child) => child.status === "working" || child.starting === true);
    return {
      key: `persona:${entry.personaId}`,
      title: entry.title.trim() || "Pip",
      personaId: entry.personaId,
      id: entry.id,
      avatar: entry.avatar,
      coat: personaCoatOf(entry),
      remote: false,
      offline: false,
      blocked,
      failed,
      working,
      unread,
      workingSubtasks: children.filter((child) => child.status === "working").length,
      time: own?.lastActive || own?.createdAt || 0,
      preview: own?.lastPreview?.trim() || descriptionOf(entry, own),
      open: () => {
        void (async () => {
          const id = await ensurePersonalAgent(entry.personaId);
          if (!id) return;
          openDaemonSessionTab(id);
          openConversation();
        })();
      },
      persona: entry,
    };
  });
});

/** The Super Agents of the other computers: what each one reported, never any of its content. */
const remoteRows = computed<AgentRow[]>(() => {
  const active = activeHostId();
  const out: AgentRow[] = [];
  for (const host of hostItems()) {
    if (host.id === active) continue;
    const summaries = hostSessionSummaries(host.id);
    for (const summary of summaries) {
      if (summary.persona !== true) continue;
      const children = summaries.filter((entry) => entry.parentId === summary.sessionId);
      const blockedSubtasks = summary.blockedSubtasks ?? children.filter((child) => child.status === "blocked").length;
      const failedSubtasks = summary.failedSubtasks ?? children.filter((child) => child.status === "failed").length;
      const activeSubtasks = summary.activeSubtasks ?? children.filter((child) => child.status === "working").length;
      const unread =
        summary.totalUnread ?? summary.unreadCount + children.reduce((sum, child) => sum + child.unreadCount, 0);
      out.push({
        key: `host:${host.id}:${summary.sessionId}`,
        title: summary.title.trim() || "Pip",
        personaId: summary.personaId,
        hostId: host.id,
        coat: isCoat(summary.coat) ? summary.coat : undefined,
        remote: true,
        hostName: host.name,
        offline: hostLinkState(host.id).name !== "online" && host.online !== true,
        blocked: summary.status === "blocked" || blockedSubtasks > 0,
        failed: summary.status === "failed" || failedSubtasks > 0,
        working: summary.status === "working" || activeSubtasks > 0,
        unread,
        workingSubtasks: activeSubtasks,
        time: summary.lastActive,
        preview: summary.lastPreview?.trim() || summary.pendingPromptSummary?.trim() || summary.description?.trim(),
        open: () => void openOnHost(host.id, summary.sessionId),
      });
    }
  }
  return out;
});

/** Long press on a Super Agent: its memory and settings, and — for one of the reader's own — the way to delete it. */
function personaActions(entry?: PersonaListEntry): MenuButtonItem[] {
  return [
    { label: tr("Memory & Persona", "记忆与设定"), id: "notes", icon: "book" },
    ...(entry && entry.personaId !== "default" && entry.id
      ? [{ label: tr("Delete Super Agent…", "删除 Super Agent…"), id: "delete", icon: "trash", destructive: true }]
      : []),
  ];
}

function selectPersonaAction(entry: PersonaListEntry, action: string | undefined) {
  const { personaId, id, title } = entry;
  if (action === "notes") {
    openPersonaNotes({ personaId, ...(id ? { sessionId: id } : {}), title });
  } else if (action === "delete" && personaId !== "default" && id) {
    void confirmDeletePersonalAgent(id, title);
  }
}

/** A Super Agent's row: a 52pt avatar and exactly two lines — its name, and what it is doing now. */
function SuperAgentRow(props: { row: () => AgentRow; last: () => boolean }) {
  const row = () => props.row();
  const subtitle = () => agentSubtitle(row(), { multiHost: hostItems().length >= 2 });
  const words = () =>
    subtitle().emphasis === "warning"
      ? "text-warning font-medium"
      : subtitle().emphasis === "destructive"
        ? "text-destructive font-medium"
        : subtitle().emphasis === "working"
          ? "text-brand-text font-medium"
          : subtitle().emphasis === "subtle"
            ? "text-subtle"
            : "text-muted-foreground";
  const badgeTone = () => (row().blocked ? "warning" : row().failed ? "destructive" : "brand");
  const atWork = () => row().blocked || row().working;
  const trigger = (
    <View
      testID={`home-agent-${row().remote ? `remote-${row().hostId ?? row().key}` : (row().personaId ?? row().key)}`.replace(/[^a-zA-Z0-9_-]/g, "-")}
      role="button"
      accessibilityLabel={`${row().title}, ${subtitle().text}`}
      onPress={() => {
        hapticLight();
        row().open();
      }}
      onLongPress={
        platform.os !== "ios" && row().persona
          ? async () => {
              const entry = row().persona;
              if (!entry) return;
              hapticMedium();
              selectPersonaAction(entry, await chooseActionSheet(entry.title, personaActions(entry)));
            }
          : undefined
      }
      class={`flex-row items-center gap-3.5 pl-4 transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${FOCUS_RING} active:bg-foreground/5`}
    >
      <View
        class={`size-[52px] shrink-0 items-center justify-center overflow-hidden rounded-full ${row().remote ? "bg-secondary" : "bg-brand-soft"} ${row().offline ? "opacity-55" : ""}`}
      >
        <If
          when={row().remote}
          else={
            <PersonaAvatar
              avatar={() => row().avatar}
              coat={() => row().coat}
              size={36}
              mood={atWork() ? "work" : "idle"}
              still={!atWork()}
            />
          }
        >
          <Pip size={30} coat={row().coat} mood={atWork() ? "work" : "idle"} still />
        </If>
      </View>
      <View
        class={`min-h-[72px] min-w-0 flex-1 justify-center gap-1 py-3 pr-4 ${props.last() ? "" : "border-b-[0.5px] border-hairline"}`}
      >
        <View class={isAccessibilityTextSize() ? "gap-0.5" : "flex-row items-baseline gap-2"}>
          <Text class={`min-w-0 flex-1 ${isAccessibilityTextSize() ? "line-clamp-3" : "line-clamp-2"} text-[16px] font-semibold text-foreground`}>
            {row().title}
          </Text>
          <If when={row().time > 0}>
            <Text class="shrink-0 text-xs tabular-nums text-subtle">{relativeTime(row().time, Date.now(), activeLanguage())}</Text>
          </If>
        </View>
        <View class="flex-row items-center gap-2">
          <Text class={`min-w-0 flex-1 line-clamp-2 text-sm ${words()}`}>{subtitle().text}</Text>
          <If when={row().unread > 0}>
            <CountBadge count={row().unread} tone={badgeTone()} />
          </If>
          <If when={row().unread === 0 && agentNeedsReader(row())}>
            <Icon name={row().blocked ? "clock" : "alert"} size={14} tone={row().blocked ? "warning" : "destructive"} />
          </If>
        </View>
      </View>
    </View>
  );
  if (platform.os !== "ios" || !row().persona) return trigger;
  return (
    <ContextMenu
      title={row().persona?.title}
      items={personaActions(row().persona)}
      trigger={trigger}
      onSelect={({ id }) => {
        const entry = row().persona;
        if (entry) selectPersonaAction(entry, id);
      }}
    />
  );
}

/** The quiet line under the page's name while the computer is away; a press hurries the next try along. */
function LinkStateLine() {
  const away = () => linkState().name !== "online";
  return (
    <If when={away()}>
      <View
        testID="home-link-state"
        role="button"
        accessibilityLabel={tr("Reconnecting — tap to retry", "正在重新连接 — 轻点重试")}
        hitSlop={{ top: 6, bottom: 12, left: 8, right: 24 }}
        onPress={() => {
          hapticLight();
          retryConnection();
        }}
        class="self-start active:opacity-60"
      >
        <Text maxFontSizeMultiplier={1.5} class="min-w-0 line-clamp-1 text-xs text-muted-foreground">
          {linkStateText(linkState())}
        </Text>
      </View>
    </If>
  );
}

/**
 * The phone's one root page: every Super Agent of every computer, one press
 * from its conversation. Nothing under them: a Super Agent's own background
 * work is folded into its row, and what waits on the reader comes first.
 */
export function Home(props: { onOpenSettings: () => void }) {
  const rows = computed(() => orderAgents([...localRows(), ...remoteRows()]));
  const ready = () => sidecarPhase().name === "ready";
  const blockedRows = () => rows().filter((row) => agentKind(row) === "blocked");
  /**
   * What another computer reports as waiting and no Super Agent row already
   * holds: a coding session that is not a Super Agent is actionable through the
   * banner too, while a Super Agent's own wait is its row and never counted twice.
   */
  const otherBlocked = () => globalAttentionItems("blocked").filter((item) => !item.persona);
  const waiting = () => blockedRows().length + otherBlocked().length;
  const waitingName = () => {
    const row = blockedRows()[0];
    if (row) return row.title;
    const item = otherBlocked()[0];
    return item?.title?.trim() ?? "";
  };
  const waitingText = () =>
    waiting() === 1
      ? tf("{name} needs your confirmation", "「{name}」等你确认", { name: waitingName() })
      : tf("{count} items need your confirmation", "{count} 项操作等你确认", { count: waiting() });
  const openWaiting = () => {
    hapticLight();
    const row = untracked(blockedRows)[0];
    if (row) {
      row.open();
      return;
    }
    const item = untracked(otherBlocked)[0];
    if (item?.sessionId) void openOnHost(item.hostId, item.sessionId);
  };

  return (
    <View testID="mobile-home" class="relative flex-1 bg-background">
      <Scroll
        class="flex-1"
        contentStyle={{
          paddingTop: rootHeaderHeight(),
          paddingBottom: Math.max(safeArea().bottom, 20) + 12,
          paddingLeft: safeArea().left,
          paddingRight: safeArea().right,
        }}
        keyboardShouldPersistTaps="handled"
      >
        <If when={waiting() > 0}>
          <View class="px-4 pt-3 pb-1">
            <View
              testID="home-waiting"
              role="button"
              accessibilityLabel={waitingText()}
              onPress={openWaiting}
              class={`min-h-12 flex-row items-center gap-3 rounded-2xl corner-squircle bg-warning/10 px-4 py-3 ${FOCUS_RING} active:opacity-80`}
            >
              <Icon name="clock" size={16} tone="warning" />
              <Text class="min-w-0 flex-1 line-clamp-2 text-sm font-medium text-foreground">{waitingText()}</Text>
              <Icon name="chevronRight" size={14} tone="muted-foreground" />
            </View>
          </View>
        </If>

        <If
          when={rows().length > 0}
          else={
            <If when={ready()}>
              <View testID="home-empty" class="items-center gap-4 px-10 pb-6 pt-16">
                <Pip size={64} mood="idle" still />
                <Text class="text-center text-sm leading-relaxed text-muted-foreground">
                  {tr("Your Super Agents live here.", "你的 Super Agent 都在这里。")}
                </Text>
                <View class="w-full max-w-72">
                  <BigButton
                    testID="home-create-agent"
                    label={tr("Create a Super Agent", "新建 Super Agent")}
                    onPress={openPersonaCreate}
                  />
                </View>
              </View>
            </If>
          }
        >
          <View testID="home-list">
            <Each of={rows()} key={(row) => row.key}>
              {(row, index) => <SuperAgentRow row={row} last={() => index() === rows().length - 1} />}
            </Each>
          </View>
        </If>
      </Scroll>

      <RootHeader
        floating
        testID="home-header"
        title={tr("pipi", "pipi")}
        subtitle={<LinkStateLine />}
        trailing={
          <View class="flex-row items-center gap-2">
            <GlassButton
              testID="home-persona-add"
              icon="plus"
              size="sm"
              label={tr("New Super Agent", "新建 Super Agent")}
              onPress={openPersonaCreate}
            />
            <GlassButton
              testID="home-settings"
              icon="gear"
              size="sm"
              label={tr("Settings", "设置")}
              onPress={() => {
                hapticLight();
                props.onOpenSettings();
              }}
            />
          </View>
        }
      />
    </View>
  );
}
