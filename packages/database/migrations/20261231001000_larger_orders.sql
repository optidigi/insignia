-- migrate:up
-- An order takes 64 customized lines (was 32) of 500,000 pieces each (was 10,000 together), as `BUYER_CART_CAPACITY`
-- in packages/contracts. Images before this one write less, so it is safe while they still serve.
ALTER TABLE public.accepted_quotes
  DROP CONSTRAINT accepted_quotes_customized_quantity_check,
  ADD CONSTRAINT accepted_quotes_customized_quantity_check CHECK (customized_quantity BETWEEN 1 AND 32000000);
ALTER TABLE public.quote_authorization_sets
  DROP CONSTRAINT quote_authorization_sets_member_carriers_check,
  ADD CONSTRAINT quote_authorization_sets_member_carriers_check
    CHECK (jsonb_typeof(member_carriers) = 'array' AND jsonb_array_length(member_carriers) BETWEEN 1 AND 64);
ALTER TABLE public.purchase_lines
  DROP CONSTRAINT purchase_lines_line_index_check,
  ADD CONSTRAINT purchase_lines_line_index_check CHECK (line_index BETWEEN 0 AND 63),
  DROP CONSTRAINT purchase_lines_quantity_check,
  ADD CONSTRAINT purchase_lines_quantity_check CHECK (quantity BETWEEN 1 AND 500000);
-- 64 designs with several placements make a priced proposal of about 300,000 bytes.
ALTER TABLE public.quote_proposals
  DROP CONSTRAINT quote_proposals_candidate_check,
  ADD CONSTRAINT quote_proposals_candidate_check CHECK (octet_length(candidate::text) <= 524288);

-- migrate:down
-- Fails once a larger order is stored: the old checks don't allow it.
ALTER TABLE public.quote_proposals
  DROP CONSTRAINT quote_proposals_candidate_check,
  ADD CONSTRAINT quote_proposals_candidate_check CHECK (octet_length(candidate::text) <= 262144);
ALTER TABLE public.purchase_lines
  DROP CONSTRAINT purchase_lines_quantity_check,
  ADD CONSTRAINT purchase_lines_quantity_check CHECK (quantity BETWEEN 1 AND 10000),
  DROP CONSTRAINT purchase_lines_line_index_check,
  ADD CONSTRAINT purchase_lines_line_index_check CHECK (line_index BETWEEN 0 AND 31);
ALTER TABLE public.quote_authorization_sets
  DROP CONSTRAINT quote_authorization_sets_member_carriers_check,
  ADD CONSTRAINT quote_authorization_sets_member_carriers_check
    CHECK (jsonb_typeof(member_carriers) = 'array' AND jsonb_array_length(member_carriers) BETWEEN 1 AND 32);
ALTER TABLE public.accepted_quotes
  DROP CONSTRAINT accepted_quotes_customized_quantity_check,
  ADD CONSTRAINT accepted_quotes_customized_quantity_check CHECK (customized_quantity BETWEEN 1 AND 10000);
