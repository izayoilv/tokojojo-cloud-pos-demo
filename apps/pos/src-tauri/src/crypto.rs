//! Cryptographic primitives: Argon2id, HKDF, HMAC, Ed25519, JCS, and base64url.
//!
//! Binary values carried in JSON use base64url without padding. The database key
//! is HKDF-SHA256 over `pin_key || device_pepper` with info
//! `tokojojo-sqlcipher-v1`; the HKDF extract salt is empty (the RFC 5869
//! zero-salt default). The PIN is never copied into a derived output buffer:
//! Argon2id writes directly into the returned [`Zeroizing`] key.

use argon2::{Algorithm, Argon2, Params, Version};
use base64::prelude::{BASE64_URL_SAFE_NO_PAD, Engine as _};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::error::{CRYPTO_FAILED, DB_META_INVALID, INVALID_MAC, INVALID_SIGNATURE, PosError};
use crate::metadata::{DbMeta, HKDF_INFO};

pub const PIN_KEY_LEN: usize = 32;
pub const DB_KEY_LEN: usize = 32;
pub const MAC_LEN: usize = 32;
pub const SALT_LEN: usize = 32;
pub const MIN_SALT_LEN: usize = 16;
pub const MAX_SALT_LEN: usize = 32;
pub const SIGNATURE_LEN: usize = 64;

/// Canonical unpadded base64url lengths for fixed-size binary values.
pub const MAC_B64_LEN: usize = 43;
pub const SIGNATURE_B64_LEN: usize = 86;
pub const PUBLIC_KEY_B64_LEN: usize = 43;

pub fn generate_salt() -> Result<[u8; SALT_LEN], PosError> {
    let mut salt = [0u8; SALT_LEN];
    getrandom::fill(&mut salt).map_err(|error| {
        PosError::new(
            CRYPTO_FAILED,
            format!("secure random salt generation failed: {error}"),
        )
    })?;
    Ok(salt)
}

pub fn b64url_encode(bytes: &[u8]) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(bytes)
}

pub fn b64url_decode(value: &str) -> Result<Vec<u8>, PosError> {
    let bytes = BASE64_URL_SAFE_NO_PAD.decode(value).map_err(|_| {
        PosError::new(
            CRYPTO_FAILED,
            "value is not valid base64url without padding",
        )
    })?;

    if b64url_encode(&bytes) != value {
        return Err(PosError::new(
            CRYPTO_FAILED,
            "value is not canonical base64url without padding",
        ));
    }

    Ok(bytes)
}

pub fn b64url_decode_array<const N: usize>(value: &str) -> Result<[u8; N], PosError> {
    let bytes = b64url_decode(value)?;
    let len = bytes.len();
    bytes.try_into().map_err(|_| {
        PosError::new(
            CRYPTO_FAILED,
            format!("expected {N} base64url bytes, got {len}"),
        )
    })
}

pub fn jcs_canonicalize<T: Serialize>(value: &T) -> Result<Vec<u8>, PosError> {
    serde_json_canonicalizer::to_vec(value).map_err(|error| {
        PosError::new(
            CRYPTO_FAILED,
            format!("JCS canonicalization failed: {error}"),
        )
    })
}

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> Result<[u8; MAC_LEN], PosError> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key)
        .map_err(|_| PosError::new(CRYPTO_FAILED, "HMAC key was rejected"))?;
    mac.update(message);
    let output = mac.finalize().into_bytes();
    let mut bytes = [0u8; MAC_LEN];
    bytes.copy_from_slice(&output);
    Ok(bytes)
}

