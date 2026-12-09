# Stack

- Versions and tooling choices live in `.node-version`, `.bun-version`, `package.json`, and
  [docs/Dependencies.md](docs/Dependencies.md); validation commands live in [README.md](README.md).
- Production runs as a Bun server bundle (`pnpm run build:server:bun`) on the exact `.bun-version`
  pin checked by CI, deploy, and `scripts/bun-service-check.mjs`.
- `pnpm run typecheck` and `pnpm run build` run pinned Oxc `tsrs --noEmit`. Keep `typescript`
  installed for rollback and keep all optional `tsrs` macOS arm64 and Linux x64/arm64 GNU/musl
  packages in `pnpm-lock.yaml` (macOS-only lockfile regeneration must not drop Linux binaries).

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
