//! Session domain types, limits, and JSON wire payloads.

use std::collections::HashMap;
use std::sync::mpsc::SyncSender;
use std::time::{Duration, SystemTime};

use caliper_formats::{Summary, sanitize_model_text};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use subtle::ConstantTimeEq as _;
use uuid::Uuid;

pub(crate) const MAX_FILES_PER_SESSION: usize = 16;
pub(crate) const MAX_FILE_BYTES: u64 = 64 << 20;
pub(crate) const MAX_SESSION_BYTES: u64 = 128 << 20;
pub(crate) const MAX_ASSET_BYTES: u64 = 32 << 20;
pub(crate) const MIN_CHUNK_BYTES: usize = 64 << 10;
pub(crate) const MAX_CHUNK_BYTES: usize = 1 << 20;
pub(crate) const DEFAULT_CHUNK_BYTES: usize = 512 << 10;
pub(crate) const INLINE_OPEN_MAX_BYTES: u64 = 1536 << 10;
pub(crate) const MAX_RECENT_FILES: usize = 24;
pub(crate) const MAX_CLOSED_TABS: usize = 12;
pub(crate) const MAX_LIVE_SESSIONS: usize = 64;
pub(crate) const MAX_LIVE_STATE_BYTES: usize = 128 << 10;
pub const CLOSED_SESSION_TTL: Duration = Duration::from_mins(5);
pub const IDLE_SESSION_TTL: Duration = Duration::from_hours(7 * 24);

#[allow(clippy::trivially_copy_pass_by_ref)]
pub(crate) fn is_false(value: &bool) -> bool {
    !*value
}

#[allow(clippy::trivially_copy_pass_by_ref)]
pub(crate) fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

#[derive(Debug, Clone, Default)]
pub(crate) struct PinnedFile {
    pub path: String,
    pub root_dir: String,
    pub rel_path: String,
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub mod_time_ns: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicDocument {
    pub id: String,
    pub label: String,
    pub format: String,
    #[serde(rename = "byteCount")]
    pub byte_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<Summary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Document {
    pub id: String,
    pub label: String,
    pub path: String,
    pub format: String,
    #[serde(rename = "byteCount")]
    pub byte_count: u64,
    pub sha256: String,
    #[serde(
        rename = "streamFormat",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub stream_format: String,
    #[serde(
        rename = "streamByteCount",
        default,
        skip_serializing_if = "is_zero_u64"
    )]
    pub stream_byte_count: u64,
    #[serde(
        rename = "streamSha256",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub stream_sha256: String,
    #[serde(rename = "modTimeMs")]
    pub mod_time_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<Summary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub companions: Vec<String>,

    #[serde(skip)]
    pub(crate) source: PinnedFile,
    #[serde(skip)]
    pub(crate) companion_files: HashMap<String, PinnedFile>,
    #[serde(skip)]
    pub(crate) companion_bytes: u64,
    #[serde(skip)]
    pub(crate) stream_bytes: Vec<u8>,
    #[serde(skip)]
    pub(crate) inline_bytes: Vec<u8>,
    #[serde(skip)]
    pub(crate) needs_repin: bool,
}

impl Document {
    /// Returns a sanitized model-safe copy omitting paths, hashes, and companion paths.
    #[must_use]
    pub(crate) fn to_public(&self) -> PublicDocument {
        PublicDocument {
            id: self.id.clone(),
            label: sanitize_model_text(&self.label, 120),
            format: self.format.clone(),
            byte_count: self.byte_count,
            summary: self.summary.as_ref().map(Summary::to_public),
        }
    }

    #[must_use]
    pub(crate) fn total_bytes(&self) -> u64 {
        self.byte_count
            .saturating_add(self.companion_bytes)
            .saturating_add(self.stream_bytes.len() as u64)
    }
}

