# External Channel Abstraction Layer

pipi connects Super Agents to external messaging surfaces (starting with WeChat via iLink, and designed for upcoming Slack Socket Mode and macOS iMessage adapters). This document defines the generic **Channel Registry + Channel Adapter** architecture across the Node daemon, control protocol, store, presets, and UI.

---

## Goals & Non-Goals

- **Decouple daemon core from channel-specific logic**: `sidecar/pipi-daemon.mjs` routes turns, plans attachments, isolates peer queues, handles blocked/async/settled replies, and manages persona binding strictly through `ChannelRegistry` — never by hardcoding a single channel (`wechat`) or preset (`wechat-companion`).
- **Decouple frontend surfaces from single-channel glue**: `views/Chat.tsx`, `views/SplitPane.tsx`, `views/AgentSettingsTab.tsx`, and `views/PresetConfig.tsx` delegate channel UI and lifecycle binding to a generic channel registry keyed by `channelType`.
- **Zero-breakage backward compatibility**: Existing `<home>/channels/weixin.json` state files, `wechat_*` RPCs, `wechat_status` push events, `hello.wechat`, `preset_probe.wechat`, and all existing UI `testID`s remain 100% compatible.
- **Non-goal**: This document establishes the abstraction and migrates WeChat as the first standard adapter; Slack and iMessage runtime code are intentionally deferred and validated here as extension contracts only.

---

## Architecture Overview

| Layer | File | Responsibility |
| --- | --- | --- |
| Daemon Registry | `sidecar/channel-registry.mjs` | Adapter registration, lifecycle boot/shutdown, status cache & read-only redaction, initiator codec, attachment planning, persona binding/self-heal, direct/async/blocked outbound dispatch |
| First Adapter | `sidecar/weixin-ilink.mjs` | WeChat iLink `ChannelAdapter` (`type: "wechat"`): QR login, long-poll receive, 6-digit pairing gate, AES CDN media cache/upload, context-token outbound queue |
| Daemon Wiring | `sidecar/pipi-daemon.mjs` | Instantiates `ChannelRegistry`, registers built-in adapters lazily at boot, delegates `onSettled`/`flushDeliveries`/`notifyBlocked`/`persona_adopt_preset`/`persona_delete` and generic + legacy compat RPCs |
| Scope Gate | `sidecar/remote-scope.mjs` | Read-only allowlist (`channel_status`, `channels_status`, `wechat_status`); all mutating channel RPCs (`channel_action`, `channel_disconnect`, `channel_bind_persona`, `wechat_*` writes) fail closed for read-only clients (INV-23) |
| Preset Metadata | `sidecar/persona-presets.mjs`, `lib/persona-presets.ts` | Declares `channelType` on channel-backed presets and exposes `channelTypeForPreset(presetId)` |
| Shared Types | `lib/channels.ts` | `ChannelType`, `ChannelConnectionStatus`, `ChannelStatus`, `WechatStatus` |
| Control Client | `pi/daemon.ts` | Generic `channel_*` RPCs + `channel_status`/`channels_status`/`hello.channels` parsing alongside legacy `wechat_*` compatibility |
| Reactive Store | `store/app.ts`, `store/channels.ts`, `store/wechat-qr.ts` | Multi-channel reactive status map, transition observers with equality deduplication, deduped persona binding/self-heal, and isolated WeChat QR login flow |
| UI Registry & Views | `views/ChannelRegistry.tsx`, `views/WeChatChannelViews.tsx`, `views/WeChatPairingBubble.tsx` | Generic `<ChannelSetupBubble>`, `<ChannelSettingsCard>`, `<ChannelPresetSetup>` wrappers dispatching to per-channel UI adapters |

---

## 1. Daemon Architecture (`ChannelRegistry` + `ChannelAdapter`)

### 1.1 `ChannelAdapter` Interface

Every channel adapter exports a factory returning an object conforming to `ChannelAdapter`:

