import assert from "node:assert/strict";
import test from "node:test";
import {
  CLIENT_SCOPE_FULL_CONTROL,
  CLIENT_SCOPE_READ_ONLY,
  controlOpAllowed,
  controlScopeErrorMessage,
  parseClientScope,
  requiredControlScope,
} from "./remote-scope.mjs";

test("absent clientScope preserves the legacy full-control desktop behavior", () => {
  assert.equal(parseClientScope(undefined), CLIENT_SCOPE_FULL_CONTROL);
  assert.equal(parseClientScope(null), CLIENT_SCOPE_FULL_CONTROL);
  assert.equal(parseClientScope(""), CLIENT_SCOPE_FULL_CONTROL);
  assert.equal(parseClientScope(CLIENT_SCOPE_FULL_CONTROL), CLIENT_SCOPE_FULL_CONTROL);
  assert.equal(parseClientScope(CLIENT_SCOPE_READ_ONLY), CLIENT_SCOPE_READ_ONLY);
});

test("an explicit unknown clientScope is invalid rather than silently widened", () => {
  assert.equal(parseClientScope("admin"), undefined);
  assert.equal(parseClientScope("readonly"), undefined);
  assert.equal(parseClientScope({}), undefined);
});

test("full-control may run every current and future control operation", () => {
  for (const type of ["attach", "in", "stop", "remove", "set_runtime_mode", "config", "shutdown_now", "future_op"]) {
    assert.equal(controlOpAllowed(CLIENT_SCOPE_FULL_CONTROL, { type }), true, type);
  }
  assert.equal(controlOpAllowed(CLIENT_SCOPE_FULL_CONTROL, { type: "tool", name: "session_send" }), true);
});

test("read-only allows subscription, state reads, liveness, and cursor resume", () => {
  for (const type of ["list", "list_agents", "read", "list_triggers", "recent_events", "acp_registry", "wait", "sync_resume", "detach", "ping"]) {
    assert.equal(requiredControlScope({ type }), CLIENT_SCOPE_READ_ONLY, type);
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type }), true, type);
  }
});

test("read-only allows only genuinely read-only session tools through the tool wrapper", () => {
  for (const name of ["agents_list", "workspaces_list", "sessions_list", "session_read", "devices_list"]) {
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: "tool", name }), true, name);
  }
  for (const action of ["list", "events", "help"]) {
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: "tool", name: "automations", args: { action } }), true, `automations ${action}`);
  }
  for (const action of ["create", "update", "delete", "test"]) {
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: "tool", name: "automations", args: { action } }), false, `automations ${action}`);
  }
  assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: "tool", name: "automations" }), false, "automations without a known read action");
  for (const action of ["schema", "sql", "search", "list"]) {
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: "tool", name: "memory", args: { action } }), true, `memory ${action}`);
  }
  for (const action of ["remember", "forget"]) {
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: "tool", name: "memory", args: { action } }), false, `memory ${action}`);
  }
  assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: "tool", name: "memory" }), false, "memory without a known read action");
  for (const name of ["session_send", "session_start", "session_stop", "message_edit", "persona_create", "persona_update", "present_files", "trigger_create", "trigger_update", "trigger_delete", "trigger_test", "event_emit", "unknown_tool"]) {
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type: "tool", name }), false, name);
  }
});

test("read-only rejects session writes, approvals, runtime/config changes, lifecycle control, and unknown ops", () => {
  const denied = [
    "attach", // can create/start a session and clear unread state
    "in", // prompts, steering, and approval/dialog answers all ride this write pipe
    "file",
    "workspaces",
    "viewing",
    "mark_read",
    "persona_update",
    "persona_delete",
    "kill",
    "remove",
    "stop",
    "stop_all",
    "set_runtime_mode",
    "set_session_choices",
    "start_session",
    "send",
    "prewarm",
    "clear_catalog",
    "config",
    "external_token",
    "install_cli",
    "shutdown_if_idle",
    "shutdown_now",
    "create_trigger",
    "update_trigger",
    "delete_trigger",
    "test_trigger",
    "set_triggers_paused",
    "set_webhook_port",
    "emit_event",
    "future_unknown_op",
  ];
  for (const type of denied) {
    assert.equal(controlOpAllowed(CLIENT_SCOPE_READ_ONLY, { type }), false, type);
  }
});

test("scope errors name the operation and its required scope", () => {
  assert.equal(controlScopeErrorMessage({ type: "in" }), 'control op "in" requires full-control');
  assert.equal(controlScopeErrorMessage({ type: "tool", name: "session_read" }), 'control op "tool" requires read-only');
  assert.equal(controlScopeErrorMessage({}), 'control op "unknown" requires full-control');
});
