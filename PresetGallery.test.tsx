import { expect, open, test } from "nsh/test";

// Phase 1's preset gallery: exactly the two ready high-agency presets, the
// same-layer custom/import paths, dependency downgrade copy, and adoption.
//
//   nsh test PresetGallery.test.tsx

const launch = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", ...storage },
  });

async function openGallery(app: any) {
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:preset-gallery");
}

test("the gallery exposes exactly the four ready presets and the same-layer custom/import paths", async () => {
  const app = await launch();
  await openGallery(app);
  await app.waitFor("id:preset-card-repo-auditor");
  await app.waitFor("id:preset-card-github-steward");
  expect(app.texts()).toContain("Unknown-Unknown Hunter");
  expect(app.texts()).toContain("GitHub Steward");
  expect(app.texts()).toContain("Tech & Market Radar");
  expect(app.texts()).toContain("Docs & Notes Steward");
  expect(app.texts()).toContain("WeChat Companion");
  await app.waitFor("id:preset-card-tech-radar");
  await app.waitFor("id:preset-card-docs-notes");
  await app.waitFor("id:preset-card-wechat-companion");

  await app.press("id:preset-card-github-steward");
  await app.waitFor("id:preset-github-repo-input");
  await app.press("id:preset-adopt-back");
  await app.waitFor("id:preset-create-custom");
  await app.press("id:preset-create-custom");
  await app.waitFor("id:persona-create-form");
  await app.waitFor("id:persona-form-back-gallery");
  await app.press("id:persona-form-back-gallery");
  await app.waitFor("id:preset-gallery");
  await app.press("id:preset-create-custom");
  await app.waitFor("id:persona-create-form");
  await app.press("id:persona-create-cancel");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);

  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:preset-gallery");
  await app.press("id:preset-open-import");
  await app.waitFor("id:persona-import-form");
  await app.waitFor("id:persona-import-back-gallery");
  await app.press("id:persona-import-back-gallery");
  await app.waitFor("id:preset-gallery");
});

test("missing gh renders as a gentle public-feed downgrade, not a hard failure", async () => {
  const app = await launch({
    "harness.presetProbe": JSON.stringify({ gh: { installed: false, authenticated: false }, git: { installed: true, isRepository: true, repo: "blueberrycongee/pipi" } }),
  });
  await openGallery(app);
  await app.press("id:preset-card-github-steward");
  await app.waitFor("id:preset-github-repo-input");
  await app.waitUntil(() => app.texts().some((text) => text.includes("gh was not found") && text.includes("public release monitoring")), { timeout: 5000 });
  await app.waitFor("text:Watch repository releases");
  expect(app.count("text:Watch failed CI runs")).toBe(0);
  expect(app.enabled("id:preset-adopt-submit")).toBe(true);
});

test("adopting repo-auditor creates the persona once and lands in its conversation", async () => {
  const app = await launch();
  await openGallery(app);
  await app.press("id:preset-card-repo-auditor");
  await app.waitFor("id:preset-trigger-workspace-change-watch");
  await app.press("id:preset-adopt-submit");
  await app.waitUntil(() => app.count("id:preset-gallery") === 0, { timeout: 8000 });
  await app.waitFor("text:Bug Hunter");
  expect(app.texts().filter((text) => text === "Bug Hunter").length).toBeGreaterThan(0);

  // A second adoption is still ASCII-slugged by the daemon/fake rather than reusing Pip.
  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:preset-gallery");
  await app.press("id:preset-card-repo-auditor");
  await app.waitFor("id:preset-adopt-submit");
  await app.press("id:preset-adopt-submit");
  await app.waitUntil(() => app.count("id:preset-adopt-card") === 0, { timeout: 8000 });
  await app.waitUntil(() => app.texts().filter((text) => text === "Bug Hunter").length >= 2, { timeout: 5000 });
});

test("tech-radar needs no workspace, exposes topic packs and custom RSS, and adopts zero-dependency", async () => {
  const app = await launch();
  await openGallery(app);
  await app.press("id:preset-card-tech-radar");
  await app.waitFor("id:preset-topic-ai-engineering");
  await app.waitFor("id:preset-topic-github-releases");
  await app.waitFor("id:preset-topic-security-infra");
  await app.waitFor("id:preset-custom-rss-input");
  expect(app.count("id:preset-workspace-input")).toBe(0);
  expect(app.enabled("id:preset-adopt-submit")).toBe(true);

  // Topic selection is transparent: removing one pack removes its starter automation row.
  await app.waitFor("id:preset-trigger-radar-github-releases-watch");
  await app.press("id:preset-topic-github-releases");
  await app.waitUntil(() => app.count("id:preset-trigger-radar-github-releases-watch") === 0);
  expect(app.count("id:preset-trigger-radar-custom-feed-watch")).toBe(0);
  await app.type("id:preset-custom-rss-input", "https://example.com/feed.xml");
  await app.waitFor("id:preset-trigger-radar-custom-feed-watch");

  await app.press("id:preset-adopt-submit");
  await app.waitUntil(() => app.count("id:preset-adopt-card") === 0, { timeout: 8000 });
  await app.waitFor("text:Tech Radar");
});

