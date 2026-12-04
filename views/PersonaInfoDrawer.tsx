import { cleanup, createAnimatedValue, effect, reduceMotion, Scroll, signal, Text, untracked, View } from "nsh";
import type { ContextMenuEvent } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Menu } from "nsh/desktop";
import { runsSummary, sourceIcon, standing, triggersForPersona } from "../lib/automation";
import { tf, tr } from "../lib/i18n";
import { topBarHeight } from "../lib/layout";
import type { Trigger } from "../pi/triggers";
import { activePersonaSession, currentView, focusComposer, isPersonaSession, openLocalFile, setDraft } from "../store/app";
import { backend } from "../store/backend";
import { isSplitOpen } from "../store/split";
import { automations, automationsPaused, openAutomationCreate, openAutomationDetail, personaDrawerOpen, setAutomationEnabled, setAutomationsPaused, setPersonaDrawerOpen } from "../store/triggers";
import {
  clampPersonaDrawerWidth,
  personaDrawerWidth,
  PERSONA_DRAWER_DEFAULT_WIDTH,
  PERSONA_DRAWER_MAX_WIDTH,
  PERSONA_DRAWER_MIN_WIDTH,
  setPersonaDrawerWidth,
} from "../store/prefs";
import { IconButton } from "../ui/Button";
import { Switch } from "../ui/Controls";
import { Icon, type IconName } from "../ui/Icon";
import { EASING } from "../ui/motion";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiIconSize, uiMinHeight, uiType } from "../ui/typography";
import { OwnerAvatar, personaOf, triggerMenu } from "./AutomationModal";
import { personaRunSummary } from "./PersonaHeader";
import { openPersonaPanel } from "./PersonaSettingsModal";

/** The primary pane's width from which the drawer docks beside the chat instead of over it. */
const DOCK_MIN_WIDTH = 820;

/** The drawer is open over the chat (a split, or a narrow pane): Escape closes it first. */
const overlaid = signal(false);
export const isPersonaDrawerOverlaid = () => overlaid();

/** Whether the drawer shows now: open, and the conversation in front is a Super Agent's. */
export const personaDrawerVisible = () => personaDrawerOpen() && isPersonaSession() && currentView().name === "chat";

/** ⌘⇧I: the drawer of the Super Agent in front, open or closed. Elsewhere it does nothing. */
export function togglePersonaDrawerHere() {
  if (!isPersonaSession() || currentView().name !== "chat") return;
  setPersonaDrawerOpen(!personaDrawerOpen());
}

/** One of the Super Agent's automations: a press opens it whole, the switch turns it on and off. */
function DrawerRow(props: { trigger: Trigger }) {
  const t = () => props.trigger;
  const state = () => standing(t(), automationsPaused());
  const off = () => state() === "paused" || state() === "completed";
  const line = () => {
    if (state() === "error" || state() === "stopped") return { text: tr("Error", "出错"), tone: "text-destructive" };
    if (state() === "paused") return { text: t().enabled ? tr("Paused (all)", "全局已暂停") : tr("Paused", "已暂停"), tone: "text-subtle" };
    if (state() === "completed") return { text: tr("Completed", "已完成"), tone: "text-subtle" };
    return { text: runsSummary(t(), backend().home()), tone: "text-muted-foreground" };
  };
  return (
    <View testID={`persona-drawer-automation-${t().id}`} class="relative">
      <BaseButton
        accessibilityLabel={t().name}
        onPress={() => openAutomationDetail(t().id)}
        onContextMenu={(e: ContextMenuEvent) => void Menu.popup(triggerMenu(t()), e.pagePosition)}
        class={`${uiMinHeight(48)} flex-row items-start gap-2.5 rounded-lg corner-squircle py-2 pl-2.5 pr-14 ${PRESS} ${FOCUS_RING} hover:bg-accent/60 active:bg-accent`}
      >
        <View class="pt-0.5">
          <Icon name={sourceIcon(t().source.type)} size={uiIconSize(14)} tone={off() ? "subtle" : "muted-foreground"} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`truncate ${uiType("sm")} font-medium ${off() ? "text-muted-foreground" : "text-foreground"}`}>{t().name}</Text>
          <Text class={`truncate ${uiType("xs")} ${line().tone}`}>{line().text}</Text>
        </View>
      </BaseButton>
      <View class="absolute right-2.5 top-3">
        <Switch checked={t().enabled} onChange={(on) => void setAutomationEnabled(t().id, on)} label={tf("Enable {name}", "启用 {name}", { name: t().name })} />
      </View>
    </View>
  );
}

