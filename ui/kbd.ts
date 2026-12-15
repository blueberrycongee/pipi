import { platform } from "nsh";

const APPLE_MODIFIERS = new Set(["⌃", "⌥", "⇧", "⌘"]);

function normalizeKeyToken(token: string): string {
  return token === "⎋" ? "Esc" : token;
}

/**
 * Splits a formatted platform shortcut string into individual keycap tokens.
 * - Apple style: peels leading modifier glyphs (`⌃`, `⌥`, `⇧`, `⌘`) and keeps the
 *   remaining primary key intact (never breaking `Space`, `F12`, `←`, `→`), normalizing `⎋` → `Esc`.
 * - Non-Apple style: splits on `+` while preserving a literal `+` key (e.g. `Ctrl++` → `["Ctrl", "+"]`).
 */
export function splitFormattedKeystroke(formatted: string, apple: boolean): string[] {
  if (!formatted) return [];
  if (apple) {
    const tokens: string[] = [];
    let i = 0;
    while (i < formatted.length && APPLE_MODIFIERS.has(formatted[i]!)) {
      tokens.push(formatted[i]!);
      i++;
    }
    if (i < formatted.length) {
      tokens.push(normalizeKeyToken(formatted.slice(i)));
    }
    return tokens;
  }

  if (formatted === "+") return ["+"];
  const tokens: string[] = [];
  let start = 0;
  for (let i = 0; i < formatted.length; i++) {
    if (formatted[i] !== "+") continue;
    if (i > start) {
      tokens.push(normalizeKeyToken(formatted.slice(start, i)));
    } else {
      tokens.push("+");
    }
    start = i + 1;
  }
  if (start < formatted.length) {
    tokens.push(normalizeKeyToken(formatted.slice(start)));
  }
  return tokens;
}

/** Target desktop operating system for keycap tokenization. */
export type KeystrokeOs = "macos" | "windows" | "linux";

/** Structured shortcut representation rendered by `<KeyChord />`. */
export type ShortcutBinding =
  | { kind: "chord"; keys: string }
  | { kind: "literal"; text: string }
  | { kind: "or"; items: readonly ShortcutBinding[] }
  | { kind: "range"; from: string; to: string };

/** Resolves the active host platform into a keycap OS target. */
export function currentKeystrokeOs(): KeystrokeOs {
  if (platform.os === "windows") return "windows";
  if (platform.os === "linux") return "linux";
  return "macos";
}

type ModBucket = "ctrl" | "alt" | "shift" | "meta";

const MAC_MOD_LABEL: Record<ModBucket, string> = {
  ctrl: "⌃",
  alt: "⌥",
  shift: "⇧",
  meta: "⌘",
};

const PC_MOD_LABEL: Record<ModBucket, string> = {
  ctrl: "Ctrl",
  alt: "Alt",
  shift: "Shift",
  meta: "Meta",
};

const MAC_MOD_ORDER: readonly ModBucket[] = ["ctrl", "alt", "shift", "meta"];
const PC_MOD_ORDER: readonly ModBucket[] = ["ctrl", "alt", "shift", "meta"];

function classifyModifier(raw: string, os: KeystrokeOs): ModBucket | undefined {
  switch (raw) {
    case "ctrl":
    case "control":
      return "ctrl";
    case "alt":
    case "option":
    case "opt":
      return "alt";
    case "shift":
      return "shift";
    case "mod":
      return os === "macos" ? "meta" : "ctrl";
    case "cmd":
    case "command":
    case "meta":
    case "super":
      return "meta";
    default:
      return undefined;
  }
}

function formatKeyToken(raw: string, os: KeystrokeOs): string {
  const lower = raw.toLowerCase();
  if (os === "macos") {
    switch (lower) {
      case "enter":
      case "return":
        return "↩";
      case "tab":
        return "⇥";
      case "escape":
      case "esc":
        return "Esc";
      case "up":
      case "arrowup":
        return "↑";
      case "down":
      case "arrowdown":
        return "↓";
      case "left":
      case "arrowleft":
        return "←";
      case "right":
      case "arrowright":
        return "→";
      case "backspace":
        return "⌫";
      case "delete":
      case "del":
        return "⌦";
      case "space":
        return "Space";
      case "plus":
        return "+";
      case "minus":
        return "−";
    }
  } else {
    switch (lower) {
      case "enter":
      case "return":
        return "Enter";
      case "tab":
        return "Tab";
      case "escape":
      case "esc":
        return "Esc";
      case "up":
      case "arrowup":
        return "↑";
      case "down":
      case "arrowdown":
        return "↓";
      case "left":
      case "arrowleft":
        return "←";
      case "right":
      case "arrowright":
        return "→";
      case "backspace":
        return "Backspace";
      case "delete":
      case "del":
        return "Del";
      case "space":
        return "Space";
      case "plus":
        return "+";
      case "minus":
        return "−";
    }
  }
  if (/^[a-z]$/.test(lower) || /^f\d{1,2}$/.test(lower)) {
    return lower.toUpperCase();
  }
  return raw;
}

