#!/usr/bin/env bash
# Client <-> database integration: throwaway Postgres + PostgREST containers,
# Supabase-equivalent auth stubs, schema + all migrations, then the app's real
# ledger operations pushed through the SQL rules (src/integration/*.itest.ts).
# Never touches any real database.
set -euo pipefail
cd "$(dirname "$0")/.."
ID="$$"
NET="chamaflow-it-$ID"
PG="chamaflow-it-pg-$ID"
REST="chamaflow-it-rest-$ID"
PORT="${IT_PORT:-3999}"
cleanup() {
  docker rm -f "$PG" "$REST" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker network create "$NET" >/dev/null
docker run -d --rm --name "$PG" --network "$NET" -e POSTGRES_PASSWORD=test "${PG_IMAGE:-postgres:16-alpine}" >/dev/null
for _ in $(seq 60); do docker exec "$PG" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
sleep 1
p() { docker exec -i "$PG" psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }
# Same auth stubs as scripts/test-db.sh
sed -n "/^psql_run <<'SQL'$/,/^SQL$/p" scripts/test-db.sh | sed '1d;$d' | p
echo "create role authenticator login password 'authpw' noinherit; grant anon, authenticated, service_role to authenticator;" | p
p < supabase/schema.sql
for f in supabase/migrations/*.sql; do p < "$f"; done
docker run -d --rm --name "$REST" --network "$NET" -p "$PORT:3000" \
  -e PGRST_DB_URI="postgres://authenticator:authpw@$PG:5432/postgres" \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
  -e PGRST_JWT_SECRET=integration-test-secret-at-least-32-chars \
  "${POSTGREST_IMAGE:-postgrest/postgrest:v12.2.3}" >/dev/null
for _ in $(seq 60); do
  out=$(curl -s -X POST "localhost:$PORT/rpc/get_public_board" -H 'Content-Type: application/json' -d '{"p_token":"x"}' || true)
  [[ "$out" == *"invalid board link"* ]] && break
  sleep 1
done
POSTGREST_URL="http://localhost:$PORT" npx vitest run --config vitest.integration.config.ts
