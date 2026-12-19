import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  environmentVariable,
  escapeWindowsCmdArgument,
  escapeWindowsCmdCommand,
  killProcessTree,
  parseGsettingsProxy,
  parseKdeProxyConfig,
  expandWindowsEnvVars,
  parseWindowsRegistryPath,
  posixShellForCommand,
  resolveNodeCmdShimTarget,
  setEnvironmentPath,
  windowsCmdSpawnPlan,
  windowsExtensions,
  windowsPathEntries,
  windowsPathExtras,
  windowsVersionedDirs,
} from "./env-paths.mjs";

function npmCmdShim(entry, { version = 8 } = {}) {
  const head = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";
  if (version === 9) {
    return `${head}\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\${entry}" %*\r\n`;
  }
  return `${head}\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${entry}" %*\r\n`;
}

test("Windows cmd escaping quotes spaces, batch metacharacters, quotes, JSON and newlines", () => {
  assert.equal(escapeWindowsCmdCommand(String.raw`C:\Users\Jane Doe\npm\codex.cmd`), String.raw`C:\Users\Jane^ Doe\npm\codex.cmd`);
  assert.equal(escapeWindowsCmdArgument("fix this bug"), '^"fix^ this^ bug^"');
  assert.equal(escapeWindowsCmdArgument("a&b|%VAR%^<>"), '^"a^&b^|^%VAR^%^^^<^>^"');
  assert.equal(escapeWindowsCmdArgument('{"disableAllHooks":true}'), '^"{\\^"disableAllHooks\\^":true}^"');
  assert.equal(escapeWindowsCmdArgument("line one\nline two"), '^"line^ one\nline^ two^"');
  assert.equal(escapeWindowsCmdArgument("trail\\"), '^"trail\\\\^"');
});

test("Windows cmd spawn plan is verbatim cmd.exe argv, not Node shell:true concatenation", () => {
  const plan = windowsCmdSpawnPlan(
    "C:/Users/Jane Doe/npm/codex.cmd",
    ["fix this bug", '{"disableAllHooks":true}'],
    { comspec: String.raw`C:\Windows\System32\cmd.exe` },
  );
  assert.equal(plan.file, String.raw`C:\Windows\System32\cmd.exe`);
  assert.deepEqual(plan.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(
    plan.args[3],
    '"C:\\Users\\Jane^ Doe\\npm\\codex.cmd ^"fix^ this^ bug^" ^"{\\^"disableAllHooks\\^":true}^""',
  );
});

test("Windows cmd arguments are double escaped when a batch shim reinserts them", () => {
  assert.equal(escapeWindowsCmdArgument("a&b", true), '^^^"a^^^&b^^^"');
});

test("npm cmd-shim shape resolves its real JavaScript target", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-npm-shim-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "npm root with spaces");
  const target = path.join(root, "node_modules", "example-agent", "bin", "cli.js");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "// cli\n");
  const shim = path.join(root, "example agent.cmd");
  fs.writeFileSync(shim, npmCmdShim(String.raw`node_modules\example-agent\bin\cli.js`));

  assert.equal(resolveNodeCmdShimTarget(shim), target);

  fs.writeFileSync(shim, npmCmdShim(String.raw`node_modules\example-agent\bin\cli.js`).replace('"%_prog%"  "', '"%_prog%" "'));
  assert.equal(resolveNodeCmdShimTarget(shim), target, "one-space cmd-shim variants resolve too");
});

test("npm cmd-shim v9 and local relative targets resolve, while edited shims are rejected", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-npm-shim-v9-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const binDir = path.join(tmp, "node_modules", ".bin");
  const target = path.join(tmp, "node_modules", "pkg", "bin.js");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "// cli\n");
  const shim = path.join(binDir, "pkg.cmd");
  fs.writeFileSync(shim, npmCmdShim(String.raw`..\pkg\bin.js`, { version: 9 }).replaceAll("\r\n", "\n"));

  assert.equal(resolveNodeCmdShimTarget(shim), target);

  fs.writeFileSync(shim, `${npmCmdShim(String.raw`..\pkg\bin.js`, { version: 9 })}echo altered\r\n`);
  assert.equal(resolveNodeCmdShimTarget(shim), undefined, "a shim with any extra batch logic must not be bypassed");
});

