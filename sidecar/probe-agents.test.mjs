import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

// The probe's install snippets are the ones its own platform can paste: POSIX
// shell spellings elsewhere, native PowerShell spellings on Windows.
//
//   node --test sidecar/probe-agents.test.mjs

const execFileAsync = promisify(execFile);
const probeUrl = new URL("./probe-agents.mjs", import.meta.url).href;
const builtinIds = [
  "pi", "claude", "codex", "devin", "cursor", "opencode", "gemini", "copilot", "grok",
  "goose", "kimi", "qwen", "minimax", "qoder", "dsh", "antigravity", "hermes", "kiro", "droid", "amp",
];
// Missing override paths keep the probe off the host's real CLI installs: the
// test reads only the catalog metadata, never however this machine is set up.
const probeInput = JSON.stringify({
  overrides: Object.fromEntries(builtinIds.map((id) => [id, { binaryPath: "/pipi-probe-test/definitely-missing" }])),
});

async function probeAs(platform, { input = probeInput, env = {} } = {}) {
  const script = `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} }); process.argv[2] = ${JSON.stringify(input)}; await import(${JSON.stringify(probeUrl)});`;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-probe-test-"));
  try {
    const { stdout } = await execFileAsync(process.execPath, ["-e", script], {
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...env },
    });
    return JSON.parse(stdout);
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
}

test("probe reports native PowerShell install commands on Windows", async () => {
  const rows = await probeAs("win32");
  const byId = new Map(rows.map((row) => [row.id, row]));

  assert.equal(byId.get("devin")?.installCommand, "irm https://static.devin.ai/cli/setup.ps1 | iex");
  assert.equal(byId.get("cursor")?.installCommand, "irm 'https://cursor.com/install?win32=true' | iex");
  assert.equal(byId.get("droid")?.installCommand, "irm https://app.factory.ai/cli/windows | iex");
  assert.equal(byId.get("qoder")?.installCommand, "irm https://qoder.com/install.ps1 | iex");
  assert.equal(byId.get("kimi")?.installCommand, "irm https://code.kimi.com/kimi-code/install.ps1 | iex");
  assert.equal(
    byId.get("goose")?.installCommand,
    'Invoke-WebRequest -Uri "https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1" -OutFile "download_cli.ps1"; .\\download_cli.ps1',
  );
  assert.equal(byId.get("claude")?.installCommand, "npm install -g @anthropic-ai/claude-code");
  assert.equal(byId.get("minimax")?.installCommand, "npm install -g @minimax-ai/code");
});

test("probe keeps POSIX shell install commands off Windows", async () => {
  const rows = await probeAs("linux");
  const byId = new Map(rows.map((row) => [row.id, row]));

  assert.equal(byId.get("devin")?.installCommand, "curl -fsSL https://cli.devin.ai/install.sh | sh");
  assert.equal(byId.get("cursor")?.installCommand, "curl https://cursor.com/install -fsS | bash");
  assert.equal(byId.get("droid")?.installCommand, "curl -fsSL https://app.factory.ai/cli | sh");
  assert.equal(byId.get("qoder")?.installCommand, "curl -fsSL https://qoder.com/install | bash");
  assert.equal(byId.get("kimi")?.installCommand, "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash");
  assert.equal(byId.get("goose")?.installCommand, "brew install block-goose-cli");
  assert.equal(byId.get("minimax")?.installCommand, "npm install -g @minimax-ai/code");
});

