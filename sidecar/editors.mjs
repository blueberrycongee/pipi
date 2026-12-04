// The editors installed on this machine, their icons, and how a file opens in one:
//
//   node sidecar/editors.mjs probe '{"cacheDir":"<dataDir>/cache"}'   → JSON list on stdout
//   node sidecar/editors.mjs open  '{"editor":{…},"file":"/abs/path"}'
//
// Detection only reads the disk (app bundles, install folders, `.desktop`
// entries, PATH): it never starts an editor, so nothing pops up. Every
// platform fork is a pure function of `{ platform, env, home, fs }`.
import { execFile, spawn } from "node:child_process";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandedPathEnv, windowsCmdSpawnPlan } from "./env-paths.mjs";

/**
 * The editors pipi looks for. `kind` is what the editor is for: a `markdown`
 * editor is offered for Markdown and plain text only, a `code` editor for any
 * text file. The order is the order of the list the app shows.
 */
export const EDITORS = [
  {
    id: "typora",
    name: "Typora",
    kind: "markdown",
    mac: { bundleIds: ["abnerworks.Typora"], apps: ["Typora.app"] },
    win: { exes: ["Typora\\Typora.exe"], scoop: ["typora\\current\\Typora.exe"], bins: ["Typora.exe"] },
    linux: { desktop: ["typora", "io.typora.Typora", "typora_typora"], bins: ["typora"] },
  },
  {
    id: "obsidian",
    name: "Obsidian",
    kind: "markdown",
    mac: { bundleIds: ["md.obsidian"], apps: ["Obsidian.app"] },
    win: { exes: ["Obsidian\\Obsidian.exe"], scoop: ["obsidian\\current\\Obsidian.exe"], bins: ["Obsidian.exe"] },
    linux: { desktop: ["obsidian", "md.obsidian.Obsidian", "obsidian_obsidian"], bins: ["obsidian"] },
  },
  {
    id: "ia-writer",
    name: "iA Writer",
    kind: "markdown",
    mac: { bundleIds: ["pro.writer.mac"], apps: ["iA Writer.app"] },
    win: { exes: ["iA Writer\\iAWriter.exe"] },
  },
  {
    id: "marktext",
    name: "MarkText",
    kind: "markdown",
    mac: { bundleIds: ["com.github.marktext"], apps: ["MarkText.app", "Mark Text.app"] },
    win: { exes: ["MarkText\\MarkText.exe", "Mark Text\\Mark Text.exe"], scoop: ["marktext\\current\\MarkText.exe"] },
    linux: { desktop: ["marktext", "com.github.marktext.marktext"], bins: ["marktext"] },
  },
  {
    id: "macdown",
    name: "MacDown",
    kind: "markdown",
    mac: { bundleIds: ["com.uranusjr.macdown"], apps: ["MacDown.app"] },
  },
  {
    id: "bear",
    name: "Bear",
    kind: "markdown",
    mac: { bundleIds: ["net.shinyfrog.bear"], apps: ["Bear.app"] },
  },
  {
    id: "cursor",
    name: "Cursor",
    kind: "code",
    mac: { bundleIds: ["com.todesktop.230313mzl4w4u92"], apps: ["Cursor.app"], clis: ["cursor"] },
    win: { exes: ["cursor\\Cursor.exe"], cmds: ["cursor.cmd"], cmdExe: "Cursor.exe", scoop: ["cursor\\current\\Cursor.exe"] },
    linux: { desktop: ["cursor", "co.anysphere.cursor"], bins: ["cursor"] },
  },
  {
    id: "vscode",
    name: "VS Code",
    kind: "code",
    mac: { bundleIds: ["com.microsoft.VSCode"], apps: ["Visual Studio Code.app", "Code.app"], clis: ["code"] },
    win: { exes: ["Microsoft VS Code\\Code.exe"], cmds: ["code.cmd"], cmdExe: "Code.exe", scoop: ["vscode\\current\\Code.exe"] },
    linux: { desktop: ["code", "code_code", "com.visualstudio.code", "visual-studio-code"], bins: ["code"] },
  },
  {
    id: "vscode-insiders",
    name: "VS Code Insiders",
    kind: "code",
    mac: { bundleIds: ["com.microsoft.VSCodeInsiders"], apps: ["Visual Studio Code - Insiders.app"], clis: ["code-insiders"] },
    win: {
      exes: ["Microsoft VS Code Insiders\\Code - Insiders.exe"],
      cmds: ["code-insiders.cmd"],
      cmdExe: "Code - Insiders.exe",
      scoop: ["vscode-insiders\\current\\Code - Insiders.exe"],
    },
    linux: { desktop: ["code-insiders", "code-insiders_code-insiders", "com.visualstudio.code.insiders"], bins: ["code-insiders"] },
  },
  {
    id: "zed",
    name: "Zed",
    kind: "code",
    mac: { bundleIds: ["dev.zed.Zed"], apps: ["Zed.app"], clis: ["zed"] },
    win: { exes: ["Zed\\Zed.exe"], scoop: ["zed\\current\\zed.exe"], bins: ["Zed.exe"] },
    linux: { desktop: ["dev.zed.Zed", "zed"], bins: ["zed", "zeditor"] },
  },
  {
    id: "antigravity",
    name: "Antigravity",
    kind: "code",
    mac: { bundleIds: ["com.google.antigravity"], apps: ["Antigravity.app"], clis: ["antigravity"] },
    win: { exes: ["Antigravity\\Antigravity.exe"], cmds: ["antigravity.cmd"], cmdExe: "Antigravity.exe" },
    linux: { desktop: ["antigravity"], bins: ["antigravity"] },
  },
  {
    id: "windsurf",
    name: "Windsurf",
    kind: "code",
    mac: { bundleIds: ["com.exafunction.windsurf"], apps: ["Windsurf.app"], clis: ["windsurf"] },
    win: { exes: ["Windsurf\\Windsurf.exe"], cmds: ["windsurf.cmd"], cmdExe: "Windsurf.exe" },
    linux: { desktop: ["windsurf"], bins: ["windsurf"] },
  },
  {
    id: "sublime",
    name: "Sublime Text",
    kind: "code",
    mac: { bundleIds: ["com.sublimetext.4", "com.sublimetext.3", "com.sublimetext.2"], apps: ["Sublime Text.app"], clis: ["subl"] },
    win: {
      exes: ["Sublime Text\\sublime_text.exe", "Sublime Text 3\\sublime_text.exe"],
      scoop: ["sublime-text\\current\\sublime_text.exe"],
      bins: ["sublime_text.exe"],
    },
    linux: { desktop: ["sublime_text", "sublime-text_subl", "com.sublimetext.three"], bins: ["subl", "sublime_text"] },
  },
  {
    id: "nova",
    name: "Nova",
    kind: "code",
    mac: { bundleIds: ["com.panic.Nova"], apps: ["Nova.app"] },
  },
  {
    id: "xcode",
    name: "Xcode",
    kind: "code",
    mac: { bundleIds: ["com.apple.dt.Xcode"], apps: ["Xcode.app"] },
  },
  {
    id: "webstorm",
    name: "WebStorm",
    kind: "code",
    mac: { bundleIds: ["com.jetbrains.WebStorm"], apps: ["WebStorm.app"], clis: ["webstorm"] },
    win: { jetbrains: { prefix: "WebStorm", exe: "webstorm64.exe", toolbox: ["WebStorm"] }, scoop: ["webstorm\\current\\IDE\\bin\\webstorm64.exe"] },
    linux: { desktop: ["jetbrains-webstorm", "webstorm_webstorm", "com.jetbrains.WebStorm"], bins: ["webstorm", "webstorm.sh"] },
  },
  {
    id: "idea",
    name: "IntelliJ IDEA",
    kind: "code",
    mac: {
      bundleIds: ["com.jetbrains.intellij", "com.jetbrains.intellij.ce"],
      apps: ["IntelliJ IDEA.app", "IntelliJ IDEA Ultimate.app", "IntelliJ IDEA CE.app", "IntelliJ IDEA Community Edition.app"],
      clis: ["idea"],
    },
    win: {
      jetbrains: { prefix: "IntelliJ IDEA", exe: "idea64.exe", toolbox: ["IDEA-U", "IDEA-C"] },
      scoop: ["idea-ultimate\\current\\IDE\\bin\\idea64.exe", "idea\\current\\IDE\\bin\\idea64.exe"],
    },
    linux: {
      desktop: [
        "jetbrains-idea",
        "jetbrains-idea-ce",
        "intellij-idea-ultimate_intellij-idea-ultimate",
        "intellij-idea-community_intellij-idea-community",
        "com.jetbrains.IntelliJ-IDEA-Ultimate",
        "com.jetbrains.IntelliJ-IDEA-Community",
      ],
      bins: ["idea", "idea.sh", "intellij-idea-ultimate", "intellij-idea-community"],
    },
  },
  {
    id: "fleet",
    name: "Fleet",
    kind: "code",
    mac: { bundleIds: ["com.jetbrains.fleet", "fleet.app"], apps: ["Fleet.app"], clis: ["fleet"] },
    win: { exes: ["Fleet\\Fleet.exe"] },
    linux: { desktop: ["jetbrains-fleet"], bins: ["fleet"] },
  },
];

