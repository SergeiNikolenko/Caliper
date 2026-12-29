//! Typed error type for Caliper session management and file pinning.

use std::fmt;

use caliper_formats::FormatError;

/// Result alias for session lifecycle and file streaming operations.
pub type SessionResult<T> = Result<T, SessionError>;

/// Structured error returned by the Caliper session manager.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionError {
    /// Underlying 3D format inspection error.
    Format(FormatError),
    /// Session lookup, authorization, pinning, or budget failure.
    Message(String),
}

impl SessionError {
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Format(err) => err.as_str(),
            Self::Message(msg) => msg.as_str(),
        }
    }
}

impl fmt::Display for SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for SessionError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Format(err) => Some(err),
            Self::Message(_) => None,
        }
    }
}

impl From<FormatError> for SessionError {
    fn from(err: FormatError) -> Self {
        Self::Format(err)
    }
}

impl From<String> for SessionError {
    fn from(msg: String) -> Self {
        Self::Message(msg)
    }
}

impl From<&'static str> for SessionError {
    fn from(msg: &'static str) -> Self {
        Self::Message(msg.to_owned())
    }
}