```ts
interface ChannelCapabilities {
  pairing?: boolean;        // Pairing code / peer allowlist gate
  qrAuth?: boolean;         // QR login flow
  mediaInbound?: boolean;   // Downloads inbound media into media-cache
  mediaOutbound?: boolean;  // Uploads outbound media files
  typing?: boolean;         // Sends typing indicators
  asyncPush?: boolean;      // Supports async outbound delivery via defaultPeerId()
}

interface ChannelInboundMessage {
  text: string;
  attachments?: Array<{ path: string; mimeType?: string; name?: string }>;
  personaId: string | null;
  peerId: string;
  fromLabel?: string;
  meta?: Record<string, unknown>;
}

interface ChannelOutboundHook {
  channelType: string;
  personaId: string;
  sendReply(peerId: string, text: string): Promise<void>;
  sendMedia?(peerId: string, media: { path: string; name?: string; mimeType?: string }, caption?: string): Promise<void>;
  sendTurn?(peerId: string, turn: { text?: string; media?: Array<{ path: string; name?: string; mimeType?: string }> }): Promise<void>;
  sendTyping?(peerId: string, action: number): Promise<void>;
  defaultPeerId?(): string | null;
}

interface ChannelAdapter {
  readonly type: string;                  // e.g. "wechat", "slack", "imessage"
  readonly displayName?: string;
  readonly capabilities?: ChannelCapabilities;

  // Lifecycle
  loadState(): Promise<void>;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  shutdown(): void | Promise<void>;

  // Status & security redaction
  getStatus(): Promise<ChannelStatus>;
  redactStatus?(status: ChannelStatus, clientScope: string): ChannelStatus;

  // Persona binding
  bindPersona(personaId: string): Promise<void>;
  unbindPersona(personaId?: string): Promise<boolean>;

  // Outbound hook (null when disconnected or unbound)
  getOutboundHook(): ChannelOutboundHook | null;

  // Disconnection & adapter-specific actions
  disconnect(): Promise<void>;
  handleAction?(action: string, params?: Record<string, unknown>): Promise<unknown>;
}
```

Adapters remain strictly lazy: module import never reads disk state or opens network/DB connections. `pipi-daemon.mjs` calls `initializeChannels()` only inside its runtime boot path.

### 1.2 `ChannelRegistry` Responsibilities

1. **Registration & Reserved Namespace Isolation**:
   - Rejects empty, invalid, duplicate, or reserved types (`group`, `user`, `external`).
   - Maintains `adapters: Map<string, ChannelAdapter>` and `statusCache: Map<string, ChannelStatus>`.
2. **Lifecycle Boot & Graceful Shutdown**:
   - `bootAll()` loads persisted state for every adapter, runs unique-companion persona self-healing when `status === "connected" && !boundPersonaId`, broadcasts initial snapshots, and calls `adapter.start()` whenever `getOutboundHook()` is ready.
   - `shutdownAll()` invokes `adapter.shutdown()` across all registered adapters with fault isolation so one failing adapter never blocks daemon exit.
3. **Initiator Codec & Hard Peer Isolation**:
   - Canonical initiator format: `<channelType>:<peerId>` (e.g., `wechat:wxid_123`, `slack:C0123:1730000.123`, `imessage:iMessage;-;+15551234567`).
   - `parseInitiator(initiator)` splits on the first `:` and resolves `{ channelType, peerId }` **only** when `channelType` is registered in `ChannelRegistry` and `peerId` is non-empty. Group initiators (`group:<id>`) and session IDs (`s_...`) never match.
   - `routeKeyForInitiator(initiator)` returns `<channelType>:<peerId>` for `flushDeliveries()`, guaranteeing hard routing boundaries between different peers on the same channel and between different channels.
4. **Inbound Delivery & Attachment Planning**:
   - `channelAttachmentPlan(attachments)` normalizes adapter-downloaded local paths into daemon `{ images, files }` plans with byte sizes.
   - `handleInbound(channelType, message)` locates the bound persona session, builds the attachment plan, formats the canonical initiator, and hands off to daemon `deliverInbound(...)` (`validatePromptPayload` + `resolveImageSupport` + `deliverMessage`).
