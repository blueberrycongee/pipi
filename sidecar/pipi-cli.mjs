// The `pipi` command line (`sidecar/pipi-cli.mjs`):
//
//   pipi agents                        list agent harnesses
//   pipi sessions                      list sessions (id, status, title)
//   pipi start --agent claude --title "T" --cwd . "task"   start a session (prints its id)
//   pipi send <id> "message"           message a session (queues while it works)
//   pipi read <id>                     a session's state and last answer
//   pipi pip ["message"]               talk to your Super Agent (started on first use)
//   pipi stop [--force] <id>           abort its run (and its children's); --force kills at once
//   pipi wait <id>                     block until the session settles; print the answer
//   pipi serve [--port n] [--pair]     keep this computer reachable headlessly
//   pipi devices                       list mesh computers and paired devices
//   pipi beta mobile on|off|status     manage the desktop Mobile Beta gate
//   pipi pair <link-or-code>           pair another computer into the mesh
//   pipi emit <topic> [--text ..]      publish an event; matching topic triggers wake their targets
//   pipi triggers [list|enable|…]      list and manage automations
//   pipi events                        what the triggers saw lately, and what became of it
//   pipi mcp-config                    print an MCP server config for agents not launched by pipi
//   pipi install                       install `pipi` itself into ~/.local/bin
//   pipi uninstall [--purge-data] [--dry-run]  remove `pipi` CLI shim (and optionally all pipi-owned data)
//
// Session commands are control-channel calls against the session daemon
// (`daemon-client.mjs` starts it detached when absent). `serve`/`pair` speak to
// the standalone remote host's loopback control channel instead.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { alternateDaemonHomes, connectDaemon, daemonHome, daemonStarting } from "./daemon-client.mjs";
import { planPipiDataPurge, purgePipiData, uninstallPipiCli } from "./cli-install.mjs";
import { defaultPipiAppDataDir } from "./env-paths.mjs";
import { formatPairingCode } from "./remote-protocol.mjs";
import { ensureRemoteHost, hostControlFile, RemoteHostControl } from "./remote-host-client.mjs";
import { loadPeers, meshDataDirForDaemonHome, pairPeer } from "./mesh-client.mjs";
import { readMobileBeta, resolveMobileBetaDataDir, writeMobileBeta } from "./mobile-beta.mjs";

const argv = process.argv.slice(2);
let home;
let dataDir;
let betaDataDir;

/**
 * Removes global `--home` arguments from the command line. The last one wins:
 * older installed shims may prepend their install-time home before the user's
 * own arguments, and an explicit later `--home` must override that default.
 */
export function extractHomeArgs(args) {
  const stripped = [];
  let home;
  let error;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--home") {
      if (i + 1 >= args.length) {
        error = "--home needs a directory";
        continue;
      }
      home = args[++i];
      if (!home) error = "--home needs a directory";
    } else if (arg.startsWith("--home=")) {
      home = arg.slice("--home=".length);
      if (!home) error = "--home needs a directory";
    } else {
      stripped.push(arg);
    }
  }
  return { args: stripped, home, error };
}

const USAGE = `usage:
  pipi agents
  pipi sessions
  pipi start --agent <id> --title <title> [--cwd <dir>] [--worktree] [--mode <mode>] [--model <m>] [--thinking <t>] <task>
  pipi send [--from <label>] <session> <message>
  pipi read <session>
  pipi pip [--agent <id>] [--from <label>] [<message>]
  pipi stop [--force] <session>
  pipi wait <session>
  pipi serve [--port <port>] [--cloud-url <url>] [--cloud-token <token>] [--relay-invite <token>] [--pair] [--name <name>]
  pipi devices [--json]
  pipi pair <link-or-code> [--address <host:port>]
  pipi beta mobile on|off|status
  pipi emit <topic> [--text <msg>] [--json <json>] [--file <path>...] [--dedup <key>]
  pipi triggers [list | create --name <n> (--every <min> | --cron <expr> | --at <iso>) --prompt <text> [--persona <id> | --session <id>] [--once] [--no-skip-busy] [--missed skip|fire-once] | enable <id> | disable <id> | test <id> [--mode baseline|dry-run|fire] | rm <id> | pause-all | resume-all]
  pipi events [--trigger <id>] [--limit 20]
  pipi mcp-config
  pipi install
  pipi uninstall [--purge-data] [--dry-run] [--json]

options:
  --home <dir>   the session daemon's home (last occurrence wins; PIPI_HOME is honored otherwise)
`;

