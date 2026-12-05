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
