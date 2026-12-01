#!/bin/bash
# Starts (or stops: infra.sh down) Postgres 17, Redis 7 and PgBouncer
# (transaction mode, for A3) on the private network nf-a1. Containers:
# nf-a1-pg (user/password/db: nf), nf-a1-redis, nf-a1-bouncer.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
if [ "${1:-up}" = down ]; then
  docker rm -f nf-a1-pg nf-a1-redis nf-a1-bouncer >/dev/null 2>&1 || true
  docker network rm nf-a1 >/dev/null 2>&1 || true
  exit 0
fi
docker network inspect nf-a1 >/dev/null 2>&1 || docker network create nf-a1 >/dev/null
docker ps -q -f name=^nf-a1-pg$ | grep -q . || docker run -d --name nf-a1-pg --network nf-a1 \
  -e POSTGRES_USER=nf -e POSTGRES_PASSWORD=nf -e POSTGRES_DB=nf \
  -v "$here/seed.sql:/docker-entrypoint-initdb.d/seed.sql:ro" postgres:17 \
  -c max_connections=400 >/dev/null
docker ps -q -f name=^nf-a1-redis$ | grep -q . || docker run -d --name nf-a1-redis --network nf-a1 redis:7 >/dev/null
for i in $(seq 1 60); do
  docker exec nf-a1-pg psql -U nf -d nf -tAc 'select count(*) from items' 2>/dev/null | grep -q 1000 && break
  sleep 1
done
docker exec nf-a1-pg psql -U nf -d nf -tAc 'select count(*) from items'
docker ps -q -f name=^nf-a1-bouncer$ | grep -q . || docker run -d --name nf-a1-bouncer --network nf-a1 \
  -e DB_HOST=nf-a1-pg -e DB_USER=nf -e DB_PASSWORD=nf -e DB_NAME=nf -e POOL_MODE=transaction \
  -e AUTH_TYPE=scram-sha-256 -e LISTEN_PORT=5432 -e MAX_CLIENT_CONN=1000 -e DEFAULT_POOL_SIZE=20 \
  edoburu/pgbouncer:latest >/dev/null
docker exec nf-a1-redis redis-cli ping
