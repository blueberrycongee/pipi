import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tempDir } from "../tests/node-temp.mjs";
import { acpPresetEnv, AGENT_NAMES, BUILTIN_ACP_PRESETS, BUILTIN_ENV_VARS } from "./external-agent.mjs";
import {
  buildVersionFingerprint,
  detectPiManagedInstall,
  flushVersionCache,
  readBoundedRegularFile,
  SPECS,
  versionFor,
} from "./probe-agents-core.mjs";

// The probe's install snippets are the ones its own platform can paste: POSIX
// shell spellings elsewhere, native PowerShell spellings on Windows.
//
//   node --test sidecar/probe-agents.test.mjs

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const probeUrl = new URL("./probe-agents.mjs", import.meta.url).href;
const builtinIds = SPECS.map((spec) => spec.id);
// Missing override paths keep the probe off the host's real CLI installs: the
// test reads only the catalog metadata, never however this machine is set up.
const probeInput = JSON.stringify({
  overrides: Object.fromEntries(builtinIds.map((id) => [id, { binaryPath: "/pipi-probe-test/definitely-missing" }])),
});

async function probeAs(platform, { input = probeInput, env = {} } = {}) {
  const script = `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} }); process.argv[2] = ${JSON.stringify(input)}; await import(${JSON.stringify(probeUrl)});`;
  const agentDir = tempDir("pipi-probe-test-");
  const { stdout } = await execFileAsync(process.execPath, ["-e", script], {
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, PIPI_HOME: path.join(agentDir, "pipi"), PI_CODING_AGENT_DIR: agentDir, ...env },
  });
  return JSON.parse(stdout);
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
  assert.equal(byId.get("cline")?.installCommand, "npm install -g cline");
  assert.equal(byId.get("muse")?.installCommand, "irm https://dev.meta.ai/install.ps1 | iex");
  assert.equal(byId.get("omp")?.installCommand, "irm https://omp.sh/install.ps1 | iex");
  assert.equal(byId.get("vibe")?.installCommand, "uv tool install mistral-vibe");
  assert.equal(byId.get("auggie")?.installCommand, "npm install -g @augmentcode/auggie");
  assert.equal(byId.get("junie")?.installCommand, "irm https://junie.jetbrains.com/install.ps1 | iex");
  assert.equal(byId.get("kilo")?.installCommand, "npm install -g @kilocode/cli");
  assert.equal(byId.get("openhands")?.installCommand, "uv tool install openhands --python 3.12");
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
  assert.equal(byId.get("cline")?.installCommand, "npm install -g cline");
  assert.equal(byId.get("muse")?.installCommand, "curl -fsSL https://dev.meta.ai/install.sh | bash");
  assert.equal(byId.get("fx")?.installCommand, "curl -fsSL https://fx.sh/setup.sh | bash");
  assert.equal(byId.get("omp")?.installCommand, "curl -fsSL https://omp.sh/install | sh");
  assert.equal(byId.get("vibe")?.installCommand, "curl -LsSf https://mistral.ai/vibe/install.sh | bash");
  assert.equal(byId.get("auggie")?.installCommand, "npm install -g @augmentcode/auggie");
  assert.equal(byId.get("junie")?.installCommand, "curl -fsSL https://junie.jetbrains.com/install.sh | bash");
  assert.equal(byId.get("kilo")?.installCommand, "npm install -g @kilocode/cli");
  assert.equal(byId.get("openhands")?.installCommand, "uv tool install openhands --python 3.12");
});

test("probe recognizes Kimi Code, its resume support, and new and legacy auth homes", async () => {
  const home = tempDir("pipi-kimi-code-probe-");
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
});

test("probe recognizes MiniMax Code, mcode fallback, API keys, and signed-out states", async () => {
  const home = tempDir("pipi-minimax-code-probe-");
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
});

test("Antigravity's ACP preset bounds Go and macOS malloc memory without replacing explicit env", () => {
  const preset = BUILTIN_ACP_PRESETS.antigravity;
  assert.equal(preset.env?.GOMEMLIMIT, "256MiB");
  assert.equal(preset.env?.GOGC, "50");
  if (process.platform === "darwin") assert.equal(preset.env?.MallocSpaceEfficient, "1");
  else assert.equal(preset.env?.MallocSpaceEfficient, undefined);

  const filtered = acpPresetEnv(preset, { GOMEMLIMIT: "512MiB", GOGC: "80" });
  assert.deepEqual(filtered, process.platform === "darwin" ? { MallocSpaceEfficient: "1" } : {});
  assert.deepEqual(acpPresetEnv(preset, { GOMEMLIMIT: "512MiB", GOGC: "80", MallocSpaceEfficient: "0" }), {});
});

