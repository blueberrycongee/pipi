import { open, test } from "nsh/test";

// macOS visual acceptance for the first-run guide:
//
//   nsh test OnboardingLook.test.tsx --target macos

for (const colorScheme of ["light", "dark"] as const) {
  test(`onboarding visual steps ${colorScheme}`, async () => {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      colorScheme,
      storage: {
        "harness.scenario": "welcome",
        "harness.onboarding": "true",
      },
    });

    await app.waitFor("id:onboarding-root");
    await app.waitFor("id:onboarding-greeting");
    // Let the one waking beat finish: the still frame should show Pip awake, not its first asleep pose.
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await app.screenshot(`.nsh/shots/onboarding-step0-${colorScheme}.png`);

    await app.press("id:onboarding-continue");
    await app.waitFor("text:Make pipi yours");
    await app.screenshot(`.nsh/shots/onboarding-step1-${colorScheme}.png`);

    await app.press("id:onboarding-backdrop-jelly");
    await new Promise((resolve) => setTimeout(resolve, 500));
    await app.screenshot(`.nsh/shots/onboarding-step1-jellyfish-${colorScheme}.png`);
    await app.press("id:onboarding-backdrop-clean");

    await app.press("id:onboarding-continue");
    await app.waitFor("text:Your coding agents");
    await app.screenshot(`.nsh/shots/onboarding-step2-${colorScheme}.png`);

    await app.press("id:onboarding-continue");
    await app.waitFor("text:Meet your personal agent");
    await app.screenshot(`.nsh/shots/onboarding-step3-${colorScheme}.png`);
  }, 120000);
}
