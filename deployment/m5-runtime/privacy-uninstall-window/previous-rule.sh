#!/bin/sh
# Prints the SQL that takes migration 88 back out (ledger 88 -> 87), for psql as the schema owner. It runs the
# migration's own down block, which refuses once any erasure was decided under the new rule. See README.md.
set -eu
version=20261218000100
file=$(dirname "$0")/../../../packages/database/migrations/${version}_shop_redact_uninstall_window.sql
test -r "$file"
cat <<SQL
\\set ON_ERROR_STOP 1
BEGIN;
SET LOCAL lock_timeout = '5s';
DO \$g\$ BEGIN IF (SELECT count(*)<>88 OR max(version)<>'$version' FROM public.schema_migrations) THEN RAISE EXCEPTION 'ledger guard'; END IF; END \$g\$;
SQL
awk 'on{print} /^-- migrate:down/{on=1}' "$file"
cat <<SQL
DELETE FROM public.schema_migrations WHERE version='$version';
COMMIT;
SELECT count(*), max(version) FROM public.schema_migrations;
SQL
