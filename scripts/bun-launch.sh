#!/bin/sh
# Starts, or checks, the Bun this release pins, so moving `current` to another release (a deploy
# or a rollback) also moves the service to that release's Bun. systemd runs it from APP_BASE/current:
#   ExecStartPre=/bin/sh scripts/bun-launch.sh check
#   ExecStart=/bin/sh scripts/bun-launch.sh run
# And for the system terminal supervisor (agent-interface-terminal.service):
#   ExecStartPre=/bin/sh APP_BASE/current/scripts/bun-launch.sh check-terminal
#   ExecStart=/bin/sh APP_BASE/current/scripts/bun-launch.sh terminal --serve --socket ... --cwd ...
# Bun is looked up at APP_BASE/runtime/bun-vX.Y.Z/bun, with X.Y.Z from this release's .bun-version.
# WILDBOTS_RUNTIME_DIR overrides APP_BASE/runtime.
set -eu
RELEASE="$(CDPATH='' cd -P -- "$(dirname -- "$0")/.." && pwd -P)"
RUNTIME="${WILDBOTS_RUNTIME_DIR:-$(dirname "$(dirname "$RELEASE")")/runtime}"
VERSION="$(tr -d '[:space:]' < "$RELEASE/.bun-version")"
BUN="$RUNTIME/bun-v$VERSION/bun"
case "${1:-}" in
  check)
    cd "$RELEASE"
    exec node scripts/bun-service-check.mjs "$BUN"
    ;;
  check-terminal)
    cd "$RELEASE"
    exec node scripts/bun-service-check.mjs --server-only "$BUN"
    ;;
  run)
    cd "$RELEASE"
    exec "$BUN" run --no-env-file --no-install dist/server/index.js
    ;;
  terminal)
    shift
    # Run from / so neither a pruned release directory nor a workspace bunfig.toml affects Bun.
    cd /
    exec "$BUN" run --no-env-file --no-install "$RELEASE/dist/server/terminal-host.js" "$@"
    ;;
  *)
    echo "Usage: bun-launch.sh check|check-terminal|run|terminal [args...]" >&2
    exit 2
    ;;
esac
