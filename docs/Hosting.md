# Hosting

WildBots runs as one Bun server on a Linux host behind Caddy at
`https://agentui.wildflowersranch.com`. The server owns assistants, transcripts, memory,
routines, group rooms, and the SQLite database through its native harness runtime.

DNS is Cloudflare with a direct A record. Caddy terminates HTTPS and proxies to the app on loopback.

## Installation layout

Everything lives under `APP_BASE` (`/home/nicolas/.local/share/agent-interface` by default):

| Path                     | Contents                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `releases/<name>/`       | One directory per deployed commit, with its own build and `node_modules`.                  |
| `current`                | Symlink to the live release; deploys and rollbacks swap it atomically.                     |
| `shared/app.env`         | Private service environment (`APP_DATABASE`, `APP_BACKUP_DIR`, `MAC_LINK_KEY`, and so on). |
| `runtime/bun-vX.Y.Z/bun` | Pinned Bun binaries, one directory per version.                                            |
| `backups/`               | Daily, weekly and pre-deploy database copies; see [Backups](Backups.md).                   |
| `staging/`               | Mode `0700` upload directory for deploy archives, emptied on exit.                         |

The app listens on loopback and sends its own `Content-Security-Policy`, `Permissions-Policy`,
and HSTS headers. Caddy should pass them through rather than adding duplicate headers. Keep
secrets, household emails, host access details, backups, and rollback receipts out of release
artifacts.

