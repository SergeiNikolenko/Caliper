//! Session lifecycle manager: opening, tab sync, chunked streaming, observation, and actions.

use crate::error::{SessionError, SessionResult};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::os::unix::fs::MetadataExt as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant, SystemTime};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use caliper_formats::{MAX_COMPANION_FILE_BYTES, is_supported};
use chrono::{DateTime, SecondsFormat, Utc};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest as _, Sha256};

use crate::persistence::{
    load_persisted_sessions, load_recent_entries, record_recent_entry, snapshot_persisted,
    write_persisted_sessions,
};
use crate::pinning::{
    InspectMode, SymlinkPolicy, build_document, build_document_with_options,
    canonicalize_model_path, pin_and_hash_file, read_memory_chunk, read_pinned_chunk,
    verify_pinned_unchanged,
};
use crate::runtime_snapshots::create_assets_snapshot;
use crate::sanitize::{sanitize_display_mode, sanitize_public_error, sanitize_public_state};
use crate::types::{
    ActionOutcome, CLOSED_SESSION_TTL, ChunkResult, Document, ExchangeReply, IDLE_SESSION_TTL,
    INLINE_OPEN_MAX_BYTES, MAX_ASSET_BYTES, MAX_CLOSED_TABS, MAX_FILE_BYTES, MAX_FILES_PER_SESSION,
    MAX_LIVE_SESSIONS, MAX_SESSION_BYTES, OpenOptions, OpenResult, PendingAction, PinnedFile,
    RecentEntry, Session, SessionAuth, SessionClose, TabSyncRequest, new_uuid, public_docs,
    secret_equal,
};

struct State {
    sessions: HashMap<String, Session>,
    asset_cache: HashMap<String, PinnedFile>,
}

/// Manages active Caliper viewer sessions, asset snapshots, recent history, and action handoffs.
pub struct Manager {
    mu: Mutex<State>,
    recent_mu: Mutex<()>,
    persist_mu: Mutex<()>,
    assets_dir: PathBuf,
    snapshot_root: Option<PathBuf>,
    recent_path: Option<PathBuf>,
    sessions_path: Option<PathBuf>,
    allowed_asset: HashMap<&'static str, PathBuf>,
}

impl Drop for Manager {
    fn drop(&mut self) {
        self.close();
    }
}

#[derive(Serialize)]
struct FingerprintPayload<'a> {
    paths: &'a [String],
    empty: bool,
    #[serde(rename = "displayMode")]
    display_mode: &'a str,
}

fn compute_fingerprint(opts: &OpenOptions, canon_paths: &[String]) -> String {
    let payload = serde_json::to_vec(&FingerprintPayload {
        paths: canon_paths,
        empty: opts.empty,
        display_mode: &opts.display_mode,
    })
    .unwrap_or_default();
    hex::encode(Sha256::digest(&payload))
}

fn prune_sessions(sessions: &mut HashMap<String, Session>, now: SystemTime) {
    let mut expired_ids = Vec::new();
    for (id, sess) in sessions.iter_mut() {
        if sess.closed
            && let Some(closed_at) = sess.closed_at
            && now
                .duration_since(closed_at)
                .is_ok_and(|age| age > CLOSED_SESSION_TTL)
        {
            expired_ids.push(id.clone());
            continue;
        }
        if !sess.closed
            && now
                .duration_since(sess.last_activity)
                .is_ok_and(|age| age > IDLE_SESSION_TTL)
        {
            sess.closed = true;
            sess.closed_at = Some(now);
            for (aid, tx) in sess.waiters.drain() {
                let _ = tx.try_send(ActionOutcome {
                    action_id: aid,
                    result: None,
                    error: "session expired".to_owned(),
                });
            }
            expired_ids.push(id.clone());
        }
    }
    for id in expired_ids {
        sessions.remove(&id);
    }

    while sessions.len() > MAX_LIVE_SESSIONS {
        let victim = sessions
            .iter()
            .min_by(|(_, lhs), (_, rhs)| {
                rhs.closed
                    .cmp(&lhs.closed)
                    .then_with(|| lhs.last_activity.cmp(&rhs.last_activity))
            })
            .map(|(id, _)| id.clone());
        let Some(victim_id) = victim else {
            break;
        };
        if let Some(mut removed) = sessions.remove(&victim_id) {
            for (aid, tx) in removed.waiters.drain() {
                let _ = tx.try_send(ActionOutcome {
                    action_id: aid,
                    result: None,
                    error: "session evicted".to_owned(),
                });
            }
        }
    }
}

fn reuse_session_locked(existing: &mut Session, fp: &str) -> SessionResult<OpenResult> {
    if existing.fingerprint != fp {
        return Err(SessionError::from(
            "openRequestId is already bound to different files or options".to_owned(),
        ));
    }
    if existing.closed {
        return Err(SessionError::from(
            "openRequestId belongs to a closed viewer".to_owned(),
        ));
    }
    existing.presentation_id = new_uuid();
    existing.last_activity = SystemTime::now();
    let docs_copy = existing.documents.clone();
    Ok(OpenResult {
        session_id: existing.id.clone(),
        token: existing.token.clone(),
        presentation_id: existing.presentation_id.clone(),
        reused: true,
        display_mode: existing.display_mode.clone(),
        entrypoint: existing.entrypoint.clone(),
        docs_version: existing.docs_version,
        public_documents: public_docs(&docs_copy),
        documents: docs_copy,
        inline_bytes: HashMap::new(),
    })
}

