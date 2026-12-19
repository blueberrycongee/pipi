import { APP_ACTIONS } from "./manage-app.mjs";
import { DOC_ACTIONS } from "./manage-doc.mjs";
import { RUNTIME_ACTIONS } from "./manage-runtime.mjs";
import { TEAM_ACTIONS } from "./manage-team.mjs";

const WORK_ACTIONS = {
  "archive.list": "List local desktop Recents or archived:true. Optional query (title, first message or folder), cwd, offset and limit (1–25). Use file for archive actions or chat.open for fileless sessions.",
  "archive.open": "Open a local file from archive.list in the main chat, optionally newTab:true. Opening an archived session leaves it archived.",
  "archive.put": "Archive an idle saved conversation by file from Recents. No force or delete. Loaded sessions need desktop confirmation.",
  "archive.restore": "Restore file from archive.list with archived:true to its workspace without opening it.",
  "archive.rename": "Rename the idle primary conversation by file and name (1–120 characters).",
  "archive.duplicate": "Duplicate the idle primary conversation by file with the current engine. Requires an empty composer.",
  "archive.forkPoints": "List Pi user messages eligible for branching in the idle primary file. Optional offset and limit (1–25).",
  "archive.fork": "Branch the idle primary Pi file from entryId returned by archive.forkPoints. Requires an empty composer. Does not send the draft.",
  "archive.compact": "Compact the idle primary Pi file with send scope and desktop confirmation.",
  "archive.export": "Export the idle primary Pi file as HTML after desktop confirmation. Pi chooses the output path.",
  "project.list": "List registered local desktop workspaces in sidebar order with active, missing and collapsed state. Optional offset and limit (1–25).",
  "project.add": "Register an existing local folder without switching. Omit cwd for the system picker or provide an absolute cwd for desktop confirmation.",
  "project.open": "Switch the main desktop workspace to an exact registered cwd from project.list.",
  "project.move": "Move registered cwd to a zero-based index in project.list.",
  "project.collapse": "Set collapsed (boolean) for registered cwd in the desktop sidebar.",
  "project.git": "Read Git status and worktrees of registered cwd. Optional offset and limit (1–25) for worktrees.",
  "project.worktree": "Create an isolated Git worktree of registered cwd after desktop confirmation. Optional label (1–48 letters, digits, underscores or hyphens). opened:false keeps the checkout without switching.",
  "chat.open": "Open local sessionId from sessions_list in the desktop main pane. Optional newTab:true. Returns the active conversationId.",
  "chat.queue": "List queued and failed bubbles in the primary sessionId with conversationId and messageId. Optional offset and limit (1–25). Changes require distinct original desktop messages up to 800 characters.",
  "chat.edit": "Return a queued bubble to the empty desktop composer for human editing. Use sessionId, conversationId and messageId from chat.queue. Requires send scope and desktop confirmation.",
  "chat.withdraw": "Withdraw a queued bubble by sessionId, conversationId and messageId from chat.queue. Requires send scope and desktop confirmation.",
  "chat.retry": "Retry one failed original plain-text message by sessionId, conversationId and messageId from chat.queue. Requires send scope and desktop confirmation. No commands or replacement text.",
  "chat.policy": "Read run behavior and conversationId for the primary sessionId. Pi retry reflects the desktop preference.",
  "chat.setPolicy": "Set one idle primary sessionId and conversationId policy with send scope and desktop confirmation. Use key steeringMode or followUpMode with value all or one-at-a-time, or Pi autoCompactionEnabled or autoRetry with boolean value. Retry also sets the desktop preference.",
};

const actions = Object.create(null);
for (const [route, registry] of [
  ["app", APP_ACTIONS],
  ["app", DOC_ACTIONS],
  ["app", WORK_ACTIONS],
  ["app", { "persona.delete": "Delete a custom Super Agent and its data. From sessions_list({personaOnly:true}) pass id as sessionId and the matching personaId. Requires human confirmation in pipi." }],
  ["team", TEAM_ACTIONS],
  ["runtime", RUNTIME_ACTIONS],
]) {
  for (const [name, help] of Object.entries(registry)) {
    if (!/^[a-z][\w-]*\.[a-z][\w-]*$/.test(name) || Object.hasOwn(actions, name) || typeof help !== "string" || !help.trim()) {
      throw new Error(`Invalid or duplicate pipi_manage action: ${name}`);
    }
    actions[name] = { route, help };
  }
}

export function isAppAction(action) {
  return typeof action === "string" && actions[action]?.route === "app";
}

function checkArgs(value, keys) {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error("Expected a plain object");
  }
  for (const key of Object.keys(value)) {
    if (keys ? !keys.includes(key) : ["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Unexpected pipi_manage field");
  }
}

export function resolveManage(input, { mobileBeta, appActionAvailable }) {
  checkArgs(input, ["action", "args"]);
  const { action, args = {} } = input;
  const allowed = (name) => typeof name === "string" && Object.hasOwn(actions, name) && (mobileBeta || !name.startsWith("device."));
  const ready = (name) => (!isAppAction(name) && name !== "group.delete") || appActionAvailable(name) === true;
  if (action === "list") {
    checkArgs(args, ["domain", "query"]);
    const { domain = "", query = "" } = args;
    if (typeof domain !== "string" || typeof query !== "string" || domain.length > 64 || query.length > 128) throw new Error("Use a short domain or query");
    const needle = query.trim().toLowerCase();
    const names = Object.keys(actions).filter((name) =>
      (!domain || name.startsWith(domain + ".")) && allowed(name) && ready(name)
      && (!needle || (name + " " + actions[name].help).toLowerCase().includes(needle)),
    );
    if (domain || needle) return { result: { actions: names } };
    const domains = Object.create(null);
    for (const name of names) {
      const key = name.split(".")[0];
      if (!domains[key] || name.endsWith(".list")) domains[key] = name;
    }
    return { result: { domains } };
  }
  checkArgs(args, action === "help" ? ["action"] : action === "persona.delete" ? ["sessionId", "personaId"] : undefined);
  const name = action === "help" ? args.action : action;
  if (!allowed(name)) throw new Error("Unknown or unavailable pipi_manage action. Use list to discover available actions.");
  const reason = ready(name) ? undefined : name === "persona.delete" || name === "group.delete"
    ? "Deletion needs human confirmation in an up-to-date pipi desktop client. Open it or wait for it to become available."
    : "This action needs an up-to-date pipi desktop client. Open it or wait for it to become available.";
  if (action === "help") return { result: { action: name, help: actions[name].help, available: !reason, reason } };
  if (reason) throw new Error(reason);
  return { route: actions[name].route, action, args };
}
