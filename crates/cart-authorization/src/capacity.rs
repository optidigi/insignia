use crate::MAX_LINES_V3;

// The shared vectors hold the shopper's limits from packages/contracts, and a test compares them with these.
/// Most pieces of one customized line, over all its split parts.
pub const MAX_LINE_QUANTITY: u32 = 500_000;
pub const MAX_CONFIG_BYTES: usize = 1_024;
/// Most cart lines of any kind in a cart with a customized line.
pub const MAX_CART_LINES: usize = 200;
pub const MAX_CART_LINE_ID_BYTES: usize = 59;
pub const MAX_VARIANT_ID_BYTES: usize = 49;
/// Transform child attribute: `_insignia_ref_v3` = base64url(set UUID || line index).
pub const REF_ATTRIBUTE: &str = "_insignia_ref_v3";
pub const MAX_REF_BYTES: usize = crate::REF_V3_CHARS;
/// Longest unsigned label (`Customized: Front`) that Transform copies, as UTF-8 inside a JSON string. It is far below
/// Shopify's 255 characters for an attribute value.
pub const MAX_LABEL_JSON_BYTES: usize = 120;
/// A cart with more customized lines gets no labels. Lower this when the largest cart takes too much of Shopify's
/// limits for output or instructions.
pub const MAX_LABELLED_LINES: usize = 64;
pub const MAX_AMOUNT_BYTES: usize = 21;
/// Shopify allows 40,000 bytes of MessagePack; as JSON it is always more. The build fails when a full cart could write more.
pub const MAX_OUTPUT_BYTES: usize = 32_000;
const _: () = assert!(
    output_upper_bound(MAX_LINES_V3 as usize, false) <= MAX_OUTPUT_BYTES
        && output_upper_bound(MAX_LABELLED_LINES, true) <= MAX_OUTPUT_BYTES
);

pub fn cart_line_id_ok(value: &str) -> bool {
    let Some(suffix) = value.strip_prefix("gid://shopify/CartLine/") else {
        return false;
    };
    let bytes = suffix.as_bytes();
    if bytes.len() == 36 {
        return bytes.iter().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        });
    }
    !bytes.is_empty()
        && bytes.len() <= 20
        && (bytes == b"0" || bytes[0] != b'0')
        && bytes.iter().all(u8::is_ascii_digit)
}

// The custom serializer's compact JSON is 17 bytes for an empty operations array,
// 200 fixed bytes per lineExpand operation (with the 16-byte `_insignia_ref_v3` key),
// 22 for a label attribute (its `: ` is not written), one separator per additional
// operation, and the four unescaped ASCII values. The
// Transform crate checks this against the real serializer, and production-vectors
// checks it for every runner row.
pub const fn output_upper_bound(lines: usize, labelled: bool) -> usize {
    let label = if labelled {
        22 - 2 + MAX_LABEL_JSON_BYTES
    } else {
        0
    };
    let per_operation = 200
        + MAX_CART_LINE_ID_BYTES
        + MAX_VARIANT_ID_BYTES
        + MAX_REF_BYTES
        + label
        + MAX_AMOUNT_BYTES;
    17 + lines * per_operation + lines.saturating_sub(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cart_line_width_and_grammar() {
        assert!(cart_line_id_ok(
            "gid://shopify/CartLine/18446744073709551615"
        ));
        assert!(cart_line_id_ok(
            "gid://shopify/CartLine/00000000-0000-4000-8000-000000000001"
        ));
        assert!(!cart_line_id_ok(
            "gid://shopify/CartLine/00000000-0000-4000-8000-000000000001X"
        ));
        assert!(cart_line_id_ok("gid://shopify/CartLine/0"));
        assert!(!cart_line_id_ok("gid://shopify/CartLine/00"));
        assert!(!cart_line_id_ok("gid://shopify/CartLine/01"));
        assert!(!cart_line_id_ok("gid://shopify/CartLine/"));
        assert!(!cart_line_id_ok("gid://shopify/ProductVariant/0"));
        assert!(!cart_line_id_ok(
            "gid://shopify/CartLine/184467440737095516150"
        ));
    }
    #[test]
    fn exact_output_bound() {
        assert_eq!(output_upper_bound(64, true), 31_568);
        assert_eq!(output_upper_bound(64, false), 22_608);
    }
}
