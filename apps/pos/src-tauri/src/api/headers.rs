//! Native request headers and the per-request context.

use std::fmt;

use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::header::{HeaderMap, HeaderValue};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::error::VALIDATION_FAILED;
use crate::error::PosError;

pub const CLIENT_PLATFORM: &str = "TAURI";

#[derive(Clone, Default)]
pub struct RequestContext {
    pub access_token: Option<Zeroizing<String>>,
    pub offline_token: Option<Zeroizing<String>>,
    pub device_id: Option<String>,
    pub key_id: Option<String>,
    pub nonce: Option<String>,
    pub client_time: Option<DateTime<Utc>>,
    pub device_signature: Option<String>,
    pub acting_user: Option<String>,
    pub request_id: Option<String>,
}

impl RequestContext {
    /// Returns the existing request id or generates a UUIDv7 for this request.
    pub fn ensure_request_id(&mut self) -> String {
        match &self.request_id {
            Some(id) => id.clone(),
            None => {
                let id = Uuid::now_v7().to_string();
                self.request_id = Some(id.clone());
                id
            }
        }
    }

    /// Builds the native headers. Generates and stores a UUIDv7 request id when
    /// the context does not have one yet.
    pub fn headers(&mut self) -> Result<HeaderMap, PosError> {
        let request_id = self.ensure_request_id();
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-client-platform",
            HeaderValue::from_static(CLIENT_PLATFORM),
        );
        headers.insert("x-request-id", header_value("request id", &request_id)?);

        if let Some(token) = &self.access_token {
            let mut value = header_value("access token", &format!("Bearer {}", token.as_str()))?;
            value.set_sensitive(true);
            headers.insert("authorization", value);
        }
        if let Some(value) = &self.device_id {
            headers.insert("x-device-id", header_value("device id", value)?);
        }
        if let Some(value) = &self.key_id {
            headers.insert("x-device-key-id", header_value("device key id", value)?);
        }
        if let Some(value) = &self.nonce {
            headers.insert("x-nonce", header_value("nonce", value)?);
        }
        if let Some(time) = &self.client_time {
            headers.insert(
                "x-client-time",
                header_value(
                    "client time",
                    &time.to_rfc3339_opts(SecondsFormat::Secs, true),
                )?,
            );
        }
        if let Some(value) = &self.device_signature {
            headers.insert(
                "x-device-signature",
                header_value("device signature", value)?,
            );
        }
        if let Some(value) = &self.acting_user {
            headers.insert("x-acting-user-id", header_value("acting user", value)?);
        }
        if let Some(token) = &self.offline_token {
            let mut value = header_value("offline token", token.as_str())?;
            value.set_sensitive(true);
            headers.insert("x-offline-token", value);
        }

        Ok(headers)
    }
}

impl fmt::Debug for RequestContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RequestContext")
            .field(
                "access_token",
                &self.access_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "offline_token",
                &self.offline_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("device_id", &self.device_id)
            .field("key_id", &self.key_id)
            .field("nonce", &self.nonce.as_ref().map(|_| "[REDACTED]"))
            .field("client_time", &self.client_time)
            .field(
                "device_signature",
                &self.device_signature.as_ref().map(|_| "[REDACTED]"),
            )
            .field("acting_user", &self.acting_user)
            .field("request_id", &self.request_id)
            .finish()
    }
}

fn header_value(label: &str, value: &str) -> Result<HeaderValue, PosError> {
    HeaderValue::from_str(value).map_err(|_| {
        PosError::new(
            VALIDATION_FAILED,
            format!("{label} cannot be encoded as an HTTP header"),
        )
    })
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn full_context() -> RequestContext {
        RequestContext {
            access_token: Some(Zeroizing::new("access-token".to_owned())),
            offline_token: Some(Zeroizing::new("offline-token".to_owned())),
            device_id: Some("device-1".to_owned()),
            key_id: Some("key-1".to_owned()),
            nonce: Some("nonce-1".to_owned()),
            client_time: Some(Utc.with_ymd_and_hms(2026, 12, 9, 10, 30, 45).unwrap()),
            device_signature: Some("v1:signature".to_owned()),
            acting_user: Some("cashier-1".to_owned()),
            request_id: Some("request-1".to_owned()),
        }
    }

    fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
        headers
            .get(name)
            .unwrap_or_else(|| panic!("missing header {name}"))
            .to_str()
            .expect("header must be text")
    }

    #[test]
    fn headers_include_all_native_values() {
        let mut context = full_context();
        let headers = context.headers().expect("build headers");

        assert_eq!(header(&headers, "authorization"), "Bearer access-token");
        assert_eq!(header(&headers, "x-client-platform"), "TAURI");
        assert_eq!(header(&headers, "x-device-id"), "device-1");
        assert_eq!(header(&headers, "x-device-key-id"), "key-1");
        assert_eq!(header(&headers, "x-request-id"), "request-1");
        assert_eq!(header(&headers, "x-nonce"), "nonce-1");
        assert_eq!(header(&headers, "x-device-signature"), "v1:signature");
        assert_eq!(header(&headers, "x-acting-user-id"), "cashier-1");
        assert_eq!(header(&headers, "x-offline-token"), "offline-token");
    }

    #[test]
    fn client_time_has_seconds_precision() {
        let mut context = full_context();
        let headers = context.headers().expect("build headers");

        assert_eq!(header(&headers, "x-client-time"), "2026-12-09T10:30:45Z");
    }

    #[test]
    fn headers_generate_and_persist_request_id_without_optional_values() {
        let mut context = RequestContext::default();
        let headers = context.headers().expect("build headers");
        let request_id = header(&headers, "x-request-id").to_owned();

        assert_eq!(header(&headers, "x-client-platform"), "TAURI");
        assert_eq!(context.request_id.as_deref(), Some(request_id.as_str()));
        for name in [
            "authorization",
            "x-device-id",
            "x-device-key-id",
            "x-nonce",
            "x-client-time",
            "x-device-signature",
            "x-acting-user-id",
            "x-offline-token",
        ] {
            assert!(headers.get(name).is_none(), "unexpected header {name}");
        }

        let parsed = Uuid::parse_str(&request_id).expect("request id must be a UUID");
        assert_eq!(parsed.get_version_num(), 7);

        let second = context.headers().expect("build headers again");
        assert_eq!(header(&second, "x-request-id"), request_id);
    }

    #[test]
    fn token_headers_are_marked_sensitive() {
        let mut context = full_context();
        let headers = context.headers().expect("build headers");

        assert!(
            headers
                .get("authorization")
                .expect("authorization header")
                .is_sensitive()
        );
        assert!(
            headers
                .get("x-offline-token")
                .expect("offline header")
                .is_sensitive()
        );
        assert!(
            !headers
                .get("x-device-id")
                .expect("device header")
                .is_sensitive()
        );
    }

    #[test]
    fn debug_redacts_tokens_nonce_and_signature() {
        let debug = format!("{:?}", full_context());

        for secret in ["access-token", "offline-token", "nonce-1", "v1:signature"] {
            assert!(!debug.contains(secret), "debug leaked {secret}: {debug}");
        }
        assert!(debug.contains("[REDACTED]"), "debug: {debug}");
    }

    #[test]
    fn invalid_token_is_rejected_without_echoing_it() {
        let mut context = full_context();
        context.access_token = Some(Zeroizing::new("bad\ntoken".to_owned()));

        let error = context.headers().expect_err("invalid token must fail");

        assert_eq!(error.code, VALIDATION_FAILED);
        assert!(!error.message.contains("bad"), "message: {}", error.message);
    }
}
