import { expect, test } from "nsh/test";
import type { DownloadUpdateOptions, UpdateProgress } from "nsh/updater";
import { fakeBackend } from "../dev/fake-pi";
import { activeToasts, dismissToast } from "./app";
import type { Backend } from "./backend";
import { useBackend } from "./backend";
import { _resetPrefsForTests, installUpdatesOnQuit, setAutoDownloadUpdates, setInstallUpdatesOnQuit } from "./prefs";
import {
  _resetAppUpdateForTests,
  appTranslocated,
  appUpdate,
  appUpdateVisible,
  beginAppUpdate,
  checkForAppUpdate,
  dismissAppUpdate,
  installAppUpdate,
  isAppUpdateTranslocated,
  openAppUpdateCard,
} from "./update";

interface OfferedPackage {
  version: string;
  build: number;
}

interface UpdateBackendOptions {
  autoDownload?: boolean;
  installOnQuit?: boolean;
  offerPackage?: boolean;
}

function useUpdateBackend(offered: OfferedPackage, options: UpdateBackendOptions = {}) {
  const api = {
    offered,
    offerPackage: options.offerPackage ?? true,
    checks: 0,
    checkLocales: [] as Array<string | null | undefined>,
    downloads: 0,
    appDownloads: 0,
    downloadSignals: [] as Array<AbortSignal | null | undefined>,
    downloaded: [] as string[],
    checkError: undefined as Error | undefined,
    failNextDownload: false,
    runtimePresent: true,
    appTranslocated: false,
    appChecks: 0,
    appOffer: null as null | { version: string; notes?: string; url: string; canInstall: boolean; shell: boolean },
    downloadImplementation: undefined as ((onProgress?: (progress: UpdateProgress) => void, opts?: DownloadUpdateOptions) => Promise<void>) | undefined,
    progressDownload: undefined as ((progress: UpdateProgress) => void) | undefined,
    finishDownload: undefined as (() => void) | undefined,
    installs: 0,
    appInstalls: 0,
    installOnQuitCalls: 0,
    installOnQuitImplementation: undefined as (() => Promise<void>) | undefined,
  };
  const base = fakeBackend();
  const backend: Backend = {
    ...base,
    async checkAppPackage(opts) {
      api.checks++;
      api.checkLocales.push(opts?.locale);
      if (api.checkError) {
        const error = api.checkError;
        api.checkError = undefined;
        throw error;
      }
      if (!api.offerPackage) return null;
      return {
        version: api.offered.version,
        build: api.offered.build,
        notes: "Bug fixes",
        size: 1000,
      };
    },
    async checkAppUpdate(opts) {
      api.appChecks++;
      api.checkLocales.push(opts?.locale);
      return api.appOffer;
    },
    async hasBundledNodeRuntime() {
      return api.runtimePresent;
    },
    isAppTranslocated() {
      return api.appTranslocated;
    },
    async downloadAppPackage(onProgress) {
      api.downloads++;
      api.downloaded.push(api.offered.version);
      if (api.failNextDownload) {
        api.failNextDownload = false;
        api.offered = { version: "0.2.37", build: 22 };
        throw new Error("HTTP 404");
      }
      if (api.downloadImplementation) return api.downloadImplementation(onProgress);
    },
    async downloadAppUpdate(onProgress, downloadOptions) {
      api.appDownloads++;
      api.downloadSignals.push(downloadOptions?.signal);
      if (api.appOffer) api.downloaded.push(api.appOffer.version);
      if (api.failNextDownload) {
        api.failNextDownload = false;
        throw new Error("HTTP 502");
      }
      if (api.downloadImplementation) return api.downloadImplementation(onProgress, downloadOptions);
    },
    async installAppUpdate() {
      api.appInstalls++;
      return new Promise<void>(() => {});
    },
    async installAppUpdateOnQuit() {
      api.installOnQuitCalls++;
      if (api.installOnQuitImplementation) return api.installOnQuitImplementation();
    },
    async restartToPackage() {
      api.installs++;
      return new Promise<void>(() => {});
    },
  };
  _resetAppUpdateForTests();
  _resetPrefsForTests();
  setAutoDownloadUpdates(options.autoDownload ?? false);
  setInstallUpdatesOnQuit(options.installOnQuit ?? false);
  for (const item of activeToasts()) dismissToast(item.id);
  useBackend(backend);
  return api;
}