function flags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--worktree") out.worktree = true;
    else if (arg === "--no-worktree") out.worktree = false;
    else if (arg === "--force") out.force = true;
    else if (arg === "--pair") out.pair = true;
    else if (arg === "--purge-data") out.purgeData = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--json") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out.json = next;
        i++;
      } else {
        out.json = true;
      }
    }
    else if (arg === "--file") (out.files ??= []).push(args[++i]);
    else if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) out[body.slice(0, eq)] = body.slice(eq + 1);
      else out[body] = args[++i];
    } else {
      out._.push(arg);
    }
  }
  return out;
}

let seq = 0;
const pending = new Map();
let channel;

function call(type, payload = {}) {
  const id = `c${++seq}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    channel.send({ id, type, ...payload });
  });
}

const print = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`);
const fail = (error) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
};

const attributionFlags = (f) => {
  const fromSessionId = String(process.env.PIPI_SESSION_ID || "").trim();
  const fromLabel = typeof f.from === "string" ? f.from.trim() : "";
  return {
    ...(fromSessionId ? { fromSessionId } : {}),
    ...(fromLabel ? { fromLabel } : {}),
  };
};

export function formatSendReceipt(res) {
  const target = res.sessionId || res.id || "session";
  const status = res.status ? ` (${res.status})` : "";
  const reviving = res.queued && (res.delivery === "reviving" || res.status === "failed" || res.status === "interrupted");
  const verb = !res.queued ? "delivered to" : reviving ? "reviving and queued for" : "queued for";
  return `${verb} ${target}${status}`;
}

const oneLine = (text) => String(text || "").replace(/\s+/g, " ").trim();

export function sendReceiptWarning(res) {
  const status = String(res?.status || "");
  const failed = status === "failed" || status === "interrupted";
  if (!failed && !res?.lastError) return undefined;
  const detail = res.lastError ? ` (${oneLine(res.lastError).slice(0, 240)})` : "";
  if (failed) return `warning: target session was ${status}${detail}${res.queued ? " — reviving" : ""}`;
  return `warning: target session reported a recent error${detail}`;
}

function warnSendReceipt(res) {
  const warning = sendReceiptWarning(res);
  if (warning) process.stderr.write(`${warning}\n`);
}

export function personaDeliveryWarning(persona, res) {
  const status = String(res?.status || persona?.status || "");
  const lastError = res?.lastError || persona?.error || "";
  const failed = status === "failed" || status === "interrupted";
  if (!failed && !lastError) return undefined;
  const detail = lastError ? ` (${oneLine(lastError).slice(0, 240)})` : "";
  return `warning: persona ${persona.id} (${persona.title}) was ${status || "unhealthy"}${detail} — reviving and delivering`;
}

function warnPersonaDelivery(persona, res) {
  const warning = personaDeliveryWarning(persona, res);
  if (warning) process.stderr.write(`${warning}\n`);
  else warnSendReceipt(res);
}

function warnAlternateDaemonHomes(resolvedHome) {
  const others = alternateDaemonHomes(resolvedHome).filter((candidate) => {
    try {
      return fs.existsSync(path.join(candidate, "daemon.json"));
    } catch {
      return false;
    }
  });
  if (others.length) process.stderr.write(`note: multiple pipi daemon homes detected; using ${resolvedHome}; other daemon state exists at ${others.join(", ")}\n`);
}

async function connectSessionDaemon() {
  channel = await connectDaemon({ home, kind: "cli" });
  let ready;
  const readyPromise = new Promise((resolve) => (ready = resolve));
  channel.onLine((msg) => {
    if (msg.type === "hello" && !channel._greeted) {
      channel._greeted = true;
      ready(msg);
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const w = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") w.reject(new Error(msg.error));
      else w.resolve(msg);
    }
  });
  channel.conn.on("error", fail);
  await readyPromise;
}

