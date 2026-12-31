//! Cart-line authorization v3 (exact layout: docs/architecture/CART-LINE-V3.md).
//!
//! One Ed25519 signature per issuance covers a 113-byte header that commits to a Merkle root of
//! per-line records (index, real variant, unit price and the garment's own unit price). Each customized cart line carries the shared
//! 236-character signed prefix, its own record and its inclusion proof. Quantity is not signed.
//! A cart holds at most one set: the signature is verified once per cart and every line is checked
//! against the same prefix and root. Checkout may split one signed line into several cart lines
//! (e.g. a "Buy X get Y" discount); an index may repeat only with the byte-identical carrier.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::Signature;
use sha2::{Digest, Sha512_256};

use crate::{capacity::MAX_LINE_QUANTITY, currency_exponent, Error, VerificationKey};

pub const DOMAIN_V3: &[u8] = b"Insignia\0CartLineAuthorization\0v3\0";
pub const LEAF_LABEL_V3: &[u8] = b"Insignia\0CartLine\0v3\0";
pub const HEADER_V3_LEN: usize = 113;
pub const PREFIX_V3_LEN: usize = HEADER_V3_LEN + 64;
/// 177 bytes is a multiple of three, so the prefix encodes to exactly 236 characters.
pub const PREFIX_V3_CHARS: usize = 236;
pub const RECORD_V3_LEN: usize = 25;
pub const HASH_LEN: usize = 32;
/// Most signed lines in one set, and most customized cart lines in one cart.
pub const MAX_LINES_V3: u8 = 64;
pub const MAX_DEPTH_V3: u8 = depth_for_count(MAX_LINES_V3);
pub const MAX_TAIL_V3_LEN: usize = RECORD_V3_LEN + HASH_LEN * MAX_DEPTH_V3 as usize;
pub const MAX_LINE_V3_CHARS: usize = PREFIX_V3_CHARS + tail_chars(MAX_DEPTH_V3);
pub const REF_V3_LEN: usize = 17;
pub const REF_V3_CHARS: usize = 23;

const LEAF_TAG: u8 = 0;
const NODE_TAG: u8 = 1;
const EMPTY_TAG: u8 = 2;

/// Unpadded base64 characters of `bytes` bytes.
const fn base64_chars(bytes: usize) -> usize {
    (bytes * 4).div_ceil(3)
}

/// Base64 characters of a record plus `depth` proof hashes (no padding).
pub const fn tail_chars(depth: u8) -> usize {
    base64_chars(RECORD_V3_LEN + HASH_LEN * depth as usize)
}

