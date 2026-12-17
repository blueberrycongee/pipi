// Control-client permission scopes (`sidecar/remote-scope.mjs`):
//
// The existing local desktop/CLI channel is full-control by default. A client
// that declares `read-only` may subscribe and inspect state, but every control
// operation is checked per RPC before it can mutate a session, answer an
// approval, reconfigure the daemon, or shut it down. Unknown future operations
// fail closed for read-only clients.
export const CLIENT_SCOPE_FULL_CONTROL = "full-control";
export const CLIENT_SCOPE_READ_ONLY = "read-only";
export const CLIENT_SCOPES = Object.freeze([CLIENT_SCOPE_FULL_CONTROL, CLIENT_SCOPE_READ_ONLY]);

/** Absence means the legacy local desktop behavior; an explicit unknown value is invalid, never silently widened. */
export function parseClientScope(value) {
  if (value === undefined || value === null || value === "") return CLIENT_SCOPE_FULL_CONTROL;
  return CLIENT_SCOPES.includes(value) ? value : undefined;
}

/** The control operations a read-only client may send; `requiredControlScope`
 * answers from this one table, so `arch-invariants.test.mjs` (INV-23) can hold
 * the two together and a write op can never be smuggled in. */
export const READ_ONLY_CONTROL_OPS = new Set([
  // Registry/state reads.
  "list",
  "list_agents",
  "list_sessions",
  "catalogs",
  "probe_agents",
  // The official ACP registry: a public read, cached in the daemon home.
  "acp_registry",
  // External agent CLI update checks: read-only version lookup + local cache
  // (mutating ops `agent_update_skip`, `agent_update_ignore`, `agent_update_run` require full-control).
  "agent_updates_check",
  "worktree_status",
  "editors_probe",
  // The bots already on this machine: a read of their public notes only.
  "discover_bots",
  "preset_probe",
  "wechat_status",
  "channel_status",
  "channels_status",
  // What the person's folder list looks like on disk right now; the cleanup
  // itself (`prune_stale`) mutates state and needs full control.
  "workspace_health",
  "read",
  "read_file_tail",
  // Automations: what is set up and what it saw (secrets are withheld from this scope).
  "list_triggers",
  "recent_events",
  // Long-poll/subscription-style reads plus the sync cursor itself.
  "wait",
  "sync_resume",
  // Connection-local lifecycle and liveness.
  "detach",
  "ping",
  // Group chat: read-only listing and reading.
  "group_list",
  "group_read",
]);

const READ_ONLY_SESSION_TOOLS = new Set(["agents_list", "workspaces_list", "sessions_list", "session_read", "devices_list"]);
const READ_ONLY_AUTOMATION_ACTIONS = new Set(["list", "events", "help"]);
const READ_ONLY_MEMORY_ACTIONS = new Set(["schema", "sql", "search", "list"]);
// Everything else — including persona_create/persona_update — mutates state and therefore requires full control.

/** The minimum scope one control operation needs. `msg` may be the whole frame so wrapper RPCs stay narrow. */
export function requiredControlScope(msg) {
  const type = typeof msg === "string" ? msg : msg?.type;
  if (type === "tool") {
    if (READ_ONLY_SESSION_TOOLS.has(msg?.name)) return CLIENT_SCOPE_READ_ONLY;
    if (msg?.name === "automations" && READ_ONLY_AUTOMATION_ACTIONS.has(msg?.args?.action)) return CLIENT_SCOPE_READ_ONLY;
    if (msg?.name === "memory" && READ_ONLY_MEMORY_ACTIONS.has(msg?.args?.action)) return CLIENT_SCOPE_READ_ONLY;
    return CLIENT_SCOPE_FULL_CONTROL;
  }
  // Forced local CLI re-probes bypass caches and spawn external binaries — reserve for full control.
  if (type === "agent_updates_check" && msg?.force === true) {
    return CLIENT_SCOPE_FULL_CONTROL;
  }
  if (type === "probe_agents" && (msg?.force === true || msg?.input?.force === true || msg?.input?.bypassCache === true)) {
    return CLIENT_SCOPE_FULL_CONTROL;
  }
  return READ_ONLY_CONTROL_OPS.has(type) ? CLIENT_SCOPE_READ_ONLY : CLIENT_SCOPE_FULL_CONTROL;
}

export function controlOpAllowed(clientScope, msg) {
  if (clientScope === CLIENT_SCOPE_FULL_CONTROL) return true;
  return requiredControlScope(msg) === CLIENT_SCOPE_READ_ONLY;
}

export function controlScopeErrorMessage(msg) {
  const type = typeof msg === "string" ? msg : msg?.type;
  const required = requiredControlScope(msg);
  return `control op "${type || "unknown"}" requires ${required}`;
}
