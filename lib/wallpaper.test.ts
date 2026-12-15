import { expect, test } from "nsh/test";
import {
  AVAILABLE_WALLPAPER_EFFECTS,
  DEFAULT_WALLPAPER_ADJUSTMENT,
  DYNAMIC_WALLPAPER_ENABLED,
  inspectVideoBytes,
  inspectWallpaperBytes,
  isAnimatedWallpaperEffect,
  isAvailableWallpaperEffect,
  isDynamicWallpaperConfig,
  isPausableWallpaper,
  isSupportedWallpaperPath,
  isVideoWallpaperPath,
  parseWallpaperEngineProject,
  resolveWallpaperPreset,
  shouldPauseWallpaper,
  WALLPAPER_EFFECTS,
  WALLPAPER_PRESET_META,
  WALLPAPER_PRESET_RENDER_SCALE,
  WALLPAPER_PRESET_SHADERS,
  WALLPAPER_PRESETS,
  WALLPAPER_SHADERS,
  wallpaperPresetRenderScale,
  wallpaperPresetUniforms,
  wallpaperShaderUniforms,
} from "./wallpaper";
import { LEGACY_WALLPAPER_PRESETS } from "./wallpaper-presets";

function makeMp4WithTkhd(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(128);
  // Box 1: 24-byte 'ftyp'
  buf[3] = 24;
  buf[4] = 0x66; // 'f'
  buf[5] = 0x74; // 't'
  buf[6] = 0x79; // 'y'
  buf[7] = 0x70; // 'p'
  // Box 2 at offset 24: 92-byte 'tkhd' (version 0)
  const off = 24;
  buf[off + 3] = 92;
  buf[off + 4] = 0x74; // 't'
  buf[off + 5] = 0x6b; // 'k'
  buf[off + 6] = 0x68; // 'h'
  buf[off + 7] = 0x64; // 'd'
  buf[off + 8] = 0; // version 0
  // width at off + 76 (16.16 fixed point)
  buf[off + 76] = (width >>> 8) & 0xff;
  buf[off + 77] = width & 0xff;
  // height at off + 80 (16.16 fixed point)
  buf[off + 80] = (height >>> 8) & 0xff;
  buf[off + 81] = height & 0xff;
  return buf;
}

