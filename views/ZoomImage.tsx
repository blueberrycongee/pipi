import { cleanup, createAnimatedValue, effect, Image, keymap, platform, reduceMotion, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { ContextMenuEvent, GestureResponderEvent, KeyEvent, PinchEvent, PressEvent, ViewRef, ViewStyle, WheelEvent } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Menu } from "nsh/desktop";
import { tr, tf } from "../lib/i18n";
import { fitImageBox, type ImageDimensions } from "../lib/image-size";
import { clampPan, clampZoom, maxZoom, sampleBezier, stepZoom, toggleZoom, wheelScale, zoomAtPoint, zoomPercent } from "../lib/image-zoom";
import { fileUriToPath } from "../lib/media";
import { glassDuringResize } from "../lib/resize";
import { copyImage, type ImageSource } from "../store/image-actions";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { LayerActive } from "../ui/Reveal";
import { FOCUS_RING, GLASS_PILL_SURFACE, PLATFORM_GLASS_CLEAR, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiType } from "../ui/typography";
import { LIGHTBOX_HUD_INTERACTIVE, LIGHTBOX_HUD_SURFACE, setZoomStagePanning, zoomStageSafeY } from "../ui/Zoom";
import { copyLocationItems, imageMenuItems, openMediaItems } from "./MediaMenu";

/**
 * The zoom layer's image viewer: either a fixed-box viewport (for standalone
 * stages and tests) or a full-stage lightbox filling the window sheet —
 *
 * - opens fitted cleanly to the live stage, resizing with the window;
 * - the wheel or a pinch zooms at the pointer, continuously, expanding across
 *   the full stage when magnified;
 * - a drag pans what no longer fits;
 * - a double press dives to the picture's own pixels and back to the fit;
 * - when viewing a photo from a multi-image stream, `←` / `→` (at fit, or
 *   with Cmd/Ctrl / `[` / `]`), side chevrons, and the bottom thumbnail
 *   filmstrip switch smoothly between neighboring photos;
 * - `+` / `−` / `0` and the bottom zoom pill step, read out, and reset scale
 *   without ever covering image pixels in stage mode.
 *
 * The transform is the compositor's (`scale` + `translate` on animated values,
 * origin the top left corner: `screen = content × z + t`); gestures only set
 * values, so a stream of wheel or pinch events never re-renders — the
 * readout's one text aside.
 */

const ZOOM_MS = 180;
/** Subtle settle when switching between gallery photos. */
const SWITCH_MS = 110;
/** The curve zoom transitions play, sampled in `interrupt` with the same math. */
const ZOOM_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
/** A press this soon after a drag ended is the drag's tail, not a click. */
const DRAG_TAIL_MS = 250;
/** Two presses within this long and this far are a double press. */
const DOUBLE_MS = 350;
const DOUBLE_PT = 8;
/** A drag starts past this many points, so a clicking hand's tremor pans nothing. */
const DRAG_PT = 3;

export interface ZoomGalleryEntry {
  id: string;
  /** An already cheap source string, or a lazy resolver for a heavyweight inline payload. */
  src: string | (() => string);
  title?: string;
}

function estimateStageSize(): ImageDimensions {
  const win = untracked(windowSize);
  const w = Math.max(320, win.width || 1120);
  const h = Math.max(240, win.height || 820);
  return { width: w, height: h };
}

