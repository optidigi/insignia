-- migrate:up
-- A Method's price is in the store's own currency, which can be any currency Shopify offers. The application
-- checks the code against its list; here only its form is checked, as for accepted_quotes and purchases.
-- Images before this migration write only USD and EUR, so it is safe while they still serve.
ALTER TABLE public.method_catalog DROP CONSTRAINT method_catalog_amount_currency_check;
ALTER TABLE public.method_catalog ADD CONSTRAINT method_catalog_amount_currency_check
 CHECK (amount_currency ~ '^[A-Z]{3}$');

-- migrate:down
DO $down$
BEGIN
 IF EXISTS(SELECT 1 FROM public.method_catalog WHERE amount_currency NOT IN ('USD','EUR')) THEN
  RAISE EXCEPTION 'method prices in other currencies exist; down migration denied';
 END IF;
END $down$;
ALTER TABLE public.method_catalog DROP CONSTRAINT method_catalog_amount_currency_check;
ALTER TABLE public.method_catalog ADD CONSTRAINT method_catalog_amount_currency_check
 CHECK (amount_currency IN ('USD','EUR'));
