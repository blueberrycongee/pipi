import { expect, test } from "nsh/test";
import type { UpdateProgress } from "nsh/updater";
import { fakeBackend } from "../dev/fake-pi";
import { activeToasts } from "./app";
import type { Backend } from "./backend";
import { useBackend } from "./backend";
import {
  _resetAppUpdateForTests,
  appUpdate,
  appUpdateVisible,
  beginAppUpdate,
  checkForAppUpdate,
  dismissAppUpdate,
  installAppUpdate,
} from "./update";

interface OfferedPackage {
  version: string;
  build: number;
}

function useUpdateBackend(offered: OfferedPackage) {
  const api = {
    offered,
    checks: 0,
    downloads: 0,
    downloaded: [] as string[],
    checkError: undefined as Error | undefined,
    failNextDownload: false,
    runtimePresent: true,
    appChecks: 0,
    appOffer: null as null | { version: string; notes?: string; url: string; canInstall: boolean; shell: boolean },
    downloadImplementation: undefined as ((onProgress?: (progress: UpdateProgress) => void) => Promise<void>) | undefined,
    progressDownload: undefined as ((progress: UpdateProgress) => void) | undefined,
    finishDownload: undefined as (() => void) | undefined,
    installs: 0,
  };
  const base = fakeBackend();
  const backend: Backend = {
    ...base,
    async checkAppPackage() {
      api.checks++;
      if (api.checkError) {
        const error = api.checkError;
        api.checkError = undefined;
        throw error;
      }
      return {
        version: api.offered.version,
        build: api.offered.build,
        notes: "Bug fixes",
        size: 1000,
      };
    },
    async checkAppUpdate() {
      api.appChecks++;
      return api.appOffer;
    },
    async hasBundledNodeRuntime() {
      return api.runtimePresent;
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
    async restartToPackage() {
      api.installs++;
      return new Promise<void>(() => {});
    },
  };
  _resetAppUpdateForTests();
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
