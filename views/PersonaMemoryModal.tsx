import { computed, effect, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { basename } from "../lib/format";
import { activeLanguage, getLangMeta, tf, tp, tr } from "../lib/i18n";
import type { MemoryRecord } from "../pi/daemon";
import { closePersonaMemory, isPersonaMemoryOpen, personaMemoryPersonaId, toast } from "../store/app";
import {
  addMemory,
  forgetMemory,
  memoryBrowser,
  memoryIsPinned,
  memoryTitle,
  prepareMemoryBrowser,
  setMemoryFilter,
  setMemoryModalOpen,
  setMemoryQuery,
  toggleMemoryPinned,
  type MemoryFilter,
} from "../store/memory";
import { Button, IconButton } from "../ui/Button";
import { Segmented, Switch, TextField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { FloatingLayer } from "../ui/motion";
import { FOCUS_RING, HOVER_REVEAL, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { OwnerAvatar, personaOf } from "./AutomationModal";

const PANEL_W = 560;
const PANEL_H = 520;
const PINNED_WARNING_BYTES = 3.4 * 1024;

function kindLabel(kind: string): string {
  switch (kind) {
    case "preference":
      return tr("Preference", "偏好");
    case "decision":
      return tr("Decision", "决策");
    case "person":
      return tr("Person", "人物");
    case "thread":
      return tr("Thread", "线索");
    case "fact":
      return tr("Fact", "事实");
    default:
      return kind;
  }
}

function budgetText(bytes: number): string {
  const kb = bytes / 1024;
  return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1).replace(/\.0$/, "")} / 4 KB`;
}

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

/** One quiet memory card: title and badges first, a clamped body, then provenance. */
function MemoryCard(props: { memory: MemoryRecord }) {
  const expanded = signal(false);
  const memory = () => props.memory;
  const pinned = () => memoryIsPinned(memory());
  const title = () => memoryTitle(memory());
  const bodyText = () => memory().content.trim();
  const updatedAt = () => memory().updated_at || memory().created_at || Date.now();
  const projectPath = () => (memory().scope === "project" ? memory().project : undefined);
  const pinLabel = () => (pinned() ? tr("Unpin memory", "取消置顶记忆") : tr("Pin memory", "置顶记忆"));
  return (
    <View
      testID={`persona-memory-item-${memory().id}`}
      role="button"
      accessibilityLabel={title()}
      accessibilityState={{ expanded: expanded() }}
      onPress={() => expanded.set(!expanded())}
      class={`group rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/75 px-3.5 py-2.5 ${FOCUS_RING}`}
    >
      <View class="flex-row items-center gap-2">
        <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} font-medium text-foreground`}>{title()}</Text>
        <View class="shrink-0 rounded bg-sunken px-1.5 py-0.5">
          <Text class={`${uiType("2xs")} text-subtle`}>{kindLabel(memory().kind)}</Text>
        </View>
        <If when={memory().scope === "global"}>
          <View class="shrink-0 rounded bg-sunken px-1.5 py-0.5">
            <Text class={`${uiType("2xs")} text-subtle`}>{tr("Global", "全局")}</Text>
          </View>
        </If>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <IconButton
            testID={`persona-memory-pin-${memory().id}`}
            icon="pin"
            size="sm"
            label={pinLabel()}
            tone={pinned() ? "brand-text" : "subtle"}
            class={pinned() ? "" : HOVER_REVEAL}
            onPress={() => void toggleMemoryPinned(memory())}
          />
          <IconButton
            testID={`persona-memory-forget-${memory().id}`}
            icon="trash"
            size="sm"
            label={tr("Forget memory", "忘却记忆")}
            tone="subtle"
            class={`${HOVER_REVEAL} hover:bg-destructive/10`}
            onPress={() => void forgetMemory(memory())}
          />
        </View>
      </View>
      <If when={bodyText().length > 0 && bodyText() !== title()}>
        <Text class={`mt-1 ${uiType("xs")} leading-relaxed text-muted-foreground ${expanded() ? "" : "line-clamp-3"}`}>{bodyText()}</Text>
      </If>
      <View class="mt-1.5 flex-row items-center gap-1.5">
        <Text class={`${uiType("2xs")} text-subtle`}>{memoryAge(updatedAt())}</Text>
        <If when={projectPath()}>
          {(project) => <Text class={`min-w-0 truncate ${uiType("2xs")} text-subtle`}>{`· ${basename(project())}`}</Text>}
        </If>
      </View>
    </View>
  );
}