const version = () => {
  const s = appUpdate();
  return "update" in s ? s.update.version : undefined;
};

async function eventually(check: () => boolean, what: string) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test("a background check refreshes an available update without undismissing the same one", async () => {
  const api = useUpdateBackend({ version: "0.2.34", build: 19 });

  await checkForAppUpdate();
  expect(version()).toBe("0.2.34");
  expect(api.checks).toBe(1);

  dismissAppUpdate();
  expect(appUpdateVisible()).toBe(false);

  await checkForAppUpdate();
  expect(api.checks).toBe(2);
  expect(version()).toBe("0.2.34");
  expect(appUpdateVisible()).toBe(false);

  api.offered = { version: "0.2.35", build: 20 };
  await checkForAppUpdate();
  expect(api.checks).toBe(3);
  expect(version()).toBe("0.2.35");
  expect(appUpdateVisible()).toBe(true);
});

test("a manual check reopens the same available update after it is dismissed", async () => {
  const api = useUpdateBackend({ version: "0.2.34", build: 19 });

  await checkForAppUpdate();
  dismissAppUpdate();
  expect(appUpdateVisible()).toBe(false);

  await checkForAppUpdate(true);
  expect(api.checks).toBe(2);
  expect(version()).toBe("0.2.34");
  expect(appUpdateVisible()).toBe(true);
});

test("dismissing any update phase only hides the card, and a hidden download completes in the background", async () => {
  const api = useUpdateBackend({ version: "0.2.34", build: 19 });
  api.downloadImplementation = (onProgress) =>
    new Promise<void>((resolve) => {
      api.progressDownload = onProgress;
      api.finishDownload = () => resolve();
    });

  await checkForAppUpdate();
  expect(appUpdate().phase).toBe("available");
  expect(appUpdateVisible()).toBe(true);

  dismissAppUpdate();
  expect(appUpdateVisible()).toBe(false);
  await checkForAppUpdate(true);
  expect(appUpdateVisible()).toBe(true);

  const downloading = beginAppUpdate();
  await eventually(() => api.downloads === 1 && Boolean(api.progressDownload), "the download to start");
  expect(appUpdate().phase).toBe("downloading");

  dismissAppUpdate();
  expect(appUpdateVisible()).toBe(false);
  api.progressDownload?.({ received: 500, total: 1000 });
  expect(appUpdate().phase).toBe("downloading");
  expect(appUpdateVisible()).toBe(false);

  const checksBeforeReopen = api.checks;
  api.finishDownload?.();
  await downloading;
  expect(appUpdate().phase).toBe("ready");
  expect(appUpdateVisible()).toBe(false);
  expect(activeToasts().some((item) => item.text === "pipi 0.2.34 is ready" && item.action?.label === "View")).toBe(true);

  await checkForAppUpdate(true);
  expect(api.checks).toBe(checksBeforeReopen);
  expect(appUpdate().phase).toBe("ready");
  expect(appUpdateVisible()).toBe(true);

  dismissAppUpdate();
  expect(appUpdateVisible()).toBe(false);
  await checkForAppUpdate(true);
  expect(appUpdateVisible()).toBe(true);

  void installAppUpdate();
  expect(appUpdate().phase).toBe("installing");
  expect(api.installs).toBe(1);
  dismissAppUpdate();
  expect(appUpdateVisible()).toBe(false);
  await checkForAppUpdate(true);
  expect(appUpdate().phase).toBe("installing");
  expect(appUpdateVisible()).toBe(true);
});

test("starting a download revalidates the offer and downloads the newer one", async () => {
  const api = useUpdateBackend({ version: "0.2.34", build: 19 });
  await checkForAppUpdate();
  expect(version()).toBe("0.2.34");

  api.offered = { version: "0.2.36", build: 21 };
  await beginAppUpdate();

  expect(api.checks).toBe(2);
  expect(api.downloads).toBe(1);
  expect(api.downloaded).toEqual(["0.2.36"]);
  expect(appUpdate().phase).toBe("ready");
  expect(version()).toBe("0.2.36");
});

