// Runs the phone's tests against a real computer side: starts the remote host
// (`sidecar/remote-host.mjs`, on a scripted agent and a throwaway agent
// directory) and the cloud (`cloud/server.mjs`), then `nsh test` with whatever
// arguments follow:
//
//   node dev/run-mobile-tests.mjs                       # headless
//   node dev/run-mobile-tests.mjs --target ios          # in the simulator (it shares this machine's localhost)
//   node dev/run-mobile-tests.mjs MobileShots.test.tsx --target ios
//
// The tests find them at fixed places: the host on 127.0.0.1:47711 with pairing
// code TESTC0DE2345, the cloud on :47712 with sign-in code 424242. The host
// offers its pairing code again each time it is spent, and lets in every device
// that asks through the cloud, two seconds after it asks (long enough for a
// test to see the code on the phone).
//
// A test plays the person at the computer, and the network, through :47713
// (`computer()` in `Mobile.test.tsx`):
//
//   GET  /state               the paired devices, and what the phone asked the desktop app to keep
//   GET  /drop?ms=3000        the network goes away for that long: every connection is cut, none is taken
//   GET  /revoke              every paired device is removed, as Settings → Devices does
//   GET  /approvals?answer=   how the next devices asking to be let in are answered: allow (default), deny, ignore
//   POST /configure           what the desktop app tells the host changed (a project added, a session archived)
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pairPeer } from "../sidecar/mesh-client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (!args.some((arg) => arg.endsWith(".tsx"))) {
  const files = ["Mobile.test.tsx", "MobileShell.test.tsx", "MobileStage3.test.tsx", "MobileStage4A.test.tsx", "MobileStage4B.test.tsx"];
  let current;
  let interrupted = 0;
  const interrupt = (signal, code) => {
    interrupted = code;
    current?.kill(signal);
  };
  process.on("SIGINT", () => interrupt("SIGINT", 130));
  process.on("SIGTERM", () => interrupt("SIGTERM", 143));
  let failed = false;
  for (const file of files) {
    if (interrupted) break;
    const code = await new Promise((resolve) => {
      current = spawn(process.execPath, [fileURLToPath(import.meta.url), file, ...args], { cwd: root, stdio: "inherit" });
      current.once("error", (error) => {
        console.error(error.message);
        resolve(1);
      });
      current.once("close", resolve);
    });
    failed ||= code !== 0;
  }
  process.exit(interrupted || (failed ? 1 : 0));
}
const HOST_PORT = 47711;
const CLOUD_PORT = 47712;
const CONTROL_PORT = 47713;
const HOST2_PORT = 47811;
// The folders as the system names them: the temporary directory is a symlink on macOS, and an agent's
// working directory is its real path.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mobile-")));
const project = path.join(scratch, "demo-project");
const other = path.join(scratch, "other-project");
fs.mkdirSync(path.join(project, "src"), { recursive: true });
fs.mkdirSync(other, { recursive: true });
fs.mkdirSync(path.join(scratch, "agent"), { recursive: true });
// A screenshot into a folder that is not there throws, and the shots run takes that for headless.
fs.mkdirSync(path.join(root, ".nsh/shots"), { recursive: true });

const children = [];
let stopping = false;
const stop = (code) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  // The session daemons outlive the hosts that started them, as they outlive the desktop app: end them with the run.
  for (const hostDir of ["host", "host2"]) {
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(scratch, hostDir, "daemon", "daemon.json"), "utf8")).pid);
    } catch {}
  }
  setTimeout(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
    process.exit(code);
  }, 300);
};
process.on("SIGINT", () => stop(130));
process.on("SIGTERM", () => stop(143));

const cloud = spawn(process.execPath, [path.join(root, "cloud/server.mjs")], {
  env: { ...process.env, PORT: String(CLOUD_PORT), HOST: "127.0.0.1", PIPI_CLOUD_DATA: path.join(scratch, "cloud"), PIPI_CLOUD_TEST_CODE: "424242", RESEND_API_KEY: "", PIPI_MAIL_WEBHOOK: "" },
  stdio: "ignore",
});
children.push(cloud);

const host = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir: path.join(scratch, "host"), port: HOST_PORT, name: "Test Mac" })], {
  env: {
    ...process.env,
    HOME: scratch,
    PIPI_REMOTE_TEST_CODE: "TESTC0DE2345",
    PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"),
    PI_CODING_AGENT_DIR: path.join(scratch, "agent"),
    FAKE_AGENT_PACE: process.env.FAKE_AGENT_PACE ?? "15",
    PIPI_TRUST_SYNC_MS: "250",
  },
  stdio: ["pipe", "pipe", "inherit"],
});
children.push(host);