/// Proof depth fixed by the signed line count: ceil(log2 n), 0 for one line.
pub const fn depth_for_count(count: u8) -> u8 {
    let mut depth = 0u8;
    while (1u32 << depth) < count as u32 {
        depth += 1;
    }
    depth
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HeaderV3 {
    pub raw: [u8; HEADER_V3_LEN],
    /// flags = 3: the set holds a company's own prices, and `market` is that company's location ID.
    pub company: bool,
    pub key_id: u16,
    pub generation: [u8; 16],
    pub epoch: u32,
    pub quote: [u8; 16],
    pub set: [u8; 16],
    pub count: u8,
    pub depth: u8,
    pub currency: [u8; 3],
    pub exponent: u8,
    pub country: [u8; 2],
    pub market: u64,
    pub valid_through_day: u32,
    pub root: [u8; HASH_LEN],
}

pub struct PrefixV3 {
    pub header: HeaderV3,
    pub signature: [u8; 64],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LineTailV3 {
    raw: [u8; RECORD_V3_LEN],
    pub index: u8,
    pub variant: u64,
    pub unit_minor: u64,
    /// The garment's own unit price.
    pub base_minor: u64,
    pub depth: u8,
    pub proof: [[u8; HASH_LEN]; MAX_DEPTH_V3 as usize],
}

impl LineTailV3 {
    /// The exact signed record bytes.
    pub fn record(&self) -> &[u8] {
        &self.raw
    }
}

/// Equality eight bytes at a time. In the Functions, `==` on slices compares one byte at a time.
fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    let ((a_words, a_rest), (b_words, b_rest)) = (a.as_chunks::<8>(), b.as_chunks::<8>());
    a.len() == b.len()
        && a_rest == b_rest
        && a_words
            .iter()
            .zip(b_words)
            .all(|(x, y)| u64::from_ne_bytes(*x) == u64::from_ne_bytes(*y))
}

/// Strict canonical unpadded base64url of exactly `out.len()` bytes. The decoder itself refuses another alphabet,
/// padding and unused bits that are not zero.
fn canonical_into(value: &[u8], out: &mut [u8]) -> Result<(), Error> {
    if value.len() != base64_chars(out.len()) {
        return Err(Error::Encoding);
    }
    let mut decoded = [0u8; MAX_TAIL_V3_LEN]; // The longest part of a carrier.
    let n = URL_SAFE_NO_PAD
        .decode_slice(value, &mut decoded)
        .map_err(|_| Error::Encoding)?;
    if n != out.len() {
        return Err(Error::Encoding);
    }
    out.copy_from_slice(&decoded[..n]);
    Ok(())
}

pub fn decode_prefix_v3(value: &[u8]) -> Result<PrefixV3, Error> {
    let mut raw = [0u8; PREFIX_V3_LEN];
    canonical_into(value, &mut raw)?;
    let h: [u8; HEADER_V3_LEN] = raw[..HEADER_V3_LEN].try_into().unwrap();
    if &h[..4] != b"ISG3" || h[4] != 3 || !matches!(h[5], 1 | 3) || h[112] != 0 {
        return Err(Error::Header);
    }
    let count = h[60];
    if count == 0 || count > MAX_LINES_V3 || h[61] != depth_for_count(count) {
        return Err(Error::Header);
    }
    let currency: [u8; 3] = h[62..65].try_into().unwrap();
    let country: [u8; 2] = h[66..68].try_into().unwrap();
    if !currency.iter().all(u8::is_ascii_uppercase)
        || !country.iter().all(u8::is_ascii_uppercase)
        || currency_exponent(currency) != Some(h[65])
    {
        return Err(Error::UnsupportedCurrency);
    }
    Ok(PrefixV3 {
        header: HeaderV3 {
            raw: h,
            company: h[5] == 3,
            key_id: u16::from_be_bytes(h[6..8].try_into().unwrap()),
            generation: h[8..24].try_into().unwrap(),
            epoch: u32::from_be_bytes(h[24..28].try_into().unwrap()),
            quote: h[28..44].try_into().unwrap(),
            set: h[44..60].try_into().unwrap(),
            count,
            depth: h[61],
            currency,
            exponent: h[65],
            country,
            market: u64::from_be_bytes(h[68..76].try_into().unwrap()),
            valid_through_day: u32::from_be_bytes(h[76..80].try_into().unwrap()),
            root: h[80..112].try_into().unwrap(),
        },
        signature: raw[HEADER_V3_LEN..].try_into().unwrap(),
    })
}

/// Decode the per-line tail after the shared prefix; its exact length follows from the signed depth.
pub fn decode_tail_v3(value: &[u8], depth: u8) -> Result<LineTailV3, Error> {
    if depth > MAX_DEPTH_V3 {
        return Err(Error::Header);
    }
    let mut raw = [0u8; MAX_TAIL_V3_LEN];
    canonical_into(value, &mut raw[..RECORD_V3_LEN + HASH_LEN * depth as usize])?;
    let record: [u8; RECORD_V3_LEN] = raw[..RECORD_V3_LEN].try_into().unwrap();
    let mut proof = [[0u8; HASH_LEN]; MAX_DEPTH_V3 as usize];
    for (k, slot) in proof.iter_mut().take(depth as usize).enumerate() {
        let start = RECORD_V3_LEN + HASH_LEN * k;
        slot.copy_from_slice(&raw[start..start + HASH_LEN]);
    }
    let tail = LineTailV3 {
        raw: record,
        index: record[0],
        variant: u64::from_be_bytes(record[1..9].try_into().unwrap()),
        unit_minor: u64::from_be_bytes(record[9..17].try_into().unwrap()),
        base_minor: u64::from_be_bytes(record[17..25].try_into().unwrap()),
        depth,
        proof,
    };
    if tail.variant == 0 {
        return Err(Error::Line);
    }
    Ok(tail)
}

pub fn leaf_hash_v3(record: &[u8]) -> [u8; HASH_LEN] {
    let mut h = Sha512_256::new();
    h.update([LEAF_TAG]);
    h.update(LEAF_LABEL_V3);
    h.update(record);
    h.finalize().into()
}

pub fn node_hash_v3(left: &[u8; HASH_LEN], right: &[u8; HASH_LEN]) -> [u8; HASH_LEN] {
    let mut h = Sha512_256::new();
    h.update([NODE_TAG]);
    h.update(left);
    h.update(right);
    h.finalize().into()
}

pub fn empty_slot_v3() -> [u8; HASH_LEN] {
    let mut h = Sha512_256::new();
    h.update([EMPTY_TAG]);
    h.update(LEAF_LABEL_V3);
    h.finalize().into()
}

/// Root recomputed from one record and its proof. Bit k of the index selects the side at level k.
pub fn proof_root_v3(tail: &LineTailV3) -> [u8; HASH_LEN] {
    let mut node = leaf_hash_v3(tail.record());
    for (k, sibling) in tail.proof.iter().take(tail.depth as usize).enumerate() {
        node = if (tail.index >> k) & 1 == 1 {
            node_hash_v3(sibling, &node)
        } else {
            node_hash_v3(&node, sibling)
        };
    }
    node
}

/// Tree nodes (leaves and inner nodes below the root) already proven to lead to the signed root,
/// by level and position, including every sibling an accepted proof used.
///
/// A later line of the same cart stops hashing at the first proven node on its path, but each of its
/// siblings must still equal the proven node at that position (byte comparison). Under collision
/// resistance a tree has one value per position, so the accepted carriers are exactly those full
/// verification accepts; this only removes repeated hashing (design fallback 2).
struct VerifiedNodes {
    nodes: [[Option<[u8; HASH_LEN]>; MAX_LINES_V3 as usize]; MAX_DEPTH_V3 as usize],
}

impl VerifiedNodes {
    fn new() -> Self {
        Self {
            nodes: [[None; MAX_LINES_V3 as usize]; MAX_DEPTH_V3 as usize],
        }
    }

    fn proven(&self, level: usize, position: usize) -> Option<&[u8; HASH_LEN]> {
        self.nodes[level][position].as_ref()
    }

    fn includes(&mut self, tail: &LineTailV3, root: &[u8; HASH_LEN]) -> bool {
        let depth = usize::from(tail.depth);
        let index = usize::from(tail.index);
        let proof = &tail.proof[..depth];
        // Every sibling at an already proven position must be exactly that node.
        for (level, sibling) in proof.iter().enumerate() {
            if self
                .proven(level, (index >> level) ^ 1)
                .is_some_and(|known| !same_bytes(known, sibling))
            {
                return false;
            }
        }
        let mut path = [[0u8; HASH_LEN]; MAX_DEPTH_V3 as usize];
        let mut node = leaf_hash_v3(tail.record());
        let mut proven_from = depth;
        for (level, sibling) in proof.iter().enumerate() {
            if let Some(known) = self.proven(level, index >> level) {
                if !same_bytes(known, &node) {
                    return false;
                }
                // Its siblings up to the root were proven with it, and compared above.
                if (level..depth).any(|k| self.proven(k, (index >> k) ^ 1).is_none()) {
                    return false;
                }
                proven_from = level;
                break;
            }
            path[level] = node;
            node = if (index >> level) & 1 == 1 {
                node_hash_v3(sibling, &node)
            } else {
                node_hash_v3(&node, sibling)
            };
        }
        if proven_from == depth && node != *root {
            return false;
        }
        for level in 0..proven_from {
            self.nodes[level][index >> level] = Some(path[level]);
            self.nodes[level][(index >> level) ^ 1] = Some(proof[level]);
        }
        true
    }
}

/// The short reference Transform copies to the expanded child: base64url(set UUID || index).
pub fn ref_v3(set: &[u8; 16], index: u8) -> String {
    let mut raw = [0u8; REF_V3_LEN];
    raw[..16].copy_from_slice(set);
    raw[16] = index;
    URL_SAFE_NO_PAD.encode(raw)
}

#[derive(Clone, Copy)]
pub struct ExpectedContext<'a> {
    pub generation: [u8; 16],
    pub epoch: u32,
    pub currency: [u8; 3],
    pub country: [u8; 2],
    /// The Shopify B2B location the buyer buys for.
    pub company_location: Option<u64>,
    pub current_day: u32,
    pub keys: &'a [VerificationKey],
}

