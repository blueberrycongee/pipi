# CLAUDE.md

Read `AGENTS.md` in full before editing any file — it is the single canonical guide for this repository.

## Hard Red Lines
- **One focused problem per PR**: No drive-by refactors, unrelated formatting, speculative abstractions, or unapproved dependencies. Large features and architectural changes must be agreed upon in an Issue first.
- **Strict UI & i18n discipline**: Respect pipi's minimalist design and four-layer container model (heavy content goes in the main stage; never stack a modal on a drawer; no badge/card clutter). Reuse `ui/` primitives and semantic `theme.json` tokens only (`INV-01`). Route all user-visible text through `tr()` / `tf()` / `tp()`, update `lib/locales/source-messages.json`, and translate all 6 locale packs in `lib/locales/`.
- **Real verification only**: Run `nsh check .`, `npm run i18n:check`, `npm run check:invariants`, and relevant `nsh test` / `node --test` suites on your final commit and include the actual output. Never fabricate results, weaken assertions, or bypass invariants.
- **Zero tolerance**: Unverified AI slop, out-of-scope diffs, and PRs that circumvent checks are closed immediately without review.
