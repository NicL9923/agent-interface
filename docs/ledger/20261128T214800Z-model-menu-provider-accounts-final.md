# November 28 model menu & Codex/Claude provider hookup final validation

Combined server, web UI, and iOS parity changes on branch `t3/improve-model-provider-menu` (on top
of `e4bb0c23`) after completing the Opus 5.5 High cross-review and addressing all high, medium, and
low findings.

## Review fixes verified

- **H1 (Host CLI sign-in gating & privacy):** `useHostHome: true` in `POST /provider-accounts`,
  non-isolated `POST /provider-accounts/:id/sign-in`, and `hostLoginDetected` / `hostLoginLabel`
  discovery are restricted to `canManageHousehold` admins on server, web, and iOS.
- **H2 (Fallback billing isolation):** `resolveFallback` refuses personal API keys and validates
  fallback credentials against credential policy.
- **M1 (Shared assistant credential privacy):** `pickCredential` no longer auto-picks another
  member's personal isolated CLI sign-in for shared assistants, and `connectionFor` / `modelOptions`
  redact other members' `accountLabel` and `accountId` from the model menu.
- **M2 (Failed connect handling):** Web `ProviderConnectDialog` and iOS `ProviderConnectSheet` only
  report success when the returned account is `connected`, surfacing `account.detail` otherwise.
- **M3 (`shared` preview & `credential_required` recovery):** `GET /models` accepts `shared=1|0`
  (wired from web `BotFields` and iOS `ModelSelectionRow`/`ModelCatalogPage`), and `BotSettings`
  (web & iOS) opens provider connection inline on `credential_required`.
- **M4 (Claude default reasoning clamp):** Claude catalog models declare `default: "medium"`, and
  `clampInference` prefers `default` / `"medium"` over `levels[0]`.
- **M5 (Extended CLI billing-flip stripping):** `BILLING_FLIP_ENVIRONMENT` strips
  `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`,
  `ANTHROPIC_BASE_URL`, and `OPENAI_BASE_URL` on CLI sign-ins.
- **M6 (Stale `ownerOsUser` cleanup):** Switching to a provider account (`source !== undefined`)
  clears stale legacy `ownerOsUser`.
- **L1–L8:** Confirmation chaining preserves `harnessConfirmed`, `ModelSelector` sends `refresh=1`
  only once per explicit refresh, `host_env` rejects unrelated vendor/service env vars (e.g.
  `GITHUB_TOKEN`), `ProviderAccountsPanel` tracks per-action busy state and focus management, and
  iOS `ProviderConnectSheet` adds flow polling, cancel-on-close, safe URL validation, and catalog
  reload.

## Validation runs

- `oxfmt --check` on all 53 modified/added `.ts`/`.tsx`/`.mjs` files: **passed**.
- `prettier --check src/components/model-selector.css src/components/provider-accounts.css`:
  **passed**.
- `pnpm run typecheck` (`tsrs --noEmit`): **passed** (0 errors).
- `pnpm run lint` (`oxlint --deny-warnings src scripts tests e2e .agents/tools`): **passed** (0
  warnings, 0 errors across 776 files).
- `pnpm run build` (`tsrs --noEmit && vite build && node scripts/build-worker.mjs`): **passed**
  (production client bundle, service worker, and all 9 bundle budget checks).
- `pnpm vitest run --maxWorkers=8`: **passed** — **268 / 268 test files**, **4,391 / 4,391 tests**.

## Not exercised

- Xcode / iOS Simulator compilation and UI tests were not run on this Linux host.
- Real vendor CLIs (`codex`, `claude`) and live vendor API-key validation endpoints were not called;
  driver tests exercised mock CLIs in `tests/fixtures/harness/`.
