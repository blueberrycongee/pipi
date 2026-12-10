import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tr } from "../lib/i18n";
import { COAT_IDS, type CoatId } from "../mascot/geometry";
import { Icon } from "../ui/Icon";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiType } from "../ui/typography";
import { coatName } from "./persona-coat";
import { PersonaAvatar } from "./PersonaAvatar";

const COLUMNS = 7;
const GAP = 4;
const INSET = 4;
const TILES = {
  sm: { box: 36, mascot: 25, class: "size-9" },
  md: { box: 40, mascot: 29, class: "size-10" },
  lg: { box: 44, mascot: 32, class: "size-11" },
} as const;

/**
 * One avatar choice under the current-avatar preview: the preset mascots and the
 * user's own image share a single card, and exactly one of them reads as chosen.
 */
export function PersonaAvatarChoices(props: {
  coat: () => CoatId;
  image?: () => string | undefined;
  onChooseCoat: (id: CoatId) => void;
  onChooseImage?: () => void;
  testID: string;
  coatTestID: (id: CoatId) => string;
  imageTestID?: string;
  tile?: keyof typeof TILES;
  /** Omit the card's own border/fill when hosted inside a `Popover` that owns the outer frame. */
  frameless?: boolean;
}) {
  const tile = TILES[props.tile ?? "sm"];
  const gridWidth = COLUMNS * tile.box + (COLUMNS - 1) * GAP + INSET * 2;
  const hasImage = () => Boolean(props.image?.());

  return (
    <View
      class={props.frameless ? "overflow-hidden" : "overflow-hidden rounded-2xl corner-squircle border-[0.5px] border-hairline bg-muted/45 dark:bg-muted/32"}
      style={{ width: props.frameless ? gridWidth : gridWidth + 1 }}
    >
      <View testID={props.testID} class="flex-row flex-wrap gap-1" style={{ width: gridWidth, padding: INSET }}>
        {COAT_IDS.map((id) => {
          const selected = () => !hasImage() && props.coat() === id;
          const label = () => coatName(id);
          return (
            <BaseButton
              testID={props.coatTestID(id)}
              role="radio"
              selected={selected()}
              accessibilityLabel={label()}
              tooltip={tip(label())}
              onPress={() => props.onChooseCoat(id)}
              class={`${tile.class} items-center justify-center rounded-xl corner-squircle border ${PRESS} ${FOCUS_RING} ${
                selected() ? "border-hairline-hover bg-card shadow-raised" : "border-transparent hover:bg-accent"
              }`}
            >
              <PersonaAvatar size={tile.mascot} coat={id} mood={selected() ? "happy" : "idle"} still={!selected()} accessibilityLabel={label()} />
            </BaseButton>
          );
        })}
      </View>
      <If when={Boolean(props.onChooseImage)}>
        <>
          <View class="mx-2.5 h-[0.5px] bg-border/80" />
          <BaseButton
            testID={props.imageTestID}
            role="radio"
            selected={hasImage()}
            accessibilityLabel={hasImage() ? tr("Change Image…", "更换图片…") : tr("Use your own image…", "使用自己的图片…")}
            onPress={() => props.onChooseImage?.()}
            class={`${uiHeight(36)} flex-row items-center gap-2 px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
          >
            <View
              class={`size-6 items-center justify-center overflow-hidden rounded-full ${
                hasImage() ? "border-[0.5px] border-hairline bg-card" : "border border-dashed border-hairline-hover"
              }`}
            >
              {hasImage() ? <PersonaAvatar avatar={props.image} size={24} framed /> : <Icon name="plus" size={11} tone="muted-foreground" />}
            </View>
            <Text class={`flex-1 ${uiType("xs")} ${hasImage() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
              {hasImage() ? tr("Your image", "自己的图片") : tr("Use your own image…", "使用自己的图片…")}
            </Text>
            {hasImage() ? <Text class={`${uiType("xs")} text-subtle`}>{tr("Change…", "更换…")}</Text> : null}
          </BaseButton>
        </>
      </If>
    </View>
  );
}
