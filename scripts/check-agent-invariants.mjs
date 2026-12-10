#!/usr/bin/env node
// Static gates for the invariants the house rules state in prose (`INV-01`…
// `INV-20`, minus the ones only a running app can judge — those live in
// `tests/arch-invariants.test.ts` and `sidecar/arch-invariants.test.mjs`).
//
// Zero dependencies, one pass over the tree, a non-zero exit when anything is
// violated. Every rule is paired with a negative case in
// `scripts/check-agent-invariants.test.mjs`, so a gate that stops catching its
// violation fails the same suite it protects.
//
//   node scripts/check-agent-invariants.mjs            (project root: cwd)
//   node scripts/check-agent-invariants.mjs --root DIR
//
// A rule never invents a convention: each one restates a line of `AGENTS.md` —
// or of a source file that is itself the authority (`theme.json`, `colors.ts`) —
// as a property of the source, and its message says which.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASELINE_PATH, baselineDrift, extractMessages } from "./extract-i18n.mjs";

/** What each rule guarantees, in one line. Printed by `--list`. */
export const RULES = {
  "INV-01": "components use theme tokens only — no raw hex, no Tailwind palette colour classes",
  "INV-02": "frontend code reads the environment through lib/env.ts, never process.env directly",
  "INV-03": "LayoutAnimation is confined to ui/motion.ts, guarded by !isRunning() where a chat list may be live, and never armed before an await",
  "INV-04": "nothing renders <FloatingLayer> and also plays enter()/enterStagger()",
  "INV-05": "ViewDeck panes hide with display: \"none\" and an active pane omits display (never display: \"flex\")",
  "INV-06": "the shared SCRIM scrim never carries a backdrop filter",
  "INV-07": "titleBarArea().height is read only by lib/layout.ts and ui/Zoom.tsx's non-macOS branch",
  "INV-08": "host <Input> never takes a native placeholder= (TextField overlays a <Text>)",
  "INV-09": "a class expression never pairs transition-all/PRESS with a conditional font weight",
  "INV-10": "bubble/row entrances never animate width, minWidth or maxWidth",
  "INV-11": "FloatingLayer uses bounded timing (<= 220ms) and no unbounded spring",
  "INV-12": "Settings carries no Automations section and no single-engine section",
  "INV-13": "JSONL framing splits on LF only — no readline/createInterface, never on U+2028/U+2029",
  "INV-14": "sidecar listeners bind 127.0.0.1; the trigger store writes 0o600 and compares secrets with timingSafeEqual",
  "INV-15": "every Node child the daemon spawns inherits sidecarHandoffEnv",
  "INV-16": "lib/locales/source-messages.json is exactly the extracted tr/tf/tp baseline, and holds no stray exclamation marks",
  "INV-17": "toast() folds to one line, caps at 120 chars, and renews the same message in place",
  "INV-18": "custom shadow/font-size tokens are declared, var(--token) resolves, and nsh.json matches package.json",
  "INV-19": "read-only tool tables name only tools the daemon really exposes, and only the actions it really marks read-only",
  "INV-20": "transcript folds are keyed by conversationKey(), never the lagging sessionId",
  "INV-21": "an IconButton suppresses its tooltip only as a self-evident close (icon=\"x\"), never to quiet any other icon",
  "INV-22": "a surface that renders <FloatingLayer> creates no timer outside its open/active state, and keys the rows it lists",
};

const SKIP_DIRS = new Set([".git", ".nsh", "node_modules", "dist", "build", "release", "thirdparty"]);
const TEST_FILE = /\.test\.(?:ts|tsx|mjs)$/;
const isFrontend = (file) => file === "App.tsx" || file.startsWith("views/") || file.startsWith("ui/");
const isSurface = (file) => file.startsWith("views/") || file.startsWith("ui/");
const isLogic = (file) =>
  file === "App.tsx" || /^(?:views|ui|store|pi|lib|agents)\//.test(file);
const isNode = (file) => /^(?:pi|sidecar)\//.test(file) && !TEST_FILE.test(file);

/** Reads the whole tree once: source files by relative path, plus the manifests. */
export function loadProject(root = process.cwd()) {
  const files = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else {
        const rel = path.relative(root, abs).split(path.sep).join("/");
        if (/\.(?:ts|tsx|mjs)$/.test(entry.name) || rel === BASELINE_PATH) files.set(rel, fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n"));
      }
    }
  };
  walk(root);
  const json = (name) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  return { root, files, nsh: json("nsh.json"), pkg: json("package.json"), theme: json("theme.json") };
}

const lineAt = (source, index) => source.slice(0, index).split("\n").length;
const stripLineComments = (source) =>
  source
    .split("\n")
    .map((line) => {
      const at = line.indexOf("//");
      return at === -1 ? line : line.slice(0, at);
    })
    .join("\n");

/** The text of a balanced `{...}` / `(...)` / `[...]` starting at `open`. */
function balanced(source, open) {
  const closeOf = { "{": "}", "(": ")", "[": "]" };
  const opening = source[open];
  const pair = closeOf[opening];
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i] === c) break;
        else i++;
      }
      i++;
      continue;
    }
    if (c === opening) depth++;
    else if (c === pair) {
      depth--;
      if (!depth) return { text: source.slice(open, i + 1), end: i + 1 };
    }
    i++;
  }
  return { text: source.slice(open), end: source.length };
}

