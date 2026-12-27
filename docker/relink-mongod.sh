#!/bin/sh
set -eu

PORT="${MONGO_PORT:-27017}"
DATA_DIR="${RELINK_MONGODATA:-/tmp/relink-mongodata}"
LOG_FILE="/tmp/relink-mongod.log"

if ! command -v mongod >/dev/null 2>&1; then
  echo "mongod binary not found in sandbox image" >&2
  exit 1
fi

mkdir -p "$DATA_DIR"
exec mongod \
  --dbpath "$DATA_DIR" \
  --port "$PORT" \
  --bind_ip 127.0.0.1 \
  --nounixsocket \
  --wiredTigerCacheSizeGB 0.25 \
  --logpath "$LOG_FILE" \
  --quiet