test("probe recognizes Kimi Code, its resume support, and new and legacy auth homes", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-kimi-code-probe-"));
  try {
    const binDir = path.join(home, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const kimiBin = path.join(binDir, "kimi");
    fs.writeFileSync(kimiBin, `#!/bin/sh\necho kimi-code-test-version\n`, { mode: 0o755 });
    const input = JSON.stringify({
      overrides: Object.fromEntries(builtinIds.filter((id) => id !== "kimi").map((id) => [id, { binaryPath: "/pipi-probe-test/definitely-missing" }])),
    });
    const env = { PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: home, MOONSHOT_API_KEY: "" };
    const probeKimi = async (extraEnv = {}) => (await probeAs("linux", { input, env: { ...env, ...extraEnv } })).find((row) => row.id === "kimi");

    fs.mkdirSync(path.join(home, ".kimi-code", "credentials"), { recursive: true });
    let kimi = await probeKimi();
    assert.equal(kimi?.name, "Kimi Code");
    assert.equal(kimi?.supportsResume, true);
    assert.equal(kimi?.installCommand, "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash");
    assert.equal(kimi?.docsUrl, "https://github.com/MoonshotAI/kimi-code");
    assert.match(kimi?.statusText || "", /^Signed in/);

    fs.rmSync(path.join(home, ".kimi-code"), { recursive: true, force: true });
    const customHome = path.join(home, "custom-kimi-code");
    fs.mkdirSync(customHome, { recursive: true });
    fs.writeFileSync(path.join(customHome, "config.toml"), "model = 'kimi'\\n");
    kimi = await probeKimi({ KIMI_CODE_HOME: customHome });
    assert.match(kimi?.statusText || "", /^Signed in/);

    fs.rmSync(customHome, { recursive: true, force: true });
    fs.mkdirSync(path.join(home, ".kimi"), { recursive: true });
    kimi = await probeKimi({ KIMI_CODE_HOME: path.join(home, "missing-kimi-code") });
    assert.match(kimi?.statusText || "", /^Signed in \(legacy ~\/\.kimi\)/);

    fs.rmSync(path.join(home, ".kimi"), { recursive: true, force: true });
    kimi = await probeKimi({ KIMI_CODE_HOME: path.join(home, "missing-kimi-code"), MOONSHOT_API_KEY: "test-key" });
    assert.match(kimi?.statusText || "", /^MOONSHOT_API_KEY in env/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("probe recognizes MiniMax Code, mcode fallback, API keys, and signed-out states", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-minimax-code-probe-"));
  try {
    const binDir = path.join(home, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const writeBin = (name) => fs.writeFileSync(path.join(binDir, name), `#!/bin/sh\necho minimax-code-test-version\n`, { mode: 0o755 });
    writeBin("mcode");
    const input = JSON.stringify({
      overrides: Object.fromEntries(builtinIds.filter((id) => id !== "minimax").map((id) => [id, { binaryPath: "/pipi-probe-test/definitely-missing" }])),
    });
    const dataDir = path.join(home, "minimax-data");
    const env = {
      PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      HOME: home,
      MINIMAX_API_KEY: "",
      MINIMAX_DATA_DIR: dataDir,
      MAVIS_DATA_DIR: "",
    };
    const probeMiniMax = async (extraEnv = {}) => (await probeAs("linux", { input, env: { ...env, ...extraEnv } })).find((row) => row.id === "minimax");

    let minimax = await probeMiniMax();
    assert.equal(minimax?.name, "MiniMax Code");
    assert.equal(minimax?.driver, "acp");
    assert.equal(minimax?.binaryPath, path.join(binDir, "mcode"));
    assert.equal(minimax?.supportsResume, true);
    assert.equal(minimax?.envVar, "MINIMAX_API_KEY");
    assert.equal(minimax?.installCommand, "npm install -g @minimax-ai/code");
    assert.equal(minimax?.docsUrl, "https://code.minimax.io/docs/cli/quick-start");
    assert.match(minimax?.statusText || "", /^Installed \(run `mcode login` to sign in\)/);

    fs.mkdirSync(dataDir, { recursive: true });
    minimax = await probeMiniMax();
    assert.match(minimax?.statusText || "", /^CLI ready/);

    fs.mkdirSync(path.join(dataDir, "auth"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "auth", "auth.json"), "{\"version\":1,\"records\":{}}\n");
    minimax = await probeMiniMax();
    assert.match(minimax?.statusText || "", /^Signed in/);

    fs.rmSync(dataDir, { recursive: true, force: true });
    minimax = await probeMiniMax({ MINIMAX_API_KEY: "test-key" });
    assert.equal(minimax?.hasApiKey, true);
    assert.match(minimax?.statusText || "", /^MINIMAX_API_KEY in env/);

    fs.rmSync(path.join(binDir, "mcode"), { force: true });
    writeBin("minimax-code");
    minimax = await probeMiniMax();
    assert.equal(minimax?.binaryPath, path.join(binDir, "minimax-code"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