// Stage 4A's second same-account computer. It shares the cloud account but has
// its own data directory, host identity, delegated host key, devices, and scopes.
const host2 = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir: path.join(scratch, "host2"), port: HOST2_PORT, name: "Second Mac" })], {
  env: {
    ...process.env,
    HOME: scratch,
    PIPI_REMOTE_TEST_CODE: "TESTC0DE2345",
    PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"),
    PI_CODING_AGENT_DIR: path.join(scratch, "agent2"),
    FAKE_AGENT_PACE: process.env.FAKE_AGENT_PACE ?? "15",
    PIPI_TRUST_SYNC_MS: "250",
  },
  stdio: ["pipe", "pipe", "inherit"],
});
children.push(host2);

const tell = (command) => host.stdin.write(`${JSON.stringify(command)}\n`);
const tell2 = (command) => host2.stdin.write(`${JSON.stringify(command)}\n`);

/** What the desktop app has told the host, as the app would keep it: a test changes it through `/configure`. */
let desktop = { workspaces: [project, other], activeWorkspace: project, agentOverrides: { pi: { binaryPath: process.execPath } } };
let devices = [];
let devices2 = [];
/** What the phone asked the desktop app to keep (`device_archive`, `device_workspace`). */
const asked = [];
let approvals = "allow";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function cloudToken() {
  const base = `http://127.0.0.1:${CLOUD_PORT}`;
  for (let tries = 0; ; tries++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {}
    if (tries > 100) throw new Error("the cloud did not start");
    await sleep(50);
  }
  const post = (route, body) => fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((response) => response.json());
  await post("/v1/auth/start", { email: "pip@example.com" });
  return { url: base, token: (await post("/v1/auth/verify", { email: "pip@example.com", code: "424242", device: { name: "Test Mac", platform: "desktop" } })).token };
}

let cloudSignInPromise;
const cloudSignIn = () => (cloudSignInPromise ??= cloudToken());

const control = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const answer = (body) => {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/state") return answer({ devices, devices2, asked, desktop, project, other });
  if (url.pathname === "/state2") return answer({ devices: devices2, desktop, project, other });
  if (url.pathname === "/drop") {
    tell({ type: "test_drop", ms: Number(url.searchParams.get("ms")) || 3000 });
    return answer({ ok: true });
  }
  if (url.pathname === "/revoke") {
    for (const device of devices) tell({ type: "revoke", deviceId: device.id });
    return answer({ ok: true });
  }
  if (url.pathname === "/revoke2") {
    for (const device of devices2) tell2({ type: "revoke", deviceId: device.id });
    return answer({ ok: true });
  }
  if (url.pathname === "/approvals") {
    approvals = url.searchParams.get("answer") || "allow";
    return answer({ ok: true });
  }
  if (url.pathname === "/configure" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      desktop = { ...desktop, ...JSON.parse(body || "{}") };
      tell({ type: "configure", ...desktop });
      answer({ ok: true });
    });
    return;
  }
  res.writeHead(404).end();
});
control.on("error", (error) => {
  console.error(`port ${CONTROL_PORT}: ${error.message}`);
  stop(1);
});
control.listen(CONTROL_PORT, "127.0.0.1");

let buffer = "";
let started = false;
let host1CloudOnline = false;
let host2CloudOnline = false;
let primaryCertified = false;
let secondaryKeyReady = false;
let secondaryCertified = false;
let pairingComputers = false;
let computerPairingStarted = false;
let computersPaired = false;
let primaryPairingReady = false;
const needsSecondary = args.includes("MobileStage4A.test.tsx");
const fixtureTimeout = setTimeout(() => {
  console.error("mobile test fixture did not become ready");
  stop(1);
}, 30_000);
const statusTimer = setInterval(() => {
  if (host1CloudOnline && needsSecondary) tell({ type: "host_status" });
  if (host2CloudOnline && needsSecondary) tell2({ type: "host_status" });
}, 250);

function startTests() {
  if (started || !host1CloudOnline || !host2CloudOnline) return;
  if (needsSecondary && (!computersPaired || !secondaryCertified || !primaryPairingReady)) return;
  started = true;
  clearTimeout(fixtureTimeout);
  clearInterval(statusTimer);
  const env = { ...process.env, PIPI_MOBILE_TEST: args.some((arg) => arg === "--target" || arg.startsWith("--target=") || arg.startsWith("--attach")) ? "native" : "headless" };
  const run = spawn("nsh", ["test", ...args], { cwd: root, env, stdio: "inherit" });
  children.push(run);
  run.on("error", (error) => {
    console.error(error.message);
    stop(1);
  });
  run.on("exit", (code) => stop(code ?? 1));
}

