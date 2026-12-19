import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.join(__dirname, "pipi-daemon.mjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${file}`);
}

function connectControl(port, token) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buf = "";
    let seq = 0;
    const pending = new Map();
    let onHello;
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) {
          nl = buf.indexOf("\n");
          continue;
        }
        const msg = JSON.parse(line);
        if (msg.type === "hello" && onHello) {
          const fn = onHello;
          onHello = undefined;
          fn(msg);
        } else if (msg.id && pending.has(msg.id)) {
          const { res, rej, timer } = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(timer);
          if (msg.ok === false || msg.type === "error") rej(new Error(msg.error || JSON.stringify(msg)));
          else res(msg);
        }
        nl = buf.indexOf("\n");
      }
    });
    const call = (type, payload = {}, timeoutMs = 8000) =>
      new Promise((res, rej) => {
        const id = `c${++seq}`;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`timeout waiting for control ${type}`));
        }, timeoutMs);
        pending.set(id, { res, rej, timer });
        socket.write(`${JSON.stringify({ id, type, ...payload })}\n`);
      });
    socket.once("connect", async () => {
      try {
        await new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error("timeout waiting for control hello")), 5000);
          onHello = (msg) => {
            clearTimeout(timer);
            res(msg);
          };
          socket.write(`${JSON.stringify({ type: "hello", token, kind: "cli" })}\n`);
        });
        resolve({
          call,
          close: () => socket.destroy(),
        });
      } catch (err) {
        socket.destroy();
        reject(err);
      }
    });
  });
}

test("daemonSessionScanIndex flushes dirty entries and releases after PIPI_DAEMON_SCAN_INDEX_TTL_MS, then reloads on demand", async (t) => {
  const root = tempDir("pipi-daemon-index-ttl-");
  const daemonHome = path.join(root, "daemon");
  const agentDir = path.join(root, "agent");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(daemonHome, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  // Create one Pi-format session file under agentDir/sessions/<encoded-cwd>/
  const encodedCwd = `--${workspace.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessDir = path.join(agentDir, "sessions", encodedCwd);
  fs.mkdirSync(sessDir, { recursive: true });
  const sessFile = path.join(sessDir, "ttl-session.jsonl");
  const now = new Date().toISOString();
  fs.writeFileSync(
    sessFile,
    [
      JSON.stringify({ type: "session", id: "ttl-sess-1", cwd: workspace, timestamp: now }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: now,
        message: { role: "user", content: [{ type: "text", text: "Original title from disk" }], timestamp: Date.now() },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: now,
        message: { role: "assistant", content: [{ type: "text", text: "TTL answer" }], timestamp: Date.now() },
      }),
    ].join("\n") + "\n",
  );

  const daemon = spawn(process.execPath, [DAEMON, "--home", daemonHome], {
    env: {
      ...process.env,
      HOME: root,
      PI_CODING_AGENT_DIR: agentDir,
      PIPI_DAEMON_SCAN_INDEX_TTL_MS: "150",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (daemon.exitCode === null) daemon.kill("SIGTERM");
  });

  const infoFile = path.join(daemonHome, "daemon.json");
  await waitForFile(infoFile);
  const info = JSON.parse(fs.readFileSync(infoFile, "utf8"));
  const ctrl = await connectControl(info.controlPort, info.token);
  t.after(() => ctrl.close());

  // First scan loads daemonSessionScanIndex, scans sessFile, and writes the delta journal.
  const first = await ctrl.call("list_sessions", { cwds: [workspace] });
  const found1 = (first.sessions || []).find((s) => s.path === sessFile);
  assert.ok(found1, "first scan should discover the session file");
  assert.equal(found1.firstMessage, "Original title from disk");

  const deltaPath = path.join(daemonHome, "pipi-session-index.delta.jsonl");
  const snapPath = path.join(daemonHome, "pipi-session-index.json");
  assert.equal(fs.existsSync(deltaPath), true, "list_sessions persisted delta journal");
  assert.deepEqual(fs.readdirSync(agentDir), ["sessions"]);

  // Wait past PIPI_DAEMON_SCAN_INDEX_TTL_MS (150ms) so daemonSessionScanIndex is released.
  await sleep(320);

  // Now rewrite the on-disk snapshot with a sentinel `name` for the exact same (size, mtimeMs)
  // and clear the delta journal. If the daemon still held the old in-memory index, it would
  // ignore this on-disk snapshot; reloading from disk returns our sentinel `name`!
  const stat = fs.statSync(sessFile);
  fs.writeFileSync(
    snapPath,
    JSON.stringify({
      version: 5,
      savedAt: Date.now(),
      files: {
        [sessFile]: {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          scannedSize: stat.size,
          scan: "full",
          format: 2,
          kind: "pi",
          id: "ttl-sess-1",
          cwd: workspace,
          name: "RELOADED_AFTER_TTL_RELEASE",
          firstMessage: "Original title from disk",
          titleFirstMessage: "Original title from disk",
          messageCount: 2,
          created: stat.birthtimeMs || stat.mtimeMs,
          modified: stat.mtimeMs,
        },
      },
    }),
    { mode: 0o600 },
  );
  fs.writeFileSync(deltaPath, "", { mode: 0o600 });

  const second = await ctrl.call("list_sessions", { cwds: [workspace] });
  const found2 = (second.sessions || []).find((s) => s.path === sessFile);
  assert.ok(found2, "second scan should still find the session file");
  assert.equal(
    found2.name,
    "RELOADED_AFTER_TTL_RELEASE",
    "daemonSessionScanIndex was not released after TTL; stale in-memory index was reused",
  );
});
