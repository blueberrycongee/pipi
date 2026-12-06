import { signal, Storage } from "nsh";
import { tr } from "../lib/i18n";
import { pairWithLink } from "../remote/store";
import { toast } from "../store/app";

/** The exact `nsh-extra/scanner` surface pipi uses, injectable for headless tests. */
export interface ScannerProviderLike {
  available(): Promise<boolean> | boolean;
  scan(options: { formats: ["qr"]; prompt?: string }): Promise<{ value: string; format: string } | null>;
}

let providerOverride: ScannerProviderLike | null | undefined;
let nativeExtraLoading: Promise<Record<string, unknown> | undefined> | undefined;

async function nativeExtra(): Promise<Record<string, unknown> | undefined> {
  nativeExtraLoading ??= import("nsh-extra").then((module) => module as unknown as Record<string, unknown>).catch(() => undefined);
  return nativeExtraLoading;
}
const available = signal<boolean | undefined>(undefined);
const TEST_SCAN_KEY = "pipi.test.scannerResult.v1";

export const scannerAvailable = () => available();

/** Test hook: undefined restores runtime detection, null forces unavailable. */
export function configureScannerProviderForTests(provider: ScannerProviderLike | null | undefined) {
  providerOverride = provider;
  available.set(undefined);
}

async function detectedScanner(): Promise<ScannerProviderLike | undefined> {
  if (providerOverride !== undefined) return providerOverride ?? undefined;
  const official = (await nativeExtra())?.Scanner;
  if (official && typeof official === "object") return official as ScannerProviderLike;
  const globe = globalThis as Record<string, unknown>;
  for (const key of ["__nshExtraScanner", "Scanner"]) {
    const value = globe[key];
    if (value && typeof value === "object") return value as ScannerProviderLike;
  }
  const extra = globe.nshExtra as Record<string, unknown> | undefined;
  const scanner = extra?.Scanner ?? extra?.scanner;
  if (scanner && typeof scanner === "object") return scanner as ScannerProviderLike;
  const nsh = globe.nsh as Record<string, unknown> | undefined;
  const nested = nsh?.Scanner ?? nsh?.scanner;
  if (nested && typeof nested === "object") return nested as ScannerProviderLike;
  return undefined;
}

function usableScanner(provider: ScannerProviderLike | undefined): provider is ScannerProviderLike {
  return Boolean(provider && typeof provider.available === "function" && typeof provider.scan === "function");
}

/** Probes the optional native module once per app surface; failure means fallback-only. */
async function storedTestScan() {
  try {
    const value = await Storage.getItem(TEST_SCAN_KEY);
    return value && /^pipi:\/\/pair\?|^https:\/\//i.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function probeScanner() {
  if (await storedTestScan()) {
    available.set(true);
    return true;
  }
  const provider = await detectedScanner();
  if (!usableScanner(provider)) {
    available.set(false);
    return false;
  }
  try {
    const yes = Boolean(await provider.available());
    available.set(yes);
    return yes;
  } catch {
    available.set(false);
    return false;
  }
}

/** Scans one pairing QR and hands the exact link to the established pairing flow. */
export async function scanPairingLink(): Promise<boolean> {
  const stored = await storedTestScan();
  if (stored) {
    return pairWithLink(stored);
  }
  const provider = await detectedScanner();
  if (!usableScanner(provider) || !(await probeScanner())) {
    toast("warning", tr("QR scanning is not available. Paste the pairing link instead.", "无法使用扫码，请改为粘贴配对链接。"));
    return false;
  }
  try {
    const result = await provider.scan({ formats: ["qr"], prompt: tr("Scan the pairing QR code shown on your computer", "扫描电脑上显示的配对二维码") });
    if (!result?.value) return false;
    if (!/^(pipi:\/\/pair\?|https:\/\/[^\s]+\/pair(?:\/|\?))/i.test(result.value.trim())) {
      toast("error", tr("That QR code is not a pipi pairing link.", "这个二维码不是 pipi 配对链接。"));
      return false;
    }
    if (!pairWithLink(result.value.trim())) {
      toast("error", tr("That pairing link is not valid. Show a fresh code on your computer.", "配对链接无效，请在电脑上重新生成。"));
      return false;
    }
    return true;
  } catch (error) {
    toast("error", `${tr("QR scanning failed", "扫码失败")}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