#[must_use]
pub(crate) fn public_docs(docs: &[Document]) -> Vec<PublicDocument> {
    docs.iter().map(Document::to_public).collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingAction {
    #[serde(rename = "actionId")]
    pub action_id: String,
    pub action: Map<String, Value>,
    #[serde(skip)]
    pub created: Option<SystemTime>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ActionOutcome {
    #[serde(rename = "actionId", default)]
    pub action_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentEntry {
    pub path: String,
    pub label: String,
    pub format: String,
    #[serde(rename = "byteCount")]
    pub byte_count: u64,
    #[serde(rename = "openedAt")]
    pub opened_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TabSyncRequest {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub order: Vec<String>,
    #[serde(rename = "closeIds", default, skip_serializing_if = "Vec::is_empty")]
    pub close_ids: Vec<String>,
    #[serde(rename = "reopenId", default, skip_serializing_if = "String::is_empty")]
    pub reopen_id: String,
}

pub(crate) struct Session {
    pub id: String,
    pub token: String,
    pub presentation_id: String,
    pub fingerprint: String,
    pub entrypoint: String,
    pub display_mode: String,
    pub documents: Vec<Document>,
    pub docs_version: u64,
    pub(crate) recently_closed: Vec<Document>,
    pub closed: bool,
    pub closed_at: Option<SystemTime>,
    pub state: Option<Map<String, Value>>,
    pub updated_at: Option<SystemTime>,
    pub last_activity: SystemTime,
    pub total_bytes: u64,
    pub(crate) pending_actions: Vec<PendingAction>,
    pub(crate) waiters: HashMap<String, SyncSender<ActionOutcome>>,
}

#[derive(Debug, Clone, Default)]
pub struct OpenOptions {
    pub paths: Vec<String>,
    pub empty: bool,
    pub display_mode: String,
    pub entrypoint: String,
    pub open_request_id: String,
    pub fast_open: bool,
}

#[derive(Debug, Clone)]
pub struct OpenResult {
    pub session_id: String,
    pub token: String,
    pub presentation_id: String,
    pub reused: bool,
    pub display_mode: String,
    pub entrypoint: String,
    pub docs_version: u64,
    pub documents: Vec<Document>,
    pub public_documents: Vec<PublicDocument>,
    pub inline_bytes: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkResult {
    #[serde(rename = "dataBase64")]
    pub data_base64: String,
    pub offset: u64,
    #[serde(rename = "byteCount")]
    pub byte_count: u64,
    #[serde(rename = "nextOffset")]
    pub next_offset: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExchangeReply {
    #[serde(default, skip_serializing_if = "is_false")]
    pub closed: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub stale: bool,
    #[serde(rename = "docsVersion", default, skip_serializing_if = "is_zero_u64")]
    pub docs_version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documents: Option<Vec<Document>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<PendingAction>,
}

/// Generates a random lowercase RFC 4122 UUID v4 string.
#[must_use]
pub(crate) fn new_uuid() -> String {
    Uuid::new_v4().to_string()
}

/// Constant-time string comparison for session tokens and presentation IDs.
#[must_use]
pub(crate) fn secret_equal(lhs: &str, rhs: &str) -> bool {
    if lhs.is_empty() || lhs.len() != rhs.len() {
        return false;
    }
    lhs.as_bytes().ct_eq(rhs.as_bytes()).into()
}

/// Converts a system timestamp into Unix milliseconds.
#[must_use]
pub(crate) fn system_time_to_unix_ms(time: SystemTime) -> i64 {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |dur| dur.as_millis() as i64)
}

/// Converts Unix milliseconds into a system timestamp.
#[must_use]
pub(crate) fn unix_ms_to_system_time(ms: i64) -> Option<SystemTime> {
    if ms <= 0 {
        return None;
    }
    Some(SystemTime::UNIX_EPOCH + Duration::from_millis(ms as u64))
}

/// Controls whether a viewer state exchange keeps the session active or closes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionClose {
    KeepOpen,
    Close,
}

/// Credentials identifying an authorized viewer presentation within a session.
#[derive(Debug, Clone, Copy)]
pub struct SessionAuth<'a> {
    pub session_id: &'a str,
    pub token: &'a str,
    pub presentation_id: &'a str,
}
