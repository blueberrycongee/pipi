import fs from "fs/promises";
import os from "os";
import { expect, test } from "nsh/test";
import { BUILTIN_AGENTS } from "../agents/catalog";
import manifest from "../nsh.json";
import { AGENT_LOGO_IDS } from "../ui/AgentLogo";
import { PROVIDERS } from "./providers";
import {
  COPY_RUNTIME_SCRIPT,
  DIRECT_NODE_COMMANDS,
  daemonNeedsSessionEnsure,
  fileUrlToLocalPath,
  isAppTranslocated,
  SIDECAR_ASSETS,
  SidecarError,
  materializeSidecarFiles,
  parseMacosLoginSessionProbe,
  preferredNodeLauncher,
  runtimeLeafName,
  runtimeTargetForPlatform,
  stagedRuntimeCandidates,
  validRuntimeTree,
  windowsPowerShellArgv,
  sidecarMaterialKey,
  startError,
} from "./sidecar";

// What nsh rejects a launch with, as its macOS host says it (nsh 0.5): the same
// `code` for a command the manifest does not grant and for a folder outside it.
const denied = (permission: string, resource: string, message: string) =>
  Object.assign(new Error(message), { code: "ERR_ACCESS_DENIED", permission, resource });

test("every command started by name is one nsh.json grants", () => {
  const granted: string[] = manifest.capabilities.process.execute;
  for (const command of DIRECT_NODE_COMMANDS) expect(granted).toContain(command);
  // The host shell starts a Node found by its path, and looks for the system-wide ones.
  expect(granted).toContain("sh");
  expect(granted).toContain("cmd");
  // Helpers reach these by bare name too: lookups, dialogs, launchers, permissions.
  for (const helper of ["where", "osascript", "powershell", "pwsh", "zenity", "kdialog", "chmod", "git", "npx", "uvx", "uv", "bun"]) {
    expect(granted).toContain(helper);
  }
  // Every built-in agent's primary binary and fallback binaries must be granted.
  expect(BUILTIN_AGENTS).toHaveLength(29);
  for (const agent of BUILTIN_AGENTS) {
    expect(granted).toContain(agent.binary);
    for (const alt of agent.fallbackBinaries ?? []) expect(granted).toContain(alt);
  }
});

test("every built-in coding agent ships a dedicated brand mark", () => {
  for (const agent of BUILTIN_AGENTS) {
    expect(AGENT_LOGO_IDS).toContain(agent.id);
  }
});

test("a variable an agent or provider reads is one nsh.json passes on", () => {
  const env: string[] = manifest.capabilities.process.env;
  for (const agent of BUILTIN_AGENTS) {
    if (agent.envVar) expect(env).toContain(agent.envVar);
  }
  for (const provider of PROVIDERS) {
    expect(env).toContain(provider.env);
  }
  for (const extra of [
    "CODEX_HOME",
    "CODEX_API_KEY",
    "KIMI_CODE_HOME",
    "KIMI_SHELL_PATH",
    "CLINE_DIR",
    "CLINE_DATA_DIR",
    "MUSE_EXPERIMENTAL_ACP",
    "PI_CONFIG_DIR",
    "VIBE_HOME",
    "AUGMENT_API_TOKEN",
    "AUGMENT_DISABLE_AUTO_UPDATE",
    "JUNIE_HOME",
    "KILOCODE_API_KEY",
  ]) {
    expect(env).toContain(extra);
  }
});

test("a folder outside the home directory is said as the folder", () => {
  const error = startError(denied("fs", "/usr", "cwd `/usr`: filesystem write is not granted by capabilities.fs"), "Pi");
  expect(error instanceof SidecarError).toBe(true);
  expect(error.message).toBe("This folder is outside what pipi may open");
  expect(error.hint).toBe("pipi can work in folders under your home directory.");
});

test("a command the manifest does not grant is not blamed on the folder", () => {
  const refusal = "`/opt/homebrew/bin/node` is not granted by capabilities.process.execute";
  const error = startError(denied("process", "/opt/homebrew/bin/node", refusal), "Pi");
  expect(error.message).toBe("Pi could not start");
  expect(error.hint).toBe(refusal);
});

test("any other failure names the agent, and a reason already put in words passes through", () => {
  const error = startError(Object.assign(new Error("spawn failed"), { code: "EACCES" }), "claude");
  expect(error.message).toBe("claude could not start");
  expect(error.hint).toBe("spawn failed");
  const said = new SidecarError("Node.js was not found", "pipi requires Node.js 22.19 or newer installed on this machine.");
  expect(startError(said, "Pi")).toBe(said);
});

