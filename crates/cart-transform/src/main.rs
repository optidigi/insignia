use cart_authorization::{
    format_decimal_minor, parse_decimal_minor, parse_gid_suffix, parse_public_config,
    parse_shop_local_day, ref_v3, verify_lines_v3, CartLineV3, ExpectedContext, Stage,
    MAX_LINE_V3_CHARS,
};
use shopify_function::prelude::*;
use shopify_function::Result;

use cart_authorization::product_policy;

use cart_authorization::capacity;

#[typegen("schema.graphql")]
mod schema {
    #[query("src/cart_transform_run.graphql", custom_scalar_overrides = {
        "CartTransformRunInput.cart.lines.cost.amountPerQuantity.amount" => ::std::string::String,
    })]
    pub mod run {}
}

struct Output {
    operations: Vec<TransformOperation>,
}
struct TransformOperation {
    line_id: String,
    variant_id: String,
    reference: String,
    /// The readable attribute's key and value.
    label: Option<(String, String)>,
    amount: String,
}

// The supported SDK context writer emits Decimal as an exact JSON string. Its convenience
// Decimal type first converts through f64, so this target deliberately does not construct it.
impl shopify_function::wasm_api::Serialize for Output {
    fn serialize(
        &self,
        context: &mut shopify_function::wasm_api::Context,
    ) -> std::result::Result<(), shopify_function::wasm_api::write::Error> {
        context.write_object(|c| {
            c.write_utf8_str("operations")?;
            c.write_array(|c| {
                for op in &self.operations {
                    c.write_object(|c| {
                        c.write_utf8_str("lineExpand")?;
                        c.write_object(|c| {
                            c.write_utf8_str("cartLineId")?; c.write_utf8_str(&op.line_id)?;
                            c.write_utf8_str("expandedCartItems")?;
                            c.write_array(|c| {
                                c.write_object(|c| {
                                    c.write_utf8_str("merchandiseId")?; c.write_utf8_str(&op.variant_id)?;
                                    c.write_utf8_str("quantity")?; c.write_i32(1)?;
                                    c.write_utf8_str("attributes")?;
                                    c.write_array(|c| {
                                        c.write_object(|c| {
                                            c.write_utf8_str("key")?; c.write_utf8_str(capacity::REF_ATTRIBUTE)?;
                                            c.write_utf8_str("value")?; c.write_utf8_str(&op.reference)
                                        }, 2)?;
                                        if let Some((key, value)) = &op.label {
                                            c.write_object(|c| {
                                                c.write_utf8_str("key")?; c.write_utf8_str(key)?;
                                                c.write_utf8_str("value")?; c.write_utf8_str(value)
                                            }, 2)?;
                                        }
                                        Ok(())
                                    }, 1 + usize::from(op.label.is_some()))?;
                                    c.write_utf8_str("price")?;
                                    c.write_object(|c| {
                                        c.write_utf8_str("adjustment")?;
                                        c.write_object(|c| {
                                            c.write_utf8_str("fixedPricePerUnit")?;
                                            c.write_object(|c| {
                                                c.write_utf8_str("amount")?; c.write_utf8_str(&op.amount)
                                            }, 1)
                                        }, 1)
                                    }, 1)
                                }, 4)
                            }, 1)
                        }, 2)
                    }, 1)?;
                }
                Ok(())
            }, self.operations.len())
        }, 1)
    }
}

fn empty() -> Output {
    Output { operations: vec![] }
}

/// The key and value of an unsigned `Customized: Front, Left chest` cart line property, or nothing when it is odd.
/// The shopper can write anything there, so it is only ever shown: never a reason to refuse or to price differently.
/// A key that starts with `_` would hide the text and could pass for the signed reference.
fn readable_label(label: &str) -> Option<(String, String)> {
    let mut json_bytes = label.len();
    if json_bytes > capacity::MAX_LABEL_JSON_BYTES {
        return None;
    }
    for c in label.chars() {
        if c.is_control() {
            return None;
        }
        json_bytes += usize::from(matches!(c, '"' | '\\'));
    }
    let (key, value) = label.split_once(": ")?;
    (json_bytes <= capacity::MAX_LABEL_JSON_BYTES
        && !key.trim().is_empty()
        && !key.trim_start().starts_with('_')
        && !value.trim().is_empty())
    .then(|| (key.to_string(), value.to_string()))
}

