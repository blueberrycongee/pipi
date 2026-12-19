<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>A native desktop control surface for coding agents</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <strong>English</strong> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.de.md">Deutsch</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">Releases</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=Downloads" alt="Downloads">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-dark.png">
  <img alt="The main pipi window: a finished rate-limiter repair session, with recent sessions across coding agents in the sidebar" src="assets/promo/chat.png">
</picture>

pipi is a cross-platform native desktop app written with [nsh](https://nsh.dev) — no Electron. It gathers the coding agents already installed on your machine into one window. Extensions, sign-ins, subscriptions, API keys, and session history all carry over; if an agent works in your terminal, pipi is built to pick it up from there.

> pipi is still early. It began as the author's way of learning nsh properly; the goal now is a real desktop app, but rough edges and instability remain.

## One window, every agent

pipi discovers the agents already on your machine. **Twenty harnesses** are built in, and any ACP-compatible command can be added — the full list is below.

- **Parallel work stays parallel.** Switching sessions never cuts off a run; background progress, pending approvals, and unread answers are visible in the sidebar.
- **Send one task to several agents.** `⌘⇧O` starts the same task in separate sessions, each with its own agent, so you can compare the answers side by side.
- **Hand off without copy-paste.** A conversation can carry a carefully budgeted slice of context into another agent, and larger jobs can be delegated into parallel child sessions.
- **Boundaries stay intact.** A child session never exceeds its parent's permission mode; when isolation matters, parallel sessions can each work in their own Git worktree branch.

## Pip, and more Super Agents

Pip is your default Super Agent. Edit `PERSONA.md` to set how it works. pipi keeps long-term memories on your computer.

In the narrow sidebar, new assistants appear at the top. Drag avatars to reorder them independently of pins in the wide sidebar. Ask Pip to change an idle colleague’s model or delete a custom assistant. Deletion requires confirmation on your desktop.

You can create more Super Agents. Each one gets its own folder, name, avatar, and coat, plus its own engine, model, thinking level, and model configuration. Pip the little ghost has **14 cat and dog coats** in all: seven cats and seven dogs.

The conversation feels like iMessage: answers arrive in a natural rhythm of bubbles, and a weaker answer can be revised in place with every version kept. Long or structured results do not have to be squeezed into chat — `present_files` can place Markdown reports, images, video, audio, PDFs, and other deliverables directly in the conversation, and `.md` files open as native pipi document tabs.

When coding work appears, a Super Agent can hand the right part to the right agent. Live session cards report progress, and one click takes you in to supervise.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-dark.png">
  <img alt="A Pip conversation: iMessage-style bubbles, an edited marker, an inline chart, and two delegated-session cards" src="assets/promo/pip.png">
</picture>

## “Keep an eye on this”

Say it in any chat: “Keep an eye on this page and tell me when the price drops.” A Super Agent can turn that sentence into an automation and leaves a line above its reply — “Created automation ⚡ name” — that opens it to view, pause, edit, or delete. Everything a Super Agent watches is in its panel: press its avatar and name at the top of the chat (or ⇧⌘I) to switch each one on or off, or add one by hand with +.

There are seven kinds of event sources:

- `http`: pages, JSON APIs, RSS/Atom feeds, prices, or releases
- `fs`: file and folder changes
- Standard Webhooks: signed local endpoints other services can post to
- `pipi emit`: a topic bus for scripts and outside tools
- `command`: run a script on a timer and fire on changed output, non-empty output, or a non-zero exit
- `schedule`: a cron expression, or one exact time
- `session`: another session finishing, failing, or waiting for approval

Polling, extraction, filtering, deduplication, debounce, cooldowns, and rate limits all happen before an agent is woken, so **watching itself costs zero tokens**. Only a real event enters the session, together with your instructions. `once` means “tell me when it happens, then stop”; `<pipi-noop/>` means a check that found nothing worth interrupting you for stays quiet.

## Documents, split view, and the everyday feel

- **Markdown documents are first-class.** They are real files in a transparent, configurable local folder. Mention one with `@` in a session, or send it explicitly from the document. When an agent or another editor changes the file, the open document takes that change in first — nothing you have not read is silently written over.
- **DocOrb stays beside the document.** Select a passage or ask directly, and it can replace, insert, or rewrite in place using its own engine, model, thinking level, and permission mode. Changes are highlighted, undo is one click, and the full chat is there when the job outgrows the margin.
- **Split view is direct manipulation.** Drag a tab or a sidebar session into the left or right drop zone, and a Super Agent, a coding session, and a Markdown document can sit side by side. Drag the divider to resize; swap sides when you need to.
- **The interface speaks eight languages.** First launch asks which one you want: English, 简体中文, 繁體中文, 日本語, 한국어, Français, Deutsch, or Español. Later you can follow the system or choose one yourself in Settings.
- **The details are there too.** Command palette (`⌘K` / `Ctrl+K`), slash commands, image paste, session archiving, usage statistics reported by each engine rather than estimated, adjustable type sizes, and wallpapers ranging from still images to video, Wallpaper Engine `project.json` files, and a live shader.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-dark.png">
  <img alt="pipi Settings: appearance, language, wallpaper, and the 14 cat and dog coats" src="assets/promo/settings.png">
</picture>

## Download

Get the latest build from [GitHub Releases](https://github.com/blueberrycongee/pipi/releases):

| Platform | Package | Requirements |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `pipi-*-mac-arm64.dmg` | macOS 14+, signed and notarized |
| **macOS** (Intel) | `pipi-*-mac-x64.dmg` | macOS 14+, signed and notarized |
| **Windows** (x64) | `pipi-*-windows-x64*.zip` / `setup.exe` | Windows 10 (1809)+; the build is unsigned, so SmartScreen may ask for confirmation |
| **Linux** (x64) | `pipi-*-linux-x64.tar.gz` | GTK 4.14+ (Ubuntu 24.04 or newer) |

> pipi is a desktop app. Install at least one supported coding agent and sign in first (or add API keys in **Settings**); each agent's own runtime requirements still follow its official documentation. For JavaScript CLIs, pipi carries a private Node 22 LTS runtime as the last-resort host — never ahead of your own Node or the agent itself.

## Supported Agents

**Built in (20):**

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

**Custom:** any ACP-compatible command (a local binary, `npx`, or `uvx`).

## Feedback

Bugs and ideas are welcome via [Issues](https://github.com/blueberrycongee/pipi/issues). Developers: see [AGENTS.md](AGENTS.md).

pipi is powered by nsh, and stands on the shoulders of these agent CLIs and the ACP ecosystem.