test("a failed download rechecks and replaces the offer that failed", async () => {
  const api = useUpdateBackend({ version: "0.2.34", build: 19 });
  await checkForAppUpdate();

  api.offered = { version: "0.2.36", build: 21 };
  api.failNextDownload = true;
  await beginAppUpdate();

  expect(api.downloads).toBe(1);
  expect(api.checks).toBe(3);
  expect(appUpdate().phase).toBe("available");
  expect(version()).toBe("0.2.37");
});

test("a failed preflight keeps the existing offer and does not download it", async () => {
  const api = useUpdateBackend({ version: "0.2.34", build: 19 });
  await checkForAppUpdate();

  api.checkError = new Error("offline");
  await beginAppUpdate();

  expect(api.checks).toBe(2);
  expect(api.downloads).toBe(0);
  expect(appUpdate().phase).toBe("available");
  expect(version()).toBe("0.2.34");
});


test("a packaged install with its embedded runtime keeps the small package update preferred", async () => {
  const api = useUpdateBackend({ version: "0.2.62", build: 47 });
  api.appOffer = { version: "0.2.62", url: "https://example.invalid/pipi.zip", canInstall: true, shell: false };

  await checkForAppUpdate();

  const s = appUpdate();
  expect(s.phase).toBe("available");
  expect(s.phase === "available" ? s.update.kind : undefined).toBe("package");
  expect(api.checks).toBe(1);
  expect(api.appChecks).toBe(0);
});

test("a packaged install missing its embedded runtime skips packages and accepts even a shell archive update", async () => {
  const api = useUpdateBackend({ version: "0.2.62", build: 47 });
  api.runtimePresent = false;
  api.appOffer = { version: "0.2.62", url: "https://example.invalid/pipi.zip", canInstall: true, shell: true };

  await checkForAppUpdate();

  const s = appUpdate();
  expect(s.phase).toBe("available");
  if (s.phase !== "available") throw new Error("expected an available update");
  expect(s.update.kind).toBe("app");
  expect(s.update.version).toBe("0.2.62");
  expect(api.checks).toBe(0);
  expect(api.appChecks).toBe(1);
});

test("autoDownloadUpdates + installUpdatesOnQuit silently downloads and stages a full-app update without popping the card", async () => {
  const api = useUpdateBackend({ version: "0.3.24", build: 118 }, { autoDownload: true, installOnQuit: true, offerPackage: false });
  api.appOffer = { version: "0.3.24", notes: "Silent updater", url: "https://example.invalid/pipi.zip", canInstall: true, shell: false };
  api.downloadImplementation = (onProgress) =>
    new Promise<void>((resolve) => {
      api.progressDownload = onProgress;
      api.finishDownload = () => resolve();
    });

  await checkForAppUpdate();
  await eventually(() => api.appDownloads === 1 && Boolean(api.progressDownload), "auto-download to begin");
  expect(api.appChecks).toBe(1);
  expect(api.checkLocales.length).toBeGreaterThan(0);
  expect(api.downloadSignals[0]).toBeDefined();
  expect(appUpdate().phase).toBe("downloading");
  expect(appUpdateVisible()).toBe(false);

  // Concurrent beginAppUpdate or checkForAppUpdate does not start a second download.
  void beginAppUpdate();
  await checkForAppUpdate();
  expect(api.appDownloads).toBe(1);

  api.progressDownload?.({ received: 300, total: 1000 });
  const mid = appUpdate();
  expect(mid.phase === "downloading" ? mid.received : 0).toBe(300);
  expect(appUpdateVisible()).toBe(false);

  api.finishDownload?.();
  await eventually(() => {
    const s = appUpdate();
    return s.phase === "ready" && s.stagedOnQuit === true;
  }, "update to stage on quit");
  expect(api.installOnQuitCalls).toBe(1);
  expect(appUpdateVisible()).toBe(false);
  expect(activeToasts().some((item) => item.text === "pipi 0.3.24 is ready")).toBe(false);

  // Explicit Notes/View entry opens the card with zero network checks.
  const checksBeforeOpen = api.appChecks;
  openAppUpdateCard();
  expect(appUpdateVisible()).toBe(true);
  expect(api.appChecks).toBe(checksBeforeOpen);

  // Turning off installUpdatesOnQuit afterwards records the pref for future releases,
  // while keeping stagedOnQuit honest on the already-staged build.
  setInstallUpdatesOnQuit(false);
  expect(installUpdatesOnQuit()).toBe(false);
  const afterToggle = appUpdate();
  expect(afterToggle.phase).toBe("ready");
  expect(afterToggle.phase === "ready" ? afterToggle.stagedOnQuit : false).toBe(true);

  // Restart now still takes over and calls installAppUpdate immediately.
  void installAppUpdate();
  expect(appUpdate().phase).toBe("installing");
  expect(api.appInstalls).toBe(1);
});

