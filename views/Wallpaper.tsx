import {
  cleanup,
  colorScheme,
  computed,
  createAnimatedValue,
  effect,
  Image,
  lifecycle,
  platform,
  reduceMotion,
  Shader,
  ShaderEffect,
  signal,
  Text,
  token,
  untracked,
  Video,
  View,
  type ImageStyle,
  type VideoRef,
  type ViewStyle,
} from "nsh";
import { Button as BaseButton } from "nsh/base";
import { isAvailable as desktopAvailable, windowState } from "nsh/desktop";
import { tr } from "../lib/i18n";
import { edgeFade } from "../lib/scroll-mask";
import { glassDuringResize } from "../lib/resize";
import { resolveShaderPaletteRgb } from "../lib/theme-presets";
import {
  clampAdjustment,
  DEFAULT_WALLPAPER_ADJUSTMENT,
  DYNAMIC_WALLPAPER_ENABLED,
  hexToRgb,
  isAnimatedWallpaperEffect,
  isAvailableWallpaperEffect,
  isDefaultAdjustment,
  isDynamicWallpaperConfig,
  isVideoWallpaperPath,
  MAX_WALLPAPER_ZOOM,
  MIN_WALLPAPER_ZOOM,
  panAdjustment,
  resolveWallpaperPreset,
  shouldPauseWallpaper,
  WALLPAPER_PRESET_SHADERS,
  WALLPAPER_SHADERS,
  wallpaperPresetRenderScale,
  wallpaperPresetUniforms,
  wallpaperShaderUniforms,
  zoomAdjustmentAround,
  type WallpaperAdjustment,
  type WallpaperConfig,
  type WallpaperEffect,
  type WallpaperPreset,
} from "../lib/wallpaper";
import {
  pipMood,
  toggleWallpaperPaused,
  updateWallpaperAdjustment,
  updateWallpaperDimensions,
  wallpaper,
  wallpaperAgentReactive,
  wallpaperEffect,
  wallpaperInteractive,
  wallpaperMuted,
  wallpaperPaused,
  wallpaperPauseMode,
  wallpaperThemeColors,
  wallpaperVideoClickAction,
} from "../store/app";
import { isOnboardingOpen } from "../store/onboarding";
import { accentColor, themePreset } from "../store/prefs";
import { Button, IconButton } from "../ui/Button";
import { appForeground, EASING, FloatingLayer, LayerActive } from "../ui/motion";
import { GLASS_REGULAR, HEADER_GLASS, PAGE_GLASS, WALLPAPER_FROST } from "../ui/styles";
import { uiType } from "../ui/typography";

// ---------------------------------------------------------------------------
// Global interactive wallpaper state (cursor parallax, shader ripples, video surge)
// ---------------------------------------------------------------------------

const cursorX = createAnimatedValue(0.5);
const cursorY = createAnimatedValue(0.5);
// The pointer a preset sees: it drifts after the cursor instead of tracking
// it, so a creature leans away rather than snapping to it. Starts off-screen
// (`-2.0`) so shaders never pin an idle glow/hole at the center of the window.
const lureX = createAnimatedValue(0.5);
const lureY = createAnimatedValue(-2.0);
// Where the last click landed, and the agent's activity eased into a level —
// a preset reads both continuously, so neither may step.
const pingX = createAnimatedValue(0.5);
const pingY = createAnimatedValue(0.5);
const clickPulse = createAnimatedValue(0.0);
const energyLevel = createAnimatedValue(0.0);
const videoSpeedBoost = signal(1.0);
const videoSeekTick = signal(0);

let windowViewport = { width: 1200, height: 800 };
let burstTimer: ReturnType<typeof setTimeout> | undefined;
let lureTimer: ReturnType<typeof setTimeout> | undefined;
let lastLureAt = 0;
let pendingLure: { x: number; y: number } | undefined;
const LURE_THROTTLE_MS = 50;

function wallpaperKindOf(config: WallpaperConfig): "shader" | "video" | "image" {
  if (!DYNAMIC_WALLPAPER_ENABLED) return "image";
  return config.kind ?? (config.preset ? "shader" : isVideoWallpaperPath(config.path) ? "video" : "image");
}

function readWindowVisibility(): { windowVisible?: boolean; windowMinimized?: boolean } {
  if (!desktopAvailable) return {};
  const win = windowState();
  if (!win) return {};
  return { windowVisible: win.visible, windowMinimized: win.minimized };
}

function isSystemWallpaperPaused(): boolean {
  const { windowVisible, windowMinimized } = readWindowVisibility();
  return shouldPauseWallpaper({
    dynamicEnabled: DYNAMIC_WALLPAPER_ENABLED,
    surfacePaused: isOnboardingOpen(),
    userPaused: false,
    reducedMotion: reduceMotion(),
    pauseMode: wallpaperPauseMode(),
    lifecycle: appForeground() ? "active" : lifecycle(),
    windowVisible,
    windowMinimized,
  });
}