test("docs-notes defaults to pipi's docs folder and adopts without choosing a workspace", async () => {
  const app = await launch();
  await openGallery(app);
  await app.press("id:preset-card-docs-notes");
  await app.waitFor("id:preset-docs-folder-input");
  expect(app.count("id:preset-workspace-input")).toBe(0);
  expect((await app.value("id:preset-docs-folder-input"))?.length).toBeGreaterThan(0);
  await app.waitFor("id:preset-trigger-docs-change-watch");
  expect(app.enabled("id:preset-adopt-submit")).toBe(true);
  await app.press("id:preset-adopt-submit");
  await app.waitUntil(() => app.count("id:preset-adopt-card") === 0, { timeout: 8000 });
  await app.waitFor("text:Notes");
});

test("github-steward accepts a pasted GitHub URL with no local workspace and sends localized trigger titles", async () => {
  const app = await launch({
    "harness.presetProbe": JSON.stringify({
      git: { installed: true, isRepository: false },
      gh: { installed: true, authenticated: true, account: "octocat" },
    }),
  });
  await openGallery(app);
  await app.press("id:preset-card-github-steward");
  await app.waitFor("id:preset-workspace-input");
  await app.wait(400);
  await app.clear("id:preset-workspace-input");
  await app.clear("id:preset-github-repo-input");
  expect(await app.value("id:preset-workspace-input")).toBe("");
  expect(await app.value("id:preset-github-repo-input")).toBe("");
  await app.waitUntil(() => app.enabled("id:preset-adopt-submit") === false);
  await app.type("id:preset-github-repo-input", "https://github.com/blueberrycongee/pipi.git");
  await app.waitUntil(() => app.enabled("id:preset-adopt-submit") === true);
  await app.press("id:preset-adopt-submit");
  await app.waitUntil(() => app.count("id:preset-adopt-card") === 0, { timeout: 8000 });
  const adoptions = JSON.parse(app.storage()["harness.presetAdoptions"] ?? "[]");
  expect(adoptions.length).toBe(1);
  expect(adoptions[0].config.workspace).toBeUndefined();
  expect(adoptions[0].config.githubRepo).toBe("blueberrycongee/pipi");
  expect(adoptions[0].triggerTitles["failed-ci-watch"]).toBe("Watch failed CI runs");
});

test("Escape steps out of preset confirmation before it closes the create layer", async () => {
  const app = await launch();
  await openGallery(app);
  await app.press("id:preset-card-github-steward");
  await app.waitFor("id:preset-adopt-card");
  await app.keyboard.press("escape");
  await app.waitFor("id:preset-gallery");
  expect(app.count("id:preset-adopt-card")).toBe(0);
  expect(app.count("id:persona-create-layer")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-create-layer") === 0, { timeout: 5000 });
});

test("narrow windows constrain the gallery and the long adoption body stays inside a bounded scroller", async () => {
  const app = await open("./Harness.tsx", {
    width: 520,
    height: 620,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:preset-gallery");
  const gallery = app.layout("id:preset-gallery")!;
  expect(gallery.x).toBeGreaterThanOrEqual(0);
  expect(gallery.width).toBeLessThanOrEqual(520);
  await app.press("id:preset-card-tech-radar");
  await app.waitFor("id:preset-adopt-scroll");
  const card = app.layout("id:preset-adopt-card")!;
  expect(card.x).toBeGreaterThanOrEqual(0);
  expect(card.width).toBeLessThanOrEqual(520);
  expect(card.height).toBeLessThanOrEqual(572);
});

test("a failed preset kickoff send surfaces a warning instead of disappearing silently", async () => {
  const app = await launch({ "harness.presetKickoffFail": "1" });
  await openGallery(app);
  await app.press("id:preset-card-tech-radar");
  await app.waitFor("id:preset-adopt-submit");
  await app.press("id:preset-adopt-submit");
  await app.waitFor("text:The preset was adopted, but its first run could not start.", { timeout: 8000 });
});