test("all 29 built-in agents stay in parity across catalog, probe, external-agent, AgentLogo, theme, and nsh.json", () => {
  const catalogSrc = fs.readFileSync(path.join(repoRoot, "agents", "catalog.ts"), "utf8");
  const logoSrc = fs.readFileSync(path.join(repoRoot, "ui", "AgentLogo.tsx"), "utf8");
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "nsh.json"), "utf8"));
  const theme = JSON.parse(fs.readFileSync(path.join(repoRoot, "theme.json"), "utf8"));

  const catalogBlock = /export const BUILTIN_AGENTS: readonly BuiltinAgentSpec\[\] = \[([\s\S]*?)\n\];/.exec(catalogSrc);
  assert.ok(catalogBlock, "BUILTIN_AGENTS array not found in agents/catalog.ts");
  const catalogIds = [...catalogBlock[1].matchAll(/^\s{4}id:\s*"([^"]+)",/gm)].map((m) => m[1]);

  assert.equal(catalogIds.length, 29, `expected 29 built-in agents in catalog.ts, got ${catalogIds.length}`);
  assert.deepEqual(
    SPECS.map((s) => s.id),
    catalogIds,
    "probe-agents-core.mjs SPECS ids must match agents/catalog.ts BUILTIN_AGENTS ids in order",
  );

  const glyphBlock = /const GLYPHS: Record<GlyphId, Glyph> = \{([\s\S]*?)\n\};/.exec(logoSrc);
  assert.ok(glyphBlock, "GLYPHS map not found in ui/AgentLogo.tsx");
  const glyphIds = new Set([...glyphBlock[1].matchAll(/^\s{2}([a-z0-9_]+):\s*\{/gm)].map((m) => m[1]));

  const grantedBins = new Set(manifest.capabilities.process.execute);
  const grantedEnv = new Set(manifest.capabilities.process.env);
  const themeTokens = new Set([
    ...Object.keys(theme.cssVars.theme ?? {}),
    ...Object.keys(theme.cssVars.light ?? {}),
    ...Object.keys(theme.cssVars.dark ?? {}),
  ]);

  for (const spec of SPECS) {
    assert.ok(grantedBins.has(spec.binary), `nsh.json capabilities.process.execute missing binary "${spec.binary}" for ${spec.id}`);
    for (const alt of spec.fallbackBinaries ?? []) {
      assert.ok(grantedBins.has(alt), `nsh.json capabilities.process.execute missing fallback "${alt}" for ${spec.id}`);
    }
    if (spec.envVar) {
      assert.ok(grantedEnv.has(spec.envVar), `nsh.json capabilities.process.env missing envVar "${spec.envVar}" for ${spec.id}`);
      assert.equal(BUILTIN_ENV_VARS[spec.id], spec.envVar, `external-agent.mjs BUILTIN_ENV_VARS mismatch for ${spec.id}`);
    }
    if (spec.id !== "pi") {
      assert.ok(glyphIds.has(spec.id), `ui/AgentLogo.tsx GLYPHS missing "${spec.id}"`);
      assert.equal(AGENT_NAMES[spec.id], spec.name, `external-agent.mjs AGENT_NAMES mismatch for ${spec.id}`);
    }
    if (spec.driver === "acp") {
      const preset = BUILTIN_ACP_PRESETS[spec.id];
      assert.ok(preset, `external-agent.mjs BUILTIN_ACP_PRESETS missing ACP agent "${spec.id}"`);
      assert.equal(preset.binary, spec.binary, `BUILTIN_ACP_PRESETS.${spec.id}.binary mismatch`);
      assert.deepEqual(preset.fallbackBinaries ?? [], spec.fallbackBinaries ?? [], `BUILTIN_ACP_PRESETS.${spec.id}.fallbackBinaries mismatch`);
      assert.equal(preset.envVar, spec.envVar, `BUILTIN_ACP_PRESETS.${spec.id}.envVar mismatch`);
      for (const envKey of Object.keys(preset.env ?? {})) {
        assert.ok(grantedEnv.has(envKey), `nsh.json capabilities.process.env missing preset env "${envKey}" for ${spec.id}`);
      }
    }
  }

  for (const match of glyphBlock[1].matchAll(/"(agent-[a-z0-9-]+)"/g)) {
    assert.ok(themeTokens.has(match[1]), `theme.json missing token "${match[1]}" referenced in ui/AgentLogo.tsx`);
  }
});

