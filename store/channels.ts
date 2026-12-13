import type { ChannelType } from "../lib/channels";
import { channelTypeForPreset } from "../lib/persona-presets";
import { bindChannelPersona, channelStatus, onStoreTeardown } from "./app";

const channelBindingJobs = new Map<string, Promise<void>>();

/** Deduplicated persona binding for any connected external channel. */
export function bindChannelPersonaDeduped(channelType: ChannelType, personaId: string): Promise<void> {
  const status = channelStatus(channelType);
  if (status.boundPersonaId === personaId) return Promise.resolve();
  const key = `${channelType}:${status.accountId ?? "unknown"}:${personaId}`;
  const existing = channelBindingJobs.get(key);
  if (existing) return existing;
  const job = bindChannelPersona(channelType, personaId);
  channelBindingJobs.set(key, job);
  const forget = () => {
    if (channelBindingJobs.get(key) === job) channelBindingJobs.delete(key);
  };
  void job.then(forget, forget);
  return job;
}

/** Heals a missing `boundPersonaId` once when a channel companion sees a connected channel. */
export function healChannelPersonaBinding(channelType: ChannelType, personaId: string | undefined): void {
  const status = channelStatus(channelType);
  if (!personaId || status.status !== "connected" || status.boundPersonaId) return;
  void bindChannelPersonaDeduped(channelType, personaId).catch(() => undefined);
}

/** Resolves the channel type from a persona's preset and heals its binding when connected. */
export function healPersonaChannelBinding(
  persona: { presetId?: string; personaId?: string } | undefined,
): void {
  const channelType = channelTypeForPreset(persona?.presetId);
  if (!channelType) return;
  healChannelPersonaBinding(channelType, persona?.personaId);
}

onStoreTeardown(() => {
  channelBindingJobs.clear();
});
