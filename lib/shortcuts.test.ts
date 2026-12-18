import { expect, test } from "nsh/test";
import {
  bindingSearchText,
  countBindingCaps,
  filterShortcutSections,
  resolveShortcuts,
  SHORTCUT_GROUPS,
  splitKeystrokeTokens,
} from "./shortcuts";

test("splitKeystrokeTokens enforces Apple HIG modifier order and native Return glyph on macOS", () => {
  expect(splitKeystrokeTokens("mod+shift+]", "macos")).toEqual(["⇧", "⌘", "]"]);
  expect(splitKeystrokeTokens("mod+alt+q", "macos")).toEqual(["⌥", "⌘", "Q"]);
  expect(splitKeystrokeTokens("shift+mod+o", "macos")).toEqual(["⇧", "⌘", "O"]);
  expect(splitKeystrokeTokens("ctrl+alt+shift+mod+k", "macos")).toEqual(["⌃", "⌥", "⇧", "⌘", "K"]);
  expect(splitKeystrokeTokens("mod+enter", "macos")).toEqual(["⌘", "↩"]);
  expect(splitKeystrokeTokens("shift+enter", "macos")).toEqual(["⇧", "↩"]);
  expect(splitKeystrokeTokens("tab", "macos")).toEqual(["⇥"]);
  expect(splitKeystrokeTokens("escape", "macos")).toEqual(["Esc"]);
  expect(splitKeystrokeTokens("mod+/", "macos")).toEqual(["⌘", "/"]);
  expect(splitKeystrokeTokens("mod+\\", "macos")).toEqual(["⌘", "\\"]);
  expect(splitKeystrokeTokens("mod+.", "macos")).toEqual(["⌘", "."]);
  expect(splitKeystrokeTokens("plus", "macos")).toEqual(["+"]);
  expect(splitKeystrokeTokens("minus", "macos")).toEqual(["−"]);
});

test("splitKeystrokeTokens formats Windows and Linux chords accurately", () => {
  expect(splitKeystrokeTokens("mod+shift+]", "windows")).toEqual(["Ctrl", "Shift", "]"]);
  expect(splitKeystrokeTokens("alt+f4", "windows")).toEqual(["Alt", "F4"]);
  expect(splitKeystrokeTokens("mod+enter", "windows")).toEqual(["Ctrl", "Enter"]);
  expect(splitKeystrokeTokens("tab", "windows")).toEqual(["Tab"]);
  expect(splitKeystrokeTokens("mod+q", "linux")).toEqual(["Ctrl", "Q"]);
  expect(splitKeystrokeTokens("shift+alt+ctrl+k", "linux")).toEqual(["Ctrl", "Alt", "Shift", "K"]);
  expect(splitKeystrokeTokens("left", "linux")).toEqual(["←"]);
});

test("catalog resolves platform Quit binding and hides desktop-only entries on mobile", () => {
  const mac = resolveShortcuts({ os: "macos", desktop: true, sendMode: "steer" });
  const win = resolveShortcuts({ os: "windows", desktop: true, sendMode: "steer" });
  const linux = resolveShortcuts({ os: "linux", desktop: true, sendMode: "steer" });
  const mobile = resolveShortcuts({ os: "macos", desktop: false, sendMode: "steer" });

  expect(mac.find((e) => e.id === "quit-pipi")?.binding).toEqual({ kind: "chord", keys: "mod+q" });
  expect(win.find((e) => e.id === "quit-pipi")?.binding).toEqual({ kind: "chord", keys: "alt+f4" });
  expect(linux.find((e) => e.id === "quit-pipi")?.binding).toEqual({ kind: "chord", keys: "mod+q" });
  expect(mobile.find((e) => e.id === "quit-pipi")).toBeUndefined();

  expect(mac.find((e) => e.id === "quit-pipi-completely")?.binding).toEqual({ kind: "chord", keys: "mod+alt+q" });
  expect(win.find((e) => e.id === "quit-pipi-completely")?.binding).toEqual({ kind: "chord", keys: "mod+shift+q" });
  expect(linux.find((e) => e.id === "quit-pipi-completely")?.binding).toEqual({ kind: "chord", keys: "mod+shift+q" });
  expect(mobile.find((e) => e.id === "quit-pipi-completely")).toBeUndefined();
});

