export const RUNTIME_ACTIONS = {
  "engine.list": "List configured engine capabilities for a Super Agent (agent?, offset?, limit?).",
  "engine.probe": "Detect installed engines with the desktop's saved paths only (agent?, offset?, limit?). Read-only, cached.",
  "engine.models": "List configured/cached models and efforts by agent, or query a loaded in-scope sessionId (query?, offset?, limit?). Use agent for cloud ACP.",
  "session.status": "Inspect an in-scope sessionId, live model, effort and runtime settings without waking it.",
  "session.configure": "Change model and/or effort, or autoCompactionEnabled (Pi boolean), on an idle loaded ordinary sessionId within your permissions. Confirmed on the current engine.",
  "session.queue": "Inspect counts for an in-scope sessionId or set one of steeringMode or followUpMode (all or one-at-a-time) on an idle loaded ordinary session within your permissions.",
  "usage.session": "Read token, cost and context statistics for a loaded in-scope sessionId.",
  "usage.summary": "Read local GUI usage totals (range? today/d7/d30/all, breakdown? agents/models/daily/hourly, offset?, limit?). Requires sendScope all, hourly only for today.",
  "workspace.health": "Read missing or temporary workspace and stale session counts and issues (offset?, limit?). Requires sendScope all.",
  "workspace.worktrees": "Read Git status and checkouts for an exact cwd from workspaces_list (offset?, limit?). Requires sendScope all.",
  "history.search": "Search saved sessions by title or opening text for a cwd from workspaces_list (query?, agent?, offset?, limit?). Metadata only, requires sendScope all.",
  "automation.list": "List scoped automation status without prompts, commands, URLs or secrets (offset?, limit?).",
  "automation.summary": "Inspect one scoped automation by exact trigger id, including schedule and latest outcome.",
  "automation.events": "Page recent outcomes by exact scoped trigger id (offset?, limit?). No event content.",
  "automation.pause": "Pause one exact trigger id within your scope and permission ceiling, or pass all:true with full-access and sendScope all.",
  "automation.resume": "Resume one exact trigger id within your scope and permission ceiling, or pass all:true with full-access and sendScope all.",
  "channel.status": "Read cached channel connection and pairing counts with sendScope all. No accounts or codes.",
  "device.status": "Read local device routing availability and counts with sendScope all. No device identities or addresses.",
};

function fields(args, names = "") {
  const allowed = names.split(" ");
  if (Object.keys(args).some((key) => !key || !allowed.includes(key))) throw new Error("Unexpected argument. Check help for this action");
}

function required(value, name) {
  if (typeof value !== "string" || !value.trim() || value.length > 512) throw new Error("Invalid or missing " + name);
  return value.trim();
}

function unavailable() {
  throw new Error("Runtime data unavailable");
}

function page(args, names = "") {
  fields(args, names + " offset limit");
  const { offset = 0, limit = 10 } = args;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
    throw new Error("Use an integer offset >= 0 and limit 1..25");
  }
  return (items, project) => {
    const rows = [];
    let bytes = 0;
    for (const entry of items.slice(offset, offset + limit)) {
      const row = project(entry);
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > 8192) {
        if (!rows.length) throw new Error("Result too large");
        break;
      }
      rows.push(row);
    }
    const nextOffset = offset + rows.length;
    const hasMore = nextOffset < items.length;
    return { total: items.length, offset, limit, hasMore, ...(hasMore ? { nextOffset } : {}), items: rows };
  };
}

const text = (value) => typeof value === "string" ? value.slice(0, 160) : undefined;
const number = (value) => Number.isFinite(value) ? value : undefined;
const bool = (value) => typeof value === "boolean" ? value : undefined;
const labels = (list) => Array.isArray(list) ? list.filter((s) => typeof s === "string" && s.length <= 40).slice(0, 24) : undefined;
const identifier = (value) => typeof value === "string" && value.length <= 512 ? value : undefined;
const modelRef = (m) => m?.id ? { id: identifier(m.id), provider: identifier(m.provider) } : undefined;

function sessionFor(ctx, id, write = false) {
  const target = ctx.sessions.get(required(id, "sessionId"));
  if (!target) throw new Error("Unknown sessionId");
  ctx.guard(target, write);
  if (target.personaChoiceUpdate) throw new Error("Session is busy changing settings");
  return target;
}

