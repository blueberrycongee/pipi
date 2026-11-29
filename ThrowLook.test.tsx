// The Throw + Morph send flight, frame by frame, for review: the clone lifts
// out of the composer with its elastic liquid stretch, the blue capsule wraps
// the words, the tail fades in, and the handoff lands without a ghost.
//
//   nsh test ThrowLook.test.tsx --target macos   # writes .nsh/shots/throw-*.png
import { open, test } from "nsh/test";

const LONG_HISTORY = Array.from({ length: 14 }, (_, i) => [
  { role: "user", content: `Past message ${i + 1}: checking how the thread rests at the bottom.`, timestamp: i * 10 + 1 },
  { role: "assistant", content: [{ type: "text", text: `Reply ${i + 1}: everything is lined up cleanly and ready for the next step.` }], provider: "test", model: "test", timestamp: i * 10 + 2, stopReason: "stop" },
]).flat();

test("films a Pip send: elastic takeoff, wrap, flight and handoff", async () => {
  for (const colorScheme of ["light", "dark"] as const) {
    // Real-time film: the harness schedules the send on a wall-clock timer and
    // the loop is already shooting when it fires — small window, fast frames,
    // a burst of two so the airborne window stretches past half a second.
    const SEND = 4200;
    const app = await open("./Harness.tsx", {
      width: 960,
      height: 680,
      platform: "macos",
      locale: "en-US",
      colorScheme,
      storage: {
        "harness.scenario": "history",
        "harness.history": JSON.stringify(LONG_HISTORY),
        "harness.pace": "400",
        "harness.reply": "Caught the whole flight — it read smoothly the whole way.",
        "harness.then": `${SEND}:send:throw this one up there;${SEND + 170}:send:and a second right behind it`,
      },
    });
    await app.press("id:sidebar-pip");
    await app.waitFor("text:Reply 14: everything is lined up cleanly and ready for the next step.");
    for (let i = 0; i < 34; i++) {
      await app.screenshot(`.nsh/shots/throw-${colorScheme}-${String(i).padStart(2, "0")}.png`);
    }
    await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
    await app.wait(300);
    await app.screenshot(`.nsh/shots/throw-${colorScheme}-landed.png`);
  }
}, 240000);
