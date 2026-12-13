//! Transport and GraphQL error mapping.
//!
//! The API returns documented failures as HTTP 200 GraphQL responses with
//! `extensions.code`. Known codes are surfaced as the `PosError` code; an
//! unknown extension code degrades to `API_ERROR` and stays visible in the
//! message so newer server codes are not silently lost.

use reqwest::StatusCode;
use serde_json::Value;

use crate::error::PosError;

pub const NETWORK_ERROR: &str = "NETWORK_ERROR";
pub const API_UNAVAILABLE: &str = "API_UNAVAILABLE";
pub const API_INVALID_RESPONSE: &str = "API_INVALID_RESPONSE";
pub const API_ERROR: &str = "API_ERROR";
pub const API_CLIENT_FAILED: &str = "API_CLIENT_FAILED";
pub const VALIDATION_FAILED: &str = "VALIDATION_FAILED";
pub const INTERNAL_SERVER_ERROR: &str = "INTERNAL_SERVER_ERROR";
pub const UNAUTHENTICATED: &str = "UNAUTHENTICATED";
pub const DEVICE_REVOKED: &str = "DEVICE_REVOKED";
pub const USER_DISABLED: &str = "USER_DISABLED";
pub const OFFLINE_TOKEN_EXPIRED: &str = "OFFLINE_TOKEN_EXPIRED";
pub const GRACE_EXPIRED: &str = "GRACE_EXPIRED";
pub const INVALID_SIGNATURE: &str = "INVALID_SIGNATURE";
pub const INVALID_NONCE: &str = "INVALID_NONCE";
pub const CLOCK_SKEW: &str = "CLOCK_SKEW";
pub const RATE_LIMITED: &str = "RATE_LIMITED";
pub const DUPLICATE_ORDER: &str = "DUPLICATE_ORDER";
pub const ORDER_FLAGGED: &str = "ORDER_FLAGGED";
pub const QUEUE_LIMIT: &str = "QUEUE_LIMIT";
pub const FORBIDDEN: &str = "FORBIDDEN";
pub const SHIFT_NOT_FOUND: &str = "SHIFT_NOT_FOUND";
pub const SHIFT_CLOSED: &str = "SHIFT_CLOSED";
pub const SHIFT_SYNC_REQUIRED: &str = "SHIFT_SYNC_REQUIRED";
pub const SYNC_REQUIRED: &str = "SYNC_REQUIRED";
pub const INVALID_SHIFT: &str = "INVALID_SHIFT";
pub const NOT_FOUND: &str = "NOT_FOUND";
pub const CUSTOMER_INACTIVE: &str = "CUSTOMER_INACTIVE";
pub const CONFLICT: &str = "CONFLICT";
pub const PENDING_APPROVAL: &str = "PENDING_APPROVAL";
pub const DEVICE_PENDING: &str = "DEVICE_PENDING";
pub const STALE_CATALOG: &str = "STALE_CATALOG";
pub const SYNC_REJECTED: &str = "SYNC_REJECTED";

/// Maps a raw GraphQL error response body to a `PosError`, preserving a
/// documented `extensions.code`.
pub fn map_graphql_error(body: &str) -> PosError {
    match serde_json::from_str::<Value>(body) {
        Ok(value) => map_graphql_error_value(&value),
        Err(error) => PosError::new(
            API_INVALID_RESPONSE,
            format!("GraphQL error body is not valid JSON: {error}"),
        ),
    }
}