function readRemoteHostState() {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "remote", "host.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function controlEvents(control, ms = 250) {
  return new Promise((resolve) => {
    const events = [];
    const handler = (line) => {
      try {
        events.push(JSON.parse(line));
      } catch {}
    };
    control.onLine(handler);
    setTimeout(() => {
      control.removeLineHandler(handler);
      resolve(events);
    }, ms).unref?.();
  });
}

function waitForControlEvent(control, type, where = () => true, ms = 5_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      control.removeLineHandler(handler);
      reject(new Error(`no "${type}" event from the remote host`));
    }, ms);
    timer.unref?.();
    const handler = (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type !== type || !where(event)) return;
      clearTimeout(timer);
      control.removeLineHandler(handler);
      resolve(event);
    };
    control.onLine(handler);
  });
}

async function serveCommand(f) {
  const cloudUrl = f["cloud-url"] || process.env.PIPI_CLOUD_URL;
  const cloudToken = f["cloud-token"] || process.env.PIPI_CLOUD_TOKEN;
  const relayInvite = f["relay-invite"] || process.env.PIPI_RELAY_INVITE;
  const config = {
    dataDir,
    ...(Number(f.port) > 0 ? { port: Number(f.port) } : {}),
    ...(f.name ? { name: f.name } : {}),
    ...(f.role ? { role: f.role } : { role: "headless" }),
    ...(cloudUrl ? { cloudUrl, cloudToken } : {}),
  };
  const { control, launched } = await ensureRemoteHost(config);
  const readyPromise = waitForControlEvent(control, "ready", () => true, 1_500).catch(() => undefined);
  const configure = { type: "configure" };
  if (f.name) configure.name = f.name;
  if (cloudUrl) configure.cloud = { url: cloudUrl, token: cloudToken };
  if (Object.keys(configure).length > 1) control.send(configure);
  if (f.pair) control.send({ type: "pairing_start", ...(relayInvite ? { relayInvite } : {}), allowComputerRole: true });
  const ready = await readyPromise;
  let pairing;
  if (f.pair) pairing = await waitForControlEvent(control, "pairing", (event) => typeof event.code === "string", 5_000);
  const name = f.name || ready?.name || os.hostname().replace(/\.local$/, "") || "pipi computer";
  print(`${launched ? "started" : "attached"}: ${name} (${ready?.hostId || control.record.hostId})`);
  print(`listening: ${ready?.port || control.record.listenPort}`);
  print(`control: 127.0.0.1:${control.record.port}`);
  if (pairing) {
    print(`pairing code: ${formatPairingCode(pairing.code)}`);
    print(`pairing link: ${pairing.link}`);
  }
  control.close();
}

async function devicesCommand(f) {
  await connectSessionDaemon();
  const res = await call("tool", { name: "devices_list", args: {} });
  const mesh = res.result?.devices ?? [];
  let paired = [];
  try {
    const control = await RemoteHostControl.connect(dataDir, 800);
    const events = await controlEvents(control, 150);
    paired = events.findLast?.((event) => event.type === "devices")?.devices ?? [];
    control.close();
  } catch {
    const state = readRemoteHostState();
    paired = Array.isArray(state?.devices) ? state.devices.map(({ key: _key, ...device }) => device) : [];
  }
  if (f.json) {
    print({ devices: mesh, pairedDevices: paired, peers: loadPeers(dataDir).map(({ key: _key, ...peer }) => peer) });
    return;
  }
  const lines = [];
  lines.push("mesh computers:");
  for (const device of mesh) {
    lines.push(`  ${device.id}\t${device.online ? "online" : "offline"}\t${device.role || "desktop"}\t${device.name}${device.self ? " (this computer)" : ""}`);
  }
  if (!mesh.length) lines.push("  (none)");
  lines.push("paired remote devices:");
  for (const device of paired) {
    lines.push(`  ${device.id}\t${device.online ? "online" : "offline"}\t${device.role || "mobile"}\t${device.name}`);
  }
  if (!paired.length) lines.push("  (none)");
  print(lines.join("\n"));
}

