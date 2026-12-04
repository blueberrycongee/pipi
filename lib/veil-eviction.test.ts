import { expect, test } from "nsh/test";
import { cachedProseRows, clearProseState, evictProseConversation, pipBubbleRows, proseRows, proseVeilUntil, switchProseConversation } from "../views/Prose";
import { evictConversation } from "../views/Rows";
import { pacedEntryCount, pacerDrainActive } from "./stream-pacer";
import { peekRowVeil, rowVeil } from "./veil";

test("evicting a prose conversation clears its row veils and keeps another conversation's intact", () => {
  clearProseState();
  switchProseConversation(5101);
  proseRows({ id: "veil-evict-a", text: "Alpha reply", streaming: true });
  const a = peekRowVeil("veil-evict-a");
  expect(a).toBeDefined();

  switchProseConversation(5102);
  proseRows({ id: "veil-evict-b", text: "Beta reply", streaming: true });
  const b = peekRowVeil("veil-evict-b");
  expect(b).toBeDefined();

  evictConversation(5101);

  expect(peekRowVeil("veil-evict-a")).toBeUndefined();
  expect(peekRowVeil("veil-evict-b")).toBe(b);
  clearProseState();
  switchProseConversation(0);
});

test("evicting a pip bubble conversation clears row veils keyed through its bubble cache", () => {
  clearProseState();
  switchProseConversation(5201);
  pipBubbleRows({ id: "veil-evict-pip", text: "Pip reply" });
  const pip = rowVeil("veil-evict-pip");

  evictProseConversation(5201);

  expect(peekRowVeil("veil-evict-pip")).toBeUndefined();
  expect(rowVeil("veil-evict-pip")).not.toBe(pip);
  clearProseState();
  switchProseConversation(0);
});

test("a veil row still cached by another conversation survives its sibling eviction", () => {
  clearProseState();
  switchProseConversation(5301);
  proseRows({ id: "veil-evict-shared", text: "First copy", streaming: true });
  const shared = peekRowVeil("veil-evict-shared");
  expect(shared).toBeDefined();

  switchProseConversation(5302);
  proseRows({ id: "veil-evict-shared", text: "Second copy", streaming: true });

  evictProseConversation(5301);
  expect(peekRowVeil("veil-evict-shared")).toBe(shared);

  evictProseConversation(5302);
  expect(peekRowVeil("veil-evict-shared")).toBeUndefined();
  clearProseState();
  switchProseConversation(0);
});

test("switching back to a cached streaming row resumes its unfinished veil clock", () => {
  clearProseState();
  switchProseConversation(5401);
  const row = { id: "veil-clock-live", text: "hi", streaming: true };
  const first = proseRows(row);
  expect(proseVeilUntil()).toBeGreaterThan(Date.now());

  switchProseConversation(5402);
  expect(proseVeilUntil()).toBe(0);

  switchProseConversation(5401);
  const second = proseRows(row);
  expect(second).toBe(first);
  expect(proseVeilUntil()).toBeGreaterThan(Date.now());
  clearProseState();
  switchProseConversation(0);
});


test("an object-cached settled row also resumes the final fade clock after a switch", () => {
  clearProseState();
  switchProseConversation(5451);
  const row = { id: "veil-clock-settled", text: "hi", streaming: true };
  proseRows(row);
  const settled = { ...row, streaming: false };
  const first = cachedProseRows(settled);
  expect(proseVeilUntil()).toBeGreaterThan(Date.now());

  switchProseConversation(5452);
  expect(proseVeilUntil()).toBe(0);
  switchProseConversation(5451);
  const second = cachedProseRows(settled);
  expect(second).toBe(first);
  expect(proseVeilUntil()).toBeGreaterThan(Date.now());
  clearProseState();
  switchProseConversation(0);
});

test("evicting a prose conversation clears its pacer entry and stops the drain with it", () => {
  clearProseState();
  const text = "alpha beta gamma delta epsilon zeta eta theta. ";
  switchProseConversation(5501);
  expect(proseRows({ id: "pacer-evict-a", text, streaming: true })[0].block).toBeDefined();
  expect(pacedEntryCount()).toBe(1);
  expect(pacerDrainActive()).toBe(true);

  switchProseConversation(5502);
  proseRows({ id: "pacer-evict-b", text, streaming: true });
  expect(pacedEntryCount()).toBe(2);

  evictProseConversation(5501);
  expect(pacedEntryCount()).toBe(1);
  expect(pacerDrainActive()).toBe(true);

  evictProseConversation(5502);
  expect(pacedEntryCount()).toBe(0);
  expect(pacerDrainActive()).toBe(false);
  clearProseState();
  switchProseConversation(0);
});
