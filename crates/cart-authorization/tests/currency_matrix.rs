use cart_authorization::currency_exponent;
#[test]
fn every_admitted_currency_agrees_with_versioned_ts_matrix() {
    let matrix: serde_json::Value = serde_json::from_str(include_str!(
        "../../../packages/cart-authorization/fixtures/currency-matrix-v2.json"
    ))
    .unwrap();
    assert_eq!(
        matrix["version"],
        cart_authorization::CURRENCY_MATRIX_VERSION
    );
    let admitted = matrix["exponents"].as_object().unwrap();
    for (code, exponent) in admitted {
        let bytes: [u8; 3] = code.as_bytes().try_into().unwrap();
        assert_eq!(
            currency_exponent(bytes),
            Some(exponent.as_u64().unwrap() as u8),
            "{code}"
        );
    }
    assert_eq!(currency_exponent(*b"CFP"), None);
    assert_eq!(currency_exponent(*b"XXX"), None);
    assert_eq!(currency_exponent(*b"BTC"), None);
    assert_eq!(currency_exponent(*b"USX"), None);
    for a in b'A'..=b'Z' {
        for b in b'A'..=b'Z' {
            for c in b'A'..=b'Z' {
                let code = [a, b, c];
                let name = std::str::from_utf8(&code).unwrap();
                let expected = admitted.get(name).map(|v| v.as_u64().unwrap() as u8);
                assert_eq!(currency_exponent(code), expected, "{name}");
            }
        }
    }
}
#[test]
fn shopify_decimals_are_exact_for_zero_two_and_three_decimals() {
    use cart_authorization::{format_decimal_minor, parse_decimal_minor};
    // Shopify writes at least one decimal, also for a currency without any.
    assert_eq!(parse_decimal_minor("1500.0", 0), Ok(1500));
    assert_eq!(parse_decimal_minor("1500.0", 2), Ok(150_000));
    assert_eq!(parse_decimal_minor("1.5", 3), Ok(1500));
    assert!(parse_decimal_minor("1500.5", 0).is_err());
    assert_eq!(format_decimal_minor(1500, 0).unwrap(), "1500");
    assert_eq!(format_decimal_minor(1500, 3).unwrap(), "1.500");
}
