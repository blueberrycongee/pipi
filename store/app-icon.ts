import * as fs from "fs/promises";
import { computed, platform } from "nsh";
import type { ImageAsset } from "nsh";
import {
  appIconAssetUrl,
  appIconNativeAsset,
  appIconUiAsset,
  DEFAULT_APP_ICON,
  isAppIconId,
  type AppIconId,
} from "../lib/app-icons";
import { appIcon as storedAppIcon, setAppIconChoice } from "./prefs";

/** Native Dock / taskbar icon bridge exposed by `ext/pipi-app-icon`. */
export interface NativeAppIconAdapter {
  isAppIconSupported(): boolean;
  setAppIcon(pngBytes: Uint8Array): boolean;
  resetAppIcon(): boolean;
}

export interface AppIconTestOverrides {
  adapter?: NativeAppIconAdapter | null;
  readAssetBytes?: (assetUrl: string) => Promise<Uint8Array>;
  os?: string;
}

let nativeModulePromise: Promise<NativeAppIconAdapter | undefined> | undefined;
let testOverrides: AppIconTestOverrides | null = null;
const assetByteCache = new Map<string, Uint8Array>();
let applySequence = 0;
let appliedCustomIcon = false;

async function loadNativeAdapter(): Promise<NativeAppIconAdapter | undefined> {
  if (testOverrides && "adapter" in testOverrides) {
    return testOverrides.adapter ?? undefined;
  }
  nativeModulePromise ??= import("pipi-app-icon")
    .then((mod) => {
      if (
        mod &&
        typeof mod.isAppIconSupported === "function" &&
        typeof mod.setAppIcon === "function" &&
        typeof mod.resetAppIcon === "function"
      ) {
        return mod as NativeAppIconAdapter;
      }
      return undefined;
    })
    .catch(() => undefined);
  return nativeModulePromise;
}

function fileUrlToLocalPath(url: string): string {
  const withoutScheme = url.replace(/^file:\/\//, "");
  const decoded = decodeURIComponent(withoutScheme);
  return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
}

async function readAssetBytes(assetUrl: string): Promise<Uint8Array> {
  const cached = assetByteCache.get(assetUrl);
  if (cached) return cached;
  let bytes: Uint8Array;
  if (testOverrides?.readAssetBytes) {
    bytes = await testOverrides.readAssetBytes(assetUrl);
  } else if (assetUrl.startsWith("asset:")) {
    const response = await fetch(assetUrl);
    if (!response.ok) throw new Error(`app-icon asset ${assetUrl}: HTTP ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  } else if (assetUrl.startsWith("file:")) {
    bytes = new Uint8Array(await fs.readFile(fileUrlToLocalPath(assetUrl)));
  } else {
    try {
      bytes = new Uint8Array(await fs.readFile(assetUrl));
    } catch {
      const response = await fetch(assetUrl);
      if (!response.ok) throw new Error(`app-icon asset ${assetUrl}: HTTP ${response.status}`);
      bytes = new Uint8Array(await response.arrayBuffer());
    }
  }
  assetByteCache.set(assetUrl, bytes);
  return bytes;
}

function currentOs(): string {
  return testOverrides?.os ?? platform.os;
}

/** Reactive id of the currently selected app icon. */
export const activeAppIconId = computed<AppIconId>(() => storedAppIcon());

/** Reactive bundled UI asset for the currently selected app icon (used in Settings / About). */
export const activeAppIconAsset = computed<ImageAsset>(() => appIconUiAsset(storedAppIcon()));

/**
 * Applies `id` to the host OS Dock (macOS) or taskbar/window (Windows).
 * Never throws; returns `false` on unsupported hosts or if superseded by a newer call.
 */
export async function applyAppIconToNative(
  id: AppIconId,
  options: { forceReset?: boolean } = {},
): Promise<boolean> {
  const seq = ++applySequence;
  const resolved: AppIconId = isAppIconId(id) ? id : DEFAULT_APP_ICON;
  try {
    const adapter = await loadNativeAdapter();
    if (!adapter || seq !== applySequence) return false;
    if (!adapter.isAppIconSupported()) return false;

    if (resolved === DEFAULT_APP_ICON) {
      if (!appliedCustomIcon && !options.forceReset) return true;
      const ok = adapter.resetAppIcon();
      appliedCustomIcon = false;
      return Boolean(ok);
    }

    const assetUrl = appIconAssetUrl(appIconNativeAsset(resolved, currentOs()));
    const bytes = await readAssetBytes(assetUrl);
    if (seq !== applySequence || bytes.byteLength === 0) return false;
    const ok = Boolean(adapter.setAppIcon(bytes));
    if (ok) appliedCustomIcon = true;
    return ok;
  } catch {
    return false;
  }
}

/** Persists a new app icon selection and updates the live Dock / taskbar icon immediately. */
export async function selectAppIcon(id: AppIconId): Promise<boolean> {
  if (!isAppIconId(id)) return false;
  setAppIconChoice(id);
  return applyAppIconToNative(id, { forceReset: id === DEFAULT_APP_ICON });
}

/** Synchronizes the live Dock / taskbar icon with the persisted preference during app startup. */
export async function syncAppIconFromPrefs(): Promise<boolean> {
  return applyAppIconToNative(storedAppIcon());
}

/** Tests: inject a mock native adapter, asset reader, or OS name (pass `null` to restore defaults). */
export function configureAppIconForTest(overrides: AppIconTestOverrides | null) {
  testOverrides = overrides;
  assetByteCache.clear();
  applySequence = 0;
  appliedCustomIcon = false;
}

/** Tests: clears cached native state and resets the stored app icon back to Classic. */
export function resetAppIconStoreForTest() {
  testOverrides = null;
  nativeModulePromise = undefined;
  assetByteCache.clear();
  applySequence = 0;
  appliedCustomIcon = false;
  setAppIconChoice(DEFAULT_APP_ICON);
}