5. **Outbound Dispatch (Direct, Mid-Run Exit, Blocked, Async Wake)**:
   - `forwardSettledReply(session, answer, failed, files)`: resolves `{ channelType, peerId }` from `session.initiator`, checks adapter hook & `hook.personaId`, sanitizes protocol wrappers (`<pipi-noop/>`, silent edits, `<pipi-message>`/`<USER_REQUEST>`/`<pipi-event>`), and queues delivery via `hook.sendTurn` (or `sendReply` + `sendMedia` fallback).
   - `forwardBoundAsyncReply(session, answer, ctx)`: on async wakes (colleague callbacks, triggers/reminders) for a persona not initiated by a channel, fans out to every registered adapter bound to that persona that provides a `defaultPeerId()`. Ordinary desktop turns are never mirrored.
   - `notifyBlocked(session, method)`: when a channel-initiated turn blocks on an approval or form dialog, delivers a calm desktop-action notice back to the originating `{ channelType, peerId }`.
6. **Persona Binding Lifecycle**:
   - `onPersonaAdopted(presetId, personaId)` resolves `channelTypeForPreset(presetId)` and binds that adapter automatically.
   - `healPersonaBindingAfterConnect(channelType, requestedPersonaId?)` binds an explicitly requested persona or the unique companion persona for that channel after a connect event, leaving ambiguous multi-companion setups untouched.
   - `unbindPersonaFromAll(personaId)` unbinds a deleted persona from every adapter bound to it.
7. **Security Gate & Read-Only Scope Redaction**:
   - Each adapter owns its peer authorization gate (e.g., WeChat 6-digit timing-safe pairing code with lockout + `pairedPeers` allowlist).
   - `redactStatus(channelType, status, clientScope)` strips standard secret/pairing fields (`pairingCode`, `pairingExpiresAt`, `pairingRotation`, `token`, `botToken`, `appToken`, `secret`) and delegates to `adapter.redactStatus?.()` for read-only control clients.

### 1.3 Control Protocol & 100% Backward Compatibility

| Surface | Generic Channel Protocol | Legacy WeChat Bridge (Preserved) | Scope |
| --- | --- | --- | --- |
| `hello` frame | `hello.channels: Record<ChannelType, ChannelStatus>` | `hello.wechat: WechatStatus` | Redacted for `read-only` |
| `preset_probe` | `probe.channels: Record<ChannelType, ChannelStatus>` | `probe.wechat: WechatStatus` | Redacted for `read-only` |
| Status push | `{ type: "channel_status", channelType, ...status }` | `{ type: "wechat_status", ...status }` (for `wechat`) | Redacted for `read-only` |
| Read status RPC | `channel_status` (`{ channelType }`), `channels_status` | `wechat_status` | `read-only` allowed |
| Adapter actions | `channel_action` (`{ channelType, action, params }`) | `wechat_qr_start`, `wechat_qr_poll`, `wechat_pair_reset` | `full-control` only |
| Bind / disconnect | `channel_bind_persona`, `channel_disconnect` | `wechat_bind_persona`, `wechat_disconnect` | `full-control` only |

WeChat state remains at `<home>/channels/weixin.json` with `0o600` atomic writes and unchanged JSON schema.

---

## 2. Frontend Architecture (Preset / Store / UI Registry)

### 2.1 Preset Binding Metadata

`PresetDefinition` (`lib/persona-presets.ts`) and `PRESET_META` (`sidecar/persona-presets.mjs`) carry `channelType?: ChannelType` (e.g. `"wechat"` on `"wechat-companion"`). Both sides export `channelTypeForPreset(presetId)` so no caller ever tests `presetId === "wechat-companion"`.

### 2.2 Reactive Channel Store (`store/app.ts` + `store/channels.ts`)

- `store/app.ts` stores `channelsStatusSignal: Signal<Record<string, ChannelStatus>>` and exposes generic reactive selectors & actions:
  - `channelStatus(channelType)`, `allChannelStatuses()`, `onChannelStatusChange(channelType, observer)`, `receiveChannelStatus(channelType, status)`, `receiveAllChannelStatuses(channels)`
  - `bindChannelPersona(channelType, personaId)`, `disconnectChannel(channelType)`, `invokeChannelAction(channelType, action, params)`
  - Backward-compatible aliases (`wechatStatus`, `onWechatStatusChange`, `receiveWechatStatus`, `startWechatQr`, `pollWechatQr`, `disconnectWechat`, `resetWechatPairing`, `bindWechatPersona`) delegate to the `"wechat"` channel slice.
  - Status updates compare normalized fields before firing observers so simultaneous `channel_status` + legacy `wechat_status` frames never double-trigger UI transitions.