test("package updates mark stagedOnQuit without calling installAppUpdateOnQuit and still support Restart now", async () => {
  const api = useUpdateBackend({ version: "0.3.24", build: 118 }, { autoDownload: true, installOnQuit: true, offerPackage: true });

  await checkForAppUpdate();
  await eventually(() => {
    const s = appUpdate();
    return s.phase === "ready" && s.stagedOnQuit === true;
  }, "package update to mark stagedOnQuit");
  expect(api.downloads).toBe(1);
  expect(api.installOnQuitCalls).toBe(0);
  expect(appUpdateVisible()).toBe(false);

  void installAppUpdate();
  expect(appUpdate().phase).toBe("installing");
  expect(api.installs).toBe(1);
});

test("enabling autoDownloadUpdates while available downloads immediately, and enabling installUpdatesOnQuit while ready stages once without reentry", async () => {
  const api = useUpdateBackend({ version: "0.3.24", build: 118 }, { autoDownload: false, installOnQuit: false, offerPackage: false });
  api.appOffer = { version: "0.3.24", notes: "Fixes", url: "https://example.invalid/pipi.zip", canInstall: true, shell: false };
  let finishStage: (() => void) | undefined;
  api.installOnQuitImplementation = () =>
    new Promise<void>((resolve) => {
      finishStage = resolve;
    });

  await checkForAppUpdate();
  expect(appUpdate().phase).toBe("available");
  expect(appUpdateVisible()).toBe(true);
  expect(api.appDownloads).toBe(0);

  setAutoDownloadUpdates(true);
  await eventually(() => appUpdate().phase === "ready", "toggle-triggered download to finish");
  expect(api.appDownloads).toBe(1);
  expect(api.installOnQuitCalls).toBe(0);
  const readyUnstaged = appUpdate();
  expect(readyUnstaged.phase === "ready" ? Boolean(readyUnstaged.stagedOnQuit) : true).toBe(false);

  // Turning installUpdatesOnQuit on while ready triggers staging once; rapid re-toggling cannot double-invoke installOnQuit.
  setInstallUpdatesOnQuit(true);
  await eventually(() => api.installOnQuitCalls === 1 && Boolean(finishStage), "staging on quit to start");
  const staging = appUpdate();
  expect(staging.phase === "ready" && staging.stagingOnQuit === true).toBe(true);

  setInstallUpdatesOnQuit(false);
  setInstallUpdatesOnQuit(true);
  expect(api.installOnQuitCalls).toBe(1);

  finishStage?.();
  await eventually(() => {
    const s = appUpdate();
    return s.phase === "ready" && s.stagedOnQuit === true && s.stagingOnQuit === false;
  }, "staging on quit to settle");
  expect(api.installOnQuitCalls).toBe(1);
});

test("installAppUpdateOnQuit failure preserves the ready update with warning toast so Restart now still works", async () => {
  const api = useUpdateBackend({ version: "0.3.24", build: 118 }, { autoDownload: true, installOnQuit: true, offerPackage: false });
  api.appOffer = { version: "0.3.24", notes: "Fixes", url: "https://example.invalid/pipi.zip", canInstall: true, shell: false };
  api.installOnQuitImplementation = async () => {
    throw new Error("permission denied");
  };

  await checkForAppUpdate();
  await eventually(() => api.installOnQuitCalls === 1 && activeToasts().length > 0, "failed staging warning");

  const s = appUpdate();
  expect(s.phase).toBe("ready");
  expect(s.phase === "ready" ? s.stagedOnQuit : true).toBe(false);
  expect(activeToasts().some((t) => t.tone === "warning" && t.text.includes("Could not schedule install on quit"))).toBe(true);

  void installAppUpdate();
  expect(appUpdate().phase).toBe("installing");
  expect(api.appInstalls).toBe(1);
});

