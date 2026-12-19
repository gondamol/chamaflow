#!/usr/bin/env bash
# Applies supabase/schema.sql + migrations to a throwaway Postgres container and
# runs supabase/tests/*.test.sql. Never touches any real database.
set -euo pipefail
cd "$(dirname "$0")/.."
NAME="chamaflow-test-pg-$$"
IMAGE="${PG_IMAGE:-postgres:16-alpine}"
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test "$IMAGE" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 60); do
  docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break
  sleep 1
done
sleep 1
psql_run() { docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }
echo "create role anon; create role authenticated;" | psql_run
psql_run < supabase/schema.sql
for f in supabase/migrations/*.sql; do psql_run < "$f"; done
for t in supabase/tests/*.test.sql; do echo "== $t"; psql_run -t < "$t"; done
