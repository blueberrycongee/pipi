# pipi

Native desktop control surface for coding agents built with Native Shell (nsh TSX/QuickJS) + Node sidecar daemon.

## Commands
- `nsh check .` — TypeScript / nsh typecheck
- `npm run i18n:check` — verify `lib/locales/source-messages.json` matches extracted `tr`/`tf`/`tp` calls (`npm run i18n:extract` updates the baseline)
- `npm run check:invariants` — static & architectural invariants (`INV-01`–`INV-23`), negative rule tests, and mounted runtime invariant tests (must pass before finishing)
- `nsh test <file.test.tsx>` — headless UI/unit tests (`--target macos` for native screenshots)
- `node --test sidecar/<suite>.test.mjs` — targeted Node sidecar & daemon tests (`node --test sidecar/*.test.mjs` for the full sidecar suite)
- `node dev/mock-llm.mjs` + `PI_CODING_AGENT_DIR=$PWD/dev/agent nsh dev .` — local dev without API keys

## Pull Request & Anti-Slop Rules

Read this section completely before making changes. These rules apply equally to human contributors and AI coding agents.

### Scope discipline
- **One PR, one clear problem**: Keep every diff small, cohesive, and strictly tied to the stated issue or bug.
- **No drive-by edits**: Do not bundle unrelated refactors, reformatting, import reordering, speculative abstractions, or gratuitous comments/doc churn.
- **No unapproved dependencies**: pipi's Node sidecar and scripts are intentionally zero-dependency. Do not add npm packages, native binaries, or build tools without prior agreement in an Issue.
- **Discuss big changes first**: Architectural changes, new subsystems, protocol changes, or large features **must** reach consensus in an Issue before a PR is opened.

### Design & i18n discipline
- **Minimalist, restrained UI**: Follow pipi's four-layer container hierarchy:
  1. **Main stage / canvas** (`StageCanvas`, primary workspace, document tabs) — heavy, structured, or long-lived content belongs here.
  2. **Panels / drawers** (`Drawer`, sidebars) — navigation and secondary context.
  3. **Floating sheets & dialogs** (`FloatingLayer`, `MobileSheet`) — focused transient interactions. **Never stack a modal dialog on top of a drawer.**
  4. **Popovers & tooltips** (`Tip`, menus) — lightweight contextual controls and labels.
- **No visual clutter**: Do not pile on decorative badges, nested cards, or redundant status bars.
- **Reuse `ui/` primitives and semantic tokens**: Build with existing components in `ui/` (`Button`, `Controls`, `StageSurface`, `Drawer`, `Reveal`, `StudioMat`, `EmptyMark`, `InkTag`, `Tip`, etc.) and tokens in `theme.json`. Raw hex colors and Tailwind palette classes are forbidden (`INV-01`).
- **Complete i18n for all user-facing copy**: Route every user-visible string through `tr()` / `tf()` / `tp()` in `lib/i18n.ts` (keep copy calm — no stray exclamation marks, enforced by `INV-16`), run `npm run i18n:extract`, and add matching translations to all 6 locale packs in `lib/locales/` (`zh-Hant.ts`, `ja.ts`, `ko.ts`, `fr.ts`, `de.ts`, `es.ts`). Both `npm run i18n:check` and `nsh test lib/i18n-coverage.test.ts` must pass.

### Mandatory real verification
- Before opening or updating a PR, **actually run** the verification commands on your final commit and paste the real output into the PR description:
  - `nsh check .`
  - `npm run i18n:check`
  - `npm run check:invariants`
  - Relevant `nsh test <file.test.tsx>` and/or `node --test sidecar/<suite>.test.mjs` covering your changes.
- **Never** claim a check passed without running it.
- **Never** fabricate or edit verification output.
- **Never** weaken assertions, skip failing tests, or bypass/silence invariant checks in `scripts/check-agent-invariants.mjs` to make a gate pass.

### Zero-tolerance policy
- Unverified AI slop, bloated or out-of-scope diffs, unapproved architectural rewrites, and PRs that bypass invariants or weaken tests will be **closed immediately without review**.

## Non-automatable constraints
- **Capabilities**: Expose only what the active harness or engine genuinely documents and supports. Never invent engine capabilities, flags, or protocol fields.
- **Sources of truth**: Code, `theme.json`, `nsh.json`, and automated tests win over prose. Run `npm run check:invariants` to enforce UI and protocol invariants.

## Release notes & changelog
`scripts/release-notes.mjs` reads user-facing highlights from the annotated tag body first, then the matching `## vX.Y.Z` section in `CHANGELOG.md`. Every release must have curated, human-friendly notes — never fall back to raw commit dumps.
- **Write for users, not engineers**: Describe visible behavior and user benefit. Omit internal refactors, file paths, test suites, build plumbing, and anything hidden behind a feature flag.
- **Structure**: Use `## vX.Y.Z (YYYY-MM-DD)` with up to three subsections: `### New`, `### Improved`, `### Fixed` (omit empty ones).
- **Style**: 3–8 scannable bullets per release. Lead each bullet with a **bold topic** followed by one concise sentence (e.g., `- **Usage dashboard**: Redesigned the usage view with clearer per-model breakdowns and faster loading.`).
- **No boilerplate**: Do not include macOS/Windows/Linux install or signing instructions — `scripts/release-notes.mjs` appends those automatically for GitHub Releases while keeping in-app `update-notes.md` clean.
