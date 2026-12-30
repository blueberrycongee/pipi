# Changelog

All notable user-facing changes to **pipi** are documented in this file.
Format guidelines for contributors and agents are defined in `AGENTS.md` (`## Release notes & changelog`).

## Unreleased

### New

### Changed

### Improved

### Fixed

## v0.3.31 (2026-12-30)

### Improved

- **Native Shell 0.12.0 runtime**: Upgraded the app runtime for smoother interruptible animations, faster scrolling and Markdown table rendering, lower macOS CPU and memory usage, and crisper line spacing (upgrading from v0.3.30 requires a one-time full app update).
- **Reliable long streaming replies**: Quiet streamed responses no longer time out prematurely on macOS and mobile, and Windows installer builds now take smaller delta updates.

### Fixed

- **Split-pane permission picker**: Clicking the permission mode control in a split pane now opens its menu reliably instead of closing immediately.
- **Inline images in Markdown documents**: Opening and saving Markdown files with inline or linked images now preserves paragraphs and links intact.

## v0.3.30 (2026-12-30)

### Improved

- **Super Agents** now scroll with workspaces and recent sessions, keeping New session and Automations within reach even with a full grid of pinned agents.
- **Desktop stability** improves with Native Shell 0.11.1, which fixes crashes when displaying complex SVGs and deeply nested Markdown.

### Fixed

- **Codex model selection** now refreshes after a CLI upgrade so a previous detection failure no longer leaves only Default in the picker.
- **WeChat and ACP replies** no longer stall when an Antigravity session has a recurring task or a long timer running.

## v0.3.29 (2026-12-25)

### Fixed

- **WeChat and ACP replies blocked by long schedules**: Released Antigravity turns cleanly once a reply finishes when a recurring cron or long timer is active, preventing replies from stalling or dropping until the 20-minute watchdog timeout and keeping follow-up messages responsive.
- **Persistent automations guidance**: Updated Super Agent capability guidance so assistants use pipi's durable `automations` tool for reminders and recurring checks instead of an engine's built-in `schedule` or timer tool.

## v0.3.28 (2026-12-24)

### Fixed

- **Live status popover layout for long assistant names**: Rebalanced the desktop status card with a cleaner two-row hierarchy and overflow protection so long Super Agent names, active status labels, and live elapsed timers no longer clip or bleed past the card border, and tightened horizontal truncation on floating header and group subtask pills.

## v0.3.27 (2026-12-23)

### Improved

- **NSH v0.11.0 desktop runtime**: Upgraded the desktop runtime to NSH v0.11.0 for lower macOS CPU and memory usage, faster scrolling, typing, and tab switching, fixed top-bar overlay placement and traffic-light hover indicators, better Windows IME handling, and smaller zstd-compressed in-app update packages (upgrading from v0.3.25 requires a one-time full app update).
- **Elevated desktop top bar**: Lifted the macOS traffic lights, floating toolbar controls, sidebar headers, and secondary page headers onto a cleaner, unified 48pt top bar so controls sit closer to the window corner and stay aligned across every desktop view.

### Fixed

- **Reliable model recovery in active ACP sessions**: Prevented Antigravity and other ACP sessions from surfacing pre-execution model lookup errors as normal replies after network disruptions—pipi now cleanly rebinds or reconnects the original session and model once without silently switching models, or reports a clear failure message if recovery is unavailable.

## v0.3.25 (2026-12-20)

### New

- **Super Agent controls** let you ask Pip to switch another idle assistant’s engine, model or reasoning effort, or remove a custom assistant after you confirm on the desktop.
- **Team tasks and desktop actions** let assistants assign work in a group, check progress, find open documents and propose edits for review.

### Improved

- **Desktop conversations** adapt message widths and spacing to the available room so long replies and Markdown stay readable across window sizes and split panes.
- **The narrow sidebar** puts new assistants at the top and remembers your drag order independently of pins in the wide sidebar.
- **Long conversations** reopen faster, and typing, pasting and streaming replies require less work as history grows.
- **The command palette** opens a little faster each time and skips its entrance animation from your fifth visit onward.

### Fixed

- **Quieter handoffs** cut down on routine background updates and keep retried group replies in their original conversation.
- **Local data protection** keeps new pipi session files separate from your coding tools and protects personal files and commands during cleanup.

