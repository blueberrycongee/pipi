import assert from "node:assert/strict";
import test from "node:test";
import { alternateDaemonHomes, daemonHome, daemonHomeCandidates, desktopAppDaemonHome } from "./daemon-client.mjs";

const fsWith = (files) => ({ existsSync: (file) => files.includes(file) });

test("desktopAppDaemonHome follows each platform's application data directory", () => {
  assert.equal(desktopAppDaemonHome("darwin", { HOME: "/Users/u" }), "/Users/u/Library/Application Support/dev.pipi.app/daemon");
  assert.equal(desktopAppDaemonHome("linux", { HOME: "/home/u" }), "/home/u/.local/share/dev.pipi.app/daemon");
  assert.equal(desktopAppDaemonHome("linux", { HOME: "/home/u", XDG_DATA_HOME: "/xdg" }), "/xdg/dev.pipi.app/daemon");
  assert.equal(
    desktopAppDaemonHome("win32", { USERPROFILE: String.raw`C:\Users\u` }),
    String.raw`C:\Users\u\AppData\Roaming\dev.pipi.app\daemon`,
  );
  assert.equal(
    desktopAppDaemonHome("win32", { USERPROFILE: String.raw`C:\Users\u`, APPDATA: String.raw`D:\Roaming` }),
    String.raw`D:\Roaming\dev.pipi.app\daemon`,
  );
});

test("daemonHome prefers an explicit home over PIPI_HOME and desktop auto-detection", () => {
  const env = { HOME: "/home/u", PIPI_HOME: "/env-home" };
  const desktop = desktopAppDaemonHome("linux", env);
  const fs = fsWith([`${desktop}/daemon.json`]);
  assert.equal(daemonHome("/explicit", { env, platform: "linux", fs }), "/explicit");
});

test("daemonHome honors PIPI_HOME before desktop auto-detection", () => {
  const env = { HOME: "/home/u", PIPI_HOME: "/env-home" };
  const desktop = desktopAppDaemonHome("linux", env);
  const fs = fsWith([`${desktop}/daemon.json`]);
  assert.equal(daemonHome(undefined, { env, platform: "linux", fs }), "/env-home");
});

test("daemonHome auto-detects the desktop app daemon from daemon.json or the session registry", () => {
  const env = { HOME: "/Users/u" };
  const desktop = desktopAppDaemonHome("darwin", env);
  assert.equal(daemonHome(undefined, { env, platform: "darwin", fs: fsWith([`${desktop}/daemon.json`]) }), desktop);
  assert.equal(daemonHome(undefined, { env, platform: "darwin", fs: fsWith([`${desktop}/sessions.jsonl`]) }), desktop);
});

test("daemonHome falls back to ~/.pipi when no desktop daemon state exists", () => {
  const env = { HOME: "/home/u", PIPI_HOME: "" };
  assert.equal(daemonHome(undefined, { env, platform: "linux", fs: fsWith([]) }), "/home/u/.pipi");
});

test("daemon home candidates expose the other well-known home for CLI warnings", () => {
  const env = { HOME: "/Users/u" };
  const desktop = "/Users/u/Library/Application Support/dev.pipi.app/daemon";
  const legacy = "/Users/u/.pipi";
  assert.deepEqual(daemonHomeCandidates({ env, platform: "darwin" }), [desktop, legacy]);
  assert.deepEqual(alternateDaemonHomes(desktop, { env, platform: "darwin" }), [legacy]);
  assert.deepEqual(alternateDaemonHomes(legacy, { env, platform: "darwin" }), [desktop]);
});
