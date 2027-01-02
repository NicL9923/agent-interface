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
- **Harnesses, models & queues** include Antigravity, Codex, Claude Code, Grok, OpenCode and Pi.
  Order backups and choose image tools in Model accounts. Each
  assistant can override the household fallback order. See [hosting instructions](docs/Hosting.md#model-accounts).
- **Group chats & routines:** rooms of 2 to 6 assistants, and cron, interval or one-time routines with
  privacy-enforced delivery.
- **Shared computer & terminal:** one household desktop and browser with **Take over** and
  **Hand back**, and a host shell for terminal administrators. See
  [docs/SharedComputer.md](docs/SharedComputer.md).
- **Encrypted logins:** saved website logins the model never sees. See
  [docs/PasswordsAndLogins.md](docs/PasswordsAndLogins.md).
- **Integrations & custom MCP:** per-assistant API keys, MCP servers and Google. See
  [docs/Integrations.md](docs/Integrations.md).
- **WildBots for Mac:** a menu bar app that lets personal assistants work on a Mac. See
  [docs/MacLink.md](docs/MacLink.md) and [mac/README.md](mac/README.md).
- **Native iOS:** SwiftUI app with full parity. See [ios/README.md](ios/README.md) and the
  [API contract](docs/native-api.md), which also covers notifications.
- **Web client:** React with Tailwind and Base UI. See [docs/Dependencies.md](docs/Dependencies.md) and
  [docs/AvatarShapes.md](docs/AvatarShapes.md).
- **Running it:** [docs/Hosting.md](docs/Hosting.md) and [docs/Backups.md](docs/Backups.md).

## Run locally

Use the Node in `.node-version` and the pnpm in `packageManager`. Production uses the Bun in
`.bun-version`.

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

Deploy a commit with atomic symlink swap, `dist/previous-release.json` continuity,
`/api/health/ready` checks, and rollback:

```sh
pnpm run deploy --host hermes-prod --ref main
```

`--ref main` deploys fetched `origin/main`; older, unmerged, or unchecked commits require
`--allow-older`, `--allow-unmerged`, or `--allow-unchecked`. `--dry-run` previews without touching
the host.

## Validate

```sh
pnpm run verify:ci          # Parallel static checks, build and Vitest
pnpm run test:changed       # Affected Vitest suites
pnpm run lint:size --tighten # Lower ceilings after splitting oversized code
pnpm trace "POST /bots/:id/messages" # Find handlers, callers, fixtures and tests
pnpm run build:server:bun   # Bun server bundle
pnpm run smoke:bun          # Bun smoke test
pnpm run test:bun           # Server tests
pnpm run test:e2e           # Chromium + WebKit
.agents/tools/check-all --summary-json /tmp/checks.json # Full gate with local performance history
```

- Vitest runs with `isolate: false` in shared workers. Replay file order with
  `pnpm test --sequence.shuffle.files --sequence.seed=731 --maxWorkers=1`.
- On Linux, Vitest puts temp files under `/dev/shm` when `TMPDIR` is unset and space permits.
- Direct-route tests listen on `127.0.0.2` (built-in on Linux; on macOS add
  `sudo ifconfig lo0 alias 127.0.0.2 up`).
- See [docs/Dependencies.md](docs/Dependencies.md) for runtime and tooling notes and
  [.agents/tools/README.md](.agents/tools/README.md) for repository helper scripts.
