//! Session pinning, chunked file/asset streaming, atomic persistence, and viewer synchronization.

#![forbid(unsafe_code)]

mod error;
mod manager;
mod persistence;
mod pinning;
mod runtime_snapshots;
mod sanitize;
mod types;

pub use error::{SessionError, SessionResult};
pub use manager::Manager;
pub use runtime_snapshots::{cleanup_orphan_snapshots, process_alive};
pub use sanitize::{sanitize_public_error, sanitize_public_state};
pub use types::{
    ActionOutcome, ChunkResult, Document, ExchangeReply, OpenOptions, OpenResult, PendingAction,
    PublicDocument, RecentEntry, SessionAuth, SessionClose, TabSyncRequest,
};

pub(crate) fn to_value_checked<T: serde::Serialize>(value: &T) -> SessionResult<serde_json::Value> {
    caliper_formats::ensure_finite_serialize(value)
        .map_err(|_| SessionError::from("non-finite float in JSON payload"))?;
    serde_json::to_value(value).map_err(|err| SessionError::from(err.to_string()))
}