fn authorize_locked<'a>(
    sessions: &'a mut HashMap<String, Session>,
    session_id: &str,
    token: &str,
    presentation_id: &str,
) -> SessionResult<&'a mut Session> {
    if session_id.is_empty() || token.is_empty() {
        return Err(SessionError::from(
            "sessionId and token are required".to_owned(),
        ));
    }
    let Some(sess) = sessions.get_mut(session_id) else {
        return Err(SessionError::from("session not found".to_owned()));
    };
    if !secret_equal(&sess.token, token) {
        return Err(SessionError::from("invalid session token".to_owned()));
    }
    if sess.closed {
        return Err(SessionError::from("session is closed".to_owned()));
    }
    if presentation_id.is_empty() || !secret_equal(&sess.presentation_id, presentation_id) {
        return Err(SessionError::from(
            "stale or missing presentationId".to_owned(),
        ));
    }
    sess.last_activity = SystemTime::now();
    Ok(sess)
}

impl Manager {
    /// Creates a new Manager, taking an isolated runtime snapshot of assets when a recent-files path is configured.
    #[must_use]
    pub fn new(assets_dir: impl AsRef<Path>, recent_path: Option<PathBuf>) -> Self {
        let mut effective_assets = assets_dir.as_ref().to_path_buf();
        let mut snapshot_root = None;
        let mut sessions_path = None;

        if let Some(ref recent) = recent_path
            && !recent.as_os_str().is_empty()
        {
            let base_dir = recent.parent().unwrap_or_else(|| Path::new("."));
            sessions_path = Some(base_dir.join("sessions.json"));
            if let Ok(Some(snap_dir)) =
                create_assets_snapshot(&effective_assets, &base_dir.join("runtime-snapshots"))
            {
                effective_assets.clone_from(&snap_dir);
                snapshot_root = Some(snap_dir);
            }
        }

        let mut allowed = HashMap::with_capacity(7);
        allowed.insert(
            "wasm/occt-import-js.js",
            effective_assets.join("wasm/occt-import-js.js"),
        );
        allowed.insert(
            "wasm/occt-import-js.wasm",
            effective_assets.join("wasm/occt-import-js.wasm"),
        );
        allowed.insert(
            "wasm/draco/draco_wasm_wrapper.js",
            effective_assets.join("wasm/draco/draco_wasm_wrapper.js"),
        );
        allowed.insert(
            "wasm/draco/draco_decoder.wasm",
            effective_assets.join("wasm/draco/draco_decoder.wasm"),
        );
        allowed.insert(
            "wasm/rhino3dm/rhino3dm.js",
            effective_assets.join("wasm/rhino3dm/rhino3dm.js"),
        );
        allowed.insert(
            "wasm/rhino3dm/rhino3dm.wasm",
            effective_assets.join("wasm/rhino3dm/rhino3dm.wasm"),
        );
        allowed.insert(
            "wasm/exotic-loaders.js",
            effective_assets.join("wasm/exotic-loaders.js"),
        );

        let mut sessions = if let Some(ref sp) = sessions_path {
            load_persisted_sessions(sp, SystemTime::now())
        } else {
            HashMap::new()
        };
        prune_sessions(&mut sessions, SystemTime::now());

        Self {
            mu: Mutex::new(State {
                sessions,
                asset_cache: HashMap::with_capacity(allowed.len()),
            }),
            recent_mu: Mutex::new(()),
            persist_mu: Mutex::new(()),
            assets_dir: effective_assets,
            snapshot_root,
            recent_path: recent_path.filter(|p| !p.as_os_str().is_empty()),
            sessions_path,
            allowed_asset: allowed,
        }
    }

    /// Returns the effective assets directory (the isolated runtime snapshot when enabled).
    #[must_use]
    pub fn effective_assets_dir(&self) -> &Path {
        &self.assets_dir
    }

    /// Removes the per-process runtime assets snapshot directory if one was created.
    pub fn close(&self) {
        if let Some(ref root) = self.snapshot_root {
            let _ = fs::remove_dir_all(root);
        }
    }

    /// Persists a fresh session snapshot under strict persistence lock order.
    fn persist_sessions(&self) {
        let Some(ref path) = self.sessions_path else {
            return;
        };
        let _persist_guard = self.persist_mu.lock();
        let items = {
            let state = self.mu.lock();
            snapshot_persisted(&state.sessions)
        };
        write_persisted_sessions(path, &items);
    }

    fn record_recent(&self, doc: &Document) {
        let Some(ref path) = self.recent_path else {
            return;
        };
        let _guard = self.recent_mu.lock();
        record_recent_entry(path, doc);
    }

