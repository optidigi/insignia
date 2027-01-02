# Shopify monthly plans

The [entitlement candidate](monthly-plan-entitlement-policy-candidate.json) maps the Shopify App Pricing handles of the [three plans](../../docs/specification.md#66-recurring-only-commercial-contract) to features. The deployed policy is `INSIGNIA_M5_ENTITLEMENT_POLICY_JSON` in infra's [Compose file](https://github.com/Optidigi/infra/blob/main/apps/insignia/compose.yaml). Change the mapping in this repository and `PLAN_FEATURES` in [`provider-policy.ts`](../../packages/application/src/entitlement/provider-policy.ts), which usage events use, before infra's copy.

Each plan names its number of products or says that it has no limit. Web doesn't start with a policy that leaves it open. **So such a policy means about 5 minutes offline:** infra's deploy replaces the running web first, waits up to 300 seconds while the new one crashes, then goes back and marks the image as rejected. Put the complete policy in infra before the first image that checks it, and don't put an older policy back while such an image runs.

| Field | Meaning |
| --- | --- |
| `includedProducts` | How many customizable products the plan includes, 1 to 1000 |
| The feature `m5.unlimited-products` | No limit, instead of the number |
| `name`, `monthlyAmount` | Optional: what Billing calls it and its price in USD, such as `"49.99"`. The three plans have these in the application |

Infra's `INSIGNIA_M5_FEATURES_JSON` is read only by the rollback servers up to `cddf4ee6`. Keep it until none of them is a rollback target.

In Shopify Partner Dashboard, open **Distribution → Manage listing → Published languages → Pricing content**. Configure Free as free and the paid prices as monthly. Verify the exact handles against the Partner observation and each listing locale's descriptions. Keep any subscribed legacy annual contract readable through its actual effective period. Removing the annual option from Shopify's current selector is a provider plan change.

After a change to a plan or price, check on a development store that every switch between the plans works at no charge, that Billing shows the price and any pending change, and that the features fit the plan.

## Downgrade

- **To Free.** One product stays. The first publish on Free reserves its product. A store with more live products keeps its best seller, unless the merchant chooses another under Products, also in advance while Shopify still reports the change as pending. Until the change takes effect, nothing changes for buyers.
- **The other products** stay published and still require customization, so nobody can buy them plain. They can't be customized until the merchant chooses them, upgrades or changes them in Shopify.
- **From Pro.** New designs need their artwork before checkout again. The merchant can publish existing setups again without artwork after checkout.
- Carts that are already signed, orders, stored artwork and the links to complete orders keep working.
