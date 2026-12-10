-- migrate:up
-- Only cut-off-bound issuances require confirmation of their first durable commit.
ALTER TABLE public.quote_authorization_sets
  ADD COLUMN requires_issuance_confirmation boolean NOT NULL DEFAULT false;

CREATE TABLE public.quote_issuance_confirmations (
  set_id uuid PRIMARY KEY REFERENCES public.quote_authorization_sets(set_id),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  commit_observed_at timestamptz NOT NULL CHECK (isfinite(commit_observed_at) AND commit_observed_at < expires_at)
);

-- Preserve existing grants and hide unconfirmed carriers from the web LOGIN even on an older reader.
ALTER TABLE public.quote_authorization_sets ENABLE ROW LEVEL SECURITY;
CREATE POLICY quote_authorization_existing_access ON public.quote_authorization_sets USING (true);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_runtime') THEN
    GRANT SELECT, INSERT ON public.quote_issuance_confirmations TO insignia_runtime;
    CREATE POLICY quote_authorization_confirmed_for_web ON public.quote_authorization_sets
      AS RESTRICTIVE FOR SELECT TO insignia_runtime USING (
        NOT requires_issuance_confirmation OR EXISTS (
          SELECT 1 FROM public.quote_issuance_confirmations c WHERE c.set_id=quote_authorization_sets.set_id
        )
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.read_purchase_offer_history(p_shop text,p_generation bigint,p_quote uuid,p_set uuid)
RETURNS TABLE(quote_value jsonb,set_id uuid,key_id integer,public_key_fingerprint text,
 first_valid_day integer,last_valid_day integer,valid_through_day integer,envelope_carrier text,
 member_carriers jsonb,public_key bytea,original_generation text,activated_at timestamptz,
 deactivated_at timestamptz,revoked_at timestamptz,issued_at timestamptz,issued_day integer,
 shop_timezone text,payload jsonb,collected_at timestamptz,expires_at timestamptz,erased_at timestamptz,
 desired_request jsonb,created_at timestamptz,retain_private_until timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT q.quote_value,a.set_id,a.key_id,a.public_key_fingerprint,a.first_valid_day,a.last_valid_day,
 a.valid_through_day,a.envelope_carrier,a.member_carriers,k.public_key,q.installation_generation::text,
 i.activated_at,i.deactivated_at,k.revoked_at,r.issued_at,r.issued_day,r.shop_timezone,
 CASE WHEN p.expires_at>clock_timestamp() AND i.deactivated_at IS NULL AND q.installation_generation=p_generation THEN p.payload END,
 p.collected_at,p.expires_at,p.erased_at,
 CASE WHEN p.collected_at IS NULL AND legacy.retain_private_until>clock_timestamp() AND i.deactivated_at IS NULL AND q.installation_generation=p_generation THEN legacy.desired_request END,
 COALESCE(buyer.created_at,legacy.created_at),legacy.retain_private_until
 FROM public.accepted_quotes q
 JOIN public.quote_authorization_sets a ON a.quote_id=q.quote_id AND a.shop_id=q.shop_id AND a.installation_generation=q.installation_generation
 JOIN public.installation_generations i ON i.shop_id=q.shop_id AND i.generation=q.installation_generation
 JOIN public.signing_keys k ON k.shop_id=a.shop_id AND k.installation_generation=a.installation_generation AND k.authorization_generation=a.authorization_generation AND k.key_id=a.key_id
 LEFT JOIN public.quote_authorization_renewals r ON r.set_id=a.set_id
 LEFT JOIN public.purchase_offer_payloads p ON p.shop_id=q.shop_id AND p.installation_generation=q.installation_generation AND p.quote_id=q.quote_id
 LEFT JOIN public.buyer_quote_ownership o ON o.shop_id=q.shop_id AND o.installation_generation=q.installation_generation AND o.quote_id=q.quote_id
 LEFT JOIN public.quote_proposals legacy ON legacy.shop_id=o.shop_id AND legacy.installation_generation=o.installation_generation AND legacy.proposal_id=o.proposal_id
 LEFT JOIN public.buyer_sessions buyer ON buyer.session_id=legacy.session_id AND buyer.shop_id=legacy.shop_id AND buyer.installation_generation=legacy.installation_generation
 WHERE q.shop_id=p_shop AND q.quote_id=p_quote AND a.set_id=p_set
 AND (NOT a.requires_issuance_confirmation OR EXISTS(
   SELECT 1 FROM public.quote_issuance_confirmations c WHERE c.set_id=a.set_id))
 AND EXISTS(SELECT 1 FROM public.shops s JOIN public.installation_generations current_i ON current_i.shop_id=s.shop_id AND current_i.generation=s.current_generation
 WHERE s.shop_id=p_shop AND s.current_generation=p_generation AND current_i.deactivated_at IS NULL)
$$;

-- migrate:down
-- Removing the guard with unconfirmed payloads would disclose their carriers.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.quote_authorization_sets a
    WHERE a.requires_issuance_confirmation AND NOT EXISTS (
      SELECT 1 FROM public.quote_issuance_confirmations c WHERE c.set_id=a.set_id
    )
  ) THEN
    RAISE EXCEPTION 'cannot remove quote issuance guards while unconfirmed sets exist';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.read_purchase_offer_history(p_shop text,p_generation bigint,p_quote uuid,p_set uuid)
RETURNS TABLE(quote_value jsonb,set_id uuid,key_id integer,public_key_fingerprint text,
 first_valid_day integer,last_valid_day integer,valid_through_day integer,envelope_carrier text,
 member_carriers jsonb,public_key bytea,original_generation text,activated_at timestamptz,
 deactivated_at timestamptz,revoked_at timestamptz,issued_at timestamptz,issued_day integer,
 shop_timezone text,payload jsonb,collected_at timestamptz,expires_at timestamptz,erased_at timestamptz,
 desired_request jsonb,created_at timestamptz,retain_private_until timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT q.quote_value,a.set_id,a.key_id,a.public_key_fingerprint,a.first_valid_day,a.last_valid_day,
 a.valid_through_day,a.envelope_carrier,a.member_carriers,k.public_key,q.installation_generation::text,
 i.activated_at,i.deactivated_at,k.revoked_at,r.issued_at,r.issued_day,r.shop_timezone,
 CASE WHEN p.expires_at>clock_timestamp() AND i.deactivated_at IS NULL AND q.installation_generation=p_generation THEN p.payload END,
 p.collected_at,p.expires_at,p.erased_at,
 CASE WHEN p.collected_at IS NULL AND legacy.retain_private_until>clock_timestamp() AND i.deactivated_at IS NULL AND q.installation_generation=p_generation THEN legacy.desired_request END,
 COALESCE(buyer.created_at,legacy.created_at),legacy.retain_private_until
 FROM public.accepted_quotes q
 JOIN public.quote_authorization_sets a ON a.quote_id=q.quote_id AND a.shop_id=q.shop_id AND a.installation_generation=q.installation_generation
 JOIN public.installation_generations i ON i.shop_id=q.shop_id AND i.generation=q.installation_generation
 JOIN public.signing_keys k ON k.shop_id=a.shop_id AND k.installation_generation=a.installation_generation AND k.authorization_generation=a.authorization_generation AND k.key_id=a.key_id
 LEFT JOIN public.quote_authorization_renewals r ON r.set_id=a.set_id
 LEFT JOIN public.purchase_offer_payloads p ON p.shop_id=q.shop_id AND p.installation_generation=q.installation_generation AND p.quote_id=q.quote_id
 LEFT JOIN public.buyer_quote_ownership o ON o.shop_id=q.shop_id AND o.installation_generation=q.installation_generation AND o.quote_id=q.quote_id
 LEFT JOIN public.quote_proposals legacy ON legacy.shop_id=o.shop_id AND legacy.installation_generation=o.installation_generation AND legacy.proposal_id=o.proposal_id
 LEFT JOIN public.buyer_sessions buyer ON buyer.session_id=legacy.session_id AND buyer.shop_id=legacy.shop_id AND buyer.installation_generation=legacy.installation_generation
 WHERE q.shop_id=p_shop AND q.quote_id=p_quote AND a.set_id=p_set
 AND EXISTS(SELECT 1 FROM public.shops s JOIN public.installation_generations current_i ON current_i.shop_id=s.shop_id AND current_i.generation=s.current_generation
 WHERE s.shop_id=p_shop AND s.current_generation=p_generation AND current_i.deactivated_at IS NULL)
$$;

DROP POLICY IF EXISTS quote_authorization_confirmed_for_web ON public.quote_authorization_sets;
DROP POLICY quote_authorization_existing_access ON public.quote_authorization_sets;
ALTER TABLE public.quote_authorization_sets DISABLE ROW LEVEL SECURITY;
DROP TABLE public.quote_issuance_confirmations;
ALTER TABLE public.quote_authorization_sets DROP COLUMN requires_issuance_confirmation;