    /// Opens or idempotently reuses a viewer session for the requested files or empty workspace.
    pub fn open(
        &self,
        mut opts: OpenOptions,
        cancel: Option<&AtomicBool>,
    ) -> SessionResult<OpenResult> {
        let clean_dm = sanitize_display_mode(&opts.display_mode);
        opts.display_mode = if clean_dm.is_empty() {
            "fullscreen".to_owned()
        } else {
            clean_dm.to_owned()
        };
        if opts.empty && !opts.paths.is_empty() {
            return Err(SessionError::from(
                "empty workspace cannot include file paths".to_owned(),
            ));
        }
        if !opts.empty && opts.paths.is_empty() {
            return Err(SessionError::from(
                "provide at least one file path or open an empty workspace".to_owned(),
            ));
        }
        if opts.paths.len() > MAX_FILES_PER_SESSION {
            return Err(SessionError::from(format!(
                "at most {MAX_FILES_PER_SESSION} files per workspace"
            )));
        }

        let mut canon_paths = Vec::with_capacity(opts.paths.len());
        let mut seen = HashSet::new();
        for raw_path in &opts.paths {
            let real = canonicalize_model_path(raw_path)?;
            if seen.insert(real.clone()) {
                canon_paths.push(real);
            }
        }

        let fp = compute_fingerprint(&opts, &canon_paths);
        let req_id_key = opts.open_request_id.trim().to_ascii_lowercase();

        if !req_id_key.is_empty() {
            let reused = {
                let mut state = self.mu.lock();
                prune_sessions(&mut state.sessions, SystemTime::now());
                state
                    .sessions
                    .get_mut(&req_id_key)
                    .map(|existing| reuse_session_locked(existing, &fp))
            };
            if let Some(res) = reused {
                if res.is_ok() {
                    self.persist_sessions();
                }
                return res;
            }
        }

        let inline_limit = if opts.fast_open && canon_paths.len() == 1 {
            INLINE_OPEN_MAX_BYTES
        } else {
            0
        };

        let mut docs: Vec<Document> = if canon_paths.len() <= 1 {
            let mut built = Vec::with_capacity(canon_paths.len());
            for path in &canon_paths {
                let inspect_mode = if opts.fast_open {
                    InspectMode::FastOpen
                } else {
                    InspectMode::Full
                };
                built.push(build_document_with_options(
                    path,
                    SymlinkPolicy::Allow,
                    inspect_mode,
                    inline_limit,
                    cancel,
                )?);
            }
            built
        } else {
            let fast_open = opts.fast_open;
            let mut results: Vec<Option<SessionResult<Document>>> =
                (0..canon_paths.len()).map(|_| None).collect();
            for chunk_start in (0..canon_paths.len()).step_by(4) {
                let chunk_end = (chunk_start + 4).min(canon_paths.len());
                let slice = &canon_paths[chunk_start..chunk_end];
                let chunk_res: Vec<SessionResult<Document>> = std::thread::scope(|scope| {
                    let handles: Vec<_> = slice
                        .iter()
                        .map(|path| {
                            scope.spawn(move || {
                                build_document_with_options(
                                    path,
                                    SymlinkPolicy::Allow,
                                    if fast_open {
                                        InspectMode::FastOpen
                                    } else {
                                        InspectMode::Full
                                    },
                                    0,
                                    cancel,
                                )
                            })
                        })
                        .collect();
                    handles
                        .into_iter()
                        .map(|h| {
                            h.join().unwrap_or_else(|_| {
                                Err(SessionError::from("operation failed".to_owned()))
                            })
                        })
                        .collect()
                });
                for (offset, res) in chunk_res.into_iter().enumerate() {
                    results[chunk_start + offset] = Some(res);
                }
            }
            let mut built = Vec::with_capacity(canon_paths.len());
            for slot in results {
                let res =
                    slot.unwrap_or_else(|| Err(SessionError::from("operation failed".to_owned())))?;
                built.push(res);
            }
            built
        };

        let mut total_bytes = 0u64;
        let mut inline_map = HashMap::new();
        for doc in &mut docs {
            total_bytes = total_bytes.saturating_add(doc.total_bytes());
            if total_bytes > MAX_SESSION_BYTES {
                return Err(SessionError::from(format!(
                    "workspace exceeds {} MiB total limit",
                    MAX_SESSION_BYTES >> 20
                )));
            }
            if !doc.inline_bytes.is_empty() {
                let raw = std::mem::take(&mut doc.inline_bytes);
                inline_map.insert(doc.id.clone(), BASE64.encode(&raw));
            }
        }

        let now = SystemTime::now();
        let (res, docs_for_recent) = {
            let mut state = self.mu.lock();
            prune_sessions(&mut state.sessions, now);
            if !req_id_key.is_empty()
                && let Some(existing) = state.sessions.get_mut(&req_id_key)
            {
                let reused = reuse_session_locked(existing, &fp);
                drop(state);
                if reused.is_ok() {
                    self.persist_sessions();
                }
                return reused;
            }
            let session_id = if req_id_key.is_empty() {
                new_uuid()
            } else {
                req_id_key
            };
            let sess = Session {
                id: session_id.clone(),
                token: new_uuid(),
                presentation_id: new_uuid(),
                fingerprint: fp,
                entrypoint: opts.entrypoint,
                display_mode: opts.display_mode,
                documents: docs,
                docs_version: 1,
                recently_closed: Vec::new(),
                closed: false,
                closed_at: None,
                state: None,
                updated_at: None,
                last_activity: now,
                total_bytes,
                pending_actions: Vec::new(),
                waiters: HashMap::new(),
            };
            let docs_copy = sess.documents.clone();
            let open_res = OpenResult {
                session_id: sess.id.clone(),
                token: sess.token.clone(),
                presentation_id: sess.presentation_id.clone(),
                reused: false,
                display_mode: sess.display_mode.clone(),
                entrypoint: sess.entrypoint.clone(),
                docs_version: sess.docs_version,
                public_documents: public_docs(&docs_copy),
                documents: docs_copy.clone(),
                inline_bytes: inline_map,
            };
            state.sessions.insert(session_id, sess);
            (open_res, docs_copy)
        };

        self.persist_sessions();
        for doc in &docs_for_recent {
            self.record_recent(doc);
        }
        Ok(res)
    }