async function command(ctx, target, type, input = {}) {
  ctx.guard(target);
  if (!target.loaded || target.starting || target.stopping || target.exitExpected) throw new Error("Requires a loaded session");
  const proc = target.proc;
  const result = await ctx.daemonCommand(target, type, input, 15_000, true).catch(() => {
    throw new Error("Engine did not confirm " + type);
  });
  ctx.guard(target);
  if (proc !== target.proc) throw new Error("Engine changed during the request");
  return result;
}

async function engines(ctx, action, args) {
  if (action !== "engine.models") {
    const slice = page(args, "agent");
    const list = action === "engine.probe" ? await ctx.probe().catch(unavailable) : ctx.config.agents;
    const agents = args.agent === undefined ? list : list.filter((a) => a.id === args.agent);
    return slice(agents, (a) => ({
      id: text(a.id), name: text(a.name), driver: text(a.driver), available: a.available !== false, enabled: a.enabled !== false,
      version: text(a.version)?.match(/\b\d+\.\d+\.\d+\b/)?.[0], supportsTools: ctx.supportsTools(a.driver),
      supportsResume: bool(a.supportsResume), supportsWorktree: bool(a.supportsWorktree), supportedRuntimeModes: labels(a.supportedRuntimeModes),
    }));
  }
  const slice = page(args, "agent sessionId query");
  const query = args.query === undefined ? "" : required(args.query, "query").toLowerCase();
  let agent, models, efforts, source, updatedAt;
  if (args.sessionId !== undefined) {
    if (args.agent !== undefined) throw new Error("Specify agent or sessionId");
    const target = sessionFor(ctx, args.sessionId);
    if (target.driver === "acp" && ctx.cloudAcp.has(target.agentId)) throw new Error("Use agent to inspect cached cloud models without creating a remote session");
    agent = target.agentId;
    source = "live";
    models = (await command(ctx, target, "get_available_models"))?.models;
    efforts = (await command(ctx, target, "get_available_thinking_levels"))?.levels;
  } else {
    agent = required(args.agent, "agent");
    const spec = ctx.config.agents.find((a) => a.id === agent);
    if (!spec) throw new Error("Unknown agent");
    const catalog = ctx.catalogCache.get(agent);
    source = catalog?.models?.length ? "cache" : "configured";
    models = source === "cache" ? catalog.models : spec.models;
    efforts = catalog?.thinkingLevels;
    updatedAt = catalog?.updatedAt;
  }
  const all = Array.isArray(models) ? models.filter((m) => m?.id) : [];
  const matches = all.filter((m) => !query || [m.id, m.name, m.provider].some((v) => text(v)?.toLowerCase().includes(query)));
  return {
    agent, source, updatedAt: number(updatedAt), defaultOnly: all.length === 1 && all[0].id === "default", thinkingLevels: labels(efforts),
    ...slice(matches, (m) => ({
      ...modelRef(m), name: text(m.name), reasoning: bool(m.reasoning), input: labels(m.input), contextWindow: number(m.contextWindow),
      effortLevels: labels(m.effortLevels), defaultEffort: text(m.defaultEffort),
    })),
  };
}

function queue(target, state) {
  return {
    sessionId: target.id, loaded: target.loaded, deliveries: target.deliverQueue.length,
    steering: target.pendingQueue.steering.length, followUp: target.pendingQueue.followUp.length,
    pendingMessageCount: number(state?.pendingMessageCount), steeringMode: text(state?.steeringMode), followUpMode: text(state?.followUpMode),
  };
}

function requireIdle(ctx, target) {
  ctx.guard(target, true);
  if (!target.loaded || target.status !== "idle") throw new Error("Requires a loaded idle session");
  try {
    ctx.requirePersonaIdle(target);
  } catch {
    throw new Error("Session is busy or has pending work");
  }
}

const SETTINGS = {
  steeringMode: "set_steering_mode",
  followUpMode: "set_follow_up_mode",
  autoCompactionEnabled: "set_auto_compaction",
};

