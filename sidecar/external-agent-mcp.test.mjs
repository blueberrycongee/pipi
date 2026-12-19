import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { tempDir } from "../tests/node-temp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");
const ORCHESTRATOR_URL = "http://127.0.0.1:19999/mcp";
const ORCHESTRATOR_TOKEN = "wave3-secret";

function startBridge(t, config, extraEnv = {}) {
  const home = tempDir("pipi-mcp-bridge-");
  const env = {
    ...process.env,
    HOME: home,
    PIPI_HOME: path.join(home, "pipi"),
    PI_CODING_AGENT_DIR: path.join(home, "agent"),
    ...extraEnv,
  };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  if (!("PIPI_FORCE_STDIO_MCP" in extraEnv)) delete env.PIPI_FORCE_STDIO_MCP;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify(config)], { cwd: config.cwd || home, env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const records = [];
  const waits = new Map();
  let watchers = [];
  let seq = 0;
  let buffer = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4000);
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      records.push(record);
      if (record.type === "response" && record.id && waits.has(record.id)) {
        const waiter = waits.get(record.id);
        waits.delete(record.id);
        waiter(record);
      }
      watchers = watchers.filter((watch) => !watch());
    }
  });
  const request = (type, args = {}) =>
    new Promise((resolve, reject) => {
      const id = `mcp${++seq}`;
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}: ${stderr}`)), 8000);
      waits.set(id, (record) => {
        clearTimeout(timer);
        resolve(record);
      });
      child.stdin.write(`${JSON.stringify({ id, type, ...args })}\n`);
    });
  const ok = async (type, args = {}) => {
    const response = await request(type, args);
    assert.equal(response.success, true, response.error || stderr);
    return response.data;
  };
  const waitUntil = (pred, label, ms = 8000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}: ${JSON.stringify(records.map((r) => r.type))}; stderr: ${stderr}`)), ms);
      const check = () => {
        if (!pred()) return false;
        clearTimeout(timer);
        resolve();
        return true;
      };
      if (!check()) watchers.push(check);
    });
  return { home, child, records, request, ok, waitUntil };
}

