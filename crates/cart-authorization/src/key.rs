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
        // Dalek decompression can accept a noncanonical compressed y. Require the
        // maintained curve primitive's canonical re-encoding before the key is used.
        let point = CompressedEdwardsY(self.bytes)
            .decompress()
            .ok_or(Error::Signature)?;
        let key = VerifyingKey::from(point); // Re-encodes the point; decoding twice costs too much.
        if key.to_bytes() != self.bytes || key.is_weak() {
            return Err(Error::Signature);
        }
        key.verify_strict(message, signature)
            .map_err(|_| Error::Signature)
    }
}