function isGlobalWallpaperPaused(): boolean {
  return wallpaperPaused() || isSystemWallpaperPaused();
}

function flushLureTarget(nx: number, ny: number) {
  lastLureAt = performance.now();
  pendingLure = undefined;
  void lureX.timing(nx, { duration: 900, easing: EASING.entrance });
  void lureY.timing(ny, { duration: 900, easing: EASING.entrance });
}

function scheduleLureTarget(nx: number, ny: number) {
  const now = performance.now();
  const elapsed = now - lastLureAt;
  if (elapsed >= LURE_THROTTLE_MS && lureTimer === undefined) {
    flushLureTarget(nx, ny);
    return;
  }
  pendingLure = { x: nx, y: ny };
  if (lureTimer !== undefined) return;
  const delay = Math.max(0, LURE_THROTTLE_MS - elapsed);
  lureTimer = setTimeout(() => {
    lureTimer = undefined;
    const next = pendingLure;
    if (!next) return;
    const wp = wallpaper();
    if (!wp || !wallpaperInteractive() || isGlobalWallpaperPaused() || wallpaperKindOf(wp) !== "shader") {
      pendingLure = undefined;
      return;
    }
    flushLureTarget(next.x, next.y);
  }, delay);
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0, Math.min(1, v));
}

/**
 * Passive global mouse move observer hooked onto the root window view (`views/Shell.tsx`).
 * Updates UI-thread `AnimatedValue`s directly without starting timers or stealing responder status.
 */
export function notifyWallpaperPointerMove(pageX: number, pageY: number) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  const wp = wallpaper();
  if (!wp || !wallpaperInteractive() || isGlobalWallpaperPaused()) return;
  const nx = clamp01(pageX / Math.max(windowViewport.width, 1));
  const ny = clamp01(pageY / Math.max(windowViewport.height, 1));
  cursorX.set(nx);
  cursorY.set(ny);
  if (wallpaperKindOf(wp) === "shader") {
    scheduleLureTarget(nx, ny);
  }
}

export function notifyWallpaperPointerLeave() {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  const wp = wallpaper();
  if (!wp || !wallpaperInteractive() || isGlobalWallpaperPaused()) return;
  cursorX.set(0.5);
  cursorY.set(0.5);
  if (lureTimer !== undefined) {
    clearTimeout(lureTimer);
    lureTimer = undefined;
  }
  pendingLure = undefined;
  // Off the top of the window: a preset reads mouseY <= -0.5 as "no pointer".
  if (wallpaperKindOf(wp) === "shader") {
    flushLureTarget(0.5, -2.0);
  }
}

/**
 * Trigger a wallpaper interaction pulse (from a window click or test/shortcut):
 * pulses shader ripple/glow uniforms and triggers the configured interactive video response.
 */
export function triggerWallpaperInteraction(pageX?: number, pageY?: number) {
  if (!DYNAMIC_WALLPAPER_ENABLED) return;
  const wp = wallpaper();
  if (!wp || !wallpaperInteractive() || isSystemWallpaperPaused()) return;

  const kind = wallpaperKindOf(wp);
  if (kind === "video") {
    const action = wallpaperVideoClickAction();
    if (action === "pause") {
      toggleWallpaperPaused();
      return;
    }
    if (wallpaperPaused()) return;
    if (action === "burst") {
      clearTimeout(burstTimer);
      videoSpeedBoost.set(1.85);
      burstTimer = setTimeout(() => {
        videoSpeedBoost.set(1.0);
      }, 650);
    } else if (action === "seek") {
      videoSeekTick.set(videoSeekTick() + 1);
    }
    return;
  }

  if (wallpaperPaused()) return;
  if (typeof pageX === "number" && typeof pageY === "number") {
    cursorX.set(clamp01(pageX / Math.max(windowViewport.width, 1)));
    cursorY.set(clamp01(pageY / Math.max(windowViewport.height, 1)));
    pingX.set(clamp01(pageX / Math.max(windowViewport.width, 1)));
    pingY.set(clamp01(pageY / Math.max(windowViewport.height, 1)));
  }

  clickPulse.set(1.0);
  void clickPulse.timing(0, { duration: 1400, easing: EASING.exit });
}

export function notifyWallpaperClick(pageX: number, pageY: number) {
  triggerWallpaperInteraction(pageX, pageY);
}

function agentActivityEnergy(): number {
  if (!wallpaperAgentReactive()) return 0;
  switch (pipMood()) {
    case "work":
    case "write":
      return 0.85;
    case "think":
      return 0.55;
    case "happy":
      return 1.0;
    default:
      return 0;
  }
}

function agentVideoRateMultiplier(): number {
  if (!wallpaperAgentReactive()) return 1.0;
  switch (pipMood()) {
    case "work":
    case "write":
      return 1.35;
    case "think":
      return 1.18;
    case "happy":
      return 1.45;
    default:
      return 1.0;
  }
}

