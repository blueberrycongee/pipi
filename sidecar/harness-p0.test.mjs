// Multi-agent harness P0 hardening contracts: exact wire/CLI regressions from the 29-engine audit.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { codexExecArgs } from "./codex-app-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");
const read = (name) => fs.readFileSync(path.join(__dirname, name), "utf8");
const tmpdir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function startBridge(t, config, envExtra = {}) {
  const home = tmpdir("pipi-p0-bridge-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, PIPI_HOME: path.join(home, "pipi"), PI_CODING_AGENT_DIR: path.join(home, "agent"), ...envExtra };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify({ cwd: home, runtimeMode: "full-access", ...config })], { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const records = [];
  const waits = new Map();
  let watchers = [];
  let seq = 0;
  let buffer = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr = `${stderr}${chunk}`.slice(-3000)));
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type === "response" && waits.has(rec.id)) {
        waits.get(rec.id)(rec);
        waits.delete(rec.id);
        continue;
      }
      records.push(rec);
      watchers = watchers.filter((w) => !w());
    }
  });
  const send = (command) => new Promise((resolve, reject) => {
    const id = `p0_${++seq}`;
    const timer = setTimeout(() => reject(new Error(`timeout ${command.type}: ${stderr}`)), 8000);
    waits.set(id, (rec) => { clearTimeout(timer); resolve(rec); });
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
  });
  const waitFor = (pred, label, ms = 8000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`waited for ${label}: ${JSON.stringify(records.map((r) => r.type))}; ${stderr}`)), ms);
    const check = () => {
      if (!pred()) return false;
      clearTimeout(timer);
      resolve();
      return true;
    };
    if (!check()) watchers.push(check);
  });
  return { home, records, send, waitFor, settles: (n = 1) => waitFor(() => records.filter((r) => r.type === "agent_settled").length >= n, `settle ${n}`) };
}

function writeExecutable(file, code) {
  fs.writeFileSync(file, code, { mode: 0o755 });
  return file;
}

function writeFakeAcp(home) {
  const script = path.join(home, "fake-acp.mjs");
  const logFile = path.join(home, "acp-log.jsonl");
  fs.writeFileSync(logFile, "");
  writeExecutable(script, `import fs from "node:fs";
const log=(r)=>fs.appendFileSync(${JSON.stringify(logFile)},JSON.stringify(r)+"\\n");
const send=(o)=>process.stdout.write(JSON.stringify(o)+"\\n");
let buf="";
process.stdin.setEncoding("utf8");
process.stdin.on("data",(c)=>{buf+=c;for(let at=buf.indexOf("\\n");at>=0;at=buf.indexOf("\\n")){const line=buf.slice(0,at);buf=buf.slice(at+1);if(!line.trim())continue;const msg=JSON.parse(line);if(msg.method)log({method:msg.method,params:msg.params});
 if(msg.method==="initialize")send({jsonrpc:"2.0",id:msg.id,result:{protocolVersion:2,agentInfo:{name:"fake-p0-acp",version:"1"},agentCapabilities:{loadSession:true,sessionCapabilities:{resume:null,close:null}}}});
 else if(msg.method==="session/new"){
  const modes=[
   {id:"execution-environment",category:"mode",currentValue:"local",options:[{value:"local",name:"Local"},{value:"sandbox",name:"Sandbox"}]},
   {id:"permission",category:"mode",currentValue:"default",options:[{value:"default",name:"Default"},{value:"bypass",name:"Bypass"}]}
  ];
  send({jsonrpc:"2.0",id:msg.id,result:{sessionId:"s_acp",models:{currentModelId:"m1",availableModels:[{modelId:"m1",name:"Model 1"}]},configOptions:modes}});
 } else if(msg.method==="session/set_config_option")send({jsonrpc:"2.0",id:msg.id,result:{configOptions:[]}});
 else if(msg.method==="session/prompt"){
  const update=(u)=>send({jsonrpc:"2.0",method:"session/update",params:{sessionId:msg.params.sessionId,update:u}});
  update({sessionUpdate:"notice",notice:{level:"error",title:"ACP provider rejected the request",message:"rate limit backend detail"}});
  update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}});
  send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"end_turn"}});
 } else if(msg.id!==undefined)send({jsonrpc:"2.0",id:msg.id,result:{}});
}});
`);
  const readLog = () => fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { script, readLog };
}

