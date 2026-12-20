-- Read-only. What must be the same in the restored copy and the saved database: ledger, queue, owners, grants,
-- definitions. Prints names, versions, counts and digests, never a row. Run it on both and diff the output:
--   psql -X -At -v ON_ERROR_STOP=1 -U insignia -d <database> -f checks.sql
\set QUIET on
SET default_transaction_read_only = on;
SET search_path = pg_catalog;
SELECT 'ledger|' || count(*) || '|' || max(version) || '|' || md5(string_agg(version, ',' ORDER BY version)) FROM public.schema_migrations;
SELECT 'queue|' || version FROM pgboss.version;
SELECT 'queue|' || name || '|paused=' || (paused_on IS NOT NULL) FROM pgboss.queue ORDER BY name;
SELECT 'database|' || pg_get_userbyid(datdba) || '|' || pg_encoding_to_char(encoding) || '|' || datcollate || '|'
  || datctype || '|' || datlocprovider::text || '|connlimit=' || datconnlimit FROM pg_database WHERE datname = current_database();
SELECT 'extensions|' || string_agg(extname || ' ' || extversion, ',' ORDER BY extname) FROM pg_extension;
-- pg-boss dates its statistics partitions by day, so partitions are left out everywhere; their parent is in.
-- Every privilege, with PostgreSQL's defaults filled in and in a fixed order: a restore may store the same grants
-- in another order.
WITH spaces AS (SELECT oid, nspname FROM pg_namespace WHERE nspname !~ '^(pg_|information_schema$)'),
objects (kind, name, owner, acl) AS (
  SELECT 'database', 'this', datdba, coalesce(datacl, acldefault('d', datdba)) FROM pg_database WHERE datname = current_database()
  UNION ALL SELECT 'schema', n.nspname, n.nspowner, coalesce(n.nspacl, acldefault('n', n.nspowner))
    FROM pg_namespace n JOIN spaces USING (oid)
  UNION ALL SELECT 'relation', s.nspname || '.' || c.relname || ':' || c.relkind::text || c.relrowsecurity, c.relowner,
      coalesce(c.relacl, acldefault(CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END::"char", c.relowner))
    FROM pg_class c JOIN spaces s ON s.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S') AND NOT c.relispartition
  UNION ALL SELECT 'column', s.nspname || '.' || c.relname || '.' || a.attname, c.relowner, a.attacl
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN spaces s ON s.oid = c.relnamespace WHERE a.attacl IS NOT NULL AND NOT c.relispartition
  UNION ALL SELECT 'function', p.oid::regprocedure::text || ':' || p.prosecdef, p.proowner, coalesce(p.proacl, acldefault('f', p.proowner))
    FROM pg_proc p JOIN spaces s ON s.oid = p.pronamespace
  UNION ALL SELECT 'type', s.nspname || '.' || t.typname, t.typowner, coalesce(t.typacl, acldefault('T', t.typowner))
    FROM pg_type t JOIN spaces s ON s.oid = t.typnamespace WHERE t.typtype IN ('e', 'd')
  UNION ALL SELECT 'default', coalesce(s.nspname, '') || ':' || d.defaclobjtype::text, d.defaclrole, d.defaclacl
    FROM pg_default_acl d LEFT JOIN spaces s ON s.oid = d.defaclnamespace
), described AS (
  SELECT kind, name || '>' || pg_get_userbyid(owner) || '>' || coalesce((SELECT string_agg(
      coalesce(r.rolname, 'PUBLIC') || '=' || a.privilege_type || a.is_grantable, ',' ORDER BY r.rolname, a.privilege_type)
    FROM aclexplode(acl) a LEFT JOIN pg_roles r ON r.oid = a.grantee), '') AS line FROM objects
) SELECT 'grants|' || kind || '|' || count(*) || '|' || md5(string_agg(line, '|' ORDER BY line COLLATE "C")) FROM described GROUP BY kind ORDER BY kind;
WITH spaces AS (SELECT oid, nspname FROM pg_namespace WHERE nspname IN ('public', 'pgboss')),
described (kind, line) AS (
  SELECT 'column', a.attrelid::regclass || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || a.attnotnull
      || a.attidentity::text || a.attgenerated::text || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN spaces s ON s.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p') AND NOT c.relispartition
  UNION ALL SELECT 'function', p.oid::regprocedure || md5(pg_get_functiondef(p.oid)) FROM pg_proc p JOIN spaces s ON s.oid = p.pronamespace WHERE p.prokind = 'f'
  UNION ALL SELECT 'trigger', pg_get_triggerdef(t.oid) || t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    JOIN spaces s ON s.oid = c.relnamespace WHERE NOT t.tgisinternal AND NOT c.relispartition
  UNION ALL SELECT 'index', pg_get_indexdef(i.indexrelid) || i.indisvalid || i.indisready FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid JOIN spaces s ON s.oid = c.relnamespace WHERE NOT c.relispartition
  -- Names only: a restore writes nested AND checks in a flatter but equal form.
  UNION ALL SELECT 'constraint', k.conrelid::regclass || '.' || k.conname || k.contype::text || k.convalidated FROM pg_constraint k
    JOIN spaces s ON s.oid = k.connamespace LEFT JOIN pg_class c ON c.oid = k.conrelid WHERE c.relispartition IS NOT TRUE
) SELECT 'definitions|' || kind || '|' || count(*) || '|' || md5(string_agg(line, '|' ORDER BY line COLLATE "C")) FROM described GROUP BY kind ORDER BY kind;