const pathFor = (platform) => (platform === "win32" ? path.win32 : path.posix);

/** An environment variable by name, whatever its case (Windows names are case-insensitive). */
function envValue(env, name) {
  if (!env) return undefined;
  if (env[name] !== undefined) return env[name] || undefined;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(env)) if (key.toLowerCase() === wanted) return env[key] || undefined;
  return undefined;
}

function isFile(fs, file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(fs, dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function listDir(fs, dir) {
  try {
    return fs.readdirSync(dir).map(String);
  } catch {
    return [];
  }
}

function pathDirs(env, platform) {
  const value = envValue(env, "PATH") || "";
  const seen = new Set();
  const dirs = [];
  for (const raw of value.split(platform === "win32" ? ";" : ":")) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (!dir || seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

// ── macOS: app bundles ────────────────────────────────────────────────────────

const PLIST_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function parseXmlPlist(text) {
  const values = {};
  const pair = /<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g;
  for (let hit = pair.exec(text); hit; hit = pair.exec(text)) {
    const key = hit[1].trim();
    if (key in values) continue;
    values[key] = hit[2].replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => PLIST_ENTITIES[name]).trim();
  }
  return values;
}

/** The string values of a binary property list's top dictionary (`bplist00`). */
function parseBinaryPlist(buffer) {
  const values = {};
  if (buffer.length < 40) return values;
  const trailer = buffer.subarray(buffer.length - 32);
  const offsetSize = trailer[6];
  const refSize = trailer[7];
  const count = Number(trailer.readBigUInt64BE(8));
  const top = Number(trailer.readBigUInt64BE(16));
  const tableAt = Number(trailer.readBigUInt64BE(24));
  if (!offsetSize || !refSize || offsetSize > 8 || refSize > 8 || tableAt + count * offsetSize > buffer.length) return values;
  const uint = (at, size) => {
    let value = 0;
    for (let i = 0; i < size; i += 1) value = value * 256 + buffer[at + i];
    return value;
  };
  const offsetOf = (ref) => (ref < count ? uint(tableAt + ref * offsetSize, offsetSize) : -1);
  // A length nibble of 0xF says the real length follows as an integer object.
  const sized = (at) => {
    const nibble = buffer[at] & 0x0f;
    if (nibble !== 0x0f) return { length: nibble, start: at + 1 };
    const bytes = 1 << (buffer[at + 1] & 0x0f);
    return { length: uint(at + 2, bytes), start: at + 2 + bytes };
  };
  const stringAt = (ref) => {
    const at = offsetOf(ref);
    if (at < 0 || at >= buffer.length) return undefined;
    const type = buffer[at] >> 4;
    if (type !== 0x5 && type !== 0x6) return undefined;
    const { length, start } = sized(at);
    if (type === 0x5) return buffer.toString("latin1", start, start + length);
    let text = "";
    for (let i = 0; i < length; i += 1) text += String.fromCharCode(buffer.readUInt16BE(start + i * 2));
    return text;
  };
  const at = offsetOf(top);
  if (at < 0 || buffer[at] >> 4 !== 0xd) return values;
  const { length, start } = sized(at);
  for (let i = 0; i < length; i += 1) {
    const key = stringAt(uint(start + i * refSize, refSize));
    const value = stringAt(uint(start + (length + i) * refSize, refSize));
    if (key !== undefined && value !== undefined && !(key in values)) values[key] = value;
  }
  return values;
}

/** The string values of an `Info.plist`, XML or binary; `{}` for anything unreadable. */
export function parseInfoPlist(data) {
  try {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? "");
    if (buffer.subarray(0, 8).toString("latin1") === "bplist00") return parseBinaryPlist(buffer);
    return parseXmlPlist(buffer.toString("utf8"));
  } catch {
    return {};
  }
}

/** Where macOS keeps apps, in the order a duplicate is settled. */
export function macAppDirs(home) {
  return [
    "/Applications",
    `${home}/Applications`,
    `${home}/Applications/JetBrains Toolbox`,
    "/Applications/Setapp",
    "/System/Applications",
  ];
}

/**
 * The `.icns` an app's `Info.plist` names (`CFBundleIconFile`, else
 * `CFBundleIconName`), when the bundle carries it as a file. An app whose icon
 * lives only in `Assets.car` has none, and gets the built-in glyph.
 */
export function macIconSource(appPath, info, fs = nodeFs) {
  for (const raw of [info?.CFBundleIconFile, info?.CFBundleIconName]) {
    if (!raw) continue;
    const name = /\.icns$/i.test(raw) ? raw : `${raw}.icns`;
    const file = `${appPath}/Contents/Resources/${name}`;
    if (isFile(fs, file)) return file;
  }
  return undefined;
}

function readAppInfo(fs, appPath) {
  try {
    return parseInfoPlist(fs.readFileSync(`${appPath}/Contents/Info.plist`));
  } catch {
    return {};
  }
}

/** The app bundle a command on PATH belongs to (`code` → `…/Visual Studio Code.app`). */
function appOfCli(fs, dirs, cli) {
  for (const dir of dirs) {
    const file = `${dir}/${cli}`;
    try {
      const real = String(fs.realpathSync(file));
      const cut = real.indexOf(".app/");
      if (cut > 0) return real.slice(0, cut + 4);
    } catch {}
  }
  return undefined;
}

export function detectMacEditors({ home, env = {}, fs = nodeFs } = {}) {
  const apps = [];
  for (const dir of macAppDirs(home)) {
    for (const entry of listDir(fs, dir)) {
      if (!/\.app$/i.test(entry)) continue;
      const appPath = `${dir}/${entry}`;
      apps.push({ path: appPath, name: entry.toLowerCase(), info: readAppInfo(fs, appPath) });
    }
  }
  const bins = pathDirs(env, "darwin");
  const found = [];
  for (const spec of EDITORS) {
    if (!spec.mac) continue;
    const ids = spec.mac.bundleIds.map((id) => id.toLowerCase());
    const names = spec.mac.apps.map((name) => name.toLowerCase());
    let app = apps.find((item) => ids.includes((item.info.CFBundleIdentifier || "").toLowerCase())) ?? apps.find((item) => names.includes(item.name));
    if (!app) {
      for (const cli of spec.mac.clis ?? []) {
        const appPath = appOfCli(fs, bins, cli);
        if (!appPath) continue;
        app = { path: appPath, info: readAppInfo(fs, appPath) };
        break;
      }
    }
    if (!app) continue;
    // A bundle known by its id but renamed (a rebrand, a channel build) is called what the user sees in Finder.
    const bundleName = app.path.slice(app.path.lastIndexOf("/") + 1).replace(/\.app$/i, "");
    const name = names.includes(`${bundleName}.app`.toLowerCase()) ? spec.name : bundleName;
    found.push({ id: spec.id, name, kind: spec.kind, target: { app: app.path }, iconSource: macIconSource(app.path, app.info, fs) });
  }
  return found;
}

// ── Windows: install folders, Scoop, JetBrains, PATH ──────────────────────────

/** The folders Windows installers put a program under, per-user first. */
export function windowsInstallRoots(env = {}) {
  const local = envValue(env, "LOCALAPPDATA");
  const roots = [
    local && path.win32.join(local, "Programs"),
    envValue(env, "ProgramFiles"),
    envValue(env, "ProgramFiles(x86)"),
    envValue(env, "ProgramW6432"),
    local,
  ];
  return dedupeWin(roots);
}

function dedupeWin(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function windowsScoopRoots(env, home) {
  const data = envValue(env, "ProgramData");
  return dedupeWin([
    envValue(env, "SCOOP") && path.win32.join(envValue(env, "SCOOP"), "apps"),
    home && path.win32.join(home, "scoop", "apps"),
    envValue(env, "SCOOP_GLOBAL") && path.win32.join(envValue(env, "SCOOP_GLOBAL"), "apps"),
    data && path.win32.join(data, "scoop", "apps"),
  ]);
}

const newestFirst = (names) => [...names].sort((a, b) => b.localeCompare(a, "en", { numeric: true, sensitivity: "base" }));

function windowsJetBrainsExe(fs, env, { prefix, exe, toolbox = [] }) {
  const local = envValue(env, "LOCALAPPDATA");
  const wanted = prefix.toLowerCase();
  const roots = dedupeWin([
    envValue(env, "ProgramFiles") && path.win32.join(envValue(env, "ProgramFiles"), "JetBrains"),
    envValue(env, "ProgramFiles(x86)") && path.win32.join(envValue(env, "ProgramFiles(x86)"), "JetBrains"),
    local && path.win32.join(local, "Programs"),
    local && path.win32.join(local, "JetBrains"),
  ]);
  for (const root of roots) {
    for (const name of newestFirst(listDir(fs, root).filter((entry) => entry.toLowerCase().startsWith(wanted)))) {
      const file = path.win32.join(root, name, "bin", exe);
      if (isFile(fs, file)) return file;
    }
  }
  // Toolbox before 2.0: `…\Toolbox\apps\<product>\ch-0\<build>\bin\<exe>`.
  if (local) {
    for (const product of toolbox) {
      const channels = path.win32.join(local, "JetBrains", "Toolbox", "apps", product);
      for (const channel of listDir(fs, channels)) {
        for (const build of newestFirst(listDir(fs, path.win32.join(channels, channel)))) {
          const file = path.win32.join(channels, channel, build, "bin", exe);
          if (isFile(fs, file)) return file;
        }
      }
    }
  }
  return undefined;
}

/**
 * Where an editor is on Windows. The GUI `.exe` is always preferred: a `.cmd`
 * shim on PATH (`…\bin\code.cmd`) runs through `cmd.exe`, so it only stands
 * when the program beside it cannot be found.
 */
export function detectWindowsEditors({ env = {}, home, fs = nodeFs } = {}) {
  const roots = windowsInstallRoots(env);
  const scoops = windowsScoopRoots(env, home);
  const bins = pathDirs(env, "win32");
  const found = [];
  for (const spec of EDITORS) {
    const win = spec.win;
    if (!win) continue;
    let exe;
    let cmd;
    for (const root of roots) {
      exe = (win.exes ?? []).map((rel) => path.win32.join(root, rel)).find((file) => isFile(fs, file));
      if (exe) break;
    }
    if (!exe && win.jetbrains) exe = windowsJetBrainsExe(fs, env, win.jetbrains);
    if (!exe) {
      for (const root of scoops) {
        exe = (win.scoop ?? []).map((rel) => path.win32.join(root, rel)).find((file) => isFile(fs, file));
        if (exe) break;
      }
    }
    if (!exe) {
      for (const dir of bins) {
        exe = (win.bins ?? []).map((name) => path.win32.join(dir, name)).find((file) => isFile(fs, file));
        if (exe) break;
        const shim = (win.cmds ?? []).map((name) => path.win32.join(dir, name)).find((file) => isFile(fs, file));
        if (!shim) continue;
        // The shim sits under its program: `<install>\bin\code.cmd` one folder
        // below `Code.exe`, `<install>\resources\app\bin\cursor.cmd` three.
        let above = dir;
        for (let level = 0; level < 3 && win.cmdExe && !exe; level += 1) {
          above = path.win32.dirname(above);
          const beside = path.win32.join(above, win.cmdExe);
          if (isFile(fs, beside)) exe = beside;
        }
        if (exe) break;
        cmd = cmd ?? shim;
      }
    }
    if (exe) found.push({ id: spec.id, name: spec.name, kind: spec.kind, target: { exe }, iconSource: exe });
    else if (cmd) found.push({ id: spec.id, name: spec.name, kind: spec.kind, target: { cmd } });
  }
  return found;
}

const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

/**
 * One PowerShell script that writes every editor's icon as a 64×64 PNG: a
 * single hidden process for the whole batch, each file on its own `try` so one
 * bad icon costs only itself.
 */
export function windowsIconScript(jobs) {
  const list = jobs.map((job) => `@(${psQuote(job.source)}, ${psQuote(job.out)})`).join(", ");
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Drawing",
    `$jobs = @(${jobs.length === 1 ? "," : ""}${list})`,
    "foreach ($job in $jobs) {",
    "  try {",
    "    $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($job[0])",
    "    if ($icon) {",
    "      $bitmap = New-Object System.Drawing.Bitmap 64, 64",
    "      $graphics = [System.Drawing.Graphics]::FromImage($bitmap)",
    "      $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
    "      $graphics.DrawImage($icon.ToBitmap(), 0, 0, 64, 64)",
    "      $graphics.Dispose()",
    "      $bitmap.Save($job[1], [System.Drawing.Imaging.ImageFormat]::Png)",
    "      $bitmap.Dispose()",
    "      $icon.Dispose()",
    "    }",
    "  } catch {}",
    "}",
  ].join("\n");
}

/** The hidden, non-interactive PowerShell that runs `windowsIconScript`. */
export function windowsIconCommand(jobs) {
  return {
    command: "powershell.exe",
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(windowsIconScript(jobs), "utf16le").toString("base64")],
    options: { windowsHide: true, timeout: 8000 },
  };
}

// ── Linux: Freedesktop entries, icon themes, PATH ─────────────────────────────

const DESKTOP_VALUE_ESCAPES = { s: " ", n: "\n", t: "\t", r: "\r", "\\": "\\" };

/** The `[Desktop Entry]` group of a `.desktop` file, or `undefined` when it has none. */
export function parseDesktopEntry(text) {
  const values = {};
  let inEntry = false;
  let seen = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inEntry = line === "[Desktop Entry]";
      seen = seen || inEntry;
      continue;
    }
    if (!inEntry) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key in values) continue;
    values[key] = line
      .slice(eq + 1)
      .trim()
      .replace(/\\([sntr\\])/g, (_, code) => DESKTOP_VALUE_ESCAPES[code]);
  }
  if (!seen) return undefined;
  const flag = (key) => /^true$/i.test(values[key] ?? "");
  return {
    type: values.Type,
    name: values.Name,
    exec: values.Exec,
    icon: values.Icon,
    tryExec: values.TryExec,
    hidden: flag("Hidden"),
    noDisplay: flag("NoDisplay"),
    terminal: flag("Terminal"),
  };
}

