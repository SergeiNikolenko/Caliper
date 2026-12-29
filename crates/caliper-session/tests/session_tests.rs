//! Comprehensive session manager tests: lifecycle, security, pinning, tab sync,
//! compact exchange, error sanitization, live state caps, persistence, and orphan snapshot reaper.

#![forbid(unsafe_code)]

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use caliper_session::{
    ActionOutcome, Manager, OpenOptions, SessionAuth, SessionClose, TabSyncRequest,
    cleanup_orphan_snapshots, process_alive, sanitize_public_error, sanitize_public_state,
};
use serde_json::{Map, Value, json};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
}

fn temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("caliper-sess-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::create_dir_all(&dir);
    dir
}

fn write_ascii_stl(path: &Path, scale: f64) {
    let content = format!(
        "solid box\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex {scale} 0 0\nvertex 0 {scale} 0\nendloop\nendfacet\nendsolid box\n"
    );
    assert!(fs::write(path, content).is_ok());
}

#[test]
fn session_lifecycle_security_pinning_and_reload() -> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("lifecycle");
    let assets = repo_root().join("plugin/assets");
    let recent = dir.join("recent.json");
    let mgr = Manager::new(&assets, Some(recent));

    let stl = dir.join("part.stl");
    write_ascii_stl(&stl, 10.0);

    let req_id = "11111111-2222-4333-8444-555555555555";
    let res1 = mgr.open(
        OpenOptions {
            paths: vec![stl.to_string_lossy().into_owned()],
            display_mode: "fullscreen".to_owned(),
            open_request_id: req_id.to_owned(),
            ..OpenOptions::default()
        },
        None,
    )?;
    assert!(!res1.reused);
    assert_eq!(res1.session_id, req_id);
    assert_eq!(res1.documents.len(), 1);
    assert_eq!(res1.docs_version, 1);

    // Idempotent retry rotates presentationId and marks reused=true
    let res2 = mgr.open(
        OpenOptions {
            paths: vec![stl.to_string_lossy().into_owned()],
            display_mode: "fullscreen".to_owned(),
            open_request_id: req_id.to_owned(),
            ..OpenOptions::default()
        },
        None,
    )?;
    assert!(res2.reused);
    assert_eq!(res2.session_id, res1.session_id);
    assert_eq!(res2.token, res1.token);
    assert_ne!(res2.presentation_id, res1.presentation_id);

    // Old presentationId must be rejected as stale
    let old_auth = SessionAuth {
        session_id: &res1.session_id,
        token: &res1.token,
        presentation_id: &res1.presentation_id,
    };
    let stale_reply = mgr.exchange_state(old_auth, SessionClose::KeepOpen, None, None, None)?;
    assert!(stale_reply.stale);
    assert!(stale_reply.closed);

    // Different files under same openRequestId must fail
    let stl2 = dir.join("other.stl");
    write_ascii_stl(&stl2, 20.0);
    assert!(
        mgr.open(
            OpenOptions {
                paths: vec![stl2.to_string_lossy().into_owned()],
                display_mode: "fullscreen".to_owned(),
                open_request_id: req_id.to_owned(),
                ..OpenOptions::default()
            },
            None,
        )
        .is_err()
    );

    // Read chunk succeeds before tamper
    let auth = SessionAuth {
        session_id: &res2.session_id,
        token: &res2.token,
        presentation_id: &res2.presentation_id,
    };
    let doc_id = &res2.documents[0].id;
    let chunk = mgr.read_source_chunk(auth, doc_id, 0, 65536, None)?;
    let decoded = BASE64
        .decode(&chunk.data_base64)
        .map_err(|e| e.to_string())?;
    assert!(String::from_utf8_lossy(&decoded).contains("solid box"));
    assert!(chunk.next_offset.is_none());

    // Tampering on disk must be caught until explicit reload
    write_ascii_stl(&stl, 42.0);
    let tamper_err = mgr
        .read_source_chunk(auth, doc_id, 0, 65536, None)
        .err()
        .map_or_default(|e| e.to_string());
    assert!(tamper_err.contains("changed on disk"));

    // Explicit reload refreshes pin and increments docsVersion
    let reloaded = mgr.reload_document(
        &res2.session_id,
        &res2.token,
        &res2.presentation_id,
        doc_id,
        None,
    )?;
    assert_eq!(reloaded.id, *doc_id);
    let chunk_after = mgr.read_source_chunk(auth, doc_id, 0, 65536, None)?;
    let decoded_after = BASE64
        .decode(&chunk_after.data_base64)
        .map_err(|e| e.to_string())?;
    assert!(String::from_utf8_lossy(&decoded_after).contains("42"));

    // Replacing authorized file with a symlink must be blocked on reload
    fs::remove_file(&stl).map_err(|e| e.to_string())?;
    symlink(&stl2, &stl).map_err(|e| e.to_string())?;
    let sym_err = mgr
        .reload_document(
            &res2.session_id,
            &res2.token,
            &res2.presentation_id,
            doc_id,
            None,
        )
        .err()
        .map_or_default(|e| e.to_string());
    assert!(sym_err.contains("symlink"));

    // Closing session rejects subsequent reuse
    let close_reply = mgr.exchange_state(auth, SessionClose::Close, None, None, None)?;
    assert!(close_reply.closed);
    assert!(
        mgr.open(
            OpenOptions {
                paths: vec![stl2.to_string_lossy().into_owned()],
                display_mode: "fullscreen".to_owned(),
                open_request_id: req_id.to_owned(),
                ..OpenOptions::default()
            },
            None,
        )
        .is_err()
    );

    mgr.close();
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn tab_sync_compact_exchange_and_action_handoff() -> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("tabsync");
    let assets = repo_root().join("plugin/assets");
    let mgr = Arc::new(Manager::new(&assets, Some(dir.join("recent.json"))));

    let a = dir.join("a.stl");
    let b = dir.join("b.stl");
    write_ascii_stl(&a, 10.0);
    write_ascii_stl(&b, 20.0);

    let res = mgr.open(
        OpenOptions {
            paths: vec![
                a.to_string_lossy().into_owned(),
                b.to_string_lossy().into_owned(),
            ],
            ..OpenOptions::default()
        },
        None,
    )?;
    assert_eq!(res.documents.len(), 2);
    let id_a = res.documents[0].id.clone();
    let id_b = res.documents[1].id.clone();

    let auth = SessionAuth {
        session_id: &res.session_id,
        token: &res.token,
        presentation_id: &res.presentation_id,
    };

    // Compact exchange omits documents when knownDocsVersion matches
    let rep_same = mgr.exchange_state(
        auth,
        SessionClose::KeepOpen,
        None,
        None,
        Some(res.docs_version),
    )?;
    assert!(rep_same.documents.is_none());
    assert_eq!(rep_same.docs_version, res.docs_version);

    // Reorder tabs [b, a]
    let (reordered, ver2) = mgr.sync_tabs(
        &res.session_id,
        &res.token,
        &res.presentation_id,
        &TabSyncRequest {
            order: vec![id_b.clone(), id_a.clone()],
            ..TabSyncRequest::default()
        },
    )?;
    assert_eq!(ver2, 2);
    assert_eq!(reordered[0].id, id_b);
    assert_eq!(reordered[1].id, id_a);

    // Close tab A, then reopen it
    let (after_close, ver3) = mgr.sync_tabs(
        &res.session_id,
        &res.token,
        &res.presentation_id,
        &TabSyncRequest {
            close_ids: vec![id_a.clone()],
            ..TabSyncRequest::default()
        },
    )?;
    assert_eq!(ver3, 3);
    assert_eq!(after_close.len(), 1);

    let (after_reopen, ver4) = mgr.sync_tabs(
        &res.session_id,
        &res.token,
        &res.presentation_id,
        &TabSyncRequest {
            reopen_id: id_a.clone(),
            ..TabSyncRequest::default()
        },
    )?;
    assert_eq!(ver4, 4);
    assert_eq!(after_reopen.len(), 2);

    // Reopening unknown tab fails
    assert!(
        mgr.sync_tabs(
            &res.session_id,
            &res.token,
            &res.presentation_id,
            &TabSyncRequest {
                reopen_id: "nonexistent".to_owned(),
                ..TabSyncRequest::default()
            },
        )
        .is_err()
    );

    // Enqueue + concurrent completion handoff
    let mgr_bg = Arc::clone(&mgr);
    let sid = res.session_id.clone();
    let tok = res.token.clone();
    let pid = res.presentation_id.clone();
    let waiter = thread::spawn(move || {
        for _ in 0..40 {
            let a_ref = SessionAuth {
                session_id: &sid,
                token: &tok,
                presentation_id: &pid,
            };
            if let Ok(rep) =
                mgr_bg.exchange_state(a_ref, SessionClose::KeepOpen, None, None, Some(ver4))
                && let Some(act) = rep.actions.first()
            {
                let mut res_map = Map::new();
                res_map.insert("ok".to_owned(), Value::Bool(true));
                let _ = mgr_bg.exchange_state(
                    a_ref,
                    SessionClose::KeepOpen,
                    None,
                    Some(&ActionOutcome {
                        action_id: act.action_id.clone(),
                        result: Some(res_map),
                        error: String::new(),
                    }),
                    Some(ver4),
                );
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    });

    let mut action = Map::new();
    action.insert("type".to_owned(), Value::String("reset_camera".to_owned()));
    let outcome = mgr.enqueue_and_wait(&res.session_id, &action, 3000, None)?;
    assert_eq!(
        outcome.get("status").and_then(Value::as_str),
        Some("completed")
    );
    assert!(waiter.join().is_ok());

    mgr.close();
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn sanitization_error_leaks_and_live_state_caps() {
    // Leak detectors reject paths, URIs, hashes, traversal
    assert_eq!(
        sanitize_public_error("open /Users/alice/secret.stl: no such file or directory"),
        "file not found"
    );
    assert_eq!(
        sanitize_public_error("failed reading https://internal.corp/model.glb"),
        "operation failed"
    );
    assert_eq!(
        sanitize_public_error("permission denied reading C:\\secret\\file.stl"),
        "file permission denied"
    );
    // Approved safe messages pass through verbatim
    assert_eq!(
        sanitize_public_error("session not found"),
        "session not found"
    );
    assert_eq!(
        sanitize_public_error("Part not found: part-1"),
        "Part not found: part-1"
    );

    // Live state strips private keys, sanitizes displayMode and errors, caps size
    let mut dirty = Map::new();
    dirty.insert("ready".to_owned(), Value::Bool(true));
    dirty.insert("displayMode".to_owned(), Value::String("inline".to_owned()));
    dirty.insert(
        "path".to_owned(),
        Value::String("/Users/secret/x.stl".to_owned()),
    );
    dirty.insert("token".to_owned(), Value::String("super-secret".to_owned()));
    dirty.insert("sha256".to_owned(), Value::String("abcdef".to_owned()));
    dirty.insert(
        "lastError".to_owned(),
        Value::String("open /etc/passwd: permission denied".to_owned()),
    );
    let clean = sanitize_public_state(&dirty);
    assert_eq!(clean.get("ready").and_then(Value::as_bool), Some(true));
    assert_eq!(
        clean.get("displayMode").and_then(Value::as_str),
        Some("inline")
    );
    assert!(!clean.contains_key("path"));
    assert!(!clean.contains_key("token"));
    assert!(!clean.contains_key("sha256"));
    assert_eq!(
        clean.get("lastError").and_then(Value::as_str),
        Some("file permission denied")
    );

    // Oversized live state truncates cleanly while preserving ready + displayMode
    let mut huge = Map::new();
    huge.insert("ready".to_owned(), Value::Bool(true));
    huge.insert(
        "displayMode".to_owned(),
        Value::String("fullscreen".to_owned()),
    );
    let big_str = "x".repeat(250);
    for i in 0..60 {
        let arr: Vec<Value> = (0..30).map(|_| json!(big_str)).collect();
        huge.insert(format!("k{i}"), Value::Array(arr));
    }
    let capped = sanitize_public_state(&huge);
    assert_eq!(capped.get("truncated").and_then(Value::as_bool), Some(true));
    assert_eq!(capped.get("ready").and_then(Value::as_bool), Some(true));
    assert_eq!(
        capped.get("displayMode").and_then(Value::as_str),
        Some("fullscreen")
    );
}

#[test]
fn persistence_across_restart_fast_open_wasm_assets_and_orphan_reaper()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("persist");
    let assets = repo_root().join("plugin/assets");
    let recent = dir.join("recent.json");

    // Seed an orphan snapshot dir with a dead PID and verify cleanup
    let snaps_dir = dir.join("runtime-snapshots");
    let orphan = snaps_dir.join("pid-999999-deadbeef");
    fs::create_dir_all(&orphan).map_err(|e| e.to_string())?;
    assert!(process_alive(std::process::id() as i32));
    cleanup_orphan_snapshots(&snaps_dir);
    assert!(!orphan.exists());

    let stl = repo_root().join("plugin/assets/examples/calibration-cube.stl");
    let (sid, tok, pid, doc_id) = {
        let mgr = Manager::new(&assets, Some(recent.clone()));
        let res = mgr.open(
            OpenOptions {
                paths: vec![stl.to_string_lossy().into_owned()],
                display_mode: "fullscreen".to_owned(),
                fast_open: true,
                ..OpenOptions::default()
            },
            None,
        )?;
        assert_eq!(
            res.inline_bytes.len(),
            1,
            "small STL should be inlined on fast_open"
        );
        assert!(
            res.documents[0].summary.is_none(),
            "fast_open skips heavy inspect for STL"
        );

        // Lazy WASM asset chunk read works via allowlist and rejects traversal
        let asset_chunk = mgr.read_asset_chunk(
            &res.session_id,
            &res.token,
            &res.presentation_id,
            "wasm/exotic-loaders.js",
            0,
            65536,
        )?;
        assert!(asset_chunk.byte_count > 0);
        assert!(
            mgr.read_asset_chunk(
                &res.session_id,
                &res.token,
                &res.presentation_id,
                "../package.json",
                0,
                65536,
            )
            .is_err()
        );

        (
            res.session_id,
            res.token,
            res.presentation_id,
            res.documents[0].id.clone(),
        )
    };

    // New Manager instance reloads sessions.json and lazily re-pins document on chunk read
    let mgr2 = Manager::new(&assets, Some(recent));
    let auth = SessionAuth {
        session_id: &sid,
        token: &tok,
        presentation_id: &pid,
    };
    let chunk = mgr2.read_source_chunk(auth, &doc_id, 0, 65536, None)?;
    assert_eq!(chunk.byte_count, 1884);

    // Recent files list includes the opened STL
    let recents = mgr2.recent_files_authorized(&sid, &tok, &pid)?;
    assert_ne!(recents.len(), 0);

    mgr2.close();
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}
