#!/usr/bin/env bash
# Starts or stops the relay for the test scripts, logging to a file.
#   scripts/relay.sh start <log file>     (environment variables pass through)
#   scripts/relay.sh stop                 (also removes the recorder's container)
#   scripts/relay.sh kill                 (SIGKILL the relay only: the crash test)
set -euo pipefail
cd "$(dirname "$0")/.."
PIDFILE=.tools/relay.pid
mkdir -p .tools
case "${1:-}" in
  start)
    nohup node src/main.ts >"$2" 2>&1 &
    echo $! >"$PIDFILE"
    ;;
  stop)
    [ -f "$PIDFILE" ] && kill "$(cat "$PIDFILE")" 2>/dev/null || true
    rm -f "$PIDFILE"
    docker --context default rm -f sc-relay-recorder >/dev/null 2>&1 || true
    ;;
  kill)
    kill -9 "$(cat "$PIDFILE")"
    ;;
  *)
    echo "usage: $0 start <log file> | stop | kill" >&2
    exit 1
    ;;
esac
