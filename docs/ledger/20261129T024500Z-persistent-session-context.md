# Verification Ledger — Persistent Session & Context Architecture

- **Timestamp (UTC):** `2026-11-29T02:45:00Z`
- **Branch:** `t3/persistent-session-context`
- **Scope:**
  1. **Phase 1 — Persisted provider session resumption & recovery:** Added additive SQLite tables `bot_harness_sessions` and `bot_session_summaries` (`src/server/store-database.ts`, `src/server/store-sessions.ts`), wired `Store.sessions` and `RetentionRepository.forgetBot`, and updated `HarnessSessionCoordinator` and `HarnessRuntime` to persist `providerSessionId` after completed turns and pass `resumeSessionId` across idle reaps, LRU evictions, and server restarts, with automatic fallback to fresh sessions on both synchronous `openSession` errors and asynchronous early session exits.
  2. **Phase 2 — Cache-friendly frozen system prefix + per-turn delta context:** Split `systemPromptFor(bot)` into stable `basePrompt` (hashed into `baseFingerprint`) and volatile `DynamicContextSnapshot` (memory, shared memory, skills, open tasks). Mutating memory or tasks keeps the live/resumed provider session intact and injects compact `[Context updates since your last turn]` deltas (including out-of-band messages logged while a session was inactive) only when changed.
  3. **Phase 3 — Rolling episodic checkpoint summary & pre-rotation memory flush:** Created `src/server/harness/session-context.ts` replacing the 8×600-char handoff dump with `buildStructuredHandoff` (persisted checkpoint summary + token-budgeted recent turns + folded 1-line tool summaries). Wired background maintenance (`backgroundMaintenance`) in `runtime.ts` to run `runLearningReview` + `updateCheckpointSummary` automatically at the 68% pre-rotation threshold and every 20 new conversational messages.
  4. **Phase 4 — Recall memory MCP tools & automated memory consolidation:** Added `TranscriptRepository.listWindow`, created `src/server/mcp/transcript-tools.ts` (`conversation_search` and `conversation_read`, strictly bot-scoped and secret-redacted), registered them in `src/server/native-harness.ts`, documented them in the system prompt, and wired periodic `runPruningConsolidation` respecting `pruningDue` and `autoApply`.

## Commands & Results

- `pnpm run format` — exit `0` (`oxfmt`, 975 files)
- `pnpm run verify:ci` — exit `0`
  - `format:check` — exit `0`
  - `oxlint --deny-warnings src scripts tests e2e .agents/tools` — exit `0`
  - `tsrs --noEmit` — exit `0`
  - `vite build && node scripts/build-worker.mjs` — exit `0`
  - `vitest run` — exit `0` (`257/257` test files, `4451/4451` tests passed, including `tests/persistent-session-context.test.ts` `11/11`)
- `pnpm run build:server:bun` — exit `0` (`dist/server/index.js` 4.32 MB)
- `pnpm run smoke:bun` — exit `0` (`Bun 1.4.5 smoke passed`)
