-- Read-only. Every privilege on schema pgboss and its relations, columns, functions and types that a role
-- other than the object's owner holds, one line each. The standard ACL digests cover only schema public
-- (functions, relations, columns) or the whole database (memberships, schemas), so compare this output
-- before and after a queue schema change. A NULL ACL is read as PostgreSQL's default (PUBLIC may execute
-- a function or use a type). Run as the schema owner: psql -X -At -f deployment/m5-runtime/queue-acl.sql
SELECT line FROM (
  SELECT 'schema|pgboss|' || coalesce(r.rolname, 'PUBLIC') || '|'
           || string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) AS line
  FROM pg_namespace n
  CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
  LEFT JOIN pg_roles r ON r.oid = a.grantee
  WHERE n.nspname = 'pgboss' AND a.grantee <> n.nspowner
  GROUP BY r.rolname
  UNION ALL
  SELECT 'relation|' || c.relname || '|' || coalesce(r.rolname, 'PUBLIC') || '|'
           || string_agg(a.privilege_type, ',' ORDER BY a.privilege_type)
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
  LEFT JOIN pg_roles r ON r.oid = a.grantee
  WHERE n.nspname = 'pgboss' AND a.grantee <> c.relowner
  GROUP BY c.relname, r.rolname
  UNION ALL
  SELECT 'column|' || c.relname || '.' || att.attname || '|' || coalesce(r.rolname, 'PUBLIC') || '|'
           || string_agg(a.privilege_type, ',' ORDER BY a.privilege_type)
  FROM pg_attribute att
  JOIN pg_class c ON c.oid = att.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(att.attacl) a
  LEFT JOIN pg_roles r ON r.oid = a.grantee
  WHERE n.nspname = 'pgboss'
  GROUP BY c.relname, att.attname, r.rolname
  UNION ALL
  SELECT 'function|' || p.oid::regprocedure::text || '|' || coalesce(r.rolname, 'PUBLIC') || '|'
           || string_agg(a.privilege_type, ',' ORDER BY a.privilege_type)
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  LEFT JOIN pg_roles r ON r.oid = a.grantee
  WHERE n.nspname = 'pgboss' AND a.grantee <> p.proowner
  GROUP BY p.oid, r.rolname
  UNION ALL
  SELECT 'type|' || t.typname || '|' || coalesce(r.rolname, 'PUBLIC') || '|'
           || string_agg(a.privilege_type, ',' ORDER BY a.privilege_type)
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  CROSS JOIN LATERAL aclexplode(coalesce(t.typacl, acldefault('T', t.typowner))) a
  LEFT JOIN pg_roles r ON r.oid = a.grantee
  WHERE n.nspname = 'pgboss' AND t.typtype IN ('e', 'd', 'b', 'r', 'm') AND a.grantee <> t.typowner
  GROUP BY t.typname, r.rolname
) grants
ORDER BY line;
