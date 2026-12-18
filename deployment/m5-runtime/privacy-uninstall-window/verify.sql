-- Read-only progress of every erasure decided under migration 88's new rule (README.md). Counts only, no identifiers.
\pset footer off
\pset tuples_only on
\pset format unaligned
\set ON_ERROR_STOP 1
\set VERBOSITY terse
SET default_transaction_read_only=on;
SET statement_timeout='30s';
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
-- Identifiers stay in this psql variable and must never be printed.
SELECT coalesce(array_agg(DISTINCT d.shop_id),'{}') AS decided FROM public.shop_privacy_successor_decisions d
 JOIN public.inbox_messages r ON r.id=d.privacy_inbox_id JOIN public.inbox_messages u ON u.id=d.uninstall_inbox_id
 WHERE u.collected_at>r.collected_at \gset
SELECT 'decided|shops|'||cardinality(:'decided'::text[]);
SELECT 'generations|'||state||'|'||count(*) FROM (
 SELECT CASE WHEN f.drained_at IS NOT NULL THEN 'drained' WHEN i.deactivated_at IS NULL THEN 'active' ELSE 'pending' END AS state
 FROM public.installation_generations i LEFT JOIN public.shop_privacy_finalization f
  ON f.shop_id=i.shop_id AND f.installation_generation=i.generation
 WHERE i.shop_id=ANY(:'decided'::text[])) generation GROUP BY state ORDER BY state;
SELECT 'identity|'||state||'|'||count(*) FROM (
 SELECT CASE WHEN shop_domain=shop_id||'.erased.invalid' AND shopify_shop_id IS NULL THEN 'erased' ELSE 'present' END AS state
 FROM public.shops WHERE shop_id=ANY(:'decided'::text[])) shop GROUP BY state ORDER BY state;
SELECT format('SELECT ''rows|%1$s|''||count(*) FROM public.%1$I WHERE shop_id=ANY(%2$L::text[]) HAVING count(*)>0',c.relname,:'decided')
FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='shop_id' AND NOT a.attisdropped
WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' ORDER BY c.relname \gexec
ROLLBACK;