test("npm cmd-shim is rejected when its target is missing", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-npm-shim-missing-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const shim = path.join(tmp, "missing.cmd");
  fs.writeFileSync(shim, npmCmdShim(String.raw`node_modules\missing\bin.js`));
  assert.equal(resolveNodeCmdShimTarget(shim), undefined);
});

test("killProcessTree uses taskkill tree mode on Windows and falls back to the child", () => {
  const calls = [];
  const child = {
    pid: 4321,
    kill(signal) {
      calls.push(["child", signal]);
      return true;
    },
  };
  assert.equal(
    killProcessTree(child, "SIGTERM", {
      platform: "win32",
      runTaskkill(pid) {
        calls.push(["taskkill", pid]);
      },
    }),
    true,
  );
  assert.deepEqual(calls, [["taskkill", 4321]]);

  calls.length = 0;
  assert.equal(
    killProcessTree(child, "SIGKILL", {
      platform: "win32",
      runTaskkill() {
        throw new Error("already exited");
      },
    }),
    true,
  );
  assert.deepEqual(calls, [["child", "SIGKILL"]]);
});

test("killProcessTree signals the negative pid process group on POSIX", () => {
  const calls = [];
  const child = { pid: 8765, kill: () => true };
  assert.equal(
    killProcessTree(child, "SIGTERM", {
      platform: "linux",
      killProcess(pid, signal) {
        calls.push([pid, signal]);
      },
    }),
    true,
  );
  assert.deepEqual(calls, [[-8765, "SIGTERM"]]);
});

test("POSIX bash commands choose bash itself, never the user's fish or nushell login shell", () => {
  assert.deepEqual(posixShellForCommand("export X=1", () => true), { file: "/bin/bash", args: ["-lc", "export X=1"] });
  assert.deepEqual(posixShellForCommand("echo hi", () => false), { file: "/bin/sh", args: ["-c", "echo hi"] });
});

test("GNOME manual proxy settings parse into standard proxy env vars", () => {
  assert.deepEqual(
    parseGsettingsProxy(`org.gnome.system.proxy mode 'manual'\norg.gnome.system.proxy use-same-proxy true\norg.gnome.system.proxy.http host 'proxy.local'\norg.gnome.system.proxy.http port 8080\norg.gnome.system.proxy.socks host 'socks.local'\norg.gnome.system.proxy.socks port 1080\norg.gnome.system.proxy ignore-hosts ['localhost', '127.0.0.0/8', '*.example.com']\n`),
    {
      NO_PROXY: "127.0.0.1,localhost,::1,127.0.0.0/8,.example.com",
      no_proxy: "127.0.0.1,localhost,::1,127.0.0.0/8,.example.com",
      HTTP_PROXY: "http://proxy.local:8080",
      http_proxy: "http://proxy.local:8080",
      HTTPS_PROXY: "http://proxy.local:8080",
      https_proxy: "http://proxy.local:8080",
      ALL_PROXY: "socks5://socks.local:1080",
      all_proxy: "socks5://socks.local:1080",
    },
  );
  assert.deepEqual(parseGsettingsProxy("org.gnome.system.proxy mode 'none'\n"), {});
});

test("KDE kioslaverc manual proxy settings parse, including the legacy space before the port", () => {
  assert.deepEqual(
    parseKdeProxyConfig(`[Proxy Settings]\nProxyType=1\nhttpProxy=http://proxy.local 8080\nsocksProxy=socks.local 1080\nNoProxyFor=example.com,localhost\n`),
    {
      NO_PROXY: "127.0.0.1,localhost,::1,example.com",
      no_proxy: "127.0.0.1,localhost,::1,example.com",
      HTTP_PROXY: "http://proxy.local:8080",
      http_proxy: "http://proxy.local:8080",
      ALL_PROXY: "socks5://socks.local:1080",
      all_proxy: "socks5://socks.local:1080",
    },
  );
  assert.deepEqual(parseKdeProxyConfig("[Proxy Settings]\nProxyType=0\nhttpProxy=http://proxy.local 8080\n"), {});
});


