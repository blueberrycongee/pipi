// Desktop Mobile Beta daemon gate acceptance: the default daemon exposes no
// mesh MCP surface or device routing; the shared CLI/env unlock opens it, and
// config can hot-close it again.
//
//   node --test dev/mobile-beta-gate.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectDaemon } from "../sidecar/daemon-client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(root, "sidecar/pipi-cli.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function op(conn, type, payload = {}, timeoutMs = 10_000) {
  const id = `g${Math.random().toString(36).slice(2)}`;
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

async function mcp(home, method, params = {}) {
  const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
  const conn = await connectDaemon({ home, kind: "cli" });
  try {
    const token = await op(conn, "external_token");
    const res = await fetch(`http://127.0.0.1:${instance.mcpPort}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  } finally {
    conn.close();
  }
}

async function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 150).unref?.();
  });
}

async function stopDaemon(home, conn, dataDir) {
  conn?.close();
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
  } catch {}
  await sleep(120);
  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  }
}

async function startFixture(t, name) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `pipi-beta-gate-${name}-`));
  const home = path.join(dataDir, "daemon");
  const conn = await connectDaemon({ home, kind: "cli" });
  t.after(async () => stopDaemon(home, conn, dataDir));
  return { dataDir, home, conn };
}

test("default daemon is fail-closed: no devices_list, no device schema/routing, no mesh port", async (t) => {
  const { home, conn } = await startFixture(t, "closed");
  const listed = await mcp(home, "tools/list");
  const names = listed.tools.map((tool) => tool.name);
  assert.equal(names.includes("devices_list"), false, `unexpected mesh tool in ${names.join(",")}`);
  for (const tool of listed.tools) {
    assert.equal(Boolean(tool.inputSchema?.properties?.device), false, `${tool.name} leaks the mesh device parameter`);
  }
  await assert.rejects(op(conn, "tool", { name: "devices_list" }), /Mobile Beta is disabled/);
  await assert.rejects(op(conn, "tool", { name: "workspaces_list", args: { device: "peer" } }), /Mesh device routing is disabled/);
  assert.equal(await portOpen(47600), false, "default daemon must not listen on the remote-access port");
});

test("CLI persistent unlock exposes devices_list and device routing schema; config hot-close removes them", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-beta-gate-open-"));
  const home = path.join(dataDir, "daemon");
  const cli = spawnSync(process.execPath, [CLI, "--home", home, "beta", "mobile", "on"], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "mobile-beta.json"), "utf8")).enabled, true);

  // A development checkout's isolated daemon-dev home still shares the app data dir's flag.
  const devHome = path.join(dataDir, "daemon-dev");
  const devCli = spawnSync(process.execPath, [CLI, "--home", devHome, "beta", "mobile", "status"], { encoding: "utf8" });
  assert.equal(devCli.status, 0, devCli.stderr || devCli.stdout);
  assert.match(devCli.stdout, /mobile beta: on/);

  const conn = await connectDaemon({ home, kind: "cli" });
  t.after(async () => stopDaemon(home, conn, dataDir));
  const open = await mcp(home, "tools/list");
  const openNames = open.tools.map((tool) => tool.name);
  assert.ok(openNames.includes("devices_list"), `missing mesh tool in ${openNames.join(",")}`);
  assert.equal(Boolean(open.tools.find((tool) => tool.name === "session_start")?.inputSchema?.properties?.device), true);
  const devices = await op(conn, "tool", { name: "devices_list" });
  assert.ok(devices.devices.some((device) => device.self), "local self device remains available");

  // CLI off hot-closes an already-running daemon without needing a restart.
  const cliOff = spawnSync(process.execPath, [CLI, "--home", home, "beta", "mobile", "off"], { encoding: "utf8" });
  assert.equal(cliOff.status, 0, cliOff.stderr || cliOff.stdout);
  assert.match(cliOff.stdout, /mobile beta: off/);
  const closed = await mcp(home, "tools/list");
  assert.equal(closed.tools.map((tool) => tool.name).includes("devices_list"), false, "hot-close must remove devices_list");
  await assert.rejects(op(conn, "tool", { name: "devices_list" }), /Mobile Beta is disabled/);
  assert.equal(await portOpen(47600), false, "hot-close must leave no remote-access listener");
});

test("zero-flag CLI unlock writes directly to the desktop app dataDir without spawning a daemon", (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-beta-gate-home-"));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const cleanEnv = { ...process.env, HOME: fakeHome };
  delete cleanEnv.PIPI_HOME;
  delete cleanEnv.PIPI_REMOTE_DATA_DIR;
  delete cleanEnv.PIPI_MOBILE_BETA;
  const expectedDir =
    process.platform === "darwin"
      ? path.join(fakeHome, "Library", "Application Support", "dev.pipi.app")
      : path.join(fakeHome, ".local", "share", "dev.pipi.app");
  const on = spawnSync(process.execPath, [CLI, "beta", "mobile", "on"], { env: cleanEnv, encoding: "utf8" });
  assert.equal(on.status, 0, on.stderr || on.stdout);
  assert.match(on.stdout, /mobile beta: on \(config\)/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(expectedDir, "mobile-beta.json"), "utf8")).enabled, true);
  assert.equal(fs.existsSync(path.join(expectedDir, "daemon", "daemon.json")), false, "beta unlock must not spawn a daemon");
  assert.equal(fs.existsSync(path.join(fakeHome, ".pipi", "mobile-beta.json")), false, "beta unlock must not miswrite to ~/.pipi");
});

test("PIPI_MOBILE_BETA=1 unlocks a fresh daemon even without a config file", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-beta-gate-env-"));
  const home = path.join(dataDir, "daemon");
  const before = process.env.PIPI_MOBILE_BETA;
  process.env.PIPI_MOBILE_BETA = "1";
  let conn;
  try {
    conn = await connectDaemon({ home, kind: "cli" });
  } finally {
    if (before === undefined) delete process.env.PIPI_MOBILE_BETA;
    else process.env.PIPI_MOBILE_BETA = before;
  }
  t.after(async () => stopDaemon(home, conn, dataDir));
  const listed = await mcp(home, "tools/list");
  assert.ok(listed.tools.map((tool) => tool.name).includes("devices_list"));
});

test("release red lines: optional nsh-extra imports, daemon fingerprint coverage, packaging and de-identification", () => {
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(file));
      else out.push(file);
    }
    return out;
  };
  const uiSources = [...walk(path.join(root, "remote")), ...walk(path.join(root, "mobile"))].filter((file) => /\.(?:ts|tsx)$/.test(file));
  for (const file of uiSources) {
    const source = fs.readFileSync(file, "utf8");
    assert.equal(/^\s*import(?:\s+[^'"]+?\s+from)?\s+["']nsh-extra["']/m.test(source), false, `${path.relative(root, file)} statically imports nsh-extra`);
  }
  const fingerprint = fs.readFileSync(path.join(root, "sidecar/daemon-client.mjs"), "utf8");
  for (const name of ["pipi-daemon.mjs", "mobile-beta.mjs", "mesh-client.mjs"]) {
    assert.ok(fingerprint.includes(`"${name}"`), `FINGERPRINT_FILES misses ${name}`);
  }
  const packageMac = fs.readFileSync(path.join(root, "scripts/package-mac.sh"), "utf8");
  assert.equal(/\bios\/|\.appex\b/.test(packageMac), false, "desktop mac packaging must not carry iOS extension artifacts");

  const scanRoots = ["mobile", "remote", "ios", "cloud", "views/Devices.tsx"].map((name) => path.join(root, name));
  const scanFiles = scanRoots.flatMap((target) => (fs.statSync(target).isDirectory() ? walk(target) : [target])).filter((file) => /\.(?:ts|tsx|mjs|swift|plist|json|xml|xcprivacy|md)$/.test(file));
  const privateKeyMaterial = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[A-Za-z0-9+/=\r\n]{80,}-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
  for (const file of scanFiles) {
    const source = fs.readFileSync(file, "utf8");
    assert.equal(/KDBD9GQYN8/.test(source), false, `${path.relative(root, file)} contains a personal Team ID`);
    assert.equal(privateKeyMaterial.test(source), false, `${path.relative(root, file)} contains private key material`);
  }
});
