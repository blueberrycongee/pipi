import { batch, platform, signal } from "nsh";
import type { PresetId } from "../lib/persona-presets";
import { currentView, leaveStage, openCreateStage } from "../store/app";
import { MAX_GROUP_MEMBERS } from "./create-sheet-model";

/** The three top-level creation flows: New Super Agent (with inline template strip), New Group, or Import. */
export type CreateSheetView = "agent" | "group" | "import";

/** What the New Super Agent view is building: blank or one of the built-in presets selected in place. */
export interface CreateDraft {
  kind: "blank" | "preset";
  presetId?: PresetId;
  name: string;
}

/** Shared state written by every creation entry (sidebar `+` menu, rail `+` menu, ⌘K palette, context menu, mobile `+`). */
export const createSheetOpen = signal(false);
export const createSheetView = signal<CreateSheetView>("agent");
/** Selected Super Agent personaIds for the group creation checklist. */
export const createChips = signal<string[]>([]);
export const createDraft = signal<CreateDraft | undefined>(undefined);

function syncCreateStage() {
  if (!platform.desktop || !createSheetOpen()) return;
  const draft = createDraft();
  openCreateStage({
    view: createSheetView(),
    ...(draft?.kind === "preset" && draft.presetId ? { presetId: draft.presetId } : {}),
    ...(draft?.kind === "blank" && draft.name ? { nameDraft: draft.name } : {}),
    ...(createChips().length ? { chips: createChips() } : {}),
  });
}

export function openCreate(options: {
  view?: CreateSheetView;
  presetId?: PresetId;
  name?: string;
  chips?: string[];
  intent?: "group";
} = {}) {
  const initialChips = Array.isArray(options.chips)
    ? [...new Set(options.chips.filter(Boolean))].slice(0, MAX_GROUP_MEMBERS)
    : [];
  createChips.set(initialChips);
  if (options.presetId) {
    choosePreset(options.presetId);
    return;
  }
  const view: CreateSheetView =
    options.intent === "group" || initialChips.length > 0
      ? "group"
      : (options.view ?? "agent");
  if (view === "agent") {
    createDraft.set({ kind: "blank", name: options.name ?? "" });
  } else {
    createDraft.set(undefined);
  }
  createSheetView.set(view);
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function chooseBlank(name = "") {
  createDraft.set({ kind: "blank", name });
  createSheetView.set("agent");
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function choosePreset(presetId: PresetId) {
  createDraft.set({ kind: "preset", presetId, name: "" });
  createSheetView.set("agent");
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function showGroup(chips: string[] = []) {
  const initialChips = [...new Set(chips.filter(Boolean))].slice(0, MAX_GROUP_MEMBERS);
  createChips.set(initialChips);
  createDraft.set(undefined);
  createSheetView.set("group");
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function showImport() {
  createDraft.set(undefined);
  createSheetView.set("import");
  batch(() => {
    createSheetOpen.set(true);
    syncCreateStage();
  });
}

export function closeCreate() {
  createSheetOpen.set(false);
  createSheetView.set("agent");
  createChips.set([]);
  createDraft.set(undefined);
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