## v0.3.24 (2026-12-19)

### New

- **Automatic background updates**: Download new pipi releases silently in the background and install them automatically when you quit, with an inline status and progress card in Settings → General.
- **Selectable app icons**: Choose from 10 pipi app icon colorways in Settings → General, syncing immediately across the Dock or taskbar and in-app surfaces.

### Improved

- **Clearer quit & background service controls**: Added a first-class **Quit pipi Completely** (`⌥⌘Q` on macOS, `Ctrl+Shift+Q` on Windows/Linux) menu command to stop the app, sessions, automations, and background service together, scoped the running-session quit dialog's **Keep Running This Time** option to that single exit instead of changing Settings, and clarified background-mode behavior in Settings → Sessions.
- **Media previews**: Right-click images in chat or in the viewer to copy or save them, use ⌘C or Ctrl+C to copy the current photo, and right-click previews for zoom or video playback controls.

### Fixed

- **Reliable incremental in-app updates & macOS Applications guidance**: Restored incremental in-app updates on nsh 0.10 and added clear guidance to move `pipi.app` into Applications when macOS App Translocation blocks in-place installs.

## v0.3.23 (2026-12-18)

### Changed

- **Super Agent-only long-term memory**: Stopped automatically injecting `<pipi-memory-context>` blocks into delegated child sessions—long-term memory now stays inside Super Agents only, while existing historical transcripts continue rendering cleanly without raw tags.

## v0.3.22 (2026-12-17)

### Fixed

- **macOS login-session daemon recycle & bridge cleanup**: Detect macOS Aqua audit session mismatches after logout/re-login and safely recycle stale daemons (preserving all sessions and reaping detached `external-bridge-host`/ACP process groups), preventing `OSStatus -26276` trustd connection failures.
- **Background-off quit & logout cleanup**: Gracefully shut down idle daemons when quitting with background mode off (protecting active runs, remote monitors, and enabled triggers) and tighten windowless logout cleanup grace period to 15s.
- **ACP model & thinking rollback**: Serialize per-session model/thinking/config switches and atomically roll back or re-sync on rejection so failed switches never poison subsequent prompts or lock out recovery from bad saved models.

## v0.3.21 (2026-12-17)

### New

- **Full 14-coat classic mascot set & style switcher**: Restored all 14 original classic line-art cat and dog coats (including Classic Siamese) and added a `Modern` / `Classic` style switcher across `Settings → Pip appearance`, the Super Agent avatar picker, and onboarding.

## v0.3.20 (2026-12-17)

### New

- **Per-engine CLI update skip**: Skip and resume CLI update checks and update prompts per engine persistently—from `Settings → Agents` rows, the agent config drawer, or individual chips in the floating update capsule—with one-click resume.

### Improved

- **nsh v0.10.0 toolchain upgrade**: Upgraded the runtime toolchain, `nsh-extra` dependency, and CI release pipeline to `nsh v0.10.0` (with QuickJS-JIT 0.15.0 and full dual-architecture Apple Silicon + Intel macOS builds).

## v0.3.19 (2026-12-16)

### New

- **Classic cat avatar coat**: Restored the classic line-art cat as a selectable avatar coat in the Super Agent coat gallery.

### Fixed

- **Accurate Pi CLI update detection**: Fixed stale cached versions after upgrading Pi's managed install, ensured manual refresh re-probes wrapper and shim binaries, and recommended `pi update` instead of global npm installs.
- **Markdown wikilinks and front-matter notes**: Stopped escaping Obsidian/Logseq `[[wikilinks]]` when opening or saving Markdown documents, and stopped deleting notes containing only YAML front matter when closing their tab.
- **Clean Super Agent `/new` resets**: Fixed cross-engine Super Agent sessions retaining prior lineage after `/new`, preventing old conversation history and context from reappearing.
- **Accurate group chat `@mention` routing**: Upgraded `@mention` matching to longest-prefix resolution across the UI and daemon so names with spaces, overlapping prefixes, and CJK text or punctuation right after a mention route accurately while ignoring code spans, URLs, and email addresses.

## v0.3.18 (2026-12-16)

### New

