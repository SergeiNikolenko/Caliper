//! Atomic persistence for sessions.json and recent.json.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
use std::path::Path;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

use crate::types::{
    Document, IDLE_SESSION_TTL, MAX_LIVE_SESSIONS, MAX_RECENT_FILES, PinnedFile, RecentEntry,
    Session, new_uuid, system_time_to_unix_ms, unix_ms_to_system_time,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistedDoc {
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub companions: Vec<String>,
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistedSession {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    pub token: String,
    #[serde(rename = "presentationId")]
    pub presentation_id: String,
    pub fingerprint: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub entrypoint: String,
    #[serde(rename = "displayMode")]
    pub display_mode: String,
    #[serde(rename = "docsVersion")]
    pub docs_version: u64,
    #[serde(rename = "lastActivityMs")]
    pub last_activity_ms: i64,
    pub documents: Vec<PersistedDoc>,
}

fn write_atomic_0600(target: &Path, data: &[u8]) {
    if let Some(parent) = target.parent() {
        let _ = fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent);
    }
    let tmp = Path::new(&format!("{}.tmp.{}", target.display(), new_uuid())).to_path_buf();
    let write_ok = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut file| file.write_all(data));
    if write_ok.is_ok() {
        if fs::rename(&tmp, target).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    } else {
        let _ = fs::remove_file(&tmp);
    }
}

#[must_use]
pub fn load_persisted_sessions(path: &Path, now: SystemTime) -> HashMap<String, Session> {
    let mut sessions = HashMap::new();
    let Ok(raw) = fs::read(path) else {
        return sessions;
    };
    let Ok(stored) = serde_json::from_slice::<Vec<PersistedSession>>(&raw) else {
        return sessions;
    };
    for ps in stored {
        if ps.session_id.is_empty() || ps.token.is_empty() || ps.presentation_id.is_empty() {
            continue;
        }
        let Some(last_act) = unix_ms_to_system_time(ps.last_activity_ms) else {
            continue;
        };
        if now
            .duration_since(last_act)
            .is_ok_and(|age| age > IDLE_SESSION_TTL)
        {
            continue;
        }
        let mut docs = Vec::with_capacity(ps.documents.len());
        let mut total = 0u64;
        for pd in ps.documents {
            if pd.id.is_empty() || pd.path.is_empty() {
                continue;
            }
            total = total
                .saturating_add(pd.byte_count)
                .saturating_add(pd.stream_byte_count);
            docs.push(Document {
                id: pd.id,
                label: pd.label,
                path: pd.path,
                format: pd.format,
                byte_count: pd.byte_count,
                sha256: pd.sha256,
                stream_format: pd.stream_format,
                stream_byte_count: pd.stream_byte_count,
                stream_sha256: pd.stream_sha256,
                mod_time_ms: pd.mod_time_ms,
                summary: None,
                companions: pd.companions,
                source: PinnedFile::default(),
                companion_files: HashMap::new(),
                companion_bytes: 0,
                stream_bytes: Vec::new(),
                inline_bytes: Vec::new(),
                needs_repin: true,
            });
        }
        let ver = if ps.docs_version == 0 {
            1
        } else {
            ps.docs_version
        };
        sessions.insert(
            ps.session_id.clone(),
            Session {
                id: ps.session_id,
                token: ps.token,
                presentation_id: ps.presentation_id,
                fingerprint: ps.fingerprint,
                entrypoint: ps.entrypoint,
                display_mode: ps.display_mode,
                documents: docs,
                docs_version: ver,
                recently_closed: Vec::new(),
                closed: false,
                closed_at: None,
                state: None,
                updated_at: None,
                last_activity: last_act,
                total_bytes: total,
                pending_actions: Vec::new(),
                waiters: HashMap::new(),
            },
        );
    }
    sessions
}

pub(crate) fn snapshot_persisted(sessions: &HashMap<String, Session>) -> Vec<PersistedSession> {
    let mut out = Vec::with_capacity(sessions.len());
    for sess in sessions.values() {
        if sess.closed {
            continue;
        }
        let docs = sess
            .documents
            .iter()
            .map(|doc| PersistedDoc {
                id: doc.id.clone(),
                label: doc.label.clone(),
                path: doc.path.clone(),
                format: doc.format.clone(),
                byte_count: doc.byte_count,
                sha256: doc.sha256.clone(),
                stream_format: doc.stream_format.clone(),
                stream_byte_count: doc.stream_byte_count,
                stream_sha256: doc.stream_sha256.clone(),
                mod_time_ms: doc.mod_time_ms,
                companions: doc.companions.clone(),
            })
            .collect();
        out.push(PersistedSession {
            session_id: sess.id.clone(),
            token: sess.token.clone(),
            presentation_id: sess.presentation_id.clone(),
            fingerprint: sess.fingerprint.clone(),
            entrypoint: sess.entrypoint.clone(),
            display_mode: sess.display_mode.clone(),
            docs_version: sess.docs_version,
            last_activity_ms: system_time_to_unix_ms(sess.last_activity),
            documents: docs,
        });
    }
    out.sort_by_key(|item| std::cmp::Reverse(item.last_activity_ms));
    if out.len() > MAX_LIVE_SESSIONS {
        out.truncate(MAX_LIVE_SESSIONS);
    }
    out
}

pub fn write_persisted_sessions(path: &Path, items: &[PersistedSession]) {
    if let Ok(data) = serde_json::to_vec(items) {
        write_atomic_0600(path, &data);
    }
}

#[must_use]
pub fn load_recent_entries(path: &Path) -> Vec<RecentEntry> {
    let Ok(data) = fs::read(path) else {
        return Vec::new();
    };
    serde_json::from_slice(&data).unwrap_or_default()
}

pub fn record_recent_entry(path: &Path, doc: &Document) {
    let existing = load_recent_entries(path);
    let mut filtered = Vec::with_capacity(MAX_RECENT_FILES);
    filtered.push(RecentEntry {
        path: doc.path.clone(),
        label: doc.label.clone(),
        format: doc.format.clone(),
        byte_count: doc.byte_count,
        opened_at: system_time_to_unix_ms(SystemTime::now()),
    });
    for entry in existing {
        if entry.path != doc.path && filtered.len() < MAX_RECENT_FILES {
            filtered.push(entry);
        }
    }
    if let Ok(data) = serde_json::to_vec_pretty(&filtered) {
        write_atomic_0600(path, &data);
    }
}