test("Windows environment lookup and PATH writes are case-insensitive with one surviving spelling", () => {
  const env = { Path: String.raw`C:\Windows\System32;C:\Users\Jane\AppData\Roaming\npm`, PATHEXT: ".COM;.EXE;.CMD" };
  assert.equal(environmentVariable(env, "PATH"), env.Path);
  assert.equal(environmentVariable(env, "pathext"), ".COM;.EXE;.CMD");

  setEnvironmentPath(env, String.raw`C:\Windows\System32;C:\Program Files\nodejs`, true);
  assert.equal(env.Path, undefined);
  assert.equal(env.PATH, String.raw`C:\Windows\System32;C:\Program Files\nodejs`);
  assert.equal(Object.keys(env).filter((key) => key.toUpperCase() === "PATH").length, 1);
});

test("Windows executable lookup honors PATHEXT order and casing before built-in fallbacks", () => {
  assert.deepEqual(windowsExtensions({ PATHEXT: ".CMD;.EXE;.BAT" }), [".cmd", ".exe", ".bat", ".ps1", ""]);
  assert.deepEqual(windowsExtensions({ pathext: ".EXE;.cmd" }), [".exe", ".cmd", ".bat", ".ps1", ""]);
  assert.deepEqual(windowsExtensions({}), [".exe", ".cmd", ".bat", ".ps1", ""]);
});

test("Windows bare npm CLI names resolve their cmd shim before npm's extensionless POSIX shim", () => {
  const extensions = windowsExtensions({ PATHEXT: ".COM;.EXE;.BAT;.CMD" });
  assert.ok(extensions.indexOf(".cmd") !== -1, "cmd shims are candidates");
  assert.ok(extensions.indexOf(".cmd") < extensions.indexOf(""), "pi.cmd wins over npm's extensionless pi shell script");
});

test("Windows registry Path output parses and expands machine and user entries", () => {
  const output = String.raw`
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Session Manager\Environment
    Path    REG_EXPAND_SZ    C:\Windows\System32;%USERPROFILE%\bin;C:\Program Files\nodejs\
`;
  assert.equal(parseWindowsRegistryPath(output), "C:\\Windows\\System32;%USERPROFILE%\\bin;C:\\Program Files\\nodejs\\");
  assert.deepEqual(
    windowsPathEntries(parseWindowsRegistryPath(output), { USERPROFILE: String.raw`C:\Users\Jane` }),
    [String.raw`C:\Windows\System32`, String.raw`C:\Users\Jane\bin`, "C:\\Program Files\\nodejs\\"],
  );
  assert.equal(expandWindowsEnvVars(String.raw`%APPDATA%\npm;%UNKNOWN%\x`, { APPDATA: String.raw`C:\Users\Jane\AppData\Roaming` }), String.raw`C:\Users\Jane\AppData\Roaming\npm;%UNKNOWN%\x`);
  assert.equal(expandWindowsEnvVars("%programfiles%\\nodejs", { ProgramFiles: String.raw`C:\Program Files` }), String.raw`C:\Program Files\nodejs`);
});

test("Windows versioned directories sort semver installs newest first and apply layout suffixes", () => {
  const root = String.raw`C:\Users\Jane\AppData\Roaming\fnm\node-versions`;
  const dirs = new Set([
    String.raw`C:\Users\Jane\AppData\Roaming\fnm\node-versions\v22.10.0\installation`,
    String.raw`C:\Users\Jane\AppData\Roaming\fnm\node-versions\v22.20.0\installation`,
  ]);
  assert.deepEqual(
    windowsVersionedDirs(root, {
      suffix: "installation",
      exists: (dir) => dir === root || dirs.has(dir),
      readdir: (dir) => {
        assert.equal(dir, root);
        return ["v22.10.0", "v22.20.0", "not-node"];
      },
    }),
    [
      String.raw`C:\Users\Jane\AppData\Roaming\fnm\node-versions\v22.20.0\installation`,
      String.raw`C:\Users\Jane\AppData\Roaming\fnm\node-versions\v22.10.0\installation`,
    ],
  );
});

