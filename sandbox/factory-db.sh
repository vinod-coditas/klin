#!/bin/sh
# Throwaway PostgreSQL 17 inside the test container (containers cannot reach each other: no network, no compose).
#   factory-db start <DATABASE_URL> [init.sql]   start on the URL's port, create its role and database, run init.sql if given
# Trust auth on 127.0.0.1 only, fsync off, data in /tmp: gone with the container. Prints nothing but errors.
set -e
[ "$1" = "start" ] || { echo "usage: factory-db start <postgres://user:pass@host:port/db> [init.sql]" >&2; exit 2; }
url="${2:-postgres://app:app@localhost:5432/app}"
rest="${url#*://}"; cred="${rest%%@*}"; hostpart="${rest#*@}"
user="${cred%%:*}"; pass="${cred#*:}"; [ "$pass" = "$cred" ] && pass="$user"
host="${hostpart%%[:/]*}"; after="${hostpart#"$host"}"
case "$after" in :*) port="${after#:}"; port="${port%%/*}" ;; *) port=5432 ;; esac
db="${hostpart#*/}"; db="${db%%\?*}"
case "$host" in localhost|127.0.0.1) ;; *) echo "factory-db: refusing to start a database for host '$host' (only localhost)" >&2; exit 1 ;; esac
case "$user$db" in *[!A-Za-z0-9_]*) echo "factory-db: unsupported characters in user or database name" >&2; exit 1 ;; esac
PGDATA=/tmp/factory-pgdata; export PGDATA
rm -rf "$PGDATA"
initdb -U postgres --auth=trust -D "$PGDATA" >/dev/null
pg_ctl -D "$PGDATA" -w -l /tmp/factory-pg.log -o "-c listen_addresses=127.0.0.1 -c port=$port -c unix_socket_directories=/tmp -c fsync=off -c synchronous_commit=off -c full_page_writes=off" start >/dev/null
psql -h 127.0.0.1 -p "$port" -U postgres -v ON_ERROR_STOP=1 -q \
  -c "CREATE ROLE \"$user\" LOGIN SUPERUSER PASSWORD '$pass'" -c "CREATE DATABASE \"$db\" OWNER \"$user\""
[ -n "$3" ] && [ -f "$3" ] && psql -h 127.0.0.1 -p "$port" -U "$user" -d "$db" -v ON_ERROR_STOP=1 -q -f "$3" >/dev/null
exit 0
