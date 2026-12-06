import { effect, platform, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { tr } from "../lib/i18n";
import { DRAG_STRIP_HEIGHT, TITLE_BAR_HEIGHT, titleBarArea, titleBarRightPadding } from "../lib/layout";
import { fileUriToPath } from "../lib/media";
import { glassDuringResize } from "../lib/resize";
import { cancelRenaming, currentTitle, isRenaming, renameSession } from "../store/app";
import { setSidebarOpen, sidebarOpen } from "../store/prefs";
import { openDocTab } from "../store/tabs";
import { IconButton } from "../ui/Button";
import { collapsedBirthPersonaIds, registerPersonaBirthSidebarToggle } from "../ui/persona-birth";
import { Presence } from "../ui/Reveal";
import { FIELD_SURFACE, GLASS_REGULAR, POPUP } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";

const MARKDOWN_DROP_RE = /\.(md|markdown|mdown|txt)$/i;

/** Circular floating Liquid Glass pill recipe for the collapsed-sidebar rescue button. */
const EXPAND_PILL_CLASS =
  platform.os === "macos"
    ? "rounded-full border-[0.5px] border-hairline bg-popover/46 shadow-field hover:border-hairline-hover hover:bg-popover/58 active:bg-popover/64 dark:bg-popover/44 dark:shadow-field-dark dark:hover:bg-popover/56 dark:active:bg-popover/62"
    : platform.os === "windows"
      ? "rounded-full border-[0.5px] border-hairline bg-popover/76 shadow-field hover:border-hairline-hover hover:bg-popover/86 active:bg-popover/90 dark:bg-popover/72 dark:shadow-field-dark dark:hover:bg-popover/82 dark:active:bg-popover/86"
      : "rounded-full border-[0.5px] border-hairline bg-popover shadow-field hover:border-hairline-hover hover:bg-accent active:bg-accent";

const EXPAND_PILL_GLASS = () => (platform.os === "linux" ? undefined : glassDuringResize(GLASS_REGULAR));

const RENAME_PILL_TINT = platform.os === "macos" ? "bg-popover/50 dark:bg-popover/48" : "";

/** Opens any dropped Markdown/text document files in the active stage. */
export function openDroppedMarkdownFiles(uris: readonly string[]) {
  for (const uri of uris) {
    const path = fileUriToPath(uri) ?? (/^file:/i.test(uri) ? undefined : uri);
    if (path && MARKDOWN_DROP_RE.test(path)) openDocTab(path);
  }
}

/**
 * Bare invisible window-drag strip across the top of a workspace pane.
 * Zero visible fill, border, glass, or divider: it lets desktop users drag the
 * frameless window smoothly from the top edge and drop Markdown files to open
 * them, while stopping short of Windows/Linux caption controls (`titleBarArea().right`).
 */
export function TopDragStrip(props: { testID?: string; reserveRightCaption?: boolean }) {
  return (
    <If when={platform.desktop}>
      <View
        testID={props.testID}
        desktop={{ windowDrag: true }}
        class="absolute left-0 top-0 z-10"
        style={{
          height: DRAG_STRIP_HEIGHT,
          right: props.reserveRightCaption ? titleBarRightPadding(titleBarArea().right, 0) : 0,
        }}
        onFileDrop={(e) => openDroppedMarkdownFiles(e.uris)}
      />
    </If>
  );
}

/** Transient inline session rename input, mounted only while `isRenaming()` is active. */
function SessionRenameField() {
  const draft = signal(untracked(currentTitle));
  let settled = false;
  const commit = () => {
    if (settled) return;
    settled = true;
    void renameSession(untracked(draft));
  };
  effect(() => {
    if (!isRenaming()) settled = true;
  });
  return (
    <View
      testID="session-rename-pill"
      desktop={{ windowDrag: false }}
      class={`pointer-events-auto relative w-64 rounded-xl corner-squircle p-1.5 ${POPUP} ${RENAME_PILL_TINT}`}
      style={GLASS_REGULAR}
    >
      <View class="relative">
        <Input
          value={draft()}
          onChange={({ value }) => draft.set(value)}
          onSubmit={commit}
          onBlur={() => {
            if (!settled && untracked(isRenaming)) commit();
          }}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          accessibilityLabel={tr("Session name", "会话名称")}
          class={`${uiHeight(28)} w-full rounded-lg corner-squircle px-2.5 ${uiType("sm")} text-foreground caret-brand ${FIELD_SURFACE}`}
        />
        <If when={draft().length === 0}>
          <View class="pointer-events-none absolute inset-y-0 left-2.5 right-2.5 justify-center">
            <Text class={`truncate ${uiType("sm")} text-subtle`}>{tr("Name this session", "为会话命名")}</Text>
          </View>
        </If>
      </View>
    </View>
  );
}

/**
 * Collapsed-sidebar rescue affordance: mounts ONLY the minimal `sidebar` expand
 * button (with PersonaBirthLayer's target ref + unread dot) when `!sidebarOpen()`.
 * When the sidebar is open, the top of the workspace canvas has zero chrome
 * (except the transient rename field while `isRenaming()` is active).
 */
export function CollapsedSidebarToggle() {
  return (
    <>
      <View
        testID="workspace-top-chrome"
        class="pointer-events-none absolute inset-x-0 top-0 z-20 flex-row items-center"
        style={{
          height: TITLE_BAR_HEIGHT,
          paddingLeft: titleBarArea().left ? titleBarArea().left + 12 : 12,
          paddingRight: titleBarRightPadding(titleBarArea().right),
        }}
      >
        <Presence show={!sidebarOpen()} scaleFrom={0.92} class="pointer-events-auto shrink-0 flex-row items-center">
          <View
            ref={(node: ViewRef | undefined) => registerPersonaBirthSidebarToggle(node)}
            testID="sidebar-toggle-birth-target"
            desktop={{ windowDrag: false }}
            class="relative"
          >
            <IconButton
              testID="sidebar-expand"
              icon="sidebar"
              label={tr("Show sidebar", "显示侧边栏")}
              shortcut="mod+b"
              class={EXPAND_PILL_CLASS}
              style={EXPAND_PILL_GLASS()}
              onPress={() => setSidebarOpen(true)}
            />
            <If when={collapsedBirthPersonaIds().size > 0}>
              <View testID="sidebar-toggle-birth-dot" class="pointer-events-none absolute -right-0.5 -top-0.5 size-[5.5px] rounded-full bg-brand" />
            </If>
          </View>
        </Presence>
      </View>
      <If when={isRenaming()}>
        <View
          class="pointer-events-none absolute inset-x-0 z-30 items-center"
          style={{ top: 10 }}
          onPress={() => cancelRenaming()}
        >
          <SessionRenameField />
        </View>
      </If>
    </>
  );
}