// The image over-covers its frame by a few percent so a frame where the fit
// runs a resize or two behind still reaches every edge.
const WALLPAPER_OVERSCAN = 1.06;
const WALLPAPER_INTERACTIVE_OVERSCAN = 1.09;
const PARALLAX_MAX_PX = 14;

/** Primary live-shader underlay props as last evaluated, exported for headless tests. */
export const wallpaperShaderProbe = {
  mounted: false,
  preset: "" as WallpaperPreset | "",
  renderScale: 1,
  paused: false,
};

function EffectSurface(props: {
  effect: WallpaperEffect;
  config: WallpaperConfig;
  adjustment: WallpaperAdjustment;
  alpha?: number;
  paused?: boolean;
  renderScale?: number;
  probe?: boolean;
}) {
  const layerActive = LayerActive();
  const isDark = () => colorScheme() === "dark";
  const viewport = signal<{ width: number; height: number } | null>(null);
  const canRender = () => DYNAMIC_WALLPAPER_ENABLED || !isDynamicWallpaperConfig(props.config);
  // An effect only ever paints over a still image — over a video or a live
  // shader it is a second animation fighting the first, not a filter.
  const effectiveEffect = (): WallpaperEffect =>
    kind() === "image" && isAvailableWallpaperEffect(props.effect) ? props.effect : "none";
  const kind = () => wallpaperKindOf(props.config);

  const isPaused = () => {
    if (!DYNAMIC_WALLPAPER_ENABLED) return false;
    const { windowVisible, windowMinimized } = readWindowVisibility();
    return shouldPauseWallpaper({
      dynamicEnabled: DYNAMIC_WALLPAPER_ENABLED,
      surfacePaused: props.paused,
      layerActive: layerActive(),
      userPaused: wallpaperPaused(),
      reducedMotion: reduceMotion(),
      pauseMode: wallpaperPauseMode(),
      lifecycle: appForeground() ? "active" : lifecycle(),
      windowVisible,
      windowMinimized,
    });
  };

  const interactiveActive = () => DYNAMIC_WALLPAPER_ENABLED && !props.paused && wallpaperInteractive() && !isPaused();

  let videoRef: VideoRef | undefined;
  let videoDuration = 0;
  let seekSegment = 0;

  effect(() => {
    if (isPaused()) return;
    const e = agentActivityEnergy();
    untracked(() => {
      void energyLevel.timing(e, { duration: 1200, easing: EASING.entrance });
    });
  });

  effect(() => {
    const tick = videoSeekTick();
    if (!DYNAMIC_WALLPAPER_ENABLED || tick <= 0 || props.paused) return;
    untracked(() => {
      if (kind() === "video" && videoRef && videoDuration > 0.5) {
        seekSegment = (seekSegment + 1) % 4;
        videoRef.seek((videoDuration * seekSegment) / 4);
      }
    });
  });

  const videoRate = () => {
    if (isPaused()) return 1.0;
    const base = agentVideoRateMultiplier();
    const boost = interactiveActive() ? videoSpeedBoost() : 1.0;
    return Math.min(2.5, Math.round(base * boost * 100) / 100);
  };

  // The cover-fit placement of the wallpaper's box inside the viewport: the
  // scale, and the offset the focal point leaves. A shader preset lies still —
  // no parallax, no interactive overscan — so it counts as not interactive.
  const coverFit = () => {
    const vp = viewport();
    const { width, height } = props.config;
    if (!vp || width <= 0 || height <= 0) return null;
    const interactive = interactiveActive() && kind() !== "shader";
    const overscan = interactive ? WALLPAPER_INTERACTIVE_OVERSCAN : WALLPAPER_OVERSCAN;
    const s =
      Math.max(vp.width / width, vp.height / height) *
      props.adjustment.zoom *
      overscan;
    const baseX = -Math.max(width * s - vp.width, 0) * props.adjustment.focalX;
    const baseY = -Math.max(height * s - vp.height, 0) * props.adjustment.focalY;
    return { vp, width, height, s, baseX, baseY, interactive };
  };

  const worldStyle = (): ViewStyle => {
    const fit = coverFit();
    if (!fit) {
      return { position: "absolute", width: 0, height: 0 };
    }
    const { width, height, s, baseX, baseY, interactive } = fit;
    const range = interactive ? PARALLAX_MAX_PX : 0;
    return {
      position: "absolute",
      left: 0,
      top: 0,
      width,
      height,
      opacity: props.alpha ?? 1,
      transformOrigin: "0% 0%",
      translate: interactive
        ? [
            cursorX.interpolate({ inputRange: [0, 1], outputRange: [baseX + range, baseX - range] }),
            cursorY.interpolate({ inputRange: [0, 1], outputRange: [baseY + range, baseY - range] }),
          ]
        : [baseX, baseY],
      scale: s,
    };
  };
  const contentStyle: ImageStyle = {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    objectFit: "fill",
  };

  const activeEffectUniforms = (eff: Exclude<WallpaperEffect, "none">) => {
    const energy = !props.paused && layerActive() ? agentActivityEnergy() : 0;
    const base = wallpaperShaderUniforms(eff, isDark(), energy);
    if ((eff === "ripple" || eff === "rain") && interactiveActive()) {
      return {
        ...base,
        mouseX: cursorX,
        mouseY: cursorY,
        pulse: clickPulse,
      };
    }
    return base;
  };

  const shaderPalette = computed(() => {
    const dark = isDark();
    const preset = themePreset();
    const accent = accentColor();
    // Subscribe to wallpaper theme tinting so toggling it refreshes token("background").
    wallpaperThemeColors();
    wallpaper()?.dominantColor;
    const base = resolveShaderPaletteRgb(preset, accent, dark);
    const tokenBg = hexToRgb(String(token("background")).slice(0, 7));
    return tokenBg ? { ...base, paper: tokenBg } : base;
  });

  const activePreset = (): WallpaperPreset => resolveWallpaperPreset(props.config.preset) ?? "jelly";
  const activePresetRenderScale = (preset: WallpaperPreset): number =>
    wallpaperPresetRenderScale(preset, props.renderScale);

  effect(() => {
    if (!props.probe) return;
    if (canRender() && kind() === "shader") {
      const preset = activePreset();
      wallpaperShaderProbe.mounted = true;
      wallpaperShaderProbe.preset = preset;
      wallpaperShaderProbe.renderScale = activePresetRenderScale(preset);
      wallpaperShaderProbe.paused = isPaused();
    } else {
      wallpaperShaderProbe.mounted = false;
      wallpaperShaderProbe.preset = "";
      wallpaperShaderProbe.renderScale = 1;
      wallpaperShaderProbe.paused = false;
    }
  });

  cleanup(() => {
    if (!props.probe) return;
    wallpaperShaderProbe.mounted = false;
    wallpaperShaderProbe.preset = "";
    wallpaperShaderProbe.renderScale = 1;
    wallpaperShaderProbe.paused = false;
  });

  const activePresetUniforms = () => {
    // The window's rectangle inside the shader's box, in its uv — while the
    // viewport is unknown the defaults keep the window filling the box.
    const fit = coverFit();
    const view: Record<string, number> = fit
      ? {
          unit: 1 / fit.s,
          viewX: -fit.baseX / (fit.s * fit.width),
          viewY: -fit.baseY / (fit.s * fit.height),
          viewW: fit.vp.width / (fit.s * fit.width),
          viewH: fit.vp.height / (fit.s * fit.height),
        }
      : {};
    const base = {
      ...wallpaperPresetUniforms(isDark(), 0, shaderPalette()),
      ...view,
      energy: energyLevel,
    };
    if (interactiveActive()) {
      return {
        ...base,
        mouseX: lureX,
        mouseY: lureY,
        pulse: clickPulse,
        pingX,
        pingY,
      };
    }
    return base;
  };

  const renderMediaContent = () => {
    if (!DYNAMIC_WALLPAPER_ENABLED) {
      return <Image src={props.config.path} style={contentStyle} />;
    }
    // The element each kind needs mounts through a live `when`: a component's
    // JSX builds once and only its prop bindings re-evaluate, so a plain
    // if/else would leave the first kind's element mounted with the next
    // wallpaper's `src` pushed into it — a video asked to play "preset:…".
    return (
      <>
        <If when={kind() === "shader"}>
          {/* Keyed strictly by preset so switching presets rebuilds the shader
              pipeline cleanly while theme/appearance changes update uniforms in place. */}
          <Each of={[activePreset()]} key={(p) => p}>
            {(preset) => (
              <Shader
                source={WALLPAPER_PRESET_SHADERS[preset()]}
                uniforms={activePresetUniforms()}
                renderScale={activePresetRenderScale(preset())}
                paused={isPaused()}
                class="absolute inset-0"
              />
            )}
          </Each>
        </If>
        <If when={kind() === "video"}>
          {/* Keyed on the path: a late onLoad can only report for the file this
              element was given — a stale video's load never writes the new
              wallpaper's dimensions. */}
          <Each of={[props.config.path]} key={(p) => p}>
            {(videoPath) => (
              <Video
                ref={(r) => {
                  videoRef = r;
                }}
                src={videoPath()}
                repeat
                muted={props.paused ? true : wallpaperMuted()}
                paused={isPaused()}
                rate={videoRate()}
                audioSession="mixWithOthers"
                style={contentStyle}
                onLoadStart={() => {
                  videoDuration = 0;
                }}
                onLoad={(e) => {
                  videoDuration = e.duration || 0;
                  if (!props.paused && e.size.width > 0 && e.size.height > 0) {
                    updateWallpaperDimensions(videoPath(), e.size.width, e.size.height);
                  }
                }}
              />
            )}
          </Each>
        </If>
        <If when={kind() === "image"}>
          <Image src={props.config.path} style={contentStyle} />
        </If>
      </>
    );
  };

  const shaderEffect = (): Exclude<WallpaperEffect, "none"> => {
    const eff = effectiveEffect();
    return eff === "none" ? "dither" : eff;
  };

  return (
    <If when={canRender()}>
      <View
        class="pointer-events-none absolute inset-0 overflow-hidden"
        onLayout={(e) => {
          const { width, height } = e.bounds.size;
          viewport.set({ width, height });
        }}
      >
        <View style={worldStyle()}>
          <If
            when={effectiveEffect() !== "none"}
            else={renderMediaContent()}
          >
            {/* Keyed on the effect: switching effects remounts the ShaderEffect
                so its WGSL and its uniforms never mix across a frame. */}
            <Each of={[shaderEffect()]} key={(eff) => eff}>
              {() => (
                <ShaderEffect
                  source={WALLPAPER_SHADERS[shaderEffect()]}
                  uniforms={activeEffectUniforms(shaderEffect())}
                  paused={isPaused() || !isAnimatedWallpaperEffect(shaderEffect())}
                  class="absolute inset-0 overflow-hidden"
                >
                  {renderMediaContent()}
                </ShaderEffect>
              )}
            </Each>
          </If>
        </View>
      </View>
    </If>
  );
}

