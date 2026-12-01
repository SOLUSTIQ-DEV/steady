#!/bin/sh
# Start a throwaway Postgres 16 for the integration tests and print the URL to export.
#
#   sh scripts/test-db.sh            # start (or reuse) the container
#   sh scripts/test-db.sh stop       # remove it
#
# Then: STEADY_TEST_DATABASE_URL=postgres://steady:steady@127.0.0.1:55499/steady_test pnpm test
set -eu

NAME="${STEADY_TEST_DB_CONTAINER:-steady-test-pg}"
PORT="${STEADY_TEST_DB_PORT:-55499}"
URL="postgres://steady:steady@127.0.0.1:${PORT}/steady_test"

if [ "${1:-}" = "stop" ]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "removed $NAME"
  exit 0
fi

if ! docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" \
    -e POSTGRES_USER=steady -e POSTGRES_PASSWORD=steady -e POSTGRES_DB=steady_test \
    -p "127.0.0.1:${PORT}:5432" \
    postgres:16 >/dev/null
fi

i=0
until docker exec "$NAME" pg_isready -U steady -d steady_test >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then
    echo "Postgres did not become ready" >&2
    exit 1
  fi
  sleep 1
done

echo "export STEADY_TEST_DATABASE_URL=$URL"
