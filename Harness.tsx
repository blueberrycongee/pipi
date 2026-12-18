// The app on a scripted Pi (dev/fake-pi.ts): what the headless tests open, and
// a way to see any state without a model provider:
//
//   nsh dev Harness.tsx
//
// The scenario comes from storage (`harness.scenario`), which tests set:
// "welcome" (default), "history", "connect" (no provider), "failed", "slow",
// "multi" (several projects), "multi-slow" (the same, with paced records), and
// "stream" (150ms between records: a run that is still going when a test looks).
// `harness.startDelay` (ms) makes agents start and load sessions as slowly as real CLIs.
// `harness.snapshotDelay` (ms) makes a saved session's file read as slowly as a large one does.
// `harness.workspaceHealth` (JSON) is what the daemon's folder probe reports back.
// `harness.daemonSessions` (JSON records) seeds the daemon's registry; a record's
// `pendingDialogs` are the requests its blocked session replays on attach.
// `harness.distinct` gives each saved session a history of its own, so a switch shows.
// `harness.long` ends each saved session's history on a reply longer than the window, so where it lands shows.
// `harness.cut` opens each saved session's history on turns that got no answer (steered, stopped, failed).
// `harness.then` (`"<ms>:<session file>"`, `"<ms>:<file>@<folder>"`, `"<ms>:new"`, `"<ms>:doc:<path>"`, `"<ms>:tab:<n>"` or
// `"<ms>:closetab:<n>"` — the strip's nth tab shown or closed — `"<ms>:focuspane:split"` the focused pane moved without the keyboard — `;`-separated) changes session on
// its own that long after boot: a test films the change from its first frame, which a
// `press` (it resolves once the app is quiet) hides.
// `harness.dies` (`"<ms>"` or `"<ms>x<count>"`) makes the first agent process (or the first `count`) go away on its
// own that long after it starts, exit code 0 and nothing said: an agent lost at rest.
// `harness.starts` (a count) lets only that many agent processes start: the next one cannot be spawned.
// `harness.remote` chooses the remote access daemon (Settings → Devices): `"request"` has a phone of the account
// ask to be let in as the scripted one starts; `"real"` runs the real `sidecar/remote-host.mjs`, its state under
// the system's temporary directory in the folder `harness.remoteDir` names, so a test can pair a phone with it.
// `harness.titleBarArea` (JSON `{left,right,height}`) supplies the Windows/Linux caption geometry headless desktops do not report.
// `harness.wallpaper` (JSON: `{}`, or `{ "path": "<absolute path>", "width": …, "height": …,
// "kind": "video"|"shader", "preset": "jelly" }`) lays a wallpaper:
// the repository's own picture, or any image on disk — a wallpaper is a file, and a test cannot name one here.
// `harness.pickedImage` / `harness.pickedFolder` / `harness.pickedFile` answer the app's file pickers, for wallpaper and document flows.
// `harness.editors` (JSON `[{ id, name, kind, icon? }]`) are the editors the machine "has"; every file opened outside the
// app is then left in storage at `harness.opened` (JSON `[{ editor, path }]`, `"system"` for the system's handler).
// `harness.discoveredBots` (JSON of `DiscoveredBot[]`) is what the bot scan finds on this "machine";
// `harness.botScanDelay` (ms) makes that scan as slow as a cold disk's; `harness.botImportFailIds`
// (`["hermes:default"]`) makes those bots' imports fail, so a partial import can be checked.
// `harness.dataDir` names the app's data folder (notes are files in its `docs/`): a real one, for the tests that save.
// `harness.files` (JSON `{path: content}`) puts real files on disk before boot: documents and notes a test names.
// `harness.trace` (`"<ms>:<duration>"`) records the transcript's motion once a display frame from that long
// after boot (`ui/motion-trace.ts`) and leaves the samples, as JSON, in storage at `harness.traceOut`;
// `harness.traceFilter` is an optional regex limiting which probes it reads.
// `harness.throwMeasureDelay` (ms) reproduces a real machine's 1–2 frame bubble-layout measurement latency.
// `harness.throwScrollSkew` (pt) skews the first throw slot read's scroll offset, as a real machine's
// `measure()`/scroll-feed phase lag at peak bottom-follow velocity does.
// `harness.triggers` (JSON of a `TriggersSnapshot`, any part) seeds the automations the daemon runs and its event ledger.
// `harness.memories` (JSON memory rows, missing fields filled) seeds the scripted Super Agent memory store.
// `harness.floatingLayers` (JSON: `{ mounts, entrances }`) counts the layers built so far and those that
// mounted already open (`LazyMount`'s first open) and entered from the hidden pose.
// `harness.update` (JSON of FakeOptions.update) has the update checker find a new version: the card, its
// track and its sparkles. `package: true` also offers it as a signed code package — the small
// download the check prefers over the archive.
// `harness.musicPlaying` (`"1"` / `"0"`) gives the machine macOS's music probe, playing or not, for Pip's
// listening companion; `harness.musicInstant` (`"1"`) drops its holds and polls every 50ms, so a shot is
// steady at once. `harness.then`'s `"<ms>:music:on"` / `"<ms>:music:off"` starts or stops the music, and the
// probes read so far are left in storage at `harness.musicProbes`.
import * as fs from "fs/promises";
import { lifecycle, mount, Storage } from "nsh";
import wallpaperPicture from "./assets/brand/dmg-background@2x.png";
import { fakeAcpRegistryHarness, fakeAgentCliUpdatesHarness, fakeAppUpdateHarness, fakeAudioHarness, fakeBackend, fakeDaemonHarness, sampleHistory } from "./dev/fake-pi";
import { _resetAgentCliUpdatesForTests, setAgentCliUpdateTimingForTest } from "./store/agent-updates";
import { setListeningTimingForTest } from "./store/music";
import { activeAppIconAsset, configureAppIconForTest } from "./store/app-icon";
import { setPrefsPersistDebounceForTest } from "./store/prefs";
import { configureNotificationsForTest, type DesktopNotificationPermission } from "./store/notifications";
import { bootEvents, boot, newSession, openDaemonSession, openSession, send, setBootProbeEnabled, setDraft, showSettings, wallpaperPaused, type SettingsSection } from "./store/app";
import { backend as machine, useBackend } from "./store/backend";
import { resetMemoryStoreForTest } from "./store/memory";
import { setMobileBetaUnlockedForTests } from "./store/mobile-beta";
import { loadRemoteAccess } from "./store/remote-access";
import { closeTab, docWatchProbe, openDocTab, openTabs, selectTab, tabId } from "./store/tabs";
import { focusPane, startSplitDrag, workspaceBounds } from "./store/split";
import { beginMeasuredPipReply } from "./views/PipMessageLayers";
import { env } from "./lib/env";
import { _setTitleBarAreaOverrideForTest } from "./lib/layout";
import { glassDuringResize, resizeBurstActive } from "./lib/resize";
import { transcriptMaskMetrics } from "./lib/scroll-mask";
import { GLASS_REGULAR, PAGE_GLASS, SIDEBAR_GLASS } from "./ui/styles";
import { stageCanvasStyle } from "./ui/StageSurface";
import { applicationMenuInstallLog, applicationMenuInstalls, Shell, sidebarGlassProbe } from "./views/Shell";
import { paneVeilReadingGlassProbe, triggerWallpaperInteraction, wallpaperShaderProbe } from "./views/Wallpaper";
import { composerCaretProbe, composerGlassProbe } from "./views/Composer";
import { sidebarMetrics } from "./views/Sidebar";
import { chatResizeMetrics, chatSurfaceParking } from "./views/Chat";
import { personaCapsuleGlassProbe, personaHeaderProbe } from "./views/PersonaHeader";
import { topChromeGlassProbe } from "./views/TopChrome";
import { clearPipReply, pipMessageMenu } from "./store/pip-interactions";
import { docSyncProbe } from "./store/doc-assistant";
import { floatingLayerProbe } from "./ui/Reveal";
import { enterMotionProbe } from "./ui/motion";
import { enableMotionTrace, recordMotion } from "./ui/motion-trace";
import { setSmsThrowMeasureDelayForHarness, setSmsThrowScrollSkewForHarness, smsThrowTelemetry } from "./ui/pip-throw";

