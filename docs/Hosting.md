# Hosting

WildBots runs as one Bun server on a Linux host behind Caddy, at
`https://agentui.wildflowersranch.com`. The server owns assistants, transcripts, memory,
routines, group rooms and the SQLite database. Assistants run through its native harness
runtime. Nothing else, such as a separate agent gateway or a Python add-on, is part of a
deployment.

- DNS: Cloudflare, with a direct A record to the host.
- HTTPS: the host's Caddy reverse proxy to the app on loopback.
- Sign-in: Google Identity Services, checked against the household allowlist. Local
  development identities are refused by production configuration.

## Installation layout

Everything lives under one application directory, `APP_BASE`
(`/home/nicolas/.local/share/agent-interface` by default):

| Path                     | Contents                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `releases/<name>/`       | One directory per deployed commit, with its own build and `node_modules`.                  |
| `current`                | Symbolic link to the live release. A deploy and a rollback move it atomically.             |
| `shared/app.env`         | Private service environment (`APP_DATABASE`, `APP_BACKUP_DIR`, `MAC_LINK_KEY`, and so on). |
| `runtime/bun-vX.Y.Z/bun` | The pinned Bun, one directory per version.                                                 |
| `backups/`               | Online SQLite backups from `.agents/tools/backup-app.mjs`.                                 |
| `staging/`               | Mode 0700 folder where a deploy uploads its archive. Emptied when the deploy ends.         |

The app listens on loopback behind Caddy and sends its own Content-Security-Policy,
Permissions-Policy and HSTS headers. Caddy should pass them through rather than add its
own, because browsers enforce every policy they receive. Secrets, household email
addresses, host access details, backups and rollback receipts belong in private operating
notes, not in release artifacts.

The shared desktop/browser and the administrators' VPS terminal are documented in
[Shared computer](SharedComputer.md). Their supervisor is independent of chat sessions;
its browser data stays in the private shared resource directory.

