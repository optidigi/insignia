# Entitlement policies and database grants

The running and rollback releases are listed in `packages/shopify/src/runtime-release-profile.ts` ([adding one](../m5-runtime/README.md#adding-a-release-profile)). The current handle-to-feature mapping is [monthly-plan-entitlement-policy-candidate.json](monthly-plan-entitlement-policy-candidate.json).

`web-base-runtime-grants.sql` gives a new web login its first permissions; `web-runtime-grants.sql` extends them. These files and `merchant-preview-runtime-grants.sql` supply restricted database-role responsibilities, exercised by the actual PostgreSQL role tests. Preserve those permissions and applied-schema identities.

Current service deployment and recovery belong in the [runtime procedure](../m5-runtime/README.md), [inspector procedure](../artwork-inspector/README.md) and [delivery state](../../docs/delivery/state.md). The inspector is packaged and verified by `deployment/artwork-inspector`; obsolete mutable-checkout units, connection samples and settled app-change proposals were removed. Recover dated observations and proposed effects from [fixed Git history](https://github.com/Optidigi/insignia/tree/9d69dd5f440a383400e6e8af3bb93678d66f3b9f/deployment/m8-journey), rather than replaying their instructions.
