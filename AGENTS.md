# pipi

Native desktop control surface for coding agents built with Native Shell (nsh TSX/QuickJS) + Node sidecar daemon.

## Commands
- `nsh check .` — typecheck
- `npm run check:invariants` — static & architectural invariants (must pass before finish)
- `nsh test <file.test.tsx>` — headless UI/unit tests (`--target macos` for native screenshots)
- `node --test sidecar/*.test.mjs` — Node sidecar & daemon tests
- `node dev/mock-llm.mjs` + `PI_CODING_AGENT_DIR=$PWD/dev/agent nsh dev .` — local dev without API keys

## Non-automatable constraints
- **Capabilities**: Expose only what the active harness documents (for Pi, `docs/pi/` is canonical). Never invent engine capabilities.
- **Sources of truth**: Code, `theme.json`, `nsh.json`, and automated tests win over prose. Run `npm run check:invariants` to enforce UI/protocol invariants.
- **Remotes & publishing**: Develop only on `dev` (`blueberrycongee/pipi-dev`). `public` (`blueberrycongee/pipi`) receives curated squash snapshots from `main` via `git read-tree --reset -u main` and `v*` release tags only — never push feature branches or PRs to `public`. Bump `nsh.json` `build` on every release.
- **Signing**: Keep `keys/root.secret` offline; never issue a second Apple Developer ID certificate or revoke the team-shared one.

## Release notes & changelog
`scripts/release-notes.mjs` reads user-facing highlights from the annotated tag body first, then the matching `## vX.Y.Z` section in `CHANGELOG.md`. Every release must have curated, human-friendly notes — never fall back to raw commit dumps.
- **Write for users, not engineers**: Describe visible behavior and user benefit. Omit internal refactors, file paths, test suites, build plumbing, and anything hidden behind a feature flag.
- **Structure**: Use `## vX.Y.Z (YYYY-MM-DD)` with up to three subsections: `### New`, `### Improved`, `### Fixed` (omit empty ones).
- **Style**: 3–8 scannable bullets per release. Lead each bullet with a **bold topic** followed by one concise sentence (e.g., `- **Usage dashboard**: Redesigned the usage view with clearer per-model breakdowns and faster loading.`).
- **No boilerplate**: Do not include macOS/Windows/Linux install or signing instructions — `scripts/release-notes.mjs` appends those automatically for GitHub Releases while keeping in-app `update-notes.md` clean.