/**
 * Renders the wallpaper covering its containing frame, cropped around the
 * adjustment's focal point and scaled by its zoom — `fittedGeometry` carried
 * by a transform over a fixed intrinsic-size box, so a live resize only ever
 * moves a matrix instead of re-laying the image out.
 */
export function CroppedWallpaperSurface(props: {
  config: WallpaperConfig;
  adjustment?: WallpaperAdjustment;
  effect?: WallpaperEffect;
  alpha?: number;
  paused?: boolean;
  renderScale?: number;
  probe?: boolean;
}) {
  const adjustment = computed(() =>
    clampAdjustment(props.adjustment ?? props.config.adjustment),
  );

  return (
    <EffectSurface
      effect={props.effect ?? "none"}
      config={props.config}
      adjustment={adjustment()}
      alpha={props.alpha}
      paused={props.paused}
      renderScale={props.renderScale}
      probe={props.probe}
    />
  );
}

/** The wallpaper laid once under the whole window: every region above it —
 * the sidebar's frost, the page's wash — shows the same picture, so it runs
 * on from one into the next. */
export function WallpaperUnderlay(props: { paused?: boolean; probe?: boolean } = {}) {
  return (
    <If when={wallpaper()}>
      {(wp) => (
        <If when={DYNAMIC_WALLPAPER_ENABLED || !isDynamicWallpaperConfig(wp())}>
          <View
            class="pointer-events-none absolute inset-0 overflow-hidden"
            onLayout={(e) => {
              const { width, height } = e.bounds.size;
              if (width > 0 && height > 0) {
                windowViewport = { width, height };
              }
            }}
          >
            <CroppedWallpaperSurface
              config={wp()}
              effect={wallpaperEffect()}
              paused={props.paused}
              probe={props.probe}
            />
          </View>
        </If>
      )}
    </If>
  );
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Stops of a wash from `from` to `to` (how much of the page's color covers
 * the wallpaper) between two places, eased at both ends: a linear ramp shows
 * the line where it starts and the line where it lands. */
function ramp(from: number, to: number, start: number, end: number, unit: "%" | "px", steps = 6): [string, number][] {
  const stops: [string, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    stops.push([`${Math.round((start + (end - start) * t) * 10) / 10}${unit}`, from + (to - from) * smooth(t)]);
  }
  return stops;
}

/** The page's color at the stops' alphas, as a gradient's color stops. */
function tints(stops: [string, number][]): string {
  const base = String(token("background")).slice(0, 7);
  const alpha = (a: number) =>
    Math.round(Math.max(0, Math.min(1, a)) * 255)
      .toString(16)
      .padStart(2, "0");
  return stops.map(([at, a]) => `${base}${alpha(a)} ${at}`).join(", ");
}

/** A top-to-bottom gradient of the page's color at the stops' alphas. */
const wash = (stops: [string, number][]) => `linear-gradient(to bottom, ${tints(stops)})`;

/** How much of the page's color lies over the picture where it shows most. */
const THIN = 0.42;
/** The same at the pane's upper and lower edges, where the wash gathers. */
const EDGE = 0.58;

/** Under every state of the pane: the picture itself, the whole height of
 * it, and all there is while the composer stands in the middle of the pane
 * (the empty chat) with nothing at the foot to carry. So the wash is the same
 * from either edge: gathered at the top (the title bar's text) and as much at
 * the foot, thin between. */
const HERO_WASH: [string, number][] = [
  ...ramp(EDGE, THIN, 0, 14, "%", 3),
  ...ramp(THIN, EDGE, 86, 100, "%", 3),
];

/** Under what stands in the middle of the empty chat — Pip, the title, the
 * project under the composer — the wash gathers once more: a pool of the
 * page's color, densest behind them and gone well before the pane's edges. A
 * wash as thin as the empty chat's leaves a bright picture bright (dark) and a
 * dark one dark (light); words stand on the pool, and the picture keeps the
 * rest of the pane. Its middle is the figure's: just above the pane's. */
const POOL_WASH: [string, number][] = ramp(0.48, 0, 0, 100, "%", 8);
const pool = () => `radial-gradient(ellipse 40% 46% at 50% 47%, ${tints(POOL_WASH)})`;

/** The page under a composer docked at the pane's foot, over that wash: from
 * where it is thinnest, gone into the page by 72% of the pane, before the
 * composer. Over a wash of `THIN` this ramp is the page's color growing from
 * `THIN` to solid, eased the same way. */
const PAGE_WASH: [string, number][] = ramp(0, 1, 14, 72, "%", 8);

/** A conversation, over those: nothing more behind the title bar — there the
 * picture is the sidebar's frost again, one sheet of glass along the window's
 * top — and the page under it: the reading column stands on the page's own
 * color. */
const READING_WASH: [string, number][] = [...ramp(0, 0.88, 0, 240, "px", 8), ...ramp(0.88, 1, 240, 520, "px", 4).slice(1)];

const VEIL_MS = 200;

/** A layer of the veil that fades in while `on` and out after: how much of it is there, and whether any is. */
function veilLayer(on: () => boolean) {
  const initial = untracked(on);
  const mounted = signal(initial);
  const amount = createAnimatedValue(initial ? 1 : 0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const show = on();
    untracked(() => {
      clearTimeout(timer);
      void amount.stop();
      if (show) {
        mounted.set(true);
        if (reduceMotion()) amount.set(1);
        else void amount.timing(1, { duration: VEIL_MS, easing: EASING.entrance });
      } else if (mounted()) {
        if (reduceMotion()) {
          amount.set(0);
          mounted.set(false);
        } else {
          void amount.timing(0, { duration: VEIL_MS, easing: EASING.exit });
          timer = setTimeout(() => mounted.set(false), VEIL_MS + 10);
        }
      }
    });
  });
  cleanup(() => {
    clearTimeout(timer);
    void amount.stop();
  });
  return { mounted, amount };
}

