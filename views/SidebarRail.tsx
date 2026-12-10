import { cleanup, computed, effect, keymap, Scroll, Text, untracked, View } from "nsh";
import type { KeyEvent, ScrollRef, ViewRef } from "nsh";
import { tf, tr } from "../lib/i18n";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import {
  currentView,
  ensurePersonalAgent,
  groupIdFromBoardId,
  leaveSettings,
  leaveStage,
  listedPersonalAgentIds,
  pinnedPersonalAgentIds,
  showSettings,
} from "../store/app";
import { sidebarOpen } from "../store/prefs";
import { revealGroupChat } from "../store/split";
import { openDaemonSessionTab } from "../store/tabs";
import { activeAutomationCount, openAutomations } from "../store/triggers";
import { IconButton } from "../ui/Button";
import { WALLPAPER_FROST } from "../ui/styles";
import { CreateMenuPopover } from "./CreateMenuPopover";
import { personaEntries, PersonaRailTile, type PersonaListEntry } from "./PipRow";
import {
  railScrollChanged,
  registerRailContainer,
  registerRailScroll,
  resetRailDrag,
  setRailWidth,
} from "./rail-drag";
import { cancelSidebarDrag, endMouseDrag, finishDrag, pointerResting, rowDrag, sidebarDragMove } from "./sidebar-drag";

/**
 * 92pt iMessage-style vertical Super Agent rail:
 * - Top 51pt pure window-drag strip for centered macOS traffic lights (no buttons).
 * - Scrollable middle rail showing ONLY Super Agent tiles (76×78pt squircle cards
 *   with 44pt circular avatars and 1-line truncated names), ordered identically to
 *   the expanded sidebar (`pinned` first, then `listed`) with smooth vertical
 *   drag-to-reorder and horizontal drag-to-split.
 * - Quiet centered `+` (New Super Agent) and `gear` (Settings) footer.
 */
