//! HTTP client for health, nonce, and GraphQL requests.

use std::time::Duration;

use chrono::{DateTime, Utc};
use graphql_client::GraphQLQuery;
use reqwest::{StatusCode, Url};
use serde::Deserialize;
use serde_json::Value;

use super::error::{
    API_CLIENT_FAILED, API_INVALID_RESPONSE, has_graphql_errors, map_graphql_error_value,
    map_http_error, map_reqwest_error,
};
use super::headers::RequestContext;
use crate::config::RuntimeConfig;
use crate::error::{CONFIG_INVALID, PosError};

pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const HEALTH_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone)]
pub struct ApiClient {
    http: reqwest::Client,
    graphql_url: Url,
    health_url: Url,
    nonce_url: Url,
    request_timeout: Duration,
}

impl ApiClient {
    pub fn new(config: RuntimeConfig) -> Result<Self, PosError> {
        Self::new_with_timeout(config, DEFAULT_REQUEST_TIMEOUT)
    }

    pub fn new_with_timeout(
        config: RuntimeConfig,
        request_timeout: Duration,
    ) -> Result<Self, PosError> {
        let http = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT.min(request_timeout))
            .timeout(request_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("tokojojo-pos/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|error| {
                PosError::new(
                    API_CLIENT_FAILED,
                    format!("failed to build the HTTP client: {error}"),
                )
            })?;

        let origin = config.api_origin();
        Ok(Self {
            http,
            graphql_url: config.api_base_url,
            health_url: endpoint(&origin, "healthz")?,
            nonce_url: endpoint(&origin, "auth/nonce")?,
            request_timeout,
        })
    }

    pub async fn graphql<Q: GraphQLQuery>(
        &self,
        context: &RequestContext,
        variables: Q::Variables,
    ) -> Result<Q::ResponseData, PosError> {
        Ok(self.graphql_with_raw::<Q>(context, variables).await?.0)
    }

    /// Same request as [`Self::graphql`], also returning the raw `data` value
    /// so a caller can persist exactly what the server answered.
    pub async fn graphql_with_raw<Q: GraphQLQuery>(
        &self,
        context: &RequestContext,
        variables: Q::Variables,
    ) -> Result<(Q::ResponseData, Value), PosError> {
        let mut context = context.clone();
        let request_id = context.ensure_request_id();
        let headers = context.headers()?;
        let body = Q::build_query(variables);

        let response = self
            .http
            .post(self.graphql_url.clone())
            .headers(headers)
            .timeout(self.request_timeout)
            .json(&body)
            .send()
            .await
            .map_err(|error| map_reqwest_error(&error))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| map_reqwest_error(&error))?;

        tracing::debug!(
            request_id = %request_id,
            status = status.as_u16(),
            "GraphQL request completed"
        );

        if !status.is_success() {
            if let Ok(body) = serde_json::from_slice::<Value>(&bytes)
                && has_graphql_errors(&body)
            {
                return Err(map_graphql_error_value(&body));
            }
            return Err(map_http_error(status, &bytes));
        }

        let body: Value = serde_json::from_slice(&bytes).map_err(|error| {
            PosError::new(
                API_INVALID_RESPONSE,
                format!("API returned invalid JSON: {error}"),
            )
        })?;
        if has_graphql_errors(&body) {
            return Err(map_graphql_error_value(&body));
        }

        let data = body.get("data").cloned().ok_or_else(|| {
            PosError::new(
                API_INVALID_RESPONSE,
                "GraphQL response did not contain data",
            )
        })?;
        let typed = serde_json::from_value(data.clone()).map_err(|error| {
            PosError::new(
                API_INVALID_RESPONSE,
                format!("GraphQL data did not match the operation: {error}"),
            )
        })?;
        Ok((typed, data))
    }

    pub async fn nonce(&self, device_id: &str, key_id: &str) -> Result<NonceResponse, PosError> {
        let mut context = RequestContext {
            device_id: Some(device_id.to_owned()),
            key_id: Some(key_id.to_owned()),
            ..RequestContext::default()
        };
        let request_id = context.ensure_request_id();
        let headers = context.headers()?;

        let response = self
            .http
            .get(self.nonce_url.clone())
            .headers(headers)
            .timeout(self.request_timeout)
            .send()
            .await
            .map_err(|error| map_reqwest_error(&error))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| map_reqwest_error(&error))?;

        tracing::debug!(
            request_id = %request_id,
            status = status.as_u16(),
            "nonce request completed"
        );

        if !status.is_success() {
            return Err(map_http_error(status, &bytes));
        }
        serde_json::from_slice(&bytes).map_err(|error| {
            PosError::new(
                API_INVALID_RESPONSE,
                format!("nonce response is invalid: {error}"),
            )
        })
    }

    pub async fn health(&self) -> Result<HealthResponse, PosError> {
        let mut context = RequestContext::default();
        let request_id = context.ensure_request_id();
        let headers = context.headers()?;

        let response = self
            .http
            .get(self.health_url.clone())
            .headers(headers)
            .timeout(self.request_timeout.min(HEALTH_TIMEOUT))
            .send()
            .await
            .map_err(|error| map_reqwest_error(&error))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| map_reqwest_error(&error))?;

        tracing::debug!(
            request_id = %request_id,
            status = status.as_u16(),
            "health request completed"
        );

        if status == StatusCode::SERVICE_UNAVAILABLE {
            if let Ok(health) = serde_json::from_slice::<HealthResponse>(&bytes)
                && health.status == HealthStatus::Unavailable
            {
                return Ok(health);
            }
            return Err(map_http_error(status, &bytes));
        }
        if !status.is_success() {
            return Err(map_http_error(status, &bytes));
        }
        serde_json::from_slice(&bytes).map_err(|error| {
            PosError::new(
                API_INVALID_RESPONSE,
                format!("health response is invalid: {error}"),
            )
        })
    }
}