setBootProbeEnabled(true);

const harnessTimeline: Record<string, number> = { module: performance.now() };
const wallpaperClickLog: Array<{ before: boolean; after: boolean; lifecycle: string }> = [];
const markHarness = (name: string) => {
  harnessTimeline[name] = performance.now();
};

setInterval(() => {
  void Storage.setItem("harness.timeline", JSON.stringify(harnessTimeline));
  void Storage.setItem("harness.menuInstalls", String(applicationMenuInstalls()));
  void Storage.setItem("harness.composerCaret", JSON.stringify(composerCaretProbe));
  void Storage.setItem("harness.enterMotions", JSON.stringify(enterMotionProbe));
  void Storage.setItem("harness.docWatch", JSON.stringify(docWatchProbe));
  void Storage.setItem("harness.docSync", JSON.stringify(docSyncProbe));
  void Storage.setItem("harness.sidebarMetrics", JSON.stringify(sidebarMetrics));
  void Storage.setItem("harness.floatingLayers", JSON.stringify(floatingLayerProbe));
  void Storage.setItem("harness.personaHeaderProbe", JSON.stringify(personaHeaderProbe));
  void Storage.setItem("harness.menuInstallLog", JSON.stringify(applicationMenuInstallLog));
  void Storage.setItem("harness.bootEvents", JSON.stringify(bootEvents));
}, 50);