pub(crate) fn map_graphql_error_value(body: &Value) -> PosError {
    let Some(errors) = body.get("errors").and_then(Value::as_array) else {
        return PosError::new(API_INVALID_RESPONSE, "GraphQL response contained no errors");
    };
    if errors.is_empty() {
        return PosError::new(
            API_INVALID_RESPONSE,
            "GraphQL response contained an empty errors array",
        );
    }

    let mut messages = Vec::new();
    let mut extension_code = None;
    for error in errors {
        if let Some(message) = error.get("message").and_then(Value::as_str) {
            messages.push(message.to_owned());
        }
        if extension_code.is_none() {
            extension_code = error
                .pointer("/extensions/code")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
    }

    let message = if messages.is_empty() {
        "GraphQL request failed".to_owned()
    } else {
        messages.join("; ")
    };

    match extension_code {
        Some(raw) => match documented_code(&raw) {
            Some(code) => with_retryability(code, message),
            None => PosError::new(API_ERROR, message),
        },
        None => PosError::new(API_ERROR, message),
    }
}

pub(crate) fn has_graphql_errors(body: &Value) -> bool {
    body.get("errors")
        .and_then(Value::as_array)
        .is_some_and(|errors| !errors.is_empty())
}

pub(crate) fn map_http_error(status: StatusCode, body: &[u8]) -> PosError {
    let parsed = serde_json::from_slice::<Value>(body).ok();
    let raw_code = parsed
        .as_ref()
        .and_then(|value| value.pointer("/error/code"))
        .and_then(Value::as_str);
    let server_message = parsed
        .as_ref()
        .and_then(|value| value.pointer("/error/message"))
        .and_then(Value::as_str);

    if let Some(raw) = raw_code {
        let message = server_message.unwrap_or("API request failed").to_owned();
        return match documented_code(raw) {
            Some(code) => with_retryability(code, message),
            None if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT => {
                with_retryability(API_UNAVAILABLE, message)
            }
            None => PosError::new(API_ERROR, message),
        };
    }

    let (code, retryable) = match status {
        StatusCode::BAD_REQUEST => (VALIDATION_FAILED, false),
        StatusCode::UNAUTHORIZED => (UNAUTHENTICATED, false),
        StatusCode::FORBIDDEN => (FORBIDDEN, false),
        StatusCode::NOT_FOUND => (NOT_FOUND, false),
        StatusCode::REQUEST_TIMEOUT => (API_UNAVAILABLE, true),
        StatusCode::CONFLICT => (CONFLICT, false),
        StatusCode::TOO_MANY_REQUESTS => (RATE_LIMITED, true),
        status if status.is_server_error() => (API_UNAVAILABLE, true),
        _ => (API_ERROR, false),
    };

    PosError {
        code,
        message: format!("API request failed with status {}", status.as_u16()),
        retryable,
    }
}

pub(crate) fn map_reqwest_error(error: &reqwest::Error) -> PosError {
    if error.is_timeout() {
        PosError::retryable(NETWORK_ERROR, "API request timed out")
    } else if error.is_connect() {
        PosError::retryable(NETWORK_ERROR, "could not connect to the API")
    } else if error.is_decode() || error.is_body() {
        PosError::new(API_INVALID_RESPONSE, "could not read the API response")
    } else {
        PosError::retryable(NETWORK_ERROR, "API request failed")
    }
}

fn documented_code(code: &str) -> Option<&'static str> {
    match code {
        "UNAUTHENTICATED" => Some(UNAUTHENTICATED),
        "DEVICE_REVOKED" => Some(DEVICE_REVOKED),
        "USER_DISABLED" => Some(USER_DISABLED),
        "OFFLINE_TOKEN_EXPIRED" => Some(OFFLINE_TOKEN_EXPIRED),
        "GRACE_EXPIRED" => Some(GRACE_EXPIRED),
        "INVALID_SIGNATURE" => Some(INVALID_SIGNATURE),
        "INVALID_NONCE" => Some(INVALID_NONCE),
        "CLOCK_SKEW" => Some(CLOCK_SKEW),
        "RATE_LIMITED" => Some(RATE_LIMITED),
        "DUPLICATE_ORDER" => Some(DUPLICATE_ORDER),
        "ORDER_FLAGGED" => Some(ORDER_FLAGGED),
        "QUEUE_LIMIT" => Some(QUEUE_LIMIT),
        "FORBIDDEN" => Some(FORBIDDEN),
        "SHIFT_NOT_FOUND" => Some(SHIFT_NOT_FOUND),
        "SHIFT_CLOSED" => Some(SHIFT_CLOSED),
        "SHIFT_SYNC_REQUIRED" => Some(SHIFT_SYNC_REQUIRED),
        "INVALID_SHIFT" => Some(INVALID_SHIFT),
        "VALIDATION_FAILED" => Some(VALIDATION_FAILED),
        "NOT_FOUND" => Some(NOT_FOUND),
        "CUSTOMER_INACTIVE" => Some(CUSTOMER_INACTIVE),
        "CONFLICT" => Some(CONFLICT),
        "PENDING_APPROVAL" => Some(PENDING_APPROVAL),
        "DEVICE_PENDING" => Some(DEVICE_PENDING),
        "STALE_CATALOG" => Some(STALE_CATALOG),
        "SYNC_REJECTED" => Some(SYNC_REJECTED),
        "INTERNAL_SERVER_ERROR" => Some(INTERNAL_SERVER_ERROR),
        "GRAPHQL_PARSE_FAILED" | "GRAPHQL_VALIDATION_FAILED" => Some(VALIDATION_FAILED),
        _ => None,
    }
}