- **Intel Mac (x86_64) support**: Added a signed and notarized Intel Mac installer (`pipi-0.3.18-mac-x64.dmg`) alongside Apple Silicon (`mac-arm64.dmg`), with an embedded `darwin-x64` Node 22 LTS runtime, native `x86_64` MCP stdio proxy, and `macos-x86_64` in-app auto-updates.

### Improved

- **Hardened macOS runtime & release integrity**: Syncs and verifies `node-runtime.json` byte size and SHA-256 after re-signing the embedded Node binary, enforces bundle-wide Mach-O architecture checks across all macOS executables, and tightens Hardened Runtime and dual-architecture release receipt SHA-256 verification.

## v0.3.17 (2026-12-16)

### Improved

- **Fluid iMessage-style send morph**: Super Agent messages now glide smoothly from the full composer width into their outgoing bubble with phase-locked text motion, delayed tail emergence, and faster turn handoff.
- **Sharper project memory relay**: Expanded the relay context budget for Chinese/CJK project decisions and filtered out generic filename and unit noise so child sessions receive the right project rules.

### Fixed

- **Draft, focus, and scroll continuity**: Closing or switching split panes preserves unsent drafts and attachments, switching primary tabs returns keyboard focus from the split pane, failed sends keep attached images, slight upward scrolling in group chats disengages auto-follow immediately, `⌘W` in group chats closes the tab before the window, and the command palette shows native split shortcuts on Windows and Linux.

## v0.3.16 (2026-12-15)

### New

- **In-conversation search (`⌘F`)**: Find text across coding sessions, Super Agent chats, split panes, and group chats with instant navigation and subtle highlights while keeping document search intact.
- **Desktop notifications**: Opt-in native notifications alert you when a Super Agent or group sends a visible reply while you are away or viewing another thread, and jump straight there on click.
- **Session rhythm & cost estimates in Usage**: Track hourly sessions for Today alongside weekly and monthly counts, switch charts across Sessions, Tokens, and Cost, and see API-equivalent cost estimates for current subscription models.

### Improved

- **Redesigned Shortcuts & keyboard flow**: Browse and search shortcuts with physical keycaps (`⌘/`), navigate Settings and split panes (`⌘⌥←/→`) smoothly from the keyboard, and spot active panes with gentle peripheral dimming.
- **Cleaner chats & everyday polish**: Desktop 1:1 Super Agent chats hide redundant left avatars for wider reading room, sent messages support safe lightweight Markdown, command palette rows show engine icons and live status dots, scroll pills reflect live reply state, and automation errors use a calm monochrome layout with expandable details.
- **Cross-platform chrome & faster performance**: Windows and Linux title bars and docked inspectors follow native geometry, live wallpaper shaders scale efficiently and pause when hidden, streaming blur-in eliminates subview churn, and memory search runs up to 150× faster.

### Fixed

- **Accurate Super Agent unread badges**: Silent runs, internal relays, and empty protocol turns no longer leave phantom unread badges on Super Agents.
- **Group chat stability & focus safety**: Fixed a group-dispatch error that could interrupt the daemon or leave members stuck typing, scoped group stops to the active group only, kept split document editors from stealing focus after closing Settings, and restored click-to-resume on paused video wallpapers.

## v0.3.15 (2026-12-15)

### New

- **Group Chat 2.0**: Bring multiple Super Agents into one zero-setup conversation with continuity-aware responder selection, role-aware delegation, visible `@member` handoff bubbles, automatic Markdown document cards for long handoffs, and unified inline rich media.
- **Clickable group subtasks**: Active child sessions now appear as concise chips in their originating group, open directly in split view, and return results to the correct group even when several groups are active.
- **Sub-sessions in Super Agent details**: The right-hand details panel now lists active and recent child sessions below Watching, with live status indicators and one-click split view.
- **Ultra and Persistent Codex reasoning**: Codex models that advertise Ultra or Persistent reasoning now expose both levels in the thinking picker and preserve them across new sessions, delegation, and resumed threads.

### Improved

- **Reliable Super Agent sending**: Sending while scrolled up now returns cleanly to the latest message, while first messages and long-distance short bubbles gently emerge in place instead of crossing the screen.

### Fixed

- **Group Chat images and layout**: Image paste, drop, and picker attachments now follow each member's real vision support, long assistant bubbles no longer overlap neighboring messages, and growing multiline composers no longer cover the bottom of the transcript.

