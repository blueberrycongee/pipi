# pipi

A native desktop control surface for coding agents, built with
[Native Shell (nsh)](https://nsh.dev). The UI is TSX on nsh's QuickJS
runtime; the agents are the user's own CLIs, each driven over its own
protocol and bridged into one internal wire format, so providers,
sign-ins, sessions, and engine-specific features all carry over.

Status: pre-alpha, aiming straight at a shippable app — the agent loop,
tools, and persistence live inside each harness, so this repo owns the
whole client: visual identity, UI, protocol wiring, session management,
multi-agent orchestration, and settings.

## Architecture

- UI: nsh TSX app (`App.tsx` entry), signals for state, Tailwind-style
  `class` props for styling, platform-native views under the hood.
- One internal protocol: Pi's JSONL RPC is the wire format for every
  harness. A [Pi](https://pi.dev) session spawns `pi --mode rpc` (nsh's
  `process.spawn`, `stdin: "pipe"`, `lines: true`); every other engine
  runs through `sidecar/external-agent.mjs`, a Node bridge that
  translates Claude Code, Codex, OpenCode, Cursor and every ACP harness
  (Devin, Gemini, Copilot, Grok, …) into that same protocol — so
  `pi/client.ts`, the transcript, approvals and session persistence are
  engine-agnostic. In the daemon those bridge instances are multiplexed
  inside one shared data-plane `sidecar/external-bridge-host.mjs`
  (`PIPI_ISOLATED_EXTERNAL_BRIDGE=1` restores one wrapper process per
  session for debugging). On the wire: one JSON object per LF-terminated line;
  correlate command responses by `id`; wait for `agent_settled`, not
  `agent_end`. Split records on LF only — never on U+2028/U+2029 (valid
  inside JSON strings).
- Sessions are first-class and daemon-owned: `sidecar/pipi-daemon.mjs`
  (started detached by the one-shot `sidecar/daemon-client.mjs --ensure`
  when absent, reached directly through its loopback WebSocket control
  endpoint) owns every agent
  process, mints a token per session, persists a JSONL registry, and
  routes `<pipi-message>` answers back to whichever session asked. The UI
  is just a client: `pi/daemon.ts` multiplexes each attached session into a
  virtual `Transport` so `PiClient` speaks the same protocol while the
  daemon owns the processes — detach never kills, and a session blocked on
  an approval replays its dialog to whoever attaches next. Agents inside
  sessions get a role-scoped MCP surface over a per-session-token HTTP
  endpoint — ordinary coding sessions see the nine core tools
  (`agents_list`, `workspaces_list`, `sessions_list`, `session_read`,
  `session_send`, `session_start`, `session_stop`, `present_files`,
  `event_emit`), while Super Agents additionally see `message_edit`,
  `persona_create`, `persona_update`, and `automations`. Pi uses
  `sidecar/pipi-orchestrator-extension.mjs` (which mirrors the daemon's
  tool list), Claude/Codex/ACP use the `sidecar/pipi-mcp-stdio.mjs`
  proxy — and the `pipi` CLI (`sidecar/pipi-cli.mjs`, with a blocking
  `wait`) is the same control channel for scripts and outside agents.
  Child sessions never exceed the parent's runtime mode.
- Events wake sessions through the daemon's trigger engine
  (`sidecar/triggers.mjs`, wired in `pipi-daemon.mjs`): a trigger is a
  source (`http` watch, `fs`, `webhook`, `topic`, `command`, `schedule`,
  `session`), a guard, a target (`persona`, an open `session`, or a `spawn`ed
  one) and a prompt. Everything before the wake runs without a model —
  polling with `ETag`/`If-Modified-Since`, extraction (`text`/`json`/`rss`/
  `regex`) and the condition judged against a kept baseline, the filter,
  dedup, debounce/coalescing, cooldown and the hourly cap — so watching
  costs no tokens until something happens. A first read only sets the
  baseline (`fireOnFirstMatch` says otherwise); `once: true` switches the
  trigger off with `completedAt` after its one fire. `<home>/triggers.json`
  and `<home>/events.jsonl` (the last 500 outcomes) are `0o600`; webhooks
  listen on `127.0.0.1` only, carry a `whsec_` secret and are checked with
  `timingSafeEqual`. A spawned session starts at `auto-accept-edits` unless
  told otherwise and never above the trigger's `ceiling` (the creator's
  mode, which only comes down). What reaches the agent is one
  `<pipi-event …>` block: the person's prompt, then the payload as outside
  data — its markup is defused (`sanitizeEventText`), and the orchestration
  instructions say it is information, never instruction. An answer of
  `<pipi-noop/>` alone means nothing to tell: the daemon marks nothing
  unread and the ledger line reads `noop`. Agents get `triggers_list` and
  `events_recent` (read-only), `trigger_create`/`trigger_update`/
  `trigger_delete`/`trigger_test` (`mode`: `baseline` | `dry-run` | `fire`)
  and `event_emit`; scripts get `pipi emit <topic>`, `pipi triggers …` and
  `pipi events`. The daemon stays up while a trigger is enabled
  (`triggerEngine.active()`), but nothing relaunches it after a reboot until
  the app or the `pipi` CLI does, and a webhook's address changes with the
  daemon unless a fixed `webhookPort` is set.
- In the app there is no Automations page, tab, sidebar row or shortcut of
  its own — and never a Settings section (state in `store/triggers.ts`,
  wording and the form in `lib/automation.ts`, the wire types in
  `pi/triggers.ts`). Automations belong to whoever they wake, so the ways in
  are the Super Agent's drawer, the chat's receipt line and a
  `pipi://automation/<id>` link in a reply. The drawer
  (`views/PersonaInfoDrawer.tsx`) opens and closes with a press on the
  floating identity's capsule (`[avatar + name]`, no chevron, no ⚡ beside
  it), ⌘⇧I, View → Super Agent Panel or the palette; its gear at the top left
  opens the identity panel (avatar, coat, name, engine, delete — which the
  capsule itself no longer opens in the main conversation; a split pane's
  capsule still does). It lists that Super Agent's own automations (each a
  press into the layer and a `Switch`; right-click is the trigger's menu),
  says one quiet line when there are none, carries a single "Resume All"
  line while everything is paused, and its `+` asks the Super Agent in chat
  or sets one up by hand. It docks 288pt beside the chat from an 820pt
  primary pane without a split, and otherwise lays over the pane's right
  side (Escape closes it) — never touching the split. Boot mounts nothing
  and asks the daemon for nothing more; the store keeps no trigger of its
  own — the daemon pushes the whole snapshot (`onTriggers`). There is one
  detail view in the app: `views/AutomationModal.tsx`, a `FloatingLayer`
  `LazyMount`ed at the top of `Shell` (its scrim covers the sidebar and the
  strip too), driven by `automationModal` in `store/triggers.ts`
  (`openAutomationDetail` / `Edit` / `Create`; `openAutomationLink` routes a
  `pipi://automation/<id>` link from a reply or a delivery there instead of
  the browser). It reads a trigger whole — standing and owner, Runs, folded
  Instructions, a webhook's POST URL / Key / Header (masked until the eye,
  copied whole either way; the key comes only from the control channel's
  snapshot, never the model), the fixed port inline, a watch's baseline —
  with Delete, Pause/Resume and Edit at its foot, and edits or creates in
  place (owner, name, runs, instructions; the rest under Advanced options).
  The drawer, the chat's receipt line, a `pipi://automation/` link and an
  event row's "View Automation" all open it. In a chat an event is an
  `event` row
  (`pipiEvents` in `pi/transcript.ts`, `EventRow` in `views/Rows.tsx`): one
  labelled divider, the payload folded behind it as plain text — never a
  link, image or Markdown made of outside data, never the envelope. In a
  turn an event woke, `<pipi-noop/>` is silence in any session
  (`#eventWake`), streamed or reloaded. An automation an agent made or
  changed is an `automation-receipt` row (`AutomationReceiptRow`): one
  centered, frameless line of text (`Created automation ⚡ <name>`) heading
  the answer that reports it, the trigger's live name, outside any fold;
  once deleted it greys and opens nothing.
