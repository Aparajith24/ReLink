#!/bin/sh
set -eu

PORT="${MYSQL_PORT:-3306}"
DATA_DIR="${RELINK_MYSQLDATA:-/tmp/relink-mysqldata}"
DB_USER="${MYSQL_USER:-relink}"
DB_PASSWORD="${MYSQL_PASSWORD:-relink}"
DB_NAME="${MYSQL_DATABASE:-relink}"
SOCKET="/tmp/relink-mysql.sock"
PID_FILE="/tmp/relink-mysql.pid"
ERROR_LOG="/tmp/relink-mysql.err"

MARIADB_BIN="$(command -v mariadbd || command -v mysqld || true)"
INSTALL_DB="$(command -v mariadb-install-db || command -v mysql_install_db || true)"
ADMIN="${MARIADB_BIN:+$(dirname "$MARIADB_BIN")/mariadb-admin}"
CLIENT="${MARIADB_BIN:+$(dirname "$MARIADB_BIN")/mariadb}"
if [ ! -x "$ADMIN" ]; then
  ADMIN="$(command -v mariadb-admin || command -v mysqladmin || true)"
fi
if [ ! -x "$CLIENT" ]; then
  CLIENT="$(command -v mariadb || command -v mysql || true)"
fi
if [ -z "$MARIADB_BIN" ] || [ -z "$INSTALL_DB" ] || [ -z "$ADMIN" ] || [ -z "$CLIENT" ]; then
  echo "mariadb/mysql binaries not found in sandbox image" >&2
  exit 1
fi

NSS_WRAPPER="$(find /usr/lib -name 'libnss_wrapper.so' -print -quit 2>/dev/null || true)"
if [ -n "$NSS_WRAPPER" ]; then
  PASSWD_FILE="/tmp/relink-mysql-passwd"
  GROUP_FILE="/tmp/relink-mysql-group"
  printf 'relink:x:%s:%s:relink:/tmp:/bin/sh\n' "$(id -u)" "$(id -g)" > "$PASSWD_FILE"
  printf 'relink:x:%s:\n' "$(id -g)" > "$GROUP_FILE"
  export LD_PRELOAD="$NSS_WRAPPER"
  export NSS_WRAPPER_PASSWD="$PASSWD_FILE"
  export NSS_WRAPPER_GROUP="$GROUP_FILE"
fi

if [ ! -d "$DATA_DIR/mysql" ]; then
  mkdir -p "$DATA_DIR"
  "$INSTALL_DB" \
    --datadir="$DATA_DIR" \
    --auth-root-authentication-method=normal \
    --skip-test-db \
    >/tmp/relink-mysql-init.log 2>&1
fi

"$MARIADB_BIN" \
  --datadir="$DATA_DIR" \
  --bind-address=127.0.0.1 \
  --port="$PORT" \
  --socket="$SOCKET" \
  --pid-file="$PID_FILE" \
  --log-error="$ERROR_LOG" \
  --skip-name-resolve \
  >/tmp/relink-mysql-stdout.log 2>&1 &
mysql_pid=$!

attempt=0
while [ "$attempt" -lt 300 ]; do
  if "$ADMIN" --protocol=socket --socket="$SOCKET" -u root ping >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$mysql_pid" 2>/dev/null; then
    cat "$ERROR_LOG" >&2 || true
    wait "$mysql_pid" || true
    exit 1
  fi
  attempt=$((attempt + 1))
  sleep 0.1
done

if [ "$attempt" -ge 300 ]; then
  echo "mysql server did not become ready" >&2
  kill "$mysql_pid" 2>/dev/null || true
  exit 1
fi

"$CLIENT" --protocol=socket --socket="$SOCKET" -u root <<SQL
CREATE DATABASE IF NOT EXISTS \`$DB_NAME\`;
CREATE USER IF NOT EXISTS '$DB_USER'@'127.0.0.1' IDENTIFIED BY '$DB_PASSWORD';
CREATE USER IF NOT EXISTS '$DB_USER'@'%' IDENTIFIED BY '$DB_PASSWORD';
GRANT ALL PRIVILEGES ON \`$DB_NAME\`.* TO '$DB_USER'@'127.0.0.1';
GRANT ALL PRIVILEGES ON \`$DB_NAME\`.* TO '$DB_USER'@'%';
FLUSH PRIVILEGES;
SQL

wait "$mysql_pid"
