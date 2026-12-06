// Stdio-to-HTTP MCP proxy (`sidecar/pipi-mcp-stdio.mjs`):
//
// Injected into external coordinator agents (`Claude Code`, `Codex`, `ACP`) so they
// receive the daemon's role-scoped MCP surface (the core session tools, `present_files`,
// `event_emit`, and for Super Agents `message_edit`/`persona_*`/`automations`) as Pi.
// It is a transparent JSON-RPC stdio ↔ HTTP proxy, so role-scoped `tools/list`,
// hidden compatibility aliases in `tools/call`, and `resources/list`/`resources/read`
// all flow through unchanged; the daemon resolves the caller from the injected bearer token.
//
// Uses `node:http` directly instead of global `fetch()` (undici + OpenSSL + WebStreams)
// so fallback Node processes avoid ~20 MB of extra native allocator footprint.
import http from "node:http";

const endpoint = process.env.PIPI_ORCHESTRATOR_URL || "";
const token = process.env.PIPI_ORCHESTRATOR_TOKEN || "";
const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });

let parsedUrl;
let parsedUrlError;
try {
  const url = new URL(endpoint);
  if (url.protocol !== "http:") throw new Error(`unsupported protocol: ${url.protocol}`);
  parsedUrl = {
    hostname: url.hostname,
    port: url.port ? Number(url.port) : 80,
    path: `${url.pathname || "/"}${url.search || ""}`,
  };
} catch (err) {
  parsedUrlError = err instanceof Error ? err.message : String(err);
}

let buf = "";
let inFlight = 0;
let stdinEnded = false;

function maybeFinish() {
  if (stdinEnded && inFlight === 0) {
    agent.destroy();
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).replace(/\r$/, "");
    buf = buf.slice(nl + 1);
    if (line.trim()) {
      void handleLine(line);
    }
    nl = buf.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  maybeFinish();
});

function postOnce(bodyBuf) {
  return new Promise((resolve, reject) => {
    if (!parsedUrl) {
      reject(new Error(parsedUrlError || "invalid PIPI_ORCHESTRATOR_URL"));
      return;
    }
    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.path,
        method: "POST",
        agent,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "content-length": bodyBuf.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", (err) => {
      err.reusedSocket = req.reusedSocket;
      reject(err);
    });
    req.end(bodyBuf);
  });
}

async function postWithReconnect(bodyBuf) {
  try {
    return await postOnce(bodyBuf);
  } catch (err) {
    if (err?.reusedSocket) {
      return await postOnce(bodyBuf);
    }
    throw err;
  }
}

function isJsonRpcWithId(text) {
  try {
    const parsed = JSON.parse(text);
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && "jsonrpc" in parsed && parsed.id !== undefined);
  } catch {
    return false;
  }
}

function writeError(id, message) {
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message },
    })}\n`,
  );
}

async function handleLine(rawLine) {
  let msg;
  try {
    msg = JSON.parse(rawLine);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.id === undefined) return;
  inFlight += 1;
  try {
    const bodyBuf = Buffer.from(JSON.stringify(msg), "utf8");
    const { statusCode, text } = await postWithReconnect(bodyBuf);
    const trimmed = text.trim();
    if (statusCode >= 200 && statusCode < 300) {
      if (trimmed) process.stdout.write(`${trimmed}\n`);
    } else if (trimmed && isJsonRpcWithId(trimmed)) {
      process.stdout.write(`${trimmed}\n`);
    } else {
      const detail = trimmed ? `: ${trimmed.slice(0, 200)}` : "";
      writeError(msg.id, `HTTP ${statusCode}${detail}`);
    }
  } catch (err) {
    writeError(msg.id, err instanceof Error ? err.message : String(err));
  } finally {
    inFlight -= 1;
    maybeFinish();
  }
}
