// Desktop Mobile Beta is fail-closed: a legacy enabled remote-access preference
// starts nothing while locked, the hidden About unlock is passcode-checked, and
// closing the gate immediately hides Devices and ends the remote host.
//
//   nsh test MobileBetaGate.test.tsx
import { open, test } from "nsh/test";

const desktop = () =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    colorScheme: "light",
    storage: {
      "harness.scenario": "history",
      "harness.dataDir": `/tmp/pipi-mobile-beta-gate-data-${Date.now()}`,
      // A pre-beta user could have this left enabled; it still must not start.
      "pipi.remote-access.v1": JSON.stringify({ enabled: true }),
    },
  });

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

test("default desktop has zero mobile exposure; passcode unlocks and hot-close stops remote access", async () => {
  const app = await desktop();
  await app.waitFor("text:Here is the plan.");
  await app.wait(300);
  expect(Number(app.storage()["harness.remoteHostStarts"] ?? "0") === 0, "locked legacy prefs must not start remote-host");

  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-about");
  expect(app.count("id:settings-nav-devices") === 0, "Devices nav is hidden while locked");
  expect(!app.texts().includes("Remote access"), "remote access copy has zero exposure while locked");

  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-version");
  for (let i = 0; i < 5; i++) await app.press("id:about-version");
  await app.waitFor("id:mobile-beta-panel");

  await app.type("label:Mobile Beta passcode", "wrong-passcode");
  await app.press("id:mobile-beta-unlock");
  await app.waitFor("id:mobile-beta-error");
  expect(app.count("id:settings-nav-devices") === 0, "a wrong passcode must not unlock Devices");
  expect(Number(app.storage()["harness.remoteHostStarts"] ?? "0") === 0, "a wrong passcode must not start remote-host");

  await app.clear("label:Mobile Beta passcode");
  await app.type("label:Mobile Beta passcode", "pipi-mobile");
  await app.press("id:mobile-beta-unlock");
  await app.waitFor("id:settings-nav-devices");
  await app.waitUntil(() => Number(app.storage()["harness.remoteHostStarts"] ?? "0") === 1, { timeout: 5_000 });

  await app.press("id:settings-nav-devices");
  await app.waitFor("text:Remote access");
  await app.press("id:settings-nav-about");
  await app.waitFor("id:mobile-beta-panel");
  await app.press("label:Mobile Beta");
  await app.waitUntil(() => app.count("id:settings-nav-devices") === 0, { timeout: 5_000 });
  await app.waitUntil(() => Number(app.storage()["harness.remoteHostEnds"] ?? "0") >= 1, { timeout: 5_000 });
  expect(!app.texts().includes("Pair a phone"), "hot-close removes the pairing surface");
});