    /// Adds files to an existing open session, deduplicating paths already loaded.
    pub fn add_files(
        &self,
        session_id: &str,
        paths: &[String],
        cancel: Option<&AtomicBool>,
    ) -> SessionResult<(Vec<Document>, Vec<Document>)> {
        let existing_by_path: HashMap<String, Document> = {
            let state = self.mu.lock();
            let Some(sess) = state.sessions.get(session_id).filter(|s| !s.closed) else {
                return Err(SessionError::from("session not found or closed".to_owned()));
            };
            sess.documents
                .iter()
                .map(|doc| (doc.path.clone(), doc.clone()))
                .collect()
        };

        let mut candidates = Vec::with_capacity(paths.len());
        let mut seen_path = HashSet::new();
        for raw_path in paths {
            let real = canonicalize_model_path(raw_path)?;
            if !seen_path.insert(real.clone()) {
                continue;
            }
            if let Some(ex) = existing_by_path.get(&real) {
                candidates.push(ex.clone());
                continue;
            }
            let doc = build_document(&real, SymlinkPolicy::Allow, cancel)?;
            candidates.push(doc);
        }

        let (all_docs, matched_docs, to_record) = {
            let mut state = self.mu.lock();
            let Some(sess) = state.sessions.get_mut(session_id).filter(|s| !s.closed) else {
                return Err(SessionError::from("session not found or closed".to_owned()));
            };
            let current_by_path: HashMap<String, Document> = sess
                .documents
                .iter()
                .map(|ex| (ex.path.clone(), ex.clone()))
                .collect();
            let mut to_append = Vec::with_capacity(candidates.len());
            let mut added_bytes = 0u64;
            let mut matched = Vec::with_capacity(candidates.len());
            for cand in candidates {
                if let Some(ex) = current_by_path.get(&cand.path) {
                    matched.push(ex.clone());
                    continue;
                }
                added_bytes = added_bytes.saturating_add(cand.total_bytes());
                matched.push(cand.clone());
                to_append.push(cand);
            }
            if sess.documents.len() + to_append.len() > MAX_FILES_PER_SESSION {
                return Err(SessionError::from(format!(
                    "at most {MAX_FILES_PER_SESSION} files per workspace"
                )));
            }
            if sess.total_bytes.saturating_add(added_bytes) > MAX_SESSION_BYTES {
                return Err(SessionError::from(format!(
                    "workspace exceeds {} MiB total limit",
                    MAX_SESSION_BYTES >> 20
                )));
            }
            for doc in &to_append {
                sess.total_bytes = sess.total_bytes.saturating_add(doc.total_bytes());
                sess.recently_closed.retain(|cd| cd.path != doc.path);
                sess.documents.push(doc.clone());
            }
            if !to_append.is_empty() {
                sess.docs_version = sess.docs_version.saturating_add(1);
            }
            sess.last_activity = SystemTime::now();
            (sess.documents.clone(), matched, to_append)
        };

        self.persist_sessions();
        for doc in &to_record {
            self.record_recent(doc);
        }
        Ok((all_docs, matched_docs))
    }

    /// Replaces a document slot in-place while preserving its document ID.
    pub(crate) fn replace_document(
        &self,
        session_id: &str,
        target_doc_id: &str,
        new_path: &str,
        symlink_policy: SymlinkPolicy,
        cancel: Option<&AtomicBool>,
    ) -> SessionResult<Document> {
        if target_doc_id.is_empty() {
            return Err(SessionError::from("documentId is required".to_owned()));
        }
        let mut doc = build_document(new_path, symlink_policy, cancel)?;
        let out = {
            let mut state = self.mu.lock();
            let Some(sess) = state.sessions.get_mut(session_id).filter(|s| !s.closed) else {
                return Err(SessionError::from("session not found or closed".to_owned()));
            };
            let Some(idx) = sess.documents.iter().position(|d| d.id == target_doc_id) else {
                return Err(SessionError::from(
                    "document not found in session".to_owned(),
                ));
            };
            let old_bytes = sess.documents[idx].total_bytes();
            let next_total = sess
                .total_bytes
                .saturating_sub(old_bytes)
                .saturating_add(doc.total_bytes());
            if next_total > MAX_SESSION_BYTES {
                return Err(SessionError::from(format!(
                    "workspace exceeds {} MiB total limit",
                    MAX_SESSION_BYTES >> 20
                )));
            }
            doc.id.clone_from(&sess.documents[idx].id);
            sess.total_bytes = next_total;
            sess.documents[idx] = doc.clone();
            sess.docs_version = sess.docs_version.saturating_add(1);
            sess.last_activity = SystemTime::now();
            doc
        };
        self.persist_sessions();
        Ok(out)
    }

    /// Reloads an authorized document from disk without following new symlinks.
    pub fn reload_document(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
        doc_id: &str,
        cancel: Option<&AtomicBool>,
    ) -> SessionResult<Document> {
        let existing_path = {
            let mut state = self.mu.lock();
            let sess = authorize_locked(&mut state.sessions, session_id, token, presentation_id)?;
            sess.documents
                .iter()
                .find(|d| d.id == doc_id)
                .map(|d| d.path.clone())
        };
        let Some(path) = existing_path else {
            return Err(SessionError::from(
                "document not found in session".to_owned(),
            ));
        };
        self.replace_document(session_id, doc_id, &path, SymlinkPolicy::Forbid, cancel)
    }

    /// Validates session token and current presentation ID.
    pub fn authorize(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
    ) -> SessionResult<()> {
        let mut state = self.mu.lock();
        let _ = authorize_locked(&mut state.sessions, session_id, token, presentation_id)?;
        Ok(())
    }

