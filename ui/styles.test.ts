import { expect, test } from "nsh/test";
import {
  GLASS_ISLAND_INTERACTIVE,
  GLASS_ISLAND_STYLE,
  GLASS_ISLAND_SURFACE,
  GLASS_REGULAR,
  glassIslandStyleFor,
  glassIslandSurfaceFor,
  isMacos26OrNewer,
} from "./styles";

// Pure macOS 26 Liquid Glass island recipes and version gating across all four
// platform tiers (macOS >= 26, macOS < 26, Windows, Linux).
//
//   nsh test ui/styles.test.ts

test("isMacos26OrNewer parses macOS major versions safely and rejects other OSes", () => {
  expect(isMacos26OrNewer("macos", "26")).toBe(true);
  expect(isMacos26OrNewer("macos", "26.0")).toBe(true);
  expect(isMacos26OrNewer("macos", "26.1")).toBe(true);
  expect(isMacos26OrNewer("macos", "27.0.1")).toBe(true);

  expect(isMacos26OrNewer("macos", "15.7")).toBe(false);
  expect(isMacos26OrNewer("macos", "15.0")).toBe(false);
  expect(isMacos26OrNewer("macos", "25.9")).toBe(false);
  expect(isMacos26OrNewer("macos", "0.0")).toBe(false);
  expect(isMacos26OrNewer("macos", "")).toBe(false);
  expect(isMacos26OrNewer("macos", "unknown")).toBe(false);
  expect(isMacos26OrNewer("macos", "-26.0")).toBe(false);

  for (const os of ["windows", "linux", "ios", "android", "web"]) {
    expect(isMacos26OrNewer(os, "26.0")).toBe(false);
    expect(isMacos26OrNewer(os, "27.0.1")).toBe(false);
  }
});

test("glassIslandSurfaceFor returns the pure shadow-only glass recipe on macOS 26+ and tiered fallbacks elsewhere", () => {
  for (const version of ["26.0", "26.1", "27.0.1"]) {
    const surface = glassIslandSurfaceFor("macos", version);
    expect(surface).toBe("shadow-glass dark:shadow-glass-dark");
    expect(surface.includes("bg-")).toBe(false);
    expect(surface.includes("border")).toBe(false);
    expect(surface.includes("corner-squircle")).toBe(false);
  }

  expect(glassIslandSurfaceFor("macos", "15.7")).toBe(
    "border-[0.5px] border-hairline bg-card/40 shadow-glass dark:bg-card/36 dark:shadow-glass-dark",
  );
  expect(glassIslandSurfaceFor("windows", "10.0")).toBe(
    "border-[0.5px] border-hairline bg-card/78 shadow-glass dark:bg-card/74 dark:shadow-glass-dark",
  );
  expect(glassIslandSurfaceFor("linux", "6.8")).toBe(
    "border-[0.5px] border-hairline bg-card shadow-glass dark:bg-card dark:shadow-glass-dark",
  );
});

test("glassIslandStyleFor enables native glassEffect on macOS 26+, backdrop blur on macOS < 26 and Windows, and none on Linux", () => {
  for (const version of ["26.0", "27.0.1"]) {
    const style = glassIslandStyleFor("macos", version);
    expect(style).toEqual(GLASS_REGULAR);
    expect(style?.glassEffect).toBe("regular");
    expect(style?.backdropFilter).toBe("blur(28px) saturate(180%)");
  }

  const mac15 = glassIslandStyleFor("macos", "15.7");
  expect(mac15?.glassEffect).toBe(undefined);
  expect(mac15?.backdropFilter).toBe("blur(28px) saturate(180%)");

  const win = glassIslandStyleFor("windows", "11.0");
  expect(win?.glassEffect).toBe(undefined);
  expect(win?.backdropFilter).toBe("blur(28px) saturate(180%)");

  expect(glassIslandStyleFor("linux", "6.8")).toBe(undefined);
});

test("GLASS_ISLAND constants match the current platform helpers", () => {
  expect(GLASS_ISLAND_SURFACE).toBe(glassIslandSurfaceFor());
  expect(GLASS_ISLAND_STYLE).toEqual(glassIslandStyleFor());
  expect(GLASS_ISLAND_INTERACTIVE).toBe("hover:bg-foreground/4 active:bg-foreground/8");
});