- `store/channels.ts` provides channel-agnostic `bindChannelPersonaDeduped(channelType, personaId)`, `healChannelPersonaBinding(channelType, personaId)`, and `healPersonaChannelBinding(persona)`.
- `store/wechat-qr.ts` stays focused strictly on WeChat's QR polling state machine and post-pairing confirmation latch.

### 2.3 Frontend Channel UI Registry (`views/ChannelRegistry.tsx`)

Each channel registers a `ChannelUiAdapter` keyed by `ChannelType`:

- `hasSetupBubble?(persona, rowCount): boolean` — decides whether the conversation pane should show an inline setup/pairing bubble (and bypass the empty welcome screen).
- `renderSetupBubble?(props)` — renders the in-chat setup/pairing bubble (used by `views/Chat.tsx` and `views/SplitPane.tsx` via `<ChannelSetupBubble>`).
- `renderSettingsCard(props)` — renders the right-inspector channel card (used by `views/AgentSettingsTab.tsx` via `<ChannelSettingsCard>`).
- `renderPresetSetup?(props)` & `defaultPresetConfig?()` — renders the preset-creation channel setup block and default config payload (used by `views/PresetConfig.tsx` via `<ChannelPresetSetup>`).

WeChat's inspector card and preset setup live in `views/WeChatChannelViews.tsx` alongside `views/WeChatPairingBubble.tsx`, registered as the `"wechat"` UI adapter.

---

## 3. Multi-Channel Extensibility Validation (Design Verification)

The sections below validate that upcoming **Slack** and **iMessage** integrations plug cleanly into the abstraction with **zero modifications** to `pipi-daemon.mjs` core routing (`onSettled`, `flushDeliveries`, `notifyBlocked`), `Chat.tsx`, `SplitPane.tsx`, `AgentSettingsTab.tsx`, or `PresetConfig.tsx`.

### 3.1 Future Adapter: Slack (Socket Mode)

- **State & Security**:
  - Persisted at `<home>/channels/slack.json` (`0o600`): `{ botToken, appToken, teamId, botUserId, boundPersonaId, allowedUsers, allowedChannels, lastPeerId }`.
  - `redactStatus()` strips `botToken` and `appToken`, exposing only `{ channelType: "slack", status, accountId: teamId, boundPersonaId, pairedCount: allowedUsers.length, meta: { teamName, botUserId } }`.
  - Inbound gate checks `allowedUsers` / `allowedChannels` (plus optional DM pairing code if allowlist is empty).
- **Transport & Routing**:
  - `start()` opens Slack Socket Mode WebSocket using `apps.connections.open` (no public webhook server required, preserving INV-14 loopback-only guarantee).
  - DM routing: `peerId = "dm:<channelId>"` -> initiator `slack:dm:<channelId>`.
  - Thread / channel mention routing: `peerId = "thread:<channelId>:<threadTs>"` -> initiator `slack:thread:<channelId>:<threadTs>`.
  - Because `ChannelRegistry.parseInitiator()` splits on the **first** `:`, composite peer IDs (`thread:C123:1730000.123`) round-trip losslessly, and `flushDeliveries()` isolates concurrent Slack threads automatically as distinct route keys (`slack:thread:C123:...`).
  - Outbound `sendTurn(peerId, { text, media })` parses `peerId` to post via `chat.postMessage` (with `thread_ts` when threaded) and `files.uploadV2` for `media`.
  - `defaultPeerId()` returns the last active DM or configured notification channel for async reminders/callbacks.
- **Control Actions (`handleAction`)**:
  - `"configure"` (`{ botToken, appToken, allowedUsers?, allowedChannels? }`) -> validates via `auth.test`, persists state, starts Socket Mode, returns `{ status: "connected", accountId: teamId }` (triggering `ChannelRegistry.healPersonaBindingAfterConnect`).
  - `"update_allowlist"` (`{ allowedUsers, allowedChannels }`).