test("probe detects the 9 new native ACP agents, fallbacks, and local auth states", async () => {
  const home = tempDir("pipi-9-acp-probe-");
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const writeBin = (name) => fs.writeFileSync(path.join(binDir, name), `#!/bin/sh\necho "${name} 1.0.0"\n`, { mode: 0o755 });

  const targetIds = ["cline", "muse", "fx", "omp", "vibe", "auggie", "junie", "kilo", "openhands"];
  for (const bin of ["cline", "muse-acp", "fx", "omp", "vibe-acp", "auggie", "junie", "kilocode", "openhands"]) {
    writeBin(bin);
  }
  const input = JSON.stringify({
    overrides: Object.fromEntries(
      builtinIds.filter((id) => !targetIds.includes(id)).map((id) => [id, { binaryPath: "/pipi-probe-test/definitely-missing" }]),
    ),
  });

  // Seed local auth/config markers for all 9 agents inside the isolated temp HOME.
  fs.mkdirSync(path.join(home, ".cline", "data"), { recursive: true });
  fs.writeFileSync(path.join(home, ".cline", "data", "secrets.json"), "{}\n");
  fs.mkdirSync(path.join(home, ".muse"), { recursive: true });
  fs.mkdirSync(path.join(home, ".fx"), { recursive: true });
  fs.mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
  fs.writeFileSync(path.join(home, ".omp", "agent", "config.yml"), "model: default\n");
  fs.mkdirSync(path.join(home, ".vibe"), { recursive: true });
  fs.writeFileSync(path.join(home, ".vibe", "config.toml"), "active_model = 'devstral'\n");
  fs.mkdirSync(path.join(home, ".augment"), { recursive: true });
  fs.writeFileSync(path.join(home, ".augment", "session.json"), "{}\n");
  fs.mkdirSync(path.join(home, ".junie"), { recursive: true });
  fs.writeFileSync(path.join(home, ".junie", "config.json"), "{}\n");
  fs.mkdirSync(path.join(home, ".local", "share", "kilo"), { recursive: true });
  fs.writeFileSync(path.join(home, ".local", "share", "kilo", "auth.json"), "{}\n");
  fs.mkdirSync(path.join(home, ".openhands"), { recursive: true });

  const env = {
    PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    HOME: home,
    CLINE_API_KEY: "",
    CLINE_DIR: "",
    CLINE_DATA_DIR: "",
    META_API_KEY: "",
    AI_GATEWAY_API_KEY: "",
    PI_CONFIG_DIR: "",
    MISTRAL_API_KEY: "",
    VIBE_HOME: "",
    AUGMENT_SESSION_AUTH: "",
    AUGMENT_API_TOKEN: "",
    JUNIE_API_KEY: "",
    JUNIE_HOME: "",
    KILO_API_KEY: "",
    KILOCODE_API_KEY: "",
    LLM_API_KEY: "",
  };

  const rows = await probeAs("linux", { input, env });
  const byId = new Map(rows.map((r) => [r.id, r]));

  for (const id of targetIds) {
    const row = byId.get(id);
    assert.ok(row, `missing probe row for ${id}`);
    assert.equal(row.available, true, `${id} should be detected`);
    assert.equal(row.driver, "acp", `${id} driver should be acp`);
    assert.equal(row.protocol, "acp", `${id} protocol should be acp`);
    assert.match(row.statusText, /^Signed in/, `${id} should report Signed in, got ${row.statusText}`);
  }
  // Fallbacks resolved cleanly, and muse-acp skips --version probing.
  assert.equal(byId.get("muse")?.binaryPath, path.join(binDir, "muse-acp"));
  assert.equal(byId.get("muse")?.version, undefined);
  assert.equal(byId.get("kilo")?.binaryPath, path.join(binDir, "kilocode"));
  assert.equal(byId.get("cline")?.supportsResume, true);
});

