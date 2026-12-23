# Repository tools

- `pnpm exec tsx .agents/tools/read-performance.mjs` measures chat, search, roster, routine and streaming costs with synthetic data in an in-memory store.
- `node .agents/tools/avatar-shapes.mjs [--check] [--sheet OUT.html]`: builds `src/components/avatar-shape-art.ts` from `.agents/tools/avatar-shapes/` (requires `paper@0.12.18`). See [docs/AvatarShapes.md](../../docs/AvatarShapes.md).
- `node .agents/tools/season-tint.mjs [--write]`: prints or writes seasonal theme accents into `src/motion.css` at each base token's WCAG luminance; verified by `tests/css-guards.test.ts`.
- `node .agents/tools/backup-app.mjs APP_DATABASE BACKUP_DIRECTORY`: checked, compressed online SQLite copy into daily, weekly or pre-deploy sets (`backup-lib.mjs`).
- `node .agents/tools/offhost-backup.mjs keygen|run`: encrypts (`bundle-crypto.mjs`) and sends everything a rebuilt host needs elsewhere.
- `node .agents/tools/restore-app.mjs --key KEY --into DIR BUNDLE`: restores a bundle and proves it opens.
- `node .agents/tools/watch-app.mjs --env FILE`: outage alerts from outside the app.
- `node .agents/tools/install-ops-units.mjs [--apply]`: diffs, then installs the backup and alert timers. See [docs/Backups.md](../../docs/Backups.md).
- `sudo node .agents/tools/metadata-egress-floor.mjs install --user SERVICE_USER|check [--user SERVICE_USER] [--egress HOST:PORT]|remove`: manages the host `inet agent_interface_metadata` nftables floor blocking `169.254.169.254` and `fe80::a9fe:a9fe`, boot unit, fail-closed `user@UID.service` drop-in, and read-only sudo rule. See [docs/Hosting.md](../../docs/Hosting.md#metadata-egress-floor).
- `sudo node .agents/tools/user-isolation.mjs plan|apply|check|remove`: member accounts (account rule in `assistant-account.mjs`). See [docs/Hosting.md](../../docs/Hosting.md#separate-assistant-accounts).
- `sudo node .agents/tools/chrome-sandbox-profile.mjs install --binary PATH|check|remove`: AppArmor profile for the shared browser's sandbox. See [docs/Hosting.md](../../docs/Hosting.md#browser-sandbox).
- `node .agents/tools/source-state.mjs [PREFIX...]`: prints a SHA-256 fingerprint of tracked and uncommitted source files (excluding gitignored build/runtime files).
- `node .agents/tools/native-smoke.mjs http://127.0.0.1:3004`: verifies native PKCE/bearer auth, a conversation round-trip, Origin rejection, and revocation against a loopback server.
- `bash .agents/tools/validate-ios.sh SIMULATOR_UUID [test [--allow-full-suite]|build] [xcodebuild options...]`: runs iOS builds and simulator tests under `~/.agents/tools/mac-heavy-lock.sh` with per-simulator `DerivedData` and receipt caching (`IOS_VALIDATION_FRESH=1` forces a rerun). See [ios/README.md](../../ios/README.md).
- `node .agents/tools/patch-xctestrun.mjs SOURCE DESTINATION SECONDS`: sets `XCTCrashReportCollectionTimeout` on an `.xctestrun` copy to avoid 300-second UI test waits.
- `ios-validation-state.mjs`: fingerprints native inputs, caches passing receipts in `.private/ios-validation-cache/`, and validates unfiltered full runs (`full-run`) for `publish-ios.mjs`.
- `node .agents/tools/publish-ios.mjs setup|prepare|status|archive VERSION BUILD [--force]|upload VERSION BUILD [--force]|distribute VERSION BUILD`: registers Apple identifiers, verifies profiles and full-run validation (`ios-release-gate.mjs`), refuses a no-op build whose fingerprint matches an earlier upload (`ios-build-fingerprint.mjs`, `--force` overrides), archives, uploads, and distributes to TestFlight via `apple-api.mjs`. See [ios/README.md](../../ios/README.md).
- `.agents/tools/check-all [--only LIST] [--skip LIST] [--keep-going] [--verbose] [--heavy-slots N]`: runs typecheck, lint, format, docs, test, build, and e2e (running WebKit in podman on hosts like Fedora) with cross-worktree heavy-slot locking (`check-all.mjs`, tested by `tests/check-all.test.ts`).
