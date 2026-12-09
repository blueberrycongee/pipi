import { computed, effect, platform, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { tf, tr } from "../lib/i18n";
import { chatStage } from "../lib/layout";
import type { FileAttachment } from "../lib/media";
import { currentView, ensurePersonalAgent, markGroupReadAction, personalAgents, sendGroupMessageAction, updateGroupAction } from "../store/app";
import { backend } from "../store/backend";
import { groupById } from "../store/groups";
import { setSidebarOpen, sidebarOpen } from "../store/prefs";
import { closeSplit, focusedPane, isSplitOpen, splitTarget } from "../store/split";
import { openDaemonSessionTab } from "../store/tabs";
import { Icon } from "../ui/Icon";
import { FIELD_SURFACE, FOCUS_RING, PRESS, PRESS_SCALE } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { Composer, type ComposerStore } from "./Composer";
import type { GroupMemberRef } from "./GroupAvatar";
import { GroupAvatar } from "./GroupAvatar";
import { confirmDeleteGroup } from "./GroupDelete";
import { PersonaAvatar } from "./PersonaAvatar";

export function GroupChat(props: { groupId: string; pane?: "primary" | "split" }) {
  const pane = props.pane ?? "primary";
  const isSplit = pane === "split";
  const group = computed(() => groupById(props.groupId));
  const composerText = signal("");
  const composerFiles = signal<FileAttachment[]>([]);
  const focusTick = signal(0);
  const mentionQuery = signal<string | undefined>(undefined);
  const sending = signal(false);
  const drawerOpen = signal(false);
  const addPickerOpen = signal(false);
  const removeMode = signal(false);
  const draftName = signal("");
  const busyMembers = signal(false);
  const memberError = signal<string | undefined>(undefined);

  // Reset transient drawer/composer state when switching between groups.
  let lastGroupId = untracked(() => props.groupId);
  effect(() => {
    const id = props.groupId;
    if (id !== lastGroupId) {
      lastGroupId = id;
      drawerOpen.set(false);
      addPickerOpen.set(false);
      removeMode.set(false);
      composerText.set("");
      composerFiles.set([]);
      mentionQuery.set(undefined);
      memberError.set(undefined);
    }
  });

  // Keep draftName in sync when the group name updates externally.
  effect(() => {
    const name = group()?.name ?? "";
    if (!drawerOpen()) draftName.set(name);
  });

  const agents = computed(() =>
    personalAgents().map((a) => ({
      ...a,
      personaId: a.personaId ?? "default",
    })),
  );
  const memberAgents = computed(() => {
    const g = group();
    if (!g) return [];
    const agentMap = new Map(agents().map((a) => [a.personaId, a] as const));
    return g.memberPersonaIds.map((id: string) => agentMap.get(id)).filter((a): a is NonNullable<typeof a> => Boolean(a));
  });
  const addableAgents = computed(() => {
    const currentIds = new Set(group()?.memberPersonaIds ?? []);
    return agents().filter((a) => !currentIds.has(a.personaId));
  });
  const memberRefs = computed<GroupMemberRef[]>(() =>
    memberAgents().map((a) => ({ personaId: a.personaId, avatar: a.avatar, coat: a.coat })),
  );
  const visibleMessages = computed(() =>
    (group()?.messages ?? []).filter((msg) => {
      const text = msg.text.trim();
      return text.length > 0 && text !== "<pipi-noop/>" && !text.startsWith("[Group:");
    }),
  );

  effect(() => {
    const current = group();
    if (current && current.unreadCount > 0) void markGroupReadAction(props.groupId).catch(() => {});
  });

  // Exit remove mode automatically once down to 2 members.
  effect(() => {
    if ((group()?.memberPersonaIds.length ?? 0) <= 2 && removeMode()) {
      removeMode.set(false);
    }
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
    const files = composerFiles();
    if ((!text && files.length === 0) || sending()) return;
    sending.set(true);
    const mentions = parseMentions(text, memberAgents());
    const attachmentPaths = files.map((f) => f.path).filter(Boolean);
    try {
      await sendGroupMessageAction(
        props.groupId,
        text,
        mentions.length > 0 ? mentions : undefined,
        attachmentPaths.length > 0 ? attachmentPaths : undefined,
      );
      composerText.set("");
      composerFiles.set([]);
      mentionQuery.set(undefined);
    } finally {
      sending.set(false);
    }
  };

  const attachLocalPath = async (filePath: string): Promise<boolean> => {
    const clean = filePath.trim();
    if (!clean) return false;
    const name = clean.split(/[\\/]/).pop() || clean;
    composerFiles.update((prev) => (prev.some((f) => f.path === clean) ? prev : [...prev, { path: clean, name, kind: "file" }]));
    return true;
  };

  const pickFile = async () => {
    const pick = backend().pickFile;
    if (!pick) return;
    try {
      const picked = await pick(tr("Attach file", "添加文件"));
      if (picked) await attachLocalPath(picked);
    } catch {}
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
    focusTick.update((n) => n + 1);
  };

  const composerStore: ComposerStore = {
    isActive: () => {
      if (isSplit) {
        const target = splitTarget();
        return target?.kind === "group" && target.groupId === props.groupId;
      }
      return currentView().name === "group" && (currentView() as any).groupId === props.groupId;
    },
    isFocused: () => {
      const active = isSplit
        ? splitTarget()?.kind === "group" && (splitTarget() as any).groupId === props.groupId
        : currentView().name === "group" && (currentView() as any).groupId === props.groupId;
      return active && (!isSplitOpen() || focusedPane() === pane);
    },
    draft: composerText,
    setDraft: handleComposerInput,
    attachments: () => [],
    addAttachment: () => undefined,
    removeAttachment: () => undefined,
    files: composerFiles,
    attachLocalPath,
    removeFileAttachment: (path) => composerFiles.update((prev) => prev.filter((f) => f.path !== path)),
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
    working: () => false,
    agentName: () => group()?.name ?? "",
    personaName: () => group()?.name,
    placeholder: () => tr("Message group", "给群组发消息"),
    disableDocMention: true,
    slashCommands: () => [],
    pendingDialog: () => undefined,
    answerDialog: () => undefined,
    renderPermissionPicker: () => null,
    send: handleSend,
    stop: async () => undefined,
    inputTestID: "group-composer-input",
    inputLabel: tr("Message group", "给群组发消息"),
    sendTestID: "group-send",
    autoFocus: true,
  };

  const toggleDrawer = () => {
    if (drawerOpen()) {
      drawerOpen.set(false);
      addPickerOpen.set(false);
      removeMode.set(false);
      return;
    }
    draftName.set(group()?.name ?? "");
    addPickerOpen.set(false);
    removeMode.set(false);
    memberError.set(undefined);
    drawerOpen.set(true);
  };

  const addMember = async (personaId: string) => {
    const current = group();
    if (!current || busyMembers() || current.memberPersonaIds.includes(personaId)) return;
    busyMembers.set(true);
    memberError.set(undefined);
    try {
      await updateGroupAction(current.id, { memberPersonaIds: [...current.memberPersonaIds, personaId] });
      if (addableAgents().length === 0) addPickerOpen.set(false);
    } catch (error) {
      memberError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busyMembers.set(false);
    }
  };

  const removeMember = async (personaId: string) => {
    const current = group();
    if (!current || busyMembers() || current.memberPersonaIds.length <= 2) return;
    const next = current.memberPersonaIds.filter((id) => id !== personaId);
    if (next.length < 2) return;
    busyMembers.set(true);
    memberError.set(undefined);
    try {
      await updateGroupAction(current.id, { memberPersonaIds: next });
    } catch (error) {
      memberError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busyMembers.set(false);
    }
  };

  const nameDirty = () => {
    const trimmed = draftName().trim();
    return trimmed.length > 0 && trimmed !== (group()?.name ?? "");
  };

  const saveName = async () => {
    const current = group();
    const trimmed = draftName().trim();
    if (!current || !trimmed || trimmed === current.name || busyMembers()) return;
    busyMembers.set(true);
    memberError.set(undefined);
    try {
      await updateGroupAction(current.id, { name: trimmed });
    } catch (error) {
      memberError.set(error instanceof Error ? error.message : String(error));
    } finally {
      busyMembers.set(false);
    }
  };

  const disbandGroup = async () => {
    const current = group();
    if (!current || busyMembers()) return;
    busyMembers.set(true);
    try {
      const deleted = await confirmDeleteGroup(current.id, current.name);
      if (deleted) drawerOpen.set(false);
    } finally {
      busyMembers.set(false);
    }
  };

  const headerLeadingPad = () => (!isSplit && platform.os === "macos" && !sidebarOpen() ? "pl-20 pr-4" : "px-5");
  const headerTitle = () => {
    const g = group();
    if (!g) return "";
    return `${g.name} (${g.memberPersonaIds.length})`;
  };

  return (
    <If
      when={Boolean(group())}
      else={
        <View class="flex-1 items-center justify-center bg-background" testID="group-chat-missing">
          <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Group not found", "未找到群组")}</Text>
        </View>
      }
    >
      <View class="flex-1 flex-row bg-background" testID="group-chat">
        <View class="min-w-0 flex-1">
          <View
            desktop={{ windowDrag: true }}
            class={`h-[52px] shrink-0 flex-row items-center gap-2.5 border-b-[0.5px] border-hairline ${headerLeadingPad()}`}
            testID="group-chat-header"
          >
            <If when={!isSplit && !sidebarOpen()}>
              <View desktop={{ windowDrag: false }} class="shrink-0">
                <BaseButton
                  testID="group-sidebar-open"
                  onPress={() => setSidebarOpen(true)}
                  accessibilityLabel={tr("Show sidebar", "显示侧边栏")}
                  class={`size-8 items-center justify-center rounded-full ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="sidebar" size={16} tone="muted-foreground" />
                </BaseButton>
              </View>
            </If>
            <View class="shrink-0">
              <GroupAvatar members={memberRefs()} size={28} testID="group-chat-avatar" />
            </View>
            <Text class={`min-w-0 flex-1 truncate ${uiType("base")} font-semibold text-foreground`}>
              {headerTitle()}
            </Text>
            <View desktop={{ windowDrag: false }} class="shrink-0 flex-row items-center gap-1">
              <BaseButton
                testID="group-manage-button"
                onPress={toggleDrawer}
                accessibilityLabel={tr("Group info", "群聊信息")}
                class={`size-8 items-center justify-center rounded-full ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${drawerOpen() ? "bg-accent" : "hover:bg-accent"}`}
              >
                <Icon name="info" size={16} tone={drawerOpen() ? "brand-text" : "muted-foreground"} />
              </BaseButton>
              <If when={isSplit}>
                <BaseButton
                  testID="group-split-close"
                  onPress={closeSplit}
                  accessibilityLabel={tr("Close split", "关闭分屏")}
                  class={`size-8 items-center justify-center rounded-full ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="x" size={16} tone="muted-foreground" />
                </BaseButton>
              </If>
            </View>
          </View>

          <Scroll class="min-h-0 flex-1" testID="group-chat-timeline" contentClass="grow px-5 py-5">
            <If when={visibleMessages().length > 0}>
              <View class="mx-auto w-full max-w-[740px] gap-2.5">
                <Each of={visibleMessages()} key={(msg) => msg.id}>
                  {(msgRef) => {
                    const msg = msgRef();
                    const isUser = msg.role === "user";
                    const agent = memberAgents().find((a) => a.personaId === msg.senderPersonaId);
                    return (
                      <View testID={`group-message-${msg.id}`} class={`flex-row items-end gap-2 ${isUser ? "flex-row-reverse" : ""}`}>
                        {!isUser ? (
                          <BaseButton
                            onPress={msg.senderPersonaId ? () => openMemberChat(msg.senderPersonaId!) : undefined}
                            class={`shrink-0 overflow-hidden rounded-full ${PRESS}`}
                          >
                            <PersonaAvatar
                              avatar={agent?.avatar}
                              coat={agent?.coat}
                              size={28}
                              framed
                              testID={`group-message-avatar-${msg.senderPersonaId ?? "unknown"}`}
                            />
                          </BaseButton>
                        ) : null}
                        <View class={`max-w-[72%] gap-0.5 ${isUser ? "items-end" : "items-start"}`}>
                          {!isUser && msg.senderName ? (
                            <BaseButton
                              onPress={msg.senderPersonaId ? () => openMemberChat(msg.senderPersonaId!) : undefined}
                              class={`px-1 ${PRESS}`}
                            >
                              <Text class={`${uiType("xs")} text-muted-foreground`}>{msg.senderName}</Text>
                            </BaseButton>
                          ) : null}
                          <View class={`rounded-[18px] px-3.5 py-2 ${isUser ? "bg-brand" : "border-[0.5px] border-hairline bg-card"}`}>
                            <Text class={`${uiType("base")} leading-[20px] ${isUser ? "text-brand-foreground" : "text-foreground"}`}>
                              {msg.text}
                            </Text>
                          </View>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
          </Scroll>

          <View class="shrink-0" testID="group-chat-composer">
            <If when={mentionQuery() !== undefined && mentionMembers().length > 0}>
              <View class="px-6">
                <View
                  class={`${chatStage(true)} mb-2 gap-0.5 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card p-1`}
                  testID="group-mention-popover"
                >
                  <Each of={mentionMembers()} key={(agent) => agent.personaId}>
                    {(agentRef) => {
                      const agent = agentRef();
                      return (
                        <BaseButton
                          testID={`group-mention-${agent.personaId}`}
                          class={`flex-row items-center gap-2 rounded-lg px-2 py-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                          onPress={() => insertMention(agent.personaId)}
                        >
                          <View class="size-5 shrink-0 overflow-hidden rounded-full">
                            <PersonaAvatar avatar={agent.avatar} coat={agent.coat} size={20} still />
                          </View>
                          <Text class={`shrink-0 ${uiType("sm")} font-medium text-foreground`}>{agent.title}</Text>
                        </BaseButton>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </If>
            <Composer store={composerStore} personaName={() => group()?.name} />
          </View>
        </View>

        <If when={drawerOpen()}>
          <View
            testID="group-member-manager"
            class="w-[268px] shrink-0 flex-col border-l-[0.5px] border-hairline bg-sidebar/55"
          >
            <View desktop={{ windowDrag: true }} class="h-[52px] shrink-0 flex-row items-center justify-between px-4">
              <Text class={`${uiType("sm")} font-semibold text-foreground`}>{tr("Group info", "群聊信息")}</Text>
              <View desktop={{ windowDrag: false }}>
                <BaseButton
                  testID="group-drawer-close"
                  onPress={toggleDrawer}
                  accessibilityLabel={tr("Close", "关闭")}
                  class={`size-6 items-center justify-center rounded-md ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="x" size={12} tone="muted-foreground" />
                </BaseButton>
              </View>
            </View>

            <Scroll class="min-h-0 flex-1" contentClass="gap-5 px-4 pb-5 pt-1">
              <View class="gap-2.5">
                <View class="flex-row flex-wrap gap-x-2 gap-y-3">
                  <Each of={memberAgents()} key={(agent) => agent.personaId}>
                    {(agentRef) => {
                      const agent = agentRef();
                      const pid = agent.personaId;
                      return (
                        <View class="relative w-[52px] items-center gap-1">
                          <BaseButton
                            testID={`group-open-persona-${pid}`}
                            onPress={() => {
                              if (removeMode()) void removeMember(pid);
                              else openMemberChat(pid);
                            }}
                            accessibilityLabel={
                              removeMode()
                                ? tf("Remove {persona}", "移除 {persona}", { persona: agent.title })
                                : tf("Message {persona}…", "给 {persona} 发消息…", { persona: agent.title })
                            }
                            class={`size-10 items-center justify-center overflow-hidden rounded-full bg-sunken ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
                          >
                            <PersonaAvatar avatar={agent.avatar} coat={agent.coat} size={40} still />
                          </BaseButton>
                          <If when={removeMode()}>
                            <BaseButton
                              testID={`group-member-remove-${pid}`}
                              disabled={busyMembers()}
                              onPress={() => void removeMember(pid)}
                              accessibilityLabel={tf("Remove {persona}", "移除 {persona}", { persona: agent.title })}
                              class={`absolute right-0.5 top-0 size-4 items-center justify-center rounded-full bg-destructive ${PRESS} disabled:opacity-40`}
                            >
                              <Icon name="x" size={9} tone="brand-foreground" />
                            </BaseButton>
                          </If>
                          <Text class={`w-full truncate text-center ${uiType("2xs")} text-muted-foreground`}>{agent.title}</Text>
                        </View>
                      );
                    }}
                  </Each>

                  <If when={addableAgents().length > 0}>
                    <View class="w-[52px] items-center gap-1">
                      <BaseButton
                        testID="group-add-member-button"
                        onPress={() => {
                          removeMode.set(false);
                          addPickerOpen.set(!addPickerOpen());
                        }}
                        accessibilityLabel={tr("Add members", "添加成员")}
                        class={`size-10 items-center justify-center rounded-full border-[1px] border-hairline-hover ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${addPickerOpen() ? "bg-accent" : "hover:bg-accent/60"}`}
                        style={{ borderStyle: "dashed" }}
                      >
                        <Icon name="plus" size={16} tone="muted-foreground" />
                      </BaseButton>
                      <Text class={`w-full truncate text-center ${uiType("2xs")} text-subtle`}>{tr("Add", "添加")}</Text>
                    </View>
                  </If>

                  <If when={memberAgents().length > 2}>
                    <View class="w-[52px] items-center gap-1">
                      <BaseButton
                        testID="group-remove-mode-button"
                        onPress={() => {
                          addPickerOpen.set(false);
                          removeMode.set(!removeMode());
                        }}
                        accessibilityLabel={tr("Remove", "移除")}
                        class={`size-10 items-center justify-center rounded-full border-[1px] ${removeMode() ? "border-destructive/60 bg-destructive/10" : "border-hairline-hover hover:bg-accent/60"} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
                        style={{ borderStyle: "dashed" }}
                      >
                        <Icon name="minus" size={16} tone={removeMode() ? "destructive" : "muted-foreground"} />
                      </BaseButton>
                      <Text class={`w-full truncate text-center ${uiType("2xs")} ${removeMode() ? "text-destructive" : "text-subtle"}`}>
                        {removeMode() ? tr("Done", "完成") : tr("Remove", "移除")}
                      </Text>
                    </View>
                  </If>
                </View>

                <If when={addPickerOpen() && addableAgents().length > 0}>
                  <View
                    testID="group-add-picker"
                    class="gap-0.5 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card p-1"
                  >
                    <Each of={addableAgents()} key={(agent) => agent.personaId}>
                      {(agentRef) => {
                        const agent = agentRef();
                        return (
                          <BaseButton
                            testID={`group-member-toggle-${agent.personaId}`}
                            disabled={busyMembers()}
                            onPress={() => void addMember(agent.personaId)}
                            accessibilityLabel={agent.title}
                            class={`${uiHeight(32)} flex-row items-center gap-2 rounded-lg px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent disabled:opacity-40`}
                          >
                            <View class="size-5 shrink-0 overflow-hidden rounded-full">
                              <PersonaAvatar avatar={agent.avatar} coat={agent.coat} size={20} still />
                            </View>
                            <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-foreground`}>{agent.title}</Text>
                            <Icon name="plus" size={12} tone="subtle" />
                          </BaseButton>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>

              <View class="gap-1.5 border-t-[0.5px] border-hairline pt-4">
                <Text class={`${uiType("xs")} text-subtle`}>{tr("Group name", "群组名称")}</Text>
                <View class="flex-row items-center gap-1.5">
                  <Input
                    testID="group-rename-input"
                    value={draftName()}
                    onChange={({ value }) => {
                      draftName.set(value);
                      memberError.set(undefined);
                    }}
                    onSubmit={() => void saveName()}
                    onBlur={() => {
                      if (nameDirty()) void saveName();
                    }}
                    autoCorrect={false}
                    autoCapitalize="none"
                    accessibilityLabel={tr("Group name", "群组名称")}
                    class={`min-w-0 flex-1 rounded-lg corner-squircle px-2.5 ${FIELD_SURFACE} ${FOCUS_RING} ${uiHeight(30)} ${uiType("sm")} text-foreground caret-brand`}
                  />
                  <If when={nameDirty()}>
                    <BaseButton
                      testID="group-save-members"
                      disabled={busyMembers()}
                      onPress={() => void saveName()}
                      accessibilityLabel={tr("Save", "保存")}
                      class={`${uiHeight(30)} shrink-0 items-center justify-center rounded-lg corner-squircle bg-primary px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-primary/90 disabled:opacity-40`}
                    >
                      <Text class={`${uiType("xs")} font-medium text-primary-foreground`}>{tr("Save", "保存")}</Text>
                    </BaseButton>
                  </If>
                </View>
              </View>

              {memberError() ? <Text class={`${uiType("xs")} text-destructive`}>{memberError()}</Text> : null}
            </Scroll>

            <View class="shrink-0 border-t-[0.5px] border-hairline p-3">
              <BaseButton
                testID="group-disband-button"
                disabled={busyMembers()}
                onPress={() => void disbandGroup()}
                accessibilityLabel={tr("Disband group", "解散群组")}
                class={`${uiHeight(32)} w-full items-center justify-center rounded-lg ${PRESS} ${FOCUS_RING} hover:bg-destructive/10 disabled:opacity-40`}
              >
                <Text class={`${uiType("sm")} text-destructive`}>{tr("Disband group", "解散群组")}</Text>
              </BaseButton>
            </View>
          </View>
        </If>
      </View>
    </If>
  );
}

function parseMentions(text: string, members: ReadonlyArray<{ personaId: string; title: string }>): string[] {
  const mentions: string[] = [];
  for (const member of members) {
    if (text.includes(`@${member.title}`) || text.includes(`@${member.personaId}`)) mentions.push(member.personaId);
  }
  return mentions;
}
