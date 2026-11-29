# November 29 harness runtime session and routine hardening

Code state: branch `t3/harden-runtime-sessions` on base `5c35afb8`, source fingerprint
`sha256:96c6de1c5de51b04e1c235397c01edf3c5f6df98600cb421e794c3b39fc1d171` from `node .agents/tools/source-state.mjs`. Node and Vitest 5.1.0 from the lockfile.

## Application tests

- `pnpm run typecheck`: exit 0.
- `pnpm exec oxlint --deny-warnings` on the changed harness files and the new test file: exit 0.
- `pnpm exec vitest run` (whole suite, under `linux-heavy-lock.sh`): 258 of 258 files and
  4467 of 4467 tests passed, including `tests/harness-runtime-hardening.test.ts` (16 tests).

## Mutation checks

- With `runtime.ts` and `session-coordinator.ts` restored to the base commit, 14 of the 16 new
  tests failed, each on its own assertion: server secrets visible to routine scripts, the
  combined 2 MiB output error, an isolated assistant's script running as the server account,
  unvalidated quiet hours on update (3 cases), empty provenance on file context rows, missing
  `scheduled` flags, a fallback turn's own reply replayed, memory deltas lost after a failed
  turn, a mid-turn routine delivery skipped, both warm/turn races, and `deleteBot` not stopping
  maintenance. The two that passed cover behavior the base already had (saving valid quiet
  hours, stopping a script).
- Removing the warm `slot.active` re-check after dispose failed the dispose-race test.
  Removing the seen-run filter on missed messages failed the mid-turn delivery test.

## Not exercised

Routine scripts switching to a real second Unix account through sudo, and real provider CLIs.
The isolation test proves only that the script never runs as the server account when the
assistant has an isolated account.