pub fn verify_hmac_sha256(key: &[u8], message: &[u8], mac_b64: &str) -> Result<(), PosError> {
    if mac_b64.len() != MAC_B64_LEN {
        return Err(PosError::new(
            INVALID_MAC,
            format!("MAC must be {MAC_B64_LEN} base64url characters"),
        ));
    }

    let expected = b64url_decode_array::<MAC_LEN>(mac_b64)
        .map_err(|_| PosError::new(INVALID_MAC, "MAC is not canonical base64url for 32 bytes"))?;

    let mut mac = Hmac::<Sha256>::new_from_slice(key)
        .map_err(|_| PosError::new(CRYPTO_FAILED, "HMAC key was rejected"))?;
    mac.update(message);
    mac.verify_slice(&expected)
        .map_err(|_| PosError::new(INVALID_MAC, "MAC verification failed"))
}

/// Derives the PIN key using the salt and Argon2id parameters stored in `meta`.
///
/// This validates the metadata structure, not its MAC. Callers must verify
/// [`DbMeta::verify_mac`] first so tampered KDF parameters fail closed.
pub fn derive_pin_key(pin: &str, meta: &DbMeta) -> Result<Zeroizing<[u8; PIN_KEY_LEN]>, PosError> {
    meta.validate()?;

    let salt = Zeroizing::new(b64url_decode(&meta.salt_b64).map_err(|error| {
        PosError::new(
            DB_META_INVALID,
            format!("db-meta salt_b64 is invalid: {}", error.message),
        )
    })?);

    let params = Params::new(
        meta.memory_kib,
        meta.iterations,
        meta.parallelism,
        Some(PIN_KEY_LEN),
    )
    .map_err(|error| {
        PosError::new(
            DB_META_INVALID,
            format!("invalid Argon2id parameters: {error}"),
        )
    })?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);

    let mut output = Zeroizing::new([0u8; PIN_KEY_LEN]);
    argon2
        .hash_password_into(pin.as_bytes(), &salt, &mut output[..])
        .map_err(|error| {
            PosError::new(
                CRYPTO_FAILED,
                format!("Argon2id key derivation failed: {error}"),
            )
        })?;

    Ok(output)
}

pub fn hkdf_sha256(
    ikm: &[u8],
    salt: Option<&[u8]>,
    info: &[u8],
    output: &mut [u8],
) -> Result<(), PosError> {
    Hkdf::<Sha256>::new(salt, ikm)
        .expand(info, output)
        .map_err(|_| PosError::new(CRYPTO_FAILED, "HKDF output length is too large"))
}

pub fn derive_db_key(pin_key: &[u8], pepper: &[u8; 32]) -> Zeroizing<[u8; DB_KEY_LEN]> {
    let mut ikm = Zeroizing::new(Vec::with_capacity(pin_key.len() + pepper.len()));
    ikm.extend_from_slice(pin_key);
    ikm.extend_from_slice(pepper);

    let mut output = Zeroizing::new([0u8; DB_KEY_LEN]);
    Hkdf::<Sha256>::new(None, &ikm)
        .expand(HKDF_INFO.as_bytes(), &mut output[..])
        .expect("a 32-byte HKDF-SHA256 output is always valid");

    output
}

pub fn sign_ed25519(signing_key: &SigningKey, message: &[u8]) -> String {
    b64url_encode(&signing_key.sign(message).to_bytes())
}

pub fn verify_ed25519(
    verifying_key: &VerifyingKey,
    message: &[u8],
    signature_b64: &str,
) -> Result<(), PosError> {
    if signature_b64.len() != SIGNATURE_B64_LEN {
        return Err(PosError::new(
            INVALID_SIGNATURE,
            format!("signature must be {SIGNATURE_B64_LEN} base64url characters"),
        ));
    }

    let signature_bytes = b64url_decode_array::<SIGNATURE_LEN>(signature_b64).map_err(|_| {
        PosError::new(
            INVALID_SIGNATURE,
            "signature is not canonical base64url for 64 bytes",
        )
    })?;
    let signature = Signature::from_bytes(&signature_bytes);

    verifying_key
        .verify_strict(message, &signature)
        .map_err(|_| PosError::new(INVALID_SIGNATURE, "Ed25519 signature verification failed"))
}