/** Splits an `Exec=` line into its arguments, by the entry spec's quoting rules; field codes are kept as written. */
export function desktopExecArgv(exec) {
  const args = [];
  let current = "";
  let has = false;
  let quoted = false;
  const text = String(exec ?? "");
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === "\\" && i + 1 < text.length && '"`$\\'.includes(text[i + 1])) {
        current += text[i + 1];
        i += 1;
      } else if (ch === '"') quoted = false;
      else current += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      has = true;
    } else if (ch === " " || ch === "\t") {
      if (has) args.push(current);
      current = "";
      has = false;
    } else {
      current += ch;
      has = true;
    }
  }
  if (has) args.push(current);
  return args;
}

const FILE_CODE = /%[fFuU]/;

/**
 * The argv that opens `file` from an entry's `Exec` arguments: the file stands
 * where the entry asks for one (`%f`/`%F` a path, `%u`/`%U` a `file:` URL, as
 * GLib passes them — so Flatpak's `@@ %F @@` forwarding keeps working), every
 * other field code (`%i %c %k` and the deprecated ones) is taken out, and an
 * entry that names no place for a file gets it last.
 */
export function desktopLaunchArgv(execArgs, file) {
  const url = `file://${file.split("/").map(encodeURIComponent).join("/")}`;
  let placed = false;
  const out = [];
  for (const arg of execArgs) {
    if (/^%[icknNdDvm]$/.test(arg)) continue;
    let filled = false;
    const next = arg.replace(/%([%a-zA-Z])/g, (whole, code) => {
      if (code === "%") return "%";
      if (code === "f" || code === "F") {
        filled = true;
        return file;
      }
      if (code === "u" || code === "U") {
        filled = true;
        return url;
      }
      return "";
    });
    if (filled) placed = true;
    if (next || !/%/.test(arg)) out.push(next);
  }
  if (!placed) out.push(file);
  return out;
}