## v0.3.14 (2026-12-14)

### Fixed

- **Reliable sidebar scrolling with long session lists**: Fixed large blank areas when scrolling down with many pinned Super Agents or a shorter window by removing the double-virtualization conflict, while preserving scroll anchoring when folders expand or collapse and keeping startup fast.

## v0.3.13 (2026-12-14)

### New

- **Gentle micro-fog streaming text**: Normal streaming replies now materialize through a GPU-accelerated dual-layer micro-fog fade that focuses softly, honors Reduce Motion, avoids dropped frames, and leaves Super Agent private-chat bubbles unchanged.
- **Quiet folding for background activity**: Consecutive silent automation triggers and child-session replies now collapse into slim 28px capsules with bounded drill-down cards, independent per-item details, and natural-day grouping.
- **Borderless inline video cards**: Inline MP4, MOV, and M4V videos now use edge-to-edge framing that reads aspect ratio and rotation from the first frame, removing gray pillars and list jumps while keeping a clean dark floating control capsule and aligned compact galleries.

### Improved

- **Smarter long-term memory**: Memory writes and compaction now use conservative deduplication, explicit supersession chains, persona/group-chat/SQL isolation, worktree-to-repository grouping, task handoff context injection, and reliable forget exclusions.
- **Calmer welcome composer**: Refined the welcome input shadow and the breathing space around the bottom workspace capsule.

### Fixed

- **Split-pane coding transcripts fold correctly**: Fixed tool calls and thinking steps sprawling flat across split coding sessions; folding state and running tool-call grouping now match the primary pane while remaining independent in each split.
- **Full-window right-details dimming**: Fixed narrow-window and split-pane right detail drawers leaving the sidebar undimmed; the whole window now dims consistently and clicking the sidebar closes the drawer.
- **Human replies reset agent relay protection**: Fixed `session_send` loop prevention so a real human message from desktop, WeChat, Slack, iMessage, or a group chat resets the exchange counter while unattended circuit-breaker protection remains intact.

## v0.3.12 (2026-12-14)

### New

- **Automatic update checks & one-click upgrades for installed Agent CLIs**: Quietly checks installed and enabled coding agent CLIs (Codex, Claude Code, Devin, Pi, Gemini, Copilot, OpenCode, and more) in the background after startup with an 18-hour cache, detects each CLI's real install channel (Homebrew, npm, pnpm, Bun, nvm/fnm/mise, Volta, or native self-updater) for safe one-click upgrades, gracefully falls back to copyable commands and release links for Nix or custom installs, surfaces a minimalist Liquid Glass floating update island in the top-right corner, and adds per-engine update controls plus an automatic-check toggle in Settings → Agents.

### Improved

- **Sidebar GitHub shortcut & polished Settings → About**: Restored the GitHub icon button in the wide sidebar's bottom-right corner (keeping `⌘K` / `Ctrl+K` for the command palette), fixed Settings → About to always display pipi's official app icon, and simplified the open-source row into a clean single line with a gentle twinkling star and a friendlier GitHub button.

## v0.3.11 (2026-12-14)

### Fixed

- **Zero ASCII wallpaper bleed-through during window resize**: Preserved macOS hardware-composited reading-veil and surface backdrop blur across live window and split-sash resizes so live ASCII and ambient wallpapers stay smoothly frosted behind chats instead of flashing through sharply.

### Improved

- **Lower macOS resize overhead**: Avoided keeping the hidden top hover bar's full-width Liquid Glass view mounted when invisible and skipped off-screen drawer animation updates during desktop window resizes.

## v0.3.10 (2026-12-14)

### Improved

- **New ink-ear cat app icon & brand mark**: Switched pipi's app icon (`icon.png`), brand SVG, and macOS DMG artwork to the standalone brush-ink-ear cat mark, cleanly decoupled from individual Bot avatar coats.
- **Redesigned all 14 built-in Bot avatars (Mid-Century Modern × Memphis)**: Rebuilt all 7 cat and 7 dog Super Agent portraits with retro Mid-Century Modern silhouettes, Memphis color-blocking, geometric patterns, and asymmetrical framing — preserving existing coat selections, custom avatars, and all live dynamic moods (blinking, writing, thinking, happy, resting, listening) with a gentle geometric backdrop sway.