async function pairCommand(f) {
  const input = f._[0];
  if (!input) fail(new Error("usage: pipi pair <link-or-code> [--address <host:port>]"));
  const peer = await pairPeer({
    dataDir,
    input,
    address: f.address,
    code: input,
    role: f.role === "headless" ? "headless" : "desktop",
    name: f.name,
  });
  print(`paired: ${peer.name} (${peer.id})`);
  if (peer.addresses.length) print(`addresses: ${peer.addresses.join(", ")}`);
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function legacyServiceMatches(pid, dir, host) {
  if (!process.getuid) return false;
  try {
    const command = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "uid=,command="], { encoding: "utf8", timeout: 1_000 }).trim();
    if (Number(command.split(/\s+/, 1)[0]) !== process.getuid()) return false;
    if (!host) return command.endsWith(`/pipi-daemon.mjs --home ${dir}`);
    const args = command.match(/\/remote-host\.mjs (\{.*\}) --standalone$/);
    return args && JSON.parse(args[1]).dataDir === dir;
  } catch {
    return false;
  }
}

async function verifyService({ file, host, dir }) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  const parent = fs.lstatSync(path.dirname(file));
  const invalid = new Error(`Cannot verify the pipi service at ${file}. Data was not removed.`);
  if (!stat.isFile() || stat.nlink !== 1 || !parent.isDirectory() || stat.size > 16_384) throw invalid;
  if (process.getuid && (stat.uid !== process.getuid() || parent.uid !== process.getuid() || (stat.mode & 0o077))) throw invalid;
  const raw = fs.readFileSync(file, "utf8");
  let control;
  try {
    const record = JSON.parse(raw);
    const { pid, token } = record;
    const port = host ? record.port : record.controlPort;
    const legacy = record.controlFile === undefined;
    if (!legacy && record.controlFile !== file) throw invalid;
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) throw invalid;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw invalid;
    if (typeof token !== "string" || !token) throw invalid;
    if (!processAlive(pid)) {
      await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: "127.0.0.1", port });
        socket.once("error", (error) => error.code === "ECONNREFUSED" ? resolve() : reject(invalid));
        socket.once("connect", () => socket.destroy(invalid));
        socket.setTimeout(1_000, () => socket.destroy(invalid));
      });
      return { stale: stat };
    }
    if (legacy && !legacyServiceMatches(pid, dir, host)) throw invalid;
    control = await RemoteHostControl.connectRecord({ port, token }, 2_000, { kind: "ui", controlOnly: true });
    const hello = control.hello;
    if (hello.controlFile !== record.controlFile) throw invalid;
    if (host && (hello.standalone !== true || !record.hostId || hello.hostId !== record.hostId || hello.listenPort !== record.listenPort)) throw invalid;
    if (host || !legacy) {
      if (hello.pid !== pid || hello.controlPort !== port) throw invalid;
    } else if (!Array.isArray(hello.sessions) || !hello.config || !hello.sync?.epoch) throw invalid;
    return { control, pid, raw };
  } catch {
    control?.socket.destroy();
    throw invalid;
  }
}