/** Where `.desktop` entries live: the user's, the system's, Flatpak's exports, Snap's. */
export function linuxApplicationDirs({ env = {}, home } = {}) {
  const dataHome = envValue(env, "XDG_DATA_HOME") || `${home}/.local/share`;
  const dataDirs = (envValue(env, "XDG_DATA_DIRS") || "/usr/local/share:/usr/share").split(":").filter(Boolean);
  return dedupe([
    `${dataHome}/applications`,
    ...dataDirs.map((dir) => `${dir.replace(/\/+$/, "")}/applications`),
    "/usr/local/share/applications",
    "/usr/share/applications",
    `${home}/.local/share/flatpak/exports/share/applications`,
    "/var/lib/flatpak/exports/share/applications",
    "/var/lib/snapd/desktop/applications",
  ]);
}

function dedupe(list) {
  return [...new Set(list.filter(Boolean))];
}

function linuxIconDirs({ env = {}, home } = {}) {
  const dataHome = envValue(env, "XDG_DATA_HOME") || `${home}/.local/share`;
  const dataDirs = (envValue(env, "XDG_DATA_DIRS") || "/usr/local/share:/usr/share").split(":").filter(Boolean);
  return dedupe([
    `${dataHome}/icons`,
    `${home}/.icons`,
    ...dataDirs.map((dir) => `${dir.replace(/\/+$/, "")}/icons`),
    "/usr/local/share/icons",
    "/usr/share/icons",
    `${home}/.local/share/flatpak/exports/share/icons`,
    "/var/lib/flatpak/exports/share/icons",
    "/var/lib/snapd/desktop/icons",
  ]);
}