test("non-intrusive policy shows UpdateCard on manual checks, when installUpdatesOnQuit is off, or when canInstall is false", async () => {
  // 1. autoDownload on, installOnQuit off: auto-downloads AND shows card.
  const api1 = useUpdateBackend({ version: "0.3.24", build: 118 }, { autoDownload: true, installOnQuit: false, offerPackage: true });
  await checkForAppUpdate();
  await eventually(() => appUpdate().phase === "ready", "download with card visible");
  expect(appUpdateVisible()).toBe(true);
  expect(api1.downloads).toBe(1);

  // 2. Both switches on, manual check: shows card AND starts download.
  const api2 = useUpdateBackend({ version: "0.3.25", build: 119 }, { autoDownload: true, installOnQuit: true, offerPackage: true });
  await checkForAppUpdate(true);
  await eventually(() => appUpdate().phase === "ready", "manual check download");
  expect(appUpdateVisible()).toBe(true);
  expect(api2.downloads).toBe(1);

  // 3. Both switches on, canInstall === false: does not auto-download, shows card for manual download.
  const api3 = useUpdateBackend({ version: "0.3.26", build: 120 }, { autoDownload: true, installOnQuit: true, offerPackage: false });
  api3.appOffer = { version: "0.3.26", notes: "Manual download", url: "https://example.invalid/releases", canInstall: false, shell: false };
  await checkForAppUpdate();
  expect(appUpdate().phase).toBe("available");
  expect(appUpdateVisible()).toBe(true);
  expect(api3.appDownloads).toBe(0);
});

test("installAppUpdate waits for an in-flight installOnQuit staging pass before invoking installAndRestart", async () => {
  const api = useUpdateBackend({ version: "0.3.27", build: 121 }, { autoDownload: true, installOnQuit: true, offerPackage: false });
  api.appOffer = { version: "0.3.27", notes: "Race test", url: "https://example.invalid/pipi.zip", canInstall: true, shell: false };
  let finishStage: (() => void) | undefined;
  api.installOnQuitImplementation = () =>
    new Promise<void>((resolve) => {
      finishStage = resolve;
    });

  await checkForAppUpdate();
  await eventually(() => api.installOnQuitCalls === 1 && Boolean(finishStage), "installOnQuit to be in flight");
  expect(appUpdate().phase).toBe("ready");

  // User clicks Restart now while installOnQuit is still unpacking/verifying.
  const installing = installAppUpdate();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(api.appInstalls).toBe(0);
  expect(appUpdate().phase).toBe("ready");

  // Once installOnQuit finishes, installAppUpdate proceeds without concurrent overlap.
  finishStage?.();
  await eventually(() => api.appInstalls === 1 && appUpdate().phase === "installing", "installAndRestart after staging settles");
  expect(api.installOnQuitCalls).toBe(1);
  void installing;
});

