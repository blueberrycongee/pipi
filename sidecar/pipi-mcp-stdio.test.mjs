import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildMcpStdio } from "../scripts/build-mcp-stdio.mjs";
import { tempDir } from "../tests/node-temp.mjs";
import { resolveMcpStdioBinary, resolveMcpStdioCommand } from "./env-paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NODE_PROXY_SCRIPT = path.join(__dirname, "pipi-mcp-stdio.mjs");

function spawnProxy(command, args, url, token) {
  const child = spawn(command, args, {
    env: {
      ...process.env,
      PIPI_ORCHESTRATOR_URL: url,
      PIPI_ORCHESTRATOR_TOKEN: token,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let stderr = "";
  const lines = [];
  const waiters = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (waiters.length > 0) {
        const resolve = waiters.shift();
        resolve(line);
      } else {
        lines.push(line);
      }
      nl = buf.indexOf("\n");
    }
  });
  const nextLine = (timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      if (lines.length > 0) {
        resolve(lines.shift());
        return;
      }
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onLine);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`timed out waiting for proxy stdout line (stderr: ${stderr})`));
      }, timeoutMs);
      const onLine = (line) => {
        clearTimeout(timer);
        resolve(line);
      };
      waiters.push(onLine);
    });
  const send = (raw) => child.stdin.write(raw);
  const closeAndWait = (timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`proxy did not exit cleanly on EOF (stderr: ${stderr})`));
      }, timeoutMs);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stderr });
      });
      child.stdin.end();
    });
  return { child, nextLine, send, closeAndWait };
}

