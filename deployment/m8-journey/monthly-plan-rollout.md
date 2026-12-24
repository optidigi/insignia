# Shopify monthly plans

The [entitlement candidate](monthly-plan-entitlement-policy-candidate.json) maps three Shopify App Pricing handles. It is a release input. The deployed policy is `INSIGNIA_M5_ENTITLEMENT_POLICY_JSON` in infra's [Compose file](https://github.com/Optidigi/infra/blob/main/apps/insignia/compose.yaml).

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

Qualify the migrated and rebuilt release on the allocated dev store before enabling the policy for merchants. Verify the exact $0 provider observations for the Free, Standard, and Pro handles. Shopify's accepted price and plan changes must be read back through the application, including scheduled versus effective downgrades. Check each tier's storefront and merchant controls and repeat the $30 reviewer purchase through checkout.

## Downgrade and publishing

The first successful Free publication command reserves its product under the current installation lock. When a published catalog already exists, the best seller stays unless the owner selects another product from Products. An owner can also select the product when Shopify reports a pending change to Free. While the paid tier remains effective, the choice has no effect on new buyer access.

Once Free is effective, a product outside the selection may keep its Shopify publication and customization requirement. New customization is unavailable for it until the owner chooses that product, upgrades, or explicitly changes the product's availability in Shopify. This preserves the required-customization guard. Existing signed carts, their terms, previous orders, and retained artwork stay on their original paths. The selected product remains private to the merchant installation.

When Pro access ends, the storefront requires artwork for new designs. The merchant can update and republish existing product setups with the artwork-later setting disabled. Already-issued cart authorization, retained order artwork, and the secure upload paths used to complete outstanding orders retain their existing scope and expiry.

## Evidence

Capture Free → Standard → Pro and both downgrade steps, the effective handle, Shopify's pending change and cycle, plan features in merchant UI, and Shopify charge history as exposed on the allocated dev store. A $0 test contract qualifies the plan transitions and authorizations. The receipt should identify the contract as a no-charge development subscription.
