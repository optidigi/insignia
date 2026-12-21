-- migrate:up
-- A discount (e.g. "Buy X get Y") may split one signed cart line into several order lines that carry the
-- identical cart-line v3 carrier (owner decision, 21 December 2026; docs/architecture/CART-LINE-V3.md).
-- Each order line stays one purchase line: PRIMARY KEY(purchase_id,line_id) keeps it unique, and refunds,
-- edit detection and labels keep naming the order line. One signed line index may now have several rows,
-- whose quantities sum to the ordered quantity of that index. Every row of one index is the same signed
-- economic line: the guard refuses a row whose product, variant or unit price differs from a row already
-- written for that index. Rows are written once, in the transaction that first binds the purchase.
-- Images before this migration never write a split index, so it is safe while they still serve.
ALTER TABLE public.purchase_lines DROP CONSTRAINT purchase_lines_purchase_id_set_id_line_index_key;
CREATE INDEX purchase_lines_signed_index ON public.purchase_lines(purchase_id,set_id,line_index);
CREATE FUNCTION public.guard_purchase_line_index() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM public.purchase_lines l WHERE l.purchase_id=NEW.purchase_id AND l.set_id=NEW.set_id
   AND l.line_index=NEW.line_index
   AND (l.product_id,l.variant_id,l.unit_price_minor) IS DISTINCT FROM (NEW.product_id,NEW.variant_id,NEW.unit_price_minor)) THEN
  RAISE EXCEPTION 'purchase lines of one signed index must be the same economic line' USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.guard_purchase_line_index() FROM PUBLIC;
CREATE TRIGGER purchase_lines_one_economic_line BEFORE INSERT ON public.purchase_lines FOR EACH ROW
 EXECUTE FUNCTION public.guard_purchase_line_index();

-- migrate:down
DO $down$
BEGIN
 IF EXISTS(SELECT 1 FROM public.purchase_lines GROUP BY purchase_id,set_id,line_index HAVING count(*)>1) THEN
  RAISE EXCEPTION 'split purchase lines exist; down migration denied';
 END IF;
END $down$;
DROP TRIGGER purchase_lines_one_economic_line ON public.purchase_lines;
DROP FUNCTION public.guard_purchase_line_index();
DROP INDEX public.purchase_lines_signed_index;
ALTER TABLE public.purchase_lines ADD CONSTRAINT purchase_lines_purchase_id_set_id_line_index_key UNIQUE(purchase_id,set_id,line_index);
