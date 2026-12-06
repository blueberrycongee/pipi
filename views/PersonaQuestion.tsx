import { cleanup, createAnimatedValue, effect, reduceMotion, untracked, View } from "nsh";
import { chatStage, isTouchLayout } from "../lib/layout";
import type { ExtensionUiAnswer, ExtensionUiForm } from "../pi/protocol";
import { EASING } from "../ui/motion";
import { PipAvatarBadge, type PipPresenceScope } from "./PipPresence";
import { QuestionForm } from "./QuestionForm";

/**
 * A personal agent's elicitation as an iMessage-style interactive bubble.
 * The card is part of the conversation rather than a composer takeover, so the
 * real message bar stays visible and usable while the agent waits.
 */
export function PersonaQuestionBubble(props: {
  request: ExtensionUiForm;
  onAnswer: (id: string, answer: ExtensionUiAnswer) => void;
  presence?: PipPresenceScope;
  shortcuts?: boolean;
}) {
  const resting = untracked(reduceMotion);
  const opacity = createAnimatedValue(resting ? 1 : 0);
  const scale = createAnimatedValue(resting ? 1 : 0.97);
  const translateY = createAnimatedValue(resting ? 0 : 6);
  let playedFor = "";

  effect(() => {
    const id = props.request.id;
    if (!id || id === playedFor) return;
    playedFor = id;
    untracked(() => {
      void opacity.stop();
      void scale.stop();
      void translateY.stop();
      if (reduceMotion()) {
        opacity.set(1);
        scale.set(1);
        translateY.set(0);
        return;
      }
      opacity.set(0);
      scale.set(0.97);
      translateY.set(6);
      const move = { duration: 180, easing: EASING.out } as const;
      void opacity.timing(1, move);
      void scale.timing(1, move);
      void translateY.timing(0, move);
    });
  });

  cleanup(() => {
    void opacity.stop();
    void scale.stop();
    void translateY.stop();
  });

  const entrance = { opacity, transform: [{ translateY }, { scale }] };

  return (
    <View testID="persona-question-row" class={`${chatStage(true)} select-none pb-[1.5px] pt-3.5`}>
      <View class={`flex-row items-end ${isTouchLayout() ? "" : "gap-3"}`}>
        <If when={!isTouchLayout()}>
          <View class="w-7 shrink-0 pb-0.5" style={entrance}>
            <PipAvatarBadge presence={props.presence} rowId={() => props.request.id} testID="persona-question-avatar" />
          </View>
        </If>
        <View class="min-w-0 flex-1 items-start">
          <View
            testID="persona-question-bubble"
            class={`w-full ${isTouchLayout() ? "max-w-full" : "max-w-[540px]"} rounded-[20px] corner-squircle border border-border/80 bg-card px-4 py-3.5 shadow-raised`}
            style={entrance}
          >
            <QuestionForm request={props.request} onAnswer={props.onAnswer} shortcuts={props.shortcuts ?? true} persona />
          </View>
        </View>
      </View>
    </View>
  );
}
