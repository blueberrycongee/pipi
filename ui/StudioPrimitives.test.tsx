// Studio primitives render headlessly in both appearances, yield to wallpaper,
// and keep their interaction surface small enough to audit in one pass.
//
//   nsh test ui/StudioPrimitives.test.tsx
import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";

const uiDir = decodeURIComponent(import.meta.url.replace(/^asset:/, "").replace(/\/[^/]+$/, ""));
const root = uiDir.replace(/\/ui$/, "");
const stagePath = `${root}/.nsh/StudioPrimitivesStage.tsx`;

const stage = `import { mount, signal, Text, View } from "nsh";
import { EmptyMark } from "../ui/EmptyMark";
import { InkTag } from "../ui/InkTag";
import { StudioMat } from "../ui/StudioMat";
import { loadPrefs } from "../store/prefs";

const presses = signal(0);

void loadPrefs().then(() => mount(() => (
  <View class="flex-1 bg-background">
    <View class="absolute left-4 top-4" style={{ width: 160, height: 100 }}>
      <StudioMat testID="studio-mat-dots" />
    </View>
    <View class="absolute right-4 top-4" style={{ width: 160, height: 100 }}>
      <StudioMat testID="studio-mat-radial" radialFade dense />
    </View>
    <View class="absolute bottom-4 left-4 flex-row items-center gap-3">
      <InkTag testID="ink-tag-static" label="STATIC" />
      <InkTag testID="ink-tag-press" label="PRESS" onPress={() => presses.update((n) => n + 1)} />
      <EmptyMark testID="empty-mark-memory" kind="memory" />
      <EmptyMark testID="empty-mark-automation" kind="automation" />
      <EmptyMark testID="empty-mark-search" kind="search" />
      <EmptyMark testID="empty-mark-archive" kind="archive" />
      <Text testID="ink-tag-press-count">{\`presses:\${presses()}\`}</Text>
    </View>
  </View>
)));
`;

async function writeStage() {
  await fs.mkdir(`${root}/.nsh`, { recursive: true });
  await fs.writeFile(stagePath, stage);
}

afterAll(async () => {
  await fs.unlink(stagePath).catch(() => undefined);
});

const stillWallpaper = {
  path: "/wallpapers/still.png",
  name: "still.png",
  width: 1600,
  height: 1000,
  adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
  kind: "image",
};

async function launch(colorScheme: "light" | "dark", withWallpaper = false) {
  await writeStage();
  return open("../.nsh/StudioPrimitivesStage.tsx", {
    width: 480,
    height: 320,
    platform: "macos",
    locale: "en-US",
    colorScheme,
    storage: {
      "pipi.prefs.v1": JSON.stringify({ wallpaper: withWallpaper ? stillWallpaper : null }),
    },
  });
}

const marks = ["memory", "automation", "search", "archive"] as const;

test("StudioMat modes, InkTag states, and all EmptyMark variants render in light and dark appearances", async () => {
  for (const colorScheme of ["light", "dark"] as const) {
    const app = await launch(colorScheme);
    await app.waitFor("id:studio-mat-dots");
    expect(app.count("id:studio-mat-dots")).toBe(1);
    expect(app.count("id:studio-mat-radial")).toBe(1);
    expect(app.count("id:ink-tag-static")).toBe(1);
    expect(app.count("id:ink-tag-press")).toBe(1);
    for (const mark of marks) expect(app.count(`id:empty-mark-${mark}`)).toBe(1);
  }
});

test("StudioMat yields automatically whenever wallpaper is active while the other primitives remain", async () => {
  const app = await launch("light", true);
  await app.waitUntil(() => app.count("id:studio-mat-dots") === 0 && app.count("id:studio-mat-radial") === 0);
  expect(app.count("id:ink-tag-static")).toBe(1);
  for (const mark of marks) expect(app.count(`id:empty-mark-${mark}`)).toBe(1);
});

test("an interactive InkTag invokes its press callback", async () => {
  const app = await launch("light");
  await app.waitFor("id:ink-tag-press");
  await app.press("id:ink-tag-press");
  await app.waitUntil(() => app.texts().includes("presses:1"));
});

test("the primitive sources stay static, mascot-independent, and free of corner ornamentation", async () => {
  const [mat, tag, mark] = await Promise.all([
    fs.readFile(`${root}/ui/StudioMat.tsx`, "utf8"),
    fs.readFile(`${root}/ui/InkTag.tsx`, "utf8"),
    fs.readFile(`${root}/ui/EmptyMark.tsx`, "utf8"),
  ]);
  for (const source of [mat, tag, mark]) {
    expect(source).not.toMatch(/Animated|createAnimatedValue|setInterval|setTimeout/);
    expect(source).not.toMatch(/from\s+["\'].*mascot|Pip\.tsx/);
    expect(source).not.toMatch(/[┌┐└┘]/);
    expect(source).not.toMatch(/\b(?:tr|tf|tp)\(/);
  }
  expect(mat).toContain("0.04");
  expect(mat).toContain("0.05");
  expect(mat).toContain("wallpaper");
  expect(tag).toContain("h-[22px]");
  expect(tag).toContain("active:translate-x-px");
  expect(mark).toContain("pi-yellow");
  expect(mark).toContain("pi-blue");
  expect(mark).toContain("pi-coral");
});