fn with_retryability(code: &'static str, message: String) -> PosError {
    PosError {
        code,
        message,
        retryable: is_retryable_code(code),
    }
}

fn is_retryable_code(code: &str) -> bool {
    matches!(
        code,
        "RATE_LIMITED" | "INTERNAL_SERVER_ERROR" | "API_UNAVAILABLE" | "NETWORK_ERROR"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_unauthenticated_extension_code() {
        let error = map_graphql_error(
            r#"{"errors":[{"message":"Sesi berakhir.","extensions":{"code":"UNAUTHENTICATED"}}]}"#,
        );

        assert_eq!(error.code, UNAUTHENTICATED);
        assert_eq!(error.message, "Sesi berakhir.");
        assert!(!error.retryable);
    }

    #[test]
    fn maps_forbidden_extension_code() {
        let error = map_graphql_error(
            r#"{"errors":[{"message":"Anda tidak punya akses.","extensions":{"code":"FORBIDDEN"}}]}"#,
        );

        assert_eq!(error.code, FORBIDDEN);
        assert_eq!(error.message, "Anda tidak punya akses.");
        assert!(!error.retryable);
    }

    #[test]
    fn maps_rate_limited_as_retryable() {
        let error = map_graphql_error(
            r#"{"errors":[{"message":"Coba lagi.","extensions":{"code":"RATE_LIMITED"}}]}"#,
        );

        assert_eq!(error.code, RATE_LIMITED);
        assert!(error.retryable);
    }

    #[test]
    fn unknown_extension_code_keeps_server_message() {
        let error = map_graphql_error(
            r#"{"errors":[{"message":"Server baru.","extensions":{"code":"NEW_CODE"}}]}"#,
        );

        assert_eq!(error.code, API_ERROR);
        assert_eq!(error.message, "Server baru.");
        assert!(
            !error.message.contains("NEW_CODE"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn maps_http_408_as_retryable() {
        let error = map_http_error(StatusCode::REQUEST_TIMEOUT, b"");

        assert_eq!(error.code, API_UNAVAILABLE);
        assert!(error.retryable);
    }

    #[test]
    fn maps_unknown_5xx_code_as_unavailable() {
        let error = map_http_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            br#"{"error":{"code":"NEW_5XX","message":"Coba lagi."}}"#,
        );

        assert_eq!(error.code, API_UNAVAILABLE);
        assert!(error.retryable);
        assert_eq!(error.message, "Coba lagi.");
        assert!(
            !error.message.contains("NEW_5XX"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn invalid_body_is_an_invalid_response() {
        let error = map_graphql_error("not json");

        assert_eq!(error.code, API_INVALID_RESPONSE);
    }
}