    /// Checks whether a canonical path belongs to an authorized document in the session.
    #[must_use]
    pub fn is_path_authorized(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
        canonical_path: &str,
    ) -> bool {
        let mut state = self.mu.lock();
        let Ok(sess) = authorize_locked(&mut state.sessions, session_id, token, presentation_id)
        else {
            return false;
        };
        sess.documents.iter().any(|d| d.path == canonical_path)
    }

    /// Returns the disk path of an authorized document in the session.
    pub fn document_path(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
        doc_id: &str,
    ) -> SessionResult<String> {
        let mut state = self.mu.lock();
        let sess = authorize_locked(&mut state.sessions, session_id, token, presentation_id)?;
        sess.documents
            .iter()
            .find(|d| d.id == doc_id)
            .map(|d| d.path.clone())
            .ok_or_else(|| SessionError::from("document not found in session".to_owned()))
    }

    fn ensure_document_pinned(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
        doc_id: &str,
        cancel: Option<&AtomicBool>,
    ) -> SessionResult<()> {
        let repin_info = {
            let mut state = self.mu.lock();
            let sess = authorize_locked(&mut state.sessions, session_id, token, presentation_id)?;
            let Some(doc) = sess.documents.iter().find(|d| d.id == doc_id) else {
                return Err(SessionError::from(
                    "document not found in session".to_owned(),
                ));
            };
            if doc.needs_repin {
                Some((doc.path.clone(), doc.sha256.clone()))
            } else {
                None
            }
        };
        let Some((target_path, expected_sha)) = repin_info else {
            return Ok(());
        };
        let mut rebuilt = build_document_with_options(
            &target_path,
            SymlinkPolicy::Allow,
            InspectMode::FastOpen,
            0,
            cancel,
        )?;
        if !expected_sha.is_empty() && rebuilt.sha256 != expected_sha {
            return Err(SessionError::from(
                "authorized file changed on disk; reload to read the updated version".to_owned(),
            ));
        }
        let mut state = self.mu.lock();
        let sess = authorize_locked(&mut state.sessions, session_id, token, presentation_id)?;
        for doc in &mut sess.documents {
            if doc.id == doc_id {
                doc_id.clone_into(&mut rebuilt.id);
                *doc = rebuilt;
                return Ok(());
            }
        }
        Err(SessionError::from(
            "document not found in session".to_owned(),
        ))
    }

    /// Streams a base64 chunk of an authorized document's source or derived stream bytes.
    pub fn read_source_chunk(
        &self,
        auth: SessionAuth<'_>,
        doc_id: &str,
        offset: i64,
        chunk_bytes: usize,
        cancel: Option<&AtomicBool>,
    ) -> SessionResult<ChunkResult> {
        self.ensure_document_pinned(
            auth.session_id,
            auth.token,
            auth.presentation_id,
            doc_id,
            cancel,
        )?;
        let (pf, stream_data) = {
            let mut state = self.mu.lock();
            let sess = authorize_locked(
                &mut state.sessions,
                auth.session_id,
                auth.token,
                auth.presentation_id,
            )?;
            let Some(doc) = sess.documents.iter().find(|d| d.id == doc_id) else {
                return Err(SessionError::from(
                    "document not found in session".to_owned(),
                ));
            };
            (doc.source.clone(), doc.stream_bytes.clone())
        };
        if !stream_data.is_empty() {
            verify_pinned_unchanged(&pf, MAX_FILE_BYTES)?;
            return read_memory_chunk(&stream_data, offset, chunk_bytes);
        }
        read_pinned_chunk(&pf, MAX_FILE_BYTES, offset, chunk_bytes)
    }

    /// Streams a base64 chunk of an authorized companion file belonging to a document.
    pub fn read_companion_chunk(
        &self,
        auth: SessionAuth<'_>,
        doc_id: &str,
        rel_path: &str,
        offset: i64,
        chunk_bytes: usize,
        cancel: Option<&AtomicBool>,
    ) -> SessionResult<ChunkResult> {
        self.ensure_document_pinned(
            auth.session_id,
            auth.token,
            auth.presentation_id,
            doc_id,
            cancel,
        )?;
        let pf = {
            let mut state = self.mu.lock();
            let sess = authorize_locked(
                &mut state.sessions,
                auth.session_id,
                auth.token,
                auth.presentation_id,
            )?;
            let Some(doc) = sess.documents.iter().find(|d| d.id == doc_id) else {
                return Err(SessionError::from("document not found".to_owned()));
            };
            let Some(pinned) = doc.companion_files.get(rel_path) else {
                return Err(SessionError::from(
                    "companion file is not authorized".to_owned(),
                ));
            };
            pinned.clone()
        };
        read_pinned_chunk(&pf, MAX_COMPANION_FILE_BYTES, offset, chunk_bytes)
    }