/// All-or-nothing: any invalid customized line, mixed set or over-cap cart emits no price operation.
/// A line without a carrier is skipped: Validation alone decides whether its product may be bought plain.
#[shopify_function]
fn cart_transform_run(input: schema::run::CartTransformRunInput) -> Result<Output> {
    if !input
        .cart()
        .lines()
        .iter()
        .any(|line| line.line().is_some() || line.legacy().is_some())
    {
        return Ok(empty());
    }
    let Some(raw_config) = input.shop().public_config().map(|m| m.value()) else {
        return Ok(empty());
    };
    if raw_config.len() > capacity::MAX_CONFIG_BYTES {
        return Ok(empty());
    }
    let Ok(config) = parse_public_config(raw_config) else {
        return Ok(empty());
    };
    if config.max_buckets > capacity::MAX_BUCKETS
        || config.max_physical_quantity > capacity::MAX_PHYSICAL_QUANTITY
        || input.cart().lines().len() > capacity::MAX_CART_LINES
        || capacity::output_upper_bound(config.max_buckets as usize)
            .is_none_or(|n| n > capacity::MAX_OUTPUT_BYTES)
    {
        return Ok(empty());
    }
    let Ok(today) = parse_shop_local_day(input.shop().local_time().date()) else {
        return Ok(empty());
    };
    // Only a set without base prices (flags = 0) is bound to its Market. `localization.market` is deprecated: stop
    // querying it when no such set can be in a cart any more.
    let Ok(market) = parse_gid_suffix(input.localization().market().id(), "Market") else {
        return Ok(empty());
    };
    let Ok(company_location) = input
        .cart()
        .buyer_identity()
        .and_then(|buyer| buyer.purchasing_company())
        .map(|company| parse_gid_suffix(company.location().id(), "CompanyLocation"))
        .transpose()
    else {
        return Ok(empty());
    };
    let country = input.localization().country().iso_code().to_string();
    let Ok(country) = <[u8; 2]>::try_from(country.as_bytes()) else {
        return Ok(empty());
    };

    let signed_capacity = input.cart().lines().len().min(config.max_buckets as usize);
    let mut lines = Vec::with_capacity(signed_capacity);
    let mut line_ids = Vec::with_capacity(signed_capacity);
    let mut variant_ids = Vec::with_capacity(signed_capacity);
    let mut sources = Vec::with_capacity(signed_capacity);
    let mut currency: Option<([u8; 3], u8)> = None;
    for line in input.cart().lines() {
        // A leftover v2 line is no longer a valid authorization; never price around it.
        if line.legacy().is_some() {
            return Ok(empty());
        }
        let schema::run::cart_transform_run_input::cart::lines::Merchandise::ProductVariant(
            variant,
        ) = line.merchandise()
        else {
            if line.line().is_some() {
                return Ok(empty());
            }
            continue;
        };
        let Ok(variant_num) = parse_gid_suffix(variant.id(), "ProductVariant") else {
            return Ok(empty());
        };
        let Ok(quantity) = u32::try_from(*line.quantity()) else {
            return Ok(empty());
        };
        let carrier = line.line().map(|a| a.value().map(String::as_str));
        if let Some(carrier) = carrier {
            if !capacity::cart_line_id_ok(line.id())
                || line.id().len() > capacity::MAX_CART_LINE_ID_BYTES
                || variant.id().len() > capacity::MAX_VARIANT_ID_BYTES
                || carrier.is_none_or(|c| c.len() > MAX_LINE_V3_CHARS)
            {
                return Ok(empty());
            }
        }
        let Some(Some(carrier)) = carrier else {
            continue;
        };
        let decision = product_policy::classify(
            variant.product().registration().map(|m| m.value().as_str()),
            variant.product().policy().map(|m| m.value().as_str()),
            config.generation,
        );
        if !decision.signed_allowed {
            return Ok(empty());
        }
        if lines.len() >= usize::from(config.max_buckets) {
            return Ok(empty());
        }
        let garment = line.cost().amount_per_quantity();
        let code = garment.currency_code().to_string();
        let Ok(code) = <[u8; 3]>::try_from(code.as_bytes()) else {
            return Ok(empty());
        };
        if currency.is_some_and(|(c, _)| c != code) {
            return Ok(empty());
        }
        let Some(exponent) = cart_authorization::currency_exponent(code) else {
            return Ok(empty());
        };
        currency = Some((code, exponent));
        lines.push(CartLineV3 {
            carrier,
            variant: variant_num,
            quantity,
            // Compared only in another country: a price that is no exact amount must not refuse the signed one.
            observed_unit_minor: parse_decimal_minor(garment.amount(), exponent).ok(),
            selling_plan: line.selling_plan_allocation().is_some(),
        });
        line_ids.push(line.id());
        variant_ids.push(variant.id());
        sources.push(line);
    }
    let Some((currency, exponent)) = currency else {
        return Ok(empty());
    };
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
    let Ok(verified) = verify_lines_v3(&lines, &expected, Stage::Transform) else {
        return Ok(empty());
    };
    let labelled = sources.len() <= capacity::MAX_LABELLED_LINES;
    let mut operations = Vec::with_capacity(verified.claims.len());
    for ((claim, source), (line_id, variant_id)) in verified
        .claims
        .iter()
        .zip(sources)
        .zip(line_ids.into_iter().zip(variant_ids))
    {
        let Ok(amount) = format_decimal_minor(claim.unit_minor, exponent) else {
            return Ok(empty());
        };
        if amount.len() > capacity::MAX_AMOUNT_BYTES {
            return Ok(empty());
        }
        operations.push(TransformOperation {
            line_id: line_id.clone(),
            variant_id: variant_id.clone(),
            reference: ref_v3(&verified.set, claim.index),
            label: labelled
                .then(|| source.label()?.value())
                .flatten()
                .and_then(|label| readable_label(label)),
            amount,
        });
    }
    Ok(Output { operations })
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

    fn run(input: Value) -> Value {
        let mut context = Context::new_with_input(input);
        let root = context.input_get().unwrap();
        let generated = schema::run::CartTransformRunInput::deserialize(&root).unwrap();
        let output = cart_transform_run(generated).unwrap();
        output.serialize(&mut context).unwrap();
        context.finalize_output_and_return().unwrap()
    }
    fn count(input: Value) -> usize {
        run(input)["operations"].as_array().unwrap().len()
    }
    fn amounts(output: &Value) -> Vec<String> {
        output["operations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|op| {
                op["lineExpand"]["expandedCartItems"][0]["price"]["adjustment"]["fixedPricePerUnit"]
                    ["amount"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect()
    }
    fn carrier(input: &Value, line: usize) -> String {
        input["cart"]["lines"][line]["line"]["value"]
            .as_str()
            .unwrap()
            .to_string()
    }

    #[test]
    fn signed_prices_survive_policy_revision_and_one_lost_anchor() {
        let mut input = fixture();
        for line in input["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["registration"]["value"] =
                "11111111111111111111111111111111:2:ready".into();
            line["merchandise"]["product"]["policy"]["value"] =
                "11111111111111111111111111111111:2:optional".into();
        }
        assert_eq!(count(input.clone()), 2);
        input["cart"]["lines"][0]["merchandise"]["product"]["policy"] = Value::Null;
        assert_eq!(count(input.clone()), 2);
        input["cart"]["lines"][0]["merchandise"]["product"]["registration"]["value"] =
            "22222222222222222222222222222222:2:ready".into();
        assert_eq!(count(input), 0);
    }

    #[test]
    fn signed_lines_with_no_product_anchors_still_require_shop_keys() {
        let mut input = fixture();
        for line in input["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["registration"] = Value::Null;
            line["merchandise"]["product"]["policy"] = Value::Null;
        }
        assert_eq!(count(input.clone()), 2);
        input["shop"]["publicConfig"] = Value::Null;
        assert_eq!(count(input), 0);
    }

    #[test]
    fn signed_lines_with_only_illegible_policy_emit_no_price() {
        let mut input = fixture();
        for line in input["cart"]["lines"].as_array_mut().unwrap() {
            line["merchandise"]["product"]["registration"] = Value::Null;
            line["merchandise"]["product"]["policy"]["value"] = "bad".into();
        }
        assert_eq!(count(input), 0);
    }

    #[test]
    fn unmarked_cart_and_invalid_carrier_emit_no_price() {
        let mut input = fixture();
        for line in input["cart"]["lines"].as_array_mut().unwrap() {
            line["line"] = Value::Null;
        }
        assert_eq!(count(input), 0);
        let mut input = fixture();
        input["cart"]["lines"][0]["line"]["value"] = "bad".into();
        assert_eq!(count(input), 0);
    }

    /// A line of one more product without a design, as a quick add button or another app leaves it.
    fn plain_line(input: &Value, id: usize, registration: Value, policy: Value) -> Value {
        let mut line = input["cart"]["lines"][0].clone();
        line["id"] = format!("gid://shopify/CartLine/{id}").into();
        line["line"] = Value::Null;
        line["merchandise"]["id"] = "gid://shopify/ProductVariant/42".into();
        line["merchandise"]["product"] = json!({"registration": registration, "policy": policy});
        line
    }
    fn required_line(input: &Value, id: usize) -> Value {
        let field = |state| json!({"value": format!("{}:1:{state}", "1".repeat(32))});
        plain_line(input, id, field("ready"), field("required"))
    }

    /// Validation refuses the plain product itself (`a_plain_product_beside_designs_is_refused_in_any_order`).
    #[test]
    fn a_plain_product_leaves_every_signed_price_alone_in_any_order() {
        let input = fixture();
        let alone = run(input.clone());
        assert_eq!(amounts(&alone), ["30.33", "30.34"]);
        let field = |generation: &str, rest: &str| json!({"value": format!("{}:{rest}", generation.repeat(32))});
        let fields = [
            Value::Null,
            json!({"value": "bad"}),
            field("1", "1:ready"),
            field("1", "2:pending"),
            field("1", "1:required"),
            field("1", "1:optional"),
            field("2", "1:required"),
        ];
        for registration in &fields {
            for policy in &fields {
                for at in 0..=2 {
                    let mut cart = input.clone();
                    let line = plain_line(&input, 7, registration.clone(), policy.clone());
                    cart["cart"]["lines"]
                        .as_array_mut()
                        .unwrap()
                        .insert(at, line);
                    assert_eq!(run(cart), alone, "{registration} / {policy} at {at}");
                }
            }
        }
    }

    #[test]
    fn a_plain_product_hides_no_bad_design_line() {
        let mut empty_carrier = fixture();
        empty_carrier["cart"]["lines"][1]["line"]["value"] = Value::Null;
        let mut changed = fixture();
        changed["cart"]["lines"][1]["line"]["value"] = "bad".into();
        let mut old_format = fixture();
        old_format["cart"]["lines"][1]["legacy"] =
            json!({"value": "AAEAIAAAAAAAAQAAAAEAAAAAAAAL2g"});
        let mut second_set = fixture();
        second_set["cart"]["lines"][1]["line"]["value"] =
            carrier(&named("33-signed-0-ordinary"), 32).into();
        let mut expired = fixture();
        expired["shop"]["localTime"]["date"] = "2026-12-18".into();
        let mut company = fixture();
        company["cart"]["buyerIdentity"] =
            json!({"purchasingCompany": {"location": {"id": "gid://shopify/CompanyLocation/1"}}});
        for (name, input) in [
            ("empty carrier", empty_carrier),
            ("changed", changed),
            ("old format", old_format),
            ("second set", second_set),
            ("expired", expired),
            ("company", company),
        ] {
            for at in 0..=2 {
                let mut cart = input.clone();
                let line = required_line(&input, 7);
                cart["cart"]["lines"]
                    .as_array_mut()
                    .unwrap()
                    .insert(at, line);
                assert_eq!(count(cart), 0, "{name} at {at}");
            }
        }
        // The old format also counts on the plain product itself.
        let mut cart = fixture();
        let mut line = required_line(&cart, 7);
        line["legacy"] = json!({"value": "AAEAIAAAAAAAAQAAAAEAAAAAAAAL2g"});
        cart["cart"]["lines"].as_array_mut().unwrap().push(line);
        assert_eq!(count(cart), 0);
    }

    #[test]
    fn a_company_gets_only_the_prices_signed_for_its_location() {
        let company = named("32-signed-168-managed");
        let own = company["cart"]["buyerIdentity"].clone();
        let mut other = own.clone();
        other["purchasingCompany"]["location"]["id"] = "gid://shopify/CompanyLocation/1".into();
        let mut unreadable = own.clone();
        unreadable["purchasingCompany"]["location"]["id"] = "gid://shopify/Company/1".into();
        for (buyer, for_company, for_others) in [
            (own, 32, 0),
            (other, 0, 0),
            (unreadable, 0, 0),
            (json!({"purchasingCompany": null}), 0, 2),
            (Value::Null, 0, 2),
        ] {
            for (mut input, expected) in [(company.clone(), for_company), (fixture(), for_others)] {
                input["cart"]["buyerIdentity"] = buyer.clone();
                assert_eq!(count(input), expected, "{buyer}");
            }
        }
    }

    #[test]
    fn stale_v2_cart_attribute_is_not_read() {
        let mut input = fixture();
        input["cart"]["quote"] = json!({"value": "SVNHMgIAAAc"});
        assert_eq!(count(input.clone()), 2);
        for line in input["cart"]["lines"].as_array_mut().unwrap() {
            line["line"] = Value::Null;
            line["merchandise"]["product"]["policy"]["value"] =
                "11111111111111111111111111111111:1:optional".into();
        }
        assert_eq!(count(input), 0);
    }

    #[test]
    fn leftover_v2_line_is_an_invalid_carrier() {
        let mut input = fixture();
        input["cart"]["lines"][1]["legacy"] = json!({"value": "AAEAIAAAAAAAAQAAAAEAAAAAAAAL2g"});
        assert_eq!(count(input.clone()), 0);
        // Even beside an unmanaged product with no v3 line at all.
        input["cart"]["lines"][0]["line"] = Value::Null;
        input["cart"]["lines"][0]["merchandise"]["product"]["registration"] = Value::Null;
        input["cart"]["lines"][0]["merchandise"]["product"]["policy"] = Value::Null;
        input["cart"]["lines"].as_array_mut().unwrap().truncate(1);
        input["cart"]["lines"][0]["legacy"] = json!({"value": "AAEAIAAAAAAAAQAAAAEAAAAAAAAL2g"});
        assert_eq!(count(input), 0);
    }

    #[test]
    fn each_line_sets_its_signed_price_and_copies_the_short_ref() {
        let input = fixture();
        let out = run(input.clone());
        let operations = out["operations"].as_array().unwrap();
        assert_eq!(amounts(&out), ["30.33", "30.34"]);
        for (i, op) in operations.iter().enumerate() {
            let child = &op["lineExpand"]["expandedCartItems"][0];
            assert_eq!(
                op["lineExpand"]["cartLineId"],
                input["cart"]["lines"][i]["id"]
            );
            assert_eq!(
                child["merchandiseId"],
                input["cart"]["lines"][i]["merchandise"]["id"]
            );
            assert_eq!(child["quantity"], 1);
            assert_eq!(child["attributes"][0]["key"], "_insignia_ref_v3");
            assert_eq!(
                child["attributes"][0]["value"],
                cart_authorization::ref_v3(&[0x33; 16], i as u8)
            );
        }
    }

    #[test]
    fn a_usable_label_is_copied_beside_the_ref_and_an_odd_one_only_drops_out() {
        let with_label = |label: Value| {
            let mut input = fixture();
            input["cart"]["lines"][0]["label"] = label;
            run(input)
        };
        let attributes = |output: &Value, line: usize| {
            output["operations"][line]["lineExpand"]["expandedCartItems"][0]["attributes"].clone()
        };
        let plain = run(fixture());
        let longest = |quotes: usize, letters: usize| {
            format!("K: {}{}", "\"".repeat(quotes), "x".repeat(letters))
        };
        for (label, key, value) in [
            (
                "Customized: Front, Left chest",
                "Customized",
                "Front, Left chest",
            ),
            (
                "Personnalisé: Manche: gauche",
                "Personnalisé",
                "Manche: gauche",
            ),
            (&longest(0, 117), "K", &"x".repeat(117)),
            (
                &longest(50, 17),
                "K",
                &format!("{}{}", "\"".repeat(50), "x".repeat(17)),
            ),
        ] {
            let output = with_label(json!({ "value": label }));
            assert_eq!(amounts(&output), ["30.33", "30.34"], "{label}");
            assert_eq!(
                attributes(&output, 0),
                json!([attributes(&plain, 0)[0], {"key": key, "value": value}])
            );
            assert_eq!(attributes(&output, 1), attributes(&plain, 1));
        }
        for odd in [
            "",
            "Front",
            "Customized:Front",
            ": Front",
            " : Front",
            "Customized:  ",
            "_insignia_ref_v3: AAAA",
            " _hidden: Front",
            "Customized: Front\nBack",
            "Customized: Front\u{0}",
            "Customized: Front\u{85}",
            &longest(0, 118),
            &longest(50, 18),
            &format!("K: {}", "é".repeat(59)),
            &"x: y".repeat(5000),
        ] {
            assert_eq!(with_label(json!({ "value": odd })), plain, "{odd:?}");
        }
        assert_eq!(with_label(json!({ "value": null })), plain);
        let mut old_storefront = fixture();
        for line in old_storefront["cart"]["lines"].as_array_mut().unwrap() {
            line.as_object_mut().unwrap().remove("label");
        }
        assert_eq!(run(old_storefront), plain);
    }

    #[test]
    fn a_cart_near_the_line_cap_is_priced_without_labels() {
        for signed in [
            capacity::MAX_LABELLED_LINES,
            capacity::MAX_LABELLED_LINES + 1,
        ] {
            let mut input = named("32-signed-168-managed");
            input["cart"]["lines"]
                .as_array_mut()
                .unwrap()
                .truncate(signed);
            let output = run(input);
            let operations = output["operations"].as_array().unwrap();
            assert_eq!(operations.len(), signed);
            let expected = if signed == capacity::MAX_LABELLED_LINES {
                2
            } else {
                1
            };
            for operation in operations {
                let child = &operation["lineExpand"]["expandedCartItems"][0];
                assert_eq!(child["attributes"].as_array().unwrap().len(), expected);
            }
        }
    }

    #[test]
    fn native_quantity_change_and_removed_line_keep_signed_unit_prices() {
        let mut changed = fixture();
        changed["cart"]["lines"][0]["quantity"] = 7.into();
        changed["cart"]["lines"][1]["quantity"] = 1.into();
        assert_eq!(amounts(&run(changed)), ["30.33", "30.34"]);
        let mut subset = fixture();
        subset["cart"]["lines"].as_array_mut().unwrap().remove(0);
        assert_eq!(amounts(&run(subset)), ["30.34"]);
        let mut reordered = fixture();
        reordered["cart"]["lines"].as_array_mut().unwrap().reverse();
        assert_eq!(amounts(&run(reordered)), ["30.34", "30.33"]);
    }

    /// Checkout may split one signed line into parts with the identical carrier (owner decision,
    /// 21 December 2026). Every part is priced at its signed unit and carries the same short ref.
    fn split(input: &Value, line: usize, id: &str, quantities: [i64; 2]) -> Value {
        let mut out = input.clone();
        let lines = out["cart"]["lines"].as_array_mut().unwrap();
        let mut part = lines[line].clone();
        part["id"] = id.into();
        part["quantity"] = quantities[1].into();
        lines[line]["quantity"] = quantities[0].into();
        lines.push(part);
        out
    }

    #[test]
    fn every_part_of_a_split_signed_line_is_priced_at_its_signed_unit() {
        let input = split(&fixture(), 0, "gid://shopify/CartLine/7", [2, 1]);
        let out = run(input.clone());
        assert_eq!(amounts(&out), ["30.33", "30.34", "30.33"]);
        let operations = out["operations"].as_array().unwrap();
        for (op, (line, index)) in operations.iter().zip([(0, 0u8), (1, 1), (2, 0)]) {
            assert_eq!(
                op["lineExpand"]["cartLineId"],
                input["cart"]["lines"][line]["id"]
            );
            assert_eq!(
                op["lineExpand"]["expandedCartItems"][0]["attributes"][0]["value"],
                cart_authorization::ref_v3(&[0x33; 16], index)
            );
        }
        // An identical carrier copied onto another line of the same signed variant is the same split.
        let mut copied = fixture();
        copied["cart"]["lines"][1]["line"]["value"] = carrier(&fixture(), 0).into();
        assert_eq!(amounts(&run(copied)), ["30.33", "30.33"]);
    }

    #[test]
    fn a_split_part_that_fails_any_check_emits_no_partial_operation() {
        let base = split(&fixture(), 0, "gid://shopify/CartLine/7", [2, 1]);
        let mut different_carrier = base.clone();
        let mut bytes = carrier(&base, 2).into_bytes();
        let at = cart_authorization::PREFIX_V3_CHARS + 30;
        bytes[at] = if bytes[at] == b'A' { b'B' } else { b'A' };
        different_carrier["cart"]["lines"][2]["line"]["value"] =
            String::from_utf8(bytes).unwrap().into();
        assert_eq!(count(different_carrier), 0);
        let mut different_variant = base.clone();
        different_variant["cart"]["lines"][2]["merchandise"]["id"] =
            "gid://shopify/ProductVariant/9007199254740994".into();
        assert_eq!(count(different_variant), 0);
        let mut plan = base.clone();
        plan["cart"]["lines"][2]["sellingPlanAllocation"] =
            json!({"sellingPlan":{"id":"gid://shopify/SellingPlan/1"}});
        assert_eq!(count(plan), 0);
        let mut over = base;
        over["cart"]["lines"][0]["quantity"] = 5000.into();
        over["cart"]["lines"][2]["quantity"] = 5000.into();
        assert_eq!(count(over), 0, "parts are summed against the unit bound");
    }

    #[test]
    fn mixed_forged_and_oversized_carriers_emit_no_partial_operation() {
        let other = named("33-signed-0-ordinary");
        let mut mixed = fixture();
        mixed["cart"]["lines"][1]["line"]["value"] = carrier(&other, 32).into();
        assert_eq!(count(mixed), 0);
        let mut forged = fixture();
        let mut bytes = carrier(&forged, 1).into_bytes();
        let at = cart_authorization::PREFIX_V3_CHARS + 30;
        bytes[at] = if bytes[at] == b'A' { b'B' } else { b'A' };
        forged["cart"]["lines"][1]["line"]["value"] = String::from_utf8(bytes).unwrap().into();
        assert_eq!(count(forged), 0);
        let mut oversized = fixture();
        oversized["cart"]["lines"][1]["line"]["value"] = "A".repeat(MAX_LINE_V3_CHARS + 1).into();
        assert_eq!(count(oversized), 0);
        let mut plan = fixture();
        plan["cart"]["lines"][1]["sellingPlanAllocation"] =
            json!({"sellingPlan":{"id":"gid://shopify/SellingPlan/1"}});
        assert_eq!(count(plan), 0);
    }

    #[test]
    fn transform_accepts_canonical_zero_and_echoes_target_local_id() {
        let mut input = fixture();
        input["cart"]["lines"][0]["id"] = "gid://shopify/CartLine/0".into();
        let output = run(input.clone());
        let operations = output["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 2);
        assert_eq!(
            operations[0]["lineExpand"]["cartLineId"],
            input["cart"]["lines"][0]["id"]
        );
        for bad_id in [
            "gid://shopify/CartLine/00",
            "gid://shopify/CartLine/01",
            "gid://shopify/ProductVariant/0",
        ] {
            let mut bad = input.clone();
            bad["cart"]["lines"][0]["id"] = bad_id.into();
            assert_eq!(count(bad), 0);
        }
    }

    #[test]
    fn capacity_fixtures_are_bounded_and_the_over_cap_cart_emits_nothing() {
        for (name, signed) in [
            ("10-signed-190-ordinary", 10),
            ("32-signed-168-ordinary", 32),
            ("33-signed-0-ordinary", 0),
            ("32-signed-168-managed", 32),
        ] {
            let output = run(named(name));
            let bytes = serde_json::to_vec(&output).unwrap();
            std::eprintln!("transform {name}: {} output bytes", bytes.len());
            assert_eq!(output["operations"].as_array().unwrap().len(), signed);
            assert!(bytes.len() <= capacity::output_upper_bound(signed).unwrap());
        }
    }

    /// The cap is on customized cart lines, not signed indices: a split part is one more operation.
    #[test]
    fn a_split_part_beyond_32_customized_cart_lines_emits_nothing() {
        let full = named("32-signed-168-ordinary");
        let with_part = |replaced: usize| {
            let mut input = full.clone();
            let lines = input["cart"]["lines"].as_array_mut().unwrap();
            let mut part = lines[0].clone();
            part["id"] = "gid://shopify/CartLine/9999".into();
            lines[replaced] = part;
            input
        };
        assert_eq!(
            run(with_part(31))["operations"].as_array().unwrap().len(),
            32
        );
        assert_eq!(
            run(with_part(199))["operations"].as_array().unwrap().len(),
            0
        );
    }

    #[test]
    fn serializer_matches_the_exact_output_upper_bound() {
        let line_id = format!("gid://shopify/CartLine/{}", "9".repeat(36));
        let variant_id = format!("gid://shopify/ProductVariant/{}", "9".repeat(20));
        assert_eq!(line_id.len(), capacity::MAX_CART_LINE_ID_BYTES);
        assert_eq!(variant_id.len(), capacity::MAX_VARIANT_ID_BYTES);
        let widest_label = format!(
            "KK: {}é",
            "\"".repeat((capacity::MAX_LABEL_JSON_BYTES - 6) / 2)
        );
        for n in [0usize, 1, 32] {
            let output = Output {
                operations: (0..n)
                    .map(|_| TransformOperation {
                        line_id: line_id.clone(),
                        variant_id: variant_id.clone(),
                        reference: "A".repeat(capacity::MAX_REF_BYTES),
                        label: readable_label(&widest_label),
                        amount: "9".repeat(capacity::MAX_AMOUNT_BYTES),
                    })
                    .collect(),
            };
            let mut context = Context::new_with_input(serde_json::json!({}));
            output.serialize(&mut context).unwrap();
            let value = context.finalize_output_and_return().unwrap();
            assert_eq!(
                serde_json::to_vec(&value).unwrap().len(),
                capacity::output_upper_bound(n).unwrap(),
                "{n}"
            );
        }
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
            assert_eq!(count(input), 0, "{field}");
        }
    }

    #[test]
    fn ten_thousand_customized_units_pass_and_ten_thousand_one_reject() {
        let input = named("10k-physical");
        assert_eq!(amounts(&run(input.clone())), ["30.33", "30.33"]);
        let mut over = input;
        over["cart"]["lines"][0]["quantity"] = 5001.into();
        assert_eq!(count(over), 0);
    }

    /// A set with base prices serves another country when every garment costs its signed base there.
    #[test]
    fn another_country_gets_the_signed_price_only_at_equal_garment_prices() {
        let input = named("other-country");
        assert_ne!(input["localization"]["country"]["isoCode"], "DE");
        assert_eq!(amounts(&run(input.clone())), ["30.33", "30.34"]);
        let garment = |line: usize, amount: Value| {
            let mut x = input.clone();
            x["cart"]["lines"][line]["cost"]["amountPerQuantity"]["amount"] = amount;
            x
        };
        for equal in ["25", "25.0", "25.00"] {
            assert_eq!(count(garment(1, equal.into())), 2, "{equal}");
        }
        // One other price refuses the whole cart, also when it equals the signed unit price of that line.
        for other in [
            "25.01", "24.99", "0", "30.34", "2500", "25.001", "-25", "x", "",
        ] {
            assert_eq!(count(garment(1, other.into())), 0, "{other}");
        }
        // In the signed country the merchant may change the garment price: the accepted price stays.
        let mut home = garment(1, "26.00".into());
        home["localization"]["country"]["isoCode"] = "DE".into();
        assert_eq!(count(home), 2);
        let mut currency = input.clone();
        for line in currency["cart"]["lines"].as_array_mut().unwrap() {
            line["cost"]["amountPerQuantity"]["currencyCode"] = "USD".into();
        }
        assert_eq!(count(currency), 0);
        // Two sets never mix, whichever comes first.
        let plain = fixture();
        for (cart, other) in [(&input, &plain), (&plain, &input)] {
            let mut mixed = cart.clone();
            mixed["cart"]["lines"][1]["line"]["value"] = carrier(other, 1).into();
            assert_eq!(count(mixed), 0);
        }
    }

    #[test]
    fn a_set_without_base_prices_stays_in_its_country_at_any_garment_price() {
        for amount in ["10.00", "30.33"] {
            let mut input = fixture();
            for line in input["cart"]["lines"].as_array_mut().unwrap() {
                line["cost"]["amountPerQuantity"]["amount"] = amount.into();
            }
            assert_eq!(count(input.clone()), 2, "{amount}");
            input["localization"]["country"]["isoCode"] = "FR".into();
            assert_eq!(count(input), 0, "{amount}");
        }
    }

    #[test]
    fn context_expiry_variant_policy_and_marker_changes_are_enforced() {
        for bad in [
            {
                let mut x = fixture();
                x["cart"]["lines"][1]["merchandise"]["id"] =
                    "gid://shopify/ProductVariant/9007199254740994".into();
                x
            },
            {
                let mut x = fixture();
                x["localization"]["country"]["isoCode"] = "US".into();
                x
            },
            {
                let mut x = fixture();
                x["localization"]["market"]["id"] = "gid://shopify/Market/43".into();
                x
            },
            {
                let mut x = fixture();
                x["cart"]["lines"][1]["cost"]["amountPerQuantity"]["currencyCode"] = "USD".into();
                x
            },
            {
                let mut x = fixture();
                x["shop"]["localTime"]["date"] = "2026-12-18".into(); // D+3
                x
            },
            {
                let mut x = fixture();
                x["cart"]["lines"][1]["merchandise"]["product"]["registration"] =
                    json!({"value":"22222222222222222222222222222222:1:ready"});
                x
            },
        ] {
            assert_eq!(count(bad), 0);
        }
        let mut last_valid_day = fixture();
        last_valid_day["shop"]["localTime"]["date"] = "2026-12-17".into();
        assert_eq!(count(last_valid_day), 2);
        // A line that lost its design gets no price, and the other design keeps its own.
        let mut unmarked = fixture();
        unmarked["cart"]["lines"][1]["line"] = Value::Null;
        assert_eq!(amounts(&run(unmarked)), ["30.33"]);
    }

    #[test]
    fn revoked_and_out_of_window_public_keys_emit_no_price_operation() {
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
            assert_eq!(count(input), 0, "{field}");
        }
        for field in ["revoked", "firstDay", "lastDay"] {
            let mut input = fixture();
            let mut config: Value =
                serde_json::from_str(input["shop"]["publicConfig"]["value"].as_str().unwrap())
                    .unwrap();
            config["keys"][0].as_object_mut().unwrap().remove(field);
            input["shop"]["publicConfig"]["value"] = config.to_string().into();
            assert_eq!(count(input), 0, "{field} omitted");
        }
    }
}
