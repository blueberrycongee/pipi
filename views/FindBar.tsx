import { cleanup, computed, effect, keymap, platform, signal, Text, untracked, View } from "nsh";
import type { InputRef } from "nsh";
import { Input } from "nsh/base";
import type { FindMatchState } from "../lib/find-in-chat";
import { tr } from "../lib/i18n";
import { topBarHeight, topVeilHeight } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import { glassDuringResize } from "../lib/resize";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { PLATFORM_GLASS_REGULAR, POPUP } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";

export type FindTarget = "primary-chat" | "primary-group" | "split-chat" | "split-group";

export interface FindMatchMap {
  currentId?: string;
  matchedIds: ReadonlySet<string>;
}

export const EMPTY_FIND_MATCH_MAP: FindMatchMap = {
  matchedIds: new Set<string>(),
};

interface FindTargetEntry {
  open: boolean;
  focusTick: number;
}

const CLOSED_ENTRY: FindTargetEntry = { open: false, focusTick: 0 };

const targetStates = signal<Record<FindTarget, FindTargetEntry>>({
  "primary-chat": CLOSED_ENTRY,
  "primary-group": CLOSED_ENTRY,
  "split-chat": CLOSED_ENTRY,
  "split-group": CLOSED_ENTRY,
});

const findCallbacks = new Map<FindTarget, { restore: () => void; setQuery?: (query: string) => void }>();
let escapeBlocked: () => boolean = () => false;

export function searchConversation(target: FindTarget, query: string) {
  const setQuery = findCallbacks.get(target)?.setQuery;
  if (!setQuery || escapeBlocked()) return false;
  openFind(target);
  setQuery(query);
  return true;
}

/** Registers a predicate that tells `FindBar` an upper modal/layer owns `Escape`. */
export function setFindEscapeBlocked(blocked: () => boolean) {
  escapeBlocked = blocked;
}

/** Reactive open state for a conversation pane's find bar. */
export function isFindOpen(target: FindTarget): boolean {
  return targetStates()[target].open;
}

/** Reactive focus request counter (increments on every `⌘F` so re-pressing selects the query). */
export function findFocusTick(target: FindTarget): number {
  return targetStates()[target].focusTick;
}

/** Opens the target pane's find bar, or re-focuses and selects its input when already open. */
export function openFind(target: FindTarget) {
  targetStates.update((prev) => ({
    ...prev,
    [target]: {
      open: true,
      focusTick: prev[target].focusTick + 1,
    },
  }));
}

/** Closes the target pane's find bar; returns true if it was open. */
export function closeFind(target: FindTarget, options?: { restoreFocus?: boolean }): boolean {
  const wasOpen = untracked(targetStates)[target].open;
  if (!wasOpen) return false;
  targetStates.update((prev) => ({
    ...prev,
    [target]: {
      ...prev[target],
      open: false,
    },
  }));
  if (options?.restoreFocus !== false) {
    findCallbacks.get(target)?.restore();
  }
  return true;
}

/** Registers the composer focus callback invoked when a pane's find bar closes. */
export function registerFindCloseRestore(target: FindTarget, restore: () => void, setQuery?: (query: string) => void): () => void {
  const callbacks = { restore, setQuery };
  findCallbacks.set(target, callbacks);
  return () => {
    if (findCallbacks.get(target) === callbacks) findCallbacks.delete(target);
  };
}

/** Resets all find bar states (used on teardown/tests). */
export function resetFindTargets() {
  targetStates.set({
    "primary-chat": CLOSED_ENTRY,
    "primary-group": CLOSED_ENTRY,
    "split-chat": CLOSED_ENTRY,
    "split-group": CLOSED_ENTRY,
  });
}

/**
 * Exact top offset for `FindBar` so it clears top chrome, traffic lights / CSD bars,
 * `SessionPill`, `PersonaHeader` (78pt), `GroupHeaderIdentity` (90pt), and the 94pt wallpaper band.
 */