test("probe recognizes Codex CODEX_API_KEY, OPENAI_API_KEY, $CODEX_HOME/auth.json, and $CODEX_HOME/config.toml", async () => {
  const home = tempDir("pipi-codex-probe-");
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "codex"), '#!/bin/sh\nmkdir -p "${CODEX_HOME:-$HOME/.codex}/tmp"\necho "codex-cli 0.171.0"\n', { mode: 0o755 });

  const input = JSON.stringify({
    overrides: Object.fromEntries(builtinIds.filter((id) => id !== "codex").map((id) => [id, { binaryPath: "/pipi-probe-test/definitely-missing" }])),
  });
  const codexHome = path.join(home, "custom-codex-home");
  const baseEnv = {
    PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    HOME: home,
    CODEX_HOME: codexHome,
    CODEX_API_KEY: "",
    OPENAI_API_KEY: "",
  };
  const probeCodex = async (extraEnv = {}) => (await probeAs("linux", { input, env: { ...baseEnv, ...extraEnv } })).find((row) => row.id === "codex");

  // 1. Fresh install without credentials or CODEX_HOME.
  let codex = await probeCodex();
  assert.equal(fs.existsSync(codexHome), false);
  assert.equal(fs.existsSync(path.join(home, ".codex")), false);
  assert.equal(codex?.available, true);
  assert.equal(codex?.supportsResume, true);
  assert.deepEqual(codex?.supportedRuntimeModes, ["approval-required", "auto-accept-edits", "full-access"]);
  assert.match(codex?.description || "", /codex app-server/);
  assert.equal(codex?.hasApiKey, false);
  assert.match(codex?.statusText || "", /^Installed \(run `codex login` to sign in\) · codex-cli 0\.171\.0$/);

  // 2. Bare CODEX_HOME directory without auth.json or config.toml.
  fs.mkdirSync(codexHome, { recursive: true });
  codex = await probeCodex();
  assert.match(codex?.statusText || "", /^CLI ready · codex-cli 0\.171\.0$/);

  // 3. $CODEX_HOME/config.toml (custom OpenAI-compatible / Azure / local provider setup).
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model_provider = "custom"\n');
  codex = await probeCodex();
  assert.equal(codex?.hasApiKey, false);
  assert.match(codex?.statusText || "", /^Configured \(~\/\.codex\/config\.toml\) · codex-cli 0\.171\.0$/);

  // 4. $CODEX_HOME/auth.json (ChatGPT / OAuth login takes precedence over config.toml).
  fs.writeFileSync(path.join(codexHome, "auth.json"), '{"tokens":{"access_token":"test"}}\n');
  codex = await probeCodex();
  assert.match(codex?.statusText || "", /^Signed in \(~\/\.codex\/auth\.json\) · codex-cli 0\.171\.0$/);

  // 5. Default ~/.codex fallback when CODEX_HOME is unset.
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-5.4"\n');
  codex = await probeCodex({ CODEX_HOME: "" });
  assert.match(codex?.statusText || "", /^Configured \(~\/\.codex\/config\.toml\) · codex-cli 0\.171\.0$/);

  // 6. OPENAI_API_KEY in env.
  codex = await probeCodex({ OPENAI_API_KEY: "sk-openai-test" });
  assert.equal(codex?.hasApiKey, true);
  assert.match(codex?.statusText || "", /^OPENAI_API_KEY in env · codex-cli 0\.171\.0$/);

  // 7. CODEX_API_KEY in env (takes precedence over OPENAI_API_KEY and sets hasApiKey).
  codex = await probeCodex({ CODEX_API_KEY: "sk-codex-test", OPENAI_API_KEY: "sk-openai-test" });
  assert.equal(codex?.hasApiKey, true);
  assert.match(codex?.statusText || "", /^CODEX_API_KEY in env · codex-cli 0\.171\.0$/);

  // 8. CODEX_API_KEY alone (without OPENAI_API_KEY).
  codex = await probeCodex({ CODEX_API_KEY: "sk-codex-only", OPENAI_API_KEY: "" });
  assert.equal(codex?.hasApiKey, true);
  assert.match(codex?.statusText || "", /^CODEX_API_KEY in env · codex-cli 0\.171\.0$/);
});

