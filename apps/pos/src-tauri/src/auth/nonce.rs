//! Native request proofs: nonce fetch, canonical signing string, and payload hashes.
//!
//! The API signs `v1 \n <operation> \n <device-id> \n <key-id> \n <nonce> \n
//! <client-time> \n <sha256-hex(payload)>` with the device key and receives the
//! result in `X-Device-Signature: v1:<signature>`. `X-Client-Time` is seconds
//! precision with no fraction; the exact same string is part of the canonical
//! bytes, so headers and signatures cannot drift apart.

use chrono::{DateTime, SecondsFormat, Timelike, Utc};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::device::DeviceKey;
use crate::api::error::CLOCK_SKEW;
use crate::api::{ApiClient, RequestContext};
use crate::error::PosError;
use crate::time::ServerClock;

pub const SIGNATURE_VERSION: &str = "v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceOperation {
    Login,
    Refresh,
    UpgradeOfflineSession,
    SyncOfflineBatch,
    RotateDeviceKey,
}

impl DeviceOperation {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Login => "login",
            Self::Refresh => "refresh",
            Self::UpgradeOfflineSession => "upgradeOfflineSession",
            Self::SyncOfflineBatch => "syncOfflineBatch",
            Self::RotateDeviceKey => "rotateDeviceKey",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceProof {
    pub nonce: String,
    pub server_time: DateTime<Utc>,
    pub client_time: DateTime<Utc>,
    pub signature: String,
}

impl DeviceProof {
    pub fn context(
        &self,
        access_token: Option<Zeroizing<String>>,
        offline_token: Option<Zeroizing<String>>,
        device_id: &str,
        key_id: &str,
    ) -> RequestContext {
        RequestContext {
            access_token,
            offline_token,
            device_id: Some(device_id.to_owned()),
            key_id: Some(key_id.to_owned()),
            nonce: Some(self.nonce.clone()),
            client_time: Some(self.client_time),
            device_signature: Some(self.signature.clone()),
            acting_user: None,
            request_id: None,
        }
    }
}

pub fn payload_hash(payload: &str) -> String {
    sha256_hex(payload)
}

pub fn client_time_string(client_time: &DateTime<Utc>) -> String {
    client_time.to_rfc3339_opts(SecondsFormat::Secs, true)
}

pub fn canonical_signature(
    operation: DeviceOperation,
    device_id: &str,
    key_id: &str,
    nonce: &str,
    client_time: &str,
    payload: &str,
) -> String {
    format!(
        "{SIGNATURE_VERSION}\n{}\n{device_id}\n{key_id}\n{nonce}\n{client_time}\n{}",
        operation.as_str(),
        payload_hash(payload)
    )
}

pub async fn sign_request(
    client: &ApiClient,
    key: &DeviceKey,
    device_id: &str,
    operation: DeviceOperation,
    payload: &str,
    local_now: DateTime<Utc>,
) -> Result<DeviceProof, PosError> {
    let nonce = client.nonce(device_id, key.key_id()).await?;
    if ServerClock::skewed(local_now, nonce.server_time) {
        return Err(clock_skew_error());
    }

    let client_time = truncated_client_time(local_now);
    let canonical = canonical_signature(
        operation,
        device_id,
        key.key_id(),
        &nonce.nonce,
        &client_time_string(&client_time),
        payload,
    );

    Ok(DeviceProof {
        nonce: nonce.nonce,
        server_time: nonce.server_time,
        client_time,
        signature: key.sign_header(canonical.as_bytes()),
    })
}

pub(super) fn clock_skew_error() -> PosError {
    PosError::new(
        CLOCK_SKEW,
        "perangkat clock berbeda lebih dari 5 menit dari server; periksa NTP",
    )
}

pub(super) fn sha256_hex(payload: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(payload.as_bytes());
    hex::encode(hasher.finalize())
}

pub(super) fn truncated_client_time(local_now: DateTime<Utc>) -> DateTime<Utc> {
    local_now
        .with_nanosecond(0)
        .expect("zero nanoseconds is always valid")
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use serde::Deserialize;
    use serde_json::json;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::auth::device::DeviceKey;
    use crate::config::RuntimeConfig;
    use crate::crypto::{b64url_decode_array, verify_ed25519, verifying_key_from_b64};

    const DEVICE_ID: &str = "11111111-1111-4111-8111-111111111111";
    const KEY_ID: &str = "key-1";
    const SERVER_TIME: &str = "2026-12-09T10:00:00.000Z";

    #[derive(Deserialize)]
    struct NativeSignatureVector {
        seed_b64: String,
        key_id: String,
        public_key_b64: String,
        operation: String,
        device_id: String,
        nonce: String,
        client_time: String,
        payload: String,
        payload_hash: String,
        canonical: String,
        signature_b64: String,
    }

    fn vector() -> NativeSignatureVector {
        serde_json::from_str(include_str!(
            "../../tests/fixtures/native-signature-vector.json"
        ))
        .expect("native signature fixture must parse")
    }

    fn key() -> DeviceKey {
        let vector = vector();
        let seed = b64url_decode_array::<32>(&vector.seed_b64).expect("vector seed");
        DeviceKey::from_seed(seed, vector.key_id).expect("seed key")
    }

    fn local_now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0)
            .single()
            .expect("valid time")
    }

    fn runtime_config(server: &MockServer) -> RuntimeConfig {
        RuntimeConfig {
            api_base_url: reqwest::Url::parse(&format!("{}/graphql", server.uri()))
                .expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    async fn mount_nonce(server: &MockServer, server_time: &str) {
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .and(header("x-client-platform", "TAURI"))
            .and(header("x-device-id", DEVICE_ID))
            .and(header("x-device-key-id", KEY_ID))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "nonce": "nonce-abc",
                "serverTime": server_time,
                "expiresAt": "2026-12-09T10:02:00.000Z"
            })))
            .mount(server)
            .await;
    }

    #[test]
    fn canonical_vector_matches_the_api_node_signature() {
        let vector = vector();
        let operation = DeviceOperation::Login;

        assert_eq!(operation.as_str(), vector.operation);
        assert_eq!(payload_hash(&vector.payload), vector.payload_hash);
        let canonical = canonical_signature(
            operation,
            &vector.device_id,
            &vector.key_id,
            &vector.nonce,
            &vector.client_time,
            &vector.payload,
        );
        assert_eq!(canonical, vector.canonical);
        assert_eq!(
            key().sign_header(canonical.as_bytes()),
            format!("v1:{}", vector.signature_b64)
        );

        let verifying_key = verifying_key_from_b64(&vector.public_key_b64).expect("public key");
        verify_ed25519(&verifying_key, canonical.as_bytes(), &vector.signature_b64)
            .expect("canonical signature must verify");
    }

    #[test]
    fn every_operation_uses_the_exact_api_name() {
        assert_eq!(DeviceOperation::Login.as_str(), "login");
        assert_eq!(DeviceOperation::Refresh.as_str(), "refresh");
        assert_eq!(
            DeviceOperation::UpgradeOfflineSession.as_str(),
            "upgradeOfflineSession"
        );
        assert_eq!(
            DeviceOperation::SyncOfflineBatch.as_str(),
            "syncOfflineBatch"
        );
        assert_eq!(DeviceOperation::RotateDeviceKey.as_str(), "rotateDeviceKey");
    }

    #[test]
    fn client_time_is_seconds_precision_without_fraction() {
        let with_fraction = local_now() + chrono::Duration::milliseconds(987);

        assert_eq!(client_time_string(&with_fraction), "2026-12-09T10:00:00Z");
        assert_eq!(truncated_client_time(with_fraction), local_now());
    }

    #[tokio::test]
    async fn proof_headers_match_the_signed_canonical_bytes() {
        let server = MockServer::start().await;
        mount_nonce(&server, SERVER_TIME).await;
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let proof = sign_request(
            &client,
            &key(),
            DEVICE_ID,
            DeviceOperation::Login,
            "owner",
            local_now() + chrono::Duration::milliseconds(321),
        )
        .await
        .expect("signed proof");

        assert_eq!(proof.nonce, "nonce-abc");
        assert_eq!(proof.server_time, local_now());
        assert_eq!(proof.client_time, local_now());

        let expected_canonical = canonical_signature(
            DeviceOperation::Login,
            DEVICE_ID,
            KEY_ID,
            "nonce-abc",
            "2026-12-09T10:00:00Z",
            "owner",
        );
        assert_eq!(
            proof.signature,
            key().sign_header(expected_canonical.as_bytes())
        );

        let mut context = proof.context(
            Some(Zeroizing::new("access-token".to_owned())),
            Some(Zeroizing::new("offline-token".to_owned())),
            DEVICE_ID,
            KEY_ID,
        );
        let headers = context.headers().expect("headers");
        let header = |name: &str| {
            headers
                .get(name)
                .unwrap_or_else(|| panic!("missing {name}"))
                .to_str()
                .expect("header text")
        };
        assert_eq!(header("x-device-id"), DEVICE_ID);
        assert_eq!(header("x-device-key-id"), KEY_ID);
        assert_eq!(header("x-nonce"), "nonce-abc");
        assert_eq!(header("x-client-time"), "2026-12-09T10:00:00Z");
        assert_eq!(header("x-device-signature"), proof.signature);
        assert_eq!(header("authorization"), "Bearer access-token");
        assert_eq!(header("x-offline-token"), "offline-token");

        let signed_canonical =
            expected_canonical.replace("2026-12-09T10:00:00Z", header("x-client-time"));
        assert_eq!(signed_canonical, expected_canonical);
    }

    #[tokio::test]
    async fn local_clock_skew_fails_before_signing() {
        let server = MockServer::start().await;
        mount_nonce(&server, "2026-12-09T10:06:00.000Z").await;
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let error = sign_request(
            &client,
            &key(),
            DEVICE_ID,
            DeviceOperation::Login,
            "owner",
            local_now(),
        )
        .await
        .expect_err("skewed device clock must fail locally");

        assert_eq!(error.code, CLOCK_SKEW);
        assert!(!error.retryable);
        let requests = server.received_requests().await.expect("requests");
        assert_eq!(requests.len(), 1, "only the nonce request may be sent");
        assert_eq!(requests[0].url.path(), "/auth/nonce");
    }
}