See [Shared computer](SharedComputer.md) for desktop/browser and terminal supervision, and
[WildBots for Mac](MacLink.md#server-setup) for `MAC_LINK_KEY`.

## The pinned Bun

Production runs the Bun version pinned in [`.bun-version`](../.bun-version). A new pin needs
per-platform SHA-256s in `.github/bun-checksums.json`.

To install a new Bun version on the host:

1. Download the host-architecture archive from
   [Bun releases](https://github.com/oven-sh/bun/releases), verify its checksum, and place the
   binary at `APP_BASE/runtime/bun-vX.Y.Z/bun` (keep one directory per version).
2. With [separate assistant accounts](#separate-assistant-accounts), run the isolation tool's
   `apply` now.
3. Deploy. `scripts/deploy.ts` builds with `runtime/bun-v$(cat .bun-version)/bun`, stops before
   swapping if the binary is missing, and runs the service check before switching `current`.

Manual service check (refuses a mismatched Bun version or missing server bundle):

```sh
cd "$APP_BASE/current" &&
  node scripts/bun-service-check.mjs "$APP_BASE/runtime/bun-v$(cat .bun-version)/bun"
```

## Deploying

```sh
pnpm run deploy --host HOST --ref COMMIT
```

Unless `--allow-unmerged` is passed, the script fetches `origin main` and requires the commit to be
on `origin/main`. `--ref main` resolves `origin/main`; older commits require `--allow-older`.
Deploys also need a passing `Required checks` run, or `--allow-unchecked`. `--dry-run` prints the
plan and findings without touching the host. The restart interrupts replies in progress;
the script warns; `--wait-for-replies SECONDS` checks before and after backup within that deadline
(best effort, since work can start before restart). The script archives the commit with
`git archive`, uploads it into `staging/` (`0700`), and runs under `flock` on
`APP_BASE/deploy.lock` so concurrent deploys exit 1 without changing anything. Each release
directory has a random suffix:

1. Unpack into `releases/<name>`, then run `pnpm install --frozen-lockfile`, `pnpm run build`, and
   `pnpm run build:server:bun`.
2. Run `scripts/bun-service-check.mjs`; failures abort and remove the new release before swapping.
3. Write `dist/previous-release.json` (see [Pages open across a deploy](#pages-open-across-a-deploy))
   and, unless `--skip-backup`, file a database copy in the `predeploy/` backup set.
4. Swap `current` atomically and restart `agent-interface.service`.
5. Poll `/api/health/ready` for up to 30 seconds. Ending before `"ok":true`, even by signal or
   lost SSH, rolls back.
6. Prune old releases, always keeping the live release, the previous release, and the newest
   `--keep-releases` (minimum 2).

Exit codes: `0` deployed; `1` failed before swap or rolled back to a healthy release; `2` failed
and rollback did not recover (check `journalctl` first). The staged archive is always removed on
exit.

## The systemd service

[`scripts/bun-launch.sh`](../scripts/bun-launch.sh) reads the live release's `.bun-version` and
runs `APP_BASE/runtime/bun-vX.Y.Z/bun`, so deploys and rollbacks switch Bun versions
automatically. Drop-in at `~/.config/systemd/user/agent-interface.service.d/30-bun.conf`
(replace `APP_BASE` with the absolute path):

```ini
[Service]
WorkingDirectory=APP_BASE/current
EnvironmentFile=APP_BASE/shared/app.env
ExecStartPre=/bin/sh scripts/bun-launch.sh check
ExecStart=
ExecStart=/bin/sh scripts/bun-launch.sh run
```

When `COMPUTER_TERMINAL_ENABLED=true`, run the separate persistent tmux supervisor unit
(`~/.config/systemd/user/agent-interface-terminal.service`) through the same launcher so it uses
the live release's pinned Bun and `dist/server/terminal-host.js` while keeping member shells alive
across app restarts and deploys. Match `--socket` to `COMPUTER_STATE_DIR` (`tmux.sock`) and `--cwd`
to `COMPUTER_TERMINAL_CWD`, and include `node` on `Environment=PATH=` so `ExecStartPre` can run the
service check:

```ini
[Service]
WorkingDirectory=APP_BASE/shared/computer/workspace
ExecStartPre=/bin/sh APP_BASE/current/scripts/bun-launch.sh check-terminal
ExecStart=/bin/sh APP_BASE/current/scripts/bun-launch.sh terminal --serve --socket APP_BASE/shared/computer/terminal/tmux.sock --cwd APP_BASE/shared/computer/workspace
```

`--no-env-file` disables Bun's automatic `.env` loading so systemd supplies `shared/app.env`
(keep release-local `.env` files out of `WorkingDirectory`, since the app still reads `.env`
explicitly). `--no-install` disables Bun's automatic package installation. Keep each pinned Bun
installed while any rollback target release still pins it. See
[Bun environment variables](https://bun.com/docs/runtime/environment-variables).

Core `shared/app.env` settings:

| Setting                         | Purpose                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------- |
| `APP_ORIGIN`, `APP_DATABASE`    | Public HTTPS origin and SQLite database path.                                    |
| `GOOGLE_CLIENT_ID`              | Google web client ID, paired with `HOUSEHOLD_EMAILS` allowlist.                  |
| `WILDBOTS_WORKSPACE_ROOT`       | Optional absolute workspace root (defaults to `harness/` beside `APP_DATABASE`). |
| `WILDBOTS_MAX_SCHEDULED_RUNS`   | Concurrent scheduled runs (default 2). Manual runs are independent.              |
| `WILDBOTS_VAULT_KEY`            | Stable random key for the SQLite mini-vault. Retain it for database restores.    |
| `OPENAI_API_KEY`, `XAI_API_KEY` | Direct voice and Live Talk (OpenAI or Grok), and image generation where wired.   |
| `APP_BACKUP_DIR`                | Directory written by the backup timer so readiness checks the newest backup.     |
| `MAC_LINK_KEY`                  | Enables Mac links; see [WildBots for Mac](MacLink.md#server-setup).              |

## Model accounts

Install CLIs on the service `PATH` or [system-wide](#separate-assistant-accounts).
OpenCode requires [`@opencode/cli` v2](https://opencode.ai/docs/). Select
OpenRouter under OpenCode. Admins can review and update eligible CLIs from Home.

On `SIGINT`/`SIGTERM`, the listener stops accepting connections and drains responses for 25
seconds. It closes finished connections, logs and destroys stuck TCP and WebSocket connections,
then closes worker, runtime and store hooks. A 30-second watchdog fails hung cleanup.

## Live Talk and voice

Live Talk calls OpenAI Realtime (`OPENAI_API_KEY`) or xAI Grok Voice (`XAI_API_KEY`) directly from
the server; voice transcription and spoken replies use `OPENAI_API_KEY`. Without a key the app
names the missing variable. The server
mints a short-lived realtime client secret, and the browser sends its WebRTC offer to
`https://api.openai.com` or opens a WebSocket to `wss://api.x.ai` (both allowed in `connect-src`
CSP; Caddy needs no change). A rejected key returns 502 naming the variable without logging or
returning secrets or upstream bodies.

## Pages open across a deploy

Open pages keep requesting hashed `/assets/<name>-<8 chars>.<ext>` files from the release they
loaded. Before swapping `current`, `scripts/deploy.ts` writes `dist/previous-release.json`
(`{"assets": "<previous release>/dist/client/assets"}`) into the incoming release. At startup,
the server reads that file beside its `dist/client` and serves missing hashed assets from that
directory with `immutable` cache headers (regular files directly inside that directory only;
symlinks resolving outside are refused; everything else gets an uncached 404). Missing, pruned,
or malformed files simply disable grace (malformed files log a warning).

The build writes `.br` and `.gz` variants beside client bundles over 1 KB (`scripts/build-worker.ts`),
served via `@fastify/static` `preCompressed: true`; the app gzips API replies. Caddy passes through
encoded responses. Verify with `curl -sI -H 'Accept-Encoding: gzip, br' https://APP_ORIGIN/assets/NAME.js`.
SSE sends `Content-Encoding: identity`.

## Metadata egress floor

On OpenStack hosts, `169.254.169.254` and IPv6 link-local `fe80::a9fe:a9fe` expose cloud-init
user data to any local process. Because URL checks cannot see `curl`, Python, or runtime-built
URLs, `.agents/tools/metadata-egress-floor.mjs` blocks the service account at the network layer
with a dedicated nftables table, `inet agent_interface_metadata` (output hook rejecting TCP with
reset and other protocols with `icmpx admin-prohibited` for those two addresses only, leaving the
rest of `169.254.0.0/16`, root/cloud-init, and ufw's rules untouched).

`install` sets up:

- Root-owned rules at `/etc/nftables.d/agent-interface-metadata.nft`.
- An exact marked include at the end of `/etc/nftables.conf` when present (backing up the
  original once to `/etc/nftables.conf.agent-interface.bak` and validating with `nft -c`; refuses
  to edit if markers are damaged).
- A drop-in at `/etc/systemd/system/nftables.service.d/agent-interface-metadata-floor.conf`
  replacing `ExecStop=` with `nft -f /etc/agent-interface/nftables-stop.nft` (flush + floor
  include in one atomic transaction, kept outside `/etc/nftables.d`).
- Root oneshot `agent-interface-metadata-floor.service` (`RefuseManualStop=yes`, runs after
  `nftables.service` and `ufw.service`; reapply via `systemctl reload`).
- A fail-closed drop-in on `user@UID.service` requiring `agent-interface-metadata-floor.service`.
- A read-only sudo rule allowing the service account only
  `nft -j list table inet agent_interface_metadata`.

**Fail-closed recovery:** If the floor fails at boot, `user@UID.service` will not start, keeping
the app and shared browser down. Inspect with
`sudo journalctl -b -u agent-interface-metadata-floor`, fix the cause, then run
`sudo systemctl start agent-interface-metadata-floor.service user@UID.service`. Keep the
provider's console as fallback. In an emergency, run
`sudo node ~/metadata-egress-floor.mjs remove`, or delete
`/etc/systemd/system/user@UID.service.d/agent-interface-metadata-floor.conf` and run
`systemctl daemon-reload` to start services without the floor.

Install and verify before the first deploy:

```sh
git show origin/main:.agents/tools/metadata-egress-floor.mjs | ssh <host> 'umask 077 && cat > ~/metadata-egress-floor.mjs'
ssh -t <host> 'sudo systemctl is-enabled nftables.service ufw.service; sudo nft list ruleset > ~/nft-before.txt'
ssh -t <host> 'sudo node ~/metadata-egress-floor.mjs install --user <service user>'
ssh -t <host> 'sudo node ~/metadata-egress-floor.mjs check --user <service user>'
```

`install` is idempotent, validates with `nft -c` and `visudo -c`, refuses uid `0`, and never
restarts units. `check` reports `mode.persistence` (`nftables.conf include and boot unit` or
`boot unit only`), warns if the service account has passwordless `sudo`, and exits 1 unless:

- Installed files are current, `nftables.conf` includes the floor last (if present or
  `nftables.service` is enabled), the boot unit is enabled/active, and `user@UID.service`
  requires it.
- Live `nft -j` rules match the expected uids, addresses, output hook, and reject verdicts. The
  uids include `/etc/subuid` ranges, so run `install` again after that file changes.
- As the service user, `169.254.169.254:80` and `fe80::a9fe:a9fe` (on every link-local IPv6
  interface with a route) fail within 1 second with `ECONNREFUSED`, `EACCES`, `EPERM`, or
  `EHOSTUNREACH` (timeouts, slow errors, or `EMFILE` fail as inconclusive).
- DNS resolves and `github.com:443` connects (`--egress HOST:PORT` overrides the target).

`remove` strips all `user@*.service.d` drop-ins by name, then the include, table, and tool files
without stopping any unit.

Confirm the ruleset diff and fast refusal (curl exit 7):

```sh
ssh -t <host> 'sudo nft list ruleset | diff ~/nft-before.txt -'
ssh <host> 'curl -sS -m 5 http://169.254.169.254/; echo "exit $?"'
```

Readiness reports `metadataFloor` as `fail` (503) unless every metadata attempt is explicitly
refused, so deploys automatically roll back if the floor is missing.

### Limits

Because the floor matches `meta skuid` on the host output hook, it does not cover:

- Relays running as root or another account that accept connections from the service account
  (such as an open loopback forward proxy). Caddy runs as a reverse proxy to fixed upstreams.
- Containers with their own network namespace (forward hook).
- Root processes, commands run through `sudo`, or other Unix accounts outside the
  `wildbots-agents` group (see [separate assistant accounts](#separate-assistant-accounts)).

Review non-service listeners after installing:
`sudo ss -ltnup | grep -v 'users:(("<service user>"'`.

## Browser sandbox

The shared browser (`COMPUTER_DESKTOP_ENABLED=true`) needs TigerVNC 1.12 or newer, and Chrome runs
inside its sandbox. Ubuntu 23.10 and newer block the user namespaces the sandbox needs unless an
AppArmor profile names the browser. The Google Chrome package ships one. An unpacked browser, such as
Playwright's, needs its own:

```sh
sudo node .agents/tools/chrome-sandbox-profile.mjs install --binary /path/to/chrome-linux64/chrome
sudo node .agents/tools/chrome-sandbox-profile.mjs check --binary /path/to/chrome-linux64/chrome --user SERVICE_USER
```

Pass the browser binary that `COMPUTER_CHROME_BIN` names, not a launcher script, and run `install`
again after a browser update changes its path. Whoever can replace that file gets the same
permission, so a root-owned install is safer. `remove` undoes it.

While the sandbox is blocked the browser stays off, the Computer panel says so, and readiness reports
`browserSandbox`. `COMPUTER_CHROME_SANDBOX=false` runs it unsandboxed instead, reported as degraded:
a page that exploits the browser then acts as the service account.

## Google setup

Add the app's HTTPS origin to the Google web client's authorized JavaScript origins. Because the
app uses the Google Identity Services callback, no Google redirect URI is needed. The server
verifies ID tokens against `GOOGLE_CLIENT_ID` and checks a verified email against `HOUSEHOLD_EMAILS` on
every request. Production refuses to start without HTTPS, Google sign-in and that list, and refuses
local development identities. A public listener or origin counts as production even with
`NODE_ENV=development`.
[Connect Google](Integrations.md#google-calendar-and-gmail) uses a separate client, entered in the
app.

## Logs and health

The server writes JSON lines to stdout (journald). Stream with
`journalctl --user -u agent-interface.service -f -o cat`; filter warnings and errors, skipping
lines that are not JSON, with
`journalctl --user -u agent-interface.service -o cat | jq -Rc 'fromjson? | select(.level? >= 40)'`.
`LOG_LEVEL` defaults to `info`. Successful fast requests are not logged; requests returning 400+ or taking over 1 second
log method, route pattern (never raw URL/query), status, `durationMs`, and `reqId` with auth,
cookie, CSRF, and ticket values redacted.

Key log messages:

- `Request failed` / `Request failure repeated`: thrown 5xx (repeats summarized every 10 min).
- `Turn failed`: one per failed reply, with `botId`, `runId`, `driver`, `model`, `stage` and the
  redacted provider `reason`. A failed reply shows its `reference`:
  `journalctl --user -u agent-interface.service -o cat | grep <reference>`.
- `Request answered with an error status`: 4xx/5xx responses (repeats summarized every 10 min by
  method, route, status).
- `Slow request`: >1 s responses (excludes SSE streams `/api/events`, `/api/bots/:id/events`, and
  WebSockets).
- `The event loop is stalling`: 10 s p99 delay >50 ms (logged at most once/min with `p99Ms`,
  `maxMs`).
- `failed` / `is still failing` / `recovered`: background worker and push delivery (10 min
  reminders).
- `Gave up delivering notifications` (after 12 actual attempts per endpoint, ~1 h backoff; row stays `failed` with
  `last_error`), `Could not deliver a notification` (retries without blocking queued items),
  `Expired notifications` (>24 h pending marked `expired` matching Web Push TTL).
- `Readiness check degraded` / `alerting administrators` / `recovered`.

`/api/health` is liveness-only and always returns `{"ok":true}` while running.

`/api/health/ready` returns 200 `{"ok":true}` or 503 `{"ok":false}`. Failing checks:

- `database`: `SELECT 1` fails.
- `worker`: no successful background pass for 2 minutes (after 2-minute startup grace).
- `metadataFloor`: production probe to `169.254.169.254:80` and `fe80::a9fe:a9fe` on each
  link-local IPv6 interface; requires refusal (`ECONNREFUSED`, `EACCES`, `EPERM`, `EHOSTUNREACH`)
  within 1 s (link-local interfaces with no route pass). Cached 50 s; dev/test report
  `unconfigured`.
- `isolation`: [separate assistant accounts](#separate-assistant-accounts) are on but broken.

Warning-only checks (never fail readiness):

- `scheduler`, `discovery`: no successful poll in two minutes when enabled.
- `receipts`: a message has waited ten minutes for confirmation of admission.
- `apns`, `webPush`: that channel's latest delivery failure is newer than its latest success and
  <24 h old.
- `backup`: newest daily backup in `APP_BACKUP_DIR` is >36 h old or absent (`unconfigured` if
  unset).
- `offhostBackup`: the last off-host copy is >36 h old, absent, or left out files (`unconfigured`
  unless `OFFHOST_BACKUP_DESTINATION` is set).
- `disk`: <5 GiB free on the `APP_DATABASE` filesystem.
- `terminal`: `COMPUTER_TERMINAL_ENABLED=true` and the terminal supervisor tmux socket is
  unreachable (`unconfigured` when disabled).
- `browserSandbox`: the shared browser cannot start [sandboxed](#browser-sandbox) (`fail`), or the
  sandbox is turned off (`warn`). Cached 5 min; checked only in production.

Proxied requests through Caddy see only `ok`. Direct loopback requests without forwarding headers
include check details and `eventLoopP99Ms`:

```sh
curl -s http://127.0.0.1:<port>/api/health/ready
```

Readiness runs every minute. After 10 minutes in `warn` or `fail`, the server sends a push alert
to signed-in `INTEGRATION_ADMINS` and `COMPUTER_TERMINAL_ADMINS` and another when cleared (a push
outage is visible only in logs and loopback readiness).

## Native runtime isolation & optional integrations

### Read-only Headnet Vault adapter (opt-in)

`SecretRepository` stores secrets locally in SQLite (`bot_secrets`, AES-256-GCM under
`WILDBOTS_VAULT_KEY`). Opt in to read-only Headnet Vault lookup in `shared/app.env`:

| Setting                          | Purpose                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `HEADNET_VAULT_ENABLED=true`     | Enables read-only `HeadnetVaultClient` (fails closed when unset or `false`).   |
| `HEADNET_VAULT_URL`              | Headnet Vault base URL (`https://...` or loopback `http://127.0.0.1:...`).     |
| `HEADNET_VAULT_PASSWORD_FILE`    | Absolute path to a `0600` master password file (HTTP mode).                    |
| `HEADNET_VAULT_PASSWORD_COMMAND` | Command printing the master password to stdout (alternative to password file). |
| `HEADNET_VAULT_BIN`              | Optional `hv` / `headnet-vault` CLI path for CLI mode instead of HTTP.         |
| `HEADNET_VAULT_PREFIX`           | Project prefix (default `wildbots`).                                           |

Scopes map deterministically: `household` -> `<prefix>-household`, `owner` ->
`<prefix>-owner-<ownerId>`, `bot` -> `<prefix>-bot-<botId>`. Resolved values are tracked per bot
and redacted by `redactForBot()` before transcripts or tool output are persisted or streamed.

### Native MCP OAuth 2.0 callback

Custom HTTP MCP servers using **Sign in with browser** use standard MCP OAuth 2.0
(`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, RFC 7591
dynamic client registration or a [client created in advance](Integrations.md#remote-mcp-presets),
PKCE S256) with callback URL:

```text
${APP_ORIGIN}/integrations/mcp/callback
```

No extra Caddy rule is needed. Access and refresh tokens are encrypted in `bot_secrets` (`bot`,
`owner`, or `household` scope), redacted from transcripts, and refreshed automatically before
harness sessions.

### Separate assistant accounts

With more than one household member, run assistants under separate Unix accounts: one for shared
assistants and one per member. Otherwise any member's assistant can open another member's files
and the app's database. The `isolation` readiness check reports:

| Status | Meaning                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------ |
| `ok`   | Accounts work, or there is one household member.                                                 |
| `warn` | Off with more than one member, or an assistant saved under a privileged account. Degraded.       |
| `fail` | On but broken: a missing account, sudo rule or `acl`, or a readable database. Deploys roll back. |

On, but with an assistant that would still run as the app's account, or a configured account that
is root, a system account or in a group such as `sudo` or `docker`, stops the server at startup,
and the log names what is wrong.

[`user-isolation.mjs`](../.agents/tools/user-isolation.mjs) sets up Ubuntu 24.04, including the
[metadata egress floor](#metadata-egress-floor) for every account. `plan` changes nothing, `apply`
is safe to repeat, and `check` tries each account.

1. Deploy first. Nothing changes until `app.env` names the accounts.
2. Install Node 24 or newer and the CLIs system-wide, since the accounts cannot reach the service
   user's home or `APP_BASE/runtime`. Ubuntu's `nodejs` package is too old.

   ```sh
   sudo npm install -g --allow-scripts=@anthropic-ai/claude-code \
     @anthropic-ai/claude-code @openai/codex @earendil-works/pi-coding-agent
   ```

   Claude does not start without its install script, which npm 12 blocks. Put the Antigravity
   `agy` binary in `/usr/local/bin`. The in-app CLI updater does not update these copies; rerun
   the command above.

3. As the service user, copy the tools somewhere only root can change, then set up:

   ```sh
   APP_BASE=$HOME/.local/share/agent-interface
   sudo install -D -m 644 -t /usr/local/lib/agent-interface \
     $APP_BASE/current/.agents/tools/user-isolation.mjs \
     $APP_BASE/current/.agents/tools/assistant-account.ts \
     $APP_BASE/current/.agents/tools/metadata-egress-floor.mjs
   ISOLATE() {
     sudo node /usr/local/lib/agent-interface/user-isolation.mjs "$1" \
       --service "$USER" --app-base "$APP_BASE" \
       --member FIRST_EMAIL=wb-first --member SECOND_EMAIL=wb-second
   }
   ISOLATE plan
   ISOLATE apply
   ISOLATE check
   ```

   Give every member a `--member`. Fix anything `check` lists under `problems` before going on.

   `apply` copies each assistant's earlier files once, to the account it runs as now. If it is
   interrupted, or `check` says files are not all copied, stop the app and run it again. It only
   adds what is missing and never replaces a file already in the assistant's folder.

4. Add the two lines `plan` printed to `shared/app.env`, restart, and verify:

   ```sh
   # WILDBOTS_SHARED_OS_USER=wildbots-shared
   # WILDBOTS_MEMBER_OS_USERS=FIRST_EMAIL=wb-first,SECOND_EMAIL=wb-second
   systemctl --user restart agent-interface.service
   curl -s http://127.0.0.1:3000/api/health/ready   # "isolation":{"status":"ok",...}
   ISOLATE check
   ```

5. Sign in again. Stored and environment API keys keep working. CLI sign-ins held by the server do
   not move, because a copied refresh token goes stale once either side renews it. In
   Settings > Model accounts, each person signs in for their own assistants, and an administrator
   signs in for the shared ones. Grok uses a device code.

A new member needs `apply` with their `--member`, then the new `app.env` entry and a restart.

**New Bun version:** place the binary under `runtime/`, run `ISOLATE apply`, then deploy. The sudo
rule keeps the old paths too, so the live release and rollbacks keep working. The deploy stops
before swapping if an account may not run the incoming Bun.

**Back out:** remove the two lines (and `WILDBOTS_USER_ISOLATION` if set), restart, then
`ISOLATE remove`. It removes the sudo rule, access rules and group membership and restores file
modes. Accounts, their homes and the copied workspaces stay, and a later `apply` does not copy again. The old server sign-ins work again.
Files made while isolation was on are in `workspaces/<assistant>/owner-<account>/`; copy the ones
to keep into `server/` beside it with `cp -a -u`.

## Push notifications

Web Push needs the three `VAPID_*` settings together. Create the keys once with
`pnpm exec web-push generate-vapid-keys`; changing them ends every browser subscription.
`VAPID_SUBJECT` is a `mailto:` or HTTPS address. APNs settings are in
[Device activity](native-api.md#device-activity).
