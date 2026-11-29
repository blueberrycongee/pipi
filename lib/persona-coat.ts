import { COAT_IDS, isCoat, type CoatId } from "../mascot/geometry";

/**
 * The order new personas are offered: cat and dog coats alternate so a row of
 * freshly created agents reads as individuals before a word does. `ghost` stays
 * the default Pip's own coat and is never assigned here.
 */
const ASSIGNABLE_COATS = [
  "ginger",
  "shiba",
  "siamese",
  "husky",
  "blue",
  "golden",
  "cow",
  "border",
  "black",
  "shepherd",
  "calico",
  "dalmatian",
  "rottweiler",
] as const satisfies readonly CoatId[];

const assignable = ASSIGNABLE_COATS.filter((id) => COAT_IDS.includes(id));

/** Stable FNV-1a hash: the same persona id receives the same fallback on every launch. */
export function personaHash(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export interface PersonaCoatSource {
  personaId?: string;
  coat?: string;
}

/** The coat a persona record visually wears: explicit choice, then Pip's global coat for default, then a stable non-ghost fallback. */
export function resolvePersonaCoat(persona: PersonaCoatSource | undefined, globalCoat: CoatId): CoatId {
  if (!persona) return globalCoat;
  if (isCoat(persona.coat)) return persona.coat;
  const id = persona.personaId || "default";
  if (id === "default") return globalCoat;
  return assignable[personaHash(id) % assignable.length] ?? globalCoat;
}

/** The first assignable coat no existing persona currently wears, or a deterministic repeat once every coat is taken. */
export function unusedPersonaCoat(existing: readonly PersonaCoatSource[], globalCoat: CoatId, preference = ""): CoatId {
  const used = new Set(existing.map((persona) => resolvePersonaCoat(persona, globalCoat)));
  const start = preference ? personaHash(preference) % assignable.length : 0;
  for (let index = 0; index < assignable.length; index++) {
    const id = assignable[(start + index) % assignable.length];
    if (!used.has(id)) return id;
  }
  const key = existing.map((persona) => persona.personaId || "default").sort().join("\n");
  return assignable[personaHash(`every-coat:${key}`) % assignable.length] ?? globalCoat;
}
