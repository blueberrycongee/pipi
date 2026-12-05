import { computed, effect, reduceMotion, signal, untracked } from "nsh";
import { AudioHysteresis, LISTENING_TIMING } from "../lib/audio-probe";
import { appForeground } from "../ui/motion";
import { backend } from "./backend";
import { pipListeningCompanion } from "./prefs";

/**
 * Whether the Mac is playing music, for Pip's listening companion — polled
 * only while someone would see it: the probe exists (macOS), the setting is
 * on, the window is in front, motion is not reduced, and at least one large
 * idle Pip on a stage has asked (`acquireListeningHost`). Otherwise nothing
 * runs: no process, no timer.
 *
 * One probe at a time: the next is scheduled when the last one settles, and a
 * generation drops whatever comes back after polling stopped.
 */

const hosts = signal(0);
const playing = signal(false);
/** Set once the probe has failed `MAX_CONSECUTIVE_ERRORS` times in a row: polling stays off for the session. */
const tripped = signal(false);

let timing: { enterMs: number; exitMs: number; activeMs: number; steadyMs: number } = { enterMs: LISTENING_TIMING.ENTER_HOLD_MS, exitMs: LISTENING_TIMING.EXIT_HOLD_MS, activeMs: LISTENING_TIMING.POLL_ACTIVE_MS, steadyMs: LISTENING_TIMING.POLL_STEADY_MS };
let hysteresis = new AudioHysteresis(timing.enterMs, timing.exitMs);
let generation = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let errors = 0;
let silentStreak = 0;

const IDLE_BACKOFF_STEPS_MS = [1500, 1500, 4000, 10000, 30000] as const;

function nextSilentDelayMs(): number {
  const idx = Math.min(silentStreak, IDLE_BACKOFF_STEPS_MS.length - 1);
  if (timing.activeMs === LISTENING_TIMING.POLL_ACTIVE_MS) {
    return IDLE_BACKOFF_STEPS_MS[idx];
  }
  const ratio = IDLE_BACKOFF_STEPS_MS[idx] / LISTENING_TIMING.POLL_ACTIVE_MS;
  return Math.round(timing.activeMs * ratio);
}

/** Whether music is playing, as the hysteresis settled it; always `false` while not polling. */
export const systemMusicPlaying = () => playing();

/** A large idle Pip that would wear headphones asks for the poll; call the returned function when it no longer would. */
export function acquireListeningHost(): () => void {
  hosts.set(untracked(hosts) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    hosts.set(untracked(hosts) - 1);
  };
}

const polling = computed(
  () => typeof backend().probeSystemAudio === "function" && pipListeningCompanion() && appForeground() && !reduceMotion() && hosts() > 0 && !tripped(),
);

function stop() {
  generation++;
  clearTimeout(timer);
  timer = undefined;
  silentStreak = 0;
  hysteresis.reset();
  playing.set(false);
}

function poll(gen: number) {
  timer = undefined;
  const probe = backend().probeSystemAudio;
  if (!probe) return;
  void probe.call(backend()).then(
    (result) => {
      if (gen !== generation) return;
      errors = 0;
      playing.set(hysteresis.update(Date.now(), result.playing));
      const settled = hysteresis.listening && !hysteresis.pending;
      let delay: number;
      if (result.playing || hysteresis.listening || hysteresis.pending) {
        silentStreak = 0;
        delay = settled ? timing.steadyMs : timing.activeMs;
      } else {
        delay = nextSilentDelayMs();
        silentStreak++;
      }
      timer = setTimeout(() => poll(gen), delay);
    },
    () => {
      if (gen !== generation) return;
      if (++errors >= LISTENING_TIMING.MAX_CONSECUTIVE_ERRORS) {
        tripped.set(true);
        return;
      }
      timer = setTimeout(() => poll(gen), timing.activeMs);
    },
  );
}

effect(() => {
  const on = polling();
  untracked(() => {
    stop();
    if (on) poll(generation);
  });
});

/** Tests: shorter holds and intervals (`musicInstant`). */
export function setListeningTimingForTest(partial: Partial<typeof timing> = {}) {
  timing = { ...timing, ...partial };
  hysteresis = new AudioHysteresis(timing.enterMs, timing.exitMs);
  untracked(() => {
    stop();
    if (polling()) poll(generation);
  });
}

/** Tests: forget errors and a tripped breaker. */
export function resetListeningForTest() {
  errors = 0;
  tripped.set(false);
  untracked(() => {
    stop();
    if (polling()) poll(generation);
  });
}