    /// Streams a base64 chunk of an allowlisted WASM/loader runtime asset.
    pub fn read_asset_chunk(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
        asset_path: &str,
        offset: i64,
        chunk_bytes: usize,
    ) -> SessionResult<ChunkResult> {
        let cached = {
            let mut state = self.mu.lock();
            let _ = authorize_locked(&mut state.sessions, session_id, token, presentation_id)?;
            state.asset_cache.get(asset_path).cloned()
        };
        let Some(disk_path) = self.allowed_asset.get(asset_path) else {
            return Err(SessionError::from("unknown asset".to_owned()));
        };
        if let Some(pf) = cached
            && let Ok(res) = read_pinned_chunk(&pf, MAX_ASSET_BYTES, offset, chunk_bytes)
        {
            return Ok(res);
        }
        let real = fs::canonicalize(disk_path)
            .map_err(|_| SessionError::from("asset is not accessible".to_owned()))?;
        let real_str = real
            .to_str()
            .ok_or_else(|| SessionError::from("asset is not accessible".to_owned()))?;
        let (pf, _) = pin_and_hash_file(real_str, MAX_ASSET_BYTES, SymlinkPolicy::Forbid)?;
        self.mu
            .lock()
            .asset_cache
            .insert(asset_path.to_owned(), pf.clone());
        read_pinned_chunk(&pf, MAX_ASSET_BYTES, offset, chunk_bytes)
    }

    /// Reorders, closes, or reopens tabs in the session and increments the document version.
    pub fn sync_tabs(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
        req: &TabSyncRequest,
    ) -> SessionResult<(Vec<Document>, u64)> {
        let (docs_out, ver_out) = {
            let mut state = self.mu.lock();
            let sess = authorize_locked(&mut state.sessions, session_id, token, presentation_id)?;

            if !req.reopen_id.is_empty() {
                let Some(found_idx) = sess
                    .recently_closed
                    .iter()
                    .position(|cd| cd.id == req.reopen_id)
                else {
                    return Err(SessionError::from(
                        "closed tab is no longer available to reopen".to_owned(),
                    ));
                };
                if sess.documents.len() + 1 > MAX_FILES_PER_SESSION {
                    return Err(SessionError::from(format!(
                        "at most {MAX_FILES_PER_SESSION} files per workspace"
                    )));
                }
                let doc_bytes = sess.recently_closed[found_idx].total_bytes();
                if sess.total_bytes.saturating_add(doc_bytes) > MAX_SESSION_BYTES {
                    return Err(SessionError::from(format!(
                        "workspace exceeds {} MiB total limit",
                        MAX_SESSION_BYTES >> 20
                    )));
                }
                let doc = sess.recently_closed.remove(found_idx);
                sess.total_bytes = sess.total_bytes.saturating_add(doc.total_bytes());
                sess.documents.push(doc);
            }

            if !req.close_ids.is_empty() {
                let close_set: HashSet<&str> = req.close_ids.iter().map(String::as_str).collect();
                let mut kept = Vec::with_capacity(sess.documents.len());
                let prev_docs = std::mem::take(&mut sess.documents);
                for doc in prev_docs {
                    if close_set.contains(doc.id.as_str()) {
                        sess.total_bytes = sess.total_bytes.saturating_sub(doc.total_bytes());
                        sess.recently_closed.insert(0, doc);
                        if sess.recently_closed.len() > MAX_CLOSED_TABS {
                            sess.recently_closed.truncate(MAX_CLOSED_TABS);
                        }
                    } else {
                        kept.push(doc);
                    }
                }
                sess.documents = kept;
            }

            if !req.order.is_empty() {
                let prev_docs = std::mem::take(&mut sess.documents);
                let mut by_id: HashMap<String, Document> = prev_docs
                    .iter()
                    .map(|doc| (doc.id.clone(), doc.clone()))
                    .collect();
                let mut reordered = Vec::with_capacity(prev_docs.len());
                let mut placed = HashSet::with_capacity(prev_docs.len());
                for id in &req.order {
                    if let Some(doc) = by_id.remove(id) {
                        placed.insert(doc.id.clone());
                        reordered.push(doc);
                    }
                }
                for doc in prev_docs {
                    if !placed.contains(&doc.id) {
                        reordered.push(doc);
                    }
                }
                sess.documents = reordered;
            }

            sess.docs_version = sess.docs_version.saturating_add(1);
            (sess.documents.clone(), sess.docs_version)
        };

        self.persist_sessions();
        Ok((docs_out, ver_out))
    }

    /// Processes a viewer heartbeat, live state report, completed action, and returns queued actions.
    pub fn exchange_state(
        &self,
        auth: SessionAuth<'_>,
        close_mode: SessionClose,
        live_state: Option<&Map<String, Value>>,
        completed: Option<&ActionOutcome>,
        known_docs_version: Option<u64>,
    ) -> SessionResult<ExchangeReply> {
        let mut should_persist = false;
        let reply = {
            let mut state = self.mu.lock();
            let now = SystemTime::now();
            prune_sessions(&mut state.sessions, now);
            if auth.session_id.is_empty() || auth.token.is_empty() {
                return Err(SessionError::from(
                    "sessionId and token are required".to_owned(),
                ));
            }
            let Some(sess) = state.sessions.get_mut(auth.session_id) else {
                return Err(SessionError::from("session not found".to_owned()));
            };
            if !secret_equal(&sess.token, auth.token) {
                return Err(SessionError::from("invalid session token".to_owned()));
            }
            if auth.presentation_id.is_empty()
                || !secret_equal(&sess.presentation_id, auth.presentation_id)
            {
                return Ok(ExchangeReply {
                    closed: true,
                    stale: true,
                    ..ExchangeReply::default()
                });
            }
            if close_mode == SessionClose::Close {
                sess.closed = true;
                sess.closed_at = Some(now);
                for (aid, tx) in sess.waiters.drain() {
                    let _ = tx.try_send(ActionOutcome {
                        action_id: aid,
                        result: None,
                        error: "viewer closed".to_owned(),
                    });
                }
                sess.pending_actions.clear();
                should_persist = true;
                ExchangeReply {
                    closed: true,
                    ..ExchangeReply::default()
                }
            } else if sess.closed {
                ExchangeReply {
                    closed: true,
                    ..ExchangeReply::default()
                }
            } else {
                sess.last_activity = now;
                if let Some(st) = live_state {
                    sess.state = Some(sanitize_public_state(st));
                    sess.updated_at = Some(now);
                    if let Some(dm) = st.get("displayMode").and_then(Value::as_str) {
                        let clean_dm = sanitize_display_mode(dm);
                        if !clean_dm.is_empty() {
                            clean_dm.clone_into(&mut sess.display_mode);
                        }
                    }
                }
                if let Some(outcome) = completed
                    && !outcome.action_id.is_empty()
                {
                    sess.pending_actions
                        .retain(|act| act.action_id != outcome.action_id);
                    if let Some(tx) = sess.waiters.remove(&outcome.action_id) {
                        let _ = tx.try_send(outcome.clone());
                    }
                }
                let docs_opt = if known_docs_version == Some(sess.docs_version) {
                    None
                } else {
                    Some(sess.documents.clone())
                };
                ExchangeReply {
                    closed: false,
                    stale: false,
                    docs_version: sess.docs_version,
                    documents: docs_opt,
                    actions: sess.pending_actions.clone(),
                }
            }
        };

        if should_persist {
            self.persist_sessions();
        }
        Ok(reply)
    }

