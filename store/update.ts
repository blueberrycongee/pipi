import { batch, effect, signal, untracked } from "nsh";
import { activeLanguage, tr, tf } from "../lib/i18n";
import { backend, type Backend } from "./backend";
import { toast } from "./app";
import { autoDownloadUpdates, installUpdatesOnQuit } from "./prefs";

/**
 * The app's own auto-update, on nsh's updater (`nsh.json` → `updater.github`
 * points at the public releases; `nsh update-manifest`'s `latest.json` in each
 * release says what is newer). A release offers two things: a signed package
 * of the app's code — the incremental download, a `.nshpkg` of kilobytes
 * instead of the whole installer — which a shell trusting the package roots
 * runs from its next start, and the full app archives for when the runtime
 * itself must change — including a packaged install whose embedded Node
 * runtime never made it onto disk. The check asks for the package first; a shell too old
 * for it (or a release without one) falls back to the archive.
 *
 * When both `autoDownloadUpdates` and `installUpdatesOnQuit` are enabled,
 * background checks quietly download and stage the update for the next quit
 * without popping up `views/UpdateCard.tsx`. Manual checks, viewing release
 * notes, or opting out of background auto-download/install-on-quit surface the
 * card as before. In development and headless runs without an updater feed,
 * the backend reports no update so everything stays quiet.
 */

/** What a check found, whichever channel offered it. */
export interface FoundUpdate {
  version: string;
  notes?: string | null;
  /** "package": a signed code package, the small incremental download; "app": the whole installer. */
  kind: "package" | "app";
  build?: number;
  /** The download's size, when the manifest says it (packages always carry one). */
  size?: number | null;
  /** Full-app updates: where the user gets it by hand when it cannot install here. */
  url?: string;
  /** Full-app updates: whether `downloadUpdate`/`installAndRestart`/`installOnQuit` work here. */
  canInstall?: boolean;
  /** Full-app updates: true on macOS when running from a read-only Gatekeeper App Translocation path. */
  appTranslocated?: boolean;
}

export type AppUpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "available"; update: FoundUpdate }
  | { phase: "downloading"; update: FoundUpdate; received: number; total?: number | null }
  | { phase: "ready"; update: FoundUpdate; stagedOnQuit?: boolean; stagingOnQuit?: boolean }
  | { phase: "installing"; update: FoundUpdate };

const state = signal<AppUpdateState>({ phase: "idle" });
/** The card the user closed (or a silent auto-update kept closed) for this run; a different version found later shows again. */
const dismissedVersion = signal<string | undefined>(undefined);

export const appUpdate = () => state();

/** Read-only probe: true on macOS when running from a read-only App Translocation path (always `false` off macOS). */
export function appTranslocated(): boolean {
  try {
    return Boolean(backend().isAppTranslocated?.());
  } catch {
    return false;
  }
}

/** True when an available full-app update cannot auto-install specifically because macOS App Translocation mounted the app read-only. */
export function isAppUpdateTranslocated(s: AppUpdateState = state()): boolean {
  if (s.phase !== "available" || s.update.kind !== "app" || s.update.canInstall !== false) return false;
  return Boolean(s.update.appTranslocated ?? appTranslocated());
}

/** Whether the update card is on screen: a found update, in flight or ready, not dismissed. */
export const appUpdateVisible = () => {
  const s = state();
  if (s.phase === "available" || s.phase === "downloading" || s.phase === "ready" || s.phase === "installing") {
    return dismissedVersion() !== s.update.version;
  }
  return false;
};

const inFlight = () => {
  const s = state();
  return s.phase === "downloading" || s.phase === "ready" || s.phase === "installing";
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isAbortError = (error: unknown) => {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; code?: unknown };
  return e.name === "AbortError" || e.code === "ABORT_ERR";
};

const canAutoDownload = (b: Backend, update: FoundUpdate): boolean =>
  update.kind === "package"
    ? Boolean(b.downloadAppPackage)
    : update.canInstall !== false && Boolean(b.downloadAppUpdate);