test("dynamic wallpapers are enabled: videos, presets, animated effects and static images share one kind-differentiated slot", () => {
  expect(DYNAMIC_WALLPAPER_ENABLED).toBe(true);

  expect(isSupportedWallpaperPath("/wallpapers/scene.png")).toBe(true);
  expect(isSupportedWallpaperPath("/wallpapers/photo.jpg")).toBe(true);
  expect(isSupportedWallpaperPath("/wallpapers/loop.mp4")).toBe(true);
  expect(isSupportedWallpaperPath("/wallpapers/loop.MOV")).toBe(true);
  expect(isSupportedWallpaperPath("/wallpapers/loop.webm")).toBe(true);
  expect(isSupportedWallpaperPath("/wallpapers/loop.m4v")).toBe(true);
  expect(isSupportedWallpaperPath("/wallpapers/project.json")).toBe(false);
  expect(isVideoWallpaperPath("/wallpapers/loop.mp4")).toBe(true);
  expect(isVideoWallpaperPath("/wallpapers/scene.png")).toBe(false);

  expect(AVAILABLE_WALLPAPER_EFFECTS).toEqual(["none", "dither", "ascii", "halftone", "scanlines", "ripple", "rain"]);
  expect(isAvailableWallpaperEffect("dither")).toBe(true);
  expect(isAvailableWallpaperEffect("ascii")).toBe(true);
  expect(isAvailableWallpaperEffect("ripple")).toBe(true);
  expect(isAvailableWallpaperEffect("rain")).toBe(true);

  expect(
    isDynamicWallpaperConfig({
      path: "/wallpapers/scene.png",
      kind: "image",
    }),
  ).toBe(false);
  expect(
    isDynamicWallpaperConfig({
      path: "/wallpapers/loop.mp4",
    }),
  ).toBe(true);
  expect(
    isDynamicWallpaperConfig({
      path: `preset:${WALLPAPER_PRESETS[0]}`,
    }),
  ).toBe(true);
  expect(
    isDynamicWallpaperConfig({
      path: "preset:jelly",
      kind: "shader",
      preset: "jelly",
    }),
  ).toBe(true);
  // A retired preset still resolves — its stored wallpaper upgrades, never loses its shader.
  expect(
    isDynamicWallpaperConfig({
      path: "preset:stellar",
    }),
  ).toBe(true);
  expect(WALLPAPER_PRESETS).toEqual(["aurora", "pixel", "ascii", "jelly"]);
  expect(WALLPAPER_PRESET_META.aurora.dominantColor).toBeUndefined();
  expect(WALLPAPER_PRESET_META.pixel.dominantColor).toBeUndefined();
  expect(WALLPAPER_PRESET_META.ascii.dominantColor).toBeUndefined();
  expect(WALLPAPER_PRESET_META.jelly.dominantColor).toBe("#3340c8");

  // Retired presets upgrade cleanly to their modern successors; `aurora` is now first-class.
  expect("aurora" in LEGACY_WALLPAPER_PRESETS).toBe(false);
  expect(resolveWallpaperPreset("aurora")).toBe("aurora");
  expect(resolveWallpaperPreset("fluid")).toBe("aurora");
  expect(resolveWallpaperPreset("sunset")).toBe("aurora");
  expect(resolveWallpaperPreset("ember")).toBe("aurora");
  expect(resolveWallpaperPreset("cosmos")).toBe("aurora");
  expect(resolveWallpaperPreset("stellar")).toBe("aurora");
  expect(resolveWallpaperPreset("dotwave")).toBe("pixel");
  expect(resolveWallpaperPreset("matrix")).toBe("ascii");
  expect(resolveWallpaperPreset("flock")).toBe("jelly");
  expect(resolveWallpaperPreset("orbit")).toBe("jelly");
  for (const [legacy, target] of Object.entries(LEGACY_WALLPAPER_PRESETS)) {
    expect(resolveWallpaperPreset(legacy)).toBe(target);
    expect(WALLPAPER_PRESETS).toContain(target);
  }
  expect(DEFAULT_WALLPAPER_ADJUSTMENT.zoom).toBe(1);
});

test("isPausableWallpaper is true only where something animates", () => {
  expect(isPausableWallpaper(null, "none")).toBe(false);
  expect(isPausableWallpaper({ path: "/w/scene.png", kind: "image" }, "none")).toBe(false);
  expect(isPausableWallpaper({ path: "/w/scene.png", kind: "image" }, "dither")).toBe(false);
  expect(isPausableWallpaper({ path: "/w/scene.png", kind: "image" }, "rain")).toBe(true);
  expect(isPausableWallpaper({ path: "/w/scene.png", kind: "image" }, "ripple")).toBe(true);
  expect(isPausableWallpaper({ path: "/w/loop.mp4", kind: "video" }, "none")).toBe(true);
  expect(
    isPausableWallpaper(
      { path: `preset:${WALLPAPER_PRESETS[0]}`, kind: "shader", preset: WALLPAPER_PRESETS[0] },
      "none",
    ),
  ).toBe(true);

  expect(isAnimatedWallpaperEffect("ripple")).toBe(true);
  expect(isAnimatedWallpaperEffect("rain")).toBe(true);
  expect(isAnimatedWallpaperEffect("none")).toBe(false);
  expect(isAnimatedWallpaperEffect("dither")).toBe(false);
  expect(isAnimatedWallpaperEffect("scanlines")).toBe(false);
});