/** Every `class=...` expression in a TSX/TS source, as its raw source text. */
function classExpressions(source) {
  const out = [];
  let at = 0;
  while ((at = source.indexOf("class=", at)) !== -1) {
    let i = at + 6;
    while (source[i] === " " || source[i] === "\n") i++;
    const c = source[i];
    if (c === '"' || c === "'") {
      const end = source.indexOf(c, i + 1);
      if (end === -1) break;
      out.push({ text: source.slice(i + 1, end), at });
      at = end + 1;
      continue;
    }
    if (c === "{") {
      const block = balanced(source, i);
      out.push({ text: block.text, at });
      at = block.end;
      continue;
    }
    at += 6;
  }
  return out;
}

/** Every call of `name(` with its argument list text. */
function callSites(source, name) {
  const out = [];
  const re = new RegExp(`(?<![\\w$])${name.replace(/[.$]/g, "\\$&")}\\s*\\(`, "g");
  let m;
  while ((m = re.exec(source))) {
    const head = source.slice(Math.max(0, m.index - 20), m.index);
    if (/\bfunction\s+$/.test(head)) continue;
    const open = source.indexOf("(", m.index);
    const block = balanced(source, open);
    out.push({ at: m.index, text: block.text, end: block.end });
    re.lastIndex = block.end;
  }
  return out;
}

/** The `{ ... }` function body that encloses `index`, or undefined at top level. */
function enclosingBody(source, index) {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (source[i] === "}") depth++;
    else if (source[i] === "{") {
      if (depth === 0) {
        const brace = balanced(source, i);
        return { start: i, end: brace.end };
      }
      depth--;
    }
  }
  return undefined;
}

/** The `if (condition)` that guards `index`: the nearest one whose statement has
 * not already closed before the call (braced blocks and one-line guards alike). */
function guardingIf(source, index) {
  const floor = Math.max(0, index - 400);
  const window = source.slice(floor, index);
  let at = window.lastIndexOf("if (");
  while (at !== -1) {
    const condOpen = floor + at + 3;
    const cond = balanced(source, condOpen);
    if (!source.slice(cond.end, index).includes("}")) return { condition: cond.text, from: condOpen };
    at = window.lastIndexOf("if (", at - 1);
  }
  return undefined;
}

/** Splits a call's argument list at top-level commas. */
function splitArgs(callText) {
  const inner = callText.slice(callText.indexOf("(") + 1, -1);
  const args = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < inner.length) {
    const c = inner[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < inner.length) {
        if (inner[i] === "\\") i += 2;
        else if (inner[i] === c) break;
        else i++;
      }
      i++;
      continue;
    }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
    i++;
  }
  const tail = inner.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

/** The source with every comment blanked out (same length), so prose about a rule
 * never counts as a use of it. */
function blankComments(source) {
  const out = source.split("");
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i] === c) break;
        else i++;
      }
      i++;
      continue;
    }
    if (source.startsWith("//", i)) {
      while (i < source.length && source[i] !== "\n") out[i++] = " ";
      continue;
    }
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      for (; i < stop; i++) if (source[i] !== "\n") out[i] = " ";
      continue;
    }
    i++;
  }
  return out.join("");
}

const violation = (rule, file, source, index, message) => ({ rule, file, line: lineAt(source, index), message });

/** The text of the JSX open tag starting at `<` at `start` (nested braces honoured). */
function jsxOpenTag(source, start) {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i] === c) break;
        else i++;
      }
      i++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return source.slice(start, i + 1);
    i++;
  }
  return source.slice(start);
}

/** Whether the guard that encloses `index` names a surface's open/active state. */
function openedStateGuard(source, index) {
  const openState = /\b(?:open|opened|opening|isOpen|openFor|visible|showing|shown|active|activated|mounted|focused|foreground)\w*\b/;
  const guard = guardingIf(source, index);
  if (guard && openState.test(guard.condition)) return true;
  // A JSX gate beside it (`<If when={open()}>` … `</If>`) counts as the same gate.
  let at = -1;
  while ((at = source.indexOf("<If when={", at + 1)) !== -1) {
    if (at > index) break;
    const closeAt = source.lastIndexOf("</If>", index);
    if (closeAt < at) continue;
    const brace = balanced(source, at + "<If when=".length);
    if (openState.test(brace.text)) return true;
  }
  return false;
}

// ── Per-file rules ──────────────────────────────────────────────────────────

const PALETTE =
  "(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)";