pub fn verifying_key_to_b64(verifying_key: &VerifyingKey) -> String {
    b64url_encode(&verifying_key.to_bytes())
}

pub fn verifying_key_from_b64(value: &str) -> Result<VerifyingKey, PosError> {
    if value.len() != PUBLIC_KEY_B64_LEN {
        return Err(PosError::new(
            INVALID_SIGNATURE,
            format!("public key must be {PUBLIC_KEY_B64_LEN} base64url characters"),
        ));
    }

    let bytes = b64url_decode_array::<32>(value).map_err(|_| {
        PosError::new(
            INVALID_SIGNATURE,
            "public key is not canonical base64url for 32 bytes",
        )
    })?;
    VerifyingKey::from_bytes(&bytes)
        .map_err(|_| PosError::new(INVALID_SIGNATURE, "invalid Ed25519 public key"))
}

#[cfg(test)]
mod tests {
    use argon2::{Algorithm, Argon2, Params, Version};
    use ed25519_dalek::SigningKey;
    use serde::Serialize;
    use serde_json::json;

    use super::*;
    use crate::error::{CRYPTO_FAILED, DB_META_INVALID, INVALID_MAC, INVALID_SIGNATURE};
    use crate::metadata::{DB_META_FORMAT, DbMeta, HKDF_INFO, HKDF_SHA256, KDF_ARGON2ID};

    fn test_meta(memory_kib: u32, iterations: u32, parallelism: u32, salt: &[u8]) -> DbMeta {
        DbMeta {
            format: DB_META_FORMAT,
            kdf: KDF_ARGON2ID.to_owned(),
            salt_b64: b64url_encode(salt),
            memory_kib,
            iterations,
            parallelism,
            hkdf: HKDF_SHA256.to_owned(),
            info: HKDF_INFO.to_owned(),
            mac_b64: String::new(),
        }
    }

    fn direct_argon2(pin: &str, meta: &DbMeta) -> [u8; 32] {
        let salt = b64url_decode(&meta.salt_b64).expect("test salt must decode");
        let params = Params::new(meta.memory_kib, meta.iterations, meta.parallelism, Some(32))
            .expect("test parameters must be valid");
        let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
        let mut output = [0u8; 32];
        argon2
            .hash_password_into(pin.as_bytes(), &salt, &mut output)
            .expect("direct Argon2id must succeed");
        output
    }

    #[test]
    fn base64url_encodes_without_padding_and_round_trips() {
        let bytes: Vec<u8> = (0..=255).collect();
        let encoded = b64url_encode(&bytes);

        assert!(!encoded.contains('='), "encoded: {encoded}");
        assert!(!encoded.contains('+'), "encoded: {encoded}");
        assert!(!encoded.contains('/'), "encoded: {encoded}");
        assert_eq!(b64url_decode(&encoded).expect("decode"), bytes);

        let url_safe = b64url_encode(&[0xfb, 0xff]);
        assert_eq!(url_safe, "-_8");
        assert_eq!(
            b64url_decode_array::<2>(&url_safe).expect("fixed length"),
            [0xfb, 0xff]
        );
    }

    #[test]
    fn base64url_rejects_non_canonical_and_invalid_input() {
        for invalid in ["AA==", "+/8=", "a", "!!!!", " YQ"] {
            assert!(
                b64url_decode(invalid).is_err(),
                "{invalid:?} must be rejected"
            );
        }

        let error = b64url_decode_array::<32>(&b64url_encode(&[7u8; 31]))
            .expect_err("wrong length must be rejected");
        assert_eq!(error.code, CRYPTO_FAILED);
    }

