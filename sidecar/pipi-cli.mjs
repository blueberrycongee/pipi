// The `pipi` command line (`sidecar/pipi-cli.mjs`):
//
//   pipi agents                        list agent harnesses
//   pipi sessions                      list sessions (id, status, title)
//   pipi start --agent claude --title "T" --cwd . "task"   start a session (prints its id)
//   pipi send <id> "message"           message a session (queues while it works)
//   pipi read <id>                     a session's state and last answer
//   pipi pip ["message"]               talk to your Super Agent (started on first use)
//   pipi stop [--force] <id>           abort its run (and its children's); --force kills at once
//   pipi wait <id>                     block until the session settles; print the answer
//   pipi emit <topic> [--text ..]      publish an event; matching topic triggers wake their targets
//   pipi triggers [list|enable|…]      list and manage automations
//   pipi events                        what the triggers saw lately, and what became of it
//   pipi mcp-config                    print an MCP server config for agents not launched by pipi
//   pipi install                       install `pipi` itself into ~/.local/bin
//
// Every command is one control-channel call against the session daemon
// (`daemon-client.mjs` starts it detached when absent).
import path from "node:path";
import { connectDaemon, daemonHome } from "./daemon-client.mjs";

const argv = process.argv.slice(2);
const homeAt = argv.indexOf("--home");
const home = daemonHome(homeAt >= 0 ? argv[homeAt + 1] : undefined);

const USAGE = `usage:
  pipi agents
  pipi sessions
  pipi start --agent <id> --title <title> [--cwd <dir>] [--worktree] [--mode <mode>] [--model <m>] [--thinking <t>] <task>
  pipi send <session> <message>
  pipi read <session>
  pipi pip [--agent <id>] [<message>]
  pipi stop [--force] <session>
  pipi wait <session>
  pipi emit <topic> [--text <msg>] [--json <json>] [--file <path>...] [--dedup <key>]
  pipi triggers [list | enable <id> | disable <id> | test <id> [--mode baseline|dry-run|fire] | rm <id> | pause-all | resume-all]
  pipi events [--trigger <id>] [--limit 20]
  pipi mcp-config
  pipi install

options:
  --home <dir>   the session daemon's home (the app's daemon is ~/.local/bin/pipi's own)
`;

function flags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--worktree") out.worktree = true;
    else if (arg === "--no-worktree") out.worktree = false;
    else if (arg === "--force") out.force = true;
    else if (arg === "--file") (out.files ??= []).push(args[++i]);
    else if (arg.startsWith("--")) {
      out[arg.slice(2)] = args[++i];
    } else {
      out._.push(arg);
    }
  }
  return out;
}

let seq = 0;
const pending = new Map();
let channel;

function call(type, payload = {}) {
  const id = `c${++seq}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    channel.send({ id, type, ...payload });
  });
}

const print = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`);
const fail = (error) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
};