test("catalog has zero zombie shortcuts, splits tab navigation, and preserves literal '+'", () => {
  const entries = resolveShortcuts({ os: "macos", desktop: true, sendMode: "queue" });
  const titles = entries.map((e) => e.title);

  expect(titles).not.toContain("Toggle the bottom panel");
  expect(titles).not.toContain("Super Agent Panel");
  expect(titles).not.toContain("Next and previous tab");

  expect(entries.find((e) => e.id === "hide-show-sidebar")?.binding).toEqual({ kind: "chord", keys: "mod+shift+b" });
  expect(entries.find((e) => e.id === "previous-tab")?.binding).toEqual({ kind: "chord", keys: "mod+shift+[" });
  expect(entries.find((e) => e.id === "next-tab")?.binding).toEqual({ kind: "chord", keys: "mod+shift+]" });
  expect(entries.find((e) => e.id === "switch-tab-number")?.binding).toEqual({
    kind: "range",
    from: "mod+1",
    to: "mod+9",
  });

  const zoom = entries.find((e) => e.id === "lightbox-zoom");
  expect(zoom?.binding).toEqual({
    kind: "or",
    items: [
      { kind: "literal", text: "+" },
      { kind: "literal", text: "−" },
      { kind: "literal", text: "0" },
    ],
  });
  expect(countBindingCaps(zoom!.binding, "macos")).toBe(3);

  const sendQueue = entries.find((e) => e.id === "send-message")?.description;
  const sendSteer = resolveShortcuts({ os: "macos", desktop: true, sendMode: "steer" }).find(
    (e) => e.id === "send-message",
  )?.description;
  expect(sendQueue).not.toBe(sendSteer);
});

test("filterShortcutSections filters by group, Chinese/English keywords, and platform keys", () => {
  expect(SHORTCUT_GROUPS.map((g) => g.id)).toEqual(["navigation", "sessions", "input", "docs"]);

  const navOnly = filterShortcutSections({ group: "navigation", ctx: { os: "macos", desktop: true } });
  expect(navOnly.map((s) => s.group.id)).toEqual(["navigation"]);

  const splitHits = filterShortcutSections({ query: "分屏", ctx: { os: "macos", desktop: true } });
  const splitIds = splitHits.flatMap((s) => s.items.map((i) => i.id));
  expect(splitIds).toContain("toggle-split-view");
  expect(splitIds).toContain("open-in-split-view");

  const cmdHits = filterShortcutSections({ query: "cmd", ctx: { os: "macos", desktop: true } });
  expect(cmdHits.flatMap((s) => s.items.map((i) => i.id))).toContain("command-palette");

  const ctrlHits = filterShortcutSections({ query: "ctrl", ctx: { os: "windows", desktop: true } });
  expect(ctrlHits.flatMap((s) => s.items.map((i) => i.id))).toContain("command-palette");

  const escHits = filterShortcutSections({ query: "esc", ctx: { os: "macos", desktop: true } });
  expect(escHits.flatMap((s) => s.items.map((i) => i.id))).toEqual(["escape"]);

  const plusSearch = bindingSearchText({ kind: "literal", text: "+" }, "macos");
  expect(plusSearch).toContain("+");
  expect(plusSearch).toContain("plus");

  const completeQuitHits = filterShortcutSections({ query: "完全退出", ctx: { os: "macos", desktop: true } });
  expect(completeQuitHits.flatMap((s) => s.items.map((i) => i.id))).toEqual(["quit-pipi-completely"]);

  const emptyHits = filterShortcutSections({ query: "no-such-shortcut-xyz", ctx: { os: "macos", desktop: true } });
  expect(emptyHits).toEqual([]);
});
