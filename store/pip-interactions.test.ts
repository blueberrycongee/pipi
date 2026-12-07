import { expect, test } from "nsh/test";
import {
  beginPipLongPressFocus,
  beginPipReply,
  clearPipLongPressFocus,
  clearPipReply,
  coverPipReplyOriginal,
  openPipMessageMenu,
  pipFocusCoveredId,
  pipFocusState,
  pipLongPressTarget,
  pipMessageMenu,
  pipReplyCoveredId,
  pipReplyTarget,
  resetPipInteractionChrome,
  uncoverPipReplyOriginal,
  type PipMessageSnapshot,
} from "./pip-interactions";

const snapshot: PipMessageSnapshot = {
  scope: "persona:session",
  target: "a:1#b0",
  rowId: "row-1",
  displayId: "row-1#bubble-0",
  side: "left",
  author: "Pip",
  excerpt: "hello",
  images: 0,
  text: "hello",
};

test("reply focus keeps its existing state API and reports the unified focus state", () => {
  resetPipInteractionChrome();
  beginPipReply(snapshot);
  expect(pipReplyTarget()?.displayId).toBe(snapshot.displayId);
  expect(pipLongPressTarget()).toBeUndefined();
  expect(pipFocusState()?.mode).toBe("reply");
  clearPipReply();
  expect(pipReplyTarget()).toBeUndefined();
  expect(pipFocusState()).toBeUndefined();
});

test("long-press focus is separate from the composer reply seed and mutually exclusive", () => {
  resetPipInteractionChrome();
  beginPipReply(snapshot);
  beginPipLongPressFocus(snapshot);
  expect(pipReplyTarget()).toBeUndefined();
  expect(pipLongPressTarget()?.displayId).toBe(snapshot.displayId);
  expect(pipFocusState()?.mode).toBe("longPress");

  beginPipReply(snapshot);
  expect(pipLongPressTarget()).toBeUndefined();
  expect(pipReplyTarget()?.displayId).toBe(snapshot.displayId);
  clearPipReply();
});

test("starting long-press focus closes the message menu", () => {
  resetPipInteractionChrome();
  openPipMessageMenu(snapshot, 100, 100);
  expect(pipMessageMenu()).toBeTruthy();
  beginPipLongPressFocus(snapshot);
  expect(pipMessageMenu()).toBeUndefined();
  clearPipLongPressFocus();
  expect(pipLongPressTarget()).toBeUndefined();
});

test("the shared covered original keeps the legacy reply name and the neutral alias in sync", () => {
  resetPipInteractionChrome();
  coverPipReplyOriginal("bubble-a");
  expect(pipReplyCoveredId()).toBe("bubble-a");
  expect(pipFocusCoveredId()).toBe("bubble-a");
  uncoverPipReplyOriginal("other");
  expect(pipFocusCoveredId()).toBe("bubble-a");
  uncoverPipReplyOriginal("bubble-a");
  expect(pipFocusCoveredId()).toBeUndefined();
});

test("session chrome reset clears both focus modes, the menu, and the covered original", () => {
  beginPipLongPressFocus(snapshot);
  coverPipReplyOriginal(snapshot.displayId);
  resetPipInteractionChrome();
  expect(pipLongPressTarget()).toBeUndefined();
  expect(pipReplyTarget()).toBeUndefined();
  expect(pipMessageMenu()).toBeUndefined();
  expect(pipFocusCoveredId()).toBeUndefined();
});


test("opening the lightweight menu ends long-press focus", () => {
  resetPipInteractionChrome();
  beginPipLongPressFocus(snapshot);
  expect(pipLongPressTarget()).toBeTruthy();
  openPipMessageMenu(snapshot, 100, 100);
  expect(pipLongPressTarget()).toBeUndefined();
  expect(pipMessageMenu()).toBeTruthy();
  resetPipInteractionChrome();
});
