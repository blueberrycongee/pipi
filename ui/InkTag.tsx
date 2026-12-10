import { colorScheme, Text, token, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FOCUS_RING } from "./styles";

const FACE = "relative h-[22px] flex-row items-center rounded-[6px] border border-foreground/35 bg-background px-2 dark:border-foreground/30";
const PRESS = `${FOCUS_RING} transition-transform duration-120 ease-out-quint active:translate-x-px active:translate-y-px motion-reduce:transition-none`;

/**
 * One restrained letterpress tag: a hard-edged 1pt outline over a single flat
 * drop plate. Pressing moves the face toward that plate, not the plate itself.
 */
export function InkTag(props: {
  label: string;
  onPress?: () => void;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
}) {
  const label = () => <Text class="font-mono text-[11px] font-medium tabular-nums leading-none text-foreground">{props.label}</Text>;
  return (
    <View class={`relative shrink-0 self-start ${props.class ?? ""}`}>
      <View
        class="rounded-[6px]"
        accessibilityElementsHidden
        style={{
          position: "absolute",
          left: 1.5,
          top: 1.5,
          right: -1.5,
          bottom: -1.5,
          backgroundColor: token("foreground"),
          opacity: colorScheme() === "dark" ? 0.2 : 0.12,
        }}
      />
      {props.onPress ? (
        <BaseButton
          testID={props.testID}
          accessibilityLabel={props.accessibilityLabel ?? props.label}
          onPress={props.onPress}
          class={`${FACE} ${PRESS}`}
        >
          {label()}
        </BaseButton>
      ) : (
        <View testID={props.testID} class={FACE}>
          {label()}
        </View>
      )}
    </View>
  );
}