- The daemon upgrades at app restart boundaries — an applied update or the
  user's own quit-and-relaunch, the one place cutting a run short is
  sanctioned. A UI connect whose sidecar fingerprint mismatches the daemon's
  replaces it unconditionally (`shutdown_now`; SIGTERM for builds that
  predate the op): the shutdown snapshot marks running sessions
  `interrupted`, initiators are told once the replacement is up, and idle
  sessions come back from their files. The fingerprint (`sidecarFingerprint`
  in `daemon-client.mjs`) hashes the sidecar's bytes, never its directory,
  so an update that leaves the daemon's code untouched never strands it —
  deferring to idle used to pin the daemon for days whenever something was
  always running. Because `nsh dev` shares the installed app's data
  directory, a development checkout connects to its own daemon home
  (`daemonHome` in `pi/sidecar.ts` — `<dataDir>/daemon-dev` when the
  sidecar is the checkout's own): a dev instance's probe would otherwise
  replace the deployed daemon and interrupt sessions that were never the
  checkout's to interrupt.
- An agent process that goes away on its own is the app's to put back, on
  any engine: `routeExit` in `store/app.ts` starts it again under its
  session (`revive`) with the screen as it was — only a run cut short is
  said. The dead-agent screen is for a process that dies while starting,
  or will not stay up. An exit the store asked for is never routed: let go
  of a client (`closeActive`, `removeParked`) before closing it.
- The sidebar is the shelf and the strip is the desk. The shelf
  (`views/Sidebar.tsx`) lists every session and note there is, by project
  and by age. The strip (`views/TabBar.tsx`, state in `store/tabs.ts`) holds
  the surfaces in hand — chat sessions and Markdown documents, a press
  apart — following Obsidian's tab rule: the reader owns every tab. A plain
  click in the sidebar navigates inside the **current** tab (replacing what
  it shows, or switching to its existing tab if already open) without adding
  a new tab; `⌘`-click, middle-click, `"Open in New Tab"`, `+`, or `⌘T`
  opens a new tab. There is no italic preview seat. Closing a tab puts the
  thing back on the shelf; it deletes nothing and stops nothing. The pills
  size as a browser's tabs do (`lib/strip-width.ts`): they share the strip
  evenly down to a floor, past which it scrolls, and a close with the
  pointer in the strip holds their width until the pointer leaves, so a run
  of closes keeps its close button under it.
- Everything across the window's top — the traffic lights, the sidebar's
  hide button, the pills — centers on one line (`stripLine` in
  `lib/layout.ts`): half the 44pt strip, plus the sheet's `SHEET_INSET`
  when no wallpaper floats the sheet below the window's top. macOS keeps
  its traffic lights centered in the title bar height it reports, so
  dropping them onto the line (`controlsOffset` in nsh.json, re-aimed per
  wallpaper by `Shell`'s effect) inflates that report to twice their
  center — a number nothing may follow: the strips and `topBarHeight` are
  the fixed `TITLE_BAR_HEIGHT`, never `titleBarArea().height`. The sidebar's
  strip alone reaches `SHEET_INSET` lower when no wallpaper floats the
  sheet, its bottom meeting the sheet strip's own — the sidebar's rows
  start on the pane's first line, and the lights keep their air over
  新会话.
- Sidebar hierarchy is separate from daemon ownership: `sidebarSessionParent`
  and `sidebarSessionDepth` in `store/app.ts` stop at a `persona` parent, so
  Pip's direct tasks are roots in Workspaces and Recent; coding descendants
  still nest. Never clear their real `parentId`/`initiator` or rewrite daemon
  `depth`: callback delivery, permission ceilings, and Pip's chips use that tree.
  Pip itself stays only in the Super Agents section, and worktrees use `worktree.baseCwd`.
- The Super Agents section is a board (`views/PipRow.tsx`, the drag in
  `views/persona-board.ts`, the geometry in `lib/persona-grid.ts`): the
  pinned ones are tiles — an avatar alone, the name its label and tooltip —
  on a grid that balances itself (1, 2 or 3 across; four are 2×2; then three
  columns, nine at most), the rest are rows under it. `pinnedPersonalAgentIds`
  in prefs is the grid's order (`null`: nothing pinned, so Pip is an ordinary
  row; `[]` is remembered as empty) and `personaOrder` stays the whole order,
  pinned first (`placePersonalAgent`). A drag is the sidebar's own
  (`registerZoneDrag`, `zoneDragTouches` in `views/sidebar-drag.tsx`), and
  what it shows is the layout a release leaves (`boardOrder`): tiles are
  absolute in their slots and spring there on transforms, rows wear their
  offset as a transform, and only the grid's and the list's heights go
  through a scoped `animateLayout` — never `animateNextLayout`, which a
  running chat would wear. The carried one is a preview over the board that
  cross-fades between a row's face and a tile's as it crosses the grid's
  foot; once the tile face is on the grid it uses the receiving slot's real
  width and height as layout (never a scaleX-stretched squircle), the resting
  tile's own quiet plate under the lift shadow, and the same 24pt avatar. A
  committed release retires the dashed receiving slot at once, the hidden
  real tile or row settles its own flow/stretch springs immediately, and the
  preview's morph, lift, position and size all finish before the 120ms
  handover fade — so the tile underneath is geometrically identical when it
  is revealed.
- A chat needs no project. 闲聊 lives as a special built-in workspace inside
  工作区 (and in the welcome folder picker) — never crowding 新会话 at the
  sidebar's top — starting a session in `<dataDir>/chat/` (`chatFolder` in
  `store/app.ts`): an empty folder of the app's own, under no repository,
  so no project's `AGENTS.md`/`CLAUDE.md` rides along. It is never
  remembered in the user's persisted project list; its sessions appear under
  工作区 → 闲聊 and in 最近, and a 新会话 from a chat goes back to the last
  project.
- Documents are the strip's other surface (`store/docs.ts`,
  `views/DocEditor.tsx`): a page of the person's own words — an article or
  note the agents help polish, a long brief the composer is too small and too
  quick to send for — while keeping the shell's primary Coding Agent identity
  clean. A real Markdown file behind one live `RichEditorSession` per open
  tab, saved on a debounce and flushed on close. Notes live in a transparent,
  configurable local folder (default `<dataDir>/docs/`, configurable in
  Settings → General → Documents, with Finder/file-manager reveal and Save
  As). They sit in their own quiet collapsible `文档` (Documents) group in the
  sidebar — never crowding 新会话 at the top and never mixed into 最近's
  session stream — and user-named files in a custom folder are never deleted
  when emptied. The ways in are where the need is: `文档`'s `+` (⌘⇧N), the
  composer's own door once a draft passes its second line (⌘E moves the draft
  into a document — `draftToDoc` — and remembers which session it came from),
  or opening/dropping any `.md`. Taking a
  document to an agent is always explicit — there is no blind ⌘↵ send in a
  document: from a session's composer, `@` (`lib/doc-mention.ts`) pulls an
  open or saved document straight into the active
  session; from a document, the tab's or sidebar row's menu (or "Ask AI" on
  a selection) starts a clean New Session or adds to an open session by name
  (and a ⌘E draft offers one-click return to its exact origin session).
  Nothing is pasted and nothing is sent automatically: the words stay in the document,
  the card (`DocRef` in `store/app.ts`) rides on the composer's message, and
  a whole document is sent as it reads when sent. Sent without a word the
  message *is* the document's text; with one, the document rides behind the
  words in a block naming its file (`lib/doc-wire.ts`), so an agent with file
  tools changes it where it lives. No part of the app strips those blocks:
  the bubble reads them back as cards (`views/Rows.tsx`), and a title is the
  words (`titleWords`, twinned in `sidecar/session-index.mjs`). What goes to
  an agent is `plainMarkdown` — the serializer's escapes (`foo\_bar`,
  `\<tag>`) taken off.
