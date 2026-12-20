#!/bin/sh
# Runs the test suite against a throwaway Postgres cluster.
# Never uses the DATABASE_URL in .env, which may point at a live server.
set -e
export LC_ALL=C # Postgres will not start on macOS without a valid locale
cd "$(dirname "$0")/.."

for d in "$PG_BIN" /opt/homebrew/opt/postgresql@16/bin "$(dirname "$(command -v initdb 2>/dev/null || echo /none)")"; do
  [ -x "$d/initdb" ] && BIN="$d" && break
done
[ -n "$BIN" ] || { echo "Postgres not found. Install it or set PG_BIN." >&2; exit 1; }

DIR="$(mktemp -d /tmp/billbot-test.XXXXXX)"
PORT="${TEST_PG_PORT:-55439}"
cleanup() {
  "$BIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$DIR"
}
trap cleanup EXIT INT TERM

"$BIN/initdb" -D "$DIR/data" -U test -A trust --locale=C --encoding=UTF8 >/dev/null
"$BIN/pg_ctl" -D "$DIR/data" -w -l "$DIR/log" -o "-p $PORT -k $DIR -c listen_addresses=127.0.0.1" start >/dev/null
"$BIN/createdb" -h 127.0.0.1 -p "$PORT" -U test billbot_test

export DATABASE_URL="postgresql://test@127.0.0.1:$PORT/billbot_test"
export NODE_ENV=test
# Blank out real credentials so tests can never reach outside services.
export OPENAI_API_KEY=test ONESIGNAL_APP_ID= ONESIGNAL_REST_API_KEY= RESEND_API_KEY= SMTP_USER= SMTP_PASS=
export CLOUDINARY_CLOUD_NAME= CLOUDINARY_API_KEY= CLOUDINARY_API_SECRET=

node -r reflect-metadata -r ts-node/register/transpile-only -r tsconfig-paths/register --test --test-concurrency=1 --test-reporter=spec tests/*.test.ts
