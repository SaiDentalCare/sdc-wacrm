#!/usr/bin/env bash
# KareOps Connect — run every SDC SQL test, each on its own fresh, disposable PostgreSQL server.
#
# Needs PostgreSQL 15+ server binaries (initdb, pg_ctl, postgres) and psql on PATH, and Node 20+.
# Nothing here reads an environment file or connects to a Supabase project: each server is created with
# initdb, listens only on a private Unix socket under /tmp/sdc8e-pg.* (no TCP), and is deleted afterwards.
#
#   supabase/sdc/run-pg-tests.sh              # every file
#   supabase/sdc/run-pg-tests.sh campaigns    # only files whose name contains "campaigns"
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
port="${SDC_TEST_PG_PORT:-54219}"
filter="${1:-}"
for bin in initdb pg_ctl postgres psql node; do
  command -v "$bin" >/dev/null || { echo "missing $bin: install the PostgreSQL server binaries and Node first" >&2; exit 2; }
done

sock=""
cleanup() {
  if [[ -n "$sock" && -d "$sock" ]]; then
    pg_ctl -D "$sock/data" -m immediate stop >/dev/null 2>&1 || true
    rm -rf "$sock"
  fi
}
trap cleanup EXIT

status=0
for test_file in migrations.test.mjs verify.test.mjs workflow-runtime.test.mjs sender-budget.test.mjs ai-budget.test.mjs campaigns.test.mjs; do
  [[ -n "$filter" && "$test_file" != *"$filter"* ]] && continue
  sock="$(mktemp -d /tmp/sdc8e-pg.XXXXXX)"
  initdb -A trust -E UTF8 --no-locale -D "$sock/data" >/dev/null
  pg_ctl -D "$sock/data" -l "$sock/server.log" -w -o "-k $sock -p $port -c listen_addresses=''" start >/dev/null
  psql -XAtq -h "$sock" -p "$port" -d postgres -v ON_ERROR_STOP=1 -f "$here/pg-bootstrap.sql" >/dev/null
  echo "== $test_file (fresh server $sock)"
  if ! SDC_TEST_PG_SOCKET="$sock" SDC_TEST_PG_PORT="$port" node --test "$here/$test_file"; then
    status=1
    echo "-- server log tail:" >&2
    tail -n 20 "$sock/server.log" >&2 || true
  fi
  cleanup
  sock=""
done
exit "$status"