    /// Returns a sanitized public observation snapshot for a session.
    pub fn observe(&self, session_id: &str) -> SessionResult<Map<String, Value>> {
        let mut state = self.mu.lock();
        let now = SystemTime::now();
        prune_sessions(&mut state.sessions, now);
        let Some(sess) = state.sessions.get(session_id) else {
            return Err(SessionError::from("session not found".to_owned()));
        };
        let mounted = sess.updated_at.is_some_and(|ts| {
            now.duration_since(ts)
                .map_or(true, |age| age < Duration::from_secs(15))
        });
        let status = if sess.closed {
            "closed"
        } else if mounted {
            let ready = sess
                .state
                .as_ref()
                .and_then(|st| st.get("ready"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if ready { "ready" } else { "loading" }
        } else {
            "awaiting_mount"
        };
        let dm = match sanitize_display_mode(&sess.display_mode) {
            "" => "fullscreen",
            other => other,
        };
        let mut out = Map::new();
        out.insert("sessionId".to_owned(), Value::String(sess.id.clone()));
        out.insert("status".to_owned(), Value::String(status.to_owned()));
        out.insert("mounted".to_owned(), Value::Bool(mounted));
        out.insert("closed".to_owned(), Value::Bool(sess.closed));
        out.insert("displayMode".to_owned(), Value::String(dm.to_owned()));
        out.insert(
            "documentCount".to_owned(),
            Value::from(sess.documents.len() as u64),
        );
        let docs_val = crate::to_value_checked(&public_docs(&sess.documents))?;
        out.insert("documents".to_owned(), docs_val);
        out.insert(
            "pendingActions".to_owned(),
            Value::from(sess.pending_actions.len() as u64),
        );
        if let Some(ref st) = sess.state {
            out.insert("live".to_owned(), Value::Object(sanitize_public_state(st)));
        }
        if let Some(ts) = sess.updated_at {
            let dt: DateTime<Utc> = ts.into();
            out.insert(
                "updatedAt".to_owned(),
                Value::String(dt.to_rfc3339_opts(SecondsFormat::Secs, true)),
            );
        }
        Ok(out)
    }

    /// Enqueues a viewer control action (preprocessing file actions server-side) and optionally waits.
    pub fn enqueue_and_wait(
        &self,
        session_id: &str,
        action: &Map<String, Value>,
        wait_ms: u64,
        cancel: Option<&AtomicBool>,
    ) -> SessionResult<Map<String, Value>> {
        let action_type = action.get("type").and_then(Value::as_str).unwrap_or("");
        if action_type.is_empty() {
            return Err(SessionError::from("action.type is required".to_owned()));
        }

        let mut ui_action = action.clone();
        match action_type {
            "open_files" => {
                let paths: Vec<String> =
                    action
                        .get("paths")
                        .and_then(Value::as_array)
                        .map_or_else(Vec::new, |arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                                .collect()
                        });
                if paths.is_empty() {
                    return Err(SessionError::from(
                        "open_files requires non-empty paths array".to_owned(),
                    ));
                }
                let (_, matched_docs) = self.add_files(session_id, &paths, cancel)?;
                let doc_ids: Vec<Value> = matched_docs
                    .iter()
                    .map(|d| Value::String(d.id.clone()))
                    .collect();
                ui_action.insert("documentIds".to_owned(), Value::Array(doc_ids));
                ui_action.insert(
                    "documents".to_owned(),
                    crate::to_value_checked(&matched_docs)?,
                );
                ui_action.remove("paths");
            }
            "replace_file" => {
                let path = action.get("path").and_then(Value::as_str).unwrap_or("");
                let doc_id = action
                    .get("documentId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if doc_id.is_empty() {
                    return Err(SessionError::from(
                        "replace_file requires documentId".to_owned(),
                    ));
                }
                let doc =
                    self.replace_document(session_id, doc_id, path, SymlinkPolicy::Allow, cancel)?;
                ui_action.insert("documentId".to_owned(), Value::String(doc.id.clone()));
                ui_action.insert("document".to_owned(), crate::to_value_checked(&doc)?);
                ui_action.remove("path");
            }
            "reload_file" => {
                let mut doc_id = action
                    .get("documentId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let target_path = {
                    let state = self.mu.lock();
                    state
                        .sessions
                        .get(session_id)
                        .filter(|s| !s.closed)
                        .and_then(|sess| {
                            if doc_id.is_empty() && sess.documents.len() == 1 {
                                doc_id.clone_from(&sess.documents[0].id);
                                Some(sess.documents[0].path.clone())
                            } else if !doc_id.is_empty() {
                                sess.documents
                                    .iter()
                                    .find(|d| d.id == doc_id)
                                    .map(|d| d.path.clone())
                            } else {
                                None
                            }
                        })
                };
                let Some(path) = target_path else {
                    return Err(SessionError::from(
                        "document not found in session for reload".to_owned(),
                    ));
                };
                let doc = self.replace_document(
                    session_id,
                    &doc_id,
                    &path,
                    SymlinkPolicy::Forbid,
                    cancel,
                )?;
                ui_action.insert("type".to_owned(), Value::String("replace_file".to_owned()));
                ui_action.insert("documentId".to_owned(), Value::String(doc.id.clone()));
                ui_action.insert("document".to_owned(), crate::to_value_checked(&doc)?);
            }
            _ => {}
        }

        let action_id = new_uuid();
        let rx = {
            let mut state = self.mu.lock();
            let Some(sess) = state.sessions.get_mut(session_id).filter(|s| !s.closed) else {
                return Err(SessionError::from("session not found or closed".to_owned()));
            };
            sess.last_activity = SystemTime::now();
            sess.pending_actions.push(PendingAction {
                action_id: action_id.clone(),
                action: ui_action,
                created: Some(SystemTime::now()),
            });
            if wait_ms > 0 {
                let (tx, rx) = mpsc::sync_channel(1);
                sess.waiters.insert(action_id.clone(), tx);
                Some(rx)
            } else {
                None
            }
        };

        let Some(rx) = rx else {
            let mut out = Map::new();
            out.insert("status".to_owned(), Value::String("queued".to_owned()));
            out.insert("actionId".to_owned(), Value::String(action_id));
            out.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
            return Ok(out);
        };

        let deadline = Instant::now() + Duration::from_millis(wait_ms.min(30_000));
        loop {
            if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                let mut state = self.mu.lock();
                if let Some(sess) = state.sessions.get_mut(session_id) {
                    sess.waiters.remove(&action_id);
                }
                return Err(SessionError::from("operation cancelled".to_owned()));
            }
            let now = Instant::now();
            if now >= deadline {
                let mut state = self.mu.lock();
                if let Some(sess) = state.sessions.get_mut(session_id) {
                    sess.waiters.remove(&action_id);
                }
                let mut out = Map::new();
                out.insert("status".to_owned(), Value::String("queued".to_owned()));
                out.insert("actionId".to_owned(), Value::String(action_id));
                out.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
                out.insert(
                    "note".to_owned(),
                    Value::String("Action queued; viewer pane has not acknowledged yet (may be awaiting_mount until chat is visible).".to_owned()),
                );
                return Ok(out);
            }
            let step = (deadline - now).min(Duration::from_millis(25));
            match rx.recv_timeout(step) {
                Ok(outcome) => {
                    let mut out = Map::new();
                    out.insert("actionId".to_owned(), Value::String(action_id));
                    out.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
                    if outcome.error.is_empty() {
                        out.insert("status".to_owned(), Value::String("completed".to_owned()));
                    } else {
                        out.insert("status".to_owned(), Value::String("failed".to_owned()));
                        out.insert(
                            "error".to_owned(),
                            Value::String(sanitize_public_error(&outcome.error)),
                        );
                    }
                    out.insert(
                        "result".to_owned(),
                        outcome.result.map_or(Value::Null, Value::Object),
                    );
                    return Ok(out);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    let mut out = Map::new();
                    out.insert("status".to_owned(), Value::String("failed".to_owned()));
                    out.insert("actionId".to_owned(), Value::String(action_id));
                    out.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
                    out.insert(
                        "error".to_owned(),
                        Value::String("viewer closed".to_owned()),
                    );
                    out.insert("result".to_owned(), Value::Null);
                    return Ok(out);
                }
            }
        }
    }