function startMockMcpServer(t) {
  let connections = 0;
  let received = [];
  let mode = "normal";
  let sockets = new Set();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const msg = JSON.parse(raw);
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        contentType: req.headers["content-type"],
        msg,
      });

      if (mode === "chunked") {
        res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
        const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { mode: "chunked", echo: msg.params } });
        res.write(payload.slice(0, 17));
        setTimeout(() => {
          res.write(payload.slice(17, 41));
          res.end(payload.slice(41));
        }, 5);
        return;
      }

      if (mode === "close") {
        const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { mode: "close" } });
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          connection: "close",
        });
        res.end(payload);
        return;
      }

      if (mode === "http500") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("backend exploded");
        return;
      }

      if (mode === "http400_jsonrpc") {
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32600, message: "unsupported protocol" },
        });
        res.writeHead(400, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
        res.end(payload);
        return;
      }

      const payload = `  ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, echo: msg.params } })}  \n`;
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
    });
  });

  server.on("connection", (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      t.after(() => {
        for (const s of sockets) s.destroy();
        server.close();
      });
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        get connections() {
          return connections;
        },
        get received() {
          return received;
        },
        setMode(next) {
          mode = next;
        },
        dropIdleSockets() {
          for (const s of sockets) s.end();
        },
        close() {
          for (const s of sockets) s.destroy();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

const buildDir = tempDir("pipi-mcp-stdio-bin-");
const nativeBin = path.join(buildDir, process.platform === "win32" ? "pipi-mcp-stdio.exe" : "pipi-mcp-stdio");
buildMcpStdio({ out: nativeBin });

const IMPLEMENTATIONS = [
  { label: "native C99 pipi-mcp-stdio", command: nativeBin, args: [] },
  { label: "node:http sidecar/pipi-mcp-stdio.mjs", command: process.execPath, args: [NODE_PROXY_SCRIPT] },
];

for (const impl of IMPLEMENTATIONS) {
  test(`${impl.label}: JSON-RPC forwarding, id types, chunked, large payload, Keep-Alive, errors, and clean EOF`, async (t) => {
    const server = await startMockMcpServer(t);
    const token = "secret-bearer-token-123";
    const proxy = spawnProxy(impl.command, impl.args, server.url, token);
    t.after(() => {
      if (proxy.child.exitCode === null) proxy.child.kill();
    });

    // 1. Blank lines, invalid JSON, non-object JSON, and notifications without `id` are silently ignored.
    proxy.send("\n   \r\n");
    proxy.send("{not valid json}\n");
    proxy.send("12345\n");
    proxy.send("[1,2,3]\n");
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    // 2. Numeric id + CRLF stripping + U+2028/U+2029 preserved intact inside JSON strings.
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping", params: { sep: "a\u2028b\u2029c" } })}\r\n`);
    const r1 = JSON.parse(await proxy.nextLine());
    assert.deepEqual(r1, { jsonrpc: "2.0", id: 42, result: { ok: true, echo: { sep: "a\u2028b\u2029c" } } });
    assert.equal(server.received.length, 1, "ignored lines must not hit HTTP server");
    assert.equal(server.received[0].auth, `Bearer ${token}`);
    assert.equal(server.received[0].contentType, "application/json");
    assert.equal(server.received[0].url, "/mcp");

    // 3. String id (including quotes) reuses the exact same Keep-Alive TCP connection.
    const strId = 'req-"quoted"-7';
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: strId, method: "ping", params: { n: 2 } })}\n`);
    const r2 = JSON.parse(await proxy.nextLine());
    assert.equal(r2.id, strId);
    assert.deepEqual(r2.result, { ok: true, echo: { n: 2 } });
    assert.equal(server.connections, 1, "sequential requests must reuse Keep-Alive socket");

    // 4. Transfer-Encoding: chunked response over Keep-Alive.
    server.setMode("chunked");
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: "chunk-1", method: "tools/list", params: { k: "v" } })}\n`);
    const r3 = JSON.parse(await proxy.nextLine());
    assert.deepEqual(r3, { jsonrpc: "2.0", id: "chunk-1", result: { mode: "chunked", echo: { k: "v" } } });
    assert.equal(server.connections, 1, "chunked response should keep TCP connection alive");

    // 5. Large payload (> 256 KB request + > 256 KB response).
    server.setMode("normal");
    const huge = "Z".repeat(300 * 1024);
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: 9001, method: "echo", params: { huge } })}\n`);
    const r4 = JSON.parse(await proxy.nextLine(10_000));
    assert.equal(r4.id, 9001);
    assert.equal(r4.result.echo.huge.length, 300 * 1024);
    assert.equal(r4.result.echo.huge, huge);

    // 6. Server-closed idle keep-alive socket transparently reconnects once.
    server.dropIdleSockets();
    await new Promise((resolve) => setTimeout(resolve, 40));
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: "after-idle-drop", method: "ping", params: { retry: true } })}\n`);
    const r5 = JSON.parse(await proxy.nextLine());
    assert.deepEqual(r5, { jsonrpc: "2.0", id: "after-idle-drop", result: { ok: true, echo: { retry: true } } });

    // 7. Connection: close response followed by another request.
    server.setMode("close");
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" })}\n`);
    const r6 = JSON.parse(await proxy.nextLine());
    assert.deepEqual(r6, { jsonrpc: "2.0", id: 77, result: { mode: "close" } });

    server.setMode("normal");
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: 78, method: "ping", params: { afterClose: true } })}\n`);
    const r7 = JSON.parse(await proxy.nextLine());
    assert.deepEqual(r7, { jsonrpc: "2.0", id: 78, result: { ok: true, echo: { afterClose: true } } });

    // 8. HTTP 500 non-JSON-RPC error -> -32000 preserving id.
    server.setMode("http500");
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: "err-500", method: "ping" })}\n`);
    const r8 = JSON.parse(await proxy.nextLine());
    assert.equal(r8.jsonrpc, "2.0");
    assert.equal(r8.id, "err-500");
    assert.equal(r8.error?.code, -32000);
    assert.match(r8.error?.message || "", /500/);

    // 9. HTTP 400 with valid JSON-RPC error object -> forwarded intact.
    server.setMode("http400_jsonrpc");
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: 400, method: "ping" })}\n`);
    const r9 = JSON.parse(await proxy.nextLine());
    assert.deepEqual(r9, { jsonrpc: "2.0", id: 400, error: { code: -32600, message: "unsupported protocol" } });

    // 10. Backend shut down -> transport error returns -32000 preserving numeric and string ids.
    await server.close();
    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: 123, method: "ping" })}\n`);
    const r10 = JSON.parse(await proxy.nextLine());
    assert.equal(r10.jsonrpc, "2.0");
    assert.equal(r10.id, 123);
    assert.equal(r10.error?.code, -32000);

    proxy.send(`${JSON.stringify({ jsonrpc: "2.0", id: "down-str", method: "ping" })}\n`);
    const r11 = JSON.parse(await proxy.nextLine());
    assert.equal(r11.jsonrpc, "2.0");
    assert.equal(r11.id, "down-str");
    assert.equal(r11.error?.code, -32000);

    // 11. Stdin EOF -> clean exit 0 promptly.
    const exit = await proxy.closeAndWait();
    assert.equal(exit.code, 0, `expected exit 0, got ${JSON.stringify(exit)}`);
  });
}

