import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tr } from "../lib/i18n";
import { COAT_IDS, type CoatId } from "../mascot/geometry";
import { AgentLogo } from "../ui/AgentLogo";
import { Icon } from "../ui/Icon";
import { FOCUS_RING, PRESS, PRESS_SCALE } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { coatName } from "./persona-coat";
import { PersonaAvatar } from "./PersonaAvatar";

type Read<T> = T | (() => T);
const readProp = <T,>(value: Read<T> | undefined, fallback: T): T =>
  typeof value === "function" ? (value as () => T)() : value ?? fallback;

function rowsOf<T>(list: readonly T[], columns: number): T[][] {
  const rows: T[][] = [];
  for (let index = 0; index < list.length; index += columns) rows.push(list.slice(index, index + columns));
  return rows;
}

/** The configure summary's two quiet disclosure rows: look first, engine and model second. */
export function CreateSummaryCard(props: {
  coat: Read<CoatId>;
  image?: Read<string | undefined>;
  engineId: Read<string>;
  engineName: Read<string>;
  modelSummary: Read<string>;
  engineAvailable?: Read<boolean>;
  onOpenLook: () => void;
  onOpenEngine: () => void;
  testIDPrefix: string;
}) {
  const tid = props.testIDPrefix;
  const image = () => readProp(props.image, undefined as string | undefined);
  const coat = () => readProp(props.coat, "ginger" as CoatId);
  const engineId = () => readProp(props.engineId, "");
  const engineName = () => readProp(props.engineName, "");
  const modelSummary = () => readProp(props.modelSummary, "");
  const engineAvailable = () => readProp(props.engineAvailable, true);
  const lookValue = () => (image() ? tr("Custom image", "自定义图片") : coatName(coat()));
  const engineValue = () => {
    if (!engineAvailable()) return tr("No engine available", "没有可用引擎");
    return [engineName(), modelSummary()].filter(Boolean).join(" · ");
  };

  return (
    <View testID={`${tid}-summary-card`} class="w-full overflow-hidden rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/75">
      <BaseButton
        testID={`${tid}-look-row`}
        accessibilityLabel={tr("Customize look", "选择外观")}
        onPress={props.onOpenLook}
        class={`${uiHeight(40)} w-full flex-row items-center gap-2.5 px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent/70`}
      >
        <View class="size-[22px] shrink-0 items-center justify-center overflow-hidden rounded-full bg-sunken">
          <PersonaAvatar avatar={() => image()} coat={() => coat()} size={22} still framed={Boolean(image())} />
        </View>
        <Text class={`shrink-0 ${uiType("sm")} font-medium text-foreground`}>{tr("Look", "外观")}</Text>
        <View class="min-w-0 flex-1 flex-row items-center justify-end gap-1">
          <Text class={`min-w-0 truncate ${uiType("xs")} text-muted-foreground`}>{lookValue()}</Text>
          <Icon name="chevronRight" size={11} tone="subtle" />
        </View>
      </BaseButton>

      <View class="mx-3 h-[0.5px] bg-hairline" />

      <BaseButton
        testID={`${tid}-engine-row`}
        disabled={!engineAvailable()}
        accessibilityLabel={tr("Customize engine and model", "选择引擎与模型")}
        onPress={props.onOpenEngine}
        class={`${uiHeight(40)} w-full flex-row items-center gap-2.5 px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent/70 disabled:opacity-45`}
      >
        <View class="size-[18px] shrink-0 items-center justify-center">
          <AgentLogo id={engineId()} size={14} />
        </View>
        <Text class={`shrink-0 ${uiType("sm")} font-medium text-foreground`}>{tr("Engine and model", "引擎与模型")}</Text>
        <View class="min-w-0 flex-1 flex-row items-center justify-end gap-1">
          <Text testID={`${tid}-engine-summary-text`} class={`min-w-0 truncate ${uiType("xs")} text-muted-foreground`}>{engineValue()}</Text>
          <Icon name="chevronRight" size={11} tone="subtle" />
        </View>
      </BaseButton>
    </View>
  );
}

