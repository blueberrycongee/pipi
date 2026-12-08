# Changelog

All notable user-facing changes to **pipi** are documented in this file.
Format guidelines for contributors and agents are defined in `AGENTS.md` (`## Release notes & changelog`).

## Unreleased

### New

### Improved

### Fixed

## v0.2.95 (2026-12-08)

### Fixed

- **Super Agent session switching**: Fixed messages dropping, truncating, or stalling across session switches. Replay now uses a wire-exact attach/history boundary, atomic external session rewrites, ordered `message_edit` replay, bounded large daemon replay, preserved staged bubbles, and isolated surface identities.
- **Super Agent reply footnotes**: Removed the redundant `Worked for …` / `用时 …` duration footnote beneath reply bubbles while keeping `Edited`, on-demand avatar status duration, centered time dividers, and Coding mode duration.
