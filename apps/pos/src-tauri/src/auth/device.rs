//! Ed25519 device identity used for enrollment and offline order signatures.

use std::fmt;

use ed25519_dalek::SigningKey;
use getrandom::fill;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::crypto::{b64url_decode_array, b64url_encode, sign_ed25519, verifying_key_to_b64};
use crate::error::{CRYPTO_FAILED, PosError};

pub struct DeviceKey {
    signing_key: SigningKey,
    key_id: String,
}

impl DeviceKey {
    pub fn generate() -> Result<Self, PosError> {
        let mut seed = Zeroizing::new([0u8; 32]);
        fill(seed.as_mut()).map_err(|error| {
            PosError::new(
                CRYPTO_FAILED,
                format!("secure device key generation failed: {error}"),
            )
        })?;

        Ok(Self {
            signing_key: SigningKey::from_bytes(&seed),
            key_id: Uuid::now_v7().to_string(),
        })
    }

    pub fn from_seed(seed: [u8; 32], key_id: impl Into<String>) -> Result<Self, PosError> {
        let key_id = key_id.into();
        if key_id.trim().is_empty() {
            return Err(PosError::new(
                CRYPTO_FAILED,
                "device key id must not be empty",
            ));
        }
        if key_id.contains(':') || key_id.chars().any(char::is_control) {
            return Err(PosError::new(
                CRYPTO_FAILED,
                "device key id must not contain a colon or control characters",
            ));
        }

        let seed = Zeroizing::new(seed);
        Ok(Self {
            signing_key: SigningKey::from_bytes(&seed),
            key_id,
        })
    }

    pub fn from_seed_b64(seed_b64: &str, key_id: impl Into<String>) -> Result<Self, PosError> {
        let seed = b64url_decode_array::<32>(seed_b64)?;
        Self::from_seed(seed, key_id)
    }

    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    pub fn public_key_b64(&self) -> String {
        verifying_key_to_b64(&self.signing_key.verifying_key())
    }

    pub fn seed_b64(&self) -> Zeroizing<String> {
        let seed = Zeroizing::new(self.signing_key.to_bytes());
        Zeroizing::new(b64url_encode(seed.as_slice()))
    }

    pub fn sign(&self, bytes: &[u8]) -> String {
        format!(
            "v1:{}:{}",
            self.key_id,
            sign_ed25519(&self.signing_key, bytes)
        )
    }

    /// Signs a native request header. The server expects the two-part
    /// `v1:<signature>` form without the key id; the key id travels in
    /// `X-Device-Key-Id`.
    pub fn sign_header(&self, bytes: &[u8]) -> String {
        format!("v1:{}", sign_ed25519(&self.signing_key, bytes))
    }
}

