// The global live Automations watchboard on the scripted daemon: conversation-first
// empty state, cross-agent rows with 18px avatars + status dots + last-fired time
// + in-row switches, read-first recent events detail, owner filter, and narrow pane.
//
//   nsh test AgentAutomationsTab.test.tsx
import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import type { Trigger, TriggersSnapshot } from "./pi/triggers";

const root = decodeURIComponent(import.meta.url.replace(/^asset:/, "").replace(/\/[^/]+$/, ""));
const stagePath = `${root}/.nsh/AgentAutomationsTabStage.tsx`;

const stage = `import { mount, signal, Storage, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { fakeBackend } from "../dev/fake-pi";
import { useBackend } from "../store/backend";
import { AgentAutomationsTab, type AgentAutomationsHandle } from "../views/AgentAutomationsTab";

Promise.all([
  Storage.getItem("fixture.daemonSessions"),
  Storage.getItem("fixture.triggers"),
  Storage.getItem("fixture.initialTrigger"),
  Storage.getItem("fixture.filterPersonaId"),
  Storage.getItem("fixture.createPreset"),
]).then(([sessionsRaw, triggersRaw, initialTrigger, filterPersonaId, createPreset]) => {
  useBackend(
    fakeBackend({
      sessions: [],
      daemonSessions: JSON.parse(sessionsRaw ?? "[]"),
      triggers: JSON.parse(triggersRaw ?? "null") ?? undefined,
    }),
  );
  let handle: AgentAutomationsHandle | undefined;
  const backResult = signal("");
  const initialId = initialTrigger ?? undefined;
  const initialFilter = filterPersonaId ?? undefined;
  const presetValue = (createPreset ?? undefined) as Parameters<AgentAutomationsHandle["startCreate"]>[0];
  mount(() => (
    <View class="flex-1 bg-background">
      <AgentAutomationsTab
        initialTriggerId={() => initialId}
        initialFilterPersonaId={() => initialFilter}
        initialCreatePreset={() => presetValue}
        handleRef={(next) => {
          handle = next;
        }}
      />
      <View class="absolute bottom-1 right-1 flex-row items-center gap-1 opacity-40">
        <BaseButton testID="fixture-handle-back" accessibilityLabel="fixture handle back" onPress={() => backResult.set(handle?.handleBack() ? "true" : "false")} class="rounded-sm px-1 py-0.5">
          <Text class="text-xs">handleBack</Text>
        </BaseButton>
        <BaseButton testID="fixture-start-create" accessibilityLabel="fixture start create" onPress={() => handle?.startCreate("webhook")} class="rounded-sm px-1 py-0.5">
          <Text class="text-xs">startCreate</Text>
        </BaseButton>
        <Text testID="fixture-back-result" class="text-xs">{backResult()}</Text>
      </View>
    </View>
  ));
});
`;

async function writeStage() {
  await fs.mkdir(`${root}/.nsh`, { recursive: true });
  await fs.writeFile(stagePath, stage);
}

afterAll(async () => {
  await fs.unlink(stagePath).catch(() => undefined);
});

