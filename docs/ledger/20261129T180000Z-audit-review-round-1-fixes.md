# Audit branch review round 1 fixes

Branch `t3/identify-improvements`, after the GPT-6.2 Sol review of `0de89318` returned hold.

| Finding | Fix | Regression test, failed before the fix |
| --- | --- | --- |
| Worker could be re-told a replaced account on `controllerchange` | Each queued account word keeps the record that named it; a new worker hears it only while that record is current | `tests/account-epoch.test.ts` "does not repeat an old account's word…" |
| Deleting an assistant hung while maintenance was opening its session | `executeOneShotOn` checks the abort before opening and again after the session opens | `tests/harness-runtime-hardening.test.ts` "does not start maintenance whose session was still opening…" (timed out before) |
| Two deploys of one commit shared a release directory | Random release suffix and a host `flock` around the whole remote script | `tests/deploy-script.test.ts` lock and separate-release tests |
| Bun pin bump could not roll back | `scripts/bun-launch.sh` runs the live release's pinned Bun; runbook drop-in uses it | `tests/bun-launch.test.ts` |
| Resumed session replayed the turn's own reply | `seen_run_ids` persisted with the watermark and restored on resume | `tests/harness-runtime-hardening.test.ts` "keeps skipping the turn's own reply after a restart…" |
| Vault fills used a login and code read before the lease | Login re-read and code generated inside the lease | `tests/vault-tools.test.ts` deleted-login and code-timing tests |

`pnpm run verify:ci`: format, typecheck, lint, client build pass; 263 files, 4586 tests pass.
