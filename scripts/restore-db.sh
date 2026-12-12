#!/usr/bin/env bash
# Usage: VIA_RESTORE_PASSWORD=... bash scripts/restore-db.sh <file.dump> <new_database_name>
set -euo pipefail
dump=$1; db=$2; here=$(cd "$(dirname "$0")/.." && pwd); c=via-restore
[[ $db =~ ^[a-z][a-z0-9_]*$ ]] || { echo "bad database name"; exit 2; }
if ! docker ps --format '{{.Names}}' | grep -qx $c; then
  if docker ps -a --format '{{.Names}}' | grep -qx $c; then docker start $c >/dev/null
  else docker run -d --name $c -e POSTGRES_PASSWORD="${VIA_RESTORE_PASSWORD:?set VIA_RESTORE_PASSWORD}" -p 127.0.0.1:55500:5432 postgis/postgis:16-3.4-alpine >/dev/null; fi
fi
for _ in $(seq 60); do docker exec $c pg_isready -h 127.0.0.1 -U postgres -q && break; sleep 1; done
docker exec $c psql -U postgres -qc "create database $db template template0"
docker exec -i $c pg_restore -U postgres --no-owner --exit-on-error -d "$db" < "$dump"
expected="$here/db/$(basename "$dump" .dump).counts.txt"
actual=$(docker exec $c psql -U postgres -d "$db" -Atqc "select n||'='||c from (select table_schema||'.'||table_name n,(xpath('/row/c/text()',query_to_xml(format('select count(*) c from %I.%I',table_schema,table_name),false,true,'')))[1]::text::bigint c from information_schema.tables where table_type='BASE TABLE' and table_schema not in('pg_catalog','information_schema')) t order by 1")
diff <(tr -d '\r' < "$expected") <(tr -d '\r' <<< "$actual") && echo "OK: $db restored, all row counts match"
