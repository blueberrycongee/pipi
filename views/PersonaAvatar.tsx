import { cleanup, createAnimatedValue, effect, Image, reduceMotion, signal, untracked, View } from "nsh";
import { tr } from "../lib/i18n";
import type { CoatId, Mood } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import { appForeground, BREATH_MS } from "../ui/motion";

/**
 * A persona's circular avatar: its copied image when one is set, the Pip mascot
 * otherwise. A missing or unreadable image falls back to the mascot rather than
 * leaving an empty circle.
 */
export function PersonaAvatar(props: {
  avatar?: string | (() => string | undefined);
  size: number;
  mood?: Mood;
  still?: boolean;
  /** The persona's saved or resolved mascot coat; omitted means the app-wide Pip coat. */
  coat?: CoatId | (() => CoatId | undefined);
  /** Give a custom image its own exact `size` frame instead of filling the avatar's parent. */
  framed?: boolean;
  accessibilityLabel?: string;
  testID?: string;
}) {
  const avatar = () => (typeof props.avatar === "function" ? props.avatar() : props.avatar);
  const coat = () => (typeof props.coat === "function" ? props.coat() : props.coat);
  const failed = signal(false);
  let seen = untracked(avatar);
  effect(() => {
    if (avatar() !== seen) {
      seen = avatar();
      failed.set(false);
    }
  });
  const custom = () => Boolean(avatar()) && !failed();
  const workPulse = createAnimatedValue(1);
  effect(() => {
    void workPulse.stop();
    const working = custom() && (props.mood ?? "idle") === "work" && !(props.still ?? true) && !reduceMotion() && appForeground();
    if (!working) {
      workPulse.set(1);
      return;
    }
    void workPulse.keyframes([1, 0.94, 1], { duration: BREATH_MS / 2, easing: "easeInOut", iterations: "infinite" });
  });
  cleanup(() => void workPulse.stop());
  return (
    <If
      when={custom()}
      else={
        <View testID={props.testID} class="size-full items-center justify-center">
          <Pip size={props.size} mood={props.mood ?? "idle"} still={props.still ?? true} coat={coat()} />
        </View>
      }
    >
      <View
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel ?? tr("Super Agent avatar", "Super Agent 头像")}
        class={`overflow-hidden rounded-full bg-card ${props.framed ? "" : "size-full"}`}
        style={{ ...(props.framed ? { width: props.size, height: props.size } : {}), transform: [{ scale: workPulse }] }}
      >
        <Image src={avatar()!} class="size-full" style={{ objectFit: "cover" }} onError={() => failed.set(true)} />
      </View>
    </If>
  );
}

/** A working persona's compact running mark: its image in an exact circular frame, or its animated mascot coat. */
export function PersonaRunningAvatar(props: {
  avatar?: string | (() => string | undefined);
  coat?: CoatId | (() => CoatId | undefined);
  size: number;
  testID?: string;
}) {
  return (
    <View testID={props.testID} class="items-center justify-center" style={{ width: props.size, height: props.size }}>
      <PersonaAvatar avatar={props.avatar} coat={props.coat} size={props.size} mood="work" still={!appForeground()} framed />
    </View>
  );
}
