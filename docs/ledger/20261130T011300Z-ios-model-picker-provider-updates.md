# November 30 iOS model picker cache/filter pills, provider CLI updates, and always-parity rule (Build 39)

Code state: `6dc1a686b918296262b06a1bfdb3b6df64040fa3` on `t3/ios-model-picker-provider-updates` (repo `sha256:bc13ec821c38dd60fdf8a9c7c6218756e477de418e551c545e211a71286c217d`, 2104 source files; iOS validated inputs `8ecb56402fd787db00b82eba4ab049aaaec2e918172b55f4960990063b6c5e0a`), TestFlight `1.0 (39)`.

Runtime: Xcode 27.2 (`27B52`), iOS 27.0 Simulator (`iPhone 18 Pro`, `39F5329D-FA70-4259-9B8A-6AECECDE2227`) on Nicolas's Mac Mini (`Nicolass-Mini`); Node 24.22.2, Bun 1.4.5, pnpm 11.

## Scope validated

- `AGENTS.md`: Recorded the always-parity rule between the web client (`src/`) and native iOS client (`ios/AgentInterface/`), including matching contract fixtures, native tests, and TestFlight build bumps when shipping iOS changes.
- `ios/AgentInterface/ModelPickerView.swift`, `AppStore.swift`, `AppStore+Session.swift`, `ConversationView.swift`:
  - Added `@ObservationIgnored` per-scope in-memory caches and in-flight deduplicated prefetches for `/models` and `/bots/:id/inference` (cleared on scope switch, account switch in `resetAccountContent()`, and provider account/CLI mutations), matching `src/app/model-cache.ts`.
  - Added horizontal provider filter pills (`All` + each provider when 2+ providers exist and search is empty), cross-harness `"New session"` header badge, active-turn cross-harness disable guard, and empty-state `"Connect Codex or Claude"` action.
- `ios/AgentInterface/Models.swift`, `ModelPickerView.swift`:
  - Added `ProviderUpdateInfo`, `ProviderUpdateResult`, and `ProviderMethodInfo.update`.
  - Added `Provider CLIs` section in Settings → Model accounts with installed versions, update badges, and one-tap CLI update (`POST /api/provider-accounts/providers/:harness/update`) plus toolbar/pull Refresh (`?refresh=1`), host login summary on quick-connect rows, and removal of redundant per-account Check buttons.
- `tests/native-contract.test.ts`, `ios/AgentInterfaceTests/Contract/{provider-accounts,provider-update}.json`, `ContractFixtureTests.swift`, `SettingsParityTests.swift`, `NativeContractTests.swift`, `ParityFlowTests.swift`, `DebugFixtures.swift`:
  - Added contract fixtures, Swift decoder checks, cache/filter-pill/CLI-update unit tests, account-switch isolation verification, and UI flows.
- `ios/tools/generate-project.mjs` & `ios/AgentInterface.xcodeproj/project.pbxproj`: Bumped `CURRENT_PROJECT_VERSION` to `39`.

## Checks

- `pnpm run verify:ci` (GitHub CI & local): passed (`oxfmt --check`, `oxlint --deny-warnings`, `tsrs --noEmit`, `vite build && build-worker.mjs`, 9 bundle budgets, Vitest 267/267 files, 4,604/4,604 tests; Bun 1.4.5; Chromium E2E smoke).
- Full iOS scheme validation (`bash .agents/tools/validate-ios.sh 39F5329D-FA70-4259-9B8A-6AECECDE2227 test --allow-full-suite`): **Passed** — `1,141` passed, `0` failed, `29` skipped, `0` expected failures (`result bundle: .private/ios-test-20261130T003117Z-87796.xcresult`).
- Not exercised here: physical-device TestFlight installation and live provider CLI update against a real host CLI (covered after TestFlight build 39 distribution).
