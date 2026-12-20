#!/bin/sh
# Runs the API at http://localhost:3055 on a throwaway database with a made-up family in it.
# Never uses the DATABASE_URL in .env, which may point at a live server.
# Sign in with the tokens dev-bayo, dev-ada, dev-chi or dev-new.
set -e
export LC_ALL=C # Postgres will not start on macOS without a valid locale
cd "$(dirname "$0")/.."

for d in "$PG_BIN" /opt/homebrew/opt/postgresql@16/bin "$(dirname "$(command -v initdb 2>/dev/null || echo /none)")"; do
  [ -x "$d/initdb" ] && BIN="$d" && break
done
[ -n "$BIN" ] || { echo "Postgres not found. Install it or set PG_BIN." >&2; exit 1; }

DIR="$(mktemp -d /tmp/billbot-dev.XXXXXX)"
DB_PORT="${DEV_PG_PORT:-55440}"
cleanup() {
  "$BIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$DIR"
}
trap cleanup EXIT INT TERM

"$BIN/initdb" -D "$DIR/data" -U dev -A trust --locale=C --encoding=UTF8 >/dev/null
"$BIN/pg_ctl" -D "$DIR/data" -w -l "$DIR/log" -o "-p $DB_PORT -k $DIR -c listen_addresses=127.0.0.1" start >/dev/null
"$BIN/createdb" -h 127.0.0.1 -p "$DB_PORT" -U dev billbot_dev

export DATABASE_URL="postgresql://dev@127.0.0.1:$DB_PORT/billbot_dev"
export NODE_ENV=development PORT="${PORT:-3055}"
# Blank out real credentials so this can never reach outside services.
export OPENAI_API_KEY=dev ONESIGNAL_APP_ID= ONESIGNAL_REST_API_KEY= RESEND_API_KEY= SMTP_USER= SMTP_PASS=
export REVIEW_EMAIL=review@example.com REVIEW_PASSWORD=practice-only
export CLOUDINARY_CLOUD_NAME= CLOUDINARY_API_KEY= CLOUDINARY_API_SECRET=

node -r reflect-metadata -r ts-node/register/transpile-only -r tsconfig-paths/register scripts/dev-local.ts
