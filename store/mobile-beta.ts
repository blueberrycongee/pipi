import { platform, signal } from "nsh";
import * as fs from "fs/promises";
import { env } from "../lib/env";
import { joinPath, parentPathOf, trimTrailingPathSeparators } from "../lib/file-path";
import { backend } from "./backend";

/**
 * Desktop Mobile Beta gate: fail-closed for every ordinary desktop user.
 * The phone app is not governed by it; on a desktop the remote/mesh surface
 * exists only after an explicit environment, hidden-panel, or CLI unlock.
 */
export type MobileBetaSource = "platform" | "env" | "config" | "default";

const CODE = "pipi-mobile";
const persisted = signal<boolean | undefined>(undefined);
const loaded = signal(false);
let loading: Promise<void> | undefined;
let overriddenForTests = false;

function envOverride(): boolean | undefined {
  const raw = env("PIPI_MOBILE_BETA")?.trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return undefined;
}

function betaFile(): string {
  return joinPath(trimTrailingPathSeparators(backend().dataDir()), "mobile-beta.json");
}

/** Whether the desktop beta surface is open. Phones always use their mobile UI. */
export function mobileBetaEnabled(): boolean {
  if (!platform.desktop) return true;
  const forced = envOverride();
  if (forced !== undefined) return forced;
  return persisted() === true;
}

/** Where the current gate decision comes from. */
export function mobileBetaSource(): MobileBetaSource {
  if (!platform.desktop) return "platform";
  if (envOverride() !== undefined) return "env";
  if (persisted() !== undefined) return "config";
  return "default";
}

export const mobileBetaLoaded = () => loaded();

async function readPersistedValue(): Promise<boolean | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(betaFile(), "utf8")) as { enabled?: unknown };
    if (typeof parsed.enabled === "boolean") return parsed.enabled;
  } catch {
    // Fail closed.
  }
  return undefined;
}

/** Reads the CLI/shared flag. Absent or unreadable state is deliberately off. */
export async function loadMobileBeta(): Promise<void> {
  if (!platform.desktop) {
    loaded.set(true);
    return;
  }
  if (loaded()) return;
  loading ??= (async () => {
    const value = await readPersistedValue();
    persisted.set(value);
    loaded.set(true);
  })();
  await loading;
}

/** Re-reads `<dataDir>/mobile-beta.json` so a CLI toggle takes effect without restarting the app. */
export async function reloadMobileBeta(): Promise<boolean> {
  if (!platform.desktop || overriddenForTests) return false;
  const before = mobileBetaEnabled();
  const value = await readPersistedValue();
  persisted.set(value);
  loaded.set(true);
  return mobileBetaEnabled() !== before;
}

async function writeEnabled(enabled: boolean): Promise<void> {
  const file = betaFile();
  await fs.mkdir(parentPathOf(file), { recursive: true }).catch(() => undefined);
  const body = `${JSON.stringify({ version: 1, enabled, updatedAt: Date.now() }, null, 2)}\n`;
  await fs.writeFile(file, body);
  overriddenForTests = false;
  persisted.set(enabled);
  loaded.set(true);
}

/** The hidden-panel beta phrase. */
export function verifyMobileBetaCode(code?: string): boolean {
  return (code ?? "").trim() === CODE;
}

/** Unlocks the beta with the phrase; environment `PIPI_MOBILE_BETA=0` still wins. */
export async function unlockMobileBeta(code?: string): Promise<boolean> {
  if (!verifyMobileBetaCode(code)) return false;
  await writeEnabled(true);
  return envOverride() !== false;
}

/** Explicitly opens or closes the persisted desktop gate. */
export async function setMobileBetaEnabled(on: boolean): Promise<void> {
  await writeEnabled(on);
}

/** Test-only reset: the next load reads the file again. */
export function resetMobileBetaForTests(): void {
  overriddenForTests = false;
  persisted.set(undefined);
  loaded.set(false);
  loading = undefined;
}

/** Test-only direct state, for harnesses covering the already-unlocked beta UI. */
export function setMobileBetaUnlockedForTests(enabled: boolean): void {
  overriddenForTests = true;
  persisted.set(enabled);
  loaded.set(true);
  loading = undefined;
}
