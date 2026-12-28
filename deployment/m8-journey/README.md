# Entitlement policies and database grants

The running and rollback releases are listed in `packages/shopify/src/runtime-release-profile.ts` ([adding one](../m5-runtime/README.md#adding-a-release-profile)). The current handle-to-feature mapping is [monthly-plan-entitlement-policy-candidate.json](monthly-plan-entitlement-policy-candidate.json).

`web-base-runtime-grants.sql` gives a new web login its first permissions; `web-runtime-grants.sql` extends them. These files and `merchant-preview-runtime-grants.sql` supply restricted database-role responsibilities, exercised by the actual PostgreSQL role tests. Preserve those permissions and applied-schema identities.