impl fmt::Debug for DeviceKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceKey")
            .field("key_id", &self.key_id)
            .field("private_seed", &"[REDACTED]")
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use serde::Deserialize;

    use super::*;
    use crate::crypto::{
        b64url_decode_array, b64url_encode, verify_ed25519, verifying_key_from_b64,
    };
    use crate::error::CRYPTO_FAILED;

    #[derive(Deserialize)]
    struct NodeVector {
        seed_b64: String,
        key_id: String,
        public_key_b64: String,
        message: String,
        expected_output: String,
    }

    #[derive(Deserialize)]
    struct NativeSignatureVector {
        seed_b64: String,
        key_id: String,
        public_key_b64: String,
        canonical: String,
        signature_b64: String,
    }

    fn node_vector() -> NodeVector {
        serde_json::from_str(include_str!(
            "../../tests/fixtures/ed25519-node-vector.json"
        ))
        .expect("node vector fixture must parse")
    }

    fn native_signature_vector() -> NativeSignatureVector {
        serde_json::from_str(include_str!(
            "../../tests/fixtures/native-signature-vector.json"
        ))
        .expect("native signature fixture must parse")
    }

    #[test]
    fn signature_matches_the_api_node_vector() {
        let vector = node_vector();
        let seed = b64url_decode_array::<32>(&vector.seed_b64).expect("vector seed");
        let key = DeviceKey::from_seed(seed, vector.key_id.clone()).expect("seed key");

        assert_eq!(key.key_id(), vector.key_id);
        assert_eq!(key.public_key_b64(), vector.public_key_b64);
        assert_eq!(
            key.sign(vector.message.as_bytes()),
            format!("v1:{}:{}", vector.key_id, vector.expected_output)
        );

        let verifying_key = verifying_key_from_b64(&vector.public_key_b64).expect("public key");
        verify_ed25519(
            &verifying_key,
            vector.message.as_bytes(),
            &vector.expected_output,
        )
        .expect("node signature must verify in Rust");
    }

    #[test]
    fn header_signature_matches_the_api_node_vector_and_has_two_parts() {
        let vector = native_signature_vector();
        let seed = b64url_decode_array::<32>(&vector.seed_b64).expect("vector seed");
        let key = DeviceKey::from_seed(seed, vector.key_id.clone()).expect("seed key");

        let header = key.sign_header(vector.canonical.as_bytes());
        assert_eq!(header, format!("v1:{}", vector.signature_b64));
        assert_eq!(
            header.split(':').count(),
            2,
            "header signature must not include the key id: {header}"
        );

        let verifying_key = verifying_key_from_b64(&vector.public_key_b64).expect("public key");
        verify_ed25519(
            &verifying_key,
            vector.canonical.as_bytes(),
            header.strip_prefix("v1:").expect("v1 header prefix"),
        )
        .expect("node header signature must verify in Rust");

        assert_ne!(
            header,
            key.sign(vector.canonical.as_bytes()),
            "header signing must not reuse the three-part order signature"
        );
    }

    #[test]
    fn generated_key_ids_are_unique_and_public_keys_are_raw_ed25519() {
        let mut key_ids = HashSet::new();

        for _ in 0..64 {
            let key = DeviceKey::generate().expect("generate device key");

            assert!(key_ids.insert(key.key_id().to_owned()), "duplicate key id");
            assert_eq!(key.public_key_b64().len(), 43);
            assert_eq!(
                b64url_decode_array::<32>(&key.public_key_b64())
                    .expect("raw public key")
                    .len(),
                32
            );
        }
    }

    #[test]
    fn seed_round_trips_and_debug_redacts_it() {
        let key = DeviceKey::generate().expect("generate device key");
        let seed = key.seed_b64();
        let restored =
            DeviceKey::from_seed_b64(&seed, key.key_id().to_owned()).expect("restore key");

        assert_eq!(restored.public_key_b64(), key.public_key_b64());
        assert_eq!(restored.sign(b"payload"), key.sign(b"payload"));

        let debug = format!("{key:?}");
        assert!(debug.contains("[REDACTED]"), "debug: {debug}");
        assert!(
            !debug.contains(seed.as_str()),
            "debug leaked the seed: {debug}"
        );
    }

    #[test]
    fn rejects_malformed_seeds_and_unsafe_key_ids() {
        for seed in ["", "AA", "not-base64!"] {
            assert_eq!(
                DeviceKey::from_seed_b64(seed, "kid-1")
                    .expect_err("invalid seed")
                    .code,
                CRYPTO_FAILED
            );
        }

        for key_id in ["", "  ", "kid:1", "kid\n1", "kid\t1", "kid\u{7f}"] {
            assert_eq!(
                DeviceKey::from_seed([0u8; 32], key_id)
                    .expect_err("unsafe key id")
                    .code,
                CRYPTO_FAILED,
                "key id {key_id:?} must be rejected"
            );
        }
    }

    #[test]
    fn seed_encoding_is_canonical_base64url() {
        let key = DeviceKey::from_seed([0xfb; 32], "kid-1").expect("seed key");
        let encoded = key.seed_b64();

        assert_eq!(encoded.len(), 43);
        assert!(!encoded.contains('='));
        assert_eq!(b64url_encode(&[0xfb; 32]), encoded.as_str());
    }
}
