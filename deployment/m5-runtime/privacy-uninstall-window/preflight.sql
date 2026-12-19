-- Read-only preflight for migration 88 (README.md in this directory). Prints counts and reason codes only.
-- Works before the migration (ledger 87) and after it. The rule is written out here on purpose: before the
-- migration there is no function to call, and afterwards `rule_agrees` compares it with the installed one.
\pset footer off
\pset tuples_only on
\pset format unaligned
\set ON_ERROR_STOP 1
-- Terse errors never quote a statement, which would show shop identifiers.
\set VERBOSITY terse
SET default_transaction_read_only=on;
SET statement_timeout='30s';
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'ledger|'||count(*)||'|'||max(version) FROM public.schema_migrations;
SELECT to_regprocedure('public.shop_redact_follows_uninstall(uuid,uuid,text,bigint)') IS NOT NULL AS installed \gset
SELECT 'rule_installed|'||:'installed'::boolean;

-- One row per shop/redact receipt and reinstalled generation (2 or later) that has no erasure decision yet.
-- The result stays in a psql variable: it holds identifiers and must never be printed.
 WITH pair AS (
  SELECT r.inbox_id,r.shop_id,i.generation,i.activated_at,i.deactivated_at,i.external_installation_id,
   e.collected_at AS requested_at,s.current_generation=i.generation AS is_current,scope.generation_ceiling
  FROM public.customer_privacy_receipts r JOIN public.inbox_messages e ON e.id=r.inbox_id
  JOIN public.shops s ON s.shop_id=r.shop_id
  JOIN public.installation_generations i ON i.shop_id=r.shop_id AND i.generation>1
  LEFT JOIN public.uninstall_privacy_scopes scope ON scope.privacy_inbox_id=r.inbox_id AND scope.shop_id=r.shop_id
  WHERE r.operation IN ('SHOP_ERASURE_BLOCKED','SHOP_ERASURE_STAGED')
   AND NOT EXISTS(SELECT 1 FROM public.shop_privacy_successor_decisions d
     WHERE d.privacy_inbox_id=r.inbox_id AND d.shop_id=r.shop_id AND d.installation_generation=i.generation)
 ), proof AS (
  SELECT p.*,(SELECT count(*) FROM public.uninstall_destinations d JOIN public.uninstall_delivery_authority a USING(capability_digest)
     WHERE d.shop_id=p.shop_id AND d.installation_generation=p.generation) AS proofs,
   exact.inbox_id AS uninstall_id,exact.collected_at AS uninstalled_at,
   -- Generations through this one whose own generic uninstall did not arrive in their own window.
   (SELECT array_agg(i.generation) FROM public.installation_generations i
     WHERE i.shop_id=p.shop_id AND i.generation<=p.generation AND NOT EXISTS(
      SELECT 1 FROM public.generic_uninstall_scopes g JOIN public.inbox_messages e ON e.id=g.inbox_id
      WHERE g.shop_id=i.shop_id AND g.generation_ceiling=i.generation AND e.source='shopify'
       AND e.retention_class='shopify-webhook' AND e.installation_generation IS NULL
       AND e.collected_at BETWEEN i.activated_at AND p.requested_at)) AS no_generic
  FROM pair p LEFT JOIN LATERAL (
   SELECT a.inbox_id,u.collected_at FROM public.uninstall_destinations d
   JOIN public.uninstall_delivery_authority a USING(capability_digest) JOIN public.inbox_messages u ON u.id=a.inbox_id
   WHERE d.shop_id=p.shop_id AND d.installation_generation=p.generation
    AND d.external_installation_id=p.external_installation_id AND d.state IN ('dispatched','registered','retired')
   ORDER BY u.collected_at,a.inbox_id LIMIT 1) exact ON true
 ), judged AS (
  SELECT p.*,array_remove(ARRAY[
   CASE WHEN p.deactivated_at IS NULL THEN 'STILL_ACTIVE' END,
   CASE WHEN p.deactivated_at>clock_timestamp()-interval '48 hours' THEN 'GRACE_NOT_ELAPSED' END,
   CASE WHEN p.requested_at<p.activated_at THEN 'REQUEST_BEFORE_INSTALLATION' END,
   CASE WHEN p.generation_ceiling IS NULL OR p.generation>p.generation_ceiling THEN 'OUTSIDE_FROZEN_SCOPE' END,
   CASE WHEN p.proofs=0 THEN 'PRIVATE_PROOF_MISSING'
        WHEN p.uninstall_id IS NULL THEN 'PRIVATE_PROOF_NOT_EXACT'
        WHEN p.uninstalled_at>p.requested_at+interval '5 minutes' THEN 'PRIVATE_PROOF_TOO_LATE' END,
   CASE WHEN p.uninstalled_at>p.requested_at AND p.generation=ANY(p.no_generic) THEN 'GENERIC_UNINSTALL_MISSING' END,
   CASE WHEN p.uninstalled_at>p.requested_at AND p.generation>ANY(p.no_generic) THEN 'EARLIER_GENERIC_UNINSTALL_MISSING' END,
   CASE WHEN public.shop_privacy_has_open_data_request(p.shop_id) THEN 'OPEN_DATA_REQUEST' END,
   CASE WHEN EXISTS(SELECT 1 FROM public.shop_privacy_fences f WHERE f.shop_id=p.shop_id
     AND f.installation_generation=p.generation AND f.source_inbox_id<>p.inbox_id) THEN 'OTHER_REQUEST_FENCE' END
  ],NULL) AS reasons FROM proof p)
 SELECT coalesce(jsonb_agg(jsonb_build_object('privacy_id',j.inbox_id,'uninstall_id',j.uninstall_id,'shop',j.shop_id,
  'gen',j.generation,'is_current',j.is_current,'reasons',j.reasons,'verdict',
  CASE WHEN cardinality(j.reasons)>0 THEN 'HELD'
   WHEN j.uninstalled_at<=j.requested_at THEN 'SELECTED_BY_CURRENT_RULE' ELSE 'SELECTED_BY_NEW_RULE' END)),'[]') AS undecided
 FROM judged j \gset

