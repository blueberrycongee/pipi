// Fast, non-intrusive probe of built-in and custom external coding agents:
//
//   node sidecar/probe-agents.mjs [json-payload]
//
// Never triggers browser OAuth popups or project hooks. The implementation is
// `probe-agents-core.mjs`, which the long-lived daemon reuses in process.
import { probeAgents, stopVersionProbes } from "./probe-agents-core.mjs";

let input = { overrides: {}, customAgents: [] };
if (process.argv[2]) {
  try {
    input = { ...input, ...JSON.parse(process.argv[2]) };
  } catch {}
}

let shutdown;
const terminate = () => {
  shutdown ??= stopVersionProbes();
};
process.on("SIGTERM", terminate);
const agents = await probeAgents(input);
process.off("SIGTERM", terminate);
if (shutdown) {
  await shutdown;
  process.kill(process.pid, "SIGTERM");
} else {
  process.stdout.write(JSON.stringify(agents));
}
