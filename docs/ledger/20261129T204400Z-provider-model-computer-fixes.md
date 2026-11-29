# November 29 provider updates, model picker, desktop/terminal, approvals, usage, and Antigravity fixes

Code state: `sha256:2cce1388658a2de6b9a4daeb57954e5260fcccc9356bb02d827b9fe701445b1e` (2099 source files), Node 24.22.2, Bun 1.4.5, pnpm 11.

## Scope validated

- **Desktop & system terminal**: Fixed Bun `os.userInfo()` returning `"unknown"` for `username` and `shell` when `USER`/`SHELL` are stripped (`src/server/posix-user.ts`, `src/server/terminal-host.ts`, `src/server/terminal.ts`); added TCP backpressure (`pause`/`resume`) to `TcpRfbBridge` and raised desktop buffer ceiling in `src/server/computer.ts` so full 4+ MiB VNC framebuffer updates no longer trigger `1013` disconnect loops; focus desktop canvas on `Take over`.
- **Approvals & confirmations latency**: Subscribed `GET /api/bots/:id/events` to `store.confirmations.onChange`, added `POST /api/bots/:id/confirmations/:confirmationId` to `conversationWrites`, bypassed the 1-second notice throttle for urgent approvals/confirmations/questions, and wired immediate client refreshes on `ActionConfirmationCard`, `ApprovalCard`, and `AttentionCard`.
- **Antigravity quirks & quota limit reporting**: Added `src/server/harness/antigravity-outcome.ts` replicating T3 Code's `refusal` handling, read-only SQLite trajectory inspection (`QUOTA_EXHAUSTED`, `INVALID_THINKING_SIGNATURE`, `VALIDATION_REQUIRED`, `API_ERROR`/`STATUS_ERROR`, Go reset durations), `session/resume` fallback to `session/load`, and legacy model family IDs.
- **Usage limits reporting**: Added `src/server/provider-usage.ts` (Codex `account/rateLimits/read`, Claude Code `get_usage`, OpenRouter `/api/v1/auth/key`, Antigravity active quota hits) wired into `GET /api/usage/accounts` with caching and `?refresh=1`.
- **Provider CLI updates & auto-checks**: Added `src/server/provider-updates.ts`, `POST /api/provider-accounts/providers/:harness/update`, and auto-checks on `GET /api/provider-accounts` and `GET /api/integrations`; replaced explicit `Check` / `Check connection` UI buttons with `Refresh` and added Provider CLIs version/update controls.
- **Model selector UX & monospace fonts**: Added `src/app/model-cache.ts` for immediate prefetch on load, instant cached open with silent background refresh, moved Reasoning & Speed above the scrollable model list, and prioritized `JetBrainsMono Nerd Font` / `JetBrains Mono` in `--font-mono` and xterm options.
- **iOS cleanup**: Removed unused `UpgradeRevision` / `UpgradeCheck` / `UpgradeStatus` models and obsolete `/api/hermes/upgrade` test stubs; aligned `IntegrationsView.swift` to remove the explicit `Check connection` button.

## Checks

- `pnpm run verify:ci`: passed (`oxfmt --check`, `oxlint --deny-warnings`, `tsrs --noEmit`, `vite build && build-worker.mjs`, 9 bundle budgets at 332.87 KiB entry gzip, Vitest 267/267 files, 4,603/4,603 tests).
- `pnpm run build:server:bun && pnpm run smoke:bun`: passed on Bun 1.4.5.
- Not exercised locally: Xcode iOS build/simulator suite (Linux host; iOS Swift changes verified statically and covered by CI).