async function configure(ctx, target, args) {
  const proc = target.proc;
  const generation = target.stopGeneration;
  const check = () => {
    requireIdle(ctx, target);
    if (target.proc !== proc || target.stopGeneration !== generation) throw new Error("Session changed during the request");
  };
  const setting = Object.keys(SETTINGS).find((key) => Object.hasOwn(args, key));
  if (setting) {
    if (Object.keys(args).length !== 2) throw new Error("Change one runtime setting per call");
    const value = args[setting];
    const toggle = setting === "autoCompactionEnabled";
    if (toggle && target.driver !== "pi") throw new Error("Automatic compaction requires Pi");
    const valid = (v) => toggle ? typeof v === "boolean" : v === "one-at-a-time" || v === "all";
    if (!valid(value)) throw new Error("Invalid " + setting);
    const state = await command(ctx, target, "get_state");
    check();
    if (!valid(state?.[setting]) || state.isStreaming || state.isCompacting || state.pendingMessageCount) throw new Error("Engine is busy or setting unavailable");
    const apply = async (next) => {
      if (target.proc !== proc || target.removed) throw new Error("Engine changed");
      await ctx.daemonCommand(target, SETTINGS[setting], toggle ? { enabled: next } : { mode: next }, 15_000, true);
      const after = await ctx.daemonCommand(target, "get_state", {}, 15_000, true);
      if (target.proc !== proc || after?.[setting] !== next) throw new Error("Engine did not confirm " + setting);
    };
    try {
      if (state[setting] !== value) await apply(value);
      check();
    } catch {
      await apply(state[setting]).catch(() => { throw new Error("Could not restore previous setting. Check session.status"); });
      throw new Error("Session busy or engine did not confirm " + setting);
    }
    return { sessionId: target.id, [setting]: value };
  }
  const model = args.model === undefined ? undefined : required(args.model, "model");
  const thinking = args.effort === undefined ? undefined : required(args.effort, "effort");
  if (!model && !thinking) throw new Error("Specify model or effort");
  const { choice, restore } = await ctx.selectPersonaChoice(target, { model, thinking }, target, undefined, check).catch((error) => {
    if (error?.message?.includes("Could not restore")) throw new Error("Engine settings could not be restored. Check session.status");
    throw new Error("Engine busy or could not confirm this model and effort. Check engine.models");
  });
  try {
    check();
  } catch (error) {
    await restore(error).catch(() => { throw new Error("Could not restore previous settings. Check session.status"); });
    throw error;
  }
  target.initialChoice = target.choice = choice;
  if (target.driver === "pi") {
    target.piLaunchChoiceApplied = choice;
    target.piLaunchChoiceAppliedProc = target.proc;
  }
  ctx.pushSession(target);
  return { sessionId: target.id, engine: target.agentId, model: modelRef(choice.model), effort: choice.thinkingLevel, effectiveFrom: "next_prompt" };
}

async function sessionRuntime(ctx, action, args) {
  const edit = action === "session.configure" || (action === "session.queue" && (args.steeringMode !== undefined || args.followUpMode !== undefined));
  fields(args, action === "session.configure" ? "sessionId model effort autoCompactionEnabled" :
    action === "session.queue" ? "sessionId steeringMode followUpMode" : "sessionId");
  const target = sessionFor(ctx, args.sessionId, edit);
  if (edit) {
    requireIdle(ctx, target);
    target.personaChoiceUpdate = configure(ctx, target, args);
    try {
      return await target.personaChoiceUpdate;
    } finally {
      delete target.personaChoiceUpdate;
      if (!target.removed && target.deliverQueue.length) {
        if (target.loaded) ctx.flushDeliveries(target);
        else void ctx.revive(target);
      }
    }
  }
  if (action === "usage.session") {
    const stats = await command(ctx, target, "get_session_stats");
    if (!stats?.tokens) throw new Error("Session usage unavailable");
    const { input, output, cacheRead, cacheWrite, total } = stats.tokens;
    const context = stats.contextUsage;
    return {
      sessionId: target.id, userMessages: number(stats.userMessages), assistantMessages: number(stats.assistantMessages),
      toolCalls: number(stats.toolCalls), toolResults: number(stats.toolResults), totalMessages: number(stats.totalMessages),
      tokens: { input: number(input), output: number(output), cacheRead: number(cacheRead), cacheWrite: number(cacheWrite), total: number(total) },
      cost: number(stats.cost), costReported: bool(stats.costReported),
      contextUsage: context && { tokens: number(context.tokens), contextWindow: number(context.contextWindow), percent: number(context.percent) },
    };
  }
  const state = target.loaded && !target.starting && !target.stopping ? await command(ctx, target, "get_state") : undefined;
  if (action === "session.queue") return queue(target, state);
  return {
    ...queue(target, state), engine: target.agentId, driver: target.driver, status: target.status, runtimeMode: target.runtimeMode,
    model: modelRef(state?.model), effort: text(state?.thinkingLevel), messageCount: number(state?.messageCount),
    autoCompactionEnabled: target.driver === "pi" ? bool(state?.autoCompactionEnabled) : undefined,
    isStreaming: bool(state?.isStreaming), isCompacting: bool(state?.isCompacting),
  };
}

