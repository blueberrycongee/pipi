import { expect, test } from "nsh/test";
import { fakeBackend } from "../dev/fake-pi";
import type { DaemonSession } from "../pi/daemon";
import {
  boot, currentDaemonId, duplicateSession, isSwitching, openDaemonSession,
  pendingSession, sessionState, shutdownStore, transcriptRows,
} from "./app";
import { useBackend } from "./backend";

const persona = (id: string): DaemonSession => ({
  id, persona: true, personaId: id, title: id, cwd: `/personas/${id}`, file: `/sessions/${id}.pipi-agent.jsonl`,
  agentId: "antigravity", agentName: "Antigravity", driver: "acp", runtimeMode: "full-access",
  status: "idle", unread: false, loaded: true, depth: 0, createdAt: 1, lastActive: 1,
});

async function until(ready: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("session did not land");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("an already answered outgoing history RPC cannot land on the next persona before its attach", async () => {
  const wallpaper = persona("wallpaper");
  const pip = persona("pip");
  const base = fakeBackend({
    daemonSessions: [wallpaper, pip],
    sessions: [wallpaper, pip].map((s) => ({ id: s.id, path: s.file!, name: s.id, firstMessage: s.id, messageCount: 2, created: 1, modified: 1 })),
    distinctHistories: true,
  });
  const connect = base.connectDaemon!;
  let cutover = false;
  let hold = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  base.connectDaemon = async (callbacks) => {
    const daemon = await connect(callbacks);
    const attach = daemon.attach.bind(daemon);
    daemon.attach = async (spec) => {
      if (hold && spec.id === wallpaper.id) await gate;
      const result = await attach(spec);
      if (spec.id !== pip.id) return result;
      let deliver!: (chunk: string) => void;
      const write = result.transport.write.bind(result.transport);
      result.transport.write = (chunk) => {
        const cmd = JSON.parse(chunk);
        if (cmd.type !== "clone") return write(chunk);
        deliver(JSON.stringify({ id: cmd.id, type: "response", command: "clone", success: true, data: { cancelled: false } }) + "\n");
      };
      const listen = result.transport.onStdout.bind(result.transport);
      result.transport.onStdout = (handler) => listen((chunk) => {
        deliver = handler;
        handler(chunk);
        // The response has resolved PiClient's promise, but syncSession has not resumed.
        if (cutover && chunk.includes('"command":"get_messages"')) {
          cutover = false;
          hold = true;
          openDaemonSession(wallpaper.id);
        }
      });
      return result;
    };
    return daemon;
  };
  useBackend(base);
  try {
    await boot();
    for (const s of [wallpaper, pip]) {
      openDaemonSession(s.id);
      await until(() => currentDaemonId() === s.id && !isSwitching());
    }
    cutover = true;
    await duplicateSession();
    expect(pendingSession()?.daemonId).toBe(wallpaper.id);
    expect(transcriptRows().find((r) => r.kind === "user")?.text).toBe("wallpaper");
    release();
    await until(() => !isSwitching());
    expect(sessionState()?.sessionFile).toBe(wallpaper.file);
  } finally {
    release();
    shutdownStore();
  }
});
