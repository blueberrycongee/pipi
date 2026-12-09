import { computed, platform, safeArea, Scroll, signal, Text, View } from "nsh";
import { ContextMenu } from "nsh/base";
import type { MenuButtonItem } from "nsh/base";
import { relativeTime } from "../lib/format";
import { activeLanguage, tr } from "../lib/i18n";
import { hapticLight, hapticMedium, isAccessibilityTextSize } from "../lib/layout";
import { isCoat } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import type { DaemonSession } from "../pi/daemon";
import { activeHostId, hostLinkState, hostSessionSummaries, linkState, retryConnection } from "../remote/store";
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
import { openCreate } from "../views/create-sheet";
import { personaEntries, type PersonaListEntry } from "../views/PipRow";
import { chooseActionSheet } from "./ActionMenu";
import {
  agentNeedsReader,
  agentSubtitle,
  orderAgents,
  parsePreviewMarkdown,
  plainPreviewText,
  type AgentRowSummary,
  type PreviewMarkdownSpan,
} from "./home-rows";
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
  return personaEntries().filter((entry) => !entry.groupId).map((entry) => {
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
      ownStatus === "interrupted";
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
        failed: summary.status === "failed",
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

function previewSpanClass(span: PreviewMarkdownSpan): string | undefined {
  const cls = [
    span.bold ? "font-semibold text-foreground/90" : "",
    span.italic ? "italic" : "",
    span.code ? "font-mono text-foreground/85" : "",
    span.strike ? "line-through" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return cls || undefined;
}

/** A Super Agent's row: a 52pt avatar and exactly two lines — its name, and what it is doing now. */
function SuperAgentRow(props: { row: () => AgentRow; last: () => boolean }) {
  const row = () => props.row();
  const subtitle = () => agentSubtitle(row(), { multiHost: hostItems().length >= 2 });
  const subtitleInfo = (): { line: ReturnType<typeof agentSubtitle>; spans?: PreviewMarkdownSpan[]; plain: string } => {
    const line = subtitle();
    if (line.emphasis !== "muted") return { line, plain: line.text };
    const body = line.previewText ?? line.text;
    const spans = parsePreviewMarkdown(body);
    if (line.hostSuffix) spans.push({ text: line.hostSuffix });
    return { line, spans, plain: `${plainPreviewText(body)}${line.hostSuffix ?? ""}` };
  };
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
      accessibilityLabel={`${row().title}, ${subtitleInfo().plain}`}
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
      class={`flex-row min-h-[76px] items-center gap-3 py-3 pl-4 transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${FOCUS_RING} active:bg-foreground/5`}
    >
      <View
        class={`size-[52px] shrink-0 items-center justify-center overflow-hidden rounded-full ${row().avatar ? "border-[0.5px] border-foreground/10" : "bg-secondary/80"} ${row().offline ? "opacity-55" : ""}`}
      >
        <If
          when={row().remote}
          else={
            <PersonaAvatar
              avatar={() => row().avatar}
              coat={() => row().coat}
              size={row().avatar ? 52 : 40}
              mood={atWork() ? "work" : "idle"}
              still={!atWork()}
            />
          }
        >
          <Pip size={40} coat={row().coat} mood={atWork() ? "work" : "idle"} still />
        </If>
      </View>
      <View
        class={`min-w-0 flex-1 self-stretch justify-center gap-1 pr-4 ${props.last() ? "" : "border-b-[0.5px] border-hairline"}`}
      >
        <View class={isAccessibilityTextSize() ? "gap-0.5" : "flex-row items-baseline gap-2"}>
          <Text class={`min-w-0 flex-1 ${isAccessibilityTextSize() ? "line-clamp-3" : "line-clamp-2"} text-[17px] leading-[22px] font-semibold text-foreground`}>
            {row().title}
          </Text>
          <If when={row().time > 0}>
            <Text class="shrink-0 text-[14px] tabular-nums text-subtle">{relativeTime(row().time, Date.now(), activeLanguage())}</Text>
          </If>
        </View>
        <View class="flex-row items-center gap-2">
          <Text class={`min-w-0 flex-1 line-clamp-2 text-[15px] leading-[20px] ${words()}`}>
            {(() => {
              const info = subtitleInfo();
              if (!info.spans) return info.line.text;
              return info.spans.map((span) => <Text class={previewSpanClass(span)}>{span.text}</Text>);
            })()}
          </Text>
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
  const compactTitle = signal(false);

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
        onScroll={(event) => compactTitle.set(event.offset.y > 48)}
      >
        <View class="px-5 pb-2.5 pt-1">
          <Text class="text-[34px] font-bold leading-[41px] tracking-tight text-foreground" maxFontSizeMultiplier={1.35} role="header">
            {tr("pipi", "pipi")}
          </Text>
          <LinkStateLine />
        </View>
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
                    onPress={() => openCreate()}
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
        compact={compactTitle()}
        trailing={
          <View class="flex-row items-center gap-2.5">
            <GlassButton
              testID="home-settings"
              icon="gear"
              label={tr("Settings", "设置")}
              style={{ width: 40, height: 40 }}
              onPress={() => {
                hapticLight();
                props.onOpenSettings();
              }}
            />
            <GlassButton
              testID="home-persona-add"
              icon="plus"
              label={tr("New Super Agent", "新建 Super Agent")}
              style={{ width: 40, height: 40 }}
              onPress={() => openCreate()}
            />
          </View>
        }
      />
    </View>
  );
}
