import { computed, untracked } from "nsh";
import type { ChannelType } from "../lib/channels";
import { channelTypeForPreset, type PresetDefinition } from "../lib/persona-presets";
import type { PipPresenceScope } from "./PipPresence";
import { imessageChannelUiAdapter } from "./IMessageChannelViews";
import { wechatChannelUiAdapter } from "./WeChatChannelViews";
import { slackChannelUiAdapter } from "./SlackChannelViews";

export interface ChannelPersonaRef {
  presetId?: string;
  personaId?: string;
}

export interface ChannelSetupBubbleProps {
  persona: () => ChannelPersonaRef | undefined;
  presence?: PipPresenceScope;
  active: () => boolean;
  rowCount: () => number;
  availableWidth?: () => number;
  onHeightChange?: () => void;
}

export interface ChannelSettingsCardProps {
  personaId: () => string;
  active: () => boolean;
}

export interface ChannelPresetSetupProps {
  preset: PresetDefinition;
  onConfigChange?: (patch: Record<string, unknown>) => void;
  onReadyChange?: (ready: boolean) => void;
}

export interface ChannelUiAdapter {
  type: ChannelType;
  /** True when the conversation pane should render an inline setup/pairing bubble (and bypass the empty welcome screen). */
  hasSetupBubble?(persona: ChannelPersonaRef | undefined, rowCount: number): boolean;
  /** Renders the in-chat setup/pairing bubble inside Chat / SplitPane list footers. */
  renderSetupBubble?(props: ChannelSetupBubbleProps): unknown;
  /** Renders the channel card inside AgentSettingsTab. */
  renderSettingsCard(props: ChannelSettingsCardProps): unknown;
  /** Renders optional channel setup inside PresetConfig when creating a channel-backed persona. */
  renderPresetSetup?(props: ChannelPresetSetupProps): unknown;
  /** Default fields merged into `PersonaPresetAdoptInput["config"]` for this channel's preset. */
  defaultPresetConfig?(): Record<string, unknown>;
}

const channelUiAdapters = new Map<string, ChannelUiAdapter>();

/** Registers a frontend UI adapter for an external channel type. */
export function registerChannelUi(adapter: ChannelUiAdapter): void {
  channelUiAdapters.set(adapter.type, adapter);
}

/** Looks up the UI adapter registered for a channel type. */
export function channelUiForType(channelType: ChannelType | undefined): ChannelUiAdapter | undefined {
  return channelType ? channelUiAdapters.get(channelType) : undefined;
}

/** Looks up the UI adapter for a preset id via `channelTypeForPreset`. */
export function channelUiForPreset(presetId: string | undefined): ChannelUiAdapter | undefined {
  return channelUiForType(channelTypeForPreset(presetId));
}

/** True when a persona's channel currently wants an inline setup/pairing bubble in the conversation pane. */
export function hasChannelSetupBubble(persona: ChannelPersonaRef | undefined, rowCount: number): boolean {
  const adapter = channelUiForPreset(persona?.presetId);
  return adapter?.hasSetupBubble ? adapter.hasSetupBubble(persona, rowCount) : false;
}

/** Default config fields contributed by a channel preset before user edits. */
export function defaultChannelPresetConfig(channelType: ChannelType | undefined): Record<string, unknown> {
  const adapter = channelUiForType(channelType);
  return adapter?.defaultPresetConfig ? adapter.defaultPresetConfig() : {};
}

// Built-in channel UI adapters.
registerChannelUi(wechatChannelUiAdapter);
registerChannelUi(slackChannelUiAdapter);
registerChannelUi(imessageChannelUiAdapter);

/** Generic in-chat setup/pairing bubble wrapper backed by the channel UI registry. */
export function ChannelSetupBubble(props: ChannelSetupBubbleProps) {
  const type = computed(() => channelTypeForPreset(props.persona()?.presetId));
  return (
    <>
      {(() => {
        const current = type();
        if (!current) return null;
        return untracked(() => channelUiForType(current)?.renderSetupBubble?.(props) ?? null);
      })()}
    </>
  );
}

/** Generic right-inspector channel card wrapper backed by the channel UI registry. */
export function ChannelSettingsCard(props: {
  presetId: () => string | undefined;
  personaId: () => string;
  active: () => boolean;
}) {
  const type = computed(() => channelTypeForPreset(props.presetId()));
  return (
    <>
      {(() => {
        const current = type();
        if (!current) return null;
        return untracked(
          () =>
            channelUiForType(current)?.renderSettingsCard({ personaId: props.personaId, active: props.active }) ??
            null,
        );
      })()}
    </>
  );
}

/** Generic preset-creation channel setup wrapper backed by the channel UI registry. */
export function ChannelPresetSetup(props: ChannelPresetSetupProps) {
  const type = computed(() => props.preset.channelType);
  return (
    <>
      {(() => {
        const current = type();
        if (!current) return null;
        return untracked(() => channelUiForType(current)?.renderPresetSetup?.(props) ?? null);
      })()}
    </>
  );
}
