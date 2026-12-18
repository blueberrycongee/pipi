import { expect, test } from "nsh/test";
import { appIconAssetUrl, DEFAULT_APP_ICON } from "../lib/app-icons";
import {
  activeAppIconAsset,
  activeAppIconId,
  applyAppIconToNative,
  configureAppIconForTest,
  resetAppIconStoreForTest,
  selectAppIcon,
  syncAppIconFromPrefs,
} from "./app-icon";
import { setAppIconChoice, setPrefsPersistDebounceForTest } from "./prefs";

const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

test("selectAppIcon updates reactive state, fetches OS-specific asset, and resets on classic", async () => {
  setPrefsPersistDebounceForTest(0);
  resetAppIconStoreForTest();
  const readUrls: string[] = [];
  const setCalls: Uint8Array[] = [];
  let resetCalls = 0;

  configureAppIconForTest({
    os: "macos",
    readAssetBytes: async (url) => {
      readUrls.push(url);
      return FAKE_PNG;
    },
    adapter: {
      isAppIconSupported: () => true,
      setAppIcon: (bytes) => {
        setCalls.push(bytes);
        return true;
      },
      resetAppIcon: () => {
        resetCalls++;
        return true;
      },
    },
  });

  try {
    expect(activeAppIconId()).toBe(DEFAULT_APP_ICON);
    expect(appIconAssetUrl(activeAppIconAsset())).toContain("classic.png");

    const applied = await selectAppIcon("cobalt");
    expect(applied).toBe(true);
    expect(activeAppIconId()).toBe("cobalt");
    expect(appIconAssetUrl(activeAppIconAsset())).toContain("cobalt.png");
    expect(readUrls).toHaveLength(1);
    expect(readUrls[0]).toContain("cobalt-dock.png");
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]).toEqual(FAKE_PNG);
    expect(resetCalls).toBe(0);

    const reset = await selectAppIcon("classic");
    expect(reset).toBe(true);
    expect(activeAppIconId()).toBe("classic");
    expect(appIconAssetUrl(activeAppIconAsset())).toContain("classic.png");
    expect(resetCalls).toBe(1);
  } finally {
    resetAppIconStoreForTest();
  }
});

test("Windows selects full-bleed UI asset while unsupported hosts and native errors no-op safely", async () => {
  setPrefsPersistDebounceForTest(0);
  resetAppIconStoreForTest();
  const readUrls: string[] = [];

  configureAppIconForTest({
    os: "windows",
    readAssetBytes: async (url) => {
      readUrls.push(url);
      return FAKE_PNG;
    },
    adapter: {
      isAppIconSupported: () => true,
      setAppIcon: () => true,
      resetAppIcon: () => true,
    },
  });

  try {
    expect(await selectAppIcon("emerald")).toBe(true);
    expect(readUrls[0]).toContain("emerald.png");
    expect(readUrls[0]).not.toContain("-dock.png");

    configureAppIconForTest({
      os: "linux",
      adapter: {
        isAppIconSupported: () => false,
        setAppIcon: () => {
          throw new Error("should not be called when unsupported");
        },
        resetAppIcon: () => {
          throw new Error("should not be called when unsupported");
        },
      },
    });
    expect(await selectAppIcon("violet")).toBe(false);
    expect(activeAppIconId()).toBe("violet");

    configureAppIconForTest({
      os: "macos",
      readAssetBytes: async () => {
        throw new Error("read failed");
      },
      adapter: {
        isAppIconSupported: () => true,
        setAppIcon: () => true,
        resetAppIcon: () => true,
      },
    });
    expect(await selectAppIcon("crimson")).toBe(false);
    expect(activeAppIconId()).toBe("crimson");
  } finally {
    resetAppIconStoreForTest();
  }
});

test("syncAppIconFromPrefs skips default cold boot and restores non-default persisted icon", async () => {
  setPrefsPersistDebounceForTest(0);
  resetAppIconStoreForTest();
  let setCalls = 0;
  let resetCalls = 0;

  configureAppIconForTest({
    os: "macos",
    readAssetBytes: async () => FAKE_PNG,
    adapter: {
      isAppIconSupported: () => true,
      setAppIcon: () => {
        setCalls++;
        return true;
      },
      resetAppIcon: () => {
        resetCalls++;
        return true;
      },
    },
  });

  try {
    expect(await syncAppIconFromPrefs()).toBe(true);
    expect(setCalls).toBe(0);
    expect(resetCalls).toBe(0);

    setAppIconChoice("amber");
    expect(await syncAppIconFromPrefs()).toBe(true);
    expect(setCalls).toBe(1);
    expect(resetCalls).toBe(0);

    setAppIconChoice("classic");
    expect(await syncAppIconFromPrefs()).toBe(true);
    expect(resetCalls).toBe(1);
  } finally {
    resetAppIconStoreForTest();
  }
});

test("rapid icon switches discard stale in-flight asset reads so the latest selection wins", async () => {
  setPrefsPersistDebounceForTest(0);
  resetAppIconStoreForTest();
  const resolvers: Array<() => void> = [];
  const appliedLengths: number[] = [];

  configureAppIconForTest({
    os: "macos",
    readAssetBytes: (url) =>
      new Promise<Uint8Array>((resolve) => {
        const payload = url.includes("cobalt") ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]) : new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 3]);
        resolvers.push(() => resolve(payload));
      }),
    adapter: {
      isAppIconSupported: () => true,
      setAppIcon: (bytes) => {
        appliedLengths.push(bytes.byteLength);
        return true;
      },
      resetAppIcon: () => true,
    },
  });

  try {
    const first = applyAppIconToNative("cobalt");
    // Let the first call pass adapter resolution and enter `readAssetBytes`.
    await Promise.resolve();
    const second = applyAppIconToNative("matcha");
    await Promise.resolve();
    expect(resolvers).toHaveLength(2);
    // Resolve the newer request first, then the stale older one.
    resolvers[1]!();
    expect(await second).toBe(true);
    resolvers[0]!();
    expect(await first).toBe(false);
    expect(appliedLengths).toEqual([6]);
  } finally {
    resetAppIconStoreForTest();
  }
});
