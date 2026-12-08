import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { tr, tf } from "../lib/i18n";
import { ensurePersonalAgent, markGroupReadAction, personalAgents, sendGroupMessageAction, updateGroupAction } from "../store/app";
import { groupById } from "../store/groups";
import { openDaemonSessionTab } from "../store/tabs";
import type { GroupMemberRef } from "./GroupAvatar";
import { GroupAvatar } from "./GroupAvatar";
import { PersonaAvatar } from "./PersonaAvatar";
import { FIELD_SURFACE, FOCUS_RING, PRESS } from "../ui/styles";
import { uiType } from "../ui/typography";

export function GroupChat(props: { groupId: string }) {
  const group = computed(() => groupById(props.groupId));
  const composerText = signal("");
  const mentionQuery = signal<string | undefined>(undefined);
  const sending = signal(false);
  const manageOpen = signal(false);
  const draftMemberIds = signal<string[]>([]);
  const busyMembers = signal(false);
  const memberError = signal<string | undefined>(undefined);

  const agents = computed(() => personalAgents().filter((a): a is typeof a & { personaId: string } => Boolean(a.personaId)));
  const memberAgents = computed(() => {
    const g = group();
    if (!g) return [];
    const agentMap = new Map(agents().map((a) => [a.personaId, a] as const));
    return g.memberPersonaIds.map((id: string) => agentMap.get(id)).filter((a): a is NonNullable<typeof a> => Boolean(a));
  });
  const memberRefs = computed<GroupMemberRef[]>(() => memberAgents().map((a) => ({ personaId: a.personaId, avatar: a.avatar, coat: a.coat })));
  const visibleMessages = computed(() => (group()?.messages ?? []).filter((msg) => {
    const text = msg.text.trim();
    return text.length > 0 && text !== "<pipi-noop/>" && !text.startsWith("[Group:");
  }));

  effect(() => {
    const current = group();
    if (current && current.unreadCount > 0) void markGroupReadAction(props.groupId).catch(() => {});
  });

  const mentionMembers = computed(() => {
    const q = mentionQuery();
    if (q === undefined) return [];
    const lower = q.toLowerCase();
    return memberAgents().filter((a) => a.title.toLowerCase().includes(lower) || a.personaId.includes(lower));
  });

  const openMemberChat = (personaId: string) => {
    void ensurePersonalAgent(personaId).then((daemonId) => {
      if (daemonId) openDaemonSessionTab(daemonId, { newTab: false });
    });
  };

  const handleSend = async () => {
    const text = composerText().trim();
    if (!text || sending()) return;
    sending.set(true);
    const mentions = parseMentions(text, memberAgents());
    try {
      await sendGroupMessageAction(props.groupId, text, mentions.length > 0 ? mentions : undefined);
      composerText.set("");
      mentionQuery.set(undefined);
    } finally {
      sending.set(false);
    }
  };

  const handleComposerInput = (text: string) => {
    composerText.set(text);
    const at = text.lastIndexOf("@");
    if (at >= 0) {
      const tail = text.slice(at + 1);
      if (!/[\n\r]/.test(tail) && tail.length <= 32) mentionQuery.set(tail);
      else mentionQuery.set(undefined);
    } else mentionQuery.set(undefined);
  };

  const insertMention = (personaId: string) => {
    const agent = memberAgents().find((m) => m.personaId === personaId);
    if (!agent) return;
    const text = composerText();
    const at = text.lastIndexOf("@");
    composerText.set(`${at >= 0 ? text.slice(0, at) : text}@${agent.title} `);
    mentionQuery.set(undefined);
  };

  const openManage = () => {
    draftMemberIds.set([...(group()?.memberPersonaIds ?? [])]);
    memberError.set(undefined);
    manageOpen.set(true);
  };

  const toggleDraftMember = (personaId: string) => {
    const current = draftMemberIds();
    draftMemberIds.set(current.includes(personaId) ? current.filter((id) => id !== personaId) : [...current, personaId]);
    memberError.set(undefined);
  };

  const saveMembers = async () => {
    const ids = draftMemberIds();
    if (ids.length < 2 || busyMembers()) return;
    busyMembers.set(true);
    try {
      const ok = await updateGroupAction(props.groupId, { memberPersonaIds: ids });
      if (ok) manageOpen.set(false);
    } catch (error) {
      memberError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busyMembers.set(false);
    }
  };

  if (!group()) {
    return (
      <View class="flex-1 items-center justify-center" testID="group-chat-missing">
        <Text class="text-muted-foreground">{tr("Group not found", "未找到群组")}</Text>
      </View>
    );
  }

  const g = group()!;

  return (
    <View class="flex-1 bg-background" testID="group-chat">
      <View class="flex-row items-center gap-2 px-4 py-2 border-b border-border" testID="group-chat-header">
        <GroupAvatar members={memberRefs()} size={36} testID="group-chat-avatar" />
        <View class="flex-1 min-w-0">
          <Text class="text-sm font-semibold text-foreground truncate">{group()?.name}</Text>
          <Text class="text-xs text-muted-foreground">{tf("{count} members", "{count} 个成员", { count: String(group()?.memberPersonaIds.length ?? 0) })}</Text>
        </View>
        <View
          testID="group-manage-button"
          class={`rounded-lg px-3 py-1.5 cursor-pointer ${PRESS} ${FOCUS_RING} hover:bg-muted`}
          onPress={openManage}
          accessibilityLabel={tr("Manage members", "管理成员")}
        >
          <Text class="text-sm text-muted-foreground">{tr("Manage members", "管理成员")}</Text>
        </View>
      </View>

      <If when={manageOpen()}>
        <View class="border-b border-border px-4 py-3 gap-2 bg-card" testID="group-member-manager">
          <Each of={agents()} key={(agent) => agent.personaId}>
            {(agentRef) => {
              const agent = agentRef();
              const pid = agent.personaId;
              const selected = () => draftMemberIds().includes(pid);
              return (
                <View class="flex-row items-center gap-2">
                  <View
                    testID={`group-member-toggle-${pid}`}
                    class={`flex-1 flex-row items-center gap-2 rounded-lg px-2 py-1.5 cursor-pointer ${PRESS} ${selected() ? "bg-brand-soft" : "hover:bg-muted"}`}
                    onPress={() => toggleDraftMember(pid)}
                    accessibilityLabel={agent.title}
                    accessibilityState={{ selected: selected() }}
                  >
                    <PersonaAvatar avatar={agent.avatar} coat={agent.coat} size={24} framed />
                    <Text class="flex-1 text-sm text-foreground truncate">{agent.title}</Text>
                    <Text class={`text-xs ${selected() ? "text-brand" : "text-muted-foreground"}`}>{selected() ? tr("Added", "已添加") : tr("Add", "添加")}</Text>
                  </View>
                  <View
                    testID={`group-open-persona-${pid}`}
                    class={`rounded-md px-2 py-1 cursor-pointer ${PRESS} ${FOCUS_RING} hover:bg-muted`}
                    onPress={() => openMemberChat(pid)}
                    accessibilityLabel={tf("Message {persona}…", "给 {persona} 发消息…", { persona: agent.title })}
                  >
                    <Text class="text-xs text-muted-foreground">{tr("Chat", "闲聊")}</Text>
                  </View>
                </View>
              );
            }}
          </Each>
          {memberError() ? <Text class="text-sm text-destructive">{memberError()}</Text> : null}
          <View class="flex-row justify-end gap-2">
            <View class={`rounded-lg px-3 py-1.5 ${PRESS}`} onPress={() => manageOpen.set(false)} accessibilityLabel={tr("Cancel", "取消")}>
              <Text class="text-sm text-muted-foreground">{tr("Cancel", "取消")}</Text>
            </View>
            <View
              testID="group-save-members"
              class={`rounded-lg px-3 py-1.5 ${draftMemberIds().length >= 2 && !busyMembers() ? "bg-brand" : "bg-muted"} ${draftMemberIds().length >= 2 && !busyMembers() ? PRESS : ""}`}
              onPress={draftMemberIds().length >= 2 && !busyMembers() ? () => void saveMembers() : undefined}
              accessibilityLabel={tr("Save", "保存")}
            >
              <Text class={`text-sm ${draftMemberIds().length >= 2 && !busyMembers() ? "text-brand-foreground" : "text-muted-foreground"}`}>{tr("Save", "保存")}</Text>
            </View>
          </View>
        </View>
      </If>

      <View class="flex-1 min-h-0" testID="group-chat-timeline">
        <View class="size-full overflow-hidden">
          <View class="gap-2 p-4">
            <Each of={visibleMessages()} key={(msg) => msg.id}>
              {(msgRef) => {
                const msg = msgRef();
                const isUser = msg.role === "user";
                const agent = memberAgents().find((a) => a.personaId === msg.senderPersonaId);
                return (
                  <View testID={`group-message-${msg.id}`} class={`flex-row gap-2 ${isUser ? "flex-row-reverse" : ""}`}>
                    {!isUser ? (
                      <View class="cursor-pointer" onPress={msg.senderPersonaId ? () => openMemberChat(msg.senderPersonaId!) : undefined}>
                        <PersonaAvatar avatar={agent?.avatar} coat={agent?.coat} size={28} framed testID={`group-message-avatar-${msg.senderPersonaId ?? "unknown"}`} />
                      </View>
                    ) : null}
                    <View class={`max-w-[70%] rounded-2xl px-3 py-2 ${isUser ? "bg-brand" : "bg-card border border-border"}`}>
                      {!isUser && msg.senderName ? (
                        <View class="cursor-pointer" onPress={msg.senderPersonaId ? () => openMemberChat(msg.senderPersonaId!) : undefined}>
                          <Text class="text-xs text-muted-foreground mb-0.5">{msg.senderName}</Text>
                        </View>
                      ) : null}
                      <Text class={`text-sm ${isUser ? "text-brand-foreground" : "text-foreground"}`}>{msg.text}</Text>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
      </View>

      <View class="border-t border-border p-3" testID="group-chat-composer">
        {mentionQuery() !== undefined && mentionMembers().length > 0 ? (
          <View class="mb-2 rounded-lg border border-border bg-card p-1 gap-0.5" testID="group-mention-popover">
            <Each of={mentionMembers()} key={(agent) => agent.personaId}>
              {(agentRef) => {
                const agent = agentRef();
                return (
                  <View
                    testID={`group-mention-${agent.personaId}`}
                    class={`flex-row items-center gap-2 rounded-md px-2 py-1.5 cursor-pointer ${PRESS}`}
                    onPress={() => insertMention(agent.personaId)}
                  >
                    <PersonaAvatar avatar={agent.avatar} coat={agent.coat} size={20} framed />
                    <Text class="text-sm text-foreground">{agent.title}</Text>
                  </View>
                );
              }}
            </Each>
          </View>
        ) : null}
        <View class="flex-row items-end gap-2">
          <View class={`relative flex-1 rounded-xl corner-squircle ${FIELD_SURFACE}`}>
            <Input
              testID="group-composer-input"
              multiline
              scrollbar={false}
              value={composerText()}
              onChange={({ value }) => handleComposerInput(value)}
              onSubmit={() => void handleSend()}
              submitBehavior="submit"
              autoCorrect={false}
              autoCapitalize="none"
              accessibilityLabel={tr("Message group", "给群组发消息")}
              class={`min-h-9 max-h-28 w-full rounded-xl px-3 py-2 ${uiType("base")} text-foreground caret-brand`}
            />
            {composerText().length === 0 ? (
              <View class="pointer-events-none absolute left-3 right-3 top-2">
                <Text class={`${uiType("base")} text-subtle`}>{tr("Message group", "给群组发消息")}</Text>
              </View>
            ) : null}
          </View>
          <View
            testID="group-send"
            class={`rounded-xl px-4 py-2 ${composerText().trim() && !sending() ? "bg-brand" : "bg-muted"} ${composerText().trim() && !sending() ? PRESS : ""} ${FOCUS_RING}`}
            onPress={composerText().trim() && !sending() ? () => void handleSend() : undefined}
            accessibilityLabel={tr("Send", "发送")}
          >
            <Text class={`text-sm font-medium ${composerText().trim() && !sending() ? "text-brand-foreground" : "text-muted-foreground"}`}>{tr("Send", "发送")}</Text>
          </View>
        </View>
      </View>
    </View>
  );
}

function parseMentions(text: string, members: ReadonlyArray<{ personaId: string; title: string }>): string[] {
  const mentions: string[] = [];
  for (const member of members) {
    if (text.includes(`@${member.title}`) || text.includes(`@${member.personaId}`)) mentions.push(member.personaId);
  }
  return mentions;
}