function writeFakeAcp(dir) {
  const file = path.join(dir, "fake-acp.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
const logFile = process.env.FAKE_ACP_MCP_LOG;
const log = (record) => fs.appendFileSync(logFile, JSON.stringify(record) + "\\n");
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      const capability = process.env.FAKE_ACP_HTTP_CAPABILITY || "missing";
      const agentCapabilities = { sessionCapabilities: {} };
      if (capability === "true") agentCapabilities.mcpCapabilities = { http: true };
      if (capability === "false") agentCapabilities.mcpCapabilities = { http: false };
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities,
          ...(capability === "v2" ? { capabilities: { session: { mcp: { http: {} } } } } : {}),
          agentInfo: { name: "fake-acp", version: "1" },
        },
      });
    } else if (msg.method === "session/new") {
      log({ method: msg.method, params: msg.params });
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-session", models: { currentModelId: "fake", availableModels: [{ modelId: "fake", name: "Fake" }] } } });
    } else if (msg.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`,
    { mode: 0o755 },
  );
  return file;
}

async function negotiateFakeAcp(t, capability, extraEnv = {}) {
  const fixture = tempDir("pipi-mcp-acp-");
  const fake = writeFakeAcp(fixture);
  const logFile = path.join(fixture, "fake-log.jsonl");
  fs.writeFileSync(logFile, "");
  const bridge = startBridge(
    t,
    {
      cwd: fixture,
      agentId: "fake-acp",
      driver: "acp",
      runtimeMode: "full-access",
      orchestratorUrl: ORCHESTRATOR_URL,
      orchestratorToken: ORCHESTRATOR_TOKEN,
      customAgent: { id: "fake-acp", name: "Fake ACP", command: process.execPath, args: [fake] },
    },
    { ...extraEnv, FAKE_ACP_HTTP_CAPABILITY: capability, FAKE_ACP_MCP_LOG: logFile },
  );
  await bridge.ok("get_available_models");
  const created = fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((record) => record.method === "session/new");
  assert.ok(created, "fake ACP received session/new");
  return created.params?.mcpServers?.[0];
}

function writeFakeMiniMaxAcp(dir) {
  const file = path.join(dir, "fake-minimax-acp.mjs");
  const logFile = path.join(dir, "fake-minimax-log.jsonl");
  fs.writeFileSync(logFile, "");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
const logFile = process.env.FAKE_MINIMAX_ACP_LOG;
const log = (record) => fs.appendFileSync(logFile, JSON.stringify(record) + "\\n");
log({ event: "start", argv: process.argv.slice(2), minimaxKey: process.env.MINIMAX_API_KEY || "" });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
          agentInfo: { name: "fake-minimax-code", version: "1" },
        },
      });
    } else if (msg.method === "session/new") {
      log({ method: msg.method, params: msg.params });
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-minimax-session", models: { currentModelId: "fake", availableModels: [{ modelId: "fake", name: "Fake MiniMax" }] } } });
    } else if (msg.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`,
    { mode: 0o755 },
  );
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "mcode"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(file)} "$@"\n`, { mode: 0o755 });
  return { binDir, logFile };
}

function assertStdioAcpServer(server, { expectNodeFallback = false, expectedNativeBin } = {}) {
  assert.equal(server?.name, "pipi");
  assert.equal(server?.type, undefined);
  if (expectNodeFallback) {
    assert.equal(server?.command, process.execPath);
    assert.ok(server?.args?.[0]?.endsWith("pipi-mcp-stdio.mjs"), `expected stdio MCP script in ${JSON.stringify(server)}`);
  } else if (expectedNativeBin) {
    assert.equal(server?.command, expectedNativeBin);
    assert.deepEqual(server?.args, []);
  } else {
    const isNative = server?.command?.endsWith("pipi-mcp-stdio") || server?.command?.endsWith("pipi-mcp-stdio.exe");
    const isNode = server?.command === process.execPath && server?.args?.[0]?.endsWith("pipi-mcp-stdio.mjs");
    assert.ok(isNative || isNode, `expected native or Node stdio MCP proxy in ${JSON.stringify(server)}`);
  }
  assert.equal(server?.env?.find((entry) => entry.name === "PIPI_ORCHESTRATOR_URL")?.value, ORCHESTRATOR_URL);
  assert.equal(server?.env?.find((entry) => entry.name === "PIPI_ORCHESTRATOR_TOKEN")?.value, ORCHESTRATOR_TOKEN);
}

test("ACP agents advertising mcpCapabilities.http receive the daemon HTTP MCP endpoint", async (t) => {
  const server = await negotiateFakeAcp(t, "true");
  assert.deepEqual(server, {
    type: "http",
    name: "pipi",
    url: ORCHESTRATOR_URL,
    headers: [{ name: "Authorization", value: `Bearer ${ORCHESTRATOR_TOKEN}` }],
  });
  assert.ok(!JSON.stringify(server).includes("pipi-mcp-stdio"));
});

test("ACP agents without mcpCapabilities.http fall back to the stdio MCP proxy (native or Node)", async (t) => {
  const fakeNative = path.join(tempDir("pipi-native-mcp-"), "pipi-mcp-stdio");
  fs.writeFileSync(fakeNative, "#!/bin/sh\n", { mode: 0o755 });
  assertStdioAcpServer(await negotiateFakeAcp(t, "missing", { PIPI_MCP_STDIO_BIN: fakeNative }), { expectedNativeBin: fakeNative });
  assertStdioAcpServer(await negotiateFakeAcp(t, "false", { PIPI_MCP_STDIO_BIN: "node" }), { expectNodeFallback: true });
});

test("PIPI_FORCE_STDIO_MCP=1 keeps the stdio MCP proxy even when ACP HTTP is advertised", async (t) => {
  assertStdioAcpServer(await negotiateFakeAcp(t, "true", { PIPI_FORCE_STDIO_MCP: "1", PIPI_MCP_STDIO_BIN: "node" }), { expectNodeFallback: true });
});

test("ACP v2 session.mcp.http capability also negotiates the daemon HTTP MCP endpoint", async (t) => {
  const server = await negotiateFakeAcp(t, "v2");
  assert.equal(server?.type, "http");
  assert.equal(server?.url, ORCHESTRATOR_URL);
});

test("MiniMax Code's built-in preset launches `mcode acp` with MINIMAX_API_KEY and HTTP MCP", async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-minimax-acp-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const { binDir, logFile } = writeFakeMiniMaxAcp(fixture);
  const bridge = startBridge(
    t,
    {
      cwd: fixture,
      agentId: "minimax",
      driver: "acp",
      runtimeMode: "full-access",
      orchestratorUrl: ORCHESTRATOR_URL,
      orchestratorToken: ORCHESTRATOR_TOKEN,
    },
    {
      PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      PIPI_LOGIN_PATH: binDir,
      MINIMAX_API_KEY: "",
      FAKE_MINIMAX_ACP_LOG: logFile,
    },
  );
  fs.mkdirSync(path.join(bridge.home, "agent"), { recursive: true });
  fs.writeFileSync(path.join(bridge.home, "agent", "auth.json"), JSON.stringify({ "agent:minimax": { type: "api_key", key: "minimax-test-key" } }));

  await bridge.ok("get_available_models");
  const entries = fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const started = entries.find((entry) => entry.event === "start");
  assert.deepEqual(started?.argv, ["acp"]);
  assert.equal(started?.minimaxKey, "minimax-test-key");
  const created = entries.find((entry) => entry.method === "session/new");
  assert.deepEqual(created?.params?.mcpServers?.[0], {
    type: "http",
    name: "pipi",
    url: ORCHESTRATOR_URL,
    headers: [{ name: "Authorization", value: `Bearer ${ORCHESTRATOR_TOKEN}` }],
  });
});

function writeFakeJsonlAgent(dir, name, lines) {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ argv: process.argv.slice(2), pipiToken: process.env.PIPI_ORCHESTRATOR_TOKEN || "" }) + "\\n");
${lines.map((line) => `console.log(JSON.stringify(${JSON.stringify(line)}));`).join("\n")}
`,
    { mode: 0o755 },
  );
  return file;
}

