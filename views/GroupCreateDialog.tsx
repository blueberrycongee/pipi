import { computed, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { tr, tp } from "../lib/i18n";
import { personalAgents, openGroupChat, createGroupAction } from "../store/app";
import type { GroupMemberRef } from "./GroupAvatar";
import { GroupAvatar } from "./GroupAvatar";
import { PersonaAvatar } from "./PersonaAvatar";
import { FloatingLayer } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, PRESS } from "../ui/styles";
import { uiType } from "../ui/typography";

export const groupCreateOpen = signal(false);

export function openGroupCreate() {
  groupCreateOpen.set(true);
}

export function GroupCreateDialog() {
  const name = signal("");
  const selectedIds = signal<string[]>([]);
  const busy = signal(false);
  const error = signal<string | undefined>(undefined);

  const agents = computed(() => personalAgents().filter((a): a is typeof a & { personaId: string } => Boolean(a.personaId)));
  const canCreate = computed(() => name().trim().length > 0 && selectedIds().length >= 2 && !busy());

  const toggleMember = (id: string) => {
    const current = selectedIds();
    selectedIds.set(current.includes(id) ? current.filter((x) => x !== id) : [...current, id]);
    error.set(undefined);
  };

  const close = () => {
    groupCreateOpen.set(false);
    name.set("");
    selectedIds.set([]);
    busy.set(false);
    error.set(undefined);
  };

  const handleCreate = async () => {
    if (!canCreate()) return;
    busy.set(true);
    try {
      const ids = selectedIds();
      const groupId = await createGroupAction(name().trim(), ids, ids[0]);
      if (groupId) {
        close();
        openGroupChat(groupId);
      }
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      busy.set(false);
    }
  };

  const memberRefs = computed<GroupMemberRef[]>(() => {
    const agentMap = new Map(agents().map((a) => [a.personaId, a] as const));
    return selectedIds().map((id) => {
      const a = agentMap.get(id);
      return { personaId: id, avatar: a?.avatar, coat: a?.coat };
    });
  });

  return (
    <FloatingLayer open={groupCreateOpen()} onClose={close} closeLabel={tr("Cancel", "取消")} testID="group-create-dialog">
      <View class="w-[420px] max-w-full p-5 gap-4" testID="group-create-body">
        <Text class="text-lg font-semibold text-foreground">{tr("New Group", "新建群组")}</Text>

        <View class="gap-2">
          <Text class="text-sm text-muted-foreground">{tr("Group Name", "群组名称")}</Text>
          <View class="flex-row items-center gap-2">
            <GroupAvatar members={memberRefs().length >= 2 ? memberRefs() : []} size={28} />
            <View class={`relative flex-1 rounded-lg corner-squircle ${FIELD_SURFACE}`}>
              <Input
                testID="group-create-name-input"
                value={name()}
                onChange={({ value }) => name.set(value)}
                onSubmit={() => void handleCreate()}
                autoFocus
                autoCorrect={false}
                autoCapitalize="none"
                accessibilityLabel={tr("Group Name", "群组名称")}
                class={`h-8 w-full rounded-lg px-2.5 ${uiType("base")} text-foreground caret-brand`}
              />
              {name().length === 0 ? (
                <View class="pointer-events-none absolute inset-y-0 left-2.5 right-2.5 justify-center">
                  <Text class={`truncate ${uiType("base")} text-subtle`}>{tr("Group Name", "群组名称")}</Text>
                </View>
              ) : null}
            </View>
          </View>
        </View>

        <View class="gap-2">
          <Text class="text-sm text-muted-foreground">
            {tp(selectedIds().length, "{count} member selected", "{count} members selected", "{count} 个成员已选择", { count: String(selectedIds().length) })}
          </Text>
          <View class="gap-1.5 max-h-[240px]" testID="group-create-members">
            <Each of={agents()} key={(agent) => agent.personaId}>
              {(agentRef) => {
                const agent = agentRef();
                const pid = agent.personaId;
                const selected = () => selectedIds().includes(pid);
                return (
                  <View
                    testID={`group-create-member-${pid}`}
                    class={`flex-row items-center gap-2 rounded-lg px-3 py-2 cursor-pointer ${PRESS} ${FOCUS_RING} ${selected() ? "bg-brand-soft" : "bg-card hover:bg-muted"}`}
                    onPress={() => toggleMember(pid)}
                    accessibilityLabel={agent.title}
                    accessibilityState={{ selected: selected() }}
                  >
                    <PersonaAvatar avatar={agent.avatar} coat={agent.coat} size={32} framed />
                    <View class="flex-1 min-w-0">
                      <Text class="text-sm font-medium text-foreground truncate">{agent.title}</Text>
                      {agent.description ? <Text class="text-xs text-muted-foreground truncate">{agent.description}</Text> : null}
                    </View>
                    {selected() ? (
                      <View class="w-5 h-5 rounded-full bg-brand items-center justify-center">
                        <Text class="text-xs text-brand-foreground">✓</Text>
                      </View>
                    ) : null}
                  </View>
                );
              }}
            </Each>
          </View>
        </View>

        {error() ? <Text class="text-sm text-destructive">{error()}</Text> : null}

        <View class="flex-row justify-end gap-2 pt-2">
          <View class={`rounded-lg px-4 py-2 ${PRESS} ${FOCUS_RING}`} onPress={close} accessibilityLabel={tr("Cancel", "取消")}>
            <Text class="text-sm text-muted-foreground">{tr("Cancel", "取消")}</Text>
          </View>
          <View
            testID="group-create-submit"
            class={`rounded-lg px-4 py-2 ${canCreate() ? "bg-brand" : "bg-muted"} ${canCreate() ? PRESS : ""} ${FOCUS_RING}`}
            onPress={canCreate() ? () => void handleCreate() : undefined}
            accessibilityLabel={tr("Create", "创建")}
          >
            <Text class={`text-sm font-medium ${canCreate() ? "text-brand-foreground" : "text-muted-foreground"}`}>{tr("Create", "创建")}</Text>
          </View>
        </View>
      </View>
    </FloatingLayer>
  );
}