const isSilentAutoFlow = (b: Backend, update: FoundUpdate): boolean =>
  autoDownloadUpdates() && installUpdatesOnQuit() && canAutoDownload(b, update);

/**
 * What the update source offers this run, best first: the code package when
 * the shell runs packages and one's newer than the running build, else the
 * app archive — skipping a `shell: true` archive, which means the running
 * code package is already at that version or later and only the outer app
 * shell is behind, unless this packaged install lacks its embedded Node
 * runtime: only the archive can put it back. A package check that errors falls back to the archive
 * check — but when the archive check finds nothing while the package check
 * failed, the release meant this run to have something it could not fetch:
 * that error is the one to report.
 */
async function findUpdate(b: Backend): Promise<FoundUpdate | null> {
  const runtimeMissing = b.hasBundledNodeRuntime ? !(await b.hasBundledNodeRuntime()) : false;
  const checkOptions = { locale: activeLanguage() };
  let packageError: unknown;
  if (!runtimeMissing && b.checkAppPackage) {
    try {
      const pkg = await b.checkAppPackage(checkOptions);
      if (pkg) {
        return { version: pkg.version, notes: pkg.notes, kind: "package", build: pkg.build, size: pkg.size };
      }
    } catch (error) {
      packageError = error;
    }
  }
  const app = b.checkAppUpdate ? await b.checkAppUpdate(checkOptions) : null;
  if (app && (!app.shell || runtimeMissing)) {
    let translocated = false;
    try {
      translocated = Boolean(b.isAppTranslocated?.());
    } catch {}
    return {
      version: app.version,
      notes: app.notes,
      kind: "app",
      url: app.url,
      canInstall: app.canInstall,
      ...(translocated ? { appTranslocated: true } : {}),
    };
  }
  if (packageError) throw packageError;
  return null;
}

const sameOffer = (a: FoundUpdate, b: FoundUpdate) => a.version === b.version && a.kind === b.kind && a.build === b.build;

let activeCheck: Promise<boolean> | undefined;
let activeDownload: Promise<void> | undefined;
let activeDownloadAbort: AbortController | undefined;
let activeStage: Promise<"staged" | "skipped" | "failed"> | undefined;
let activeStageOffer: FoundUpdate | undefined;
let activeInstall: Promise<void> | undefined;
/** Avoids retrying a failing auto-download offer on every background check until a newer offer appears. */
let failedAutoDownloadOffer: FoundUpdate | undefined;

async function stageAppUpdateOnQuit(update: FoundUpdate): Promise<"staged" | "skipped" | "failed"> {
  const now = state();
  if (now.phase !== "ready" || !sameOffer(now.update, update)) return "skipped";
  if (now.stagedOnQuit) return "staged";
  if (activeStage && activeStageOffer && sameOffer(activeStageOffer, update)) {
    return activeStage;
  }

  // Signed code packages verified by `downloadPackage()` already run from the
  // next launch automatically; no extra native `installOnQuit` call is needed.
  if (update.kind === "package") {
    state.set({ phase: "ready", update: now.update, stagedOnQuit: true, stagingOnQuit: false });
    return "staged";
  }

  if (update.canInstall === false) return "skipped";
  const stageFn = backend().installAppUpdateOnQuit;
  if (!stageFn) return "skipped";

  state.set({ phase: "ready", update: now.update, stagedOnQuit: false, stagingOnQuit: true });
  const run: Promise<"staged" | "skipped" | "failed"> = (async () => {
    try {
      await stageFn();
      const cur = state();
      if (cur.phase === "ready" && sameOffer(cur.update, update)) {
        state.set({ phase: "ready", update: cur.update, stagedOnQuit: true, stagingOnQuit: false });
        return "staged";
      }
      return "skipped";
    } catch (error) {
      const cur = state();
      if (cur.phase === "ready" && sameOffer(cur.update, update)) {
        state.set({ phase: "ready", update: cur.update, stagedOnQuit: false, stagingOnQuit: false });
      }
      toast("warning", `${tr("Could not schedule install on quit", "无法设为退出时自动安装")}: ${errorMessage(error)}`);
      return "failed";
    }
  })();

  activeStage = run;
  activeStageOffer = update;
  try {
    return await run;
  } finally {
    if (activeStage === run) {
      activeStage = undefined;
      activeStageOffer = undefined;
    }
  }
}

