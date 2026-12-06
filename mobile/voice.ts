import { signal } from "nsh";
import { tr } from "../lib/i18n";
import { humanizeMobileError } from "../lib/mobile-error";
import { hapticLight, hapticNotification, hapticSelection } from "../lib/layout";
import { composerDraft, setDraft, toast } from "../store/app";

/**
 * Voice-to-Agent dictation. The native recognizer is `nsh-extra/speech` when
 * that module is linked, but the app never hard-crashes without it: detection
 * is dynamic, tests inject the exact provider contract directly, and the
 * composer simply hides nothing while reporting unavailable on use.
 */
export interface SpeechResultEvent {
  text: string;
  isFinal?: boolean;
}

export interface SpeechEndEvent {
  text?: string;
  error?: string | Error;
}

export interface SpeechSessionLike {
  on(event: "result", listener: (event: SpeechResultEvent) => void): void;
  on(event: "end", listener: (event: SpeechEndEvent) => void): void;
  stop(): void;
  abort(): void;
}

export interface SpeechProviderLike {
  available(): Promise<boolean> | boolean;
  start(options?: { lang?: string; interim?: boolean }): Promise<SpeechSessionLike> | SpeechSessionLike;
}

export type VoiceDictationState =
  | { name: "idle" }
  | { name: "starting" }
  | { name: "listening"; interim: string }
  | { name: "stopping" };

const state = signal<VoiceDictationState>({ name: "idle" });
let providerOverride: SpeechProviderLike | null | undefined;
let nativeExtraLoading: Promise<Record<string, unknown> | undefined> | undefined;

async function nativeExtra(): Promise<Record<string, unknown> | undefined> {
  nativeExtraLoading ??= import("nsh-extra").then((module) => module as unknown as Record<string, unknown>).catch(() => undefined);
  return nativeExtraLoading;
}
let active: SpeechSessionLike | undefined;
let baseDraft = "";
let transcript = "";
let interim = "";

export const voiceDictationState = () => state();
export const voiceDictationActive = () => state().name === "starting" || state().name === "listening" || state().name === "stopping";

/** Test hook: `undefined` restores runtime detection, `null` forces unavailable. */
export function configureSpeechProviderForTests(provider: SpeechProviderLike | null | undefined) {
  providerOverride = provider;
}

async function detectedProvider(): Promise<SpeechProviderLike | undefined> {
  if (providerOverride !== undefined) return providerOverride ?? undefined;
  // `nsh-extra` is linked by nsh.json with its `speech` feature. The custom
  // globals remain as an embedding escape hatch, but the official module is
  // deliberately first so its headless fake (`app.fake("nsh-extra/speech")`)
  // and platform recognizer drive the same path as production.
  const nativeSpeech = (await nativeExtra())?.Speech;
  if (usableProvider(nativeSpeech as SpeechProviderLike | undefined)) return nativeSpeech as SpeechProviderLike;
  const globe = globalThis as Record<string, unknown>;
  for (const key of ["__nshExtraSpeech", "Speech"]) {
    const value = globe[key];
    if (value && typeof value === "object") return value as SpeechProviderLike;
  }
  const extra = globe.nshExtra as Record<string, unknown> | undefined;
  const speech = extra?.Speech ?? extra?.speech;
  if (speech && typeof speech === "object") return speech as SpeechProviderLike;
  const nsh = globe.nsh as Record<string, unknown> | undefined;
  const nested = nsh?.Speech ?? nsh?.speech;
  if (nested && typeof nested === "object") return nested as SpeechProviderLike;
  return undefined;
}

function usableProvider(provider: SpeechProviderLike | undefined): provider is SpeechProviderLike {
  return Boolean(provider && typeof provider.available === "function" && typeof provider.start === "function");
}

function joinWords(left: string, right: string) {
  if (!left) return right;
  if (!right) return left;
  return left.endsWith(" ") || right.startsWith(" ") ? `${left}${right}` : `${left} ${right}`;
}

function writeDraft() {
  const text = joinWords(baseDraft, interim || transcript).trimStart();
  if (composerDraft() !== text) setDraft(text);
}

function finish() {
  active = undefined;
  baseDraft = "";
  transcript = "";
  interim = "";
  state.set({ name: "idle" });
}

export async function startVoiceDictation(options: { lang?: string } = {}) {
  if (voiceDictationActive()) return false;
  const provider = await detectedProvider();
  if (!usableProvider(provider)) {
    toast("warning", tr("Voice input is not available in this build.", "当前构建不支持语音输入。"));
    return false;
  }
  state.set({ name: "starting" });
  try {
    if (!(await provider.available())) {
      finish();
      toast("warning", tr("Speech recognition is not available on this device.", "此设备不支持语音识别。"));
      return false;
    }
    baseDraft = composerDraft().trimEnd();
    transcript = "";
    interim = "";
    const session = await provider.start({ ...(options.lang ? { lang: options.lang } : {}), interim: true });
    active = session;
    session.on("result", ({ text, isFinal }) => {
      if (session !== active) return;
      if (isFinal) {
        transcript = String(text ?? "").trim();
        interim = "";
      } else {
        interim = String(text ?? "").trim();
      }
      state.set({ name: "listening", interim });
      writeDraft();
    });
    session.on("end", ({ text, error }) => {
      if (session !== active) return;
      if (text) transcript = text.trim();
      interim = "";
      writeDraft();
      const failed = Boolean(error);
      finish();
      hapticNotification(failed ? "error" : "success");
      if (failed) toast("warning", tr("Voice input stopped before recognition finished.", "语音输入在识别完成前停止了。"));
    });
    state.set({ name: "listening", interim: "" });
    hapticLight();
    return true;
  } catch (error) {
    finish();
    toast("error", humanizeMobileError(error, tr("Voice input could not start", "语音输入无法启动")));
    return false;
  }
}

export function stopVoiceDictation() {
  if (!active) {
    finish();
    return;
  }
  state.set({ name: "stopping" });
  hapticSelection();
  try {
    active.stop();
  } catch {
    finish();
  }
}

export function abortVoiceDictation() {
  try {
    active?.abort();
  } catch {}
  finish();
}

export async function toggleVoiceDictation() {
  if (voiceDictationActive()) stopVoiceDictation();
  else await startVoiceDictation();
}