export function ZoomImage(props: {
  item?: ImageSource;
  src: string;
  title?: string;
  natural?: ImageDimensions;
  /** Explicit fixed viewport box (standalone stage mode). Omit to fill the live lightbox stage. */
  box?: ImageDimensions;
  /** Optional ordered image strip for multi-image navigation in stage mode. */
  gallery?: readonly ZoomGalleryEntry[];
  activeIndex?: number;
  canPrev?: boolean;
  canNext?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
  onSelectIndex?: (index: number) => void;
  onMeasureNatural?: (dims: ImageDimensions) => void;
  onClose?: () => void;
}) {
  const isStage = () => props.box === undefined;
  const hasGallery = () => (props.gallery?.length ?? 0) > 1;
  const stageSize = signal<ImageDimensions>(estimateStageSize());
  /** What the picture itself said on load, for when no metadata knew it. */
  const measured = signal<ImageDimensions | undefined>(undefined);
  const measurementHidden = signal(false);

  const natural = () => props.natural ?? measured();

  const contentBox = (): ImageDimensions => {
    if (props.box) return props.box;
    const s = stageSize();
    // Reserve uniform symmetric gutters around the fitted photo so both single-image
    // and multi-image lightboxes lock strictly to (windowW/2, windowH/2).
    const padX = platform.desktop ? (hasGallery() ? 144 : 64) : 16;
    const padY = platform.desktop ? zoomStageSafeY() * 2 : hasGallery() ? 112 : 88;
    const maxWidth = Math.max(160, Math.floor(s.width - padX));
    const maxHeight = Math.max(120, Math.floor(s.height - padY));
    return fitImageBox(natural(), {
      maxWidth,
      maxHeight,
      fallback: { width: Math.min(maxWidth, 840), height: Math.min(maxHeight, 560) },
      upscale: false,
    });
  };

  const viewBox = (): ImageDimensions => props.box ?? stageSize();
  const fitOrigin = () => {
    const c = contentBox();
    const v = viewBox();
    return {
      x: Math.max(0, (v.width - c.width) / 2),
      y: Math.max(0, (v.height - c.height) / 2),
    };
  };

  const naturalScale = () => {
    const n = natural();
    const c = contentBox();
    return n && n.width > 0 && c.width > 0 ? n.width / c.width : 1;
  };
  const fitScale = () => {
    const n = natural();
    const c = contentBox();
    return n && n.width > 0 ? c.width / n.width : 1;
  };
  const maxZ = () => maxZoom(naturalScale());

  const initialFit = untracked(fitOrigin);
  const initialPose = clampPan({ z: 1, tx: 0, ty: 0 }, untracked(contentBox), untracked(viewBox));
  const zv = createAnimatedValue(initialPose.z);
  const txv = createAnimatedValue(initialPose.tx - initialFit.x);
  const tyv = createAnimatedValue(initialPose.ty - initialFit.y);
  const imageOpacity = createAnimatedValue(1);
  /** The zoom as it stands — the target while a transition is flying. */
  let z = initialPose.z;
  let tx = initialPose.tx;
  let ty = initialPose.ty;
  const percent = signal(zoomPercent(1, untracked(fitScale)));
  const zoomed = signal(false);
  const panning = signal(false);

  const deltaX = (absTx: number) => absTx - untracked(fitOrigin).x;
  const deltaY = (absTy: number) => absTy - untracked(fitOrigin).y;

  function readout() {
    percent.set(zoomPercent(z, untracked(fitScale)));
    zoomed.set(z > 1.001);
  }

  // ── Zoom state transitions ────────────────────────────────────────────────

  let viewportRef: ViewRef | undefined;
  let anim: { z0: number; tx0: number; ty0: number; at: number } | undefined;

  /** Interrupts a running zoom transition where it visibly is, so what comes next picks it up without a jump. */
  function interrupt() {
    if (!anim) return;
    const t = Math.min(1, (Date.now() - anim.at) / ZOOM_MS);
    const e = sampleBezier(ZOOM_EASE, t);
    const zNow = anim.z0 + (z - anim.z0) * e;
    const txNow = anim.tx0 + (tx - anim.tx0) * e;
    const tyNow = anim.ty0 + (ty - anim.ty0) * e;
    anim = undefined;
    void zv.stop();
    void txv.stop();
    void tyv.stop();
    z = zNow;
    tx = txNow;
    ty = tyNow;
    zv.set(z);
    txv.set(deltaX(tx));
    tyv.set(deltaY(ty));
  }

  /** Lands the zoom at `next`: at once for a gesture, in a short settle for buttons, keys and double presses. */
  function land(next: { z: number; tx: number; ty: number }, animated: boolean) {
    const z0 = z;
    const tx0 = tx;
    const ty0 = ty;
    z = next.z;
    tx = next.tx;
    ty = next.ty;
    const targetDx = deltaX(tx);
    const targetDy = deltaY(ty);
    if (animated && !untracked(reduceMotion)) {
      const mine = (anim = { z0, tx0, ty0, at: Date.now() });
      void Promise.all([
        zv.timing(z, { duration: ZOOM_MS, easing: ZOOM_EASE }),
        txv.timing(targetDx, { duration: ZOOM_MS, easing: ZOOM_EASE }),
        tyv.timing(targetDy, { duration: ZOOM_MS, easing: ZOOM_EASE }),
      ]).then(() => {
        if (anim === mine) anim = undefined;
      });
    } else {
      anim = undefined;
      zv.set(z);
      txv.set(targetDx);
      tyv.set(targetDy);
    }
    readout();
  }

  /** Zooms to `z1` keeping the content point under (`ax`, `ay`) there. */
  function applyZoom(z1raw: number, ax: number, ay: number, animated: boolean) {
    interrupt();
    const z1 = clampZoom(z1raw, untracked(maxZ));
    land(zoomAtPoint({ z, tx, ty }, z1, ax, ay, untracked(contentBox), untracked(viewBox)), animated);
  }

  const center = () => {
    const v = untracked(viewBox);
    return { x: v.width / 2, y: v.height / 2 };
  };

  function focusViewport() {
    viewportRef?.focus();
    queueMicrotask(() => viewportRef?.focus());
  }

  function zoomAtCenter(scale: number) {
    const c = center();
    applyZoom(scale, c.x, c.y, true);
    focusViewport();
  }

  function stepBy(dir: 1 | -1) {
    const z1 = stepZoom(z, dir, untracked(naturalScale), untracked(maxZ));
    if (z1 === z) return;
    zoomAtCenter(z1);
  }

  function resetToFit() {
    if (z === 1) return;
    interrupt();
    land(clampPan({ z: 1, tx: 0, ty: 0 }, untracked(contentBox), untracked(viewBox)), true);
    focusViewport();
  }

  function currentImage(): ImageSource {
    const { item, src, title } = props;
    const path = item?.path ?? fileUriToPath(src) ?? (/^(?:\/|[a-z]:[\\/])/i.test(src) ? src : undefined);
    const remoteUrl = item?.remoteUrl ?? (/^https:\/\//i.test(src) ? src : undefined);
    return { ...item, src, title, path, remoteUrl };
  }

  function onContextMenu(e: ContextMenuEvent) {
    const item = currentImage();
    const open = openMediaItems(item);
    const actual = naturalScale();
    void Menu.popup([
      ...imageMenuItems(item),
      ...copyLocationItems(item),
      open.length > 0 && { type: "separator" },
      ...open,
      { type: "separator" },
      { label: tr("Zoom In", "放大"), disabled: z >= maxZ(), onSelect: () => stepBy(1) },
      { label: tr("Zoom Out", "缩小"), disabled: z <= 1.001, onSelect: () => stepBy(-1) },
      {
        label: tr("Actual Size", "实际大小"),
        disabled: !natural() || actual < 1 || Math.abs(z - actual) < 0.001,
        onSelect: () => zoomAtCenter(naturalScale()),
      },
      { label: tr("Fit to Window", "适应窗口"), disabled: z <= 1.001, onSelect: resetToFit },
    ], e.pagePosition);
  }

  // Reset zoom cleanly when switching images, while keeping `viewportRef` mounted & focused.
  let trackedSrc = untracked(() => props.src);
  let waitingForNatural = false;

  function revealSwitchedImage(dimmed: boolean) {
    if (reduceMotion()) {
      imageOpacity.set(1);
      return;
    }
    if (dimmed) imageOpacity.set(0.72);
    void imageOpacity.timing(1, { duration: SWITCH_MS, easing: ZOOM_EASE });
  }

  effect(() => {
    const nextSrc = props.src;
    if (nextSrc === trackedSrc) return;
    trackedSrc = nextSrc;
    untracked(() => {
      interrupt();
      drag = undefined;
      panning.set(false);
      if (isStage()) setZoomStagePanning(false);
      measured.set(undefined);
      const nextPose = clampPan({ z: 1, tx: 0, ty: 0 }, contentBox(), viewBox());
      z = nextPose.z;
      tx = nextPose.tx;
      ty = nextPose.ty;
      zv.set(z);
      txv.set(deltaX(tx));
      tyv.set(deltaY(ty));
      readout();
      void imageOpacity.stop();
      waitingForNatural = true;
      measurementHidden.set(true);
      imageOpacity.set(0);
      if (natural()) {
        waitingForNatural = false;
        measurementHidden.set(false);
        revealSwitchedImage(true);
      }
    });
  });

  // Re-center / re-clamp seamlessly when stage size or natural dimensions update.
  effect(() => {
    const c = contentBox();
    const v = viewBox();
    // Subscribe to natural() so readout updates as soon as metadata or onLoad arrives.
    const hasNatural = natural() !== undefined;
    untracked(() => {
      if (anim) interrupt();
      const clamped = clampPan({ z: clampZoom(z, maxZ()), tx, ty }, c, v);
      if (Math.abs(clamped.z - z) > 0.0005 || Math.abs(clamped.tx - tx) > 0.5 || Math.abs(clamped.ty - ty) > 0.5) {
        z = clamped.z;
        tx = clamped.tx;
        ty = clamped.ty;
      }
      zv.set(z);
      txv.set(tx - fitOrigin().x);
      tyv.set(ty - fitOrigin().y);
      readout();
      if (waitingForNatural && hasNatural) {
        waitingForNatural = false;
        measurementHidden.set(false);
        revealSwitchedImage(false);
      }
    });
  });

  // ── Gestures ──────────────────────────────────────────────────────────────

  function onWheel(e: WheelEvent) {
    const factor = wheelScale(e.delta.y, e.deltaMode);
    if (factor === 1) return;
    applyZoom(z * factor, e.position.x, e.position.y, false);
  }

  function onPinch(e: PinchEvent) {
    if (!e.delta) return;
    applyZoom(z * (1 + e.delta), e.position.x, e.position.y, false);
  }

  let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | undefined;
  let lastDragEndAt = 0;
  let lastPressAt = 0;
  let lastPressX = 0;
  let lastPressY = 0;

  function panTo(tx1: number, ty1: number) {
    const next = clampPan({ z, tx: tx1, ty: ty1 }, untracked(contentBox), untracked(viewBox));
    tx = next.tx;
    ty = next.ty;
    txv.set(deltaX(tx));
    tyv.set(deltaY(ty));
  }

  function moveDrag(x: number, y: number) {
    if (!drag) return;
    const dx = x - drag.x;
    const dy = y - drag.y;
    if (!drag.moved && Math.abs(dx) < DRAG_PT && Math.abs(dy) < DRAG_PT) return;
    if (!drag.moved) {
      drag.moved = true;
      panning.set(true);
      if (isStage()) setZoomStagePanning(true);
    }
    panTo(drag.tx + dx, drag.ty + dy);
  }

  function endDrag() {
    if (!drag) return;
    if (drag.moved) {
      lastDragEndAt = Date.now();
      panning.set(false);
      if (isStage()) setZoomStagePanning(false);
    }
    drag = undefined;
  }

  function isInsideImage(x: number, y: number): boolean {
    const c = untracked(contentBox);
    return x >= tx && x <= tx + c.width * z && y >= ty && y <= ty + c.height * z;
  }

  let touchActive = false;

  function onTouchStart(e: GestureResponderEvent) {
    touchActive = true;
    if (isStage() && z <= 1.001 && !isInsideImage(e.locationX, e.locationY)) return;
    interrupt();
    drag = { x: e.locationX, y: e.locationY, tx, ty, moved: false };
  }

  function onTouchMove(e: GestureResponderEvent) {
    if (drag) moveDrag(e.locationX, e.locationY);
  }

  function onTouchEnd() {
    touchActive = false;
    endDrag();
  }

  function onPress(e: PressEvent) {
    if (drag?.moved) return;
    const now = Date.now();
    if (now - lastDragEndAt < DRAG_TAIL_MS) {
      lastPressAt = 0;
      return;
    }
    if (isStage() && !isInsideImage(e.position.x, e.position.y)) {
      lastPressAt = 0;
      props.onClose?.();
      return;
    }
    const near = Math.abs(e.position.x - lastPressX) < DOUBLE_PT && Math.abs(e.position.y - lastPressY) < DOUBLE_PT;
    if (lastPressAt && now - lastPressAt < DOUBLE_MS && near) {
      lastPressAt = 0;
      const z1 = toggleZoom(z, untracked(naturalScale), untracked(maxZ));
      applyZoom(z1, e.position.x, e.position.y, true);
      return;
    }
    lastPressAt = now;
    lastPressX = e.position.x;
    lastPressY = e.position.y;
  }

  function onKeyDown(e: KeyEvent) {
    const key = e.key;
    if (key === "Escape") {
      props.onClose?.();
      return;
    }
    if (key === "+" || key === "=") return stepBy(1);
    if (key === "-" || key === "_") return stepBy(-1);
    if (key === "0") return resetToFit();
    const navChord = e.modifiers.platform || e.modifiers.control;
    if (key === "[" || (key === "ArrowLeft" && (z <= 1.001 || navChord))) {
      if (props.canPrev) props.onPrev?.();
      return;
    }
    if (key === "]" || (key === "ArrowRight" && (z <= 1.001 || navChord))) {
      if (props.canNext) props.onNext?.();
      return;
    }
    if (key === "Home" && z <= 1.001 && hasGallery()) {
      props.onSelectIndex?.(0);
      return;
    }
    if (key === "End" && z <= 1.001 && hasGallery()) {
      props.onSelectIndex?.((props.gallery?.length ?? 1) - 1);
      return;
    }
    const step = e.modifiers.shift ? 240 : 80;
    if (key === "ArrowLeft") return panBy(step, 0);
    if (key === "ArrowRight") return panBy(-step, 0);
    if (key === "ArrowUp") return panBy(0, step);
    if (key === "ArrowDown") return panBy(0, -step);
  }

  function panBy(dx: number, dy: number) {
    if (z <= 1) return;
    interrupt();
    panTo(tx + dx, ty + dy);
  }

  // The keyboard plays on the viewport: it takes the focus as the layer opens.
  // The window's own focus chain is only ready a beat after mount (an earlier
  // `focus()` reports yet types nowhere), so the ask repeats until it lands.
  const focused = signal(false);
  const active = LayerActive();
  effect(() => {
    if (!platform.desktop || !active() || !focused()) return;
    cleanup(keymap.bind("mod+c", () => void copyImage(currentImage()), { forFocus: true, when: "notEditing" }));
  });
  effect(() => {
    const timers = [0, 80, 200, 400].map((ms) =>
      setTimeout(() => {
        if (!focused()) viewportRef?.focus();
      }, ms),
    );
    cleanup(() => timers.forEach(clearTimeout));
  });

  cleanup(() => {
    if (isStage()) setZoomStagePanning(false);
    void zv.stop();
    void txv.stop();
    void tyv.stop();
    void imageOpacity.stop();
  });

  const cursor = () => (panning() ? "grabbing" : zoomed() ? "grab" : "zoom-in");
  const stageViewportCursor = () => (panning() ? "grabbing" : zoomed() ? "grab" : "default");
  const atMaxZoom = () => percent() >= zoomPercent(maxZ(), fitScale());
  const compactGalleryHud = () => stageSize().width < 680;
  const filmstripWidth = () => {
    const count = props.gallery?.length ?? 0;
    const contentW = count * 44 + Math.max(0, count - 1) * 6 + 12;
    const sideReserve = compactGalleryHud() ? 88 : 152;
    const maxStripW = Math.max(100, Math.floor(stageSize().width - sideReserve * 2));
    return Math.min(contentW, maxStripW);
  };

  const stageZoomPill = (compact = false) => (
    <View class={`h-9 flex-row items-center gap-0.5 rounded-full px-1 ${LIGHTBOX_HUD_SURFACE}`} testID="zoom-controls">
      <If when={!compact}>
        <IconButton
          icon="minus"
          size="sm"
          tone="lightbox-ink"
          class={`rounded-full ${LIGHTBOX_HUD_INTERACTIVE}`}
          label={tr("Zoom out", "缩小")}
          tipPlacement="top"
          disabled={!zoomed()}
          onPress={() => stepBy(-1)}
        />
      </If>
      <BaseButton
        onPress={resetToFit}
        disabled={!zoomed()}
        accessibilityLabel={tr("Reset zoom", "重置缩放")}
        tooltip={zoomed() ? tip(tr("Reset zoom", "重置缩放"), "0", "top") : undefined}
        class={`h-7 min-w-[44px] items-center justify-center rounded-full px-1.5 ${PRESS} ${PRESS_SCALE} ${LIGHTBOX_HUD_INTERACTIVE} disabled:opacity-75`}
      >
        <Text class={`text-center ${uiType("xs")} font-medium tabular-nums text-lightbox-ink`}>{`${percent()}%`}</Text>
      </BaseButton>
      <If when={!compact}>
        <IconButton
          icon="plus"
          size="sm"
          tone="lightbox-ink"
          class={`rounded-full ${LIGHTBOX_HUD_INTERACTIVE}`}
          label={tr("Zoom in", "放大")}
          tipPlacement="top"
          disabled={atMaxZoom()}
          onPress={() => stepBy(1)}
        />
      </If>
    </View>
  );

  const zoomPill = (surfaceClass: string, surfaceStyle?: ViewStyle) => (
    <View class={`flex-row items-center gap-0.5 rounded-full px-1 py-0.5 ${surfaceClass}`} style={surfaceStyle} testID="zoom-controls">
      <IconButton icon="minus" size="sm" tone="foreground" class="rounded-full" label={tr("Zoom out", "缩小")} tipPlacement={isStage() ? "top" : "bottom"} disabled={!zoomed()} onPress={() => stepBy(-1)} />
      <BaseButton
        onPress={resetToFit}
        disabled={!zoomed()}
        accessibilityLabel={tr("Reset zoom", "重置缩放")}
        tooltip={zoomed() ? tip(tr("Reset zoom", "重置缩放"), "0", isStage() ? "top" : "bottom") : undefined}
        class={`rounded-full px-1.5 py-0.5 ${PRESS} ${PRESS_SCALE} hover:bg-accent/45 disabled:opacity-65`}
      >
        <Text class={`${uiType("xs")} tabular-nums text-foreground/80`}>{`${percent()}%`}</Text>
      </BaseButton>
      <IconButton icon="plus" size="sm" tone="foreground" class="rounded-full" label={tr("Zoom in", "放大")} tipPlacement={isStage() ? "top" : "bottom"} disabled={atMaxZoom()} onPress={() => stepBy(1)} />
    </View>
  );

  // ── Standalone Fixed-Box Mode (ZoomStage / unit stages) ───────────────────

  if (!isStage()) {
    const fixedBox = props.box!;
    const showPill = fixedBox.width >= 220 && fixedBox.height >= 140;
    return (
      <View class="w-full items-center justify-center">
        <View
          ref={(r) => {
            viewportRef = r;
          }}
          testID="zoom-image-viewport"
          focusable
          captureKeys={["Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]}
          accessibilityLabel={props.title ?? tr("Image preview", "图片预览")}
          class="overflow-hidden rounded-lg corner-squircle bg-sunken"
          style={{ width: fixedBox.width, height: fixedBox.height, cursor: cursor() }}
          onWheel={onWheel}
          onPinch={onPinch}
          onPress={onPress}
          onPressDown={(e) => {
            if (touchActive) return;
            interrupt();
            drag = { x: e.position.x, y: e.position.y, tx, ty, moved: false };
          }}
          onMouseUp={endDrag}
          onMouseLeave={endDrag}
          onMouseMove={(e) => {
            if (!drag) return;
            if (e.pressedButton !== "left") return endDrag();
            moveDrag(e.position.x, e.position.y);
          }}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={onTouchEnd}
          onContextMenu={platform.desktop ? onContextMenu : undefined}
          onKeyDown={onKeyDown}
          onFocus={() => {
            focused.set(true);
          }}
          onBlur={() => {
            focused.set(false);
          }}
        >
          <View
            style={{
              width: fixedBox.width,
              height: fixedBox.height,
              transformOrigin: "top left",
              scale: zv,
              translate: [txv, tyv],
            }}
          >
            <Image
              src={props.src}
              style={{ width: fixedBox.width, height: fixedBox.height, objectFit: "contain" }}
              accessibilityLabel={props.title}
              onLoad={(e) => {
                if (untracked(() => props.natural) || untracked(measured)) return;
                if (e.size.width > 0 && e.size.height > 0) {
                  measured.set({ width: e.size.width, height: e.size.height });
                }
              }}
            />
          </View>
          <If when={showPill}>
            <View class="pointer-events-none absolute inset-x-0 bottom-2 items-center">
              <View class="pointer-events-auto">{zoomPill(GLASS_PILL_SURFACE, glassDuringResize(PLATFORM_GLASS_CLEAR))}</View>
            </View>
          </If>
        </View>
      </View>
    );
  }

  // ── Full-Stage Lightbox Mode ──────────────────────────────────────────────

  return (
    <View
      class="relative min-h-0 size-full"
      onLayout={(e) => {
        const w = Math.round(e.bounds.size.width);
        const h = Math.round(e.bounds.size.height);
        if (w > 0 && h > 0) {
          const cur = untracked(stageSize);
          if (cur.width !== w || cur.height !== h) stageSize.set({ width: w, height: h });
        }
      }}
    >
      <View
        ref={(r) => {
          viewportRef = r;
        }}
        testID="zoom-image-viewport"
        focusable
        captureKeys={["Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]}
        accessibilityLabel={props.title ?? tr("Image preview", "图片预览")}
        class="size-full overflow-hidden"
        style={{ cursor: stageViewportCursor() }}
        onWheel={onWheel}
        onPinch={onPinch}
        onPress={onPress}
        onPressDown={(e) => {
          if (touchActive) return;
          if (z <= 1.001 && !isInsideImage(e.position.x, e.position.y)) return;
          interrupt();
          drag = { x: e.position.x, y: e.position.y, tx, ty, moved: false };
        }}
        onMouseUp={endDrag}
        onMouseLeave={endDrag}
        onMouseMove={(e) => {
          if (!drag) return;
          if (e.pressedButton !== "left") return endDrag();
          moveDrag(e.position.x, e.position.y);
        }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onContextMenu={platform.desktop ? onContextMenu : undefined}
        onKeyDown={onKeyDown}
        onFocus={() => {
          focused.set(true);
        }}
        onBlur={() => {
          focused.set(false);
        }}
      >
        <View
          testID="zoom-image-frame"
          class="overflow-hidden rounded-lg corner-squircle border-[0.5px] border-lightbox-border shadow-popover"
          style={{
            position: "absolute",
            left: fitOrigin().x,
            top: fitOrigin().y,
            width: contentBox().width,
            height: contentBox().height,
            cursor: cursor(),
            transformOrigin: "top left",
            scale: zv,
            translate: [txv, tyv],
            opacity: measurementHidden() ? 0 : imageOpacity,
          }}
        >
          <If
            when={Boolean(props.src)}
            else={
              <View class="size-full items-center justify-center bg-lightbox-hud">
                <Icon name="image" size={28} tone="lightbox-ink-muted" />
                <Text class={`mt-2 ${uiType("sm")} text-lightbox-ink-muted`}>{tr("Loading image…", "正在载入图片…")}</Text>
              </View>
            }
          >
            <Image
              src={props.src}
              style={{ width: contentBox().width, height: contentBox().height, objectFit: "contain" }}
              accessibilityLabel={props.title}
              onLoad={(e) => {
                if (e.size.width > 0 && e.size.height > 0) {
                  const dims = { width: e.size.width, height: e.size.height };
                  measured.set(dims);
                  props.onMeasureNatural?.(dims);
                }
              }}
              onError={() => {
                if (!waitingForNatural) return;
                waitingForNatural = false;
                measurementHidden.set(false);
                imageOpacity.set(1);
              }}
            />
          </If>
        </View>
      </View>

      <If when={hasGallery()}>
        <View
          testID="zoom-prev-wrap"
          class={`pointer-events-none absolute inset-y-0 left-4 z-10 justify-center ${PRESS} ${
            zoomed() || panning() ? "opacity-0" : "opacity-100"
          }`}
        >
          <BaseButton
            testID="zoom-prev"
            disabled={!props.canPrev || zoomed() || panning()}
            onPress={() => {
              props.onPrev?.();
              focusViewport();
            }}
            accessibilityLabel={tr("Previous image", "上一张图片")}
            tooltip={props.canPrev && !zoomed() && !panning() ? tip(tr("Previous", "上一张"), "ArrowLeft", "right") : undefined}
            class={`${zoomed() || panning() ? "pointer-events-none" : "pointer-events-auto"} size-9 items-center justify-center rounded-full ${LIGHTBOX_HUD_SURFACE} ${LIGHTBOX_HUD_INTERACTIVE} disabled:opacity-25 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
          >
            <Icon name="chevronLeft" size={16} tone="lightbox-ink" />
          </BaseButton>
        </View>
        <View
          testID="zoom-next-wrap"
          class={`pointer-events-none absolute inset-y-0 right-4 z-10 justify-center ${PRESS} ${
            zoomed() || panning() ? "opacity-0" : "opacity-100"
          }`}
        >
          <BaseButton
            testID="zoom-next"
            disabled={!props.canNext || zoomed() || panning()}
            onPress={() => {
              props.onNext?.();
              focusViewport();
            }}
            accessibilityLabel={tr("Next image", "下一张图片")}
            tooltip={props.canNext && !zoomed() && !panning() ? tip(tr("Next", "下一张"), "ArrowRight", "left") : undefined}
            class={`${zoomed() || panning() ? "pointer-events-none" : "pointer-events-auto"} size-9 items-center justify-center rounded-full ${LIGHTBOX_HUD_SURFACE} ${LIGHTBOX_HUD_INTERACTIVE} disabled:opacity-25 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
          >
            <Icon name="chevronRight" size={16} tone="lightbox-ink" />
          </BaseButton>
        </View>
      </If>

      <If
        when={hasGallery()}
        else={
          <View
            class={`pointer-events-none absolute inset-x-0 bottom-4 z-10 items-center ${PRESS} ${
              panning() ? "opacity-0" : "opacity-100"
            }`}
          >
            <View class={panning() ? "pointer-events-none" : "pointer-events-auto"}>{stageZoomPill(false)}</View>
          </View>
        }
      >
        <View
          class={`pointer-events-none absolute inset-x-0 bottom-4 z-10 items-center ${PRESS} ${
            panning() ? "opacity-0" : "opacity-100"
          }`}
        >
          <View
            testID="zoom-filmstrip"
            class={`${panning() ? "pointer-events-none" : "pointer-events-auto"} h-11 overflow-hidden rounded-xl corner-squircle ${LIGHTBOX_HUD_SURFACE}`}
            style={{ width: filmstripWidth() }}
          >
            <Scroll horizontal class="size-full" contentClass="flex-row items-center gap-1.5 px-1.5 py-1.5">
              <Each of={props.gallery ?? []} key={(item) => item.id}>
                {(item, i) => {
                  const active = () => i() === props.activeIndex;
                  return (
                    <BaseButton
                      testID="zoom-thumb"
                      onPress={() => {
                        props.onSelectIndex?.(i());
                        focusViewport();
                      }}
                      accessibilityLabel={item().title || tf("Image {i}", "第 {i} 张图片", { i: i() + 1 })}
                      tooltip={!active() && item().title && item().title !== "image" ? tip(item().title!, undefined, "top") : undefined}
                      class={`relative h-8 w-11 shrink-0 overflow-hidden rounded-md corner-squircle bg-lightbox-hud ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
                        active() ? "opacity-100 ring-2 ring-lightbox-ink" : "border-[0.5px] border-lightbox-border opacity-55 hover:opacity-90"
                      }`}
                    >
                      {(() => {
                        const entry = item();
                        const raw = entry.src;
                        const near = Math.abs(i() - (props.activeIndex ?? 0)) <= 4;
                        const src = typeof raw === "string" ? raw : near ? raw() : undefined;
                        return src ? (
                          <Image src={src} class="size-full" style={{ objectFit: "cover" }} accessibilityElementsHidden />
                        ) : (
                          <View class="size-full items-center justify-center">
                            <Icon name="image" size={13} tone="lightbox-ink-muted" />
                          </View>
                        );
                      })()}
                    </BaseButton>
                  );
                }}
              </Each>
            </Scroll>
          </View>
        </View>
        <View
          class={`pointer-events-none absolute bottom-5 right-4 z-10 ${PRESS} ${
            panning() ? "opacity-0" : "opacity-100"
          }`}
        >
          <View class={panning() ? "pointer-events-none" : "pointer-events-auto"}>{stageZoomPill(compactGalleryHud())}</View>
        </View>
      </If>
    </View>
  );
}
