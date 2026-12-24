use cart_authorization::{
    parse_decimal_minor, parse_gid_suffix, parse_public_config, parse_shop_local_day,
    verify_lines_v3, CartLineV3, ExpectedContext, Stage, MAX_LINE_V3_CHARS,
};
use shopify_function::prelude::*;
use shopify_function::Result;
use std::collections::HashSet;

use cart_authorization::product_policy::{self, PlainPolicy};

use cart_authorization::capacity;

use schema::run::input::cart::lines::item::product_variant::P as Product;

#[typegen("schema.graphql")]
mod schema {
    #[query("src/cart_validations_generate_run.graphql", custom_scalar_overrides = {
        "Input.cart.lines.cost.sum.amount" => ::std::string::String,
    })]
    pub mod run {}
}

/// A message names this many products and counts the others (`+2`).
const MAX_NAMED_PRODUCTS: usize = 3;
/// Reading a title costs thousands of instructions, and a cart near the line cap comes close to Shopify's limit of 11
/// million. Only one of the two messages with names is shown, so only its lines are read. Later lines each count as one
/// more product, also when their title is an equal one.
const MAX_TITLES_READ: usize = 24;

fn empty() -> schema::CartValidationsGenerateRunResult {
    schema::CartValidationsGenerateRunResult { operations: vec![] }
}
/// Buyer-facing, shop-voiced wording in the storefront's shipped languages; English otherwise.
fn review_message(language: &str) -> &'static str {
    match language {
        "NL" => "Je gepersonaliseerde artikelen moeten worden gecontroleerd voordat je afrekent. Ga terug naar je winkelwagen om ze bij te werken.",
        "DE" => "Ihre personalisierten Artikel müssen vor dem Bezahlen überprüft werden. Kehren Sie zu Ihrem Warenkorb zurück, um sie zu aktualisieren.",
        "FR" => "Vos articles personnalisés doivent être vérifiés avant le paiement. Revenez à votre panier pour les mettre à jour.",
        "ES" => "Debes revisar tus artículos personalizados antes de pagar. Vuelve a tu carrito para actualizarlos.",
        "IT" => "Devi controllare gli articoli personalizzati prima del pagamento. Torna al carrello per aggiornarli.",
        _ => "Your customized items need review before checkout. Return to your cart to update them.",
    }
}
/// The names in a message: the first three products, then how many others there are.
struct Names<'a> {
    first: Vec<&'a str>,
    more: usize,
}
impl<'a> Names<'a> {
    fn read(products: &[&'a Product]) -> Self {
        let mut titles = HashSet::new();
        let mut first = Vec::with_capacity(MAX_NAMED_PRODUCTS);
        for product in products.iter().take(MAX_TITLES_READ) {
            let title = product.t().as_str();
            if titles.insert(title) && first.len() < MAX_NAMED_PRODUCTS {
                first.push(title);
            }
        }
        let more = titles.len() - first.len() + products.len().saturating_sub(MAX_TITLES_READ);
        Self { first, more }
    }
    /// The title when there is one product only.
    fn single(&self) -> Option<&'a str> {
        match (self.first.as_slice(), self.more) {
            ([title], 0) => Some(title),
            _ => None,
        }
    }
    fn list(&self) -> String {
        let mut names = self.first.join(", ");
        if self.more > 0 {
            names.push_str(&format!(" +{}", self.more));
        }
        names
    }
}
/// For customized items of products whose customization the merchant took off (#1387). The product itself is still sold.
fn off_message(language: &str, names: &Names) -> String {
    if let Some(title) = names.single() {
        return match language {
            "NL" => format!("{title} kan niet meer gepersonaliseerd worden besteld. Ga terug naar je winkelwagen en verwijder het."),
            "DE" => format!("{title} kann nicht mehr personalisiert bestellt werden. Kehren Sie zu Ihrem Warenkorb zurück und entfernen Sie das Produkt."),
            "FR" => format!("Vous ne pouvez plus commander {title} avec une personnalisation. Revenez à votre panier et retirez ce produit."),
            "ES" => format!("Ya no puedes pedir {title} con personalización. Vuelve a tu carrito y elimina el producto."),
            "IT" => format!("Non puoi più ordinare {title} con la personalizzazione. Torna al carrello e rimuovi il prodotto."),
            _ => format!("{title} can't be ordered with customization anymore. Return to your cart and remove it."),
        };
    }
    let names = names.list();
    match language {
        "NL" => format!("Deze gepersonaliseerde producten kunnen niet meer worden besteld: {names}. Ga terug naar je winkelwagen en verwijder ze."),
        "DE" => format!("Diese personalisierten Produkte können nicht mehr bestellt werden: {names}. Kehren Sie zu Ihrem Warenkorb zurück und entfernen Sie die Produkte."),
        "FR" => format!("Vous ne pouvez plus commander ces produits personnalisés : {names}. Revenez à votre panier et retirez-les."),
        "ES" => format!("Ya no puedes pedir estos productos personalizados: {names}. Vuelve a tu carrito y elimínalos."),
        "IT" => format!("Non puoi più ordinare questi prodotti personalizzati: {names}. Torna al carrello e rimuovili."),
        _ => format!("These customized products can't be ordered anymore: {names}. Return to your cart and remove them."),
    }
}
/// For products that must be customized but were added plain, for example by a "quick add" button of the theme.
/// Reviewing can't help: such a line has no customization to update.
fn required_message(language: &str, names: &Names) -> String {
    if let Some(title) = names.single() {
        return match language {
            "NL" => format!("{title} moet eerst worden gepersonaliseerd. Ga terug naar je winkelwagen, verwijder het en personaliseer het op de productpagina."),
            "DE" => format!("{title} muss zuerst personalisiert werden. Kehren Sie zu Ihrem Warenkorb zurück, entfernen Sie das Produkt und personalisieren Sie es auf der Produktseite."),
            "FR" => format!("Vous devez d'abord personnaliser {title}. Revenez à votre panier, retirez ce produit et personnalisez-le sur sa page produit."),
            "ES" => format!("Primero debes personalizar {title}. Vuelve a tu carrito, elimina el producto y personalízalo en su página de producto."),
            "IT" => format!("Devi prima personalizzare {title}. Torna al carrello, rimuovi il prodotto e personalizzalo nella pagina del prodotto."),
            _ => format!("{title} must be customized first. Return to your cart, remove it, and customize it on its product page."),
        };
    }
    let names = names.list();
    match language {
        "NL" => format!("Deze producten moeten eerst worden gepersonaliseerd: {names}. Ga terug naar je winkelwagen, verwijder ze en personaliseer ze op hun productpagina's."),
        "DE" => format!("Diese Produkte müssen zuerst personalisiert werden: {names}. Kehren Sie zu Ihrem Warenkorb zurück, entfernen Sie die Produkte und personalisieren Sie sie auf ihren Produktseiten."),
        "FR" => format!("Vous devez d'abord personnaliser ces produits : {names}. Revenez à votre panier, retirez-les et personnalisez-les sur leurs pages produit."),
        "ES" => format!("Primero debes personalizar estos productos: {names}. Vuelve a tu carrito, elimínalos y personalízalos en sus páginas de producto."),
        "IT" => format!("Devi prima personalizzare questi prodotti: {names}. Torna al carrello, rimuovili e personalizzali nelle pagine dei prodotti."),
        _ => format!("These products must be customized first: {names}. Return to your cart, remove them, and customize them on their product pages."),
    }
}
fn reject_with(message: &str) -> schema::CartValidationsGenerateRunResult {
    schema::CartValidationsGenerateRunResult {
        operations: vec![schema::Operation::ValidationAdd(
            schema::ValidationAddOperation {
                errors: vec![schema::ValidationError {
                    message: message.into(),
                    target: "$.cart".into(),
                }],
            },
        )],
    }
}