/**
 * Splits a canonical `keymap` keystroke string (e.g. `"mod+shift+]"`, `"alt+f4"`,
 * `"mod+enter"`, `"plus"`) into individual physical keycap tokens in platform order:
 * - macOS follows Apple HIG and `nsh` menu order: `⌃`, `⌥`, `⇧`, `⌘`, then the key (`↩` for Enter).
 * - Windows / Linux use `Ctrl`, `Alt`, `Shift`, then the key (`Enter` for Enter).
 */
export function splitKeystrokeTokens(keystroke: string, os: KeystrokeOs = currentKeystrokeOs()): string[] {
  const trimmed = keystroke.trim();
  if (!trimmed) return [];
  if (trimmed === "+") return ["+"];

  const parts = trimmed
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);

  const mods = new Set<ModBucket>();
  const keys: string[] = [];

  for (const part of parts) {
    const mod = classifyModifier(part.toLowerCase(), os);
    if (mod) {
      mods.add(mod);
    } else {
      keys.push(formatKeyToken(part, os));
    }
  }

  const modOrder = os === "macos" ? MAC_MOD_ORDER : PC_MOD_ORDER;
  const modLabels = os === "macos" ? MAC_MOD_LABEL : PC_MOD_LABEL;
  const out: string[] = [];
  for (const bucket of modOrder) {
    if (mods.has(bucket)) {
      out.push(bucket === "meta" && os === "windows" ? "Win" : modLabels[bucket]);
    }
  }
  for (const key of keys) {
    out.push(key);
  }
  return out;
}

/** Counts the total number of physical keycaps rendered by a binding. */
export function countBindingCaps(spec: ShortcutBinding, os: KeystrokeOs = currentKeystrokeOs()): number {
  switch (spec.kind) {
    case "chord":
      return splitKeystrokeTokens(spec.keys, os).length;
    case "literal":
      return 1;
    case "or":
      return spec.items.reduce((sum, item) => sum + countBindingCaps(item, os), 0);
    case "range":
      return splitKeystrokeTokens(spec.from, os).length + splitKeystrokeTokens(spec.to, os).length;
  }
}

/** Whether a binding renders multiple key groups joined by `/` or `–`. */
export function isCompoundBinding(spec: ShortcutBinding): boolean {
  return spec.kind === "or" || spec.kind === "range";
}

function keystrokeAliases(keystroke: string, os: KeystrokeOs): string[] {
  const tokens = splitKeystrokeTokens(keystroke, os);
  const aliases: string[] = [keystroke, tokens.join(" "), tokens.join("")];
  const lower = keystroke.toLowerCase();
  const parts = lower.split("+").map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    if (part === "mod") {
      aliases.push(os === "macos" ? "cmd command ⌘" : "ctrl control");
    } else if (part === "shift") {
      aliases.push("shift ⇧");
    } else if (part === "alt" || part === "option") {
      aliases.push("alt option ⌥");
    } else if (part === "ctrl" || part === "control") {
      aliases.push("ctrl control ⌃");
    } else if (part === "enter" || part === "return") {
      aliases.push("enter return ↩");
    } else if (part === "escape" || part === "esc") {
      aliases.push("esc escape");
    } else if (part === "tab") {
      aliases.push("tab ⇥");
    } else if (part === "up") {
      aliases.push("up arrow ↑");
    } else if (part === "down") {
      aliases.push("down arrow ↓");
    } else if (part === "left") {
      aliases.push("left arrow ←");
    } else if (part === "right") {
      aliases.push("right arrow →");
    } else if (part === "plus") {
      aliases.push("+ plus");
    } else if (part === "minus") {
      aliases.push("- − minus");
    }
  }
  return aliases;
}

/** Builds a searchable string of rendered tokens and platform aliases for a binding. */
export function bindingSearchText(spec: ShortcutBinding, os: KeystrokeOs = currentKeystrokeOs()): string {
  switch (spec.kind) {
    case "chord":
      return keystrokeAliases(spec.keys, os).join(" ");
    case "literal": {
      const extra = spec.text === "−" ? " - minus" : spec.text === "+" ? " plus" : "";
      return `${spec.text}${extra}`;
    }
    case "or":
      return spec.items.map((item) => bindingSearchText(item, os)).join(" ");
    case "range":
      return `${keystrokeAliases(spec.from, os).join(" ")} ${keystrokeAliases(spec.to, os).join(" ")} 1-9 1–9`;
  }
}