## v0.3.9 (2026-12-14)

### New

- **Unified conversation width & Fill (Full-width) option**: Unified the conversation stage and composer alignment across Super Agents, group chats, and coding sessions so switching between any chat keeps the input bar pixel-aligned with zero horizontal jump across wide and narrow windows; added a fourth **Fill** width option in Settings → General (stretching messages, code blocks, and the composer across the full pane while keeping coding prose capped at a comfortable `1040px` measure).

### Improved

- **Chat leads Workspaces & stable 6-folder fold**: Placed **Chat** first inside Workspaces so **Show more… / Show less** sits cleanly at the bottom of the section, and locked the collapsed workspace cap strictly to 6 folders so opening a **Recent** session from a folded workspace never expands Workspaces or shifts Recent downward.

### Fixed

- **Reliable sidebar drag-to-reorder after list recycling**: Stored mounted `DropRow` handles and measurement refs as per-key sets in `views/sidebar-drag.tsx` so transiently aliased stale `<List>` cells can never overwrite or erase a visible row's handle, eliminating frozen lifted rows, overlapping text, and dropped reorders when dragging Recent sessions after collapsing/expanding sections.
- **Group chat alignment & docked-inspector throw accuracy**: Aligned group chat messages, `@` mention popups, and error banners to the shared conversation stage and measured the inner content width inside docked right inspectors so message throws land cleanly without offset.

## v0.3.8 (2026-12-13)

### Improved

- **Tactile magnetic-detent Effort Fader**: Upgraded the Bayer pixel-dither reasoning fader with continuous magnetic notch resistance, underdamped spring settle and flick momentum, elastomer rubber-band overscroll at track endpoints, velocity-reactive Bayer pixel surge, a breathing thumb capsule with recessed grip ridge, seamless `Off` ↔ active crossfade, and desktop hover notch highlighting — with zero idle CPU and full Reduced Motion support.
- **Lower memory footprint & bounded session retention**: Bounded Antigravity (`agy acp`) Go heap (`GOMEMLIMIT=256MiB`, `GOGC=50`) and macOS `MallocSpaceEfficient=1` while honoring explicit environment overrides; accelerated idle unload for finished non-persona child sessions (`75s` TTL) while keeping the 8-minute hot window for Super Agents and top-level chats; tightened parked coding-surface slimming to `90s` without reducing the 6-persona instant hot-switch pool; and capped Markdown AST, action-row, and snapshot prefetch caches with bounded LRU limits.

## v0.3.7 (2026-12-13)

### New

- **Slack (Socket Mode) & local macOS iMessage Super Agent channels**: Built a unified channel adapter architecture and added native **Slack** (pure outbound Socket Mode WebSocket with DM/thread routing, one-click App Manifest copy, allowlist/pairing gate, and two-way file uploads) and **macOS iMessage** (local read-only Messages database watcher with `attributedBody` decoding, Full Disk Access checklist, `imsg`/`Messages.app` sending, and self-chat echo protection) companions alongside WeChat.
- **Four theme-synced live ambient wallpapers**: Added **Diffused (Aurora)**, **Pixel**, **ASCII**, and **Jellyfish** procedural WGSL live wallpapers that automatically harmonize with all 6 palettes and 7 accent colors in light and dark modes, with crisp live `<Canvas>` preview cards in Settings → General and Onboarding.
- **Bayer pixel-dither Effort Fader & symmetric 3-column engine popover**: Replaced stacked reasoning rows with a tactile Bayer pixel-dither hardware fader (`EffortFader`) — vertically mounted as a symmetric `48 | 324 | 48` right rail in desktop engine popovers (giving up to 11–12 model rows at once and one-step access to all 6 thinking levels) and horizontally in the 308px Super Agent inspector, with adaptive high-contrast inversion across every theme including Dark Graphite.

### Improved

- **Roomier engine & model popover**: Upgraded standalone engine popovers to a constant `420 × 452px` (`348 × 396px` single-engine) with safe viewport clamping, eliminated the dead same-engine footer bar, added an always-visible brand active indicator on the left engine rail, tightened model rows to `32px`, collapsed speed/service-tier options into a clean single-row tuning dock, and added an in-pane picker overlay for long model option lists.