test("Windows PATH extras scan nvm/fnm/volta/scoop/mise/npm/Git only when present and dedupe case-insensitively", () => {
  const home = String.raw`C:\Users\Jane`;
  const env = {
    APPDATA: String.raw`C:\Users\Jane\AppData\Roaming`,
    LOCALAPPDATA: String.raw`C:\Users\Jane\AppData\Local`,
    ProgramFiles: String.raw`C:\Program Files`,
    "ProgramFiles(x86)": String.raw`C:\Program Files (x86)`,
    NVM_SYMLINK: String.raw`C:\nvm4w\nodejs`,
  };
  const present = new Set([
    String.raw`C:\nvm4w\nodejs`,
    String.raw`C:\Users\Jane\AppData\Roaming\nvm`,
    String.raw`C:\Users\Jane\AppData\Roaming\nvm\v22.20.0`,
    String.raw`C:\Users\Jane\AppData\Local\fnm_multishells`,
    String.raw`C:\Users\Jane\AppData\Local\fnm_multishells\1234_999`,
    String.raw`C:\Users\Jane\AppData\Local\Volta\bin`,
    String.raw`C:\Users\Jane\AppData\Local\mise\shims`,
    String.raw`C:\Users\Jane\scoop\shims`,
    String.raw`C:\Users\Jane\scoop\apps`,
    String.raw`C:\Users\Jane\scoop\apps\nodejs\current`,
    String.raw`C:\Users\Jane\AppData\Roaming\npm`,
    String.raw`C:\Program Files\nodejs`,
    String.raw`C:\Program Files\Git\cmd`,
  ].map((dir) => dir.toLowerCase()));
  const readdir = (dir) => {
    if (dir === String.raw`C:\Users\Jane\AppData\Roaming\nvm`) return ["v22.20.0"];
    if (dir === String.raw`C:\Users\Jane\AppData\Local\fnm_multishells`) return ["1234_999"];
    if (dir === String.raw`C:\Users\Jane\scoop\apps`) return ["nodejs"];
    throw new Error(`unexpected readdir ${dir}`);
  };
  const dirs = windowsPathExtras({ env, home, exists: (dir) => present.has(dir.toLowerCase()), readdir });
  const has = (dir) => dirs.map((entry) => entry.toLowerCase()).includes(dir.toLowerCase());
  for (const dir of [
    String.raw`C:\nvm4w\nodejs`,
    String.raw`C:\Users\Jane\AppData\Roaming\nvm\v22.20.0`,
    String.raw`C:\Users\Jane\AppData\Local\fnm_multishells\1234_999`,
    String.raw`C:\Users\Jane\AppData\Local\Volta\bin`,
    String.raw`C:\Users\Jane\AppData\Local\mise\shims`,
    String.raw`C:\Users\Jane\scoop\shims`,
    String.raw`C:\Users\Jane\scoop\apps\nodejs\current`,
    String.raw`C:\Users\Jane\AppData\Roaming\npm`,
    String.raw`C:\Program Files\nodejs`,
    String.raw`C:\Program Files\Git\cmd`,
  ]) assert.ok(has(dir), `missing ${dir}`);
  assert.ok(!has(String.raw`C:\Users\Jane\.bun\bin`), "absent directories are not added");
  assert.equal(new Set(dirs.map((dir) => dir.toLowerCase())).size, dirs.length);
  assert.ok(dirs.findIndex((dir) => dir.toLowerCase().endsWith(String.raw`\nvm\v22.20.0`)) < dirs.findIndex((dir) => dir === String.raw`C:\Program Files\nodejs`));
});

// ── The login PATH: read once by the session owner, handed to its helpers ────

const ENV_PATHS_URL = new URL("./env-paths.mjs", import.meta.url).href;

