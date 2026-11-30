import { computed, signal } from "nsh";
import { onboardingCompleted, prefsReady, setOnboardingCompleted } from "./prefs";

const replayOpen = signal(false);

/** Whether the welcome guide covers the shell: automatically on a fresh install, or explicitly when replayed. */
export const isOnboardingOpen = computed(() => replayOpen() || (prefsReady() && !onboardingCompleted()));

/** Replays the guide from Settings or the command palette. */
export function openOnboarding() {
  replayOpen.set(true);
}

/** Marks the guide done and lets the shell through. */
export function completeOnboarding() {
  replayOpen.set(false);
  if (!onboardingCompleted()) setOnboardingCompleted(true);
}

/** The quiet Skip control: dismissal is completion too — the guide can always be replayed. */
export function skipOnboarding() {
  completeOnboarding();
}
