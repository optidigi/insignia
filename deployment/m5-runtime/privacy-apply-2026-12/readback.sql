\set ON_ERROR_STOP 1
\pset footer off
SET default_transaction_read_only=on;
SELECT 'ledger|'||count(*)||'|'||max(version) FROM schema_migrations;
SELECT 'fn|compact|'||md5(prosrc)||'|secdef='||prosecdef||'|cfg='||coalesce(proconfig::text,'')||'|acl='||coalesce(proacl::text,'')||'|owner='||pg_get_userbyid(proowner) FROM pg_proc WHERE oid='public.compact_erased_shopify_delivery(uuid)'::regprocedure;
SELECT 'fn|records_topic|'||(prosrc LIKE '%shopify_expired_transport%') FROM pg_proc WHERE oid='public.compact_erased_shopify_delivery(uuid)'::regprocedure;
SELECT 'digest|functions|'||md5(string_agg(p.oid::regprocedure::text||':'||pg_get_userbyid(p.proowner)||':'||p.prosecdef||':'||coalesce(p.proacl::text,''), '|' ORDER BY p.oid::regprocedure::text)) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public';
SELECT 'digest|relations|'||md5(string_agg(c.relname||':'||c.relkind::text||':'||pg_get_userbyid(c.relowner)||':'||coalesce(c.relacl::text,''), '|' ORDER BY c.relname)) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public';
SELECT 'digest|columns|'||md5(string_agg(a.attrelid::regclass::text||'.'||a.attname||':'||a.attacl::text, '|' ORDER BY a.attrelid::regclass::text, a.attname)) FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND a.attacl IS NOT NULL;
SELECT 'digest|memberships|'||md5(string_agg(r.rolname||'>'||m.rolname, '|' ORDER BY r.rolname, m.rolname)) FROM pg_auth_members am JOIN pg_roles r ON r.oid=am.roleid JOIN pg_roles m ON m.oid=am.member;
SELECT 'digest|schemas|'||md5(string_agg(nspname||':'||coalesce(nspacl::text,''), '|' ORDER BY nspname)) FROM pg_namespace;
SELECT 'priv|'||r.rolname||'|compact='||has_function_privilege(r.oid,'public.compact_erased_shopify_delivery(uuid)','EXECUTE')||'|obligations='||has_function_privilege(r.oid,'public.pending_shopify_webhook_obligations(integer)','EXECUTE')||'|transport_sel='||has_table_privilege(r.oid,'public.shopify_expired_transport','SELECT') FROM pg_roles r WHERE r.rolname LIKE 'insignia%' ORDER BY 1;
SELECT 'transport|'||topic||'|digest='||(domain_digest IS NOT NULL)||'|'||count(*) FROM shopify_expired_transport GROUP BY topic, domain_digest IS NOT NULL ORDER BY 1;
SELECT 'facts_total|'||count(*) FROM webhook_obligation_facts;
SELECT 'gap_i|'||count(*) FROM webhook_obligation_facts w WHERE NOT EXISTS(SELECT 1 FROM shopify_webhook_deliveries d WHERE d.inbox_id=w.inbox_id) AND NOT EXISTS(SELECT 1 FROM shopify_expired_transport x WHERE x.inbox_id=w.inbox_id);
