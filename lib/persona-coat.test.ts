import { expect, test } from "nsh/test";
import { CLASSIC_COAT_IDS, COAT_IDS, isClassicCoat, MODERN_COAT_IDS } from "../mascot/geometry";
import { resolvePersonaCoat, unusedPersonaCoat } from "./persona-coat";

test("persona coats resolve by explicit choice, default inheritance, then stable non-ghost fallback", () => {
  expect(resolvePersonaCoat({ personaId: "default" }, "ghost")).toBe("ghost");
  expect(resolvePersonaCoat({ personaId: "default" }, "classic-siamese")).toBe("classic-siamese");
  expect(resolvePersonaCoat({ personaId: "default", coat: "blue" }, "ghost")).toBe("blue");
  expect(resolvePersonaCoat({ personaId: "default", coat: "classic-siamese" }, "ghost")).toBe("classic-siamese");

  const nova = resolvePersonaCoat({ personaId: "nova" }, "ghost");
  expect(nova).not.toBe("ghost");
  expect(COAT_IDS.includes(nova)).toBe(true);
  expect(MODERN_COAT_IDS.includes(nova as (typeof MODERN_COAT_IDS)[number])).toBe(true);
  expect(isClassicCoat(nova)).toBe(false);
  expect(resolvePersonaCoat({ personaId: "nova" }, "calico")).toBe(nova);
  expect(resolvePersonaCoat({ personaId: "nova", coat: "shiba" }, "ghost")).toBe("shiba");
  for (const classicId of CLASSIC_COAT_IDS) {
    expect(resolvePersonaCoat({ personaId: "nova", coat: classicId }, "ghost")).toBe(classicId);
  }
});

test("unusedPersonaCoat avoids coats already worn and only auto-assigns modern non-ghost coats", () => {
  const existing = [{ personaId: "default" }, { personaId: "nova" }, { personaId: "orbit" }];
  const worn = new Set(existing.map((persona) => resolvePersonaCoat(persona, "ghost")));
  const next = unusedPersonaCoat(existing, "ghost");
  expect(next).not.toBe("ghost");
  expect(isClassicCoat(next)).toBe(false);
  expect(worn.has(next)).toBe(false);
  expect(unusedPersonaCoat(existing, "ghost")).toBe(next);
  const preferred = unusedPersonaCoat(existing, "ghost", "research");
  expect(preferred).not.toBe("ghost");
  expect(isClassicCoat(preferred)).toBe(false);
  expect(worn.has(preferred)).toBe(false);

  // Even when every modern assignable coat is worn, fallback stays within the modern set.
  const saturated = MODERN_COAT_IDS.map((coat, i) => ({ personaId: `agent-${i}`, coat }));
  const fallback = unusedPersonaCoat(saturated, "classic-siamese");
  expect(fallback).not.toBe("ghost");
  expect(isClassicCoat(fallback)).toBe(false);
});