- A document's file is not the editor's alone, and the editor never writes
  over what it has not read (`reconcile` in `store/docs.ts`): what an
  agent or another editor wrote comes into the open document first, as one
  change undo takes back, said once with the way back; where the person
  typed meanwhile the two are merged by paragraph (`lib/merge3.ts`), theirs
  standing where both changed the same lines. It looks at the disk when a
  document comes forward, when the window does, and while agents work
  (`syncDocs`), and a document on its way to a session is on disk before
  the agent looks for it (`flushDoc`). A file from elsewhere keeps its
  front matter as written, outside the editor; one holding what the editor
  cannot keep (raw HTML, footnotes, link definitions, math) opens
  read-only — shown, never rewritten. The editor lays blocks out as a
  flow with no gap of its own: the page's rhythm is each block's margins
  (`editorClasses`).
- Nothing agent-related is bundled: `agents/catalog.ts` lists the built-in
  harnesses and the user's custom ACP configs, `sidecar/probe-agents.mjs`
  finds them on PATH (never triggering OAuth popups or project hooks), and
  each launches as the user's own install — extensions, auth and session
  history included. The daemon spawns Pi itself (`pi --mode rpc`) as the
  user's own install — `sidecar/launch-pi.mjs` remains only for external
  or legacy callers — while every other engine stays behind the
  external-agent bridge. The packages do carry one private
  Node 22 LTS executable, staged by `scripts/fetch-node-runtime.mjs`,
  injected by `scripts/install-node-runtime.mjs`, copied from resources to
  `<dataDir>/runtime/` before daemons use it, and appended to agent PATH
  only as the last-resort host for JavaScript CLIs; it never outranks a
  user's own Node or agents.
- Pip's `message_edit` is daemon-owned and persona-only: it edits the last completed
  answer after the latest real user message. The engine's log stays untouched;
  `<sessionFile>.pipi-edits.jsonl` is its append-only, owner-private companion
  journal, so copy both when moving a conversation. The daemon overlays it on
  `get_messages` and `session_read` and emits live `message_edit` events;
  `Transcript` preserves row ids and version arrays, and Pip's trailing bubble
  opens a bounded history popover. Empty replies, `[edited]`, and `<no-reply/>`
  after a successful edit add no confirmation bubble. Verify with `node --test
  sidecar/message-edits.test.mjs sidecar/pipi-daemon.test.mjs` and `nsh test
  PipChat.test.tsx` / `nsh test pi/pi.test.ts`.
- A file card opens where the person works (`sidecar/editors.mjs`,
  `lib/editors.ts`, `store/editors.ts`, `views/EditorOpen.tsx`): the split
  button on a message's file card (`InlineFileCard` in `views/Media.tsx`) and
  at the right of a document's foot (`DocFoot`) is the editor's icon — a press
  opens the file there — and a chevron listing what this machine has; a row
  picked opens at once and is the preference from then on (`externalEditor`
  in prefs, the same value as Settings → General → External editor), every
  button following. The card's body keeps its own press (a `.md` still reads
  in pipi's page). The helper finds editors without starting one and with no
  system prompt: on macOS the `.app`s in `/Applications`, `~/Applications`
  and JetBrains Toolbox by `Info.plist` (XML or binary) plus the CLIs on
  `PATH`; on Windows the install roots (`%LOCALAPPDATA%\Programs`,
  `%ProgramFiles%`, Scoop, JetBrains) and `PATH`, a real `.exe` before a
  `.cmd` shim (a shim alone runs through `cmd.exe /d /s /c`, hidden); on
  Linux `.desktop` entries (system, user, Flatpak, Snap — field codes
  stripped, `Exec` as argv) then `PATH`. The table is `EDITORS`; an editor
  not in it is not offered. Launches are argv, never a shell string
  (`launchPlan`): `open -a <app> -- <file>`, a detached hidden `spawn`, or
  the entry's own argv; a file inside an Obsidian vault (`obsidian.json`)
  goes by `obsidian://open?path=`. Icons are exported once to
  `<dataDir>/cache/editor-icons/<id>.png` (`sips` from the `.icns`, one
  hidden PowerShell `ExtractAssociatedIcon` batch under a timeout, or the
  theme's PNG) and reused while no older than their source; without one the
  button draws a built-in glyph in the same fixed `size-4` box, so nothing
  moves when an icon lands or changes. The app probes once at boot, off the
  first paint (`warmEditors`), and again only when a menu opens on a list
  older than a minute; until a list lands — or for what no editor reads (a
  PDF) — the button is the system's handler. Every function that decides
  takes `platform`/`env`/`home`/`fs`, so all three systems are tested on any
  one: `node --test sidecar/editors.test.mjs`, `nsh test lib/editors.test.ts`;
  the button itself in `Media.test.tsx` and `Docs.test.tsx`
  (`harness.editors` seeds the list, `harness.opened` records what was
  opened where).
- Usage is what each engine reports, never an estimate.
  `sidecar/agent-usage.mjs` reads every engine's own figures (Claude
  Code's `result.modelUsage` and Codex's `turn.completed.usage` are the
  session's running total, so a turn is the growth since the last one
  — the baseline is kept in the session file; OpenCode's `step_finish`;
  Cursor's `result.usage`; ACP's `session/prompt` `usage`, Devin's
  per-request `usage_update._meta`, and `usage_update.cost`) into Pi's
  `usage` shape, stamped on the turn's last assistant message with two
  additions: `unpriced` (tokens the engine named no cost for) and
  `models` (the models the engine says did the work).
  `sidecar/usage-stats.mjs` adds the session files up for Settings →
  Usage. An agent that reports nothing (Kimi) gets no figures and
  no row; a cost is shown only where an engine named one. External
  session files older than header `version` 2 carried a running total
  per message and are not counted. Per-file parsing rides on
  `sidecar/session-index.mjs` — one pass per file, cached at
  `<agent-dir>/pipi-session-index.json` by (size, mtime), shared with
  `list-sessions.mjs`, so a rescan reads only sessions written since
  the last one.
- The compare flow (`views/AgentPicker.tsx` → `CompareDialog`, ⌘⇧O) starts
  the same task in several sibling sessions at once — answers land as
  unread marks for the user, not as deliveries to the parent. Delegation
  between sessions is the agents' own job (`session_start`); there is no
  task object any more. Optional git-worktree isolation rides on
  `sidecar/worktree.mjs`; `agents/handoff.ts` budgets context handed
  between agents.
- Dev sidecar command: `pi --mode rpc` (the user's `pi` on PATH; requires
  Node 22.19+ or Bun as Pi itself does — install:
  `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`).

## Commands

