import { batch, platform, signal } from "nsh";
import type { PresetId } from "../lib/persona-presets";
import { currentView, leaveStage, openCreateStage } from "../store/app";
import { MAX_GROUP_MEMBERS } from "./create-sheet-model";

/** Where the one panel stands: the browse list, one draft being configured, or the bots this Mac already has. */
export type CreateSheetView = "browse" | "configure" | "import";

/** The configure step's second-level disclosure surface: summary, look picker, or engine picker. */
export type CreateConfigSubView = "main" | "look" | "engine";

/** What the configure view is building; its name arrives live from the form. */
export interface CreateDraft {
  kind: "blank" | "preset";
  presetId?: PresetId;
  /** A name the user typed into the `To:` field before there was a row for it. */
  name: string;
}

/** The one open flag every entry (sidebar `+`, rail `+`, group section `+`, ⌘N, palette) writes. */
export const createSheetOpen = signal(false);
export const createSheetView = signal<CreateSheetView>("browse");
/** The people on the line — the only thing that decides whether the footer makes a chat or a group. */
export const createChips = signal<string[]>([]);
export const createQuery = signal("");
export const createDraft = signal<CreateDraft | undefined>(undefined);
export const createSheetIntent = signal<"group" | undefined>(undefined);
/** Which configure sub-view is visible; leaving configure always folds it back to the summary. */
export const createConfigSubView = signal<CreateConfigSubView>("main");

function syncCreateStage() {
  if (!platform.desktop || !createSheetOpen()) return;
  const draft = createDraft();
  openCreateStage({
    view: createSheetView(),
    ...(draft?.kind === "preset" && draft.presetId ? { presetId: draft.presetId } : {}),
    ...(draft?.kind === "blank" ? { nameDraft: draft.name } : {}),
    chips: createChips(),
    ...(createSheetIntent() ? { intent: createSheetIntent() } : {}),
  });
}

export function openCreate(options: { presetId?: PresetId; name?: string; view?: CreateSheetView; chips?: string[]; intent?: "group" } = {}) {
  createSheetIntent.set(options.intent);
  const initialChips = Array.isArray(options.chips)
    ? [...new Set(options.chips.filter(Boolean))].slice(0, MAX_GROUP_MEMBERS)
    : [];
  createChips.set(initialChips);
  createQuery.set("");
  createConfigSubView.set("main");
  if (options.presetId) {
    choosePreset(options.presetId);
    return;
  }
  if (options.view === "configure") {
    chooseBlank(options.name ?? "");
    return;
  }
  createDraft.set(undefined);
  createSheetView.set(options.view ?? "browse");
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function chooseBlank(name: string) {
  createConfigSubView.set("main");
  createDraft.set({ kind: "blank", name });
  createSheetView.set("configure");
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function choosePreset(presetId: PresetId) {
  createConfigSubView.set("main");
  createDraft.set({ kind: "preset", presetId, name: "" });
  createSheetView.set("configure");
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function showImport() {
  createConfigSubView.set("main");
  createSheetView.set("import");
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function backToBrowse() {
  createConfigSubView.set("main");
  createDraft.set(undefined);
  createSheetView.set("browse");
  syncCreateStage();
}

export function closeCreate() {
  createSheetOpen.set(false);
  createConfigSubView.set("main");
  createSheetView.set("browse");
  createChips.set([]);
  createQuery.set("");
  createDraft.set(undefined);
  createSheetIntent.set(undefined);
  if (platform.desktop && currentView().name === "create") leaveStage();
}

export function toggleChip(personaId: string) {
  createChips.update((current) =>
    current.includes(personaId) ? current.filter((id) => id !== personaId) : current.length >= MAX_GROUP_MEMBERS ? current : [...current, personaId],
  );
  syncCreateStage();
}

export function removeChip(personaId: string) {
  createChips.update((current) => current.filter((id) => id !== personaId));
  syncCreateStage();
}
