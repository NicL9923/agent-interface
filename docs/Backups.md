# Backups, restore and outage alerts

The tools need only Node, `tar`, `ssh` and `diff` on the host. `APP_BASE` is the
[installation folder](Hosting.md#installation-layout), and `node` below means the same binary
the backup unit runs. Run host commands from `APP_BASE/current`.

## Local database copies

`.agents/tools/backup-app.mjs APP_DATABASE APP_BACKUP_DIR` takes an online SQLite copy including
committed WAL data, checks it, compresses it, and files it in one of three sets:

| Set          | Written by                 | Kept                                                  |
| ------------ | -------------------------- | ----------------------------------------------------- |
| `daily/`     | The daily timer            | Newest copy of each of the last 14 days that have one |
| `weekly/`    | The first daily run a week | 8 weeks                                               |
| `predeploy/` | `scripts/deploy.ts`        | Newest 5                                              |

Uncompressed copies left in the top folder by earlier releases still count toward readiness. Once
`daily/` covers 14 days, each run removes at most one of them that is over 30 days old.

Same-host copies protect against application mistakes, not host loss. To go back to one, stop the
app, then:

```sh
node .agents/tools/restore-local-backup.mjs APP_BASE/backups/daily/NAME.sqlite.gz APP_BASE/shared/app.sqlite
```

It stages and verifies the copy on the same filesystem before moving the prior database and
sidecars into a sibling `.previous-*` folder for rollback. Failed preparation leaves them untouched.

The database `metadata` table holds the file link signing keys, so a restored copy keeps existing
links working, including after the workspace moves to another folder.

## Off-host copies

`.agents/tools/offhost-backup.mjs run --env APP_BASE/shared/app.env` bundles a checked database
copy, the harness workspace (uploads, artifacts, assistant files), `app.env`, the APNs key, the
direct route certificate, the Headnet Vault password file and the `agent-interface*` and
`wildbots*` user units. It encrypts the bundle to a public key, streams it to the destination,
compares size and SHA-256 there, and only then renames it into place. It refuses to run without a
destination and public key, when a configured file is missing, or when the vault key in `app.env`
cannot open the database's saved secrets. Unreadable workspace files are left out, reported, and
turn readiness to `warn`.

| Setting in `app.env`          | Purpose                                                                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `OFFHOST_BACKUP_DESTINATION`  | `HOST:FOLDER` over ssh, or an existing mounted folder.                                                                              |
| `OFFHOST_BACKUP_PUBLIC_KEY`   | Path to the `.pub` file. A private key here is refused.                                                                             |
| `OFFHOST_BACKUP_KEEP_DAILY`   | Days kept at the destination (default 14).                                                                                          |
| `OFFHOST_BACKUP_KEEP_WEEKLY`  | Weeks kept at the destination (default 8).                                                                                          |
| `OFFHOST_BACKUP_SIGNIN_PATHS` | CLI sign-in folders to include, such as `/home/USER/.codex`. Provider account sign-ins need the whole `harness/auth` folder listed. |
| `OFFHOST_BACKUP_EXTRA_PATHS`  | Other files, such as `/etc/caddy/Caddyfile`.                                                                                        |

Path lists are comma-separated and absolute. `--list` shows what a run would include.

Over ssh the tool uses the service user's `~/.ssh/config` alone, with `BatchMode`, so the key must
work without a passphrase or agent and the host must already be in `known_hosts`. The destination
needs `sha256sum`.

Anything that can act as the service user, assistants included, can use that ssh key to delete or
replace bundles. Turn on snapshots of the destination folder on the far side. Restore only bundles
from your own destination: encryption keeps a bundle private but does not prove who made it.

### Keys

Create the pair on your own computer, never on the server:

```sh
node .agents/tools/offhost-backup.mjs keygen ~/wildbots-backup-keys
```

Keep `wildbots-backup.key` in a password manager and one offline copy. Without it no bundle can be
read. Copy only `wildbots-backup.pub` to the server.

## Restore drill

Run this on your own computer after setup and every few months. It needs no running app.

```sh
mkdir -p ~/wildbots-drill
ssh NAS 'ls -1 FOLDER' | tail -3
ssh NAS 'cat FOLDER/NAME.wbb' > ~/wildbots-drill/NAME.wbb
node .agents/tools/restore-app.mjs --key ~/wildbots-backup-keys/wildbots-backup.key \
  --into ~/wildbots-drill/restored ~/wildbots-drill/NAME.wbb
rm -rf ~/wildbots-drill
```

The restore accepts only an empty folder, authenticates the whole bundle, runs
`PRAGMA integrity_check`, decrypts one saved secret with the restored vault key and opens the
uploads the chats link to. Exit `0` with `Restore verified` means every check passed; exit `0` with
`Restore incomplete` keeps salvageable data when some linked uploads are missing (pass
`--strict-uploads` to exit `2` in automated drills); exit `1` means the archive, database, secret,
or all-upload check failed. It prints how many people, assistants and messages the database holds.
Both backup tools also refuse a file that is empty or not a WildBots database, and keep the older
copies. The restored folder holds every secret in plain text, so delete it, and never start a server
on it during a drill: it would run routines and send notifications.

### Rebuilding a lost host

1. Install the runtimes and deploy as in [Hosting](Hosting.md), then stop
   `agent-interface.service`.
2. Restore a bundle. Each file sits under the restore folder at its original absolute path;
   `wildbots-bundle/manifest.json` lists them.
3. Copy them back, including `shared/app.env` and `shared/harness/`.
4. Copy `wildbots-bundle/app.sqlite` to `APP_DATABASE`, remove any `-wal` and `-shm` beside it,
   and start the service.
5. Sign CLIs in again unless their folders were included.

## Outage alerts

The app's own alerts cannot report a dead host, proxy, certificate or push path.
`.agents/tools/watch-app.mjs` runs every five minutes from its own timer and checks the public
readiness URL (three tries, so a deploy restart passes), the certificate, daily and off-host backup
age, free disk, and the loopback readiness checks including APNs and Web Push separately. Alerts
name the failing check and carry no household data.

It is off until `APP_BASE/shared/alerts.env` (mode `0600`) names a destination:

| Setting                | Purpose                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| `ALERT_PING_URL`       | Dead-man URL, requested only when everything passes.                                                         |
| `ALERT_WEBHOOK_URL`    | Receives each new set of problems, a daily reminder, and recovery.                                           |
| `ALERT_WEBHOOK_FORMAT` | `ntfy` (default, [publish headers](https://docs.ntfy.sh/publish/)) or `json` with `title`, `text`, `status`. |
| `ALERT_WEBHOOK_TOKEN`  | Optional bearer token.                                                                                       |
| `ALERT_DISK_MIN_GB`    | Default 5.                                                                                                   |
| `ALERT_CERT_MIN_DAYS`  | Default 14.                                                                                                  |

A check running on the host cannot report that the host is gone. The dead-man service does: give it
a five-minute period and a fifteen-minute grace time. Add `--dry-run` to print results without
sending.

## Installing the timers

```sh
node .agents/tools/install-ops-units.mjs          # shows the difference, changes nothing
node .agents/tools/install-ops-units.mjs --apply  # writes, reloads and enables
```

It renders [`scripts/systemd`](../scripts/systemd) into `~/.config/systemd/user`, keeps the Node
binary an installed backup unit already names (`--node` overrides), saves a replaced unit as
`.previous`, and enables the off-host timer only once a destination is set. Pass `--disable-offhost` with `--apply`
to stop and disable an installer-managed off-host timer after removing its destination. User timers
need lingering: `loginctl show-user "$USER" -p Linger`. After changing `app.env`, restart the app so
readiness sees the change.