const LINUX_ICON_SIZES = ["64x64", "128x128", "48x48", "256x256", "96x96", "32x32"];

/**
 * The PNG behind an entry's `Icon=`: the file itself when it is a path, else
 * the name looked up in the hicolor theme (64, 128, 48, …) and
 * `/usr/share/pixmaps`. Anything else (an SVG, a themed icon with no bitmap)
 * is `undefined`, and the app draws its own glyph.
 */
export function resolveLinuxIcon(icon, { env = {}, home, fs = nodeFs } = {}) {
  if (!icon) return undefined;
  if (icon.startsWith("/")) return /\.png$/i.test(icon) && isFile(fs, icon) ? icon : undefined;
  const name = icon.replace(/\.(png|svg|xpm)$/i, "");
  for (const dir of linuxIconDirs({ env, home })) {
    for (const size of LINUX_ICON_SIZES) {
      const file = `${dir}/hicolor/${size}/apps/${name}.png`;
      if (isFile(fs, file)) return file;
    }
  }
  for (const dir of ["/usr/share/pixmaps", "/usr/local/share/pixmaps"]) {
    const file = `${dir}/${name}.png`;
    if (isFile(fs, file)) return file;
  }
  return undefined;
}

function findOnPath(fs, dirs, name) {
  if (name.includes("/")) return isFile(fs, name) ? name : undefined;
  for (const dir of dirs) {
    const file = `${dir}/${name}`;
    if (isFile(fs, file)) return file;
  }
  return undefined;
}