/**
 * What the main pane lays over the wallpaper, in place of a fill of its own.
 * It follows where the composer stands and whether there is anything to read:
 *
 * - The composer in the middle of the pane (the empty chat): the picture, the
 *   whole height of the pane, under a thin wash the same from either edge,
 *   and a pool of the page's color under the figure in the middle.
 * - The composer docked at the foot (`docked`): the page gathers there
 *   instead, solid before the composer.
 * - A conversation (`reading`): over that, frosted like the sidebar along the
 *   top and gone into the page below.
 *
 * The first wash stays under the others, which fade in over it: two layers
 * cross-fading would each be half there midway and let the picture through
 * where both are solid. Only the pool leaves as the page comes — it lies where
 * the page ends up all but solid, so nothing shows through on the way. The
 * pane's content dims and lands above them, so a session change never blinks
 * the picture. Where no backdrop filter draws, a conversation gets the solid page.
 */
/** The reading veil's backdrop style as last evaluated, exported for headless resize tests. */
export const paneVeilReadingGlassProbe = { glassEffect: "", backdropFilter: "" };

function readingVeilGlass(): ViewStyle | undefined {
  const style = glassDuringResize(PAGE_GLASS);
  paneVeilReadingGlassProbe.glassEffect = style?.glassEffect ?? "";
  paneVeilReadingGlassProbe.backdropFilter = style?.backdropFilter ?? "";
  return style;
}

