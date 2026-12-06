import { Animated, cleanup, createAnimatedValue, Easing as NativeEasing, effect, reduceMotion, token, View } from "nsh";
import type { AnimatedValue } from "nsh";
import { appForeground, LayerActive } from "./motion";

/** Test-only: hands each mounted spinner's phase value to a probe stage, as `_setPipMotionObserver` does for the mascot. */
let spinnerProbe: ((phase: AnimatedValue) => void) | null = null;
export function _setDotMatrixSpinnerProbe(probe: ((phase: AnimatedValue) => void) | null) {
  spinnerProbe = probe;
}

/**
 * A neutral dot-matrix loader: eight dots on the outer ring of a 3×3 matrix,
 * stepping clockwise in 90ms frames. Each dot is a native GPU-composited View
 * whose opacity is driven directly on the compositor (zero Canvas redraws).
 * Reduced motion holds one clean static frame.
 */
export function DotMatrixSpinner(props: { size?: number; class?: string }) {
  const layerActive = LayerActive();
  const size = () => props.size ?? 14;
  const scale = () => size() / 14;
  const frames = 8;
  const phase = createAnimatedValue(0);
  spinnerProbe?.(phase);

  effect(() => {
    if (reduceMotion() || !appForeground() || !layerActive()) {
      void phase.stop();
      phase.set(0);
      return;
    }
    phase.set(0);
    const animation = Animated.keyframes(phase, {
      keyframes: [0, frames],
      duration: frames * 90,
      easing: NativeEasing.steps(frames, "jump-end"),
      iterations: "infinite",
      frameRate: 12,
    });
    void animation.start();
    cleanup(() => animation.stop());
  });
  cleanup(() => void phase.stop());

  // Clockwise from top-center. `distance` is how many steps behind the live dot
  // this dot is: full ink, then a short two-dot tail, then the quiet matrix.
  const dots = [
    [1, 0],
    [2, 0],
    [2, 1],
    [2, 2],
    [1, 2],
    [0, 2],
    [0, 1],
    [0, 0],
  ] as const;
  const opacities = dots.map((_, index) =>
    Animated.modulo(Animated.subtract(phase, index), frames).interpolate({
      inputRange: [0, 1, 2, 3, frames - 0.001, frames],
      outputRange: [1, 0.58, 0.34, 0.2, 0.2, 1],
      extrapolate: "clamp",
    }),
  );

  return (
    <View class={props.class} style={{ width: size(), height: size() }} accessibilityElementsHidden>
      {dots.map(([col, row], i) => (
        <View
          testID="dot-matrix-spinner-dot"
          style={{
            position: "absolute",
            left: (3 + col * 4 - 1.18) * scale(),
            top: (3 + row * 4 - 1.18) * scale(),
            width: 2.36 * scale(),
            height: 2.36 * scale(),
            borderRadius: 1.18 * scale(),
            backgroundColor: token("muted-foreground"),
            opacity: opacities[i],
          }}
        />
      ))}
    </View>
  );
}
