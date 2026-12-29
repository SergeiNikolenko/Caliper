//! Finite-float validation wrappers around `serde_json` encoders for MCP responses.

use serde::Serialize;

use crate::error::{McpError, McpResult};

/// Validates that a serializable payload contains no non-finite floats before converting to `serde_json::Value`.
pub(crate) fn to_value_checked<T: Serialize + ?Sized>(value: &T) -> McpResult<serde_json::Value> {
    caliper_formats::ensure_finite_serialize(value).map_err(|_| McpError::NonFiniteNumber)?;
    serde_json::to_value(value).map_err(|err| McpError::from(err.to_string()))
}

/// Validates that a serializable payload contains no non-finite floats before encoding to JSON bytes.
///
/// ```
/// assert!(caliper_mcp::to_json_vec_checked(&serde_json::json!({"ok": 1.5})).is_ok());
/// assert!(caliper_mcp::to_json_vec_checked(&f64::NAN).is_err());
/// ```
pub fn to_json_vec_checked<T: Serialize + ?Sized>(value: &T) -> McpResult<Vec<u8>> {
    caliper_formats::ensure_finite_serialize(value).map_err(|_| McpError::NonFiniteNumber)?;
    serde_json::to_vec(value).map_err(|err| McpError::from(err.to_string()))
}

/// Validates that a serializable payload contains no NaN or infinite floats before encoding to a JSON string.
pub(crate) fn to_json_string_checked<T: Serialize + ?Sized>(value: &T) -> McpResult<String> {
    caliper_formats::ensure_finite_serialize(value).map_err(|_| McpError::NonFiniteNumber)?;
    serde_json::to_string(value).map_err(|err| McpError::from(err.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Serialize;

    #[derive(Serialize)]
    struct Sample {
        x: f64,
    }

    #[test]
    fn checked_encoders_reject_non_finite_before_value_conversion() {
        assert!(to_value_checked(&Sample { x: 1.25 }).is_ok());
        assert!(to_value_checked(&Sample { x: f64::NAN }).is_err());
        assert!(to_value_checked(&Sample { x: f64::INFINITY }).is_err());
        assert!(
            to_json_string_checked(&Sample {
                x: f64::NEG_INFINITY
            })
            .is_err()
        );
    }
}