#[shopify_function]
fn cart_validations_generate_run(
    input: schema::run::Input,
) -> Result<schema::CartValidationsGenerateRunResult> {
    if input.buyer_journey().step() == Some(&schema::BuyerJourneyStep::CartInteraction) {
        return Ok(empty()); // Leave cart repair available; checkout steps must pass below.
    }
    let language = input.localization().language().iso_code();
    let reject = || reject_with(review_message(language));
    let relevant = input.cart().lines().iter().any(|line| {
        line.line().is_some()
            || line.legacy().is_some()
            || match line.item() {
                schema::run::input::cart::lines::Item::ProductVariant(variant) => {
                    variant.p().r().is_some() || variant.p().s().is_some()
                }
                _ => false,
            }
    });
    // A leftover cart attribute is not queried: without a marked line or managed product it is a plain cart.
    if !relevant {
        return Ok(empty());
    }
    let Some(raw_config) = input.shop().public_config().map(|m| m.value()) else {
        return Ok(reject());
    };
    if raw_config.len() > capacity::MAX_CONFIG_BYTES {
        return Ok(reject());
    }
    let Ok(config) = parse_public_config(raw_config) else {
        return Ok(reject());
    };
    if config.max_buckets > capacity::MAX_BUCKETS
        || config.max_physical_quantity > capacity::MAX_PHYSICAL_QUANTITY
        || input.cart().lines().len() > capacity::MAX_CART_LINES
        || capacity::output_upper_bound(config.max_buckets as usize)
            .is_none_or(|n| n > capacity::MAX_OUTPUT_BYTES)
    {
        return Ok(reject());
    }
    let Ok(today) = parse_shop_local_day(input.shop().local_time().date()) else {
        return Ok(reject());
    };
    // Only a set without base prices (flags = 0) is bound to its Market. `localization.market` is deprecated: stop
    // querying it when no such set can be in a cart any more.
    let Ok(market) = parse_gid_suffix(input.localization().market().id(), "Market") else {
        return Ok(reject());
    };
    let Ok(company_location) = input
        .cart()
        .buyer_identity()
        .and_then(|buyer| buyer.purchasing_company())
        .map(|company| parse_gid_suffix(company.location().id(), "CompanyLocation"))
        .transpose()
    else {
        return Ok(reject());
    };
    let country = input.localization().country().iso_code().to_string();
    let Ok(country) = <[u8; 2]>::try_from(country.as_bytes()) else {
        return Ok(reject());
    };

    let mut lines = Vec::with_capacity(input.cart().lines().len().min(config.max_buckets as usize));
    let mut currency: Option<[u8; 3]> = None;
    // Customized lines of a product whose customization was taken off, and plain lines of a product that must be
    // customized. Any other refusal comes first, so every line is read.
    let mut off = Vec::new();
    let mut required = Vec::new();
    for line in input.cart().lines() {
        // A leftover v2 line is no longer a valid authorization: it needs review like any invalid carrier.
        if line.legacy().is_some() {
            return Ok(reject());
        }
        let schema::run::input::cart::lines::Item::ProductVariant(variant) = line.item() else {
            if line.line().is_some() {
                return Ok(reject());
            }
            continue;
        };
        let Ok(quantity) = u32::try_from(*line.quantity()) else {
            return Ok(reject());
        };
        if quantity == 0 {
            return Ok(reject());
        }
        let decision = product_policy::classify(
            variant.p().r().map(|m| m.v().as_str()),
            variant.p().s().map(|m| m.v().as_str()),
            config.generation,
        );
        if !decision.signed_allowed {
            return Ok(reject());
        }
        let carrier = line.line().map(|a| a.value().map(String::as_str));
        if let Some(carrier) = carrier {
            if !capacity::cart_line_id_ok(line.id())
                || line.id().len() > capacity::MAX_CART_LINE_ID_BYTES
                || variant.id().len() > capacity::MAX_VARIANT_ID_BYTES
                || carrier.is_none_or(|c| c.len() > MAX_LINE_V3_CHARS)
            {
                return Ok(reject());
            }
        }
        let Some(Some(carrier)) = carrier else {
            match decision.plain {
                PlainPolicy::Required => {
                    required.push(variant.p());
                    continue;
                }
                PlainPolicy::Uncertain => return Ok(reject()),
                PlainPolicy::Unmanaged | PlainPolicy::Optional | PlainPolicy::WrongGeneration => {
                    continue
                }
            }
        };
        if lines.len() + off.len() >= usize::from(config.max_buckets) {
            return Ok(reject());
        }
        // Both product fields are complete and say so. While a publish runs, or with a field missing or unreadable, the
        // status is `Uncertain` and the signature decides, as below. This line is refused anyway: nothing else is checked.
        if decision.plain == PlainPolicy::Optional {
            off.push(variant.p());
            continue;
        }
        // Only for a customized line: on 200 lines this would cost much of Shopify's instruction limit.
        let Ok(variant_num) = parse_gid_suffix(variant.id(), "ProductVariant") else {
            return Ok(reject());
        };
        let amount = line.cost().sum();
        if amount.amount().len() > capacity::MAX_AMOUNT_BYTES {
            return Ok(reject());
        }
        let code = amount.code().to_string();
        let Ok(code) = <[u8; 3]>::try_from(code.as_bytes()) else {
            return Ok(reject());
        };
        if currency.is_some_and(|c| c != code) {
            return Ok(reject());
        }
        currency = Some(code);
        let Some(exp) = cart_authorization::currency_exponent(code) else {
            return Ok(reject());
        };
        let Ok(subtotal) = parse_decimal_minor(amount.amount(), exp) else {
            return Ok(reject());
        };
        let Some(unit) = subtotal.checked_div(quantity.into()) else {
            return Ok(reject());
        };
        if unit.checked_mul(quantity.into()) != Some(subtotal) {
            return Ok(reject());
        }
        lines.push(CartLineV3 {
            carrier,
            variant: variant_num,
            quantity,
            observed_unit_minor: Some(unit),
            selling_plan: line.plan().is_some(),
        });
    }
    if let Some(currency) = currency {
        let expected = ExpectedContext {
            generation: config.generation,
            epoch: config.epoch,
            currency,
            country,
            market,
            company_location,
            current_day: today,
            max_buckets: config.max_buckets,
            max_physical_quantity: config.max_physical_quantity,
            allow_no_market: config.allow_no_market,
            keys: &config.keys,
        };
        if verify_lines_v3(&lines, &expected, Stage::Validation).is_err() {
            return Ok(reject());
        }
    }
    if !off.is_empty() {
        return Ok(reject_with(&off_message(language, &Names::read(&off))));
    }
    if !required.is_empty() {
        return Ok(reject_with(&required_message(
            language,
            &Names::read(&required),
        )));
    }
    Ok(empty())
}

