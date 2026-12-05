import { Scroll, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { DiscoveredBot } from "../lib/bot-import";
import { tf, tr } from "../lib/i18n";
import type { CoatId } from "../mascot/geometry";
import { Icon } from "../ui/Icon";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { PersonaAvatar } from "./PersonaAvatar";

/**
 * The bots found on this machine, as a grid of tiles the person ticks: a face,
 * a name and where it lives — what someone remembers a bot by, never its
 * notes (those are a Super Agent's drawer away once imported). Shared by
 * onboarding's import step and the Super Agent creation dialog's import view,
 * so both say the same things.
 *
 * The component owns no selection: the host keeps the keys, which is what lets
 * the guide's main button fall back to "Start using pipi" the moment the last
 * tick goes away. Imported bots are shown greyed and unselectable, so a re-run
 * can never create a second Super Agent from the same bot.
 */

/** A test id safe for any source id (`profile:research` → `profile-research`). */
export function botTestId(prefix: string, bot: Pick<DiscoveredBot, "source" | "sourceId">): string {
  return `${prefix}-${`${bot.source}-${bot.sourceId}`.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase()}`;
}

/**
 * How many tiles share a row: one bot sits alone in the middle, two to four
 * pair up, and five or more go three across in the guide (the dialog, half
 * as wide, keeps two).
 */
function botGridColumns(count: number, variant: "guide" | "dialog"): number {
  if (count <= 1) return 1;
  if (variant === "dialog" || count <= 4) return 2;
  return 3;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
  return rows;
}

/** One bot as a tile the whole of which is the switch: its face, its name, where it lives. */
function BotTile(props: {
  bot: DiscoveredBot;
  prefix: string;
  selected: boolean;
  imported: boolean;
  coat?: CoatId;
  single: boolean;
  onToggle: () => void;
}) {
  return (
    <BaseButton
      testID={botTestId(props.prefix, props.bot)}
      role="checkbox"
      selected={props.selected}
      disabled={props.imported}
      accessibilityLabel={props.bot.name}
      onPress={() => !props.imported && props.onToggle()}
      class={`${props.single ? "w-56" : "min-w-0 flex-1"} items-center justify-center gap-1 rounded-xl corner-squircle border px-3 pb-2.5 pt-3 ${PRESS} ${FOCUS_RING} ${
        props.selected ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
      } ${props.imported ? "opacity-55" : ""}`}
    >
      <View class="absolute right-2 top-2">
        <If
          when={!props.imported}
          else={<Text class={`${uiType("2xs")} text-subtle`}>{tr("Imported", "已导入")}</Text>}
        >
          <View
            class={`size-4 items-center justify-center rounded-full ${props.selected ? "bg-primary" : "border border-hairline bg-background/60"}`}
          >
            <If when={props.selected}>
              <Icon name="check" size={10} tone="brand-foreground" />
            </If>
          </View>
        </If>
      </View>
      <View class="size-9 items-center justify-center overflow-hidden rounded-full bg-sunken">
        <PersonaAvatar avatar={props.bot.avatarPath} coat={props.coat} size={30} still />
      </View>
      <Text class={`max-w-full truncate ${uiType("sm")} font-medium text-foreground`}>{props.bot.name}</Text>
      <Text class={`max-w-full truncate ${uiType("2xs")} text-subtle`}>{props.bot.sourceLabel}</Text>
    </BaseButton>
  );
}

export function BotImportList(props: {
  /** Every bot the scan found, in discovery order. */
  bots: () => readonly DiscoveredBot[];
  /** The keys already imported (greyed, unselectable). */
  imported?: () => ReadonlySet<string>;
  selected: () => readonly string[];
  onSelectionChange: (keys: string[]) => void;
  scanning?: () => boolean;
  scanned?: () => boolean;
  /** A distinct coat per bot with no image, so the cards read as individuals. */
  coats?: () => ReadonlyMap<string, CoatId>;
  testIDPrefix?: string;
  /** The guide's wide page (up to three across) or the creation dialog (two across). */
  variant?: "guide" | "dialog";
}) {
  const prefix = () => props.testIDPrefix ?? "bot-import";
  const variant = () => props.variant ?? "guide";
  const columns = () => botGridColumns(props.bots().length, variant());
  const imported = () => props.imported?.() ?? new Set<string>();
  const selectable = () => props.bots().filter((bot) => !imported().has(bot.key));
  const selectedSet = () => new Set(props.selected());

  const toggle = (bot: DiscoveredBot) => {
    const current = props.selected();
    props.onSelectionChange(current.includes(bot.key) ? current.filter((key) => key !== bot.key) : [...current, bot.key]);
  };

  const allSelected = () => selectable().length > 0 && selectable().every((bot) => selectedSet().has(bot.key));

  return (
    <View testID={`${prefix()}-root`} class="w-full gap-2">
      <View class="w-full flex-row items-center justify-between px-1">
        <Text class={`${uiType("2xs")} text-subtle`}>
          {props.scanning?.() && !props.scanned?.()
            ? tr("Looking around this Mac…", "正在查看这台电脑…")
            : tf("{count} found", "发现 {count} 个", { count: props.bots().length })}
        </Text>
        <If when={selectable().length > 1}>
          <BaseButton
            testID={`${prefix()}-select-all`}
            onPress={() => props.onSelectionChange(allSelected() ? [] : selectable().map((bot) => bot.key))}
            class={`rounded-full px-1.5 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
          >
            <Text class={`${uiType("2xs")} text-muted-foreground`}>{allSelected() ? tr("Clear all", "取消全选") : tr("Select all", "全选")}</Text>
          </BaseButton>
        </If>
      </View>
      <Scroll testID={`${prefix()}-grid`} class={variant() === "guide" ? "max-h-[296px]" : "max-h-64"} contentClass="w-full gap-2 p-0.5">
        {chunk(props.bots(), columns()).map((row) => (
          <View class={`w-full flex-row gap-2 ${columns() === 1 ? "justify-center" : ""}`}>
            {row.map((bot) => (
              <BotTile
                bot={bot}
                prefix={prefix()}
                selected={selectedSet().has(bot.key)}
                imported={imported().has(bot.key)}
                coat={props.coats?.().get(bot.key)}
                single={columns() === 1}
                onToggle={() => toggle(bot)}
              />
            ))}
            {Array.from({ length: columns() === 1 ? 0 : columns() - row.length }, () => (
              // An empty slot sized as a tile is (its border and padding count), so a short last row keeps the columns.
              <View class="min-w-0 flex-1 border border-transparent px-3" />
            ))}
          </View>
        ))}
      </Scroll>
      <View class="mt-0.5 w-full flex-row items-start gap-1.5 px-1">
        <Icon name="shieldLock" size={12} tone="subtle" />
        <Text class={`min-w-0 flex-1 ${uiType("2xs")} leading-relaxed text-subtle`}>
          {tr(
            "Reads only the persona and memory notes these bots keep. Your own tools are never changed, and no API key is ever read.",
            "只读取这些 Bot 的人格与记忆笔记；绝不修改原软件，也绝不读取任何 API 密钥。",
          )}
        </Text>
      </View>
    </View>
  );
}

/** The quiet line an import view shows when the scan found nothing to bring over. */
export function BotImportEmpty(props: { onBack?: () => void; testIDPrefix?: string }) {
  const prefix = () => props.testIDPrefix ?? "bot-import";
  return (
    <View testID={`${prefix()}-empty`} class="w-full items-center gap-3 rounded-xl corner-squircle border-[0.5px] border-hairline bg-sunken px-5 py-6">
      <Icon name="sparkle" size={18} tone="subtle" />
      <Text class={`text-center ${uiType("sm")} text-muted-foreground`}>
        {tr(
          "No bots to bring over on this Mac yet. pipi looks in OpenClaw, Hermes, Claude Code, OpenCode, Cursor and Codex.",
          "这台电脑上还没有可带入的 Bot。pipi 会查看 OpenClaw、Hermes、Claude Code、OpenCode、Cursor 和 Codex 的本地配置。",
        )}
      </Text>
      <If when={Boolean(props.onBack)}>
        <BaseButton
          testID={`${prefix()}-back`}
          onPress={() => props.onBack?.()}
          class={`${uiHeight(26)} items-center justify-center rounded-full bg-secondary px-3 ${PRESS} ${FOCUS_RING} hover:bg-secondary/80`}
        >
          <Text class={`${uiType("xs")} text-secondary-foreground`}>{tr("Create one by hand", "手动新建")}</Text>
        </BaseButton>
      </If>
    </View>
  );
}