function frontendRule(rule, file, source, input) {
    const found = [];
    if (rule === "INV-01") {
      const hex = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
      let m;
      while ((m = hex.exec(source))) found.push(violation(rule, file, source, m.index, `raw colour ${m[0]} — a theme token belongs here`));
      const palette = new RegExp(`\\b(?:bg|text|border|ring|fill|stroke|from|via|to)-${PALETTE}-\\d{2,3}\\b`, "g");
      while ((m = palette.exec(source))) found.push(violation(rule, file, source, m.index, `Tailwind palette class ${m[0]} — name the semantic token instead`));
    }
    if (rule === "INV-02") {
      if (file !== "lib/env.ts") {
        const env = /\bprocess\.env\b/g;
        let m;
        while ((m = env.exec(source))) found.push(violation(rule, file, source, m.index, "process.env here — read it through lib/env.ts's env()"));
      }
    }
    if (rule === "INV-03") {
      const layout = "LayoutAnimation.configureNext";
      const code = blankComments(source);
      if (file.startsWith("ui/") && file !== "ui/motion.ts") {
        for (const name of [layout, "animateNextLayout(", "animateLayoutOn("]) {
          let at = -1;
          while ((at = code.indexOf(name, at + 1)) !== -1) found.push(violation(rule, file, source, at, `${name} in the component kit — generic controls never arm a window-wide layout animation`));
        }
      }
      if (file !== "ui/motion.ts" && file !== "views/Shell.tsx") {
        let at = -1;
        while ((at = code.indexOf(layout, at + 1)) !== -1) found.push(violation(rule, file, source, at, "LayoutAnimation.configureNext outside ui/motion.ts / views/Shell.tsx"));
      }
      for (const name of ["animateNextLayout(", "animateLayoutOn(", "animateLayoutPass(", "LayoutAnimation.configureNext"]) {
        if (file === "ui/motion.ts") continue;
        for (const site of callSites(blankComments(source), name.replace(/\($/, ""))) {
          const guard = guardingIf(source, site.at);
          // The gate is a read of the run state, whichever way the file reads it
          // (`isRunning()` or `untracked(isRunning)`).
          if (!guard || !/\bisRunning\b/.test(guard.condition)) {
            found.push(violation(rule, file, source, site.at, `${name.replace(/\($/, "")} without an enclosing \`if (!isRunning())\` guard`));
            continue;
          }
          if (/\bawait\b/.test(source.slice(guard.from, site.at))) found.push(violation(rule, file, source, site.at, `${name.replace(/\($/, "")} armed after an await — the layout it meant to animate has already passed`));
        }
      }
      for (const site of callSites(source, "animateLayoutOn")) {
        const first = splitArgs(site.text)[0] ?? "";
        if (/\bisRunning\b|\bphase\b|\bstatus\b/.test(first)) found.push(violation(rule, file, source, site.at, "animateLayoutOn keyed to run state — a run that starts re-lays the transcript mid-animation"));
      }
    }
    if (rule === "INV-04" && source.includes("<FloatingLayer")) {
      for (const name of ["enter", "enterStagger"]) {
        const re = new RegExp(`(?<![\\w$.])${name}\\s*\\(`, "g");
        let m;
        while ((m = re.exec(source))) found.push(violation(rule, file, source, m.index, `${name}() inside a surface that renders <FloatingLayer> — the layer already animates as one`));
      }
    }
    if (rule === "INV-05") {
      const flex = /display:\s*["']flex["']/g;
      const code = blankComments(source);
      let m;
      while ((m = flex.exec(code))) found.push(violation(rule, file, source, m.index, 'display: "flex" — an active deck/column pane omits display to keep nsh\'s vertical column'));
    }
    if (rule === "INV-06") {
      if (file === "ui/styles.ts") {
        const at = source.indexOf("export const SCRIM");
        if (at !== -1) {
          const lineEnd = source.indexOf("\n", at);
          const value = stripLineComments(source.slice(at, lineEnd === -1 ? source.length : lineEnd));
          if (/backdrop/i.test(value)) found.push(violation(rule, file, source, at, "SCRIM carries a backdrop filter — macOS draws it as a system material and hides the window"));
        }
      }
      const lines = stripLineComments(source).split("\n");
      lines.forEach((line, i) => {
        if (line.includes("SCRIM") && /backdrop(?:Filter|Material)/i.test(line)) found.push(violation(rule, file, source, source.split("\n").slice(0, i).join("\n").length, `a SCRIM surface carries a backdrop filter (${line.trim().slice(0, 60)})`));
      });
    }
    if (rule === "INV-07") {
      if (file !== "lib/layout.ts" && file !== "ui/Zoom.tsx") {
        const re = /titleBarArea\(\)\.height/g;
        let m;
        while ((m = re.exec(source))) found.push(violation(rule, file, source, m.index, "titleBarArea().height — macOS inflates it after recentring the traffic lights; use TITLE_BAR_HEIGHT/topBarHeight()"));
      }
    }
    // INV-08's subject is `TextField` (ui/Controls.tsx): its placeholder is an
    // overlay `<Text>`, never the host `Input`'s own. The kit is therefore the
    // whole checked surface — a bare `<Input>` in a view predates `TextField`
    // and is not what the house rule is about.
    if (rule === "INV-21" && isSurface(file)) {
      let at = -1;
      while ((at = source.indexOf("<IconButton", at + 1)) !== -1) {
        const tag = jsxOpenTag(source, at);
        const off = /\btooltip\s*=\s*\{false\}/.exec(tag);
        if (!off) continue;
        // The one documented exception: a self-evident close `×`.
        const icon = /\bicon\s*=\s*(?:"x"|\{"x"\}|\{'x'\}|`x`)/.test(tag);
        if (!icon) found.push(violation(rule, file, source, at + off.index, 'tooltip={false} on an icon button that is not a self-evident close — an icon-only control carries a tooltip with its label'));
      }
    }
    if (rule === "INV-22" && isSurface(file) && /\.tsx$/.test(file) && source.includes("<FloatingLayer")) {
      const code = blankComments(source);
      let at = -1;
      while ((at = code.indexOf("setInterval(", at + 1)) !== -1) {
        if (!openedStateGuard(source, at)) found.push(violation(rule, file, source, at, "setInterval() in a surface that renders <FloatingLayer>, outside any guard on its open/active state — a closed sheet keeps ticking"));
      }
      at = -1;
      while ((at = source.indexOf("<Each", at + 1)) !== -1) {
        const tag = jsxOpenTag(source, at);
        if (/\bkey\s*=/.test(tag)) continue;
        const of = /\bof\s*=\s*(\{[^}]*\}|"[^"]*"|[A-Za-z_$][\w$.]*)/.exec(tag);
        // A bare name is a tuple or a primitive list the file declares itself
        // (nsh keys those by value); a member path is rows with identity.
        const path_ = of ? /[.\[]/.test(of[1].replace(/^\{|\}$/g, "")) : false;
        if (path_) found.push(violation(rule, file, source, at, "<Each> over a member path without key= — rows with identity re-mount every render"));
      }
    }
    if (rule === "INV-08" && file.startsWith("ui/") && /\.(?:tsx)$/.test(file)) {
      const openTag = (start) => {
        let depth = 0;
        let i = start;
        while (i < source.length) {
          const c = source[i];
          if (c === '"' || c === "'" || c === "`") {
            i++;
            while (i < source.length) {
              if (source[i] === "\\") i += 2;
              else if (source[i] === c) break;
              else i++;
            }
            i++;
            continue;
          }
          if (c === "{") depth++;
          else if (c === "}") depth--;
          else if (c === ">" && depth === 0) return source.slice(start, i + 1);
          i++;
        }
        return source.slice(start);
      };
      let at = -1;
      while ((at = source.indexOf("<Input", at + 1)) !== -1) {
        const tag = openTag(at);
        const placeholder = /\bplaceholder\s*=/.exec(tag);
        if (placeholder) found.push(violation(rule, file, source, at + placeholder.index, "native placeholder= on a host <Input> — overlay a <Text> (TextField) instead"));
      }
    }
    if (rule === "INV-09") {
      const tension = /(?:transition-all|\$\{PRESS\})/;
      const conditionalFont = /(?:\?\s*[^?:]*?["'`][^"'`]*\bfont-(?:medium|semibold|bold)\b[^"'`]*["'`])|(?:["'`][^"'`]*\bfont-(?:medium|semibold|bold)\b[^"'`]*["'`][^?]*?:)/;
      for (const expr of classExpressions(source)) {
        if (tension.test(expr.text) && conditionalFont.test(expr.text)) {
          found.push(violation(rule, file, source, expr.at, "transition-all/PRESS beside a conditional font weight — use transition-colors, or the flip blinks on commit"));
        }
      }
    }
    if (rule === "INV-10" && ["ui/motion.ts", "ui/pip-throw.ts", "views/Rows.tsx", "views/PipRow.tsx"].includes(file)) {
      let at = -1;
      while ((at = source.indexOf("keyframes:", at + 1)) !== -1) {
        let i = at + "keyframes:".length;
        while (source[i] === " ") i++;
        if (source[i] !== "{") continue;
        const block = balanced(source, i);
        const width = /\b(?:maxWidth|minWidth|width)\s*:/.exec(block.text);
        if (width) found.push(violation(rule, file, source, at + width.index, `an entrance keyframe animates ${width[0].replace(/\s*:$/, "")} — a bubble whose width moves re-wraps its words every frame`));
      }
      const direct = /\.\s*(?:maxWidth|minWidth|width)\s*\.\s*(?:timing|keyframes|spring)\s*\(/g;
      let m;
      while ((m = direct.exec(source))) found.push(violation(rule, file, source, m.index, "an animated value named width — size is never animated"));
      const created = /const\s+(\w*(?:[Ww]idth))\w*\s*=\s*createAnimatedValue\(/g;
      while ((m = created.exec(source))) found.push(violation(rule, file, source, m.index, `animated value \`${m[1]}\` bound to width`));
    }
    if (rule === "INV-11" && file === "ui/Reveal.tsx") {
      const at = source.indexOf("export function FloatingLayer");
      if (at === -1) found.push(violation(rule, file, source, 0, "FloatingLayer is gone — its bounded timing contract cannot be held"));
      else {
        const open = source.indexOf("{", source.indexOf(") {", at));
        const body = open === -1 ? source.slice(at) : balanced(source, open).text;
        const spring = /\.\s*spring\s*\(|Animated\.spring\s*\(/g;
        let m;
        while ((m = spring.exec(body))) found.push(violation(rule, file, source, at + m.index, "FloatingLayer on an unbounded spring — nsh never goes idle, and a close that reverses snaps"));
        const timing = /export const FLOATING_LAYER_TIMING = \{([^}]*)\}/.exec(source);
        if (!timing) found.push(violation(rule, file, source, at, "FLOATING_LAYER_TIMING is gone — the layer's bounded clocks are no longer declared"));
        else
          for (const clock of timing[1].matchAll(/(\w+)\s*:\s*(\d+)/g)) {
            if (Number(clock[2]) > 220) found.push(violation(rule, file, source, at, `FloatingLayer ${clock[1]} is ${clock[2]}ms — a sheet transition stays within 220ms`));
          }
      }
    }
    if (rule === "INV-12" && file === "lib/settings-sections.ts") {
      const ids = [...source.matchAll(/\bid:\s*"([^"]+)"/g)].map((m) => m[1]);
      for (const id of ids) {
        if (/^(?:automations?|triggers?|events)$/.test(id)) found.push(violation(rule, file, source, source.indexOf(`id: "${id}"`), `Settings section "${id}" — automations belong to their Super Agent, never a settings page`));
      }
    }
    if (rule === "INV-18") {
      const shadows = new Set([...(input.nsh?.tailwind?.shadow ? Object.keys(input.nsh.tailwind.shadow) : []), "sm", "md", "lg", "xl", "2xl", "inner", "none"]);
      const shadow = /\bshadow-([a-z][a-z0-9-]*)/g;
      let m;
      while ((m = shadow.exec(source))) if (!shadows.has(m[1])) found.push(violation(rule, file, source, m.index, `shadow-${m[1]} is not declared in nsh.json tailwind.shadow`));
      const sizes = new Set(input.nsh?.tailwind?.fontSize ? Object.keys(input.nsh.tailwind.fontSize) : []);
      const size = /\btext-(2xs|3xs|4xs|md)\b/g;
      while ((m = size.exec(source))) if (!sizes.has(m[1])) found.push(violation(rule, file, source, m.index, `text-${m[1]} is not declared in nsh.json tailwind.fontSize`));
      const themeTokens = new Set(
        input.theme?.cssVars ? [...Object.keys(input.theme.cssVars.theme ?? {}), ...Object.keys(input.theme.cssVars.light ?? {}), ...Object.keys(input.theme.cssVars.dark ?? {})] : [],
      );
      const cssVar = /var\(--([a-z0-9-]+)\)/g;
      while ((m = cssVar.exec(source))) if (!themeTokens.has(m[1])) found.push(violation(rule, file, source, m.index, `var(--${m[1]}) names no token in theme.json`));
    }
    if (rule === "INV-20" && file === "views/Rows.tsx") {
      if (!source.includes("choices()[conversationKey()]")) found.push(violation(rule, file, source, 0, "fold state is no longer keyed by conversationKey()"));
      const keyedBySession = /\b(?:choices\(\)|choices\.update)\s*[\s\S]{0,200}?\bsessionId\b/.exec(source);
      if (keyedBySession) found.push(violation(rule, file, source, keyedBySession.index, "fold state keyed by sessionId instead of conversationKey()"));
    }
    return found;
}

function checkNode(file, source) {
  const found = [];
  if (file === "pi/jsonl.ts" && !source.includes('indexOf("\\n")')) found.push(violation("INV-13", file, source, 0, "pi/jsonl.ts no longer splits with indexOf(\"\\n\") — LF-only framing is the protocol"));
  if (isNode(file)) {
    const readline = /\b(?:from\s+["']node:readline|require\(["']readline["']\)|createInterface\s*\()/g;
    let m;
    while ((m = readline.exec(source))) found.push(violation("INV-13", file, source, m.index, "readline/createInterface — it splits a JSON string on U+2028/U+2029; split on LF by hand"));
    const unicodeSplit = /split\(\s*\/[^/\n]*\\u2028[^/\n]*\/\s*\)/g;
    while ((m = unicodeSplit.exec(source))) found.push(violation("INV-13", file, source, m.index, "a line splitter that treats U+2028 as a record boundary"));
    if (/^sidecar\/.*\.mjs$/.test(file)) {
      // remote-host.mjs is the one intentional exception: it exists only to serve
      // paired phones/mesh peers after the Mobile Beta gate opens, and binds its
      // public interface explicitly. Every other sidecar listener stays loopback.
      if (file !== "sidecar/remote-host.mjs") {
        for (const site of callSites(source, "listen")) {
          if (!/127\.0\.0\.1/.test(site.text)) found.push(violation("INV-14", file, source, site.at, "a listener without an explicit 127.0.0.1 bind"));
        }
      }
      const loose = /\bmode:\s*0o(?:644|666|664)\b/g;
      while ((m = loose.exec(source))) found.push(violation("INV-14", file, source, m.index, "a sidecar store written world/group-readable — 0o600 is the house rule"));
      if (file === "sidecar/triggers.mjs") {
        if (!source.includes("timingSafeEqual")) found.push(violation("INV-14", file, source, 0, "triggers.mjs no longer compares webhook secrets with crypto.timingSafeEqual"));
        if (!source.includes("0o600")) found.push(violation("INV-14", file, source, 0, "triggers.mjs no longer writes its store 0o600"));
      }
    }
    if (file === "sidecar/pipi-daemon.mjs") {
      const missing = unhandedNodeChildren(source);
      for (const site of missing) found.push(violation("INV-15", file, source, site.at, `${site.name}: a Node child spawned without sidecarHandoffEnv in its environment`));
    }
  }
  return found;
}

/**
 * INV-15: every `spawn(pipiNodeExecutable(), …)` / `execFile(pipiNodeExecutable(), …)`
 * in the daemon must hand its child `sidecarHandoffEnv()` — directly, or through the
 * env argument of the function that spawns it (traced to its call sites).
 */
export function unhandedNodeChildren(source) {
  const failures = [];
  const functions = [];
  const decl = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/gm;
  let m;
  while ((m = decl.exec(source))) {
    const bodyOpen = source.indexOf("{", m.index + m[0].length);
    if (bodyOpen === -1) continue;
    const body = balanced(source, bodyOpen);
    functions.push({ name: m[1], params: m[2].split(",").map((p) => p.trim().split("=")[0].trim()).filter(Boolean), start: m.index, bodyStart: bodyOpen, end: body.end });
  }
  const functionAt = (index) => functions.filter((fn) => index >= fn.bodyStart && index < fn.end).sort((a, b) => b.bodyStart - a.bodyStart)[0];

  const callsOf = (name) => callSites(source, name).filter((site) => !new RegExp(`function\\s+${name}\\s*\\($`).test(source.slice(Math.max(0, site.at - name.length - 12), site.at)));

  const resolves = (expression, siteIndex, depth = 0) => {
    if (depth > 5) return false;
    let expr = expression;
    const fn = functionAt(siteIndex);
    const alias = /^([A-Za-z_$][\w$]*)$/.exec(expr.trim());
    if (alias && fn) {
      const name = alias[1];
      const local = new RegExp(`\\bconst\\s+${name}\\s*=\\s*`).exec(source.slice(fn.bodyStart, fn.end));
      if (local) {
        const at = fn.bodyStart + local.index + local[0].length;
        const value = readExpression(source, at);
        expr = value;
      }
    }
    if (/sidecarHandoffEnv\s*\(/.test(expr)) return true;
    if (!fn) return false;
    const names = new Set(expr.match(/[A-Za-z_$][\w$]*/g) ?? []);
    for (const [param, paramName] of fn.params.entries()) {
      if (!names.has(paramName)) continue;
      const callers = callsOf(fn.name);
      if (!callers.length) continue;
      if (
        callers.every((call) => {
          const arg = splitArgs(call.text)[param];
          return arg !== undefined && resolves(arg, call.at, depth + 1);
        })
      )
        return true;
    }
    return false;
  };

  const nodeSpawn = /\b(?:spawn|execFile|execFileSync)\s*\(\s*pipiNodeExecutable\s*\(/g;
  while ((m = nodeSpawn.exec(source))) {
    const open = source.indexOf("(", m.index);
    const call = balanced(source, open).text;
    const env = /\benv\s*:\s*/.exec(call);
    const name = m[0].replace(/\s*\(\s*pipiNodeExecutable\s*\($/, "").trim();
    if (!env) {
      failures.push({ at: m.index, name });
      continue;
    }
    const value = readExpression(source, open + env.index + env[0].length);
    if (!resolves(value, m.index)) failures.push({ at: m.index, name });
  }
  return failures;
}

/** Reads one expression from `at` up to the next top-level `,` / `)` / `;`. */
function readExpression(source, at) {
  let depth = 0;
  let i = at;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i] === c) break;
        else i++;
      }
      i++;
      continue;
    }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) break;
      depth--;
    } else if (c === "," && depth === 0) break;
    else if (c === ";" && depth === 0) break;
    else if (c === "\n" && depth === 0 && /^\s*(?:\/\/|$)/.test(source.slice(i + 1, i + 3))) break;
    i++;
  }
  return source.slice(at, i).trim();
}

// ── Cross-file rules ────────────────────────────────────────────────────────

/** The daemon's advertised tools and the actions it marks read-only, read off the source. */
export function daemonToolSurface(source) {
  const tools = [...source.matchAll(/^\s{4}name:\s*"([a-z_]+)",/gm)].map((m) => m[1]);
  const sessionTools = [];
  const sessionBlock = /const SESSION_TOOLS = \[([\s\S]*?)\n\];/.exec(source);
  if (sessionBlock) sessionTools.push(...[...sessionBlock[1].matchAll(/^\s{4}name:\s*"([a-z_]+)",/gm)].map((m) => m[1]));
  const annotations = {};
  const annotationsBlock = /const TOOL_ANNOTATIONS = \{([\s\S]*?)\n\};/.exec(source);
  if (annotationsBlock) {
    for (const row of annotationsBlock[1].matchAll(/^\s{2}([a-z_]+):\s*\{([^}]*)\}/gm)) annotations[row[1]] = /readOnlyHint:\s*true/.test(row[2]);
  }
  const actions = /const AUTOMATION_ACTIONS = new Set\(\[([^\]]*)\]\)/.exec(source);
  const personaToolsMatch = /const PERSONA_SESSION_TOOL_NAMES = \[([^\]]*)\];/.exec(source);
  return {
    tools: sessionTools.length ? sessionTools : tools,
    personaTools: personaToolsMatch ? [...personaToolsMatch[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]) : (sessionTools.length ? sessionTools : tools),
    readOnly: Object.keys(annotations).filter((name) => annotations[name]),
    automationActions: actions ? [...actions[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [],
  };
}

/** Tool names registered across `PIPI_CAPABILITY_REGISTRY` in `sidecar/pipi-capabilities.mjs`. */
export function capabilityRegistryTools(source) {
  const block = /export const PIPI_CAPABILITY_REGISTRY = (?:Object\.freeze\()?\[([\s\S]*?)\n\]\)?;/.exec(source);
  if (!block) return [];
  const tools = [];
  for (const match of block[1].matchAll(/tools:\s*(?:Object\.freeze\()?\[([\s\S]*?)\]\)?/g)) {
    for (const item of match[1].matchAll(/"([a-z_]+)"/g)) tools.push(item[1]);
  }
  return tools;
}

const OBSOLETE_CAPABILITY_PATTERNS = [
  { pattern: /⌘⇧I/, label: "⌘⇧I (retired automation shortcut)" },
  { pattern: /name pill at the top of the chat/i, label: "name pill at the top of the chat (retired webhook path)" },
  { pattern: /Super Agent panel/i, label: "Super Agent panel (retired automation entry)" },
  { pattern: /\bMEMORY\.md\b/, label: "MEMORY.md (retired memory path)" },
];

/** INV-19: Super Agent tools stay registered in PIPI_CAPABILITY_REGISTRY and obsolete UI paths stay out of capability docs/prompts. */
function checkCapabilitySurface(files) {
  const daemon = files.get("sidecar/pipi-daemon.mjs");
  const capabilities = files.get("sidecar/pipi-capabilities.mjs");
  if (!daemon || !capabilities) return [];
  const found = [];
  const surface = daemonToolSurface(daemon);
  const registered = new Set(capabilityRegistryTools(capabilities));
  for (const tool of surface.personaTools) {
    if (!registered.has(tool)) {
      found.push({
        rule: "INV-19",
        file: "sidecar/pipi-capabilities.mjs",
        line: 1,
        message: `Super Agent tool "${tool}" is exposed in SESSION_TOOLS but missing from PIPI_CAPABILITY_REGISTRY`,
      });
    }
  }
  for (const tool of registered) {
    if (!surface.tools.includes(tool)) {
      found.push({
        rule: "INV-19",
        file: "sidecar/pipi-capabilities.mjs",
        line: lineAt(capabilities, capabilities.indexOf(`"${tool}"`)),
        message: `PIPI_CAPABILITY_REGISTRY names "${tool}", which the daemon does not expose in SESSION_TOOLS`,
      });
    }
  }
  // Mask out the obsolete-rule definition block itself before scanning capability text.
  const capabilitiesBody = capabilities.replace(
    /export const OBSOLETE_CAPABILITY_COPY_RULES = [\s\S]*?\n\]\);/,
    (match) => match.replace(/[^\n]/g, " "),
  );
  for (const { pattern, label } of OBSOLETE_CAPABILITY_PATTERNS) {
    const hit = pattern.exec(capabilitiesBody);
    if (hit) {
      found.push({
        rule: "INV-19",
        file: "sidecar/pipi-capabilities.mjs",
        line: lineAt(capabilities, hit.index),
        message: `obsolete UI entry copy "${label}" must not appear in capability guidance`,
      });
    }
  }
  const daemonPromptBlocks = [
    /const AUTOMATIONS_HELP = `[\s\S]*?`;/,
    /const ORCHESTRATION_HELP = `[\s\S]*?`;/,
    /const TRIGGER_GUIDANCE = \[[\s\S]*?\n\];/,
    /function personaBlock\(session\) \{[\s\S]*?\n\}/,
    /function webhookReceipt\(trigger\) \{[\s\S]*?\n\}/,
    /a command watch runs a shell command unattended[^\n]*/,
  ];
  for (const blockPattern of daemonPromptBlocks) {
    const blockMatch = blockPattern.exec(daemon);
    if (!blockMatch) continue;
    for (const { pattern, label } of OBSOLETE_CAPABILITY_PATTERNS) {
      const hit = pattern.exec(blockMatch[0]);
      if (hit) {
        found.push({
          rule: "INV-19",
          file: "sidecar/pipi-daemon.mjs",
          line: lineAt(daemon, blockMatch.index + hit.index),
          message: `obsolete UI entry copy "${label}" must not appear in daemon capability/prompt guidance`,
        });
      }
    }
  }
  return found;
}

