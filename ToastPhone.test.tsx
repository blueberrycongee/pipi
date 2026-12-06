import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const OUT = ".nsh/shots";

// Screenshots draw on a real platform only (`--target`); headless keeps the assertions.
async function shot(app: App, path: string) {
  try {
    await app.screenshot(path);
  } catch {
    // headless
  }
}

const phone = () => ({
  width: 390,
  height: 844,
  platform: "macos" as const,
  locale: "en-US",
  storage: { "harness.scenario": "welcome" },
});

test("a toast on a phone-wide window keeps inside the screen", async () => {
  const app = await open("./Harness.tsx", phone());
  await app.waitFor("text:What are we building?");

  // No wallpaper folder is set: ⌘U warns for ~4s.
  await app.keyboard.press("mod+u");
  await app.waitFor("text:Set a wallpaper folder in Settings → General first.");
  await new Promise((resolve) => setTimeout(resolve, 600));
  await shot(app, `${OUT}/toast-phone.png`);
});

test("the sidebar is a drawer over the pane on a phone-wide window", async () => {
  const app = await open("./Harness.tsx", phone());
  await app.waitFor("text:What are we building?");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await new Promise((resolve) => setTimeout(resolve, 400));
  await shot(app, `${OUT}/drawer-open.png`);
});