test("inspectVideoBytes extracts dimensions and dominant color from MP4 and WebM headers", () => {
  const mp4 = makeMp4WithTkhd(3840, 2160);
  const info = inspectVideoBytes(mp4, "/wallpapers/cyberpunk.mp4");
  expect(info).toBeDefined();
  expect(info?.kind).toBe("video");
  expect(info?.format).toBe("mp4");
  expect(info?.width).toBe(3840);
  expect(info?.height).toBe(2160);
  expect(info?.dominantColor).toMatch(/^#[0-9a-f]{6}$/);

  const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
  const webmInfo = inspectWallpaperBytes(webm, "/wallpapers/rain.webm");
  expect(webmInfo?.kind).toBe("video");
  expect(webmInfo?.format).toBe("webm");
  expect(webmInfo?.width).toBe(1920);
  expect(webmInfo?.height).toBe(1080);
});

test("inspectWallpaperBytes trusts content over the extension: a PNG named .mp4 is an image", () => {
  const png = new Uint8Array(33);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  png.set([0, 0, 0, 13], 8);
  png.set([0x49, 0x48, 0x44, 0x52], 12);
  png.set([0, 0, 0, 64], 16);
  png.set([0, 0, 0, 48], 20);
  png.set([8, 6, 0, 0, 0], 24);

  const renamed = inspectWallpaperBytes(png, "/wallpapers/fake-video.mp4");
  expect(renamed?.kind).toBe("image");
  expect(renamed?.format).toBe("png");
  expect(renamed?.width).toBe(64);
  expect(renamed?.height).toBe(48);

  // And the reverse direction: video bytes under an image-looking name stay video.
  const mp4 = makeMp4WithTkhd(1920, 1080);
  const misnamed = inspectWallpaperBytes(mp4, "/wallpapers/clip.png");
  expect(misnamed?.kind).toBe("video");
});

test("parseWallpaperEngineProject parses file, title, and normalized schemecolor", () => {
  const json = JSON.stringify({
    file: "neotokyo_loop.mp4",
    title: "Neo Tokyo Rain 4K",
    type: "video",
    general: {
      properties: {
        schemecolor: {
          order: 0,
          text: "ui_browse_properties_scheme_color",
          type: "color",
          value: "0.18 0.62 0.94",
        },
      },
    },
  });
  const parsed = parseWallpaperEngineProject(json);
  expect(parsed).toBeDefined();
  expect(parsed?.file).toBe("neotokyo_loop.mp4");
  expect(parsed?.title).toBe("Neo Tokyo Rain 4K");
  expect(parsed?.type).toBe("video");
  expect(parsed?.dominantColor).toMatch(/^#[0-9a-f]{6}$/);
});

test("dynamic shader effects and procedural presets provide WGSL sources and uniforms", () => {
  expect(WALLPAPER_EFFECTS).toContain("ripple");
  expect(WALLPAPER_EFFECTS).toContain("rain");
  expect(WALLPAPER_SHADERS.ripple).toContain("sample_content");
  expect(WALLPAPER_SHADERS.rain).toContain("sample_content");

  const rippleU = wallpaperShaderUniforms("ripple", true, 0.85);
  expect(rippleU.dark).toBe(1);
  expect(rippleU.energy).toBe(0.85);
  expect(rippleU.mouseX).toBe(0.5);

  const expectedUniformKeys = Object.keys(wallpaperPresetUniforms(true)).sort();
  expect(expectedUniformKeys.length).toBe(22);

  for (const preset of WALLPAPER_PRESETS) {
    const src = WALLPAPER_PRESET_SHADERS[preset];
    expect(src).toContain("fn shade(uv: vec2f) -> vec4f");
    // Off-screen pointer sentinel guard & no clock-multiplier phase jumps.
    expect(src).toContain("uniforms.mouseY > -0.5");
    expect(src).not.toMatch(/nsh\.time\s*\*\s*\(/);
    // Strict bidirectional equality between WGSL `struct Uniforms` and `wallpaperPresetUniforms`.
    const structMatch = src.match(/struct\s+Uniforms\s*\{([\s\S]*?)\}/);
    expect(structMatch).toBeTruthy();
    const wgslKeys = [...structMatch![1]!.matchAll(/(\w+)\s*:\s*f32/g)]
      .map((m) => m[1]!)
      .sort();
    expect(wgslKeys).toEqual(expectedUniformKeys);
  }
  const presetU = wallpaperPresetUniforms(false, 0.55);
  expect(presetU.dark).toBe(0);
  expect(presetU.energy).toBe(0.55);
  expect(presetU.mouseY).toBe(-2.0);
  expect(presetU.paperR).toBe(1);
  expect(presetU.paperG).toBe(1);
  expect(presetU.paperB).toBe(1);
});

test("wallpaperPresetRenderScale stratifies smooth vs crisp presets and clamps preview caps", () => {
  // Smooth diffused glow runs at 0.5 (-75% shaded pixels); crisp grid/glyph/SDF-digit presets hold 0.75 (-43.75%).
  expect(WALLPAPER_PRESET_RENDER_SCALE).toEqual({
    aurora: 0.5,
    pixel: 0.75,
    ascii: 0.75,
    jelly: 0.75,
  });
  for (const preset of WALLPAPER_PRESETS) {
    const scale = wallpaperPresetRenderScale(preset);
    expect(scale).toBe(WALLPAPER_PRESET_META[preset].renderScale);
    expect(scale).toBeGreaterThan(0);
    expect(scale).toBeLessThanOrEqual(1);
  }
  // Preview ceiling caps downward (e.g. 60x36 Settings button) without ever exceeding the preset's own scale.
  expect(wallpaperPresetRenderScale("aurora", 0.25)).toBe(0.25);
  expect(wallpaperPresetRenderScale("jelly", 0.25)).toBe(0.25);
  expect(wallpaperPresetRenderScale("aurora", 0.9)).toBe(0.5);
  expect(wallpaperPresetRenderScale("ascii", 0.9)).toBe(0.75);
  expect(wallpaperPresetRenderScale("pixel", 0.01)).toBe(0.125);
  expect(wallpaperPresetRenderScale("aurora", Number.NaN)).toBe(0.5);
});

test("shouldPauseWallpaper pauses on background, unfocus, hidden/minimized window, reduceMotion, or inactive layer", () => {
  const playing = {
    dynamicEnabled: true,
    surfacePaused: false,
    layerActive: true,
    userPaused: false,
    reducedMotion: false,
    pauseMode: "inactive" as const,
    lifecycle: "active" as const,
    windowVisible: true,
    windowMinimized: false,
  };
  expect(shouldPauseWallpaper(playing)).toBe(false);

  // Foreground gating under default "inactive" mode: pauses on both inactive and background, resumes on active.
  expect(shouldPauseWallpaper({ ...playing, lifecycle: "inactive" })).toBe(true);
  expect(shouldPauseWallpaper({ ...playing, lifecycle: "background" })).toBe(true);

  // "background" mode keeps playing while unfocused on screen, pauses once backgrounded.
  expect(shouldPauseWallpaper({ ...playing, pauseMode: "background", lifecycle: "inactive" })).toBe(false);
  expect(shouldPauseWallpaper({ ...playing, pauseMode: "background", lifecycle: "background" })).toBe(true);

  // "never" mode still pauses when the window is off-screen (macOS close-to-hide or minimized).
  expect(shouldPauseWallpaper({ ...playing, pauseMode: "never", lifecycle: "inactive" })).toBe(false);
  expect(shouldPauseWallpaper({ ...playing, pauseMode: "never", windowVisible: false })).toBe(true);
  expect(shouldPauseWallpaper({ ...playing, pauseMode: "never", windowMinimized: true })).toBe(true);

  // Reduced motion, manual pause, hidden layer, or occluded underlay always pause.
  expect(shouldPauseWallpaper({ ...playing, reducedMotion: true })).toBe(true);
  expect(shouldPauseWallpaper({ ...playing, userPaused: true })).toBe(true);
  expect(shouldPauseWallpaper({ ...playing, surfacePaused: true })).toBe(true);
  expect(shouldPauseWallpaper({ ...playing, layerActive: false })).toBe(true);
});