/** A stand-in login shell: counts its runs and prints the PATH a file holds. */
function fakeLoginShell(t, { sleep = 0 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-login-path-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const shell = path.join(root, "fake-shell");
  const log = path.join(root, "runs.log");
  const pathFile = path.join(root, "login-path");
  fs.writeFileSync(log, "");
  fs.writeFileSync(
    shell,
    `#!/bin/sh\necho run >> "${log}"\n${sleep ? `sleep ${sleep}\n` : ""}echo __PIPI_LOGIN_PATH_BEGIN__\ncat "${pathFile}"\necho __PIPI_LOGIN_PATH_END__\n`,
    { mode: 0o755 },
  );
  const bin = (name, file = "tool") => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), "#!/bin/sh\n", { mode: 0o755 });
    return dir;
  };
  return {
    root,
    home,
    bin,
    setPath: (...dirs) => fs.writeFileSync(pathFile, `${dirs.join(path.delimiter)}\n`),
    runs: () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length,
    /** Runs `script` (an ES module body; `m` is env-paths) in a fresh process and returns what it prints as JSON. */
    run(script, env = {}) {
      const out = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(ENV_PATHS_URL)});\n${script}`], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell, ...env },
      });
      assert.equal(out.status, 0, out.stderr);
      return JSON.parse(out.stdout);
    },
  };
}

const posixOnly = { skip: process.platform === "win32" };

test("a process handed the login PATH resolves and builds child environments without running the login shell", posixOnly, (t) => {
  const fake = fakeLoginShell(t);
  const handed = fake.bin("handed");
  fake.setPath(handed);
  const out = fake.run(
    `const env = m.childEnv();
     console.log(JSON.stringify({ tool: m.resolveBinary("tool"), path: env.PATH, leaked: Object.keys(env).filter((k) => k.startsWith("PIPI_")), own: Object.keys(process.env).filter((k) => k.startsWith("PIPI_")) }));`,
    { PIPI_LOGIN_PATH: handed, PIPI_SYSTEM_PROXY: JSON.stringify({ at: Date.now(), proxy: {} }) },
  );
  assert.equal(out.tool, path.join(handed, "tool"));
  assert.equal(out.path.split(path.delimiter)[0], handed);
  assert.deepEqual(out.leaked, [], "the handoff never reaches a child's environment");
  assert.deepEqual(out.own, []);
  assert.equal(fake.runs(), 0);
});

test("a lookup that misses on the handed login PATH reads it here once, and finds what was added since", posixOnly, (t) => {
  const fake = fakeLoginShell(t);
  const handed = fake.bin("handed");
  const added = fake.bin("added", "newtool");
  fake.setPath(handed, added);
  const out = fake.run(
    `console.log(JSON.stringify({ found: m.resolveBinary("newtool"), again: m.resolveBinary("newtool"), missing: m.resolveBinary("no-such-tool-anywhere") ?? null, path: m.expandedPathEnv() }));`,
    { PIPI_LOGIN_PATH: handed },
  );
  assert.equal(out.found, path.join(added, "newtool"));
  assert.equal(out.again, out.found);
  assert.equal(out.missing, null);
  assert.ok(out.path.split(path.delimiter).includes(added));
  assert.equal(fake.runs(), 1);
});

test("a process handed nothing reads the login PATH itself, once", posixOnly, (t) => {
  const fake = fakeLoginShell(t);
  const dir = fake.bin("own");
  fake.setPath(dir);
  const out = fake.run(`console.log(JSON.stringify({ tool: m.resolveBinary("tool"), again: m.resolveBinary("tool"), handoff: m.sidecarHandoffEnv() }));`);
  assert.equal(out.tool, path.join(dir, "tool"));
  assert.equal(out.handoff.PIPI_LOGIN_PATH, dir);
  assert.equal(fake.runs(), 1);
});

test("freshLoginShellPath reads off the event loop, answers from memory after, and reads again when an rc file changes", posixOnly, (t) => {
  const fake = fakeLoginShell(t, { sleep: 0.3 });
  const first = fake.bin("first");
  const second = fake.bin("second", "later");
  fake.setPath(first);
  const out = fake.run(
    `import fs from "node:fs";
     let ticks = 0;
     const timer = setInterval(() => ticks++, 5);
     await m.freshLoginShellPath();
     clearInterval(timer);
     const tool = m.resolveBinary("tool");
     const started = performance.now();
     await m.freshLoginShellPath();
     const cached = performance.now() - started;
     const runsCached = fs.readFileSync(process.env.RUNS, "utf8").split("\\n").filter(Boolean).length;
     fs.writeFileSync(process.env.PATH_FILE, process.env.NEXT_PATH + "\\n");
     fs.writeFileSync(process.env.HOME + "/.zshrc", "export PATH=later:$PATH\\n");
     await m.freshLoginShellPath();
     console.log(JSON.stringify({ ticks, tool, cached, runsCached, later: m.resolveBinary("later"), handoff: m.sidecarHandoffEnv().PIPI_LOGIN_PATH }));`,
    { RUNS: path.join(fake.root, "runs.log"), PATH_FILE: path.join(fake.root, "login-path"), NEXT_PATH: [first, second].join(path.delimiter) },
  );
  assert.ok(out.ticks >= 10, `the event loop kept turning during the read (${out.ticks} ticks)`);
  assert.equal(out.tool, path.join(first, "tool"));
  assert.ok(out.cached < 50, `a read that is current answers at once (${out.cached}ms)`);
  assert.equal(out.runsCached, 1);
  assert.equal(out.later, path.join(second, "later"));
  assert.equal(out.handoff, [first, second].join(path.delimiter));
  assert.equal(fake.runs(), 2);
});

test("the persisted login PATH cache expires and follows SHELL and ZDOTDIR", posixOnly, (t) => {
  const fake = fakeLoginShell(t);
  const agentDir = path.join(fake.root, "agent");
  const env = { PIPI_HOME: path.join(fake.root, "pipi"), PI_CODING_AGENT_DIR: agentDir };
  const cache = path.join(env.PIPI_HOME, "pipi-path-cache.json");
  const dir = fake.bin("one");
  fake.setPath(dir);
  const script = `console.log(JSON.stringify({ path: m.expandedPathEnv() }));`;

  fake.run(script, env);
  assert.equal(fake.runs(), 1, "the first read runs the login shell");
  assert.ok(fs.existsSync(cache), "the read is persisted for the next process");
  assert.equal(fs.existsSync(agentDir), false);
  fake.run(script, env);
  assert.equal(fake.runs(), 1, "an unchanged rc file and a fresh cache answer without a shell");

  // A day later the cache is a guess again: an nvm/mise default may have moved
  // without a single rc file changing.
  const saved = JSON.parse(fs.readFileSync(cache, "utf8"));
  fs.writeFileSync(cache, JSON.stringify({ ...saved, updatedAt: Date.now() - 25 * 60 * 60 * 1000 }));
  fake.run(script, env);
  assert.equal(fake.runs(), 2, "an expired cache is read again");

  // The signature names what is read, so switching shells never reuses another's PATH.
  const secondShell = path.join(fake.root, "fake-shell-2");
  fs.copyFileSync(path.join(fake.root, "fake-shell"), secondShell);
  fs.chmodSync(secondShell, 0o755);
  fake.run(script, { ...env, SHELL: secondShell });
  assert.equal(fake.runs(), 3, "another SHELL reads its own login PATH");
  fake.run(script, { ...env, SHELL: secondShell });
  assert.equal(fake.runs(), 3, "the same SHELL still hits the cache");

  // Two dotfile roots with identical (empty) contents are still different reads.
  const zdot1 = path.join(fake.root, "zdot-1");
  const zdot2 = path.join(fake.root, "zdot-2");
  fs.mkdirSync(zdot1);
  fs.mkdirSync(zdot2);
  fake.run(script, { ...env, SHELL: secondShell, ZDOTDIR: zdot1 });
  assert.equal(fake.runs(), 4);
  fake.run(script, { ...env, SHELL: secondShell, ZDOTDIR: zdot1 });
  assert.equal(fake.runs(), 4);
  fake.run(script, { ...env, SHELL: secondShell, ZDOTDIR: zdot2 });
  assert.equal(fake.runs(), 5, "another ZDOTDIR reads its own rc files");
});
