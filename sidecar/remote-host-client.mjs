// Loopback control client/bridge for a standalone `remote-host.mjs`:
//
//   node sidecar/remote-host-client.mjs '{"dataDir":"…","port":47600}'
//
// The bridge is what the desktop spawns when "stay online after closing the
// window" is on. It attaches to an already living standalone host when one is
// present, starts one detached when absent, then relays the exact stdin/stdout
// NDJSON contract the desktop has always spoken. Closing the bridge detaches;
// only an explicit `{type:"shutdown"}` command ends the host.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipiNodeExecutable } from "./env-paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REMOTE_HOST = path.join(__dirname, "remote-host.mjs");

export function hostControlFile(dataDir) {
  return path.join(dataDir, "remote", "host-control.json");
}

export function readHostControl(dataDir) {
  try {
    const record = JSON.parse(fs.readFileSync(hostControlFile(dataDir), "utf8"));
    if (record?.pid && record?.port && record?.token && record?.hostId) return record;
  } catch {}
  return undefined;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The standalone host's on-disk truth plus whether its pid still lives; no control connection is opened. */
export function readHostStatus(dataDir) {
  const record = readHostControl(dataDir);
  if (!record) return { running: false, mode: "absent" };
  const alive = pidAlive(record.pid);
  return {
    running: alive,
    stale: !alive,
    mode: alive ? "headless" : "stale",
    pid: record.pid,
    hostId: record.hostId,
    listenPort: record.listenPort,
    controlPort: record.port,
    startedAt: record.started,
  };
}

/** Verifies both the pid and the authenticated loopback control channel of a standalone host. */
export async function probeRemoteHost(dataDir, timeoutMs = 1_000) {
  const base = readHostStatus(dataDir);
  if (!base.running) return base;
  try {
    const control = await RemoteHostControl.connect(dataDir, timeoutMs);
    control.close();
    return { ...base, control: "online" };
  } catch (error) {
    return { ...base, control: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
}

/** One authenticated NDJSON control-channel connection. */
export class RemoteHostControl {
  constructor(socket, record) {
    this.socket = socket;
    this.record = record;
    this.handlers = [];
    this.closeHandlers = [];
    this.buffered = [];
    this.buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", () => {});
    socket.on("close", () => {
      for (const handler of this.closeHandlers.splice(0)) {
        try {
          handler();
        } catch {}
      }
    });
  }

  static async connect(dataDir, timeoutMs = 3_000) {
    const record = readHostControl(dataDir);
    if (!record) throw new Error("no standalone remote host is running");
    return RemoteHostControl.connectRecord(record, timeoutMs);
  }

  static async connectRecord(record, timeoutMs, hello = {}) {
    const socket = net.createConnection({ host: "127.0.0.1", port: record.port });
    socket.on("error", () => {});
    const control = new RemoteHostControl(socket, record);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("standalone remote host did not answer"));
      }, timeoutMs);
      timer.unref?.();
      const onLine = (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.type === "hello") {
          clearTimeout(timer);
          control.removeLineHandler(onLine);
          control.hello = msg;
          resolve();
        }
      };
      control.onLine(onLine);
      socket.once("close", () => {
        clearTimeout(timer);
        reject(new Error("standalone remote host could not be reached"));
      });
      socket.on("connect", () => {
        control.send({ type: "hello", token: record.token, ...hello });
      });
    });
    return control;
  }

  onData(chunk) {
    this.buffer += chunk;
    for (let end = this.buffer.indexOf("\n"); end !== -1; end = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, end).replace(/\r$/, "");
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      if (!this.handlers.length) {
        this.buffered.push(line);
        continue;
      }
      for (const handler of [...this.handlers]) {
        try {
          handler(line);
        } catch {}
      }
    }
  }

  onLine(handler) {
    this.handlers.push(handler);
    for (const line of this.buffered.splice(0)) {
      try {
        handler(line);
      } catch {}
    }
  }

  removeLineHandler(handler) {
    const at = this.handlers.indexOf(handler);
    if (at >= 0) this.handlers.splice(at, 1);
  }

  onClose(handler) {
    this.closeHandlers.push(handler);
  }

  writeLine(line) {
    if (!this.socket.destroyed) this.socket.write(`${String(line).replace(/\n+$/, "")}\n`);
  }

  send(command) {
    this.writeLine(JSON.stringify(command));
  }

  close() {
    try {
      this.socket.end();
    } catch {}
  }
}

/**
 * Attaches to the living standalone host for `config.dataDir`, or starts one
// detached and waits for its control file. A stale control file whose process
// is gone is replaced; a live process that refuses its control socket is never
// killed or competed with.
 */
export async function ensureRemoteHost(config, { timeoutMs = 10_000 } = {}) {
  const dataDir = config?.dataDir;
  if (!dataDir) throw new Error("dataDir is required");
  try {
    const control = await RemoteHostControl.connect(dataDir, 1_200);
    return { control, launched: false, record: control.record };
  } catch {}

  const existing = readHostControl(dataDir);
  if (existing && pidAlive(existing.pid)) throw new Error("a remote host process exists but its control channel is unavailable");
  try {
    fs.unlinkSync(hostControlFile(dataDir));
  } catch {}

  const initial = { ...config };
  delete initial.standalone;
  const child = spawn(pipiNodeExecutable(), [REMOTE_HOST, JSON.stringify(initial), "--standalone"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
    windowsHide: true,
  });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const control = await RemoteHostControl.connect(dataDir, 1_000);
      return { control, launched: true, pid: child.pid, record: control.record };
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
  throw lastError || new Error("standalone remote host did not start");
}

async function main() {
  let config = {};
  try {
    config = JSON.parse(process.argv[2] || "{}");
  } catch (error) {
    process.stderr.write(`invalid remote-host-client arguments: ${error instanceof Error ? error.message : error}\n`);
    process.exit(2);
  }
  let control;
  try {
    ({ control } = await ensureRemoteHost(config));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  }

  control.onLine((line) => {
    process.stdout.write(`${line}\n`);
  });
  control.onClose(() => process.exit(1));

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (line.trim()) control.writeLine(line);
    }
  });
  process.stdin.on("end", () => {
    // Detach, never shutdown: this is the whole point of the standalone host.
    if (buffer.trim()) control.writeLine(buffer.trim());
    control.close();
    process.exit(0);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  });
}
