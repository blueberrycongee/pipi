// Default-install exposure measurement: a daemon with no Mobile Beta unlock
// must add no remote listener, no remote-host child, and no mesh MCP tool.
//
//   node --test dev/zero-exposure.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectDaemon } from "../sidecar/daemon-client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function op(conn, type, payload = {}, timeoutMs = 10_000) {
  const id = `z${Math.random().toString(36).slice(2)}`;
  const answer = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`daemon did not answer ${type}`)), timeoutMs);
    const onLine = (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      conn.removeLineHandler?.(onLine);
      if (msg.type === "error") reject(new Error(msg.error));
      else resolve(msg.result ?? msg);
    };
    conn.onLine(onLine);
  });
  conn.send({ id, type, ...payload });
  return answer;
}

function processRows() {
  try {
    return execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        return match ? { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] } : undefined;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function listeners(pid) {
  try {
    return execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .slice(1)
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => (socket.end(), resolve(true)));
    socket.once("error", () => resolve(false));
    setTimeout(() => (socket.destroy(), resolve(false)), 200).unref?.();
  });
}

test("default daemon startup measures zero mobile/mesh exposure", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-zero-exposure-"));
  const home = path.join(dataDir, "daemon");
  const conn = await connectDaemon({ home, kind: "cli" });
  t.after(async () => {
    conn.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
    await sleep(120);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  });

  const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
  assert.ok(instance.pid > 0);

  const token = await op(conn, "external_token");
  const res = await fetch(`http://127.0.0.1:${instance.mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(res.status, 200);
  const tools = (await res.json()).result.tools.map((tool) => tool.name);
  assert.equal(tools.includes("devices_list"), false, `mesh MCP tool leaked: ${tools.join(",")}`);

  const rows = processRows();
  const remoteChildren = rows.filter((row) => row.ppid === instance.pid && /(?:^|\/)remote-host(?:-client)?\.mjs(?:\s|$)/.test(row.command));
  assert.deepEqual(remoteChildren, [], "remote-host child process exists by default");

  const listenRows = listeners(instance.pid);
  assert.equal(listenRows.some((line) => /\*:|0\.0\.0\.0|\[::\]|::1?:/.test(line) && !/127\.0\.0\.1/.test(line)), false, listenRows.join("\n"));
  assert.equal(await portOpen(47600), false, "remote-access port is listening by default");
});