export function PaneVeil(props: { docked: boolean; reading: boolean }) {
  const page = veilLayer(() => props.docked);
  const read = veilLayer(() => props.reading);
  return (
    <If when={wallpaper()}>
      <View class="pointer-events-none absolute inset-0" style={{ backgroundImage: wash(HERO_WASH) }} />
      <View
        class="pointer-events-none absolute inset-0"
        style={{ backgroundImage: pool(), opacity: page.amount.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) }}
      />
      <If when={page.mounted()}>
        <View class="pointer-events-none absolute inset-0" style={{ backgroundImage: wash(PAGE_WASH), opacity: page.amount }} />
      </If>
      <If when={read.mounted()}>
        <If
          when={WALLPAPER_FROST}
          else={<View class="pointer-events-none absolute inset-0 bg-background" style={{ opacity: read.amount }} />}
        >
          <View
            class="pointer-events-none absolute inset-0"
            style={{ ...readingVeilGlass(), backgroundImage: wash(READING_WASH), opacity: read.amount }}
          />
        </If>
      </If>
    </If>
  );
}

/** Where no mask draws (Windows, Linux), a conversation's rows do not fade out
 * under the title bar: Windows keeps the usual glass band, and Linux — which
 * draws no backdrop filter either — caps the solid page with a solid band. */
