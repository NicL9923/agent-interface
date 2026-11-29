# November 29 self-hosted Plus Jakarta Sans and JetBrains Mono fonts

Code state: `sha256:06070320e44944dec4bad5ff29c9a3f64a4cbc1b665519b80c79f7d06a2b3326` (2102 source files), Node 24.22.2, Bun 1.4.5, pnpm 11.

## Scope validated

- Self-hosted Latin variable `.woff2` fonts in `public/fonts/` (`PlusJakartaSans-Variable.woff2`, 27.3 KB; `JetBrainsMono-Variable.woff2`, 40.4 KB; SIL OFL 1.1 notice in `public/fonts/OFL-NOTICE.txt`).
- Added `@font-face` rules with `font-display: swap` and Latin `unicode-range` in `src/styles.css`, putting `"Plus Jakarta Sans"` right after `ui-rounded` so Apple platforms resolve SF Pro Rounded natively with zero download while non-Apple platforms use Plus Jakarta Sans, and devices without local JetBrainsMono Nerd Font fall back to self-hosted JetBrains Mono.
- Routed `fonts/*` into `onDemand` in `scripts/precache-plan.mjs` (tested in `tests/precache-plan.test.ts`) so Apple/local-font devices never precache unused fonts eagerly.
- Updated `e2e/live-reply.spec.ts` `tightGap` guard to apply to any browser whose active font leaves less than the 4 px caret reach between Arabic and a trailing number (not just WebKit), since Plus Jakarta Sans also has a narrower space width than Linux DejaVu Sans.

## Checks

- `pnpm run verify:ci`: passed (`oxfmt --check`, `oxlint --deny-warnings`, `tsrs --noEmit`, `vite build && build-worker.mjs`, 9 bundle budgets, Vitest 267/267 files, 4,604/4,604 tests).
- `pnpm exec playwright test e2e/live-reply.spec.ts --project=chromium`: passed (10/10).
- `pnpm run build:server:bun && pnpm run smoke:bun`: passed on Bun 1.4.5.
