import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { analyzeCorruptedReconcileRuns } from "./session-heal-core.mjs";

export * from "./session-heal-core.mjs";

async function atomicWrite(file, body) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, body, { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function healExternalSessionFile(file, { agentId } = {}) {
  const clean = { corrupted: false, wrote: false, removedDuplicates: 0, repositioned: 0 };
  if (agentId !== undefined && agentId !== "antigravity") return clean;
  const raw = await readFile(file, "utf8");
  const lines = raw.split("\n");
  const header = JSON.parse(lines[0]);
  if (header.type !== "pipi_external_session" || header.agentId !== "antigravity") return clean;
  const messages = [];
  const messageLines = new Map();
  const slots = new Set();
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const entry = JSON.parse(lines[i]);
    if (entry.type !== "message") continue;
    messages.push(entry.message);
    messageLines.set(entry.message, lines[i]);
    slots.add(i);
  }
  const analysis = analyzeCorruptedReconcileRuns(messages);
  if (!analysis.corrupted) return clean;

  let next = 0;
  const repaired = [];
  for (let i = 0; i < lines.length; i++) {
    if (!slots.has(i)) repaired.push(lines[i]);
    else if (next < analysis.messages.length) {
      const message = analysis.messages[next++];
      repaired.push(messageLines.get(message) ?? JSON.stringify({ type: "message", message }));
    }
  }
  const body = repaired.join("\n");
  const backupPath = `${file}.corrupt-backup.${randomUUID()}.jsonl`;
  await writeFile(backupPath, raw, { flag: "wx", mode: 0o600 });
  await atomicWrite(file, body);
  return { ...analysis, wrote: true, backupPath, bytes: Buffer.byteLength(body) };
}
