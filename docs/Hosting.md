# Hosting

WildBots runs as one Bun server on a Linux host behind Caddy at
`https://agentui.wildflowersranch.com`. The server owns assistants, transcripts, memory,
routines, group rooms, and the SQLite database through its native harness runtime.

- DNS: Cloudflare, with a direct A record to the host.
- HTTPS: Caddy reverse proxy to the app on loopback.
- Sign-in: Google Identity Services checked against `HOUSEHOLD_EMAILS`. Production configuration
  refuses local development identities.

## Installation layout

Everything lives under `APP_BASE` (`/home/nicolas/.local/share/agent-interface` by default):

| Path                     | Contents                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `releases/<name>/`       | One directory per deployed commit, with its own build and `node_modules`.                  |
| `current`                | Symlink to the live release; deploys and rollbacks swap it atomically.                     |
| `shared/app.env`         | Private service environment (`APP_DATABASE`, `APP_BACKUP_DIR`, `MAC_LINK_KEY`, and so on). |
| `runtime/bun-vX.Y.Z/bun` | Pinned Bun binaries, one directory per version.                                            |
| `backups/`               | Online SQLite backups from `.agents/tools/backup-app.mjs`.                                 |
| `staging/`               | Mode `0700` upload directory for deploy archives, emptied on exit.                         |

The app listens on loopback and sends its own `Content-Security-Policy`, `Permissions-Policy`,
and HSTS headers. Caddy should pass them through rather than adding duplicate headers. Keep
secrets, household emails, host access details, backups, and rollback receipts out of release
artifacts.

