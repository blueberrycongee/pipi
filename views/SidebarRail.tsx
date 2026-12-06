import { computed, platform, Scroll, View } from "nsh";
import type { KeyEvent, ViewRef } from "nsh";
import { tr } from "../lib/i18n";
import { SHEET_INSET, TITLE_BAR_HEIGHT, titleBarArea } from "../lib/layout";
import { currentView, ensurePersonalAgent, leaveSettings, showSettings } from "../store/app";
import { openDaemonSessionTab } from "../store/tabs";
import { IconButton } from "../ui/Button";
import { WALLPAPER_FROST } from "../ui/styles";
import { openPersonaCreate } from "./PersonaCreateDialog";
import { personaEntries, PersonaRailTile } from "./PipRow";

const leftControls = () => platform.os === "macos" || titleBarArea().left > 0;

/**
 * 92pt iMessage-style vertical Super Agent rail:
 * - Top 51pt pure window-drag strip for centered macOS traffic lights (no buttons).
 * - Scrollable middle rail showing ONLY Super Agent tiles (76×78pt squircle cards
 *   with 44pt circular avatars and 1-line truncated names).
 * - Quiet centered `+` (New Super Agent) and `gear` (Settings) footer.
 */
export function SidebarRail() {
  const personas = computed(() => personaEntries());
  const settingsOpen = computed(() => currentView().name === "settings");
  const tileRefs = new Map<string, ViewRef>();

  const tileOrder = computed<string[]>(() => personas().map((p) => p.personaId));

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
      void ensurePersonalAgent(id).then((daemonId) => {
        if (daemonId) openDaemonSessionTab(daemonId, { newTab: false });
      });
    }
  };

  return (
    <View testID="sidebar-rail" class={`size-full ${WALLPAPER_FROST ? "" : "bg-sidebar"}`}>
      {/* Top 51pt (macOS): pure window-drag strip holding ONLY the centered traffic lights. */}
      <View
        testID="sidebar-rail-titlebar"
        desktop={{ windowDrag: true }}
        class="shrink-0"
        style={{ height: leftControls() ? TITLE_BAR_HEIGHT + SHEET_INSET : 12 }}
      />

      {/* Scrollable middle rail: Super Agents only */}
      <Scroll
        testID="sidebar-rail-scroll"
        class="min-h-0 flex-1"
        contentClass="items-center gap-1.5 px-2 pb-2 pt-1"
        accessibilityLabel={tr("Super Agents", "Super Agent")}
      >
        <Each of={personas()} key={(p) => p.personaId}>
          {(entry) => {
            const id = entry().personaId;
            return (
              <PersonaRailTile
                persona={entry}
                tileRef={(node) => registerTileRef(id, node)}
                onKeyDown={(e) => handleTileKeyDown(id, e)}
              />
            );
          }}
        </Each>
      </Scroll>

      {/* Quiet footer: centered `+` (New Super Agent) and `gear` (Settings) */}
      <View testID="sidebar-rail-footer" class="shrink-0 flex-row items-center justify-center gap-2 border-t border-sidebar-border px-2 py-2">
        <IconButton
          testID="sidebar-rail-add"
          icon="plus"
          label={tr("New Super Agent", "新建 Super Agent")}
          tipPlacement="right"
          onPress={() => openPersonaCreate()}
          class="hover:bg-sidebar-accent active:bg-sidebar-accent"
        />
        <IconButton
          testID="sidebar-rail-settings"
          icon="gear"
          selected={settingsOpen()}
          onPress={() => (settingsOpen() ? leaveSettings() : showSettings())}
          label={tr("Settings", "设置")}
          shortcut="mod+,"
          tone={settingsOpen() ? "foreground" : "muted-foreground"}
          tipPlacement="right"
          class="hover:bg-sidebar-accent active:bg-sidebar-accent selected:bg-sidebar-accent"
        />
      </View>
    </View>
  );
}