function prepareComputerPairing() {
  if (!primaryCertified || !secondaryKeyReady || pairingComputers) return;
  pairingComputers = true;
  tell({ type: "pairing_start", allowComputerRole: true });
}

host.stdout.setEncoding("utf8");
host.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "ready") {
      if (event.port !== HOST_PORT) {
        console.error(`port ${HOST_PORT} is taken`);
        stop(1);
      }
      void cloudSignIn().then((signIn) => {
        tell({ type: "configure", ...desktop, cloud: signIn });
        tell({ type: "pairing_start" });
      });
    } else if (event.type === "devices") {
      devices = event.devices;
    } else if (event.type === "device_archive" || event.type === "device_workspace") {
      asked.push(event);
      // The desktop app keeps what it is asked to, and tells the host so: the phone hears it back.
      if (event.type === "device_workspace") desktop.workspaces = event.listed ? [...new Set([...desktop.workspaces, event.path])] : desktop.workspaces.filter((entry) => entry !== event.path);
      else {
        const archived = { ...(desktop.archivedSessions ?? {}) };
        if (event.archived) archived[event.path] = { archivedAt: Date.now(), ...(event.cwd ? { cwd: event.cwd } : {}) };
        else delete archived[event.path];
        desktop.archivedSessions = archived;
      }
      tell({ type: "configure", ...desktop });
    } else if (event.type === "pairing" && event.code === null && (!pairingComputers || computersPaired)) {
      tell({ type: "pairing_start" });
    } else if (event.type === "pairing" && event.code && pairingComputers && !computerPairingStarted) {
      computerPairingStarted = true;
      void pairPeer({ dataDir: path.join(scratch, "host2"), address: `127.0.0.1:${HOST_PORT}`, code: event.code, role: "headless", name: "Second Mac" })
        .then(() => {
          computersPaired = true;
          tell({ type: "pairing_start" });
        })
        .catch((error) => {
          console.error(`mobile test fixture could not pair the computers: ${error.message}`);
          stop(1);
        });
    } else if (event.type === "pairing" && computersPaired) {
      primaryPairingReady = true;
      startTests();
    } else if (event.type === "host_status") {
      primaryCertified = event.trust?.certified === true;
      prepareComputerPairing();
    } else if (event.type === "approval") {
      const how = approvals;
      if (how !== "ignore") setTimeout(() => tell({ type: "approve", requestId: event.requestId, allow: how === "allow" }), 2_000);
    } else if (event.type === "cloud" && event.state === "online") {
      host1CloudOnline = true;
      startTests();
    }
  }
});
let buffer2 = "";
host2.stdout.setEncoding("utf8");
host2.stdout.on("data", (chunk) => {
  buffer2 += chunk;
  for (let end = buffer2.indexOf("\n"); end !== -1; end = buffer2.indexOf("\n")) {
    const line = buffer2.slice(0, end);
    buffer2 = buffer2.slice(end + 1);
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "ready") {
      if (event.port !== HOST2_PORT) {
        console.error(`port ${HOST2_PORT} is taken`);
        stop(1);
      }
      // Let the fixture's primary computer win the account trust-anchor race.
      // Production treats the first enrolled computer as the root of trust; making
      // that deterministic here keeps the manual enrollment on the signer itself.
      setTimeout(() => {
        void cloudSignIn().then((signIn) => {
          tell2({ type: "configure", ...desktop, cloud: signIn });
          tell2({ type: "pairing_start" });
        });
      }, 2_000);
    } else if (event.type === "devices") {
      devices2 = event.devices;
    } else if (event.type === "pairing" && event.code === null) {
      tell2({ type: "pairing_start" });
    } else if (event.type === "approval") {
      // Stage 4A asserts delegated enrollment never reaches this path. Manual
      // pairing remains available, so answer it the same way when a test uses it.
      const how = approvals;
      if (how !== "ignore") setTimeout(() => tell2({ type: "approve", requestId: event.requestId, allow: how === "allow" }), 2_000);
    } else if (event.type === "cloud" && event.state === "online") {
      host2CloudOnline = true;
      startTests();
    } else if (event.type === "host_status") {
      secondaryKeyReady = Boolean(event.trust?.lastSyncAt);
      secondaryCertified = event.trust?.certified === true;
      prepareComputerPairing();
      startTests();
    }
  }
});
host2.on("exit", () => {
  if (!started) stop(1);
});

host.on("exit", () => {
  if (!started) stop(1);
});
