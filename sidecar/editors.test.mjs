import assert from "node:assert/strict";
import test from "node:test";
import {
  EDITORS,
  desktopExecArgv,
  desktopLaunchArgv,
  detectEditors,
  iconCachePath,
  iconIsFresh,
  launchPlan,
  linuxApplicationDirs,
  macIconSource,
  obsidianConfigPaths,
  obsidianUrl,
  obsidianVaults,
  parseDesktopEntry,
  parseInfoPlist,
  resolveLinuxIcon,
  vaultFor,
  windowsIconCommand,
  windowsIconScript,
  windowsInstallRoots,
} from "./editors.mjs";

/** A disk made of a `{ path: content }` map; Windows paths compare without case, as NTFS does. */
function fakeFs(files, { win = false, links = {}, mtimes = {} } = {}) {
  const sep = win ? "\\" : "/";
  const norm = (p) => (win ? String(p).replace(/\//g, "\\").toLowerCase() : String(p)).replace(/[\\/]+$/, "");
  const map = new Map(Object.entries(files).map(([name, content]) => [norm(name), { name, content }]));
  const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
  const isDir = (p) => {
    const prefix = norm(p) + sep;
    for (const key of map.keys()) if (key.startsWith(prefix)) return true;
    return false;
  };
  return {
    readFileSync(p, encoding) {
      const hit = map.get(norm(p));
      if (!hit) throw missing(p);
      const buffer = Buffer.isBuffer(hit.content) ? hit.content : Buffer.from(hit.content);
      return encoding ? buffer.toString(encoding) : buffer;
    },
    statSync(p) {
      const hit = map.get(norm(p));
      if (!hit && !isDir(p)) throw missing(p);
      return {
        isFile: () => Boolean(hit),
        isDirectory: () => !hit,
        size: hit ? Buffer.byteLength(hit.content) : 0,
        mtimeMs: mtimes[p] ?? 0,
      };
    },
    readdirSync(p) {
      if (!isDir(p)) throw missing(p);
      const prefix = norm(p) + sep;
      const names = new Map();
      for (const [key, hit] of map) {
        if (!key.startsWith(prefix)) continue;
        const original = hit.name.replace(/\//g, win ? "\\" : "/");
        const child = original.slice(prefix.length).split(sep)[0];
        names.set(child.toLowerCase(), child);
      }
      return [...names.values()];
    },
    realpathSync(p) {
      if (links[p]) return links[p];
      if (!map.has(norm(p)) && !isDir(p)) throw missing(p);
      return p;
    },
  };
}

const xmlPlist = (values) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n${Object.entries(values)
    .map(([key, value]) => `\t<key>${key}</key>\n\t<string>${value}</string>`)
    .join("\n")}\n</dict></plist>\n`;

/** A minimal `bplist00` writer: one dictionary of strings. */
function binaryPlist(values) {
  const string = (text) => {
    if (/[^\x00-\x7f]/.test(text)) {
      const body = Buffer.alloc(text.length * 2);
      for (let i = 0; i < text.length; i += 1) body.writeUInt16BE(text.charCodeAt(i), i * 2);
      return Buffer.concat([Buffer.from([0x60 | text.length]), body]);
    }
    const body = Buffer.from(text, "latin1");
    return text.length < 15 ? Buffer.concat([Buffer.from([0x50 | text.length]), body]) : Buffer.concat([Buffer.from([0x5f, 0x10, text.length]), body]);
  };
  const keys = Object.keys(values);
  const count = keys.length;
  const objects = [
    Buffer.concat([Buffer.from([0xd0 | count]), Buffer.from(keys.map((_, i) => 1 + i)), Buffer.from(keys.map((_, i) => 1 + count + i))]),
    ...keys.map(string),
    ...keys.map((key) => string(values[key])),
  ];
  const header = Buffer.from("bplist00", "latin1");
  const offsets = [];
  let at = header.length;
  for (const object of objects) {
    offsets.push(at);
    at += object.length;
  }
  const table = Buffer.alloc(offsets.length * 2);
  offsets.forEach((offset, i) => table.writeUInt16BE(offset, i * 2));
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([header, ...objects, table, trailer]);
}

const byId = (list) => Object.fromEntries(list.map((editor) => [editor.id, editor]));

test("the editor table covers the writing and coding tools asked for, each once", () => {
  const ids = EDITORS.map((editor) => editor.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    EDITORS.filter((editor) => editor.kind === "markdown").map((editor) => editor.name),
    ["Typora", "Obsidian", "iA Writer", "MarkText", "MacDown", "Bear"],
  );
  assert.deepEqual(
    EDITORS.filter((editor) => editor.kind === "code").map((editor) => editor.name),
    ["Cursor", "VS Code", "VS Code Insiders", "Zed", "Antigravity", "Windsurf", "Sublime Text", "Nova", "Xcode", "WebStorm", "IntelliJ IDEA", "Fleet"],
  );
  for (const editor of EDITORS) assert.ok(editor.mac || editor.win || editor.linux, editor.id);
  assert.deepEqual(detectEditors({ platform: "freebsd", env: {}, home: "/home/u", fs: fakeFs({}) }), []);
});

// ── macOS ─────────────────────────────────────────────────────────────────────

test("Info.plist reads as XML or binary, and garbage reads as nothing", () => {
  const xml = parseInfoPlist(xmlPlist({ CFBundleIdentifier: "com.microsoft.VSCode", CFBundleIconFile: "Code.icns", CFBundleName: "Tom &amp; Jerry" }));
  assert.equal(xml.CFBundleIdentifier, "com.microsoft.VSCode");
  assert.equal(xml.CFBundleIconFile, "Code.icns");
  assert.equal(xml.CFBundleName, "Tom & Jerry");

  const binary = parseInfoPlist(
    binaryPlist({ CFBundleIdentifier: "com.todesktop.230313mzl4w4u92", CFBundleIconFile: "Cursor", CFBundleName: "光标" }),
  );
  assert.equal(binary.CFBundleIdentifier, "com.todesktop.230313mzl4w4u92");
  assert.equal(binary.CFBundleIconFile, "Cursor");
  assert.equal(binary.CFBundleName, "光标");

  assert.deepEqual(parseInfoPlist(Buffer.from("bplist00")), {});
  assert.deepEqual(parseInfoPlist("not a plist"), {});
  assert.deepEqual(parseInfoPlist(undefined), {});
});

test("macOS finds apps by bundle id or name across every app folder, and by a CLI's bundle", () => {
  const home = "/Users/u";
  const fs = fakeFs(
    {
      "/Applications/Visual Studio Code.app/Contents/Info.plist": xmlPlist({ CFBundleIdentifier: "com.microsoft.VSCode", CFBundleIconFile: "Code.icns" }),
      "/Applications/Visual Studio Code.app/Contents/Resources/Code.icns": "icns",
      // Binary plist, icon named without its extension.
      "/Applications/Cursor.app/Contents/Info.plist": binaryPlist({ CFBundleIdentifier: "com.todesktop.230313mzl4w4u92", CFBundleIconFile: "Cursor" }),
      "/Applications/Cursor.app/Contents/Resources/Cursor.icns": "icns",
      // A rebrand keeps the bundle id: named as Finder names it.
      "/Applications/Devin.app/Contents/Info.plist": xmlPlist({ CFBundleIdentifier: "com.exafunction.windsurf", CFBundleIconFile: "Devin.icns" }),
      "/Applications/Devin.app/Contents/Resources/Devin.icns": "icns",
      // Icon only in Assets.car: found, without an icon.
      "/Applications/Typora.app/Contents/Info.plist": xmlPlist({ CFBundleIdentifier: "abnerworks.Typora", CFBundleIconName: "AppIcon" }),
      "/Applications/Typora.app/Contents/Resources/Assets.car": "car",
      // Unreadable plist: the bundle's name is enough.
      "/Users/u/Applications/Obsidian.app/Contents/MacOS/Obsidian": "bin",
      "/Users/u/Applications/JetBrains Toolbox/WebStorm.app/Contents/Info.plist": xmlPlist({ CFBundleIdentifier: "com.jetbrains.WebStorm", CFBundleIconFile: "webstorm.icns" }),
      "/Users/u/Applications/JetBrains Toolbox/WebStorm.app/Contents/Resources/webstorm.icns": "icns",
      // Not an editor.
      "/Applications/Safari.app/Contents/Info.plist": xmlPlist({ CFBundleIdentifier: "com.apple.Safari" }),
      // Installed outside the app folders, reachable through its CLI on PATH.
      "/Volumes/Tools/Zed.app/Contents/Info.plist": xmlPlist({ CFBundleIdentifier: "dev.zed.Zed", CFBundleIconFile: "Zed" }),
      "/Volumes/Tools/Zed.app/Contents/Resources/Zed.icns": "icns",
      "/Volumes/Tools/Zed.app/Contents/MacOS/cli": "bin",
      "/usr/local/bin/zed": "link",
    },
    { links: { "/usr/local/bin/zed": "/Volumes/Tools/Zed.app/Contents/MacOS/cli" } },
  );
  const found = detectEditors({ platform: "darwin", home, env: { PATH: "/usr/bin:/usr/local/bin" }, fs });
  assert.deepEqual(
    found.map((editor) => editor.id),
    ["typora", "obsidian", "cursor", "vscode", "zed", "windsurf", "webstorm"],
  );
  const editors = byId(found);
  assert.deepEqual(editors.vscode.target, { app: "/Applications/Visual Studio Code.app" });
  assert.equal(editors.vscode.name, "VS Code");
  assert.equal(editors.vscode.iconSource, "/Applications/Visual Studio Code.app/Contents/Resources/Code.icns");
  assert.equal(editors.cursor.iconSource, "/Applications/Cursor.app/Contents/Resources/Cursor.icns");
  assert.equal(editors.windsurf.name, "Devin");
  assert.deepEqual(editors.windsurf.target, { app: "/Applications/Devin.app" });
  assert.equal(editors.typora.iconSource, undefined);
  assert.deepEqual(editors.obsidian.target, { app: "/Users/u/Applications/Obsidian.app" });
  assert.equal(editors.obsidian.iconSource, undefined);
  assert.deepEqual(editors.webstorm.target, { app: "/Users/u/Applications/JetBrains Toolbox/WebStorm.app" });
  assert.deepEqual(editors.zed.target, { app: "/Volumes/Tools/Zed.app" });
  assert.equal(editors.zed.iconSource, "/Volumes/Tools/Zed.app/Contents/Resources/Zed.icns");
  assert.equal(found.find((editor) => editor.kind !== "markdown" && editor.kind !== "code"), undefined);
});

test("a macOS icon is the bundle's .icns or nothing", () => {
  const fs = fakeFs({ "/Applications/A.app/Contents/Resources/AppIcon.icns": "icns" });
  assert.equal(macIconSource("/Applications/A.app", { CFBundleIconFile: "Missing", CFBundleIconName: "AppIcon" }, fs), "/Applications/A.app/Contents/Resources/AppIcon.icns");
  assert.equal(macIconSource("/Applications/A.app", { CFBundleIconFile: "Missing.icns" }, fs), undefined);
  assert.equal(macIconSource("/Applications/A.app", {}, fs), undefined);
});

test("macOS opens through `open -a`, the file one argument whatever it holds", () => {
  const file = `/Users/u/My "notes" & $(more)/a b.md`;
  const plan = launchPlan({ id: "cursor", target: { app: "/Applications/Cursor.app" } }, file, { platform: "darwin" });
  assert.equal(plan.command, "open");
  assert.deepEqual(plan.args, ["-a", "/Applications/Cursor.app", "--", file]);
  assert.equal(plan.wait, true);
  assert.equal(plan.options.shell, undefined);
  assert.throws(() => launchPlan({ id: "cursor", target: {} }, file, { platform: "darwin" }));
});

// ── Windows ───────────────────────────────────────────────────────────────────

const WIN_ENV = {
  LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
  APPDATA: "C:\\Users\\u\\AppData\\Roaming",
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  ProgramData: "C:\\ProgramData",
  ComSpec: "C:\\Windows\\System32\\cmd.exe",
};

test("Windows looks per-user first, then Program Files, in any letter case of the variable names", () => {
  assert.deepEqual(windowsInstallRoots(WIN_ENV), [
    "C:\\Users\\u\\AppData\\Local\\Programs",
    "C:\\Program Files",
    "C:\\Program Files (x86)",
    "C:\\Users\\u\\AppData\\Local",
  ]);
  assert.deepEqual(windowsInstallRoots({ localappdata: "D:\\L", PROGRAMFILES: "D:\\P" }), ["D:\\L\\Programs", "D:\\P", "D:\\L"]);
  assert.deepEqual(windowsInstallRoots({}), []);
});

test("Windows prefers the GUI .exe over a .cmd shim, wherever each was found", () => {
  const fs = fakeFs(
    {
      // Per-user install with its shim on PATH: the exe wins.
      "C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe": "exe",
      "C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd": "shim",
      // Only reachable through PATH, in a folder no installer root names: the exe above the shim.
      "D:\\Apps\\Cursor\\Cursor.exe": "exe",
      "D:\\Apps\\Cursor\\resources\\app\\bin\\cursor.cmd": "shim",
      "D:\\Portable\\Windsurf\\Windsurf.exe": "exe",
      "D:\\Portable\\Windsurf\\bin\\windsurf.cmd": "shim",
      // A shim with no program beside it: the shim stands.
      "C:\\Shims\\antigravity.cmd": "shim",
      "C:\\Program Files\\Typora\\Typora.exe": "exe",
      "C:\\Program Files (x86)\\Sublime Text\\sublime_text.exe": "exe",
      "C:\\Users\\u\\AppData\\Local\\Obsidian\\Obsidian.exe": "exe",
      "C:\\Users\\u\\scoop\\apps\\zed\\current\\zed.exe": "exe",
      "C:\\Program Files\\JetBrains\\WebStorm 2023.3.8\\bin\\webstorm64.exe": "exe",
      "C:\\Program Files\\JetBrains\\WebStorm 2024.10\\bin\\webstorm64.exe": "exe",
      "C:\\Program Files\\JetBrains\\WebStorm 2024.2\\bin\\webstorm64.exe": "exe",
      "C:\\Users\\u\\AppData\\Local\\JetBrains\\Toolbox\\apps\\IDEA-U\\ch-0\\241.1\\bin\\idea64.exe": "exe",
      "C:\\Users\\u\\AppData\\Local\\JetBrains\\Toolbox\\apps\\IDEA-U\\ch-0\\243.9\\bin\\idea64.exe": "exe",
    },
    { win: true },
  );
  const env = {
    ...WIN_ENV,
    Path: ["C:\\Windows\\System32", "C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\bin", "D:\\Portable\\Windsurf\\bin", "C:\\Shims", '"D:\\Apps\\Cursor\\resources\\app\\bin"'].join(";"),
  };
  const found = detectEditors({ platform: "win32", env, home: "C:\\Users\\u", fs });
  assert.deepEqual(
    found.map((editor) => editor.id),
    ["typora", "obsidian", "cursor", "vscode", "zed", "antigravity", "windsurf", "sublime", "webstorm", "idea"],
  );
  const editors = byId(found);
  assert.deepEqual(editors.vscode.target, { exe: "C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe" });
  assert.equal(editors.vscode.iconSource, editors.vscode.target.exe);
  assert.deepEqual(editors.windsurf.target, { exe: "D:\\Portable\\Windsurf\\Windsurf.exe" });
  assert.deepEqual(editors.antigravity.target, { cmd: "C:\\Shims\\antigravity.cmd" });
  assert.equal(editors.antigravity.iconSource, undefined);
  assert.deepEqual(editors.typora.target, { exe: "C:\\Program Files\\Typora\\Typora.exe" });
  assert.deepEqual(editors.sublime.target, { exe: "C:\\Program Files (x86)\\Sublime Text\\sublime_text.exe" });
  assert.deepEqual(editors.obsidian.target, { exe: "C:\\Users\\u\\AppData\\Local\\Obsidian\\Obsidian.exe" });
  assert.deepEqual(editors.zed.target, { exe: "C:\\Users\\u\\scoop\\apps\\zed\\current\\zed.exe" });
  assert.deepEqual(editors.webstorm.target, { exe: "C:\\Program Files\\JetBrains\\WebStorm 2024.10\\bin\\webstorm64.exe" });
  assert.deepEqual(editors.idea.target, { exe: "C:\\Users\\u\\AppData\\Local\\JetBrains\\Toolbox\\apps\\IDEA-U\\ch-0\\243.9\\bin\\idea64.exe" });
  // Cursor's shim is three folders under its program.
  assert.deepEqual(editors.cursor.target, { exe: "D:\\Apps\\Cursor\\Cursor.exe" });
});

test("Windows starts the exe itself, detached and hidden; a shim goes through an escaped, hidden cmd.exe", () => {
  const file = "C:\\Users\\u\\My Notes\\100% (draft) & more.md";
  const exe = launchPlan({ id: "vscode", target: { exe: "C:\\Program Files\\Microsoft VS Code\\Code.exe" } }, file, { platform: "win32", env: WIN_ENV });
  assert.equal(exe.command, "C:\\Program Files\\Microsoft VS Code\\Code.exe");
  assert.deepEqual(exe.args, [file]);
  assert.deepEqual(exe.options, { detached: true, stdio: "ignore", windowsHide: true });
  assert.equal(exe.wait, undefined);

  const shim = launchPlan({ id: "antigravity", target: { cmd: "C:\\Shims\\anti gravity.cmd" } }, file, { platform: "win32", env: WIN_ENV });
  assert.equal(shim.command, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(shim.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(shim.options.windowsHide, true);
  assert.equal(shim.options.windowsVerbatimArguments, true);
  assert.equal(shim.options.detached, true);
  assert.equal(shim.options.shell, undefined);
  const line = shim.args[3];
  assert.ok(line.startsWith('"') && line.endsWith('"'));
  // Every cmd metacharacter of the path is neutralized: nothing of the file name is a command.
  assert.ok(line.includes("C:\\Shims\\anti^ gravity.cmd"));
  assert.ok(line.includes("100^%^ ^(draft^)^ ^&^ more.md"));
  assert.ok(!/[^^]&/.test(line));
  assert.throws(() => launchPlan({ id: "x", target: {} }, file, { platform: "win32" }));
});

test("Windows icons come from one hidden PowerShell for the whole batch", () => {
  const jobs = [
    { source: "C:\\Program Files\\Microsoft VS Code\\Code.exe", out: "C:\\Users\\u\\cache\\editor-icons\\vscode.png" },
    { source: "C:\\Users\\O'Brien\\Typora.exe", out: "C:\\Users\\O'Brien\\cache\\editor-icons\\typora.png" },
  ];
  const script = windowsIconScript(jobs);
  assert.ok(script.includes("ExtractAssociatedIcon"));
  assert.ok(script.includes("Bitmap 64, 64"));
  assert.ok(script.includes("@('C:\\Program Files\\Microsoft VS Code\\Code.exe', 'C:\\Users\\u\\cache\\editor-icons\\vscode.png')"));
  assert.ok(script.includes("'C:\\Users\\O''Brien\\Typora.exe'"));
  assert.equal(script.match(/ExtractAssociatedIcon/g).length, 1);
  // One job must not unroll into two strings.
  assert.ok(windowsIconScript(jobs.slice(0, 1)).includes("$jobs = @(,@("));

  const plan = windowsIconCommand(jobs);
  assert.equal(plan.command, "powershell.exe");
  assert.equal(plan.options.windowsHide, true);
  assert.ok(plan.options.timeout > 0 && plan.options.timeout <= 10_000);
  assert.ok(plan.args.includes("-NonInteractive") && plan.args.includes("-NoProfile"));
  assert.equal(Buffer.from(plan.args[plan.args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le"), script);
});

// ── Linux ─────────────────────────────────────────────────────────────────────

test("a .desktop file reads from its [Desktop Entry] group only", () => {
  const entry = parseDesktopEntry(
    [
      "# comment",
      "[Desktop Entry]",
      "Type=Application",
      "Name=Visual Studio Code",
      "Name[zh_CN]=代码",
      "Exec=/usr/share/code/code %F",
      "Icon=vscode",
      "TryExec=/usr/share/code/code",
      "NoDisplay=false",
      "",
      "[Desktop Action new-empty-window]",
      "Name=New Empty Window",
      "Exec=/usr/share/code/code --new-window %F",
    ].join("\n"),
  );
  assert.deepEqual(entry, {
    type: "Application",
    name: "Visual Studio Code",
    exec: "/usr/share/code/code %F",
    icon: "vscode",
    tryExec: "/usr/share/code/code",
    hidden: false,
    noDisplay: false,
    terminal: false,
  });
  assert.equal(parseDesktopEntry("[Desktop Entry]\r\nHidden=true\r\nExec=a\\sb\r\n").hidden, true);
  assert.equal(parseDesktopEntry("[Desktop Entry]\nExec=a\\sb\\\\c\n").exec, "a b\\c");
  assert.equal(parseDesktopEntry("[Other]\nExec=x\n"), undefined);
  assert.equal(parseDesktopEntry(""), undefined);
});

test("Exec splits by the spec's quoting and loses its field codes to the file", () => {
  assert.deepEqual(desktopExecArgv('"/opt/My Editor/bin" --flag "a \\"b\\" \\$c" %F'), ["/opt/My Editor/bin", "--flag", 'a "b" $c', "%F"]);
  assert.deepEqual(desktopExecArgv("  code   --unity-launch\t%F "), ["code", "--unity-launch", "%F"]);
  assert.deepEqual(desktopExecArgv(""), []);

  const file = "/home/u/My Notes/a b#1.md";
  assert.deepEqual(desktopLaunchArgv(["code", "--unity-launch", "%F"], file), ["code", "--unity-launch", file]);
  assert.deepEqual(desktopLaunchArgv(["typora", "%f"], file), ["typora", file]);
  // %u/%U take a URL, as GLib passes local files to them.
  assert.deepEqual(desktopLaunchArgv(["obsidian", "%U"], file), ["obsidian", "file:///home/u/My%20Notes/a%20b%231.md"]);
  assert.deepEqual(desktopLaunchArgv(["zed", "%u"], file), ["zed", "file:///home/u/My%20Notes/a%20b%231.md"]);
  // %i %c %k and the deprecated codes go; an entry with no place for a file gets it last.
  assert.deepEqual(desktopLaunchArgv(["subl", "%i", "%c", "%k", "%d", "%N", "%v", "%m"], file), ["subl", file]);
  assert.deepEqual(desktopLaunchArgv(["marktext"], file), ["marktext", file]);
  assert.deepEqual(desktopLaunchArgv(["app", "--open=%f", "100%%"], file), ["app", `--open=${file}`, "100%"]);
  assert.deepEqual(desktopLaunchArgv(["app", "--title=%c", "%F"], file), ["app", "--title=", file]);
});

test("Linux finds editors by .desktop entry — system, user, Flatpak, Snap — then by PATH", () => {
  const home = "/home/u";
  const fs = fakeFs({
    // The user's entry overrides the system's.
    "/home/u/.local/share/applications/code.desktop": "[Desktop Entry]\nType=Application\nName=Code\nExec=/home/u/bin/code-wrapper %F\nIcon=/home/u/icons/code.png\n",
    "/home/u/icons/code.png": "png",
    "/usr/share/applications/code.desktop": "[Desktop Entry]\nType=Application\nName=Code\nExec=/usr/share/code/code %F\nIcon=vscode\n",
    // Flatpak export.
    "/var/lib/flatpak/exports/share/applications/md.obsidian.Obsidian.desktop":
      "[Desktop Entry]\nType=Application\nName=Obsidian\nExec=/usr/bin/flatpak run --branch=stable --arch=x86_64 --command=obsidian.sh --file-forwarding md.obsidian.Obsidian @@u %U @@\nIcon=md.obsidian.Obsidian\n",
    "/var/lib/flatpak/exports/share/icons/hicolor/128x128/apps/md.obsidian.Obsidian.png": "png",
    "/home/u/.local/share/flatpak/exports/share/applications/dev.zed.Zed.desktop":
      "[Desktop Entry]\nType=Application\nName=Zed\nExec=/usr/bin/flatpak run --command=zed --file-forwarding dev.zed.Zed @@ %F @@\nIcon=dev.zed.Zed\n",
    // Snap.
    "/var/lib/snapd/desktop/applications/sublime-text_subl.desktop":
      "[Desktop Entry]\nType=Application\nName=Sublime Text\nExec=env BAMF_DESKTOP_FILE_HINT=/var/lib/snapd/desktop/applications/sublime-text_subl.desktop /snap/bin/subl %F\nIcon=/snap/sublime-text/1/opt/sublime_text/Icon/128x128/sublime-text.png\n",
    "/snap/sublime-text/1/opt/sublime_text/Icon/128x128/sublime-text.png": "png",
    // Hidden, or naming a program that is gone: not installed as far as the desktop goes.
    "/usr/share/applications/typora.desktop": "[Desktop Entry]\nType=Application\nName=Typora\nExec=typora %U\nHidden=true\n",
    "/usr/share/applications/windsurf.desktop": "[Desktop Entry]\nType=Application\nName=Windsurf\nExec=/opt/windsurf/windsurf %F\nTryExec=/opt/windsurf/windsurf\n",
    "/usr/share/applications/cursor.desktop": "[Desktop Entry]\nType=Link\nURL=https://cursor.com\nExec=x\n",
    // PATH only.
    "/usr/local/bin/cursor": "bin",
    "/usr/share/pixmaps/cursor.png": "png",
    "/usr/bin/marktext": "bin",
  });
  const env = { PATH: "/usr/local/bin:/usr/bin", XDG_DATA_DIRS: "/usr/share" };
  const found = detectEditors({ platform: "linux", env, home, fs });
  assert.deepEqual(
    found.map((editor) => editor.id),
    ["obsidian", "marktext", "cursor", "vscode", "zed", "sublime"],
  );
  const editors = byId(found);
  assert.deepEqual(editors.vscode.target, { argv: ["/home/u/bin/code-wrapper", "%F"], desktop: "/home/u/.local/share/applications/code.desktop" });
  assert.equal(editors.vscode.icon, "/home/u/icons/code.png");
  assert.equal(editors.obsidian.icon, "/var/lib/flatpak/exports/share/icons/hicolor/128x128/apps/md.obsidian.Obsidian.png");
  assert.equal(editors.zed.icon, undefined);
  assert.equal(editors.sublime.icon, "/snap/sublime-text/1/opt/sublime_text/Icon/128x128/sublime-text.png");
  assert.deepEqual(editors.cursor.target, { argv: ["/usr/local/bin/cursor"] });
  assert.equal(editors.cursor.icon, "/usr/share/pixmaps/cursor.png");
  assert.deepEqual(editors.marktext.target, { argv: ["/usr/bin/marktext"] });

  const file = "/home/u/notes/a b.md";
  const zed = launchPlan(editors.zed, file, { platform: "linux" });
  assert.equal(zed.command, "/usr/bin/flatpak");
  assert.deepEqual(zed.args, ["run", "--command=zed", "--file-forwarding", "dev.zed.Zed", "@@", file, "@@"]);
  assert.deepEqual(zed.options, { detached: true, stdio: "ignore" });
  const obsidian = launchPlan(editors.obsidian, file, { platform: "linux", vaults: [] });
  assert.deepEqual(obsidian.args.slice(-3), ["@@u", "file:///home/u/notes/a%20b.md", "@@"]);
  const subl = launchPlan(editors.sublime, file, { platform: "linux" });
  assert.equal(subl.command, "env");
  assert.deepEqual(subl.args, ["BAMF_DESKTOP_FILE_HINT=/var/lib/snapd/desktop/applications/sublime-text_subl.desktop", "/snap/bin/subl", file]);
  assert.deepEqual(launchPlan(editors.cursor, file, { platform: "linux" }).args, [file]);
  assert.throws(() => launchPlan({ id: "x", target: { argv: [] } }, file, { platform: "linux" }));
});

test("Linux application folders follow XDG, then Flatpak and Snap", () => {
  assert.deepEqual(linuxApplicationDirs({ env: {}, home: "/home/u" }), [
    "/home/u/.local/share/applications",
    "/usr/local/share/applications",
    "/usr/share/applications",
    "/home/u/.local/share/flatpak/exports/share/applications",
    "/var/lib/flatpak/exports/share/applications",
    "/var/lib/snapd/desktop/applications",
  ]);
  const custom = linuxApplicationDirs({ env: { XDG_DATA_HOME: "/data", XDG_DATA_DIRS: "/opt/share/:/usr/share" }, home: "/home/u" });
  assert.deepEqual(custom.slice(0, 3), ["/data/applications", "/opt/share/applications", "/usr/share/applications"]);
});

test("a Linux icon is a PNG: the path given, the hicolor theme by size, pixmaps — else none", () => {
  const home = "/home/u";
  const fs = fakeFs({
    "/opt/app/icon.png": "png",
    "/opt/app/icon.svg": "svg",
    "/usr/share/icons/hicolor/48x48/apps/code.png": "png",
    "/usr/share/icons/hicolor/128x128/apps/code.png": "png",
    "/usr/share/icons/hicolor/64x64/apps/typora.png": "png",
    "/usr/share/icons/hicolor/128x128/apps/typora.png": "png",
    "/home/u/.local/share/icons/hicolor/48x48/apps/typora.png": "png",
    "/usr/share/icons/hicolor/scalable/apps/zed.svg": "svg",
    "/usr/share/pixmaps/subl.png": "png",
    "/var/lib/snapd/desktop/icons/hicolor/256x256/apps/snap.app.png": "png",
  });
  const context = { env: {}, home, fs };
  assert.equal(resolveLinuxIcon("/opt/app/icon.png", context), "/opt/app/icon.png");
  assert.equal(resolveLinuxIcon("/opt/app/icon.svg", context), undefined);
  assert.equal(resolveLinuxIcon("/opt/app/missing.png", context), undefined);
  assert.equal(resolveLinuxIcon("code", context), "/usr/share/icons/hicolor/128x128/apps/code.png");
  // The user's theme folder is looked in first, 64 before 128 within a folder.
  assert.equal(resolveLinuxIcon("typora", context), "/home/u/.local/share/icons/hicolor/48x48/apps/typora.png");
  assert.equal(resolveLinuxIcon("typora", { ...context, home: "/home/other" }), "/usr/share/icons/hicolor/64x64/apps/typora.png");
  assert.equal(resolveLinuxIcon("zed", context), undefined);
  assert.equal(resolveLinuxIcon("subl.png", context), "/usr/share/pixmaps/subl.png");
  assert.equal(resolveLinuxIcon("snap.app", context), "/var/lib/snapd/desktop/icons/hicolor/256x256/apps/snap.app.png");
  assert.equal(resolveLinuxIcon("", context), undefined);
  assert.equal(resolveLinuxIcon(undefined, context), undefined);
});

// ── Obsidian ──────────────────────────────────────────────────────────────────

test("Obsidian's vault list is read from where each platform keeps it", () => {
  assert.deepEqual(obsidianConfigPaths({ platform: "darwin", env: {}, home: "/Users/u" }), ["/Users/u/Library/Application Support/obsidian/obsidian.json"]);
  assert.deepEqual(obsidianConfigPaths({ platform: "win32", env: WIN_ENV, home: "C:\\Users\\u" }), ["C:\\Users\\u\\AppData\\Roaming\\obsidian\\obsidian.json"]);
  assert.deepEqual(obsidianConfigPaths({ platform: "win32", env: {}, home: "C:\\Users\\u" }), ["C:\\Users\\u\\AppData\\Roaming\\obsidian\\obsidian.json"]);
  assert.deepEqual(obsidianConfigPaths({ platform: "linux", env: {}, home: "/home/u" }), [
    "/home/u/.config/obsidian/obsidian.json",
    "/home/u/.var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json",
    "/home/u/snap/obsidian/current/.config/obsidian/obsidian.json",
  ]);
  assert.equal(obsidianConfigPaths({ platform: "linux", env: { XDG_CONFIG_HOME: "/cfg" }, home: "/home/u" })[0], "/cfg/obsidian/obsidian.json");

  const fs = fakeFs({
    "/home/u/.config/obsidian/obsidian.json": JSON.stringify({ vaults: { a: { path: "/home/u/Vault", ts: 1, open: true }, b: { path: "" }, c: {} } }),
    "/home/u/.var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json": JSON.stringify({ vaults: { z: { path: "/home/u/Flat" }, a: { path: "/home/u/Vault" } } }),
    "/home/u/snap/obsidian/current/.config/obsidian/obsidian.json": "{ broken",
  });
  assert.deepEqual(obsidianVaults({ platform: "linux", env: {}, home: "/home/u", fs }), ["/home/u/Vault", "/home/u/Flat"]);
  assert.deepEqual(obsidianVaults({ platform: "darwin", env: {}, home: "/Users/nobody", fs }), []);
});

test("a note inside a vault opens by obsidian://, anything else as a plain file", () => {
  assert.equal(vaultFor("/Users/u/Vault/notes/a.md", ["/Users/u/Vault"], "darwin"), "/Users/u/Vault");
  assert.equal(vaultFor("/users/U/vault/a.md", ["/Users/u/Vault/"], "darwin"), "/Users/u/Vault/");
  assert.equal(vaultFor("/Users/u/Vault2/a.md", ["/Users/u/Vault"], "darwin"), undefined);
  assert.equal(vaultFor("/Users/u/Vault", ["/Users/u/Vault"], "darwin"), undefined);
  assert.equal(vaultFor("/home/u/vault/a.md", ["/home/u/Vault"], "linux"), undefined);
  assert.equal(vaultFor("C:/Users/U/Vault/sub/a.md", ["c:\\users\\u\\vault"], "win32"), "c:\\users\\u\\vault");
  assert.equal(vaultFor("/v/in/a.md", ["/v", "/v/in"], "linux"), "/v/in");
  assert.equal(vaultFor("/v/a.md", undefined, "linux"), undefined);

  const file = "/Users/u/Vault/日记/a b.md";
  const url = obsidianUrl(file);
  assert.equal(url, `obsidian://open?path=${encodeURIComponent(file)}`);
  assert.ok(!/[ &]/.test(url));

  const mac = { id: "obsidian", target: { app: "/Applications/Obsidian.app" } };
  assert.deepEqual(launchPlan(mac, file, { platform: "darwin", vaults: ["/Users/u/Vault"] }).args, [url]);
  assert.deepEqual(launchPlan(mac, "/Users/u/Desktop/a.md", { platform: "darwin", vaults: ["/Users/u/Vault"] }).args, ["-a", "/Applications/Obsidian.app", "--", "/Users/u/Desktop/a.md"]);
  // Only notes go by link, and only Obsidian reads vaults.
  assert.equal(launchPlan(mac, "/Users/u/Vault/data.json", { platform: "darwin", vaults: ["/Users/u/Vault"] }).args[0], "-a");
  assert.equal(launchPlan({ id: "typora", target: { app: "/Applications/Typora.app" } }, file, { platform: "darwin", vaults: ["/Users/u/Vault"] }).args[0], "-a");

  const winFile = "C:\\Users\\u\\Vault\\a.md";
  const win = launchPlan({ id: "obsidian", target: { exe: "C:\\Obsidian\\Obsidian.exe" } }, winFile, { platform: "win32", vaults: ["C:\\Users\\u\\Vault"] });
  assert.equal(win.command, "rundll32.exe");
  assert.deepEqual(win.args, ["url.dll,FileProtocolHandler", obsidianUrl(winFile)]);
  assert.equal(win.options.windowsHide, true);

  const linux = launchPlan({ id: "obsidian", target: { argv: ["obsidian", "%U"] } }, "/home/u/Vault/a.md", { platform: "linux", vaults: ["/home/u/Vault"] });
  assert.equal(linux.command, "xdg-open");
  assert.deepEqual(linux.args, [obsidianUrl("/home/u/Vault/a.md")]);
});

// ── Icon cache ────────────────────────────────────────────────────────────────

test("an exported icon is kept at <cacheDir>/editor-icons/<id>.png until its source is newer", () => {
  assert.equal(iconCachePath("/Users/u/Library/pipi/cache", "vscode", "darwin"), "/Users/u/Library/pipi/cache/editor-icons/vscode.png");
  assert.equal(iconCachePath("C:\\Users\\u\\pipi\\cache", "vscode", "win32"), "C:\\Users\\u\\pipi\\cache\\editor-icons\\vscode.png");

  const files = { "/cache/editor-icons/vscode.png": "png", "/cache/editor-icons/empty.png": "", "/Applications/Code.app/Contents/Resources/Code.icns": "icns" };
  const source = "/Applications/Code.app/Contents/Resources/Code.icns";
  const fresh = fakeFs(files, { mtimes: { "/cache/editor-icons/vscode.png": 200, [source]: 100 } });
  assert.equal(iconIsFresh("/cache/editor-icons/vscode.png", source, fresh), true);
  const stale = fakeFs(files, { mtimes: { "/cache/editor-icons/vscode.png": 100, [source]: 200 } });
  assert.equal(iconIsFresh("/cache/editor-icons/vscode.png", source, stale), false);
  assert.equal(iconIsFresh("/cache/editor-icons/empty.png", source, fresh), false);
  assert.equal(iconIsFresh("/cache/editor-icons/missing.png", source, fresh), false);
  assert.equal(iconIsFresh("/cache/editor-icons/vscode.png", "/gone.icns", fresh), false);
});