export function SidebarRail() {
  const personas = computed<PersonaListEntry[]>(() => {
    const byId = new Map(personaEntries().map((entry) => [entry.personaId, entry]));
    const ordered: PersonaListEntry[] = [];
    for (const id of pinnedPersonalAgentIds()) {
      const entry = byId.get(id);
      if (entry) ordered.push(entry);
    }
    for (const id of listedPersonalAgentIds()) {
      const entry = byId.get(id);
      if (entry) ordered.push(entry);
    }
    return ordered;
  });
  const settingsOpen = computed(() => currentView().name === "settings");
  const automationsOpen = computed(() => currentView().name === "automations");
  const tileRefs = new Map<string, ViewRef>();

  const tileOrder = computed<string[]>(() => personas().map((p) => p.personaId));
  const personaIdSet = computed(() => [...tileOrder()].sort().join("\n"));

  effect(() => {
    if (!rowDrag()) return;
    cleanup(keymap.bind("escape", () => finishDrag(false), { when: "always" }));
  });

  effect(() => {
    if (!sidebarOpen()) cancelSidebarDrag();
  });

  let lastIdSet = untracked(personaIdSet);
  effect(() => {
    const nextSet = personaIdSet();
    if (nextSet === lastIdSet) return;
    lastIdSet = nextSet;
    if (untracked(rowDrag)) finishDrag(false);
  });

  cleanup(() => {
    cancelSidebarDrag();
    resetRailDrag();
    registerRailContainer(null);
    registerRailScroll(null);
  });

  const registerTileRef = (id: string, node: ViewRef | undefined) => {
    if (node) tileRefs.set(id, node);
    else tileRefs.delete(id);
  };

  const focusTile = (id: string) => {
    tileRefs.get(id)?.focus();
  };

  const handleTileKeyDown = (id: string, e: KeyEvent) => {
    const k = e.key;
    const order = tileOrder();
    const index = order.indexOf(id);
    if (k === "ArrowDown" && index >= 0) {
      const next = order[Math.min(order.length - 1, index + 1)];
      if (next) focusTile(next);
      return;
    }
    if (k === "ArrowUp" && index >= 0) {
      const prev = order[Math.max(0, index - 1)];
      if (prev) focusTile(prev);
      return;
    }
    if (k === "Enter") {
      const groupId = groupIdFromBoardId(id);
      if (groupId) {
        revealGroupChat(groupId);
        return;
      }
      void ensurePersonalAgent(id).then((daemonId) => {
        if (daemonId) openDaemonSessionTab(daemonId, { newTab: false });
      });
    }
  };

  return (
    <View
      ref={(node: ViewRef | undefined) => registerRailContainer(node ?? null)}
      testID="sidebar-rail"
      class={`size-full ${WALLPAPER_FROST ? "" : "bg-sidebar"}`}
      onLayout={(e) => setRailWidth(e.bounds.size.width)}
      onMouseMove={(e) => {
        if (pointerResting() && !rowDrag()) pointerResting.set(false);
        sidebarDragMove(e);
      }}
      onMouseUp={endMouseDrag}
    >
      {/* Top 51pt (58pt on Linux CSD): pure window-drag strip aligned with TopChrome. */}
      <View
        testID="sidebar-rail-titlebar"
        desktop={{ windowDrag: true }}
        class="shrink-0"
        style={{ height: effectiveTitleBarBottom() }}
      />

      {/* Scrollable middle rail: Super Agents only */}
      <Scroll
        ref={(node: ScrollRef | undefined) => registerRailScroll(node ?? null)}
        testID="sidebar-rail-scroll"
        scrollbar={false}
        class="min-h-0 flex-1"
        contentClass="items-center gap-1.5 px-2 pb-2 pt-1"
        accessibilityLabel={tr("Super Agents", "Super Agent")}
        onScroll={(e) => railScrollChanged(e.offset.y)}
      >
        <Each of={personas()} key={(p) => p.personaId}>
          {(entry) => {
            const id = entry().personaId;
            return (
              <PersonaRailTile
                persona={entry}
                tileRef={(node) => registerTileRef(id, node)}
                onKeyDown={(e) => handleTileKeyDown(id, e)}
                canReorder={() => tileOrder().length > 1}
              />
            );
          }}
        </Each>
      </Scroll>

      {/* Quiet footer: centered `+` (New menu), `bolt` (Automations) and `gear` (Settings) */}
      <View testID="sidebar-rail-footer" class="shrink-0 flex-row items-center justify-center gap-1 border-t border-sidebar-border px-1.5 py-2">
        <CreateMenuPopover
          testID="sidebar-rail-add"
          placement="top"
          align="start"
          offset={8}
          margin={8}
          tipPlacement="top"
          buttonClass="hover:bg-sidebar-accent active:bg-sidebar-accent"
        />
        <IconButton
          testID="sidebar-rail-automations"
          icon="bolt"
          size="sm"
          selected={automationsOpen()}
          onPress={() => (automationsOpen() ? leaveStage() : openAutomations({ scope: "all" }))}
          label={
            activeAutomationCount() > 0
              ? tf("Automations ({count} active)", "自动化（{count} 项运行中）", { count: activeAutomationCount() })
              : tr("Automations", "自动化")
          }
          tone={automationsOpen() ? "foreground" : "muted-foreground"}
          tipPlacement="top"
          class="hover:bg-sidebar-accent active:bg-sidebar-accent selected:bg-sidebar-accent"
        />
        <IconButton
          testID="sidebar-rail-settings"
          icon="gear"
          size="sm"
          selected={settingsOpen()}
          onPress={() => (settingsOpen() ? leaveSettings() : showSettings())}
          label={tr("Settings", "设置")}
          shortcut="mod+,"
          tone={settingsOpen() ? "foreground" : "muted-foreground"}
          tipPlacement="top"
          class="hover:bg-sidebar-accent active:bg-sidebar-accent selected:bg-sidebar-accent"
        />
      </View>
    </View>
  );
}
