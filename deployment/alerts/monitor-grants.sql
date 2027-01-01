-- Template for separately authorized DBA action; no role/password is created here.
-- Supply psql -v monitor_role=<dedicated existing SELECT-only role>.
-- Never grant runtime/owner membership, INSERT/UPDATE/DELETE, or payload columns.
GRANT USAGE ON SCHEMA public TO :"monitor_role";
GRANT EXECUTE ON FUNCTION public.uninstall_privacy_status() TO :"monitor_role";
GRANT SELECT (state,available_at,lease_until,purge_after,erasure_state) ON public.outbox_events TO :"monitor_role";
GRANT SELECT (state,received_at,lease_until,purge_after,erasure_state) ON public.inbox_messages TO :"monitor_role";
GRANT SELECT (state,expires_at,retry_at,collected_at,claim_until,quarantine_cleaned_at,upload_until,shop_id,installation_generation) ON public.artwork_assets TO :"monitor_role";
GRANT SELECT (state,updated_at,abandon_at,asset_id,shop_id,installation_generation) ON public.merchant_preview_assets TO :"monitor_role";
GRANT SELECT (shop_id,current_generation) ON public.shops TO :"monitor_role";
GRANT SELECT (shop_id,generation,deactivated_at) ON public.installation_generations TO :"monitor_role";
GRANT SELECT (asset_id) ON public.config_revision_preview_assets TO :"monitor_role";
-- UUID-only security-barrier view; never grant raw merchant draft access.
GRANT SELECT (asset_id) ON public.merchant_preview_draft_references TO :"monitor_role";
GRANT SELECT (expires_at,erased_at,shop_id,installation_generation) ON public.purchase_offer_payloads,public.purchase_design_payloads TO :"monitor_role";
GRANT SELECT (kind,expires_at,erased_at,shop_id,installation_generation) ON public.purchase_artwork_events TO :"monitor_role";
-- Installations whose order data must be gone: identifiers only.
GRANT SELECT ON public.order_data_ended TO :"monitor_role";
GRANT SELECT (expires_at,shop_id,installation_generation) ON public.buyer_sessions TO :"monitor_role";
GRANT SELECT (expires_at) ON public.design_drafts TO :"monitor_role";
GRANT SELECT (facts_erased_at,forget_after) ON public.webhook_obligation_facts TO :"monitor_role";
-- Publishes that are not live yet: identifiers and the time of the last step only.
GRANT SELECT ON public.unfinished_publications TO :"monitor_role";
GRANT SELECT (retain_private_until) ON public.quote_proposals TO :"monitor_role";
-- Erased stores that PostHog still has to delete: only since when.
GRANT SELECT (requested_at) ON public.analytics_deletions TO :"monitor_role";
-- Website visitors whom PostHog still has to delete: only since when.
GRANT SELECT (agreed_at,withdrawn_at,deleted_at) ON public.site_visitors TO :"monitor_role";
-- Stores for which Shopify can't be reached: only when their orders were last read.
GRANT SELECT (shop_id,installation_generation,window_until,next_attempt_at,last_error_class) ON public.purchase_reconciliation_cursors TO :"monitor_role";

-- Customer artwork authority remains private; monitoring receives lifecycle metadata only.
GRANT SELECT (state,created_at,claimed_at) ON public.customer_artwork_notifications TO :"monitor_role";
GRANT SELECT (expires_at,shop_id,installation_generation) ON public.customer_artwork_grants TO :"monitor_role";
