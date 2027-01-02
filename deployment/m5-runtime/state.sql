\pset footer off
\set ON_ERROR_STOP 1
SET default_transaction_read_only=on;
SELECT 'ledger|'||count(*)||'|'||max(version) FROM schema_migrations;
-- per-shop counts for every public table with shop_id
SELECT format('SELECT ''pershop|%s|''||left(coalesce(shop_id::text,''<null>''),8)||''|''||count(*) FROM public.%I GROUP BY shop_id', c.table_name, c.table_name)
FROM information_schema.columns c JOIN pg_tables t ON t.schemaname='public' AND t.tablename=c.table_name
WHERE c.table_schema='public' AND c.column_name='shop_id' ORDER BY c.table_name \gexec
-- totals for every table
SELECT format('SELECT ''total|%s|''||count(*) FROM %I.%I', n.nspname||'.'||c.relname, n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname IN ('public','pgboss') ORDER BY 1 \gexec
-- shop identity
SELECT 'shopident|'||left(shop_id,8)||'|domain='||(shop_domain IS NOT NULL)||'|shopify_id='||(shopify_shop_id IS NOT NULL)||'|cur_gen='||coalesce(current_generation::text,'-') FROM shops ORDER BY shop_id;
SELECT 'generation|'||left(shop_id,8)||'|'||generation||'|deact='||(deactivated_at IS NOT NULL)||'|ext_tokenised='||(external_installation_id NOT LIKE 'gid://%') FROM installation_generations ORDER BY shop_id, generation;
-- generic app/uninstalled receipts by state
SELECT 'generic|'||e.state||'|'||e.erasure_state||'|'||count(*) FROM generic_uninstall_scopes g JOIN inbox_messages e ON e.id=g.inbox_id GROUP BY e.state, e.erasure_state ORDER BY 1;
SELECT 'generic_dispositions|'||count(*) FROM generic_uninstall_dispositions;
SELECT 'inbox|'||source||'|'||retention_class||'|'||state||'|'||erasure_state||'|'||count(*) FROM inbox_messages GROUP BY source,retention_class,state,erasure_state ORDER BY 1;
-- privacy receipts, scopes, recoveries, fences, finalizer
SELECT 'receipt|'||left(shop_id,8)||'|'||operation||'|'||count(*) FROM customer_privacy_receipts GROUP BY shop_id, operation ORDER BY 1;
SELECT 'scope|'||left(shop_id,8)||'|ceiling='||generation_ceiling||'|'||observation_kind FROM uninstall_privacy_scopes ORDER BY 1;
SELECT 'recovery|'||left(shop_id,8)||'|gen='||installation_generation FROM uninstall_privacy_recoveries ORDER BY 1;
SELECT 'fence|'||left(shop_id,8)||'|gen='||installation_generation FROM shop_privacy_fences ORDER BY 1;
SELECT 'target|'||left(coalesce(shop_id,'<null>'),8)||'|gen='||coalesce(installation_generation::text,'-') FROM shop_privacy_finalization_targets ORDER BY 1;
SELECT 'finalization|'||left(shop_id,8)||'|gen='||installation_generation||'|drained='||(drained_at IS NOT NULL) FROM shop_privacy_finalization ORDER BY 1;
SELECT to_regclass('public.shop_privacy_successor_decisions') IS NOT NULL AS has_succ \gset
\if :has_succ
SELECT 'successor|'||left(shop_id,8)||'|gen='||installation_generation FROM shop_privacy_successor_decisions ORDER BY 1;
\else
SELECT 'successor|table-absent';
\endif
SELECT 'status|'||public.uninstall_privacy_status()::text;
SELECT 'blocked_count|'||public.blocked_shop_privacy_count();
-- ACL digests (same formulas as the guarded-migration baseline)
SELECT 'digest|functions|'||md5(string_agg(p.oid::regprocedure::text||':'||pg_get_userbyid(p.proowner)||':'||p.prosecdef||':'||coalesce(p.proacl::text,''), '|' ORDER BY p.oid::regprocedure::text)) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public';
SELECT 'digest|relations|'||md5(string_agg(c.relname||':'||c.relkind::text||':'||pg_get_userbyid(c.relowner)||':'||coalesce(c.relacl::text,''), '|' ORDER BY c.relname)) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public';
SELECT 'digest|columns|'||md5(string_agg(a.attrelid::regclass::text||'.'||a.attname||':'||a.attacl::text, '|' ORDER BY a.attrelid::regclass::text, a.attname)) FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND a.attacl IS NOT NULL;
SELECT 'digest|memberships|'||md5(string_agg(r.rolname||'>'||m.rolname, '|' ORDER BY r.rolname, m.rolname)) FROM pg_auth_members am JOIN pg_roles r ON r.oid=am.roleid JOIN pg_roles m ON m.oid=am.member;
SELECT 'digest|schemas|'||md5(string_agg(nspname||':'||coalesce(nspacl::text,''), '|' ORDER BY nspname)) FROM pg_namespace;
SELECT 'priv|'||r.rolname||'|cover='||has_function_privilege(r.oid,'public.cover_generic_uninstall_cleanup(integer)','EXECUTE')||'|recover='||has_function_privilege(r.oid,'public.recover_pending_uninstall_privacy(integer)','EXECUTE')||'|status='||has_function_privilege(r.oid,'public.uninstall_privacy_status()','EXECUTE')||'|finalize='||has_function_privilege(r.oid,'public.finalize_pending_shop_privacy(integer)','EXECUTE')||'|targets='||has_table_privilege(r.oid,'public.shop_privacy_finalization_targets','SELECT') FROM pg_roles r WHERE r.rolname LIKE 'insignia%' ORDER BY r.rolname;
