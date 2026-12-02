// Qoder CLI's built-in ACP preset through the bridge: qodercli first / qoder
// fallback, `--acp`, pipi's MCP server, model discovery, and snake_case modes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");

function writeFakeQoder(home) {
  const fake = path.join(home, "fake-qoder-acp.mjs");
  fs.writeFileSync(fake, `import fs from "node:fs";
const logFile = process.env.FAKE_QODER_LOG;
const log = (rec) => fs.appendFileSync(logFile, JSON.stringify(rec) + "\\n");
log({ argv: process.argv.slice(2) });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (!msg.id) continue;
    log({ method: msg.method, params: msg.params });
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "qoder-cli", title: "Qoder CLI", version: "1.1.103" }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "qoder-session", modes: { currentModeId: "default", availableModes: [
        { id: "default", name: "Default" }, { id: "accept_edits", name: "Accept Edits" }, { id: "bypass_permissions", name: "Bypass Permissions" }
      ] }, models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "Auto" }] } } });
    } else if (msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: { modeId: msg.params.modeId } });
    } else if (msg.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`);
  return fake;
}

function makeBin(home, fake, names) {
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const file = path.join(binDir, name);
    fs.writeFileSync(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
  }
  return binDir;
}

function startBridge(t, { mode = "auto-accept-edits", names = ["qodercli"] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-qoder-acp-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fake = writeFakeQoder(home);
  const binDir = makeBin(home, fake, names);
  const logFile = path.join(home, "fake.jsonl");
  fs.writeFileSync(logFile, "");
  const config = { cwd: home, agentId: "qoder", driver: "acp", runtimeMode: mode, orchestratorUrl: "http://127.0.0.1:9999/mcp", orchestratorToken: "secret" };
  const env = { ...process.env, PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`, PI_CODING_AGENT_DIR: path.join(home, "agent"), HOME: home, FAKE_QODER_LOG: logFile };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify(config)], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  const waits = new Map();
  let seq = 0, buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      let rec; try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type === "response" && waits.has(rec.id)) { waits.get(rec.id)(rec); waits.delete(rec.id); }
    }
  });
  const send = (command) => new Promise((resolve, reject) => {
    const id = `q${++seq}`;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${command.type}`)), 8000);
    waits.set(id, (rec) => { clearTimeout(timer); resolve(rec); });
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
  });
  const ok = async (command) => {
    const res = await send(command);
    assert.equal(res.success, true, res.error);
    return res.data;
  };
  const logRecords = () => fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { ok, logRecords, binDir };
}

test("qodercli launches as qodercli --acp with pipi MCP and accept_edits mapped", async (t) => {
  const bridge = startBridge(t);
  const { models } = await bridge.ok({ type: "get_available_models" });
  assert.equal(models[0]?.id, "auto");
  const records = bridge.logRecords();
  assert.deepEqual(records.find((r) => r.argv)?.argv, ["--acp"]);
  const created = records.find((r) => r.method === "session/new");
  assert.equal(created?.params?.mcpServers?.[0]?.name, "pipi");
  assert.equal(created?.params?.mcpServers?.[0]?.env?.find((e) => e.name === "PIPI_ORCHESTRATOR_TOKEN")?.value, "secret");
  const mode = records.find((r) => r.method === "session/set_mode");
  assert.equal(mode?.params?.modeId, "accept_edits");
});

test("qoder is the fallback executable and bypass_permissions maps full-access", async (t) => {
  const bridge = startBridge(t, { mode: "full-access", names: ["qoder"] });
  await bridge.ok({ type: "get_available_models" });
  const records = bridge.logRecords();
  assert.deepEqual(records.find((r) => r.argv)?.argv, ["--acp"]);
  assert.equal(records.find((r) => r.method === "session/set_mode")?.params?.modeId, "bypass_permissions");
});