export function detectLinuxEditors({ env = {}, home, fs = nodeFs } = {}) {
  const appDirs = linuxApplicationDirs({ env, home });
  const bins = pathDirs(env, "linux");
  const found = [];
  for (const spec of EDITORS) {
    const linux = spec.linux;
    if (!linux) continue;
    let hit;
    search: for (const dir of appDirs) {
      for (const id of linux.desktop ?? []) {
        const file = `${dir}/${id}.desktop`;
        let entry;
        try {
          entry = parseDesktopEntry(fs.readFileSync(file, "utf8"));
        } catch {
          continue;
        }
        if (!entry?.exec || entry.hidden || (entry.type && entry.type !== "Application")) continue;
        if (entry.tryExec && !findOnPath(fs, bins, entry.tryExec)) continue;
        const argv = desktopExecArgv(entry.exec);
        if (!argv.length) continue;
        hit = { target: { argv, desktop: file }, icon: resolveLinuxIcon(entry.icon, { env, home, fs }) };
        break search;
      }
    }
    if (!hit) {
      for (const name of linux.bins ?? []) {
        const file = findOnPath(fs, bins, name);
        if (!file) continue;
        hit = { target: { argv: [file] }, icon: resolveLinuxIcon(name, { env, home, fs }) };
        break;
      }
    }
    if (hit) found.push({ id: spec.id, name: spec.name, kind: spec.kind, target: hit.target, icon: hit.icon });
  }
  return found;
}