async function runExternalFake(t, driver, fixtureLines, extraEnv = {}) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), `pipi-mcp-${driver}-`));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const bin = writeFakeJsonlAgent(fixture, `fake-${driver}.mjs`, fixtureLines);
  const logFile = path.join(fixture, "agent-log.jsonl");
  fs.writeFileSync(logFile, "");
  const bridge = startBridge(
    t,
    {
      cwd: fixture,
      agentId: driver,
      driver,
      runtimeMode: "full-access",
      binaryPath: bin,
      orchestratorUrl: ORCHESTRATOR_URL,
      orchestratorToken: ORCHESTRATOR_TOKEN,
    },
    { ...extraEnv, FAKE_AGENT_LOG: logFile },
  );
  await bridge.ok("prompt", { message: "check mcp" });
  await bridge.waitUntil(() => bridge.records.some((record) => record.type === "agent_settled"), "agent_settled");
  return fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const fakeClaudeLines = [
  { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "done" }] } },
  { type: "result", is_error: false },
];

async function runFakeClaude(t, extraEnv = {}) {
  const entries = await runExternalFake(t, "claude", fakeClaudeLines, extraEnv);
  const entry = entries.filter((item) => item.argv.includes("-p")).at(-1);
  assert.ok(entry, "fake Claude prompt invocation was logged");
  const at = entry.argv.indexOf("--mcp-config");
  assert.notEqual(at, -1, `missing --mcp-config in ${entry.argv.join(" ")}`);
  return JSON.parse(entry.argv[at + 1]).mcpServers?.pipi;
}

test("Claude Code receives streamable HTTP MCP configuration by default", async (t) => {
  const pipi = await runFakeClaude(t);
  assert.deepEqual(pipi, {
    type: "http",
    url: ORCHESTRATOR_URL,
    headers: { Authorization: `Bearer ${ORCHESTRATOR_TOKEN}` },
  });
  assert.ok(!JSON.stringify(pipi).includes("pipi-mcp-stdio.mjs"));
});

test("PIPI_FORCE_STDIO_MCP=1 keeps Claude Code on the stdio MCP proxy (native preferred, Node fallback)", async (t) => {
  const fakeNative = path.join(tempDir("pipi-claude-native-"), "pipi-mcp-stdio");
  fs.writeFileSync(fakeNative, "#!/bin/sh\n", { mode: 0o755 });
  const nativePipi = await runFakeClaude(t, { PIPI_FORCE_STDIO_MCP: "1", PIPI_MCP_STDIO_BIN: fakeNative });
  assert.equal(nativePipi?.command, fakeNative);
  assert.deepEqual(nativePipi?.args, []);
  assert.equal(nativePipi?.env?.PIPI_ORCHESTRATOR_URL, ORCHESTRATOR_URL);
  assert.equal(nativePipi?.env?.PIPI_ORCHESTRATOR_TOKEN, ORCHESTRATOR_TOKEN);
  assert.equal(nativePipi?.type, undefined);

  const nodePipi = await runFakeClaude(t, { PIPI_FORCE_STDIO_MCP: "1", PIPI_MCP_STDIO_BIN: "node" });
  assert.equal(nodePipi?.command, process.execPath);
  assert.ok(nodePipi?.args?.[0]?.endsWith("pipi-mcp-stdio.mjs"));
  assert.equal(nodePipi?.env?.PIPI_ORCHESTRATOR_URL, ORCHESTRATOR_URL);
  assert.equal(nodePipi?.env?.PIPI_ORCHESTRATOR_TOKEN, ORCHESTRATOR_TOKEN);
  assert.equal(nodePipi?.type, undefined);
});

