import { expect, test } from "nsh/test";
import { COAT_IDS } from "../mascot/geometry";
import { resolvePersonaCoat, unusedPersonaCoat } from "./persona-coat";

test("persona coats resolve by explicit choice, default inheritance, then stable non-ghost fallback", () => {
  expect(resolvePersonaCoat({ personaId: "default" }, "ghost")).toBe("ghost");
  expect(resolvePersonaCoat({ personaId: "default", coat: "blue" }, "ghost")).toBe("blue");

  const nova = resolvePersonaCoat({ personaId: "nova" }, "ghost");
  expect(nova).not.toBe("ghost");
  expect(COAT_IDS.includes(nova)).toBe(true);
  expect(resolvePersonaCoat({ personaId: "nova" }, "calico")).toBe(nova);
  expect(resolvePersonaCoat({ personaId: "nova", coat: "shiba" }, "ghost")).toBe("shiba");
});

test("unusedPersonaCoat avoids coats already worn, including deterministic fallbacks", () => {
  const existing = [{ personaId: "default" }, { personaId: "nova" }, { personaId: "orbit" }];
  const worn = new Set(existing.map((persona) => resolvePersonaCoat(persona, "ghost")));
  const next = unusedPersonaCoat(existing, "ghost");
  expect(next).not.toBe("ghost");
  expect(worn.has(next)).toBe(false);
  expect(unusedPersonaCoat(existing, "ghost")).toBe(next);
  expect(unusedPersonaCoat(existing, "ghost", "research")).not.toBe("ghost");
  expect(worn.has(unusedPersonaCoat(existing, "ghost", "research"))).toBe(false);
});
