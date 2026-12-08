// Split chat reattachment against a live external-agent turn, on the scripted
// backend (`dev/fake-pi.ts`), no UI.
//
//   nsh test store/split-chat.test.ts
import { expect, test } from "nsh/test";

const until = async (condition: () => boolean, what: string) => {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > 5000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("a split pane attaching mid-run reconciles an ACP turn's pending snapshot with its final merged message", async () => {
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const { createSplitChatController } = await import("./split-chat");

  useBackend(fakeBackend({ pace: 120 }));
  await store.boot();
  await until(() => store.sidecarPhase().name === "ready", "Pi");

  store.setDraft("acp whole");
  await store.send();
  await until(() => store.isRunning() && Boolean(store.currentDaemonId()), "the ACP run");
  const daemonId = store.currentDaemonId()!;

  // Attach after the run has begun. The early thinking/tool blocks arrive only
  // through the bridge's pending `get_messages` snapshot; the final prose and
  // merged `message_end` arrive live afterwards.
  const split = createSplitChatController({ kind: "chat", ref: `daemon:${daemonId}`, daemonId });
  await until(() => split.rows().some((row) => row.kind === "thinking") && split.rows().some((row) => row.kind === "tool"), "the split's pending snapshot");
  expect(split.running()).toBe(true);
  await until(() => split.rows().some((row) => row.kind === "text" && row.final), "the split's final answer");

  const rows = split.rows();
  expect(rows.map((row) => row.kind)).toEqual(["user", "thinking", "tool", "tool", "text"]);
  expect(rows.filter((row) => row.kind === "tool")).toMatchObject([
    { id: "acp_1", status: "done" },
    { id: "acp_2", status: "done" },
  ]);
  expect(rows.at(-1)).toMatchObject({ kind: "text", streaming: false, final: true });
  expect(rows.some((row) => row.kind === "tool" && row.status === "error")).toBe(false);
  split.dispose();
});

test("a coding pane keeps a repeated send staged while its initial history loads", async () => {
  const { fakeBackend } = await import("../dev/fake-pi");
  const { useBackend } = await import("./backend");
  const store = await import("./app");
  const { createSplitChatController } = await import("./split-chat");
  useBackend(fakeBackend({ history: [{ role: "user", content: "继续", timestamp: 1 }], runDelay: 500 }));
  await store.boot();
  const daemonId = store.currentDaemonId()!;
  const split = createSplitChatController({ kind: "chat", ref: `daemon:${daemonId}`, daemonId });
  try {
    split.setDraft("继续");
    const sent = split.send();
    const id = split.stagedUser()!.id;
    await until(() => !split.loading(), "split history");
    const copies = split.rows().filter((row) => row.kind === "user" && row.text === "继续");
    expect(copies).toHaveLength(2);
    expect(copies[1].id).toBe(id);
    await sent;
  } finally {
    split.dispose();
  }
});
