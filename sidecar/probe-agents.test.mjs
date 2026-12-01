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
  "goose", "kimi", "qwen", "qoder", "dsh", "antigravity", "hermes", "kiro", "droid", "amp",
];
// Missing override paths keep the probe off the host's real CLI installs: the
// test reads only the catalog metadata, never however this machine is set up.
const probeInput = JSON.stringify({
  overrides: Object.fromEntries(builtinIds.map((id) => [id, { binaryPath: "/pipi-probe-test/definitely-missing" }])),
});

async function probeAs(platform) {
  const script = `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} }); process.argv[2] = ${JSON.stringify(probeInput)}; await import(${JSON.stringify(probeUrl)});`;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-probe-test-"));
  try {
    const { stdout } = await execFileAsync(process.execPath, ["-e", script], {
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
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
  assert.equal(
    byId.get("goose")?.installCommand,
    'Invoke-WebRequest -Uri "https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1" -OutFile "download_cli.ps1"; .\\download_cli.ps1',
  );
  assert.equal(byId.get("claude")?.installCommand, "npm install -g @anthropic-ai/claude-code");
});

test("probe keeps POSIX shell install commands off Windows", async () => {
  const rows = await probeAs("linux");
  const byId = new Map(rows.map((row) => [row.id, row]));

  assert.equal(byId.get("devin")?.installCommand, "curl -fsSL https://cli.devin.ai/install.sh | sh");
  assert.equal(byId.get("cursor")?.installCommand, "curl https://cursor.com/install -fsS | bash");
  assert.equal(byId.get("droid")?.installCommand, "curl -fsSL https://app.factory.ai/cli | sh");
  assert.equal(byId.get("qoder")?.installCommand, "curl -fsSL https://qoder.com/install | bash");
  assert.equal(byId.get("goose")?.installCommand, "brew install block-goose-cli");
});
