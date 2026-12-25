use curve25519_dalek::edwards::CompressedEdwardsY;
use ed25519_dalek::{Signature, VerifyingKey};

use crate::Error;

#[derive(Clone, Copy)]
pub struct VerificationKey {
    id: u16,
    parsed: VerifyingKey,
    revoked: bool,
    first_day: u32,
    last_day: u32,
}
impl VerificationKey {
    pub fn new(id: u16, bytes: [u8; 32]) -> Result<Self, Error> {
        Self::new_with_admission(id, bytes, false, 0, u32::MAX)
    }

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
        // Dalek decompression can accept a noncanonical compressed y. Require the
        // maintained curve primitive's canonical re-encoding before key admission.
        let point = CompressedEdwardsY(bytes)
            .decompress()
            .ok_or(Error::Signature)?;
        let parsed = VerifyingKey::from(point); // Re-encodes the point; decoding twice costs too much per key.
        if parsed.to_bytes() != bytes || parsed.is_weak() {
            return Err(Error::Signature);
        }
        Ok(Self {
            id,
            parsed,
            revoked,
            first_day,
            last_day,
        })
    }
    pub fn id(&self) -> u16 {
        self.id
    }
    pub fn bytes(&self) -> [u8; 32] {
        self.parsed.to_bytes()
    }
    pub fn admitted(&self, day: u32) -> bool {
        !self.revoked && self.first_day <= day && day <= self.last_day
    }
    pub(crate) fn verify_strict(&self, message: &[u8], signature: &Signature) -> Result<(), Error> {
        self.parsed
            .verify_strict(message, signature)
            .map_err(|_| Error::Signature)
    }
}