    /// Returns verified recent files for an authorized session.
    pub fn recent_files_authorized(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
    ) -> SessionResult<Vec<RecentEntry>> {
        self.authorize(session_id, token, presentation_id)?;
        let entries = {
            let Some(ref path) = self.recent_path else {
                return Ok(Vec::new());
            };
            let _guard = self.recent_mu.lock();
            load_recent_entries(path)
        };
        let mut valid = Vec::with_capacity(entries.len());
        for mut entry in entries {
            if let Ok(meta) = fs::metadata(&entry.path)
                && meta.is_file()
                && is_supported(&entry.path)
            {
                entry.byte_count = meta.size();
                valid.push(entry);
            }
        }
        valid.sort_by_key(|entry| std::cmp::Reverse(entry.opened_at));
        Ok(valid)
    }

    /// Verifies that a path is present in the authorized recent files list and returns its canonical path.
    #[must_use]
    pub fn is_recent_path_authorized(
        &self,
        session_id: &str,
        token: &str,
        presentation_id: &str,
        path: &str,
    ) -> Option<String> {
        let entries = self
            .recent_files_authorized(session_id, token, presentation_id)
            .ok()?;
        let real = canonicalize_model_path(path).ok()?;
        entries.iter().any(|e| e.path == real).then_some(real)
    }
}