function automation(ctx, action, args) {
  const { caller, triggerEngine: engine } = ctx;
  const visible = (t) => ctx.triggerInScope(caller, t);
  const summary = (t) => ({
    id: identifier(t.id), name: text(t.name), enabled: bool(t.enabled), source: text(t.source.type), target: text(t.target.type), once: !!t.once,
    lastFiredAt: number(t.state.lastFiredAt), fireCount: number(t.state.fireCount) ?? 0, completedAt: number(t.state.completedAt),
  });
  const event = (e) => ({ at: number(e.at), outcome: text(e.outcome), noop: !!e.noop });
  if (action === "automation.list") return { pausedAll: engine.pausedAll, ...page(args)(engine.triggers.filter(visible), summary) };
  const change = action === "automation.pause" || action === "automation.resume";
  const enabled = action === "automation.resume";
  const ceiling = ctx.callerRuntimeCeiling(caller);
  if (change && args.all === true) {
    fields(args, "all");
    if (ctx.config.sendScope !== "all" || ceiling !== "full-access") throw new Error("Requires full-access and sendScope all");
    engine.setPaused(!enabled);
    return { pausedAll: engine.pausedAll };
  }
  const id = required(args.trigger, "trigger");
  let t = engine.find(id);
  if (!t || t.id !== id || !visible(t)) throw new Error("Unknown or out-of-scope trigger id");
  if (action === "automation.events") return page(args, "trigger")(engine.recentEvents({ triggerId: id, limit: Infinity }), event);
  fields(args, "trigger");
  if (change && t.enabled !== enabled) {
    if (ctx.minMode(ceiling, t.ceiling) !== t.ceiling || (t.source.type === "command" && ceiling !== "full-access")) {
      throw new Error("Automation exceeds your runtime permissions");
    }
    if (enabled && ctx.config.sendScope === "children") {
      if (t.target.type === "persona" && (t.target.personaId || "default") !== (caller.personaId || "default")) {
        throw new Error("Automation target outside your scope");
      }
      if (t.target.type === "session") {
        const target = ctx.findSession(t.target.sessionId);
        if (!target) throw new Error("Automation target no longer available");
        ctx.guard(target);
      }
    }
    if (enabled && t.source.type === "schedule" && t.source.at && t.state.completedAt) throw new Error("Completed schedule needs a new time");
    try {
      t = engine.update(id, ctx.triggerInput(caller, { enabled }, t));
    } catch {
      throw new Error("Could not update automation. Check its configuration in Automations");
    }
    if (t.enabled !== enabled) throw new Error("Automation did not change state");
  }
  const view = engine.view(t);
  return {
    ...summary(t), pausedAll: engine.pausedAll, nextAt: number(view.nextAt), skipIfBusy: bool(view.skipIfBusy),
    ...(t.source.type === "schedule" ? { cron: text(t.source.cron), everyMinutes: number(t.source.everyMinutes), at: text(t.source.at) } : {}),
    checkedAt: number(view.watch?.checkedAt), hasError: !!view.sourceError, hasDisabledReason: !!view.disabledReason,
    lastEvent: view.lastEvent && event(view.lastEvent),
  };
}

let usageScan;