SELECT 'verdict|'||v||'|'||(SELECT count(*) FROM jsonb_to_recordset(:'undecided'::jsonb) AS u(privacy_id uuid,uninstall_id uuid,shop text,gen bigint,is_current boolean,reasons text[],verdict text) WHERE u.verdict=v)
FROM unnest(ARRAY['SELECTED_BY_CURRENT_RULE','SELECTED_BY_NEW_RULE','HELD']) v;
SELECT 'held|'||reason||'|'||count(*) FROM jsonb_to_recordset(:'undecided'::jsonb) AS u(privacy_id uuid,uninstall_id uuid,shop text,gen bigint,is_current boolean,reasons text[],verdict text), unnest(u.reasons) reason GROUP BY reason ORDER BY reason;
-- Cases held only by something that ends on its own: the 48 hours, an open data request, or a proven uninstall whose
-- deactivation job has not run yet. The worker selects each one then.
SELECT 'held_for_now|'||count(*) FROM jsonb_to_recordset(:'undecided'::jsonb) AS u(privacy_id uuid,uninstall_id uuid,shop text,gen bigint,is_current boolean,reasons text[],verdict text) WHERE cardinality(u.reasons)>0
 AND u.reasons<@(ARRAY['GRACE_NOT_ELAPSED','OPEN_DATA_REQUEST']||CASE WHEN u.uninstall_id IS NOT NULL THEN ARRAY['STILL_ACTIVE'] ELSE '{}'::text[] END);
-- Shared settings are erased only when the selected generation is still the shop's latest.
SELECT 'selected|shops|'||count(DISTINCT shop)||E'\nselected|latest_generation|'||count(*) FILTER (WHERE is_current)
FROM jsonb_to_recordset(:'undecided'::jsonb) AS u(privacy_id uuid,uninstall_id uuid,shop text,gen bigint,is_current boolean,reasons text[],verdict text) WHERE verdict<>'HELD';
SELECT 'selected|earlier_generation_'||state||'|'||count(*) FROM (
 SELECT CASE WHEN f.drained_at IS NOT NULL THEN 'drained' WHEN t.shop_id IS NOT NULL THEN 'ready'
   WHEN i.deactivated_at IS NULL THEN 'active' ELSE 'without_authority' END AS state
 FROM (SELECT DISTINCT shop,gen FROM jsonb_to_recordset(:'undecided'::jsonb) AS u(privacy_id uuid,uninstall_id uuid,shop text,gen bigint,is_current boolean,reasons text[],verdict text) WHERE verdict<>'HELD') u
 JOIN public.installation_generations i ON i.shop_id=u.shop AND i.generation<u.gen
 LEFT JOIN public.shop_privacy_finalization_targets t ON t.shop_id=i.shop_id AND t.installation_generation=i.generation
 LEFT JOIN public.shop_privacy_finalization f ON f.shop_id=i.shop_id AND f.installation_generation=i.generation) earlier
GROUP BY state ORDER BY state;
-- Every table holding rows of a selected shop, including the proof rows that stay. An unexpected table means stop.
SELECT coalesce(array_agg(DISTINCT shop),'{}') AS selected FROM jsonb_to_recordset(:'undecided'::jsonb) AS u(privacy_id uuid,uninstall_id uuid,shop text,gen bigint,is_current boolean,reasons text[],verdict text) WHERE verdict<>'HELD' \gset
SELECT format('SELECT ''rows|%1$s|''||count(*) FROM public.%1$I WHERE shop_id=ANY(%2$L::text[]) HAVING count(*)>0',c.relname,:'selected')
FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='shop_id' AND NOT a.attisdropped
WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' ORDER BY c.relname \gexec
\if :installed
SELECT 'rule_agrees|'||NOT EXISTS(SELECT 1 FROM jsonb_to_recordset(:'undecided'::jsonb) AS u(privacy_id uuid,uninstall_id uuid,shop text,gen bigint,is_current boolean,reasons text[],verdict text) WHERE u.uninstall_id IS NOT NULL
 AND public.shop_redact_follows_uninstall(u.privacy_id,u.uninstall_id,u.shop,u.gen)
  IS DISTINCT FROM NOT u.reasons && ARRAY['PRIVATE_PROOF_TOO_LATE','GENERIC_UNINSTALL_MISSING','EARLIER_GENERIC_UNINSTALL_MISSING']);
\endif
ROLLBACK;