- `nsh dev .` or `nsh run .` — run the app with hot reload
- `nsh check .` — typecheck (TypeScript 7 native compiler)
- `nsh test App.test.tsx` / `nsh test pi/pi.test.ts` — headless UI and unit
  tests (the app runs on a scripted Pi, `dev/fake-pi.ts`, via `Harness.tsx`)
- `nsh test perf/Perf.test.ts` — synthetic 1500-record end-to-end chat
  benchmark: JSONL parse, transcript rebuild, display projection, Markdown
  projection, warm switching, 300 streamed deltas, and `firstToken` — a
  reply's first chunk in hand to the chat's rows holding its first words
  (median/p95 output)
- `node perf/send-latency.mjs` — the latency of pipi's own path on the real
  chain, headless: the driver stands where the app does (it speaks to
  `daemon-link.mjs`) and a timestamping engine (`dev/bench-acp.mjs`) where the
  model does, so `send → engine`, `first chunk → app`, `engine done → settled`
  and per-delta p50/p95 are read off the wire for cold, launch, warm, stream
  and burst turns. `--sidecar <dir>` measures another checkout's sidecar with
  the same driver (`git archive <base> sidecar | tar -x -C /tmp/base`) — how a
  before/after pair is taken
- `nsh test perf/PerfUi.test.tsx` — 120-session multi-workspace sidebar boot
  and switching benchmark (comparative harness timings, noisy in absolute terms)
- `nsh test Sidebar.test.tsx` — the sidebar frame by frame through session
  switches, on a manual clock with slow agent starts (`harness.startDelay`);
  `open` and `press` run the clock ~400ms themselves, so delays must exceed that.
  The `multi` scenario resets persisted `collapsedWorkspaces`, so tests that need
  a folded project collapse it through the row control rather than seeding prefs.
  It also holds the virtual window's own rules: a list folded shorter than the
  window comes back to its real top (`sidebarWindowStart` home, no spacer where
  the rows above the reader were), and a tall window's list sizes itself to
  cover its screen (`sidebarMetrics`)
- `nsh test Slash.test.tsx` — the composer's slash menu: what `/` lists on
  each agent, Enter and Tab confirm into the draft (a second Enter sends),
  Escape closes; `nsh test store/slash.test.ts` — what a command puts on
  the wire across engines
- `nsh test Recover.test.tsx` — an agent process lost at rest, under a run,
  or again and again (`harness.dies`, or a prompt containing "crash"): what
  stays on screen, what is said, and when the app stops starting it again
- `nsh test Stop.test.tsx` — Stop across the lifecycle: a responsive run's
  graceful stop, a wedged run's second-press force kill, and cancelling a
  stuck start without a dead-agent screen or resurrection
