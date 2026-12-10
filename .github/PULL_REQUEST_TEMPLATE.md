<!--
Before opening a PR, read AGENTS.md and CONTRIBUTING.md in full.
One PR = one clear problem. Unverified AI slop, out-of-scope diffs, or bypassed checks will be closed without review.
-->

## Summary

<!-- One concise sentence describing what this PR does. -->

## Root Cause / Design Rationale

<!-- Why is this change needed? Explain the root cause (for bugs) or design rationale (for improvements), and link the Issue (e.g. Closes #123). -->

## Scope & Files Changed

<!-- List the focused set of files/areas changed and why each was touched. -->
-

## Real Verification Commands & Output

<!-- Check only the commands you actually ran on the final commit of this PR, and paste the real output below. Never fabricate or omit failures. -->

- [ ] `nsh check .`
- [ ] `npm run i18n:check`
- [ ] `npm run check:invariants`
- [ ] Targeted tests (`nsh test ...` / `node --test ...`)

```text
<!-- Paste real terminal output from your final commit here -->
```

## Screenshots (Required for UI Changes)

<!-- Attach Light & Dark mode screenshots (before/after if applicable), or write "N/A — no UI changes". -->

## Anti-Slop Checklist

- [ ] I read `AGENTS.md` and followed all repository rules.
- [ ] This PR solves one clear problem with no drive-by refactors, unrelated formatting, or speculative abstractions.
- [ ] No new dependencies were introduced without prior Issue discussion.
- [ ] All user-facing copy uses `tr()` / `tf()` / `tp()`, `lib/locales/source-messages.json` is up to date, and all 6 locale packs in `lib/locales/` are updated (or N/A — no copy changes).
- [ ] All checks pass without weakening assertions, skipping tests, or bypassing invariants.
- [ ] UI changes reuse `ui/` primitives and semantic `theme.json` tokens and include Light & Dark screenshots (or N/A).
- [ ] Every command checked above was genuinely run on the final commit of this PR.