export function findBarTop(personaOrGroup: boolean): number {
  if (!platform.desktop) return topBarHeight() + 8;
  if (personaOrGroup) return topVeilHeight(true) + 4;
  return Math.max(effectiveTitleBarBottom() + 8, topVeilHeight(false) + 4);
}

const FIND_DEBOUNCE_MS = 80;

export interface FindController<M extends { rowId: string }> {
  open: () => boolean;
  focusTick: () => number;
  query: () => string;
  hasSettledQuery: () => boolean;
  activeIndex: () => number;
  total: () => number;
  setQuery: (next: string) => void;
  stepNext: () => void;
  stepPrev: () => void;
  close: (restoreFocus?: boolean) => void;
  matchOf: (rowId: string) => FindMatchState;
}

/**
 * Pane-local find-in-conversation controller with 80ms debounced search,
 * fine-grained highlight state (zero `displayRows()` mutation), and automatic cleanup.
 */
export function createFindController<M extends { rowId: string }>(options: {
  target: FindTarget;
  search: (query: string) => readonly M[];
  onJump: (match: M) => void;
  onRestoreFocus: () => void;
}): FindController<M> {
  const query = signal("");
  const debouncedQuery = signal("");
  const activeIndex = signal(0);
  const matchMap = signal<FindMatchMap>(EMPTY_FIND_MATCH_MAP);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let lastAppliedQuery = "";
  let lastCurrentId: string | undefined;

  const open = () => isFindOpen(options.target);
  const focusTick = () => findFocusTick(options.target);

  const clearDebounce = () => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  };

  const unregisterRestore = registerFindCloseRestore(options.target, options.onRestoreFocus, setQuery);
  cleanup(() => {
    clearDebounce();
    unregisterRestore();
    if (untracked(open)) closeFind(options.target, { restoreFocus: false });
  });

  const matches = computed<readonly M[]>(() => {
    if (!open()) return [];
    const q = debouncedQuery().trim();
    if (!q) return [];
    return options.search(q);
  });

  const syncMatchMap = (list: readonly M[], index: number) => {
    if (list.length === 0) {
      lastCurrentId = undefined;
      matchMap.set(EMPTY_FIND_MATCH_MAP);
      return;
    }
    const clamped = Math.max(0, Math.min(index, list.length - 1));
    const currentId = list[clamped].rowId;
    lastCurrentId = currentId;
    const matchedIds = new Set<string>();
    for (const item of list) matchedIds.add(item.rowId);
    matchMap.set({ currentId, matchedIds });
  };

  effect(() => {
    const isOpen = open();
    if (!isOpen) {
      untracked(() => {
        clearDebounce();
        if (query() !== "") query.set("");
        if (debouncedQuery() !== "") debouncedQuery.set("");
        if (activeIndex() !== 0) activeIndex.set(0);
        lastAppliedQuery = "";
        lastCurrentId = undefined;
        matchMap.set(EMPTY_FIND_MATCH_MAP);
      });
      return;
    }
    const list = matches();
    const q = debouncedQuery().trim();
    untracked(() => {
      if (!q || list.length === 0) {
        activeIndex.set(0);
        lastAppliedQuery = q;
        syncMatchMap([], 0);
        return;
      }
      const queryChanged = q !== lastAppliedQuery;
      lastAppliedQuery = q;
      if (queryChanged) {
        activeIndex.set(0);
        syncMatchMap(list, 0);
        options.onJump(list[0]);
        return;
      }
      const keptIndex = lastCurrentId ? list.findIndex((item) => item.rowId === lastCurrentId) : -1;
      const nextIndex = keptIndex >= 0 ? keptIndex : Math.min(activeIndex(), list.length - 1);
      if (nextIndex !== activeIndex()) activeIndex.set(nextIndex);
      syncMatchMap(list, nextIndex);
    });
  });

  const flushDebounce = (): boolean => {
    clearDebounce();
    const raw = untracked(query);
    if (raw === untracked(debouncedQuery)) return false;
    lastAppliedQuery = raw.trim();
    debouncedQuery.set(raw);
    return true;
  };

  function setQuery(next: string) {
    query.set(next);
    clearDebounce();
    if (!next.trim()) {
      debouncedQuery.set("");
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      if (untracked(open)) debouncedQuery.set(untracked(query));
    }, FIND_DEBOUNCE_MS);
  }

  const stepBy = (delta: 1 | -1) => {
    const flushed = flushDebounce();
    const list = untracked(matches);
    if (list.length === 0) return;
    if (flushed) {
      // Fresh query just committed synchronously: land on the first match (or last on Shift+Enter).
      const targetIndex = delta > 0 ? 0 : list.length - 1;
      activeIndex.set(targetIndex);
      syncMatchMap(list, targetIndex);
      options.onJump(list[targetIndex]);
      return;
    }
    const nextIndex = (untracked(activeIndex) + delta + list.length) % list.length;
    activeIndex.set(nextIndex);
    syncMatchMap(list, nextIndex);
    options.onJump(list[nextIndex]);
  };

  const close = (restoreFocus = true) => {
    clearDebounce();
    closeFind(options.target, { restoreFocus });
  };

  const matchOf = (rowId: string): FindMatchState => {
    const state = matchMap();
    if (state.currentId === rowId) return "current";
    return state.matchedIds.has(rowId) ? "match" : "none";
  };

  return {
    open,
    focusTick,
    query,
    hasSettledQuery: () => debouncedQuery().trim().length > 0,
    activeIndex,
    total: () => matches().length,
    setQuery,
    stepNext: () => stepBy(1),
    stepPrev: () => stepBy(-1),
    close,
    matchOf,
  };
}

