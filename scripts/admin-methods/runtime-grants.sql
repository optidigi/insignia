-- Apply as the schema operator, after the method_catalog migration.
BEGIN;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.method_catalog TO insignia_runtime;
COMMIT;
