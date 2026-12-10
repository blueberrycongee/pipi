// Injected Pi Extension (`sidecar/pipi-orchestrator-extension.mjs`):
//
// Passed to Pi via `--extension sidecar/pipi-orchestrator-extension.mjs`:
// 1. Enforces pipi's shared RuntimeMode (`approval-required` / `auto-accept-edits` /
//    `full-access`) using Pi's public blocking `tool_call` hook -> `ctx.ui.confirm(...)`
//    (which renders natively in pipi's `ExtensionDialog.tsx`).
// 2. Mirrors whatever session tools the pipi daemon advertises over MCP — the
//    session tools (`agents_list`, `workspaces_list`, `sessions_list`,
//    `session_read`, `session_send`, `session_start`, `session_stop`, `devices_list`, `message_edit`, `persona_create`, `persona_update`, `present_files`)
//    and the automation tools (`automations`, `event_emit`) — so a Pi session's tool
//    surface always matches the daemon's, no matter which side changes first.
//    The daemon resolves the caller from this session's injected bearer token.
// 3. Injects concise session-collaboration guidance into `before_agent_start`.
// Tool parameter schemas are plain JSON Schema objects (what TypeBox produces),
// so this extension needs no external deps and runs inside any `pi` install.
import { buildPiOrchestrationInstructions } from "./pipi-capabilities.mjs";

const jsonSchema = (schema) => schema;

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "agents_list", "workspaces_list", "sessions_list", "session_read", "devices_list", "present_files", "message_edit"]);
const READ_ONLY_AUTOMATION_ACTIONS = new Set(["list", "events", "help"]);
const READ_ONLY_MEMORY_ACTIONS = new Set(["schema", "sql", "search", "list"]);
const FILE_CHANGE_TOOLS = new Set(["edit", "write"]);

let currentRuntimeMode = process.env.PIPI_RUNTIME_MODE || "full-access";
const endpoint = process.env.PIPI_ORCHESTRATOR_URL || "";
const bearerToken = process.env.PIPI_ORCHESTRATOR_TOKEN || "";
const envPersona = process.env.PIPI_SESSION_PERSONA === "1";

function toolInputSummary(input) {
  try {
    return JSON.stringify(input, null, 2).slice(0, 3000);
  } catch {
    return String(input).slice(0, 3000);
  }
}

async function callDaemon(method, params, signal) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${bearerToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
    signal,
  });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || `pipi daemon ${method} failed`);
  return body.result;
}

export default async function pipiSessionExtension(pi) {
  // Allow live runtime-mode switching without restarting Pi!
  pi.registerCommand("pipi-runtime-mode", {
    description: "Set pipi runtime permission mode (approval-required, auto-accept-edits, full-access)",
    handler: async (args) => {
      const next = String(args || "").trim();
      if (next === "approval-required" || next === "auto-accept-edits" || next === "full-access") {
        currentRuntimeMode = next;
      }
    },
  });

  // Enforce Supervised / Auto-accept-edits permission gates via Pi's blocking tool_call hook
  pi.on("tool_call", async (event, ctx) => {
    if (currentRuntimeMode === "full-access") return;
    if (READ_ONLY_TOOLS.has(event.toolName)) return;
    if (event.toolName === "automations" && READ_ONLY_AUTOMATION_ACTIONS.has(event.input?.action)) return;
    if (event.toolName === "memory" && READ_ONLY_MEMORY_ACTIONS.has(event.input?.action)) return;
    if (currentRuntimeMode === "auto-accept-edits" && FILE_CHANGE_TOOLS.has(event.toolName)) return;
    const approved = await ctx.ui.confirm(`Allow ${event.toolName}?`, toolInputSummary(event.input), { signal: ctx.signal });
    if (!approved) {
      return { block: true, reason: `${event.toolName} was declined by the user in pipi.` };
    }
  });

  if (!endpoint || !bearerToken) return;

  // Mirror the daemon's own tool list so this extension never drifts from it.
  let tools = [];
  try {
    const listed = await callDaemon("tools/list", {});
    tools = listed?.tools ?? [];
  } catch {
    return; // no daemon tools this launch — the permission gate above still applies
  }

  const toolNames = new Set(tools.map((tool) => tool?.name).filter(Boolean));
  const orchestrationInstructions = buildPiOrchestrationInstructions({
    persona: envPersona || toolNames.has("automations") || toolNames.has("memory") || toolNames.has("persona_create"),
    mobileBeta: toolNames.has("devices_list"),
  });

  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description || tool.name,
      parameters: jsonSchema(tool.inputSchema ?? tool.parameters ?? { type: "object", properties: {} }),
      async execute(_toolCallId, params, signal) {
        const result = await callDaemon("tools/call", { name: tool.name, arguments: params || {} }, signal);
        return {
          content: result.content || [{ type: "text", text: JSON.stringify(result) }],
          details: result.structuredContent,
          ...(result.isError ? { isError: true } : {}),
        };
      },
    });
  }

  pi.on("before_agent_start", (event) => {
    const sections = event.systemPromptOptions?.sections;
    if (sections && typeof sections === "object" && event.systemPromptOptions?.forceSystemPrompt === undefined) {
      sections.pipi_sessions = orchestrationInstructions;
      return undefined;
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${orchestrationInstructions}` };
  });
}