See [Shared computer](SharedComputer.md) for desktop/browser and terminal supervision, and
[WildBots for Mac](MacLink.md#server-setup) for `MAC_LINK_KEY`.

## The pinned Bun

Production runs the Bun version pinned in [`.bun-version`](../.bun-version). CI,
`scripts/deploy.ts`, and `scripts/bun-service-check.mjs` all read that file. When bumping the
pin, also add the linux-x64 archive SHA-256 to `.github/bun-checksums.json`.

To install a new Bun version on the host:

1. Download the host-architecture archive from
   [Bun releases](https://github.com/oven-sh/bun/releases), verify its checksum, and place the
   binary at `APP_BASE/runtime/bun-vX.Y.Z/bun` (keep one directory per version).
2. Deploy. `scripts/deploy.ts` builds with `runtime/bun-v$(cat .bun-version)/bun`, stops before
   swapping if the binary is missing, and runs the service check before switching `current`.

Manual service check (refuses a mismatched Bun version or missing server bundle):

```sh
cd "$APP_BASE/current" &&
  node scripts/bun-service-check.mjs "$APP_BASE/runtime/bun-v$(cat .bun-version)/bun"
```

## Deploying

```sh
pnpm exec tsx scripts/deploy.ts --host HOST --ref COMMIT
```

`--dry-run` resolves the commit and prints the plan. The script archives the commit with
`git archive`, uploads it into `staging/` (`0700`), and runs under `flock` on
`APP_BASE/deploy.lock` so concurrent deploys exit 1 without changing anything. Each release
directory has a random suffix:

1. Unpack into `releases/<name>`, then run `pnpm install --frozen-lockfile`, `pnpm run build`, and
   `pnpm run build:server:bun`.
2. Run `scripts/bun-service-check.mjs`; failures abort and remove the new release before swapping.
3. Write `dist/previous-release.json` (see [Pages open across a deploy](#pages-open-across-a-deploy))
   and, unless `--skip-backup`, run a pre-deploy SQLite backup.
4. Swap `current` atomically and restart `agent-interface.service` (rolls back on failure).
5. Poll `/api/health/ready` for up to 30 seconds; roll back unless it reports `"ok":true`.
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
ExecStartPre=/bin/sh APP_BASE/current/scripts/bun-launch.sh check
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
| `WILDBOTS_VAULT_KEY`            | Stable random key for the SQLite mini-vault. Retain it for database restores.    |
| `OPENAI_API_KEY`, `XAI_API_KEY` | Direct voice and Live Talk (OpenAI or Grok), and image generation where wired.   |
| `APP_BACKUP_DIR`                | Directory written by the backup timer so readiness checks the newest backup.     |
| `MAC_LINK_KEY`                  | Enables Mac links; see [WildBots for Mac](MacLink.md#server-setup).              |

Install harness CLIs on the service `PATH`.

On `SIGINT`/`SIGTERM`, the listener stops accepting connections, drains active responses for 25
seconds (closing finished connections), then logs remaining connections and destroys stuck TCP
and WebSocket sockets before closing worker, runtime, and store hooks. A 30-second watchdog exits
with failure if cleanup hangs.

## Live Talk and voice

Live Talk calls OpenAI Realtime (`OPENAI_API_KEY`) or xAI Grok Voice (`XAI_API_KEY`) directly from
the server; voice transcription and spoken replies use `OPENAI_API_KEY`. Without a live-voice key,
capabilities report `Configure OPENAI_API_KEY or XAI_API_KEY for live voice.` (and direct OpenAI
voice endpoints report `Configure OPENAI_API_KEY to enable Live Talk and voice.`). The server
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

The app does not compress responses (`@fastify/compress` is not installed). Enable Caddy's
`encode` directive for production bundle compression and verify with
`curl -sI -H 'Accept-Encoding: gzip, br' https://APP_ORIGIN/assets/NAME.js`.
`src/server/event-stream.ts` sends `Content-Encoding: identity` on SSE streams so Caddy leaves
them uncompressed.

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
- Live `nft -j` rules match the expected uid, addresses, output hook, and reject verdicts.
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
- Root processes, other Unix accounts, or commands run through `sudo`.

Review non-service listeners after installing:
`sudo ss -ltnup | grep -v 'users:(("<service user>"'`.

## Google setup

Add the app's HTTPS origin to the Google web client's authorized JavaScript origins. Because the
app uses the Google Identity Services callback, no Google redirect URI is needed. The server
verifies Google ID tokens against `GOOGLE_CLIENT_ID` and enforces `HOUSEHOLD_EMAILS`; production
configuration refuses local development identities.

## Application backups

`.agents/tools/backup-app.mjs` takes an integrity-checked online SQLite backup (including WAL),
retains the latest 14 copies, and cleans temporary `.partial` (`-shm`/`-wal`) files and stale
partials older than an hour. Point `APP_BACKUP_DIR` at `APP_BASE/backups/` so readiness can see
them. Same-host backups protect against application mistakes, not host loss.

The database `metadata` table holds the file-link signing keys (`file_key_current`,
`file_key:<id>`), so restoring a backup keeps existing file links working; recreating an empty
database generates a new key and older links return 404.

## Logs and health

The server writes JSON lines to stdout (journald). Stream with
`journalctl -u <app service> -f -o cat`; filter warnings/errors with
`journalctl -u <app service> -o cat | jq -c 'select(.level >= 40)'`. `LOG_LEVEL` defaults to
`info`. Successful fast requests are not logged; requests returning 400+ or taking over 1 second
log method, route pattern (never raw URL/query), status, `durationMs`, and `reqId` with auth,
cookie, CSRF, and ticket values redacted.

Key log messages:

- `Request failed` / `Request failure repeated`: thrown 5xx (repeats summarized every 10 min).
- `Request answered with an error status`: 4xx/5xx responses (repeats summarized every 10 min by
  method, route, status).
- `Slow request`: >1 s responses (excludes SSE streams `/api/events`, `/api/bots/:id/events`, and
  WebSockets).
- `The event loop is stalling`: 10 s p99 delay >50 ms (logged at most once/min with `p99Ms`,
  `maxMs`).
- `failed` / `is still failing` / `recovered`: background worker and push delivery (10 min
  reminders).
- `Gave up delivering notifications` (after 12 attempts, ~1 h backoff; row stays `failed` with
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

Warning-only checks (never fail readiness):

- `push`: latest delivery failure is newer than latest success and <24 h old.
- `backup`: newest backup in `APP_BACKUP_DIR` is >36 h old or absent (`unconfigured` if unset).
- `disk`: <5 GB free on the `APP_DATABASE` filesystem.
- `terminal`: `COMPUTER_TERMINAL_ENABLED=true` and the terminal supervisor tmux socket is
  unreachable (`unconfigured` when disabled).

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
dynamic client registration, PKCE S256) with callback URL:

```text
${APP_ORIGIN}/integrations/mcp/callback
```

No extra Caddy rule is needed. Access and refresh tokens are encrypted in `bot_secrets` (`bot`,
`owner`, or `household` scope), redacted from transcripts, and refreshed automatically before
harness sessions.

### Per-owner & shared Unix user isolation (opt-in)

By default all native harness sessions run as the WildBots service user
(`WILDBOTS_USER_ISOLATION=false`, `WILDBOTS_SHARED_OS_USER` unset). To isolate shared assistants
or per-owner subscription logins under dedicated Unix accounts (such as `wildbots-shared`):

1. **Create the unprivileged account** with its own home directory and no password:

   ```sh
   sudo useradd --create-home --shell /bin/bash --comment "WildBots shared assistants" wildbots-shared
   sudo chmod 700 /home/wildbots-shared
   ```

2. **Expose harness CLIs** (`agy`, `codex`, `claude`, `pi`, `grok`) in `/usr/local/bin` or
   `/home/wildbots-shared/.local/bin` (`PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin`).

3. **Grant narrow passwordless `sudo`** so only the service user (`wildbots`) can invoke
   `process.execPath` (the pinned Bun binary `APP_BASE/runtime/bun-vX.Y.Z/bun` in production, or
   Node in dev; see `src/server/harness/process-spawn.ts`) as `wildbots-shared` and any per-owner
   Unix accounts, preserving only explicit session variables:

   ```sudoers
   # /etc/sudoers.d/wildbots-harness
   Defaults:wildbots !requiretty
   wildbots ALL=(wildbots-shared) NOPASSWD: SETENV: APP_BASE/runtime/bun-vX.Y.Z/bun
   ```

   Install `setfacl` (`acl` package) so `HarnessRuntime.cwdFor()` grants per-workspace `--x`
   traversal and `rwx` workspace ACLs exclusively to each bot's `ownerOsUser`.

4. **Configure credentials:**
   - **API keys:** passed per session via `spawnHarnessProcess` (non-reserved env) with no files
     in the child home directory.
   - **Subscription logins** (Antigravity, Codex, Claude): sign in once as that user
     (`sudo -iu wildbots-shared agy auth login` or `codex login`) and register with
     `os_user = 'wildbots-shared'`. The Antigravity driver sets a loopback `SSH_CONNECTION` so
     `agy` stores tokens in `/home/wildbots-shared/.gemini` instead of gnome-keyring and writes
     `acp.log` inside the bot's ACL-scoped workspace.
   - **WildBots MCP:** listens on `127.0.0.1` with per-session bearer tokens, requiring no socket
     permissions across users.

5. **Extend the metadata egress floor:** `.agents/tools/metadata-egress-floor.mjs` covers a
   single `--user`/`--uid` today, so add matching nftables rules for `wildbots-shared` and every
   per-owner Unix account to block `169.254.169.254` and `fe80::a9fe:a9fe`.

6. **Enable in `shared/app.env`** and restart:

   ```sh
   WILDBOTS_USER_ISOLATION=true
   WILDBOTS_SHARED_OS_USER=wildbots-shared
   ```

## Native distribution

iOS clients connect to the same HTTPS origin. Apple signing, APNs credentials, and physical
device notification setup are separate from web hosting; the server reports push availability so
the app can explain missing setup.
