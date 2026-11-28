# November 28 test, formatting, and CI consolidation

- **Source state:** `sha256:15725465b9fc5c76c4e510002fd5b3953081091a32f0719eb87491ad2d83955f` (commit `53961314`, 2051 source files)
- **Runtimes:** Node 24.22.2, pnpm 11.16.0, Bun 1.4.5, Playwright 1.65.0

## Summary of changes

1. **Vitest hot-loop & reduced-motion fixes:** Defaulted `stubMatchMedia()` in `tests/ui-harness.ts` to preserve `(prefers-reduced-motion: reduce)` unless `{ allowMotion: true }` is passed; stepped `pinging()` in 10s chunks in `tests/live-updates-ui.test.ts`; switched `tests/message-markdown.test.ts` live-vs-saved equivalence to `renderToStaticMarkup` with bounded default fuzz iterations (`STRESS_FUZZ=1` for full fuzz); trimmed overflow fixture churn in `tests/message-rail-ui.test.ts`; removed double mounts in `tests/bot-settings.test.ts`; parallelized stream-cap checks with `connection: "close"` in `tests/platform-guards.test.ts`; and bounded default fuzz loops in `tests/streaming-hold-back.test.ts`, `tests/reply-keys.test.ts`, and `tests/service-worker-orderings.test.ts`.
2. **Parallel Playwright & CSS E2E consolidation:** Refactored `e2e/server.ts` into an isolated per-worker `startE2eServer` factory wired through a worker-scoped `e2eServer` fixture in `e2e/fixtures.ts`; enabled `fullyParallel: true` with 4 workers in `playwright.config.ts`; scoped engine-independent CSS/a11y specs (`cascade-layers`, `stylesheet-order`, `accessibility`) to Chromium via `testIgnore` on `webkit`; and consolidated `e2e/cascade-layers.spec.ts` (81 → 25 tests) and `e2e/stylesheet-order.spec.ts` (16 → 4 tests) using `test.step(...)`.
3. **Formatting & build/test tooling:** Removed `prettier`, consolidated all formatting and `lint-staged` on `oxfmt` with `.oxfmtrc.json`, added `docs/ledger/` and `docs/ValidationLedger.md` to `.prettierignore`, split `build:client` to avoid duplicate `tsrs --noEmit` in `verify:ci`, `check-all.mjs`, and CI, simplified `vitest.config.ts` and removed `tests/vitest-projects.test.ts`, and added `format` to `check-all.mjs`.
4. **CI workflow overhaul:** Extracted `.github/actions/setup-node-pnpm/action.yml` (enforced by `tests/workflows.test.ts`), removed dead `release-archive` job and `.agents/tools/archive-release.mjs`, added `paths-ignore` for docs/iOS/Mac/fixtures, narrowed `node-26` to non-PR non-jsdom Node tests, added a SHA-256-verified Bun 1.4.5 CI job (`build:server:bun`, `smoke:bun`, and Bun Vitest suites), and enabled Chromium E2E on pull requests.
5. **Test & tool consolidation:** Merged 24 tiny guard/CSS/helper test files into 9 files (preserving all tests), pruned 16 dead Hermes/one-off capture scripts in `.agents/tools/`, and updated `AGENTS.md`, `docs/Dependencies.md`, `docs/ledger/README.md`, and `.agents/tools/README.md`.

## Verification

- `pnpm run verify:ci` (lint, format:check, typecheck, build:client, vitest): passed in **23.5s** (`format:check`: **41ms** on 954 files; Vitest: **250/250 files, 4,358/4,358 tests**).
- `pnpm run build:server:bun && pnpm run smoke:bun`: passed under Bun 1.4.5.
- `pnpm exec playwright test --project=chromium`: **134/134 passed in 1.9m** (4 workers, down from 501s serial on CI).
- `pnpm exec playwright test --project=webkit --list`: 83 behavioral tests across 12 files (WebKit browser execution verified in GitHub Actions Playwright container; host lacks `libicu74`/`libjpeg-turbo8`).
- `grep -c "@tsrs/" pnpm-lock.yaml`: 24 entries retained (all macOS/Linux/Windows optional packages preserved alongside `typescript@7.0.2`).