// ── Detection, all platforms ──────────────────────────────────────────────────

/**
 * The editors installed here, in `EDITORS`' order. Each carries a `target`
 * (`{ app }` on macOS, `{ exe }` or `{ cmd }` on Windows, `{ argv }` on Linux)
 * that `launchPlan` turns into a process, and either an `icon` ready to show
 * (Linux) or an `iconSource` still to be exported (`exportIcons`).
 */
export function detectEditors({ platform = process.platform, env = process.env, home = os.homedir(), fs = nodeFs } = {}) {
  if (platform === "darwin") return detectMacEditors({ home, env, fs });
  if (platform === "win32") return detectWindowsEditors({ env, home, fs });
  if (platform === "linux") return detectLinuxEditors({ env, home, fs });
  return [];
}

// ── Obsidian vaults ───────────────────────────────────────────────────────────

/** Where Obsidian keeps its list of vaults (`obsidian.json`), every install flavour. */
export function obsidianConfigPaths({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "darwin") return [`${home}/Library/Application Support/obsidian/obsidian.json`];
  if (platform === "win32") {
    const roaming = envValue(env, "APPDATA") || (home ? path.win32.join(home, "AppData", "Roaming") : undefined);
    return roaming ? [path.win32.join(roaming, "obsidian", "obsidian.json")] : [];
  }
  const config = envValue(env, "XDG_CONFIG_HOME") || `${home}/.config`;
  return dedupe([
    `${config}/obsidian/obsidian.json`,
    `${home}/.config/obsidian/obsidian.json`,
    `${home}/.var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json`,
    `${home}/snap/obsidian/current/.config/obsidian/obsidian.json`,
  ]);
}

/** The folders Obsidian has open as vaults. */
export function obsidianVaults({ platform = process.platform, env = process.env, home = os.homedir(), fs = nodeFs } = {}) {
  const vaults = [];
  for (const file of obsidianConfigPaths({ platform, env, home })) {
    try {
      const parsed = JSON.parse(String(fs.readFileSync(file, "utf8")));
      for (const vault of Object.values(parsed?.vaults ?? {})) {
        if (typeof vault?.path === "string" && vault.path && !vaults.includes(vault.path)) vaults.push(vault.path);
      }
    } catch {}
  }
  return vaults;
}

/** The vault `file` lives in (the deepest, for a vault inside a vault), or `undefined`. */
export function vaultFor(file, vaults, platform = process.platform) {
  const p = pathFor(platform);
  // macOS and Windows volumes are case-insensitive as installed; Linux's are not.
  const fold = (value) => (platform === "linux" ? value : value.toLowerCase());
  const target = fold(p.normalize(file));
  let best;
  for (const vault of vaults ?? []) {
    const root = fold(p.normalize(vault)).replace(/[\\/]+$/, "");
    if (!root || !target.startsWith(root + p.sep)) continue;
    if (!best || root.length > best.root.length) best = { root, vault };
  }
  return best?.vault;
}

/** The link Obsidian opens a note of one of its vaults by. */
export function obsidianUrl(file) {
  return `obsidian://open?path=${encodeURIComponent(file)}`;
}

// ── Opening a file ────────────────────────────────────────────────────────────

/**
 * The process that opens `file` in `editor`: `{ command, args, options }`,
 * always an argv — nothing here is ever handed to a shell to parse. `wait`
 * marks a launcher that reports failure by its exit code (macOS's `open`);
 * the others are started detached and left running.
 */
