import { Text, View } from "nsh";

/**
 * A label whose width is the widest state it can show. The unseen states are
 * measured invisibly in the same layout pass, so a state change never widens
 * or narrows its control after it is already on screen.
 */
export function StableLabel(props: { text: string; states: readonly string[]; class?: string; textClass?: string }) {
  const states = [...new Set([props.text, ...props.states])];
  const textClass = props.textClass ?? "";
  return (
    <View class={`relative h-5 shrink-0 ${props.class ?? ""}`}>
      <View accessibilityElementsHidden class="pointer-events-none opacity-0">
        {states.map((state) => (
          <Text class={textClass}>{state}</Text>
        ))}
      </View>
      <View class="pointer-events-none absolute inset-0 items-center justify-center">
        <Text class={textClass}>{props.text}</Text>
      </View>
    </View>
  );
}