### Fixed

- **Zero pullback on downward sidebar scrolling**: Kept the expanded sidebar's top spacer mounted with a 1pt floor and layout-measured compensation so scrolling down across the first window shift never pulls rows backward or oscillates.
- **No premature deliverable cards during streaming**: Deferred coding-turn `present_files` media cards, created persona cards, and automation receipts until the streaming reply settles so cards never jump downward underneath half-written text.

## v0.3.6 (2026-12-12)

### Fixed

- **Smooth slow scrolling in the expanded sidebar**: Added a hysteresis dead zone and blockwise recentering to the sidebar's visible row window, aligned estimated row heights, and removed duplicate top spacing on project and Chat rows so slow upward scrolling never stalls or oscillates at a row boundary.
- **Steady stop button & clean entrance motion**: Stopped the desktop message bar's stop and send buttons from replaying entrance animations on every keystroke during a run, kept the docked 308px right-hand inspector steady when moving in and out of Settings or persona rules, and prevented model option segmented bars from flickering when switching presets.
- **Reliable cold-start wakeups & seamless cross-engine handoffs**: Waited for an agent's advertised model catalog before sending the first prompt after a cold start or idle wake with automatic stale-model recovery; rebuilt cross-engine handoff context from saved history even if you switch chats or restart before sending the first message; preserved full pre-switch history in split panes; honored explicit model, thinking, and option picks when switching engines on coding conversations; and stopped empty round-trip switches (`A → B → A`) from leaving self-switch dividers.
- **Group chat & New Group polish**: Isolated per-group drafts, attachments, and inspector edit state so switching groups never mixes drafts or renames the wrong group; made the `@` mention popup fully keyboard-drivable (arrows, Tab/Enter to complete, Esc to dismiss without sending partial text); wired the group stop button to interrupt the responding member; fixed Chinese IME composition in New Group member search so Backspace and Enter never delete selected chips or submit mid-pinyin; prevented duplicate group-delete actions; restored the sidebar toggle and drawer auto-collapse in narrow/rail layouts; and stopped covered or unfocused group chats from silently clearing unread badges.
- **Predictable Escape, shortcuts, split-pane focus, and sidebar badges**: Pressing `Esc` while renaming a Super Agent now cancels the edit without saving or closing the inspector; `Esc` in Settings clears search or steps back from Pi Providers before closing Settings; `Esc` with a `/` or `@` menu open closes the menu before a docked inspector; `Esc` and `⌘.` stop the focused split pane instead of the primary pane; `⌘↵` no longer fires into a covered split pane from Settings or persona rules; failed split-pane sends roll back staged bubbles and restore drafts and attachments; `⌘⇧I` no longer opens Pip's inspector on ordinary coding chats; split-pane inspectors work while the primary pane shows a document; `⌘B` passes through for bold formatting in document and persona editors; sidebar unread, blocked, and failure cues now stay visible while viewing docs, groups, or Settings; narrow Settings → Archive regained its back button; and message-bar queue vs. steer labels now match actual behavior in both idle and running states.

## v0.3.5 (2026-12-11)

### New

- **Unified 308px right-hand inspector for Super Agents and groups**: Clicking a Super Agent's header pill or `(i)` now slides open a spring-animated right-hand inspector right alongside your chat (docked on wide windows, frosted glass overlay on narrow windows and split panes) instead of leaving the conversation for a full-screen form — complete with live centered avatar & inline editing, compact model/effort controls, active automations, WeChat pairing details, and unified group chat inspection.
- **Coding transcript width setting**: Added a Compact / Standard / Wide transcript width control in Settings → General so coding conversations and their message box scale together cleanly without altering Super Agent or group chat bubbles.
- **Settings search & visual theme previews**: Added instant keyword search and grouped navigation in the Settings sidebar, paired with crisp mini-window appearance cards (including a clean diagonal split for System mode) and refined palette swatches.

### Improved