async function usage(ctx, args) {
  const slice = page(args, "range breakdown");
  const { range = "today", breakdown } = args;
  if (!["today", "d7", "d30", "all"].includes(range) || ![undefined, "agents", "models", "daily", "hourly"].includes(breakdown) ||
      (breakdown === "hourly" && range !== "today")) throw new Error("Invalid usage range or breakdown");
  const { scanUsage } = await import("./usage-stats.mjs").catch(unavailable);
  ctx.guard();
  usageScan ??= ctx.withDaemonScanIndex(scanUsage).finally(() => { usageScan = undefined; });
  const { ranges, scannedAt, pricingSnapshot } = await usageScan.catch(unavailable);
  const data = ranges[range];
  const result = { range, scannedAt, pricingSnapshot, totals: data.totals };
  if (!breakdown) return result;
  return { ...result, breakdown, ...slice(data[breakdown], (row) => ({
    agentId: text(row.agentId), provider: text(row.provider), model: text(row.model), day: text(row.day), hour: number(row.hour),
    messages: row.messages, sessions: row.sessions, tokens: row.tokens, cost: row.cost, reportedCost: row.reportedCost,
    estimatedCost: row.estimatedCost, unpriced: row.unpriced, cacheSavings: row.cacheSavings, pricing: row.pricing?.status,
  })) };
}

async function workspace(ctx, action, args) {
  if (action === "workspace.health") {
    const slice = page(args);
    const { missingWorkspaces, ephemeralWorkspaces, staleSessionIds } = ctx.workspaceHealth();
    const issues = [
      ...missingWorkspaces.map((cwd) => ({ missing: true, cwd })),
      ...ephemeralWorkspaces.map((cwd) => ({ ephemeral: true, cwd })),
      ...staleSessionIds.map((sessionId) => ({ stale: true, sessionId })),
    ];
    return { missing: missingWorkspaces.length, ephemeral: ephemeralWorkspaces.length, stale: staleSessionIds.length, ...slice(issues, (item) => item) };
  }
  const cwd = required(args.cwd, "cwd");
  if (!ctx.knownWorkspaces().some((entry) => entry.path === cwd)) throw new Error("Expected an exact cwd from workspaces_list");
  if (action === "workspace.worktrees") {
    const slice = page(args, "cwd");
    const { isGitRepo, branch, headCommit, dirty, worktrees } = await ctx.worktreeStatusRpc(cwd).catch(unavailable);
    return { isGitRepo, branch: text(branch), headCommit, dirty,
      ...slice(worktrees ?? [], (w) => ({ path: w.path?.slice(0, 512), branch: text(w.branch), headCommit: w.headCommit })) };
  }
  const slice = page(args, "cwd query agent");
  const query = args.query === undefined ? "" : required(args.query, "query").toLowerCase();
  const entries = await ctx.scanSessionsRpc([cwd]).catch(unavailable);
  const matches = entries.filter((e) => (args.agent === undefined || e.agentId === args.agent) &&
    (!query || [e.name, e.firstMessage].some((v) => typeof v === "string" && v.toLowerCase().includes(query))));
  const ids = new Map();
  for (const session of ctx.sessions.values()) if (session.file && !session.persona) ids.set(session.file, session.id);
  return slice(matches, (e) => ({
    id: identifier(e.id), sessionId: ids.get(e.path), name: text(e.name), agent: identifier(e.agentId),
    messageCount: number(e.messageCount), created: number(e.created), modified: number(e.modified),
  }));
}

function connections(ctx, action, args) {
  fields(args);
  if (action === "channel.status") {
    return { channels: Object.entries(ctx.channels()).map(([channelType, s]) => ({
      channelType, status: text(s.status), platformSupported: bool(s.meta?.platformSupported), pairedCount: number(s.pairedCount),
      bound: !!s.boundPersonaId,
    })) };
  }
  const devices = ctx.devices();
  const peers = devices?.slice(1) ?? [];
  return { enabled: ctx.config.mobileBeta, available: !!devices, paired: peers.length, online: peers.filter((p) => p.online).length };
}

export async function runRuntime(action, args, ctx, options = {}) {
  if (typeof action !== "string" || !Object.hasOwn(RUNTIME_ACTIONS, action)) throw new Error("Unknown runtime action");
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected an argument object");
  options.signal?.throwIfAborted();
  if (action.startsWith("automation.")) return automation(ctx, action, args);
  if (action.startsWith("session.") || action === "usage.session") return sessionRuntime(ctx, action, args);
  const engine = action.startsWith("engine.");
  if (!engine && ctx.config.sendScope !== "all") throw new Error("Requires sendScope all");
  if (action === "channel.status" || action === "device.status") return connections(ctx, action, args);
  const result = await (engine ? engines(ctx, action, args) : action === "usage.summary" ? usage(ctx, args) : workspace(ctx, action, args));
  ctx.guard();
  if (!engine && ctx.config.sendScope !== "all") throw new Error("Requires sendScope all");
  return result;
}
