# Contributing to pipi

Bug reports, feature requests, and focused, high-signal pull requests are welcome.

## Before You Start

1. **Read [`AGENTS.md`](AGENTS.md) in full.** It defines the project's commands, UI/i18n standards, architectural invariants, and anti-slop rules for both human contributors and AI coding agents.
2. **Discuss big changes first.** If you plan an architectural change, a new subsystem, a protocol change, or a large feature, open an [Issue](https://github.com/blueberrycongee/pipi/issues) first so we can align on scope and design before you write code.
3. **Keep PRs focused.** One PR should solve one clear problem — no drive-by refactors, unrelated formatting, speculative abstractions, or new dependencies without prior discussion.

## Required Checks Before Opening a PR

Use [nsh v0.10.1](https://github.com/longbridge/nsh/releases/tag/v0.10.1) to match CI. Leave `minRuntime` unset so `nsh publish` records the CLI version in signed packages. Older desktop shells need the full app update first.

Run these commands locally on your final commit and paste the real output into the PR template:

```bash
nsh check .
npm run i18n:check
npm run check:invariants
```

Also run the targeted tests covering your change:

```bash
nsh test <relevant.test.tsx>
node --test sidecar/<relevant.test.mjs>
```

If your PR changes user-visible UI text:
- Use `tr()` / `tf()` / `tp()` from `lib/i18n.ts`.
- Run `npm run i18n:extract` and add matching translations to all 6 locale packs in `lib/locales/` (`zh-Hant.ts`, `ja.ts`, `ko.ts`, `fr.ts`, `de.ts`, `es.ts`).
- Verify `npm run i18n:check` and `nsh test lib/i18n-coverage.test.ts` pass.

If your PR changes UI layout or styling, include **both light and dark mode screenshots** in the PR description.

## AI-Assisted Contributions & Anti-Slop Policy

Using AI coding tools is fine as long as **you** understand, own, and genuinely verify every line in your diff. Unverified AI slop, unfocused or bloated PRs, fabricated test claims, and changes that weaken assertions or bypass invariants will be closed immediately without review.