const ascii = (text: string) => new Uint8Array(Array.from(text, (ch) => ch.charCodeAt(0)));
const tmpdir = (name: string) => `${os.homedir().replace(/[\\/]+$/, "")}/.pipi-sidecar-${name}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

async function removeTree(path: string) {
  const stat = await fs.stat(path).catch(() => undefined);
  if (!stat) return;
  if (!stat.isDirectory()) {
    await fs.unlink(path).catch(() => undefined);
    return;
  }
  for (const name of await fs.readdir(path).catch(() => [] as string[])) await removeTree(`${path}/${name}`);
  await fs.rmdir(path).catch(() => undefined);
}

test("materialized sidecar trees are content-keyed, complete, reusable and race-safe", async () => {
  const dataDir = tmpdir("materialize");
  try {
    const files = [
      { name: "one.mjs", bytes: ascii("one") },
      { name: "two.mjs", bytes: ascii("two") },
    ];
    const key = sidecarMaterialKey("0.2.39", 24, files);
    expect(key).not.toBe(sidecarMaterialKey("0.2.39", 24, [{ ...files[0], bytes: ascii("changed") }, files[1]]));
    const [first, second] = await Promise.all([
      materializeSidecarFiles(dataDir, key, files),
      materializeSidecarFiles(dataDir, key, files),
    ]);
    expect(second).toBe(first);
    expect(first).toBe(`${dataDir}/sidecar/ota-${key}`);
    expect(await fs.readFile(`${first}/one.mjs`, "utf8")).toBe("one");
    expect(await fs.readFile(`${first}/.complete`, "utf8")).toBe(`${key}\n`);
    const names = await fs.readdir(`${dataDir}/sidecar`);
    expect(names.filter((name) => name.startsWith(".ota-"))).toEqual([]);
  } finally {
    await removeTree(dataDir);
  }
});

test("cache cleanup never removes the sidecar tree the live daemon is executing", async () => {
  const dataDir = tmpdir("cleanup");
  try {
    const live = `${dataDir}/sidecar/ota-live`;
    await fs.mkdir(live, { recursive: true });
    await fs.writeFile(`${live}/one.mjs`, "live");
    await fs.mkdir(`${dataDir}/daemon`, { recursive: true });
    await fs.writeFile(`${dataDir}/daemon/daemon.json`, JSON.stringify({ sidecarDir: live }));
    for (let index = 0; index < 10; index += 1) await fs.mkdir(`${dataDir}/sidecar/ota-old-${index}`, { recursive: true });
    const files = [{ name: "one.mjs", bytes: ascii("new") }];
    await materializeSidecarFiles(dataDir, sidecarMaterialKey("0.2.40", 25, files), files);
    expect(await fs.exists(`${live}/one.mjs`)).toBe(true);
  } finally {
    await removeTree(dataDir);
  }
});

test("the sidecar asset manifest maps each helper to its own bundled asset URL", () => {
  for (const [name, url] of Object.entries(SIDECAR_ASSETS)) expect(url).toBe(`asset:/sidecar/${name}`);
  for (const name of [
    "daemon-link.mjs",
    "daemon-client.mjs",
    "macos-session.mjs",
    "pipi-daemon.mjs",
    "external-agent.mjs",
    "launch-pi.mjs",
    "message-edits.mjs",
    "env-paths.mjs",
    "pipi-orchestrator-extension.mjs",
    "pipi-mcp-stdio.mjs",
    "worktree.mjs",
  ]) {
    expect(Object.keys(SIDECAR_ASSETS)).toContain(name);
  }
});

test("embedded Node runtime target and versioned data-directory leaf names are stable", () => {
  expect(runtimeTargetForPlatform("macos", "aarch64")).toBe("darwin-arm64");
  expect(runtimeTargetForPlatform("macos", "x86_64")).toBe("darwin-x64");
  expect(runtimeTargetForPlatform("windows", "x86_64")).toBe("win-x64");
  expect(runtimeTargetForPlatform("linux", "x86_64")).toBe("linux-x64");
  expect(runtimeTargetForPlatform("linux", "aarch64")).toBe(undefined);
  expect(runtimeLeafName({ version: "22.23.5", target: "darwin-arm64" })).toBe("node-v22.23.5-darwin-arm64");
  expect(runtimeLeafName({ version: "22.23.5", target: "darwin-x64" })).toBe("node-v22.23.5-darwin-x64");
  expect(runtimeLeafName({ version: "v22.23.5", target: "win-x64" })).toBe("node-v22.23.5-win-x64");
});


test("Windows full-install runtime layout is found exactly where the installer places it", async () => {
  const dataDir = tmpdir("windows-install");
  try {
    const resourceDir = `${dataDir}/Program Files/pipi/nsh`;
    const runtime = `${resourceDir}/runtime`;
    await fs.mkdir(runtime, { recursive: true });
    // Freshly written files on POSIX have no executable bit, just as a Windows
    // node.exe carries no POSIX mode; accepting it is explicitly Windows-only.
    const binary = `${runtime}/node.exe`;
    await fs.writeFile(binary, "not a real windows binary");
    const size = (await fs.stat(binary)).size;
    await fs.writeFile(
      `${runtime}/node-runtime.json`,
      JSON.stringify({ version: "22.23.5", target: "win-x64", file: "node.exe", size }),
    );

    expect(stagedRuntimeCandidates(resourceDir, "win-x64")[0]).toBe(`${resourceDir}/runtime`);
    const tree = await validRuntimeTree(runtime, "win-x64", { windows: true });
    expect(tree?.binary).toBe(binary);
    expect(await validRuntimeTree(runtime, "win-x64", { windows: false })).toBe(undefined);
  } finally {
    await removeTree(dataDir);
  }
});

test("Windows runtime candidate spellings keep installer backslashes usable", () => {
  const candidates = stagedRuntimeCandidates(String.raw`C:\Program Files\pipi\nsh`, "win-x64");
  expect(candidates[0]).toBe(String.raw`C:\Program Files\pipi\nsh/runtime`);
  expect(candidates[0].replaceAll("/", "\\")).toBe(String.raw`C:\Program Files\pipi\nsh\runtime`);
});




test("file URLs decode Windows drive, Unicode, malformed escapes and UNC paths", () => {
  const appDirAt = (moduleUrl: string, platform: string) => fileUrlToLocalPath(new URL("..", moduleUrl), platform);
  expect(appDirAt("file:///C:/Program%20Files/pipi/nsh/pi/sidecar.ts", "windows")).toBe(String.raw`C:\Program Files\pipi\nsh`);
  expect(appDirAt("file:///C:/Users/%E5%BC%A0%E4%B8%89/AppData/Local/Programs/pipi/nsh/pi/sidecar.ts", "windows")).toBe(
    String.raw`C:\Users\张三\AppData\Local\Programs\pipi\nsh`,
  );
  expect(fileUrlToLocalPath("file:///C:/a+b/%25/(x)/%ZZ", "windows")).toBe(String.raw`C:\a+b\%\(x)\%ZZ`);
  expect(fileUrlToLocalPath("file://server/share/Program%20Files/pipi/", "windows")).toBe(String.raw`\\server\share\Program Files\pipi`);
  expect(fileUrlToLocalPath("file:///Applications/pipi%20%E4%B8%AD/nsh/", "macos")).toBe("/Applications/pipi 中/nsh");
});

const base64Bytes = (text: string) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of text.replace(/=+$/, "")) {
    value = (value << 6) | alphabet.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  return bytes;
};

const utf16LeText = (base64: string) => {
  const bytes = base64Bytes(base64);
  let out = "";
  for (let index = 0; index + 1 < bytes.length; index += 2) out += String.fromCharCode(bytes[index] | (bytes[index + 1] << 8));
  return out;
};

test("PowerShell encoded commands round-trip Chinese, spaces, apostrophes, dollars and parentheses", () => {
  const executable = String.raw`C:\Program Files\pipi\runtime\node.exe`;
  const scriptArg = 'console.log("张 三")';
  const dataPath = String.raw`C:\Users\张 三's PC\AppData\Roaming\dev.pipi.app\runtime`;
  const payload = JSON.stringify({ dir: dataPath, dollar: "$HOME", paren: "(x)" });
  const argv = windowsPowerShellArgv(executable, ["-e", scriptArg, payload]);
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  expect(utf16LeText(argv[5])).toBe(`& ${[executable, "-e", scriptArg, payload].map(quote).join(" ")}\nexit $LASTEXITCODE`);
});