const now = Date.now();
const sessions = [
  { path: "/sessions/one.jsonl", id: "1", firstMessage: "Look around and tell me what this project is", messageCount: 5, created: now - 60_000, modified: now - 60_000 },
  { path: "/sessions/two.jsonl", id: "2", name: "Refactor the transcript reducer", firstMessage: "", messageCount: 18, created: now - 4 * 3_600_000, modified: now - 3 * 3_600_000 },
  // One session per engine, so the sidebar's engine line has more than Pi to draw.
  { path: "/sessions/three.jsonl", id: "3", firstMessage: "Why does the build fail on Linux?", messageCount: 9, created: now - 30 * 3_600_000, modified: now - 30 * 3_600_000, agentId: "claude" },
  { path: "/sessions/four.jsonl", id: "4", name: "Release notes for 0.1", firstMessage: "", messageCount: 6, created: now - 9 * 86_400_000, modified: now - 9 * 86_400_000, agentId: "dsh" },
];

const workspaceSessions = {
  "/Users/pip/code/pipi": sessions,
  "/Users/pip/code/nsh": [
    { path: "/sessions/nsh-1.jsonl", id: "n1", name: "Fix QuickJS GC mark phase", firstMessage: "", messageCount: 14, created: now - 15 * 60_000, modified: now - 15 * 60_000 },
    { path: "/sessions/nsh-2.jsonl", id: "n2", firstMessage: "Benchmark native list recycling", messageCount: 7, created: now - 5 * 3_600_000, modified: now - 5 * 3_600_000 },
  ],
  "/Users/pip/code/pi-docs": [],
};

