//! Typed error type for Caliper MCP transport, serialization, and dev-http.

use std::fmt;

/// Result alias for Caliper MCP server and transport operations.
pub type McpResult<T> = Result<T, McpError>;

/// Structured error returned by MCP server serialization and transport layers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpError {
    /// Non-finite floating-point value detected prior to JSON serialization.
    NonFiniteNumber,
    /// Transport, CLI, serialization, or dev-http error.
    Message(String),
}

impl McpError {
    #[must_use]
    pub(crate) fn as_str(&self) -> &str {
        match self {
            Self::NonFiniteNumber => "non-finite floating-point value in JSON payload",
            Self::Message(msg) => msg.as_str(),
        }
    }
}

impl fmt::Display for McpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for McpError {}

impl From<String> for McpError {
    fn from(msg: String) -> Self {
        Self::Message(msg)
    }
}

impl From<&'static str> for McpError {
    fn from(msg: &'static str) -> Self {
        Self::Message(msg.to_owned())
    }
}
