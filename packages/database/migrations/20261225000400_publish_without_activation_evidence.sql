-- migrate:up
-- Web checks the store itself before a publish goes live and writes no evidence of it any more. Images before this one
-- still do, so m5_activation_evidence stays.
DROP TRIGGER m5_activation_binding_guard ON public.m4_publication_progress;
DROP FUNCTION public.enforce_m5_activation_binding();
ALTER TABLE public.m4_publication_progress DROP CONSTRAINT m4_publication_progress_check;

-- migrate:down
LOCK TABLE public.m4_publication_progress IN ACCESS EXCLUSIVE MODE;
UPDATE public.m4_publication_progress SET activation_evidence = 'none', version = version + 1
  WHERE phase = 'active' AND activation_evidence IS NULL;
ALTER TABLE public.m4_publication_progress
  ADD CONSTRAINT m4_publication_progress_check CHECK (phase <> 'active' OR activation_evidence IS NOT NULL);
CREATE FUNCTION public.enforce_m5_activation_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.phase = 'active' AND OLD.phase <> 'active' AND NOT EXISTS (
    SELECT 1 FROM m5_activation_evidence e JOIN publication_operations o USING (shop_id, config_id, operation_id)
    JOIN installation_generations i ON i.shop_id=o.shop_id AND i.generation=o.installation_generation
    JOIN product_configs c ON c.shop_id=o.shop_id AND c.config_id=o.config_id
    WHERE e.shop_id=NEW.shop_id AND e.config_id=NEW.config_id AND e.operation_id=NEW.operation_id
      AND e.evidence_digest=NEW.activation_evidence AND e.revision_id=o.revision_id
      AND e.operation_sequence=o.operation_sequence AND e.operation_sequence=c.publication_sequence
      AND e.installation_generation=o.installation_generation AND e.authorization_generation=i.authorization_generation
      AND e.authorization_epoch=i.authorization_epoch
  ) THEN RAISE EXCEPTION 'M5 activation evidence binding missing' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER m5_activation_binding_guard BEFORE UPDATE ON public.m4_publication_progress
  FOR EACH ROW EXECUTE FUNCTION public.enforce_m5_activation_binding();
