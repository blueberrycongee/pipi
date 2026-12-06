// Starts the real cloud for Node integration tests. The fixed-window copies of
// this used to hide the two facts needed on a red run — why the child stopped,
// and whether the port it was handed had already been taken.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OUTPUT_LIMIT = 16 * 1024;
const STARTUP_MS = 15_000;
const STARTUP_ATTEMPTS = 4;

/** A bounded tail of one stdio stream: enough context for a failure, never unbounded test memory. */
class OutputRing {
  constructor(limit = OUTPUT_LIMIT) {
    this.limit = limit;
    this.parts = [];
    this.length = 0;
  }

  push(text) {
    if (!text) return;
    if (text.length >= this.limit) {
      this.parts = [text.slice(text.length - this.limit)];
      this.length = this.limit;
      return;
    }
    this.parts.push(text);
    this.length += text.length;
    while (this.length > this.limit) {
      const excess = this.length - this.limit;
      const first = this.parts[0];
      if (first.length <= excess) {
        this.parts.shift();
        this.length -= first.length;
      } else {
        this.parts[0] = first.slice(excess);
        this.length -= excess;
      }
    }
  }

  text() {
    return this.parts.join("");
  }
}

function captureOutput(stream) {
  const ring = new OutputRing();
  const decoder = new StringDecoder("utf8");
  stream.on("data", (chunk) => ring.push(decoder.write(chunk)));
  stream.on("end", () => ring.push(decoder.end()));
  return ring;
}

function watchChild(child) {
  const state = { exit: undefined, error: undefined };
  child.once("error", (error) => {
    state.error = error;
  });
  child.once("exit", (code, signal) => {
    state.exit = { code, signal };
  });
  return state;
}

function tailOrEmpty(text) {
  const tail = text.trimEnd();
  return tail || "(empty)";
}

function outputReport(output) {
  return [`--- cloud stdout tail ---\n${tailOrEmpty(output.stdout.text())}`, `--- cloud stderr tail ---\n${tailOrEmpty(output.stderr.text())}`].join("\n");
}

function processState(state) {
  if (state.error) return `spawn error: ${state.error.message}`;
  if (state.exit) return `exited with code ${state.exit.code ?? "null"}${state.exit.signal ? `, signal ${state.exit.signal}` : ""}`;
  return "still running";
}

async function waitForHealthy(child, state, output, port, startupMs) {
  const base = `http://127.0.0.1:${port}`;
  const listenLine = `pipi cloud listening on 127.0.0.1:${port}`;
  const deadline = Date.now() + startupMs;
  let delay = 25;
  let lastHealth = "the child did not print its listen line";
  for (;;) {
    if (state.error) return { ok: false, lastHealth: `spawn error: ${state.error.message}` };
    if (state.exit) return { ok: false, lastHealth: `the child exited before /healthz answered` };
    // The listen line must come from this child, not merely any already-bound
    // process answering on the port: that is what makes a lost bind race
    // diagnosable instead of cross-connecting two tests.
    if (!output.stdout.text().includes(listenLine)) {
      lastHealth = "waiting for the child's own listen line";
    } else {
      try {
        const response = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1_000) });
        if (response.ok) return { ok: true, lastHealth: "ok" };
        lastHealth = `/healthz returned HTTP ${response.status}`;
      } catch (error) {
        lastHealth = `/healthz failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, lastHealth: `timed out after ${startupMs}ms; ${lastHealth}` };
    await sleep(Math.min(delay, remaining));
    delay = Math.min(Math.ceil(delay * 1.6), 250);
  }
}

async function stopFailedChild(child, state, closed) {
  if (!state.exit && child.exitCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {}
    await Promise.race([closed, sleep(600)]);
  }
  if (!state.exit && child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {}
    await Promise.race([closed, sleep(200)]);
  }
}

/**
 * The cloud server as a test fixture: a freshly selected port, stdout/stderr
 * retained as bounded tails, and an error that carries both when startup fails.
 * A port lost in the small bind-after-probe race is retried on a fresh port.
 */
export async function startCloudServer({ env = {}, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-cloud-test-")), startupMs = STARTUP_MS, attempts = STARTUP_ATTEMPTS } = {}) {
  const collisions = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(root, "cloud/server.mjs")], {
      env: {
        ...process.env,
        RESEND_API_KEY: "",
        PIPI_MAIL_WEBHOOK: "",
        ...env,
        PORT: String(port),
        HOST: "127.0.0.1",
        PIPI_CLOUD_DATA: dataDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = { stdout: captureOutput(child.stdout), stderr: captureOutput(child.stderr) };
    const state = watchChild(child);
    const closed = new Promise((resolve) => child.once("close", resolve));
    const health = await waitForHealthy(child, state, output, port, startupMs);
    if (health.ok) {
      return {
        child,
        port,
        dataDir,
        base: `http://127.0.0.1:${port}`,
        ws: `ws://127.0.0.1:${port}`,
        output: () => outputReport(output),
      };
    }

    if (state.exit || state.error) await Promise.race([closed, sleep(100)]);
    const report = [
      `cloud startup attempt ${attempt}/${attempts} on 127.0.0.1:${port}`,
      `process: ${processState(state)}`,
      `last health: ${health.lastHealth}`,
      outputReport(output),
    ].join("\n");
    const combinedOutput = `${output.stdout.text()}\n${output.stderr.text()}`;
    const lostPort = state.exit && /EADDRINUSE|address already in use/i.test(combinedOutput);
    await stopFailedChild(child, state, closed);
    if (lostPort && attempt < attempts) {
      collisions.push(`attempt ${attempt}: port ${port} was bound by another process first`);
      continue;
    }
    const earlier = collisions.length ? `Earlier bind races:\n${collisions.join("\n")}\n` : "";
    throw new Error(`the cloud server did not start\n${earlier}${report}`);
  }
  throw new Error("the cloud server did not start: no startup attempt was made");
}
