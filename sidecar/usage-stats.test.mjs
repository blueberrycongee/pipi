import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { externalSessionsDir, legacyExternalSessionsDir } from "./env-paths.mjs";
import { PRICING_SNAPSHOT_DATE } from "./pricing.mjs";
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

test("reported cost is never repriced, estimates fill only unreported parts, and each model row says why it is unpriced", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-usage-pricing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const yesterdayMs = now - 86_400_000;
  const assistant = (timestamp, provider, model, usage) => ({
    type: "message",
    message: { role: "assistant", timestamp, content: [], provider, model, usage },
  });

  // Pi session through a gateway that reports its own cost for Fable 5.2.
  const piFile = writeJsonl(path.join(dir, "pi.jsonl"), [
    { type: "session", id: "s_pi_fable", timestamp: new Date(yesterdayMs).toISOString() },
    assistant(yesterdayMs, "kocodex", "claude-fable-5-2", {
      input: 100_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 0, totalTokens: 1_110_000, cost: { total: 1.23 },
    }),
  ]);
  // Antigravity reports tokens but no cost; Devin's own swe-2.1 has no public price.
  const agFile = writeJsonl(path.join(dir, "ag.pipi-agent.jsonl"), [
    { type: "pipi_external_session", version: 2, id: "ext_ag", agentId: "antigravity", created: yesterdayMs, modified: now, firstMessage: "t" },
    // gemini-4-neon: 1M*3 + 0.2M*15 + 4M*0.15 + 0.1M*3 (cacheWrite at input rate) = 3 + 3 + 0.6 + 0.3 = $6.90
    assistant(yesterdayMs, "antigravity", "gemini-4-neon", {
      input: 1_000_000, output: 200_000, cacheRead: 4_000_000, cacheWrite: 100_000, totalTokens: 5_300_000, unpriced: true, cost: { total: 0 },
    }),
    // gemini-pro-orchestrator-neon priced as gemini-4-neon: 0.1M*3 + 0.01M*15 = 0.3 + 0.15 = $0.45
    assistant(now, "antigravity", "gemini-pro-orchestrator-neon", {
      input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, totalTokens: 110_000, unpriced: true, cost: { total: 0 },
    }),
  ]);
  const devinFile = writeJsonl(path.join(dir, "devin.pipi-agent.jsonl"), [
    { type: "pipi_external_session", version: 2, id: "ext_devin", agentId: "devin", created: now, modified: now, firstMessage: "t" },
    assistant(now, "devin", "swe-2-1-medium", {
      input: 500_000, output: 50_000, cacheRead: 2_000_000, cacheWrite: 0, totalTokens: 2_550_000, unpriced: true, cost: { total: 0 },
    }),
    assistant(now, "devin", "adaptive", {
      input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1_100, unpriced: true, cost: { total: 0 },
    }),
  ]);

  const entries = await Promise.all([piFile, agFile, devinFile].map((file) => scanSessionFile(file, fs.statSync(file))));
  const stats = aggregateUsageEntries(entries, now);
  const row = (key) => stats.models.find((m) => `${m.provider}·${m.model}` === key);

  assert.equal(stats.pricingSnapshot, PRICING_SNAPSHOT_DATE);

  const fable = row("kocodex·claude-fable-5-2");
  assert.ok(Math.abs(fable.reportedCost - 1.23) < 1e-9);
  assert.equal(fable.estimatedCost, 0);
  assert.equal(fable.unpriced, 0);

  const neon = row("antigravity·gemini-4-neon");
  assert.ok(Math.abs(neon.estimatedCost - 6.9) < 1e-9);
  assert.equal(neon.reportedCost, 0);
  assert.deepEqual(neon.pricing, { status: "priced", key: "gemini-4-neon", via: "exact" });

  const orchestrator = row("antigravity·gemini-pro-orchestrator-neon");
  assert.ok(Math.abs(orchestrator.estimatedCost - 0.45) < 1e-9);
  assert.deepEqual(orchestrator.pricing, { status: "priced", key: "gemini-4-neon", via: "alias" });

  const swe = row("devin·swe-2-1-medium");
  assert.equal(swe.estimatedCost, 0);
  assert.equal(swe.unpriced, 2_550_000);
  assert.deepEqual(swe.pricing, { status: "no-public-price" });
  assert.deepEqual(row("devin·adaptive").pricing, { status: "routing" });

  assert.ok(Math.abs(stats.totals.reportedCost - 1.23) < 1e-9);
  assert.ok(Math.abs(stats.totals.estimatedCost - 7.35) < 1e-9);
  assert.equal(stats.totals.unpriced, 2_551_100);

  for (const [name, range] of Object.entries(stats.ranges)) {
    const t = range.totals;
    assert.ok(Math.abs(t.cost - (t.reportedCost + t.estimatedCost)) < 1e-9, `${name}: cost = reported + estimated`);
  }
  const dailyEstimated = stats.ranges.all.daily.reduce((sum, d) => sum + d.estimatedCost, 0);
  assert.ok(Math.abs(stats.ranges.all.totals.estimatedCost - dailyEstimated) < 1e-9);
  const dailyReported = stats.ranges.all.daily.reduce((sum, d) => sum + d.reportedCost, 0);
  assert.ok(Math.abs(stats.ranges.all.totals.reportedCost - dailyReported) < 1e-9);
  // Today holds only the orchestrator estimate and the unpriced Devin parts.
  assert.ok(Math.abs(stats.ranges.today.totals.estimatedCost - 0.45) < 1e-9);
  assert.equal(stats.ranges.today.totals.reportedCost, 0);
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

test("session rhythm deduplicates per hour, day, and window, conserves hourly totals, and includes silent agents", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-usage-rhythm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = new Date(2026, 11, 16, 15, 30, 0).getTime(); // Wed 2026-12-16 15:30 local
  const atLocal = (year, month, day, hour, minute) => new Date(year, month, day, hour, minute, 0).getTime();
  const h2 = atLocal(2026, 11, 16, 2, 50);
  const h3 = atLocal(2026, 11, 16, 3, 10);
  const yest23 = atLocal(2026, 11, 15, 23, 50);
  const today00 = atLocal(2026, 11, 16, 0, 10);
  const today10 = atLocal(2026, 11, 16, 10, 20);

  // 1. One session with turns at 02:50 (reported) and 03:10 (unpriced estimated) today
  const sMultiHour = writeJsonl(path.join(dir, "multi-hour.jsonl"), [
    { type: "session", id: "s_multi_hour", timestamp: new Date(h2).toISOString() },
    { type: "message", timestamp: new Date(h2).toISOString(), message: { role: "user", content: "early", timestamp: h2 } },
    {
      type: "message",
      timestamp: new Date(h2).toISOString(),
      message: {
        role: "assistant",
        timestamp: h2,
        content: [],
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, totalTokens: 110_000, cost: { total: 0.45 } },
      },
    },
    {
      type: "message",
      timestamp: new Date(h2 + 60_000).toISOString(),
      message: {
        role: "assistant",
        timestamp: h2 + 60_000,
        content: [],
        provider: "antigravity",
        model: "gemini-4-neon",
        usage: { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100_000, unpriced: true, cost: { total: 0 } },
      },
    },
    { type: "message", timestamp: new Date(h3).toISOString(), message: { role: "user", content: "next hour", timestamp: h3 } },
    {
      type: "message",
      timestamp: new Date(h3).toISOString(),
      message: {
        role: "assistant",
        timestamp: h3,
        content: [],
        provider: "antigravity",
        model: "gemini-4-neon",
        usage: { input: 300_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 300_000, unpriced: true, cost: { total: 0 } },
      },
    },
  ]);

  // 2. Cross-day session (yesterday 23:50 and today 00:10)
  const sCrossDay = writeJsonl(path.join(dir, "cross-day.jsonl"), [
    { type: "session", id: "s_cross_day", timestamp: new Date(yest23).toISOString() },
    { type: "message", timestamp: new Date(yest23).toISOString(), message: { role: "user", content: "late", timestamp: yest23 } },
    { type: "message", timestamp: new Date(today00).toISOString(), message: { role: "user", content: "midnight", timestamp: today00 } },
  ]);

  // 3. Silent external session today at 10:20 (no token usage)
  const sSilent = writeJsonl(path.join(dir, "silent.pipi-agent.jsonl"), [
    { type: "pipi_external_session", version: 2, id: "ext_silent", agentId: "kimi", created: today10, modified: today10, firstMessage: "chat" },
    { type: "message", message: { role: "user", timestamp: today10, content: "chat" } },
    { type: "message", message: { role: "assistant", timestamp: today10 + 1000, content: [{ type: "text", text: "done" }] } },
  ]);

  // 4. Mirrored duplicate of sMultiHour (same kind + id) must not double-count hourly
  const sMirror = writeJsonl(path.join(dir, "multi-hour-mirror.jsonl"), [
    { type: "session", id: "s_multi_hour", timestamp: new Date(h2).toISOString() },
    { type: "message", timestamp: new Date(h2).toISOString(), message: { role: "user", content: "early", timestamp: h2 } },
  ]);

  const entries = await Promise.all([sMultiHour, sCrossDay, sSilent, sMirror].map((file) => scanSessionFile(file, fs.statSync(file))));
  const stats = aggregateUsageEntries(entries, now);

  const today = stats.ranges.today;
  assert.equal(today.hourly?.length, 24);
  assert.equal(today.hourly[2].sessions, 1, "same session in hour 2 counts once (including mirror dedupe)");
  assert.equal(today.hourly[3].sessions, 1, "same session in hour 3 counts once");
  assert.equal(today.hourly[0].sessions, 1, "cross-day session counted in today 00:00");
  assert.equal(today.hourly[10].sessions, 1, "silent session counted in today 10:00");
  assert.equal(today.totals.sessions, 3, "today deduplicated across all hours: multi-hour + cross-day + silent");

  // Silent agent appears in today.agents with 0 tokens and 1 session
  const kimiToday = today.agents.find((a) => a.agentId === "kimi");
  assert.ok(kimiToday, "silent agent present in today.agents");
  assert.equal(kimiToday.sessions, 1);
  assert.equal(kimiToday.tokens.total, 0);

  // Conservation across 24 hourly buckets
  const sumHourTokens = today.hourly.reduce((s, h) => s + h.tokens, 0);
  const sumHourCost = today.hourly.reduce((s, h) => s + h.cost, 0);
  const sumHourReported = today.hourly.reduce((s, h) => s + h.reportedCost, 0);
  const sumHourEstimated = today.hourly.reduce((s, h) => s + h.estimatedCost, 0);
  assert.equal(sumHourTokens, today.totals.total);
  assert.ok(Math.abs(sumHourCost - today.totals.cost) < 1e-9);
  assert.ok(Math.abs(sumHourReported - today.totals.reportedCost) < 1e-9);
  assert.ok(Math.abs(sumHourEstimated - today.totals.estimatedCost) < 1e-9);
  // Estimated cost split 1:3 between hour 2 (100k unpriced) and hour 3 (300k unpriced)
  assert.ok(Math.abs(today.hourly[3].estimatedCost - 3 * today.hourly[2].estimatedCost) < 1e-9);

  // Cross-day daily counts & d7 deduplication
  const yestKey = localDayKey(yest23);
  const todayKey = localDayKey(today00);
  const yestDay = stats.ranges.d7.daily.find((d) => d.day === yestKey);
  const todayDay = stats.ranges.d7.daily.find((d) => d.day === todayKey);
  assert.equal(yestDay?.sessions, 1);
  assert.equal(todayDay?.sessions, 3);
  assert.equal(stats.ranges.d7.totals.sessions, 3, "cross-day session is deduplicated in d7");

  // Section 4.1 invariants
  const maxHourSessions = Math.max(...today.hourly.map((h) => h.sessions));
  const sumHourSessions = today.hourly.reduce((s, h) => s + h.sessions, 0);
  assert.ok(maxHourSessions <= today.totals.sessions && today.totals.sessions <= sumHourSessions);
  const sumD7DailySessions = stats.ranges.d7.daily.reduce((s, d) => s + (d.sessions ?? 0), 0);
  assert.ok(stats.ranges.d7.totals.sessions <= sumD7DailySessions);
});