fn endpoint(origin: &str, path: &str) -> Result<Url, PosError> {
    Url::parse(&format!("{origin}/{path}")).map_err(|error| {
        PosError::new(
            CONFIG_INVALID,
            format!("invalid API endpoint /{path}: {error}"),
        )
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NonceResponse {
    pub nonce: String,
    pub server_time: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HealthStatus {
    Ok,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: HealthStatus,
    pub time: DateTime<Utc>,
    pub version: String,
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use chrono::TimeZone;
    use serde_json::json;
    use wiremock::matchers::{body_partial_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::operations::{Me, me};

    fn runtime_config(server: &MockServer) -> RuntimeConfig {
        RuntimeConfig {
            api_base_url: Url::parse(&format!("{}/graphql", server.uri())).expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    fn test_context() -> RequestContext {
        RequestContext {
            access_token: Some(Zeroizing::new("access-token".to_owned())),
            offline_token: Some(Zeroizing::new("offline-token".to_owned())),
            device_id: Some("device-1".to_owned()),
            key_id: Some("key-1".to_owned()),
            nonce: Some("nonce-1".to_owned()),
            client_time: Some(Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0).unwrap()),
            device_signature: Some("v1:signature".to_owned()),
            acting_user: Some("cashier-1".to_owned()),
            request_id: Some("request-1".to_owned()),
        }
    }

    fn me_body() -> serde_json::Value {
        json!({
            "data": {
                "me": {
                    "id": "user-1",
                    "username": "owner",
                    "name": "Owner",
                    "role": "OWNER",
                    "isActive": true
                }
            }
        })
    }

    #[tokio::test]
    async fn health_returns_parsed_response() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/healthz"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "status": "ok",
                "time": "2026-12-09T10:00:00.000Z",
                "version": "0.1.0"
            })))
            .mount(&server)
            .await;

        let client = ApiClient::new(runtime_config(&server)).expect("build client");
        let health = client.health().await.expect("health response");

        assert_eq!(health.status, HealthStatus::Ok);
        assert_eq!(health.version, "0.1.0");
        assert_eq!(
            health.time,
            Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0).unwrap()
        );

        let requests = server.received_requests().await.expect("recorded requests");
        assert_eq!(requests.len(), 1);
        let platform = requests[0]
            .headers
            .get("x-client-platform")
            .expect("platform header")
            .to_str()
            .expect("platform text");
        assert_eq!(platform, "TAURI");
        let request_id = requests[0]
            .headers
            .get("x-request-id")
            .expect("request id header")
            .to_str()
            .expect("request id text");
        assert!(uuid::Uuid::parse_str(request_id).is_ok());
    }

    #[tokio::test]
    async fn health_503_returns_unavailable_status() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/healthz"))
            .respond_with(ResponseTemplate::new(503).set_body_json(json!({
                "status": "unavailable",
                "time": "2026-12-09T10:00:00.000Z",
                "version": "0.1.0"
            })))
            .mount(&server)
            .await;

        let client = ApiClient::new(runtime_config(&server)).expect("build client");
        let health = client.health().await.expect("503 health body");

        assert_eq!(health.status, HealthStatus::Unavailable);
        assert_eq!(health.version, "0.1.0");
    }

    #[tokio::test]
    async fn nonce_sends_device_headers_and_parses_response() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .and(header("x-client-platform", "TAURI"))
            .and(header("x-device-id", "device-1"))
            .and(header("x-device-key-id", "key-1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "nonce": "server-nonce",
                "serverTime": "2026-12-09T10:00:00.000Z",
                "expiresAt": "2026-12-09T10:02:00.000Z"
            })))
            .mount(&server)
            .await;

        let client = ApiClient::new(runtime_config(&server)).expect("build client");
        let nonce = client
            .nonce("device-1", "key-1")
            .await
            .expect("nonce response");

        assert_eq!(nonce.nonce, "server-nonce");
        assert_eq!(
            nonce.server_time,
            Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0).unwrap()
        );
        assert_eq!(
            nonce.expires_at,
            Utc.with_ymd_and_hms(2026, 12, 9, 10, 2, 0).unwrap()
        );

        let requests = server.received_requests().await.expect("recorded requests");
        assert_eq!(requests.len(), 1);
        assert!(requests[0].headers.get("x-request-id").is_some());
    }

    #[tokio::test]
    async fn graphql_success_returns_data() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": "Me"})))
            .respond_with(ResponseTemplate::new(200).set_body_json(me_body()))
            .mount(&server)
            .await;

        let client = ApiClient::new(runtime_config(&server)).expect("build client");
        let data = client
            .graphql::<Me>(&test_context(), me::Variables {})
            .await
            .expect("graphql response");

        assert_eq!(data.me.id, "user-1");
        assert_eq!(data.me.username, "owner");
        assert!(data.me.is_active);
        assert_eq!(data.me.role, me::UserRole::OWNER);
    }

    #[tokio::test]
    async fn graphql_sends_native_request_headers() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(header("authorization", "Bearer access-token"))
            .and(header("x-client-platform", "TAURI"))
            .and(header("x-device-id", "device-1"))
            .and(header("x-device-key-id", "key-1"))
            .and(header("x-request-id", "request-1"))
            .and(header("x-nonce", "nonce-1"))
            .and(header("x-client-time", "2026-12-09T10:00:00Z"))
            .and(header("x-device-signature", "v1:signature"))
            .and(header("x-acting-user-id", "cashier-1"))
            .and(header("x-offline-token", "offline-token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(me_body()))
            .mount(&server)
            .await;

        let client = ApiClient::new(runtime_config(&server)).expect("build client");
        let result = client
            .graphql::<Me>(&test_context(), me::Variables {})
            .await;

        assert!(result.is_ok(), "request failed: {result:?}");
    }

    #[tokio::test]
    async fn graphql_does_not_follow_redirects() {
        let target = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(me_body()))
            .mount(&target)
            .await;

        let redirector = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(
                ResponseTemplate::new(302)
                    .insert_header("location", format!("{}/graphql", target.uri())),
            )
            .mount(&redirector)
            .await;

        let client = ApiClient::new(runtime_config(&redirector)).expect("build client");
        let error = client
            .graphql::<Me>(&test_context(), me::Variables {})
            .await
            .expect_err("redirects must not be followed");

        assert_eq!(error.code, super::super::error::API_ERROR);
        let received = target.received_requests().await.expect("recorded requests");
        assert!(
            received.is_empty(),
            "redirect target received {} requests",
            received.len()
        );
    }

    #[tokio::test]
    async fn graphql_200_with_errors_maps_unauthenticated() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "Sesi berakhir.",
                    "extensions": {"code": "UNAUTHENTICATED"}
                }]
            })))
            .mount(&server)
            .await;

        let client = ApiClient::new(runtime_config(&server)).expect("build client");
        let error = client
            .graphql::<Me>(&test_context(), me::Variables {})
            .await
            .expect_err("errors must fail the request");

        assert_eq!(error.code, super::super::error::UNAUTHENTICATED);
        assert_eq!(error.message, "Sesi berakhir.");
        assert!(!error.retryable);
    }

    #[tokio::test]
    async fn graphql_200_with_errors_maps_forbidden() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "Anda tidak punya akses.",
                    "extensions": {"code": "FORBIDDEN"}
                }]
            })))
            .mount(&server)
            .await;

        let client = ApiClient::new(runtime_config(&server)).expect("build client");
        let error = client
            .graphql::<Me>(&test_context(), me::Variables {})
            .await
            .expect_err("errors must fail the request");

        assert_eq!(error.code, super::super::error::FORBIDDEN);
        assert!(!error.retryable);
    }

    #[tokio::test]
    async fn graphql_timeout_is_retryable() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(500))
                    .set_body_json(me_body()),
            )
            .mount(&server)
            .await;

        let client =
            ApiClient::new_with_timeout(runtime_config(&server), Duration::from_millis(100))
                .expect("build client");
        let error = client
            .graphql::<Me>(&test_context(), me::Variables {})
            .await
            .expect_err("timeout must fail the request");

        assert_eq!(error.code, super::super::error::NETWORK_ERROR);
        assert!(error.retryable);
    }

    #[derive(Clone, Default)]
    struct LogCapture(Arc<Mutex<Vec<u8>>>);

    impl LogCapture {
        fn contents(&self) -> String {
            String::from_utf8(self.0.lock().expect("log buffer").clone()).expect("utf-8 logs")
        }
    }

    impl std::io::Write for LogCapture {
        fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("log buffer").extend_from_slice(buffer);
            Ok(buffer.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'writer> tracing_subscriber::fmt::MakeWriter<'writer> for LogCapture {
        type Writer = Self;

        fn make_writer(&'writer self) -> Self::Writer {
            self.clone()
        }
    }

    #[tokio::test]
    async fn request_logs_never_contain_tokens() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(me_body()))
            .mount(&server)
            .await;

        let client = ApiClient::new(runtime_config(&server)).expect("build client");
        let capture = LogCapture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::DEBUG)
            .finish();
        let _guard = tracing::subscriber::set_default(subscriber);

        client
            .graphql::<Me>(&test_context(), me::Variables {})
            .await
            .expect("graphql response");

        let logs = capture.contents();
        assert!(logs.contains("GraphQL request completed"), "logs: {logs}");
        for secret in ["access-token", "offline-token", "nonce-1", "v1:signature"] {
            assert!(!logs.contains(secret), "log leaked {secret}: {logs}");
        }
    }
}