export const HEADER_BAND = platform.os === "windows" || platform.os === "linux";

export function HeaderBand(props: { show: boolean; height: number }) {
  return (
    <If when={HEADER_BAND && props.show}>
      <If
        when={wallpaper()}
        else={
          <View
            class="pointer-events-none absolute inset-x-0 top-0"
            style={{ height: props.height, backgroundImage: edgeFade("to bottom", 0, props.height) }}
          />
        }
      >
        <View
          class={`pointer-events-none absolute inset-x-0 top-0 ${WALLPAPER_FROST ? HEADER_GLASS : "border-b-[0.5px] border-border bg-background"}`}
          style={{ ...(WALLPAPER_FROST ? glassDuringResize(GLASS_REGULAR) : undefined), height: props.height }}
        />
      </If>
    </If>
  );
}

const PREVIEW_WIDTH = 472;
const PREVIEW_HEIGHT = 295; // 16:10 aspect ratio
const ZOOM_STEP = 0.25;

/**
 * Interactive "Adjust wallpaper" modal dialog.
 *
 * Supports drag-to-pan with a rule-of-thirds composition grid overlay while dragging,
 * zoom slider / step buttons (`100%`–`400%`), Reset, Cancel, and Apply.
 */
/** Whether the wallpaper adjuster is up — a floating layer like every other, mounted at the shell's root so it covers the whole window, Settings included. */
const wallpaperAdjustOpen = signal(false);
export const isWallpaperAdjustOpen = () => wallpaperAdjustOpen();
/** Opens the adjuster (Settings → General → Wallpaper → Adjust); the layer itself lives at the shell's root. */
export function openWallpaperAdjust() {
  wallpaperAdjustOpen.set(true);
}
const closeWallpaperAdjust = () => wallpaperAdjustOpen.set(false);