- **Files to Add / Touch (Strictly Additive)**:
  1. New `sidecar/slack-socket.mjs` (+ asset/fingerprint registration in `pi/sidecar.ts`, `sidecar/daemon-client.mjs`).
  2. Register adapter in `initializeChannels()` (`sidecar/pipi-daemon.mjs`).
  3. Add `"slack-companion"` preset (`channelType: "slack"`) in `sidecar/persona-presets.mjs` & `lib/persona-presets.ts`.
  4. New `views/SlackChannelViews.tsx` (Token form card for Settings & PresetConfig, optional connection-guide bubble) and register in `views/ChannelRegistry.tsx`.

### 3.2 Future Adapter: iMessage (macOS Local `chat.db` / `imsg` CLI)

- **State & Security**:
  - Persisted at `<home>/channels/imessage.json` (`0o600`): `{ boundPersonaId, allowedHandles, lastRowId, lastPeerId, pairing }`.
  - macOS prerequisite check: probes read access to `~/Library/Messages/chat.db` (Full Disk Access) and outbound helper availability (`imsg` CLI / `osascript` Messages automation), reporting `{ status: "unlinked" | "connected" | "error", meta: { platformSupported, fullDiskAccess, helperReady } }`.
  - Inbound gate: ignores `is_from_me = 1` rows, enforces `allowedHandles` whitelist (or 6-digit pairing code flow reusing the same security pattern as WeChat).
- **Transport & Routing**:
  - `start()` watches `~/Library/Messages/chat.db` (polling/fs-watch on `ROWID > lastRowId`), copying inbound attachment paths from `~/Library/Messages/Attachments/` into `media-cache` before calling `deliver()`.
  - `peerId = "<chatGuid>"` (e.g. `iMessage;-;+15551234567`) -> initiator `imessage:iMessage;-;+15551234567`.
  - Outbound `sendTurn(peerId, { text, media })` sends text and attachments via the configured macOS helper (`imsg` CLI or Messages bridge), serialized per `peerId`.
- **Control Actions (`handleAction`)**:
  - `"check_permissions"` -> re-probes macOS Full Disk Access & helper binary, updates status.
  - `"connect"` / `"pair_reset"` / `"set_allowlist"`.
- **Files to Add / Touch (Strictly Additive)**:
  1. New `sidecar/imessage-local.mjs` (+ asset/fingerprint registration in `pi/sidecar.ts`, `sidecar/daemon-client.mjs`, plus `imsg` binary grant in `nsh.json` if needed).
  2. Register adapter in `initializeChannels()` (`sidecar/pipi-daemon.mjs`, macOS-gated or reporting `platformSupported: false`).
  3. Add `"imessage-companion"` preset (`channelType: "imessage"`) in `sidecar/persona-presets.mjs` & `lib/persona-presets.ts`.
  4. New `views/IMessageChannelViews.tsx` (macOS Full Disk Access checklist + handle allowlist/pairing card) and register in `views/ChannelRegistry.tsx`.

---

## 4. Invariant Alignment

- **INV-14**: Adapters use outbound connections or local files only (no non-loopback listeners); state files use `0o600` atomic writes and `crypto.timingSafeEqual` for secret/code comparisons.
- **INV-16**: All UI copy inside channel view adapters routes through `tr()` / `tf()` with calm phrasing and full locale coverage.
- **INV-23**: Only pure read RPCs (`channel_status`, `channels_status`, `wechat_status`) sit in `READ_ONLY_CONTROL_OPS`; all mutations (`channel_action`, `channel_disconnect`, `channel_bind_persona`, `wechat_*` writes) require `full-control`, and read-only snapshots redact pairing codes and tokens.
- **Sidecar OTA & Fingerprint Parity**: Every runtime `sidecar/*.mjs` helper (including `sidecar/channel-registry.mjs`) is registered in `SIDECAR_ASSETS` and both `SIDECAR_FINGERPRINT_FILES` (`pi/sidecar.ts`) and `FINGERPRINT_FILES` (`sidecar/daemon-client.mjs`).
