import { effect } from "nsh";
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { fakeBackend } from "./dev/fake-pi";
import type { DaemonSession } from "./pi/daemon";
import { answerDialog, boot, openSession, pendingDialog, refreshSessions, transcriptRows } from "./store/app";
import { useBackend } from "./store/backend";
import type { SessionSnapshotOptions } from "./pi/sessions";

// A session that is waiting on the person says so where the person arrives.
//
// The daemon's registry carries `status: "blocked"`, never the request itself:
// a blocked session's question is replayed by its own attach. A switch answers
// the click from the saved file while that attach is still in flight, and the
// file's landing must not take the attach's replay away with it — otherwise the
// question only shows after switching away and back (a second attach, which
// replays it again).
//
//   nsh test ConfirmReplay.test.tsx

const QUESTION = "Which fruit should we use for the recipe?";
const REFACTOR = "Refactor the transcript reducer";
const DIALOG = "form_waiting";

const form = (app: App) => app.shows("id:question-form");

const launch = (storage: Record<string, string>) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "welcome", ...storage },
  });

test("a question that arrives while its session is on screen needs no switch to show", async () => {
  const app = await launch({});
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "ask a question");
  await app.submit("label:Message");
  await app.waitFor("id:question-form");
  expect(app.texts()).toContain(QUESTION);
  // Nothing clears it while the run waits: the same prompt is still the one shown.
  await app.wait(1200);
  expect(form(app)).toBe(true);
});

/** The record of a daemon session that is waiting on a question, as its own attach replays it. */
const blockedSession = (): DaemonSession & { pendingDialogs: Record<string, unknown>[] } => ({
  id: "s_waiting",
  title: "New session",
  cwd: "/Users/pip/code/pipi",
  file: "/sessions/two.jsonl",
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "blocked",
  unread: true,
  unreadCount: 1,
  loaded: false,
  depth: 0,
  createdAt: Date.now() - 60_000,
  lastActive: Date.now(),
  pendingDialogs: [
    {
      type: "extension_ui_request",
      id: DIALOG,
      method: "form",
      agent: "Antigravity",
      title: "",
      message: "The agent has 1 question.",
      fields: [{ id: "q1", label: QUESTION, required: true, kind: "choice", options: [{ value: "1", label: "Apple" }, { value: "2", label: "Pear" }] }],
    },
  ],
});

const summary = (path: string, name: string, minute: number) => ({
  path,
  id: name,
  name,
  firstMessage: name,
  messageCount: 4,
  created: Date.now() - minute * 60_000,
  modified: Date.now() - minute * 60_000,
});

test("a question its attach replayed is still the person's to answer when the saved file lands after it", async () => {
  let release!: () => void;
  const fileRead = new Promise<void>((resolve) => (release = resolve));
  const backend = fakeBackend({
    sessions: [summary("/sessions/one.jsonl", "Look around and tell me what this project is", 2), summary("/sessions/two.jsonl", REFACTOR, 1)],
    distinctHistories: true,
    daemonSessions: [blockedSession()],
  });
  // The destination's file read is held until its attach has handed the question over:
  // on a real machine the two are racing, and this is the order that lost it.
  const readSnapshot = backend.readSessionSnapshot;
  let fileLanded = false;
  backend.readSessionSnapshot = async (path: string, options?: SessionSnapshotOptions) => {
    if (path === "/sessions/two.jsonl") {
      await fileRead;
      fileLanded = true;
    }
    return readSnapshot(path, options);
  };
  useBackend(backend);
  await boot();
  await refreshSessions();
  await openSession("/sessions/one.jsonl");

  let replayed = false;
  effect(() => {
    if (pendingDialog()?.id !== DIALOG || replayed) return;
    replayed = true;
    // The replay is in hand; the file may now land while the change is still in
    // flight, ahead of the agent's own history confirming the same session.
    release();
  });
  await openSession("/sessions/two.jsonl");
  expect(replayed).toBe(true);
  // The destination's own file did answer, behind the question its attach handed over.
  expect(fileLanded).toBe(true);
  expect(transcriptRows().length).toBeGreaterThan(0);
  expect(pendingDialog()?.id).toBe(DIALOG);

  // It is a live prompt, not a ghost: answering it takes it off screen.
  answerDialog(DIALOG, { answers: { q1: "1" } });
  expect(pendingDialog()).toBeUndefined();
});