function LinkRow(props: { testID: string; icon: IconName; label: string; detail?: string; onPress: () => void }) {
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`${uiHeight(32)} flex-row items-center gap-2 rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/60 active:bg-accent`}
    >
      <Icon name={props.icon} size={13} tone="muted-foreground" />
      <Text class={`shrink-0 ${uiType("sm")} text-foreground`}>{props.label}</Text>
      <Text class={`min-w-0 flex-1 truncate text-right ${uiType("xs")} text-subtle`}>{props.detail ?? ""}</Text>
      <Icon name="chevronRight" size={11} tone="subtle" />
    </BaseButton>
  );
}

/**
 * The Super Agent's own panel, beside its conversation: its face and name, the
 * automations that wake it — each a press from the window's automation layer
 * and a switch from on or off — and a few doors to how it runs and what it
 * remembers. Docked at the pane's right edge when there is room and no split;
 * otherwise laid over the conversation's right side, so the split's own
 * measure never moves. Mounted the first time it opens (`LazyMount` in
 * `Shell`); it hides, never unmounts, when another surface comes forward.
 */
export function PersonaInfoDrawer(props: { primaryWidth: () => number }) {
  const persona = () => activePersonaSession();
  const personaId = () => persona()?.personaId ?? "default";
  const info = () => personaOf(personaId());
  const mine = () => triggersForPersona(automations(), personaId());
  const docked = () => !isSplitOpen() && props.primaryWidth() >= DOCK_MIN_WIDTH;

  effect(() => {
    const over = personaDrawerVisible() && !docked();
    untracked(() => overlaid.set(over));
  });
  cleanup(() => overlaid.set(false));

  // Its own fade and slide, on the compositor: never a window-wide layout animation under a running chat.
  const start = untracked(personaDrawerVisible);
  const laid = signal(start);
  const opacity = createAnimatedValue(start ? 1 : 0);
  const slide = createAnimatedValue(start ? 0 : 12);
  let was = start;
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const on = personaDrawerVisible();
    if (on === was) return;
    was = on;
    const mine = ++seq;
    clearTimeout(timer);
    void opacity.stop();
    void slide.stop();
    if (untracked(reduceMotion)) {
      opacity.set(on ? 1 : 0);
      slide.set(0);
      laid.set(on);
      return;
    }
    if (on) {
      laid.set(true);
      void opacity.timing(1, { duration: 180, easing: EASING.signature });
      void slide.timing(0, { duration: 180, easing: EASING.signature });
    } else {
      void opacity.timing(0, { duration: 140, easing: EASING.exit });
      void slide.timing(12, { duration: 140, easing: EASING.exit });
      timer = setTimeout(() => {
        if (seq === mine) laid.set(false);
      }, 140);
    }
  });
  cleanup(() => clearTimeout(timer));

  // The drawer's own width: a drag on its left edge holds a live figure, and
  // the release remembers it. Double-pressing that edge returns the default.
  const dragging = signal(false);
  const hovered = signal(false);
  const liveWidth = signal<number | null>(null);
  const panX = createAnimatedValue(0);
  let startPageX = 0;
  let startWidth = PERSONA_DRAWER_DEFAULT_WIDTH;
  let lastDeltaX = 0;
  let pressClickCount = 0;
  let dragMoved = false;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let panActive = false;

  const clearHover = () => {
    if (hoverTimer !== undefined) {
      clearTimeout(hoverTimer);
      hoverTimer = undefined;
    }
  };
  cleanup(() => {
    clearHover();
    dragging.set(false);
    panActive = false;
  });

  const widthFor = (raw: number) => clampPersonaDrawerWidth(raw, props.primaryWidth());
  const drawerWidth = () => widthFor(liveWidth() ?? personaDrawerWidth());
  const updateDrag = (deltaX: number) => {
    if (!untracked(dragging)) return;
    lastDeltaX = deltaX;
    if (Math.abs(deltaX) >= 4) dragMoved = true;
    liveWidth.set(widthFor(startWidth - deltaX));
  };
  const finishDrag = (deltaX = lastDeltaX) => {
    if (!untracked(dragging)) return;
    dragging.set(false);
    panActive = false;
    clearHover();
    hovered.set(false);
    const next = widthFor(startWidth - deltaX);
    liveWidth.set(null);
    setPersonaDrawerWidth(next);
  };
  const resetWidth = () => setPersonaDrawerWidth(PERSONA_DRAWER_DEFAULT_WIDTH);

  const askInChat = () => {
    setDraft(tr("Set up an automation for me: ", "帮我建一个自动化："));
    focusComposer();
  };
  const add = () =>
    void Menu.popup([
      { label: tf("Ask {name} in Chat", "在对话中让 {name} 创建", { name: info().name }), onSelect: askInChat },
      { label: tr("Set One Up by Hand…", "手动新建…"), onSelect: () => openAutomationCreate({ personaId: personaId() }) },
    ]);
  const openFile = (file: "PERSONA.md" | "MEMORY.md") => {
    const cwd = persona()?.cwd;
    if (cwd) void openLocalFile(`${cwd.replace(/\/$/, "")}/${file}`);
  };

  return (
    <View
      testID="persona-info-drawer"
      class={`${
        docked()
          ? "relative shrink-0 flex-col border-l border-border bg-background"
          : "absolute bottom-0 right-0 z-30 flex-col border-l border-hairline bg-popover shadow-popover"
      }`}
      style={{
        ...(laid() ? {} : { display: "none" }),
        width: drawerWidth(),
        ...(docked() ? { paddingTop: topBarHeight() } : { top: topBarHeight() }),
        opacity,
        transform: [{ translateX: slide }],
      }}
    >
      {/* Its left edge is the handle: 9pt of hit area riding the border, one
          quiet line while hovered or dragged. Never a layout animation. */}
      <View
        testID="persona-drawer-sash-hit"
        role="adjustable"
        focusable={false}
        desktop={{ windowDrag: false }}
        accessibilityLabel={tr("Super Agent panel width", "Super Agent 面板宽度")}
        accessibilityValue={{
          min: PERSONA_DRAWER_MIN_WIDTH,
          max: Math.min(PERSONA_DRAWER_MAX_WIDTH, Math.max(PERSONA_DRAWER_MIN_WIDTH, Math.floor(props.primaryWidth() * 0.55))),
          now: drawerWidth(),
        }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={({ actionName }) => {
          if (actionName === "increment") setPersonaDrawerWidth(drawerWidth() + 24);
          else if (actionName === "decrement") setPersonaDrawerWidth(drawerWidth() - 24);
        }}
        style={
          dragging()
            ? { position: "absolute", top: 0, bottom: 0, left: -2000, right: -2000, zIndex: 40, cursor: "col-resize" }
            : { position: "absolute", top: 0, bottom: 0, left: -4, width: 9, zIndex: 25, cursor: "col-resize" }
        }
        onMouseEnter={() => {
          if (dragging()) return;
          clearHover();
          hoverTimer = setTimeout(() => {
            hoverTimer = undefined;
            hovered.set(true);
          }, 120);
        }}
        onMouseLeave={() => {
          clearHover();
          if (!dragging()) hovered.set(false);
        }}
        onMouseMove={(e) => {
          if (!dragging()) return;
          if (e.pressedButton === null) {
            if (!panActive) finishDrag();
            return;
          }
          updateDrag(e.pagePosition.x - startPageX);
        }}
        onPressDown={(e) => {
          clearHover();
          pressClickCount = e.clickCount;
          startPageX = e.pagePosition.x;
          startWidth = drawerWidth();
          lastDeltaX = 0;
          dragMoved = false;
          panActive = false;
          liveWidth.set(startWidth);
          dragging.set(true);
        }}
        onPressUp={() => {
          if (panActive) return;
          finishDrag();
          if (pressClickCount >= 2 && !dragMoved) resetWidth();
        }}
        onTouchMove={(e) => updateDrag(e.pageX - startPageX)}
        onTouchEnd={(e) => {
          if (panActive) return;
          finishDrag(e.pageX - startPageX);
          if (pressClickCount >= 2 && !dragMoved) resetWidth();
        }}
        onTouchCancel={() => {
          if (!panActive) finishDrag();
        }}
        pan={{ x: panX }}
        panActivation={{ activeOffsetX: 4 }}
        onPanStart={() => {
          panActive = true;
        }}
        onPanEnd={(e) => {
          panActive = false;
          panX.set(0);
          finishDrag(e.translation.x);
          if (pressClickCount >= 2 && !dragMoved) resetWidth();
        }}
      />
      {/* The drawer's own left edge, never the hit area's: the hit area spans the
          window while dragged, so a line inside it would ride its far edge. */}
      <View
        testID="persona-drawer-sash-line"
        class={`pointer-events-none absolute inset-y-0 left-0 z-45 w-[1.5px] transition-opacity duration-150 ${
          dragging() ? "bg-brand/50" : "bg-foreground/15"
        }`}
        style={{ opacity: dragging() || hovered() ? 1 : 0 }}
      />
      <View testID={docked() ? "persona-info-drawer-docked" : "persona-info-drawer-overlay"} class="flex-row items-center justify-between px-3 pb-1 pt-2">
        <IconButton testID="persona-drawer-settings" icon="gear" size="sm" label={tr("Super Agent Settings", "Super Agent 设置")} onPress={openPersonaPanel} />
        <IconButton testID="persona-drawer-close" icon="x" size="sm" label={tr("Close Panel", "关闭面板")} shortcut="mod+shift+i" onPress={() => setPersonaDrawerOpen(false)} />
      </View>
      <Scroll class="min-h-0 flex-1" contentClass="gap-5 px-3 pb-6">
        <View class="items-center gap-2 pt-1">
          <OwnerAvatar personaId={personaId()} size={64} />
          <Text testID="persona-drawer-name" class={`max-w-full truncate ${uiType("lg")} font-semibold text-foreground`}>
            {persona()?.title || info().name}
          </Text>
          <If when={persona()?.description?.trim()}>
            <Text class={`line-clamp-2 text-center ${uiType("xs")} leading-relaxed text-muted-foreground`}>{persona()?.description}</Text>
          </If>
        </View>

        <View class="gap-1">
          <View class="flex-row items-center justify-between pl-2.5">
            <Text class={`${uiType("xs")} font-medium text-subtle`}>{tr("Automations", "自动化")}</Text>
            <IconButton testID="persona-drawer-add" icon="plus" size="sm" label={tr("New Automation", "新建自动化")} onPress={add} />
          </View>
          <If when={automationsPaused()}>
            <BaseButton
              testID="persona-drawer-resume"
              accessibilityLabel={tr("Resume All", "全部恢复")}
              onPress={() => void setAutomationsPaused(false)}
              class={`${uiHeight(28)} flex-row items-center gap-1.5 rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/60`}
            >
              <View class="size-1.5 rounded-full bg-warning" />
              <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-muted-foreground`}>{tr("All automations are paused", "全部自动化已暂停")}</Text>
              <Text class={`shrink-0 ${uiType("xs")} font-medium text-foreground`}>{tr("Resume All", "全部恢复")}</Text>
            </BaseButton>
          </If>
          <If
            when={mine().length > 0}
            else={
              <Text testID="persona-drawer-empty" class={`px-2.5 py-1 ${uiType("xs")} text-subtle`}>
                {tf("Ask {name} in chat to watch something for you.", "在对话里让 {name} 帮你盯着点什么。", { name: info().name })}
              </Text>
            }
          >
            <View testID="persona-drawer-automations" class="rounded-xl corner-squircle border-[0.5px] border-hairline p-1">
              <Each of={mine()} key={(trigger) => trigger.id}>
                {(trigger) => <DrawerRow trigger={trigger()} />}
              </Each>
            </View>
          </If>
        </View>

        <View class="gap-0.5 border-t border-border/60 pt-3">
          <LinkRow testID="persona-drawer-engine" icon="gear" label={tr("Engine", "运行引擎")} detail={personaRunSummary()} onPress={openPersonaPanel} />
          <LinkRow testID="persona-drawer-persona-md" icon="file" label="PERSONA.md" onPress={() => openFile("PERSONA.md")} />
          <LinkRow testID="persona-drawer-memory-md" icon="file" label="MEMORY.md" onPress={() => openFile("MEMORY.md")} />
        </View>
      </Scroll>
    </View>
  );
}