const GUARD = { dedupWindowMs: 60_000, debounceMs: 0, cooldownMs: 0, maxPerHour: 30 };
const persona = (personaId: string, title: string, createdAt = Date.now() - 90_000) => ({
  id: personaId === "default" ? "s_pip" : `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
});

function trigger(over: Partial<Trigger> & Pick<Trigger, "id" | "name" | "source">): Trigger {
  const at = Date.now() - 3_600_000;
  return { enabled: true, guard: GUARD, target: { type: "persona" }, prompt: "", createdAt: at, updatedAt: at, createdBy: "user", ceiling: "full-access", fireCount: 0, ...over };
}

const launch = async (storage: Record<string, string> = {}, size = { width: 980, height: 720 }) => {
  await writeStage();
  return open("./.nsh/AgentAutomationsTabStage.tsx", {
    ...size,
    platform: "macos",
    locale: "en-US",
    storage: {
      "pipi.prefs.v1": "{}",
      "fixture.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
      ...storage,
    },
  });
};

const seeded = (triggers: Trigger[], extra: Partial<TriggersSnapshot> = {}) => JSON.stringify({ pausedAll: false, triggers, events: [], ...extra });
const reads = (app: Awaited<ReturnType<typeof open>>, id: string, text: string) => app.accessibility(`id:${id}`)?.name === text;

test("empty state highlights chat-driven creation first and keeps manual create quiet", async () => {
  const app = await launch({ "fixture.triggers": seeded([]) });
  await app.waitFor("id:agent-automations-empty");
  expect(app.count("id:agent-automations-empty-mark")).toBe(1);
  expect(app.texts().some((text) => text.includes("Say “watch … for me”"))).toBe(true);
  expect(app.count("id:agent-automations-empty-create")).toBe(1);

  await app.press("id:agent-automations-empty-create");
  await app.waitFor("id:automation-form");
  await app.press("id:agent-automation-cancel-top");
  await app.waitFor("id:agent-automations-empty");
});

test("rows stay pure with 18px avatars, last-fired time, zero status dots, and in-row switches; detail tucks actions under ⋯", async () => {
  const firedAt = Date.now() - 12 * 60_000;
  const first = trigger({
    id: "t_one",
    name: "Release watch",
    lastFiredAt: firedAt,
    source: { type: "http", url: "https://example.com/releases", extract: "text", condition: "changed" },
  });
  const second = trigger({
    id: "t_two",
    name: "Deploy hook",
    source: { type: "webhook", secret: "whsec_test", secretHint: "whsec_…test" },
    webhook: { url: "http://127.0.0.1:49999/hooks/t_two", ephemeral: true },
  });
  const app = await launch({
    "fixture.triggers": seeded([first, second], {
      events: [{ id: "ev_1", triggerId: "t_one", triggerName: "Release watch", source: "http", at: firedAt, outcome: "fired", summary: "v2.5.0 published" }],
    }),
  });
  await app.waitFor("id:agent-automation-row-t_one");
  await app.waitFor("id:agent-automation-detail-t_one");
  expect(app.count("id:agent-automation-dot-t_one")).toBe(0);
  expect(app.count("id:agent-automation-fired-t_one")).toBe(1);
  expect(reads(app, "agent-automation-detail-name", "Release watch")).toBe(true);
  expect(app.count("id:automation-recent-runs")).toBe(1);
  expect(app.count("id:automation-run-ev_1")).toBe(1);
  // Detail header exposes Switch + ⋯ only; Edit / Run now stay quietly tucked inside ⋯.
  expect(app.count("id:agent-automation-detail-switch")).toBe(1);
  expect(app.count("id:agent-automation-more")).toBe(1);
  expect(app.count("id:agent-automation-edit")).toBe(0);
  expect(app.count("id:agent-automation-run-now")).toBe(0);

  await app.press("label:Deploy hook");
  await app.waitFor("id:agent-automation-detail-t_two");
  expect(reads(app, "agent-automation-detail-name", "Deploy hook")).toBe(true);
  expect(app.count("id:automation-recent-runs-empty")).toBe(1);
  expect(app.accessibility("id:agent-automation-switch-t_two")?.checked).toBe("true");

  await app.press("id:agent-automation-switch-t_two");
  await app.waitUntil(() => app.accessibility("id:agent-automation-switch-t_two")?.checked === "false");
  expect(app.accessibility("id:agent-automation-detail-switch")?.checked).toBe("false");
  expect(app.count("id:automation-form")).toBe(0);
  expect(app.count("id:agent-automation-detail-t_two")).toBe(1);
  expect(app.count("id:agent-automation-detail-t_two >> text:Paused")).toBeGreaterThan(0);

  await app.press("id:agent-automation-detail-switch");
  await app.waitUntil(() => app.accessibility("id:agent-automation-switch-t_two")?.checked === "true");
  expect(app.count("id:agent-automation-detail-t_two")).toBe(1);
});

test("the detail ⋯ menu keeps one plain Run now and only source-specific copy actions", async () => {
  const watch = trigger({
    id: "t_watch",
    name: "Release watch",
    source: { type: "http", url: "https://example.com/releases", extract: "text", condition: "changed" },
  });
  const reminder = trigger({ id: "t_reminder", name: "Morning check-in", source: { type: "schedule", everyMinutes: 30 } });
  const hook = trigger({
    id: "t_hook",
    name: "Deploy hook",
    source: { type: "webhook", secret: "whsec_test", secretHint: "whsec_…test" },
    webhook: { url: "http://127.0.0.1:49999/hooks/t_hook", ephemeral: true },
  });
  const topic = trigger({ id: "t_topic", name: "Mail event", source: { type: "topic", topic: "mail.new" } });
  const app = await launch({ "fixture.triggers": seeded([watch, reminder, hook, topic]) });

  await app.waitFor("id:agent-automation-row-t_watch");
  await app.press("label:Release watch");
  await app.waitFor("id:agent-automation-detail-t_watch");
  await app.press("id:agent-automation-more");
  await app.waitFor("id:agent-automation-run-now");
  expect(app.count("id:agent-automation-edit")).toBe(1);
  expect(app.count("id:agent-automation-delete")).toBe(1);
  expect(app.count("id:agent-automation-ask-owner")).toBe(0);
  expect(app.count("id:agent-automation-copy")).toBe(0);
  expect(app.count("id:agent-automation-rotate")).toBe(0);
  expect(app.count("id:agent-automation-test")).toBe(0);
  expect(app.count("id:agent-automation-check")).toBe(0);
  expect(app.count("id:agent-automation-more-menu >> text:Run now")).toBe(1);
  expect(app.count("id:agent-automation-more-menu >> text:Test fire")).toBe(0);
  expect(app.count("id:agent-automation-more-menu >> text:Check now")).toBe(0);
  expect(app.count("id:agent-automation-more-menu >> text:Copy test command")).toBe(0);

  await app.press("id:agent-automation-run-now");
  await app.waitFor("id:automation-baseline");

  await app.press("label:Morning check-in");
  await app.waitFor("id:agent-automation-detail-t_reminder");
  await app.press("id:agent-automation-more");
  await app.waitFor("id:agent-automation-run-now");
  expect(app.count("id:agent-automation-copy")).toBe(0);
  await app.press("id:agent-automation-run-now");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Test event for Morning check-in")));

  await app.press("label:Deploy hook");
  await app.waitFor("id:agent-automation-detail-t_hook");
  await app.press("id:agent-automation-more");
  await app.waitFor("id:agent-automation-copy");
  expect(reads(app, "agent-automation-copy", "Copy curl")).toBe(true);
  expect(app.count("id:agent-automation-rotate")).toBe(1);
  expect(app.count("id:agent-automation-ask-owner")).toBe(0);
  expect(app.count("id:agent-automation-test")).toBe(0);
  expect(app.count("id:agent-automation-check")).toBe(0);
  await app.press("id:agent-automation-copy");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("curl -X POST"));

  await app.press("label:Mail event");
  await app.waitFor("id:agent-automation-detail-t_topic");
  await app.press("id:agent-automation-more");
  await app.waitFor("id:agent-automation-copy");
  expect(reads(app, "agent-automation-copy", "Copy pipi emit")).toBe(true);
  expect(app.count("id:agent-automation-rotate")).toBe(0);
  await app.press("id:agent-automation-copy");
  await app.waitUntil(() => app.clipboard() === 'pipi emit mail.new --text "hello"');
});

test("detail enters edit from the ⋯ menu and the exposed handleBack returns to the detail", async () => {
  const item = trigger({ id: "t_edit", name: "Nightly check", source: { type: "schedule", everyMinutes: 30 }, prompt: "Tell me whether anything needs attention." });
  const app = await launch({ "fixture.triggers": seeded([item]) });
  await app.waitFor("id:agent-automation-detail-t_edit");
  await app.press("id:agent-automation-more");
  await app.waitFor("id:agent-automation-edit");
  await app.press("id:agent-automation-edit");
  await app.waitFor("id:automation-form");
  expect(app.value("label:Automation name")).toBe("Nightly check");

  await app.press("id:fixture-handle-back");
  await app.waitFor("id:agent-automation-detail-t_edit");
  expect(reads(app, "fixture-back-result", "true")).toBe(true);
  expect(app.count("id:automation-form")).toBe(0);
});

test("a narrow surface stacks list and detail, with All automations returning to the list", async () => {
  const item = trigger({ id: "t_narrow", name: "Narrow watch", source: { type: "schedule", everyMinutes: 30 } });
  const app = await launch({ "fixture.triggers": seeded([item]) }, { width: 700, height: 720 });
  await app.waitFor("id:agent-automation-row-t_narrow");
  expect(app.count("id:agent-automation-detail-t_narrow")).toBe(0);

  await app.press("label:Narrow watch");
  await app.waitFor("id:agent-automation-detail-t_narrow");
  expect(app.count("id:agent-automations-list")).toBe(0);
  expect(app.count("id:agent-automations-back")).toBe(1);

  await app.press("id:agent-automations-back");
  await app.waitFor("id:agent-automation-row-t_narrow");
  expect(app.count("id:agent-automation-detail-t_narrow")).toBe(0);
});

test("global watchboard lists every Super Agent by default and filters cleanly by owner", async () => {
  const mine = trigger({ id: "t_mine", name: "Pip watch", source: { type: "schedule", everyMinutes: 30 } });
  const theirs = trigger({
    id: "t_theirs",
    name: "Spawned hook",
    source: { type: "webhook", secret: "whsec_other", secretHint: "whsec_…ther" },
    target: { type: "spawn", agent: "pi", cwd: "/Users/pip/code/pipi", runtimeMode: "auto-accept-edits" },
  });
  const app = await launch({ "fixture.triggers": seeded([mine, theirs]) });
  await app.waitFor("id:agent-automations-owner-filter");
  // Global view shows BOTH owners immediately.
  expect(app.count("id:agent-automation-row-t_mine")).toBe(1);
  expect(app.count("id:agent-automation-row-t_theirs")).toBe(1);

  await app.press("id:agent-automations-owner-filter");
  await app.waitFor("id:agent-automations-filter-persona:default");
  await app.press("id:agent-automations-filter-persona:default");
  await app.waitUntil(() => app.count("id:agent-automation-row-t_theirs") === 0);
  expect(app.count("id:agent-automation-row-t_mine")).toBe(1);

  await app.press("id:agent-automations-owner-filter");
  await app.waitFor("id:agent-automations-filter-all");
  await app.press("id:agent-automations-filter-all");
  await app.waitFor("id:agent-automation-row-t_theirs");
  expect(app.count("id:agent-automation-row-t_mine")).toBe(1);
});