export function WallpaperAdjustDialog() {
  const draft = signal<WallpaperAdjustment>({ ...DEFAULT_WALLPAPER_ADJUSTMENT });
  const dragging = signal(false);
  const frameSize = signal({ width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT });
  const sliderWidth = signal(220);
  let lastPointer: { x: number; y: number } | null = null;
  let wasOpen = false;

  const ensureSynced = () => {
    if (wallpaperAdjustOpen() && !wasOpen) {
      wasOpen = true;
      const wp = wallpaper();
      draft.set(clampAdjustment(wp?.adjustment ?? DEFAULT_WALLPAPER_ADJUSTMENT));
      dragging.set(false);
      lastPointer = null;
    } else if (!wallpaperAdjustOpen() && wasOpen) {
      wasOpen = false;
    }
  };

  const applyZoom = (targetZoom: number, anchorX?: number, anchorY?: number) => {
    const wp = wallpaper();
    if (!wp) return;
    const { width, height } = frameSize();
    const next = zoomAdjustmentAround(
      wp.width,
      wp.height,
      width,
      height,
      draft(),
      targetZoom,
      anchorX ?? width * 0.5,
      anchorY ?? height * 0.5,
    );
    draft.set(next);
  };

  const zoomPercent = computed(() => `${Math.round(draft().zoom * 100)}%`);
  const zoomRatio = computed(
    () => (draft().zoom - MIN_WALLPAPER_ZOOM) / (MAX_WALLPAPER_ZOOM - MIN_WALLPAPER_ZOOM),
  );

  return (
    <FloatingLayer
      open={(ensureSynced(), wallpaperAdjustOpen() && Boolean(wallpaper()))}
      onClose={closeWallpaperAdjust}
      closeLabel={tr("Close", "关闭")}
      panelClass="w-full max-w-130"
    >
      <View class="gap-4 p-5">
        {/* Header */}
        <View class="flex-row items-start justify-between gap-3">
          <View class="min-w-0 flex-1 gap-1">
            <Text class={`${uiType("md")} font-semibold text-foreground`}>
              {tr("Adjust wallpaper", "调整壁纸")}
            </Text>
            <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>
              {tr(
                "Drag the image to reposition it, or zoom in to frame a detail.",
                "拖动图片以调整构图位置，或缩放以聚焦局部细节。",
              )}
            </Text>
          </View>
          <IconButton
            icon="x"
            label={tr("Close", "关闭")}
            tooltip={false}
            onPress={closeWallpaperAdjust}
          />
        </View>

        {/* Interactive 16:10 Preview Viewport */}
        <If when={wallpaper()}>
          {(wp) => (
            <View
              class="relative w-full overflow-hidden rounded-lg corner-squircle border border-border bg-sunken"
              style={{ height: PREVIEW_HEIGHT }}
              onLayout={(e) => {
                const { width, height } = e.bounds.size;
                if (width > 0 && height > 0) frameSize.set({ width, height });
              }}
              onPressDown={(e) => {
                dragging.set(true);
                lastPointer = { x: e.pagePosition.x, y: e.pagePosition.y };
              }}
              onMouseMove={(e) => {
                if (!dragging() || !lastPointer) return;
                if (e.pressedButton === null) {
                  dragging.set(false);
                  lastPointer = null;
                  return;
                }
                const dx = e.pagePosition.x - lastPointer.x;
                const dy = e.pagePosition.y - lastPointer.y;
                lastPointer = { x: e.pagePosition.x, y: e.pagePosition.y };
                const { width, height } = frameSize();
                draft.set(panAdjustment(wp().width, wp().height, width, height, draft(), dx, dy));
              }}
              onPressUp={() => {
                dragging.set(false);
                lastPointer = null;
              }}
            >
              <CroppedWallpaperSurface
                config={wp()}
                adjustment={draft()}
                effect={wallpaperEffect()}
              />

              {/* Rule-of-thirds composition grid shown while dragging */}
              <If when={dragging()}>
                <View class="pointer-events-none absolute inset-0">
                  <View
                    class="absolute inset-y-0 w-px bg-foreground/25"
                    style={{ left: Math.round(frameSize().width / 3) }}
                  />
                  <View
                    class="absolute inset-y-0 w-px bg-foreground/25"
                    style={{ left: Math.round((frameSize().width * 2) / 3) }}
                  />
                  <View
                    class="absolute inset-x-0 h-px bg-foreground/25"
                    style={{ top: Math.round(frameSize().height / 3) }}
                  />
                  <View
                    class="absolute inset-x-0 h-px bg-foreground/25"
                    style={{ top: Math.round((frameSize().height * 2) / 3) }}
                  />
                </View>
              </If>

              {/* Corner hint pill */}
              <View class="pointer-events-none absolute bottom-2.5 left-2.5 flex-row items-center gap-1.5 rounded-md corner-squircle border border-border bg-popover/85 px-2.5 py-1">
                <Text class={`${uiType("2xs")} font-medium text-foreground`}>
                  {tr("Drag to reposition", "拖动以调整位置")}
                </Text>
              </View>
            </View>
          )}
        </If>

        {/* Zoom Controls Row */}
        <View class="flex-row items-center gap-2.5">
          <Text class={`w-11 ${uiType("xs")} font-medium text-muted-foreground`}>
            {tr("Zoom", "缩放")}
          </Text>

          <IconButton
            icon="minus"
            size="sm"
            label={tr("Zoom out", "缩小")}
            disabled={draft().zoom <= MIN_WALLPAPER_ZOOM + 0.001}
            onPress={() => applyZoom(draft().zoom - ZOOM_STEP)}
          />

          {/* Interactive Zoom Track */}
          <View
            accessibilityLabel={tr("Zoom level", "缩放比例")}
            class="relative h-6 flex-1 justify-center"
            onLayout={(e) => {
              const w = e.bounds.size.width;
              if (w > 0) sliderWidth.set(w);
            }}
            onPressDown={(e) => {
              const ratio = Math.max(0, Math.min(1, e.position.x / Math.max(sliderWidth(), 1)));
              const target =
                MIN_WALLPAPER_ZOOM + ratio * (MAX_WALLPAPER_ZOOM - MIN_WALLPAPER_ZOOM);
              applyZoom(Math.round(target * 20) / 20);
            }}
          >
            <View class="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
              <View
                class="h-full rounded-full bg-brand"
                style={{ width: `${Math.round(zoomRatio() * 100)}%` }}
              />
            </View>
          </View>

          <IconButton
            icon="plus"
            size="sm"
            label={tr("Zoom in", "放大")}
            disabled={draft().zoom >= MAX_WALLPAPER_ZOOM - 0.001}
            onPress={() => applyZoom(draft().zoom + ZOOM_STEP)}
          />

          <Text class={`w-11 text-right font-mono ${uiType("xs")} text-muted-foreground`}>
            {zoomPercent()}
          </Text>
        </View>

        {/* Footer Actions */}
        <View class="flex-row items-center justify-between pt-1">
          <Button
            label={tr("Reset", "重置")}
            variant="ghost"
            size="sm"
            disabled={isDefaultAdjustment(draft())}
            onPress={() => draft.set({ ...DEFAULT_WALLPAPER_ADJUSTMENT })}
          />
          <View class="flex-row items-center gap-2">
            <Button
              label={tr("Cancel", "取消")}
              variant="secondary"
              size="md"
              onPress={closeWallpaperAdjust}
            />
            <Button
              label={tr("Apply", "应用")}
              variant="primary"
              size="md"
              onPress={() => {
                updateWallpaperAdjustment(draft());
                closeWallpaperAdjust();
              }}
            />
          </View>
        </View>
      </View>
    </FloatingLayer>
  );
}