function runDownload(original: FoundUpdate, options: { revalidate: boolean; auto: boolean; silent: boolean }): Promise<void> {
  if (activeDownload) return activeDownload;
  const b = backend();
  if (!canAutoDownload(b, original)) return Promise.resolve();

  state.set({ phase: "downloading", update: original, received: 0, total: original.size });
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  activeDownloadAbort = controller;

  const run = (async () => {
    let update = original;
    if (options.revalidate) {
      try {
        const fresh = await findUpdate(backend());
        if (controller?.signal.aborted) return;
        if (!fresh) {
          failedAutoDownloadOffer = undefined;
          state.set({ phase: "idle" });
          dismissedVersion.set(undefined);
          toast("info", tr("pipi is up to date", "pipi 已是最新版本"));
          return;
        }
        update = fresh;
        const hiddenInFlight = dismissedVersion() === original.version;
        batch(() => {
          if (hiddenInFlight) dismissedVersion.set(update.version);
          state.set({ phase: "downloading", update, received: 0, total: update.size });
        });
      } catch (error) {
        if (controller?.signal.aborted) return;
        state.set({ phase: "available", update: original });
        toast("error", `${tr("Could not check for updates", "无法检查更新")}: ${errorMessage(error)}`);
        return;
      }
    }

    const currentBackend = backend();
    const onProgress = (progress: { received: number; total?: number | null }) => {
      const now = state();
      if (now.phase === "downloading" && sameOffer(now.update, update)) {
        state.set({ ...now, received: progress.received, total: progress.total ?? now.total });
      }
    };

    if (!canAutoDownload(currentBackend, update)) {
      state.set({ phase: "available", update });
      return;
    }

    try {
      if (update.kind === "package") {
        await currentBackend.downloadAppPackage!(onProgress);
      } else {
        await currentBackend.downloadAppUpdate!(onProgress, controller ? { signal: controller.signal } : undefined);
      }
      if (controller?.signal.aborted) return;
      failedAutoDownloadOffer = undefined;
      const now = state();
      if (now.phase === "downloading" && sameOffer(now.update, update)) {
        const hidden = dismissedVersion() === update.version;
        state.set({ phase: "ready", update });
        const stageResult = installUpdatesOnQuit() ? await stageAppUpdateOnQuit(update) : "skipped";
        const settled = state();
        if (
          settled.phase === "ready" &&
          sameOffer(settled.update, update) &&
          hidden &&
          !(options.silent && stageResult === "staged") &&
          stageResult !== "failed"
        ) {
          toast("success", tf("pipi {v} is ready", "pipi {v} 已就绪", { v: update.version }), {
            action: { label: tr("View", "查看"), onPress: () => openAppUpdateCard() },
          });
        }
      }
    } catch (error) {
      if (controller?.signal.aborted || isAbortError(error)) return;
      if (state().phase === "downloading") state.set({ phase: "available", update });
      if (options.auto) failedAutoDownloadOffer = update;
      toast(
        options.silent ? "warning" : "error",
        `${tr("Could not download the update", "无法下载更新")}: ${errorMessage(error)}`,
      );
      if (activeCheck) await activeCheck;
      await requestCheck(backend(), { quietFailure: true, allowAutoDownload: false });
    }
  })();

  activeDownload = run;
  void run.finally(() => {
    if (activeDownload === run) activeDownload = undefined;
    if (activeDownloadAbort === controller) activeDownloadAbort = undefined;
  });
  return run;
}

type CheckOptions = { manual?: boolean; quietFailure?: boolean; allowAutoDownload?: boolean; current?: () => boolean };