Mac links are off until `shared/app.env` has `MAC_LINK_KEY`. See
[WildBots for Mac](MacLink.md#server-setup).

## The pinned Bun

Production runs the Bun version in [`.bun-version`](../.bun-version) at the repository
root. CI, `scripts/deploy.ts` and `scripts/bun-service-check.mjs` all read that file, so
bumping the pin is one edit. A bump also needs the archive checksum for that version in
`.github/bun-checksums.json`, which `tests/workflows.test.ts` enforces. Mentions of a Bun
version elsewhere in the documentation describe what was tested then, not the pin.

To install a new Bun on the host:

1. Download the official host-architecture archive from the
   [Bun releases](https://github.com/oven-sh/bun/releases) page, check it against the
   release's checksum, and put its `bun` binary at `APP_BASE/runtime/bun-vX.Y.Z/bun`.
   Keep each version in its own directory.
2. Deploy. The deploy script builds with `runtime/bun-v$(cat .bun-version)/bun` and stops,
   before anything is swapped, when that binary is missing. It then runs the launcher's
   service check, the one systemd runs, before the release goes live.

The service check refuses a Bun whose version is not the pin and a release without its
server bundle:

```sh
cd "$APP_BASE/current" &&
  node scripts/bun-service-check.mjs "$APP_BASE/runtime/bun-v$(cat .bun-version)/bun"
```

## Deploying

From a checkout with the commit to ship:

```sh
pnpm exec tsx scripts/deploy.ts --host HOST --ref COMMIT
```

`--dry-run` resolves the commit and prints the plan. The script archives the commit with
`git archive`, uploads it into the host's 0700 `staging/` folder, and runs one
`set -euo pipefail` script there under `flock` on `APP_BASE/deploy.lock`, so a second deploy
started meanwhile changes nothing and exits 1. Each release name carries a random suffix, so
two deploys of one commit never share a directory:

1. Unpack into `releases/<name>`, then `pnpm install --frozen-lockfile`, `pnpm run build`
   and `pnpm run build:server:bun`.
2. Run `scripts/bun-service-check.mjs`, the same check systemd runs before start. A failure
   here stops the deploy before anything is swapped and removes the new release.
3. Write `dist/previous-release.json` (see [Pages open across a deploy](#pages-open-across-a-deploy))
   and, unless `--skip-backup`, take a pre-deploy backup with the live release's tool.
4. Swap `current` atomically and restart `agent-interface.service`. A failed restart rolls
   back.
5. Poll `/api/health/ready` for up to 30 seconds. If it never reports `"ok":true`, roll
   back.
6. Prune old releases, always keeping the live one, the previous one and the newest
   `--keep-releases` (at least 2).

A rollback repoints `current` at the previous release, restarts the service and checks
health again. The script's exit status says what happened: 0 deployed, 1 failed and rolled
back to a release that is healthy again (or failed before the swap), 2 failed and the
rolled back release did not pass its health check or its restart failed, so the service
may be down. Check `journalctl` first when the status is 2. The staged archive is removed
when the script exits, whatever the outcome.

## The systemd service

The unit runs the Bun that the live release pins, against its built bundle, through
[`scripts/bun-launch.sh`](../scripts/bun-launch.sh). The launcher reads the release's own
`.bun-version` and runs `APP_BASE/runtime/bun-vX.Y.Z/bun`, so moving `current` (a deploy or a
rollback) also moves the service to that release's Bun. A drop-in at
`~/.config/systemd/user/agent-interface.service.d/30-bun.conf`, with `APP_BASE` replaced by the
absolute application directory:

```ini
[Service]
WorkingDirectory=APP_BASE/current
EnvironmentFile=APP_BASE/shared/app.env
ExecStartPre=/bin/sh scripts/bun-launch.sh check
ExecStart=
ExecStart=/bin/sh scripts/bun-launch.sh run
```

`--no-env-file` disables Bun's automatic dotenv loading, including `.env.local`. systemd
supplies production settings from `shared/app.env`. Keep a release-local `.env` out of the
working directory because the app still reads that filename explicitly. `--no-install`
disables Bun's automatic dependency installation. Keep each pinned Bun installed while a
release that pins it may still be rolled back to. A host whose drop-in still names a Bun
path directly should switch to the launcher only once both the live and the previous
release carry `scripts/bun-launch.sh`, then run `systemctl --user daemon-reload`.
[Bun environment variables](https://bun.com/docs/runtime/environment-variables)

Put the runtime settings in `shared/app.env`:

| Setting                         | Purpose                                                                                             |
| ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `APP_ORIGIN`, `APP_DATABASE`    | The public HTTPS origin and the SQLite database path.                                               |
| `GOOGLE_CLIENT_ID`              | The Google web client, with `HOUSEHOLD_EMAILS` as the allowlist.                                    |
| `WILDBOTS_WORKSPACE_ROOT`       | Optional absolute workspace path. The default is `workspaces/` beside `APP_DATABASE`.               |
| `WILDBOTS_VAULT_KEY`            | Stable, randomly generated key material for the SQLite mini-vault. Retain it for database restores. |
| `OPENAI_API_KEY`, `XAI_API_KEY` | Direct voice and Live Talk (OpenAI or Grok), and image generation where wired.                      |
| `APP_BACKUP_DIR`                | The directory the backup timer writes, so readiness can see the newest copy.                        |
| `MAC_LINK_KEY`                  | Turns on Mac links; see [WildBots for Mac](MacLink.md#server-setup).                                |

Install the chosen harness CLIs on the service's `PATH`. The mini-vault can also read
scoped values through the optional Headnet Vault adapter described below.

On `SIGINT` or `SIGTERM`, the primary listener stops accepting connections and gives active
responses 25 seconds to finish. Responses that finish during shutdown close their
connections instead of keeping them reusable. After the grace period, the server logs the
remaining connection count and destroys those sockets, including silent TCP peers and
WebSockets that did not complete their close handshake. The worker, runtime and store then
close through the normal cleanup hooks. A separate 30-second process watchdog still exits
with failure if shutdown or cleanup remains stuck.

## Live Talk and voice

Live Talk and spoken replies call OpenAI (or xAI for Grok voices) directly from the server
with `OPENAI_API_KEY` (or `XAI_API_KEY`). Without a key the app shows
"Configure OPENAI_API_KEY to enable Live Talk and voice." in place of Talk. The server mints
a short-lived realtime client secret and the browser sends its WebRTC offer straight to
`https://api.openai.com`, which the document Content-Security-Policy allows in
`connect-src`. Caddy needs no change. A rejected key answers 502 naming the variable; no
secret or upstream body is logged or returned.

## Pages open across a deploy

A page that opened under one release keeps asking for that release's hashed `/assets/` files after a
deploy replaces it, and a lazy screen whose file is gone shows "This screen could not load". So the
deploy names the release it replaces: `scripts/deploy.ts` writes `dist/previous-release.json`
into the release going live, `{"assets": "<previous release>/dist/client/assets"}`, before it
moves `current`. The app reads that file when it starts, from beside the `dist/client` it
serves (the same base, so the two cannot name different `dist` directories). A request for a hashed name
(`assets/<name>-<8 characters>.<ext>`) that the live release lacks is answered from that directory, with
the same `immutable` cache headers as a live asset. Anything else still gets the uncached 404.

- Only a regular file directly inside that directory is served. A hashed name holds no slash, so a path
  cannot climb out, and a link that resolves outside the directory is refused.
- One release of grace. Each activation, a rollback included, names the release it replaced, and
  the deploy's pruning keeps the previous release, so the directory is there for as long as it is named. A pruned
  directory, a missing file or a malformed one only means no grace: the app starts, logs a warning for a
  malformed file and answers 404 as before.
- Nothing to configure on the host. The file comes from the deploy script, never from a guessed path.

Compression: the app does not compress anything (`@fastify/compress` is not installed, and the static
plugin serves no precompressed files). The JavaScript bundle is compressed in production only if Caddy
has an `encode` directive for this site. This repository holds no Caddyfile, so that is not checked here.
On the host, `curl -sI -H 'Accept-Encoding: gzip, br' https://APP_ORIGIN/assets/NAME.js` shows a
`Content-Encoding` header when it is on. `src/server/event-stream.ts` sends `Content-Encoding: identity`
on its event streams so that an `encode` directive leaves them uncompressed, which assumes one exists.

## Metadata egress floor

The host is an OpenStack instance, and its metadata service at
`169.254.169.254` serves cloud-init user data and instance details to any local
process that asks. One Unix account runs everything household-facing unless per-owner
isolation is on: this app, its assistants' harness sessions, the shared-computer browser
and the agent terminal tools. URL checks in the browser paths cannot see runtime-built URLs, `curl` or
Python tools, so the host blocks that account at the network layer.

`.agents/tools/metadata-egress-floor.mjs` installs a dedicated nftables table,
`inet agent_interface_metadata`. Its output-hook chain rejects every packet the
service account's sockets send to `169.254.169.254` or OpenStack's IPv6
link-local `fe80::a9fe:a9fe`. TCP gets a reset, and everything else gets
admin-prohibited, so clients fail at once instead of hanging. Only those two
addresses are blocked. The rest of `169.254.0.0/16` stays reachable, and root,
including cloud-init, is not affected. The rules file loads only its own table in
one transaction and never flushes the ruleset, so ufw's iptables-nft rules stay
untouched.

`install` puts the floor in place five ways:

- The rules live in root-owned `/etc/nftables.d/agent-interface-metadata.nft`.
- When `/etc/nftables.conf` exists, a marked block at its end includes that file.
  Ubuntu's `nftables.conf` starts with `flush ruleset`, so the floor then loads in
  the same transaction as the flush, and any `nftables.service` start, restart or
  reload brings it back with no gap. The tool backs up the original file once to
  `/etc/nftables.conf.agent-interface.bak` and checks the edited file with
  `nft -c` before writing it. The markers are exact whole lines. The same text
  inside another line is ordinary content. The tool edits the file only when it
  holds no markers, or exactly one BEGIN line followed by one END line, and then
  removes exactly those lines. Otherwise it refuses and changes nothing, so a
  damaged or quoted marker can never make it delete other rules.
- Debian's `nftables.service` stops with a bare `nft flush ruleset`, and a
  restart stops it first. A managed drop-in,
  `/etc/systemd/system/nftables.service.d/agent-interface-metadata-floor.conf`,
  clears that `ExecStop=`. It runs `nft -f /etc/agent-interface/nftables-stop.nft`
  instead, which holds `flush ruleset` and an include of the floor file. The flush
  and the floor commit as one transaction, so no packet passes between them, and
  a stopped nftables leaves only the floor loaded. The stop file is checked with
  `nft -c` at install. It lives outside `/etc/nftables.d`, so a wildcard include
  there can never load its flush.
- The root oneshot `agent-interface-metadata-floor.service` loads the rules at boot
  either way, after `nftables.service` and `ufw.service`. It does not follow
  `nftables.service`: the include already covers that, and following it would
  carry an nftables restart into the household services. `RefuseManualStop=yes`
  blocks `systemctl stop` and `restart` of the unit. Reapply it with
  `systemctl reload`.
- A drop-in makes the service account's systemd manager, `user@UID.service`,
  require that unit and start after it.
- A sudo rule lets the service account run exactly
  `nft -j list table inet agent_interface_metadata`, read-only, so release checks
  can compare the live rules.

**The drop-in fails closed.** If the floor cannot load at boot, the service
account's manager does not start, and the app and the shared browser stay
down. Find the cause with `sudo journalctl -b -u agent-interface-metadata-floor`,
fix it, then run
`sudo systemctl start agent-interface-metadata-floor.service user@UID.service`.
SSH sign-in and `sudo` for that account should still work without its manager,
but that is untested here, so keep the provider's console as the fallback. In an
emergency, `sudo node ~/metadata-egress-floor.mjs remove`, or deleting
`/etc/systemd/system/user@UID.service.d/agent-interface-metadata-floor.conf` and
running `systemctl daemon-reload`, starts the services without the floor.

Install it before the first deploy, from any checkout that has the tool. Before
the first release that carries it, copy the tool from the merged commit:

```sh
git show origin/main:.agents/tools/metadata-egress-floor.mjs | ssh <host> 'umask 077 && cat > ~/metadata-egress-floor.mjs'
ssh -t <host> 'sudo systemctl is-enabled nftables.service ufw.service; sudo nft list ruleset > ~/nft-before.txt'
ssh -t <host> 'sudo node ~/metadata-egress-floor.mjs install --user <service user>'
ssh -t <host> 'sudo node ~/metadata-egress-floor.mjs check --user <service user>'
```

Install is idempotent. A rerun rewrites nothing unless the uid changed, then
reloads the table, and it never restarts the unit. It checks the rules with
`nft -c` and the sudo rule with `visudo -c` before anything goes live, and it
refuses uid 0. `check` reports `mode.persistence`, either
`nftables.conf include and boot unit` or `boot unit only`. It exits 1 unless all
of these hold:

- The installed files are current.
- `nftables.conf` includes the floor last whenever that file exists or
  `nftables.service` is enabled.
- The unit is enabled and active, and the user manager requires it.
- The live table, read with `nft -j`, has exactly the expected uid, addresses,
  output hook and reject verdicts.
- As the service user, `169.254.169.254:80` is refused within a second, and
  `fe80::a9fe:a9fe` is refused on every interface with a link-local address,
  unless that interface has no route.
- DNS resolves and `github.com:443` connects. `--egress HOST:PORT` picks a
  different target.

Only a fast `ECONNREFUSED`, `EACCES`, `EPERM` or `EHOSTUNREACH` proves the floor.
A timeout, a slow error or anything else, such as `EMFILE`, is inconclusive and
fails. `check` warns when the service account can run `sudo` without a password,
because any agent could then remove the floor. `remove` drops the user-manager
requirement first, then the include, the table and the tool's files. It finds
every managed `user@*.service.d` drop-in by name rather than trusting the rules
file, so it also works when that file is missing. It never stops a unit.

When this was written, the household host had `nftables.service` disabled, so
the boot unit is what loads the floor there. The include and the stop file only
take effect if nftables is enabled later. None of this stops root: an
administrator can still delete the table on purpose, and readiness reports it when that happens.

Confirm the rest of the ruleset is unchanged and that the service account now
fails fast:

```sh
ssh -t <host> 'sudo nft list ruleset | diff ~/nft-before.txt -'
ssh <host> 'curl -sS -m 5 http://169.254.169.254/; echo "exit $?"'
```

The diff should show only the added `agent_interface_metadata` table, and curl
should report a refused connection with exit 7, not a timeout. Two checks keep
a missing floor visible:

- App readiness reports `metadataFloor` as `fail` and returns 503 unless every
  metadata attempt from the app process is explicitly refused.
- `node .agents/tools/metadata-egress-floor.mjs check` verifies the live floor on the host.
  A deploy's health check fails, and so rolls back, on a host where readiness reports
  `metadataFloor` as `fail`.

### Limits

The floor matches the uid that owns each socket, in the host's output hook. It
does not cover:

- A relay that runs as root or as another account and accepts connections from
  the service account, such as an open forward proxy on loopback. The relay's own
  connection to metadata is not the service account's.
- Containers with their own network namespace, whose traffic passes through the
  forward hook instead.
- Root processes, other accounts and anything run through `sudo`.

The host documentation lists Caddy, which runs as its own account, as a reverse
proxy to fixed upstreams. That makes it not an open relay. It also lists WireGuard
and the app's own services, which run as the service account and are inside the
floor. It documents no forward proxy or container runtime. This repository cannot
prove that none exist, so review the listeners after installing:
`sudo ss -ltnup | grep -v 'users:(("<service user>"'`.

## Google setup

The app's HTTPS origin was added to the existing Google web client's authorized
JavaScript origins on September 30 and verified after reloading its settings.
The app uses the Google Identity Services callback, so it
does not need a Google redirect URI.
The server verifies Google's identity token and enforces the household allowlist.
Local development identities are refused by production configuration.
Nicolas confirmed successful Google sign-in and a quick chat through the
production app on September 30. The second household identity and rejection of
an unlisted identity still need production acceptance in issue #1.

## Application backups

The repository's `backup-app.mjs` tool takes an online SQLite backup, checks its
integrity before publishing the copy, and retains the latest 14 copies. A local
validation recovered a committed WAL row while the source database stayed open
and confirmed owner-only file permissions. The host's daily timer is enabled,
and its first backup completed successfully.

These copies protect against an application mistake. They are on the same host,
so they do not establish disaster recovery from loss of that host.

The database also holds the key that signs file links (`file_key_current` and
`file_key:<id>` in its `metadata` table), so every backup includes it. A restored
backup keeps the links it saved working. A database recreated from nothing gets a
new key, and links saved before it return 404.

Links from releases before November 14, 2026 were signed with a service token this server
no longer holds, so they return 404. Attach the file again.

Set `APP_BACKUP_DIR` to the same directory the timer writes, the app base's
`backups/` directory, so the readiness check can see them. The tool removes its
temporary `.partial` copy and that copy's `-shm` and `-wal` files, and clears stale
`.partial` files older than an hour that earlier runs left behind.

## Logs and health

The server writes JSON lines to stdout, and systemd keeps them in journald. Read
them with `journalctl -u <app service> -f -o cat`. Pino's `level` field is inside the JSON,
so journald priorities can't filter it; for warnings and errors only, use
`journalctl -u <app service> -o cat | jq -c 'select(.level >= 40)'`.
`LOG_LEVEL` defaults to `info`. Successful requests are not logged because clients
poll every 1.5 seconds. A request is logged when it answers 400 or above, or takes
longer than a second. Each line carries the method, the route pattern (`/api/bots/:id/conversation`,
never the URL, because a query string can carry a one-time ticket), the status, `durationMs` and
`reqId`. Authorization, cookie, CSRF and ticket values are redacted.

Lines worth searching for:

- `Request failed`: a thrown 5xx, logged once per route and message with its error. Repeats
  are counted in `Request failure repeated`, at most every 10 minutes.
- `Request answered with an error status`: any other response of 400 or above, including a
  validation 400, a refusal and a 5xx a route sent directly, such as `assistants_changed`.
  A failure that repeats, such as a signed-out tab polling, logs once and then every 10 minutes
  with a `repeats` count, keyed by method, route and status.
- `Slow request`: a response that took over a second. Event streams (`/api/events`,
  `/api/bots/:id/events`) are left out because they stay open on purpose, and so are WebSockets.
- `The event loop is stalling`: the p99 event-loop delay over a 10-second window passed
  50 ms. It logs at most once a minute with `p99Ms` and `maxMs`. When this appears beside slow
  requests, the loop is the cause.
- `failed`, `is still failing`, `recovered`: the background worker and push
  delivery. A reminder repeats every 10 minutes while a failure lasts.
- `Gave up delivering notifications`: a notification failed 12 attempts, about an
  hour of backoff. Its row keeps state `failed` and `last_error`.
- `Could not deliver a notification`: that notification could not be processed. It
  retries like a failed send, and everything queued after it is still delivered.
- `Expired notifications`: pending notifications older than a day, matching the
  Web Push TTL, are marked `expired` instead of being sent late.
- `Readiness check degraded`, `alerting administrators`, `recovered`: see below.

`/api/health` is liveness only and always answers `{"ok":true}` while the process
runs. Deploys depend on that.

`/api/health/ready` returns 200 `{"ok":true}` or 503 `{"ok":false}`. It fails when:

- database: `SELECT 1` fails.
- worker: no successful background pass for 2 minutes, after a 2-minute startup grace.
- metadataFloor: the app process connected to metadata, so the
  [metadata egress floor](#metadata-egress-floor) is missing, or could not
  confirm the floor. It tries `169.254.169.254:80` and `fe80::a9fe:a9fe` on each
  interface with a link-local address. Only `ECONNREFUSED`, `EACCES`, `EPERM` or
  `EHOSTUNREACH` within a second counts as refused. A timeout, `EMFILE` or any
  other error fails as inconclusive, except that a link-local interface with no
  route passes. The result is reused for 50 seconds, so every minute's check
  probes afresh. Only production probes; development and tests report
  `unconfigured`.

It also reports three checks that warn but never fail readiness:

- push: the latest delivery failure is newer than the latest success and less
  than 24 hours old.
- backup: the newest completed backup in `APP_BACKUP_DIR` is older than 36 hours,
  or none exists. Unset reports `unconfigured`.
- disk: free space on the filesystem holding `APP_DATABASE` is under 5 GB.

Requests through Caddy see only `ok`. A direct loopback request with no forwarding
headers also gets each check's status and detail, and `eventLoopP99Ms`, the last
10-second window's p99 event-loop delay (`null` before the first window):

```sh
curl -s http://127.0.0.1:<port>/api/health/ready
```

The app checks readiness every minute. When a check stays `warn` or `fail` for 10
minutes, it sends one push notification to each integration
administrator (`INTEGRATION_ADMINS`) who has signed in, and another when the check clears. Both
transitions are also logged. A push outage cannot report itself by push, so it
appears only in the logs and in the loopback detail.

## Native runtime isolation & optional integrations

### Read-only Headnet Vault adapter (opt-in)

`SecretRepository` writes locally to SQLite (`bot_secrets`, encrypted with AES-256-GCM under
`WILDBOTS_VAULT_KEY`). To also resolve secrets stored in a Headnet Vault server without
duplicating them into SQLite, opt in via `shared/app.env`:

| Setting                          | Purpose                                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------------------- |
| `HEADNET_VAULT_ENABLED=true`     | Turns on the read-only `HeadnetVaultClient` adapter. Fails closed when unset or `false`.        |
| `HEADNET_VAULT_URL`              | Headnet Vault base URL (`https://...`, or loopback `http://127.0.0.1:...`).                     |
| `HEADNET_VAULT_PASSWORD_FILE`    | Absolute path to a `0600` file containing the Headnet Vault master password (HTTP mode).        |
| `HEADNET_VAULT_PASSWORD_COMMAND` | Command printing the Headnet Vault master password to stdout (alternative to password file).    |
| `HEADNET_VAULT_BIN`              | Optional `hv` / `headnet-vault` CLI executable path when using CLI mode instead of direct HTTP. |
| `HEADNET_VAULT_PREFIX`           | Headnet Vault project prefix (default `wildbots`).                                              |

WildBots maps visible scopes deterministically to Headnet Vault project labels:

- `household` -> `<prefix>-household` (default `wildbots-household`)
- `owner` -> `<prefix>-owner-<ownerId>`
- `bot` -> `<prefix>-bot-<botId>`

Values resolved from Headnet Vault through `secret_get` are automatically tracked per bot and
redacted by `redactForBot()` before transcripts or tool output are persisted or streamed.

### Native MCP OAuth 2.0 callback

Custom HTTP MCP servers configured with **Sign in with browser** use standard MCP OAuth 2.0
(`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, RFC 7591
dynamic client registration, and PKCE S256) with callback URL:

```text
${APP_ORIGIN}/integrations/mcp/callback
```

No additional Caddy rule is required beyond the existing reverse proxy to WildBots. Access and
refresh tokens are stored encrypted in `bot_secrets` (at `bot`, `owner`, or `household` scope),
redacted from transcripts, and refreshed automatically before launching harness sessions.

### Per-owner & shared Unix user isolation (opt-in)

Single-user hosts run all native harness sessions as the WildBots service user by default
(`WILDBOTS_USER_ISOLATION=false`, `WILDBOTS_SHARED_OS_USER` unset). To isolate shared household
assistants (or per-owner subscription logins) under dedicated Unix accounts such as
`wildbots-shared`:

1. **Create the unprivileged account** with its own home directory (for `~/.gemini`, `~/.codex`,
   `~/.claude`, etc.) and no interactive password:

   ```sh
   sudo useradd --create-home --shell /bin/bash --comment "WildBots shared assistants" wildbots-shared
   sudo chmod 700 /home/wildbots-shared
   ```

2. **Install or expose harness CLIs** (`agy`, `codex`, `claude`, `pi`, `grok`) in
   `/usr/local/bin` or `/home/wildbots-shared/.local/bin` (the supervisor sets
   `PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin`).

3. **Grant narrow passwordless `sudo`** so ONLY the WildBots service user (`wildbots`) can invoke
   the Node supervisor as `wildbots-shared` (and any per-owner Unix accounts), preserving only
   non-reserved session variables:

   ```sudoers
   # /etc/sudoers.d/wildbots-harness
   Defaults:wildbots !requiretty
   wildbots ALL=(wildbots-shared) NOPASSWD: SETENV: /usr/bin/env, /path/to/runtime/node
   ```

   Ensure `setfacl` is installed (`acl` package) so `HarnessRuntime.cwdFor()` can grant
   per-workspace `--x` traversal and `rwx` workspace ACLs exclusively to each bot's `ownerOsUser`.

4. **Place credentials for the target account:**
   - **API-key credentials** (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, etc.):
     passed per session via `spawnHarnessProcess` (non-reserved env) with no files in the child's
     home directory.
   - **Antigravity / Codex / Claude subscription logins**: sign in once as that Unix user
     (`sudo -iu wildbots-shared agy auth login` or `codex login`), then register the credential
     with `os_user = 'wildbots-shared'`. The Antigravity driver automatically sets a loopback
     `SSH_CONNECTION` inside the isolated child so `agy` uses file-based token storage under
     `/home/wildbots-shared/.gemini` instead of gnome-keyring, and places per-session `acp.log`
     files inside the bot's ACL-scoped workspace.
   - **WildBots MCP loopback tokens**: WildBots MCP listens on `127.0.0.1` with per-session
     bearer tokens, so isolated Unix users reach it without filesystem socket permissions.

5. **Extend the cloud metadata egress floor** (`.agents/tools/metadata-egress-floor.mjs`) to include
   `wildbots-shared` (and every per-owner Unix account) alongside the service user so isolated
   harness processes cannot reach `169.254.169.254` or `fd00:ec2::254`.

6. **Opt in via `shared/app.env`** and restart WildBots:

   ```sh
   WILDBOTS_USER_ISOLATION=true
   WILDBOTS_SHARED_OS_USER=wildbots-shared
   ```

## Native distribution

iOS users connect to this same HTTPS origin. Apple signing, APNs credentials and
physical-device notification acceptance are separate from hosting the web app.
The server reports push availability so the app can explain missing setup.