test("resolveMcpStdioCommand prefers native binary and degrades cleanly to Node script when absent", () => {
  const root = tempDir("pipi-mcp-resolve-");
  const runtimeDir = path.join(root, "runtime");
  const sidecarDir = path.join(root, "sidecar");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(sidecarDir, { recursive: true });
  const fakeNode = path.join(runtimeDir, "node");
  const fakeMcpBin = path.join(runtimeDir, "pipi-mcp-stdio");
  const fakeMcpScript = path.join(sidecarDir, "pipi-mcp-stdio.mjs");
  fs.writeFileSync(fakeNode, "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(fakeMcpScript, "// fallback\n");

  // Without native binary -> falls back to [node, script].
  assert.equal(resolveMcpStdioBinary({ env: {}, nodeExecutable: fakeNode, sidecarDir, platform: "darwin" }), undefined);
  assert.deepEqual(
    resolveMcpStdioCommand({ env: {}, nodeExecutable: fakeNode, sidecarDir, mcpStdioScript: fakeMcpScript, platform: "darwin" }),
    { command: fakeNode, args: [fakeMcpScript] },
  );

  // With native binary beside node -> prefers native binary with empty args.
  fs.writeFileSync(fakeMcpBin, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(resolveMcpStdioBinary({ env: {}, nodeExecutable: fakeNode, sidecarDir, platform: "darwin" }), fakeMcpBin);
  assert.deepEqual(
    resolveMcpStdioCommand({ env: {}, nodeExecutable: fakeNode, sidecarDir, mcpStdioScript: fakeMcpScript, platform: "darwin" }),
    { command: fakeMcpBin, args: [] },
  );

  // Explicit PIPI_MCP_STDIO_BIN="node" forces JS fallback.
  assert.deepEqual(
    resolveMcpStdioCommand({
      env: { PIPI_MCP_STDIO_BIN: "node" },
      nodeExecutable: fakeNode,
      sidecarDir,
      mcpStdioScript: fakeMcpScript,
      platform: "darwin",
    }),
    { command: fakeNode, args: [fakeMcpScript] },
  );

  // Explicit PIPI_MCP_STDIO_BIN=<path> overrides sibling binary.
  const customBin = path.join(root, "custom-mcp-stdio");
  fs.writeFileSync(customBin, "#!/bin/sh\n", { mode: 0o755 });
  assert.deepEqual(
    resolveMcpStdioCommand({
      env: { PIPI_MCP_STDIO_BIN: customBin },
      nodeExecutable: fakeNode,
      sidecarDir,
      mcpStdioScript: fakeMcpScript,
      platform: "darwin",
    }),
    { command: customBin, args: [] },
  );
});