test("P0-3/P0-4/P1-1 ACP skips redundant set_model, picks the real permission mode option, advertises Copilot interactive, and surfaces notices", async (t) => {
  const home = tmpdir("pipi-p0-acp-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fake = writeFakeAcp(home);
  const bridge = startBridge(t, {
    agentId: "copilot",
    driver: "acp",
    customAgent: { id: "copilot", name: "Copilot fixture", command: process.execPath, args: [fake.script] },
  });
  assert.equal((await bridge.send({ type: "get_available_models" })).success, true);
  await bridge.waitFor(() => fake.readLog().some((r) => r.method === "session/set_config_option"), "permission mode push");
  const log = fake.readLog();
  const init = log.find((r) => r.method === "initialize");
  assert.deepEqual(init?.params?.clientCapabilities?._meta, { "github.com/copilot": { interactive: true } });
  assert.equal(log.some((r) => r.method === "session/set_model"), false, "currentModelId already matched: redundant experimental set_model must stay off the wire");
  const modePush = log.find((r) => r.method === "session/set_config_option");
  assert.equal(modePush?.params?.configId, "permission", "the second permission mode select wins over execution-environment");
  assert.equal(modePush?.params?.value, "bypass");

  assert.equal((await bridge.send({ type: "prompt", message: "notice" })).success, true);
  await bridge.settles(1);
  const text = bridge.records.filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta").map((r) => r.assistantMessageEvent.delta).join("");
  assert.match(text, /ACP provider rejected the request: rate limit backend detail/);
});

function writeJsonlCli(home, name, lines, { waitEof = false, logArgv = false } = {}) {
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const script = path.join(home, `${name}.mjs`);
  const argvLog = path.join(home, `${name}-argv.jsonl`);
  fs.writeFileSync(argvLog, "");
  writeExecutable(script, `import fs from "node:fs";
const emit=()=>{for(const line of ${JSON.stringify(lines)})console.log(JSON.stringify(line));process.exit(0)};
${logArgv ? `fs.appendFileSync(${JSON.stringify(argvLog)},JSON.stringify(process.argv.slice(2))+"\\n");` : ""}
${waitEof ? 'process.stdin.resume();process.stdin.on("end",emit);' : "emit();"}
`);
  fs.writeFileSync(path.join(binDir, name), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
  return { binDir, argvLog };
}

test("P0-5/P0-6 Claude filters parent_tool_use_id sidechains and closed stream buffers do not drop fallback blocks; opencode stdin EOF cannot hang", async (t) => {
  const home = tmpdir("pipi-p0-claude-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const claudeLines = [
    { type: "system", session_id: "claude_s" },
    { type: "stream_event", session_id: "claude_s", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Parent A" } } },
    { type: "stream_event", session_id: "claude_s", parent_tool_use_id: "task_1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "CHILD-LEAK" } } },
    { type: "assistant", session_id: "claude_s", message: { id: "m1", content: [{ type: "text", text: "Parent A" }, { type: "tool_use", id: "toolu1", name: "Read", input: { file_path: "a.txt" } }] } },
    { type: "assistant", session_id: "claude_s", parent_tool_use_id: "task_1", message: { id: "child", content: [{ type: "text", text: "CHILD-ASSIST" }] } },
    { type: "user", session_id: "claude_s", parent_tool_use_id: "task_1", message: { content: [{ type: "tool_result", tool_use_id: "childtool", content: "CHILD-RESULT" }] } },
    { type: "user", session_id: "claude_s", message: { content: [{ type: "tool_result", tool_use_id: "toolu1", content: "read ok" }] } },
    { type: "assistant", session_id: "claude_s", message: { id: "m2", content: [{ type: "text", text: " + post-close fallback" }] } },
    { type: "result", session_id: "claude_s", is_error: false, result: "" },
  ];
  const claude = writeJsonlCli(home, "claude", claudeLines);
  const bridge = startBridge(t, { agentId: "claude", driver: "claude" }, { PATH: `${claude.binDir}${path.delimiter}/usr/bin${path.delimiter}/bin` });
  assert.equal((await bridge.send({ type: "prompt", message: "go" })).success, true);
  await bridge.settles(1);
  const { data } = await bridge.send({ type: "get_messages" });
  const serialized = JSON.stringify(data.messages);
  assert.equal(serialized.includes("CHILD-LEAK"), false);
  assert.equal(serialized.includes("CHILD-ASSIST"), false);
  assert.equal(serialized.includes("CHILD-RESULT"), false);
  assert.match(serialized, /post-close fallback/, "closing a streamed text block resets textBuf so a later non-streamed assistant block survives");

  const ocHome = tmpdir("pipi-p0-oc-");
  t.after(() => fs.rmSync(ocHome, { recursive: true, force: true }));
  const oc = writeJsonlCli(ocHome, "opencode", [{ type: "text", part: { text: "opencode ok" } }], { waitEof: true });
  const ocBridge = startBridge(t, { agentId: "opencode", driver: "opencode" }, { PATH: `${oc.binDir}${path.delimiter}/usr/bin${path.delimiter}/bin` });
  assert.equal((await ocBridge.send({ type: "prompt", message: "go" })).success, true);
  await ocBridge.settles(1);
});

test("P0-7 Cursor parses nested tool_call payloads, captures session_id, resumes, and surfaces result errors", async (t) => {
  const home = tmpdir("pipi-p0-cursor-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = path.join(home, "cursor-agent.mjs");
  const argvLog = path.join(home, "cursor-argv.jsonl");
  fs.writeFileSync(argvLog, "");
  writeExecutable(script, `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(argvLog)},JSON.stringify(process.argv.slice(2))+"\\n");
const error=process.argv.includes("fail");
const lines=[
 {type:"system",session_id:"cursor_s"},
 {type:"thinking",thinking:"cursor thought"},
 {type:"assistant",message:{content:[{type:"text",text:error?"failing":"cursor ok"}]}},
 {type:"tool_call",subtype:"started",call_id:"c1",tool_call:{shellToolCall:{args:{command:"npm test"}}}},
 {type:"tool_call",subtype:"completed",call_id:"c1",tool_call:{shellToolCall:{output:"tests pass"}}},
 {type:"result",is_error:error,result:error?"provider exploded":"",usage:{inputTokens:1,outputTokens:1}}
];
for(const line of lines)console.log(JSON.stringify(line));
`);
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "cursor-agent"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin` };
  const bridge = startBridge(t, { agentId: "cursor", driver: "cursor" }, env);
  assert.equal((await bridge.send({ type: "prompt", message: "go" })).success, true);
  await bridge.settles(1);
  let serialized = JSON.stringify(bridge.records);
  assert.match(serialized, /cursor thought/);
  assert.match(serialized, /npm test/);
  assert.match(serialized, /tests pass/);

  assert.equal((await bridge.send({ type: "prompt", message: "fail" })).success, true);
  await bridge.settles(2);
  const argv = fs.readFileSync(argvLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const resume = argv[1] || [];
  const at = resume.indexOf("--resume");
  assert.equal(resume[at + 1], "cursor_s");
  const end = [...bridge.records].reverse().find((r) => r.type === "message_end" && r.message?.role === "assistant");
  assert.equal(end.message.stopReason, "error");
  assert.match(end.message.errorMessage || "", /provider exploded/);
});

test("P0-8 codex exec omits service_tier for Standard and foreign app-server notifications are filtered", () => {
  const args = codexExecArgs({ serviceTier: null, runtimeMode: "full-access" });
  assert.equal(args.some((arg, i) => arg === "-c" && String(args[i + 1]).startsWith("service_tier=")), false);
  const src = read("external-agent.mjs");
  assert.match(src, /params\.threadId !== active\.threadId\) return;/);
  assert.match(src, /notificationTurnId !== active\.turnId\) return;/);
});

test("P0-1/P0-9/P0-10 daemon and ACP lifetime contracts stay pinned", () => {
  const daemon = read("pipi-daemon.mjs");
  assert.match(daemon, /for \(const entry of pool\.values\(\)\)[\s\S]{0,240}pooled: true/);
  assert.match(daemon, /if \(caller\.pooled\) throw new Error\("pooled standby session is not allocated yet"\)/);
  assert.match(daemon, /IMAGE_TRANSPORT_DRIVERS = new Set\(\["pi", "claude", "acp", "codex"\]\)/);
  const signal = /function signalProcessTree\(proc, signal\) \{([\s\S]*?)\n\}/.exec(daemon)?.[1] || "";
  const normalizedSignal = signal.replace(/\s+/g, " ").trim();
  assert.match(normalizedSignal, /try \{ if \(proc\.pid\) process\.kill\(-proc\.pid, signal\); else proc\.kill\(signal\); \} catch \{ try \{ proc\.kill\(signal\); \} catch \{\} \}$/, "process-group SIGTERM may fall back to direct kill, but never sends both");
  assert.match(daemon, /session\.pendingPrompts\?\.add\(promptId\)/);
  assert.match(daemon, /target\.pendingPrompts\?\.add\(promptId\)/);
  assert.match(daemon, /disposition === "handled"/);
  assert.match(daemon, /record\.success === false \? "failed" : "idle"/);

  const external = read("external-agent.mjs");
  assert.match(external, /stdinPayload === undefined \? "ignore" : "pipe"/);
  assert.match(external, /Boolean\(acpSessionCaps\?\.close\)/);
  assert.match(external, /Boolean\(acpSessionCaps\?\.resume\)/);
  assert.match(external, /!sess && acpLoadSession/);
  assert.match(external, /acpLoadingSessionId = nativeThreadId/);

  const probe = read("probe-agents-core.mjs");
  const amp = /id: "amp",[\s\S]*?skipVersion: true/.test(probe);
  const vibe = /id: "vibe",[\s\S]*?skipVersion: true/.test(probe);
  assert.equal(amp && vibe, true, "amp-acp and vibe-acp skip hanging --version probes");
});