Storage.getItem("harness.scenario").then(async (scenario) => {
  markHarness("scenarioRead");
  const wantsOnboarding = Boolean(await Storage.getItem("harness.onboarding"));
  if (!wantsOnboarding) {
    const stored = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}") as Record<string, unknown>;
    await Storage.setItem("pipi.prefs.v1", JSON.stringify({ ...stored, onboardingCompleted: true }));
  }
  const trace = await Storage.getItem("harness.trace");
  if (trace) enableMotionTrace();
  const titleBarArea = await Storage.getItem("harness.titleBarArea");
  if (titleBarArea) _setTitleBarAreaOverrideForTest(JSON.parse(titleBarArea));
  const prefsDebounceRaw = await Storage.getItem("harness.prefsDebounce");
  setPrefsPersistDebounceForTest(prefsDebounceRaw !== null ? Number(prefsDebounceRaw) : 0);
  const startDelay = Number((await Storage.getItem("harness.startDelay")) ?? 0);
  setSmsThrowMeasureDelayForHarness(Number((await Storage.getItem("harness.throwMeasureDelay")) ?? 0));
  setSmsThrowScrollSkewForHarness(Number((await Storage.getItem("harness.throwScrollSkew")) ?? 0));
  const reply = (await Storage.getItem("harness.reply")) || undefined;
  const distinctHistories = Boolean(await Storage.getItem("harness.distinct"));
  const longHistories = Boolean(await Storage.getItem("harness.long"));
  const cutHistories = Boolean(await Storage.getItem("harness.cut"));
  const [diesAfter, diesTimes] = ((await Storage.getItem("harness.dies")) ?? "").split("x");
  const dies = diesAfter ? { after: Number(diesAfter), times: Number(diesTimes ?? 1) } : undefined;
  const startsAllowed = await Storage.getItem("harness.starts");
  if (scenario === "multi" || scenario === "multi-slow") {
    // Merge over whatever an earlier app in this run persisted: an `existing`
    // check alone lets leftover prefs starve the sidebar of its workspaces.
    const stored = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}") as Record<string, unknown>;
    delete stored.openTabs;
    await Storage.setItem(
      "pipi.prefs.v1",
      JSON.stringify({
        ...stored,
        workspaces: ["/Users/pip/code/pipi", "/Users/pip/code/nsh", "/Users/pip/code/pi-docs"],
        activeWorkspace: "/Users/pip/code/pipi",
        collapsedWorkspaces: [],
        sidebarOpen: true,
      }),
    );
  }
  const wallpaperChoice = await Storage.getItem("harness.wallpaper");
  if (wallpaperChoice) {
    const picture = JSON.parse(wallpaperChoice) as {
      path?: string;
      width?: number;
      height?: number;
      dominantColor?: string;
      kind?: string;
      preset?: string;
    };
    const stored = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}") as Record<string, unknown>;
    const path = picture.path ?? wallpaperPicture.url;
    await Storage.setItem(
      "pipi.prefs.v1",
      JSON.stringify({
        ...stored,
        wallpaper: {
          path,
          name: path.split("/").pop(),
          width: picture.width ?? 1320,
          height: picture.height ?? 840,
          adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
          dominantColor: picture.dominantColor ?? "#7963d9",
          ...(picture.kind ? { kind: picture.kind } : {}),
          ...(picture.preset ? { preset: picture.preset } : {}),
        },
      }),
    );
  }
  const files = JSON.parse((await Storage.getItem("harness.files")) ?? "{}") as Record<string, string>;
  for (const [path, content] of Object.entries(files)) {
    await fs.mkdir(path.split("/").slice(0, -1).join("/"), { recursive: true }).catch(() => undefined);
    await fs.writeFile(path, content).catch(() => undefined);
  }
  if (await Storage.getItem("harness.mobileBeta")) setMobileBetaUnlockedForTests(true);
  const remote = await Storage.getItem("harness.remote");
  const remoteDir = `${(env("TMPDIR") ?? "/tmp").replace(/\/$/, "")}/${(await Storage.getItem("harness.remoteDir")) ?? "pipi-harness-remote"}`;
  const realRemoteHost = machine().startRemoteHost;
  const harnessSessions = JSON.parse((await Storage.getItem("harness.sessions")) ?? "null") as typeof sessions | null;
  const listedSessions = harnessSessions ?? sessions;
  const harnessWorkspaceSessions = JSON.parse((await Storage.getItem("harness.workspaceSessions")) ?? "null") as Record<string, typeof sessions> | null;
  const listedWorkspaceSessions =
    harnessWorkspaceSessions ??
    (scenario === "multi" || scenario === "multi-slow"
      ? { ...workspaceSessions, "/Users/pip/code/pipi": listedSessions }
      : undefined);
  markHarness("beforeFakeBackend");
  const music = await Storage.getItem("harness.musicPlaying");
  if ((await Storage.getItem("harness.musicInstant")) === "1") setListeningTimingForTest({ enterMs: 0, exitMs: 0, activeMs: 50, steadyMs: 50 });
  if (music !== null) setInterval(() => void Storage.setItem("harness.musicProbes", String(fakeAudioHarness.probes)), 20);
  if ((await Storage.getItem("harness.acpRegistryCalls")) === "1") {
    setInterval(() => void Storage.setItem("harness.acpRegistryCallsCount", String(fakeAcpRegistryHarness.calls)), 20);
  }
  const harnessCliUpdatesRaw = await Storage.getItem("harness.agentCliUpdates");
  const harnessCliUpdates = harnessCliUpdatesRaw ? JSON.parse(harnessCliUpdatesRaw) : undefined;
  const harnessCliUpgradeFailIds = JSON.parse((await Storage.getItem("harness.agentCliUpgradeFailIds")) ?? "null") ?? undefined;
  const harnessCliUpgradeDelay = Number((await Storage.getItem("harness.agentCliUpgradeDelay")) ?? 0) || undefined;
  _resetAgentCliUpdatesForTests();
  if (harnessCliUpdates !== undefined) {
    const bootDelay = Number((await Storage.getItem("harness.agentCliUpdateDelay")) ?? 40);
    setAgentCliUpdateTimingForTest({ bootDelayMs: bootDelay, wakeIntervalMs: 3_600_000 });
    setInterval(
      () => void Storage.setItem("harness.agentCliUpdatesStats", JSON.stringify(fakeAgentCliUpdatesHarness)),
      20,
    );
  }
  const harnessUpdateRaw = await Storage.getItem("harness.update");
  const harnessUpdate = harnessUpdateRaw ? JSON.parse(harnessUpdateRaw) : undefined;
  if (harnessUpdate !== undefined) {
    setInterval(
      () => void Storage.setItem("harness.updateStats", JSON.stringify(fakeAppUpdateHarness)),
      20,
    );
  }
  const presetAdoptions: unknown[] = [];
  resetMemoryStoreForTest();
  const scriptedBackend = fakeBackend({
      accessRequest: remote === "request",
      noModels: scenario === "connect",
      failStart: scenario === "failed",
      history: scenario === "history" ? (JSON.parse((await Storage.getItem("harness.history")) ?? "null") ?? sampleHistory()) : [],
      sessions: scenario === "connect" || scenario === "failed" ? [] : listedSessions,
      workspaceSessions: listedWorkspaceSessions,
      daemonSessions: JSON.parse((await Storage.getItem("harness.daemonSessions")) ?? "null") ?? undefined,
      workspaceHealth: JSON.parse((await Storage.getItem("harness.workspaceHealth")) ?? "null") ?? undefined,
      unannouncedDaemonSessions: JSON.parse((await Storage.getItem("harness.unannouncedDaemonSessions")) ?? "null") ?? undefined,
      legacyPersonaDaemon: Boolean(await Storage.getItem("harness.legacyPersonaDaemon")),
      shutdownNowFailCount: Number((await Storage.getItem("harness.shutdownNowFailCount")) ?? 0) || undefined,
      shutdownNowDelay: Number((await Storage.getItem("harness.shutdownNowDelay")) ?? 0) || undefined,
      noDaemon: Boolean(await Storage.getItem("harness.noDaemon")),
      triggers: JSON.parse((await Storage.getItem("harness.triggers")) ?? "null") ?? undefined,
      memories: JSON.parse((await Storage.getItem("harness.memories")) ?? "null") ?? undefined,
      pickedFolder: (await Storage.getItem("harness.pickedFolder")) ?? "/Users/pip/code/new-app",
      pickedImage: (await Storage.getItem("harness.pickedImage")) ?? undefined,
      pickedFile: (await Storage.getItem("harness.pickedFile")) ?? undefined,
      editors: JSON.parse((await Storage.getItem("harness.editors")) ?? "null") ?? undefined,
      discoveredBots: JSON.parse((await Storage.getItem("harness.discoveredBots")) ?? "null") ?? undefined,
      acpRegistry: JSON.parse((await Storage.getItem("harness.acpRegistry")) ?? "null") ?? undefined,
      agentCliUpdates: harnessCliUpdates,
      agentCliUpgradeFailIds: harnessCliUpgradeFailIds,
      agentCliUpgradeDelay: harnessCliUpgradeDelay,
      botScanDelay: Number((await Storage.getItem("harness.botScanDelay")) ?? 0) || undefined,
      botImportFailIds: JSON.parse((await Storage.getItem("harness.botImportFailIds")) ?? "null") ?? undefined,
      presetProbe: JSON.parse((await Storage.getItem("harness.presetProbe")) ?? "null") ?? undefined,
      presetAdoptFailIds: JSON.parse((await Storage.getItem("harness.presetAdoptFailIds")) ?? "null") ?? undefined,
      presetKickoffFail: Boolean(await Storage.getItem("harness.presetKickoffFail")),
      onPresetAdopt: (input) => {
        presetAdoptions.push(input);
        void Storage.setItem("harness.presetAdoptions", JSON.stringify(presetAdoptions));
      },
      onOpened: (opens) => void Storage.setItem("harness.opened", JSON.stringify(opens)),
      pickedSaveFile: (await Storage.getItem("harness.pickedSaveFile")) ?? undefined,
      dataDir: (await Storage.getItem("harness.dataDir")) ?? undefined,
      pace: Number((await Storage.getItem("harness.pace")) ?? (scenario === "slow" ? 400 : scenario === "stream" || scenario === "multi-slow" ? 150 : 0)),
      startDelay,
      snapshotDelay: Number((await Storage.getItem("harness.snapshotDelay")) ?? 0) || undefined,
      runDelay: Number((await Storage.getItem("harness.runDelay")) ?? 0) || undefined,
      deliveryEchoImages: Number((await Storage.getItem("harness.deliveryEchoImages")) ?? 0) || undefined,
      distinctHistories,
      longHistories,
      cutHistories,
      reply,
      historyWatermark: Boolean(await Storage.getItem("harness.watermark")),
      tailTurns: Number((await Storage.getItem("harness.tailTurns")) ?? 0) || undefined,
      dies,
      starts: startsAllowed ? Number(startsAllowed) : undefined,
      availableAgentIds: JSON.parse((await Storage.getItem("harness.agents")) ?? "null") ?? undefined,
      probeDelay: Number((await Storage.getItem("harness.probeDelay")) ?? 0) || undefined,
      catalogs: JSON.parse((await Storage.getItem("harness.catalogs")) ?? "null") ?? undefined,
      groups: JSON.parse((await Storage.getItem("harness.groups")) ?? "null") ?? undefined,
      prewarmCatalogs: JSON.parse((await Storage.getItem("harness.prewarmCatalogs")) ?? "null") ?? undefined,
      update: harnessUpdate,
      musicPlaying: music === null ? undefined : music === "1",
      usageLegacy: (await Storage.getItem("harness.usageLegacy")) === "1",
  });
  markHarness("fakeBackendCreated");
  void Storage.setItem("harness.remoteHostStarts", "0");
  void Storage.setItem("harness.remoteHostEnds", "0");
  const countingBackend = {
    ...scriptedBackend,
    startRemoteHost: scriptedBackend.startRemoteHost
      ? async (config: Parameters<NonNullable<typeof scriptedBackend.startRemoteHost>>[0]) => {
          const starts = Number((await Storage.getItem("harness.remoteHostStarts")) ?? "0") + 1;
          void Storage.setItem("harness.remoteHostStarts", String(starts));
          const host = await scriptedBackend.startRemoteHost!(config);
          const end = host.end.bind(host);
          host.end = () => {
            void Storage.getItem("harness.remoteHostEnds").then((raw) => Storage.setItem("harness.remoteHostEnds", String(Number(raw ?? "0") + 1)));
            return end();
          };
          return host;
        }
      : undefined,
  };
  useBackend(remote === "real" && realRemoteHost ? { ...countingBackend, startRemoteHost: () => realRemoteHost({ dataDir: remoteDir }) } : countingBackend);
  markHarness("backendInstalled");
  // Tests that ask for it read the exact wire prompts through storage: one object
  // per `prompt` command, across every daemon-owned fake process.
  if (await Storage.getItem("harness.promptLog")) {
    setInterval(() => {
      const prompts = scriptedBackend.sent.filter((command) => command.type === "prompt").map((command) => command.message);
      void Storage.setItem("harness.prompts", JSON.stringify(prompts));
    }, 20);
  }
  // The wire commands every fake process received: a warm switch that hit the
  // watermark must show no new history read.
  if (await Storage.getItem("harness.commandLog")) {
    setInterval(() => {
      void Storage.setItem("harness.commands", JSON.stringify(scriptedBackend.sent.map((command) => command.type)));
    }, 20);
  }
  if (await Storage.getItem("harness.throwTelemetryLive")) {
    setInterval(() => {
      void Storage.setItem("harness.throwTelemetry", JSON.stringify(smsThrowTelemetry()));
    }, 20);
  }
  if (await Storage.getItem("harness.resizeDebug")) {
    let burstTopGlassCount = 0;
    setInterval(() => {
      const burst = resizeBurstActive();
      const glassRegular = glassDuringResize(GLASS_REGULAR);
      const backdropOnly = glassDuringResize(PAGE_GLASS);
      const sidebarBlur = glassDuringResize(SIDEBAR_GLASS);
      const stageCanvas = stageCanvasStyle();
      const glassSnapshot = {
        burst,
        topChrome: { ...topChromeGlassProbe },
        personaCapsule: { ...personaCapsuleGlassProbe },
        sidebar: { ...sidebarGlassProbe },
        composer: { ...composerGlassProbe },
        paneVeilReading: { ...paneVeilReadingGlassProbe },
        glassRegular: { glassEffect: glassRegular?.glassEffect ?? "", backdropFilter: glassRegular?.backdropFilter ?? "" },
        backdropOnly: { glassEffect: backdropOnly?.glassEffect ?? "", backdropFilter: backdropOnly?.backdropFilter ?? "" },
        sidebarBlur: { glassEffect: sidebarBlur?.glassEffect ?? "", backdropFilter: sidebarBlur?.backdropFilter ?? "" },
        stageCanvas: { glassEffect: stageCanvas?.glassEffect ?? "", backdropFilter: stageCanvas?.backdropFilter ?? "" },
      };
      void Storage.setItem("harness.surfaceParking", JSON.stringify(Object.fromEntries(chatSurfaceParking)));
      void Storage.setItem("harness.topGlass", JSON.stringify(glassSnapshot));
      if (burst) {
        burstTopGlassCount += 1;
        void Storage.setItem("harness.topGlassDuringBurst", JSON.stringify({ ...glassSnapshot, count: burstTopGlassCount }));
      }
      void Storage.setItem("harness.resizeBurst", burst ? "1" : "");
      void Storage.setItem("harness.transcriptMaskBuilds", String(transcriptMaskMetrics.builds));
      void Storage.setItem("harness.chatResizeMetrics", JSON.stringify(chatResizeMetrics));
    }, 20);
  }
  if (await Storage.getItem("harness.wallpaperDebug")) {
    setInterval(() => {
      void Storage.setItem("harness.wallpaperShader", JSON.stringify(wallpaperShaderProbe));
    }, 20);
  }
  const harnessNotificationPermission = (await Storage.getItem("harness.notifications")) as DesktopNotificationPermission | null;
  if (harnessNotificationPermission) {
    const state = {
      permission: harnessNotificationPermission,
      requestOutcome: ((await Storage.getItem("harness.notificationsRequest")) || "granted") as DesktopNotificationPermission,
      permissionCalls: 0,
      requestCalls: 0,
      shown: [] as Array<{ id: string; title: string; body: string }>,
      closed: [] as string[],
    };
    const record = () =>
      void Storage.setItem(
        "harness.notificationState",
        JSON.stringify({
          permission: state.permission,
          permissionCalls: state.permissionCalls,
          requestCalls: state.requestCalls,
          shown: state.shown,
          closed: state.closed,
        }),
      );
    configureNotificationsForTest({
      permission: state.permission,
      desktop: true,
      native: {
        async permission() {
          state.permissionCalls++;
          record();
          return state.permission;
        },
        async requestPermission() {
          state.requestCalls++;
          state.permission = state.requestOutcome;
          record();
          return state.permission;
        },
        async show(options) {
          state.shown.push({ id: options.id, title: options.title, body: options.body });
          record();
          return true;
        },
        async close(id) {
          state.closed.push(id);
          record();
        },
        on: () => () => undefined,
      },
    });
    record();
  }
  if ((await Storage.getItem("harness.appIconMock")) === "1") {
    const iconState = {
      setCalls: 0,
      resetCalls: 0,
      lastByteLength: 0,
      lastPngHeader: false,
      activeAssetUrl: activeAppIconAsset().url,
    };
    const recordIcon = () => {
      iconState.activeAssetUrl = activeAppIconAsset().url;
      void Storage.setItem("harness.appIconState", JSON.stringify(iconState));
    };
    configureAppIconForTest({
      adapter: {
        isAppIconSupported: () => true,
        setAppIcon(pngBytes) {
          iconState.setCalls++;
          iconState.lastByteLength = pngBytes.byteLength;
          iconState.lastPngHeader =
            pngBytes.byteLength >= 8 &&
            pngBytes[0] === 0x89 &&
            pngBytes[1] === 0x50 &&
            pngBytes[2] === 0x4e &&
            pngBytes[3] === 0x47;
          recordIcon();
          return true;
        },
        resetAppIcon() {
          iconState.resetCalls++;
          recordIcon();
          return true;
        },
      },
    });
    setInterval(recordIcon, 25);
    recordIcon();
  }
  markHarness("beforeBoot");
  void boot().then(loadRemoteAccess);
  markHarness("bootCalled");
  if (trace) {
    const [at, ms] = trace.split(":").map(Number);
    const traceFilter = await Storage.getItem("harness.traceFilter");
    const filter = traceFilter ? new RegExp(traceFilter) : undefined;
    setTimeout(
      () =>
        void recordMotion(ms, filter).then((samples) => {
          void Storage.setItem("harness.traceOut", JSON.stringify(samples));
          void Storage.setItem("harness.throwTelemetry", JSON.stringify(smsThrowTelemetry()));
        }),
      at,
    );
  }
  for (const step of ((await Storage.getItem("harness.then")) ?? "").split(";").filter(Boolean)) {
    const at = step.indexOf(":");
    const target = step.slice(at + 1);
    setTimeout(() => {
      if (target === "new") void newSession();
      else if (target.startsWith("tab:")) selectTab(openTabs()[Number(target.slice(4))]);
      else if (target.startsWith("doc:")) {
        const path = target.slice(4);
        openDocTab(path);
      } else if (target.startsWith("closetab:")) closeTab(tabId(openTabs()[Number(target.slice(9))]));
      else if (target === "music:on" || target === "music:off") fakeAudioHarness.setPlaying?.(target === "music:on");
      else if (target.startsWith("draft:")) setDraft(target.slice(6).replace(/\\n/g, "\n"));
      else if (target.startsWith("send:")) {
        if (target.length > 5) setDraft(target.slice(5).replace(/\\n/g, "\n"));
        void send();
      } else if (target === "replyfocus") {
        // Reply-focus with no test-driver action in flight: fires the moment the persona
        // menu is open, so a film of the lift catches its native frames (a press hides them).
        let openSince = 0;
        const tryFocus = () => {
          const menu = pipMessageMenu();
          if (!menu) {
            openSince = 0;
            setTimeout(tryFocus, 20);
            return;
          }
          if (!openSince) openSince = Date.now();
          // One steady second with the menu open: every driver step that opened it has
          // long resolved, so the lift's frames belong to the animation alone.
          if (Date.now() - openSince >= 1000) {
            void beginMeasuredPipReply(menu);
            setTimeout(() => clearPipReply(), 1400);
          } else setTimeout(tryFocus, 20);
        };
        tryFocus();
      } else if (target.startsWith("persona:")) {
        // A daemon registry push as the real control channel delivers it: merge the
        // encoded patch into the whole session record and feed the same upsert callback.
        const rest = target.slice(8);
        const sep = rest.indexOf(":");
        const id = rest.slice(0, sep);
        const patch = JSON.parse(decodeURIComponent(rest.slice(sep + 1)));
        const started = Date.now();
        const apply = () => {
          if (!fakeDaemonHarness.updateSession?.(id, patch) && Date.now() - started < 3000) setTimeout(apply, 50);
        };
        apply();
      } else if (target.startsWith("focuspane:")) {
        // The focused pane moves without the keyboard: what a press the field keeps
        // (or a window coming back to key) leaves behind on a real desktop.
        focusPane(target.slice(10) === "split" ? "split" : "primary");
      } else if (target.startsWith("splitdrag:")) {
        const side = target.slice(10) === "left" ? "left" : "right";
        const rect = workspaceBounds() ?? { left: 264, top: 7, width: 949, height: 766 };
        const x = side === "left" ? rect.left + rect.width * 0.25 : rect.left + rect.width * 0.78;
        const y = rect.top + rect.height * 0.45;
        startSplitDrag({
          source: "sidebar",
          target: { kind: "chat", ref: "/sessions/four.jsonl", file: "/sessions/four.jsonl", title: "Release notes for 0.1", agentId: "dsh" },
          title: "Release notes for 0.1",
          agentId: "dsh",
          x,
          y,
        });
      } else if (target === "wallpaperclick") {
        const before = wallpaperPaused();
        triggerWallpaperInteraction(640, 260);
        const after = wallpaperPaused();
        wallpaperClickLog.push({ before, after, lifecycle: lifecycle() });
        void Storage.setItem("harness.wallpaperClickLog", JSON.stringify(wallpaperClickLog));
      } else if (target.startsWith("daemon:")) {
        openDaemonSession(target.slice(7));
      } else {
        const [file, cwd] = target.split("@");
        void openSession(file, cwd);
      }
    }, Number(step.slice(0, at)));
  }
  // "harness.settings": open Settings on this section shortly after mount, so a
  // test can photograph the page entrance mid-animation.
  const section = await Storage.getItem("harness.settings");
  if (section) setTimeout(() => showSettings(section as SettingsSection), 600);
});

markHarness("beforeMount");
mount(Shell);
markHarness("mounted");
