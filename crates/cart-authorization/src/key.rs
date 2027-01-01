use curve25519_dalek::edwards::CompressedEdwardsY;
use ed25519_dalek::{Signature, VerifyingKey};

use crate::Error;

#[derive(Clone, Copy)]
pub struct VerificationKey {
    id: u16,
    bytes: [u8; 32],
    revoked: bool,
    first_day: u32,
    last_day: u32,
}
impl VerificationKey {
    pub fn new_with_admission(
        id: u16,
        bytes: [u8; 32],
        revoked: bool,
        first_day: u32,
        last_day: u32,
    ) -> Result<Self, Error> {
        if first_day > last_day {
            return Err(Error::Context);
        }
        Ok(Self {
            id,
            bytes,
            revoked,
            first_day,
            last_day,
        })
    }
    pub fn id(&self) -> u16 {
        self.id
    }
    pub fn admitted(&self, day: u32) -> bool {
        !self.revoked && self.first_day <= day && day <= self.last_day
    }
    /// Decodes the key here, so the other keys of a shop cost nothing.
    pub(crate) fn verify_strict(&self, message: &[u8], signature: &Signature) -> Result<(), Error> {
        decode(&self.bytes)?
            .verify_strict(message, signature)
            .map_err(|_| Error::Signature)
    }
}

fn decode(bytes: &[u8; 32]) -> Result<VerifyingKey, Error> {
    // Dalek decompression can accept a noncanonical compressed y. Require the
    // maintained curve primitive's canonical re-encoding before the key is used.
    let point = CompressedEdwardsY(*bytes)
        .decompress()
        .ok_or(Error::Signature)?;
    let key = VerifyingKey::from(point); // Re-encodes the point; decoding twice costs too much.
    if key.to_bytes() != *bytes || key.is_weak() {
        return Err(Error::Signature);
    }
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_canonical_strong_keys_decode() {
        let mut three = [0; 32];
        three[0] = 3;
        // The same point: y = p + 3.
        let mut noncanonical = [0xff; 32];
        noncanonical[0] = 0xf0;
        noncanonical[31] = 0x7f;
        let point = |bytes| CompressedEdwardsY(bytes).decompress();
        assert!(point(three).is_some() && point(three) == point(noncanonical));
        assert_eq!(decode(&three).unwrap().to_bytes(), three);
        assert_eq!(decode(&noncanonical).err(), Some(Error::Signature));
        let mut identity = [0; 32];
        identity[0] = 1;
        assert!(point(identity).is_some());
        assert_eq!(decode(&identity).err(), Some(Error::Signature), "weak");
        assert!(point([2; 32]).is_none());
        assert_eq!(
            decode(&[2; 32]).err(),
            Some(Error::Signature),
            "not on the curve"
        );
    }
}