fn main() {
    std::process::abort();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use shopify_function::wasm_api::{Context, Deserialize, Serialize};

    fn named(name: &str) -> Value {
        serde_json::from_slice(
            &std::fs::read(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join(format!("fixtures/{name}.json")),
            )
            .unwrap(),
        )
        .unwrap()
    }
    fn fixture() -> Value {
        named("valid")
    }

    /// The fixtures have the field names that both Functions share; this one asks for shorter names and for the title.
    fn wire(mut input: Value) -> Value {
        for line in input["cart"]["lines"].as_array_mut().unwrap() {
            let subtotal = &line["cost"]["subtotalAmount"];
            line["cost"] = json!({
                "sum": {"amount": subtotal["amount"], "code": subtotal["currencyCode"]}
            });
            let line = line.as_object_mut().unwrap();
            let plan = line.remove("sellingPlanAllocation").unwrap_or_default();
            line.insert(
                "plan".into(),
                if plan.is_null() {
                    Value::Null
                } else {
                    json!({"p": plan["sellingPlan"]})
                },
            );
            let item = line.remove("merchandise").unwrap();
            let product = &item["product"];
            let field = |name: &str| match &product[name] {
                Value::Null => Value::Null,
                found => json!({"v": found["value"]}),
            };
            let title = product.get("title").cloned().unwrap_or("Mug".into());
            line.insert(
                "item".into(),
                json!({
                    "__typename": item["__typename"],
                    "id": item["id"],
                    "p": {"t": title, "r": field("registration"), "s": field("policy")}
                }),
            );
        }
        input
    }

    fn run(input: Value) -> Value {
        let mut context = Context::new_with_input(wire(input));
        let root = context.input_get().unwrap();
        let generated = schema::run::Input::deserialize(&root).unwrap();
        let output = cart_validations_generate_run(generated).unwrap();
        output.serialize(&mut context).unwrap();
        context.finalize_output_and_return().unwrap()
    }

    fn accepted(input: Value) -> bool {
        run(input)["operations"].as_array().unwrap().is_empty()
    }

    fn checkout_steps() -> [&'static str; 2] {
        ["CHECKOUT_INTERACTION", "CHECKOUT_COMPLETION"]
    }

    fn carrier(input: &Value, line: usize) -> String {
        input["cart"]["lines"][line]["line"]["value"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn zero_based_fixture(step: &str) -> Value {
        let mut input = fixture();
        input["buyerJourney"]["step"] = step.into();
        input["cart"]["lines"][0]["id"] = "gid://shopify/CartLine/0".into();
        input["cart"]["lines"][1]["id"] = "gid://shopify/CartLine/1".into();
        input
    }

    #[test]
    fn zero_based_cartline_preserves_signed_checkout_at_both_steps() {
        for step in checkout_steps() {
            let input = zero_based_fixture(step);
            assert!(accepted(input.clone()), "signed /0 at {step}");
            let mut reordered = input.clone();
            reordered["cart"]["lines"].as_array_mut().unwrap().reverse();
            assert!(accepted(reordered), "line order is not authority at {step}");
            for suffix in ["9007199254740991", "00000000-0000-4000-8000-000000000001"] {
                let mut control = input.clone();
                control["cart"]["lines"][0]["id"] =
                    format!("gid://shopify/CartLine/{suffix}").into();
                assert!(accepted(control), "{suffix} at {step}");
            }
            for bad_id in [
                "gid://shopify/CartLine/00",
                "gid://shopify/CartLine/01",
                "gid://shopify/CartLine/",
                "gid://shopify/ProductVariant/0",
                "gid://shopify/CartLine/184467440737095516150",
                "gid://shopify/CartLine/00000000-0000-4000-8000-000000000001X",
            ] {
                let mut bad = input.clone();
                bad["cart"]["lines"][0]["id"] = bad_id.into();
                assert!(!accepted(bad), "malformed {bad_id} at {step}");
            }
        }
    }

    #[test]
    fn native_quantity_change_and_removed_line_check_out_at_signed_units() {
        for step in checkout_steps() {
            let mut changed = zero_based_fixture(step);
            changed["cart"]["lines"][0]["quantity"] = 5.into();
            changed["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "151.65".into();
            assert!(accepted(changed.clone()), "quantity change at {step}");
            changed["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "151.60".into();
            assert!(
                !accepted(changed),
                "observed unit must stay the signed unit"
            );
            let mut subset = zero_based_fixture(step);
            subset["cart"]["lines"].as_array_mut().unwrap().pop();
            assert!(accepted(subset), "subset at {step}");
        }
    }

    #[test]
    fn economics_and_trust_failures_reject_at_checkout() {
        let other = named("33-signed-0-ordinary");
        for step in checkout_steps() {
            let input = zero_based_fixture(step);
            let mut cases = Vec::new();
            let mut bad = input.clone();
            bad["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "60.68".into();
            cases.push(("observed exact price", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "60.67".into();
            cases.push(("inexact unit division", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][0]["merchandise"]["id"] =
                "gid://shopify/ProductVariant/9007199254740994".into();
            cases.push(("real variant", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][0]["line"]["value"] = "bad".into();
            cases.push(("invalid carrier", bad));
            let mut bad = input.clone();
            let mut bytes = carrier(&input, 1).into_bytes();
            let at = cart_authorization::PREFIX_V3_CHARS + 30;
            bytes[at] = if bytes[at] == b'A' { b'B' } else { b'A' };
            bad["cart"]["lines"][0]["line"]["value"] = String::from_utf8(bytes).unwrap().into();
            bad["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "60.68".into();
            cases.push(("different carrier on a signed index", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][1]["line"]["value"] = carrier(&other, 32).into();
            bad["cart"]["lines"][1]["cost"]["subtotalAmount"]["amount"] = "30.33".into();
            cases.push(("two sets", bad));
            let mut bad = input.clone();
            let mut bytes = carrier(&input, 1).into_bytes();
            let at = cart_authorization::PREFIX_V3_CHARS + 30;
            bytes[at] = if bytes[at] == b'A' { b'B' } else { b'A' };
            bad["cart"]["lines"][1]["line"]["value"] = String::from_utf8(bytes).unwrap().into();
            cases.push(("forged proof", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][0]["line"]["value"] = "A".repeat(MAX_LINE_V3_CHARS + 1).into();
            cases.push(("oversized carrier", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][0]["line"] = Value::Null;
            cases.push(("missing carrier on required product", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][1]["legacy"] = json!({"value": "AAEAIAAAAAAAAQAAAAEAAAAAAAAL2g"});
            cases.push(("leftover v2 line", bad));
            let mut bad = input.clone();
            bad["shop"]["publicConfig"] = Value::Null;
            cases.push(("missing key/config", bad));
            let mut bad = input.clone();
            bad["localization"]["country"]["isoCode"] = "US".into();
            cases.push(("wrong country", bad));
            let mut bad = input.clone();
            bad["localization"]["market"]["id"] = "gid://shopify/Market/43".into();
            cases.push(("wrong market", bad));
            let mut bad = input.clone();
            bad["shop"]["localTime"]["date"] = "2026-12-18".into();
            cases.push(("expired D+3", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][1]["sellingPlanAllocation"] =
                json!({"sellingPlan":{"id":"gid://shopify/SellingPlan/1"}});
            cases.push(("selling plan", bad));
            let mut bad = input.clone();
            bad["cart"]["lines"][1]["merchandise"]["product"]["registration"] =
                json!({"value":"22222222222222222222222222222222:1:ready"});
            cases.push(("wrong installation generation", bad));
            for (label, bad) in cases {
                assert!(!accepted(bad), "{label} at {step}");
            }
        }
    }

    /// A set with base prices checks out in another country at its signed unit prices, and at nothing else.
    #[test]
    fn another_country_checks_out_only_at_the_signed_unit_prices() {
        for step in checkout_steps() {
            let mut input = named("other-country");
            input["buyerJourney"]["step"] = step.into();
            assert_ne!(input["localization"]["country"]["isoCode"], "DE");
            assert!(accepted(input.clone()), "{step}");
            let subtotals = |amounts: [&str; 2]| {
                let mut x = input.clone();
                for (line, amount) in amounts.into_iter().enumerate() {
                    x["cart"]["lines"][line]["cost"]["subtotalAmount"]["amount"] = amount.into();
                }
                x
            };
            // Quantities are 2 and 1 at 30.33 and 30.34; the garments cost 25.00 each when Transform did not run.
            for (label, amounts) in [
                ("Transform did not run", ["50.00", "25.00"]),
                ("one line without its surcharge", ["60.66", "25.00"]),
                ("above the signed unit", ["60.68", "30.34"]),
                ("no whole unit", ["60.67", "30.34"]),
                ("below the currency's minor unit", ["60.66", "30.341"]),
            ] {
                assert!(!accepted(subtotals(amounts)), "{label} at {step}");
            }
            let mut currency = input.clone();
            for line in currency["cart"]["lines"].as_array_mut().unwrap() {
                line["cost"]["subtotalAmount"]["currencyCode"] = "USD".into();
            }
            assert!(!accepted(currency), "currency at {step}");
            let mut expired = input.clone();
            expired["shop"]["localTime"]["date"] = "2026-12-18".into();
            assert!(!accepted(expired), "expired D+3 at {step}");
        }
    }

    /// Checkout may split one signed line into parts with the identical carrier, e.g. a "Buy X get Y"
    /// discount (owner decision, 21 December 2026). Each part's pre-discount unit must be the signed unit.
    fn split(input: &Value, id: &str) -> Value {
        let mut out = input.clone();
        let lines = out["cart"]["lines"].as_array_mut().unwrap();
        let mut part = lines[0].clone();
        part["id"] = id.into();
        part["quantity"] = 1.into();
        part["cost"]["subtotalAmount"]["amount"] = "30.33".into();
        lines[0]["quantity"] = 2.into();
        lines[0]["cost"]["subtotalAmount"]["amount"] = "60.66".into();
        lines.push(part);
        out
    }

    #[test]
    fn split_signed_line_checks_out_when_every_part_passes() {
        for step in checkout_steps() {
            let input = split(&zero_based_fixture(step), "gid://shopify/CartLine/2");
            assert!(accepted(input.clone()), "split 2 + 1 at {step}");
            let mut copied = zero_based_fixture(step);
            copied["cart"]["lines"][1]["line"]["value"] = carrier(&copied, 0).into();
            copied["cart"]["lines"][1]["cost"]["subtotalAmount"]["amount"] = "30.33".into();
            assert!(accepted(copied), "identical carrier on two lines at {step}");
        }
    }

    #[test]
    fn split_part_failing_any_check_rejects_checkout() {
        for step in checkout_steps() {
            let base = split(&zero_based_fixture(step), "gid://shopify/CartLine/2");
            let mut cases = Vec::new();
            let mut bad = base.clone();
            bad["cart"]["lines"][2]["cost"]["subtotalAmount"]["amount"] = "0.00".into();
            cases.push(("part below the signed unit", bad));
            let mut bad = base.clone();
            let mut bytes = carrier(&base, 2).into_bytes();
            let at = cart_authorization::PREFIX_V3_CHARS + 30;
            bytes[at] = if bytes[at] == b'A' { b'B' } else { b'A' };
            bad["cart"]["lines"][2]["line"]["value"] = String::from_utf8(bytes).unwrap().into();
            cases.push(("different carrier on the same index", bad));
            let mut bad = base.clone();
            bad["cart"]["lines"][2]["merchandise"]["id"] =
                "gid://shopify/ProductVariant/9007199254740994".into();
            cases.push(("different variant on the same index", bad));
            let mut bad = base.clone();
            bad["cart"]["lines"][2]["sellingPlanAllocation"] =
                json!({"sellingPlan":{"id":"gid://shopify/SellingPlan/1"}});
            cases.push(("selling plan on one part", bad));
            let mut bad = base;
            bad["cart"]["lines"][0]["quantity"] = 5000.into();
            bad["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "151650.00".into();
            bad["cart"]["lines"][2]["quantity"] = 5000.into();
            bad["cart"]["lines"][2]["cost"]["subtotalAmount"]["amount"] = "151650.00".into();
            cases.push(("parts summed over the unit bound", bad));
            for (label, bad) in cases {
                assert!(!accepted(bad), "{label} at {step}");
            }
        }
    }

    #[test]
    fn leftover_v2_line_needs_review_even_on_an_unmanaged_product() {
        let mut input = fixture();
        input["cart"]["lines"].as_array_mut().unwrap().truncate(1);
        let line = &mut input["cart"]["lines"][0];
        line["line"] = Value::Null;
        line["legacy"] = json!({"value": "AAEAIAAAAAAAAQAAAAEAAAAAAAAL2g"});
        line["merchandise"]["product"]["registration"] = Value::Null;
        line["merchandise"]["product"]["policy"] = Value::Null;
        assert!(!accepted(input));
    }

    fn plain(mut input: Value) -> Value {
        for line in input["cart"]["lines"].as_array_mut().unwrap() {
            line["line"] = Value::Null;
        }
        input
    }

    #[test]
    fn stale_v2_cart_attribute_is_ignored_for_plain_and_signed_carts() {
        for step in checkout_steps() {
            let mut input = fixture();
            input["buyerJourney"]["step"] = step.into();
            input["cart"]["quote"] = json!({"value": "SVNHMgIAAAc"});
            assert!(accepted(input.clone()), "signed at {step}");
            let mut unmanaged = plain(input.clone());
            for line in unmanaged["cart"]["lines"].as_array_mut().unwrap() {
                line["merchandise"]["product"]["registration"] = Value::Null;
                line["merchandise"]["product"]["policy"] = Value::Null;
            }
            assert!(accepted(unmanaged), "unmanaged at {step}");
            let mut optional = plain(input);
            for line in optional["cart"]["lines"].as_array_mut().unwrap() {
                line["merchandise"]["product"]["policy"]["value"] =
                    "11111111111111111111111111111111:1:optional".into();
            }
            assert!(accepted(optional.clone()), "optional at {step}");
            optional["shop"]["publicConfig"]["value"] = "{}".into();
            assert!(
                !accepted(optional),
                "managed plain still needs readable config"
            );
        }
    }

    #[test]
    fn rejection_message_follows_buyer_language_in_shop_voice() {
        let mut input = fixture();
        input["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "1.00".into();
        for (code, start) in [
            ("EN", "Your customized items need review"),
            ("NL", "Je gepersonaliseerde artikelen"),
            ("DE", "Ihre personalisierten Artikel"),
            ("FR", "Vos articles personnalisés"),
            ("ES", "Debes revisar tus artículos"),
            ("IT", "Devi controllare gli articoli"),
            ("PT_BR", "Your customized items need review"),
            ("JA", "Your customized items need review"),
        ] {
            input["localization"]["language"]["isoCode"] = code.into();
            let output = run(input.clone());
            let error = &output["operations"][0]["validationAdd"]["errors"][0];
            let message = error["message"].as_str().unwrap();
            assert!(message.starts_with(start), "{code}: {message}");
            assert!(!message.contains("Insignia"), "{code}: shop voice");
            assert_eq!(error["target"], "$.cart");
        }
    }

    #[test]
    fn a_plain_product_that_requires_customization_says_what_to_do() {
        let message = |input: &Value| {
            run(input.clone())["operations"][0]["validationAdd"]["errors"][0]["message"].clone()
        };
        for step in checkout_steps() {
            let mut input = plain(fixture());
            input["buyerJourney"]["step"] = step.into();
            for (code, start) in [
                (
                    "EN",
                    "Mug must be customized first. Return to your cart, remove it, and customize it on its product page.",
                ),
                ("NL", "Mug moet eerst worden gepersonaliseerd."),
                ("DE", "Mug muss zuerst personalisiert werden."),
                ("FR", "Vous devez d'abord personnaliser Mug."),
                ("ES", "Primero debes personalizar Mug."),
                ("IT", "Devi prima personalizzare Mug."),
                (
                    "PL",
                    "Mug must be customized first. Return to your cart, remove it, and customize it on its product page.",
                ),
            ] {
                input["localization"]["language"]["isoCode"] = code.into();
                let text = message(&input);
                assert!(text.as_str().unwrap().starts_with(start), "{code}: {text}");
            }
            input["localization"]["language"]["isoCode"] = "EN".into();
            // A line whose customization is damaged is not a plain product.
            let mut damaged = input.clone();
            damaged["cart"]["lines"][0]["line"] = json!({"value": null});
            assert_eq!(message(&damaged), review_message("EN"), "{step}");
            // While the product's own policy is unknown, nobody can say that it has to be customized.
            let mut pending = input.clone();
            for line in pending["cart"]["lines"].as_array_mut().unwrap() {
                line["merchandise"]["product"]["policy"] = Value::Null;
            }
            assert_eq!(message(&pending), review_message("EN"), "{step}");
        }
    }

    /// The designs beside it keep their price in Transform, so this refusal alone stops the checkout.
    #[test]
    fn a_plain_product_beside_designs_is_refused_in_any_order() {
        let field = |generation: &str, rest: &str| json!({"value": format!("{}:{rest}", generation.repeat(32))});
        let ready = field("1", "1:ready");
        // Equal titles are named once.
        const MUG: &str = "Mug must be customized first. Return to your cart, remove it, and customize it on its product page.";
        for step in checkout_steps() {
            // Three designs at their signed prices.
            let mut designs = named("10-signed-190-ordinary");
            designs["buyerJourney"]["step"] = step.into();
            designs["cart"]["lines"].as_array_mut().unwrap().truncate(3);
            assert!(accepted(designs.clone()), "designs alone at {step}");
            for (registration, policy, message) in [
                (&ready, field("1", "1:required"), Some(MUG)),
                (&ready, field("1", "1:optional"), None),
                (&Value::Null, Value::Null, None),
                (&ready, Value::Null, Some(review_message("EN"))),
                (
                    &Value::Null,
                    field("1", "1:required"),
                    Some(review_message("EN")),
                ),
                (
                    &field("1", "2:pending"),
                    field("1", "2:required"),
                    Some(review_message("EN")),
                ),
                (&ready, field("1", "2:required"), Some(review_message("EN"))),
                (&ready, json!({"value": "bad"}), Some(review_message("EN"))),
                (
                    &field("2", "1:ready"),
                    field("2", "1:required"),
                    Some(review_message("EN")),
                ),
            ] {
                let mut plain = designs["cart"]["lines"][0].clone();
                plain["line"] = Value::Null;
                plain["merchandise"]["product"] =
                    json!({"registration": registration, "policy": policy});
                for first in 0..=3 {
                    for second in 0..=4 {
                        let mut cart = designs.clone();
                        let lines = cart["cart"]["lines"].as_array_mut().unwrap();
                        lines.insert(first, plain.clone());
                        lines.insert(second, plain.clone());
                        let output = run(cart);
                        assert_eq!(
                            output["operations"][0]["validationAdd"]["errors"][0]["message"]
                                .as_str(),
                            message,
                            "{registration} / {policy} at {first} and {second}, {step}"
                        );
                    }
                }
            }
        }
    }

    /// `designs` signed lines and one plain line that must be customized for each title.
    fn with_plain(designs: usize, titles: &[&str]) -> Value {
        let mut input = named("10-signed-190-ordinary");
        let lines = input["cart"]["lines"].as_array_mut().unwrap();
        let mut plain = lines[0].clone();
        plain["line"] = Value::Null;
        lines.truncate(designs);
        for title in titles {
            plain["merchandise"]["product"]["title"] = (*title).into();
            lines.push(plain.clone());
        }
        input
    }
    fn message(input: Value) -> String {
        run(input)["operations"][0]["validationAdd"]["errors"][0]["message"]
            .as_str()
            .unwrap()
            .to_string()
    }

    #[test]
    fn the_plain_products_are_named_once_in_cart_order_and_counted_after_three() {
        let one = "Mug must be customized first. Return to your cart, remove it, and customize it on its product page.";
        let several = |names: &str| {
            format!("These products must be customized first: {names}. Return to your cart, remove them, and customize them on their product pages.")
        };
        for designs in [0, 1, 3] {
            for (titles, expected) in [
                (&["Mug"][..], one.to_string()),
                (&["Mug", "Mug"], one.to_string()),
                (&["Mug", "Bag"], several("Mug, Bag")),
                (&["Mug", "Bag", "Mug"], several("Mug, Bag")),
                (&["Mug", "Bag", "Cap"], several("Mug, Bag, Cap")),
                (
                    &["Mug", "Bag", "Cap", "Mug", "Pen"],
                    several("Mug, Bag, Cap +1"),
                ),
                (
                    &["Mug", "Bag", "Cap", "Pen", "\"Über\" 帽子"],
                    several("Mug, Bag, Cap +2"),
                ),
                (&["\"Über\" 帽子"], one.replace("Mug", "\"Über\" 帽子")),
            ] {
                assert_eq!(message(with_plain(designs, titles)), expected);
            }
            let mut reversed = with_plain(designs, &["Mug", "Bag"]);
            reversed["cart"]["lines"].as_array_mut().unwrap().reverse();
            assert_eq!(message(reversed), several("Bag, Mug"));
        }
        assert!(accepted(with_plain(3, &[])), "removing them opens checkout");
        for (lines, expected) in [(24, one.to_string()), (26, several("Mug +2"))] {
            assert_eq!(message(with_plain(3, &vec!["Mug"; lines])), expected);
        }
        for (code, start) in [
            (
                "NL",
                "Deze producten moeten eerst worden gepersonaliseerd: Mug, Bag, Cap +2. ",
            ),
            (
                "DE",
                "Diese Produkte müssen zuerst personalisiert werden: Mug, Bag, Cap +2. ",
            ),
            (
                "FR",
                "Vous devez d'abord personnaliser ces produits : Mug, Bag, Cap +2. ",
            ),
            (
                "ES",
                "Primero debes personalizar estos productos: Mug, Bag, Cap +2. ",
            ),
            (
                "IT",
                "Devi prima personalizzare questi prodotti: Mug, Bag, Cap +2. ",
            ),
            (
                "PL",
                "These products must be customized first: Mug, Bag, Cap +2. ",
            ),
        ] {
            let mut input = with_plain(1, &["Mug", "Bag", "Cap", "Pen", "Pin"]);
            input["localization"]["language"]["isoCode"] = code.into();
            assert!(message(input).starts_with(start), "{code}");
        }
    }

    #[test]
    fn any_other_refusal_wins_over_the_names_in_any_order() {
        let good = with_plain(3, &["Mug", "Bag"]);
        let mut cases = Vec::new();
        for (path, value) in [
            ("/cart/lines/1/line", json!({"value": null})),
            ("/cart/lines/1/line", json!({"value": "bad"})),
            ("/cart/lines/1/legacy", json!({"value": "old"})),
            ("/cart/lines/1/cost/subtotalAmount/amount", json!("1.00")),
            ("/shop/localTime/date", json!("2026-12-18")),
            (
                "/cart/buyerIdentity",
                json!({"purchasingCompany": {"location": {"id": "gid://shopify/CompanyLocation/1"}}}),
            ),
            // One plain product whose status is uncertain.
            ("/cart/lines/4/merchandise/product/policy", Value::Null),
        ] {
            let mut bad = good.clone();
            *bad.pointer_mut(path).unwrap() = value;
            cases.push(bad);
        }
        for mut bad in cases {
            assert_eq!(message(bad.clone()), review_message("EN"));
            bad["cart"]["lines"].as_array_mut().unwrap().reverse();
            assert_eq!(message(bad), review_message("EN"));
        }
    }

    #[test]
    fn a_company_checks_out_only_the_prices_signed_for_its_location() {
        for step in checkout_steps() {
            let mut company = named("32-signed-168-managed");
            company["buyerJourney"]["step"] = step.into();
            let mut other = fixture();
            other["buyerJourney"]["step"] = step.into();
            let own = company["cart"]["buyerIdentity"].clone();
            let mut elsewhere = own.clone();
            elsewhere["purchasingCompany"]["location"]["id"] =
                "gid://shopify/CompanyLocation/1".into();
            let mut unreadable = own.clone();
            unreadable["purchasingCompany"]["location"]["id"] = "gid://shopify/Company/1".into();
            for (buyer, for_company, for_others) in [
                (own.clone(), true, false),
                (elsewhere, false, false),
                (unreadable, false, false),
                (json!({"purchasingCompany": null}), false, true),
                (Value::Null, false, true),
            ] {
                for (input, expected) in [(&company, for_company), (&other, for_others)] {
                    let mut input = input.clone();
                    input["cart"]["buyerIdentity"] = buyer.clone();
                    assert_eq!(accepted(input), expected, "{buyer} at {step}");
                }
            }
            // Everything else in a company cart is Shopify's business.
            let mut ordinary = plain(other);
            ordinary["cart"]["buyerIdentity"] = own;
            assert!(!accepted(ordinary.clone()), "required at {step}");
            for line in ordinary["cart"]["lines"].as_array_mut().unwrap() {
                line["merchandise"]["product"]["registration"] = Value::Null;
                line["merchandise"]["product"]["policy"] = Value::Null;
            }
            assert!(accepted(ordinary), "ordinary at {step}");
        }
    }

    #[test]
    fn buyer_marker_removal_cannot_turn_known_required_into_plain() {
        assert!(!accepted(plain(fixture())));
        let mut invalid = fixture();
        invalid["cart"]["lines"][0]["line"]["value"] = "invalid".into();
        assert!(!accepted(invalid));
        assert!(accepted(fixture()));
    }

    #[test]
    fn one_lost_anchor_blocks_plain_while_explicit_optional_and_unmanaged_pass() {
        let mut base = plain(fixture());
        for line in base["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["policy"] = Value::Null;
        }
        assert!(!accepted(base.clone()), "registration exposes lost policy");
        for line in base["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["registration"] = Value::Null;
            line["merchandise"]["product"]["policy"] =
                json!({"value":"11111111111111111111111111111111:1:required"});
        }
        assert!(!accepted(base.clone()), "policy exposes lost registration");
        for line in base["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["registration"] =
                json!({"value":"11111111111111111111111111111111:1:ready"});
            line["merchandise"]["product"]["policy"]["value"] =
                "11111111111111111111111111111111:1:optional".into();
        }
        assert!(accepted(base.clone()), "explicit optional plain");
        for line in base["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["registration"] = Value::Null;
            line["merchandise"]["product"]["policy"] = Value::Null;
        }
        assert!(accepted(base), "joint-loss is observationally unmanaged");
    }

    #[test]
    fn malformed_stale_pending_and_wrong_generation_policy_fail_plain() {
        let base = plain(fixture());
        for (registration, policy) in [
            ("bad", "11111111111111111111111111111111:1:optional"),
            (
                "11111111111111111111111111111111:2:ready",
                "11111111111111111111111111111111:1:optional",
            ),
            (
                "11111111111111111111111111111111:2:pending",
                "11111111111111111111111111111111:2:optional",
            ),
            ("11111111111111111111111111111111:1:ready", "bad"),
            (
                "22222222222222222222222222222222:1:ready",
                "11111111111111111111111111111111:1:optional",
            ),
        ] {
            let mut input = base.clone();
            for line in input["cart"]["lines"].as_array_mut().unwrap() {
                line["merchandise"]["product"]["registration"]["value"] = registration.into();
                line["merchandise"]["product"]["policy"]["value"] = policy.into();
            }
            assert!(!accepted(input), "{registration} / {policy}");
        }
    }

    const REVIEW: &str =
        "Your customized items need review before checkout. Return to your cart to update them.";
    fn set_product(
        line: &mut Value,
        title: &str,
        registration: Option<&str>,
        policy: Option<&str>,
    ) {
        let field = |rest: Option<&str>| match rest {
            Some("bad") => json!({"value": "bad"}),
            Some(rest) => json!({"value": format!("{}:{rest}", "1".repeat(32))}),
            None => Value::Null,
        };
        line["merchandise"]["product"] =
            json!({"title": title, "registration": field(registration), "policy": field(policy)});
    }
    /// Takes customization off the product of this line, as the next publish does.
    fn take_off(line: &mut Value, title: &str) {
        set_product(line, title, Some("2:ready"), Some("2:optional"));
    }
    /// Signed lines at their own prices, one per title. `off` names the ones whose customization was taken off.
    fn signed(titles: &[&str], off: &[&str]) -> Value {
        let mut input = named("32-signed-168-ordinary");
        let lines = input["cart"]["lines"].as_array_mut().unwrap();
        lines.truncate(titles.len());
        for (line, title) in lines.iter_mut().zip(titles) {
            if off.contains(title) {
                take_off(line, title);
            } else {
                set_product(line, title, Some("1:ready"), Some("1:required"));
            }
        }
        input
    }

    /// Only both complete fields of one revision say that customization is off. Everything else keeps the signed price.
    #[test]
    fn signed_lines_survive_every_product_status_but_a_complete_off() {
        for step in checkout_steps() {
            for (registration, policy) in [
                (Some("1:ready"), Some("1:required")),
                (Some("3:ready"), Some("3:required")),
                (None, None),
                // Every step of a publish that takes customization off, and of one that puts it back.
                (Some("2:pending"), Some("1:required")),
                (Some("2:pending"), Some("2:optional")),
                (Some("3:pending"), Some("2:optional")),
                (Some("3:pending"), Some("3:required")),
                // One field lost, unreadable, or of another publish.
                (Some("2:ready"), None),
                (None, Some("2:optional")),
                (Some("2:ready"), Some("bad")),
                (Some("bad"), Some("2:optional")),
                (Some("1:ready"), Some("2:optional")),
                (Some("2:ready"), Some("1:optional")),
                (Some("2:ready"), Some("2:Optional")),
                (Some("0:ready"), Some("0:optional")),
            ] {
                let mut input = fixture();
                input["buyerJourney"]["step"] = step.into();
                for changed in [1, 2] {
                    for line in input["cart"]["lines"].as_array_mut().unwrap()[..changed].iter_mut()
                    {
                        set_product(line, "Mug", registration, policy);
                    }
                    assert!(
                        accepted(input.clone()),
                        "{registration:?} / {policy:?} on {changed} lines at {step}"
                    );
                }
            }
            // An old installation must not authorize, whatever its fields say.
            let mut old = fixture();
            old["buyerJourney"]["step"] = step.into();
            take_off(&mut old["cart"]["lines"][0], "Mug");
            old["cart"]["lines"][0]["merchandise"]["product"]["registration"]["value"] =
                format!("{}:2:ready", "2".repeat(32)).into();
            assert_eq!(message(old), REVIEW);
        }
    }

    #[test]
    fn customized_items_of_a_product_that_is_off_are_refused_by_name() {
        for step in checkout_steps() {
            for (code, one, more) in [
                (
                    "EN",
                    "Trucker cap can't be ordered with customization anymore. Return to your cart and remove it.",
                    "These customized products can't be ordered anymore: Trucker cap, Mug. Return to your cart and remove them.",
                ),
                (
                    "NL",
                    "Trucker cap kan niet meer gepersonaliseerd worden besteld. ",
                    "Deze gepersonaliseerde producten kunnen niet meer worden besteld: Trucker cap, Mug. ",
                ),
                (
                    "DE",
                    "Trucker cap kann nicht mehr personalisiert bestellt werden. ",
                    "Diese personalisierten Produkte können nicht mehr bestellt werden: Trucker cap, Mug. ",
                ),
                (
                    "FR",
                    "Vous ne pouvez plus commander Trucker cap avec une personnalisation. ",
                    "Vous ne pouvez plus commander ces produits personnalisés : Trucker cap, Mug. ",
                ),
                (
                    "ES",
                    "Ya no puedes pedir Trucker cap con personalización. ",
                    "Ya no puedes pedir estos productos personalizados: Trucker cap, Mug. ",
                ),
                (
                    "IT",
                    "Non puoi più ordinare Trucker cap con la personalizzazione. ",
                    "Non puoi più ordinare questi prodotti personalizzati: Trucker cap, Mug. ",
                ),
                (
                    "PL",
                    "Trucker cap can't be ordered with customization anymore. ",
                    "These customized products can't be ordered anymore: Trucker cap, Mug. ",
                ),
            ] {
                // Two designs on one product are named once.
                for (titles, start) in [
                    (&["Trucker cap"][..], one),
                    (&["Trucker cap", "Trucker cap", "Shirt"], one),
                    (&["Shirt", "Trucker cap", "Mug"], more),
                ] {
                    let mut input = signed(titles, &["Trucker cap", "Mug"]);
                    input["buyerJourney"]["step"] = step.into();
                    input["localization"]["language"]["isoCode"] = code.into();
                    let text = message(input);
                    assert!(text.starts_with(start), "{code} at {step}: {text}");
                }
            }
        }
    }

    #[test]
    fn a_product_that_is_off_is_sold_plain_beside_other_designs() {
        for step in checkout_steps() {
            let mut input = signed(&["Trucker cap", "Shirt"], &["Trucker cap"]);
            input["buyerJourney"]["step"] = step.into();
            assert!(!accepted(input.clone()), "{step}");
            let mut removed = input.clone();
            removed["cart"]["lines"].as_array_mut().unwrap().remove(0);
            assert!(accepted(removed), "without that item at {step}");
            let mut bought_plain = input.clone();
            bought_plain["cart"]["lines"][0]["line"] = Value::Null;
            assert!(accepted(bought_plain.clone()), "plain instead at {step}");
            bought_plain["cart"]["lines"].as_array_mut().unwrap().pop();
            assert!(accepted(bought_plain), "plain alone at {step}");
        }
        let mut repair = signed(&["Trucker cap"], &["Trucker cap"]);
        repair["buyerJourney"]["step"] = "CART_INTERACTION".into();
        assert!(accepted(repair), "the item can be removed from the cart");
    }

    #[test]
    fn a_refusal_for_off_comes_after_any_other_and_before_customize_first() {
        const OFF: &str = "Trucker cap can't be ordered with customization anymore. Return to your cart and remove it.";
        let mut good = signed(&["Shirt", "Trucker cap", "Bag"], &["Trucker cap"]);
        good["cart"]["lines"][2]["line"] = Value::Null;
        let both = |input: &Value, expected: &str| {
            let mut input = input.clone();
            assert_eq!(message(input.clone()), expected);
            input["cart"]["lines"].as_array_mut().unwrap().reverse();
            assert_eq!(message(input), expected);
        };
        both(&good, OFF);
        for (path, value) in [
            ("/cart/lines/0/line", json!({"value": "bad"})),
            ("/cart/lines/0/cost/subtotalAmount/amount", json!("1.00")),
            ("/cart/lines/0/legacy", json!({"value": "old"})),
            ("/shop/localTime/date", json!("2026-12-18")),
            ("/cart/lines/1/line", json!({"value": null})),
            ("/cart/lines/2/merchandise/product/policy", Value::Null),
        ] {
            let mut bad = good.clone();
            *bad.pointer_mut(path).unwrap() = value;
            both(&bad, REVIEW);
        }
        // Its own signature, price and last day don't matter: the item is refused anyway.
        for (path, value) in [
            ("/cart/lines/1/line", json!({"value": "bad"})),
            ("/cart/lines/1/cost/subtotalAmount/amount", json!("1.00")),
        ] {
            let mut own = good.clone();
            *own.pointer_mut(path).unwrap() = value;
            both(&own, OFF);
        }
        let mut expired = signed(&["Trucker cap"], &["Trucker cap"]);
        expired["shop"]["localTime"]["date"] = "2026-12-18".into();
        both(&expired, OFF);
    }

    #[test]
    fn items_that_are_off_are_counted_after_three_and_count_for_the_cap() {
        let several = |names: &str| {
            format!("These customized products can't be ordered anymore: {names}. Return to your cart and remove them.")
        };
        let titles = ["Mug", "Bag", "Cap", "Mug", "Pen"];
        assert_eq!(
            message(signed(&titles, &titles)),
            several("Mug, Bag, Cap +1")
        );
        for (lines, expected) in [(25, "Mug +1"), (32, "Mug +8")] {
            assert_eq!(
                message(signed(&vec!["Mug"; lines], &["Mug"])),
                several(expected)
            );
        }
        // Many products that must be customized first don't use up the names.
        let mut crowded = with_plain(3, &["Bag"; 30]);
        take_off(&mut crowded["cart"]["lines"][2], "Mug");
        crowded["cart"]["lines"].as_array_mut().unwrap().reverse();
        assert_eq!(
            message(crowded),
            "Mug can't be ordered with customization anymore. Return to your cart and remove it."
        );
        // More than 32 customized lines need review, as before, wherever the ones that are off stand.
        for off in [0..1, 32..33, 0..33] {
            let mut full = named("33-signed-0-ordinary");
            for line in full["cart"]["lines"].as_array_mut().unwrap()[off].iter_mut() {
                take_off(line, "Mug");
            }
            assert_eq!(message(full), REVIEW);
        }
    }

    #[test]
    fn signed_lines_with_no_product_anchors_need_healthy_shop_keys() {
        let mut input = fixture();
        for line in input["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["registration"] = Value::Null;
            line["merchandise"]["product"]["policy"] = Value::Null;
        }
        assert!(accepted(input.clone()));
        input["shop"]["publicConfig"] = Value::Null;
        assert!(!accepted(input));
        let mut illegible = fixture();
        for line in illegible["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["registration"] = Value::Null;
            line["merchandise"]["product"]["policy"]["value"] = "bad".into();
        }
        assert!(!accepted(illegible));
    }

    #[test]
    fn capacity_fixtures_validate_and_the_over_cap_cart_rejects() {
        for (name, should_accept) in [
            ("10-signed-190-ordinary", true),
            ("32-signed-168-ordinary", true),
            ("33-signed-0-ordinary", false),
            ("32-signed-168-managed", true),
        ] {
            assert_eq!(accepted(named(name)), should_accept, "{name}");
        }
    }

    /// The cap is on customized cart lines, not signed indices: a split part is one more line (owner decision,
    /// 21 December 2026: the cap stays 32, as each line is one more Function operation).
    #[test]
    fn a_split_part_beyond_32_customized_cart_lines_rejects() {
        let full = named("32-signed-168-ordinary");
        let with_part = |replaced: usize| {
            let mut input = full.clone();
            let lines = input["cart"]["lines"].as_array_mut().unwrap();
            let mut part = lines[0].clone();
            part["id"] = "gid://shopify/CartLine/9999".into();
            lines[replaced] = part;
            input
        };
        // 31 signed lines and a part of line 0 are 32 customized lines.
        assert!(accepted(with_part(31)));
        // 32 signed lines and a part of line 0, in place of an ordinary line, are 33.
        assert!(!accepted(with_part(199)));
    }

    #[test]
    fn mixed_200_line_cart_blocks_damaged_managed_line_then_recovers() {
        let mut input = named("10-signed-190-ordinary");
        input["cart"]["lines"][10]["merchandise"]["product"]["registration"] =
            json!({"value":"11111111111111111111111111111111:2:pending"});
        input["cart"]["lines"][11]["merchandise"]["product"]["policy"] =
            json!({"value":"11111111111111111111111111111111:1:required"});
        assert!(!accepted(input.clone()));
        input["cart"]["lines"].as_array_mut().unwrap().drain(10..12);
        assert!(accepted(input.clone()), "removing damaged lines repairs");
        input["cart"]["lines"].as_array_mut().unwrap().drain(0..10);
        assert!(accepted(input), "ordinary lines remain usable alone");
    }

    #[test]
    fn untrusted_config_cannot_raise_experiment_ceiling() {
        for (field, value) in [("maxBuckets", 33), ("maxPhysicalQuantity", 10_001)] {
            let mut input = fixture();
            let mut config: Value =
                serde_json::from_str(input["shop"]["publicConfig"]["value"].as_str().unwrap())
                    .unwrap();
            config[field] = value.into();
            input["shop"]["publicConfig"]["value"] = config.to_string().into();
            assert!(!accepted(input), "{field}");
        }
    }

    #[test]
    fn ten_thousand_customized_units_pass_and_ten_thousand_one_reject() {
        let input = named("10k-physical");
        assert!(accepted(input.clone()));
        let mut underpriced = input.clone();
        underpriced["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "151649.99".into();
        assert!(!accepted(underpriced));
        let mut over = input;
        over["cart"]["lines"][0]["quantity"] = 5001.into();
        over["cart"]["lines"][0]["cost"]["subtotalAmount"]["amount"] = "151680.33".into();
        assert!(!accepted(over));
    }

    #[test]
    fn cart_interaction_step_leaves_repair_available() {
        let mut repair = fixture();
        repair["buyerJourney"]["step"] = "CART_INTERACTION".into();
        repair["cart"]["lines"][1]["line"]["value"] = "bad".into();
        assert!(accepted(repair));
    }

    #[test]
    fn revoked_and_out_of_window_public_keys_reject_checkout() {
        for (field, value) in [
            ("revoked", json!(true)),
            ("firstDay", json!(20803)),
            ("lastDay", json!(20801)),
        ] {
            let mut input = fixture();
            let mut config: Value =
                serde_json::from_str(input["shop"]["publicConfig"]["value"].as_str().unwrap())
                    .unwrap();
            config["keys"][0][field] = value;
            input["shop"]["publicConfig"]["value"] = config.to_string().into();
            assert!(!accepted(input), "{field}");
        }
        for field in ["revoked", "firstDay", "lastDay"] {
            let mut input = fixture();
            let mut config: Value =
                serde_json::from_str(input["shop"]["publicConfig"]["value"].as_str().unwrap())
                    .unwrap();
            config["keys"][0].as_object_mut().unwrap().remove(field);
            input["shop"]["publicConfig"]["value"] = config.to_string().into();
            assert!(!accepted(input), "{field} omitted");
        }
    }
}
