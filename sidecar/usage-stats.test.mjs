import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { externalSessionsDir, legacyExternalSessionsDir } from "./env-paths.mjs";
import { scanSessionFile } from "./session-index.mjs";
import { aggregateUsageEntries, localDayKey } from "./usage-stats.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATS = path.join(__dirname, "usage-stats.mjs");

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return file;
}

test("2-tier pricing separates reportedCost vs estimatedCost, computes cacheSavings, and leaves unknown/free models unpriced", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-usage-2tier-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  const todayIso = new Date(now).toISOString();
  const tenDaysAgoMs = now - 10 * 86_400_000;
  const fortyDaysAgoMs = now - 40 * 86_400_000;

  // 1. Pi session today with reported cost on claude-sonnet-4-5 ($3 in, $15 out, $0.3 cacheRead, $3.75 cacheWrite)
  const piFile = writeJsonl(path.join(dir, "pi.jsonl"), [
    { type: "session", id: "s_pi_1", timestamp: todayIso },
    { type: "message", timestamp: todayIso, message: { role: "user", content: "hi", timestamp: now } },
    {
      type: "message",
      timestamp: todayIso,
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "read" }],
        timestamp: now,
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: { input: 100_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 0, totalTokens: 1_110_000, cost: { total: 0.75 } },
      },
    },
  ]);

  // 2. External session 10 days ago (d30, not d7/today) with unpriced claude-opus-4-6 + free swe-2-1
  const extFile = writeJsonl(path.join(dir, "ext.pipi-agent.jsonl"), [
    { type: "pipi_external_session", version: 2, id: "ext_1", agentId: "devin", created: tenDaysAgoMs, modified: tenDaysAgoMs, firstMessage: "task" },
    { type: "message", message: { role: "user", timestamp: tenDaysAgoMs, content: "task" } },
    {
      type: "message",
      message: {
        role: "assistant",
        timestamp: tenDaysAgoMs,
        content: [],
        provider: "devin",
        model: "default",
        usage: {
          input: 2_000_000,
          output: 200_000,
          cacheRead: 2_000_000,
          cacheWrite: 0,
          totalTokens: 4_200_000,
          unpriced: true,
          cost: { total: 0 },
          models: [
            // claude-opus-4-6: $5 in, $25 out, $0.5 cacheRead -> 1M*5 + 0.1M*25 + 2M*0.5 = 5 + 2.5 + 1 = $8.50
            { model: "claude-opus-4-6", input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 0, totalTokens: 3_100_000, cost: 0 },
            // swe-2-1: explicitly unpriced free model -> 1.1M tokens stay in unpriced
            { model: "swe-2-1", input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_100_000, cost: 0 },
          ],
        },
      },
    },
  ]);

  // 3. Old session 40 days ago (all only) with silent agent (0 tokens, 0 cost)
  const oldFile = writeJsonl(path.join(dir, "old.pipi-agent.jsonl"), [
    { type: "pipi_external_session", version: 2, id: "ext_old", agentId: "cursor", created: fortyDaysAgoMs, modified: fortyDaysAgoMs, firstMessage: "old" },
    { type: "message", message: { role: "user", timestamp: fortyDaysAgoMs, content: "old" } },
    { type: "message", message: { role: "assistant", timestamp: fortyDaysAgoMs, content: [{ type: "text", text: "ok" }] } },
  ]);

  const entries = await Promise.all([
    scanSessionFile(piFile, fs.statSync(piFile)),
    scanSessionFile(extFile, fs.statSync(extFile)),
    scanSessionFile(oldFile, fs.statSync(oldFile)),
  ]);

  const stats = aggregateUsageEntries(entries, now);

  // All-time checks
  assert.equal(stats.totals.sessions, 3);
  assert.equal(stats.totals.total, 5_310_000);
  assert.ok(Math.abs(stats.totals.reportedCost - 0.75) < 1e-9);
  assert.ok(Math.abs(stats.totals.estimatedCost - 8.5) < 1e-9);
  assert.ok(Math.abs(stats.totals.cost - 9.25) < 1e-9);
  assert.equal(stats.totals.unpriced, 1_100_000);
  // cacheSavings: claude-sonnet-4-5 1M * (3 - 0.3) = 2.7; claude-opus-4-6 2M * (5 - 0.5) = 9.0 -> total 11.7
  assert.ok(Math.abs(stats.totals.cacheSavings - 11.7) < 1e-9);
  // Sorted by tokens.total descending: devin (4.2M) > pi (1.11M) > cursor (0)
  assert.deepEqual(
    stats.agents.map((a) => a.agentId),
    ["devin", "pi", "cursor"],
  );

  // Timeframe slicing checks
  assert.equal(stats.ranges.today.totals.sessions, 1);
  assert.equal(stats.ranges.today.totals.total, 1_110_000);
  assert.equal(stats.ranges.today.totals.toolCalls, 1);
  assert.deepEqual(stats.ranges.today.daily.map((d) => d.day), [localDayKey(now)]);

  assert.equal(stats.ranges.d7.totals.sessions, 1);
  assert.equal(stats.ranges.d7.totals.total, 1_110_000);

  assert.equal(stats.ranges.d30.totals.sessions, 2);
  assert.equal(stats.ranges.d30.totals.total, 5_310_000);
  assert.equal(stats.ranges.d30.agents.length, 2);

  assert.equal(stats.ranges.all.totals.sessions, 3);
  assert.equal(stats.ranges.all.agents.length, 3);
});

test("usage-stats deduplicates identical session UUIDs across legacy and new external-sessions directories", async (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-usage-dedupe-"));
  const pipiHome = path.join(fakeHome, "pipi-home");
  const workDir = path.join(fakeHome, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

  const envPrev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PIPI_HOME: process.env.PIPI_HOME };
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PIPI_HOME = pipiHome;
  t.after(() => {
    for (const [k, v] of Object.entries(envPrev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const newDir = externalSessionsDir(workDir);
  const legacyDir = legacyExternalSessionsDir(workDir);
  const rows = [
    { type: "pipi_external_session", version: 2, id: "dup-uuid-1", agentId: "codex", created: 100, modified: 200, firstMessage: "same task" },
    { type: "message", message: { role: "user", timestamp: 150, content: "same task" } },
    {
      type: "message",
      message: {
        role: "assistant",
        timestamp: 200,
        content: [{ type: "text", text: "done" }],
        provider: "codex",
        model: "gpt-5.3-codex",
        usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 1500, unpriced: true, cost: { total: 0 } },
      },
    },
  ];
  writeJsonl(path.join(newDir, "dup-uuid-1.pipi-agent.jsonl"), rows);
  writeJsonl(path.join(legacyDir, "dup-uuid-1.pipi-agent.jsonl"), rows);

  const { stdout } = await execFileAsync(process.execPath, [STATS], {
    env: { PATH: process.env.PATH, HOME: fakeHome, USERPROFILE: fakeHome, PIPI_HOME: pipiHome },
  });
  const stats = JSON.parse(stdout);
  assert.equal(stats.totals.sessions, 1, "mirrored session across legacy + new dirs must count once");
  assert.equal(stats.totals.total, 1500);
  assert.equal(stats.totals.reportedCost, 0);
  assert.ok(stats.totals.estimatedCost > 0, "gpt-5.3-codex should get reference API pricing");
  assert.equal(stats.totals.unpriced, 0);
});