test("calendar week (ISO Monday) and month boundaries in rhythm differ cleanly from rolling d7", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-usage-calendar-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const makeSession = (name, id, ms) =>
    writeJsonl(path.join(dir, name), [
      { type: "session", id, timestamp: new Date(ms).toISOString() },
      { type: "message", timestamp: new Date(ms).toISOString(), message: { role: "user", content: "ping", timestamp: ms } },
    ]);

  // Case 1: now = Wed 2026-12-16 14:00 local -> weekStart = Mon 2026-12-14
  const wedNow = new Date(2026, 11, 16, 14, 0, 0).getTime();
  const prevSunday = new Date(2026, 11, 13, 18, 0, 0).getTime();
  const thisMonday = new Date(2026, 11, 14, 9, 0, 0).getTime();
  const sunFile = makeSession("sun.jsonl", "s_sun", prevSunday);
  const monFile = makeSession("mon.jsonl", "s_mon", thisMonday);
  const weekEntries = await Promise.all([sunFile, monFile].map((f) => scanSessionFile(f, fs.statSync(f))));
  const weekStats = aggregateUsageEntries(weekEntries, wedNow);

  assert.equal(weekStats.rhythm.nowHour, 14);
  assert.equal(weekStats.rhythm.weekStart, "2026-12-14");
  assert.equal(weekStats.ranges.d7.totals.sessions, 2, "previous Sunday is inside rolling 7d");
  assert.equal(weekStats.rhythm.weekSessions, 1, "previous Sunday is excluded from ISO week starting Monday");

  // Case 2: now = Thu 2026-12-03 11:00 local -> monthStart = 2026-12-01
  const dec3Now = new Date(2026, 11, 3, 11, 0, 0).getTime();
  const nov30 = new Date(2026, 10, 30, 16, 0, 0).getTime();
  const dec1 = new Date(2026, 11, 1, 10, 0, 0).getTime();
  const novFile = makeSession("nov30.jsonl", "s_nov30", nov30);
  const decFile = makeSession("dec1.jsonl", "s_dec1", dec1);
  const monthEntries = await Promise.all([novFile, decFile].map((f) => scanSessionFile(f, fs.statSync(f))));
  const monthStats = aggregateUsageEntries(monthEntries, dec3Now);

  assert.equal(monthStats.rhythm.nowHour, 11);
  assert.equal(monthStats.rhythm.monthStart, "2026-12-01");
  assert.equal(monthStats.ranges.d7.totals.sessions, 2, "Nov 30 is inside rolling 7d on Dec 3");
  assert.equal(monthStats.rhythm.monthSessions, 1, "Nov 30 is excluded from December monthSessions");
});