async function performCheck(b: Backend, { manual, quietFailure, allowAutoDownload = true, current }: CheckOptions) {
  const before = state();
  if (inFlight()) {
    if (manual) dismissedVersion.set(undefined);
    return false;
  }
  const previous = before.phase === "available" ? before.update : undefined;
  if (manual || !previous) state.set({ phase: "checking" });
  const checking = state();
  try {
    const update = await findUpdate(b);
    if (current && (b !== backend() || state() !== checking || !current())) {
      if (state() === checking) state.set(before);
      return false;
    }
    if (update) {
      const changed = !previous || !sameOffer(previous, update);
      if (changed || (manual && !current)) failedAutoDownloadOffer = undefined;
      const silent = !manual && isSilentAutoFlow(b, update);
      batch(() => {
        if (manual) {
          dismissedVersion.set(undefined);
        } else if (silent) {
          if (changed) dismissedVersion.set(update.version);
        } else if (changed) {
          dismissedVersion.set(undefined);
        }
        state.set({ phase: "available", update });
      });
      const blockedByPriorFailure = !manual && failedAutoDownloadOffer !== undefined && sameOffer(failedAutoDownloadOffer, update);
      if (allowAutoDownload && autoDownloadUpdates() && canAutoDownload(b, update) && !blockedByPriorFailure) {
        void runDownload(update, { revalidate: false, auto: !manual, silent });
      }
    } else {
      failedAutoDownloadOffer = undefined;
      state.set({ phase: "idle" });
      dismissedVersion.set(undefined);
      if (manual) toast("success", tr("pipi is up to date", "pipi 已是最新版本"));
    }
    return true;
  } catch (error) {
    if (state() === checking) state.set(before);
    if (!quietFailure) {
      toast(manual ? "error" : "warning", `${tr("Could not check for updates", "无法检查更新")}: ${errorMessage(error)}`);
    }
    return false;
  }
}

function requestCheck(b: Backend, options: CheckOptions) {
  if (activeCheck) return activeCheck;
  const tracked = performCheck(b, options);
  activeCheck = tracked;
  void tracked.then(
    () => {
      if (activeCheck === tracked) activeCheck = undefined;
    },
    () => {
      if (activeCheck === tracked) activeCheck = undefined;
    },
  );
  return tracked;
}

export function checkAppUpdateForReview(current: () => boolean) {
  const b = backend();
  if (activeCheck || inFlight() || (!b.checkAppUpdate && !b.checkAppPackage)) return;
  return requestCheck(b, { manual: true, quietFailure: true, allowAutoDownload: false, current });
}

/**
 * Asks the update source for a newer version. `manual` is the user's own ask
 * (Settings → Check): its failure is an error toast and a quiet "up to date"
 * is said; a background check's failure is a warning and its quiet result says
 * nothing.
 */
export function checkForAppUpdate(manual = false): Promise<void> {
  const b = backend();
  if (!b.checkAppUpdate && !b.checkAppPackage) {
    if (manual) toast("info", tr("Updates are not available in this build", "此构建不支持自动更新"));
    return Promise.resolve();
  }
  if (inFlight()) {
    if (manual) dismissedVersion.set(undefined);
    return Promise.resolve();
  }
  return requestCheck(b, { manual }).then(() => undefined);
}

/** Opens the update card for the current update without making a network request. */
export function openAppUpdateCard() {
  const s = state();
  if ("update" in s) dismissedVersion.set(undefined);
}

/** Starts the download of a found update; progress lands on the card and Settings. */
export async function beginAppUpdate() {
  if (activeDownload) return activeDownload;
  if (state().phase !== "available") return;
  if (activeCheck) await activeCheck;
  if (activeDownload) return activeDownload;
  const s = state();
  if (s.phase !== "available") return;
  failedAutoDownloadOffer = undefined;
  return runDownload(s.update, { revalidate: true, auto: false, silent: false });
}

