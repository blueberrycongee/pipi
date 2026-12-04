// Git worktree isolation helper for delegated tasks:
//
//   node sidecar/worktree.mjs status <cwd>
//   node sidecar/worktree.mjs create <cwd> <label>
//   node sidecar/worktree.mjs diff <worktreePath>
//   node sidecar/worktree.mjs remove <cwd> <worktreePath>
//
// The implementation is `worktree-core.mjs`, which the long-lived daemon reuses
// in process for its read-only status RPC.
import path from "node:path";
import { createWorktree, diffWorktree, removeWorktree, worktreeStatus } from "./worktree-core.mjs";

const action = process.argv[2] || "status";
const cwd = path.resolve(process.argv[3] || process.cwd());

try {
  if (action === "status") {
    process.stdout.write(JSON.stringify(await worktreeStatus(cwd)));
  } else if (action === "create") {
    process.stdout.write(JSON.stringify(await createWorktree(cwd, process.argv[4] || "agent")));
  } else if (action === "diff") {
    process.stdout.write(JSON.stringify(await diffWorktree(cwd)));
  } else if (action === "remove") {
    process.stdout.write(JSON.stringify(await removeWorktree(cwd, path.resolve(process.argv[4] || ""))));
  } else {
    throw new Error(`Unknown worktree action: ${action}`);
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}
`);
  process.exit(1);
}
