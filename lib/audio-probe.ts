/**
 * Whether the Mac is playing music, read without a permission: `pmset -g
 * assertions` lists the power assertions `coreaudiod` holds for every running
 * output (`Resources: audio-out <device>`) and input (`audio-in`). Nothing here
 * runs a process or a timer; `store/music.ts` owns the polling.
 *
 *   nsh test lib/audio-probe.test.ts
 */

export interface SystemAudioProbeResult {
  /** Music is (probably) playing: an output is running, no input is, and not only for excluded processes. */
  playing: boolean;
  hasAudioOut?: boolean;
  hasAudioIn?: boolean;
}

export const LISTENING_TIMING = {
  /** Poll interval while quiet or in a transition. */
  POLL_ACTIVE_MS: 1500,
  /** Poll interval once listening is settled. */
  POLL_STEADY_MS: 2500,
  /** How long output must run before Pip puts the headphones on (a notification chime never does). */
  ENTER_HOLD_MS: 2800,
  /** How long output must stop before they come off (the gap between tracks never does). */
  EXIT_HOLD_MS: 2500,
  /** Failed probes in a row after which polling stops for the session. */
  MAX_CONSECUTIVE_ERRORS: 3,
} as const;

/**
 * Reads `pmset -g assertions` output. An input running alongside (a call, a
 * meeting, dictation) is never music. `excludePids` drops outputs created for
 * those processes (pipi's own).
 */
export function parsePmsetAudioAssertions(stdout: string, options: { excludePids?: readonly number[] } = {}): SystemAudioProbeResult {
  const exclude = new Set(options.excludePids ?? []);
  let out = false;
  let foreignOut = false;
  let input = false;
  // One assertion is its `pid N(owner):` line and the indented lines under it.
  let owner: string | undefined;
  let createdFor: number | undefined;
  let resources = "";
  const close = () => {
    if (owner === "coreaudiod" && resources) {
      const words = resources.split(/\s+/);
      if (words.includes("audio-in")) input = true;
      if (words.includes("audio-out")) {
        out = true;
        if (createdFor === undefined || !exclude.has(createdFor)) foreignOut = true;
      }
    }
    owner = undefined;
    createdFor = undefined;
    resources = "";
  };
  for (const raw of stdout.split("\n")) {
    const head = /^\s*pid\s+\d+\(([^)]*)\):/.exec(raw);
    if (head) {
      close();
      owner = head[1];
      continue;
    }
    if (!owner) continue;
    const line = raw.trim();
    if (!line) continue;
    const pid = /^Created for PID:\s*(\d+)/.exec(line);
    if (pid) createdFor = Number(pid[1]);
    else if (line.startsWith("Resources:")) resources += ` ${line.slice("Resources:".length)}`;
    else if (!/^\s/.test(raw)) close();
  }
  close();
  return { playing: foreignOut && !input, hasAudioOut: out, hasAudioIn: input };
}

/**
 * Turns raw samples into listening, with a hold either way: output must run
 * `enterMs` before it counts and stop `exitMs` before it stops counting. Pure:
 * the caller passes the time of each sample.
 */
export class AudioHysteresis {
  #listening = false;
  #since: number | undefined;
  readonly enterMs: number;
  readonly exitMs: number;

  constructor(enterMs: number = LISTENING_TIMING.ENTER_HOLD_MS, exitMs: number = LISTENING_TIMING.EXIT_HOLD_MS) {
    this.enterMs = enterMs;
    this.exitMs = exitMs;
  }

  get listening() {
    return this.#listening;
  }

  /** Whether a change is pending: a sample disagrees with the settled state. */
  get pending() {
    return this.#since !== undefined;
  }

  update(nowMs: number, rawPlaying: boolean): boolean {
    if (rawPlaying === this.#listening) {
      this.#since = undefined;
      return this.#listening;
    }
    this.#since ??= nowMs;
    if (nowMs - this.#since >= (rawPlaying ? this.enterMs : this.exitMs)) {
      this.#listening = rawPlaying;
      this.#since = undefined;
    }
    return this.#listening;
  }

  reset() {
    this.#listening = false;
    this.#since = undefined;
  }
}
