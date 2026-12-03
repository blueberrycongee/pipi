// App ↔ daemon relay (`sidecar/daemon-link.mjs`):
//
//   node sidecar/daemon-link.mjs --home <dir>
//
// The app spawns this like any other sidecar and gets a NDJSON stdio pipe;
// the link forwards every line to the session daemon's TCP control channel
// and every line back. When the daemon is absent the link starts it detached
// (`daemon-client.mjs`), so the app's one child process is this thin relay —
// close the window and only the link dies; the sessions' owner stays up.
import { connectDaemon, daemonHome } from "./daemon-client.mjs";

const argv = process.argv.slice(2);
const homeAt = argv.indexOf("--home");
const home = daemonHome(homeAt >= 0 ? argv[homeAt + 1] : undefined);

let channel;
try {
  channel = await connectDaemon({ home, kind: "ui", raw: true });
} catch (error) {
  process.stderr.write(`daemon-link: ${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
}

const { conn } = channel;
let exiting = false;
const exit = (code) => {
  if (exiting) return;
  exiting = true;
  process.exit(code);
};
const closeConn = () => {
  if (!conn.destroyed) conn.destroy();
};

function writeOut(chunk) {
  return new Promise((resolve, reject) => {
    const flushed = () => {
      process.stdout.removeListener("error", failed);
      resolve();
    };
    const failed = (error) => {
      process.stdout.removeListener("drain", flushed);
      reject(error);
    };
    process.stdout.once("error", failed);
    if (process.stdout.write(chunk)) {
      process.stdout.removeListener("error", failed);
      resolve();
    } else {
      process.stdout.once("drain", flushed);
    }
  });
}

async function startRelay() {
  if (channel.staleDaemon) {
    await writeOut(
      `${JSON.stringify({
        type: "link",
        staleDaemon: true,
        daemonFingerprint: channel.daemonFingerprint,
        expectedFingerprint: channel.expectedFingerprint,
      })}\n`,
    );
  }
  for (const chunk of channel.replayChunks ?? []) await writeOut(chunk);
  conn.pipe(process.stdout, { end: false });
  process.stdin.pipe(conn);
}

process.stdin.on("end", closeConn);
process.stdin.on("error", () => {
  closeConn();
  exit(1);
});
process.stdout.on("error", () => {
  closeConn();
  exit(1);
});
conn.on("close", () => exit(0));
conn.on("error", () => exit(1));
startRelay().catch(() => {
  closeConn();
  exit(1);
});