/** The roomy five-column coat picker used by the create sheet's look sub-view. */
export function CreateLookGrid(props: {
  coat: Read<CoatId>;
  image?: Read<string | undefined>;
  onChooseCoat: (id: CoatId) => void;
  onChooseImage?: () => void;
  onClearImage?: () => void;
  allowUpload?: boolean;
  testID: string;
  coatTestID: (id: CoatId) => string;
  imageTestID?: string;
  testIDPrefix: string;
}) {
  const rows = () => rowsOf(COAT_IDS, 5);
  const coat = () => readProp(props.coat, "ginger" as CoatId);
  const image = () => readProp(props.image, undefined as string | undefined);
  const hasImage = () => Boolean(image());

  return (
    <View testID={props.testID} class="w-full gap-2">
      {rows().map((row) => (
        <View class="w-full flex-row gap-2">
          {row.map((id) => {
            const selected = () => !hasImage() && coat() === id;
            const label = () => coatName(id);
            return (
              <View class="min-w-0 flex-1">
                <BaseButton
                  testID={props.coatTestID(id)}
                  role="radio"
                  selected={selected()}
                  accessibilityLabel={label()}
                  onPress={() => props.onChooseCoat(id)}
                  class={`relative h-[76px] w-full flex-col items-center justify-center gap-1 rounded-xl corner-squircle border-[0.5px] ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
                    selected() ? "border-foreground/30 bg-card shadow-field" : "border-hairline bg-card/45 hover:bg-accent/70"
                  }`}
                >
                  <View class="size-9 items-center justify-center overflow-hidden rounded-full">
                    <PersonaAvatar size={36} coat={id} mood={selected() ? "happy" : "idle"} still={!selected()} accessibilityLabel={label()} />
                  </View>
                  <Text class={`max-w-full truncate px-1 ${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{label()}</Text>
                  <If when={selected()}>
                    <View class="absolute right-1.5 top-1.5 size-2 rounded-full bg-foreground" />
                  </If>
                </BaseButton>
              </View>
            );
          })}
          {row.length < 5 ? Array.from({ length: 5 - row.length }).map(() => <View class="min-w-0 flex-1" />) : null}
        </View>
      ))}

      <If when={Boolean(props.allowUpload && props.onChooseImage)}>
        <View class="mt-1 flex-row items-center gap-2">
          <BaseButton
            testID={props.imageTestID ?? `${props.testIDPrefix}-upload-image`}
            role="radio"
            selected={hasImage()}
            accessibilityLabel={hasImage() ? tr("Replace custom image…", "替换自定义图片…") : tr("Upload custom image…", "上传自定义图片…")}
            onPress={() => props.onChooseImage?.()}
            class={`${uiHeight(34)} min-w-0 flex-1 flex-row items-center justify-center gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/60 px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent/70`}
          >
            <View class="size-[22px] items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-sunken">
              {hasImage() ? <PersonaAvatar avatar={() => image()} size={22} framed /> : <Icon name="image" size={12} tone="muted-foreground" />}
            </View>
            <Text class={`truncate ${uiType("xs")} ${hasImage() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
              {hasImage() ? tr("Replace custom image…", "替换自定义图片…") : tr("Upload custom image…", "上传自定义图片…")}
            </Text>
          </BaseButton>
          <If when={hasImage() && Boolean(props.onClearImage)}>
            <BaseButton
              testID={`${props.testIDPrefix}-clear-image`}
              accessibilityLabel={tr("Clear custom image", "清除自定义图片")}
              onPress={() => props.onClearImage?.()}
              class={`${uiHeight(34)} w-[34px] shrink-0 items-center justify-center rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/60 ${PRESS} ${FOCUS_RING} hover:bg-accent/70`}
            >
              <Icon name="x" size={12} tone="muted-foreground" />
            </BaseButton>
          </If>
        </View>
      </If>
    </View>
  );
}
