# WildBots

WildBots is a self-hosted web client and native iOS app for a household's AI assistants (the
repository and internal identifiers keep the original `agent-interface` name). Each assistant has
a persistent SQLite-backed conversation, configurable instructions, memory, skills, routines,
custom MCP connections, encrypted website logins, live voice, and an expressive avatar. Each
household member keeps separate preferences, personal assistants, drafts, and notification
subscriptions.

Household installation: [agentui.wildflowersranch.com](https://agentui.wildflowersranch.com).

## Overview & documentation map

- **Household experience:** Shared and personal assistants, main assistant with check-ins,
  morning brief, and `message_bot` hand-offs, Today overview, Search & saved, Live Talk & voice,
  memory/skills, tracked tasks, interactive cards, and inline `wildbots-html` views. See
  [docs/HouseholdExperience.md](docs/HouseholdExperience.md).
- **Harnesses, models & queues:** Native Antigravity (ACP), Codex, Claude Code, Grok, and Pi
  harnesses, an optional fallback model for failed turns (on when `OPENROUTER_API_KEY` or
  `WILDBOTS_FALLBACK_MODEL` is set, DeepSeek through Pi by default; adjust with
  `WILDBOTS_FALLBACK_HARNESS`, `WILDBOTS_FALLBACK_PROVIDER` and `WILDBOTS_FALLBACK_CREDENTIAL`, or
  turn off with `WILDBOTS_FALLBACK_ENABLED=false`), model/reasoning/speed controls, SQLite memory
  and skills via the localhost `wildbots` MCP server (`src/server/mcp/wildbots-mcp.ts`), and
  mid-turn steering or editable message queues.
- **Group chats & routines:** 2–6 assistant group rooms with `@handle` addressing, thread
  replies, and optional lead routing, plus cron/interval/one-shot routines via `NativeScheduler`
  (`src/server/scheduler.ts`) with privacy-enforced group delivery.
- **Shared computer & terminal:** Opt-in supervised `Xtigervnc` desktop and persistent Chrome/CDP
  browser (`COMPUTER_DESKTOP_ENABLED=true`) with human **Take over** / **Hand back**, plus a
  fresh-auth-gated host shell for terminal administrators. See
  [docs/SharedComputer.md](docs/SharedComputer.md).
- **Encrypted login vault:** Per-assistant website logins and TOTP secrets encrypted at rest
  (`WILDBOTS_VAULT_KEY`) and filled via origin-checked, model-blind MCP tools. See
  [docs/PasswordsAndLogins.md](docs/PasswordsAndLogins.md).
- **Integrations & custom MCP:** Per-assistant API keys and custom HTTP MCP servers (`none`,
  encrypted `bearer`, or `oauth` auth) attached automatically to harness sessions. See
  [docs/Integrations.md](docs/Integrations.md).
- **Notifications & multi-account browsers:** Alerts route to active devices (within five minutes
  of input), with silent iOS badge updates elsewhere and security alerts delivered everywhere;
  shared browser profiles coordinate account switches via `agent-interface:auth-epoch` and Web
  Locks. See [Device activity](docs/native-api.md#device-activity).
- **WildBots for Mac:** Outbound-connected menu bar app (`mac/`) letting personal assistants run
  sandboxed commands, read/write chosen folders, and take screenshots (`MAC_LINK_KEY`). See
  [docs/MacLink.md](docs/MacLink.md) and [mac/Sandbox/README.md](mac/Sandbox/README.md).
- **Native iOS:** SwiftUI app (`ios/`) with full API parity, Widgets, Live Activities, Siri &
  Shortcuts, direct LAN/tailnet pinned routes (`DIRECT_ROUTES`, `DIRECT_PORT`), and TestFlight
  update banners (`IOS_APP_LATEST_BUILD`, `IOS_APP_UPDATE_URL`). See
  [ios/README.md](ios/README.md) and [docs/native-api.md](docs/native-api.md).
- **Web UI, avatars & offline shell:** `src/components/ui` uses unprefixed Tailwind CSS 4
  utilities via `src/ui.css` with shadcn tokens and lazily loaded Base UI menus; 54 flat-silhouette
  drawn avatars are shared across web and iOS ([docs/AvatarShapes.md](docs/AvatarShapes.md));
  `public/boot.js` and `scripts/service-worker.js` provide fast boot, offline caching, and
  cross-deploy asset continuity; web and iOS MetricKit crashes report to `POST /api/client-errors`.
  See [docs/Dependencies.md](docs/Dependencies.md).

## Run locally

Use Node 26.15+ and pnpm (pinned in `.node-version` and `packageManager`), or the Bun
in `.bun-version` for the production bundle.

```sh
pnpm install --frozen-lockfile
pnpm run setup
pnpm run build
pnpm start
```

- `pnpm run setup` writes a private `.env` with Google sign-in + `HOUSEHOLD_EMAILS` (or
  `LOCAL_DEV_AUTH=true` for loopback development) and checks harness availability.
- `pnpm run doctor` checks active configuration, database, harness binaries, and the pinned Bun.
- For hot reload, set `APP_ORIGIN=http://127.0.0.1:5173`, run `pnpm run dev` and
  `pnpm run dev:client` in separate terminals, and open port 5173.
- Build and smoke-test the Bun server bundle:

```sh
pnpm run build
pnpm run build:server:bun
pnpm run smoke:bun
```

## Deploy

Deploy any git ref to a Linux host with atomic symlink swap, `dist/previous-release.json` asset
continuity, `/api/health/ready` verification, and automatic rollback:

```sh
pnpm run deploy --host hermes-prod --ref main
```

The commit's GitHub checks must have passed, or add `--allow-unchecked`. Pass `--dry-run` to preview the commit and release name without touching the remote host. See
[docs/Backups.md](docs/Backups.md) for backups, restore and alerts, and
[docs/Hosting.md](docs/Hosting.md) for systemd setup, environment variables, and
operations.

## Validate

```sh
pnpm run verify:ci          # lint, format:check, typecheck, build, Vitest, and check:docs in parallel
pnpm run test:changed       # Fast local Vitest run for changed files (does not replace verify:ci)
pnpm run build:server:bun   # Bun server bundle
pnpm run smoke:bun          # Bun runtime smoke test
pnpm run test:bun           # Server tests under the pinned Bun
pnpm run test:e2e           # Playwright Chromium + WebKit smoke suite
.agents/tools/check-all     # Full local validation gate (handles WebKit container on Fedora)
```

- `pnpm run typecheck` uses pinned Oxc `tsrs --noEmit`.
- Vitest runs with `isolate: false` in shared workers. Replay file order with
  `pnpm test --sequence.shuffle.files --sequence.seed=731 --maxWorkers=1`.
- On Linux, Vitest puts temp files under `/dev/shm` when `TMPDIR` is unset and space permits.
- Direct-route tests listen on `127.0.0.2` (built-in on Linux; on macOS add
  `sudo ifconfig lo0 alias 127.0.0.2 up`).
- See [docs/Dependencies.md](docs/Dependencies.md) for runtime and tooling notes and
  [.agents/tools/README.md](.agents/tools/README.md) for repository helper scripts.