function withEnv(t, overrides) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test("versionFor invalidates Pi managed-install cache when current-version changes while launcher stat stays identical", async (t) => {
  const root = tempDir("pipi-managed-pi-cache-");
  const pipiHome = path.join(root, "pipi-state");
  const home = path.join(root, "home");
  const localBin = path.join(home, ".local", "bin");
  const agentBin = path.join(home, ".pi", "agent", "bin");
  const installDir = path.join(home, ".pi", "agent", "install");
  const countFile = path.join(root, "invocations.txt");
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(agentBin, { recursive: true });
  fs.mkdirSync(path.join(installDir, "releases", "1.9.0", "node_modules", ".bin"), { recursive: true });

  const launcherPath = path.join(agentBin, "pi");
  const linkPath = path.join(localBin, "pi");
  fs.writeFileSync(
    path.join(installDir, "managed-install.json"),
    JSON.stringify({
      kind: "pi-managed-install",
      schemaVersion: 1,
      layout: "releases-v1",
      entrypoint: { path: linkPath },
    }),
  );
  fs.writeFileSync(path.join(installDir, "current-version"), "1.9.0\n");
  fs.writeFileSync(path.join(installDir, "releases", "1.9.0", "package.json"), JSON.stringify({ version: "1.9.0" }));
  fs.writeFileSync(path.join(installDir, "releases", "1.9.0", "node_modules", ".bin", "pi"), "#!/bin/sh\necho 1.9.0\n", { mode: 0o755 });
  fs.writeFileSync(
    launcherPath,
    `#!/bin/sh\necho x >> ${JSON.stringify(countFile)}\ncat ${JSON.stringify(path.join(installDir, "current-version"))}\n`,
    { mode: 0o755 },
  );
  fs.symlinkSync(launcherPath, linkPath);

  withEnv(t, { PIPI_HOME: pipiHome, HOME: home, PI_CODING_AGENT_DIR: undefined, PI_MANAGED_INSTALL_ROOT: undefined });

  const launcherStatBefore = fs.statSync(launcherPath);
  const detected = detectPiManagedInstall({ binaryPath: linkPath, home, env: {} });
  assert.equal(detected?.managedRoot, fs.realpathSync(installDir));
  assert.equal(detected?.currentVersion, "1.9.0");

  // First call probes and populates v2 cache; second call hits cache without spawning again.
  assert.equal(await versionFor(linkPath), "1.9.0");
  await flushVersionCache();
  assert.equal(await versionFor(linkPath), "1.9.0");
  assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 1);

  const cacheFile = path.join(pipiHome, "pipi-probe-cache.json");
  const persisted1 = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.equal(persisted1.version, 2);
  assert.equal(persisted1.bins[linkPath]?.version, "1.9.0");

  // Simulate `pi update`: only `current-version` and `releases/1.10.0` change; launcher script is untouched.
  fs.mkdirSync(path.join(installDir, "releases", "1.10.0", "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(installDir, "releases", "1.10.0", "package.json"), JSON.stringify({ version: "1.10.0" }));
  fs.writeFileSync(path.join(installDir, "releases", "1.10.0", "node_modules", ".bin", "pi"), "#!/bin/sh\necho 1.10.0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(installDir, "current-version"), "1.10.0\n");

  const launcherStatAfter = fs.statSync(launcherPath);
  assert.equal(launcherStatAfter.size, launcherStatBefore.size);
  assert.equal(launcherStatAfter.mtimeMs, launcherStatBefore.mtimeMs);

  // Cache MUST invalidate immediately and return 1.10.0.
  assert.equal(await versionFor(linkPath), "1.10.0");
  await flushVersionCache();
  assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 2);
  const persisted2 = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.equal(persisted2.bins[linkPath]?.version, "1.10.0");

  // Legacy v1 cache files (like Issue #9's stuck 1.9.0 entry) are discarded automatically on cold load.
  const pipiHomeLegacy = path.join(root, "pipi-state-legacy");
  fs.mkdirSync(pipiHomeLegacy, { recursive: true });
  fs.writeFileSync(
    path.join(pipiHomeLegacy, "pipi-probe-cache.json"),
    JSON.stringify({
      version: 1,
      bins: { [linkPath]: { size: launcherStatAfter.size, mtimeMs: launcherStatAfter.mtimeMs, version: "1.9.0" } },
    }),
  );
  withEnv(t, { PIPI_HOME: pipiHomeLegacy });
  assert.equal(await versionFor(linkPath), "1.10.0");
});

test("versionFor tracks symlink realpaths, node_modules package.json, pnpm/volta/uv wrappers, and bypasses opaque asdf/mise shims", async (t) => {
  const root = tempDir("pipi-wrappers-cache-");
  const pipiHome = path.join(root, "pipi-state");
  withEnv(t, { PIPI_HOME: pipiHome, VOLTA_HOME: undefined });

  const fixedTime = new Date("2026-01-01T00:00:00.000Z");

  // 1. Symlink target path swap (e.g. Claude native versions / Homebrew Cellar) with identical size & mtime.
  const claudeDir = path.join(root, "claude");
  const v1Bin = path.join(claudeDir, "versions", "2.1.30");
  const v2Bin = path.join(claudeDir, "versions", "2.1.31");
  fs.mkdirSync(path.dirname(v1Bin), { recursive: true });
  fs.writeFileSync(v1Bin, "#!/bin/sh\necho 2.1.30\n", { mode: 0o755 });
  fs.writeFileSync(v2Bin, "#!/bin/sh\necho 2.1.31\n", { mode: 0o755 });
  fs.utimesSync(v1Bin, fixedTime, fixedTime);
  fs.utimesSync(v2Bin, fixedTime, fixedTime);
  const claudeLink = path.join(claudeDir, "claude");
  fs.symlinkSync(v1Bin, claudeLink);
  assert.equal(await versionFor(claudeLink), "2.1.30");
  fs.unlinkSync(claudeLink);
  fs.symlinkSync(v2Bin, claudeLink);
  assert.equal(await versionFor(claudeLink), "2.1.31");

  // 2. node_modules static entrypoint whose package.json changes while bin/codex.js stays untouched.
  const nmPkgDir = path.join(root, "npm", "lib", "node_modules", "@openai", "codex");
  const nmBinDir = path.join(nmPkgDir, "bin");
  fs.mkdirSync(nmBinDir, { recursive: true });
  const nmPkgJson = path.join(nmPkgDir, "package.json");
  const nmEntry = path.join(nmBinDir, "codex.js");
  fs.writeFileSync(nmPkgJson, JSON.stringify({ name: "@openai/codex", version: "0.171.0" }));
  fs.writeFileSync(
    nmEntry,
    `#!/bin/sh\nnode -e 'console.log("codex-cli " + JSON.parse(require("fs").readFileSync(${JSON.stringify(nmPkgJson)},"utf8")).version)'\n`,
    { mode: 0o755 },
  );
  const nmLink = path.join(root, "npm", "bin", "codex");
  fs.mkdirSync(path.dirname(nmLink), { recursive: true });
  fs.symlinkSync(nmEntry, nmLink);
  assert.equal(await versionFor(nmLink), "codex-cli 0.171.0");
  fs.writeFileSync(nmPkgJson, JSON.stringify({ name: "@openai/codex", version: "0.172.0", updated: true }));
  assert.equal(await versionFor(nmLink), "codex-cli 0.172.0");

  // 3. pnpm-style shell wrapper script calling global/5/node_modules/<pkg> while wrapper stays untouched.
  const pnpmDir = path.join(root, ".local", "share", "pnpm");
  const pnpmPkgDir = path.join(pnpmDir, "global", "5", "node_modules", "@openai", "codex");
  fs.mkdirSync(pnpmPkgDir, { recursive: true });
  const pnpmPkgJson = path.join(pnpmPkgDir, "package.json");
  fs.writeFileSync(pnpmPkgJson, JSON.stringify({ name: "@openai/codex", version: "0.171.0" }));
  const pnpmWrapper = path.join(pnpmDir, "codex");
  fs.writeFileSync(
    pnpmWrapper,
    `#!/bin/sh\n# $basedir/global/5/node_modules/@openai/codex/bin/codex.js\nnode -e 'console.log(JSON.parse(require("fs").readFileSync(${JSON.stringify(pnpmPkgJson)},"utf8")).version)'\n`,
    { mode: 0o755 },
  );
  assert.equal(await versionFor(pnpmWrapper), "0.171.0");
  fs.writeFileSync(pnpmPkgJson, JSON.stringify({ name: "@openai/codex", version: "0.173.0", bump: true }));
  assert.equal(await versionFor(pnpmWrapper), "0.173.0");

  // 4. Volta shim (`~/.volta/bin/codex` → `volta-shim`) tracks `tools/user/bins/codex.json`.
  const voltaHome = path.join(root, ".volta");
  fs.mkdirSync(path.join(voltaHome, "bin"), { recursive: true });
  fs.mkdirSync(path.join(voltaHome, "tools", "user", "bins"), { recursive: true });
  const voltaBinMeta = path.join(voltaHome, "tools", "user", "bins", "codex.json");
  fs.writeFileSync(voltaBinMeta, JSON.stringify({ name: "codex", package: "@openai/codex", version: "0.171.0" }));
  const voltaShim = path.join(voltaHome, "bin", "volta-shim");
  fs.writeFileSync(
    voltaShim,
    `#!/bin/sh\nnode -e 'console.log(JSON.parse(require("fs").readFileSync(${JSON.stringify(voltaBinMeta)},"utf8")).version)'\n`,
    { mode: 0o755 },
  );
  const voltaCodex = path.join(voltaHome, "bin", "codex");
  fs.symlinkSync(voltaShim, voltaCodex);
  assert.equal(await versionFor(voltaCodex), "0.171.0");
  fs.writeFileSync(voltaBinMeta, JSON.stringify({ name: "codex", package: "@openai/codex", version: "0.174.0", extra: 1 }));
  assert.equal(await versionFor(voltaCodex), "0.174.0");

  // 5. Opaque dynamic shims (`mise/shims`, `asdf/shims`) bypass persistent caching cleanly.
  const miseShimDir = path.join(root, ".local", "share", "mise", "shims");
  fs.mkdirSync(miseShimDir, { recursive: true });
  const miseVerFile = path.join(root, "mise-ver.txt");
  fs.writeFileSync(miseVerFile, "1.0.0\n");
  const miseBin = path.join(miseShimDir, "codex");
  fs.writeFileSync(miseBin, `#!/bin/sh\ncat ${JSON.stringify(miseVerFile)}\n`, { mode: 0o755 });
  assert.equal(buildVersionFingerprint(miseBin)?.cacheable, false);
  assert.equal(await versionFor(miseBin), "1.0.0");
  fs.writeFileSync(miseVerFile, "1.1.0\n");
  assert.equal(await versionFor(miseBin), "1.1.0");

  // 6. Python venv / `uv tool` wrapper script tracks `uv-receipt.toml` & `pyvenv.cfg`.
  const uvVenv = path.join(root, ".local", "share", "uv", "tools", "kimi-cli");
  fs.mkdirSync(path.join(uvVenv, "bin"), { recursive: true });
  fs.writeFileSync(path.join(uvVenv, "pyvenv.cfg"), "home = /usr/bin\n");
  const uvReceipt = path.join(uvVenv, "uv-receipt.toml");
  fs.writeFileSync(uvReceipt, 'version = "0.5.0"\n');
  const fakePython = path.join(uvVenv, "bin", "python3");
  fs.symlinkSync("/bin/sh", fakePython);
  const kimiScript = path.join(root, "uv-bin", "kimi");
  fs.mkdirSync(path.dirname(kimiScript), { recursive: true });
  fs.writeFileSync(
    kimiScript,
    `#!${fakePython}\nsed -n 's/version = "\\(.*\\)"/\\1/p' ${JSON.stringify(uvReceipt)}\n`,
    { mode: 0o755 },
  );
  assert.equal(await versionFor(kimiScript), "0.5.0");
  fs.writeFileSync(uvReceipt, 'version = "0.6.0"\n# upgraded\n');
  assert.equal(await versionFor(kimiScript), "0.6.0");
});

test("detectPiManagedInstall rejects stale marker when symlink repoints to npm, validates schema/traversal, and honors PI_MANAGED_INSTALL_ROOT", async (t) => {
  const root = tempDir("pipi-managed-hardening-");
  const pipiHome = path.join(root, "pipi-state");
  const home = path.join(root, "home");
  const localBin = path.join(home, ".local", "bin");
  const staleInstallDir = path.join(home, ".pi", "agent", "install");
  const npmPkgDir = path.join(root, "usr", "local", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(staleInstallDir, { recursive: true });
  fs.mkdirSync(path.join(npmPkgDir, "bin"), { recursive: true });

  const linkPath = path.join(localBin, "pi");
  const npmEntry = path.join(npmPkgDir, "bin", "pi.js");
  const npmPkgJson = path.join(npmPkgDir, "package.json");
  fs.writeFileSync(npmPkgJson, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.9.0" }));
  fs.writeFileSync(
    npmEntry,
    `#!/bin/sh\nnode -e 'console.log(JSON.parse(require("fs").readFileSync(${JSON.stringify(npmPkgJson)},"utf8")).version)'\n`,
    { mode: 0o755 },
  );
  fs.symlinkSync(npmEntry, linkPath);

  // Stale managed-install.json still lists the old `~/.local/bin/pi` entrypoint path!
  fs.writeFileSync(
    path.join(staleInstallDir, "managed-install.json"),
    JSON.stringify({
      kind: "pi-managed-install",
      schemaVersion: 1,
      layout: "releases-v1",
      entrypoint: { path: linkPath },
    }),
  );
  fs.writeFileSync(path.join(staleInstallDir, "current-version"), "1.8.0\n");

  withEnv(t, { PIPI_HOME: pipiHome, HOME: home, PI_CODING_AGENT_DIR: undefined, PI_MANAGED_INSTALL_ROOT: undefined });

  // P1-3: MUST NOT misclassify as managed install; MUST fall through to track real npm package.json!
  assert.equal(detectPiManagedInstall({ binaryPath: linkPath, home, env: {} }), undefined);
  assert.equal(await versionFor(linkPath), "1.9.0");
  fs.writeFileSync(npmPkgJson, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.10.0", updated: true }));
  assert.equal(await versionFor(linkPath), "1.10.0");

  // P2-9: PI_MANAGED_INSTALL_ROOT independent detection + traversal/schema guards + real ownership.
  const altManagedRoot = path.join(root, "alt-managed");
  const altLauncherDir = path.join(root, "alt-launchers");
  const altRelBin = path.join(altManagedRoot, "releases", "1.11.0", "node_modules", ".bin", "pi");
  fs.mkdirSync(path.dirname(altRelBin), { recursive: true });
  fs.mkdirSync(altLauncherDir, { recursive: true });
  fs.writeFileSync(altRelBin, "#!/bin/sh\necho 1.11.0\n", { mode: 0o755 });
  const altLauncher = path.join(altLauncherDir, "pi");
  // Genuine launcher exec'ing into a binary inside `altManagedRoot`.
  fs.writeFileSync(altLauncher, `#!/bin/sh\nexec ${JSON.stringify(altRelBin)} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(
    path.join(altManagedRoot, "managed-install.json"),
    JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v1" }),
  );
  // Path traversal in current-version MUST be rejected (releaseDir stays undefined).
  fs.writeFileSync(path.join(altManagedRoot, "current-version"), "../../etc/passwd\n");
  const withTraversal = detectPiManagedInstall({
    binaryPath: altLauncher,
    home,
    env: { PI_MANAGED_INSTALL_ROOT: altManagedRoot },
  });
  assert.equal(withTraversal?.managedRoot, altManagedRoot);
  assert.equal(withTraversal?.currentVersion, undefined);
  assert.equal(withTraversal?.releaseDir, undefined);

  // Valid version under PI_MANAGED_INSTALL_ROOT works cleanly.
  fs.writeFileSync(path.join(altManagedRoot, "current-version"), "1.11.0\n");
  const withValid = detectPiManagedInstall({
    binaryPath: altLauncher,
    home,
    env: { PI_MANAGED_INSTALL_ROOT: altManagedRoot },
  });
  assert.equal(withValid?.currentVersion, "1.11.0");
  assert.equal(withValid?.releaseDir, path.join(altManagedRoot, "releases", "1.11.0"));

  // Negative case: external script whose comments merely mention keywords MUST NOT be misclassified.
  const commentOnlyLauncher = path.join(root, "untrusted-bin", "pi");
  fs.mkdirSync(path.dirname(commentOnlyLauncher), { recursive: true });
  fs.writeFileSync(
    commentOnlyLauncher,
    `#!/bin/sh\n# PI_MANAGED_INSTALL_ROOT current-version releases ${altManagedRoot}\necho 1.11.0\n`,
    { mode: 0o755 },
  );
  assert.equal(
    detectPiManagedInstall({ binaryPath: commentOnlyLauncher, home, env: { PI_MANAGED_INSTALL_ROOT: altManagedRoot } }),
    undefined,
  );

  // Unsupported schemaVersion / layout MUST be rejected.
  fs.writeFileSync(
    path.join(altManagedRoot, "managed-install.json"),
    JSON.stringify({ kind: "pi-managed-install", schemaVersion: 99, layout: "unknown-v9" }),
  );
  assert.equal(
    detectPiManagedInstall({ binaryPath: altLauncher, home, env: { PI_MANAGED_INSTALL_ROOT: altManagedRoot } }),
    undefined,
  );
});

test("readBoundedRegularFile bounds reads, rejects directories, Scoop is win32-gated, and failed/empty versionFor never poisons cache", async (t) => {
  const root = tempDir("pipi-probe-hygiene-");
  const pipiHome = path.join(root, "pipi-state");
  withEnv(t, { PIPI_HOME: pipiHome });

  // P1-4: bounded regular-file reader rejects directories and truncates oversized reads.
  assert.equal(readBoundedRegularFile(root, 128), undefined);
  const bigFile = path.join(root, "big.txt");
  fs.writeFileSync(bigFile, "a".repeat(2048));
  assert.equal(readBoundedRegularFile(bigFile, 64)?.length, 64);

  // P1-4: Scoop `.shim` metadata is win32-only.
  const scoopBin = path.join(root, "tool.exe");
  const scoopTarget = path.join(root, "real-tool.exe");
  fs.writeFileSync(scoopBin, "bin");
  fs.writeFileSync(scoopTarget, "target");
  fs.writeFileSync(path.join(root, "tool.shim"), `path = "${scoopTarget}"\n`);
  const posixFp = buildVersionFingerprint(scoopBin, { platform: "darwin" });
  const winFp = buildVersionFingerprint(scoopBin, { platform: "win32" });
  assert.equal(posixFp?.fingerprint.includes("scoop-shim:"), false);
  assert.equal(winFp?.fingerprint.includes("scoop-shim:"), true);

  // P2-9: Volta package traversal is ignored cleanly.
  const voltaHome = path.join(root, ".volta");
  fs.mkdirSync(path.join(voltaHome, "bin"), { recursive: true });
  fs.mkdirSync(path.join(voltaHome, "tools", "user", "bins"), { recursive: true });
  const vBin = path.join(voltaHome, "bin", "codex");
  fs.writeFileSync(vBin, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(voltaHome, "tools", "user", "bins", "codex.json"), JSON.stringify({ package: "../../../etc/passwd" }));
  const vFp = buildVersionFingerprint(vBin, { env: { VOLTA_HOME: voltaHome } });
  assert.equal(vFp?.fingerprint.includes("volta-pkg:"), false);

  // P1-5: Non-zero exit (including non-empty stderr!) and empty output NEVER persist into
  // pipi-probe-cache.json, and transient failure during bypassCache preserves an existing valid entry.
  const failBin = path.join(root, "flaky-cli");
  const modeFile = path.join(root, "mode.txt");
  fs.writeFileSync(modeFile, "fail-stderr");
  fs.writeFileSync(
    failBin,
    `#!/bin/sh\nm=$(cat ${JSON.stringify(modeFile)})\nif [ "$m" = "fail-stderr" ]; then echo "Error: crash on startup" >&2; exit 1; fi\nif [ "$m" = "fail" ]; then exit 1; fi\nif [ "$m" = "empty" ]; then exit 0; fi\necho "1.2.3"\n`,
    { mode: 0o755 },
  );

  assert.equal(await versionFor(failBin), undefined);
  await flushVersionCache();
  const cacheFile = path.join(pipiHome, "pipi-probe-cache.json");
  assert.equal(fs.existsSync(cacheFile), false, "non-zero exit with stderr must not create/write cache entry");

  fs.writeFileSync(modeFile, "fail");
  assert.equal(await versionFor(failBin), undefined);
  await flushVersionCache();
  assert.equal(fs.existsSync(cacheFile), false, "failed probe must not create/write cache entry");

  fs.writeFileSync(modeFile, "empty");
  assert.equal(await versionFor(failBin), undefined);
  await flushVersionCache();
  assert.equal(fs.existsSync(cacheFile), false, "empty stdout probe must not persist cache entry");

  fs.writeFileSync(modeFile, "ok");
  assert.equal(await versionFor(failBin), "1.2.3");
  await flushVersionCache();
  const persistedOk = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.equal(persistedOk.bins[failBin]?.version, "1.2.3");

  // Transient failure on bypassCache must NOT overwrite the previously valid cached 1.2.3.
  fs.writeFileSync(modeFile, "fail");
  assert.equal(await versionFor(failBin, { bypassCache: true }), undefined);
  await flushVersionCache();
  const stillOk = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.equal(stillOk.bins[failBin]?.version, "1.2.3");
});
