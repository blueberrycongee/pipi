import { expect, test } from "nsh/test";
import { AudioHysteresis, LISTENING_TIMING, parsePmsetAudioAssertions } from "./audio-probe";

//   nsh test lib/audio-probe.test.ts

const HEADER = `2026-12-04 02:06:15 +0800
Assertion status system-wide:
   BackgroundTask                 0
   PreventUserIdleSystemSleep     1
Listed by owning process:
   pid 412(WindowServer): [0x0000a1b200018000] 01:02:03 UserIsActive named: "com.apple.iohideventsystem.queue.tickle"
	Timeout will fire in 120 secs Action=TimeoutActionRelease
   pid 340(powerd): [0x0000a1b300018001] 00:00:12 PreventUserIdleSystemSleep named: "Powerd - Prevent sleep while display is on"
`;

const out = (pid: number, device = "BuiltInSpeakerDevice") => `   pid 532(coreaudiod): [0x001eca9e00018fc4] 02:06:15 PreventUserIdleSystemSleep named: "com.apple.audio.${device}.context.preventuseridlesleep"
	Created for PID: ${pid}.
	Resources: audio-out ${device}
`;

const input = (pid: number) => `   pid 532(coreaudiod): [0x001eca9e00018fc5] 00:00:40 PreventUserIdleSystemSleep named: "com.apple.audio.BuiltInMicrophoneDevice.context.preventuseridlesleep"
	Created for PID: ${pid}.
	Resources: audio-in BuiltInMicrophoneDevice
`;

const FOOTER = `Kernel Assertions: 0x4=USB
   id=500  level=255 0x4=USB mod=01/01/1970, 08:00 description=com.apple.usb.externaldevice.14100000 owner=AppleUSBXHCIPort
Idle sleep preventers: IODisplayWrangler
`;

test("a running coreaudiod output is music", () => {
  expect(parsePmsetAudioAssertions(HEADER + out(13009) + FOOTER)).toEqual({ playing: true, hasAudioOut: true, hasAudioIn: false });
  expect(parsePmsetAudioAssertions(HEADER + out(13009, "AirPods-Pro-BT") + FOOTER).playing).toBe(true);
});

test("no audio assertions, empty or malformed output is silence", () => {
  expect(parsePmsetAudioAssertions(HEADER + FOOTER)).toEqual({ playing: false, hasAudioOut: false, hasAudioIn: false });
  expect(parsePmsetAudioAssertions("No assertions.\n").playing).toBe(false);
  expect(parsePmsetAudioAssertions("").playing).toBe(false);
  expect(parsePmsetAudioAssertions("Resources: audio-out Speaker\n\tgarbage(\n").playing).toBe(false);
  // audio-out mentioned by another owner is not coreaudiod's.
  expect(parsePmsetAudioAssertions(out(1).replace("coreaudiod", "someapp")).playing).toBe(false);
});

test("an input alongside the output (a call, a meeting, dictation) is never music", () => {
  expect(parsePmsetAudioAssertions(HEADER + out(13009) + input(20111) + FOOTER)).toEqual({ playing: false, hasAudioOut: true, hasAudioIn: true });
  expect(parsePmsetAudioAssertions(HEADER + input(20111) + out(13009)).playing).toBe(false);
  expect(parsePmsetAudioAssertions(HEADER + input(20111)).playing).toBe(false);
});

test("an output created for an excluded process does not count, another player still does", () => {
  expect(parsePmsetAudioAssertions(HEADER + out(777) + FOOTER, { excludePids: [777] }).playing).toBe(false);
  expect(parsePmsetAudioAssertions(HEADER + out(777) + out(13009) + FOOTER, { excludePids: [777] }).playing).toBe(true);
  expect(parsePmsetAudioAssertions(HEADER + out(13009), { excludePids: [777] }).playing).toBe(true);
});

test("a short chime never puts the headphones on; a held output does at the enter hold", () => {
  const h = new AudioHysteresis();
  expect(h.update(0, true)).toBe(false);
  expect(h.pending).toBe(true);
  expect(h.update(1500, true)).toBe(false);
  expect(h.update(3000, false)).toBe(false);
  expect(h.pending).toBe(false);
  // The hold starts over: 2799ms is not enough, 2800ms is.
  expect(h.update(4000, true)).toBe(false);
  expect(h.update(4000 + LISTENING_TIMING.ENTER_HOLD_MS - 1, true)).toBe(false);
  expect(h.update(4000 + LISTENING_TIMING.ENTER_HOLD_MS, true)).toBe(true);
  expect(h.pending).toBe(false);
});

test("a gap between tracks keeps listening; a held silence ends it at the exit hold", () => {
  const h = new AudioHysteresis();
  h.update(0, true);
  expect(h.update(3000, true)).toBe(true);
  expect(h.update(4000, false)).toBe(true);
  expect(h.update(5800, false)).toBe(true);
  expect(h.update(6000, true)).toBe(true);
  expect(h.pending).toBe(false);
  expect(h.update(7000, false)).toBe(true);
  expect(h.update(7000 + LISTENING_TIMING.EXIT_HOLD_MS - 1, false)).toBe(true);
  expect(h.update(7000 + LISTENING_TIMING.EXIT_HOLD_MS, false)).toBe(false);
});

test("reset clears the state and the pending hold", () => {
  const h = new AudioHysteresis();
  h.update(0, true);
  h.update(3000, true);
  h.update(3500, false);
  h.reset();
  expect(h.listening).toBe(false);
  expect(h.pending).toBe(false);
  expect(h.update(10_000, true)).toBe(false);
  const instant = new AudioHysteresis(0, 0);
  expect(instant.update(0, true)).toBe(true);
  expect(instant.update(1, false)).toBe(false);
});
