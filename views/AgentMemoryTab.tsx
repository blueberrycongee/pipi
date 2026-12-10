import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import { tildePath } from "../lib/format";
import { activeLanguage, getLangMeta, tf, tr } from "../lib/i18n";
import type { MemoryRecord } from "../pi/daemon";
import { groupIdFromBoardId, personalAgentIds } from "../store/app";
import { backend } from "../store/backend";
import {
  forgetMemory,
  memoryBrowser,
  memoryIsGlobal,
  memoryIsPinned,
  memoryMatchesFilter,
  memoryTitle,
  prepareMemoryBrowser,
  setMemoryFilter,
  setMemoryModalOpen,
  setMemoryQuery,
  stripMarkdownPreview,
  toggleMemoryPinned,
  type MemoryFilter,
} from "../store/memory";
import { IconButton } from "../ui/Button";
import { EmptyMark } from "../ui/EmptyMark";
import { Icon } from "../ui/Icon";
import { popupHiddenStyle, popupLeavingStyle, popupStyle } from "../ui/motion";
import { FOCUS_RING, HOVER_REVEAL, POPUP, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiMinHeight, uiType } from "../ui/typography";
import { OwnerAvatar, personaOf } from "./persona-meta";

function memoryAge(then: number, now = Date.now()): string {
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return tr("Just now", "刚刚");
  if (minutes < 60) return tf("{count}m ago", "{count} 分钟前", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tf("{count}h ago", "{count} 小时前", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return tf("{count}d ago", "{count} 天前", { count: days });
  try {
    return new Date(then).toLocaleDateString(getLangMeta(activeLanguage()).bcp47, { month: "short", day: "numeric" });
  } catch {
    return new Date(then).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
}

function MemoryRow(props: { memory: MemoryRecord; isLast?: boolean }) {
  const expanded = signal(false);
  const memory = () => props.memory;
  const pinned = () => memoryIsPinned(memory());
  const global = () => memoryIsGlobal(memory());
  const ownerId = () => memory().persona_id || "default";
  const ownerName = () => personaOf(ownerId()).name;
  const rawTitle = () => memoryTitle(memory());
  const cleanTitle = () => stripMarkdownPreview(rawTitle()) || rawTitle();
  const rawBody = () => memory().content.trim();
  const cleanBody = () => stripMarkdownPreview(rawBody());
  const hasBody = () => cleanBody().length > 0 && cleanBody() !== cleanTitle();
  const projectPath = () => {
    const project = memory().project;
    return memory().scope === "project" && typeof project === "string" && project ? project : undefined;
  };
  const updatedAt = () => memory().updated_at || memory().created_at || Date.now();
  const pinLabel = () => (pinned() ? tr("Unpin memory", "取消置顶记忆") : tr("Pin memory", "置顶记忆"));

  return (
    <View
      testID={`agent-memory-row-${memory().id}`}
      role="button"
      accessibilityLabel={cleanTitle()}
      accessibilityState={{ expanded: expanded() }}
      onPress={() => {
        if (hasBody() || projectPath()) expanded.set(!expanded());
      }}
      class={`group rounded-lg ${props.isLast ? "" : "border-b-[0.5px] border-hairline/65"} -mx-2.5 px-2.5 py-3 transition-colors hover:bg-accent/45 ${FOCUS_RING}`}
    >
      <View class="flex-row items-center gap-2.5">
        <Text class={`min-w-0 flex-1 ${expanded() ? "" : "truncate"} ${uiType("md")} font-medium text-foreground`}>
          {cleanTitle()}
        </Text>
        <View class="relative h-6 min-w-[54px] shrink-0 flex-row items-center justify-end">
          <View class="flex-row items-center gap-1.5 transition-opacity group-hover:opacity-0">
            <If
              when={global()}
              else={
                <View
                  testID={`agent-memory-owner-persona-${memory().id}`}
                  tooltip={tip(ownerName(), undefined, "top")}
                  class="size-4 shrink-0 items-center justify-center"
                >
                  <OwnerAvatar personaId={ownerId()} size={16} />
                </View>
              }
            >
              <View
                testID={`agent-memory-owner-global-${memory().id}`}
                tooltip={tip(tr("Shared across all agents", "所有助手共享"), undefined, "top")}
                class="size-4 shrink-0 items-center justify-center"
              >
                <Icon name="globe" size={13} tone="subtle" />
              </View>
            </If>
            <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>{memoryAge(updatedAt())}</Text>
            <If when={pinned()}>
              <View testID={`agent-memory-pinned-icon-${memory().id}`} class="shrink-0 items-center justify-center">
                <Icon name="pin" size={12} tone="brand-text" />
              </View>
            </If>
          </View>
          <View class={`absolute inset-y-0 right-0 flex-row items-center gap-0.5 transition-opacity ${HOVER_REVEAL}`}>
            <IconButton
              testID={`agent-memory-pin-${memory().id}`}
              icon="pin"
              size="sm"
              label={pinLabel()}
              tone={pinned() ? "brand-text" : "subtle"}
              onPress={() => void toggleMemoryPinned(memory())}
            />
            <IconButton
              testID={`agent-memory-forget-${memory().id}`}
              icon="trash"
              size="sm"
              label={tr("Forget memory", "忘却记忆")}
              tone="subtle"
              class="hover:bg-destructive/10"
              onPress={() => void forgetMemory(memory())}
            />
          </View>
        </View>
      </View>
      <If when={hasBody()}>
        <View selectable={expanded()} class="mt-1">
          <Text
            testID={`agent-memory-body-${memory().id}`}
            class={`${uiType("base")} leading-relaxed text-muted-foreground ${expanded() ? "" : "line-clamp-2"}`}
          >
            {expanded() ? rawBody() : cleanBody()}
          </Text>
        </View>
      </If>
      <If when={expanded() && Boolean(projectPath())}>
        <View class="mt-1.5 flex-row items-center gap-1.5">
          <Icon name="folder" size={12} tone="subtle" />
          <Text class={`min-w-0 truncate ${uiType("sm")} text-subtle`}>{tildePath(projectPath() ?? "", backend().home())}</Text>
        </View>
      </If>
    </View>
  );
}

/**
 * Global Settings → Memory view: calm, jargon-free cross-agent memory inventory.
 * Pinned entries sort naturally to the top with a quiet pin icon; global items
 * show a globe symbol and persona-specific items show a 16px Super Agent avatar.
 */
export function AgentMemoryTab(props: { active?: () => boolean; embedded?: boolean }) {
  const searchComposing = signal(false);
  const ownerMenuOpen = signal(false);
  const state = memoryBrowser;
  const isActive = () => props.active?.() ?? true;

  effect(() => {
    const active = isActive();
    setMemoryModalOpen(active);
    if (!active) {
      ownerMenuOpen.set(false);
      return;
    }
    untracked(() => {
      prepareMemoryBrowser("all");
    });
  });
  cleanup(() => setMemoryModalOpen(false));

  const byUpdatedDesc = (left: MemoryRecord, right: MemoryRecord) => right.updated_at - left.updated_at;
  const visibleItems = computed(() => state().items.filter((memory) => memoryMatchesFilter(memory, state().filter)));
  const pinnedItems = computed(() => visibleItems().filter(memoryIsPinned).sort(byUpdatedDesc));
  const otherItems = computed(() => visibleItems().filter((memory) => !memoryIsPinned(memory)).sort(byUpdatedDesc));

  const totalCount = computed(() => {
    const counts = Object.values(state().ownerCounts);
    if (counts.length > 0) return counts.reduce((sum, n) => sum + n, 0);
    return state().stats.active;
  });
  const globalCount = computed(() => state().ownerCounts.global ?? 0);

  const agentOptions = computed(() => {
    const counts = state().ownerCounts;
    const known = personalAgentIds().filter((id) => !groupIdFromBoardId(id));
    const ids = new Set<string>(known);
    for (const key of Object.keys(counts)) {
      if (key !== "global") ids.add(key);
    }
    return [...ids]
      .map((id) => ({ id, name: personaOf(id).name, count: counts[id] ?? 0 }))
      .sort((a, b) => Number(b.count > 0) - Number(a.count > 0) || b.count - a.count || a.name.localeCompare(b.name));
  });

  const selectedPersonaId = () => {
    const f = state().filter;
    return f.startsWith("persona:") ? f.slice("persona:".length) : undefined;
  };
  const toolbarVisible = () => totalCount() > 0 || state().query.trim().length > 0 || state().filter !== "all";
  const filtering = () => state().query.trim().length > 0 || state().filter !== "all";

  const emptyCopy = () => {
    if (filtering()) return { title: tr("No matching memories", "没有找到匹配的记忆"), detail: "" };
    return {
      title: tr("Nothing remembered yet", "还没有记住任何事"),
      detail: tr(
        "Say “remember…” in any Super Agent chat and it will be saved here.",
        "在任意助手对话里说「记住……」，会自动保存在这里。",
      ),
    };
  };

  const chooseFilter = (next: MemoryFilter) => {
    setMemoryFilter(next);
    ownerMenuOpen.set(false);
  };

  const body = (
    <View testID="agent-memory-tab" class={props.embedded ? "w-full" : "mx-auto w-full max-w-[700px] px-8 pb-12 pt-6"}>
      <If when={toolbarVisible()}>
        <View testID="agent-memory-filters" class="flex-row items-center justify-between gap-3 border-b-[0.5px] border-hairline/70 pb-3">
          <View class="min-w-0 flex-1 flex-row items-center gap-1">
            <BaseButton
              testID="agent-memory-filter-all"
              selected={state().filter === "all"}
              accessibilityLabel={tr("All", "全部")}
              onPress={() => chooseFilter("all")}
              class={`${uiHeight(28)} shrink-0 flex-row items-center gap-1.5 rounded-md corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} ${
                state().filter === "all" ? "bg-accent" : "hover:bg-accent/60"
              }`}
            >
              <Text class={`${uiType("sm")} ${state().filter === "all" ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                {tr("All", "全部")}
              </Text>
              <If when={totalCount() > 0}>
                <Text class={`${uiType("xs")} tabular-nums text-subtle`}>{totalCount()}</Text>
              </If>
            </BaseButton>

            <BaseButton
              testID="agent-memory-filter-global"
              selected={state().filter === "global"}
              accessibilityLabel={tr("Shared across all agents", "所有助手共享")}
              tooltip={tip(tr("Shared across all agents", "所有助手共享"), undefined, "top")}
              onPress={() => chooseFilter(state().filter === "global" ? "all" : "global")}
              class={`${uiHeight(28)} shrink-0 flex-row items-center gap-1.5 rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} ${
                state().filter === "global" ? "bg-accent" : "hover:bg-accent/60"
              }`}
            >
              <Icon name="globe" size={14} tone={state().filter === "global" ? "foreground" : "muted-foreground"} />
              <If when={globalCount() > 0}>
                <Text class={`${uiType("xs")} tabular-nums text-subtle`}>{globalCount()}</Text>
              </If>
            </BaseButton>

            <If when={agentOptions().length > 0}>
              <Popover
                open={ownerMenuOpen()}
                onOpenChange={(event) => ownerMenuOpen.set(event.open)}
                placement="bottom"
                align="start"
                offset={6}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                popupClass={`w-56 p-1 ${POPUP}`}
                popupStyle={popupStyle("bottom", "start")}
                popupStartingStyle={popupHiddenStyle("bottom", "start")}
                popupEndingStyle={popupLeavingStyle("bottom", "start")}
                trigger={
                  <BaseButton
                    testID="agent-memory-filter-persona"
                    selected={Boolean(selectedPersonaId())}
                    accessibilityLabel={selectedPersonaId() ? personaOf(selectedPersonaId()).name : tr("By Super Agent", "按助手")}
                    class={`${uiHeight(28)} max-w-44 shrink-0 flex-row items-center gap-1.5 rounded-md corner-squircle px-2 ${PRESS} ${FOCUS_RING} ${
                      selectedPersonaId() ? "bg-accent" : "hover:bg-accent/60"
                    }`}
                  >
                    <If when={selectedPersonaId()}>
                      {(pid) => <OwnerAvatar personaId={pid()} size={16} />}
                    </If>
                    <Text class={`min-w-0 shrink truncate ${uiType("sm")} ${selectedPersonaId() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                      {selectedPersonaId() ? personaOf(selectedPersonaId()).name : tr("By Super Agent", "按助手")}
                    </Text>
                    <Icon name="chevronDown" size={11} tone="subtle" />
                  </BaseButton>
                }
              >
                <Scroll class="max-h-72">
                  <Each of={agentOptions()} key={(option) => option.id}>
                    {(option) => {
                      const selected = () => selectedPersonaId() === option().id;
                      return (
                        <BaseButton
                          testID={`agent-memory-filter-persona-${option().id}`}
                          role="radio"
                          selected={selected()}
                          onPress={() => chooseFilter(selected() ? "all" : `persona:${option().id}`)}
                          class={`${uiMinHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
                        >
                          <OwnerAvatar personaId={option().id} size={18} />
                          <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                            {option().name}
                          </Text>
                          <If when={option().count > 0}>
                            <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>{option().count}</Text>
                          </If>
                          <View class="w-4 shrink-0 items-center">
                            {selected() ? <Icon name="check" size={13} tone="brand-text" /> : null}
                          </View>
                        </BaseButton>
                      );
                    }}
                  </Each>
                </Scroll>
              </Popover>
            </If>
          </View>

          <View class="h-8 w-52 shrink-0 flex-row items-center gap-1.5 rounded-lg bg-muted/45 px-2.5 dark:bg-muted/35">
            <Icon name="search" size={13} tone="subtle" class="shrink-0" />
            <View class="relative min-w-0 flex-1 justify-center">
              <Input
                testID="agent-memory-search"
                value={state().query}
                onChange={({ value }) => setMemoryQuery(value)}
                onCompositionChange={({ composing }) => searchComposing.set(composing)}
                autoCorrect={false}
                autoCapitalize="none"
                accessibilityLabel={tr("Search memories", "搜索记忆")}
                class={`h-7 w-full bg-transparent ${uiType("sm")} text-foreground caret-brand`}
              />
              <If when={state().query.length === 0 && !searchComposing()}>
                <View class="pointer-events-none absolute inset-y-0 left-0 right-0 justify-center">
                  <Text class={`truncate ${uiType("sm")} text-subtle`}>{tr("Search memories…", "搜索记忆…")}</Text>
                </View>
              </If>
            </View>
            <If when={state().query.length > 0}>
              <BaseButton
                testID="agent-memory-search-clear"
                accessibilityLabel={tr("Clear search", "清空搜索")}
                onPress={() => setMemoryQuery("")}
                class={`size-4 shrink-0 items-center justify-center rounded-full ${PRESS} hover:bg-accent`}
              >
                <Icon name="x" size={10} tone="subtle" />
              </BaseButton>
            </If>
          </View>
        </View>
      </If>

      <If when={state().error}>
        <Text class={`pt-4 ${uiType("base")} text-destructive`}>{state().error}</Text>
      </If>

      <If when={state().loaded && visibleItems().length === 0}>
        <View testID="agent-memory-empty" class="items-center gap-2 py-20">
          <EmptyMark kind={filtering() ? "search" : "memory"} testID={filtering() ? "agent-memory-empty-search" : "agent-memory-empty-mark"} />
          <Text class={`${uiType("md")} font-medium text-foreground`}>{emptyCopy().title}</Text>
          <If when={emptyCopy().detail}>
            <Text class={`max-w-110 text-center ${uiType("base")} leading-relaxed text-muted-foreground`}>{emptyCopy().detail}</Text>
          </If>
        </View>
      </If>

      <If when={pinnedItems().length > 0}>
        <View testID="agent-memory-pinned-group" class="pt-2">
          <Each of={pinnedItems()} key={(memory) => memory.id}>
            {(memory, index) => (
              <MemoryRow
                memory={memory()}
                isLast={index() === pinnedItems().length - 1}
              />
            )}
          </Each>
        </View>
      </If>

      <If when={pinnedItems().length > 0 && otherItems().length > 0}>
        <View testID="agent-memory-pinned-divider" class="-mx-2.5 my-1.5 border-t-[0.5px] border-hairline" />
      </If>

      <If when={otherItems().length > 0}>
        <View testID="agent-memory-other-group" class={pinnedItems().length === 0 ? "pt-2" : ""}>
          <Each of={otherItems()} key={(memory) => memory.id}>
            {(memory, index) => <MemoryRow memory={memory()} isLast={index() === otherItems().length - 1} />}
          </Each>
        </View>
      </If>
    </View>
  );

  if (props.embedded) return body;
  return (
    <Scroll testID="agent-memory-scroll" class="min-h-0 flex-1" contentClass="w-full">
      {body}
    </Scroll>
  );
}