- **Unified three-tier Settings surfaces**: Harmonized sidebar, canvas, and card surfaces across all 6 color palettes in light, dark, and wallpaper modes, replaced remaining mismatched flat gray panels in Usage, Archive, and About, and sharpened dark-mode segmented controls and steppers.
- **Focused `PERSONA.md` rules editor with side-by-side split**: Opening a Super Agent's persona rules now enters a dedicated clean editor with one-click side-by-side split view back into the chat, keeping the document tab strip uncluttered.
- **Silky header alignment & mascot coat sync**: Fixed centered Super Agent headers lagging by a frame when toggling the right-hand inspector, and kept Pip's default mascot coat in sync whether changed in Settings or in Pip's inspector.

## v0.3.4 (2026-12-11)

### New

- **Continuous history across engine switches**: Switching a Super Agent or coding conversation to another engine now preserves your prior conversation history persistently across reloads, chat switches, split panes, and connected devices, stitching recent turns seamlessly with a quiet switch divider and loading earlier turns across engine files as you scroll up.

### Improved

- **Steady engine & model picker**: Locked the desktop engine and model popover to a constant height so switching between engines with different model lists or options never jumps in size or flips between opening upward and downward.
- **Cleaner group creation**: Removed the misleading member-limit counter (`0 / 32`) from the New Group search bar while keeping the group size cap enforced in the background.
- **Automatic background storage housekeeping**: Added bounded background maintenance for the local media cache, capped session-repair backup copies, safely truncated oversized tool outputs when persisted, and pruned orphaned search-index entries for deleted conversations without touching saved memories.

### Fixed

- **Self-healing long-running conversations**: Blocked empty prompts before they can enter session history, automatically repaired recoverable structural errors in Pi session trees with a safe backup so long-running conversations recover without losing context, and replaced raw protocol error dumps with clear localized guidance.

## v0.3.3 (2026-12-11)

### Improved

- **Byte-budgeted history snapshots**: Opening long-running conversations now adapts snapshot size automatically — externalizing large inline screenshots to local media cache, trimming older turns when recent messages are heavy, and safely bounding oversized tool outputs so chats open smoothly.
- **Chunked control transport**: Large control payloads now stream transparently in bounded chunks instead of relying on a single frame, keeping the multiplexed desktop control connection resilient even on multi-megabyte responses.

### Fixed

- **Large Personal Agent sessions failing to open**: Fixed a command-routing mismatch that bypassed tail history cropping and sent full multi-megabyte transcripts in one frame, which exceeded the native WebSocket frame limit and caused Pi sessions with large histories to disconnect with "Pi exited / unable to start".

## v0.3.2 (2026-12-11)

### New

- **Conversational WeChat pairing**: Replaced the top WeChat pairing banner with native in-chat bubbles — connect, scan QR inline, copy the 6-digit pairing code in one click, and confirm linking right inside the conversation without extra banners or wasted opening messages.

### Improved

- **Cleaner Super Agent welcome stage**: Removed the duplicate engine pill beneath the welcome composer and fixed localized Super Agent welcome titles in split panes.

### Fixed

- **WeChat image uploads & downloads behind proxies**: Fixed encrypted binary media uploads corrupting or failing with large-argument errors when running behind an HTTP proxy, and raised proxied media download bounds to match the full attachment size limit.
- **Narrow desktop sidebar polish**: Fixed narrow-window drawer group headings expanding to touch height and overlapping the row beneath them, and prevented clicking a session inside the narrow drawer from accidentally triggering a split-pane drag.

## v0.3.1 (2026-12-11)

### Improved

- **Native IM creation flow**: Clicking `+` now opens a clean split menu for creating a Super Agent or starting a group chat — New Super Agent opens a focused centered sheet with top templates, and New Group uses a standard searchable member checklist instead of mixing both flows together.
- **Centered cinema image lightbox**: Redesigned media preview into a full-window dark cinema backdrop that geometrically centers images across the entire window with a single clean bottom bar for single or multi-image galleries.
- **Cleaner interactive question dock**: Interactive agent questions now take over the bottom dock cleanly with zero clipped dark shadow seams, while keeping a quiet option to queue a follow-up message.

### Fixed

- **False delivery failures on queued messages**: Fixed a command-response routing collision across attached sessions that could falsely flag a queued message with a red retry icon while an agent was busy before flipping it to Read moments later.

## v0.3.0 (2026-12-10)

### New

