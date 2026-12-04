// Lists both Pi sessions AND external coding agent sessions (`*.pipi-agent.jsonl`)
// for one or more working directories as JSON on stdout:
//
//   node sidecar/list-sessions.mjs <cwd>             -> SessionSummary[]
//   node sidecar/list-sessions.mjs <cwd1> <cwd2> ... -> Record<string, SessionSummary[]>
//
// The implementation is `list-sessions-core.mjs`, which the long-lived daemon
// reuses in process with its warmed scan cache.
import { listSessionsWithSharedIndex } from "./list-sessions-core.mjs";

process.stdout.write(JSON.stringify(await listSessionsWithSharedIndex(process.argv.slice(2))));