const setLiteral = (source, name) => {
  const match = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(source);
  return match ? [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
};

/** INV-19: the read-only permission tables may only name tools the daemon really exposes. */
function checkToolTables(files) {
  const daemon = files.get("sidecar/pipi-daemon.mjs");
  const extension = files.get("sidecar/pipi-orchestrator-extension.mjs");
  const scope = files.get("sidecar/remote-scope.mjs");
  if (!daemon || !extension) return [];
  const surface = daemonToolSurface(daemon);
  const piFileTools = new Set(["read", "grep", "find", "ls"]);
  const found = [];
  for (const [file, source, set] of [
    ["sidecar/pipi-orchestrator-extension.mjs", extension, "READ_ONLY_TOOLS"],
    ["sidecar/remote-scope.mjs", scope, "READ_ONLY_SESSION_TOOLS"],
  ]) {
    if (!source) continue;
    for (const name of setLiteral(source, set)) {
      if (piFileTools.has(name)) continue;
      if (!surface.tools.includes(name)) found.push({ rule: "INV-19", file, line: lineAt(source, source.indexOf(`"${name}"`)), message: `read-only table names "${name}", which the daemon does not expose — a ghost after the tool rename` });
    }
  }
  const actions = setLiteral(extension, "READ_ONLY_AUTOMATION_ACTIONS");
  for (const action of actions) {
    if (!surface.automationActions.includes(action)) found.push({ rule: "INV-19", file: "sidecar/pipi-orchestrator-extension.mjs", line: lineAt(extension, extension.indexOf(`"${action}"`)), message: `read-only automation action "${action}" is not one the daemon accepts` });
  }
  for (const name of surface.readOnly) {
    if (!setLiteral(extension, "READ_ONLY_TOOLS").includes(name)) found.push({ rule: "INV-19", file: "sidecar/pipi-orchestrator-extension.mjs", line: 1, message: `daemon marks ${name} read-only but the extension would ask for approval` });
  }
  return found;
}

/** INV-16: the baseline on disk is exactly the code's tr/tf/tp surface, and stays calm. */
function checkI18n(files, extracted) {
  const found = [];
  const raw = files.get(BASELINE_PATH);
  if (!raw) return [{ rule: "INV-16", file: BASELINE_PATH, line: 1, message: "the extracted i18n baseline is missing" }];
  let baseline;
  try {
    baseline = JSON.parse(raw);
  } catch (error) {
    return [{ rule: "INV-16", file: BASELINE_PATH, line: 1, message: `the baseline is not readable JSON: ${error instanceof Error ? error.message : String(error)}` }];
  }
  const drift = baselineDrift(extracted.out, baseline);
  for (const entry of drift) found.push({ rule: "INV-16", file: BASELINE_PATH, line: 1, message: `baseline drift: ${entry}` });
  const calm = "! runs it and adds the output to the conversation; !! leaves it out.";
  for (const key of Object.keys(baseline.messages ?? {})) {
    if (key.includes("!") && key !== calm) found.push({ rule: "INV-16", file: BASELINE_PATH, line: 1, message: `UI copy ends on an exclamation mark: ${JSON.stringify(key)}` });
  }
  return found;
}

/** INV-17's guards, so the toast contract cannot drift out from under its test. */
function checkToastContract(file, source) {
  if (file !== "store/app.ts") return [];
  const found = [];
  if (!/const TOAST_MAX_CHARS = 120;/.test(source)) found.push(violation("INV-17", file, source, 0, "TOAST_MAX_CHARS is no longer 120"));
  if (!/replace\(\/\\s\+\/g,\s*" "\)/.test(source)) found.push(violation("INV-17", file, source, 0, "toast() no longer folds whitespace to one line"));
  return found;
}

/** INV-18's manifest pair: one version for the shell and the package. */
function checkManifests(nsh, pkg) {
  const found = [];
  if (nsh.version !== pkg.version) found.push({ rule: "INV-18", file: "nsh.json", line: 1, message: `nsh.json version ${nsh.version} does not match package.json ${pkg.version}` });
  if (!Number.isInteger(nsh.build) || nsh.build <= 0) found.push({ rule: "INV-18", file: "nsh.json", line: 1, message: "nsh.json build must be a positive integer" });
  return found;
}

// ── The run ─────────────────────────────────────────────────────────────────

/**
 * Lints a whole project. `files` maps relative path → source; `extracted`
 * defaults to a fresh extraction over `root` (tests pass a synthetic one).
 */
export function lintRepo({ files, nsh, pkg, theme, root = process.cwd(), extracted }) {
  const input = { files, nsh, pkg, theme };
  const found = [];
  const frontendRules = ["INV-01", "INV-02", "INV-03", "INV-04", "INV-05", "INV-06", "INV-07", "INV-08", "INV-09", "INV-10", "INV-11", "INV-12", "INV-18", "INV-20", "INV-21", "INV-22"];
  for (const file of files.keys()) {
    if (TEST_FILE.test(file)) continue;
    const source = files.get(file);
    if ((isFrontend(file) || file === "lib/settings-sections.ts") && /\.(?:ts|tsx)$/.test(file)) {
      for (const rule of frontendRules) found.push(...frontendRule(rule, file, source, input));
      continue;
    }
    if (isLogic(file) && /\.(?:ts|tsx)$/.test(file)) {
      found.push(...frontendRule("INV-02", file, source, input));
      if (file === "views/Rows.tsx") found.push(...frontendRule("INV-20", file, source, input));
      if (file === "store/app.ts") found.push(...checkToastContract(file, source));
    }
  }
  for (const file of files.keys()) {
    if (TEST_FILE.test(file)) continue;
    if (/^(?:pi|sidecar)\//.test(file) && /\.(?:ts|mjs)$/.test(file)) found.push(...checkNode(file, files.get(file)));
  }
  found.push(...checkToolTables(files));
  found.push(...checkCapabilitySurface(files));
  found.push(...checkManifests(nsh, pkg));
  const surface = files.get("sidecar/pipi-daemon.mjs");
  if (surface) {
    const extractedNow = extracted ?? extractMessages(root);
    found.push(...checkI18n(files, extractedNow));
  }
  return found.sort((a, b) => a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file) || a.line - b.line);
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes("--list")) {
    for (const [id, text] of Object.entries(RULES)) console.log(`${id}  ${text}`);
    return 0;
  }
  const rootFlag = argv.indexOf("--root");
  const root = rootFlag === -1 ? process.cwd() : path.resolve(argv[rootFlag + 1]);
  const project = loadProject(root);
  const found = lintRepo(project);
  if (!found.length) {
    const rules = new Set(Object.keys(RULES));
    console.log(`agent invariants hold: ${[...rules].join(", ")} across ${project.files.size} source files`);
    return 0;
  }
  for (const entry of found) console.error(`${entry.file}:${entry.line}  [${entry.rule}] ${entry.message}`);
  const byRule = new Map();
  for (const entry of found) byRule.set(entry.rule, (byRule.get(entry.rule) ?? 0) + 1);
  console.error(`\n${found.length} invariant violation${found.length === 1 ? "" : "s"} (${[...byRule].map(([rule, count]) => `${rule}:${count}`).join(", ")})`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