async function waitForService(file, pending, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (await pending()) {
    if (Date.now() >= deadline) throw new Error(`Could not confirm service state at ${file}. Data was not removed.`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function stopPipiServices(options, stoppedHosts, stoppedDaemons) {
  let plan = await planPipiDataPurge(options);
  const planned = (file) => plan.items.some((item) => file === item.path || file.startsWith(item.path + path.sep));
  const hasPlannedSibling = (file) => plan.items.some((item) => item.path.startsWith(path.dirname(file) + path.sep));
  const cliHome = path.join(os.homedir(), ".pipi");
  const roots = new Set([plan.appDataDir, cliHome, dataDir]);
  const daemons = new Set([path.resolve(home), cliHome, path.join(plan.appDataDir, "daemon-dev")]);
  const services = [];
  for (const dir of roots) {
    const hostFile = hostControlFile(dir);
    const daemonDir = path.join(dir, "daemon");
    const controls = [hostFile, path.join(daemonDir, "daemon.json")];
    if (controls.some(hasPlannedSibling)) {
      for (const file of controls) {
        if (planned(file)) continue;
        const parent = fs.lstatSync(path.dirname(file), { throwIfNoEntry: false });
        if (parent?.isSymbolicLink() || fs.lstatSync(file, { throwIfNoEntry: false })) {
          throw new Error(`Cannot verify service ownership at ${file}. Data was not removed.`);
        }
      }
    }
    services.push({ file: hostFile, dir, host: true });
    daemons.add(daemonDir);
  }
  for (const dir of daemons) services.push({ file: path.join(dir, "daemon.json"), dir, host: false });
  const checked = [];
  try {
    for (const service of services) {
      const { dir, file, host } = service;
      if (!host && (planned(file) || planned(hostControlFile(path.dirname(dir)))) && await daemonStarting(dir)) {
        await waitForService(file, () => daemonStarting(dir), 11_000);
        plan = await planPipiDataPurge(options);
      }
      if (planned(file)) checked.push({ ...service, ...(await verifyService(service)) });
    }
    for (const { control, file, raw, pid, dir, host } of checked) {
      if (!control) continue;
      if (!planned(file) || fs.readFileSync(file, "utf8") !== raw) throw new Error(`Service changed during uninstall: ${file}`);
      control.send(host ? { type: "shutdown" } : { type: "shutdown_now", id: "uninstall" });
      await waitForService(file, () => processAlive(pid) || fs.existsSync(file));
      (host ? stoppedHosts : stoppedDaemons).push(dir);
    }
    for (const { file, stale } of checked) {
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (current && (!stale || current.dev !== stale.dev || current.ino !== stale.ino || current.ctimeMs !== stale.ctimeMs)) {
        throw new Error(`Service changed during uninstall: ${file}`);
      }
    }
  } finally {
    for (const { control } of checked) control?.socket.destroy();
  }
}

async function uninstallCommand(f, explicitHome) {
  const dryRun = f.dryRun === true;
  const purgeData = f.purgeData === true;
  const appDataDir = defaultPipiAppDataDir();
  const stoppedDaemons = [];
  const stoppedHosts = [];
  const options = { home: explicitHome || home, appDataDir, dryRun };

  if (purgeData && !dryRun) await stopPipiServices(options, stoppedHosts, stoppedDaemons);

  const cliResult = await uninstallPipiCli({ dryRun });
  const dataResult = purgeData ? await purgePipiData(options) : undefined;

  if (f.json) {
    print({
      dryRun,
      purgeData,
      stoppedDaemons,
      stoppedHosts,
      cli: cliResult,
      ...(dataResult ? { data: dataResult } : {}),
    });
    return;
  }

  const lines = [];
  if (dryRun) lines.push("dry-run (no files modified):");
  for (const dir of stoppedHosts) lines.push(`stopped host: ${dir}`);
  for (const dir of stoppedDaemons) lines.push(`stopped daemon: ${dir}`);
  const cliTargets = dryRun ? cliResult.wouldRemove : cliResult.removed;
  for (const target of cliTargets) lines.push(`${dryRun ? "would remove" : "removed"} cli shim: ${target}`);
  for (const skip of cliResult.skipped) lines.push(`skipped: ${skip.path} (${skip.reason})`);
  if (!cliTargets.length && !cliResult.skipped.length) lines.push("no pipi CLI shim found");

  if (dataResult) {
    const dataTargets = dryRun ? dataResult.wouldRemove : dataResult.removed;
    for (const target of dataTargets) lines.push(`${dryRun ? "would remove" : "removed"} data: ${target}`);
    if (!dataTargets.length) lines.push("no pipi data files found");
  }
  print(lines.join("\n"));
}

async function notifyLiveDaemonMobileBeta(candidateHome, enabled) {
  let instance;
  try {
    instance = JSON.parse(fs.readFileSync(path.join(candidateHome, "daemon.json"), "utf8"));
  } catch {
    return false;
  }
  if (!instance?.controlPort || !instance?.token) return false;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host: "127.0.0.1", port: instance.controlPort });
    const timer = setTimeout(() => finish(false), 500);
    timer.unref?.();
    let buf = "";
    const reqId = `beta_${Date.now().toString(36)}`;
    socket.on("error", () => finish(false));
    socket.on("connect", () => {
      socket.setEncoding("utf8");
      socket.write(`${JSON.stringify({ type: "hello", token: instance.token, kind: "cli" })}\n`);
      socket.write(`${JSON.stringify({ id: reqId, type: "config", mobileBeta: enabled })}\n`);
    });
    socket.on("data", (chunk) => {
      buf += chunk;
      for (let at = buf.indexOf("\n"); at !== -1; at = buf.indexOf("\n")) {
        const line = buf.slice(0, at).replace(/\r$/, "");
        buf = buf.slice(at + 1);
        try {
          const msg = JSON.parse(line);
          if (msg?.id === reqId) finish(msg.type !== "error");
        } catch {}
      }
    });
  });
}

