import { expect, test } from "nsh/test";
import { NoPickerError, runDesktopPicker } from "./backend";

// Linux's picker fallback chain: an absent binary falls through, a picker that
// opened and was cancelled does not spawn a second panel.
//
//   nsh test store/backend.test.ts

const enoent = () => Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });

test("a cancelled zenity pick ends the chain instead of opening kdialog", async () => {
  const calls: string[] = [];
  const picked = await runDesktopPicker(
    [
      ["zenity", ["--file-selection"]],
      ["kdialog", ["--getopenfilename"]],
    ],
    async (command) => {
      calls.push(command);
      return { code: 1, stdout: "" };
    },
  );
  expect(picked).toBe("");
  expect(calls).toEqual(["zenity"]);
});

test("an absent picker binary falls through to the next one", async () => {
  const calls: string[] = [];
  const picked = await runDesktopPicker(
    [
      ["zenity", ["--file-selection"]],
      ["kdialog", ["--getopenfilename"]],
    ],
    async (command) => {
      calls.push(command);
      if (command === "zenity") throw new Error("spawn zenity ENOENT");
      return { code: 0, stdout: "/home/pip/Pictures/wall.png\n" };
    },
  );
  expect(picked).toBe("/home/pip/Pictures/wall.png");
  expect(calls).toEqual(["zenity", "kdialog"]);
});

test("when every picker binary is absent the caller hears NoPickerError", async () => {
  const attempt = runDesktopPicker(
    [
      ["zenity", ["--file-selection"]],
      ["kdialog", ["--getopenfilename"]],
    ],
    async () => {
      throw enoent();
    },
  );
  await expect(attempt).rejects.toThrow("no desktop picker available");
  await attempt.catch((error) => {
    expect(error instanceof NoPickerError).toBe(true);
  });
});

test("a launch failure other than ENOENT is not mistaken for a missing picker", async () => {
  const calls: string[] = [];
  const denied = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
  await expect(
    runDesktopPicker(
      [
        ["zenity", ["--file-selection"]],
        ["kdialog", ["--getopenfilename"]],
      ],
      async (command) => {
        calls.push(command);
        throw denied;
      },
    ),
  ).rejects.toThrow("spawn EACCES");
  expect(calls).toEqual(["zenity"]);
});
