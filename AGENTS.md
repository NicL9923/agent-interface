# Stack

- Node and pnpm versions follow `.node-version` and `package.json`.
- React uses Vite for the web build. The Fastify server runs TypeScript through `tsx` in
  development and runs as a Bun server bundle in production (`pnpm run build:server:bun`). The Bun version
  is pinned once in `.bun-version`, read by CI, deploy, and `scripts/bun-service-check.mjs`.
- `pnpm run typecheck` uses the pinned Oxc `tsrs` with `tsconfig.json`; `pnpm run build` runs
  the same no-emit check before Vite and the service-worker build.
- Keep TypeScript 7.0.2 available for compiler comparisons and rollback, and keep all
  optional `tsrs` macOS arm64 and Linux x64/arm64 GNU/musl packages in `pnpm-lock.yaml`
  (macOS-only lockfile regeneration must not drop Linux binaries).
- See `docs/Dependencies.md` for tool choices and `README.md` for validation.

# Web and iOS parity

- Always maintain feature parity between the web client (`src/`) and the native iOS client
  (`ios/AgentInterface/`). Any user-facing feature, setting, API integration, or UX improvement
  added on web must be implemented on iOS in the same PR (and vice versa), including matching
  contract fixtures (`tests/native-contract.test.ts` and `ios/AgentInterfaceTests/Contract/*.json`)
  and native unit/UI tests, unless explicitly scoped to one platform.
- When an iOS change is meant to ship, bump `CURRENT_PROJECT_VERSION` in
  `ios/tools/generate-project.mjs`, regenerate `ios/AgentInterface.xcodeproj`, and run the Mac
  mini validation suite before archiving/publishing to TestFlight.

# Repo-specific testing rules

- Server tests run the real Fastify app with the in-memory store and a fake runtime that
  throws on unconfigured methods; UI tests mock only the client API module.
- Past guard/boundary misses to keep covered: upgrade restore-or-restart, delivery pruning,
  live-activity filters, and offline rejection-reason tests for service auth, bot access,
  and routine room visibility.
- Record mutation/verification runs in `docs/ledger/`.
