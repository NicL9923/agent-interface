# November 28 provider accounts server validation

Uncommitted server work on branch `t3/improve-model-provider-menu`, on top of `e4bb0c23`, with
Node 24.22.2 and vitest 5.1.0. It adds provider accounts (CLI sign-ins with isolated or host
auth homes, write-only stored keys, admin-only host keys), per-model inference options, and the
all-harness model catalog. The web and iOS work on the same branch was in progress and is not
covered here.

## Application tests

- `npx tsrs --noEmit` and `npx oxlint --deny-warnings` on `src/server` and the changed server
  tests: clean.
- Targeted server suites passed: `provider-accounts-api`, `store-bots`, `harness-runtime`,
  `harness-codex-driver`, `harness-claude-driver`, `harness-antigravity-driver`,
  `harness-pi-driver`, `harness-grok-driver`, `harness-wiring`, `models-api`, `bot-access`.
- Full `npx vitest run`: 4,386 of 4,387 passed. The one failure is
  `helper-guards` flagging the in-progress UI file `src/components/ProviderConnectDialog.tsx`.

## Mutation checks

Each mutation was applied, the named test was run and failed, and the source was restored:

- Removing `provider_key:` from the reserved vault prefixes failed the write-only key test
  (`provider-accounts-api`) and the stored-key runtime test (`harness-runtime`).
- Letting integration keys re-add variables a CLI sign-in strips failed the isolated sign-in
  billing test (`harness-runtime`).
- Removing the sign-in start guard failed the concurrent sign-in test (`provider-accounts-api`).

## Not exercised

Real Codex, Claude Code, Antigravity, and Grok CLIs and vendor key endpoints were not called;
drivers ran against the fixture CLIs in `tests/fixtures/harness/`. The Codex device-code
methods follow the app-server JSON schema the lead generated from `codex app-server
generate-json-schema`.
