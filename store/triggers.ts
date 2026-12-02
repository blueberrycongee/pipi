import { batch, signal } from "nsh";
import { testResultText } from "../lib/automation";
import { tr } from "../lib/i18n";
import type { Trigger, TriggerInput, TriggersSnapshot, TriggerTestMode, TriggerTestResult } from "../pi/triggers";
import { automationDaemon, toast } from "./app";

/**
 * The daemon's automations, as Settings → Automations shows them. The daemon
 * owns every trigger and the ledger of what came in (`sidecar/triggers.mjs`);
 * this is its last word on both — sent whole on connect and again whenever
 * either changes — and the actions a person takes on them. A failure is a
 * toast, like every app error; nothing here keeps a trigger of its own.
 */

const snapshot = signal<TriggersSnapshot>({ pausedAll: false, triggers: [], events: [] });
/** The daemon has said what there is: an empty list before that is not "none yet". */
const ready = signal(false);
/** Triggers with a test out: their row's button waits on the answer. */
const testing = signal<ReadonlySet<string>>(new Set());

export const automations = () => snapshot().triggers;
export const automationEvents = () => snapshot().events;
export const automationsPaused = () => snapshot().pausedAll;
export const webhookPort = () => snapshot().webhookPort;
export const webhookPortError = () => snapshot().webhookPortError;
export const automationsReady = () => ready();
export const isTestingAutomation = (id: string) => testing().has(id);
export const automationOf = (id: string | undefined) => (id ? snapshot().triggers.find((trigger) => trigger.id === id) : undefined);

/** The daemon's push: the whole list and the recent events, replacing what was shown. */
export function receiveTriggers(next: TriggersSnapshot) {
  batch(() => {
    snapshot.set(next);
    ready.set(true);
  });
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function attempt<T>(what: string, action: () => Promise<T>): Promise<T | undefined> {
  try {
    return await action();
  } catch (error) {
    toast("error", `${what}: ${message(error)}`);
    return undefined;
  }
}

let loading: Promise<void> | undefined;

/** Asks the daemon for the list: on opening the page, and after an action whose push may be late. */
export function loadAutomations(): Promise<void> {
  loading ??= (async () => {
    try {
      const daemon = await automationDaemon();
      receiveTriggers(await daemon.listTriggers());
    } catch (error) {
      toast("warning", `${tr("Could not load automations", "无法加载自动化")}: ${message(error)}`);
    } finally {
      loading = undefined;
    }
  })();
  return loading;
}

/** Puts one trigger's new state in the list at once; the daemon's push confirms it. */
function patchLocal(id: string, change: (trigger: Trigger) => Trigger) {
  snapshot.update((now) => ({ ...now, triggers: now.triggers.map((trigger) => (trigger.id === id ? change(trigger) : trigger)) }));
}

export async function createAutomation(input: TriggerInput): Promise<Trigger | undefined> {
  const created = await attempt(tr("Could not create the automation", "无法创建自动化"), async () => (await automationDaemon()).createTrigger(input));
  if (!created) return undefined;
  snapshot.update((now) => (now.triggers.some((trigger) => trigger.id === created.id) ? now : { ...now, triggers: [...now.triggers, created] }));
  // A polling watch reads its source once now, so the page says what it starts from.
  if (created.source.type === "http" || created.source.type === "command") void testAutomation(created.id, "baseline", { quiet: true });
  return created;
}

export async function updateAutomation(id: string, patch: TriggerInput): Promise<Trigger | undefined> {
  const updated = await attempt(tr("Could not save the automation", "无法保存自动化"), async () => (await automationDaemon()).updateTrigger(id, patch));
  if (updated) patchLocal(id, () => updated);
  return updated;
}

export async function setAutomationEnabled(id: string, enabled: boolean) {
  const before = automationOf(id);
  if (!before || before.enabled === enabled) return;
  patchLocal(id, (trigger) => ({ ...trigger, enabled }));
  const updated = await attempt(tr("Could not change the automation", "无法修改自动化"), async () => (await automationDaemon()).updateTrigger(id, { enabled }));
  patchLocal(id, (trigger) => updated ?? { ...trigger, enabled: before.enabled });
}

export async function deleteAutomation(id: string) {
  const done = await attempt(tr("Could not delete the automation", "无法删除自动化"), async () => {
    await (await automationDaemon()).deleteTrigger(id);
    return true;
  });
  if (done) snapshot.update((now) => ({ ...now, triggers: now.triggers.filter((trigger) => trigger.id !== id) }));
}

/** `baseline` reads the source and says what it holds; `fire` sends a test event to the target. */
export async function testAutomation(id: string, mode: TriggerTestMode, options: { quiet?: boolean } = {}): Promise<TriggerTestResult | undefined> {
  if (testing().has(id)) return undefined;
  testing.update((set) => new Set(set).add(id));
  try {
    const result = await attempt(tr("Could not test the automation", "无法测试自动化"), async () => (await automationDaemon()).testTrigger(id, mode));
    if (result && !options.quiet) toast(result.error || result.ok === false ? "warning" : "success", testResultText(result));
    return result;
  } finally {
    testing.update((set) => {
      const next = new Set(set);
      next.delete(id);
      return next;
    });
  }
}

/** The kill switch: while paused, events are recorded and nothing wakes. */
export async function setAutomationsPaused(paused: boolean) {
  if (snapshot().pausedAll === paused) return;
  snapshot.update((now) => ({ ...now, pausedAll: paused }));
  const done = await attempt(tr("Could not change automations", "无法修改自动化"), async () => (await automationDaemon()).setTriggersPaused(paused));
  if (done === undefined) snapshot.update((now) => ({ ...now, pausedAll: !paused }));
}

/** A fixed local port for webhooks (`undefined`: the daemon's own port, which changes with it). True once the daemon took it. */
export async function setAutomationWebhookPort(port: number | undefined): Promise<boolean> {
  const done = await attempt(tr("Could not set the webhook port", "无法设置 Webhook 端口"), async () => {
    await (await automationDaemon()).setWebhookPort(port);
    return true;
  });
  if (done) void loadAutomations();
  return done === true;
}