    #[test]
    fn jcs_sorts_keys_and_keeps_decimal_strings() {
        #[derive(Serialize)]
        struct Sample {
            z: u32,
            amount: &'static str,
            a: bool,
        }

        let sample = Sample {
            z: 1,
            amount: "12.50",
            a: true,
        };
        let canonical = jcs_canonicalize(&sample).expect("canonicalize struct");
        assert_eq!(
            String::from_utf8(canonical).expect("utf-8"),
            r#"{"a":true,"amount":"12.50","z":1}"#
        );

        let rfc_example = json!({"b": false, "c": 12e1, "a": "Hello!"});
        let canonical = jcs_canonicalize(&rfc_example).expect("canonicalize json");
        assert_eq!(
            String::from_utf8(canonical).expect("utf-8"),
            r#"{"a":"Hello!","b":false,"c":120}"#
        );

        let nested = json!({"b": {"d": 2, "c": 1}, "a": [3, {"z": false, "y": "1.00"}]});
        let canonical = jcs_canonicalize(&nested).expect("canonicalize nested json");
        assert_eq!(
            String::from_utf8(canonical).expect("utf-8"),
            r#"{"a":[3,{"y":"1.00","z":false}],"b":{"c":1,"d":2}}"#
        );
    }

    #[test]
    fn hmac_sha256_matches_rfc4231_case_2() {
        let key = b"Jefe";
        let message = b"what do ya want for nothing?";
        let mac = hmac_sha256(key, message).expect("HMAC");

        assert_eq!(
            hex::encode(mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        verify_hmac_sha256(key, message, &b64url_encode(&mac)).expect("verify");
    }

    #[test]
    fn hmac_helpers_reject_tampered_or_malformed_macs() {
        let key = [0x11u8; 32];
        let message = b"canonical metadata";
        let mac_b64 = b64url_encode(&hmac_sha256(&key, message).expect("HMAC"));

        verify_hmac_sha256(&key, message, &mac_b64).expect("unchanged message");

        let error = verify_hmac_sha256(&key, b"changed metadata", &mac_b64)
            .expect_err("tampered message must fail");
        assert_eq!(error.code, INVALID_MAC);

        for malformed in ["", "not-base64!", &b64url_encode(&[0u8; 31])] {
            let error =
                verify_hmac_sha256(&key, message, malformed).expect_err("malformed MAC must fail");
            assert_eq!(error.code, INVALID_MAC);
        }
    }

    #[test]
    fn argon2id_derivation_is_deterministic_and_uses_metadata_parameters() {
        let meta = test_meta(64, 1, 1, &[0x11u8; 32]);

        let first = derive_pin_key("123456", &meta).expect("derive");
        let second = derive_pin_key("123456", &meta).expect("derive again");

        assert_eq!(*first, *second);
        assert_eq!(*first, direct_argon2("123456", &meta));
        assert_ne!(*first, [0u8; 32]);
        assert_ne!(*derive_pin_key("654321", &meta).expect("wrong pin"), *first);
        assert_ne!(
            *derive_pin_key("123456", &test_meta(64, 1, 1, &[0x22u8; 32])).expect("different salt"),
            *first
        );
        assert_ne!(
            *derive_pin_key("123456", &test_meta(64, 2, 1, &[0x11u8; 32]))
                .expect("different iterations"),
            *first
        );
    }

    #[test]
    fn argon2id_accepts_the_os_spec_parameters() {
        let meta = test_meta(65_536, 3, 1, &[0x33u8; 32]);

        let derived = derive_pin_key("123456", &meta).expect("derive with OS parameters");

        assert_eq!(*derived, direct_argon2("123456", &meta));
    }

    #[test]
    fn argon2id_rejects_invalid_salt_and_parameters() {
        for salt in [&[][..], &[0u8; 8][..], &[0u8; 33][..]] {
            let meta = test_meta(64, 1, 1, salt);
            let error = derive_pin_key("123456", &meta).expect_err("invalid salt must fail");
            assert_eq!(error.code, DB_META_INVALID);
        }

        let mut meta = test_meta(64, 1, 1, &[0x11u8; 32]);
        meta.salt_b64 = "not base64!".to_owned();
        assert_eq!(
            derive_pin_key("123456", &meta)
                .expect_err("invalid salt encoding")
                .code,
            DB_META_INVALID
        );

        for (memory_kib, iterations, parallelism) in [(1, 1, 1), (64, 0, 1), (64, 1, 0)] {
            let meta = test_meta(memory_kib, iterations, parallelism, &[0x11u8; 32]);
            assert_eq!(
                derive_pin_key("123456", &meta)
                    .expect_err("invalid Argon2 parameters")
                    .code,
                DB_META_INVALID
            );
        }
    }

    #[test]
    fn hkdf_sha256_matches_rfc5869_case_1() {
        let ikm = [0x0bu8; 22];
        let salt = hex::decode("000102030405060708090a0b0c").expect("salt hex");
        let info = hex::decode("f0f1f2f3f4f5f6f7f8f9").expect("info hex");
        let mut okm = [0u8; 42];

        hkdf_sha256(&ikm, Some(&salt), &info, &mut okm).expect("HKDF");

        assert_eq!(
            hex::encode(okm),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );
    }

    #[test]
    fn db_key_binds_pin_key_pepper_and_fixed_info() {
        let pin_key = [0x42u8; 32];
        let pepper = [0x24u8; 32];

        let first = derive_db_key(&pin_key, &pepper);
        let second = derive_db_key(&pin_key, &pepper);
        assert_eq!(*first, *second);

        let mut ikm = Vec::new();
        ikm.extend_from_slice(&pin_key);
        ikm.extend_from_slice(&pepper);
        let mut expected = [0u8; 32];
        hkdf_sha256(&ikm, None, HKDF_INFO.as_bytes(), &mut expected).expect("expected HKDF");
        assert_eq!(*first, expected);

        assert_ne!(*derive_db_key(&[0x43u8; 32], &pepper), *first);
        assert_ne!(*derive_db_key(&pin_key, &[0x25u8; 32]), *first);
    }

    #[test]
    fn ed25519_matches_rfc8032_vector_and_rejects_tampering() {
        let seed: [u8; 32] =
            hex::decode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
                .expect("seed")
                .try_into()
                .expect("seed length");
        let expected_public = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
        let expected_signature = hex::decode(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        )
        .expect("signature");

        let signing_key = SigningKey::from_bytes(&seed);
        assert_eq!(
            verifying_key_to_b64(&signing_key.verifying_key()),
            b64url_encode(&hex::decode(expected_public).expect("public key"))
        );

        let signature = sign_ed25519(&signing_key, b"");
        assert_eq!(signature, b64url_encode(&expected_signature));
        verify_ed25519(&signing_key.verifying_key(), b"", &signature).expect("verify");

        assert_eq!(
            verify_ed25519(&signing_key.verifying_key(), b"tampered", &signature)
                .expect_err("tampered message")
                .code,
            INVALID_SIGNATURE
        );

        let mut bad_signature = expected_signature;
        bad_signature[0] ^= 1;
        assert_eq!(
            verify_ed25519(
                &signing_key.verifying_key(),
                b"",
                &b64url_encode(&bad_signature)
            )
            .expect_err("tampered signature")
            .code,
            INVALID_SIGNATURE
        );
    }

    #[test]
    fn ed25519_public_key_encoding_round_trips_and_fails_closed() {
        let signing_key = SigningKey::from_bytes(&[0x7au8; 32]);
        let encoded = verifying_key_to_b64(&signing_key.verifying_key());

        let decoded = verifying_key_from_b64(&encoded).expect("decode public key");
        assert_eq!(decoded, signing_key.verifying_key());

        for invalid in ["", "AAAA", "not-base64!"] {
            assert_eq!(
                verifying_key_from_b64(invalid)
                    .expect_err("invalid public key")
                    .code,
                INVALID_SIGNATURE
            );
        }
    }
}