const fakeCodexLines = [
  { type: "thread.started", thread_id: "codex-thread" },
  { type: "item.completed", item: { id: "answer", type: "agent_message", text: "done" } },
  { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
];

function codexOverrides(argv) {
  const out = new Map();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "-c") continue;
    const assignment = argv[i + 1];
    const eq = assignment.indexOf("=");
    out.set(assignment.slice(0, eq), assignment.slice(eq + 1));
    i++;
  }
  return out;
}

async function runFakeCodex(t, extraEnv = {}) {
  const entries = await runExternalFake(t, "codex", fakeCodexLines, extraEnv);
  const entry = entries.filter((item) => item.argv.includes("exec")).at(-1);
  assert.ok(entry, "fake Codex invocation was logged");
  return { overrides: codexOverrides(entry.argv), pipiToken: entry.pipiToken };
}

test("Codex receives native streamable HTTP MCP configuration with bearer token indirection", async (t) => {
  const { overrides, pipiToken } = await runFakeCodex(t);
  assert.equal(overrides.get("mcp_servers.pipi.url"), JSON.stringify(ORCHESTRATOR_URL));
  assert.equal(overrides.get("mcp_servers.pipi.bearer_token_env_var"), JSON.stringify("PIPI_ORCHESTRATOR_TOKEN"));
  assert.equal(pipiToken, ORCHESTRATOR_TOKEN);
  assert.equal(overrides.has("mcp_servers.pipi.command"), false);
  assert.equal(overrides.has("mcp_servers.pipi.args"), false);
  assert.ok(![...overrides.keys()].some((key) => key.includes("pipi-mcp-stdio")));
});

test("PIPI_FORCE_STDIO_MCP=1 keeps Codex on the stdio MCP proxy (native preferred, Node fallback)", async (t) => {
  const fakeNative = path.join(tempDir("pipi-codex-native-"), "pipi-mcp-stdio");
  fs.writeFileSync(fakeNative, "#!/bin/sh\n", { mode: 0o755 });
  const nativeRes = await runFakeCodex(t, { PIPI_FORCE_STDIO_MCP: "1", PIPI_MCP_STDIO_BIN: fakeNative });
  assert.equal(nativeRes.overrides.get("mcp_servers.pipi.command"), JSON.stringify(fakeNative));
  assert.equal(nativeRes.overrides.get("mcp_servers.pipi.args"), JSON.stringify([]));
  assert.equal(nativeRes.overrides.get("mcp_servers.pipi.env.PIPI_ORCHESTRATOR_URL"), JSON.stringify(ORCHESTRATOR_URL));
  assert.equal(nativeRes.overrides.get("mcp_servers.pipi.env.PIPI_ORCHESTRATOR_TOKEN"), JSON.stringify(ORCHESTRATOR_TOKEN));
  assert.equal(nativeRes.overrides.has("mcp_servers.pipi.url"), false);

  const { overrides } = await runFakeCodex(t, { PIPI_FORCE_STDIO_MCP: "1", PIPI_MCP_STDIO_BIN: "node" });
  assert.equal(overrides.get("mcp_servers.pipi.command"), JSON.stringify(process.execPath));
  assert.ok(overrides.get("mcp_servers.pipi.args")?.includes("pipi-mcp-stdio.mjs"));
  assert.equal(overrides.get("mcp_servers.pipi.env.PIPI_ORCHESTRATOR_URL"), JSON.stringify(ORCHESTRATOR_URL));
  assert.equal(overrides.get("mcp_servers.pipi.env.PIPI_ORCHESTRATOR_TOKEN"), JSON.stringify(ORCHESTRATOR_TOKEN));
  assert.equal(overrides.has("mcp_servers.pipi.url"), false);
});