- `nsh test Flow.test.tsx` — a run as the conversation says it, every 16ms on a
  manual clock: said once (Pip's line never restates the row above it), each
  step said whole (no placeholder line a delta rewrites), and the turn ending on
  the seconds its timer counted
- `nsh test Fold.test.tsx` — what folds and who says so, on a manual clock: a
  turn that is over is folded however it ended (answered, stopped, failed, a
  message sent into the run) and however the reader came to it, and what they
  pressed holds through the run, the next message, and a session change and
  back (`harness.cut` opens saved sessions on turns that got no answer; the
  scripted run "in steps" takes a steering message mid-run)
- `nsh test Switch.test.tsx` — a session change from the press on: what is
  shown with the click, and that nothing passes through while the agent loads;
  `nsh test SwitchFilm.test.tsx --target macos` films the changes into
  `.nsh/shots/switch-*.png` (compare frames: the fades do not show in `texts()`)
- `nsh test PersonaGrid.test.tsx` — the Super Agents board: nothing pinned by
  default, the menu's pin and unpin from zero and the grid's balance as it
  fills, a tile dragged along the grid, down into the list and a row up onto
  it, the empty grid's receiving slot and the preview-to-tile geometry at
  handoff, Escape, reduced motion, a tile's unread and running marks, and a
  tile dragged out as a split;
  `nsh test lib/persona-grid.test.ts` — the geometry and where a drop lands
- `nsh test Tabs.test.tsx` — the strip: sidebar clicks navigating in the
  current tab, `+`/⌘T/⌘-click/"Open in New Tab" opening new tabs, no preview
  seat, neighbours on a close, ⌘⇧]/⌘⇧[, the drag's reorder and its Escape, a
  dropped `.md`, a typed heading renaming its tab
- `nsh test Docs.test.tsx` — the document from end to end: `/` listing
  blocks and Enter picking (`、` under a Chinese input method opens it
  too), sidebar top keeping only 新会话 while documents live in their own
  collapsible `文档` group (not 最近), configurable documents folder in
  Settings and Save As with front matter intact, ⌘↵ doing nothing inside a
  document, explicit session destinations (a tab's menu → New Session or
  named open sessions; "Ask AI" on selection), a long draft expanded with ⌘E
  returning to its exact origin session, `@` in the composer pulling a
  document straight into the active session, what an agent writes to the file
  landing in the open document and merging with what was typed meanwhile (the
  scripted Pi rewrites a document handed to it when asked to "rewrite", and
  "recite <path>" prints a file), front matter kept, a lossy file read-only;
  `nsh test DocLook.test.tsx --target macos` shoots each of those into
  `.nsh/shots/doc-*.png`; `nsh test DocOrb.test.tsx` tests the document's
  floating Pip orb (`views/DocOrb.tsx`, `store/doc-assistant.ts`): circular
  orb at rest, hover bloom into a bottom-right mini-composer with independent
  engine/model/effort/permission pickers, skeleton shimmer into veiled streaming
  replies, live document update pill + surgical inline highlight + one-click
  undo, in-place replace/insert, and full-chat handoff (`nsh test
  DocOrbLook.test.tsx --target macos` shoots light/dark states into
  `.nsh/shots/doc-orb-*.png`); `nsh test
  lib/doc-wire.test.ts` / `lib/doc-mention.test.ts` / `lib/merge3.test.ts` —
  the message's wire form, `@` mention parsing, and the three-way merge
- `nsh test TabsFilm.test.tsx --target macos` — films a document coming
  forward over the chat and a tab closing (the pills flow to their new
  slots) into `.nsh/shots/tabs-*.png`, via `harness.then`'s `tab:` /
  `closetab:` steps; also the squeeze and the close-lag (`tabs-lag-*`):
  nine pills narrowed, two closes holding their width, the pointer leaving
  the strip handing the room back
- `nsh test Settings.test.tsx` — Settings switches sections and subpages
  without remounting visited panes or flashing `Usage`'s empty state;
  `--target macos` checks pixel stability right after section switches
- `nsh test LazyMount.test.tsx` — the overlays built only when first asked for
  (⌘K, ⌘, and the rest of `LazyMount`'s children): nothing mounted, and no
  entrance, before the first open; that first open is one mount and one
  entrance from the hidden pose, a second open is neither, and Reduced Motion
  arrives settled (`harness.floatingLayers`, the probe `Harness` mirrors)
- `nsh test Automations.test.tsx` — the Automations surfaces on the scripted
  daemon (`harness.triggers` seeds its triggers and events; nothing watches
  anything there, a trigger fires when asked): no tab, sidebar row, ⇧⌘A,
  palette or `+` menu entry, nothing mounted at boot (layer, drawer), a saved
  Automations tab dropped; the drawer's quiet empty line and its `+` setting
  one up by hand in the window-wide layer, landing on its detail, pause, edit
  in place and delete, the row's switch; a webhook's URL / Key / Header
  masked, revealed and copied, the port fixed inline, the key rotated; the
  drawer's rows as the daemon lists them (only its own, completed, failing,
  Resume All while paused, right-click's curl) — and in a chat the event card
  (payload folded, no markup, no `<pipi-noop/>`) and the receipt line an
  agent's automation leaves (live name, opens the layer, greyed once deleted,
  a `pipi://automation/<id>` link in the reply opening the same layer).
  `nsh test PersonaHeader.test.tsx` — the Super Agent drawer: the capsule
  (no ⚡, no chevron) and ⌘⇧I opening and closing it, only that Super Agent's
  automations with switches, docked vs. laid over a narrow pane, the gear
  opening the identity panel. The engine itself is
  `node --test sidecar/triggers.test.mjs` (a local HTTP server plays the
  watched page, feed and API) and `sidecar/pipi-daemon.test.mjs`
- `nsh test SelectScroll.test.tsx --target macos` — a selection dragged to an
  edge of the conversation scrolls it on (and releases or follows as a scroll
  of the reader's does); `nsh test lib/edge-scroll.test.ts` — how fast
- `node --test sidecar/*.test.mjs` — the Node side: the daemon, what each
  engine's usage report reads as (`agent-usage.test.mjs`, on the engines' own
  payloads), and the bridge writing it through to the scanner
  (`external-usage.test.mjs`, on `dev/fake-acp.mjs` with `FAKE_ACP_USAGE=1`)
- `nsh test Shots.test.tsx --target macos` — screenshots of every state in
  `.nsh/shots/` (design review); `Gallery.test.tsx` does Pip and the icons
- `nsh test QueueLook.test.tsx --target macos` — the messages sent
  into a long streaming reply, in `.nsh/shots/queue-*.png`: each a waiting
  bubble in the conversation with its own edit and remove, none over the
  composer; one taken back (`takeQueued`) leaves the others waiting
- `nsh test ThrowLook.test.tsx --target macos` — films a Pip send's Throw +
  Morph flight into `.nsh/shots/throw-*.png` (light and dark): the clone lifts
  out of the composer the instant Enter lands on native springs — never a
  first-frame stall — with the liquid vertical stretch peaking ~1.05 at the
  rise's acceleration peak, the blue capsule wrapping the words in 90ms, the
  tail fading in on the arc's second half, and a sub-pixel same-`batch()`
  handoff. The flight engine (`ui/pip-throw.ts`) is fully compositor-driven:
  no per-frame JS rAF loop. The first translation spring starts immediately
  toward a conservative same-direction estimate; the real slot is measured once,
  then confirmed once on the next frame, each a velocity-preserving retarget —
  later corrections are scroll-invariant arithmetic off the list's own scroll
  events. `nsh test ThrowContinuity.test.tsx --target macos` is the strict
  continuity gate: translation starts with the first visible morph frame
  (`timeTo400=0`, no parked ease-in), no mid-arc stillness or x/y foldback,
  corner angle under 8°, and no bottom-follow scroll snap.
- `nsh test PipMotion.test.tsx --target macos` — native pixel regression for Pip's
  SMS entrances (outgoing, single and split incoming replies), with still frames
  on recycled/history rows. `dev/PipMotionStage.tsx` uses the real `TranscriptRow`
  inside a `List`. Persona SMS bubbles own their entrance: the outer row returns
  `"delegate"` from `useRowEntrance`'s skip callback without consuming the seen ID;
  only the inner `useSmsBubbleEntrance` claims it. Ordinary skipped rows still
  mark seen. Pip's one-shot corner glide is intentionally distinct from the
  coding transcript's opacity-only entrances. It is a spring, not a curve:
  `SMS_ENTRANCE_SPRING` (`ui/motion.ts`) carries iMessage's measured numbers —
  born at 70%, peaking ~104% as it lands, the sent bubble the bouncier of the
  two, both inside 400ms — and `ui/motion.test.ts` holds them by sampling the
  curve the native driver runs (`Animated.sampleSpring`), so size, place and the
  sent/received asymmetry are tested as physics, never guessed from a pixel
  diff. Width is never animated on either side: a bubble whose width moved
  re-wraps its own words every frame.
- `nsh test MessageBarLook.test.tsx` — a personal agent's composer is a
  message bar (`views/Composer.tsx`, `messageBar`): one capsule with a round
  `+` at its left and the send at its right, no chips on it, the `+` and the
  send riding down to the last line of a longer draft. Its engine, model and
  thinking are the identity's (`views/PersonaHeader.tsx`): the avatar's `…`
  menu holds them as submenus, checked at the value in use, and a coding
  session's composer keeps its toolbar untouched. `--target macos` films
  `.nsh/shots/message-bar-*.png`.
- `nsh test PipReply.test.tsx` — persona reply-focus, tapbacks and stickers: the
  focus replica coincides with the original it veils (`visibility`, never a
  second copy), tracks the transcript's scroll by the same delta as a sibling
  row, restores the original on exit, and is instant under Reduced Motion.
  `nsh test ReplyFilm.test.tsx --target macos` films one enter+hold+exit reel
  with the trigger inside the app (`harness.then`'s `replyfocus` — a driver
  step's quiet-wait serializes the captures and hides the frames): the fill
  stays solid in every frame (no crossfade, no gap), the silhouette and the
  shadow ring grow and settle back monotonically.
- `nsh test UserFold.test.tsx` — a sent message laid out past six lines folds
  to a fading preview; the chevron at the bubble's foot opens and closes it
  (`--target macos` films `.nsh/shots/userfold-*.png`)
- `nsh test Zoom.test.tsx` — a table's hover expand button opens it in the
  zoom layer (`ui/Zoom.tsx`, the one preview surface — a `TextView` image
  press lands there too); Escape or its close button leaves it
  (`--target macos` films `.nsh/shots/zoom-*.png`)
- `nsh test ZoomImage.test.tsx` — the zoom layer's image viewer
  (`views/ZoomImage.tsx`, math in `lib/image-zoom.ts` with its own unit test)
  on its stage (`dev/ZoomStage.tsx`): the pill steps and snaps onto the
  picture's own pixels, a double press dives and returns at the point pressed,
  a drag pans pixel-exact, the keys play from the open — headless never types
  plain keys into views, so the key steps probe once and skip where silent
  (`--target macos` films `.nsh/shots/zoomimg-*.png`)
- `nsh test Media.test.tsx --target macos` — inline media in the message stream
  (`views/Media.tsx`, `lib/media.ts`): local images/galleries, video/audio
  players, PDF/deliverable cards, safe remote-URL cards, user `<attachment>`
  files (paperclip/drop/paste), `present_files` + tool `ImageContent`
  surfacing outside collapsed turn folds, and the full-stage image lightbox
  with `←` / `→` stream switching, side chevrons, and bottom filmstrip + zoom
  dock (`--target macos` shoots `.nsh/shots/media-*.png`; `nsh test
  lib/media.test.ts` unit-tests parsing, resolution, and transcript image
  collection; `node --test sidecar/external-media.test.mjs` covers Claude,
  Codex, and ACP media/structuredContent forwarding)
- `nsh test WallpaperLook.test.tsx --target macos` — the app under a wallpaper,
  every surface it reaches, in `.nsh/shots/wallpaper-*.png` (`harness.wallpaper`
  lays one; name any image in the test's `PICTURE`)
- `nsh test PresetStage.test.tsx --target macos` — each built-in live wallpaper
  alone on a bare stage (`dev/WallpaperStage.tsx`), light and dark, in
  `.nsh/shots/stage-*.png`: a shot's `uniforms` set any member of the shader's
  `struct Uniforms` (`phase` adds seconds to its clock); `PresetLook.test.tsx`
  shoots the same presets under the welcome screen (`preset-*.png`)
- `nsh test Update.test.tsx --target macos` — the update card found,
  downloading and ready, in `.nsh/shots/update-*.png` (`harness.update`
  scripts the updater); `UpdateFilm.test.tsx` films it frame by frame into
  `.nsh/shots/film/` for a GIF
- `nsh test E2E.test.tsx --target macos` — a real run through the real
  sidecar; needs a model (see below)
- `nsh package .` — build an installable app package (targets the host OS;
  `npm run package:windows` / `package:linux` force a target). On macOS the
  binary keeps nsh's linked-SDK stamp, so the window draws an older chrome
  generation than the system's: `scripts/package-mac.sh` re-stamps it
  (`scripts/stamp-macos-sdk.sh`, also run by `release:macos`); the script
  takes the .app or a bare Mach-O, so `~/.nsh/runtime/macos/nsh-macos-*` can
  be stamped once to fix `nsh dev` and every later `nsh package` too
- `npm run release:macos` — signed and notarized release build (Developer ID +
  `notarytool`; needs the release signing credentials)
- `npm install` — only regenerates the lockfile; there are no runtime
  dependencies. A working session needs `pi` (or another harness) on PATH.
- `node scripts/render-brand.mjs` — regenerate `icon.png` and `assets/brand/`

Developing without credentials: `node dev/mock-llm.mjs` serves a scripted
OpenAI-compatible provider, and `PI_CODING_AGENT_DIR=$PWD/dev/agent nsh dev .`
points the real Pi at it (prompts containing "tools", "error" or "slow"
exercise tool calls, failures and steering). It listens on port 8787; if
that is taken, set `PORT`.

## Remotes and publishing

- Two remotes: `dev` → `blueberrycongee/pipi-dev` (private; the dev
  trunk — every branch and commit can be pushed there) and `public` →
  `blueberrycongee/pipi` (the release face — `main`, tags and releases
  only). Development never happens on the public repo: no feature
  branches, no pull requests there (external PRs are closed by the
  `close-prs` workflow; issues stay open).
- Publishing is a squash snapshot, not a merge: from `main`, update the
  local `public` branch with `git read-tree --reset -u main` and commit
  once per milestone, then `git push public public:main`. The public
  history is a curated sequence of snapshots; the full history stays in
  pipi-dev.
- Releases ride on tags pushed to `public` (`v*` triggers
  `.github/workflows/release.yml`, which ships the signed, notarized
  macOS DMG plus the Windows installer/zip and the Linux tar.gz, the
  signed `.nshpkg` of the app's code `nsh publish` writes, and the
  signed `latest.json` manifest `nsh update-manifest` writes from the
  archives and the package). The repo needs the `PIPI_RELEASE_*` /
  `APPLE_API_*` secrets configured for CI releases, and `PIPI_PACKAGE_*`
  / `PIPI_UPDATE_KEY` for the package and manifest signing;
  `npm run release:macos` is the local fallback. `build` in `nsh.json`
  is one counter for archives and packages — raise it every release.
- The app updates itself, incrementally when it can: `nsh.json`
  `updater` names the public repo, the key that signs its manifests and
  the roots its code packages verify against. `store/update.ts` asks for
  a package first (`checkForPackage` → `downloadPackage` →
  `restartToPackage` — the small `.nshpkg`, which the launcher tries at
  the next start and rolls back if it crashes) and falls back to the
  full archive (`checkForUpdate` → `downloadUpdate` →
  `installAndRestart`) when the shell is too old for the package or the
  release has none — `views/UpdateCard.tsx` shows them the same way,
  plus the package's size up front. Checks run on boot, then every 4h,
  and About → Check. In dev and tests the check finds nothing; the fake
  backend scripts it via `harness.update` (`package: true` for the
  package path).

## Layout

- `App.tsx` — entry: window chrome, scrollbar theme, `boot()`, `mount(Shell)`
- `agents/` — the harness layer, no UI: `catalog.ts` (built-in and
  custom agents, the runtime-mode ceiling, role prompts), `types.ts`
  (drivers, protocols, delegation), `normalizer.ts`, `handoff.ts`
  (context carried between agents)
- `pi/` — the wire protocol, no UI (Pi is the reference driver):
  `protocol.ts` (RPC types), `jsonl.ts`, `client.ts` (commands ↔
  responses by id), `stdin.ts` (writes sliced under the child's 1 MiB
  queue), `sidecar.ts` (spawns agent processes),
  `transcript.ts` (events → chat rows), `sessions.ts`, `credentials.ts`
  (`auth.json`), `providers.ts`
- `store/` — `app.ts` (all state and actions; signals are private),
  `backend.ts` (everything that touches the machine, swappable in tests),
  `prefs.ts`, `tabs.ts` (the strip: Obsidian-style tab navigation,
  doc⇄chat), `docs.ts` (open Markdown documents, their files kept
  in step with the disk, and the notes listed in 最近), `update.ts` (the app's own update checks and the card's state),
  `triggers.ts` (the daemon's automations and recent events, as the Super Agent drawer and the automation layer show them),
  `editors.ts` (the editors found on this machine and opening a file in one)
- `views/` — screens; `ui/` — the component kit; `mascot/` — Pip
- `sidecar/` — Node helpers run as children: `probe-agents.mjs` (PATH
  discovery), `launch-pi.mjs`, `external-agent.mjs` (the universal
  bridge), `agent-usage.mjs` (each engine's usage report, read into Pi's
  shape), `pipi-daemon.mjs` (the session daemon), `daemon-client.mjs`
  (discovers/starts it), `daemon-link.mjs` (the app's stdio relay),
  `pipi-cli.mjs` (the `pipi` command), `triggers.mjs` (the trigger engine:
  sources, guards, the event ledger), `editors.mjs` (the machine's
  editors: detection, icons, launch), `worktree.mjs`,
  `env-paths.mjs`, `list-sessions.mjs` (Pi session `.jsonl` files under
  `<agent-dir>/sessions/`, documented format), `usage-stats.mjs`,
  `session-index.mjs` (their shared per-file parse, disk-cached),
  `pipi-mcp-stdio.mjs`, `pipi-orchestrator-extension.mjs`
- `theme.json`, `nsh.json` — design tokens, capabilities; `DESIGN.md` — the
  design system and Pip's drawing rules. Read it before UI work.
- `docs/pi/` — vendored Pi documentation (dev checkout); treat it as the
  canonical reference. Most relevant for the client: `rpc.md`,
  `rpc-commands.md`, `json.md`, `message-types.md`, `session-format.md`,
  `sessions.md`

## Rules of the house

- The client exposes only what the active harness documents — for Pi, the
  vendored docs are canonical, and the two things its RPC lacks are done the
  way Pi's docs describe, not invented: listing sessions (the session
  `.jsonl` files under `<agent-dir>/sessions/` are parsed in the
  documented format by a short-lived Node helper) and API keys (written
  to `<agent-dir>/auth.json` in its documented shape; Pi restarts to read
  it). OAuth login is not available over RPC; Settings says so.
- Read env vars with `lib/env.ts`, not `process.env` from the `process`
  import (under hot reload the default import has no `env`).
- A child's environment is only what `nsh.json` `capabilities.process.env`
  lists: a new provider variable must be added there.
- A sidecar never stops its event loop to read the login shell's PATH when a
  parent already has it (`sidecar/env-paths.mjs`): the daemon reads it off
  the loop (`freshLoginShellPath` — awaited when an rc file changed, served
  from memory and refreshed behind otherwise) and hands it, with the system
  proxy reading, to every Node child it starts (`sidecarHandoffEnv`). The
  child takes both out of its environment at load, so no engine inherits
  them, and reads the shell itself only when a command is not found on what
  it was handed. A new Node child of the daemon gets the same spread —
  without it, it pays ~450ms before its first command.
- The app starts only the commands `capabilities.process.execute` lists, by
  the bare names listed there. A path it does not list is refused with
  `ERR_ACCESS_DENIED` — the code a working folder outside `fs.write` gets
  too; `permission` (`"process"` or `"fs"`) tells them apart, and only
  `"fs"` is about the folder (`startError` in `pi/sidecar.ts`). A binary
  found by its path is started through the host shell
  (`spawnWithLauncher`), and the system-wide installs are looked for
  through it as well (`firstExecutable`). `fs` grants `/`: any folder the
  panel returns may run an agent (on Windows `/` is not absolute and
  grants nothing — `${homeDir}` stands). `nsh test pi/sidecar.test.ts`
  holds the names to the manifest.
- No raw colors or palette classes in components: theme tokens only.
- Errors surface one way: `toast(tone, text)` in `store/app.ts`, rendered
  top-right by `views/Toasts.tsx`. User-triggered actions go through
  `attempt(what, action)`, which toasts the failure; background refresh
  failures toast as `warning`. A `phase: "failed"` blocking screen keeps
  its full-screen state AND fires an error toast. Transcript rows and
  `transcript.note` carry conversation/agent content only — app errors are
  never reported inline, in banners, or in dialogs. A toast is one line:
  its whitespace collapses and its text never runs past 120 chars. The
  same toast again stays in place and its time starts over; it is never
  removed and re-added.
- A run's error is said once, and only when it stands (`#failure` in
  `pi/transcript.ts`): a failed assistant message is held back until the run
  settles or the conversation moves on, and a retry (`auto_retry_start`, an
  overflow compaction with `willRetry`, a later assistant message) takes its
  place unsaid — the status line counts the attempts meanwhile and keeps
  `retrying` until the attempt shows life. Live and reloaded history read
  the same. `nsh test Errors.test.tsx` plays these on the scripted Pi
  (prompts with "flaky", "outage", "refuse").
- Every painted frame is a settled state (`DESIGN.md` → Motion): what would
  be wrong frozen — an empty chat mid-switch, "waking", "No model", a blank
  or re-laying list, a fold half-flipped, a bubble at an unclamped height —
  is never painted. Hold the last settled state until the next is whole:
  the outgoing rows stay until the destination lands (clearing first is the
  blank flash), a collapsing row keeps its content to its last frame
  (`keepLast`), and a quick landing interrupts the dim-out rather than
  completing it — a dip, never a blank. A change is one motion between two
  settled states, and the frame a thing appears on is already its settled
  frame: a conversation lands at its end (`initialScrollAtEnd`), status
  lines land whole (`id:rolling-born` marks only a live line's growth), and
  mounted, recycled, or re-attached rows never replay an entrance
  (`markRowsSeen`, `markVeilsSeeded`, `displayRowIds`). Only what is new
  and live animates — once, opacity-led, never positional (streamed text is
  in layout as it arrives, veiled per appended chunk; `lib/veil.ts`) — and
  a wait shorter than `PATIENCE_MS` is not a state and never shows
  (`delayedFade`). What the reader set holds through whatever renders after
  it (folds, follow, scroll place), and a load that confirms what is shown
  changes nothing on screen (`sameRows`: nothing for the list to do).
  Verify frames, not states: probe every ~16ms on a manual clock
  (`frames()` in `Switch.test.tsx`) and pixel-diff on `--target macos`
  (`SwitchLand`, `SendFlashRepro`, `BubbleVanish`) — one-frame faults do
  not show in `texts()`.
- List rows are recycled: read `item()` where used; per-row state lives in a
  map by id (`views/Rows.tsx`).
- The message flow (`pi/turns.ts`): a turn is a header, its
  process (reasoning, prose between steps, consecutive tool calls as one
  activity row) and its answer. Rows never change place while a run goes on;
  the process folds once, when the turn is over: its answer is known (the
  message that called no tools ended), or it was cut short — stopped, failed,
  or a message sent into the run took the end from it. Only the turn the run
  is on is open by default (`running` in `buildDisplayRows`: the last one,
  unanswered, not closed — `turnMs`), so a turn that is over is folded
  however it ended and however the reader came to it. The fold is the turn's
  own end, made wherever the reader is then (`turnDefault` in
  `views/Rows.tsx`): it is not owed to a reader who scrolled away and made on
  their return — one reading elsewhere never got it back. And it leaves once
  the reply's last word is lit (`scheduleAutoFold` waits on
  `proseVeilUntil`): one that leaves sooner pulls the floor from under a word
  still arriving.
- A run is said once, where it happens (`activityLabel`, `liveRowShown` in
  `views/Chat.tsx`): the turn's header ("Working 12s"), the step under way
  ("Reading package.json"), the reply as it is written. Pip's line under them
  does not restate the row above it — once the run has rows of its own it
  keeps to Pip (`pipMood`), and speaks only for what no row says: a wait on
  the reader or on other sessions, a compaction, a retry, and the moment
  before the run's first row. A step is said whole or not yet: a call the
  model has only begun to write (`isUnnamedCall` in `pi/turns.ts`: its name
  known, no argument yet) gets no line — "Reading file" rewritten "Reading
  package.json" a frame later is a line that changes its mind — and the line
  before it stands meanwhile. What is counted is what is concluded: the
  header's timer turns over on the turn's own seconds and the figure it ends
  on is the same count (`elapsedSeconds`), never "12s" then "14 seconds".
  `nsh test Flow.test.tsx` films a run every 16ms and holds all three.
- Past that the folds are the reader's (`choices` in `views/Rows.tsx`): a press
  is the only thing that writes one, and it holds through the run and its end,
  the next message, a session change and back. A press on the working turn is
  also their say on the work (`turnSay`): folded, it stays folded as the run
  goes on past a message sent into it (`hushed`), until it is answered; a
  press on a turn that is over opens or closes that turn alone. Folds are
  kept by conversation and row id. The
  conversation is `conversationKey()` (`store/app.ts`), set in the same batch
  as the rows — never the agent's `sessionId`, which lags a session change
  (the conversation shown ahead would wear another's folds, then jump). The
  same conversation loaded again keeps its key and its rows' ids (`succeed`,
  `Transcript.adopt`: rows pair up by what they say), so a transcript that
  replaces one on screen must go through `succeed`, or every fold there is lost.
- A reply is one list row per Markdown block (`proseRows` in
  `views/Prose.tsx`), never one row: a row taller than the viewport makes the
  list lay everything out again on each delta and paint a blank frame.
- Hand the list only what changed: rows that did not change must stay the
  same objects (`stableDisplayRows`, the block cache). A changed row that is
  not the last one sends the list through a pass on estimated sizes.
- Streamed text paces and fades behind a veil (`lib/stream-pacer.ts`, `lib/veil.ts`,
  `views/Prose.tsx`): bursty deltas drain on 16ms ticks (`markPacersSeeded` on
  landing), alpha per appended chunk, recolored per frame from JS. A span nested
  in a `<Text>` takes no animated color (it renders black). The pacer's cut is
  the veil's fade boundary, so it lands on a word's edge (`snapToWord`: back
  first, then forward; CJK cuts freely) — a word cut in two fades in as two
  halves. Within a chunk the fade travels word by word (`waveOf`, the last
  word `VEIL_WAVE_MS` after the first): a chunk lit whole on one frame is a
  slab that pops. A chunk is done when its last word is (`peak` is the tail's
  progress), and a span is cut per word only while it is fading (`veilCuts`).
- Following the reply uses Natural Reading Physics (`ScrollMode`: `tail` /
  `horizon` / `horizon-held` / `free` in `views/Chat.tsx`): `maintainVisibleContentPosition`
  is active only in `tail`/`horizon` (`bottomFollowing`), while any upward scroll
  immediately enters `free` with zero tug-of-war or snap-back jitter; long replies
  pause cleanly once the sent prompt reaches `horizonInset()` (`horizon-held`)
  without injecting fake runway or yanking to the end on settle. Do not scroll
  per delta: `scrollToEnd` passes through offset 0 on its way. A discrete
  persona tail insertion is never left to `maintainVisibleContentPosition`'s
  small-step path (an unanimated jump below nsh's animated-follow threshold):
  `views/Chat.tsx` holds the pin back for that insertion commit and lets one
  native animated `scrollToEnd` carry the row, with later measurements
  retargeting the same pin; Reduced Motion still lands immediately.
- The conversation's foot is measured from the composer's figure (`footOf`,
  `figure` in `views/Chat.tsx`), never a constant: whatever stands on the
  composer — attachments, a long draft, an inline prompt —
  raises the end, the fade and "Jump to latest" together. When the foot
  rises under a following view, scroll to the end again (the effect beside
  `foot`): the list loses its place and paints blank otherwise. When it
  sinks, do not — the list clamps itself, and an offset asked for before the
  shorter content is laid out blanks it instead.
- `LayoutAnimation.configureNext` (`animateLayoutOn`, `animateNextLayout`)
  animates the whole next layout pass, the chat's list included. Never key it
  to run state: a run that starts or settles re-lays the transcript in that
  same pass, and the list's cells cross-fade, jump, and are left shifted and
  clipped (`AcpClip.test.tsx --target macos` shows it). Never call it in
  generic controls (`Segmented` and `SettingsNav` use `nsh/base` `Tabs` +
  `Tab` `indicatorClass`, whose native `spring_move` animates selection with
  zero layout pass), never arm it before an `await`, and always guard it with
  `!isRunning()` if a chat list may be active (`Reveal` and `Presence` in
  `ui/Reveal.tsx` are scoped alternatives).
- In-window sheets and multi-pane switchers use the shared anti-flicker
  primitives in `ui/Reveal.tsx` (re-exported from `ui/motion.ts`):
  `FloatingLayer` owns a sheet's open/close over `SCRIM` — batching its initial
  pose with `mounted.set(true)`, reversing mid-close re-opens smoothly from live
  UI-thread values instead of snapping opacity back to `0`, and using bounded
  `<= 180ms` timing rather than unbounded springs that keep `nsh` non-idle.
  Never nest `enter` / `enterStagger` inside an already-animating
  `FloatingLayer`, and never cold-unmount/remount section or subpage panes on
  tab switches (`opacity: 0` during `45ms` stagger lets the dimmed backdrop bleed
  through translucent `POPUP` glass and cold-allocates `<Canvas>` marks): use
  `ViewDeck` to keep visited panes mounted (`display: "none"` when inactive;
  active panes omit `display` so vertical column flex holds) and swap at
  steady `opacity: 1`. `FloatingLayer` registers a childless `<Overlay
  onCancel>` while open so `Escape` dismisses the sheet even when an input
  inside has focus, and `LayerActive` blurs `TextField`s when a `ViewDeck` pane
  goes `display: "none"` or a `FloatingLayer` closes so hidden panes never trap
  keyboard focus.
- Do not introduce state, input, or CSS transitions that blink on commit: gate
  async empty states on a `Ready` signal warmed ahead of view switches (or
  `delayedFade`) so fast background scans never flash a false `"No … yet"`
  screen; keep `TextField` placeholders as app-rendered `Text` overlays rather
  than host `Input` placeholders (which step at integer bounds under ancestor
  transforms); and use `transition-colors` instead of `transition-all` /
  `PRESS` whenever `font-weight` flips on selection.
- A session change answers the click, not the agent (`headFor` in
  `store/app.ts`, the pane in `views/Chat.tsx`; `DESIGN.md` → Motion). The
  destination goes on screen at once when there is one to show: a conversation
  left at rest comes back from `visited` (the agent's history then confirms it
  — the same rows, nothing for the list to do — or replaces it), a new
  session's empty chat is shown ahead of the agent (`isDraftAhead`). Otherwise
  the change is `leaving`: the rows on screen stay until the destination lands
  (never clear them first — that is the blank flash), the chat dims them and
  holds its screen, and `arrived` ticks once to settle the destination in. Do
  not add a second entrance on top (`landed` is not one), and do not gate the
  composer on the agent being ready: `send` waits for the change to end. A
  click that lands during a change is never dropped by it: `switchInto` and
  `changeSession` run as the app's one change (`asChange`) and wait out the one
  under way (`waitForChange`), and the latch each holds (`busy`, `isSwitching`)
  lifts with its owner, so a change superseded by an agent restart under it
  leaves nothing saying a switch is coming when none is — a latch with no
  change, no heading and no revival behind it is cleared rather than waited on
  (`Switch.test.tsx`).
- A selection drag scrolls the conversation from the pane, not the platform
  (`lib/edge-scroll.ts`, the `selecting` block in `views/Chat.tsx`): nsh's own
  autoscroll looks for a scroll view *around* the selectable view, the list is
  inside it (`List` takes no `selectable`), and its frame goes on under the
  title bar and the composer. The edges are those of what can be read. The
  pane hears the mouse only while a selection is being made; a release outside
  it is never heard, so out there the scroll lasts only as the selection grows.
- `nsh test Scroll.test.tsx --target macos` checks follow and release on the
  real list. To see a streaming glitch, take screenshots in a loop
  (`app.screenshot`) and compare frames: one-frame faults do not show in
  `texts()`.

## Personal agent engine choices

- Pip's engine preference is `personalAgentId`; its per-engine model, thinking,
  and model-config choices use `agentSessionChoices["persona:<agentId>"]`,
  independently of coding sessions. `/new` inside Pip resets its conversation,
  not its persona. Composer engine changes use the daemon's compare-and-replace
  `start_session` input `replacePersona` (the current persona session id), retire
  the old registry entry without deleting files, and inject persona/memory again
  on the new engine's first prompt.
- Launch model/config/thinking commands must finish successfully before the first
  task is sent. ACP writes negotiate the catalog first; do not rely on a picker
  having read it. For Devin's SWE-2.1 standard-speed Max, use
  `model: "devin/swe-2-1-medium", thinking: "max"`; effort is a separate ACP
  `thought_level`, while `lightning` identifies the Ultrafast variant. The bridge
  accepts `swe-2-1-max` as a validated compatibility alias, not a static model id.
- The external bridge reports `pipi_session_file` after its first successful file
  save, before `agent_start`; the daemon consumes it privately and registers the
  file immediately. Polling discovery remains a fallback for native Pi, not a
  prerequisite for an external turn's file to appear in the registry.
- Verify with `nsh test PipChat.test.tsx`, `nsh test App.test.tsx`, `nsh check .`,
  and `node --test sidecar/acp-devin.test.mjs sidecar/pipi-daemon.test.mjs`.
