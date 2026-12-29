//! Typed error type for 3D format inspection and conversion.

use std::fmt;

/// Result alias for format inspection and conversion operations.
pub type FormatResult<T> = Result<T, FormatError>;

/// Structured error returned by 3D format inspectors and converters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FormatError {
    /// Inspection was cancelled by caller signal or deadline.
    Cancelled,
    /// File format, structure, geometry, or budget validation failed.
    Message(String),
}

impl FormatError {
    #[must_use]
    pub(crate) fn message(msg: impl Into<String>) -> Self {
        Self::Message(msg.into())
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Cancelled => "operation cancelled",
            Self::Message(msg) => msg.as_str(),
        }
    }
}

impl fmt::Display for FormatError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for FormatError {}

impl From<String> for FormatError {
    fn from(msg: String) -> Self {
        if msg == "operation cancelled" {
            Self::Cancelled
        } else {
            Self::Message(msg)
        }
    }
}

impl From<&'static str> for FormatError {
    fn from(msg: &'static str) -> Self {
        if msg == "operation cancelled" {
            Self::Cancelled
        } else {
            Self::Message(msg.to_owned())
        }
    }
}
