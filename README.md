# WildBots

WildBots is a self-hosted web client and native iOS app for a household's AI assistants (the
repository and internal identifiers keep the original `agent-interface` name). Each assistant has
a persistent SQLite-backed conversation, configurable instructions, memory, skills, routines,
custom MCP connections, encrypted website logins, live voice, and an expressive avatar. Each
household member has separate preferences, personal assistants, drafts, and notification
subscriptions.

Household installation: [agentui.wildflowersranch.com](https://agentui.wildflowersranch.com).

## Household experience

Home lists every visible assistant with its latest message and unread indicator across devices,
with pinned assistants as large live avatars at the top. Each assistant is either **shared** with
the household or **personal** to its owner; nobody else sees a personal assistant in lists,
Today, search, notifications, routines, or group chats.

Each member can designate one of their own personal assistants as their **main assistant** on web
and iOS. It leads home with a **Main** mark, sits first in the command palette (whose Ask entry
sends typed text to its draft), and hands specialist work to other assistants via `message_bot`
(asking first before sending to a shared assistant). **Check in with me** runs a quiet routine
every 1 to 4 hours that stays silent overnight in the member's timezone (`[SILENT]` suppresses
delivery). A main assistant's routines post only in its own chat, and every assistant is enforced
against its own delegation roster so another member's personal assistant is never listed or
messaged. See [main assistant](docs/HouseholdExperience.md#main-assistant).

### Harnesses, models, and memory

- **Harnesses:** Assistants run natively on Antigravity (ACP), Codex, Claude Code, Grok, or Pi,
  with optional OpenRouter/Pi fallback when a primary harness fails before streaming a reply.
- **Models & inference:** Assistant settings and the chat header model chip (Advanced
  presentation) select models, reasoning effort, and speed tier where supported.
- **Memory & skills:** Each assistant keeps editable SQLite memory and skills (`Memory &
  learning`), injected into its system prompt and managed through the localhost `wildbots` MCP
  server (`src/server/mcp/wildbots-mcp.ts`).
- **Message queue & steering:** Harnesses with native steering accept mid-turn guidance; others
  queue waiting messages above the composer for editing, reordering, immediate send, or cancel.

### Group chats and routines

- **Group chats:** 2–6 assistants collaborate in one persistent room with `@handle` addressing,
  thread replies, shared purpose/notes, and optional lead routing.
- **Routines:** Scheduled on cron, interval, or one-shot triggers via `NativeScheduler`
  (`src/server/scheduler.ts`), supporting prompts, scripts, or script-assisted prompts.
- **Routine → Group delivery:** Routines can target group chats (enforcing household privacy so a
  personal assistant never leaks into a room others can open). Routine posts render with a
  `Routine` tag and wake assistants only when `@mentioned`.

### Shared computer, vault, and integrations

- **Shared computer:** Enable with `COMPUTER_DESKTOP_ENABLED=true`. Supervises a loopback
  `Xtigervnc` display and persistent Chrome/Chromium profile over CDP, streamed via
  `/api/computer/desktop/ws` with human **Take over** / **Hand back** and touch gestures on
  phones. Terminal administrators also get a fresh-auth-gated host shell
  (`/api/computer/terminal/ws`). See [docs/SharedComputer.md](docs/SharedComputer.md).
- **Encrypted login vault:** Assistant settings > **Access** stores per-assistant website logins
  and optional TOTP secrets encrypted at rest with AES-256-GCM (`WILDBOTS_VAULT_KEY`). Assistants
  use `vault_list_logins`, `vault_login_fill`, and `vault_totp_fill` only when the active page
  origin matches the saved origin; raw secrets never appear in `secret_get`, chat, or logs. See
  [docs/PasswordsAndLogins.md](docs/PasswordsAndLogins.md).
- **Integrations & custom MCP:** Settings > **Integrations** manages per-assistant API keys and
  custom HTTP MCP servers (`none` or encrypted `bearer` auth) attached automatically to harness
  sessions. See [docs/Integrations.md](docs/Integrations.md).

### Live voice, Today, Search, and interactive replies

- **Live voice & Talk:** Direct OpenAI Realtime and xAI Grok Voice power live spoken **Talk**
  sessions, plus OpenAI transcription and spoken replies on web and iOS.
- **Today & Search:** **Today** gathers pending decisions, scheduled work, recent results, and
  generated files with cross-device **Mark caught up**. **Search & saved** runs SQLite FTS over
  transcripts, attachments, and routine previews.
- **Interactive replies:** Assistants can emit inline HTML views, checklists, itineraries, forms,
  T3 Code thread cards, and email drafts (revised drafts highlight added/removed words with
  **Hide changes**). Turn-produced files not shown as attachments appear as chips under the reply
  (up to four, then **+N more**).

### Notifications & multi-account browsers

Notifications route to the device in use: while a browser window is focused and touched in the
last five minutes, or the iOS app is open and touched in the last five minutes, only active
devices receive alerts; other iOS devices update their badge silently, and other browsers update
on next open. With no eligible active device, every device receives the alert; security alerts
always reach every device. See [Device activity](docs/native-api.md#device-activity).

Web Push switches an open window directly to the chat without reloading. Shared browser profiles
coordinate account switches with `agent-interface:auth-epoch` and Web Locks so switching accounts
unmounts prior state and clears cached rosters, themes, and badges across tabs and bfcache
restores.

## Run locally

Use Node 24.22+ (or 26.13+) and pnpm (pinned in `.node-version` and `packageManager`), or the Bun
in `.bun-version` for the production bundle.

```sh
pnpm install --frozen-lockfile
pnpm run setup
pnpm run build
pnpm start
```

- `pnpm run setup` writes a private `.env` with Google sign-in + `HOUSEHOLD_EMAILS` (or
  `LOCAL_DEV_AUTH=true` for loopback development) and checks harness availability.
- `pnpm run doctor` checks active configuration, database, and harness binaries.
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

Pass `--dry-run` to preview the commit and release name without touching the remote host. See
[docs/Hosting.md](docs/Hosting.md) for systemd setup, backups, environment variables, and
operations.

## WildBots for Mac

[`mac/`](mac/) holds WildBots for Mac, a menu bar app that lets personal assistants run commands,
read/write chosen folders, and take screenshots on your Mac over an outbound connection (no open
port). Enable on the server with `MAC_LINK_KEY`; see [docs/MacLink.md](docs/MacLink.md).

## Native iOS

The SwiftUI app lives in [`ios/`](ios/) and shares the same authenticated API, bot settings,
group chats, shared computer viewer, Siri/Shortcuts/Spotlight integration, Widgets, Share
Extension, and APNs/Live Activities. See [ios/README.md](ios/README.md),
[ios/Parity.md](ios/Parity.md), and [docs/native-api.md](docs/native-api.md).

- **Direct LAN & tailnet routes:** Set `DIRECT_ROUTES=lan`, `tailnet`, or `lan,tailnet` (with
  `DIRECT_PORT`, default `3443`) for direct pinned-certificate iOS connections while keeping
  sign-in on the HTTPS origin.
- **Update banner:** Set `IOS_APP_LATEST_BUILD` and `IOS_APP_UPDATE_URL` to notify iOS users of
  new TestFlight builds.

## Web UI architecture & offline cache

- **Shared controls:** `src/components/ui` (Tailwind 4 `tw:` prefix + shadcn tokens mapped to
  WildBots CSS variables; Base UI menus stay lazily loaded outside the initial bundle).
- **Drawn avatars:** 54 flat-silhouette shapes across Classic, Objects, Creatures, and Seasonal,
  shared across web and iOS ([docs/AvatarShapes.md](docs/AvatarShapes.md)).
- **Service worker & fast boot:** `public/boot.js` starts `/api/bootstrap` and applies the saved
  theme before app JS loads; `scripts/service-worker.js` caches the app shell, warms lazy chunks,
  serves retired assets from `dist/previous-release.json` across deploys, and offers **Refresh**
  when a new release installs.
- **Crash reports:** Web errors and iOS MetricKit crashes/hangs report to `POST /api/client-errors`.

## Validate

```sh
pnpm run verify:ci          # lint, format:check, typecheck, build, Vitest, and check:docs in parallel
pnpm run build:server:bun   # Bun server bundle
pnpm run smoke:bun          # Bun runtime smoke test
pnpm run test:e2e           # Playwright Chromium + WebKit smoke suite
.agents/tools/check-all     # Full local validation gate (handles WebKit container on Fedora)
```

- `pnpm run typecheck` uses pinned Oxc `tsrs --noEmit`.
- Vitest runs with `isolate: false` in shared workers. Replay file order with
  `pnpm test --sequence.shuffle.files --sequence.seed=731 --maxWorkers=1`.
- Direct-route tests listen on `127.0.0.2` (built-in on Linux; on macOS add
  `sudo ifconfig lo0 alias 127.0.0.2 up`).
- See [docs/Dependencies.md](docs/Dependencies.md) for runtime and tooling notes.
