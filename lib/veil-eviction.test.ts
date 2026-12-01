import { expect, test } from "nsh/test";
import { clearProseState, evictProseConversation, pipBubbleRows, proseRows, switchProseConversation } from "../views/Prose";
import { evictConversation } from "../views/Rows";
import { peekRowVeil, rowVeil } from "./veil";

test("evicting a prose conversation clears its row veils and keeps another conversation's intact", () => {
  clearProseState();
  switchProseConversation(5101);
  proseRows({ id: "veil-evict-a", text: "Alpha reply", streaming: false });
  const a = peekRowVeil("veil-evict-a");
  expect(a).toBeDefined();

  switchProseConversation(5102);
  proseRows({ id: "veil-evict-b", text: "Beta reply", streaming: false });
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
  proseRows({ id: "veil-evict-shared", text: "First copy", streaming: false });
  const shared = peekRowVeil("veil-evict-shared");
  expect(shared).toBeDefined();

  switchProseConversation(5302);
  proseRows({ id: "veil-evict-shared", text: "Second copy", streaming: false });

  evictProseConversation(5301);
  expect(peekRowVeil("veil-evict-shared")).toBe(shared);

  evictProseConversation(5302);
  expect(peekRowVeil("veil-evict-shared")).toBeUndefined();
  clearProseState();
  switchProseConversation(0);
});
