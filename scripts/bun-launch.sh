#!/bin/sh
# Starts, or checks, the Bun this release pins, so moving `current` to another release (a deploy
# or a rollback) also moves the service to that release's Bun. systemd runs it from APP_BASE/current:
#   ExecStartPre=/bin/sh scripts/bun-launch.sh check
#   ExecStart=/bin/sh scripts/bun-launch.sh run
# Bun is looked up at APP_BASE/runtime/bun-vX.Y.Z/bun, with X.Y.Z from this release's .bun-version.
# WILDBOTS_RUNTIME_DIR overrides APP_BASE/runtime.
set -eu
RELEASE="$(cd "$(dirname "$0")/.." && pwd -P)"
RUNTIME="${WILDBOTS_RUNTIME_DIR:-$(dirname "$(dirname "$RELEASE")")/runtime}"
VERSION="$(tr -d '[:space:]' < "$RELEASE/.bun-version")"
BUN="$RUNTIME/bun-v$VERSION/bun"
cd "$RELEASE"
case "${1:-}" in
  check) exec node scripts/bun-service-check.mjs "$BUN" ;;
  run) exec "$BUN" run --no-env-file --no-install dist/server/index.js ;;
  *)
    echo "Usage: bun-launch.sh check|run" >&2
    exit 2
    ;;
esac