test("a failed background auto-download does not loop on subsequent checks even when installUpdatesOnQuit is off, and silent failures toast warning", async () => {
  // 1. autoDownload on, installOnQuit off: failed auto-download blocks repeat background downloads for the same offer.
  const api1 = useUpdateBackend({ version: "0.3.28", build: 122 }, { autoDownload: true, installOnQuit: false, offerPackage: false });
  api1.appOffer = { version: "0.3.28", notes: "Flaky network", url: "https://example.invalid/pipi.zip", canInstall: true, shell: false };
  api1.failNextDownload = true;

  await checkForAppUpdate();
  await eventually(() => api1.appDownloads === 1 && appUpdate().phase === "available" && api1.appChecks >= 2, "failed auto-download to settle");
  expect(activeToasts().some((t) => t.tone === "error" && t.text.includes("Could not download the update"))).toBe(true);

  const checksBeforeRetry = api1.appChecks;
  await checkForAppUpdate();
  expect(api1.appChecks).toBe(checksBeforeRetry + 1);
  expect(api1.appDownloads).toBe(1);
  expect(appUpdate().phase).toBe("available");

  // 2. autoDownload on, installOnQuit on (silent mode): failure uses a calm warning toast and also blocks repeat loops.
  const api2 = useUpdateBackend({ version: "0.3.29", build: 123 }, { autoDownload: true, installOnQuit: true, offerPackage: false });
  api2.appOffer = { version: "0.3.29", notes: "Silent flaky", url: "https://example.invalid/pipi.zip", canInstall: true, shell: false };
  api2.failNextDownload = true;

  await checkForAppUpdate();
  await eventually(() => api2.appDownloads === 1 && appUpdate().phase === "available" && api2.appChecks >= 2, "silent auto-download failure to settle");
  expect(activeToasts().some((t) => t.tone === "warning" && t.text.includes("Could not download the update"))).toBe(true);
  expect(activeToasts().some((t) => t.tone === "error" && t.text.includes("Could not download the update"))).toBe(false);

  await checkForAppUpdate();
  expect(api2.appDownloads).toBe(1);
});

test("appTranslocated probe flags non-installable full-app updates without altering non-translocated or package offers", async () => {
  const api = useUpdateBackend({ version: "0.3.30", build: 124 }, { autoDownload: true, installOnQuit: true, offerPackage: false });
  api.appTranslocated = true;
  api.appOffer = { version: "0.3.30", notes: "Full app", url: "https://example.invalid/releases", canInstall: false, shell: false };

  expect(appTranslocated()).toBe(true);
  await checkForAppUpdate();
  const translocatedState = appUpdate();
  expect(translocatedState.phase).toBe("available");
  if (translocatedState.phase !== "available") throw new Error("expected available update");
  expect(translocatedState.update.kind).toBe("app");
  expect(translocatedState.update.canInstall).toBe(false);
  expect(translocatedState.update.appTranslocated).toBe(true);
  expect(isAppUpdateTranslocated()).toBe(true);

  // Non-translocated manual-download update stays false.
  const plain = useUpdateBackend({ version: "0.3.31", build: 125 }, { offerPackage: false });
  plain.appTranslocated = false;
  plain.appOffer = { version: "0.3.31", notes: "Manual", url: "https://example.invalid/releases", canInstall: false, shell: false };
  expect(appTranslocated()).toBe(false);
  await checkForAppUpdate();
  const plainState = appUpdate();
  expect(plainState.phase).toBe("available");
  if (plainState.phase !== "available") throw new Error("expected available update");
  expect(plainState.update.appTranslocated).toBeUndefined();
  expect(isAppUpdateTranslocated()).toBe(false);

  // Installable full-app or package updates never trigger translocation fallback guidance.
  const installable = useUpdateBackend({ version: "0.3.32", build: 126 }, { offerPackage: false });
  installable.appTranslocated = true;
  installable.appOffer = { version: "0.3.32", notes: "Installable", url: "https://example.invalid/pipi.zip", canInstall: true, shell: false };
  await checkForAppUpdate();
  expect(isAppUpdateTranslocated()).toBe(false);

  // Even when translocated, a compatible incremental .nshpkg package update is still preferred without move guidance.
  const pkg = useUpdateBackend({ version: "0.3.33", build: 127 }, { offerPackage: true });
  pkg.appTranslocated = true;
  pkg.appOffer = { version: "0.3.33", notes: "Full app", url: "https://example.invalid/releases", canInstall: false, shell: false };
  await checkForAppUpdate();
  const pkgState = appUpdate();
  expect(pkgState.phase).toBe("available");
  if (pkgState.phase !== "available") throw new Error("expected available package update");
  expect(pkgState.update.kind).toBe("package");
  expect(pkgState.update.appTranslocated).toBeUndefined();
  expect(isAppUpdateTranslocated()).toBe(false);
  expect(pkg.checks).toBe(1);
  expect(pkg.appChecks).toBe(0);
});