async function main() {
  const parsed = extractHomeArgs(argv);
  if (parsed.error) fail(new Error(parsed.error));
  home = daemonHome(parsed.home);
  dataDir = meshDataDirForDaemonHome(home);
  betaDataDir = resolveMobileBetaDataDir({ home: parsed.home });
  const [command, ...rest] = parsed.args;
  if (command !== "beta" && command !== "uninstall") warnAlternateDaemonHomes(home);
  const f = flags(rest);
  if (f.help !== undefined || rest.includes("--help") || rest.includes("-h") || command === "help" || command === "--help" || command === "-h") {
    print(USAGE);
    return;
  }

  switch (command) {
    case "beta": {
      const [scope, action] = f._;
      if (scope !== "mobile" || !["on", "off", "status"].includes(action || "")) fail(new Error("usage: pipi beta mobile on|off|status"));
      if (action === "status") {
        const state = readMobileBeta(betaDataDir);
        print(`mobile beta: ${state.enabled ? "on" : "off"} (${state.source})`);
        return;
      }
      const state = writeMobileBeta(betaDataDir, action === "on");
      const targets = [...new Set([
        ...(parsed.home ? [path.resolve(parsed.home)] : []),
        path.join(betaDataDir, "daemon"),
        path.join(betaDataDir, "daemon-dev"),
        betaDataDir,
      ])];
      await Promise.all(targets.map((dir) => notifyLiveDaemonMobileBeta(dir, state.enabled)));
      print(`mobile beta: ${state.enabled ? "on" : "off"} (${state.source})`);
      return;
    }
    case "uninstall":
      await uninstallCommand(f, parsed.home);
      return;
    case "serve":
      await serveCommand(f);
      return;
    case "pair":
      await pairCommand(f);
      return;
    case "devices":
      await devicesCommand(f);
      channel?.close();
      return;
  }

  await connectSessionDaemon();
  switch (command) {
    case "agents": {
      const res = await call("list_agents");
      print(res.agents.map((a) => `${a.id}\t${a.name}\t${a.available === false ? "unavailable" : "ready"}`).join("\n") || "(none)");
      break;
    }
    case "sessions": {
      const res = await call("list");
      print(
        res.sessions
          .map((s) => `${s.id}\t${s.status}${s.unread ? "*" : ""}\t${s.agentName}\t${s.title}${s.parentId ? ` (child of ${s.parentId})` : ""}`)
          .join("\n") || "(none)",
      );
      break;
    }
    case "start": {
      const task = f._.join(" ").trim();
      if (!task) fail(new Error("pipi start needs a task message"));
      const res = await call("start_session", {
        input: {
          title: f.title || task.slice(0, 48),
          agentId: f.agent || "pi",
          cwd: f.cwd ? path.resolve(f.cwd) : process.cwd(),
          message: task,
          worktree: f.worktree === true,
          ...(f.mode ? { runtimeMode: f.mode } : {}),
          ...(f.model ? { model: f.model } : {}),
          ...(f.thinking ? { thinking: f.thinking } : {}),
        },
      });
      print(res.session.id);
      break;
    }
    case "send": {
      const [id, ...words] = f._;
      if (!id || !words.length) fail(new Error("usage: pipi send [--from <label>] <session> <message>"));
      const res = await call("send", { sessionId: id, message: words.join(" "), ...attributionFlags(f) });
      warnSendReceipt(res);
      print(formatSendReceipt(res));
      break;
    }
    case "pip": {
      const message = f._.join(" ").trim();
      const known = (await call("list")).sessions;
      const held = known.find((s) => s.persona && (s.personaId ?? "default") === "default") ?? known.find((s) => s.persona);
      if (!held || (f.agent && f.agent !== held.agentId)) {
        if (held && (held.status === "failed" || held.status === "interrupted")) process.stderr.write(`warning: previous Super Agent was ${held.status} — replacing it\n`);
        const res = await call("start_session", {
          input: { persona: true, replacePersona: held?.id, agentId: f.agent || "pi", model: f.model, thinking: f.thinking, ...(message ? { message } : {}) },
          ...attributionFlags(f),
        });
        print(res.session.id);
      } else {
        if (f.model || f.thinking) await call("set_session_choices", { sessionId: held.id, input: { model: f.model, thinking: f.thinking } });
        if (message) {
          const res = await call("send", { sessionId: held.id, message, ...attributionFlags(f) });
          warnPersonaDelivery(held, res);
          print(held.id);
        } else {
          if (held.status === "failed" || held.status === "interrupted") process.stderr.write(`warning: Super Agent is ${held.status}; sending a message will queue it while pipi revives it\n`);
          print(`${held.id}\t${held.status}\t${held.agentName}\t${held.title}`);
        }
      }
      break;
    }
    case "read": {
      const res = await call("read", { sessionId: f._[0] });
      print(res.session);
      break;
    }
    case "stop": {
      await call("stop", { sessionId: f._[0], force: f.force === true });
      print("stopped");
      break;
    }
    case "wait": {
      const res = await call("wait", { sessionId: f._[0] });
      if (res.status !== "idle") print(`status: ${res.status}`);
      print(res.answer ?? "");
      break;
    }
    case "emit": {
      const [topic, ...words] = f._;
      if (!topic) fail(new Error("usage: pipi emit <topic> [--text <msg>] [--json <json>] [--file <path>...] [--dedup <key>]"));
      let payload;
      if (f.json !== undefined) {
        try {
          payload = JSON.parse(f.json);
        } catch (error) {
          fail(new Error(`--json is not valid JSON: ${error.message}`));
        }
      }
      const text = f.text ?? (words.length ? words.join(" ") : undefined);
      const res = await call("emit_event", {
        topic,
        ...(text !== undefined ? { text } : {}),
        ...(payload !== undefined ? { payload } : {}),
        ...(f.files?.length ? { files: f.files.filter(Boolean).map((file) => path.resolve(file)) } : {}),
        ...(f.dedup ? { dedupKey: f.dedup } : {}),
      });
      if (!res.matched) print(`no trigger listens to ${topic}`);
      else print(res.results.map((r) => `${r.outcome}\t${r.name ?? r.triggerId ?? ""}${r.reason ? `\t${r.reason}` : ""}${r.sessionId ? `\t→ ${r.sessionId}` : ""}`).join("\n"));
      break;
    }
    case "triggers": {
      const [action = "list", ref] = f._;
      const need = () => ref || fail(new Error(`usage: pipi triggers ${action} <id>`));
      switch (action) {
        case "create": {
          // Parse here rather than in the shared flag reader: --once and --no-skip-busy are booleans.
          const cf = { _: [] };
          for (let i = 1; i < rest.length; i++) {
            const arg = rest[i];
            if (arg === "--once") cf.once = true;
            else if (arg === "--no-skip-busy") cf.skipBusy = false;
            else if (arg.startsWith("--")) cf[arg.slice(2)] = rest[++i];
            else cf._.push(arg);
          }
          const kinds = [cf.every !== undefined, cf.cron !== undefined, cf.at !== undefined].filter(Boolean).length;
          if (!cf.name || kinds !== 1 || cf.prompt === undefined) {
            fail(new Error("usage: pipi triggers create --name <name> (--every <min> | --cron <expr> | --at <iso>) --prompt <text> [--persona <id> | --session <id>] [--once] [--no-skip-busy] [--missed skip|fire-once]"));
          }
          if (cf.persona && cf.session) fail(new Error("choose either --persona or --session, not both"));
          if (cf.missed !== undefined && cf.missed !== "skip" && cf.missed !== "fire-once") fail(new Error("--missed must be skip or fire-once"));
          const source = cf.every !== undefined ? { type: "schedule", everyMinutes: Number(cf.every) } : cf.cron !== undefined ? { type: "schedule", cron: cf.cron } : { type: "schedule", at: cf.at };
          const target = cf.session ? { type: "session", sessionId: cf.session } : { type: "persona", ...(cf.persona ? { personaId: cf.persona } : {}) };
          const res = await call("create_trigger", {
            trigger: {
              name: cf.name,
              source,
              target,
              prompt: cf.prompt,
              ...(cf.once === true ? { once: true } : {}),
              ...(cf.skipBusy === false ? { skipIfBusy: false } : {}),
              ...(cf.missed ? { missedPolicy: cf.missed } : {}),
            },
          });
          print(`${res.trigger.id}\t${res.trigger.enabled ? "on" : "off"}\t${res.trigger.name}${res.trigger.nextAt ? `\tnext ${new Date(res.trigger.nextAt).toISOString()}` : ""}`);
          break;
        }
        case "list": {
          const res = await call("list_triggers");
          const state = (t) => (res.pausedAll ? "paused" : t.completedAt ? "done" : t.enabled ? "on" : "off");
          const where = (t) => (t.target.type === "persona" ? `persona:${t.target.personaId ?? "default"}` : t.target.type === "session" ? t.target.sessionId : `spawn:${t.target.agent}`);
          if (res.pausedAll) print("(all automations are paused)");
          print(res.triggers.map((t) => `${t.id}\t${state(t)}\t${t.source.type}\t${t.name}\t→ ${where(t)}${t.lastFiredAt ? `\tlast ${new Date(t.lastFiredAt).toISOString()}` : ""}`).join("\n") || "(none)");
          break;
        }
        case "enable":
        case "disable": {
          const res = await call("update_trigger", { triggerId: need(), patch: { enabled: action === "enable" } });
          print(`${res.trigger.id}\t${res.trigger.enabled ? "on" : "off"}\t${res.trigger.name}`);
          break;
        }
        case "test": {
          const res = await call("test_trigger", { triggerId: need(), ...(f.mode ? { mode: f.mode } : {}), ...(f.text ? { text: f.text } : {}) });
          print(res.result);
          break;
        }
        case "rm":
        case "remove":
        case "delete": {
          const res = await call("delete_trigger", { triggerId: need() });
          print(`removed ${res.deleted}`);
          break;
        }
        case "pause-all":
        case "resume-all": {
          const res = await call("set_triggers_paused", { paused: action === "pause-all" });
          print(res.pausedAll ? "all automations paused" : "automations resumed");
          break;
        }
        default:
          fail(new Error("usage: pipi triggers [list | create ... | enable <id> | disable <id> | test <id> | rm <id> | pause-all | resume-all]"));
      }
      break;
    }
    case "events": {
      const res = await call("recent_events", { ...(f.trigger ? { trigger: f.trigger } : {}), limit: Number(f.limit) > 0 ? Number(f.limit) : 20 });
      print(
        res.events
          .map((e) => `${new Date(e.at).toISOString()}\t${e.outcome}${e.noop ? " (noop)" : ""}\t${e.triggerName}\t${e.summary ?? ""}${e.reason ? `\t(${e.reason})` : ""}${e.targetSessionId ? `\t→ ${e.targetSessionId}` : ""}`)
          .join("\n") || "(none)",
      );
      break;
    }
    case "mcp-config": {
      const res = await call("external_token");
      print(
        JSON.stringify(
          {
            mcpServers: {
              pipi: {
                type: "http",
                url: res.url,
                headers: { authorization: `Bearer ${res.token}` },
              },
            },
          },
          null,
          2,
        ),
      );
      break;
    }
    case "install": {
      const res = await call("install_cli");
      print(`installed: ${res.path}`);
      if (res.pathHint && !res.onPath) print(res.pathHint);
      break;
    }
    default:
      process.stdout.write(USAGE);
      process.exit(command ? 1 : 0);
  }
  channel.close();
  process.exit(0);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (import.meta.main ?? (invokedPath === path.resolve(fileURLToPath(import.meta.url)))) main().catch(fail);
