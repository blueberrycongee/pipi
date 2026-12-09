# Changelog

All notable user-facing changes to **pipi** are documented in this file.
Format guidelines for contributors and agents are defined in `AGENTS.md` (`## Release notes & changelog`).

## Unreleased

### New

### Improved

### Fixed

## v0.2.97 (2026-12-10)

### New

- **Direct WeChat pairing banner**: Newly created WeChat companions display a top pairing banner with a large pairing code, one-click copy, and quick QR reconnection, then hide automatically once linked.
- **Progressive agent creation flow**: Creating a Super Agent now opens a calmer, spacious sheet with focused subviews for appearance and engine setup, a 5-column avatar picker, custom avatar upload, and live preview shortcuts.

### Improved

- **Always-available effort control & adaptive engine picker**: Reasoning effort stays visible and preserved even before an engine finishes loading its model list, paired with a quick retry action and an engine selector that stays tidy even when many engines are installed.
- **Seamless chat history loading**: Scrolling up in long conversations now preloads earlier messages automatically without a manual button, keeping your reading position anchored and showing a retry button only if loading fails.
- **Unified group chat motion & handoffs**: Group chats now share the same smooth bubble throw, settle inertia, and live typing indicator as 1:1 Super Agent chats, supporting multiple concurrent responders and reliable handoffs.
- **Automatic background memory & lower memory footprint**: Long-term memory now works cleanly in the background with automatic cleanup when removing a Super Agent, and opening large conversations streams incrementally to avoid memory spikes.
- **8-language wording polish**: Refined translations across Japanese, French, Spanish, German, and Traditional Chinese for natural phrasing and clean fit inside compact banners.

### Fixed

- **Markdown tables in Super Agent replies**: Fixed Markdown tables immediately following a list or paragraph rendering as plain text instead of formatted tables.
- **Codex reply stability & session renames**: Fixed an issue that could append a blank error after a completed Codex reply, and fixed `/rename` reverting immediately after succeeding.
- **Document shortcuts, onboarding stability & reply focus**: Fixed `⌘L` inside a document returning reliably to chat without closing your open document, eliminated vertical layout shift in onboarding when no coding agent is detected, and stabilized overflowing reply focus scrolling and message landing geometry.

## v0.2.96 (2026-12-09)

### New

- **Super Agent group chats**: Create multi-agent group chats from the unified `+` panel alongside Super Agents, with unified sidebar, pinned tile grid, `⌘B` narrow rail, `⌘K` command palette, drag-to-reorder, pinning, inline rename, split view, attachments, `@` member mentions, busy-aware routing, live `•••` typing indicators, and a clean 4-column Group Info drawer.
- **SQL-First long-term memory (`memory` tool)**: Zero-dependency `node:sqlite` + FTS5 memory and transcript/group history indexing inside `pipi-daemon`, with lazy loading, bounded streaming incremental indexing, controlled read-only SQL queries, compact pinned memory injection (`<= 4 KB`), and one-time `MEMORY.md` migration.
- **Child session dialog escalation**: Blocked child session questions (`ask_question` / `select` / `confirm` / `input`) now automatically notify their parent session, appear in `session_read` (`pendingDialogs`), and can be resolved safely through `session_send` within strict ancestor ownership and permission ceilings.

### Improved

- **Upgraded to `nsh v0.9.0` runtime & toolchain**: Migrated to `nsh 0.9.0` and `nsh-extra 0.9.0`, bringing faster native `<List>` rendering, reduced macOS raster memory, and stricter interactive layout checks.
- **Unified `+` create panel & lightweight presets**: Rebuilt `CreateSheet` with a Studio Mat preview stage, unified search/list card, single import footer, Enter-to-create-group flow, and a clean standalone `PresetConfig` without redundant persona form clutter.
- **Quieter Settings & 8-language polish**: Trimmed Settings clutter (compact Pip coat summary, ready-only default Agents list, collapsible wallpaper tuning and failure technical details, undoable archive deletion) and refined all 8 locales with consistent group wording and localized Pip coat names.
- **Major memory & battery reduction**: Eliminated a 1 GB `external-bridge-host` burst peak and added 5-minute idle auto-exit, switched `pipi-daemon` and `session-index` transcript scans to bounded streaming reads (~70 MB daemon peak reduction), and froze occluded `CADisplayLink` animations.

### Fixed

- **Group chat isolation & reliability**: Isolated group turns with `<pipi-group>` envelopes so group replies never leak into 1:1 previews, unread badges, or timelines; fixed group creation NDJSON framing hangs and RPC correlation collisions.
- **Multi-session `<pipi-noop/>` ping-pong loops**: Kept root Super Agent `upstreamInitiator` anchored to the user, routed descendant reports one-way upward, suppressed only strict standalone silent markers (preserving prose mentions and empty delegated completions), and hid matching protocol silence rows cleanly.
- **Antigravity delayed-then-burst replies**: Checkpointed trailing prose on `usage_update` with a short fallback flush even while `session/prompt` stays open for background tasks.
- **WeChat iLink, UI hitboxes & session stability**: Fixed 11 WeChat iLink, CreateSheet, and Split View reliability bugs (post-process cursor ACK, persona-delete unbind, surrogate-pair chunking, `revealGroupChat` dedup), fixed sidebar `+` button and failed-message `!` retry hitbox overlaps, fixed WeChat QR icon contrast, smoothed `PipBurst` scrolling, fixed mouse fling-to-collapse on the Super Agent drawer, and closed daemon cold-start and multi-backend callback races.

## v0.2.95 (2026-12-08)

### Fixed

- **Super Agent session switching**: Fixed messages dropping, truncating, or stalling across session switches. Replay now uses a wire-exact attach/history boundary, atomic external session rewrites, ordered `message_edit` replay, bounded large daemon replay, preserved staged bubbles, and isolated surface identities.
- **Super Agent reply footnotes**: Removed the redundant `Worked for …` / `用时 …` duration footnote beneath reply bubbles while keeping `Edited`, on-demand avatar status duration, centered time dividers, and Coding mode duration.