export function launchPlan(editor, file, { platform = process.platform, vaults = [], env = process.env } = {}) {
  const detached = { detached: true, stdio: "ignore", windowsHide: true };
  if (editor?.id === "obsidian" && /\.(md|markdown|mdown|canvas)$/i.test(file) && vaultFor(file, vaults, platform)) {
    const url = obsidianUrl(file);
    if (platform === "darwin") return { command: "open", args: [url], options: { stdio: "ignore" }, wait: true };
    if (platform === "win32") return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url], options: detached };
    return { command: "xdg-open", args: [url], options: { detached: true, stdio: "ignore" } };
  }
  const target = editor?.target ?? {};
  if (platform === "darwin") {
    if (!target.app) throw new Error("editor has no app bundle");
    return { command: "open", args: ["-a", target.app, "--", file], options: { stdio: "ignore" }, wait: true };
  }
  if (platform === "win32") {
    if (target.exe) return { command: target.exe, args: [file], options: detached };
    if (target.cmd) {
      // A batch shim only runs through cmd.exe: escaped argv, passed verbatim, no window.
      const plan = windowsCmdSpawnPlan(target.cmd, [file], { comspec: envValue(env, "ComSpec") });
      return { command: plan.file, args: plan.args, options: { ...detached, windowsVerbatimArguments: true } };
    }
    throw new Error("editor has no executable");
  }
  if (!Array.isArray(target.argv) || !target.argv.length) throw new Error("editor has no command");
  const [command, ...args] = desktopLaunchArgv(target.argv, file);
  return { command, args, options: { detached: true, stdio: "ignore" } };
}

function runPlan(plan) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(plan.command, plan.args, plan.options);
    } catch (error) {
      reject(error);
      return;
    }
    child.once("error", reject);
    if (plan.wait) {
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${plan.command} exited with ${code}`))));
      return;
    }
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

// ── Icons ─────────────────────────────────────────────────────────────────────

/** `<cacheDir>/editor-icons/<id>.png` — the one place an exported icon is kept. */
export function iconCachePath(cacheDir, id, platform = process.platform) {
  return pathFor(platform).join(cacheDir, "editor-icons", `${id}.png`);
}

/** Whether the cached PNG still stands for its source: it exists, has bytes, and is no older than the icon it was made from. */
export function iconIsFresh(out, source, fs = nodeFs) {
  try {
    const made = fs.statSync(out);
    return made.isFile() && made.size > 0 && made.mtimeMs >= fs.statSync(source).mtimeMs;
  } catch {
    return false;
  }
}

function run(command, args, options) {
  return new Promise((resolve) => {
    try {
      execFile(command, args, options, (error) => resolve(!error));
    } catch {
      resolve(false);
    }
  });
}

/**
 * Fills in `icon` for editors that only have an `iconSource`, exporting what
 * the cache lacks: `sips` per `.icns` on macOS, one hidden PowerShell for the
 * whole batch on Windows. An icon that cannot be made is simply absent.
 */
async function exportIcons(editors, cacheDir, platform = process.platform) {
  const pending = [];
  for (const editor of editors) {
    if (editor.icon || !editor.iconSource || !cacheDir) continue;
    const out = iconCachePath(cacheDir, editor.id, platform);
    if (iconIsFresh(out, editor.iconSource)) editor.icon = out;
    else pending.push({ editor, source: editor.iconSource, out });
  }
  if (!pending.length) return;
  try {
    nodeFs.mkdirSync(path.dirname(pending[0].out), { recursive: true });
  } catch {
    return;
  }
  if (platform === "darwin") {
    await Promise.all(
      pending.map(async (job) => {
        const tmp = `${job.out}.${process.pid}.tmp`;
        const ok = await run("sips", ["-s", "format", "png", "-z", "64", "64", job.source, "--out", tmp], { timeout: 6000 });
        try {
          if (ok && nodeFs.statSync(tmp).size > 0) nodeFs.renameSync(tmp, job.out);
          else nodeFs.rmSync(tmp, { force: true });
        } catch {}
      }),
    );
  } else if (platform === "win32") {
    const plan = windowsIconCommand(pending);
    await run(plan.command, plan.args, plan.options);
  }
  for (const job of pending) if (iconIsFresh(job.out, job.source)) job.editor.icon = job.out;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

export async function probeEditors(payload = {}) {
  const env = { ...process.env, PATH: expandedPathEnv() };
  const editors = detectEditors({ env });
  await exportIcons(editors, typeof payload.cacheDir === "string" ? payload.cacheDir : "");
  return editors.map(({ id, name, kind, icon, target }) => ({ id, name, kind, ...(icon ? { icon } : {}), target }));
}

async function open(payload) {
  const file = typeof payload.file === "string" ? payload.file : "";
  if (!file || !payload.editor) throw new Error("nothing to open");
  const vaults = payload.editor.id === "obsidian" ? obsidianVaults() : [];
  await runPlan(launchPlan(payload.editor, file, { vaults }));
}

async function main() {
  const [mode, raw] = process.argv.slice(2);
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {}
  if (mode === "probe") process.stdout.write(JSON.stringify(await probeEditors(payload)));
  else if (mode === "open") await open(payload);
  else throw new Error("usage: editors.mjs probe|open <json>");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(String(error?.message || error));
      process.exit(1);
    },
  );
}
