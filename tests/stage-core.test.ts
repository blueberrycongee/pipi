import { expect, test } from "nsh/test";
import type { Trigger, TriggerTarget } from "../pi/triggers";
import {
  currentView,
  isStageView,
  leaveStage,
  openAgentSpace,
  openAutomationsStage,
  openCompareStage,
  openCreateStage,
  setAgentSpaceSubview,
  setViewChat,
  showDoc,
  showSettings,
  underlyingView,
  updateAutomationsStageView,
} from "../store/app";
import { receiveTriggers, resolveAutomationStageTarget } from "../store/triggers";

function resetNavigation() {
  setViewChat();
}

test("stage router remembers the base view and navigates single-page Agent Space, PERSONA.md drill-down, and global stages", () => {
  resetNavigation();
  expect(currentView()).toEqual({ name: "chat" });
  expect(underlyingView()).toEqual({ name: "chat" });
  expect(isStageView()).toBe(false);

  showDoc("/tmp/stage-core.md");
  openAgentSpace("nova");
  expect(currentView()).toEqual({ name: "agent-space", personaId: "nova" });
  expect(underlyingView()).toEqual({ name: "doc", docId: "/tmp/stage-core.md" });
  expect(isStageView()).toBe(true);

  setAgentSpaceSubview("persona");
  expect(currentView()).toEqual({ name: "agent-space", personaId: "nova", subview: "persona" });
  setAgentSpaceSubview(undefined);
  expect(currentView()).toEqual({ name: "agent-space", personaId: "nova" });

  // Legacy tab deep links smoothly redirect to their new IA homes.
  openAgentSpace("nova", "memory");
  expect(currentView()).toEqual({ name: "settings", section: "memory" });
  expect(underlyingView()).toEqual({ name: "doc", docId: "/tmp/stage-core.md" });

  openAgentSpace("nova", "automations", { triggerId: "trigger-1" });
  expect(currentView()).toEqual({ name: "automations", triggerId: "trigger-1" });
  updateAutomationsStageView({ createAutomation: { preset: "schedule" }, editTriggerId: "trigger-1" });
  const stage = currentView();
  if (stage.name !== "automations") throw new Error("expected Automations stage");
  expect(stage.triggerId).toBe("trigger-1");
  expect(stage.createAutomation).toEqual({ preset: "schedule" });
  expect(stage.editTriggerId).toBe("trigger-1");
  updateAutomationsStageView({ createAutomation: undefined, editTriggerId: undefined });
  expect(currentView()).toEqual({ name: "automations", triggerId: "trigger-1" });

  leaveStage();
  expect(currentView()).toEqual({ name: "doc", docId: "/tmp/stage-core.md" });
  expect(underlyingView()).toEqual({ name: "doc", docId: "/tmp/stage-core.md" });
  expect(isStageView()).toBe(false);
});

test("overlay-to-overlay navigation never overwrites the original return target", () => {
  resetNavigation();
  showDoc("/tmp/stage-return.md");

  openAgentSpace("nova");
  showSettings("memory");
  expect(currentView()).toEqual({ name: "settings", section: "memory" });
  expect(underlyingView()).toEqual({ name: "doc", docId: "/tmp/stage-return.md" });

  openAutomationsStage({ triggerId: "t_1" });
  expect(currentView()).toEqual({ name: "automations", triggerId: "t_1" });
  expect(underlyingView()).toEqual({ name: "doc", docId: "/tmp/stage-return.md" });

  openCompareStage();
  expect(currentView()).toEqual({ name: "compare" });
  expect(underlyingView()).toEqual({ name: "doc", docId: "/tmp/stage-return.md" });

  leaveStage();
  expect(currentView()).toEqual({ name: "doc", docId: "/tmp/stage-return.md" });
  expect(isStageView()).toBe(false);

  openCreateStage({ view: "configure", nameDraft: "Scout", chips: ["nova"], intent: "group" });
  expect(currentView()).toEqual({ name: "create", view: "configure", nameDraft: "Scout", chips: ["nova"], intent: "group" });
  expect(underlyingView()).toEqual({ name: "doc", docId: "/tmp/stage-return.md" });

  leaveStage();
  expect(currentView()).toEqual({ name: "doc", docId: "/tmp/stage-return.md" });
  resetNavigation();
});

function trigger(id: string, target: TriggerTarget): Trigger {
  return {
    id,
    name: id,
    enabled: true,
    source: { type: "topic", topic: "test" },
    guard: { dedupWindowMs: 0, debounceMs: 0, cooldownMs: 0, maxPerHour: 0 },
    target,
    prompt: "test",
    createdAt: 1,
    updatedAt: 1,
    createdBy: "test",
    ceiling: "full-access",
    fireCount: 0,
  };
}

test("resolveAutomationStageTarget routes persona automations to their owner and others to the all scope", () => {
  receiveTriggers({
    pausedAll: false,
    triggers: [trigger("persona-trigger", { type: "persona", personaId: "nova" }), trigger("session-trigger", { type: "session", sessionId: "session-1" })],
    events: [],
  });

  expect(resolveAutomationStageTarget("persona-trigger")).toEqual({ personaId: "nova" });
  expect(resolveAutomationStageTarget("session-trigger")).toEqual({ personaId: "default", automationScope: "all" });
  expect(resolveAutomationStageTarget("missing-trigger")).toEqual({ personaId: "default", automationScope: "all" });

  receiveTriggers({ pausedAll: false, triggers: [], events: [] });
});
