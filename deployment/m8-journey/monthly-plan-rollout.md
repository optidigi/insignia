# Shopify monthly plans

The [entitlement candidate](monthly-plan-entitlement-policy-candidate.json) maps three Shopify App Pricing handles. The deployed policy is `INSIGNIA_M5_ENTITLEMENT_POLICY_JSON` in infra's [Compose file](https://github.com/Optidigi/infra/blob/main/apps/insignia/compose.yaml).

| Shopify handle | Display name | Provider billing | Insignia access |
| --- | --- | --- | --- |
| `insignia-free` | Insignia Free | Free | Everything in the designer on one live product: placements, print methods, price rules, production options and required artwork before checkout. Per-order original artwork downloads and per-order production sheets |
| `insignia-standard` | Insignia Standard | USD 49.99 every 30 days | Everything in Free across the whole catalog |
| `insignia-pro` | Insignia Pro | USD 69.99 every 30 days | Standard plus artwork after checkout, setup copying across products, and batch artwork ZIP downloads and batch production sheets |

A plan in the policy can also have:

| Field | Meaning |
| --- | --- |
| `includedProducts` | How many customizable products it includes, 1 to 1000. Left out: no limit |
| `name`, `monthlyAmount` | What Billing calls it and its price in USD, such as `"49.99"`. The three plans above have these in the application |

**Don't add these fields to the deployed policy while a server from before [#1332](https://github.com/Optidigi/insignia/issues/1332) runs or may be put back.** That server refuses a policy with a field it doesn't know, and then no shopper can open the Designer. Until then nothing has to change: `m5.one-product` on Free means one product to every server. Keep that feature on Free after that too, as long as such a server may be put back, because it reads its absence as no limit. An older server can't limit any other plan, so add one with a number only after that.

In Shopify Partner Dashboard, open **Distribution → Manage listing → Published languages → Pricing content**. Configure Free as free and the paid prices as monthly. Verify the exact handles against the Partner observation and each listing locale's descriptions. Keep any subscribed legacy annual contract readable through its actual effective period. Removing the annual option from Shopify's current selector is a provider plan change.

After a change to a plan or price, check on a development store that every switch between the plans works at no charge, that Billing shows the price and any pending change, and that the features fit the plan.

## Downgrade

- **To Free.** One product stays. The first publish on Free reserves its product. A store with more live products keeps its best seller, unless the merchant chooses another under Products, also in advance while Shopify still reports the change as pending. Until the change takes effect, nothing changes for buyers.
- **The other products** stay published and still require customization, so nobody can buy them plain. They can't be customized until the merchant chooses them, upgrades or changes them in Shopify.
- **From Pro.** New designs need their artwork before checkout again. The merchant can publish existing setups again without artwork after checkout.
- Carts that are already signed, orders, stored artwork and the links to complete orders keep working.
