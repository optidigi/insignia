/// Shopify's number of decimals per currency. Tested equal to the table in
/// packages/contracts/src/v1/currency.ts, which says where they come from.
pub const CURRENCY_MATRIX_VERSION: &str = "shopify-currency-exponents-v2";
pub fn currency_exponent(code: [u8; 3]) -> Option<u8> {
    match &code {
        b"BIF" | b"BYR" | b"CLP" | b"DJF" | b"GNF" | b"ISK" | b"JPY" | b"KMF" | b"KRW" | b"MGA"
        | b"MRU" | b"PYG" | b"RWF" | b"UGX" | b"VND" | b"VUV" | b"XAF" | b"XOF" | b"XPF" => Some(0),
        b"AED" | b"AFN" | b"ALL" | b"AMD" | b"ANG" | b"AOA" | b"ARS" | b"AUD" | b"AWG" | b"AZN"
        | b"BAM" | b"BBD" | b"BDT" | b"BGN" | b"BMD" | b"BND" | b"BOB" | b"BRL" | b"BSD"
        | b"BTN" | b"BWP" | b"BYN" | b"BZD" | b"CAD" | b"CDF" | b"CHF" | b"CNY" | b"COP"
        | b"CRC" | b"CVE" | b"CZK" | b"DKK" | b"DOP" | b"DZD" | b"EGP" | b"ERN" | b"ETB"
        | b"EUR" | b"FJD" | b"FKP" | b"GBP" | b"GEL" | b"GHS" | b"GIP" | b"GMD" | b"GTQ"
        | b"GYD" | b"HKD" | b"HNL" | b"HRK" | b"HTG" | b"HUF" | b"IDR" | b"ILS" | b"INR"
        | b"IRR" | b"JEP" | b"JMD" | b"KES" | b"KGS" | b"KHR" | b"KID" | b"KYD" | b"KZT"
        | b"LAK" | b"LBP" | b"LKR" | b"LRD" | b"LSL" | b"LTL" | b"LVL" | b"MAD" | b"MDL"
        | b"MKD" | b"MMK" | b"MNT" | b"MOP" | b"MUR" | b"MVR" | b"MWK" | b"MXN" | b"MYR"
        | b"MZN" | b"NAD" | b"NGN" | b"NIO" | b"NOK" | b"NPR" | b"NZD" | b"PAB" | b"PEN"
        | b"PGK" | b"PHP" | b"PKR" | b"PLN" | b"QAR" | b"RON" | b"RSD" | b"RUB" | b"SAR"
        | b"SBD" | b"SCR" | b"SDG" | b"SEK" | b"SGD" | b"SHP" | b"SLL" | b"SOS" | b"SRD"
        | b"SSP" | b"STD" | b"STN" | b"SYP" | b"SZL" | b"THB" | b"TJS" | b"TMT" | b"TOP"
        | b"TRY" | b"TTD" | b"TWD" | b"TZS" | b"UAH" | b"USD" | b"UYU" | b"UZS" | b"VED"
        | b"VEF" | b"VES" | b"WST" | b"XCD" | b"XCG" | b"YER" | b"ZAR" | b"ZMW" => Some(2),
        b"BHD" | b"IQD" | b"JOD" | b"KWD" | b"LYD" | b"OMR" | b"TND" => Some(3),
        _ => None,
    }
}
