import { expect, test } from "nsh/test";
import { resolveUserDisplayName } from "./user-name";

const resolver = (values: Record<string, string>) => resolveUserDisplayName((key) => values[key]);

test("uses the macOS / Linux account name and formats a lowercase token", () => {
  expect(resolver({ USER: "andywu" })).toBe("Andywu");
  expect(resolver({ USER: "andy.wu" })).toBe("Andy Wu");
});

test("strips a Windows domain prefix and prefers USERNAME", () => {
  expect(resolver({ USERNAME: "CONTOSO\\andywu" })).toBe("Andywu");
  expect(resolver({ USER: "root", USERNAME: "SLEEPY\\maya.lin" })).toBe("Maya Lin");
});

test("falls back to USERPROFILE and HOME basenames", () => {
  expect(resolver({ USERPROFILE: "C:\\Users\\Andy Wu" })).toBe("Andy Wu");
  expect(resolver({ HOME: "/home/andywu" })).toBe("Andywu");
});

test("skips generic account names and keeps looking for a useful fallback", () => {
  for (const generic of ["root", "administrator", "admin", "user"]) {
    expect(resolver({ USER: generic })).toBeUndefined();
  }
  expect(resolver({ USER: "root", LOGNAME: "linuxuser" })).toBe("Linuxuser");
});

test("omits the greeting name when the environment is empty or unusable", () => {
  expect(resolver({})).toBeUndefined();
  expect(resolver({ USER: "   ", HOME: "/" })).toBeUndefined();
});
