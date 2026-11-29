# November 29 harness security hardening

Code state: `a12db15b` on `t3/harden-harness-security` (source fingerprint
`sha256:57107b6aa00e3631fd251c190aa2c2894ca23544fb3db2b5d836f08f7cea95a9`, 2077 source files),
Node 24.22.2 on Linux.

Covers the household admin checks on integration writes, the shared-browser SSRF guard, the
CDP/VNC/subprocess teardown fixes, the native-integrations split into `src/server/net/safe-http.ts`
and `harness/mcp-oauth.ts`, and Antigravity model-listing coalescing.

## Checks run

- `pnpm run typecheck`: passed.
- `pnpm exec oxlint --deny-warnings` on the 15 changed files: passed.
- Full Vitest suite (`pnpm exec vitest run` under `linux-heavy-lock.sh`): 260 files, 4506 tests
  passed.

## Mutation checks

Each guard was broken once by hand and the new tests went red, then the code was restored:

- Household admin: no-op `assertHouseholdWriteAllowed` (4 failures), restored `fields.scope`
  fallback (1), routes always passing `canManageHousehold: true` (4), no-op household check in
  OAuth flow cancel (1), Gemini key back in the query string (1).
- Shared browser: no-op redirect host check (3), no post-load URL check (1), no `control.botId`
  (1), no handshake abort listener (1, the test hung to its timeout), no startup child kill (2),
  `TcpRfbBridge.close` without the CLOSING guard (1).
- Subprocesses: original supervisor script (2), Claude terminate without the supervisor close (1),
  original JSON-RPC close timing (1), Antigravity listing without coalescing (1).
- One surviving mutant: dropping `close()`'s wait for an in-progress start. The startup path
  already stops and kills on `closed`, so the wait only orders the promise; no test added.

## Not exercised

- Real Chrome. Redirect interception ran against a fake DevTools endpoint that emits
  `Fetch.requestPaused`. The protocol definition (`devtools-protocol` `pdl/domains/Fetch.pdl`,
  `event requestPaused`) says requests produced by a redirect are paused like regular requests,
  with `redirectedRequestId` set, but live Chrome was not checked.
- Real `sudo` cross-user spawns. The supervisor script ran directly as the same user.