test("the Windows absolute-node launcher is encoded PowerShell, not nested cmd quoting", () => {
  const executable = String.raw`C:\Program Files\pipi\runtime\node.exe`;
  const argv = windowsPowerShellArgv(executable, ["-e", 'console.log("a b")', String.raw`C:\Users\Jane O'Neil\x`]);
  expect(argv.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  expect(argv[5]).toBe(
    "JgAgACcAQwA6AFwAUAByAG8AZwByAGEAbQAgAEYAaQBsAGUAcwBcAHAAaQBwAGkAXAByAHUAbgB0AGkAbQBlAFwAbgBvAGQAZQAuAGUAeABlACcAIAAnAC0AZQAnACAAJwBjAG8AbgBzAG8AbABlAC4AbABvAGcAKAAiAGEAIABiACIAKQAnACAAJwBDADoAXABVAHMAZQByAHMAXABKAGEAbgBlACAATwAnACcATgBlAGkAbABcAHgAJwAKAGUAeABpAHQAIAAkAEwAQQBTAFQARQBYAEkAVABDAE8ARABFAA==",
  );
});

test("the embedded runtime launcher outranks a remembered user/system Node", () => {
  const cached = { kind: "shell" as const, path: "/usr/local/bin/node" };
  expect(preferredNodeLauncher({ bundled: "/data/runtime/node-v22.23.5-darwin-arm64/node", cached })).toEqual({
    kind: "shell",
    path: "/data/runtime/node-v22.23.5-darwin-arm64/node",
  });
  expect(preferredNodeLauncher({ cached })).toEqual(cached);
  expect(preferredNodeLauncher({})).toBe(undefined);
});

test("openUrl manifest schemes include https and tailscale for zero-relay mobile launch", () => {
  const schemes: string[] = manifest.capabilities.openUrl.schemes;
  expect(schemes).toContain("https");
  expect(schemes).toContain("tailscale");
  expect(manifest.ios.infoPlist.LSApplicationQueriesSchemes).toContain("tailscale");
});

test("the runtime copy helper remains one valid node -e script", () => {
  expect(COPY_RUNTIME_SCRIPT).not.toContain("\n");
  expect(COPY_RUNTIME_SCRIPT).toContain("'\\n'");
});

test("macOS login session probe parses Aqua audit session IDs and skips non-Aqua sessions", () => {
  const aquaProbe = "Aqua\n---\npid/500 = {\n\tsecurity context = {\n\t\tuid = 501\n\t\tasid = 100021\n\t}\n}\n";
  const backgroundProbe = "Background\n---\npid/500 = {\n\tsecurity context = {\n\t\tuid = 501\n\t\tasid = 100053\n\t}\n}\n";
  const strayAsidProbe = "Aqua\n---\npid/500 = {\n\tasid = 999999\n\tsecurity context = {\n\t\tuid = 501\n\t}\n}\n";
  expect(parseMacosLoginSessionProbe(aquaProbe)).toBe("aqua:100021");
  expect(parseMacosLoginSessionProbe(backgroundProbe)).toBe(undefined);
  expect(parseMacosLoginSessionProbe(strayAsidProbe)).toBe(undefined);
  expect(daemonNeedsSessionEnsure({ loginSessionId: "aqua:100021" }, "aqua:100021")).toBe(false);
  expect(daemonNeedsSessionEnsure({ loginSessionId: "aqua:100021" }, "aqua:100042")).toBe(true);
  expect(daemonNeedsSessionEnsure({}, "aqua:100042")).toBe(true);
  expect(daemonNeedsSessionEnsure({ loginSessionId: "aqua:100021" }, undefined)).toBe(false);
});

test("macOS App Translocation detection matches only real AppTranslocation mounts on macOS", () => {
  const translocated = "/private/var/folders/12/34/T/AppTranslocation/ABCD-1234/d/pipi.app/Contents/Resources/nsh";
  const varTranslocated = "/var/folders/12/34/T/AppTranslocation/ABCD-1234/d/pipi.app";
  expect(isAppTranslocated(translocated, "macos")).toBe(true);
  expect(isAppTranslocated(varTranslocated, "macos")).toBe(true);
  expect(isAppTranslocated(translocated, "darwin")).toBe(true);
  expect(isAppTranslocated("/Applications/pipi.app/Contents/Resources/nsh", "macos")).toBe(false);
  expect(isAppTranslocated("/Users/pip/MyAppTranslocation/pipi.app/Contents/Resources/nsh", "macos")).toBe(false);
  expect(isAppTranslocated("/Users/pip/work/AppTranslocation/pipi", "macos")).toBe(false);
  expect(isAppTranslocated("/Users/pip/AppTranslocation/pipi.app/Contents/Resources/nsh", "macos")).toBe(false);
  expect(isAppTranslocated(undefined, "macos")).toBe(false);
  expect(isAppTranslocated("", "macos")).toBe(false);
  expect(isAppTranslocated(translocated, "windows")).toBe(false);
  expect(isAppTranslocated(translocated, "linux")).toBe(false);
  expect(isAppTranslocated(translocated, "ios")).toBe(false);
  expect(isAppTranslocated(translocated, "android")).toBe(false);
});