/**
 * Floating single-line Find-in-Conversation capsule anchored at the top-right of the active pane.
 * Uses outer `inset-x-4 items-end` + inner `w-full max-w-[288px]` (zero `calc()`),
 * `POPUP` + `glassDuringResize(PLATFORM_GLASS_REGULAR)`, and overlaid `<Text>` placeholder (`INV-08`).
 */
export function FindBar(props: {
  open: () => boolean;
  focusTick: () => number;
  top: () => number;
  query: () => string;
  hasSettledQuery?: () => boolean;
  activeIndex: () => number;
  total: () => number;
  onQueryChange: (value: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  testID?: string;
  hostTestID?: string;
}) {
  return (
    <If when={props.open()}>
      <FindBarInner
        focusTick={props.focusTick}
        top={props.top}
        query={props.query}
        hasSettledQuery={props.hasSettledQuery}
        activeIndex={props.activeIndex}
        total={props.total}
        onQueryChange={props.onQueryChange}
        onNext={props.onNext}
        onPrev={props.onPrev}
        onClose={props.onClose}
        testID={props.testID}
        hostTestID={props.hostTestID}
      />
    </If>
  );
}

function FindBarInner(props: {
  focusTick: () => number;
  top: () => number;
  query: () => string;
  hasSettledQuery?: () => boolean;
  activeIndex: () => number;
  total: () => number;
  onQueryChange: (value: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  testID?: string;
  hostTestID?: string;
}) {
  const inputFocused = signal(false);
  const composing = signal(false);
  let inputRef: InputRef | undefined;

  effect(() => {
    void props.focusTick();
    queueMicrotask(() => {
      if (!inputRef) return;
      inputRef.focus();
      const q = untracked(props.query);
      if (q.length > 0) inputRef.setSelection(0, q.length);
    });
  });

  // Navigation shortcuts while the find input has focus.
  effect(() => {
    if (!inputFocused()) return;
    cleanup(
      keymap.bind(
        "shift+enter",
        () => {
          if (!untracked(composing)) props.onPrev();
        },
        { when: "always", repeat: true },
      ),
    );
    cleanup(
      keymap.bind(
        "mod+g",
        () => {
          if (!untracked(composing)) props.onNext();
        },
        { when: "always", repeat: true },
      ),
    );
    cleanup(
      keymap.bind(
        "mod+shift+g",
        () => {
          if (!untracked(composing)) props.onPrev();
        },
        { when: "always", repeat: true },
      ),
    );
  });

  // Consume Escape locally only when focused inside the find input and no upper layer blocks it.
  effect(() => {
    if (!inputFocused() || escapeBlocked()) return;
    cleanup(
      keymap.bind(
        "escape",
        () => {
          if (!untracked(composing)) props.onClose();
        },
        { when: "always" },
      ),
    );
  });

  const hasQuery = () => (props.hasSettledQuery ? props.hasSettledQuery() : props.query().trim().length > 0);
  const noMatches = () => props.total() === 0;
  const desktopButtonStyle = platform.desktop ? { width: 24, height: 24 } : undefined;

  return (
    <View
      testID={props.hostTestID ?? "find-bar-host"}
      class="pointer-events-none absolute inset-x-4 z-30 items-end"
      style={{ top: props.top() }}
    >
      <View
        testID={props.testID ?? "find-bar"}
        class={`pointer-events-auto w-full max-w-[288px] ${uiHeight(36)} flex-row items-center gap-1 px-2.5 ${POPUP}`}
        style={glassDuringResize(PLATFORM_GLASS_REGULAR)}
      >
        <Icon name="search" size={13} tone="subtle" class="shrink-0" />
        <View class="relative min-w-0 flex-1 justify-center">
          <Input
            ref={(el) => {
              inputRef = el ?? undefined;
            }}
            testID="find-in-chat-input"
            value={props.query()}
            onChange={({ value }) => props.onQueryChange(value)}
            submitBehavior="submit"
            onSubmit={() => {
              if (!untracked(composing)) props.onNext();
            }}
            onFocus={() => inputFocused.set(true)}
            onBlur={() => {
              inputFocused.set(false);
              composing.set(false);
            }}
            onCompositionChange={({ composing: now }) => composing.set(now)}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={tr("Find in conversation", "在对话中查找")}
            class={`w-full ${uiType("sm")} text-foreground caret-brand`}
          />
          <If when={!props.query() && !composing()}>
            <View class="pointer-events-none absolute inset-0 justify-center">
              <Text class={`truncate ${uiType("sm")} text-subtle`}>
                {tr("Find in conversation…", "在对话中查找…")}
              </Text>
            </View>
          </If>
        </View>
        <If when={hasQuery()}>
          <Text
            testID="find-in-chat-count"
            class={`${uiType("2xs")} shrink-0 tabular-nums px-1 ${
              props.total() > 0 ? "text-muted-foreground" : "text-destructive"
            }`}
          >
            {props.total() > 0 ? `${props.activeIndex() + 1} / ${props.total()}` : "0 / 0"}
          </Text>
        </If>
        <IconButton
          testID="find-in-chat-prev"
          icon="chevronUp"
          size="sm"
          label={tr("Previous match", "上一个匹配")}
          shortcut="shift+enter"
          disabled={noMatches()}
          style={desktopButtonStyle}
          onPress={props.onPrev}
        />
        <IconButton
          testID="find-in-chat-next"
          icon="chevronDown"
          size="sm"
          label={tr("Next match", "下一个匹配")}
          shortcut="enter"
          disabled={noMatches()}
          style={desktopButtonStyle}
          onPress={props.onNext}
        />
        <IconButton
          testID="find-in-chat-close"
          icon="x"
          size="sm"
          label={tr("Close find", "关闭查找")}
          shortcut="escape"
          style={desktopButtonStyle}
          onPress={props.onClose}
        />
      </View>
    </View>
  );
}
