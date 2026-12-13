import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tempDir } from "../tests/node-temp.mjs";
import { acpPresetEnv, AGENT_NAMES, BUILTIN_ACP_PRESETS, BUILTIN_ENV_VARS } from "./external-agent.mjs";
import { SPECS } from "./probe-agents-core.mjs";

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
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...env },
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
  fs.writeFileSync(path.join(binDir, "codex"), `#!/bin/sh\necho "codex-cli 0.171.0"\n`, { mode: 0o755 });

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