/** Swaps the downloaded build in and relaunches; only a failure returns here. */
export async function installAppUpdate() {
  if (activeInstall) return activeInstall;
  if (state().phase !== "ready") return;
  const run = (async () => {
    if (activeStage) await activeStage;
    const s = state();
    if (s.phase !== "ready") return;
    const install = s.update.kind === "package" ? backend().restartToPackage : backend().installAppUpdate;
    if (!install) return;
    const wasStaged = s.stagedOnQuit;
    state.set({ phase: "installing", update: s.update });
    try {
      await install();
    } catch (error) {
      state.set({ phase: "ready", update: s.update, ...(wasStaged ? { stagedOnQuit: true } : {}) });
      toast("error", `${tr("Could not install the update", "无法安装更新")}: ${errorMessage(error)}`);
    }
  })();
  activeInstall = run;
  try {
    await run;
  } finally {
    if (activeInstall === run) activeInstall = undefined;
  }
}

/** Hides the card without touching the update itself; a manual check or `openAppUpdateCard` brings it back. */
export function dismissAppUpdate() {
  const s = state();
  if ("update" in s) dismissedVersion.set(s.update.version);
}

// React immediately when the user turns on either automatic update preference.
effect(() => {
  const enabled = autoDownloadUpdates();
  if (!enabled) return;
  untracked(() => {
    const s = state();
    if (s.phase === "available" && canAutoDownload(backend(), s.update)) {
      failedAutoDownloadOffer = undefined;
      const silent = dismissedVersion() === s.update.version && installUpdatesOnQuit();
      void runDownload(s.update, { revalidate: false, auto: false, silent });
    }
  });
});

effect(() => {
  const enabled = installUpdatesOnQuit();
  if (!enabled) return;
  untracked(() => {
    const s = state();
    if (s.phase === "ready" && !s.stagedOnQuit && !s.stagingOnQuit) {
      void stageAppUpdateOnQuit(s.update);
    }
  });
});

export function _resetAppUpdateForTests() {
  stopAppUpdateChecks();
  activeDownloadAbort?.abort();
  activeDownloadAbort = undefined;
  activeCheck = undefined;
  activeDownload = undefined;
  activeStage = undefined;
  activeStageOffer = undefined;
  activeInstall = undefined;
  failedAutoDownloadOffer = undefined;
  state.set({ phase: "idle" });
  dismissedVersion.set(undefined);
}

// ── Scheduled checks ────────────────────────────────────────────────────────

const CHECK_DELAY_MS = 3500;
const CHECK_INTERVAL_MS = 4 * 3_600_000;
const TIMERS_KEY = "__pipiUpdateTimers";

interface UpdateTimers {
  delay?: ReturnType<typeof setTimeout>;
  interval?: ReturnType<typeof setInterval>;
}

/** The timers, kept on globalThis so a hot-reloaded module cannot double them. */
function timers(): UpdateTimers {
  const g = globalThis as Record<string, unknown>;
  let t = g[TIMERS_KEY] as UpdateTimers | undefined;
  if (!t) {
    t = {};
    g[TIMERS_KEY] = t;
  }
  return t;
}

/** Stops the scheduled checks (boot's own teardown calls this on a hot reload). */
export function stopAppUpdateChecks() {
  const t = timers();
  if (t.delay !== undefined) clearTimeout(t.delay);
  if (t.interval !== undefined) clearInterval(t.interval);
  t.delay = undefined;
  t.interval = undefined;
}

/**
 * Checks for an update shortly after the app is up, then every few hours while
 * it stays open — quietly: with automatic download and install-on-quit on, it
 * downloads and stages in the background without popping up a modal.
 */
export function startAppUpdateChecks() {
  stopAppUpdateChecks();
  if (!backend().checkAppUpdate && !backend().checkAppPackage) return;
  const t = timers();
  t.delay = setTimeout(() => {
    t.delay = undefined;
    void checkForAppUpdate();
  }, CHECK_DELAY_MS);
  t.interval = setInterval(() => void checkForAppUpdate(), CHECK_INTERVAL_MS);
}