- **Full-canvas workspace pages**: Reimagined Settings, Super Agent profiles, creation, and multi-agent comparison as spacious full-stage pages instead of stacked dialogs, with a clean global Automations watchboard in the sidebar and unified Memory management in Settings.
- **Studio color palettes & accents**: Added 6 curated palettes (Default, Notion, Linear, Nord, Tokyo Night, and Catppuccin) paired with 7 independent accent colors in Settings → Appearance.
- **Unified three-island message bar**: Every desktop conversation — Super Agents, coding sessions, group chats, and split panes — now shares one compact Liquid Glass message bar with an inline engine/model switcher, a side-by-side Stop + Send action while running, and decoupled question cards.
- **Left icon-rail engine & model switcher**: Redesigned the engine and model popover with a compact vertical icon rail alongside a focused model, reasoning effort, and speed panel.

### Improved

- **Flicker-free session switching & smoother resizing**: Rebuilt conversation switching for instant, atomic transitions across frequently visited Super Agents and coding sessions with zero header unmounts, zero double-flashes, per-session draft preservation, and steady layout when resizing windows.
- **Focused session header & cleaner creation**: Removed the confusing hidden open-tabs list from the top session popover so it focuses purely on the active session, workspace, branch, parent link, and open documents; streamlined Super Agent creation and aligned list rows cleanly.
- **Smarter, always-current Super Agents**: Super Agents now dynamically reflect the latest capabilities, installed engines, and app locations across updates, and describe what they can help with in plain language.
- **Community PRs welcome**: Opened the public repository to external pull requests with clear contributor guidelines and automated PR checks.

### Fixed

- **Instant engine switching for busy Super Agents**: Eliminated UI freezes when switching engines on Super Agents with hundreds of historical child sessions, while preserving preset routing (including WeChat companions) and applying saved model/effort choices on cold startup.
- **WeChat companion reliability & background delivery**: Fixed long-polling recovery, media retries, and automatic delivery of asynchronous colleague updates, reminders, and shared files back to WeChat.
- **Markdown tables, popovers & presence polish**: Sized Markdown table columns proportionally by content and fixed wrapped inline code shifting down a blank line, fixed mouse-opened popovers highlighting the first option, removed redundant idle footer labels and failed-delivery text under retry icons, and unified sidebar running avatars to stay still.

## v0.2.98 (2026-12-10)

### New

- **Visible, reversible Super Agent memory**: Open a Super Agent's `(i)` drawer to see its saved memory count at a glance and launch a calm memory window to browse, search, filter (All / Pinned / Global), add new notes inline, pin or unpin important items with a 4 KB budget meter, and forget memories with one-click Undo.

### Improved

- **Smarter Chinese & mixed-language memory recall**: Upgraded memory search for Chinese compound terms and mixed Chinese/English queries, with relevance and recency ranking, automatic project-level pinned memory recall, write-time deduplication, and safe compaction of duplicate historical notes.
- **Dramatically lower memory & disk usage**: Long conversations and multi-agent sessions now use over 40% less memory overall while preserving complete history on disk; images sent in conversations are cached cleanly outside conversation logs to keep history files compact, and streaming replies do less redundant work per frame.
- **Group chat reading & top bar parity**: Scrolling back in group chats now holds your reading position instead of jumping to the bottom on new replies, with a Jump-to-Latest pill and soft top fade; the top toolbar matches 1:1 chat alignment and adds a quick split-view toggle.
- **Quieter sidebar footer**: Replaced the permanent external link in the sidebar footer with a quiet Command Palette (`⌘K`) shortcut.
- **8-language wording & grammar polish**: Fixed mistranslations of "Memory" across Traditional Chinese, Japanese, German, and Korean, refined singular/plural counts, and polished labels and status badges across all 8 languages.

### Fixed

- **Group chat mentions, rename focus & bubble edges**: Fixed clicking items inside the `@mention` picker, restored focus reliably after inserting a mention or starting an inline rename, and fixed trailing punctuation clipping slightly on outgoing group chat bubbles.
- **WeChat pairing banner & media reliability**: Prevented the WeChat pairing banner from overlapping the first chat bubble, fixed the dark-mode QR scan button icon contrast, and added clean timeouts to WeChat media transfers so stalled uploads or downloads never hang replies.
- **Markdown streaming & table edge cases**: Hardened Markdown table detection and streaming formatting inside nested lists, blockquotes, and fenced or indented code blocks.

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
