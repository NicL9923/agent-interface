# Functional & UX Improvements Verification Ledger

- **Date:** 2026-11-29T01:35:00Z
- **Branch:** `t3/functional-ux-improvements`
- **Scope:** Implemented all 18 audited functional/UX improvements across shared contracts, Fastify server, React web client, and iOS parity views.

## Validation Commands Run
1. `pnpm run format` (`oxfmt`) — exit 0 (971 files)
2. `pnpm run verify:ci` — exit 0:
   - `format:check`: passed (971 files)
   - `lint` (`oxlint --deny-warnings`): 0 warnings, 0 errors
   - `typecheck` (`tsrs --noEmit`): 0 errors
   - `build:client` (`vite build` + service worker + bundle gzip budget check): passed (all chunks within budget after lazy-loading `MessageMarkdown`, `EmailDraftCard`, and `AttentionCard` in `TodayPanel.tsx`)
   - `test` (`vitest run`): 256/256 test files, 4,440/4,440 tests passed (including 10 new tests in `tests/ux-improvements.test.ts`)
3. `pnpm run build:server:bun` — exit 0 (1,138 modules bundled)
4. `pnpm run smoke:bun` — exit 0 (Bun 1.4.5 health, SQLite WAL/migrations/FTS5, sign-in, multipart, WebSocket, shutdown)
5. `pnpm exec vitest run tests/bun-runtime.test.ts tests/bun-server-build.test.ts` — exit 0 (2/2 files, 3/3 tests passed)
