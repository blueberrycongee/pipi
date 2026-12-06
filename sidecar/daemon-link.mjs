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
// `kind` is who the daemon should treat this pipe as: the app's own link is "ui",
// a link a paired device asked the host for is "device" — with less authority.
const kindAt = argv.indexOf("--kind");
const kind = kindAt >= 0 ? String(argv[kindAt + 1]) : "ui";
const scopeAt = argv.indexOf("--client-scope");
const clientScope = scopeAt >= 0 ? String(argv[scopeAt + 1]) : undefined;
const syncEvents = argv.includes("--sync-events") ? true : undefined;

let channel;
try {
  channel = await connectDaemon({ home, kind, timeoutMs: 15_000, clientScope, syncEvents, raw: true });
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
  relayStdin();
}

// stdin is still relayed byte-for-byte without line decoding or concatenation.
// The one framing rule is the daemon's: a final record that closes stdin
// without its LF gets that LF before the link lets go.
function relayStdin() {
  let endsAtLineBreak = true;
  let inputEnded = false;
  let orderly = false;
  let pendingWrites = 0;
  const finishIfFlushed = () => {
    if (!inputEnded || pendingWrites > 0 || orderly) return;
    orderly = true;
    closeConn();
  };
  const writeConn = (chunk) => {
    if (conn.destroyed) return;
    pendingWrites++;
    const flushed = conn.write(chunk, () => {
      pendingWrites--;
      finishIfFlushed();
    });
    if (!flushed) process.stdin.pause();
  };
  process.stdin.on("data", (chunk) => {
    if (chunk.length) endsAtLineBreak = chunk[chunk.length - 1] === 0x0a;
    writeConn(chunk);
  });
  process.stdin.on("end", () => {
    inputEnded = true;
    if (!endsAtLineBreak) writeConn(Buffer.from([0x0a]));
    finishIfFlushed();
  });
  conn.on("drain", () => {
    if (!inputEnded) process.stdin.resume();
  });
  conn.on("close", () => exit(orderly ? 0 : 1));
}

process.stdin.on("error", () => {
  closeConn();
  exit(1);
});
process.stdout.on("error", () => {
  closeConn();
  exit(1);
});
conn.on("error", () => exit(1));
startRelay().catch(() => {
  closeConn();
  exit(1);
});
