#!/bin/sh
set -eu

PORT="${PGPORT:-5432}"
DATA_DIR="${RELINK_PGDATA:-/tmp/relink-pgdata}"
USER_NAME="${POSTGRES_USER:-relink}"
DATABASE="${POSTGRES_DB:-relink}"
PGBIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)"

if [ -z "$PGBIN" ]; then
  echo "postgres binaries not found in sandbox image" >&2
  exit 1
fi

NSS_WRAPPER="$(find /usr/lib -name 'libnss_wrapper.so' -print -quit 2>/dev/null || true)"
if [ -n "$NSS_WRAPPER" ]; then
  PASSWD_FILE="/tmp/relink-passwd"
  GROUP_FILE="/tmp/relink-group"
  printf 'relink:x:%s:%s:relink:/tmp:/bin/sh\n' "$(id -u)" "$(id -g)" > "$PASSWD_FILE"
  printf 'relink:x:%s:\n' "$(id -g)" > "$GROUP_FILE"
  export LD_PRELOAD="$NSS_WRAPPER"
  export NSS_WRAPPER_PASSWD="$PASSWD_FILE"
  export NSS_WRAPPER_GROUP="$GROUP_FILE"
fi

if [ ! -s "$DATA_DIR/PG_VERSION" ]; then
  mkdir -p "$DATA_DIR"
  "$PGBIN/initdb" -D "$DATA_DIR" -U "$USER_NAME" --auth=trust >/tmp/relink-pg-init.log 2>&1
fi

"$PGBIN/postgres" -D "$DATA_DIR" -p "$PORT" -k /tmp -h 127.0.0.1 &
postgres_pid=$!

attempt=0
while [ "$attempt" -lt 200 ]; do
  if "$PGBIN/pg_isready" -h 127.0.0.1 -p "$PORT" -U "$USER_NAME" -d postgres >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$postgres_pid" 2>/dev/null; then
    wait "$postgres_pid"
    exit 1
  fi
  attempt=$((attempt + 1))
  sleep 0.1
done

"$PGBIN/createdb" -h 127.0.0.1 -p "$PORT" -U "$USER_NAME" "$DATABASE" >/dev/null 2>&1 || true
wait "$postgres_pid"