/// One customized cart line as observed by a Function. Only lines carrying the v3 property are passed.
pub struct CartLineV3<'a> {
    pub carrier: &'a str,
    pub variant: u64,
    pub quantity: u32,
    /// The pre-discount unit price this Function sees, `None` when it has no exact amount.
    pub observed_unit_minor: Option<u64>,
    pub selling_plan: bool,
}

/// Which Function verifies, so which price it sees on a line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    /// Cart Transform sees the garment's own price in the buyer's country.
    Transform,
    /// Validation sees the price Transform left on the line: what the buyer pays before discounts.
    Validation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LineClaimV3 {
    pub index: u8,
    pub unit_minor: u64,
}

pub struct VerifiedLinesV3 {
    pub set: [u8; 16],
    /// In the order of the input lines.
    pub claims: Vec<LineClaimV3>,
}

/// Verify every customized line of one cart independently against one signed set.
///
/// Set-level checks and the single signature verification come from the first line's prefix; every
/// line must carry the byte-identical prefix (one set per cart). Per line: canonical tail of the exact
/// signed depth, index below the signed count, signed real variant, no selling plan, Merkle inclusion
/// and the observed price: Validation always requires the signed unit price.
///
/// The currency is always the signed one. A set serves another country too: there Transform
/// requires every garment to cost its signed base price, so the signed unit price is right there too.
/// Validation can't see the garment's price any more and relies on the signed unit price alone.
///
/// A company's prices (flags = 3) hold only for a buyer at the signed company location, and every other
/// set only for a buyer without a company. Shopify names the location, so no price has to tell them apart.
///
/// A split signed line repeats its index: every
/// part must carry the byte-identical carrier (so the same signed variant) and pass every per-line
/// check; distinct indices are bounded by the signed count. Quantities are only bounded, summed over
/// the parts of each signed line, never compared with any signed value.
pub fn verify_lines_v3(
    lines: &[CartLineV3<'_>],
    expected: &ExpectedContext<'_>,
    stage: Stage,
) -> Result<VerifiedLinesV3, Error> {
    let Some(first) = lines.first() else {
        return Ok(VerifiedLinesV3 {
            set: [0; 16],
            claims: Vec::new(),
        });
    };
    let first = first.carrier.as_bytes();
    if first.len() < PREFIX_V3_CHARS {
        return Err(Error::Encoding);
    }
    let prefix_chars = &first[..PREFIX_V3_CHARS];
    let prefix = decode_prefix_v3(prefix_chars)?;
    let h = &prefix.header;
    let other_country = h.country != expected.country;
    if h.generation != expected.generation
        || h.epoch != expected.epoch
        || h.currency != expected.currency
        || h.company.then_some(h.market) != expected.company_location
    {
        return Err(Error::Context);
    }
    if expected.current_day > h.valid_through_day || h.valid_through_day - expected.current_day > 2
    {
        return Err(Error::Expired);
    }
    let line_chars = PREFIX_V3_CHARS + tail_chars(h.depth);
    // The carrier and the quantity so far of each signed line.
    let mut signed: [Option<(&[u8], u32)>; MAX_LINES_V3 as usize] = [None; MAX_LINES_V3 as usize];
    let mut total = 0u64;
    let mut claims = Vec::with_capacity(lines.len());
    let mut verified = VerifiedNodes::new();
    for line in lines {
        let carrier = line.carrier.as_bytes();
        if carrier.len() != line_chars || !same_bytes(&carrier[..PREFIX_V3_CHARS], prefix_chars) {
            return Err(Error::MixedSet);
        }
        if line.selling_plan || line.quantity == 0 {
            return Err(Error::Line);
        }
        let tail = decode_tail_v3(&carrier[PREFIX_V3_CHARS..], h.depth)?;
        if tail.index >= h.count || tail.variant != line.variant {
            return Err(Error::Line);
        }
        // A repeated index is a split part of one signed line: only the identical carrier may repeat.
        let parts = &mut signed[usize::from(tail.index)];
        let earlier = match *parts {
            Some((first, _)) if !same_bytes(first, carrier) => return Err(Error::Duplicate),
            Some((_, quantity)) => quantity,
            None => 0,
        };
        let required_price = match stage {
            Stage::Validation => Some(tail.unit_minor),
            Stage::Transform if other_country => Some(tail.base_minor),
            Stage::Transform => None,
        };
        if let Some(price) = required_price {
            if line.observed_unit_minor.ok_or(Error::MissingPrice)? != price {
                return Err(Error::Line);
            }
        }
        // Plain engineering bounds and overflow defence only; quantity is not a signed claim.
        let quantity = earlier.checked_add(line.quantity).ok_or(Error::Overflow)?;
        if quantity > MAX_LINE_QUANTITY {
            return Err(Error::Line);
        }
        *parts = Some((carrier, quantity));
        total = total
            .checked_add(
                tail.unit_minor
                    .checked_mul(u64::from(line.quantity))
                    .ok_or(Error::Overflow)?,
            )
            .ok_or(Error::Overflow)?;
        if !verified.includes(&tail, &h.root) {
            return Err(Error::Proof);
        }
        claims.push(LineClaimV3 {
            index: tail.index,
            unit_minor: tail.unit_minor,
        });
    }
    let key = expected
        .keys
        .iter()
        .find(|k| k.id() == h.key_id)
        .ok_or(Error::UnknownKey)?;
    if !key.admitted(expected.current_day) {
        return Err(Error::UnknownKey);
    }
    let mut message = [0u8; DOMAIN_V3.len() + HEADER_V3_LEN];
    message[..DOMAIN_V3.len()].copy_from_slice(DOMAIN_V3);
    message[DOMAIN_V3.len()..].copy_from_slice(&h.raw);
    key.verify_strict(&message, &Signature::from_bytes(&prefix.signature))?;
    Ok(VerifiedLinesV3 { set: h.set, claims })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_carrier_widths_follow_depth() {
        let widths: Vec<usize> = (0..=MAX_DEPTH_V3)
            .map(|d| PREFIX_V3_CHARS + tail_chars(d))
            .collect();
        assert_eq!(widths, [270, 312, 355, 398, 440, 483, 526]);
        assert_eq!(MAX_LINE_V3_CHARS, 526);
        assert_eq!(
            [1, 2, 3, 4, 5, 8, 9, 16, 17, 32, 33, 64].map(depth_for_count),
            [0, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]
        );
        assert_eq!(ref_v3(&[0; 16], 0).len(), REF_V3_CHARS);
    }

    #[test]
    fn same_bytes_is_equality() {
        let a: Vec<u8> = (0..=255).collect();
        for len in 0..=a.len() {
            assert!(same_bytes(&a[..len], &a.clone()[..len]));
            for at in 0..len {
                let mut b = a[..len].to_vec();
                b[at] ^= 1 << (at % 8);
                assert!(!same_bytes(&a[..len], &b), "{len}/{at}");
            }
        }
        assert!(!same_bytes(&a, &a[..255]) && !same_bytes(&a[..8], &a[..9]));
    }

    /// The decoder alone accepts and refuses exactly what an alphabet check and a second encoding do.
    #[test]
    fn decoding_accepts_only_the_canonical_text() {
        fn strict(value: &[u8], bytes: usize) -> Option<Vec<u8>> {
            let known = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_');
            if value.len() != base64_chars(bytes) || !value.iter().all(known) {
                return None;
            }
            let decoded = URL_SAFE_NO_PAD.decode(value).ok()?;
            (decoded.len() == bytes && URL_SAFE_NO_PAD.encode(&decoded).as_bytes() == value)
                .then_some(decoded)
        }
        // The prefix has no unused bits; tails end on two or four of them, or on none.
        let tails = (0..=MAX_DEPTH_V3).map(|d| RECORD_V3_LEN + HASH_LEN * usize::from(d));
        for bytes in tails.chain([PREFIX_V3_LEN]) {
            let raw: Vec<u8> = (0..bytes).map(|i| (i * 37 + bytes) as u8).collect();
            let text = URL_SAFE_NO_PAD.encode(&raw).into_bytes();
            let check = |value: &[u8]| {
                let mut out = vec![0; bytes];
                let accepted = canonical_into(value, &mut out).ok().map(|()| out);
                assert_eq!(accepted, strict(value, bytes), "{bytes}: {value:?}");
                accepted
            };
            assert_eq!(check(&text), Some(raw));
            assert_eq!(check(&text[1..]), None);
            assert_eq!(check(&[&text[..], b"A"].concat()), None);
            assert_eq!(check(&[&text[..text.len() - 1], b"="].concat()), None);
            // Every byte value at the first and last places and where the decoder's blocks meet.
            let ends = [0, 1, 2, 3, 7, 8, 31, 32];
            for at in ends.into_iter().chain(text.len() - 9..text.len()) {
                for byte in 0..=u8::MAX {
                    let mut changed = text.clone();
                    changed[at] = byte;
                    check(&changed);
                }
            }
            for at in 0..text.len() {
                for byte in *b"=+/ \n\0\xff" {
                    let mut changed = text.clone();
                    changed[at] = byte;
                    assert_eq!(check(&changed), None, "{at}");
                }
            }
        }
    }

    /// Cached verification accepts exactly what full per-line verification accepts.
    #[test]
    fn proven_node_cache_matches_full_verification() {
        let vector: serde_json::Value = serde_json::from_str(include_str!(
            "../../../packages/cart-authorization/fixtures/cart-line-v3.json"
        ))
        .unwrap();
        for case in vector["cases"].as_array().unwrap() {
            let carriers: Vec<&str> = case["carriers"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| c.as_str().unwrap())
                .collect();
            let prefix = decode_prefix_v3(&carriers[0].as_bytes()[..PREFIX_V3_CHARS]).unwrap();
            let h = prefix.header;
            let tails: Vec<LineTailV3> = carriers
                .iter()
                .map(|c| decode_tail_v3(&c.as_bytes()[PREFIX_V3_CHARS..], h.depth).unwrap())
                .collect();
            for order in [false, true] {
                let mut cache = VerifiedNodes::new();
                let mut indices: Vec<usize> = (0..tails.len()).collect();
                if order {
                    indices.reverse();
                }
                for &i in &indices {
                    assert!(cache.includes(&tails[i], &h.root));
                    // Any single flipped proof byte or record byte must still reject afterwards.
                    for level in 0..usize::from(h.depth) {
                        for byte in 0..HASH_LEN {
                            let mut forged = tails[i];
                            forged.proof[level][byte] ^= 1;
                            assert!(!cache.includes(&forged, &h.root), "{level}/{byte}");
                        }
                        let mut forged = tails[i];
                        forged.proof[level] = forged.proof[(level + 1) % usize::from(h.depth)];
                        assert_eq!(
                            cache.includes(&forged, &h.root),
                            proof_root_v3(&forged) == h.root,
                            "duplicated at {level}"
                        );
                        forged.proof[(level + 1) % usize::from(h.depth)] = tails[i].proof[level];
                        assert_eq!(
                            cache.includes(&forged, &h.root),
                            proof_root_v3(&forged) == h.root,
                            "swapped at {level}"
                        );
                    }
                    let mut forged = tails[i];
                    let last = forged.record().len() - 1;
                    forged.raw[last] ^= 1;
                    assert!(!cache.includes(&forged, &h.root));
                }
            }
        }
    }
}