/**
 * The Super Agent memory layer: scan what it remembers, pin the few facts every
 * new conversation should carry, and forget stale ones with an undoable toast.
 */
export function PersonaMemoryModal() {
  const shownPersonaId = signal(untracked(personaMemoryPersonaId));
  const adding = signal(false);
  const draft = signal("");
  const draftPinned = signal(false);
  const saving = signal(false);
  const state = memoryBrowser;

  effect(() => {
    const open = isPersonaMemoryOpen();
    setMemoryModalOpen(open);
    if (!open) return;
    const personaId = personaMemoryPersonaId();
    untracked(() => {
      shownPersonaId.set(personaId);
      adding.set(false);
      draft.set("");
      draftPinned.set(false);
      prepareMemoryBrowser(personaId);
    });
  });

  const persona = () => personaOf(shownPersonaId());
  const width = () => Math.min(PANEL_W, Math.max(320, windowSize().width - 48));
  const height = () => Math.min(PANEL_H, Math.max(360, windowSize().height - 48));
  const byUpdatedDesc = (left: MemoryRecord, right: MemoryRecord) => right.updated_at - left.updated_at;
  const pinnedItems = computed(() => state().items.filter(memoryIsPinned).sort(byUpdatedDesc));
  const otherItems = computed(() => state().items.filter((memory) => !memoryIsPinned(memory)).sort(byUpdatedDesc));
  const filtersVisible = () => state().stats.active >= 4 || state().query.trim().length > 0 || state().filter !== "all";
  const budgetVisible = () => state().stats.pinned > 0 && state().filter !== "global";
  const searching = () => state().query.trim().length > 0 || state().filter !== "all";

  const closeAdd = () => {
    adding.set(false);
    draft.set("");
    draftPinned.set(false);
  };
  const save = async () => {
    const content = draft().trim();
    if (!content || saving()) return;
    saving.set(true);
    try {
      await addMemory(content, draftPinned());
      closeAdd();
    } catch (error) {
      toast("error", error instanceof Error ? error.message : String(error));
    } finally {
      saving.set(false);
    }
  };

  const emptyCopy = () => {
    if (searching()) return { title: tr("No matching memories", "没有找到匹配的记忆"), detail: "" };
    return {
      title: tr("Nothing remembered yet", "还没有记住任何事"),
      detail: tf("Say “remember…” in chat, and {name} will keep it for you.", "聊天时直接说「记住……」，{name} 会自动帮你记下来。", { name: persona().name }),
    };
  };

  return (
    <FloatingLayer
      open={isPersonaMemoryOpen()}
      onClose={closePersonaMemory}
      closeLabel={tr("Close", "关闭")}
      panelClass="max-h-full max-w-full rounded-[22px] corner-squircle"
      testID="persona-memory-modal-layer"
    >
      <View testID="persona-memory-modal" class="min-h-0 flex-col" style={{ width: width(), height: height() }}>
        <View class="flex-row items-center gap-2.5 px-5 pb-3 pt-5">
          <OwnerAvatar personaId={shownPersonaId()} size={28} />
          <View class="min-w-0 flex-1 flex-row items-baseline gap-2">
            <Text class={`shrink truncate ${uiType("lg")} font-semibold text-foreground`} role="header">
              {tf("{name}'s memory", "{name}的记忆", { name: persona().name })}
            </Text>
            <Text testID="persona-memory-total" class={`shrink-0 ${uiType("xs")} text-subtle`}>
              {tp(state().stats.active, "{count} item", "{count} items", "{count} 条")}
            </Text>
          </View>
          <BaseButton
            testID="persona-memory-add"
            accessibilityLabel={tr("Add memory", "添加记忆")}
            onPress={() => (adding() ? closeAdd() : adding.set(true))}
            class={`${uiHeight(28)} shrink-0 flex-row items-center gap-1 rounded-full px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <Icon name="plus" size={12} tone="muted-foreground" />
            <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Add", "添加")}</Text>
          </BaseButton>
          <IconButton testID="persona-memory-close" icon="x" size="sm" label={tr("Close", "关闭")} tooltip={false} onPress={closePersonaMemory} />
        </View>

        <If when={adding()}>
          <View testID="persona-memory-add-card" class="mx-5 mb-2.5 gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/85 p-3">
            <TextField
              value={draft()}
              onChange={(value) => draft.set(value)}
              onSubmit={() => void save()}
              placeholder={tr("Remember one sentence…", "记下一句话…")}
              label={tr("Memory content", "记忆内容")}
              autoFocus
            />
            <View class="flex-row items-center gap-2">
              <Switch testID="persona-memory-add-pinned" checked={draftPinned()} onChange={(checked) => draftPinned.set(checked)} label={tr("Pin this memory", "置顶这条记忆")} />
              <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Pin", "置顶")}</Text>
              <View class="flex-1" />
              <Button label={tr("Cancel", "取消")} size="sm" onPress={closeAdd} />
              <BaseButton
                testID="persona-memory-save"
                disabled={!draft().trim() || saving()}
                onPress={() => void save()}
                class={`${uiHeight(28)} shrink-0 flex-row items-center justify-center rounded-full bg-foreground px-3.5 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90 active:bg-foreground/85 disabled:opacity-40`}
              >
                <Text class={`${uiType("sm")} font-medium text-background`}>{tr("Save", "保存")}</Text>
              </BaseButton>
            </View>
          </View>
        </If>

        <If when={filtersVisible()}>
          <View testID="persona-memory-filters" class="flex-row items-center gap-2 px-5 pb-2.5">
            <View class="relative min-w-0 flex-1 justify-center">
              <TextField
                value={state().query}
                onChange={setMemoryQuery}
                placeholder={tr("Search memories…", "搜索记忆…")}
                label={tr("Search memories", "搜索记忆")}
                class="w-full"
                inputClass="pl-8"
                hintClass="left-8"
              />
              <View class="pointer-events-none absolute left-2.5">
                <Icon name="search" size={14} tone="subtle" />
              </View>
            </View>
            <Segmented<MemoryFilter>
              label={tr("Memory filter", "记忆筛选")}
              value={state().filter}
              options={[
                { value: "all", label: tr("All", "全部") },
                { value: "pinned", label: tr("Pinned", "已置顶") },
                { value: "global", label: tr("Global", "全局") },
              ]}
              onChange={setMemoryFilter}
            />
          </View>
        </If>

        <If when={budgetVisible()}>
          <View testID="persona-memory-budget" class="flex-row items-center justify-between px-5 pb-1.5">
            <Text class={`${uiType("2xs")} text-subtle`}>{tr("Pinned memories · loaded into every new chat", "置顶记忆 · 每次新对话自动载入")}</Text>
            <Text testID="persona-memory-budget-value" class={`${uiType("2xs")} tabular-nums ${state().stats.pinnedBytes >= PINNED_WARNING_BYTES ? "text-warning" : "text-subtle"}`}>
              {budgetText(state().stats.pinnedBytes)}
            </Text>
          </View>
        </If>

        <Scroll class="min-h-0 flex-1" contentClass="gap-1.5 px-5 pb-5">
          <If when={state().error}>
            <Text class={`${uiType("xs")} text-destructive`}>{state().error}</Text>
          </If>
          <If when={state().loaded && state().items.length === 0}>
            <View testID="persona-memory-empty" class="items-center gap-2 px-8 py-16">
              <Icon name="sparkle" size={22} tone="subtle" />
              <Text class={`${uiType("sm")} font-medium text-foreground`}>{emptyCopy().title}</Text>
              <If when={emptyCopy().detail}>
                <Text class={`text-center ${uiType("xs")} leading-relaxed text-muted-foreground`}>{emptyCopy().detail}</Text>
              </If>
            </View>
          </If>
          <If when={pinnedItems().length > 0}>
            <View class="gap-1.5">
              <If when={otherItems().length > 0}>
                <Text class={`px-1 pt-1 ${uiType("2xs")} font-medium text-subtle`}>{tr("Pinned", "已置顶")}</Text>
              </If>
              <Each of={pinnedItems()} key={(memory) => memory.id}>
                {(memory) => <MemoryCard memory={memory()} />}
              </Each>
            </View>
          </If>
          <If when={otherItems().length > 0}>
            <View class="gap-1.5">
              <If when={pinnedItems().length > 0}>
                <Text class={`px-1 pt-2 ${uiType("2xs")} font-medium text-subtle`}>{tr("Other memories", "其他记忆")}</Text>
              </If>
              <Each of={otherItems()} key={(memory) => memory.id}>
                {(memory) => <MemoryCard memory={memory()} />}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </FloatingLayer>
  );
}
