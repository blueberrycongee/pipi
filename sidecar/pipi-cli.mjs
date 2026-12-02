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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { alternateDaemonHomes, connectDaemon, daemonHome } from "./daemon-client.mjs";

const argv = process.argv.slice(2);

/**
 * Removes global `--home` arguments from the command line. The last one wins:
 * older installed shims may prepend their install-time home before the user's
 * own arguments, and an explicit later `--home` must override that default.
 */
export function extractHomeArgs(args) {
  const stripped = [];
  let home;
  let error;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--home") {
      if (i + 1 >= args.length) {
        error = "--home needs a directory";
        continue;
      }
      home = args[++i];
      if (!home) error = "--home needs a directory";
    } else if (arg.startsWith("--home=")) {
      home = arg.slice("--home=".length);
      if (!home) error = "--home needs a directory";
    } else {
      stripped.push(arg);
    }
  }
  return { args: stripped, home, error };
}

const USAGE = `usage:
  pipi agents
  pipi sessions
  pipi start --agent <id> --title <title> [--cwd <dir>] [--worktree] [--mode <mode>] [--model <m>] [--thinking <t>] <task>
  pipi send [--from <label>] <session> <message>
  pipi read <session>
  pipi pip [--agent <id>] [--from <label>] [<message>]
  pipi stop [--force] <session>
  pipi wait <session>
  pipi emit <topic> [--text <msg>] [--json <json>] [--file <path>...] [--dedup <key>]
  pipi triggers [list | create --name <n> (--every <min> | --cron <expr> | --at <iso>) --prompt <text> [--persona <id> | --session <id>] [--once] [--no-skip-busy] [--missed skip|fire-once] | enable <id> | disable <id> | test <id> [--mode baseline|dry-run|fire] | rm <id> | pause-all | resume-all]
  pipi events [--trigger <id>] [--limit 20]
  pipi mcp-config
  pipi install

options:
  --home <dir>   the session daemon's home (last occurrence wins; PIPI_HOME is honored otherwise)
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
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) out[body.slice(0, eq)] = body.slice(eq + 1);
      else out[body] = args[++i];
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

const attributionFlags = (f) => {
  const fromSessionId = String(process.env.PIPI_SESSION_ID || "").trim();
  const fromLabel = typeof f.from === "string" ? f.from.trim() : "";
  return {
    ...(fromSessionId ? { fromSessionId } : {}),
    ...(fromLabel ? { fromLabel } : {}),
  };
};

export function formatSendReceipt(res) {
  const target = res.sessionId || res.id || "session";
  const status = res.status ? ` (${res.status})` : "";
  const reviving = res.queued && (res.delivery === "reviving" || res.status === "failed" || res.status === "interrupted");
  const verb = !res.queued ? "delivered to" : reviving ? "reviving and queued for" : "queued for";
  return `${verb} ${target}${status}`;
}

const oneLine = (text) => String(text || "").replace(/\s+/g, " ").trim();

export function sendReceiptWarning(res) {
  const status = String(res?.status || "");
  const failed = status === "failed" || status === "interrupted";
  if (!failed && !res?.lastError) return undefined;
  const detail = res.lastError ? ` (${oneLine(res.lastError).slice(0, 240)})` : "";
  if (failed) return `warning: target session was ${status}${detail}${res.queued ? " — reviving" : ""}`;
  return `warning: target session reported a recent error${detail}`;
}

function warnSendReceipt(res) {
  const warning = sendReceiptWarning(res);
  if (warning) process.stderr.write(`${warning}\n`);
}

export function personaDeliveryWarning(persona, res) {
  const status = String(res?.status || persona?.status || "");
  const lastError = res?.lastError || persona?.error || "";
  const failed = status === "failed" || status === "interrupted";
  if (!failed && !lastError) return undefined;
  const detail = lastError ? ` (${oneLine(lastError).slice(0, 240)})` : "";
  return `warning: persona ${persona.id} (${persona.title}) was ${status || "unhealthy"}${detail} — reviving and delivering`;
}

function warnPersonaDelivery(persona, res) {
  const warning = personaDeliveryWarning(persona, res);
  if (warning) process.stderr.write(`${warning}\n`);
  else warnSendReceipt(res);
}

function warnAlternateDaemonHomes(resolvedHome) {
  const others = alternateDaemonHomes(resolvedHome).filter((candidate) => {
    try {
      return fs.existsSync(path.join(candidate, "daemon.json"));
    } catch {
      return false;
    }
  });
  if (others.length) process.stderr.write(`note: multiple pipi daemon homes detected; using ${resolvedHome}; other daemon state exists at ${others.join(", ")}\n`);
}

async function main() {
  const parsed = extractHomeArgs(argv);
  if (parsed.error) fail(new Error(parsed.error));
  const home = daemonHome(parsed.home);
  warnAlternateDaemonHomes(home);
  const [command, ...rest] = parsed.args;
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
      if (!id || !words.length) fail(new Error("usage: pipi send [--from <label>] <session> <message>"));
      const res = await call("send", { sessionId: id, message: words.join(" "), ...attributionFlags(f) });
      warnSendReceipt(res);
      print(formatSendReceipt(res));
      break;
    }
    case "pip": {
      const message = f._.join(" ").trim();
      const known = (await call("list")).sessions;
      const held = known.find((s) => s.persona && (s.personaId ?? "default") === "default") ?? known.find((s) => s.persona);
      if (!held || (f.agent && f.agent !== held.agentId)) {
        if (held && (held.status === "failed" || held.status === "interrupted")) process.stderr.write(`warning: previous Super Agent was ${held.status} — replacing it\n`);
        const res = await call("start_session", {
          input: { persona: true, replacePersona: held?.id, agentId: f.agent || "pi", model: f.model, thinking: f.thinking, ...(message ? { message } : {}) },
          ...attributionFlags(f),
        });
        print(res.session.id);
      } else {
        if (f.model || f.thinking) await call("set_session_choices", { sessionId: held.id, input: { model: f.model, thinking: f.thinking } });
        if (message) {
          const res = await call("send", { sessionId: held.id, message, ...attributionFlags(f) });
          warnPersonaDelivery(held, res);
          print(held.id);
        } else {
          if (held.status === "failed" || held.status === "interrupted") process.stderr.write(`warning: Super Agent is ${held.status}; sending a message will queue it while pipi revives it\n`);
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
        case "create": {
          // Parse here rather than in the shared flag reader: --once and --no-skip-busy are booleans.
          const cf = { _: [] };
          for (let i = 1; i < rest.length; i++) {
            const arg = rest[i];
            if (arg === "--once") cf.once = true;
            else if (arg === "--no-skip-busy") cf.skipBusy = false;
            else if (arg.startsWith("--")) cf[arg.slice(2)] = rest[++i];
            else cf._.push(arg);
          }
          const kinds = [cf.every !== undefined, cf.cron !== undefined, cf.at !== undefined].filter(Boolean).length;
          if (!cf.name || kinds !== 1 || cf.prompt === undefined) {
            fail(new Error("usage: pipi triggers create --name <name> (--every <min> | --cron <expr> | --at <iso>) --prompt <text> [--persona <id> | --session <id>] [--once] [--no-skip-busy] [--missed skip|fire-once]"));
          }
          if (cf.persona && cf.session) fail(new Error("choose either --persona or --session, not both"));
          if (cf.missed !== undefined && cf.missed !== "skip" && cf.missed !== "fire-once") fail(new Error("--missed must be skip or fire-once"));
          const source = cf.every !== undefined ? { type: "schedule", everyMinutes: Number(cf.every) } : cf.cron !== undefined ? { type: "schedule", cron: cf.cron } : { type: "schedule", at: cf.at };
          const target = cf.session ? { type: "session", sessionId: cf.session } : { type: "persona", ...(cf.persona ? { personaId: cf.persona } : {}) };
          const res = await call("create_trigger", {
            trigger: {
              name: cf.name,
              source,
              target,
              prompt: cf.prompt,
              ...(cf.once === true ? { once: true } : {}),
              ...(cf.skipBusy === false ? { skipIfBusy: false } : {}),
              ...(cf.missed ? { missedPolicy: cf.missed } : {}),
            },
          });
          print(`${res.trigger.id}\t${res.trigger.enabled ? "on" : "off"}\t${res.trigger.name}${res.trigger.nextAt ? `\tnext ${new Date(res.trigger.nextAt).toISOString()}` : ""}`);
          break;
        }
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
          fail(new Error("usage: pipi triggers [list | create ... | enable <id> | disable <id> | test <id> | rm <id> | pause-all | resume-all]"));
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

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) main().catch(fail);