async function main() {
  const stripped = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--home") i++;
    else stripped.push(argv[i]);
  }
  const [command, ...rest] = stripped;
  const f = flags(rest);
  channel = await connectDaemon({ home, kind: "cli" });
  let ready;
  const readyPromise = new Promise((resolve) => (ready = resolve));
  channel.onLine((msg) => {
    if (msg.type === "hello" && !channel._greeted) {
      channel._greeted = true;
      ready(msg);
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const w = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") w.reject(new Error(msg.error));
      else w.resolve(msg);
    }
  });
  channel.conn.on("error", fail);
  await readyPromise;

  switch (command) {
    case "agents": {
      const res = await call("list_agents");
      print(res.agents.map((a) => `${a.id}\t${a.name}\t${a.available === false ? "unavailable" : "ready"}`).join("\n") || "(none)");
      break;
    }
    case "sessions": {
      const res = await call("list");
      print(
        res.sessions
          .map((s) => `${s.id}\t${s.status}${s.unread ? "*" : ""}\t${s.agentName}\t${s.title}${s.parentId ? ` (child of ${s.parentId})` : ""}`)
          .join("\n") || "(none)",
      );
      break;
    }
    case "start": {
      const task = f._.join(" ").trim();
      if (!task) fail(new Error("pipi start needs a task message"));
      const res = await call("start_session", {
        input: {
          title: f.title || task.slice(0, 48),
          agentId: f.agent || "pi",
          cwd: f.cwd ? path.resolve(f.cwd) : process.cwd(),
          message: task,
          worktree: f.worktree === true,
          ...(f.mode ? { runtimeMode: f.mode } : {}),
          ...(f.model ? { model: f.model } : {}),
          ...(f.thinking ? { thinking: f.thinking } : {}),
        },
      });
      print(res.session.id);
      break;
    }
    case "send": {
      const [id, ...words] = f._;
      if (!id || !words.length) fail(new Error("usage: pipi send <session> <message>"));
      await call("send", { sessionId: id, message: words.join(" ") });
      print("sent");
      break;
    }
    case "pip": {
      const message = f._.join(" ").trim();
      const known = (await call("list")).sessions;
      const held = known.find((s) => s.persona && (s.personaId ?? "default") === "default") ?? known.find((s) => s.persona);
      if (!held || (f.agent && f.agent !== held.agentId)) {
        const res = await call("start_session", { input: { persona: true, replacePersona: held?.id, agentId: f.agent || "pi", model: f.model, thinking: f.thinking, ...(message ? { message } : {}) } });
        print(res.session.id);
      } else {
        if (f.model || f.thinking) await call("set_session_choices", { sessionId: held.id, input: { model: f.model, thinking: f.thinking } });
        if (message) {
          await call("send", { sessionId: held.id, message });
          print(held.id);
        } else {
          print(`${held.id}\t${held.status}\t${held.agentName}\t${held.title}`);
        }
      }
      break;
    }
    case "read": {
      const res = await call("read", { sessionId: f._[0] });
      print(res.session);
      break;
    }
    case "stop": {
      await call("stop", { sessionId: f._[0], force: f.force === true });
      print("stopped");
      break;
    }
    case "wait": {
      const res = await call("wait", { sessionId: f._[0] });
      if (res.status !== "idle") print(`status: ${res.status}`);
      print(res.answer ?? "");
      break;
    }
    case "emit": {
      const [topic, ...words] = f._;
      if (!topic) fail(new Error("usage: pipi emit <topic> [--text <msg>] [--json <json>] [--file <path>...] [--dedup <key>]"));
      let payload;
      if (f.json !== undefined) {
        try {
          payload = JSON.parse(f.json);
        } catch (error) {
          fail(new Error(`--json is not valid JSON: ${error.message}`));
        }
      }
      const text = f.text ?? (words.length ? words.join(" ") : undefined);
      const res = await call("emit_event", {
        topic,
        ...(text !== undefined ? { text } : {}),
        ...(payload !== undefined ? { payload } : {}),
        ...(f.files?.length ? { files: f.files.filter(Boolean).map((file) => path.resolve(file)) } : {}),
        ...(f.dedup ? { dedupKey: f.dedup } : {}),
      });
      if (!res.matched) print(`no trigger listens to ${topic}`);
      else print(res.results.map((r) => `${r.outcome}\t${r.name ?? r.triggerId ?? ""}${r.reason ? `\t${r.reason}` : ""}${r.sessionId ? `\t→ ${r.sessionId}` : ""}`).join("\n"));
      break;
    }
    case "triggers": {
      const [action = "list", ref] = f._;
      const need = () => ref || fail(new Error(`usage: pipi triggers ${action} <id>`));
      switch (action) {
        case "list": {
          const res = await call("list_triggers");
          const state = (t) => (res.pausedAll ? "paused" : t.completedAt ? "done" : t.enabled ? "on" : "off");
          const where = (t) => (t.target.type === "persona" ? `persona:${t.target.personaId ?? "default"}` : t.target.type === "session" ? t.target.sessionId : `spawn:${t.target.agent}`);
          if (res.pausedAll) print("(all automations are paused)");
          print(res.triggers.map((t) => `${t.id}\t${state(t)}\t${t.source.type}\t${t.name}\t→ ${where(t)}${t.lastFiredAt ? `\tlast ${new Date(t.lastFiredAt).toISOString()}` : ""}`).join("\n") || "(none)");
          break;
        }
        case "enable":
        case "disable": {
          const res = await call("update_trigger", { triggerId: need(), patch: { enabled: action === "enable" } });
          print(`${res.trigger.id}\t${res.trigger.enabled ? "on" : "off"}\t${res.trigger.name}`);
          break;
        }
        case "test": {
          const res = await call("test_trigger", { triggerId: need(), ...(f.mode ? { mode: f.mode } : {}), ...(f.text ? { text: f.text } : {}) });
          print(res.result);
          break;
        }
        case "rm":
        case "remove":
        case "delete": {
          const res = await call("delete_trigger", { triggerId: need() });
          print(`removed ${res.deleted}`);
          break;
        }
        case "pause-all":
        case "resume-all": {
          const res = await call("set_triggers_paused", { paused: action === "pause-all" });
          print(res.pausedAll ? "all automations paused" : "automations resumed");
          break;
        }
        default:
          fail(new Error("usage: pipi triggers [list | enable <id> | disable <id> | test <id> | rm <id> | pause-all | resume-all]"));
      }
      break;
    }
    case "events": {
      const res = await call("recent_events", { ...(f.trigger ? { trigger: f.trigger } : {}), limit: Number(f.limit) > 0 ? Number(f.limit) : 20 });
      print(
        res.events
          .map((e) => `${new Date(e.at).toISOString()}\t${e.outcome}${e.noop ? " (noop)" : ""}\t${e.triggerName}\t${e.summary ?? ""}${e.reason ? `\t(${e.reason})` : ""}${e.targetSessionId ? `\t→ ${e.targetSessionId}` : ""}`)
          .join("\n") || "(none)",
      );
      break;
    }
    case "mcp-config": {
      const res = await call("external_token");
      print(
        JSON.stringify(
          {
            mcpServers: {
              pipi: {
                type: "http",
                url: res.url,
                headers: { authorization: `Bearer ${res.token}` },
              },
            },
          },
          null,
          2,
        ),
      );
      break;
    }
    case "install": {
      const res = await call("install_cli");
      print(`installed: ${res.path}`);
      if (res.pathHint && !res.onPath) print(res.pathHint);
      break;
    }
    default:
      process.stdout.write(USAGE);
      process.exit(command ? 1 : 0);
  }
  channel.close();
  process.exit(0);
}

main().catch(fail);
