import { Canvas, computed, token, View } from "nsh";
import { qrCode } from "../lib/qr";

/**
 * A QR code of `value`, `size` points square, for a phone's camera. It is
 * dark on white in both appearances (`code-ink` on `code-paper`): a reader
 * expects that contrast, and an inverted code is one many refuse. The tile's
 * padding is the quiet zone the standard asks around a code.
 */
export function QrCode(props: { value: string; size: number; label: string }) {
  const code = computed(() => qrCode(props.value));
  // Four modules of quiet zone on every side, whatever the version.
  const quiet = () => {
    const made = code();
    return made ? Math.ceil((props.size / (made.size + 8)) * 4) : 0;
  };
  return (
    <View
      class="shrink-0 items-center justify-center rounded-xl bg-code-paper"
      style={{ width: props.size, height: props.size, padding: quiet() }}
      role="image"
      accessibilityLabel={props.label}
    >
      <Canvas
        style={{ width: props.size - quiet() * 2, height: props.size - quiet() * 2 }}
        accessibilityElementsHidden
        draw={(cx, { width }) => {
          const made = code();
          if (!made) return;
          const unit = width / made.size;
          cx.fillStyle = token("code-ink");
          for (let y = 0; y < made.size; y++) {
            // A row's run of dark modules is one rectangle: no seams between neighbours.
            for (let x = 0; x < made.size; x++) {
              if (!made.modules[y * made.size + x]) continue;
              let end = x;
              while (end + 1 < made.size && made.modules[y * made.size + end + 1]) end++;
              cx.fillRect(x * unit, y * unit, (end - x + 1) * unit + 0.25, unit + 0.25);
              x = end;
            }
          }
        }}
      />
    </View>
  );
}
