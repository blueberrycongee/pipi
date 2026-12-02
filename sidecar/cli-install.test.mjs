import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { cliShimScript, installPipiCli, pathListIncludes, posixShellQuote, windowsBatchQuote, windowsCliBinDir } from "./cli-install.mjs";

const execFileAsync = promisify(execFile);

test("POSIX shell quoting keeps spaces, dollars, backticks and single quotes literal", () => {
  assert.equal(posixShellQuote(`/tmp/a'b $HOME \`x\``), "'/tmp/a'\\''b $HOME `x`'");
});

test("Windows batch quoting doubles percent signs inside literal paths", () => {
  assert.equal(windowsBatchQuote(String.raw`C:\Users\Jane Doe%\node.exe`), String.raw`"C:\Users\Jane Doe%%\node.exe"`);
});

test("PATH membership compares Windows paths case-insensitively and ignores trailing slashes", () => {
  assert.equal(
    pathListIncludes("C:\\Windows;C:\\Users\\Jane\\AppData\\Roaming\\npm\\", "c:/users/jane/appdata/roaming/npm", "win32"),
    true,
  );
  assert.equal(pathListIncludes("/usr/bin:/home/u/.local/bin/", "/home/u/.local/bin", "linux"), true);
  assert.equal(pathListIncludes("/usr/bin", "/home/u/.local/bin", "linux"), false);
});

test("Windows CLI bin prefers npm's user bin when it is already on PATH", () => {
  const env = {
    APPDATA: String.raw`C:\Users\Jane\AppData\Roaming`,
    LOCALAPPDATA: String.raw`C:\Users\Jane\AppData\Local`,
    PATH: String.raw`C:\Windows;C:\Users\Jane\AppData\Roaming\npm`,
  };
  assert.equal(windowsCliBinDir(String.raw`C:\Users\Jane`, env), String.raw`C:\Users\Jane\AppData\Roaming\npm`);
});

test("Windows CLI bin falls back to a conventional per-user Programs directory", () => {
  const env = {
    APPDATA: String.raw`C:\Users\Jane\AppData\Roaming`,
    LOCALAPPDATA: String.raw`C:\Users\Jane\AppData\Local`,
    PATH: String.raw`C:\Windows`,
  };
  assert.equal(windowsCliBinDir(String.raw`C:\Users\Jane`, env), String.raw`C:\Users\Jane\AppData\Local\Programs\pipi`);
});

test("Windows pipi.cmd embeds the real node and CLI, with home only as a PIPI_HOME fallback", () => {
  const script = cliShimScript({
    nodePath: String.raw`C:\Node 22%\node.exe`,
    cliPath: String.raw`C:\Program Files\pipi\pipi-cli.mjs`,
    home: String.raw`D:\pipi home%`,
    platform: "win32",
  });
  assert.equal(
    script,
    String.raw`@echo off` +
      "\r\n" +
      String.raw`if not defined PIPI_HOME set "PIPI_HOME=D:\pipi home%%"` +
      "\r\n" +
      String.raw`"C:\Node 22%%\node.exe" "C:\Program Files\pipi\pipi-cli.mjs" %*` +
      "\r\n" +
      String.raw`exit /b %ERRORLEVEL%` +
      "\r\n",
  );
  assert.ok(!script.includes("--home"), "the shim must not pin an unoverridable positional --home");
});

test("POSIX pipi shim embeds the resolved node executable and survives hostile home paths", async (t) => {
  if (process.platform === "win32") return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi cli ' $"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home dir $x 'q'");
  fs.mkdirSync(home, { recursive: true });
  const cliPath = path.join(tmp, "fake cli.js");
  fs.writeFileSync(cliPath, `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), home: process.env.PIPI_HOME || null }))\n`);

  const installed = await installPipiCli({
    home,
    cliPath,
    platform: process.platform,
    env: { HOME: home, PATH: "" },
  });
  assert.equal(installed.path, path.join(home, ".local", "bin", "pipi"));
  assert.equal(installed.onPath, false);
  assert.ok(installed.pathHint.includes("PATH"));

  const shim = fs.readFileSync(installed.path, "utf8");
  assert.ok(!shim.includes("exec node "), "the shim must not depend on a bare node lookup");
  assert.ok(!shim.includes("--home"), "the shim must not pin an unoverridable positional --home");
  assert.ok(fs.statSync(installed.path).mode & 0o111, "the shim is executable");

  const run = async (args, env = {}) => {
    const { stdout } = await execFileAsync(installed.path, args, { env: { ...process.env, ...env } });
    return JSON.parse(stdout);
  };
  assert.deepEqual(await run(["hello world"], { PIPI_HOME: "" }), { args: ["hello world"], home }, "the install-time home is only the fallback");
  assert.deepEqual(await run(["hello world"], { PIPI_HOME: "/tmp/inherited-home" }), { args: ["hello world"], home: "/tmp/inherited-home" }, "an inherited PIPI_HOME wins over the shim default");
  assert.deepEqual(await run(["--home", "/tmp/manual-home", "hello world"], { PIPI_HOME: "" }), { args: ["--home", "/tmp/manual-home", "hello world"], home }, "an explicit --home passes through untouched for the CLI's last-wins parser");
});
